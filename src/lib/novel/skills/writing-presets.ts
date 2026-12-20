// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * writing-presets.ts — 新建小说项目开箱写作预设目录与非阻断 best-effort 应用封装（P1-D）。
 *
 * 纪律：
 * - 零副作用纯目录，1:1 映射至 `BUILT_IN_CRAFT_PRESETS` 已验证的 4 套内置技法预设；
 * - 严禁修改 `DEFAULT_NOVEL_CONFIG`；
 * - 应用预设始终走 best-effort 非阻断语义：失败经 `redactLogText` 脱敏记 warn，绝不抛错阻断建项。
 */

import { logger, redactLogText, toErrorMessage } from "@/lib/utils"
import { applyCraftPresetToProject } from "./craft-preset-applier"

/** 向导题材基调（与 welcome-wizard 的 WriterGenreTone 结构等价，避免 novel 逆向依赖 app 层）。 */
export type WritingPresetWizardTone = "fantasy" | "mystery" | "scifi" | "realistic" | "general"

/** 4 套开箱精选预设 ID（均与 BUILT_IN_CRAFT_PRESETS 现有 ID 严格 1:1 对应）。 */
export type CuratedWritingPresetId =
  | "commercial-thrill"
  | "deathgame-puzzle"
  | "cuttlefish-mystery"
  | "literary-wuxia-history"

/** 开箱写作预设可选值（含跳过应用 `"none"`）。 */
export type OutOfBoxWritingPresetId = CuratedWritingPresetId | "none"

export interface OutOfBoxWritingPresetOption {
  readonly id: CuratedWritingPresetId
  readonly label: string
  readonly description: string
  readonly genreTags: readonly string[]
  readonly genreTagKeys: readonly string[]
  readonly recommendedTones: readonly WritingPresetWizardTone[]
}

export interface ApplyOutOfBoxWritingPresetResult {
  applied: boolean
  presetId: OutOfBoxWritingPresetId
  skipped?: boolean
  error?: string
}

/** 4 套面向新手与主流连载题材的开箱写作预设目录。 */
export const OUT_OF_BOX_WRITING_PRESETS: readonly OutOfBoxWritingPresetOption[] = [
  {
    id: "commercial-thrill",
    label: "商业爽文快节奏",
    description: "开篇快钩、强期待感推进与高频爽点兑现，适合玄幻修仙、都市高武与系统连载。",
    genreTags: ["玄幻修仙", "都市高武", "系统连载"],
    genreTagKeys: ["fantasyCultivation", "urbanPower", "systemSerial"],
    recommendedTones: ["fantasy", "general"],
  },
  {
    id: "deathgame-puzzle",
    label: "悬疑智斗博弈",
    description: "高压规则倒计时、伏笔接力与公平多重反转，适合悬疑推理、无限流与都市暗战。",
    genreTags: ["悬疑推理", "无限流", "高智商博弈"],
    genreTagKeys: ["mysteryDeduction", "infiniteFlow", "mindGame"],
    recommendedTones: ["mystery"],
  },
  {
    id: "cuttlefish-mystery",
    label: "硬核设定推演",
    description: "强世界观规则代价、多势力信息差与细节考据，适合科幻星际、西幻神秘学与硬核设定。",
    genreTags: ["科幻星际", "硬核设定", "多势力博弈"],
    genreTagKeys: ["sciFiInterstellar", "hardWorldbuilding", "factionIntrigue"],
    recommendedTones: ["scifi"],
  },
  {
    id: "literary-wuxia-history",
    label: "现实群像正剧",
    description: "冷峻克制叙事、多视点群像刻画与扎实生活质感，适合现实情感、历史正剧与传统武侠。",
    genreTags: ["现实群像", "历史正剧", "冷峻写实"],
    genreTagKeys: ["realisticEnsemble", "historicalDrama", "grittyRealism"],
    recommendedTones: ["realistic"],
  },
] as const

/** 按向导题材基调映射默认推荐的开箱写作预设 ID。 */
export function resolveDefaultWritingPresetId(
  wizardTone?: WritingPresetWizardTone | null,
): CuratedWritingPresetId {
  switch (wizardTone) {
    case "mystery":
      return "deathgame-puzzle"
    case "scifi":
      return "cuttlefish-mystery"
    case "realistic":
      return "literary-wuxia-history"
    case "fantasy":
    case "general":
    default:
      return "commercial-thrill"
  }
}

/**
 * 以 best-effort 方式在新建项目完成后应用所选开箱写作预设：
 * - `presetId === "none"` 时直接跳过返回 `{ applied: false, presetId, skipped: true }`；
 * - 底层 `applyCraftPresetToProject` 抛错时经 `redactLogText` 脱敏记录 warn，永不向外抛出阻断建项。
 */
export async function applyOutOfBoxWritingPresetBestEffort(
  projectPath: string,
  presetId: OutOfBoxWritingPresetId,
): Promise<ApplyOutOfBoxWritingPresetResult> {
  if (presetId === "none") {
    return { applied: false, presetId, skipped: true }
  }
  try {
    await applyCraftPresetToProject(projectPath, presetId)
    return { applied: true, presetId }
  } catch (err) {
    const safeError = redactLogText(toErrorMessage(err))
    logger.warn("writing-presets", "Out-of-box writing preset apply failed (best-effort)", {
      presetId,
      error: safeError,
    })
    return { applied: false, presetId, error: safeError }
  }
}
