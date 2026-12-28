// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * foreshadowing.upsert 长跨度排期字段纯同步解析器（Issue #104-1）。
 */

import type { ForeshadowingHorizon } from "@/lib/novel/memory"

const FORESHADOWING_HORIZON_EXHAUSTIVE: Record<ForeshadowingHorizon, true> = {
  micro: true,
  arc: true,
  volume: true,
  epic: true,
}

export const FORESHADOWING_HORIZON_SET: ReadonlySet<string> = new Set(
  Object.keys(FORESHADOWING_HORIZON_EXHAUSTIVE),
)

export interface ParsedForeshadowingScheduleFields {
  horizon?: ForeshadowingHorizon
  targetVolume?: number
  targetPayoffRange?: [number, number]
  nextTouchChapter?: number
}

interface ScheduleValidatorCallbacks {
  validatePositiveInt: (
    raw: unknown,
    toolName: string,
    field: string,
    min: number,
    max: number,
  ) => number
  validatePositiveIntArray: (
    raw: unknown,
    toolName: string,
    field: string,
    maxItems: number,
    maxVal: number,
  ) => number[]
  maxChapterNumber: number
}

export function parseForeshadowingScheduleFields(
  clean: Record<string, unknown>,
  toolName: string,
  validators: ScheduleValidatorCallbacks,
): ParsedForeshadowingScheduleFields {
  const result: ParsedForeshadowingScheduleFields = {}
  if ("horizon" in clean) {
    if (typeof clean.horizon !== "string" || !FORESHADOWING_HORIZON_SET.has(clean.horizon)) {
      throw new Error(`${toolName}: \`horizon\` 仅支持 micro | arc | volume | epic`)
    }
    result.horizon = clean.horizon as ForeshadowingHorizon
  }
  if ("targetVolume" in clean) {
    result.targetVolume = validators.validatePositiveInt(
      clean.targetVolume,
      toolName,
      "targetVolume",
      1,
      10_000,
    )
  }
  if ("targetPayoffRange" in clean) {
    const pair = validators.validatePositiveIntArray(
      clean.targetPayoffRange,
      toolName,
      "targetPayoffRange",
      2,
      validators.maxChapterNumber,
    )
    if (pair.length !== 2 || pair[0] > pair[1]) {
      throw new Error(
        `${toolName}: \`targetPayoffRange\` 必须是 [startChapter, endChapter] 且 start <= end`,
      )
    }
    result.targetPayoffRange = [pair[0], pair[1]]
  }
  if ("nextTouchChapter" in clean) {
    result.nextTouchChapter = validators.validatePositiveInt(
      clean.nextTouchChapter,
      toolName,
      "nextTouchChapter",
      1,
      validators.maxChapterNumber,
    )
  }
  return result
}
