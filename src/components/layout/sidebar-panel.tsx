// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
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
import { useWikiStore } from "@/stores/wiki-store"
import { registerProjectResetCallback } from "@/lib/project-reset-registry"
import { flattenMdFiles } from "@/lib/novel/chapter"
import type { MemoryCenterData } from "@/lib/novel/memory"
import type { FileNode } from "@/types/wiki"
import { listDirectory, readFile } from "@/commands/fs"
import { countChapterBodyWords } from "@/lib/chapter-word-count"
import { normalizePath } from "@/lib/path-utils"
import { useSidebarImport } from "./sidebar-panel-import"
import { openExternalUrl } from "@/lib/open-external-url"
import { logger, toErrorMessage } from "@/lib/utils"
import { createNextChapterPage, createSidebarEntryFromInput } from "./sidebar-panel-actions"
import { getViewChromePolicy } from "./view-chrome-policy"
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

const AutonomousIncubatorDialog = lazy(() =>
  import("@/components/novel/autonomous-incubator-dialog").then((m) => ({
    default: m.AutonomousIncubatorDialog,
  })),
)

interface SidebarWordCountCacheEntry {
  dataVersion: number
  total: number
  failed: number
  perChapterCache: Map<string, { mtimeMs: number; words: number }>
}

const sidebarWordCountCache = new Map<string, SidebarWordCountCacheEntry>()

registerProjectResetCallback("sidebar-word-count", () => {
  sidebarWordCountCache.clear()
})

/** 清空侧栏模块级字数缓存（供项目重置或测试隔离使用）。 */
export function resetSidebarWordCountCache(): void {
  sidebarWordCountCache.clear()
}

function findDirectoryChildrenByPath(
  nodes: FileNode[] | null | undefined,
  targetDir: string,
): FileNode[] | null {
  if (!Array.isArray(nodes) || nodes.length === 0) return null
  for (const node of nodes) {
    if (!node.is_dir) continue
    const nodePath = normalizePath(node.path)
    if (nodePath === targetDir) {
      return node.children ?? []
    }
    if (targetDir.startsWith(`${nodePath}/`) && node.children) {
      const found = findDirectoryChildrenByPath(node.children, targetDir)
      if (found) return found
    }
  }
  return null
}

function collectFileMtimeMap(nodes: FileNode[], out = new Map<string, number>()): Map<string, number> {
  for (const node of nodes) {
    if (node.is_dir) {
      if (node.children) collectFileMtimeMap(node.children, out)
      continue
    }
    if (typeof node.mtime_ms === "number" && Number.isFinite(node.mtime_ms) && node.mtime_ms > 0) {
      out.set(normalizePath(node.path), node.mtime_ms)
    }
  }
  return out
}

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

async function computeSidebarWordCount(
  normalizedProjectPath: string,
  fileTree: FileNode[] | null | undefined,
  prevPerChapterCache: Map<string, { mtimeMs: number; words: number }> | undefined,
): Promise<{ total: number; failed: number; perChapterCache: Map<string, { mtimeMs: number; words: number }> }> {
  const chaptersDir = `${normalizedProjectPath}/wiki/chapters`
  // 优先复用 store 已缓存的 fileTree 提取章节节点，跳过多余 listDirectory(wiki/chapters) IPC。
  const treeChapterNodes = findDirectoryChildrenByPath(fileTree, chaptersDir)
  const chapterNodes = treeChapterNodes ?? (await listDirectory(chaptersDir))
  const mtimeByPath = collectFileMtimeMap(chapterNodes)
  const files = flattenMdFiles(chapterNodes)

  const nextPerChapterCache = new Map<string, { mtimeMs: number; words: number }>()
  const filesToRead: Array<{ name: string; path: string; normPath: string; mtimeMs?: number }> = []
  let total = 0

  for (const file of files) {
    const normPath = normalizePath(file.path)
    const mtimeMs = mtimeByPath.get(normPath)
    const cachedChapter = mtimeMs !== undefined ? prevPerChapterCache?.get(normPath) : undefined
    if (cachedChapter && cachedChapter.mtimeMs === mtimeMs) {
      total += cachedChapter.words
      nextPerChapterCache.set(normPath, cachedChapter)
    } else {
      filesToRead.push({ ...file, normPath, mtimeMs })
    }
  }

  const contents = await readFilesWithBoundedConcurrency(filesToRead)
  let failed = 0
  for (let i = 0; i < filesToRead.length; i += 1) {
    const content = contents[i]
    if (content === null) {
      failed += 1
      continue
    }
    const words = countChapterBodyWords(content)
    total += words
    const meta = filesToRead[i]
    if (meta.mtimeMs !== undefined) {
      nextPerChapterCache.set(meta.normPath, { mtimeMs: meta.mtimeMs, words })
    }
  }

  return { total, failed, perChapterCache: nextPerChapterCache }
}

function useSidebarTotalWordCount(
  project: { path: string } | null,
  isChapter: boolean,
  dataVersion: number,
  fileTree: FileNode[] | null | undefined,
) {
  const [sidebarTotalWordCount, setSidebarTotalWordCount] = useState<number | null>(null)
  const [sidebarWordCountFailed, setSidebarWordCountFailed] = useState(0)
  const wordCountCacheRef = useRef<{ key: string; total: number; failed: number } | null>(null)

  useEffect(() => {
    if (!project || !isChapter) {
      setSidebarTotalWordCount(null)
      setSidebarWordCountFailed(0)
      return
    }
    const normalizedProjectPath = normalizePath(project.path)
    const cacheKey = `${normalizedProjectPath}::${dataVersion}`
    const useSharedCache = dataVersion > 0 || (Array.isArray(fileTree) && fileTree.length > 0)

    if (useSharedCache) {
      const moduleCached = sidebarWordCountCache.get(normalizedProjectPath)
      if (moduleCached && moduleCached.dataVersion === dataVersion) {
        wordCountCacheRef.current = { key: cacheKey, total: moduleCached.total, failed: moduleCached.failed }
        setSidebarTotalWordCount(moduleCached.total)
        setSidebarWordCountFailed(moduleCached.failed)
        return
      }
    } else {
      const localCached = wordCountCacheRef.current
      if (localCached && localCached.key === cacheKey) {
        setSidebarTotalWordCount(localCached.total)
        setSidebarWordCountFailed(localCached.failed)
        return
      }
    }

    let cancelled = false
    const loadSidebarTotalWordCount = async () => {
      try {
        const prevPerChapterCache = useSharedCache
          ? sidebarWordCountCache.get(normalizedProjectPath)?.perChapterCache
          : undefined
        const result = await computeSidebarWordCount(normalizedProjectPath, fileTree, prevPerChapterCache)
        if (!cancelled) {
          wordCountCacheRef.current = { key: cacheKey, total: result.total, failed: result.failed }
          if (useSharedCache) {
            sidebarWordCountCache.set(normalizedProjectPath, {
              dataVersion,
              total: result.total,
              failed: result.failed,
              perChapterCache: result.perChapterCache,
            })
          }
          setSidebarTotalWordCount(result.total)
          setSidebarWordCountFailed(result.failed)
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
  }, [dataVersion, fileTree, isChapter, project])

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
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const navigateWithReturn = useWikiStore((s) => s.navigateWithReturn)
  const fileTree = useWikiStore((s) => s.fileTree)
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
  const { sidebarTotalWordCount, sidebarWordCountFailed } = useSidebarTotalWordCount(
    project,
    isChapter,
    dataVersion,
    fileTree,
  )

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
  const filteredPendingPages = useMemo(
    () => createState.pendingPages.filter((page) => page.type === (isChapter ? "chapter" : "outline")),
    [createState.pendingPages, isChapter],
  )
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
  if (getViewChromePolicy(activeView, novelMode).sidebarMode === "collapsed") {
    return null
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
        onSwitchTreeMode={(next) => setActiveView(next === "chapter" ? "wiki" : "sources")}
        onQuickOpenWorld={() => {
          if (navigateWithReturn) navigateWithReturn("worldLibrary")
          else setActiveView("worldLibrary")
        }}
        onQuickOpenWorkstation={() => {
          if (navigateWithReturn) navigateWithReturn("soul", { soulTab: "workstation" })
          else setActiveView("soul")
        }}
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
          pendingPages={filteredPendingPages}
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
      {incubatorOpen ? (
        <Suspense fallback={null}>
          <AutonomousIncubatorDialog open={incubatorOpen} onOpenChange={setIncubatorOpen} />
        </Suspense>
      ) : null}
    </div>
  )
}
