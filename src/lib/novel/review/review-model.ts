import type { NovelConfig } from "@/types/app-config"
import { getNovelTaskModel } from "@/lib/novel-config-defaults"
import { getWikiStorePort } from "../host-port"

/**
 * ISS-20260709-023 (DC-7) 渐进式 DI: 缺省回退 useWikiStore 保持向后兼容。
 */
export function resolveReviewModel(novelConfig?: NovelConfig): string {
  const cfg = novelConfig ?? getWikiStorePort().getState().novelConfig
  return getNovelTaskModel(cfg, "review").trim()
}

