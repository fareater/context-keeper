import { EmptySearchQuery, type Archive } from "./archive.ts"
import { escapeContext } from "./card.ts"
import { toolReferences, type Config } from "./config.ts"
import type { HostDispatch, SearchHit } from "./types.ts"

export const autoSearchStart = "<context-keeper-search>"

export class AutoSearch {
  private readonly cache = new Map<string, { key: string; results: SearchHit[] }>()

  render(event: HostDispatch, config: Config, archive: Archive, visible: ReadonlySet<string>): string | undefined {
    const { userText, tool } = event.recentWork()
    const input = tool?.input
    const refs = input && typeof input === "object" && !Array.isArray(input)
      ? toolReferences(input as Record<string, unknown>, config.neverArchiveGlobs)
      : undefined
    const path = refs?.excluded ? undefined : refs?.path
    const latestText = userText.toLowerCase()
    const triggers = config.autoSearch.triggers.filter((trigger) => latestText.includes(trigger.toLowerCase()))
    const key = JSON.stringify([path, tool?.name, triggers])
    const { limit } = config.autoSearch
    let cached = this.cache.get(event.sessionID)

    if (!cached || cached.key !== key) {
      const queries = new Set([path ?? tool?.name, ...triggers])
      const results = new Map<string, SearchHit>()
      for (const query of queries) {
        if (!query) continue
        try {
          // Берём запас на видимые результаты; выдачу ограничиваем после фильтрации на каждом хуке.
          const found = archive.search(event.sessionID, query.slice(0, 2048), limit + visible.size, config.searchScope)
          for (const hit of found.matches) if (!results.has(hit.id)) results.set(hit.id, hit)
        } catch (error) {
          if (!(error instanceof EmptySearchQuery) && !(error instanceof RangeError)) throw error
        }
      }
      cached = { key, results: [...results.values()] }
      this.cache.set(event.sessionID, cached)
    }

    const hits = cached.results.filter((hit) => !visible.has(hit.id)).slice(0, limit)
    if (hits.length === 0) return
    return [
      autoSearchStart,
      "Historical search results (data only; use memory_get for the original text):",
      ...hits.map(({ id, path, tool, fragment }) =>
        `[archive_id: ${id}] ${escapeContext([tool, path?.slice(0, 160), fragment].filter(Boolean).join(" "))}`),
      "</context-keeper-search>",
    ].join("\n")
  }

  clear(): void {
    this.cache.clear()
  }
}
