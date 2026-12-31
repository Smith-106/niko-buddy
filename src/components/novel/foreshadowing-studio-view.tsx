// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * ForeshadowingStudioView — 独立全屏「伏笔脉络」交互工作台。
 *
 * 复用 `useForeshadowingStoreSync` / `createForeshadowingCrudActions` / `createForeshadowingCleanupActions`
 * 单写手持久化链路（零新真源），提供：
 * - 时间链条（章节推进地铁图，含历次推进节点与分卷滑窗）
 * - 剧情伏笔树（支持自由缩放节点画布与紧凑宣纸目录树双形态 + 按人物/卷段/主题聚类）
 * - 分组卡片清单（高密度排查与快速处理）
 * - 右侧详情检查器：一键记录本章推进、标记已回收、原位编辑、标记废弃、删除与点击章节跳正文
 */

import { useCallback, useEffect, useId, useMemo, useState } from "react"
import type { TFunction } from "i18next"
import { useTranslation } from "react-i18next"
import { GitBranch } from "lucide-react"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { useWikiStore } from "@/stores/wiki-store"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { readFile } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { findChapterFileByNumber } from "@/lib/novel/chapter"
import { loadCharacterStates } from "@/lib/novel/character"
import { listEntityFiles } from "@/lib/novel/kernel"
import {
  loadForeshadowingTracker,
  saveForeshadowingTracker,
  type CleanupIssue,
  type Foreshadowing,
  type ForeshadowingStore,
} from "@/lib/novel/memory"
import type { FileNode } from "@/types/wiki"
import {
  createEmptyFormDraft,
  foreshadowingToFormDraft,
  isForeshadowingAtCapacity,
  safeArray,
  type ForeshadowingFormDraft,
} from "./foreshadowing-helpers"
import { ForeshadowingEditorForm } from "./foreshadowing-widgets"
import {
  ForeshadowingAlerts,
  ForeshadowingCleanupSection,
  ForeshadowingLoadErrorState,
} from "./foreshadowing-panel-sections"
import {
  createForeshadowingCleanupActions,
  createForeshadowingCrudActions,
  useForeshadowingStoreSync,
  type ForeshadowingFormMode,
} from "./use-foreshadowing-panel-state"
import type {
  ForeshadowingChainModel,
  ForeshadowingChainRow,
  ForeshadowingChainSort,
  ForeshadowingVisualStatusFilter,
} from "./foreshadowing-visual-model"
import { useForeshadowingChainModel } from "./use-foreshadowing-chain-model"
import { ForeshadowingTimelineChain } from "./foreshadowing-timeline-chain"
import { ForeshadowingPlotTree } from "./foreshadowing-plot-tree"
import {
  StudioFilterBar,
  StudioHeader,
  StudioInspectorDrawer,
  StudioKpiBar,
  StudioListPanel,
  type ForeshadowingStudioTab,
} from "./foreshadowing-studio-parts"

export type { ForeshadowingStudioTab }

export interface ForeshadowingStudioViewProps {
  readonly loader?: (projectPath: string) => Promise<ForeshadowingStore>
  readonly saver?: (projectPath: string, store: ForeshadowingStore) => Promise<void>
  readonly graphLoader?: (projectPath: string) => Promise<{
    nodes: ReadonlyArray<{ label: string; type: string }>
  }>
}

const ENTITY_INDEX_NAMES = new Set(["index", "_index", "overview", "schema", "log"])
const MAX_FLAT_ENTITY_READS = 64
const FLAT_ENTITY_CONCURRENCY = 8

function normalizeEntityStem(rawName: string): string | null {
  const trimmed = rawName.replace(/\.md$/i, "").trim()
  if (trimmed.length < 2) return null
  if (ENTITY_INDEX_NAMES.has(trimmed.toLowerCase())) return null
  return trimmed
}

function classifyEntityMarkdownPath(
  rawPath: string,
): { kind: "direct"; name: string } | { kind: "flat"; path: string } | null {
  const norm = normalizePath(rawPath)
  const subdirMatch = norm.match(
    /(?:^|\/)(?:wiki|qm)\/(?:entities\/)?(characters|organizations)\/([^/]+)\.md$/i,
  )
  if (subdirMatch) {
    const name = normalizeEntityStem(subdirMatch[2] ?? "")
    return name ? { kind: "direct", name } : null
  }
  const flatMatch = norm.match(/(?:^|\/)(?:wiki|qm)\/entities\/([^/]+)\.md$/i)
  if (flatMatch) {
    const name = normalizeEntityStem(flatMatch[1] ?? "")
    return name ? { kind: "flat", path: rawPath } : null
  }
  return null
}

function collectEntityKeysFromTree(fileTree: readonly FileNode[] | undefined): {
  readonly directKey: string
  readonly flatKey: string
} {
  if (!Array.isArray(fileTree) || fileTree.length === 0) {
    return { directKey: "", flatKey: "" }
  }
  const directNames = new Set<string>()
  const flatPaths = new Set<string>()
  const walk = (nodes: readonly FileNode[]) => {
    for (const node of nodes) {
      if (node.is_dir) {
        if (Array.isArray(node.children)) walk(node.children)
        continue
      }
      if (!/\.md$/i.test(node.path)) continue
      const classified = classifyEntityMarkdownPath(node.path)
      if (!classified) continue
      if (classified.kind === "direct") directNames.add(classified.name)
      else flatPaths.add(classified.path)
    }
  }
  walk(fileTree)
  return {
    directKey: Array.from(directNames).sort().join("\0"),
    flatKey: Array.from(flatPaths).sort().join("\0"),
  }
}

function isCharacterOrOrgFrontmatter(
  frontmatter: Record<string, string | string[]> | null,
): boolean {
  if (!frontmatter) return false
  const matchesType = (val: string | string[] | undefined): boolean => {
    if (typeof val === "string") {
      const lower = val.trim().toLowerCase()
      return lower === "character" || lower === "organization"
    }
    if (Array.isArray(val)) {
      return val.some((item) => {
        const lower = item.trim().toLowerCase()
        return lower === "character" || lower === "organization"
      })
    }
    return false
  }
  return (
    matchesType(frontmatter["type"]) ||
    matchesType(frontmatter["entity_subtype"]) ||
    matchesType(frontmatter["tags"])
  )
}

async function readFlatEntityName(path: string, projectPath: string): Promise<string | null> {
  try {
    const content = await readFile(path)
    const { frontmatter } = parseFrontmatter(content)
    if (!isCharacterOrOrgFrontmatter(frontmatter)) return null
    const rawTitle = frontmatter?.["title"]
    if (typeof rawTitle === "string" && rawTitle.trim().length >= 2) {
      return rawTitle.trim()
    }
    const stem = normalizePath(path).split("/").pop() ?? ""
    return normalizeEntityStem(stem)
  } catch (err: unknown) {
    logger.warn("ForeshadowingStudio", "Failed to read flat entity frontmatter", {
      projectPath,
      path,
      error: toErrorMessage(err),
    })
    return null
  }
}

async function loadLightweightBookEntities(
  projectPath: string,
  directNames: readonly string[],
  initialFlatPaths: readonly string[],
): Promise<string[]> {
  const names = new Set<string>(directNames)
  const flatPaths = [...initialFlatPaths]

  try {
    const stateStore = await loadCharacterStates(projectPath)
    for (const c of stateStore.characters) {
      const trimmed = c.characterName.trim()
      if (trimmed.length >= 2) names.add(trimmed)
    }
  } catch (err: unknown) {
    logger.warn("ForeshadowingStudio", "Failed to load character states for book entities", {
      projectPath,
      error: toErrorMessage(err),
    })
  }

  if (directNames.length === 0 && flatPaths.length === 0) {
    try {
      const listed = await listEntityFiles(projectPath)
      for (const entry of listed) {
        const classified = classifyEntityMarkdownPath(entry.path)
        if (!classified) continue
        if (classified.kind === "direct") names.add(classified.name)
        else flatPaths.push(classified.path)
      }
    } catch (err: unknown) {
      logger.warn("ForeshadowingStudio", "Failed to list wiki entity files", {
        projectPath,
        error: toErrorMessage(err),
      })
    }
  }

  const boundedFlat = flatPaths.slice(0, MAX_FLAT_ENTITY_READS)
  for (let i = 0; i < boundedFlat.length; i += FLAT_ENTITY_CONCURRENCY) {
    const batch = boundedFlat.slice(i, i + FLAT_ENTITY_CONCURRENCY)
    const resolved = await Promise.all(batch.map((p) => readFlatEntityName(p, projectPath)))
    for (const name of resolved) {
      if (name) names.add(name)
    }
  }
  return Array.from(names)
}

function useKnownBookEntities(
  projectPath: string | null,
  fileTree: readonly FileNode[] | undefined,
  graphLoader?: (projectPath: string) => Promise<{
    nodes: ReadonlyArray<{ label: string; type: string }>
  }>,
): string[] {
  const [knownEntities, setKnownEntities] = useState<string[]>([])
  const { directKey, flatKey } = useMemo(() => collectEntityKeysFromTree(fileTree), [fileTree])

  useEffect(() => {
    if (!projectPath) {
      setKnownEntities([])
      return
    }
    let cancelled = false
    const directNames = directKey ? directKey.split("\0") : []
    const flatPaths = flatKey ? flatKey.split("\0") : []
    const loadNames = graphLoader
      ? graphLoader(projectPath).then((g) =>
          Array.from(
            new Set(
              g.nodes
                .filter((n) => n.type === "character" || n.type === "organization")
                .map((n) => n.label.trim())
                .filter((n) => n.length >= 2),
            ),
          ),
        )
      : loadLightweightBookEntities(projectPath, directNames, flatPaths)

    void loadNames
      .then((names) => {
        if (!cancelled) setKnownEntities(names)
      })
      .catch((err: unknown) => {
        logger.warn("ForeshadowingStudio", "Failed to load book entities", {
          projectPath,
          error: toErrorMessage(err),
        })
        if (!cancelled) setKnownEntities([])
      })
    return () => {
      cancelled = true
    }
  }, [graphLoader, projectPath, directKey, flatKey])
  return knownEntities
}

function StudioWorkspaceMain({
  idPrefix,
  activeTab,
  chainModel,
  windowId,
  sortBy,
  selectedItemId,
  selectedRow,
  formMode,
  editingItem,
  formInitialDraft,
  allItems,
  watermark,
  saving,
  onWindowChange,
  onSortChange,
  onSelectItem,
  onJumpToChapter,
  onAdvanceAtWatermark,
  onResolve,
  onAbandon,
  onStartEdit,
  onDelete,
  onSubmitForm,
  onCancelForm,
  t,
}: {
  readonly idPrefix: string
  readonly activeTab: ForeshadowingStudioTab
  readonly chainModel: ForeshadowingChainModel
  readonly windowId: string
  readonly sortBy: ForeshadowingChainSort
  readonly selectedItemId: string | null
  readonly selectedRow: ForeshadowingChainRow | null
  readonly formMode: ForeshadowingFormMode
  readonly editingItem: Foreshadowing | null
  readonly formInitialDraft: ForeshadowingFormDraft
  readonly allItems: readonly Foreshadowing[]
  readonly watermark: number
  readonly saving: boolean
  readonly onWindowChange: (id: string) => void
  readonly onSortChange: (sort: ForeshadowingChainSort) => void
  readonly onSelectItem: (id: string | null) => void
  readonly onJumpToChapter: (chapter: number) => void
  readonly onAdvanceAtWatermark: (id: string) => void
  readonly onResolve: (id: string) => void
  readonly onAbandon: (id: string) => void
  readonly onStartEdit: (item: Foreshadowing) => void
  readonly onDelete: (id: string) => void
  readonly onSubmitForm: (draft: ForeshadowingFormDraft) => Promise<boolean>
  readonly onCancelForm: () => void
  readonly t: TFunction
}) {
  return (
    <div
      className={`grid flex-1 gap-4 ${
        selectedRow || formMode ? "xl:grid-cols-[minmax(0,1fr)_340px]" : "grid-cols-1"
      }`}
    >
      <section
        id={`${idPrefix}-panel-${activeTab}`}
        role="tabpanel"
        aria-labelledby={`${idPrefix}-tab-${activeTab}`}
        className="editorial-paper-sheet min-w-0 p-4"
      >
        {activeTab === "timeline" ? (
          <ForeshadowingTimelineChain
            rows={chainModel.rows}
            viewStartChapter={chainModel.viewStartChapter}
            viewEndChapter={chainModel.viewEndChapter}
            watermark={chainModel.watermark}
            presets={chainModel.presets}
            activeWindowId={windowId}
            onWindowChange={onWindowChange}
            sortBy={sortBy}
            onSortChange={onSortChange}
            selectedItemId={selectedItemId}
            onSelectItem={onSelectItem}
            onJumpToChapter={onJumpToChapter}
            initialVisibleCount={24}
          />
        ) : activeTab === "tree" ? (
          <ForeshadowingPlotTree
            rows={chainModel.rows}
            maxChapter={chainModel.maxChapter}
            totalOpen={chainModel.counts.open}
            totalResolved={chainModel.counts.resolved}
            totalCritical={chainModel.counts.critical}
            defaultDisplayMode="canvas"
            selectedItemId={selectedItemId}
            onSelectItem={onSelectItem}
            onJumpToChapter={onJumpToChapter}
            tall
          />
        ) : (
          <StudioListPanel
            rows={chainModel.rows}
            selectedItemId={selectedItemId}
            onSelect={onSelectItem}
            t={t}
          />
        )}
      </section>

      {formMode ? (
        <div className="editorial-paper-sheet p-4">
          <ForeshadowingEditorForm
            mode={formMode.kind}
            initialDraft={formInitialDraft}
            resetKey={formMode.kind === "edit" ? `edit:${formMode.itemId}` : "create"}
            existingItems={allItems}
            editingId={formMode.kind === "edit" ? formMode.itemId : undefined}
            currentStatus={editingItem?.status}
            saving={saving}
            onSubmit={onSubmitForm}
            onCancel={onCancelForm}
          />
        </div>
      ) : selectedRow ? (
        <StudioInspectorDrawer
          selectedRow={selectedRow}
          watermark={watermark}
          saving={saving}
          onClose={() => onSelectItem(null)}
          onJumpToChapter={onJumpToChapter}
          onAdvanceAtWatermark={onAdvanceAtWatermark}
          onResolve={onResolve}
          onAbandon={onAbandon}
          onEdit={onStartEdit}
          onDelete={onDelete}
          t={t}
        />
      ) : null}
    </div>
  )
}

async function submitStudioForm(params: {
  readonly formMode: ForeshadowingFormMode
  readonly editingItem: Foreshadowing | null
  readonly draft: ForeshadowingFormDraft
  readonly crud: ReturnType<typeof createForeshadowingCrudActions>
  readonly setSaveError: (err: string | null) => void
  readonly setFormMode: (mode: ForeshadowingFormMode) => void
  readonly t: TFunction
}): Promise<boolean> {
  const { formMode, editingItem, draft, crud, setSaveError, setFormMode, t } = params
  if (formMode?.kind === "edit") {
    if (!editingItem) {
      setSaveError(t("novel.foreshadowing.validation.notFound"))
      setFormMode(null)
      return false
    }
    return crud.handleEditSubmit(formMode.itemId, draft)
  }
  if (formMode?.kind === "create") {
    return crud.handleCreateSubmit(draft)
  }
  return false
}

function useJumpToForeshadowingChapter(params: {
  projectPath: string | null
  mountedRef: { readonly current: boolean }
  activeProjectPathRef: { readonly current: string | null }
  setSelectedFile: (path: string) => void
  setActiveView: (view: "wiki") => void
  setSaveError: (err: string | null) => void
}) {
  const {
    projectPath,
    mountedRef,
    activeProjectPathRef,
    setSelectedFile,
    setActiveView,
    setSaveError,
  } = params
  return useCallback(
    async (chapterNumber: number) => {
      if (!projectPath) return
      try {
        const path = await findChapterFileByNumber(projectPath, chapterNumber)
        if (path && mountedRef.current && activeProjectPathRef.current === projectPath) {
          setSelectedFile(path)
          setActiveView("wiki")
        }
      } catch (err: unknown) {
        const message = toErrorMessage(err)
        logger.warn("ForeshadowingStudio", "Failed to jump to chapter file", {
          projectPath,
          chapterNumber,
          error: message,
        })
        if (mountedRef.current && activeProjectPathRef.current === projectPath) {
          setSaveError(message)
        }
      }
    },
    [projectPath, mountedRef, activeProjectPathRef, setSelectedFile, setActiveView, setSaveError],
  )
}

function useForeshadowingStudioController({
  loader = loadForeshadowingTracker,
  saver = saveForeshadowingTracker,
  graphLoader,
  t,
}: ForeshadowingStudioViewProps & { readonly t: TFunction }) {
  const project = useWikiStore((s) => s.project)
  const fileTree = useWikiStore((s) => s.fileTree)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const projectPath = project ? normalizePath(project.path) : null

  const [activeTab, setActiveTab] = useState<ForeshadowingStudioTab>("timeline")
  const [statusFilter, setStatusFilter] = useState<ForeshadowingVisualStatusFilter>("all")
  const [windowId, setWindowId] = useState("all")
  const [sortBy, setSortBy] = useState<ForeshadowingChainSort>("urgency")
  const [characterFilter, setCharacterFilter] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState("")
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null)
  const [formMode, setFormMode] = useState<ForeshadowingFormMode>(null)
  const [cleanupOpen, setCleanupOpen] = useState(false)
  const [cleanupIssues, setCleanupIssues] = useState<CleanupIssue[]>([])
  const [cleanupNotice, setCleanupNotice] = useState<string | null>(null)

  const resetUi = useCallback(() => {
    setSelectedItemId(null)
    setFormMode(null)
    setCleanupOpen(false)
    setCleanupIssues([])
    setCleanupNotice(null)
    setWindowId("all")
    setCharacterFilter(null)
    setSearchQuery("")
  }, [])

  const sync = useForeshadowingStoreSync({
    projectPath,
    dataVersion,
    loader,
    saver,
    bumpDataVersion,
    onResetUi: resetUi,
  })
  const knownEntities = useKnownBookEntities(projectPath, fileTree, graphLoader)
  const allItems = useMemo(() => [...safeArray(sync.store?.items)], [sync.store?.items])
  const chainModel = useForeshadowingChainModel({
    items: allItems,
    knownEntities,
    statusFilter,
    windowId,
    characterFilter,
    searchQuery,
    sortBy,
    t,
  })
  const selectedRow = useMemo(
    () => chainModel.allRows.find((r) => r.item.id === selectedItemId) ?? null,
    [chainModel.allRows, selectedItemId],
  )
  const cleanupItemNames = useMemo(
    () => new Map(allItems.map((item) => [item.id, item.name])),
    [allItems],
  )

  const cleanup = createForeshadowingCleanupActions({
    allItems,
    cleanupIssues,
    t,
    persistItems: sync.persistItems,
    setCleanupOpen,
    setCleanupIssues,
    setCleanupNotice,
  })
  const crud = createForeshadowingCrudActions({
    allItems,
    atCapacity: isForeshadowingAtCapacity(allItems),
    saving: sync.saving,
    loadError: sync.loadError,
    hasStore: Boolean(sync.store),
    formMode,
    t,
    persistItems: sync.persistItems,
    setSaveError: sync.setSaveError,
    setCapacityBlocked: sync.setCapacityBlocked,
    setFormMode,
  })

  const handleJumpToChapter = useJumpToForeshadowingChapter({
    projectPath,
    mountedRef: sync.mountedRef,
    activeProjectPathRef: sync.activeProjectPathRef,
    setSelectedFile,
    setActiveView,
    setSaveError: sync.setSaveError,
  })

  const handleDeleteItem = async (id: string) => {
    await crud.handleDeleteItem(id, () => {
      if (sync.mountedRef.current) {
        setSelectedItemId((prev) => (prev === id ? null : prev))
      }
    })
  }

  return {
    projectPath,
    sync,
    allItems,
    chainModel,
    selectedRow,
    cleanupItemNames,
    cleanup,
    crud,
    activeTab,
    setActiveTab,
    statusFilter,
    setStatusFilter,
    windowId,
    setWindowId,
    sortBy,
    setSortBy,
    characterFilter,
    setCharacterFilter,
    searchQuery,
    setSearchQuery,
    selectedItemId,
    setSelectedItemId,
    formMode,
    setFormMode,
    cleanupOpen,
    setCleanupOpen,
    cleanupIssues,
    cleanupNotice,
    handleJumpToChapter,
    handleDeleteItem,
  }
}

export function ForeshadowingStudioView({
  loader = loadForeshadowingTracker,
  saver = saveForeshadowingTracker,
  graphLoader,
}: ForeshadowingStudioViewProps = {}) {
  const { t } = useTranslation()
  const idPrefix = useId()
  const ctrl = useForeshadowingStudioController({ loader, saver, graphLoader, t })
  const { projectPath, sync, allItems, chainModel, selectedRow, cleanupItemNames, cleanup, crud, formMode, cleanupIssues } = ctrl
  const watermark = chainModel.watermark
  const debtReport = chainModel.debtReport
  const editingItem = formMode?.kind === "edit" ? allItems.find((item) => item.id === formMode.itemId) ?? null : null
  const formInitialDraft = editingItem ? foreshadowingToFormDraft(editingItem) : createEmptyFormDraft(watermark)
  const atCapacity = isForeshadowingAtCapacity(allItems)
  const cleanupNoiseCount = cleanupIssues.filter((i) => i.kind === "noise").length
  const cleanupStaleCount = cleanupIssues.filter((i) => i.kind === "stale").length

  if (!projectPath) {
    return (
      <EditorialEmptyState
        testId="foreshadowing-studio-no-project"
        className="h-full"
        icon={<GitBranch className="h-5 w-5" />}
        title={t("visualStudio.foreshadowingStudio.title")}
        titleAs="h1"
        description={t("novel.statusDashboard.noProject")}
      />
    )
  }

  return (
    <div
      data-testid="foreshadowing-studio-view"
      className="subtle-scroll flex h-full flex-col overflow-y-auto p-4 sm:p-6"
    >
      <div className="mx-auto flex w-full max-w-[1600px] flex-1 flex-col gap-4">
      <StudioHeader
        disabled={sync.loading || sync.saving || Boolean(sync.loadError) || !sync.store}
        onCleanup={cleanup.handleRunCleanupScan}
        onAdd={crud.handleClickAdd}
        t={t}
      />
      <ForeshadowingAlerts
        atCapacity={atCapacity}
        itemCount={allItems.length}
        capacityBlocked={sync.capacityBlocked}
        saveError={sync.saveError}
        t={t}
      />
      {sync.loading ? (
        <div role="status" className="text-sm text-muted-foreground">
          {t("novel.statusDashboard.loading")}
        </div>
      ) : sync.loadError || !sync.store ? (
        <ForeshadowingLoadErrorState loadError={sync.loadError} t={t} onRetry={sync.retryLoad} />
      ) : (
        <>
          <StudioKpiBar
            total={chainModel.counts.total}
            healthScore={debtReport.debtScore}
            critical={debtReport.criticalCount}
            warning={debtReport.warningCount}
            resolved={chainModel.counts.resolved}
            t={t}
          />
          {ctrl.cleanupOpen ? (
            <ForeshadowingCleanupSection
              cleanupIssues={cleanupIssues}
              cleanupNoiseCount={cleanupNoiseCount}
              cleanupStaleCount={cleanupStaleCount}
              cleanupNotice={ctrl.cleanupNotice}
              cleanupItemNames={cleanupItemNames}
              saving={sync.saving}
              t={t}
              onClose={() => ctrl.setCleanupOpen(false)}
              onApplyIssue={cleanup.handleApplyCleanupIssue}
              onBulkCleanup={cleanup.handleBulkCleanup}
            />
          ) : null}
          <StudioFilterBar
            idPrefix={idPrefix}
            activeTab={ctrl.activeTab}
            onTabChange={ctrl.setActiveTab}
            statusFilter={ctrl.statusFilter}
            onStatusFilterChange={ctrl.setStatusFilter}
            searchQuery={ctrl.searchQuery}
            onSearchChange={ctrl.setSearchQuery}
            characterFilter={ctrl.characterFilter}
            onCharacterChange={ctrl.setCharacterFilter}
            availableCharacters={chainModel.availableCharacters}
            counts={chainModel.counts}
            t={t}
          />
          <StudioWorkspaceMain
            idPrefix={idPrefix}
            activeTab={ctrl.activeTab}
            chainModel={chainModel}
            windowId={ctrl.windowId}
            sortBy={ctrl.sortBy}
            selectedItemId={ctrl.selectedItemId}
            selectedRow={selectedRow}
            formMode={formMode}
            editingItem={editingItem}
            formInitialDraft={formInitialDraft}
            allItems={allItems}
            watermark={watermark}
            saving={sync.saving}
            onWindowChange={ctrl.setWindowId}
            onSortChange={ctrl.setSortBy}
            onSelectItem={ctrl.setSelectedItemId}
            onJumpToChapter={(ch) => void ctrl.handleJumpToChapter(ch)}
            onAdvanceAtWatermark={(id) => void crud.handleAdvanceItem(id, watermark)}
            onResolve={(id) => void crud.handleResolveItem(id)}
            onAbandon={(id) => void crud.handleAbandonItem(id)}
            onStartEdit={(item) => ctrl.setFormMode({ kind: "edit", itemId: item.id })}
            onDelete={(id) => void ctrl.handleDeleteItem(id)}
            onSubmitForm={(draft) =>
              submitStudioForm({
                formMode,
                editingItem,
                draft,
                crud,
                setSaveError: sync.setSaveError,
                setFormMode: ctrl.setFormMode,
                t,
              })
            }
            onCancelForm={crud.handleCancelForm}
            t={t}
          />
        </>
      )}
      </div>
    </div>
  )
}
