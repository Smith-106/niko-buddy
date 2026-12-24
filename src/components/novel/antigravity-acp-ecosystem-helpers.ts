// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import type { AcpExtraMcpServerSpec } from "@/lib/antigravity-acp-client"
import type { McpServerConfig } from "@/lib/mcp/config"
import { logger, toErrorMessage } from "@/lib/utils"
export {
  buildNativeAgyHandoffBrief,
  SCHEME_B_DRAFT_FIRST_PRETOOL_HOOK_SNIPPET,
} from "./antigravity-acp-handoff-helpers"

const SENSITIVE_QUERY_KEY_RE =
  /^(?:token|access_token|api_key|apikey|key|secret|auth|password|passwd|bearer)$/i
const MAX_EXTERNAL_MCP_CANDIDATES = 8

function isReservedMcpName(lowerName: string): boolean {
  return (
    lowerName === "niko-buddy" ||
    lowerName.startsWith("niko-buddy-") ||
    lowerName.startsWith("niko-buddy_")
  )
}

function isSafeHttpEndpoint(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false
    if (!parsed.hostname) return false
    if (parsed.username || parsed.password) return false
    for (const [key] of parsed.searchParams.entries()) {
      if (SENSITIVE_QUERY_KEY_RE.test(key)) return false
    }
    return true
  } catch (err) {
    logger.warn("AcpEcosystemHelpers", "invalid external MCP endpoint URL", {
      error: toErrorMessage(err),
    })
    return false
  }
}

function isValidMcpServerName(name: string): boolean {
  return /^[A-Za-z0-9._-]{1,64}$/.test(name)
}

function normalizeServerIdForAcp(raw: string): string {
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "")
  return cleaned.slice(0, 64)
}

/**
 * 从全局 `wikiStore.mcpConfig.servers` 推导可透传给 `agy acp` 会话的外部生态 MCP 候选列表。
 *
 * 约束：
 * - 跳过未启用、配置不完整或命中内置保留名（`niko-buddy*`）的条目；
 * - 仅当服务声明了工具且全部工具均为 `read` / `analysis` 时才标记 `readOnly: true`
 *   （供 Reviewer `[RO]` 槽位隔离放行，其余服务在 Reviewer 槽位会被 Rust 后端强制过滤）；
 * - 绝不把内联 `user:pass@` 凭据 URL 暴露进透传候选。
 */
function isReadOnlyExternalServer(server: McpServerConfig): boolean {
  return (
    Array.isArray(server.tools) &&
    server.tools.length > 0 &&
    server.tools.every(
      (tool: { operation?: string }) => tool.operation === "read" || tool.operation === "analysis",
    )
  )
}

function buildExternalMcpCandidate(
  server: McpServerConfig,
  candidateName: string,
): AcpExtraMcpServerSpec | null {
  const readOnly = isReadOnlyExternalServer(server)
  if (server.transport === "http" || server.transport === "sse") {
    const url = server.endpoint?.trim()
    if (!url || !isSafeHttpEndpoint(url)) return null
    const rawServerId = server.id?.trim()
    return {
      name: candidateName,
      ...(rawServerId ? { serverId: rawServerId } : {}),
      transport: server.transport,
      url,
      readOnly,
    }
  }
  const command = server.command?.trim()
  if (!command) return null
  return {
    name: candidateName,
    transport: "stdio",
    command,
    ...(server.args && server.args.length > 0 ? { args: [...server.args] } : {}),
    ...(server.env && Object.keys(server.env).length > 0 ? { env: { ...server.env } } : {}),
    readOnly,
  }
}

export function deriveExternalMcpCandidates(
  servers: readonly McpServerConfig[] | null | undefined,
): AcpExtraMcpServerSpec[] {
  if (!Array.isArray(servers) || servers.length === 0) return []
  const out: AcpExtraMcpServerSpec[] = []
  const seen = new Set<string>()
  for (const server of servers) {
    if (out.length >= MAX_EXTERNAL_MCP_CANDIDATES) break
    if (!server || !server.enabled) continue
    const candidateName = normalizeServerIdForAcp(server.id || server.name)
    if (!candidateName || !isValidMcpServerName(candidateName)) continue
    const lower = candidateName.toLowerCase()
    if (isReservedMcpName(lower) || seen.has(lower)) continue
    const candidate = buildExternalMcpCandidate(server, candidateName)
    if (!candidate) continue
    seen.add(lower)
    out.push(candidate)
  }
  return out
}

/** 方案 B 原生 Antigravity 只读审校免弹窗白名单规则片段（放入项目/用户级 permissions allowlist）。 */
export const SCHEME_B_REVIEWER_ALLOWLIST_SNIPPET = JSON.stringify(
  {
    permissions: {
      allow: ["mcp(niko-buddy-reviewer/*)"],
    },
  },
  null,
  2,
)
