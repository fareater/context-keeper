import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync } from "node:fs"
import { dirname } from "node:path"
import { parseCardUpdate, type TaskCard } from "./card.ts"
import { defaultConfig } from "./config.ts"
import type { ArchiveRecord, Logger, SearchHit, SearchScope } from "./types.ts"

export type SqlValue = string | number | null | Uint8Array

export interface Db {
  run(sql: string, ...args: SqlValue[]): number
  get<T>(sql: string, ...args: SqlValue[]): T | undefined
  all<T>(sql: string, ...args: SqlValue[]): T[]
  close(): void
}

export type DbOpener = (path: string) => Db
type DbLoader = () => Promise<DbOpener | undefined>
type SearchMode = "fts5" | "like"
type SavedReplacement = { text: string; contentHash: string }

export class EmptySearchQuery extends Error {
  constructor() {
    super("Search query has no searchable terms.")
  }
}

export function makeKey(
  sessionID: string,
  assistantMessageID: string | undefined,
  toolCallIDOrMessageID: string,
): string {
  const partID = assistantMessageID === undefined
    ? toolCallIDOrMessageID
    : JSON.stringify([assistantMessageID, toolCallIDOrMessageID])
  return sha256(`${sessionID}:${partID}`)
}

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

export async function loadSqlite(): Promise<DbOpener | undefined> {
  try {
    const { Database } = await import("bun:sqlite")
    new Database(":memory:").close()
    return (path) => {
      const db = new Database(path)
      return {
        run: (sql, ...args) => Number(db.query(sql).run(...args).changes),
        get: <T>(sql: string, ...args: SqlValue[]) => (db.query(sql).get(...args) ?? undefined) as T | undefined,
        all: <T>(sql: string, ...args: SqlValue[]) => db.query(sql).all(...args) as T[],
        close: () => db.close(),
      }
    }
  } catch {
    // При недоступном bun:sqlite пробуем встроенный SQLite Node.js.
  }

  try {
    const { DatabaseSync } = await import("node:sqlite")
    new DatabaseSync(":memory:").close()
    return (path) => {
      const db = new DatabaseSync(path)
      return {
        run: (sql, ...args) => Number(db.prepare(sql).run(...args).changes),
        get: <T>(sql: string, ...args: SqlValue[]) => db.prepare(sql).get(...args) as T | undefined,
        all: <T>(sql: string, ...args: SqlValue[]) => db.prepare(sql).all(...args) as T[],
        close: () => db.close(),
      }
    }
  } catch {
    return undefined
  }
}

function privateFile(path: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  try {
    closeSync(openSync(path, "wx", 0o600))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    if (!lstatSync(path).isFile()) throw new Error("Archive path is not a regular file.")
  }
  if (process.platform !== "win32") chmodSync(path, 0o600)
}

function probeFts(open: DbOpener): boolean {
  const db = open(":memory:")
  try {
    db.run("CREATE VIRTUAL TABLE probe USING fts5(content)")
    return true
  } catch (error) {
    if (error instanceof Error && /no such module:\s*fts5\b/i.test(error.message)) return false
    throw error
  } finally {
    db.close()
  }
}

const triggerNames = ["records_fts_ai", "records_fts_ad", "records_fts_au"] as const

function migrate(db: Db, fts: boolean, busyTimeoutMs: number) {
  db.run(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
  db.get("PRAGMA journal_mode = WAL")
  db.run("BEGIN IMMEDIATE")
  try {
    db.run(`CREATE TABLE IF NOT EXISTS records (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT UNIQUE NOT NULL,
      session_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('user', 'tool')),
      tool TEXT,
      ref_key TEXT,
      content TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`)
    db.run("CREATE INDEX IF NOT EXISTS records_session_id ON records(session_id)")
    db.run(`CREATE TABLE IF NOT EXISTS cards (
      session_id TEXT PRIMARY KEY NOT NULL,
      json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      inject_flag INTEGER NOT NULL DEFAULT 0
    )`)
    db.run(`CREATE TABLE IF NOT EXISTS replaced_parts (
      part_key TEXT PRIMARY KEY NOT NULL,
      record_id TEXT NOT NULL REFERENCES records(id),
      replacement TEXT NOT NULL
    )`)

    if (fts) {
      // seq — стабильный rowid для внешнего индекса. После LIKE индекс может отставать.
      const schema = db.all<{ name: string }>(`
        SELECT name FROM sqlite_schema WHERE name IN ('records_fts', ?, ?, ?)
      `, ...triggerNames)

      db.run(`CREATE VIRTUAL TABLE IF NOT EXISTS records_fts USING fts5(
        content, tool, ref_key, content='records', content_rowid='seq', tokenize='unicode61'
      )`)
      db.run(`CREATE TRIGGER IF NOT EXISTS records_fts_ai AFTER INSERT ON records BEGIN
        INSERT INTO records_fts(rowid, content, tool, ref_key)
        VALUES (new.seq, new.content, new.tool, new.ref_key);
      END`)
      db.run(`CREATE TRIGGER IF NOT EXISTS records_fts_ad AFTER DELETE ON records BEGIN
        INSERT INTO records_fts(records_fts, rowid, content, tool, ref_key)
        VALUES ('delete', old.seq, old.content, old.tool, old.ref_key);
      END`)
      db.run(`CREATE TRIGGER IF NOT EXISTS records_fts_au AFTER UPDATE ON records BEGIN
        INSERT INTO records_fts(records_fts, rowid, content, tool, ref_key)
        VALUES ('delete', old.seq, old.content, old.tool, old.ref_key);
        INSERT INTO records_fts(rowid, content, tool, ref_key)
        VALUES (new.seq, new.content, new.tool, new.ref_key);
      END`)
      if (schema.length !== 4) {
        db.run("INSERT INTO records_fts(records_fts) VALUES ('rebuild')")
      }
    } else {
      for (const trigger of triggerNames) db.run(`DROP TRIGGER IF EXISTS ${trigger}`)
    }

    db.run("COMMIT")
  } catch (error) {
    db.run("ROLLBACK")
    throw error
  }
}

export async function openArchive(
  path: string,
  log: Logger,
  load: DbLoader = loadSqlite,
  busyTimeoutMs = defaultConfig.sqliteBusyTimeoutMs,
): Promise<Archive | undefined> {
  let db: Db | undefined
  try {
    const open = await load()
    if (!open) {
      log.warn("[context-keeper] archive unavailable: neither bun:sqlite nor node:sqlite is available")
      return
    }
    const fts = probeFts(open)
    if (path !== ":memory:") privateFile(path)
    db = open(path)
    migrate(db, fts, busyTimeoutMs)
    return new Archive(db, fts ? "fts5" : "like", log)
  } catch (error) {
    try {
      db?.close()
    } catch {
      // Ошибка закрытия не должна скрывать причину отказа при открытии.
    }
    const message = error instanceof Error ? error.message : String(error)
    log.warn(`[context-keeper] archive unavailable: ${message}`)
    return undefined
  }
}

export class Archive {
  private readonly warned = new Set<string>()
  private closed = false

  constructor(
    private readonly db: Db,
    readonly mode: SearchMode,
    private readonly log: Logger,
  ) {}

  ids(sessionID: string): string[] {
    return this.db.all<{ id: string }>(
      "SELECT id FROM records WHERE session_id = ?",
      sessionID,
    ).map(({ id }) => id)
  }

  save(record: ArchiveRecord): boolean {
    const lookup = "SELECT content_hash FROM records WHERE id = ?"
    let existing = this.db.get<{ content_hash: string }>(lookup, record.id)
    const hash = sha256(record.content)

    if (!existing) {
      const inserted = this.db.run(
        `INSERT OR IGNORE INTO records
          (id, session_id, kind, tool, ref_key, content, content_hash, created_at)
         VALUES (?, ?, ?, ?, ?, CAST(? AS TEXT), ?, ?)`,
        record.id, record.sessionID, record.kind, record.tool, record.refKey,
        Buffer.from(record.content, "utf8"), hash, Date.now(),
      )
      if (inserted === 1) return true
      existing = this.db.get<{ content_hash: string }>(lookup, record.id)
      if (!existing) throw new Error(`Archive write not confirmed: ${record.id}`)
    }

    if (existing.content_hash !== hash && !this.warned.has(record.id)) {
      this.warned.add(record.id)
      this.log.warn(
        `[context-keeper] content mismatch ${record.id}: stored=${existing.content_hash} incoming=${hash}`,
      )
    }
    return false
  }

  read(sessionID: string, id: string, scope: SearchScope): string | undefined {
    const filter = scope === "session" ? " AND session_id = ?" : ""
    const args = scope === "session" ? [id, sessionID] : [id]
    // Читаем UTF-8 как BLOB, чтобы строковый интерфейс драйвера не обрезал NUL.
    const row = this.db.get<{ bytes: Uint8Array }>(
      `SELECT CAST(content AS BLOB) AS bytes FROM records WHERE id = ?${filter}`,
      ...args,
    )
    return row === undefined ? undefined : Buffer.from(row.bytes).toString("utf8")
  }

  updateTaskCard(sessionID: string, patch: Partial<TaskCard>): void {
    this.db.run(`
      INSERT INTO cards (session_id, json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        json = json_patch(cards.json, excluded.json), updated_at = excluded.updated_at
    `, sessionID, JSON.stringify(patch), Date.now())
  }

  taskCard(sessionID: string): { card: Partial<TaskCard>; inject: boolean } | undefined {
    const row = this.db.get<{ json: string; inject_flag: number }>(
      "SELECT json, inject_flag FROM cards WHERE session_id = ?", sessionID,
    )
    return row && { card: parseCardUpdate(JSON.parse(row.json)), inject: row.inject_flag === 1 }
  }

  markCardForInjection(sessionID: string): void {
    this.db.run("UPDATE cards SET inject_flag = 1 WHERE session_id = ? AND inject_flag = 0", sessionID)
  }

  readTool(sessionID: string, id: string, tool: string): { text: string; refKey: string | null } | undefined {
    const row = this.db.get<{ bytes: Uint8Array; ref_key: string | null }>(
      `SELECT CAST(content AS BLOB) AS bytes, ref_key
       FROM records WHERE id = ? AND session_id = ? AND kind = 'tool' AND tool = ?`,
      id, sessionID, tool,
    )
    return row && { text: Buffer.from(row.bytes).toString("utf8"), refKey: row.ref_key }
  }

  replacements(sessionID: string): Map<string, SavedReplacement> {
    const rows = this.db.all<{ part_key: string; replacement: string; content_hash: string }>(`
      SELECT p.part_key, p.replacement, r.content_hash FROM records r
      JOIN replaced_parts p ON p.record_id = r.id WHERE r.session_id = ?
    `, sessionID)
    return new Map(rows.map(({ part_key, replacement, content_hash }) => [
      part_key, { text: replacement, contentHash: content_hash },
    ]))
  }

  saveReplacements(sessionID: string, replacements: ReadonlyMap<string, string>): Map<string, SavedReplacement> {
    this.db.run("BEGIN IMMEDIATE")
    try {
      for (const [id, text] of replacements) {
        this.db.run(`
          INSERT OR IGNORE INTO replaced_parts (part_key, record_id, replacement)
          SELECT id, id, ? FROM records WHERE id = ? AND session_id = ? AND kind = 'tool'
        `, text, id, sessionID)
      }
      const saved = this.replacements(sessionID)
      this.db.run("COMMIT")
      return saved
    } catch (error) {
      this.db.run("ROLLBACK")
      throw error
    }
  }

  search(
    sessionID: string,
    query: string,
    limit: number,
    scope: SearchScope,
  ): { mode: SearchMode; matches: SearchHit[] } {
    const tokens = [...new Set(query.match(/[\p{L}\p{N}\p{Co}]+/gu) ?? [])]
    if (tokens.length === 0) throw new EmptySearchQuery()
    if (tokens.length > 64) throw new RangeError("Search query has more than 64 distinct terms.")

    const filter = scope === "session" ? " AND r.session_id = ?" : ""
    const scopeArgs = scope === "session" ? [sessionID] : []

    if (this.mode === "fts5") {
      // MATCH принимает синтаксис FTS5, даже если выражение передано параметром.
      const match = tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(" ")
      const matches = this.db.all<SearchHit>(`
        SELECT r.id, r.tool, r.ref_key AS path,
          substr(snippet(records_fts, -1, '', '', '…', 20), 1, 400) AS fragment
        FROM records_fts JOIN records AS r ON r.seq = records_fts.rowid
        WHERE records_fts MATCH ?${filter}
        ORDER BY bm25(records_fts), r.seq DESC LIMIT ?
      `, match, ...scopeArgs, limit)
      return { mode: this.mode, matches }
    }

    const clause = "(r.content LIKE ? OR r.tool LIKE ? OR r.ref_key LIKE ?)"
    const patterns = tokens.flatMap((token) => {
      const pattern = `%${token}%`
      return [pattern, pattern, pattern]
    })
    const matches = this.db.all<SearchHit>(`
      SELECT r.id, r.tool, r.ref_key AS path,
        substr(r.content, max(1, instr(lower(r.content), lower(?)) - 80), 400) AS fragment
      FROM records AS r
      WHERE ${tokens.map(() => clause).join(" AND ")}${filter}
      ORDER BY r.seq DESC LIMIT ?
    `, tokens[0]!, ...patterns, ...scopeArgs, limit)
    return { mode: this.mode, matches }
  }

  close(): void {
    if (this.closed) return
    this.db.close()
    this.closed = true
  }
}
