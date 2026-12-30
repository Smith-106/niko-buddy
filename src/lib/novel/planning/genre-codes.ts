/**
 * 55 号设计 W1-1 (54⑧ 收尾) + #206.3：题材 (genre) 码表统一模块。
 *
 * 单真源纪律：
 * - 运行时真源 = NovelConfig.genre (`.niko-buddy/novel-config.json`, 英文稳定码)。
 * - 全部 9 粗码及映射派生自单一注册表 `src/lib/novel/genre-profile.ts`；
 *   未知码/undefined 一律透传 undefined → 生成链与现状逐字节一致。
 */

import {
  OUTLINE_GENRE_CODES,
  deriveOutlineGenreCodeToWebNovel,
  type OutlineGenreCode,
  type WebNovelGenre,
} from "../genre-profile"

/**
 * 大纲生成对话框的 9 个题材码 (与 i18n `novel.outlineGenerator.genres.*` 同源)。
 * 从 GenreProfile 真源派生；无语义精确对应 → undefined (未知 → 默认基线, 不强配)。
 */
export const OUTLINE_GENRE_CODE_TO_WEB_NOVEL: Readonly<Record<string, WebNovelGenre | undefined>> =
  deriveOutlineGenreCodeToWebNovel()

/** 全部可持久化的题材码 (设置页下拉与对话框共用; 空串 = 未设置)。 */
export { OUTLINE_GENRE_CODES, type OutlineGenreCode }

/**
 * 把 NovelConfig.genre (英文码) 解析为 de-ai-rules 消费的中文流派名。
 * undefined / 未知码 → undefined (调用方用默认基线, 零行为变更)。
 */
export function resolveDeAiGenre(code?: string): WebNovelGenre | undefined {
  if (!code) return undefined
  return OUTLINE_GENRE_CODE_TO_WEB_NOVEL[code]
}
