export interface WeKnoraNovelKbProfile {
  readonly key: "craft" | "lore" | "stem_ref"
  readonly id: string
  readonly name: string
  readonly docs: number
  readonly wikiPages: number
  readonly scope: string
}

export interface WeKnoraBridgeToolSpec {
  readonly name: string
  readonly upstreamName: string | null
  readonly localOnly?: boolean
  readonly operation: "read"
  readonly description: string
  readonly inputSchema: Record<string, unknown>
  readonly mapArgs: (args?: Record<string, unknown>) => Record<string, unknown>
}

export interface WeKnoraBridgeContentBlock {
  type: string
  text?: string
}

export interface WeKnoraBridgeOutput {
  content?: WeKnoraBridgeContentBlock[]
  [key: string]: unknown
}

export const NOVEL_KB_PROFILES: readonly WeKnoraNovelKbProfile[]
export const EXPOSED_TOOLS: readonly WeKnoraBridgeToolSpec[]
export const UPSTREAM_TIMEOUT_MS: number
export const HYBRID_TIMEOUT_MS: number

export function resolveKbTarget(
  args?: Record<string, unknown>,
  options?: { allowAll?: boolean },
): { explicit: boolean; isAll: boolean; kbIds: string[] }

export function buildNikoBuddyServerConfig(): {
  id: string
  name: string
  enabled: boolean
  transport: "stdio"
  license: string
  timeoutMs: number
  command: string
  args: string[]
  env: Record<string, string>
  tools: Array<Record<string, unknown>>
}

export function normalizeBridgeOutput<T extends WeKnoraBridgeOutput>(result: T): T
