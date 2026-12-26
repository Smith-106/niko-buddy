// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * double-entry-ledger-validator.ts — Wave C 跨章/跨卷程序化复式平账校验器。
 *
 * 确定性校验（零 LLM、零 I/O）：
 * 1. 期初 == 前章期末（支持跨卷连续校验）
 * 2. 货币/修为/资源加减守恒（`opening + delta == closing`）与单调不减约束
 * 3. 卷级/全局人物出场配额上限与下限
 * 4. 季节历法不跳季与 `dayIndex` 单调递增
 */

import type {
  ChapterDeterministicLedger,
  SeasonName,
  VolumeCharacterVoiceQuota,
  VolumeProductionKit,
} from "../planning/volume-production-kit"

export type DoubleEntryDiscrepancyCode =
  | "opening_closing_mismatch"
  | "arithmetic_conservation_failed"
  | "monotonicity_violated"
  | "quota_under_min"
  | "quota_over_max"
  | "season_skipped"
  | "day_index_regressed"

export interface DoubleEntryDiscrepancy {
  code: DoubleEntryDiscrepancyCode
  severity: "error" | "warning"
  chapter: number
  volume?: number
  subject: string
  message: string
  expected?: string | number
  actual?: string | number
}

export interface DoubleEntryVolumeInput {
  volume: number
  kit: VolumeProductionKit
}

export interface DoubleEntryReconciliationInput {
  volumes?: readonly DoubleEntryVolumeInput[]
  ledgers?: readonly ChapterDeterministicLedger[]
  characterQuotas?: readonly VolumeCharacterVoiceQuota[]
}

export interface DoubleEntryReconciliationReport {
  ok: boolean
  errorCount: number
  warningCount: number
  checkedChapters: number
  discrepancies: DoubleEntryDiscrepancy[]
  characterAppearances: Record<string, number>
}

const SEASON_ORDER: Readonly<Record<SeasonName, number>> = {
  spring: 0,
  summer: 1,
  autumn: 2,
  winter: 3,
}

const ARITHMETIC_EPSILON = 1e-6

interface FlattenedLedgerEntry {
  volume?: number
  chapter: number
  ledger: ChapterDeterministicLedger
}

function flattenLedgerEntries(input: DoubleEntryReconciliationInput): FlattenedLedgerEntry[] {
  const out: FlattenedLedgerEntry[] = []
  if (input.volumes && input.volumes.length > 0) {
    const sortedVols = [...input.volumes].sort((a, b) => a.volume - b.volume)
    for (const v of sortedVols) {
      const entries = v.kit.continuityLedger ?? []
      for (const ledger of entries) {
        out.push({ volume: v.volume, chapter: ledger.chapter, ledger })
      }
    }
  } else if (input.ledgers && input.ledgers.length > 0) {
    for (const ledger of input.ledgers) {
      out.push({ chapter: ledger.chapter, ledger })
    }
  }
  out.sort((a, b) => (a.volume ?? 0) - (b.volume ?? 0) || a.chapter - b.chapter)
  return out
}

function checkBalanceTracks(
  entries: readonly FlattenedLedgerEntry[],
  discrepancies: DoubleEntryDiscrepancy[],
): void {
  const lastClosingByKey = new Map<string, { value: number; chapter: number; volume?: number }>()
  for (const item of entries) {
    for (const track of item.ledger.balances) {
      const key = track.accountKey.trim()
      if (!key) continue

      const prev = lastClosingByKey.get(key)
      if (prev && Math.abs(track.opening - prev.value) > ARITHMETIC_EPSILON) {
        discrepancies.push({
          code: "opening_closing_mismatch",
          severity: "error",
          chapter: item.chapter,
          ...(item.volume !== undefined ? { volume: item.volume } : {}),
          subject: key,
          message: `账目「${key}」第 ${item.chapter} 章期初（${track.opening}）不等于第 ${prev.chapter} 章期末（${prev.value}）`,
          expected: prev.value,
          actual: track.opening,
        })
      }

      const expectedClosing = track.opening + track.delta
      if (Math.abs(track.closing - expectedClosing) > ARITHMETIC_EPSILON) {
        discrepancies.push({
          code: "arithmetic_conservation_failed",
          severity: "error",
          chapter: item.chapter,
          ...(item.volume !== undefined ? { volume: item.volume } : {}),
          subject: key,
          message: `账目「${key}」第 ${item.chapter} 章收支不平：期初 ${track.opening} + 变动 ${track.delta} = ${expectedClosing}，实际期末 ${track.closing}`,
          expected: expectedClosing,
          actual: track.closing,
        })
      }

      const checkMonotonic = track.monotonicNonDecreasing === true || track.kind === "cultivation"
      if (checkMonotonic && track.closing + ARITHMETIC_EPSILON < track.opening) {
        discrepancies.push({
          code: "monotonicity_violated",
          severity: track.monotonicNonDecreasing === true ? "error" : "warning",
          chapter: item.chapter,
          ...(item.volume !== undefined ? { volume: item.volume } : {}),
          subject: key,
          message: `账目「${key}」第 ${item.chapter} 章出现负向回退（${track.opening} -> ${track.closing}）`,
          expected: `>= ${track.opening}`,
          actual: track.closing,
        })
      }

      lastClosingByKey.set(key, {
        value: track.closing,
        chapter: item.chapter,
        volume: item.volume,
      })
    }
  }
}

function checkSeasonCalendar(
  entries: readonly FlattenedLedgerEntry[],
  discrepancies: DoubleEntryDiscrepancy[],
): void {
  let prevSeason: SeasonName | undefined
  let prevDay: number | undefined
  let prevChapter = 0

  for (const item of entries) {
    const sa = item.ledger.seasonAnchor
    if (!sa) continue
    if (prevDay !== undefined && sa.dayIndex < prevDay) {
      discrepancies.push({
        code: "day_index_regressed",
        severity: "error",
        chapter: item.chapter,
        ...(item.volume !== undefined ? { volume: item.volume } : {}),
        subject: "calendar:dayIndex",
        message: `历法天数倒退：第 ${item.chapter} 章 dayIndex=${sa.dayIndex} < 第 ${prevChapter} 章 dayIndex=${prevDay}`,
        expected: `>= ${prevDay}`,
        actual: sa.dayIndex,
      })
    }
    if (prevSeason !== undefined) {
      const step = (SEASON_ORDER[sa.season] - SEASON_ORDER[prevSeason] + 4) % 4
      if (step >= 2) {
        discrepancies.push({
          code: "season_skipped",
          severity: "error",
          chapter: item.chapter,
          ...(item.volume !== undefined ? { volume: item.volume } : {}),
          subject: "calendar:season",
          message: `季节历法跳季：第 ${prevChapter} 章（${prevSeason}）直接跳至第 ${item.chapter} 章（${sa.season}）`,
          expected: `${prevSeason} 或下一季`,
          actual: sa.season,
        })
      }
    }
    prevSeason = sa.season
    prevDay = sa.dayIndex
    prevChapter = item.chapter
  }
}

function countAndCheckQuotas(
  quotas: readonly VolumeCharacterVoiceQuota[],
  entries: readonly FlattenedLedgerEntry[],
  scopeVolume: number | undefined,
  discrepancies: DoubleEntryDiscrepancy[],
  globalCounts: Record<string, number>,
): void {
  const counts = new Map<string, number>()
  const lastChapter = entries.length > 0 ? entries[entries.length - 1]!.chapter : 0
  for (const item of entries) {
    const uniqueNames = new Set((item.ledger.appearingCharacters ?? []).map((n) => n.trim()).filter(Boolean))
    for (const name of uniqueNames) {
      counts.set(name, (counts.get(name) ?? 0) + 1)
      if (scopeVolume !== undefined || globalCounts[name] === undefined) {
        globalCounts[name] = (globalCounts[name] ?? 0) + 1
      }
    }
  }
  for (const quota of quotas) {
    const name = quota.characterName.trim()
    if (!name) continue
    const actual = counts.get(name) ?? 0
    if (quota.minAppearances !== undefined && actual < quota.minAppearances) {
      discrepancies.push({
        code: "quota_under_min",
        severity: "warning",
        chapter: lastChapter,
        ...(scopeVolume !== undefined ? { volume: scopeVolume } : {}),
        subject: name,
        message: `角色「${name}」出场 ${actual} 章，低于${scopeVolume !== undefined ? `第 ${scopeVolume} 卷` : ""}配额下限 ${quota.minAppearances}`,
        expected: quota.minAppearances,
        actual,
      })
    }
    if (quota.maxAppearances !== undefined && actual > quota.maxAppearances) {
      discrepancies.push({
        code: "quota_over_max",
        severity: "error",
        chapter: lastChapter,
        ...(scopeVolume !== undefined ? { volume: scopeVolume } : {}),
        subject: name,
        message: `角色「${name}」出场 ${actual} 章，超出${scopeVolume !== undefined ? `第 ${scopeVolume} 卷` : ""}配额上限 ${quota.maxAppearances}`,
        expected: quota.maxAppearances,
        actual,
      })
    }
  }
}

function countAppearingCharacters(
  entries: readonly FlattenedLedgerEntry[],
  targetMap: Record<string, number>,
): void {
  for (const item of entries) {
    for (const rawName of new Set(item.ledger.appearingCharacters ?? [])) {
      const name = rawName.trim()
      if (name) targetMap[name] = (targetMap[name] ?? 0) + 1
    }
  }
}

/** 跨章/跨卷程序化复式平账校验入口（零 LLM 纯函数）。 */
export function reconcileDoubleEntryLedgers(
  input: DoubleEntryReconciliationInput,
): DoubleEntryReconciliationReport {
  const entries = flattenLedgerEntries(input)
  const discrepancies: DoubleEntryDiscrepancy[] = []
  const characterAppearances: Record<string, number> = {}

  checkBalanceTracks(entries, discrepancies)
  checkSeasonCalendar(entries, discrepancies)

  if (input.volumes && input.volumes.length > 0) {
    for (const v of input.volumes) {
      const volEntries = entries.filter((e) => e.volume === v.volume)
      const quotas = v.kit.characterVoiceQuotas ?? []
      if (quotas.length > 0) {
        countAndCheckQuotas(quotas, volEntries, v.volume, discrepancies, characterAppearances)
      } else {
        countAppearingCharacters(volEntries, characterAppearances)
      }
    }
  } else {
    countAppearingCharacters(entries, characterAppearances)
    if (input.characterQuotas && input.characterQuotas.length > 0) {
      countAndCheckQuotas(input.characterQuotas, entries, undefined, discrepancies, {})
    }
  }

  const errorCount = discrepancies.filter((d) => d.severity === "error").length
  const warningCount = discrepancies.filter((d) => d.severity === "warning").length
  return {
    ok: errorCount === 0,
    errorCount,
    warningCount,
    checkedChapters: entries.length,
    discrepancies,
    characterAppearances,
  }
}
