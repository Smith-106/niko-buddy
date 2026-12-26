// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * style07-immersion.ts — STYLE-07 读者沉浸三问结构化审校契约（纯函数，零 LLM）。
 *
 * 三问维度：
 * 1. `emotionalArc` — 本章是否呈现清晰的情绪起伏/转折弧线？
 * 2. `sensoryAnchor` — 关键场景是否落地了具体可感的感官锚点（视/听/触/嗅/温等）？
 * 3. `readerQuestion` — 本章是否留下或推进了让读者继续翻页的具体悬念/期待？
 */

export const STYLE07_QUESTION_KEYS = [
  "emotionalArc",
  "sensoryAnchor",
  "readerQuestion",
] as const

export type Style07QuestionKey = (typeof STYLE07_QUESTION_KEYS)[number]

export interface Style07ImmersionChecks {
  emotionalArc: boolean
  sensoryAnchor: boolean
  readerQuestion: boolean
  notes?: string
}

export interface Style07ImmersionEvaluation {
  passed: boolean
  answeredCount: number
  missingKeys: Style07QuestionKey[]
  summary: string
}

const STYLE07_LABELS: Record<Style07QuestionKey, string> = {
  emotionalArc: "情绪弧线",
  sensoryAnchor: "感官锚点",
  readerQuestion: "读者追问",
}

/** 评估 STYLE-07 读者沉浸三问是否全部通过。 */
export function evaluateStyle07Immersion(
  checks: Style07ImmersionChecks | null | undefined,
): Style07ImmersionEvaluation {
  if (!checks) {
    return {
      passed: false,
      answeredCount: 0,
      missingKeys: [...STYLE07_QUESTION_KEYS],
      summary: "缺少 STYLE-07 读者沉浸三问结构化核验字段",
    }
  }
  const missingKeys: Style07QuestionKey[] = []
  let answeredCount = 0
  for (const key of STYLE07_QUESTION_KEYS) {
    if (checks[key] === true) answeredCount += 1
    else missingKeys.push(key)
  }
  const passed = missingKeys.length === 0
  return {
    passed,
    answeredCount,
    missingKeys,
    summary: passed
      ? "STYLE-07 读者沉浸三问全部通过（3/3）"
      : `STYLE-07 读者沉浸三问未通过（${answeredCount}/3），缺失：${missingKeys.map((k) => STYLE07_LABELS[k]).join("、")}`,
  }
}

/** 从未知 JSON 对象防御性提取 STYLE-07 读者沉浸三问结构；缺必填布尔字段返回 null。 */
export function parseStyle07ImmersionFromUnknown(raw: unknown): Style07ImmersionChecks | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (
    typeof obj.emotionalArc !== "boolean"
    || typeof obj.sensoryAnchor !== "boolean"
    || typeof obj.readerQuestion !== "boolean"
  ) {
    return null
  }
  const notes = typeof obj.notes === "string" && obj.notes.trim().length > 0
    ? obj.notes.trim().slice(0, 1000)
    : undefined
  return {
    emotionalArc: obj.emotionalArc,
    sensoryAnchor: obj.sensoryAnchor,
    readerQuestion: obj.readerQuestion,
    ...(notes ? { notes } : {}),
  }
}

/** 构造注入审校 prompt 的 STYLE-07 读者沉浸三问说明块。 */
export function buildStyle07ReviewPromptFragment(): string {
  return [
    "STYLE-07 读者沉浸三问（结构化核验字段 `style07Immersion`）：",
    "- `emotionalArc` (boolean): 本章是否呈现清晰的情绪起伏/转折弧线？",
    "- `sensoryAnchor` (boolean): 关键场景是否落地具体可感的感官锚点（视/听/触/嗅/温）？",
    "- `readerQuestion` (boolean): 是否留下或推进了驱使读者继续翻页的具体悬念/期待？",
    "- `notes` (可选 string): 对未满足项的正文定位与简短说明。",
  ].join("\n")
}
