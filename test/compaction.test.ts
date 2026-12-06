import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { loadSqlite, makeKey, openArchive, type Db } from "../src/archive.ts"
import { defaultConfig, type Config } from "../src/config.ts"
import type { V2HistoryEntry, V2Message, V2Tool } from "../src/host.ts"
import { installContextKeeper } from "../src/main.ts"
import { assistant, completed, mockHost, request, tool, user, visibleTool } from "./mock-host.ts"

const sessionID = "ses_test"
const longText = "Длинный результат инструмента.  \r\n".repeat(90)
const smallWindow = { contextWindowOverride: 100 }
const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function fixture(config: Partial<Config> = smallWindow, wrap?: (db: Db) => Db) {
  const dir = mkdtempSync(join(tmpdir(), "context-keeper-compaction-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, "memory.sqlite")
  const warnings: string[] = []
  const log = { warn(message: string) { warnings.push(message) } }
  const backend = await loadSqlite()
  if (!backend) throw new Error("The test suite requires SQLite.")
  const archive = await openArchive(path, log, async () => (file) => {
    const db = backend(file)
    return file !== ":memory:" && wrap ? wrap(db) : db
  })
  if (!archive) throw new Error(warnings.join("\n"))
  cleanups.push(() => archive.close())
  const mock = mockHost(dir)
  const stop = await installContextKeeper(mock.host, { ...defaultConfig, ...config }, archive, log)
  cleanups.push(stop)
  return { archive, mock, stop, path, dir, log, warnings }
}

function step(index: number, name = "read", text = longText) {
  const id = `call_${index}`
  const messageID = `msg_${index}`
  return {
    id: makeKey(sessionID, messageID, id),
    history: assistant(messageID, completed(id, text, { path: "src/main.ts" }, name)),
    messages: visibleTool(messageID, id, name, text),
  }
}

function resultText(messages: V2Message[], id: string): unknown {
  for (const message of messages) {
    if (message.role !== "tool") continue
    const part = message.content.find((part) => part.id === id)
    if (part) return part.result.value
  }
}

test("squeezes old results before a single 24-tool turn finishes and preserves call/result structure", async () => {
  const { mock, archive } = await fixture()
  const history: V2HistoryEntry[] = [user("msg_user", "keep exact inputs")]
  const original = request([{ role: "user", id: "msg_user", content: [{ type: "text", text: "keep exact inputs" }] }])
  mock.setHistory(async () => history)
  let firstCut = 0
  for (let count = 1; count <= 24; count++) {
    history.push(step(count).history)
    original.messages.push(...step(count).messages)
    const event = structuredClone(original)
    await mock.emit("context", event)
    if (!firstCut && resultText(event.messages, "call_1") !== longText) firstCut = count
    if (count < 5) continue

    expect(resultText(event.messages, "call_1")).toContain(`[archive_id: ${step(1).id}]`)
    for (let recent = count - 3; recent <= count; recent++) {
      expect(resultText(event.messages, `call_${recent}`)).toBe(longText)
    }
    const withoutResultText = (messages: V2Message[]) => messages.map((message) =>
      message.role !== "tool" ? message : {
        ...message,
        content: message.content.map((part) => ({ ...part, result: { ...part.result, value: "" } })),
      })
    expect(withoutResultText(event.messages)).toEqual(withoutResultText(original.messages))
  }
  expect(firstCut).toBe(5)
  expect(archive.read(sessionID, step(1).id, "session")).toBe(longText)
})

test("keeps the latest result of each tool and never shortens a non-terminal or unpaired call", async () => {
  const { mock } = await fixture()
  const steps = [step(1, "grep"), step(2, "glob"), ...Array.from({ length: 7 }, (_, index) => step(index + 3))]
  const running = assistant("msg_running",
    tool("running", { status: "running", input: {}, metadata: {} }),
    tool("streaming", { status: "streaming", input: "" }),
  )
  mock.setHistory(async () => [...steps.map(({ history }) => history), running])
  const event = request([
    ...steps.flatMap(({ messages }) => messages),
    ...visibleTool("msg_running", "running", "read", longText),
    ...visibleTool("msg_running", "streaming", "read", longText),
    ...visibleTool(undefined, "unpaired", "read", longText).slice(1),
  ])
  await mock.emit("context", event)
  for (const id of ["call_1", "call_2", "call_9", "running", "streaming", "unpaired"]) {
    expect(resultText(event.messages, id)).toBe(longText)
  }
  expect(resultText(event.messages, "call_3")).toContain("[archive_id:")
})

test("replays identical replacements below the budget and after reopening; archive keeps exact text", async () => {
  const { mock, stop, path, dir, log } = await fixture()
  const steps = Array.from({ length: 6 }, (_, index) => step(index + 1))
  const history = steps.map(({ history }) => history)
  const original = request(steps.flatMap(({ messages }) => messages))
  mock.setHistory(async () => history)
  const first = structuredClone(original)
  const repeat = structuredClone(original)
  await mock.emit("context", first)
  await mock.emit("context", repeat)
  expect(first.messages).not.toEqual(original.messages)
  expect(JSON.stringify(repeat.messages)).toBe(JSON.stringify(first.messages))
  await stop()

  const reopened = await openArchive(path, log)
  if (!reopened) throw new Error("Could not reopen archive.")
  cleanups.push(() => reopened.close())
  const next = mockHost(dir)
  next.setHistory(async () => history)
  cleanups.push(await installContextKeeper(next.host, { ...defaultConfig, excerptChars: 20 }, reopened, log))
  const afterRestart = structuredClone(original)
  await next.emit("context", afterRestart)
  expect(JSON.stringify(afterRestart.messages)).toBe(JSON.stringify(first.messages))
  expect(next.reads).toBe(0)
  expect(await next.call("memory_get", { id: step(1).id })).toBe(longText)

  const changed = structuredClone(original)
  changed.messages.splice(0, 2, ...visibleTool("msg_1", "call_1", "read", "a different result"))
  await next.emit("context", changed)
  expect(resultText(changed.messages, "call_1")).toBe("a different result")
})

test("parallel results belong to a single round and retain their content structure", async () => {
  const { mock } = await fixture({ ...smallWindow, recentRoundsToKeep: 1 })
  const a = step(1)
  const b = step(2)
  const c = step(3)
  const archiveID = makeKey(sessionID, "msg_1", "call_1")
  const file = { type: "file" as const, uri: pathToFileURL(join(tmpdir(), "example.png")).href, mime: "image/png" }
  const output = [
    { type: "text", text: longText },
    file,
  ] satisfies Extract<V2Tool["state"], { status: "completed" }>["content"]
  mock.setHistory(async () => [
    assistant("msg_1", tool("call_1", { status: "completed", input: {}, content: output })),
    assistant("msg_2", completed("call_2", longText), completed("call_3", longText)),
  ])
  const [aCall, aResult] = a.messages
  const [bCall, bResult] = b.messages
  const [cCall, cResult] = c.messages
  if (aCall?.role !== "assistant" || aResult?.role !== "tool" || bCall?.role !== "assistant" ||
      bResult?.role !== "tool" || cCall?.role !== "assistant" || cResult?.role !== "tool") {
    throw new Error("Missing tool result fixture.")
  }
  const event = request([
    aCall,
    { ...aResult, content: [{ ...aResult.content[0]!, result: { type: "content", value: output } }] },
    { ...bCall, content: [...bCall.content, ...cCall.content] },
    bResult,
    cResult,
  ])
  await mock.emit("context", event)
  expect(resultText(event.messages, "call_1")).toEqual([
    { type: "text", text: expect.stringContaining(`[archive_id: ${archiveID}]`) },
    file,
  ])
  expect(resultText(event.messages, "call_2")).toBe(longText)
  expect(resultText(event.messages, "call_3")).toBe(longText)
})

test("shortens only long errors, retaining their type and other fields", async () => {
  const { mock } = await fixture({ ...smallWindow, maxErrorBytes: 120 })
  const errorText = Array.from({ length: 70 }, (_, index) => `line ${index + 1}: diagnostic`).join("\r\n")
  const steps = [step(1), step(2), ...Array.from({ length: 5 }, (_, index) => step(index + 3))]
  const errors = [errorText, "short failure"].map((message, index) => {
    const error = { type: "tool.execution", message, status: 501 }
    const entry = steps[index]!
    const id = `call_${index + 1}`
    entry.history = assistant(`msg_${index + 1}`, tool(id, { status: "error", input: {}, error }))
    const result = entry.messages[1]
    if (result?.role !== "tool") throw new Error("Missing tool result fixture.")
    entry.messages[1] = {
      ...result,
      content: [{ type: "tool-result", id, name: "read", result: { type: "error", value: { error, content: [] } } }],
    }
    return error
  })
  mock.setHistory(async () => steps.map(({ history }) => history))
  const event = request(steps.flatMap(({ messages }) => messages))
  await mock.emit("context", event)

  const lines = errorText.split("\r\n")
  const expected = [...lines.slice(0, 30), "…", ...lines.slice(-10), `[archive_id: ${step(1).id}]`].join("\n")
  expect(resultText(event.messages, "call_1")).toEqual({ error: { ...errors[0], message: expected }, content: [] })
  expect(resultText(event.messages, "call_2")).toEqual({ error: errors[1], content: [] })
  expect(await mock.call("memory_get", { id: step(1).id })).toBe(errorText)
})

test("a replacement write failure leaves the entire request intact, including saved decisions", async () => {
  let writes = 0
  const { mock, archive, warnings } = await fixture(smallWindow, (db) => ({
    ...db,
    run(sql, ...args) {
      if (sql.includes("INSERT OR IGNORE INTO replaced_parts") && ++writes === 2) throw new Error("write failed")
      return db.run(sql, ...args)
    },
  }))
  const steps = Array.from({ length: 7 }, (_, index) => step(index + 1))
  mock.setHistory(async () => steps.map(({ history }) => history))
  const requestBefore = request(steps.flatMap(({ messages }) => messages))
  const event = structuredClone(requestBefore)
  await mock.emit("context", event)
  expect(event).toEqual(requestBefore)
  expect(archive.replacements(sessionID).size).toBe(0)
  expect(warnings.join("\n")).toContain("write failed")
  await mock.emit("context", event)
  expect(resultText(event.messages, "call_1")).toContain("[archive_id:")
})

test("compaction archives without rewriting and auxiliary hooks leave the archive untouched", async () => {
  const { mock, archive } = await fixture()
  const steps = Array.from({ length: 6 }, (_, index) => step(index + 1))
  mock.setHistory(async () => steps.map(({ history }) => history))
  const original = request(steps.flatMap(({ messages }) => messages))
  const event = structuredClone(original)
  await mock.emit("title", event)
  await mock.emit("generate", event)
  expect(event).toEqual(original)
  expect(archive.ids(sessionID)).toEqual([])
  await mock.emit("compaction", event)
  expect(event).toEqual(original)
  expect(archive.ids(sessionID)).toHaveLength(6)
})

test("looks up the matching model on each primary dispatch and warns once per source per session", async () => {
  const { mock, warnings } = await fixture({})
  const steps = Array.from({ length: 6 }, (_, index) => step(index + 1))
  mock.setHistory(async () => steps.map(({ history }) => history))
  const original = request(steps.flatMap(({ messages }) => messages))
  for (const window of [undefined, undefined, 200_000, 200_000]) {
    mock.setModelWindow(window)
    const event = structuredClone(original)
    await mock.emit("context", event)
    expect(event).toEqual(original)
  }
  expect(warnings.filter((line) => line.includes("fallback"))).toHaveLength(1)
  expect(warnings.filter((line) => line.includes("200000"))).toHaveLength(1)
  mock.setModelWindow(100)
  const next = structuredClone(original)
  await mock.emit("context", next)
  expect(mock.modelReads).toBe(5)
  expect(resultText(next.messages, "call_1")).toContain("[archive_id:")
})

test("contextWindowOverride takes precedence over the model catalog", async () => {
  const { mock } = await fixture()
  mock.setModelWindow(200_000)
  const steps = Array.from({ length: 6 }, (_, index) => step(index + 1))
  mock.setHistory(async () => steps.map(({ history }) => history))
  const event = request(steps.flatMap(({ messages }) => messages))
  await mock.emit("context", event)
  expect(mock.modelReads).toBe(0)
  expect(resultText(event.messages, "call_1")).toContain("[archive_id:")
})
