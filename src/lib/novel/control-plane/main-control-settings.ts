// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 主控运行设置视图模型（W2 / G1）
 *
 * 纯函数：不读 store、不写盘、不做 i18n，只做「字段投影 + 归一」，
 * 让「空串=跟随会话模型」「缺省=warn」「越界钳制」这类显示语义收在一处，
 * 组件只负责交互与写回（写回一律经 persistNovelConfigPatch）。
 *
 * D2=C：写作模型字段已从设置面移除（model-resolver 不再有写作角色），本视图模型**不含**该字段。
 */

import type { AiWorkflowMode } from "@/lib/agent/workflow-mode"
import { resolveAiWorkflowMode } from "@/lib/agent/workflow-mode"
import {
  CHAPTER_TARGET_CHARS_MAX,
  CHAPTER_TARGET_CHARS_MIN,
  DEFAULT_NOVEL_CONFIG,
  MAIN_CONTROL_MAX_ROUNDS_DEFAULT,
  MAIN_CONTROL_MAX_ROUNDS_MAX,
  MAIN_CONTROL_MAX_ROUNDS_MIN,
  clampChapterTargetChars as clampChapterTargetCharsCanonical,
  clampMainControlMaxRounds as clampMainControlMaxRoundsCanonical,
  getNovelTaskModel,
  normalizeMainControlAutonomyMode as normalizeMainControlAutonomyModeCanonical,
} from "@/lib/novel-config-defaults"
import type { MainControlAutonomyMode, NovelConfig } from "@/types/app-config"

export type MainControlPreWriteGateMode = "warn" | "block"
export type { MainControlAutonomyMode }

export interface MainControlSettingsView {
  chapterTargetChars: number
  preWriteGateMode: MainControlPreWriteGateMode
  /** 空串 = 跟随会话模型（与设置页同一语义）。 */
  reviewModel: string
  sceneBreakdownEnabled: boolean
  literaryPolishAfterGate: boolean
  aiWorkflowMode: AiWorkflowMode
  /** 主控单次最大工具调用轮次（默认 24，范围 8..48）。 */
  mainControlMaxRounds: number
  /** 主控自主权限模式（默认 standard）。 */
  mainControlAutonomyMode: MainControlAutonomyMode
}

/** 与设置页 NovelNumberField 及 project-store 共享同一真源边界（DEF-055）。 */
export const MAIN_CONTROL_CHAPTER_TARGET_MIN = CHAPTER_TARGET_CHARS_MIN
export const MAIN_CONTROL_CHAPTER_TARGET_MAX = CHAPTER_TARGET_CHARS_MAX
/** 非法输入的回退值（= DEFAULT_NOVEL_CONFIG.chapterTargetChars）。 */
export const MAIN_CONTROL_CHAPTER_TARGET_FALLBACK = DEFAULT_NOVEL_CONFIG.chapterTargetChars
export {
  MAIN_CONTROL_MAX_ROUNDS_DEFAULT,
  MAIN_CONTROL_MAX_ROUNDS_MAX,
  MAIN_CONTROL_MAX_ROUNDS_MIN,
}

/** 目标字数钳制：非有限数或 <=0 回退默认值，其余夹到 [MIN, MAX] 并取整。 */
export function clampChapterTargetChars(value: number): number {
  return clampChapterTargetCharsCanonical(value)
}

/** 主控最大轮次钳制：非有限数或 <=0 回退默认 24，其余夹到 [8, 48] 并取整。 */
export function clampMainControlMaxRounds(value: unknown): number {
  return clampMainControlMaxRoundsCanonical(value)
}

/** 主控自主权限模式归一。 */
export function normalizeMainControlAutonomyMode(value: unknown): MainControlAutonomyMode {
  return normalizeMainControlAutonomyModeCanonical(value)
}

/**
 * 把 novelConfig + 全局 aiWorkflowMode 投影成主控设置块的显示模型。
 *
 * preWriteGateMode 缺省按 warn（与 DEFAULT_NOVEL_CONFIG.preWriteGateMode 一致）——
 * 注意该门控只在正式库写入（canon 双写 / 批量替换）时执法，主控草稿阶段不拦（D3=A）。
 */
export function projectMainControlSettings(
  novelConfig: NovelConfig,
  aiWorkflowMode: AiWorkflowMode,
): MainControlSettingsView {
  return {
    chapterTargetChars: clampChapterTargetChars(novelConfig.chapterTargetChars),
    preWriteGateMode: novelConfig.preWriteGateMode === "warn" ? "warn" : "block",
    reviewModel: getNovelTaskModel(novelConfig, "review"),
    sceneBreakdownEnabled: novelConfig.sceneBreakdownEnabled === true,
    literaryPolishAfterGate: !!novelConfig.literaryPolishAfterGate,
    aiWorkflowMode: resolveAiWorkflowMode(aiWorkflowMode),
    mainControlMaxRounds: clampMainControlMaxRounds(novelConfig.mainControlMaxRounds),
    mainControlAutonomyMode: normalizeMainControlAutonomyMode(novelConfig.mainControlAutonomyMode),
  }
}
