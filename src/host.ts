import { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import type { ToolEditor } from "@opencode/plugin/promise/tool"
import type { Host, HostModelInfo, HostPart, HostRequest, PartIdentity, VisibleTool } from "./types.ts"

type CatalogModel = Pick<Awaited<ReturnType<Plugin.Context["model"]["list"]>>["data"][number],
  "id" | "providerID" | "limit">

export type V2Context = {
  location: Pick<Plugin.Context["location"], "directory">
  model: { list(): Promise<{ data: readonly CatalogModel[] }> }
  session: Pick<Plugin.Context["session"], "hook" | "context">
  tool: Pick<Plugin.Context["tool"], "transform" | "reload">
}

export type V2Request = SessionContext
export type V2Message = V2Request["messages"][number]
export type V2HistoryEntry = Awaited<ReturnType<V2Context["session"]["context"]>>[number]
export type V2Assistant = Extract<V2HistoryEntry, { type: "assistant" }>
export type V2Tool = Extract<V2Assistant["content"][number], { type: "tool" }>
export type V2ToolEditor = ToolEditor
export type V2ToolDefinition = Parameters<ToolEditor["add"]>[0]
export type V2ToolContext = Parameters<V2ToolDefinition["execute"]>[1]

type V2Result = Extract<V2Message, { role: "tool" }>["content"][number]
type ResultValue = V2Result["result"]

export function defineContextKeeper(setup: (host: Host) => ReturnType<Plugin.Plugin["setup"]>) {
  return Plugin.define({
    id: "context-keeper",
    async setup(ctx) {
      return await setup(createHost(ctx))
    },
  })
}

export function createHost(ctx: V2Context): Host {
  const windowWarnings = new Set<string>()
  return {
    directory: ctx.location.directory,

    onDispatch(hook, handle) {
      return ctx.session.hook(hook, (event) => {
        let inspection: ReturnType<typeof inspectMessages> | undefined
        const inspect = () => inspection ??= inspectMessages(event.messages)
        return handle({
          hook,
          sessionID: event.sessionID,
          visibleParts: () => inspect().parts,
          visibleArchiveIDs: () => {
            const ids = inspect().archiveIDs()
            for (const part of event.system) collectArchiveIDs(part.text, ids)
            return [...ids]
          },
          recentWork: () => inspect().work,
          hasSystemBlock: (marker) => event.system.some((part) => part.text.startsWith(marker)),
          addSystemBlocks: (blocks) => {
            event.system.push(...blocks.map((text) => ({ type: "text" as const, text })))
          },
          request: hook === "context"
            ? () => ({
              ...inspect().request,
              characters: (blocks) => JSON.stringify([
                ...event.system, ...blocks.map((text) => ({ type: "text", text })),
              ]).length + JSON.stringify(event.messages).length,
              contextWindow: (options) => resolveContextWindow(ctx, event, options, windowWarnings),
              apply: (replacements) => {
                if (replacements.size > 0) {
                  event.messages = inspect().rewrite(replacements)
                }
              },
            })
            : undefined,
        })
      })
    },

    async readHistory(sessionID) {
      const history = await ctx.session.context({ sessionID })
      return archiveParts(history)
    },

    registerTools(tools) {
      return ctx.tool.transform((editor) => {
        for (const tool of tools) {
          editor.add({
            name: tool.name,
            description: tool.description,
            input: tool.input,
            options: { codemode: false },
            execute: async (input, { sessionID }) => tool.execute(input, sessionID),
          })
        }
      })
    },

    reloadTools: () => ctx.tool.reload(),
  }
}

async function resolveContextWindow(
  ctx: V2Context,
  event: V2Request,
  { override, fallback, log }: HostModelInfo,
  warnings: Set<string>,
): Promise<number | undefined> {
  if (override !== null) return override
  const { providerID, id } = event.model
  const { data } = await ctx.model.list()
  const context = data.find((model) => model.providerID === providerID && model.id === id)?.limit.context
  const warn = (kind: string, message: string) => {
    const key = JSON.stringify([event.sessionID, providerID, id, kind])
    if (warnings.has(key)) return
    warnings.add(key)
    log.warn(`[context-keeper] ${providerID}/${id} (${event.sessionID}): ${message}`)
  }
  if (context !== undefined && Number.isSafeInteger(context) && context > 0) {
    if (context === 200_000) warn("placeholder", "context=200000 may be a placeholder; set contextWindowOverride.")
    return context
  }
  if (Number.isSafeInteger(fallback) && fallback > 0) {
    warn("fallback", `context limit not found; using fallbackContextWindow=${fallback}.`)
    return fallback
  }
  warn("missing", "context limit not found; context reduction skipped.")
}

function inspectMessages(messages: readonly V2Message[]) {
  const parts: (PartIdentity | undefined)[] = []
  const toolResults: VisibleTool[] = []
  const targets = new Map<VisibleTool, V2Result>()
  let assistantID: string | undefined
  let rounds = 0
  let userText = ""
  let latestTool: { name: string; input: unknown } | undefined
  type Call = Extract<Extract<V2Message, { role: "assistant" }>["content"][number], { type: "tool-call" }>
  const calls = new Map<string, Call | undefined>()

  // В модельном запросе ID шага находится на сообщении assistant.
  // Результаты инструментов провайдера могут быть в том же сообщении.
  const captureResult = (part: V2Result) => {
    const call = calls.get(part.id)
    const identity = assistantID && part.id && call?.name === part.name
      ? { assistantMessageID: assistantID, id: part.id }
      : undefined
    parts.push(identity)
    const visible: VisibleTool = {
      identity,
      name: part.name,
      round: rounds - 1,
      input: call?.input,
      result: () => part.providerExecuted || call?.providerExecuted ? undefined : editableResult(part.result),
    }
    toolResults.push(visible)
    targets.set(visible, part)
  }

  for (const message of messages) {
    switch (message.role) {
      case "user":
        parts.push(message.id ? { id: message.id } : undefined)
        userText = message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")
        assistantID = undefined
        calls.clear()
        break

      case "assistant":
        assistantID = message.id
        if (assistantID) rounds++
        calls.clear()
        for (const part of message.content) {
          if (part.type !== "tool-call") continue
          calls.set(part.id, calls.has(part.id) ? undefined : part)
          if (!["card_update", "memory_search", "memory_get"].includes(part.name)) latestTool = part
        }
        for (const part of message.content) {
          if (part.type === "tool-result") captureResult(part)
        }
        break

      case "tool":
        for (const part of message.content) captureResult(part)
        break

      case "system":
        break
    }
  }

  return {
    parts,
    work: { userText, tool: latestTool },
    archiveIDs() {
      const ids = new Set<string>()
      for (const message of messages) {
        for (const part of message.content) {
          if (part.type === "text") collectArchiveIDs(part.text, ids)
          if (part.type === "tool-result") {
            const result = editableResult(part.result)
            if (result) collectArchiveIDs(result.text, ids)
          }
        }
      }
      return ids
    },
    request: { toolResults, rounds } satisfies Pick<HostRequest, "toolResults" | "rounds">,
    rewrite(replacements: ReadonlyMap<VisibleTool, string>): V2Message[] {
      const edits = new Map<V2Result, V2Result>()
      for (const [visible, text] of replacements) {
        const part = targets.get(visible)
        const result = part && editableResult(part.result)
        if (!part || !result) throw new Error("Cannot replace a missing or unsupported tool result.")
        edits.set(part, { ...part, result: result.replace(text) })
      }
      return messages.map((message): V2Message => {
        if (message.role === "tool") {
          return { ...message, content: message.content.map((part) => edits.get(part) ?? part) }
        }
        if (message.role === "assistant") {
          return {
            ...message,
            content: message.content.map((part) => part.type === "tool-result" ? edits.get(part) ?? part : part),
          }
        }
        return message
      })
    },
  }
}

function collectArchiveIDs(text: string, ids: Set<string>) {
  for (const match of text.matchAll(/\[archive_id: ([0-9a-f]{64})\]/g)) {
    ids.add(match[1]!)
  }
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function editableResult(result: ResultValue): {
  status: "completed" | "error"
  text: string
  replace(text: string): ResultValue
} | undefined {
  if (result.type === "text" && typeof result.value === "string") {
    return { status: "completed", text: result.value, replace: (value) => ({ ...result, value }) }
  }
  if (result.type === "content") {
    const texts = result.value.flatMap((part) => part.type === "text" ? [part.text] : [])
    if (texts.length === 0) return
    return {
      status: "completed",
      text: texts.join("\n"),
      replace(text) {
        let first = true
        const value = result.value.map((part) => {
          if (part.type !== "text") return part
          const output = first ? text : ""
          first = false
          return { ...part, text: output }
        })
        return { ...result, value }
      },
    }
  }
  if (result.type !== "error") return
  // OpenCode 2.2.6 понижает terminal error до { error, content } в result.value.
  const value = asObject(result.value)
  const error = asObject(value?.error)
  const content = value?.content
  if (!value || typeof error?.message !== "string" || !Array.isArray(content)) return
  const blocks = content.map(asObject)
  const texts = blocks.flatMap((part) =>
    part?.type === "text" && typeof part.text === "string" ? [part.text] : [])
  return {
    status: "error",
    text: [error.message, ...texts].join("\n"),
    replace(text) {
      return {
        ...result,
        value: {
          ...value,
          error: { ...error, message: text },
          content: content.map((part: unknown, index) =>
            blocks[index]?.type === "text" ? { ...blocks[index], text: "" } : part),
        },
      }
    },
  }
}

function* archiveParts(history: readonly V2HistoryEntry[]): Iterable<HostPart> {
  for (const message of history) {
    if (message.type === "user") {
      yield { kind: "user", id: message.id, readText: () => message.text }
      continue
    }
    if (message.type !== "assistant") continue

    for (const part of message.content) {
      if (part.type !== "tool") continue
      const state = part.state
      if (state.status !== "completed" && state.status !== "error") continue

      yield {
        kind: "tool",
        id: part.id,
        assistantMessageID: message.id,
        tool: part.name,
        input: state.input,
        readText() {
          const texts = state.status === "error" ? [state.error.message] : []
          for (const item of state.content ?? []) {
            if (item.type === "text") texts.push(item.text)
          }
          return texts.length > 0 ? texts.join("\n") : undefined
        },
      }
    }
  }
}
