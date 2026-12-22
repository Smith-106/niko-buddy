/**
 * de-ai-hit-labels.ts — 去AI味检测命中项的展示标签映射（RV-005 i18n）
 *
 * 背景：`DeAiDetectionHit.category` / `.suggestion` 的取值来自中文分级表与机械层词库
 * （`src/lib/novel/de-ai/de-ai-tiered-table.ts` / `de-ai-adapter.ts`），是**数据**而非界面文案；
 * 界面若直接渲染这些中文值，英文 locale 下会出现中文泄漏。
 *
 * 做法（不改 lib 数据、不改解析契约）：从 `zh.json` 既有 `novel.deai.category` /
 * `novel.deai.suggestion` 反向构建数据值 → i18n key 映射，对话框再经 `t()` 动态渲染；
 * 用户自定义/未来新增的表项没有映射时回退原文，零硬编码 CJK 字面量。
 */

import zh from "@/i18n/zh.json"

function buildReverseKeyMap(
  section: Record<string, string>,
  prefix: string,
): Readonly<Record<string, string>> {
  const map: Record<string, string> = {}
  for (const [subKey, zhLabel] of Object.entries(section)) {
    map[zhLabel] = `${prefix}.${subKey}`
  }
  return map
}

/** 分级表分类标签 → i18n key（含机械层通用分类） */
export const DE_AI_HIT_CATEGORY_KEYS: Readonly<Record<string, string>> = buildReverseKeyMap(
  zh.novel.deai.category,
  "novel.deai.category",
)

/** 改写建议 → i18n key（含机械层通用建议） */
export const DE_AI_HIT_SUGGESTION_KEYS: Readonly<Record<string, string>> = buildReverseKeyMap(
  zh.novel.deai.suggestion,
  "novel.deai.suggestion",
)

/** 分级徽标：1A / 1B / 3 走插值 key，slop（机械层正则/词库命中）单独一条 */
export const DE_AI_TIER_LABEL_KEY = "novel.deai.tierLabel"
export const DE_AI_TIER_MECHANICAL_KEY = "novel.deai.tierMechanicalLayer"

/** slopClass 徽标（clean / warn / block） */
export const DE_AI_SLOP_CLASS_KEYS: Readonly<Record<string, string>> = {
  clean: "novel.deai.slopClassClean",
  warn: "novel.deai.slopClassWarn",
  block: "novel.deai.slopClassBlock",
}
