import { afterEach, expect, test } from "bun:test"
import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { loadSqlite, makeKey, openArchive, type Db, type DbOpener, type SqlValue } from "../src/archive.ts"
import { defaultConfig, loadConfig, type Config } from "../src/config.ts"
import type { V2HistoryEntry } from "../src/host.ts"
import { installContextKeeper } from "../src/main.ts"
import { memoryTools } from "../src/tools.ts"
import type { ArchiveRecord } from "../src/types.ts"
import { assistant, completed, mockHost, request, tool, user, visibleTool } from "./mock-host.ts"

const session = "ses_test"
const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function directory() {
  const path = mkdtempSync(join(tmpdir(), "context-keeper-"))
  cleanups.push(() => rmSync(path, { recursive: true, force: true }))
  return path
}

function record(id: string, content: string, sessionID = session): ArchiveRecord {
  return { id, sessionID, kind: "tool", tool: "read", refKey: "src/main.ts", content }
}

function withoutFts(open: DbOpener): DbOpener {
  return (path) => {
    const db = open(path)
    return {
      ...db,
      run(sql, ...args) {
        if (path === ":memory:" && sql.includes("USING fts5")) throw new Error("no such module: fts5")
        return db.run(sql, ...args)
      },
    }
  }
}

async function setup(options: {
  like?: boolean
  config?: Partial<Config>
  wrap?: (db: Db) => Db
} = {}) {
  const dir = directory()
  const path = join(dir, "memory.sqlite")
  const warnings: string[] = []
  const diagnostics: string[] = []
  const log = {
    warn(message: string) { warnings.push(message) },
    debug(message: string) { diagnostics.push(message) },
  }
  const config = { ...defaultConfig, ...options.config, archivePath: path }
  const open = await loadSqlite()
  if (!open) throw new Error("The test suite requires SQLite.")
  const backend = options.like ? withoutFts(open) : open
  const archive = await openArchive(path, log, async () => (file) => {
    const db = backend(file)
    return options.wrap?.(db) ?? db
  }, config.sqliteBusyTimeoutMs)
  if (!archive) throw new Error(warnings.join("\n"))
  cleanups.push(() => archive.close())

  const mock = mockHost(dir)
  const start = async () => {
    cleanups.push(await installContextKeeper(mock.host, config, archive, log))
  }
  return { archive, mock, path, warnings, diagnostics, log, open, start }
}

test("archive key uses the assistant step and call; user key uses message ID alone", () => {
  const expected = createHash("sha256").update('ses_test:["msg_step","call_1"]').digest("hex")
  expect(makeKey(session, "msg_step", "call_1")).toBe(expected)
  expect(makeKey(session, "msg_other", "call_1")).not.toBe(expected)
  expect(makeKey(session, undefined, "msg_user")).toBe(
    createHash("sha256").update("ses_test:msg_user").digest("hex"),
  )
})

test("memory_get returns exact UTF-8 bytes after reopening, including 5 MiB and empty text", async () => {
  const { archive, path, log } = await setup()
  const payloads = ["строка 🚀  \r\nстрока\t \r\n\0tail  ", "", "x".repeat(5 * 1024 * 1024)]
  const ids = payloads.map((_, index) => makeKey(session, "msg_step", `call_${index}`))
  for (const [index, text] of payloads.entries()) archive.save(record(ids[index]!, text))
  archive.close()

  const reopened = await openArchive(path, log)
  if (!reopened) throw new Error("Could not reopen archive.")
  cleanups.push(() => reopened.close())
  const get = memoryTools(reopened, "session", log).find(({ name }) => name === "memory_get")!
  for (const [index, original] of payloads.entries()) {
    expect(Buffer.from(get.execute({ id: ids[index] }, session).content).equals(Buffer.from(original))).toBe(true)
  }
})

for (const mode of ["fts5", "like"] as const) {
  test(`${mode}: searches content, path and symbol once per record, including after reopen`, async () => {
    const { archive, path, log, open } = await setup({ like: mode === "like" })
    expect(archive.mode).toBe(mode)
    const id = makeKey(session, "msg_step", "call_1")
    const row = record(id, 'migration fixture; my-func; say "hi"; a.b*c')
    archive.save(row)
    archive.save(row)
    for (const query of ["migration fixture", "src/main.ts", "my-func", 'say "hi"', "a.b*c"]) {
      const result = archive.search(session, query, 5, "session")
      expect(result.mode).toBe(mode)
      expect(result.matches).toHaveLength(1)
      expect(result.matches[0]).toMatchObject({ id, tool: "read", path: "src/main.ts" })
      expect(result.matches[0]?.fragment.length).toBeGreaterThan(0)
    }
    expect(archive.ids(session)).toEqual([id])

    const raw = open(path)
    try {
      if (mode === "fts5") {
        expect(raw.get<{ count: number }>(
          "SELECT count(*) AS count FROM records_fts WHERE records_fts MATCH 'migration'",
        )?.count).toBe(1)
      } else {
        expect(raw.get("SELECT name FROM sqlite_schema WHERE name LIKE 'records_fts%'")).toBeUndefined()
      }
    } finally {
      raw.close()
    }

    archive.close()
    const reopen = await openArchive(path, log, async () => mode === "like" ? withoutFts(open) : open)
    if (!reopen) throw new Error("Could not reopen archive.")
    cleanups.push(() => reopen.close())
    expect(reopen.search(session, "migration", 5, "session").matches.map((hit) => hit.id)).toEqual([id])
  })
}

test("FTS5 rebuild indexes LIKE writes on first activation and after a mode switch", async () => {
  const { archive, path, log, open } = await setup({ like: true })
  const first = makeKey(session, "msg_step", "first")
  const second = makeKey(session, "msg_step", "second")
  archive.save(record(first, "needle one"))
  archive.close()

  const indexed = await openArchive(path, log)
  if (!indexed) throw new Error("Could not enable FTS5.")
  cleanups.push(() => indexed.close())
  expect(indexed.mode).toBe("fts5")
  expect(indexed.search(session, "needle", 5, "session").matches.map(({ id }) => id)).toEqual([first])
  indexed.close()

  const like = await openArchive(path, log, async () => withoutFts(open))
  if (!like) throw new Error("Could not reopen in LIKE mode.")
  cleanups.push(() => like.close())
  like.save(record(second, "needle two"))
  like.close()

  const rebuilt = await openArchive(path, log)
  if (!rebuilt) throw new Error("Could not reopen in FTS5 mode.")
  cleanups.push(() => rebuilt.close())
  expect(new Set(rebuilt.search(session, "needle", 5, "session").matches.map(({ id }) => id)))
    .toEqual(new Set([first, second]))
})

test("FTS5 triggers remove old terms on UPDATE and DELETE", async () => {
  const { archive, path, open } = await setup()
  const id = makeKey(session, "msg_step", "call_1")
  archive.save(record(id, "oldterm"))
  const raw = open(path)
  try {
    raw.run("UPDATE records SET content = ? WHERE id = ?", "newterm", id)
    expect(archive.search(session, "oldterm", 5, "session").matches).toHaveLength(0)
    expect(archive.search(session, "newterm", 5, "session").matches).toHaveLength(1)
    raw.run("DELETE FROM records WHERE id = ?", id)
    expect(archive.search(session, "newterm", 5, "session").matches).toHaveLength(0)
  } finally {
    raw.close()
  }
})

test("empty search is explained and scope applies to both memory tools", async () => {
  const { archive, log } = await setup()
  const id = makeKey("ses_other", "msg_step", "call_1")
  archive.save(record(id, "foreign-scope body", "ses_other"))
  const [get, search] = memoryTools(archive, "session", log)
  expect(search!.execute({ query: ' ".*" ' }, session).content).toContain("no searchable terms")
  expect(get!.execute({ id }, session).content).toContain("not found")
  expect(JSON.parse(search!.execute({ query: "foreign" }, session).content).matches).toEqual([])

  const [anyGet, anySearch] = memoryTools(archive, "all", log)
  expect(anyGet!.execute({ id }, session).content).toBe("foreign-scope body")
  expect(JSON.parse(anySearch!.execute({ query: "foreign" }, session).content).matches[0].id).toBe(id)
})

test("no SQLite backend warns once and keeps the tools and hooks usable", async () => {
  const dir = directory()
  const warnings: string[] = []
  const log = { warn: (message: string) => { warnings.push(message) } }
  const archive = await openArchive(join(dir, "archive.sqlite"), log, async () => undefined)
  expect(archive).toBeUndefined()
  const mock = mockHost(dir)
  cleanups.push(await installContextKeeper(mock.host, defaultConfig, archive, log))
  await mock.emit("context", request([]))
  await mock.emit("compaction", request([]))
  expect(mock.reads).toBe(0)
  expect(await mock.call("memory_search", { query: "test" })).toContain("unavailable")
  expect(await mock.call("memory_get", { id: "a".repeat(64) })).toContain("unavailable")
  expect(warnings).toHaveLength(1)
})

test("config applies defaults and warns about unknown fields", () => {
  const dir = directory()
  const warnings: string[] = []
  const log = { warn: (message: string) => { warnings.push(message) } }
  expect(loadConfig(dir, log)).toMatchObject({
    searchScope: "session", debugHooks: false, historyReadTimeoutMs: 2000, sqliteBusyTimeoutMs: 1000,
  })
  mkdirSync(join(dir, ".opencode"))
  writeFileSync(join(dir, ".opencode", "context-keeper.json"), JSON.stringify({
    searchScope: "all", archivePath: "other.sqlite", unused: true, debugHooks: true,
    historyReadTimeoutMs: 3000, sqliteBusyTimeoutMs: 900,
  }))
  expect(loadConfig(dir, log)).toMatchObject({
    searchScope: "all", archivePath: join(dir, "other.sqlite"), debugHooks: true,
    historyReadTimeoutMs: 3000, sqliteBusyTimeoutMs: 900,
  })
  expect(warnings[0]).toContain("unused")
})

test("config rejects non-positive, fractional and misordered timeouts", () => {
  const dir = directory()
  mkdirSync(join(dir, ".opencode"))
  const path = join(dir, ".opencode", "context-keeper.json")
  for (const config of [{ historyReadTimeoutMs: 1000 }, { sqliteBusyTimeoutMs: 2001 }]) {
    writeFileSync(path, JSON.stringify(config))
    expect(() => loadConfig(dir, console)).toThrow("sqliteBusyTimeoutMs must be less than historyReadTimeoutMs")
  }
  for (const config of [{ sqliteBusyTimeoutMs: 0 }, { historyReadTimeoutMs: 2000.5 }]) {
    writeFileSync(path, JSON.stringify(config))
    expect(() => loadConfig(dir, console)).toThrow("positive integer")
  }
})

test("registration is synchronous, does not touch SQLite, and omits auxiliary hooks", async () => {
  let check = () => {}
  const fixture = await setup({
    wrap: (db) => ({
      ...db,
      run(sql, ...args) { check(); return db.run(sql, ...args) },
      get<T>(sql: string, ...args: SqlValue[]) { check(); return db.get<T>(sql, ...args) },
      all<T>(sql: string, ...args: SqlValue[]) { check(); return db.all<T>(sql, ...args) },
    }),
  })
  check = () => {
    if (fixture.mock.inTransform) throw new Error("SQLite accessed from tool transform.")
  }
  await fixture.start()
  expect([...fixture.mock.hooks.keys()]).toEqual(["context", "compaction"])
  fixture.mock.setHistory(async () => [user("msg_user", "do not archive auxiliary requests")])
  await fixture.mock.emit("title", request([]))
  await fixture.mock.emit("generate", request([]))
  expect(fixture.mock.reads).toBe(0)
  expect(fixture.archive.ids(session)).toEqual([])
})

test("history saves full terminal result, real user text, and distinct steps reusing a call ID", async () => {
  const { mock, start } = await setup()
  const text = "x".repeat(5 * 1024 * 1024) + "\r\nexact tail  "
  const id = makeKey(session, "msg_step", "same")
  let history: V2HistoryEntry[] = [
    user("msg_user", "keep old formats  \r\n"),
    assistant("msg_step",
      tool("same", { status: "streaming", input: "" }),
      tool("running", { status: "running", input: {}, metadata: {} }),
    ),
  ]
  mock.setHistory(async () => history)
  await start()
  await mock.emit("context", request([]))
  expect(await mock.call("memory_get", { id })).toContain("not found")
  expect(await mock.call("memory_get", { id: makeKey(session, "msg_step", "running") })).toContain("not found")

  history = [
    history[0]!,
    assistant("msg_step", completed("same", text)),
    assistant("msg_other", tool("same", {
      status: "error", input: {}, error: { type: "tool.execution", message: "failed  " },
      content: [{ type: "text", text: "details\r\n" }],
    })),
  ]
  await mock.emit("context", request([
    { role: "user", id: "msg_user", content: [{ type: "text", text: "projection with attachment" }] },
    ...visibleTool("msg_step", "same"),
    ...visibleTool("msg_other", "same"),
  ]))
  const restored = await mock.call("memory_get", { id })
  expect(typeof restored === "string" && Buffer.from(restored).equals(Buffer.from(text))).toBe(true)
  expect(await mock.call("memory_get", { id: makeKey(session, undefined, "msg_user") })).toBe("keep old formats  \r\n")
  expect(await mock.call("memory_get", { id: makeKey(session, "msg_other", "same") })).toBe("failed  \ndetails\r\n")
})

test("protected paths are skipped and raw commands are not stored as references", async () => {
  const { mock, archive, start } = await setup()
  const dir = directory()
  await start()
  mock.setHistory(async () => [assistant(
    "msg_step",
    completed("env", "secret", { path: join(dir, ".env.local") }),
    completed("pem", "secret", { path: join(dir, "cert.pem") }),
    completed("shell", "secret", { command: `cat "${join(dir, "fixture dir", "api.key")}"` }, "shell"),
    completed("ordinary", "safe", { path: "src/main.ts" }),
    completed("command-only", "command output", { command: "example-command --option fixture" }, "shell"),
  )])
  await mock.emit("context", request([]))
  const commandID = makeKey(session, "msg_step", "command-only")
  expect(archive.ids(session)).toEqual([makeKey(session, "msg_step", "ordinary"), commandID])
  expect(archive.readTool(session, commandID, "shell")).toEqual({ text: "command output", refKey: null })
})

test("excluded and textless results take the fast path on a repeated dispatch", async () => {
  const { mock, archive, start } = await setup()
  await start()
  mock.setHistory(async () => [
    assistant("msg_protected", completed("protected", "secret", { path: ".env.local" })),
    assistant("msg_file", tool("file", {
      status: "completed", input: {},
      content: [{ type: "file", uri: pathToFileURL(join(tmpdir(), "example.png")).href, mime: "image/png" }],
    })),
  ])
  const event = request([...visibleTool("msg_protected", "protected"), ...visibleTool("msg_file", "file")])
  await mock.emit("context", event)
  expect(mock.reads).toBe(1)
  await mock.emit("context", event)
  expect(mock.reads).toBe(1)
  expect(archive.ids(session)).toEqual([])
})

test("seeded and newly saved keys bypass history on repeated dispatches", async () => {
  const { mock, archive, start } = await setup()
  const existing = makeKey(session, "msg_step", "old")
  archive.save(record(existing, "old"))
  await start()
  mock.setHistory(async () => [assistant("msg_step", completed("old", "old"), completed("new", "new"))])

  await mock.emit("context", request(visibleTool("msg_step", "old")))
  expect(mock.reads).toBe(0)
  await mock.emit("context", request(visibleTool("msg_step", "new")))
  await mock.emit("context", request(visibleTool("msg_step", "new")))
  expect(mock.reads).toBe(1)
})

test("the archive seeds IDs with exactly one SELECT per session", async () => {
  const seeded: SqlValue[] = []
  const { mock, start } = await setup({
    wrap: (db) => ({
      ...db,
      all<T>(sql: string, ...args: SqlValue[]) {
        if (/SELECT id FROM records WHERE session_id = \?/.test(sql)) seeded.push(args[0]!)
        return db.all<T>(sql, ...args)
      },
    }),
  })
  await start()
  for (const sessionID of [session, session, "ses_other", session, "ses_other"]) {
    await mock.emit("context", request([], sessionID))
    await mock.emit("compaction", request([], sessionID))
  }
  expect(seeded).toEqual([session, "ses_other"])
})

test("debugHooks is silent by default and emits one diagnostic per enabled hook", async () => {
  const silent = await setup()
  await silent.start()
  await silent.mock.emit("context", request([]))
  await silent.mock.emit("compaction", request([]))
  expect(silent.diagnostics).toEqual([])
  expect(silent.warnings).toEqual([])

  const enabled = await setup({ config: { debugHooks: true } })
  await enabled.start()
  enabled.mock.setHistory(async () => [assistant("msg_step", completed("call", "body"))])
  const event = request(visibleTool("msg_step", "call"))
  await enabled.mock.emit("context", event)
  await enabled.mock.emit("context", event)
  await enabled.mock.emit("compaction", request(visibleTool(undefined, "call")))
  expect(enabled.diagnostics).toHaveLength(3)

  const entries = enabled.diagnostics.map((line) => JSON.parse(line.slice(line.indexOf("{"))))
  expect(entries).toMatchObject([
    { hook: "context", sessionID: session, visibleParts: 1, fastPath: "miss", ran: true, busy: false,
      waited: false, saved: 1, durationMs: expect.any(Number) },
    { hook: "context", sessionID: session, visibleParts: 1, fastPath: "hit", ran: false, busy: false,
      waited: false, saved: 0, durationMs: expect.any(Number) },
    { hook: "compaction", sessionID: session, visibleParts: 1, fastPath: "no-ids", ran: true, busy: false,
      waited: false, saved: 0, durationMs: expect.any(Number) },
  ])
})

test("compaction reads history without IDs, reports a cold conflict once, and saves unseen results", async () => {
  const { mock, archive, warnings, start } = await setup()
  const id = makeKey(session, "msg_step", "old")
  const newID = makeKey(session, "msg_step", "new")
  await start()
  await mock.emit("context", request([]))
  archive.save(record(id, "original"))
  mock.setHistory(async () => [assistant("msg_step", completed("old", "changed"), completed("new", "new body"))])

  const event = request(visibleTool(undefined, "old"))
  const before = structuredClone(event)
  await mock.emit("compaction", event)
  await mock.emit("compaction", event)

  expect(event).toEqual(before)
  expect(warnings).toHaveLength(1)
  expect(warnings[0]).toContain(id)
  for (const content of ["original", "changed"]) {
    expect(warnings[0]).toContain(createHash("sha256").update(content).digest("hex"))
  }
  expect(await mock.call("memory_get", { id })).toBe("original")
  expect(await mock.call("memory_get", { id: newID })).toBe("new body")
})

test("SQLite write failure leaves the event intact and does not cache the failed key", async () => {
  let fail = true
  const { mock, archive, warnings, start } = await setup({
    wrap: (db) => ({
      ...db,
      run(sql, ...args) {
        if (fail && sql.includes("INSERT OR IGNORE INTO records")) throw new Error("disk failure")
        return db.run(sql, ...args)
      },
    }),
  })
  await start()
  const id = makeKey(session, "msg_step", "call_1")
  mock.setHistory(async () => [assistant("msg_step", completed("call_1", "full body"))])
  const event = request(visibleTool("msg_step", "call_1"))
  const before = structuredClone(event)
  await mock.emit("context", event)
  expect(event).toEqual(before)
  expect(archive.ids(session)).toEqual([])
  expect(warnings[0]).toContain("disk failure")

  fail = false
  await mock.emit("context", event)
  expect(await mock.call("memory_get", { id })).toBe("full body")
})

const shortTimeouts = { historyReadTimeoutMs: 30, sqliteBusyTimeoutMs: 10 }

test("a never-settling history read releases the context hook and the next dispatch writes", async () => {
  const { mock, warnings, start } = await setup({ config: shortTimeouts })
  await start()
  mock.setHistory(() => new Promise(() => {}))
  await mock.emit("context", request([]))
  expect(warnings[0]).toContain("history read timed out")
  mock.setHistory(async () => [user("msg_next", "recovered")])
  await mock.emit("context", request([]))
  expect(await mock.call("memory_get", { id: makeKey(session, undefined, "msg_next") })).toBe("recovered")
}, 1_500)

test("a timed-out run cannot archive a late response", async () => {
  const { mock, archive, start } = await setup({ config: shortTimeouts })
  await start()
  const stale = Promise.withResolvers<V2HistoryEntry[]>()
  mock.setHistory(() => stale.promise)
  await mock.emit("context", request([]))

  const fresh = Promise.withResolvers<V2HistoryEntry[]>()
  mock.setHistory(() => fresh.promise)
  const next = mock.emit("context", request([]))
  stale.resolve([user("msg_stale", "must not be recorded")])
  fresh.resolve([user("msg_fresh", "keep")])
  await next
  expect(archive.ids(session)).toEqual([makeKey(session, undefined, "msg_fresh")])
}, 1_500)

test("context skips a busy run and compaction waits for timeout before reading its own history", async () => {
  const { mock, archive, warnings, diagnostics, start } = await setup({
    config: { ...shortTimeouts, debugHooks: true },
  })
  await start()
  mock.setHistory(() => new Promise(() => {}))
  const first = mock.emit("context", request([]))
  await mock.emit("context", request([]))
  expect(mock.reads).toBe(1)

  mock.setHistory(async () => [user("msg_compaction", "important requirement")])
  const boundary = mock.emit("compaction", request([]))
  expect(mock.reads).toBe(1)
  await Promise.all([first, boundary])
  expect(warnings[0]).toContain("history read timed out (context")
  expect(mock.reads).toBe(2)
  expect(archive.ids(session)).toEqual([makeKey(session, undefined, "msg_compaction")])
  const entries = diagnostics.map((line) => JSON.parse(line.slice(line.indexOf("{"))))
  expect(entries).toHaveLength(3)
  expect(entries).toContainEqual(expect.objectContaining({ hook: "context", busy: true, ran: false, waited: false }))
  expect(entries).toContainEqual(expect.objectContaining({ hook: "compaction", busy: true, ran: true, waited: true }))
}, 1_500)
