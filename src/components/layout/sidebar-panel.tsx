// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import {
  BookText,
  Brain,
  CircleHelp,
  Clock3,
  FileText,
  GitBranchPlus,
  Sparkles,
  Users,
} from "lucide-react"
import { countMemoryFileEntries, MEMORY_LABEL_KEYS, resolveSidebarMode, type PendingPageInfo } from "./sidebar-helpers"
import { SearchHistoryPanel } from "./sidebar-panels"
import { KnowledgeTree, RawSourcesSection, type KnowledgeCreateRequest } from "./knowledge-tree"
import { TrashPanel } from "./trash-panel"
import { GraphSidebarPanel } from "./graph-sidebar-panel"
import { SoulSidebarPanel } from "./soul-sidebar-panel"
import { DirectorSidebarPanel } from "./director-sidebar-panel"
import { UnifiedSkillLibrarySidebarPanel } from "@/components/skill-library/unified-skill-library-sidebar-panel"
import { ReviewCenterSidebarPanel } from "./review-center-sidebar-panel"
import { BookAnalysisSidebarPanel } from "./book-analysis-sidebar-panel"
import { AutonomousIncubatorDialog } from "@/components/novel/autonomous-incubator-dialog"
import { useWikiStore } from "@/stores/wiki-store"
import { flattenMdFiles } from "@/lib/novel/chapter"
import type { MemoryCenterData } from "@/lib/novel/memory"
import { listDirectory, readFile } from "@/commands/fs"
import { countChapterBodyWords } from "@/lib/chapter-word-count"
import { normalizePath } from "@/lib/path-utils"
import { useSidebarImport } from "./sidebar-panel-import"
import { openExternalUrl } from "@/lib/open-external-url"
import { logger, toErrorMessage } from "@/lib/utils"
import { createNextChapterPage, createSidebarEntryFromInput } from "./sidebar-panel-actions"
import {
  SidebarHeaderBar,
  SidebarInlineCreateBar,
  SidebarMemoryCenterView,
  SidebarMemoryDecisionDialog,
  type MemoryCenterSidebarEntry,
  type SidebarResolvedLabels,
} from "./sidebar-panel-sections"

const USAGE_GUIDE_URL = "https://tcnk9ik08e1c.feishu.cn/wiki/FWiSwYQKoifpwBk6mSRcSlB8nrh?from=from_copylink"
const WORD_COUNT_READ_CONCURRENCY = 6

const MEMORY_ICONS: Record<string, typeof Users> = {
  snapshots: FileText,
  "character-states": Users,
  "character-cognition": Brain,
  "foreshadowing-tracker": Sparkles,
  timeline: Clock3,
  "canon-facts": BookText,
  conflicts: GitBranchPlus,
}

function buildSidebarLabels(t: TFunction): SidebarResolvedLabels {
  return {
    batchExtract: t("sidebar.batchExtract", { defaultValue: "批量提取" }),
    importChapterMenu: t("sidebar.importChapterMenu", { defaultValue: "章节导入方式" }),
    importWholeTxt: t("sidebar.importWholeTxt", { defaultValue: "整本 TXT 拆章导入" }),
    importOutlineMenu: t("sidebar.importOutlineMenu", { defaultValue: "大纲导入方式" }),
    chapterImportDecisionTitle: t("sidebar.chapterImportDecisionTitle", { defaultValue: "选择章节导入方式" }),
    chapterImportDecisionDesc: (count: number) =>
      t("sidebar.chapterImportDecisionDesc", {
        count,
        defaultValue: `本次将导入 ${count} 个章节文档。请选择导入后的章节状态与是否进入批量记忆提取向导。`,
      }),
    chapterImportDecisionHint: t("sidebar.chapterImportDecisionHint", {
      defaultValue: "草稿仅保存正文，不会触发记忆提取；标记已定稿后可暂不提取，或直接打开批量提取向导（先生成草稿，人工确认后再回填正式记忆）。",
    }),
    cancelImport: t("sidebar.cancelImport", { defaultValue: "取消导入" }),
    importAsDraft: t("sidebar.importAsDraft", { defaultValue: "作为草稿导入" }),
    importAsFinalOnly: t("sidebar.importAsFinalOnly", { defaultValue: "标记已定稿（暂不提取）" }),
    importAsFinalAndExtract: t("sidebar.importAsFinalAndExtract", { defaultValue: "标记已定稿并批量提取" }),
  }
}

function buildMemoryCenterEntries(memoryData: MemoryCenterData | null, t: TFunction): MemoryCenterSidebarEntry[] {
  const fileMap = new Map(memoryData?.files.map((file) => [file.key, file]) ?? [])
  return Object.keys(MEMORY_LABEL_KEYS).filter((key) => key !== "dismantling-library").map((key) => {
    if (key === "snapshots") {
      return {
        key,
        label: t(MEMORY_LABEL_KEYS[key]),
        count: memoryData?.stats.snapshotCount ?? 0,
        icon: MEMORY_ICONS[key] ?? FileText,
        disabled: (memoryData?.snapshots.length ?? 0) === 0,
      }
    }
    const file = fileMap.get(key)
    return {
      key,
      label: t(MEMORY_LABEL_KEYS[key]),
      count: countMemoryFileEntries(file),
      icon: MEMORY_ICONS[key] ?? FileText,
      disabled: !file,
    }
  })
}

function renderDelegatedSidebar(activeView: string): ReactNode {
  if (activeView === "graph") return <GraphSidebarPanel />
  if (activeView === "director") return <DirectorSidebarPanel />
  if (activeView === "soul") return <SoulSidebarPanel />
  if (activeView === "skillLibrary" || activeView === "writingSkillLibrary" || activeView === "skillFavorites") {
    return <UnifiedSkillLibrarySidebarPanel />
  }
  if (activeView === "reviewCenter") return <ReviewCenterSidebarPanel />
  if (activeView === "bookAnalysis") return <BookAnalysisSidebarPanel />
  if (activeView === "search") return <SearchHistoryPanel />
  if (activeView === "trash") return <TrashPanel />
  return null
}

async function readFilesWithBoundedConcurrency(
  files: { name: string; path: string }[],
  limit = WORD_COUNT_READ_CONCURRENCY,
): Promise<Array<string | null>> {
  if (files.length === 0) return []
  const results: Array<string | null> = Array.from({ length: files.length }, () => null)
  let nextIdx = 0
  const workerCount = Math.min(Math.max(limit, 1), files.length)
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextIdx++
      if (idx >= files.length) return
      results[idx] = await readFile(files[idx].path).catch((err) => {
        logger.warn("sidebar-panel", "failed to read chapter file for word count", {
          path: files[idx].path,
          error: toErrorMessage(err),
        })
        return null
      })
    }
  })
  await Promise.all(workers)
  return results
}

function useSidebarTotalWordCount(project: { path: string } | null, isChapter: boolean, dataVersion: number) {
  const [sidebarTotalWordCount, setSidebarTotalWordCount] = useState<number | null>(null)
  const [sidebarWordCountFailed, setSidebarWordCountFailed] = useState(0)
  const wordCountCacheRef = useRef<{ key: string; total: number; failed: number } | null>(null)

  useEffect(() => {
    if (!project || !isChapter) {
      setSidebarTotalWordCount(null)
      setSidebarWordCountFailed(0)
      return
    }
    const cacheKey = `${normalizePath(project.path)}::${dataVersion}`
    const cached = wordCountCacheRef.current
    if (cached && cached.key === cacheKey) {
      setSidebarTotalWordCount(cached.total)
      setSidebarWordCountFailed(cached.failed)
      return
    }
    let cancelled = false
    const loadSidebarTotalWordCount = async () => {
      try {
        const chapterNodes = await listDirectory(`${normalizePath(project.path)}/wiki/chapters`)
        const files = flattenMdFiles(chapterNodes)
        const contents = await readFilesWithBoundedConcurrency(files)
        const failed = contents.filter((c) => c === null).length
        const total = contents.reduce((sum, markdown) => sum + countChapterBodyWords(markdown ?? ""), 0)
        if (!cancelled) {
          wordCountCacheRef.current = { key: cacheKey, total, failed }
          setSidebarTotalWordCount(total)
          setSidebarWordCountFailed(failed)
        }
      } catch (err) {
        logger.warn("sidebar-panel", "failed to load sidebar total word count", {
          error: toErrorMessage(err),
        })
        if (!cancelled) {
          setSidebarTotalWordCount(null)
          setSidebarWordCountFailed(0)
        }
      }
    }
    void loadSidebarTotalWordCount()
    return () => {
      cancelled = true
    }
  }, [dataVersion, isChapter, project])

  return { sidebarTotalWordCount, sidebarWordCountFailed }
}

/** 管理小说模式记忆中心侧栏的数据拉取、刷新与旧拆文入口重置。 */
function useSidebarMemoryCenter(
  activeView: string,
  novelMode: boolean,
  projectPath: string | undefined,
  dataVersion: number,
  selectedMemoryCenterEntry: string | null,
  setSelectedMemoryCenterEntry: (entry: string | null) => void,
) {
  const [memoryData, setMemoryData] = useState<MemoryCenterData | null>(null)
  const [memoryLoading, setMemoryLoading] = useState(false)
  const [memoryError, setMemoryError] = useState<string | null>(null)

  const loadMemoryCenter = useCallback(async (targetPath: string) => {
    const { loadMemoryCenterData } = await import("@/lib/novel/memory-center")
    return loadMemoryCenterData(targetPath)
  }, [])

  useEffect(() => {
    if (!(activeView === "lint" && novelMode)) return
    setSelectedMemoryCenterEntry(null)
  }, [activeView, novelMode, setSelectedMemoryCenterEntry])

  useEffect(() => {
    if (!(activeView === "lint" && novelMode)) return
    if (selectedMemoryCenterEntry !== "dismantling-library") return
    setSelectedMemoryCenterEntry(null)
  }, [activeView, novelMode, selectedMemoryCenterEntry, setSelectedMemoryCenterEntry])

  useEffect(() => {
    if (!(activeView === "lint" && novelMode) || !projectPath) {
      setMemoryData(null)
      setMemoryError(null)
      setMemoryLoading(false)
      return
    }
    let cancelled = false
    setMemoryLoading(true)
    setMemoryError(null)
    void loadMemoryCenter(projectPath)
      .then((nextData) => { if (!cancelled) setMemoryData(nextData) })
      .catch((err) => {
        const message = toErrorMessage(err)
        logger.warn("sidebar-panel", "failed to load memory center data", { error: message })
        if (!cancelled) setMemoryError(message)
      })
      .finally(() => { if (!cancelled) setMemoryLoading(false) })
    return () => { cancelled = true }
  }, [activeView, dataVersion, loadMemoryCenter, novelMode, projectPath])

  const refreshMemoryCenter = () => {
    if (!projectPath) return
    setMemoryLoading(true)
    setMemoryError(null)
    void loadMemoryCenter(projectPath)
      .then((nextData) => setMemoryData(nextData))
      .catch((err) => {
        const message = toErrorMessage(err)
        logger.warn("sidebar-panel", "failed to refresh memory center data", { error: message })
        setMemoryError(message)
      })
      .finally(() => setMemoryLoading(false))
  }

  return { memoryData, memoryLoading, memoryError, refreshMemoryCenter }
}

interface SidebarCreateActionsOptions {
  project: { path: string } | null
  isChapter: boolean
  chapterCreateNonce: number
  refreshTree: (projectPath: string, selectedPath?: string) => Promise<void>
}

/** 管理侧栏章节/大纲/卷/文件夹创建状态与外部新建触发。 */
function useSidebarCreateActions({
  project,
  isChapter,
  chapterCreateNonce,
  refreshTree,
}: SidebarCreateActionsOptions) {
  const chapterCreateSeen = useRef<number | null>(null)
  const [pendingCreate, setPendingCreate] = useState<KnowledgeCreateRequest | null>(null)
  const [inputTitle, setInputTitle] = useState("")
  const [creating, setCreating] = useState(false)
  const [pendingPages, setPendingPages] = useState<PendingPageInfo[]>([])

  const cancelPendingCreate = () => { setPendingCreate(null); setInputTitle("") }

  useEffect(() => {
    if (!pendingCreate?.kind) return
    if (isChapter && (pendingCreate.kind === "outline" || pendingCreate.kind === "folder")) cancelPendingCreate()
    if (!isChapter && pendingCreate.kind === "volume") cancelPendingCreate()
  }, [isChapter, pendingCreate?.kind])

  async function handleCreateNextChapter(parentDir?: string) {
    if (!project) return
    setCreating(true)
    try {
      await createNextChapterPage({ projectPath: project.path, parentDir, setPendingPages, refreshTree })
    } catch (error) {
      console.error("[SidebarPanel] auto chapter create failed:", error)
    } finally {
      setCreating(false)
    }
  }

  async function handleCreateFromInput() {
    if (!project || !pendingCreate || !inputTitle.trim()) return
    setCreating(true)
    try {
      await createSidebarEntryFromInput({ projectPath: project.path, pendingCreate, title: inputTitle.trim(), setPendingPages, refreshTree })
      cancelPendingCreate()
    } catch (error) {
      console.error("[SidebarPanel] create failed:", error)
    } finally {
      setCreating(false)
    }
  }

  const beginCreate = (request: KnowledgeCreateRequest) => {
    if (request.kind === "chapter") { void handleCreateNextChapter(request.parentDir); return }
    setPendingCreate(request)
    setInputTitle("")
  }

  const handleCreateNextChapterRef = useRef(handleCreateNextChapter)
  handleCreateNextChapterRef.current = handleCreateNextChapter
  useEffect(() => {
    if (chapterCreateSeen.current === chapterCreateNonce) return
    const firstMount = chapterCreateSeen.current === null
    chapterCreateSeen.current = chapterCreateNonce
    if (!project || (firstMount && chapterCreateNonce === 0)) return
    void handleCreateNextChapterRef.current()
  }, [chapterCreateNonce, project])

  return {
    pendingCreate,
    inputTitle,
    setInputTitle,
    creating,
    pendingPages,
    setPendingPages,
    cancelPendingCreate,
    handleCreateNextChapter,
    handleCreateFromInput,
    beginCreate,
  }
}

/** 左侧主导航对应的上下文侧栏面板。 */
export function SidebarPanel() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const activeView = useWikiStore((s) => s.activeView)
  const novelMode = useWikiStore((s) => s.novelMode)
  const selectedFile = useWikiStore((s) => s.selectedFile)
  const selectedMemoryCenterEntry = useWikiStore((s) => s.selectedMemoryCenterEntry)
  const setSelectedMemoryCenterEntry = useWikiStore((s) => s.setSelectedMemoryCenterEntry)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const setFileTree = useWikiStore((s) => s.setFileTree)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const chapterCreateNonce = useWikiStore((s) => s.chapterCreateNonce)
  const [mode, setMode] = useState<"knowledge" | "files">("knowledge")
  const [refreshKey, setRefreshKey] = useState(0)
  const [incubatorOpen, setIncubatorOpen] = useState(false)
  const [batchExtractTrigger, setBatchExtractTrigger] = useState<{ key: number; seedChapter: number | null } | null>(null)

  const openBatchExtractDialog = useCallback((seedChapter: number | null = null) => {
    setBatchExtractTrigger((prev) => ({ key: (prev?.key ?? 0) + 1, seedChapter }))
  }, [])

  useEffect(() => {
    const next = resolveSidebarMode(activeView, selectedFile)
    if (next) setMode(next)
  }, [activeView, selectedFile])

  const isChapter = mode === "knowledge"
  const { sidebarTotalWordCount, sidebarWordCountFailed } = useSidebarTotalWordCount(project, isChapter, dataVersion)

  async function refreshTree(projectPath: string, selectedPath?: string) {
    const tree = await listDirectory(projectPath)
    setFileTree(tree)
    useWikiStore.getState().bumpDataVersion()
    setRefreshKey((current) => current + 1)
    if (selectedPath) setSelectedFile(selectedPath)
  }

  const importState = useSidebarImport({ refreshTree, onOpenBatchExtract: openBatchExtractDialog })
  const { setOutlineImportMenuOpen, setChapterImportMenuOpen } = importState
  useEffect(() => {
    if (isChapter) setOutlineImportMenuOpen(false)
    else setChapterImportMenuOpen(false)
  }, [isChapter, setOutlineImportMenuOpen, setChapterImportMenuOpen])

  const createState = useSidebarCreateActions({ project, isChapter, chapterCreateNonce, refreshTree })
  const memory = useSidebarMemoryCenter(activeView, novelMode, project?.path, dataVersion, selectedMemoryCenterEntry, setSelectedMemoryCenterEntry)
  const delegated = renderDelegatedSidebar(activeView)
  if (delegated) return delegated
  if (activeView === "lint" && novelMode) {
    return (
      <SidebarMemoryCenterView
        entries={buildMemoryCenterEntries(memory.memoryData, t)}
        hasData={Boolean(memory.memoryData)}
        memoryLoading={memory.memoryLoading}
        memoryError={memory.memoryError}
        selectedEntry={selectedMemoryCenterEntry}
        t={t}
        onRefresh={memory.refreshMemoryCenter}
        onSelectEntry={setSelectedMemoryCenterEntry}
      />
    )
  }

  const labels = buildSidebarLabels(t)
  const createKind = createState.pendingCreate?.kind
  const inputPlaceholder = createKind === "outline"
    ? t("sidebar.newOutlinePrompt")
    : createKind === "volume" ? t("sidebar.newVolumePrompt") : createKind === "folder" ? t("sidebar.newFolderPrompt") : ""

  return (
    <div className="flex h-full flex-col">
      <SidebarHeaderBar
        isChapter={isChapter} hasProject={Boolean(project)} creating={createState.creating}
        sidebarTotalWordCount={sidebarTotalWordCount} sidebarWordCountFailed={sidebarWordCountFailed}
        chapterImporting={importState.chapterImporting} chapterImportMenuOpen={importState.chapterImportMenuOpen}
        setChapterImportMenuOpen={importState.setChapterImportMenuOpen} chapterImportMenuRef={importState.chapterImportMenuRef}
        outlineImporting={importState.outlineImporting} outlineImportMenuOpen={importState.outlineImportMenuOpen}
        setOutlineImportMenuOpen={importState.setOutlineImportMenuOpen} outlineImportMenuRef={importState.outlineImportMenuRef}
        labels={labels} t={t}
        onOpenIncubator={() => setIncubatorOpen(true)}
        onOpenBatchExtract={() => openBatchExtractDialog(null)}
        onImportChapterFiles={() => void importState.handleImportChapterFiles()}
        onImportChapterFolder={() => void importState.handleImportChapterFolder()}
        onImportWholeTxtNovel={() => void importState.handleImportWholeTxtNovel()}
        onImportOutlineFiles={() => void importState.handleImportOutlineFiles()}
        onImportOutlineFolder={() => void importState.handleImportOutlineFolder()}
        onClickCreate={() => { if (isChapter) void createState.handleCreateNextChapter(); else createState.beginCreate({ kind: "outline" }) }}
      />
      {createState.pendingCreate && (
        <SidebarInlineCreateBar
          inputTitle={createState.inputTitle} inputPlaceholder={inputPlaceholder} creating={createState.creating} t={t}
          onChangeTitle={createState.setInputTitle} onSubmit={() => void createState.handleCreateFromInput()} onCancel={createState.cancelPendingCreate}
        />
      )}
      <div className="flex-1 overflow-hidden">
        <KnowledgeTree
          filterType={isChapter ? "chapter" : "outline"} refreshKey={refreshKey}
          pendingPages={createState.pendingPages.filter((page) => page.type === (isChapter ? "chapter" : "outline"))}
          onRemovePendingPage={(pagePath) => createState.setPendingPages((prev) => prev.filter((page) => page.path !== pagePath))}
          onRequestCreate={createState.beginCreate} batchExtractTrigger={batchExtractTrigger}
        />
      </div>
      <div className="border-t px-3 py-2">
        <button
          type="button"
          onClick={() => { void openExternalUrl(USAGE_GUIDE_URL) }}
          className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <CircleHelp className="h-4 w-4 shrink-0" />
          <span>{t("iconSidebar.usageGuide")}</span>
        </button>
      </div>
      <RawSourcesSection />
      <SidebarMemoryDecisionDialog request={importState.memoryDecisionRequest} labels={labels} t={t} onDecision={importState.closeMemoryDecision} />
      <AutonomousIncubatorDialog open={incubatorOpen} onOpenChange={setIncubatorOpen} />
    </div>
  )
}
