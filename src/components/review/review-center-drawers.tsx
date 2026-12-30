// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { Suspense, lazy, useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { X } from "lucide-react"
import { readFile } from "@/commands/fs"
import { useStudioTabs } from "@/components/ui/studio-tabs"
import { ThrillDashboard } from "@/components/novel/craft/thrill-dashboard"
import { StyleRadarPanel } from "@/components/novel/style-radar-panel"
import { EditorialReviewPanel } from "./editorial-review-panel"
import {
  extractChapterNumber,
  findChapterFileByNumber,
  isDraftChapterFile,
  listChapterDrafts,
  readDraftChapterNumber,
} from "@/lib/novel/chapter"
import { loadStyleRadarInput } from "@/lib/novel/de-ai"
import type { SixReviewDimensionKey, ThrillQuantifierResult } from "@/lib/novel/review"
import { useWikiStore } from "@/stores/wiki-store"
import { parseFrontmatter } from "@/lib/frontmatter"
import { logger, toErrorMessage } from "@/lib/utils"
import type { ReviewCenterActiveDrawer } from "./review-center-header"

export type CraftTab =
  | "thrill-dashboard"
  | "style-radar"
  | "editorial-review"

const CRAFT_TABS: Array<{ key: CraftTab; labelKey: string }> = [
  { key: "thrill-dashboard", labelKey: "reviewCenter.craftTabs.thrillDashboard" },
  { key: "style-radar", labelKey: "reviewCenter.craftTabs.styleRadar" },
  { key: "editorial-review", labelKey: "reviewCenter.craftTabs.editorialReview" },
]

const CRAFT_TAB_IDS: readonly CraftTab[] = CRAFT_TABS.map((tab) => tab.key)

const SixDimRadar = lazy(() =>
  import("@/components/novel/craft/thrill-echarts").then((m) => ({ default: m.SixDimRadarChart })),
)

export interface LazySixDimRadarChartProps {
  readonly scores: Partial<Record<SixReviewDimensionKey, number>>
  readonly fallbackLabel?: string
  readonly fallbackClassName?: string
}

/** 共享懒加载六维雷达图包装器（审校总览卡片与技法抽屉共用同一 `React.lazy` 实例与 Suspense 占位）。 */
export function LazySixDimRadarChart({
  scores,
  fallbackLabel,
  fallbackClassName = "h-52",
}: LazySixDimRadarChartProps) {
  const { t } = useTranslation()
  return (
    <Suspense
      fallback={
        <div
          className={`flex ${fallbackClassName} items-center justify-center text-xs text-muted-foreground`}
        >
          {fallbackLabel ?? t("reviewCenter.chartLoading")}
        </div>
      }
    >
      <SixDimRadar scores={scores} />
    </Suspense>
  )
}

function SixDimRadarBlock({ scores }: { scores: Partial<Record<SixReviewDimensionKey, number>> }) {
  const { t } = useTranslation()
  return (
    <div
      className="rounded-lg border bg-card p-2"
      data-testid="review-center-six-dim-radar"
      data-six-dim-scores={JSON.stringify(scores)}
    >
      <div className="mb-1 px-1 text-sm font-semibold text-foreground" title={t("reviewCenter.sixDimRadarTooltip")}>
        {t("reviewCenter.sixDimRadarTitle")}
      </div>
      <div className="mx-auto max-w-sm">
        <LazySixDimRadarChart scores={scores} />
      </div>
    </div>
  )
}

export interface ReviewCenterDrawersProps {
  activeDrawer: ReviewCenterActiveDrawer
  craftTab: CraftTab
  projectPath: string
  sixDimScores?: Partial<Record<SixReviewDimensionKey, number>>
  thrillResult?: ThrillQuantifierResult | null
  previousContent?: string
  onPatchPlanCompiled?: (plan: unknown) => void
  onCraftTabChange: (tab: CraftTab) => void
  onCloseDrawer: () => void
}

function CraftDrawer({
  craftTab,
  projectPath,
  sixDimScores,
  thrillResult,
  previousContent,
  onPatchPlanCompiled,
  onCraftTabChange,
  onCloseDrawer,
}: {
  craftTab: CraftTab
  projectPath: string
  sixDimScores?: Partial<Record<SixReviewDimensionKey, number>>
  thrillResult?: ThrillQuantifierResult | null
  previousContent?: string
  onPatchPlanCompiled?: (plan: unknown) => void
  onCraftTabChange: (tab: CraftTab) => void
  onCloseDrawer: () => void
}) {
  const { t } = useTranslation()
  const tabs = useStudioTabs({
    ids: CRAFT_TAB_IDS,
    activeId: craftTab,
    onSelect: onCraftTabChange,
  })

  return (
    <aside
      data-craft-panel="true"
      aria-label={t("reviewCenter.craftWorkbench")}
      className="absolute inset-y-0 right-0 z-30 flex w-[420px] max-w-[90%] flex-col border-l border-border bg-card elevation-3"
    >
      <div className="flex items-center justify-between gap-2 border-b px-3 py-2">
        <div
          {...tabs.getTabListProps(t("reviewCenter.craftWorkbench"))}
          className="flex flex-wrap items-center gap-1"
        >
          {CRAFT_TABS.map(({ key, labelKey }) => (
            <button
              key={key}
              {...tabs.getTabProps(key)}
              data-craft-tab={key}
              className={`rounded-md px-2.5 py-1.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                craftTab === key ? "qm-selected" : "text-muted-foreground qm-hover"
              }`}
            >
              {t(labelKey)}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={onCloseDrawer}
          data-craft-close="true"
          aria-label={t("reviewCenter.closeCraft")}
          className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent/50 hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      <div {...tabs.getTabPanelProps(craftTab)} className="min-h-0 flex-1">
        {craftTab === "thrill-dashboard" && (
          <div className="flex h-full min-h-0 flex-col overflow-y-auto">
            {sixDimScores ? (
              <div className="shrink-0 p-4 pb-0">
                <SixDimRadarBlock scores={sixDimScores} />
              </div>
            ) : null}
            <div className="min-h-0 flex-1">
              <ThrillDashboard result={thrillResult} sixDimScores={sixDimScores} />
            </div>
          </div>
        )}
        {craftTab === "style-radar" && (
          <StyleRadarPanel
            loader={() => (projectPath ? loadStyleRadarInput(projectPath) : Promise.resolve(null))}
          />
        )}
        {craftTab === "editorial-review" && (
          <EditorialReviewDrawerTab
            projectPath={projectPath}
            previousContent={previousContent}
            onPatchPlanCompiled={onPatchPlanCompiled}
          />
        )}
      </div>
    </aside>
  )
}

interface EditorialDiffCompanion {
  role: "previous" | "candidate"
  content: string
  directionKey:
    | "editorialReview.diffDirectionFormalToDraft"
    | "editorialReview.diffDirectionSavedDraftToFormal"
}

async function loadEditorialBaselineContent(
  projectPath: string,
  selectedFilePath: string,
  fileName: string,
  chapterNumber: number,
): Promise<EditorialDiffCompanion | undefined> {
  const isDraftPath =
    isDraftChapterFile(fileName) || /[\\/]\.qm-drafts[\\/]/i.test(selectedFilePath)
  try {
    if (isDraftPath) {
      const formalPath = await findChapterFileByNumber(projectPath, chapterNumber)
      if (formalPath && formalPath !== selectedFilePath) {
        return {
          role: "previous",
          content: await readFile(formalPath),
          directionKey: "editorialReview.diffDirectionFormalToDraft",
        }
      }
      return undefined
    }
    const drafts = await listChapterDrafts(projectPath)
    const fileStem = fileName.replace(/\.md$/i, "")
    const matched = drafts
      .filter((d) => readDraftChapterNumber(d.chapterName) === chapterNumber && d.id !== fileStem)
      .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
    const latest = matched[0]
    if (!latest) return undefined
    // 已采纳草稿（saved）属于正式章的历史快照（作为 previous `-`）；
    // 待审/进行中草稿属于正式章之上的新候选修订（作为 candidate `+`），避免差异增删极性反转。
    if (latest.status === "saved") {
      return {
        role: "previous",
        content: latest.content,
        directionKey: "editorialReview.diffDirectionSavedDraftToFormal",
      }
    }
    return {
      role: "candidate",
      content: latest.content,
      directionKey: "editorialReview.diffDirectionFormalToDraft",
    }
  } catch (err) {
    logger.warn("review-center-drawers", "Failed to load previous chapter backup content for editorial panel", {
      error: toErrorMessage(err),
    })
    return undefined
  }
}

const TIMESTAMP_DRAFT_FILENAME_RE = /^draft_\d{10,}/i

function resolveDraftChapterMeta(
  fileName: string,
  rawText: string,
): { chapterNumber: number | null; chapterTitle: string } {
  const fm = parseFrontmatter(rawText).frontmatter
  const rawChapterName = typeof fm?.chapter_name === "string" ? fm.chapter_name.trim() : ""
  let chapterNumber: number | null = null
  if (rawChapterName) {
    chapterNumber = readDraftChapterNumber(rawChapterName) ?? extractChapterNumber(rawChapterName)
  }
  if (chapterNumber === null && typeof fm?.chapter_number === "number" && Number.isInteger(fm.chapter_number) && fm.chapter_number >= 1) {
    chapterNumber = fm.chapter_number
  }
  if (chapterNumber === null && !TIMESTAMP_DRAFT_FILENAME_RE.test(fileName)) {
    chapterNumber = readDraftChapterNumber(fileName) ?? extractChapterNumber(fileName)
  }
  const chapterTitle = rawChapterName || fileName.replace(/\.md$/i, "")
  return { chapterNumber, chapterTitle }
}

export function EditorialReviewDrawerTab({
  projectPath,
  previousContent: propPreviousContent,
  onPatchPlanCompiled,
}: {
  projectPath: string
  previousContent?: string
  onPatchPlanCompiled?: (plan: unknown) => void
}) {
  const { t } = useTranslation()
  const selectedReviewFilePath = useWikiStore((s) => s.selectedReviewFilePath)
  const fileName = selectedReviewFilePath ? (selectedReviewFilePath.split(/[\\/]/).pop() ?? "") : ""
  const isDraftPath = Boolean(selectedReviewFilePath) && (
    isDraftChapterFile(fileName) || /[\\/]\.qm-drafts[\\/]/i.test(selectedReviewFilePath ?? "")
  )
  const syncChapterNumber = selectedReviewFilePath && !isDraftPath ? extractChapterNumber(fileName) : null

  const [resolvedChapterNumber, setResolvedChapterNumber] = useState<number | null>(syncChapterNumber)
  const [resolvedChapterTitle, setResolvedChapterTitle] = useState(fileName.replace(/\.md$/i, ""))
  const [content, setContent] = useState("")
  const [autoDiffCompanion, setAutoDiffCompanion] = useState<EditorialDiffCompanion | undefined>(undefined)
  const [loading, setLoading] = useState(false)
  const loadSeqRef = useRef(0)

  useEffect(() => {
    const seq = ++loadSeqRef.current
    // 切换文件瞬间立刻清空旧正文与旧对比基线，防止加载中误把旧章 SHA-256 锚定到新章号。
    setContent("")
    setAutoDiffCompanion(undefined)
    setResolvedChapterNumber(syncChapterNumber)
    setResolvedChapterTitle(fileName.replace(/\.md$/i, ""))

    if (!projectPath || !selectedReviewFilePath || (!isDraftPath && syncChapterNumber === null)) {
      setLoading(false)
      return
    }

    setLoading(true)
    const load = async () => {
      const text = await readFile(selectedReviewFilePath).catch((err) => {
        logger.warn("review-center-drawers", "Failed to load selected review chapter for editorial panel", {
          path: selectedReviewFilePath,
          error: toErrorMessage(err),
        })
        return ""
      })
      if (loadSeqRef.current !== seq) return

      let targetChapterNumber = syncChapterNumber
      let targetChapterTitle = fileName.replace(/\.md$/i, "")
      if (isDraftPath) {
        const draftMeta = resolveDraftChapterMeta(fileName, text)
        targetChapterNumber = draftMeta.chapterNumber
        targetChapterTitle = draftMeta.chapterTitle
      }

      const companion =
        propPreviousContent !== undefined || targetChapterNumber === null
          ? undefined
          : await loadEditorialBaselineContent(projectPath, selectedReviewFilePath, fileName, targetChapterNumber)
      if (loadSeqRef.current !== seq) return

      setResolvedChapterNumber(targetChapterNumber)
      setResolvedChapterTitle(targetChapterTitle)
      setContent(text)
      setAutoDiffCompanion(companion)
      setLoading(false)
    }
    void load()

    return () => {
      loadSeqRef.current += 1
    }
  }, [projectPath, selectedReviewFilePath, fileName, isDraftPath, syncChapterNumber, propPreviousContent])

  if (!projectPath || !selectedReviewFilePath) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-xs text-muted-foreground">
        {t("reviewCenter.selectChapterFirst")}
      </div>
    )
  }

  if (loading) {
    return (
      <div
        className="flex h-full items-center justify-center p-4 text-xs text-muted-foreground"
        data-testid="editorial-drawer-loading"
      >
        {t("editorialReview.loading")}
      </div>
    )
  }

  const chapterNumber = isDraftPath ? resolvedChapterNumber : syncChapterNumber

  if (chapterNumber === null) {
    return (
      <div
        className="flex h-full items-center justify-center p-4 text-center text-xs text-muted-foreground"
        data-testid="editorial-drawer-no-chapter"
      >
        {t("editorialReview.drawerNoChapter", { fileName })}
      </div>
    )
  }

  const resolvedPreviousContent =
    propPreviousContent ?? (autoDiffCompanion?.role === "previous" ? autoDiffCompanion.content : undefined)
  const resolvedCandidateContent =
    propPreviousContent === undefined && autoDiffCompanion?.role === "candidate"
      ? autoDiffCompanion.content
      : undefined
  const resolvedDiffDirectionLabel =
    propPreviousContent !== undefined
      ? t("editorialReview.diffDirectionPreviousToCurrent")
      : autoDiffCompanion
        ? t(autoDiffCompanion.directionKey)
        : undefined

  return (
    <div className="h-full space-y-3 overflow-y-auto p-3">
      <EditorialReviewPanel
        key={`${projectPath}:${chapterNumber}:${selectedReviewFilePath}`}
        projectPath={projectPath}
        chapterNumber={chapterNumber}
        chapterTitle={resolvedChapterTitle}
        content={content}
        previousContent={resolvedPreviousContent}
        candidateContent={resolvedCandidateContent}
        diffDirectionLabel={resolvedDiffDirectionLabel}
        onPatchPlanCompiled={onPatchPlanCompiled}
      />
    </div>
  )
}

export function ReviewCenterDrawers({
  activeDrawer,
  craftTab,
  projectPath,
  sixDimScores,
  thrillResult,
  previousContent,
  onPatchPlanCompiled,
  onCraftTabChange,
  onCloseDrawer,
}: ReviewCenterDrawersProps) {
  useEffect(() => {
    if (!activeDrawer) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        onCloseDrawer()
      }
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [activeDrawer, onCloseDrawer])

  if (activeDrawer === "craft") {
    return (
      <CraftDrawer
        craftTab={craftTab}
        projectPath={projectPath}
        sixDimScores={sixDimScores}
        thrillResult={thrillResult}
        previousContent={previousContent}
        onPatchPlanCompiled={onPatchPlanCompiled}
        onCraftTabChange={onCraftTabChange}
        onCloseDrawer={onCloseDrawer}
      />
    )
  }

  return null
}
