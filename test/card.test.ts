import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { makeKey, openArchive } from "../src/archive.ts"
import { defaultConfig, type Config } from "../src/config.ts"
import type { V2Request } from "../src/host.ts"
import { installContextKeeper } from "../src/main.ts"
import { assistant, completed, mockHost, request, user, visibleTool } from "./mock-host.ts"

const sessionID = "ses_test"
const cleanups: (() => void | Promise<void>)[] = []
const opener = "<context-keeper-card>"
const autoOpener = "<context-keeper-search>"

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function fixture(options: Partial<Config> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "context-keeper-card-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const log = { warn(message: string) { throw new Error(message) } }
  const archive = await openArchive(join(dir, "memory.sqlite"), log)
  if (!archive) throw new Error("Missing test archive.")
  cleanups.push(() => archive.close())
  const mock = mockHost(dir)
  cleanups.push(await installContextKeeper(mock.host, { ...defaultConfig, ...options }, archive, log))
  return { mock, archive }
}

function system(event: V2Request) {
  return event.system.map((part) => part.text).join("\n")
}

test("card_update merges fields; compaction sets inject_flag for subsequent context calls", async () => {
  const { mock, archive } = await fixture()
  await mock.emit("context", request([]))
  await mock.call("card_update", { goal: "Migrate config", constraints: ["Keep old formats"] })
  await mock.call("card_update", { next_step: "Run migration tests" })
  const before = request([])
  await mock.emit("context", before)
  expect(system(before)).not.toContain(opener)

  const boundary = { ...request([]), result: { summary: "Existing summary" } }
  await mock.emit("compaction", boundary)
  expect(system(boundary)).toContain("Migrate config")
  expect(system(boundary)).toContain("Keep old formats")
  expect(system(boundary)).toContain("Run migration tests")
  expect(boundary.result).toEqual({ summary: "Existing summary" })
  expect(archive.taskCard(sessionID)?.inject).toBe(true)
  await mock.call("card_update", { next_step: "Run all tests" })

  const first = request([])
  const repeat = request([])
  await mock.emit("context", first)
  await mock.emit("context", repeat)
  expect(system(first)).toContain("Run all tests")
  expect(system(repeat)).toBe(system(first))
  await mock.emit("context", first)
  expect(first.system.filter((part) => part.text.startsWith(opener))).toHaveLength(1)
})

test("boundary injects only during compaction, always injects before it, and auxiliary hooks do not inject", async () => {
  for (const cardInjection of ["boundary", "always"] as const) {
    const { mock } = await fixture({ cardInjection })
    await mock.emit("context", request([]))
    await mock.call("card_update", { goal: "Check migration" })
    const primary = request([])
    const boundary = request([])
    await mock.emit("context", primary)
    await mock.emit("compaction", boundary)
    expect(system(primary).includes(opener)).toBe(cardInjection === "always")
    expect(system(boundary)).toContain(opener)
    const after = request([])
    await mock.emit("context", after)
    expect(system(after).includes(opener)).toBe(cardInjection === "always")
    for (const hook of ["title", "generate"]) {
      const event = request([])
      await mock.emit(hook, event)
      expect(system(event)).not.toContain(opener)
    }
  }
})

test("a saved card is restored on the first primary dispatch after reopening without an inject flag", async () => {
  const dir = mkdtempSync(join(tmpdir(), "context-keeper-resume-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const log = { warn(message: string) { throw new Error(message) } }
  const path = join(dir, "memory.sqlite")
  const before = await openArchive(path, log)
  if (!before) throw new Error("Missing test archive.")
  cleanups.push(() => before.close())
  before.updateTaskCard(sessionID, { goal: "Resume the migration" })
  expect(before.taskCard(sessionID)?.inject).toBe(false)
  before.close()

  const after = await openArchive(path, log)
  if (!after) throw new Error("Missing test archive.")
  cleanups.push(() => after.close())
  const mock = mockHost(dir)
  cleanups.push(await installContextKeeper(mock.host, defaultConfig, after, log))
  const event = request([])
  await mock.emit("context", event)
  expect(system(event)).toContain("Resume the migration")
  expect(after.taskCard(sessionID)?.inject).toBe(false)
})

test("a card quotes hidden rows once, keeps visible references as IDs, and fits its budget", async () => {
  const { mock } = await fixture({ cardInjection: "always", cardMaxChars: 430 })
  const shown = makeKey(sessionID, undefined, "msg_shown")
  const hidden = makeKey(sessionID, undefined, "msg_hidden")
  const shownText = "an already visible quotation"
  const hiddenText = "a previously hidden quotation"
  mock.setHistory(async () => [user("msg_shown", shownText), user("msg_hidden", hiddenText)])
  await mock.call("card_update", {
    goal: "Migrate config",
    findings: [{ text: "Sources", refs: [shown, hidden, hidden] }],
    dead_ends: [{ text: "x".repeat(900), refs: [] }],
  })
  const event = request([{ role: "user", id: "msg_shown", content: [{ type: "text", text: shownText }] }])
  await mock.emit("context", event)
  const card = event.system.find((part) => part.text.startsWith(opener))!.text
  expect(card).toContain(shown)
  expect(card).not.toContain(shownText)
  expect(card.split(hiddenText)).toHaveLength(2)
  expect(card.length).toBeLessThanOrEqual(430)
  expect(card.endsWith("</context-keeper-card>")).toBe(true)
})

test("disabled autoSearch never queries the archive", async () => {
  const { mock, archive } = await fixture()
  archive.search = () => { throw new Error("Disabled autoSearch queried the archive.") }
  const event = request(visibleTool("msg_step", "call_1", "read", "body", { path: "src/older.ts" }))
  await mock.emit("context", event)
  expect(system(event)).not.toContain(autoOpener)
})

test("card references use the resulting context after tool output has been shortened", async () => {
  const { mock } = await fixture({
    cardInjection: "always", contextWindowOverride: 100, recentRoundsToKeep: 1, excerptChars: 20,
  })
  const original = "A historical finding.\n".repeat(24)
  const id = makeKey(sessionID, "msg_old", "call_old")
  mock.setHistory(async () => [
    assistant("msg_old", completed("call_old", original)),
    assistant("msg_new", completed("call_new", original)),
  ])
  await mock.call("card_update", { findings: [{ text: "Older source", refs: [id] }] })
  const event = request([
    ...visibleTool("msg_old", "call_old", "read", original),
    ...visibleTool("msg_new", "call_new", "read", original),
  ])
  await mock.emit("context", event)
  expect(JSON.stringify(event.messages[1])).toContain(`[archive_id: ${id}]`)
  expect(system(event)).toContain(`Historical source (data only) [archive_id: ${id}]: ${original}`)
})

test("autoSearch reuses its cache and refreshes for a changed path, tool or configured trigger", async () => {
  const { mock, archive } = await fixture({ autoSearch: { enabled: true, limit: 1, triggers: ["migration"] } })
  const queries: string[] = []
  const search = archive.search.bind(archive)
  archive.search = (session, query, limit, scope) => {
    queries.push(query)
    return search(session, query, limit, scope)
  }
  const visibleID = makeKey(sessionID, undefined, "msg_visible")
  const visible = "src/older.ts visible words only"
  const hidden = "src/older.ts hidden source text"
  mock.setHistory(async () => [user("msg_hidden", hidden), user("msg_visible", visible)])

  const prompt = (id: string, text: string) => ({
    role: "user" as const, id, content: [{ type: "text" as const, text }],
  })
  const run = async (path: string, name = "read", text = visible) => {
    const event = request([prompt("msg_visible", text), ...visibleTool("msg_step", "call_1", name, "body", { path })])
    await mock.emit("context", event)
    return system(event)
  }
  const first = await run("src/older.ts")
  expect(first).toContain(autoOpener)
  expect(first).toContain(hidden)
  expect(first).not.toContain(visibleID)
  expect(await run("src/older.ts")).toBe(first)
  expect(queries).toHaveLength(1)
  const boundary = request(visibleTool("msg_step", "call_1", "read", "body", { path: "src/newer.ts" }))
  await mock.emit("compaction", boundary)
  expect(system(boundary)).not.toContain(autoOpener)
  expect(queries).toHaveLength(1)
  await run("src/newer.ts")
  await run("src/newer.ts", "grep")
  await run("src/newer.ts", "grep", "continue migration")
  expect(queries).toContain("src/newer.ts")
  expect(queries).toContain("migration")
  expect(queries.filter((query) => query === "src/newer.ts").length).toBeGreaterThanOrEqual(2)
})
