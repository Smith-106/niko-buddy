// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * W2-3: Prompt Cache 友好的长尾工具 `deferLoading` + 纯 TS BM25 `tool_search` 元工具。
 *
 * Prompt Cache 不变量：
 * - 核心常驻工具永远固定在 `tools[]` 头部且顺序不可变；
 * - 经 `tool_search` 发现的长尾工具严格按「首次发现时间顺序」append-only 追加至尾部，
 *   每轮从消息历史确定性重建，绝不重排前序工具，确保上游 BP1/BP2 前缀缓存零击穿。
 */

import { logger, toErrorMessage } from "@/lib/utils"
import type { AgentMessage, Tool } from "./types"

export const DEFAULT_DEFER_TOOL_THRESHOLD = 24
const TOOL_SEARCH_NAME = "tool_search"
const DEFAULT_SEARCH_TOP_K = 6

export interface DeferredToolPolicyResult {
  pinnedTools: Tool[]
  deferredTools: Tool[]
  searchTool: Tool | null
  usedDefer: boolean
}

export interface ApplyDeferredToolPolicyOptions {
  threshold?: number
  deferPredicate?: (tool: Tool) => boolean
}

function defaultIsExternalMcpTool(tool: Tool): boolean {
  return (
    tool.name.startsWith("mcp_")
    || tool.name.startsWith("mcp:")
    || tool.name.includes("__mcp_")
  )
}

function tokenizeSearchText(text: string): string[] {
  const lower = text.toLowerCase()
  const tokens: string[] = []
  for (const m of lower.matchAll(/[a-z0-9_]+/g)) {
    tokens.push(m[0])
    if (m[0].includes("_")) {
      for (const part of m[0].split("_")) {
        if (part) tokens.push(part)
      }
    }
  }
  for (const m of lower.matchAll(/[\u4e00-\u9fff]+/g)) {
    const seq = m[0]
    for (let i = 0; i < seq.length; i += 1) {
      tokens.push(seq[i]!)
      if (i + 1 < seq.length) {
        tokens.push(seq.slice(i, i + 2))
      }
    }
  }
  return tokens
}

function buildToolSearchCorpus(tool: Tool): string {
  const parts = [tool.name, tool.description]
  if (tool.searchHints?.length) {
    parts.push(...tool.searchHints)
  }
  for (const [paramName, param] of Object.entries(tool.parameters)) {
    parts.push(paramName, param.description)
  }
  return parts.join(" ")
}

/** 纯 TS BM25 检索延迟加载工具池，按相关度降序（同分按工具名字典序破平局）返回 Top-K。 */
function rankDeferredToolsBm25(
  deferredTools: readonly Tool[],
  query: string,
  topK = DEFAULT_SEARCH_TOP_K,
): Array<{ tool: Tool; score: number }> {
  const queryTokens = [...new Set(tokenizeSearchText(query))]
  if (queryTokens.length === 0 || deferredTools.length === 0) return []

  const docs = deferredTools.map((tool) => {
    const tokens = tokenizeSearchText(buildToolSearchCorpus(tool))
    const tf = new Map<string, number>()
    for (const tok of tokens) {
      tf.set(tok, (tf.get(tok) ?? 0) + 1)
    }
    return { tool, tf, len: Math.max(tokens.length, 1) }
  })

  const avgDl = docs.reduce((sum, d) => sum + d.len, 0) / docs.length
  const docFreq = new Map<string, number>()
  for (const tok of queryTokens) {
    let df = 0
    for (const doc of docs) {
      if (doc.tf.has(tok)) df += 1
    }
    docFreq.set(tok, df)
  }

  const k1 = 1.2
  const b = 0.75
  const scored: Array<{ tool: Tool; score: number }> = []
  for (const doc of docs) {
    let score = 0
    for (const tok of queryTokens) {
      const f = doc.tf.get(tok) ?? 0
      if (f === 0) continue
      const df = docFreq.get(tok) ?? 0
      const idf = Math.log(1 + (docs.length - df + 0.5) / (df + 0.5))
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (doc.len / avgDl))))
    }
    if (score > 0) {
      scored.push({ tool: doc.tool, score })
    }
  }

  scored.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
  return scored.slice(0, Math.max(1, Math.min(topK, 12)))
}

function createDeferredToolSearchTool(deferredTools: readonly Tool[]): Tool {
  return {
    name: TOOL_SEARCH_NAME,
    description:
      "按关键词检索延迟加载的外部/长尾工具目录；命中工具将在下一轮自动追加至可用工具列表尾部。",
    category: "read",
    permission: "auto",
    parallelSafe: true,
    parameters: {
      query: { type: "string", description: "工具用途或关键词（支持中英文）", required: true },
      limit: { type: "integer", description: "最多返回工具数（1-12，默认 6）" },
    },
    execute: async (params) => {
      const query = typeof params.query === "string" ? params.query.trim() : ""
      if (!query) {
        return JSON.stringify({
          query: "",
          discoveredNames: [],
          matchedTools: [],
          note: "请提供非空检索关键词",
        })
      }
      const rawLimit = typeof params.limit === "number" && Number.isFinite(params.limit)
        ? Math.floor(params.limit)
        : DEFAULT_SEARCH_TOP_K
      const hits = rankDeferredToolsBm25(deferredTools, query, rawLimit)
      return JSON.stringify({
        query,
        discoveredNames: hits.map((h) => h.tool.name),
        matchedTools: hits.map((h) => ({
          name: h.tool.name,
          description: h.tool.description.slice(0, 200),
          score: Number(h.score.toFixed(4)),
        })),
      })
    },
  }
}

/**
 * 将工具集拆分为「核心常驻头部」与「延迟加载长尾池」：
 * - 显式标记 `deferLoading: true` 的工具始终进入延迟池；
 * - 当工具总数超过阈值（默认 24）时，外部 MCP 工具自动进入延迟池并注入 `tool_search` 元工具。
 */
export function applyDeferredToolPolicy(
  tools: readonly Tool[],
  options: ApplyDeferredToolPolicyOptions = {},
): DeferredToolPolicyResult {
  const threshold = options.threshold ?? DEFAULT_DEFER_TOOL_THRESHOLD
  const isDeferredCandidate = options.deferPredicate ?? defaultIsExternalMcpTool
  const exceedsThreshold = tools.length > threshold

  const pinnedTools: Tool[] = []
  const deferredTools: Tool[] = []

  for (const tool of tools) {
    if (tool.name === TOOL_SEARCH_NAME) continue
    const shouldDefer =
      tool.deferLoading === true
      || (tool.deferLoading !== false && exceedsThreshold && isDeferredCandidate(tool))
    if (shouldDefer) {
      deferredTools.push(tool.deferLoading === true ? tool : { ...tool, deferLoading: true })
    } else {
      pinnedTools.push(tool)
    }
  }

  if (deferredTools.length === 0) {
    return { pinnedTools: [...tools], deferredTools: [], searchTool: null, usedDefer: false }
  }

  const searchTool = createDeferredToolSearchTool(deferredTools)
  return {
    pinnedTools: [...pinnedTools, searchTool],
    deferredTools,
    searchTool,
    usedDefer: true,
  }
}

function parseDiscoveredNamesFromToolMessage(content: unknown): string[] {
  if (typeof content !== "string" || !content.includes("discoveredNames")) return []
  const jsonStart = content.indexOf("{")
  const jsonEnd = content.lastIndexOf("}")
  if (jsonStart === -1 || jsonEnd <= jsonStart) return []
  try {
    const parsed = JSON.parse(content.slice(jsonStart, jsonEnd + 1)) as {
      discoveredNames?: unknown
    }
    if (!Array.isArray(parsed.discoveredNames)) return []
    return parsed.discoveredNames.filter((n): n is string => typeof n === "string" && n.length > 0)
  } catch (err) {
    logger.warn("tool-defer-search", "ignore malformed tool_search payload", {
      error: toErrorMessage(err),
    })
    return []
  }
}

/**
 * 从消息历史中按时间顺序提取已发现的长尾工具名（去重且保首次发现序，实现 append-only 不变量）。
 */
function extractDiscoveredToolNamesFromMessages(
  messages: readonly AgentMessage[],
): string[] {
  const discovered: string[] = []
  const seen = new Set<string>()
  for (const msg of messages) {
    if (msg.role !== "tool" || msg.name !== TOOL_SEARCH_NAME) continue
    for (const name of parseDiscoveredNamesFromToolMessage(msg.content)) {
      if (!seen.has(name)) {
        seen.add(name)
        discovered.push(name)
      }
    }
  }
  return discovered
}

/**
 * 组合本轮发送给模型的工具数组：
 * 固定前缀 `pinnedTools` 保持原序不动，已发现的 `deferredPool` 工具严格按发现时间 append-only 追加在尾部。
 */
export function resolveWireToolsWithDeferredDiscovery(
  pinnedTools: readonly Tool[],
  deferredPool: readonly Tool[],
  messages: readonly AgentMessage[],
): Tool[] {
  if (deferredPool.length === 0) return [...pinnedTools]
  const byName = new Map<string, Tool>()
  for (const tool of deferredPool) {
    byName.set(tool.name, tool)
  }
  const pinnedNames = new Set(pinnedTools.map((t) => t.name))
  const discoveredNames = extractDiscoveredToolNamesFromMessages(messages)
  const appended: Tool[] = []
  for (const name of discoveredNames) {
    if (pinnedNames.has(name)) continue
    const tool = byName.get(name)
    if (tool) appended.push(tool)
  }
  return [...pinnedTools, ...appended]
}
