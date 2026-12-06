import { resolve } from "node:path"
import {
  createHost,
  type V2Assistant,
  type V2Context,
  type V2HistoryEntry,
  type V2Message,
  type V2Request,
  type V2Tool,
  type V2ToolContext,
  type V2ToolDefinition,
  type V2ToolEditor,
} from "../src/host.ts"

export function mockHost(directory: string) {
  type Hook = (event: V2Request) => Promise<void> | void
  const hooks = new Map<string, Hook>()
  const tools = new Map<string, V2ToolDefinition>()
  let reads = 0
  let inTransform = false
  let read: (sessionID: string) => Promise<V2HistoryEntry[]> = async () => []
  let models: Awaited<ReturnType<V2Context["model"]["list"]>>["data"] = [
    { providerID: "test", id: "model", limit: { context: 100_000, output: 1 } },
  ]
  let modelReads = 0

  const editor: V2ToolEditor = {
    add(tool) {
      tools.set(tool.name, tool as V2ToolDefinition)
    },
    list: () => [...tools].map(([id, tool]) => ({ ...tool, id })),
    get(id) {
      const tool = tools.get(id)
      return tool && { ...tool, id }
    },
    namespace() { throw new Error("Unexpected namespace registration.") },
    update() { throw new Error("Unexpected tool update.") },
    remove(id) { tools.delete(id) },
  }

  const context: V2Context = {
    location: { directory: resolve(directory) as V2Context["location"]["directory"] },
    model: {
      async list() {
        modelReads++
        return { data: models }
      },
    },
    session: {
      async hook(name, callback) {
        hooks.set(name, callback as Hook)
        return { async dispose() { hooks.delete(name) } }
      },
      async context({ sessionID }) {
        if (inTransform) throw new Error("Session read during tool registration.")
        reads++
        return read(sessionID)
      },
    },
    tool: {
      async transform(callback) {
        inTransform = true
        try {
          if (callback(editor) !== undefined) throw new Error("Asynchronous tool registration.")
        } finally {
          inTransform = false
        }
        return { async dispose() { tools.clear() } }
      },
      async reload() {},
    },
  }

  return {
    host: createHost(context),
    hooks,
    get reads() { return reads },
    get modelReads() { return modelReads },
    get inTransform() { return inTransform },
    setHistory(reader: typeof read) { read = reader },
    setModelWindow(context?: number) {
      models = context === undefined ? [] : [
        { providerID: "test", id: "different-model", limit: { context: 1, output: 1 } },
        { providerID: "test", id: "model", limit: { context, output: 1 } },
      ]
    },
    async emit(name: string, event: V2Request) { await hooks.get(name)?.(event) },
    async call(name: string, input: unknown, sessionID = "ses_test") {
      const tool = tools.get(name)
      if (!tool) throw new Error(`Tool is not registered: ${name}`)
      const call: V2ToolContext = {
        sessionID: sessionID as V2ToolContext["sessionID"],
        agent: "build" as V2ToolContext["agent"],
        messageID: "msg_invoker" as V2ToolContext["messageID"],
        id: "call_invoker" as V2ToolContext["id"],
        signal: new AbortController().signal,
        async progress() {},
      }
      return (await tool.execute(input, call)).content
    },
  }
}

export function request(messages: V2Message[], sessionID = "ses_test"): V2Request {
  return {
    sessionID: sessionID as V2Request["sessionID"],
    agent: "build" as V2Request["agent"],
    model: {
      providerID: "test" as V2Request["model"]["providerID"],
      id: "model" as V2Request["model"]["id"],
    },
    system: [{ type: "text", text: "System instructions" }],
    messages,
    options: {},
    tools: {},
  }
}

export function user(id: string, text: string): Extract<V2HistoryEntry, { type: "user" }> {
  return { id, text, type: "user", time: { created: 0 } }
}

export function assistant(id: string, ...content: V2Tool[]): V2Assistant {
  return {
    id,
    type: "assistant",
    agent: "build",
    model: { providerID: "test", id: "model" },
    time: { created: 0 },
    content,
  }
}

export function tool(id: string, state: V2Tool["state"], name = "read"): V2Tool {
  return { type: "tool", id, name, time: { created: 0 }, state }
}

export function completed(
  id: string,
  text: string,
  input: Record<string, string> = { path: "src/main.ts" },
  name = "read",
): V2Tool {
  return tool(id, { status: "completed", input, content: [{ type: "text", text }] }, name)
}

export function visibleTool(
  step: string | undefined, id: string, name = "read", text = "preview", input: unknown = {},
): V2Message[] {
  return [
    { role: "assistant", id: step, content: [{ type: "tool-call", id, name, input }] },
    { role: "tool", content: [{ type: "tool-result", id, name, result: { type: "text", value: text } }] },
  ]
}
