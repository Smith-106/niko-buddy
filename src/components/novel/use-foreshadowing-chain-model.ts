// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * useForeshadowingChainModel — 共享两阶段伏笔链条 Hook：
 * - 阶段 1：停用词解析 + 实体关联 + n-gram 主题聚簇 + 债务索引，仅在底层数据变化时重算；
 * - 阶段 2：在索引上应用 `useDeferredValue(searchQuery)` 与筛选/排序，搜索输入零卡顿。
 */

import { useDeferredValue, useMemo } from "react"
import type { TFunction } from "i18next"
import type { Foreshadowing } from "@/lib/novel/memory"
import {
  buildForeshadowingChainIndex,
  filterForeshadowingChainModel,
  type ForeshadowingChainModel,
  type ForeshadowingChainSort,
  type ForeshadowingVisualStatusFilter,
} from "./foreshadowing-visual-model"

const EMPTY_ENTITIES: readonly string[] = []

export interface UseForeshadowingChainModelParams {
  readonly items: readonly Foreshadowing[]
  readonly anchor?: number | null
  readonly knownEntities?: readonly string[]
  readonly statusFilter?: ForeshadowingVisualStatusFilter
  readonly windowId?: string
  readonly characterFilter?: string | null
  readonly searchQuery?: string
  readonly sortBy?: ForeshadowingChainSort
  readonly t: TFunction
}

export function useForeshadowingChainModel(
  params: UseForeshadowingChainModelParams,
): ForeshadowingChainModel {
  const {
    items,
    anchor = null,
    knownEntities = EMPTY_ENTITIES,
    statusFilter = "all",
    windowId = "all",
    characterFilter = null,
    searchQuery = "",
    sortBy = "urgency",
    t,
  } = params

  const deferredSearchQuery = useDeferredValue(searchQuery)
  const stopWordsRaw = t("visualStudio.foreshadowingStudio.themeStopWords")
  const themeStopWords = useMemo(
    () =>
      stopWordsRaw
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
    [stopWordsRaw],
  )

  const chainIndex = useMemo(
    () =>
      buildForeshadowingChainIndex({
        items,
        anchor,
        knownEntities,
        themeStopWords,
      }),
    [anchor, items, knownEntities, themeStopWords],
  )

  return useMemo(
    () =>
      filterForeshadowingChainModel({
        index: chainIndex,
        statusFilter,
        windowId,
        characterFilter,
        searchQuery: deferredSearchQuery,
        sortBy,
      }),
    [chainIndex, characterFilter, deferredSearchQuery, sortBy, statusFilter, windowId],
  )
}
