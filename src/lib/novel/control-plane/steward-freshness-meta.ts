// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * W2-3: Steward 只读工具时效元数据注入器。
 *
 * 为 Steward 只读查询结果统一注入 `_freshness`（含 `updated_at`、`chapter_age` 与索引陈旧告警），
 * 防止模型将落后于最新章节的正典/设定索引当成最新真源产生幻觉。
 */

import type { Tool } from "@/lib/agent/types"
import { logger, toErrorMessage } from "@/lib/utils"

export interface StewardFreshnessMeta {
  updated_at: string | null
  chapter_age: number | null
  latest_chapter: number | null
  reference_chapter: number | null
  stale: boolean
  stale_warning?: string
}

export interface BuildStewardFreshnessInput {
  updatedAt?: string | number | null
  latestChapter?: number | null
  referenceChapter?: number | null
  staleChapterThreshold?: number
  indexOutOfSync?: boolean
}

const DEFAULT_STALE_CHAPTER_THRESHOLD = 3

function normalizeUpdatedAt(raw: string | number | null | undefined): string | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    return trimmed || null
  }
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    const ms = raw < 1e12 ? raw * 1000 : raw
    return new Date(ms).toISOString()
  }
  return null
}

function normalizeChapterNum(raw: number | null | undefined): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null
  return Math.floor(raw)
}

function buildStewardFreshnessMeta(
  input: BuildStewardFreshnessInput,
): StewardFreshnessMeta {
  const updated_at = normalizeUpdatedAt(input.updatedAt)
  const latest_chapter = normalizeChapterNum(input.latestChapter)
  const reference_chapter = normalizeChapterNum(input.referenceChapter)
  const threshold = Math.max(1, Math.floor(input.staleChapterThreshold ?? DEFAULT_STALE_CHAPTER_THRESHOLD))

  const chapter_age =
    latest_chapter !== null && reference_chapter !== null
      ? Math.max(0, latest_chapter - reference_chapter)
      : null

  const staleByAge = chapter_age !== null && chapter_age >= threshold
  const stale = Boolean(input.indexOutOfSync) || staleByAge
  const warnings: string[] = []
  if (input.indexOutOfSync) {
    warnings.push("底层正典/检索索引存在未同步差异，请核对最新正文")
  }
  if (staleByAge && chapter_age !== null) {
    warnings.push(`当前数据滞后最新章节 ${chapter_age} 章，请勿将其视为最新正史真源`)
  }

  return {
    updated_at,
    chapter_age,
    latest_chapter,
    reference_chapter,
    stale,
    ...(warnings.length > 0 ? { stale_warning: warnings.join("；") } : {}),
  }
}

function extractMaxChapterFromFacts(facts: unknown): number | null {
  if (!Array.isArray(facts) || facts.length === 0) return null
  let maxCh = -1
  for (const item of facts) {
    if (!item || typeof item !== "object") continue
    const rec = item as Record<string, unknown>
    const candidate =
      typeof rec.validFrom === "number"
        ? rec.validFrom
        : typeof rec.chapterNumber === "number"
          ? rec.chapterNumber
          : null
    if (candidate !== null && Number.isFinite(candidate) && candidate > maxCh) {
      maxCh = Math.floor(candidate)
    }
  }
  return maxCh >= 0 ? maxCh : null
}

/** 从 Steward 只读工具响应体与查询参数轻量派生时效元数据（零额外磁盘 IO）。 */
export function deriveFreshnessMetaFromPayload(
  payload: unknown,
  params: Record<string, unknown> = {},
  latestChapterHint?: number | null,
): StewardFreshnessMeta {
  const rec =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : null

  const updatedAt =
    (rec?.updatedAt as string | number | undefined)
    ?? (rec?.updated_at as string | number | undefined)
    ?? null

  const paramChapter =
    typeof params.currentChapter === "number"
      ? params.currentChapter
      : typeof params.validAtChapter === "number"
        ? params.validAtChapter
        : typeof params.targetChapter === "number"
          ? params.targetChapter
          : null

  const payloadChapter =
    typeof rec?.currentChapter === "number"
      ? rec.currentChapter
      : typeof rec?.latestChapter === "number"
        ? rec.latestChapter
        : extractMaxChapterFromFacts(rec?.facts)

  const latestChapter = latestChapterHint ?? paramChapter ?? payloadChapter
  const referenceChapter = payloadChapter ?? paramChapter
  const indexOutOfSync =
    rec?.source === "canon_graph_unavailable"
    || rec?.source === "committed_snapshots_fallback"
    || Boolean(rec?.canonGraphError)

  return buildStewardFreshnessMeta({
    updatedAt,
    latestChapter,
    referenceChapter,
    indexOutOfSync,
  })
}

function attachStewardFreshnessMeta<T>(
  payload: T,
  meta: StewardFreshnessMeta,
): T {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return payload
  }
  return {
    ...(payload as Record<string, unknown>),
    _freshness: meta,
  } as T
}

/**
 * 包装 Steward 只读工具：在不破坏原字段与错误前缀的前提下，向 JSON 对象结果注入 `_freshness` 元数据。
 */
export function wrapStewardReadToolWithFreshness(
  tool: Tool,
  resolveFreshness: (
    toolName: string,
    params: Record<string, unknown>,
    parsedResult: unknown,
  ) => Promise<StewardFreshnessMeta | null> | StewardFreshnessMeta | null,
): Tool {
  if (tool.category !== "read") return tool
  return {
    ...tool,
    execute: async (params, signal, context) => {
      const raw = await tool.execute(params, signal, context)
      if (!raw || raw.startsWith("错误")) return raw
      try {
        const parsed: unknown = JSON.parse(raw)
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return raw
        const meta = await resolveFreshness(tool.name, params, parsed)
        if (!meta) return raw
        return JSON.stringify(attachStewardFreshnessMeta(parsed, meta))
      } catch (err) {
        logger.warn("steward-freshness-meta", "skip non-json steward read result", {
          tool: tool.name,
          error: toErrorMessage(err),
        })
        return raw
      }
    },
  }
}
