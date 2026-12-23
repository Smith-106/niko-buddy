// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 分阶段创作红线（Staged Prohibitions）纯函数规范化、章节筛选与 Prompt 渲染。
 *
 * 独立拆出以零增量复杂度挂载到 `book-rules.ts`（严守 `normalizeBookRules` CC=40 基线），
 * 支持按当前写作章节动态激活对应章节区间红线，空区间或省略章节号时按全书生效展示。
 */

import type { BookRules } from "./book-rules"

export interface StagedProhibitionRule {
  readonly id: string
  readonly rule: string
  readonly fromChapter?: number
  readonly toChapter?: number
  readonly phaseLabel?: string
}

function parsePositiveChapter(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  const rounded = Math.floor(value)
  return rounded >= 1 ? rounded : undefined
}

function normalizeSingleStagedProhibition(
  item: unknown,
  fallbackIndex: number,
  seenIds: Set<string>,
): StagedProhibitionRule | null {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null
  const rec = item as Record<string, unknown>
  const rule = typeof rec.rule === "string" ? rec.rule.trim() : ""
  if (!rule) return null

  const rawId = typeof rec.id === "string" ? rec.id.trim() : ""
  const baseId = rawId || `staged-${fallbackIndex + 1}`
  let id = baseId
  let suffix = 2
  while (seenIds.has(id)) {
    id = `${baseId}-${suffix}`
    suffix += 1
  }
  seenIds.add(id)

  let fromChapter = parsePositiveChapter(rec.fromChapter)
  let toChapter = parsePositiveChapter(rec.toChapter)
  if (fromChapter !== undefined && toChapter !== undefined && fromChapter > toChapter) {
    ;[fromChapter, toChapter] = [toChapter, fromChapter]
  }
  const phaseLabel = typeof rec.phaseLabel === "string" && rec.phaseLabel.trim()
    ? rec.phaseLabel.trim()
    : undefined

  return {
    id,
    rule,
    ...(fromChapter !== undefined ? { fromChapter } : {}),
    ...(toChapter !== undefined ? { toChapter } : {}),
    ...(phaseLabel !== undefined ? { phaseLabel } : {}),
  }
}

/** 防御性规范化分阶段红线数组，过滤非法项、交换倒挂区间并去重 ID。 */
export function normalizeStagedProhibitions(raw: unknown): StagedProhibitionRule[] {
  if (!Array.isArray(raw)) return []
  const seenIds = new Set<string>()
  const out: StagedProhibitionRule[] = []
  raw.forEach((item, idx) => {
    const normalized = normalizeSingleStagedProhibition(item, idx, seenIds)
    if (normalized) out.push(normalized)
  })
  return out
}

/** 供 normalizeBookRules 单行挂载分阶段红线（零新增分支复杂度）。 */
export function attachNormalizedStagedProhibitions(rules: BookRules, raw: unknown): BookRules {
  const staged = normalizeStagedProhibitions(raw)
  if (staged.length > 0) {
    rules.stagedProhibitions = staged
  }
  return rules
}

/** 校验 `book-rules.json` 中 `stagedProhibitions` 原始字段形态。 */
export function validateStagedProhibitionsSchema(
  raw: unknown,
): Array<{ path: string; key: string; message: string }> {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    return [{ path: "stagedProhibitions", key: "stagedProhibitions", message: 'Field "stagedProhibitions" must be an array.' }]
  }
  const issues: Array<{ path: string; key: string; message: string }> = []
  raw.forEach((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      issues.push({
        path: `stagedProhibitions[${idx}]`,
        key: "stagedProhibitions",
        message: `stagedProhibitions[${idx}] must be a plain object.`,
      })
      return
    }
    const rec = item as Record<string, unknown>
    if (typeof rec.rule !== "string" || !rec.rule.trim()) {
      issues.push({
        path: `stagedProhibitions[${idx}].rule`,
        key: "rule",
        message: `stagedProhibitions[${idx}].rule must be a non-empty string.`,
      })
    }
  })
  return issues
}

/** 按当前写作章节号筛选生效的分阶段红线；未指定章节号时返回全部规则。 */
export function filterActiveStagedProhibitions(
  rules: readonly StagedProhibitionRule[] | undefined,
  targetChapter?: number,
): StagedProhibitionRule[] {
  if (!rules || rules.length === 0) return []
  const chapter = parsePositiveChapter(targetChapter)
  if (chapter === undefined) return [...rules]
  return rules.filter((item) => {
    if (item.fromChapter !== undefined && chapter < item.fromChapter) return false
    if (item.toChapter !== undefined && chapter > item.toChapter) return false
    return true
  })
}

function formatStagedRangeLabel(item: StagedProhibitionRule): string {
  const parts: string[] = []
  if (item.phaseLabel) parts.push(item.phaseLabel)
  if (item.fromChapter !== undefined && item.toChapter !== undefined) {
    parts.push(`第${item.fromChapter}-${item.toChapter}章`)
  } else if (item.fromChapter !== undefined) {
    parts.push(`第${item.fromChapter}章起`)
  } else if (item.toChapter !== undefined) {
    parts.push(`至第${item.toChapter}章`)
  }
  return parts.length > 0 ? `[${parts.join(" · ")}] ` : ""
}

/** 将指定章节下生效的分阶段红线渲染为 Prompt 约束行。 */
export function stagedProhibitionsToPromptLines(
  rules: readonly StagedProhibitionRule[] | undefined,
  targetChapter?: number,
): string[] {
  const active = filterActiveStagedProhibitions(rules, targetChapter)
  if (active.length === 0) return []
  const formatted = active.map((item) => `${formatStagedRangeLabel(item)}${item.rule}`)
  const chapterSuffix = parsePositiveChapter(targetChapter) !== undefined
    ? `（第${Math.floor(targetChapter!)}章生效）`
    : ""
  return [`分阶段红线${chapterSuffix}：${formatted.join("；")}`]
}
