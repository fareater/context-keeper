import { makeKey, openArchive, type Archive } from "./archive.ts"
import { AutoSearch, autoSearchStart } from "./auto-search.ts"
import { cardStart, renderCard } from "./card.ts"
import { compactRequest } from "./compaction.ts"
import { loadConfig, toolReferences, type Config } from "./config.ts"
import { defineContextKeeper } from "./host.ts"
import { memoryTools } from "./tools.ts"
import type { Host, HostDispatch, Logger, PartIdentity, Registration } from "./types.ts"

type Run = {
  done: Promise<void>
  finish(): void
}

type SessionKeys = {
  known: Set<string>
  skipped: Set<string>
}

function fastPath(
  sessionID: string,
  visible: readonly (PartIdentity | undefined)[],
  keys: SessionKeys | undefined,
): "hit" | "miss" | "no-ids" {
  if (visible.length === 0 || !visible.every((part) => part !== undefined)) return "no-ids"
  if (!keys) return "miss"
  return visible.every((part) => {
    const id = makeKey(sessionID, part.assistantMessageID, part.id)
    return keys.known.has(id) || keys.skipped.has(id)
  }) ? "hit" : "miss"
}

export async function installContextKeeper(
  host: Host,
  config: Config,
  archive: Archive | undefined,
  log: Logger = console,
): Promise<() => Promise<void>> {
  const keysBySession = new Map<string, SessionKeys>()
  const inProgress = new Map<string, Run>()
  const resumedCards = new Map<string, boolean>()
  const autoSearch = new AutoSearch()
  const registrations: Registration[] = []
  const debug = config.debugHooks ? (log.debug ?? log.warn).bind(log) : undefined
  let closed = false

  const archiveDispatch = async ({ sessionID, hook, visibleParts }: HostDispatch) => {
    const started = debug ? performance.now() : 0
    let visible: ReturnType<HostDispatch["visibleParts"]> | undefined
    let path: ReturnType<typeof fastPath> | undefined
    let ran = false
    let busy = false
    let waited = false
    let saved = 0

    try {
      if (debug) visible = visibleParts()
      if (!archive || closed) return

      for (let current = inProgress.get(sessionID); current; current = inProgress.get(sessionID)) {
        busy = true
        if (hook === "context") return
        waited = true
        await current.done
        if (closed) return
      }

      let keys = keysBySession.get(sessionID)
      if (!keys) {
        keys = { known: new Set(archive.ids(sessionID)), skipped: new Set() }
        keysBySession.set(sessionID, keys)
      }

      visible ??= visibleParts()
      path = fastPath(sessionID, visible, keys)
      if (path === "hit") return true

      const completion = Promise.withResolvers<void>()
      const run: Run = {
        done: completion.promise,
        finish() {
          if (inProgress.get(sessionID) !== run) return
          inProgress.delete(sessionID)
          completion.resolve()
        },
      }
      inProgress.set(sessionID, run)

      // Таймер снимает только свой флаг; запоздалая история не получит права записи.
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const deadline = new Promise<undefined>((resolve) => {
          timer = setTimeout(() => {
            run.finish()
            resolve(undefined)
            log.warn(`[context-keeper] history read timed out (${hook}, ${sessionID})`)
          }, config.historyReadTimeoutMs)
        })

        ran = true
        const history = await Promise.race([host.readHistory(sessionID), deadline])
        clearTimeout(timer)
        if (!history || inProgress.get(sessionID) !== run) return

        for (const part of history) {
          const id = makeKey(sessionID, part.assistantMessageID, part.id)
          if (keys.known.has(id) || keys.skipped.has(id)) continue

          const refs = part.kind === "tool"
            ? toolReferences(part.input, config.neverArchiveGlobs)
            : undefined
          const content = refs?.excluded ? undefined : part.readText()
          if (content === undefined) {
            keys.skipped.add(id)
            continue
          }
          if (inProgress.get(sessionID) !== run) return

          const inserted = archive.save({
            id,
            sessionID,
            kind: part.kind,
            tool: part.kind === "tool" ? part.tool : null,
            refKey: refs?.refKey ?? null,
            content,
          })
          keys.known.add(id)
          if (inserted) saved++
        }
        return true
      } finally {
        clearTimeout(timer)
        run.finish()
      }
    } catch (error) {
      log.warn(`[context-keeper] archive failed (${hook}, ${sessionID}): ${errorMessage(error)}`)
    } finally {
      if (debug) {
        const parts = visible ?? []
        debug(`[context-keeper] ${JSON.stringify({
          hook,
          sessionID,
          visibleParts: parts.length,
          fastPath: path ?? fastPath(sessionID, parts, keysBySession.get(sessionID)),
          ran,
          busy,
          waited,
          saved,
          durationMs: Math.round(performance.now() - started),
        })}`)
      }
    }
  }

  const cleanup = async () => {
    if (closed) return
    closed = true
    for (const run of inProgress.values()) run.finish()
    await Promise.allSettled(registrations.map((registration) => registration.dispose()))
    keysBySession.clear()
    resumedCards.clear()
    autoSearch.clear()
    archive?.close()
  }

  try {
    registrations.push(await host.registerTools(memoryTools(archive, config.searchScope, log)))
    for (const hook of ["context", "compaction"] as const) {
      registrations.push(await host.onDispatch(hook, async (event) => {
        const archived = await archiveDispatch(event)
        if (!archived || !archive || closed) return
        try {
          const { sessionID } = event
          const boundary = event.hook === "compaction"
          const stored = boundary || config.cardInjection !== "boundary" ? archive.taskCard(sessionID) : undefined
          if (!boundary && !resumedCards.has(sessionID)) resumedCards.set(sessionID, stored !== undefined)
          const injectCard = stored && !event.hasSystemBlock(cardStart) &&
            (boundary || config.cardInjection === "always" || stored.inject || resumedCards.get(sessionID))
          const search = !boundary && config.autoSearch.enabled && !event.hasSystemBlock(autoSearchStart)
          const renderBlocks = (shortened: ReadonlySet<string> = new Set()) => {
            const blocks: string[] = []
            if (!injectCard && !search) return blocks
            const originalIDs = new Set<string>()
            const visible = new Set(event.visibleArchiveIDs())
            for (const part of event.visibleParts()) {
              if (!part) continue
              const id = makeKey(sessionID, part.assistantMessageID, part.id)
              visible.add(id)
              if (!shortened.has(id)) originalIDs.add(id)
            }
            if (injectCard && stored) {
              const { text, quoted } = renderCard(stored.card, config.cardMaxChars, originalIDs,
                (id) => archive.read(sessionID, id, config.searchScope))
              for (const id of quoted) visible.add(id)
              blocks.push(text)
            }
            if (search) {
              const text = autoSearch.render(event, config, archive, visible)
              if (text) blocks.push(text)
            }
            return blocks
          }

          let blocks = renderBlocks()
          if (boundary && stored) archive.markCardForInjection(sessionID)
          if (!boundary && event.request) {
            const request = event.request()
            const window = await request.contextWindow({
              override: config.contextWindowOverride,
              fallback: config.fallbackContextWindow,
              log,
            })
            if (closed) return
            const replacements = window === undefined ? undefined
              : compactRequest(request, sessionID, archive, config, window, blocks)
            if (replacements?.size) {
              if (injectCard) {
                const shortened = new Set<string>()
                for (const { identity } of replacements.keys()) {
                  if (identity) shortened.add(makeKey(sessionID, identity.assistantMessageID, identity.id))
                }
                blocks = renderBlocks(shortened)
              }
              request.apply(replacements)
            }
          }
          if (blocks.length) event.addSystemBlocks(blocks)
        } catch (error) {
          log.warn(`[context-keeper] ${event.hook} failed (${event.sessionID}): ${errorMessage(error)}`)
        }
      }))
    }
    await host.reloadTools()
    return cleanup
  } catch (error) {
    await cleanup()
    throw error
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export default defineContextKeeper(async (host) => {
  try {
    const config = loadConfig(host.directory, console)
    const archive = await openArchive(config.archivePath, console, undefined, config.sqliteBusyTimeoutMs)
    return await installContextKeeper(host, config, archive)
  } catch (error) {
    console.warn(`[context-keeper] setup failed: ${errorMessage(error)}`)
  }
})
