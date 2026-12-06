export type SearchScope = "session" | "all"
export type HookName = "context" | "compaction"

export interface Logger {
  warn(message: string): void
  debug?(message: string): void
}

export interface PartIdentity {
  id: string
  assistantMessageID?: string
}

export interface VisibleTool {
  identity: PartIdentity | undefined
  name: string
  round: number
  input: unknown
  result(): { status: "completed" | "error"; text: string } | undefined
}

export interface HostModelInfo {
  override: number | null
  fallback: number
  log: Logger
}

export interface HostRequest {
  contextWindow(options: HostModelInfo): Promise<number | undefined>
  characters(extraSystem: readonly string[]): number
  toolResults: readonly VisibleTool[]
  rounds: number
  apply(replacements: ReadonlyMap<VisibleTool, string>): void
}

export type HostPart = PartIdentity & {
  readText(): string | undefined
} & (
  | { kind: "user" }
  | { kind: "tool"; tool: string; input: Readonly<Record<string, unknown>> }
)

export interface HostDispatch {
  hook: HookName
  sessionID: string
  visibleParts(): readonly (PartIdentity | undefined)[]
  visibleArchiveIDs(): readonly string[]
  recentWork(): { userText: string; tool?: { name: string; input: unknown } }
  hasSystemBlock(marker: string): boolean
  addSystemBlocks(blocks: readonly string[]): void
  request?(): HostRequest
}

export interface Registration {
  dispose(): Promise<void>
}

export interface HostToolResult {
  content: string
  metadata?: { truncated: false }
}

type ToolField =
  | { type: "string"; pattern?: string; minLength?: number; maxLength?: number }
  | { type: "integer"; minimum: number; maximum: number; default: number }
  | { type: "array"; items: ToolField }
  | { type: "object"; properties: Record<string, ToolField>; required: string[]; additionalProperties: false }

export interface HostTool {
  name: string
  description: string
  input: {
    type: "object"
    properties: Record<string, ToolField>
    required: string[]
    additionalProperties: false
  }
  execute(input: unknown, sessionID: string): HostToolResult
}

export interface Host {
  directory: string
  onDispatch(hook: HookName, handle: (event: HostDispatch) => Promise<void>): Promise<Registration>
  readHistory(sessionID: string): Promise<Iterable<HostPart>>
  registerTools(tools: readonly HostTool[]): Promise<Registration>
  reloadTools(): Promise<void>
}

export interface ArchiveRecord {
  id: string
  sessionID: string
  kind: "user" | "tool"
  tool: string | null
  refKey: string | null
  content: string
}

export interface SearchHit {
  id: string
  tool: string | null
  path: string | null
  fragment: string
}
