// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * Stdio MCP 响应 C6（注入 + 来源许可）与 K-11（tech 零泄露）出口审计门。
 */

import type { RagTrustInput } from "@/lib/novel/governance"
import { assertNoTechLeak } from "@/lib/novel/memory"
import { logger, toErrorMessage } from "@/lib/utils"
import { AUDIT_BLOCKED_PREFIX, auditRemotePayload, type AuditGateResult } from "./remote-transport"

export interface StdioPayloadAuditResult {
  allowed: boolean
  reason: string
  audit: AuditGateResult
}

/** 对 stdio MCP 返回正文执行 C6 双重审计（注入防御 + 来源许可分档），缺失 license 时按保守策略拦截。 */
export function auditStdioMcpPayload(
  payload: string,
  trustInput?: RagTrustInput,
): StdioPayloadAuditResult {
  const audit = auditRemotePayload(payload, trustInput ?? {})
  return {
    allowed: audit.allowed,
    reason: audit.allowed ? "" : `${AUDIT_BLOCKED_PREFIX}: ${audit.reason}`,
    audit,
  }
}

export interface StructuredJsonSegment {
  start: number
  end: number
  value: unknown
}

function isPlausibleJsonStart(text: string, openIndex: number): boolean {
  const ch = text[openIndex]
  if (ch === "{") return true
  if (ch !== "[") return false
  for (let i = openIndex + 1; i < text.length; i += 1) {
    const next = text[i]
    if (next === " " || next === "\t" || next === "\r" || next === "\n") continue
    return (
      next === "]" ||
      next === "{" ||
      next === "[" ||
      next === '"' ||
      next === "t" ||
      next === "f" ||
      next === "n" ||
      next === "-" ||
      (next >= "0" && next <= "9")
    )
  }
  return false
}

function findBalancedJsonEnd(text: string, start: number): number {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === "\\") {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === "{" || ch === "[") {
      depth += 1
    } else if (ch === "}" || ch === "]") {
      depth -= 1
      if (depth === 0) return i + 1
      if (depth < 0) return -1
    }
  }
  return -1
}

/** 扫描并解析 stdio 响应内所有完整 JSON 块（兼容单块、多 `[标签]\\n{...}` 拼接与提示文本前缀）。 */
export function extractStructuredJsonSegments(text: string): StructuredJsonSegment[] {
  const segments: StructuredJsonSegment[] = []
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if ((ch !== "{" && ch !== "[") || !isPlausibleJsonStart(text, i)) {
      i += 1
      continue
    }
    const end = findBalancedJsonEnd(text, i)
    if (end <= i) {
      i += 1
      continue
    }
    try {
      const value = JSON.parse(text.slice(i, end))
      segments.push({ start: i, end, value })
      i = end
    } catch (err) {
      logger.warn("mcp:stdio-audit-guard", "skip non-JSON candidate segment", {
        error: toErrorMessage(err),
      })
      i += 1
    }
  }
  return segments
}

function isTechIdentifier(value: unknown): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === "tech"
}

function collectObjectsForK11(node: unknown, out: Record<string, unknown>[]): void {
  if (!node || typeof node !== "object") return
  if (Array.isArray(node)) {
    for (const item of node) {
      collectObjectsForK11(item, out)
    }
    return
  }
  const record = node as Record<string, unknown>
  out.push(record)
  const hasAliasedTechCollection =
    isTechIdentifier(record["collection"]) && record["collection"] !== "tech"
  if (
    hasAliasedTechCollection ||
    isTechIdentifier(record["kb"]) ||
    isTechIdentifier(record["default_kb"]) ||
    (Array.isArray(record["knowledge_bases"]) &&
      record["knowledge_bases"].some(
        (kb) =>
          typeof kb === "object" &&
          kb !== null &&
          isTechIdentifier((kb as Record<string, unknown>)["key"]),
      ))
  ) {
    out.push({ collection: "tech", trust: record["trust"] ?? "blocked" })
  }
  for (const value of Object.values(record)) {
    if (value && typeof value === "object") {
      collectObjectsForK11(value, out)
    }
  }
}

/** 检查 stdio MCP 返回的 JSON 载荷是否违反 K-11（`collection="tech"` / `kb="tech"` / `trust="blocked"`）。 */
export function assertStdioJsonNoTechLeak(text: string): void {
  const segments = extractStructuredJsonSegments(text)
  if (segments.length === 0) return
  const objects: Record<string, unknown>[] = []
  for (const segment of segments) {
    collectObjectsForK11(segment.value, objects)
  }
  if (objects.length > 0) {
    assertNoTechLeak(objects)
  }
}
