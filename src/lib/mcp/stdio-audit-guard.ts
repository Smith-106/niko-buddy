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

function isJsonLiteralAt(text: string, index: number, literal: string): boolean {
  if (!text.startsWith(literal, index)) return false
  const after = text[index + literal.length]
  return (
    after === undefined
    || after === " "
    || after === "\t"
    || after === "\r"
    || after === "\n"
    || after === ","
    || after === "]"
  )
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
      isJsonLiteralAt(text, i, "true") ||
      isJsonLiteralAt(text, i, "false") ||
      isJsonLiteralAt(text, i, "null") ||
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
interface StructuredJsonScanResult {
  segments: StructuredJsonSegment[]
  malformedSensitiveJsonReason: string | null
}

const K11_BLOCKED_PARTITIONS = new Set(["tech", "blocked"])

const SENSITIVE_K11_JSON_KEY_RE =
  /["']?\b(?:collection|kb|default_kb|source_kb|partition|trust|knowledge_bases)\b["']?\s*:/i

const RAW_K11_PARTITION_LEAK_RE =
  /["']?\b(?:collection|kb|default_kb|source_kb|partition)\b["']?\s*[:=]\s*["']?\s*(?:tech|blocked)\b(?![-_a-z0-9])/i

const RAW_K11_TRUST_LEAK_RE =
  /["']?\btrust\b["']?\s*[:=]\s*["']?\s*blocked\b(?![-_a-z0-9])/i

function scanStructuredJsonSegments(text: string): StructuredJsonScanResult {
  const segments: StructuredJsonSegment[] = []
  let malformedSensitiveJsonReason: string | null = null
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if ((ch !== "{" && ch !== "[") || !isPlausibleJsonStart(text, i)) {
      i += 1
      continue
    }
    const end = findBalancedJsonEnd(text, i)
    if (end <= i) {
      if (!malformedSensitiveJsonReason && SENSITIVE_K11_JSON_KEY_RE.test(text.slice(i))) {
        malformedSensitiveJsonReason = "检测到未闭合的截断 JSON 块且含 K-11 敏感字段"
      }
      i += 1
      continue
    }
    const candidate = text.slice(i, end)
    try {
      const value = JSON.parse(candidate)
      segments.push({ start: i, end, value })
      i = end
    } catch (err) {
      const detail = toErrorMessage(err)
      logger.warn("mcp:stdio-audit-guard", "skip non-JSON candidate segment", {
        error: detail,
      })
      if (!malformedSensitiveJsonReason && SENSITIVE_K11_JSON_KEY_RE.test(candidate)) {
        malformedSensitiveJsonReason = `检测到畸形 JSON 块且含 K-11 敏感字段 (${detail})`
      }
      i += 1
    }
  }
  return { segments, malformedSensitiveJsonReason }
}

export function extractStructuredJsonSegments(text: string): StructuredJsonSegment[] {
  return scanStructuredJsonSegments(text).segments
}

function isK11BlockedPartition(value: unknown): boolean {
  return typeof value === "string" && K11_BLOCKED_PARTITIONS.has(value.trim().toLowerCase())
}

function isK11BlockedTrustValue(value: unknown): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === "blocked"
}

function assertRawTextNoK11Leak(text: string): void {
  const partitionHit = RAW_K11_PARTITION_LEAK_RE.exec(text)
  if (partitionHit) {
    throw new Error(
      `tech 隔离断言失败: 原始载荷词法扫描命中受阻分区 (${partitionHit[0].trim()}) — 写作 Agent 检索面 tech/blocked 零出现是安全不变量 (K-11)`,
    )
  }
  const trustHit = RAW_K11_TRUST_LEAK_RE.exec(text)
  if (trustHit) {
    throw new Error(
      `tech 隔离断言失败: 原始载荷词法扫描命中受阻信任档位 (${trustHit[0].trim()}) — 写作 Agent 检索面 tech/blocked 零出现是安全不变量 (K-11)`,
    )
  }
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
  const blockedAliasValue =
    (isK11BlockedPartition(record["collection"]) ? record["collection"] : undefined) ??
    (isK11BlockedPartition(record["kb"]) ? record["kb"] : undefined) ??
    (isK11BlockedPartition(record["default_kb"]) ? record["default_kb"] : undefined) ??
    (isK11BlockedPartition(record["source_kb"]) ? record["source_kb"] : undefined) ??
    (isK11BlockedPartition(record["partition"]) ? record["partition"] : undefined)
  const hasBlockedKbEntry =
    Array.isArray(record["knowledge_bases"]) &&
    record["knowledge_bases"].some((kb) => {
      if (typeof kb !== "object" || kb === null) return false
      const entry = kb as Record<string, unknown>
      return (
        isK11BlockedPartition(entry["key"]) ||
        isK11BlockedPartition(entry["collection"]) ||
        isK11BlockedTrustValue(entry["trust"])
      )
    })
  if (blockedAliasValue !== undefined || isK11BlockedTrustValue(record["trust"]) || hasBlockedKbEntry) {
    out.push({
      collection:
        typeof blockedAliasValue === "string"
          ? blockedAliasValue.trim().toLowerCase()
          : "tech",
      trust: isK11BlockedTrustValue(record["trust"]) ? "blocked" : (record["trust"] ?? "blocked"),
    })
  }
  for (const value of Object.values(record)) {
    if (value && typeof value === "object") {
      collectObjectsForK11(value, out)
    }
  }
}

/** 检查 stdio MCP 返回载荷是否违反 K-11（含词法兜底、大小写/blocked 归一及畸形敏感 JSON fail-closed）。 */
export function assertStdioJsonNoTechLeak(text: string): void {
  assertRawTextNoK11Leak(text)
  if (!SENSITIVE_K11_JSON_KEY_RE.test(text) && !text.includes("\\u")) {
    return
  }
  const { segments, malformedSensitiveJsonReason } = scanStructuredJsonSegments(text)
  if (segments.length > 0) {
    const objects: Record<string, unknown>[] = []
    for (const segment of segments) {
      collectObjectsForK11(segment.value, objects)
    }
    if (objects.length > 0) {
      assertNoTechLeak(objects)
    }
  }
  if (malformedSensitiveJsonReason) {
    throw new Error(
      `tech 隔离断言失败: ${malformedSensitiveJsonReason}，按 fail-closed 拦截以防绕过 K-11`,
    )
  }
}
