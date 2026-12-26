// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * pre-launch-maturity-gate.ts — Wave C 开书前设定成熟度红蓝自检门（纯函数，零 LLM）。
 *
 * 蓝方（完备度 4 项）：世界观蓝图合法、书规已加载、大纲具备卷与章、主角设定与声线配额就绪。
 * 红方（对抗风险 4 项）：purgeTerms 未混入豁免且防剧透解锁章合法、复式平账零 error、
 * 细纲无空目标、蓝图必填角色未失配。
 */

import type { BookRules } from "./book-rules"
import { validateWorldBlueprint, type WorldBlueprint } from "./world-blueprint"
import type { OutlineModel } from "./outline-model"
import { reconcileDoubleEntryLedgers } from "../review/double-entry-ledger-validator"

export interface MaturityCheckItem {
  id: string
  team: "blue" | "red"
  passed: boolean
  severity: "error" | "warning"
  message: string
}

export interface PreLaunchMaturityInput {
  bookRules?: BookRules | null
  worldBlueprint?: WorldBlueprint | null
  outlineModel?: OutlineModel | null
  knownCharacterNames?: readonly string[]
}

export interface PreLaunchMaturityReport {
  ready: boolean
  score: number
  passedCount: number
  totalCount: number
  blueChecks: MaturityCheckItem[]
  redChecks: MaturityCheckItem[]
  blockers: string[]
}

function buildBlueChecks(input: PreLaunchMaturityInput): MaturityCheckItem[] {
  const wbValidation = input.worldBlueprint ? validateWorldBlueprint(input.worldBlueprint) : null
  const worldOk = Boolean(input.worldBlueprint && wbValidation?.verdict === "complete")
  const rulesOk = Boolean(input.bookRules && input.bookRules.version)
  const volumeCount = input.outlineModel?.volumes.length ?? 0
  const chapterCount = input.outlineModel?.volumes.reduce((sum, v) => sum + v.chapters.length, 0) ?? 0
  const outlineOk = volumeCount > 0 && chapterCount > 0
  const hasProtagonist = Boolean(input.bookRules?.protagonist?.name?.trim())
  const hasQuotas = Boolean(
    input.outlineModel?.volumes.some((v) => (v.productionKit?.characterVoiceQuotas?.length ?? 0) > 0),
  )

  return [
    {
      id: "world_blueprint_valid",
      team: "blue",
      passed: worldOk,
      severity: "error",
      message: worldOk
        ? "世界观蓝图已就绪且校验通过"
        : input.worldBlueprint
          ? `世界观蓝图存在阻塞问题：${wbValidation?.findings.map((f) => f.message).slice(0, 2).join("；")}`
          : "缺少世界观蓝图（.novel/world-blueprint.json）",
    },
    {
      id: "book_rules_loaded",
      team: "blue",
      passed: rulesOk,
      severity: "error",
      message: rulesOk ? "书籍治理规则已加载" : "缺少书籍治理规则（.novel/book-rules.json）",
    },
    {
      id: "outline_has_volumes_and_chapters",
      team: "blue",
      passed: outlineOk,
      severity: "error",
      message: outlineOk
        ? `大纲结构就绪（${volumeCount} 卷 / ${chapterCount} 章）`
        : "大纲缺少卷或章节节点",
    },
    {
      id: "protagonist_and_voice_quotas_defined",
      team: "blue",
      passed: hasProtagonist && hasQuotas,
      severity: "warning",
      message: hasProtagonist && hasQuotas
        ? "主角人设锁与卷级声线配额均已定义"
        : `缺少${!hasProtagonist ? "主角人设锁" : ""}${!hasProtagonist && !hasQuotas ? "与" : ""}${!hasQuotas ? "卷级声线配额" : ""}`,
    },
  ]
}

function checkPurgeSpoilerConflict(rules: BookRules | null | undefined): MaturityCheckItem {
  const allowedSet = new Set(rules?.allowedDeviations ?? [])
  const collidedPurge = (rules?.purgeTerms ?? []).filter((t) => allowedSet.has(t))
  const badSpoiler = (rules?.spoilerGuards ?? []).filter((g) => !g.term.trim() || g.unlockChapter < 1)
  const purgeSpoilerOk = collidedPurge.length === 0 && badSpoiler.length === 0
  return {
    id: "no_purge_spoiler_collision",
    team: "red",
    passed: purgeSpoilerOk,
    severity: "error",
    message: purgeSpoilerOk
      ? "灭活残词与防剧透词库无冲突"
      : `检测到规则冲突：灭活词被误加豁免=[${collidedPurge.join("、")}]，非法防剧透项=${badSpoiler.length}`,
  }
}

function findMissingRequiredCast(
  volKits: ReadonlyArray<{ volume: number; kit: NonNullable<OutlineModel["volumes"][number]["productionKit"]> }>,
  knownCharacterNames: readonly string[] | undefined,
): string[] {
  const knownChars = new Set((knownCharacterNames ?? []).map((n) => n.trim()).filter(Boolean))
  const quotaChars = new Set(
    volKits.flatMap((v) => (v.kit.characterVoiceQuotas ?? []).map((q) => q.characterName.trim())),
  )
  if (knownChars.size === 0 && quotaChars.size === 0) return []
  const missingCast: string[] = []
  const requiredNames = volKits.flatMap((v) =>
    (v.kit.chapterBlueprints ?? []).flatMap((bp) => bp.requiredCharacters ?? []),
  )
  for (const req of requiredNames) {
    const name = req.trim()
    if (name && !knownChars.has(name) && !quotaChars.has(name) && !missingCast.includes(name)) {
      missingCast.push(name)
    }
  }
  return missingCast
}

function buildRedChecks(input: PreLaunchMaturityInput): MaturityCheckItem[] {
  const volKits = (input.outlineModel?.volumes ?? [])
    .filter((v) => v.productionKit !== undefined)
    .map((v) => ({ volume: v.number, kit: v.productionKit! }))
  const ledgerReport = reconcileDoubleEntryLedgers({ volumes: volKits })
  const emptyGoals = (input.outlineModel?.volumes ?? []).flatMap((v) =>
    v.chapters.filter((ch) => !ch.prose.goal?.trim()).map((ch) => ch.id),
  )
  const missingCast = findMissingRequiredCast(volKits, input.knownCharacterNames)

  return [
    checkPurgeSpoilerConflict(input.bookRules),
    {
      id: "no_double_entry_errors",
      team: "red",
      passed: ledgerReport.ok,
      severity: "error",
      message: ledgerReport.ok
        ? `复式平账自检通过（检查 ${ledgerReport.checkedChapters} 章）`
        : `复式平账检出 ${ledgerReport.errorCount} 项阻断误差`,
    },
    {
      id: "no_empty_chapter_goals",
      team: "red",
      passed: emptyGoals.length === 0,
      severity: "warning",
      message: emptyGoals.length === 0
        ? "全部章节均已声明本章目标"
        : `存在 ${emptyGoals.length} 章缺少目标（${emptyGoals.slice(0, 3).join("、")}）`,
    },
    {
      id: "character_cast_consistency",
      team: "red",
      passed: missingCast.length === 0,
      severity: "warning",
      message: missingCast.length === 0
        ? "卷级细纲必填角色与角色名册一致"
        : `以下必填角色未在角色库或声线配额登记：${missingCast.slice(0, 5).join("、")}`,
    },
  ]
}

/** 执行开书前设定成熟度红蓝自检门。 */
export function evaluatePreLaunchMaturityGate(input: PreLaunchMaturityInput): PreLaunchMaturityReport {
  const blueChecks = buildBlueChecks(input)
  const redChecks = buildRedChecks(input)
  const all = [...blueChecks, ...redChecks]
  const passedCount = all.filter((c) => c.passed).length
  const blockers = all.filter((c) => !c.passed && c.severity === "error").map((c) => `[${c.team}/${c.id}] ${c.message}`)
  return {
    ready: blockers.length === 0,
    score: Math.round((passedCount / all.length) * 100),
    passedCount,
    totalCount: all.length,
    blueChecks,
    redChecks,
    blockers,
  }
}
