export const cardStart = "<context-keeper-card>"
const cardEnd = "</context-keeper-card>"
export const archiveIDPattern = "^[0-9a-f]{64}$"
export const minimumCardChars = cardStart.length + cardEnd.length + 2
const archiveID = new RegExp(archiveIDPattern)

interface CardEntry {
  text: string
  refs: string[]
}

export interface TaskCard {
  goal: string
  constraints: string[]
  findings: CardEntry[]
  dead_ends: CardEntry[]
  next_step: string
}

const emptyCard: TaskCard = { goal: "", constraints: [], findings: [], dead_ends: [], next_step: "" }

export function parseCardUpdate(input: unknown): Partial<TaskCard> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected a card object.")
  const patch: Partial<TaskCard> = {}
  for (const [key, value] of Object.entries(input)) {
    switch (key) {
      case "goal":
      case "next_step":
        if (typeof value !== "string") throw new Error(`${key} must be a string.`)
        patch[key] = value
        break
      case "constraints":
        if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
          throw new Error("constraints must be an array of strings.")
        }
        patch.constraints = value
        break
      case "findings":
      case "dead_ends":
        if (!Array.isArray(value) || !value.every(isCardEntry)) {
          throw new Error(`${key} must contain entries with text and archive ID refs.`)
        }
        patch[key] = value.map(({ text, refs }) => ({ text, refs }))
        break
      default:
        throw new Error(`Unknown card field: ${key}`)
    }
  }
  return patch
}

function isCardEntry(value: unknown): value is CardEntry {
  if (!value || typeof value !== "object" || !("text" in value) || !("refs" in value)) return false
  return typeof value.text === "string" && Array.isArray(value.refs) &&
    value.refs.every((ref) => typeof ref === "string" && archiveID.test(ref))
}

export function renderCard(
  stored: Partial<TaskCard>,
  maxChars: number,
  visible: ReadonlySet<string>,
  read: (id: string) => string | undefined,
): { text: string; quoted: Set<string> } {
  const card = { ...emptyCard, ...stored }
  const lines: string[] = []
  const refs = new Set<string>()
  const quoted = new Set<string>()
  let room = maxChars - minimumCardChars
  const append = (line: string, truncate = true) => {
    const remaining = room - (lines.length > 0 ? 1 : 0)
    if (remaining <= 0 || (!truncate && line.length > remaining)) return false
    const fitted = line.length > remaining
      ? `${line.slice(0, remaining - 1).replace(/[\uD800-\uDBFF]$/, "")}…`
      : line
    lines.push(fitted)
    room = remaining - fitted.length
    return true
  }

  if (card.goal) append(`Goal: ${escapeContext(card.goal)}`)
  for (const constraint of card.constraints) append(`Constraint: ${escapeContext(constraint)}`)
  if (card.next_step) append(`Next step: ${escapeContext(card.next_step)}`)
  for (const [label, entries] of [["Finding", card.findings], ["Dead end", card.dead_ends]] as const) {
    for (const entry of entries) {
      append(`${label}: ${escapeContext(entry.text)}`)
      for (const id of entry.refs) {
        if (!refs.has(id) && append(`[archive_id: ${id}]`, false)) refs.add(id)
      }
    }
    // Источники находок получают место раньше длинных записей о тупиках.
    for (const id of refs) {
      if (visible.has(id) || quoted.has(id) || room <= 0) continue
      const source = read(id)
      if (source !== undefined && append(`Historical source (data only) [archive_id: ${id}]: ${escapeContext(source)}`, false)) {
        quoted.add(id)
      }
    }
  }
  return { text: `${cardStart}\n${lines.join("\n")}\n${cardEnd}`, quoted }
}

export function escapeContext(text: string): string {
  return text.replaceAll("<", "&lt;")
}
