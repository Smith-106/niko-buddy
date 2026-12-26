// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * volume-production-kit.ts — Wave C 卷级三件套（人物声线配额、逐章工程细纲、确定性连续性账本）。
 *
 * 作为 `OutlineModelVolume.productionKit?` 的可选字段挂载；缺省 `undefined` 时完全不改变既有
 * `OUTLINE_MODEL_SCHEMA_VERSION = 2` 与 `outlineModelContentKey` 摘要字节。
 * 纯函数、零 I/O、零 LLM。
 */

export interface VolumeCharacterVoiceQuota {
  characterName: string
  /** 本卷最少出场章数（可选）。 */
  minAppearances?: number
  /** 本卷最多出场章数（可选）。 */
  maxAppearances?: number
  /** 角色专属口癖/声线锚点提示（可选）。 */
  voiceMarkers?: string[]
}

export interface ChapterLedgerBalanceTrack {
  /** 账目稳定键（例如 `gold:protagonist`、`cultivation:linyuan`）。 */
  accountKey: string
  /** 本章期初值。 */
  opening: number
  /** 本章变动量（收入为正，支出为负）。 */
  delta: number
  /** 本章期末值（须满足 `opening + delta == closing`）。 */
  closing: number
  unit?: string
  kind?: "currency" | "cultivation" | "resource" | "other"
  /** 若为 true，严禁期末低于期初（适用于修为/境界累计值等单调量）。 */
  monotonicNonDecreasing?: boolean
}

export type SeasonName = "spring" | "summer" | "autumn" | "winter"

export interface ChapterSeasonDateAnchor {
  season: SeasonName
  /** 连续时间轴天数索引（单调不减）。 */
  dayIndex: number
  /** 可选历法显示标签（如「大宣三年春三月」）。 */
  label?: string
}

export interface ChapterDeterministicLedger {
  chapter: number
  balances: ChapterLedgerBalanceTrack[]
  appearingCharacters?: string[]
  seasonAnchor?: ChapterSeasonDateAnchor
}

export interface VolumeChapterBlueprint {
  chapter: number
  title?: string
  objective: string
  requiredCharacters?: string[]
  forbiddenCharacters?: string[]
  keyLedgerChanges?: string[]
  targetWords?: number
}

export interface VolumeProductionKit {
  version?: string
  characterVoiceQuotas?: VolumeCharacterVoiceQuota[]
  chapterBlueprints?: VolumeChapterBlueprint[]
  continuityLedger?: ChapterDeterministicLedger[]
}

const VALID_SEASONS: ReadonlySet<string> = new Set(["spring", "summer", "autumn", "winter"])

function isValidFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

function validateVoiceQuotas(
  quotas: readonly VolumeCharacterVoiceQuota[] | undefined,
  prefix: string,
  issues: string[],
): void {
  if (!quotas) return
  if (!Array.isArray(quotas)) {
    issues.push(`${prefix}.characterVoiceQuotas 必须是数组`)
    return
  }
  const seen = new Set<string>()
  quotas.forEach((q, idx) => {
    const p = `${prefix}.characterVoiceQuotas[${idx}]`
    const name = typeof q?.characterName === "string" ? q.characterName.trim() : ""
    if (!name) {
      issues.push(`${p}.characterName 不能为空`)
      return
    }
    if (seen.has(name)) {
      issues.push(`${p}: 角色「${name}」配额重复`)
    }
    seen.add(name)
    if (q.minAppearances !== undefined && (!Number.isInteger(q.minAppearances) || q.minAppearances < 0)) {
      issues.push(`${p}.minAppearances 必须是非负整数`)
    }
    if (q.maxAppearances !== undefined && (!Number.isInteger(q.maxAppearances) || q.maxAppearances < 0)) {
      issues.push(`${p}.maxAppearances 必须是非负整数`)
    }
    if (
      q.minAppearances !== undefined
      && q.maxAppearances !== undefined
      && q.minAppearances > q.maxAppearances
    ) {
      issues.push(`${p}: minAppearances (${q.minAppearances}) 不能大于 maxAppearances (${q.maxAppearances})`)
    }
  })
}

function validateChapterBlueprints(
  blueprints: readonly VolumeChapterBlueprint[] | undefined,
  prefix: string,
  issues: string[],
): void {
  if (!blueprints) return
  if (!Array.isArray(blueprints)) {
    issues.push(`${prefix}.chapterBlueprints 必须是数组`)
    return
  }
  const seen = new Set<number>()
  blueprints.forEach((bp, idx) => {
    const p = `${prefix}.chapterBlueprints[${idx}]`
    if (!Number.isInteger(bp?.chapter) || bp.chapter < 1) {
      issues.push(`${p}.chapter 必须是 >= 1 的整数`)
    } else if (seen.has(bp.chapter)) {
      issues.push(`${p}: 章号 ${bp.chapter} 细纲重复`)
    } else {
      seen.add(bp.chapter)
    }
    if (typeof bp?.objective !== "string" || !bp.objective.trim()) {
      issues.push(`${p}.objective 不能为空`)
    }
    if (bp?.targetWords !== undefined && (!Number.isInteger(bp.targetWords) || bp.targetWords < 100)) {
      issues.push(`${p}.targetWords 必须是 >= 100 的整数`)
    }
  })
}

function validateContinuityLedgers(
  ledgers: readonly ChapterDeterministicLedger[] | undefined,
  prefix: string,
  issues: string[],
): void {
  if (!ledgers) return
  if (!Array.isArray(ledgers)) {
    issues.push(`${prefix}.continuityLedger 必须是数组`)
    return
  }
  const seenChapters = new Set<number>()
  ledgers.forEach((entry, idx) => {
    const p = `${prefix}.continuityLedger[${idx}]`
    if (!Number.isInteger(entry?.chapter) || entry.chapter < 1) {
      issues.push(`${p}.chapter 必须是 >= 1 的整数`)
    } else if (seenChapters.has(entry.chapter)) {
      issues.push(`${p}: 章号 ${entry.chapter} 账本重复`)
    } else {
      seenChapters.add(entry.chapter)
    }
    const balances = entry?.balances
    if (!Array.isArray(balances)) {
      issues.push(`${p}.balances 必须是数组`)
    } else {
      balances.forEach((b, bIdx) => {
        const bp = `${p}.balances[${bIdx}]`
        if (typeof b?.accountKey !== "string" || !b.accountKey.trim()) {
          issues.push(`${bp}.accountKey 不能为空`)
        }
        if (!isValidFiniteNumber(b?.opening) || !isValidFiniteNumber(b?.delta) || !isValidFiniteNumber(b?.closing)) {
          issues.push(`${bp}: opening/delta/closing 必须是有限数字`)
        }
      })
    }
    if (entry?.seasonAnchor !== undefined) {
      const sa = entry.seasonAnchor
      if (!VALID_SEASONS.has(sa.season)) {
        issues.push(`${p}.seasonAnchor.season 必须是 spring | summer | autumn | winter`)
      }
      if (!isValidFiniteNumber(sa.dayIndex) || sa.dayIndex < 0) {
        issues.push(`${p}.seasonAnchor.dayIndex 必须是非负有限数字`)
      }
    }
  })
}

/** 结构校验卷级三件套（`VolumeProductionKit`）。 */
export function validateVolumeProductionKit(
  kit: VolumeProductionKit | undefined,
  volumeNumber?: number,
): { ok: boolean; issues: string[] } {
  if (!kit) return { ok: true, issues: [] }
  const prefix = volumeNumber !== undefined ? `volume[${volumeNumber}].productionKit` : "productionKit"
  const issues: string[] = []
  validateVoiceQuotas(kit.characterVoiceQuotas, prefix, issues)
  validateChapterBlueprints(kit.chapterBlueprints, prefix, issues)
  validateContinuityLedgers(kit.continuityLedger, prefix, issues)
  return { ok: issues.length === 0, issues }
}
