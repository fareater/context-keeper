import { Buffer } from "node:buffer"
import { makeKey, sha256, type Archive } from "./archive.ts"
import { toolReferences, type Config } from "./config.ts"
import type { HostRequest, VisibleTool } from "./types.ts"

const tools = new Set(["read", "grep", "glob"])

export function compactRequest(
  request: HostRequest,
  sessionID: string,
  archive: Archive,
  config: Config,
  contextWindow: number,
  extraSystem: readonly string[] = [],
): ReadonlyMap<VisibleTool, string> | undefined {
  const { toolResults, rounds } = request
  if (!toolResults.some((part) => tools.has(part.name))) return

  const saved = archive.replacements(sessionID)
  let characters = request.characters(extraSystem)
  const characterBudget = contextWindow * config.contextBudgetRatio *
    config.budgetSafetyMargin * config.charsPerToken
  if (saved.size === 0 && characters <= characterBudget) return

  const counts = new Map<string, number>()
  const last = new Map<string, VisibleTool>()
  const keys = new Map<VisibleTool, string>()
  for (const part of toolResults) {
    last.set(part.name, part)
    if (!part.identity) continue
    const key = makeKey(sessionID, part.identity.assistantMessageID, part.identity.id)
    keys.set(part, key)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }

  const replacements = new Map<VisibleTool, string>()
  const pending = new Map<string, string>()
  const candidates: { part: VisibleTool; id: string }[] = []
  for (const [part, id] of keys) {
    if (!tools.has(part.name) || counts.get(id) !== 1) continue
    const input = part.input
    if (typeof input === "object" && input !== null &&
        toolReferences(input as Record<string, unknown>, config.neverArchiveGlobs).excluded) continue
    const replacement = saved.get(id)
    if (replacement) {
      const current = part.result()
      if (!current || sha256(current.text) !== replacement.contentHash) continue
      characters -= savedCharacters(current.text, replacement.text)
      replacements.set(part, replacement.text)
    } else if (part.round < rounds - config.recentRoundsToKeep && last.get(part.name) !== part) {
      candidates.push({ part, id })
    }
  }

  for (const { part, id } of candidates) {
    if (characters <= characterBudget) break
    const current = part.result()
    if (!current || (current.status === "error" && Buffer.byteLength(current.text) <= config.maxErrorBytes)) continue
    const original = archive.readTool(sessionID, id, part.name)
    // Ссылка должна вести именно к тому тексту, который убирается из запроса.
    if (!original || original.text !== current.text) continue
    const marker = `[archive_id: ${id}]`
    const text = current.status === "error"
      ? errorExcerpt(original.text, config.maxErrorBytes, marker)
      : completedExcerpt(original.text, part.name, original.refKey, config.excerptChars, marker)
    const savings = savedCharacters(original.text, text)
    if (savings <= 0) continue
    characters -= savings
    pending.set(id, text)
  }

  if (pending.size) {
    const confirmed = archive.saveReplacements(sessionID, pending)
    for (const { part, id } of candidates) {
      if (!pending.has(id)) continue
      const replacement = confirmed.get(id)
      if (!replacement) throw new Error(`Replacement not saved: ${id}`)
      replacements.set(part, replacement.text)
    }
  }

  return replacements
}

function savedCharacters(before: string, after: string): number {
  return JSON.stringify(before).length - JSON.stringify(after).length
}

function completedExcerpt(text: string, tool: string, refKey: string | null, limit: number, marker: string) {
  const reference = refKey?.replace(/[\r\n]+/g, " ").slice(0, 160)
  const lines = text.split(/\r\n|\n|\r/).length
  const excerpt = text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "")
  const header = `${tool}${reference ? ` ${reference}` : ""} (${Buffer.byteLength(text)} bytes, ${lines} lines)`
  return [header, excerpt, marker].join("\n")
}

function errorExcerpt(text: string, maxBytes: number, marker: string) {
  const lines = text.split(/\r\n|\n|\r/)
  const headCount = lines.length > 40 ? 30 : Math.ceil(lines.length * 0.75)
  const tailCount = Math.min(10, lines.length - headCount)
  const head = lines.slice(0, headCount).join("\n")
  const tail = tailCount > 0 ? lines.slice(-tailCount).join("\n") : ""
  const excerpt = [head, "…", tail, marker].join("\n")
  if (savedCharacters(text, excerpt) > 0) return excerpt

  // shortcut: у длинной ошибки без переносов сохраняем начало и конец, до появления структурированного вывода.
  const span = Math.floor(Math.min(maxBytes, text.length) / 4)
  if (span === 0) return text
  const start = head.slice(0, span).replace(/[\uD800-\uDBFF]$/, "")
  const end = (tail || head).slice(-span).replace(/^[\uDC00-\uDFFF]/, "")
  return [start, "…", end, marker].join("\n")
}
