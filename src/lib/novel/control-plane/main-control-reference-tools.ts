// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * MainControl 按需只读参考知识库工具集（Phase 2A / G4）：
 * - `inspect_reference_pack`: 查看离线 SQLite FTS5 参考包元数据与分库计数；
 * - `search_reference_pack`: 检索离线 SQLite FTS5 参考包（craft / lore / stem_ref）；
 * - `search_weknora_reference`: 按需经 stdio MCP 桥接访问 live WeKnora 三库（Docker 离线时温和降级）。
 *
 * 硬边界：
 * - 全员 `category: "read"`、`permission: "auto"`，零正式正文/记忆写入；
 * - 顶层仅用 `import type` 引用 `@/lib/mcp/*` 与 `./reference-pack-reader`，运行时按需动态 `import()`；
 * - 出口统一执行 `tech -> stem_ref` 规范化、K-11 `assertNoTechLeak` 与 C6 审计门。
 */

import type { Tool } from "@/lib/agent/types"
import type { McpConfig, McpServerConfig } from "@/lib/mcp/config"
import type { StructuredJsonSegment } from "@/lib/mcp/stdio-audit-guard"
import type { McpToolCallRequest, McpToolCallResult } from "@/lib/mcp/types"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import { assertNoTechLeak } from "../canon/kb-routing-pure"
import { formatMainControlMcpOutput } from "./main-control-mcp-tools"
import type {
  ReferencePackInspectResult,
  ReferencePackSearchOutput,
  SearchReferencePackOptions,
} from "../memory/reference-pack-reader"

export const DEFAULT_WEKNORA_REF_PACK_PATH = "reference-packs/weknora-wiki-v1.sqlite"

export const MAIN_CONTROL_REFERENCE_TOOL_NAMES = [
  "inspect_reference_pack",
  "search_reference_pack",
  "search_weknora_reference",
] as const

export type MainControlReferenceToolName = (typeof MAIN_CONTROL_REFERENCE_TOOL_NAMES)[number]

export interface MainControlReferenceToolDeps {
  defaultPackPath?: string
  resolvePackPath?: (projectPath: string) => Promise<string | null>
  maxOutputChars?: number
  inspectPack?: (packPath: string, options?: { strict?: boolean }) => Promise<ReferencePackInspectResult | null>
  searchPack?: (options: SearchReferencePackOptions) => Promise<ReferencePackSearchOutput>
  loadMcpConfig?: () => Promise<McpConfig | null>
  callWeKnoraTool?: (
    server: McpServerConfig,
    request: McpToolCallRequest,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<McpToolCallResult>
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

function validatePackPathString(chosen: string): { ok: true; packPath: string } | { ok: false; error: string } {
  const trimmed = chosen.trim()
  if (CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, error: "参考包路径不合法（含控制字符或相对越权段）" }
  }
  const normalized = trimmed.replace(/\\/g, "/")
  const segments = normalized.split("/")
  for (const seg of segments) {
    if (seg === "..") {
      return { ok: false, error: "参考包路径不合法（含控制字符或相对越权段）" }
    }
    if (seg.trim().replace(/[. ]+$/, "").toLowerCase() === ".git") {
      return { ok: false, error: "参考包路径禁止包含 .git 目录段" }
    }
  }
  if (!/\.(?:sqlite|sqlite3|db)$/i.test(normalized)) {
    return { ok: false, error: "参考包路径仅允许 .sqlite/.sqlite3/.db 文件" }
  }
  return { ok: true, packPath: normalized }
}

async function resolveEffectivePackPath(
  rawParam: unknown,
  projectPath: string,
  deps?: Partial<MainControlReferenceToolDeps>,
): Promise<{ ok: true; packPath: string | null } | { ok: false; error: string }> {
  if (typeof rawParam === "string" && rawParam.trim().length > 0) {
    return validatePackPathString(rawParam)
  }
  if (deps?.defaultPackPath) {
    return validatePackPathString(deps.defaultPackPath)
  }
  const discover =
    deps?.resolvePackPath ??
    (async (proj: string) => {
      const mod = await import("../memory/reference-pack-reader")
      return mod.resolveReferencePackPath({ projectPath: proj })
    })
  const discovered = await discover(projectPath)
  if (discovered && discovered.trim().length > 0) {
    return validatePackPathString(discovered)
  }
  if (deps?.inspectPack || deps?.searchPack) {
    return validatePackPathString(DEFAULT_WEKNORA_REF_PACK_PATH)
  }
  return { ok: true, packPath: null }
}

function normalizeCollectionKey(raw: string): string {
  const trimmed = raw.trim()
  return trimmed.toLowerCase() === "tech" ? "stem_ref" : trimmed
}

function normalizeCollectionCounts(counts: Record<string, number>): Record<string, number> {
  const normalized: Record<string, number> = {}
  for (const [key, value] of Object.entries(counts)) {
    const cleanKey = normalizeCollectionKey(key)
    normalized[cleanKey] = (normalized[cleanKey] ?? 0) + (Number.isFinite(value) ? value : 0)
  }
  return normalized
}

function normalizeCollectionsFilter(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== "string") continue
    const clean = normalizeCollectionKey(item)
    if (clean && clean !== "blocked") {
      seen.add(clean)
    }
  }
  return seen.size > 0 ? Array.from(seen) : undefined
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback
  return Math.max(min, Math.min(max, Math.floor(raw)))
}

function normalizeTextTechTokens(value: unknown): unknown {
  if (typeof value === "string") {
    return value
      .replace(/"collection"\s*:\s*"tech"/gi, '"collection": "stem_ref"')
      .replace(/"kb"\s*:\s*"tech"/gi, '"kb": "stem_ref"')
      .replace(/"default_kb"\s*:\s*"tech"/gi, '"default_kb": "stem_ref"')
      .replace(/"key"\s*:\s*"tech"/gi, '"key": "stem_ref"')
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeTextTechTokens(item))
  }
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(rec)) {
      if (
        (k === "collection" || k === "kb" || k === "default_kb" || k === "key") &&
        typeof v === "string" &&
        v.trim().toLowerCase() === "tech"
      ) {
        out[k] = "stem_ref"
      } else {
        out[k] = normalizeTextTechTokens(v)
      }
    }
    return out
  }
  return value
}

function normalizeWeKnoraOutputString(
  raw: string,
  extractSegments: (text: string) => StructuredJsonSegment[],
): string {
  const trimmed = raw.trim()
  if (!trimmed) return raw
  const segments = extractSegments(raw)
  if (segments.length === 0) {
    return String(normalizeTextTechTokens(raw))
  }
  if (
    segments.length === 1 &&
    !raw.slice(0, segments[0].start).trim() &&
    !raw.slice(segments[0].end).trim()
  ) {
    return JSON.stringify(normalizeTextTechTokens(segments[0].value), null, 2)
  }
  const parts: string[] = []
  let cursor = 0
  for (const segment of segments) {
    if (segment.start > cursor) {
      parts.push(String(normalizeTextTechTokens(raw.slice(cursor, segment.start))))
    }
    parts.push(JSON.stringify(normalizeTextTechTokens(segment.value), null, 2))
    cursor = segment.end
  }
  if (cursor < raw.length) {
    parts.push(String(normalizeTextTechTokens(raw.slice(cursor))))
  }
  return parts.join("")
}

function findWeKnoraServer(config: McpConfig | null | undefined): McpServerConfig | null {
  const servers = (config?.servers ?? []).filter((s) => s.enabled && s.transport === "stdio")
  if (servers.length === 0) return null
  const byId = servers.find((s) => s.id === "weknora-writing-ref")
  if (byId) return byId
  return (
    servers.find((s) =>
      s.tools.some(
        (t) =>
          t.name === "search_writing_wiki" ||
          t.name === "search_writing_reference" ||
          t.name === "browse_writing_wiki_index",
      ),
    ) ?? null
  )
}

function resolveWeKnoraTarget(
  mode: unknown,
  kb: unknown,
  limit: number,
  rerank: unknown,
): { toolName: string; args: Record<string, unknown>; normalizedMode: "wiki" | "hybrid" | "index" } {
  const normalizedMode = mode === "hybrid" || mode === "index" ? mode : "wiki"
  const rawKb = typeof kb === "string" && kb.trim() ? normalizeCollectionKey(kb) : "lore"
  const safeKb = rawKb === "all" && normalizedMode !== "wiki" ? "lore" : rawKb
  if (normalizedMode === "hybrid") {
    return {
      normalizedMode,
      toolName: "search_writing_reference",
      args: {
        kb: safeKb,
        match_count: limit,
        ...(typeof rerank === "boolean" ? { rerank } : {}),
      },
    }
  }
  if (normalizedMode === "index") {
    return {
      normalizedMode,
      toolName: "browse_writing_wiki_index",
      args: { kb: safeKb, limit },
    }
  }
  return {
    normalizedMode,
    toolName: "search_writing_wiki",
    args: { kb: safeKb, limit },
  }
}

interface PooledMcpConnectorLeaseLike {
  connector: {
    call: (
      request: McpToolCallRequest,
      params: Record<string, unknown>,
      signal?: AbortSignal,
    ) => Promise<McpToolCallResult>
  }
  release(): void
}

type RealConnectorModuleWithPool = typeof import("@/lib/mcp/real-connector") & {
  acquirePooledMcpConnector?: (
    config: McpConfig,
    options?: { projectPath?: string; idleTtlMs?: number; skipToolsListOnConnect?: boolean },
  ) => PooledMcpConnectorLeaseLike
}

async function defaultCallWeKnoraTool(
  projectPath: string,
  server: McpServerConfig,
  request: McpToolCallRequest,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<McpToolCallResult> {
  const realConnectorMod = (await import("@/lib/mcp/real-connector")) as RealConnectorModuleWithPool
  const acquirePooled = Object.keys(realConnectorMod).includes("acquirePooledMcpConnector")
    ? realConnectorMod.acquirePooledMcpConnector
    : undefined
  if (typeof acquirePooled === "function") {
    const lease = acquirePooled(
      { servers: [server] },
      { projectPath, skipToolsListOnConnect: true },
    )
    try {
      return await lease.connector.call(request, params, signal)
    } finally {
      lease.release()
    }
  }
  const connector = new realConnectorMod.RealMcpConnector({ servers: [server] })
  try {
    return await connector.call(request, params, signal)
  } finally {
    await connector.closeAll().catch((err) => {
      logger.warn("main-control-reference-tools", "WeKnora connector closeAll failed", {
        error: toErrorMessage(err),
      })
    })
  }
}

function buildInspectReferencePackTool(
  projectPath: string,
  defaultHintPath: string,
  maxOutputChars: number | undefined,
  deps?: Partial<MainControlReferenceToolDeps>,
): Tool {
  return {
    name: "inspect_reference_pack",
    description:
      "只读查看本地离线 SQLite FTS5 参考包元数据与各分区（craft / lore / stem_ref）词条计数，不调用远程模型或写入磁盘。",
    category: "read",
    permission: "auto",
    deferLoading: true,
    searchHints: ["参考包", "离线知识库", "词条统计", "reference", "pack", "sqlite", "fts5"],
    parameters: {
      packPath: {
        type: "string",
        description: `可选离线参考包绝对路径（省略时自动探测 165k/WeKnora 参考包，兜底 ${defaultHintPath}）`,
      },
    },
    execute: async (params) => {
      let resolved: { ok: true; packPath: string | null } | { ok: false; error: string }
      try {
        resolved = await resolveEffectivePackPath(params.packPath, projectPath, deps)
      } catch (err) {
        const message = toErrorMessage(err)
        if (message.includes("tech 隔离断言失败") || message.includes("REFERENCE_PACK_BLOCKED_COLLECTION")) {
          return `错误：inspect_reference_pack 触发 K-11 安全拦截 - ${message}`
        }
        return formatMainControlMcpOutput(
          { unavailable: true, packPath: null, message: `离线参考包不可用：${message}` },
          maxOutputChars,
        )
      }
      if (!resolved.ok) {
        return `错误：inspect_reference_pack 参数不合法 - ${resolved.error}`
      }
      if (!resolved.packPath) {
        return formatMainControlMcpOutput(
          {
            unavailable: true,
            packPath: null,
            message: "未在工作区、应用资源或默认参考目录发现离线 SQLite 参考包",
          },
          maxOutputChars,
        )
      }
      try {
        const inspectFn =
          deps?.inspectPack ??
          (await import("../memory/reference-pack-reader")).inspectReferencePack
        const info = await inspectFn(resolved.packPath, { strict: true })
        if (!info) {
          return formatMainControlMcpOutput(
            {
              unavailable: true,
              packPath: resolved.packPath,
              message: "离线参考包不存在或无法读取",
            },
            maxOutputChars,
          )
        }
        const collectionCounts = normalizeCollectionCounts(info.collectionCounts)
        assertNoTechLeak(Object.keys(collectionCounts).map((collection) => ({ collection })))
        return formatMainControlMcpOutput({ ...info, collectionCounts }, maxOutputChars)
      } catch (err) {
        const message = toErrorMessage(err)
        if (isFileNotFoundError(err) || message.includes("REFERENCE_PACK_NOT_FOUND")) {
          const readerMod = await import("../memory/reference-pack-reader")
          readerMod.invalidateReferencePackPathCache(projectPath)
        }
        if (message.includes("tech 隔离断言失败")) {
          return `错误：inspect_reference_pack 触发 K-11 安全拦截 - ${message}`
        }
        return formatMainControlMcpOutput(
          {
            unavailable: true,
            packPath: resolved.packPath,
            message: `离线参考包不可用：${message}`,
          },
          maxOutputChars,
        )
      }
    },
  }
}

function buildSearchReferencePackTool(
  projectPath: string,
  defaultHintPath: string,
  maxOutputChars: number | undefined,
  deps?: Partial<MainControlReferenceToolDeps>,
): Tool {
  return {
    name: "search_reference_pack",
    description:
      "只读检索本地离线 SQLite FTS5 参考知识包（写作技法 craft / 人文素材 lore / 理工考据 stem_ref），自动规范化并强制执行 K-11 零 tech 隔离。",
    category: "read",
    permission: "auto",
    deferLoading: true,
    searchHints: ["参考包", "检索", "写作技法", "人文素材", "理工考据", "reference", "craft", "lore", "stem"],
    parameters: {
      query: { type: "string", description: "检索关键词或考据短语（必填）", required: true },
      packPath: {
        type: "string",
        description: `可选离线参考包绝对路径（省略时自动探测 165k/WeKnora 参考包，兜底 ${defaultHintPath}）`,
      },
      collections: {
        type: "array",
        description: "限定分区列表（craft / lore / stem_ref）；缺省按全部分区检索",
      },
      limit: { type: "integer", description: "返回条数上限（1–25，默认 8）" },
    },
    execute: async (params) => {
      const query = typeof params.query === "string" ? params.query.trim() : ""
      if (!query) {
        return "错误：search_reference_pack 需要非空 query 参数"
      }
      let resolved: { ok: true; packPath: string | null } | { ok: false; error: string }
      try {
        resolved = await resolveEffectivePackPath(params.packPath, projectPath, deps)
      } catch (err) {
        const message = toErrorMessage(err)
        if (message.includes("tech 隔离断言失败") || message.includes("REFERENCE_PACK_BLOCKED_COLLECTION")) {
          return `错误：search_reference_pack 触发 K-11 安全拦截 - ${message}`
        }
        return formatMainControlMcpOutput(
          { unavailable: true, packPath: null, query, hits: [], message: `离线参考包不可用：${message}` },
          maxOutputChars,
        )
      }
      if (!resolved.ok) {
        return `错误：search_reference_pack 参数不合法 - ${resolved.error}`
      }
      if (!resolved.packPath) {
        return formatMainControlMcpOutput(
          {
            unavailable: true,
            packPath: null,
            query,
            hits: [],
            message: "未在工作区、应用资源或默认参考目录发现离线 SQLite 参考包",
          },
          maxOutputChars,
        )
      }
      const collections = normalizeCollectionsFilter(params.collections)
      const limit = clampInt(params.limit, 8, 1, 25)
      try {
        const searchFn =
          deps?.searchPack ??
          (await import("../memory/reference-pack-reader")).searchReferencePack
        const rawOut = await searchFn({
          packPath: resolved.packPath,
          query,
          ...(collections ? { collections } : {}),
          limit,
          strict: true,
        })
        const normalizedHits = rawOut.hits.map((hit) => ({
          ...hit,
          collection: normalizeCollectionKey(hit.collection),
        }))
        assertNoTechLeak(normalizedHits)
        return formatMainControlMcpOutput({ ...rawOut, hits: normalizedHits }, maxOutputChars)
      } catch (err) {
        const message = toErrorMessage(err)
        if (isFileNotFoundError(err) || message.includes("REFERENCE_PACK_NOT_FOUND")) {
          const readerMod = await import("../memory/reference-pack-reader")
          readerMod.invalidateReferencePackPathCache(projectPath)
        }
        if (message.includes("tech 隔离断言失败") || message.includes("REFERENCE_PACK_BLOCKED_COLLECTION")) {
          return `错误：search_reference_pack 触发 K-11 安全拦截 - ${message}`
        }
        return formatMainControlMcpOutput(
          {
            unavailable: true,
            packPath: resolved.packPath,
            query,
            hits: [],
            message: `离线参考包不可用：${message}`,
          },
          maxOutputChars,
        )
      }
    },
  }
}

async function executeWeKnoraReferenceQuery(
  projectPath: string,
  params: Record<string, unknown>,
  maxOutputChars: number | undefined,
  deps?: Partial<MainControlReferenceToolDeps>,
  signal?: AbortSignal,
): Promise<string> {
  const query = typeof params.query === "string" ? params.query.trim() : ""
  if (!query && params.mode !== "index") {
    return "错误：search_weknora_reference 在非 index 模式下需要非空 query 参数"
  }
  const limit = clampInt(params.limit, 6, 1, 20)
  const target = resolveWeKnoraTarget(params.mode, params.kb, limit, params.rerank)
  try {
    const loadConfig = deps?.loadMcpConfig ?? (await import("@/lib/project-store")).loadMcpConfig
    const server = findWeKnoraServer(await loadConfig())
    if (!server || !server.command) {
      return formatMainControlMcpOutput(
        {
          unavailable: true,
          mode: target.normalizedMode,
          query,
          message: "未配置已启用的 WeKnora stdio MCP 服务，已跳过实时远端检索。",
        },
        maxOutputChars,
      )
    }

    const rpcArgs = target.normalizedMode === "index" ? target.args : { query, ...target.args }
    const requestPayload: McpToolCallRequest = {
      serverId: server.id,
      serverName: server.name,
      toolName: target.toolName,
      nikoBuddyToolName: `mcp_${server.id}_${target.toolName}`,
    }
    const result = deps?.callWeKnoraTool
      ? (signal !== undefined
          ? await deps.callWeKnoraTool(server, requestPayload, rpcArgs, signal)
          : await deps.callWeKnoraTool(server, requestPayload, rpcArgs))
      : await defaultCallWeKnoraTool(projectPath, server, requestPayload, rpcArgs, signal)
    if (result.status !== "ok") {
      const errText = result.message || "WeKnora MCP 服务当前不可用"
      const blocked = errText.includes("MCP_AUDIT_BLOCKED") || errText.includes("tech 隔离断言失败")
      return formatMainControlMcpOutput(
        blocked
          ? { status: "error", blocked: true, mode: target.normalizedMode, message: errText }
          : { unavailable: true, mode: target.normalizedMode, query, message: errText },
        maxOutputChars,
      )
    }

    const {
      assertStdioJsonNoTechLeak,
      auditStdioMcpPayload,
      extractStructuredJsonSegments,
    } = await import("@/lib/mcp/stdio-audit-guard")
    const normalizedContent = normalizeWeKnoraOutputString(
      result.content,
      extractStructuredJsonSegments,
    )
    // defaultCallWeKnoraTool 经 RealMcpConnector.call 已完成信任与注入审计，避免重复审计两次；
    // 仅在注入自定义 callWeKnoraTool（测试/替代调用器）时补充载荷审计。
    if (deps?.callWeKnoraTool) {
      const audit = auditStdioMcpPayload(normalizedContent, { license: server.license })
      if (!audit.allowed) {
        return formatMainControlMcpOutput(
          { status: "error", blocked: true, mode: target.normalizedMode, message: audit.reason },
          maxOutputChars,
        )
      }
    }
    assertStdioJsonNoTechLeak(normalizedContent)
    return formatMainControlMcpOutput(
      {
        status: "ok",
        mode: target.normalizedMode,
        serverId: server.id,
        toolName: target.toolName,
        content: normalizedContent,
      },
      maxOutputChars,
    )
  } catch (err) {
    const message = toErrorMessage(err)
    const blocked = message.includes("MCP_AUDIT_BLOCKED") || message.includes("tech 隔离断言失败")
    return formatMainControlMcpOutput(
      blocked
        ? { status: "error", blocked: true, mode: target.normalizedMode, message }
        : {
            unavailable: true,
            mode: target.normalizedMode,
            query,
            message: `WeKnora MCP 暂不可用，建议改用 search_reference_pack：${message}`,
          },
      maxOutputChars,
    )
  }
}

function buildSearchWeKnoraReferenceTool(
  projectPath: string,
  maxOutputChars: number | undefined,
  deps?: Partial<MainControlReferenceToolDeps>,
): Tool {
  return {
    name: "search_weknora_reference",
    description:
      "按需经已配置 stdio MCP 桥接检索实时 WeKnora 三库（craft / lore / stem_ref）；执行 C6 许可注入审计与 K-11 隔离，Docker 或 MCP 未启用时温和返回不可用提示而不中断会话。",
    category: "read",
    permission: "auto",
    deferLoading: true,
    searchHints: ["WeKnora", "参考检索", "外部知识库", "reference", "weknora", "mcp"],
    parameters: {
      query: { type: "string", description: "考据或写作技法检索词（mode=index 查看目录树时可省略）" },
      mode: {
        type: "string",
        description: "检索模式：wiki（默认，全文词条）/ hybrid（向量+BM25+Rerank）/ index（目录树）",
        enum: ["wiki", "hybrid", "index"],
      },
      kb: {
        type: "string",
        description: "目标知识库：craft / lore（默认）/ stem_ref / all",
        enum: ["craft", "lore", "stem_ref", "all"],
      },
      limit: { type: "integer", description: "返回条数上限（1–20，默认 6）" },
      rerank: { type: "boolean", description: "仅 hybrid 模式生效：是否开启 Qwen3 Reranker 重排" },
    },
    execute: (params, signal) =>
      executeWeKnoraReferenceQuery(projectPath, params, maxOutputChars, deps, signal),
  }
}

/** 创建 MainControl 按需只读参考知识库工具集（不影响静态 22 项基础白名单）。 */
export function createMainControlReferenceTools(
  projectPath: string,
  deps?: Partial<MainControlReferenceToolDeps>,
): Tool[] {
  const defaultHintPath = deps?.defaultPackPath ?? DEFAULT_WEKNORA_REF_PACK_PATH
  const maxOutputChars = deps?.maxOutputChars
  return [
    buildInspectReferencePackTool(projectPath, defaultHintPath, maxOutputChars, deps),
    buildSearchReferencePackTool(projectPath, defaultHintPath, maxOutputChars, deps),
    buildSearchWeKnoraReferenceTool(projectPath, maxOutputChars, deps),
  ]
}
