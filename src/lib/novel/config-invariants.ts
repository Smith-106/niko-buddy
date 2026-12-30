// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 零依赖安全不变量与轻量配置/章节判定原语。
 *
 * 专供 novel/kernel 与配置加载热路径直接导入，彻底切断对 zod、js-yaml 及
 * stage-output-journal 的静态传递依赖，并保持 100% 行为等价与 fail-closed 不变量。
 */

/**
 * 五安全不变量（MUST NOT 可被运行时关闭）。
 * 布尔值即语义：tech_visible_to_agent 恒 false；P0 硬门锁与 Draft-first 恒 true。
 */
export const SAFETY_INVARIANTS = Object.freeze({
  /** fold 写路径必须经 createAtomicJsonStore/writeFileAtomic（temp+fsync+rename） */
  fold_atomic_fsync: true,
  /** tech 对写作 Agent 不可见（routing.agent 无 tech + assertNoTechLeak 常驻） */
  tech_visible_to_agent: false,
  /** 晋升必有 accept 凭证（evaluateGate 无 bypass） */
  promotion_require_accept: true,
  /** P0 一致性硬门控强制锁定，不得被运行时或配置关闭 */
  p0_consistency_hard_gate_locked: true,
  /** Draft-first 安全边界：所有 AI 产出先入草稿，accept 后才回填正式正文与真源 */
  draft_first_required: true,
} as const)

export type SafetyInvariantName = keyof typeof SAFETY_INVARIANTS

/**
 * 断言不变量未被关闭：任何配置试图覆盖三不变量或携带任意未知键 → throw fail-loud。
 * 与 `z.object({}).strict().parse(config)` 保持严格等价：仅空纯对象通过，其余一律抛错。
 */
export function assertInvariantsNotDisabled(config: unknown): void {
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    const received = config === null ? "null" : Array.isArray(config) ? "array" : typeof config
    throw new Error(`Expected object, received ${received}`)
  }
  const keys = Object.keys(config)
  if (keys.length > 0) {
    const formatted = keys.map((k) => `'${k}'`).join(", ")
    throw new Error(`Unrecognized key(s) in object: ${formatted}`)
  }
}

/**
 * 只投影命中 SAFETY_INVARIANTS 的键（P1-IMP-01 运行时强制接线）。
 * 纯函数：不修改入参；未知键/无关键不投影（不误伤常规配置）。
 * 返回值直接可喂 assertInvariantsNotDisabled：空对象通过，任何不变量键出现 → throw。
 */
export function pickInvariantOverrides(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null) return {}
  const picked: Record<string, unknown> = {}
  for (const name of Object.keys(SAFETY_INVARIANTS)) {
    if (Object.prototype.hasOwnProperty.call(raw, name)) {
      picked[name] = (raw as Record<string, unknown>)[name]
    }
  }
  return picked
}

/**
 * 阶段输出日志 TTL 校验：仅有限正数视为显式覆盖；
 * 其余（undefined/NaN/<=0/Infinity/非数字）一律视为缺席 → 回退默认链。
 */
export function sanitizeJournalTtlMs(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : undefined
}

/**
 * 草稿文件名后缀（大小写不敏感；单一真源，供 `chapter-utils` 等模块复导出）。
 *
 * 草稿与正式章节同目录存放，文件名里带正文章号（如 `chapter-001-去AI味稿.md`），
 * 命名与过滤共用此处常量，避免多处字面量各自漂移。
 */
export const DRAFT_FILENAME_SUFFIXES = ["-去AI味稿.md", ".draft.md", ".tmp"] as const

/** 草稿文件的主后缀（新草稿命名用，与过滤口径同源）。 */
export const DRAFT_FILENAME_SUFFIX = DRAFT_FILENAME_SUFFIXES[0]

/**
 * 是否为草稿文件（不参与章节索引、排序与导出）。
 */
export function isDraftChapterFile(name: string): boolean {
  const lower = name.toLowerCase()
  return DRAFT_FILENAME_SUFFIXES.some((suffix) => lower.endsWith(suffix.toLowerCase()))
}

/**
 * 判定 frontmatter 是否标记为定稿章节（单一真源，供 `chapter-meta` 等模块复导出）。
 */
export function isFinalChapter(frontmatter: Record<string, unknown>): boolean {
  return frontmatter.chapter_status === "final"
}
