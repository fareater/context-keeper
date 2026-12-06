import { EmptySearchQuery, type Archive } from "./archive.ts"
import { archiveIDPattern, parseCardUpdate } from "./card.ts"
import type { HostTool, Logger, SearchScope } from "./types.ts"

export function memoryTools(
  archive: Archive | undefined,
  scope: SearchScope,
  log: Logger,
): readonly HostTool[] {
  const entries: HostTool["input"]["properties"][string] = {
    type: "array",
    items: {
      type: "object",
      properties: {
        text: { type: "string" },
        refs: { type: "array", items: { type: "string", pattern: archiveIDPattern } },
      },
      required: ["text", "refs"],
      additionalProperties: false,
    },
  }
  return [
    {
      name: "memory_get",
      description: "Retrieve the exact archived UTF-8 text by archive ID. Large records can fill the context window.",
      input: {
        type: "object",
        properties: { id: { type: "string", pattern: archiveIDPattern } },
        required: ["id"],
        additionalProperties: false,
      },
      execute(input, sessionID) {
        const id = argumentsObject(input).id
        if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id)) {
          return { content: "Expected a 64-character hexadecimal archive ID." }
        }
        if (!archive) return { content: "Context Keeper archive is unavailable." }

        try {
          const text = archive.read(sessionID, id, scope)
          if (text === undefined) return { content: "Archive record not found in the configured scope." }
          return { content: text, metadata: { truncated: false } }
        } catch (error) {
          log.warn(`[context-keeper] memory_get failed: ${String(error)}`)
          return { content: "Could not read the archive record." }
        }
      },
    },
    {
      name: "memory_search",
      description: "Search the archive by words, file path, or symbol. Use memory_get for the original text.",
      input: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1, maxLength: 2_048 },
          limit: { type: "integer", minimum: 1, maximum: 20, default: 5 },
        },
        required: ["query"],
        additionalProperties: false,
      },
      execute(input, sessionID) {
        const args = argumentsObject(input)
        const query = args.query
        const limit = args.limit === undefined ? 5 : args.limit
        if (typeof query !== "string" || query.length > 2_048) {
          return { content: "Expected a search query of at most 2048 characters." }
        }
        if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 20) {
          return { content: "Search limit must be an integer between 1 and 20." }
        }
        if (!archive) return { content: "Context Keeper archive is unavailable." }

        try {
          return { content: JSON.stringify(archive.search(sessionID, query, limit, scope)) }
        } catch (error) {
          if (error instanceof EmptySearchQuery || error instanceof RangeError) {
            return { content: error.message }
          }
          log.warn(`[context-keeper] memory_search failed: ${String(error)}`)
          return { content: "Could not search the archive." }
        }
      },
    },
    {
      name: "card_update",
      description: "Save the current task goal, constraints, findings, dead ends or next step. Omitted fields stay unchanged; supplied arrays replace their previous values. Use memory_search IDs in refs.",
      input: {
        type: "object",
        properties: {
          goal: { type: "string" },
          constraints: { type: "array", items: { type: "string" } },
          findings: entries,
          dead_ends: entries,
          next_step: { type: "string" },
        },
        required: [],
        additionalProperties: false,
      },
      execute(input, sessionID) {
        if (!archive) return { content: "Context Keeper archive is unavailable." }
        let patch: ReturnType<typeof parseCardUpdate>
        try {
          patch = parseCardUpdate(input)
        } catch (error) {
          return { content: error instanceof Error ? error.message : String(error) }
        }
        if (Object.keys(patch).length === 0) return { content: "No card fields provided." }

        try {
          archive.updateTaskCard(sessionID, patch)
          return { content: "Task card updated." }
        } catch (error) {
          log.warn(`[context-keeper] card_update failed: ${String(error)}`)
          return { content: "Could not update the task card." }
        }
      },
    },
  ]
}

function argumentsObject(input: unknown): Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input)
    ? input as Record<string, unknown>
    : {}
}
