// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 工作台三模式类型与 7 步长篇创作进度只读投影。
 *
 * 严格遵守单真源与 Draft-first 边界：
 * - 仅只读读取 `wiki/chapters/`、`wiki/entities/`、`wiki/outlines/`、
 *   `.novel/character-states.json`、`.novel/foreshadowing-tracker.json` 与 `.novel/status.json`；
 * - 永不写入第二份状态文件；
 * - 未采纳（ready）或待返修章节绝不标记为绿色已完成（R-04）。
 */

import { listDirectory } from "@/commands/fs"
import { flattenMdFiles } from "./knowledge-tree-helpers"
import { loadCharacterStates } from "@/lib/novel/character"
import { loadNovelSessionStatus, type NovelSessionStatus } from "@/lib/novel/control-plane"
import { getActiveForeshadowings, loadForeshadowingTracker } from "@/lib/novel/memory"
import { isTauri } from "@/lib/platform"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import type { WikiState } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"

export interface WorkbenchCreationProgressPreloaded {
  readonly status?: NovelSessionStatus | null | Promise<NovelSessionStatus | null>
  readonly chapterEntries?: FileNode[] | Promise<FileNode[]>
}

type NavView = WikiState["activeView"]

export type WorkbenchMode = "step_by_step" | "canvas_node" | "agent_copilot"

export type CreationStepId =
  | "premise"
  | "world"
  | "characters"
  | "relations"
  | "outline"
  | "manuscript"
  | "review"

export type CreationStepStatus = "done" | "in_progress" | "pending"

export type CreationStepTone = "default" | "pass" | "draft" | "repair"

export interface CreationStepItem {
  readonly id: CreationStepId
  readonly order: number
  readonly titleKey: string
  readonly hintKey: string
  readonly targetView: NavView
  readonly openWorkstation?: boolean
  readonly status: CreationStepStatus
  readonly tone: CreationStepTone
  readonly count: number | null
  readonly badgeKey?: string
}

export interface WorkbenchCreationProgress {
  readonly hasProject: boolean
  readonly loaded: boolean
  readonly entityCount: number
  readonly characterCount: number
  readonly relationshipCount: number
  readonly outlineCount: number
  readonly chapterCount: number
  readonly openForeshadowingCount: number
  readonly totalForeshadowingCount: number
  readonly passedChapters: number
  readonly pendingDraftChapters: number
  readonly repairChapters: number
  readonly hasPendingDraft: boolean
  readonly pendingDraftStatus: string | null
  readonly completedSteps: number
  readonly totalSteps: number
  readonly steps: readonly CreationStepItem[]
}

export interface DeriveWorkbenchCreationInput {
  readonly hasProject: boolean
  readonly loaded: boolean
  readonly entityCount: number
  readonly characterCount: number
  readonly relationshipCount?: number
  readonly outlineCount: number
  readonly chapterCount: number
  readonly openForeshadowingCount: number
  readonly totalForeshadowingCount: number
  readonly status: NovelSessionStatus | null
}

function filterContentMdCount(names: readonly string[]): number {
  let count = 0
  for (const name of names) {
    const lower = name.toLowerCase()
    if (lower.endsWith(".md") && lower !== "index.md" && lower !== "readme.md") {
      count += 1
    }
  }
  return count
}

function summarizeReviewStatus(status: NovelSessionStatus | null): {
  passedChapters: number
  pendingDraftChapters: number
  repairChapters: number
  hasPendingDraft: boolean
  pendingDraftStatus: string | null
} {
  let passedChapters = 0
  let pendingDraftChapters = 0
  let repairChapters = 0
  const perChapter = status?.book_optimization?.perChapter
  if (perChapter) {
    for (const entry of Object.values(perChapter)) {
      if (!entry) continue
      const snap = entry.after ?? entry.before
      if (entry.status === "accepted" || (entry.status === "passed" && snap?.overallPassed !== false)) {
        passedChapters += 1
      } else if (entry.status === "ready") {
        pendingDraftChapters += 1
      } else if (
        entry.status === "failed" ||
        entry.status === "rejected" ||
        entry.status === "manual_review" ||
        snap?.overallPassed === false
      ) {
        repairChapters += 1
      }
    }
  }
  const rawDraftStatus = status?.draft?.draft_status ?? null
  const topPending = rawDraftStatus === "pending" || rawDraftStatus === "ready"
  const hasPendingDraft = topPending || pendingDraftChapters > 0
  const pendingDraftStatus = topPending ? rawDraftStatus : pendingDraftChapters > 0 ? "ready" : null
  return {
    passedChapters,
    pendingDraftChapters,
    repairChapters,
    hasPendingDraft,
    pendingDraftStatus,
  }
}

function buildCreationSteps(
  input: DeriveWorkbenchCreationInput,
  review: ReturnType<typeof summarizeReviewStatus>,
): readonly CreationStepItem[] {
  const { hasProject, entityCount, characterCount, outlineCount, chapterCount } = input
  const relationshipCount = input.relationshipCount ?? 0
  const hasAnyAsset = entityCount > 0 || characterCount > 0 || outlineCount > 0 || chapterCount > 0
  const hasRichRelations = relationshipCount > 0 || (characterCount >= 2 && entityCount >= 1)
  const hasPartialRelations = characterCount >= 1 && (entityCount >= 1 || characterCount >= 2)
  const relationDisplayCount =
    relationshipCount > 0 ? relationshipCount : characterCount > 0 ? characterCount + entityCount : 0

  const reviewMeta: {
    status: CreationStepStatus
    tone: CreationStepTone
    badgeKey?: string
    count: number | null
  } = review.hasPendingDraft
    ? {
        status: "in_progress",
        tone: "draft",
        badgeKey: "wb.stepper.badgeDraft",
        count: review.pendingDraftChapters > 0 ? review.pendingDraftChapters : null,
      }
    : review.repairChapters > 0
      ? {
          status: "in_progress",
          tone: "repair",
          badgeKey: "wb.stepper.badgeRepair",
          count: review.repairChapters,
        }
      : review.passedChapters > 0
        ? {
            status: "done",
            tone: "pass",
            badgeKey: "wb.stepper.badgePassed",
            count: review.passedChapters,
          }
        : chapterCount > 0
          ? { status: "in_progress", tone: "default", count: 0 }
          : { status: "pending", tone: "default", count: 0 }

  return [
    {
      id: "premise",
      order: 1,
      titleKey: "wb.stepper.premise",
      hintKey: "wb.stepper.premiseHint",
      targetView: "director",
      status: !hasProject ? "pending" : hasAnyAsset ? "done" : "in_progress",
      tone: hasProject && hasAnyAsset ? "pass" : "default",
      count: null,
    },
    {
      id: "world",
      order: 2,
      titleKey: "wb.stepper.world",
      hintKey: "wb.stepper.worldHint",
      targetView: "worldLibrary",
      status: entityCount > 0 ? "done" : hasProject && (outlineCount > 0 || chapterCount > 0) ? "in_progress" : "pending",
      tone: entityCount > 0 ? "pass" : "default",
      count: entityCount,
    },
    {
      id: "characters",
      order: 3,
      titleKey: "wb.stepper.characters",
      hintKey: "wb.stepper.charactersHint",
      targetView: "soul",
      openWorkstation: true,
      status: characterCount > 0 ? "done" : hasProject && chapterCount > 0 ? "in_progress" : "pending",
      tone: characterCount > 0 ? "pass" : "default",
      count: characterCount,
    },
    {
      id: "relations",
      order: 4,
      titleKey: "wb.stepper.relations",
      hintKey: "wb.stepper.relationsHint",
      targetView: "graph",
      status: hasRichRelations ? "done" : hasPartialRelations ? "in_progress" : "pending",
      tone: hasRichRelations ? "pass" : "default",
      count: relationDisplayCount,
    },
    {
      id: "outline",
      order: 5,
      titleKey: "wb.stepper.outline",
      hintKey: "wb.stepper.outlineHint",
      targetView: "sources",
      status: outlineCount > 0 ? "done" : hasProject && chapterCount > 0 ? "in_progress" : "pending",
      tone: outlineCount > 0 ? "pass" : "default",
      count: outlineCount,
    },
    {
      id: "manuscript",
      order: 6,
      titleKey: "wb.stepper.manuscript",
      hintKey: "wb.stepper.manuscriptHint",
      targetView: "wiki",
      status: chapterCount > 0 ? (review.hasPendingDraft ? "in_progress" : "done") : review.hasPendingDraft ? "in_progress" : "pending",
      tone: review.hasPendingDraft ? "draft" : chapterCount > 0 ? "pass" : "default",
      count: chapterCount,
      badgeKey: review.hasPendingDraft ? "wb.stepper.badgeDraft" : undefined,
    },
    {
      id: "review",
      order: 7,
      titleKey: "wb.stepper.review",
      hintKey: "wb.stepper.reviewHint",
      targetView: "reviewCenter",
      status: reviewMeta.status,
      tone: reviewMeta.tone,
      count: reviewMeta.count,
      badgeKey: reviewMeta.badgeKey,
    },
  ]
}

export function deriveWorkbenchCreationProgress(
  input: DeriveWorkbenchCreationInput,
): WorkbenchCreationProgress {
  const review = summarizeReviewStatus(input.status)
  const steps = buildCreationSteps(input, review)
  const completedSteps = steps.filter((step) => step.status === "done").length
  return {
    hasProject: input.hasProject,
    loaded: input.loaded,
    entityCount: input.entityCount,
    characterCount: input.characterCount,
    relationshipCount: input.relationshipCount ?? 0,
    outlineCount: input.outlineCount,
    chapterCount: input.chapterCount,
    openForeshadowingCount: input.openForeshadowingCount,
    totalForeshadowingCount: input.totalForeshadowingCount,
    passedChapters: review.passedChapters,
    pendingDraftChapters: review.pendingDraftChapters,
    repairChapters: review.repairChapters,
    hasPendingDraft: review.hasPendingDraft,
    pendingDraftStatus: review.pendingDraftStatus,
    completedSteps,
    totalSteps: steps.length,
    steps,
  }
}

export function createInitialWorkbenchCreationProgress(
  hasProject: boolean,
  loaded = false,
): WorkbenchCreationProgress {
  return deriveWorkbenchCreationProgress({
    hasProject,
    loaded,
    entityCount: 0,
    characterCount: 0,
    relationshipCount: 0,
    outlineCount: 0,
    chapterCount: 0,
    openForeshadowingCount: 0,
    totalForeshadowingCount: 0,
    status: null,
  })
}

export async function loadWorkbenchCreationProgress(
  projectPath: string,
  preloaded?: WorkbenchCreationProgressPreloaded,
): Promise<WorkbenchCreationProgress> {
  const normalized = normalizePath(projectPath).trim()
  if (!normalized || !isTauri()) {
    return createInitialWorkbenchCreationProgress(Boolean(normalized), false)
  }

  const [chapterEntries, entityEntries, outlineEntries, charStore, foreshadowStore, status] =
    await Promise.all([
      preloaded?.chapterEntries !== undefined
        ? Promise.resolve(preloaded.chapterEntries)
        : listDirectory(`${normalized}/wiki/chapters`).catch((error: unknown) => {
            logger.warn("[workbench-stepper]", "listDirectory chapters failed", { error: toErrorMessage(error) })
            return []
          }),
      listDirectory(`${normalized}/wiki/entities`).catch((error: unknown) => {
        logger.warn("[workbench-stepper]", "listDirectory entities failed", { error: toErrorMessage(error) })
        return []
      }),
      listDirectory(`${normalized}/wiki/outlines`).catch((error: unknown) => {
        logger.warn("[workbench-stepper]", "listDirectory outlines failed", { error: toErrorMessage(error) })
        return []
      }),
      loadCharacterStates(normalized).catch((error: unknown) => {
        logger.warn("[workbench-stepper]", "loadCharacterStates failed", { error: toErrorMessage(error) })
        return null
      }),
      loadForeshadowingTracker(normalized).catch((error: unknown) => {
        logger.warn("[workbench-stepper]", "loadForeshadowingTracker failed", { error: toErrorMessage(error) })
        return null
      }),
      preloaded?.status !== undefined
        ? Promise.resolve(preloaded.status)
        : loadNovelSessionStatus(normalized).catch((error: unknown) => {
            logger.warn("[workbench-stepper]", "loadNovelSessionStatus failed", { error: toErrorMessage(error) })
            return null
          }),
    ])

  const chapterCount = filterContentMdCount(flattenMdFiles(chapterEntries).map((entry) => entry.name))
  const entityCount = filterContentMdCount(flattenMdFiles(entityEntries).map((entry) => entry.name))
  const outlineCount = filterContentMdCount(flattenMdFiles(outlineEntries).map((entry) => entry.name))
  const characters = Array.isArray(charStore?.characters) ? charStore.characters : []
  const characterCount = characters.length
  const relationshipCount = characters.reduce((sum, item) => {
    const rels =
      item && typeof item.relationships === "object" && item.relationships
        ? Object.keys(item.relationships).length
        : 0
    return sum + rels
  }, 0)
  const totalForeshadowingCount = Array.isArray(foreshadowStore?.items) ? foreshadowStore.items.length : 0
  const openForeshadowingCount = foreshadowStore ? getActiveForeshadowings(foreshadowStore).length : 0

  return deriveWorkbenchCreationProgress({
    hasProject: true,
    loaded: true,
    entityCount,
    characterCount,
    relationshipCount,
    outlineCount,
    chapterCount,
    openForeshadowingCount,
    totalForeshadowingCount,
    status,
  })
}
