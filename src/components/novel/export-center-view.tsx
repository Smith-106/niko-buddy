/**
 * export-center-view.tsx — 导出中心视图（全格式书稿导出 + 持久导出历史）。
 *
 * ## 职责
 *   - 书稿导出入口：TXT（.txt）/ Word（.docx）/ EPUB（.epub）/ 整本 PDF（.pdf）+ 单章精细 PDF 入口；
 *   - 支持起止章节范围筛选、显式草稿包含开关（带醒目警示，绝不修改章节状态）与 TXT 排版选项；
 *   - 持久化导出历史（`.novel/export-history.json` 的 `manuscriptExports` 字段）+ 一键打开所在文件夹；
 *   - 与 `BackupExportView`（项目备份包：zip + SHA-256）严格区分：本视图只做书稿只读导出，不写回正文。
 *
 * ## 数据源（全部经 barrel `@/lib/novel` 与 shared 层 `@/lib/export/pdf-export-gate`）
 *   - `inspectExportableChapters(projectPath, scope?)`
 *   - `exportNovelTxt` / `exportNovelDocx` / `exportNovelEpub` / `exportNovelPdf`
 *   - `loadManuscriptExportHistory` / `appendManuscriptExportHistory`
 *
 * 中文 UI；导出只读，绝不写回任何正文或记忆（Draft-first）。
 *
 * @license MIT © Niko Buddy
 */

import { Suspense, lazy, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react"
import type { TFunction } from "i18next"
import { useTranslation } from "react-i18next"
import { AlertTriangle, FileDown, FileText, FolderOpen, History, Loader2, Package } from "lucide-react"
import { fileExists, openFileLocation, openProjectFolder, readFile } from "@/commands/fs"
import { exportNovelDocx, exportNovelEpub, exportNovelPdf, exportNovelTxt, inspectExportableChapters } from "@/lib/novel/export-kit"
import type { DocxExportOptions, DocxExportResult, EbookExportOptions, EbookExportResult, ExportableChaptersInspection, ManuscriptExportOutcome, ManuscriptExportScope, PdfManuscriptExportOptions, PlatformBundleChapterInput, TxtExportOptions } from "@/lib/novel/export-kit"
import {
  appendManuscriptExportHistory,
  loadManuscriptExportHistory,
  type ManuscriptExportHistoryEntry,
} from "@/lib/export/pdf-export-gate"
import { isAbsolutePath, normalizePath } from "@/lib/path-utils"
import { parseFrontmatter } from "@/lib/frontmatter"
import { toast } from "@/lib/toast"
import { logger, toErrorMessage } from "@/lib/utils"
import { Label } from "@/components/ui/label"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { PdfExportDialog } from "@/components/export/PdfExportDialog"
import { useWikiStore } from "@/stores/wiki-store"

const PlatformBundleDialog = lazy(() =>
  import("./platform-bundle-dialog").then((m) => ({ default: m.PlatformBundleDialog })),
)

export type ExportCenterSnapshot = ExportableChaptersInspection

const EMPTY_SNAPSHOT: ExportCenterSnapshot = {
  finalCount: 0,
  draftCount: 0,
  minChapter: null,
  maxChapter: null,
  totalWords: 0,
  finalChapters: [],
}

/** 装载：可导出章节统计快照（底层失败一律降级为空快照，按钮按实态禁用）。 */
export async function loadExportCenterSnapshot(projectPath: string): Promise<ExportCenterSnapshot> {
  try {
    return await inspectExportableChapters(projectPath)
  } catch (err) {
    logger.warn("ExportCenter", "Failed to load exportable chapter snapshot; falling back to empty snapshot", { error: toErrorMessage(err) })
    return EMPTY_SNAPSHOT
  }
}

export type ManuscriptExportFormat = "TXT" | "DOCX" | "EPUB" | "PDF"

export interface ExportCenterActions {
  readonly exportTxt?: (options: TxtExportOptions) => Promise<ManuscriptExportOutcome>
  readonly exportDocx: (options: DocxExportOptions) => Promise<DocxExportResult>
  readonly exportEpub: (options: EbookExportOptions) => Promise<EbookExportResult>
  readonly exportPdf?: (options: PdfManuscriptExportOptions) => Promise<ManuscriptExportOutcome>
}

const DEFAULT_EXPORT_ACTIONS: Required<ExportCenterActions> = {
  exportTxt: exportNovelTxt,
  exportDocx: exportNovelDocx,
  exportEpub: exportNovelEpub,
  exportPdf: exportNovelPdf,
}

export interface ManuscriptExportHistoryStore {
  readonly load: (projectPath: string) => Promise<ManuscriptExportHistoryEntry[]>
  readonly append: (
    projectPath: string,
    entry: ManuscriptExportHistoryEntry,
  ) => Promise<ManuscriptExportHistoryEntry[]>
}

const DEFAULT_HISTORY_STORE: ManuscriptExportHistoryStore = {
  load: loadManuscriptExportHistory,
  append: appendManuscriptExportHistory,
}

export type ManuscriptExportRecord = ManuscriptExportHistoryEntry

const FORMAT_EXTENSION: Record<ManuscriptExportFormat, string> = {
  TXT: "txt",
  DOCX: "docx",
  EPUB: "epub",
  PDF: "pdf",
}

const EXPORT_FORMAT_BUTTONS: ReadonlyArray<{
  format: ManuscriptExportFormat
  testId: string
  exportingKey: string
  labelKey: string
}> = [
  {
    format: "TXT",
    testId: "export-txt-button",
    exportingKey: "novel.exportCenter.exportingTxt",
    labelKey: "novel.exportCenter.exportTxt",
  },
  {
    format: "DOCX",
    testId: "export-docx-button",
    exportingKey: "novel.exportCenter.exportingDocx",
    labelKey: "novel.exportCenter.exportDocx",
  },
  {
    format: "EPUB",
    testId: "export-epub-button",
    exportingKey: "novel.exportCenter.exportingEpub",
    labelKey: "novel.exportCenter.exportEpub",
  },
  {
    format: "PDF",
    testId: "export-pdf-button",
    exportingKey: "novel.exportCenter.exportingPdf",
    labelKey: "novel.exportCenter.exportPdf",
  },
]

function sanitizeRelativeExportFolder(rawFolder: string): string {
  const segments = rawFolder.split(/[\\/]+/).map((seg) => seg.trim()).filter(Boolean)
  if (segments.length === 0) return "exports"
  if (segments.some((seg) => seg === ".." || seg.includes(".."))) return "exports"
  const safeSegments = segments.filter((seg) => seg !== ".")
  return safeSegments.length > 0 ? safeSegments.join("/") : "exports"
}

export function manuscriptExportPath(
  projectPath: string,
  folderName: string,
  baseName: string,
  format: ManuscriptExportFormat,
): string {
  // 目录支持绝对路径（目录选择器回填）与项目内相对子目录（如 exports/vol1），拒绝 `..` 越权路径。
  const trimmedFolder = folderName.trim()
  const isAbsolute = /^[a-zA-Z]:[\\/]/.test(trimmedFolder) || trimmedFolder.startsWith("/")
  const folder = isAbsolute
    ? trimmedFolder.replace(/[\\/]+$/, "")
    : sanitizeRelativeExportFolder(trimmedFolder)
  const base = baseName.trim().replace(/[\\/]/g, "").replace(/\.\.+/g, "") || "complete-novel"
  const ext = FORMAT_EXTENSION[format]
  if (isAbsolute && folder !== "") return `${folder}/${base}.${ext}`
  return `${projectPath}/${folder}/${base}.${ext}`
}

function parseOptionalPositiveInt(raw: string): number | null {
  const trimmed = raw.trim()
  if (trimmed === "") return null
  const num = Number.parseInt(trimmed, 10)
  return Number.isFinite(num) && num >= 1 ? num : null
}

function sortHistoryDesc(entries: readonly ManuscriptExportHistoryEntry[]): ManuscriptExportHistoryEntry[] {
  return [...entries].sort((a, b) => b.exportedAt.localeCompare(a.exportedAt))
}

async function runManuscriptFormatExport(params: {
  format: ManuscriptExportFormat
  resolvedActions: Required<ExportCenterActions>
  projectPath: string
  projectTitle?: string
  exportPath: string
  scope: ManuscriptExportScope
  startChapter: number | null
  endChapter: number | null
  includeDrafts: boolean
  firstLineIndent: boolean
  includeBom: boolean
  snapshotDraftCount: number
}) {
  const {
    format, resolvedActions, projectPath, projectTitle, exportPath, scope,
    startChapter, endChapter, includeDrafts, firstLineIndent, includeBom, snapshotDraftCount,
  } = params
  const baseOptions = { projectPath, exportPath, scope, startChapter, endChapter, includeDrafts }
  if (format === "TXT") {
    const res = await resolvedActions.exportTxt({ ...baseOptions, firstLineIndent, includeBom })
    return {
      exportedPath: res.exportedPath,
      chapterCount: res.chapterCount,
      draftCount: res.draftCount,
      success: res.success,
      message: res.message,
    }
  }
  if (format === "PDF") {
    const res = await resolvedActions.exportPdf(baseOptions)
    return {
      exportedPath: res.exportedPath,
      chapterCount: res.chapterCount,
      draftCount: res.draftCount,
      success: res.success,
      message: res.message,
    }
  }
  const res = format === "DOCX"
    ? await resolvedActions.exportDocx(baseOptions)
    : await resolvedActions.exportEpub({
        ...baseOptions,
        ...(projectTitle ? { meta: { title: projectTitle } } : {}),
      })
  return {
    exportedPath: res.exportedPath,
    chapterCount: res.chapterCount,
    draftCount: includeDrafts ? snapshotDraftCount : 0,
    success: res.success,
    message: res.message,
  }
}

export interface ExportCenterViewProps {
  /** 项目根路径（统计、默认导出路径与持久导出历史均由此派生）。 */
  readonly projectPath: string
  /** 项目名称（可选；缺省时回退读取当前 store 的 project.name，用于 EPUB 元数据书名）。 */
  readonly projectName?: string
  /** 显式注入导出动作（测试优先；缺省为真实 barrel 导出函数）。 */
  readonly actions?: ExportCenterActions
  /** 显式注入持久化历史读写（测试优先；缺省为 pdf-export-gate）。 */
  readonly historyStore?: ManuscriptExportHistoryStore
  /** 同名检测。缺省读磁盘；测试可注入。 */
  readonly fileExists?: (path: string) => Promise<boolean>
  /** 目录选择器。缺省走 pickDirectory；测试可注入返回绝对路径或 null（取消）。 */
  readonly pickDirectory?: () => Promise<string | null>
  /** 打开所在文件夹动作（测试可注入；缺省走 openFileLocation 降级 openProjectFolder）。 */
  readonly openLocation?: (path: string) => Promise<void>
}

interface SinglePdfDialogState {
  open: boolean
  title: string
  chapterPath: string
  paragraphs: string[]
}

function useExportCenterData(
  projectPath: string,
  historyStore: ManuscriptExportHistoryStore,
) {
  const [snapshot, setSnapshot] = useState<ExportCenterSnapshot | null>(null)
  const [loading, setLoading] = useState(projectPath !== "")
  const [records, setRecords] = useState<readonly ManuscriptExportRecord[]>([])
  const [selectedSingleChapterPath, setSelectedSingleChapterPath] = useState("")

  useEffect(() => {
    if (projectPath === "") {
      setSnapshot(null)
      setRecords([])
      setSelectedSingleChapterPath("")
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    void Promise.all([
      loadExportCenterSnapshot(projectPath),
      historyStore.load(projectPath).catch((err) => {
        logger.warn("ExportCenterView", "load manuscript export history failed", { error: toErrorMessage(err) })
        return [] as ManuscriptExportHistoryEntry[]
      }),
    ])
      .then(([result, history]) => {
        if (cancelled) return
        setSnapshot(result)
        setRecords(sortHistoryDesc(history))
        setSelectedSingleChapterPath((prev) => {
          if (prev && result.finalChapters.some((ch) => ch.path === prev)) return prev
          return result.finalChapters[0]?.path ?? ""
        })
      })
      .catch((err) => {
        logger.warn("ExportCenterView", "load export center snapshot failed", { error: toErrorMessage(err) })
        if (!cancelled) {
          setSnapshot(EMPTY_SNAPSHOT)
          setRecords([])
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [historyStore, projectPath])

  return {
    snapshot,
    loading,
    records,
    setRecords,
    selectedSingleChapterPath,
    setSelectedSingleChapterPath,
  }
}

function useManuscriptExportRunner(params: {
  projectPath: string
  projectTitle?: string
  folderName: string
  baseName: string
  startChapter: number | null
  endChapter: number | null
  includeDrafts: boolean
  firstLineIndent: boolean
  includeBom: boolean
  rangeInvalid: boolean
  snapshot: ExportCenterSnapshot | null
  resolvedActions: Required<ExportCenterActions>
  historyStore: ManuscriptExportHistoryStore
  fileExistsImpl: (path: string) => Promise<boolean>
  setRecords: Dispatch<SetStateAction<readonly ManuscriptExportRecord[]>>
}) {
  const [exporting, setExporting] = useState<ManuscriptExportFormat | null>(null)
  const [pendingOverwrite, setPendingOverwrite] = useState<ManuscriptExportFormat | null>(null)
  const activeProjectPathRef = useRef(params.projectPath)
  activeProjectPathRef.current = params.projectPath

  useEffect(() => {
    setPendingOverwrite(null)
    setExporting(null)
  }, [params.projectPath])

  async function recordHistory(targetProjectPath: string, entry: ManuscriptExportHistoryEntry) {
    // #165.5: 异步导出期间若已切书，禁止把书 A 的导出历史串写入书 B 或污染当前列表
    if (activeProjectPathRef.current !== targetProjectPath) return
    try {
      const updated = await params.historyStore.append(targetProjectPath, entry)
      if (activeProjectPathRef.current !== targetProjectPath) return
      params.setRecords(sortHistoryDesc(updated))
    } catch (err) {
      logger.warn("ExportCenterView", "append manuscript export history failed", { error: toErrorMessage(err) })
      // 落盘历史失败不覆盖本次导出反馈，仍保留内存展示
      if (activeProjectPathRef.current !== targetProjectPath) return
      params.setRecords((current) => sortHistoryDesc([...current, entry]))
    }
  }

  async function handleExport(format: ManuscriptExportFormat, confirmed = false) {
    const capturedProjectPath = params.projectPath
    if (exporting !== null || capturedProjectPath === "" || params.rangeInvalid) return
    const exportPath = manuscriptExportPath(capturedProjectPath, params.folderName, params.baseName, format)
    if (!confirmed) {
      let occupied = true
      try {
        occupied = await params.fileExistsImpl(exportPath)
      } catch (err) {
        logger.warn("ExportCenterView", "fileExists check failed, assuming occupied", { exportPath, error: toErrorMessage(err) }); occupied = true
      }
      if (activeProjectPathRef.current !== capturedProjectPath) return
      if (occupied) {
        setPendingOverwrite(format)
        return
      }
    }
    setPendingOverwrite(null)
    setExporting(format)
    const hasRange = params.startChapter !== null || params.endChapter !== null
    const scope: ManuscriptExportScope = {
      mode: hasRange ? "range" : "all",
      startChapter: params.startChapter,
      endChapter: params.endChapter,
      includeDrafts: params.includeDrafts,
    }
    const exportedAt = new Date().toISOString()
    const id = `${format}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    try {
      const outcome = await runManuscriptFormatExport({
        format,
        resolvedActions: params.resolvedActions,
        projectPath: capturedProjectPath,
        projectTitle: params.projectTitle,
        exportPath,
        scope,
        startChapter: params.startChapter,
        endChapter: params.endChapter,
        includeDrafts: params.includeDrafts,
        firstLineIndent: params.firstLineIndent,
        includeBom: params.includeBom,
        snapshotDraftCount: params.snapshot?.draftCount ?? 0,
      })
      await recordHistory(capturedProjectPath, {
        id,
        format,
        path: outcome.exportedPath,
        chapterCount: outcome.chapterCount,
        draftCount: outcome.draftCount,
        includeDrafts: params.includeDrafts,
        startChapter: params.startChapter,
        endChapter: params.endChapter,
        success: outcome.success,
        message: outcome.message,
        exportedAt,
      })
    } catch (err) {
      await recordHistory(capturedProjectPath, {
        id,
        format,
        path: exportPath,
        chapterCount: 0,
        draftCount: 0,
        includeDrafts: params.includeDrafts,
        startChapter: params.startChapter,
        endChapter: params.endChapter,
        success: false,
        message: toErrorMessage(err),
        exportedAt,
      })
    } finally {
      if (activeProjectPathRef.current === capturedProjectPath) {
        setExporting(null)
      }
    }
  }

  return { exporting, pendingOverwrite, setPendingOverwrite, handleExport }
}

function useChapterAndFolderActions(params: {
  projectPath: string
  snapshot: ExportCenterSnapshot | null
  selectedSingleChapterPath: string
  openLocation?: (path: string) => Promise<void>
  t: TFunction
}) {
  const [singlePdfDialog, setSinglePdfDialog] = useState<SinglePdfDialogState>({
    open: false,
    title: "",
    chapterPath: "",
    paragraphs: [],
  })

  async function handleOpenFolder(recordPath: string) {
    try {
      if (params.openLocation) {
        await params.openLocation(recordPath)
        return
      }
      await openFileLocation(recordPath)
    } catch (primaryErr) {
      try {
        await openProjectFolder(params.projectPath)
      } catch (fallbackErr) {
        toast.error(
          params.t("novel.exportCenter.openFolderFailed", {
            message: toErrorMessage(fallbackErr || primaryErr),
          }),
        )
      }
    }
  }

  async function handleOpenSingleChapterPdf() {
    if (!params.snapshot || !params.projectPath) return
    const target = params.snapshot.finalChapters.find((ch) => ch.path === params.selectedSingleChapterPath)
      ?? params.snapshot.finalChapters[0]
    if (!target) return
    const fullPath = isAbsolutePath(target.path)
      ? normalizePath(target.path)
      : `${normalizePath(params.projectPath).replace(/\/+$/, "")}/${normalizePath(target.path).replace(/^\/+/, "")}`
    try {
      const raw = await readFile(fullPath)
      const { body } = parseFrontmatter(raw)
      const paragraphs = body
        .split(/\r?\n+/)
        .map((line) => line.trim().replace(/^#{1,6}\s+/, "").trim())
        .filter((line) => line.length > 0)
      setSinglePdfDialog({
        open: true,
        title: target.title || params.t("components.novelC.exportCenterView.chapterFallbackTitle", { num: target.chapterNumber }),
        chapterPath: target.path,
        paragraphs,
      })
    } catch (err) {
      toast.error(
        params.t("novel.exportCenter.readChapterFailed", {
          message: toErrorMessage(err),
        }),
      )
    }
  }

  return { singlePdfDialog, setSinglePdfDialog, handleOpenFolder, handleOpenSingleChapterPdf }
}

function usePlatformBundleDialog(projectPath: string, snapshot: ExportCenterSnapshot | null) {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [chapters, setChapters] = useState<readonly PlatformBundleChapterInput[]>([])
  const projectRef = useRef(projectPath)
  projectRef.current = projectPath

  useEffect(() => {
    setOpen(false)
    setLoading(false)
    setChapters([])
  }, [projectPath])

  async function handleOpen() {
    if (!snapshot || !projectPath || loading) return
    const targetProject = projectPath
    const rootNorm = normalizePath(projectPath).replace(/\/+$/, "")
    setLoading(true)
    try {
      const loaded = await Promise.all(
        snapshot.finalChapters.map(async (ch): Promise<PlatformBundleChapterInput> => {
          const fullPath = isAbsolutePath(ch.path) ? normalizePath(ch.path) : `${rootNorm}/${normalizePath(ch.path).replace(/^\/+/, "")}`
          try {
            const raw = await readFile(fullPath)
            const { body } = parseFrontmatter(raw)
            return { chapterNumber: ch.chapterNumber, title: ch.title, body, isFinal: true }
          } catch (err) {
            logger.warn("ExportCenterView", "read chapter failed for platform bundle preview", { path: ch.path, error: toErrorMessage(err) })
            return { chapterNumber: ch.chapterNumber, title: ch.title, body: "", isFinal: true }
          }
        }),
      )
      if (projectRef.current !== targetProject) return
      setChapters(loaded)
      setOpen(true)
    } finally {
      if (projectRef.current === targetProject) setLoading(false)
    }
  }

  return { open, setOpen, loading, chapters, handleOpen }
}

export function ExportCenterView({
  projectPath,
  projectName,
  actions = DEFAULT_EXPORT_ACTIONS,
  historyStore = DEFAULT_HISTORY_STORE,
  fileExists: fileExistsImpl = fileExists,
  pickDirectory: pickDirectoryImpl,
  openLocation,
}: ExportCenterViewProps) {
  const { t } = useTranslation()
  const storeProjectName = useWikiStore((s) => s.project?.name)
  const effectiveTitle = (projectName ?? storeProjectName)?.trim() || undefined
  const {
    snapshot,
    loading,
    records,
    setRecords,
    selectedSingleChapterPath,
    setSelectedSingleChapterPath,
  } = useExportCenterData(projectPath, historyStore)
  const [folderName, setFolderName] = useState("exports")
  const [baseName, setBaseName] = useState("complete-novel")
  const [startChapterInput, setStartChapterInput] = useState("")
  const [endChapterInput, setEndChapterInput] = useState("")
  const [includeDrafts, setIncludeDrafts] = useState(false)
  const [firstLineIndent, setFirstLineIndent] = useState(true)
  const [includeBom, setIncludeBom] = useState(true)

  const resolvedActions: Required<ExportCenterActions> = {
    exportTxt: actions.exportTxt ?? DEFAULT_EXPORT_ACTIONS.exportTxt,
    exportDocx: actions.exportDocx,
    exportEpub: actions.exportEpub,
    exportPdf: actions.exportPdf ?? DEFAULT_EXPORT_ACTIONS.exportPdf,
  }
  const startChapter = parseOptionalPositiveInt(startChapterInput)
  const endChapter = parseOptionalPositiveInt(endChapterInput)
  const rangeInvalid = startChapter !== null && endChapter !== null && startChapter > endChapter
  const exportableCount = snapshot ? snapshot.finalCount + (includeDrafts ? snapshot.draftCount : 0) : 0
  const { exporting, pendingOverwrite, setPendingOverwrite, handleExport } = useManuscriptExportRunner({
    projectPath, projectTitle: effectiveTitle, folderName, baseName, startChapter, endChapter, includeDrafts,
    firstLineIndent, includeBom, rangeInvalid, snapshot, resolvedActions,
    historyStore, fileExistsImpl, setRecords,
  })
  const canExport = snapshot !== null && exportableCount > 0 && !rangeInvalid && exporting === null
  const { singlePdfDialog, setSinglePdfDialog, handleOpenFolder, handleOpenSingleChapterPdf } =
    useChapterAndFolderActions({ projectPath, snapshot, selectedSingleChapterPath, openLocation, t })
  const platformBundle = usePlatformBundleDialog(projectPath, snapshot)

  return (
    <section data-testid="export-center-view" className="@container/export subtle-scroll flex h-full w-full min-h-0 flex-col gap-4 overflow-y-auto p-4 sm:p-6">
      <div className="shrink-0 space-y-1">
        <h1 className="flex items-center gap-2 text-lg font-semibold text-foreground">
          <FileDown className="h-4 w-4" aria-hidden="true" />
          {t("novel.exportCenter.title")}
        </h1>
        <p className="text-xs text-muted-foreground">
          {t("novel.exportCenter.subtitle")}
        </p>
      </div>
      {loading ? (
        <p data-testid="export-center-loading" className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
          <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
          {t("novel.exportCenter.loading")}
        </p>
      ) : snapshot === null ? (
        <div className="flex flex-1 flex-col">
          <EditorialEmptyState
            testId="export-center-empty"
            className="flex-1"
            icon={<FileDown className="h-5 w-5" />}
            title={t("novel.exportCenter.noProject")}
            description={t("novel.exportCenter.noProjectHint")}
          />
        </div>
      ) : (
        <>
          <div className="grid shrink-0 grid-cols-1 items-start gap-4 @[1100px]/export:grid-cols-[minmax(0,1.25fr)_minmax(340px,1fr)]">
            <div className="flex min-w-0 flex-col gap-3">
              <ExportConfigPanel
                folderName={folderName}
                baseName={baseName}
                startChapterInput={startChapterInput}
                endChapterInput={endChapterInput}
                includeDrafts={includeDrafts}
                firstLineIndent={firstLineIndent}
                includeBom={includeBom}
                rangeInvalid={rangeInvalid}
                pickDirectoryImpl={pickDirectoryImpl}
                onFolderNameChange={(value) => {
                  setFolderName(value)
                  setPendingOverwrite(null)
                }}
                onBaseNameChange={(value) => {
                  setBaseName(value)
                  setPendingOverwrite(null)
                }}
                onStartChapterChange={setStartChapterInput}
                onEndChapterChange={setEndChapterInput}
                onIncludeDraftsChange={setIncludeDrafts}
                onFirstLineIndentChange={setFirstLineIndent}
                onIncludeBomChange={setIncludeBom}
                t={t}
              />
              <ExportActionsSection
                projectPath={projectPath}
                folderName={folderName}
                baseName={baseName}
                pendingOverwrite={pendingOverwrite}
                canExport={canExport}
                exporting={exporting}
                canPlatformBundle={snapshot.finalChapters.length > 0 && !platformBundle.loading}
                onExport={(format, confirmed) => void handleExport(format, confirmed)}
                onCancelOverwrite={() => setPendingOverwrite(null)}
                onOpenPlatformBundle={() => void platformBundle.handleOpen()}
                t={t}
              />
            </div>
            <div className="flex min-w-0 flex-col gap-4">
              <ExportStatusSummary snapshot={snapshot} exportableCount={exportableCount} t={t} />
              <ExportSinglePdfCard
                snapshot={snapshot}
                selectedSingleChapterPath={selectedSingleChapterPath}
                onSelectChapter={setSelectedSingleChapterPath}
                onOpenSingleChapterPdf={() => void handleOpenSingleChapterPdf()}
                t={t}
              />
              <ExportHistorySection
                records={records}
                onOpenFolder={(recordPath) => void handleOpenFolder(recordPath)}
                t={t}
              />
            </div>
          </div>
          <ExportSinglePdfModal projectPath={projectPath} dialog={singlePdfDialog} onOpenChange={(open) => setSinglePdfDialog((prev) => ({ ...prev, open }))} t={t} />
          {platformBundle.open ? <Suspense fallback={null}><PlatformBundleDialog open={platformBundle.open} onOpenChange={platformBundle.setOpen} bookTitle={effectiveTitle} chapters={platformBundle.chapters} /></Suspense> : null}
        </>
      )}
    </section>
  )
}

function ExportStatusSummary({
  snapshot,
  exportableCount,
  t,
}: {
  snapshot: ExportCenterSnapshot
  exportableCount: number
  t: TFunction
}) {
  return (
    <div data-testid="export-center-status" className="w-full rounded-md border border-border bg-background px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span>
          {t("novel.exportCenter.finalCountLabel")}
          <span data-testid="export-center-count" className="font-medium text-foreground">
            {snapshot.finalCount}
          </span>{" "}
          {t("components.novelC.exportCenterView.chapterUnit")}
        </span>
        <span>
          {t("novel.exportCenter.draftCountLabel")}
          <span data-testid="export-center-draft-count" className="font-medium text-foreground">
            {snapshot.draftCount}
          </span>{" "}
          {t("components.novelC.exportCenterView.chapterUnit")}
        </span>
        {snapshot.minChapter !== null && snapshot.maxChapter !== null ? (
          <span>
            {t("novel.exportCenter.chapterSpan", {
              min: snapshot.minChapter,
              max: snapshot.maxChapter,
            })}
          </span>
        ) : null}
        {snapshot.totalWords > 0 ? (
          <span>
            {t("novel.exportCenter.totalWords", {
              words: snapshot.totalWords.toLocaleString(),
            })}
          </span>
        ) : null}
      </div>
      {exportableCount === 0 ? (
        <p data-testid="export-center-no-chapters" className="mt-1 text-xs text-muted-foreground">
          {snapshot.draftCount > 0
            ? t("novel.exportCenter.noFinalHasDrafts")
            : t("novel.exportCenter.noChapters")}
        </p>
      ) : null}
    </div>
  )
}

function ExportConfigPanel(props: {
  folderName: string
  baseName: string
  startChapterInput: string
  endChapterInput: string
  includeDrafts: boolean
  firstLineIndent: boolean
  includeBom: boolean
  rangeInvalid: boolean
  pickDirectoryImpl?: () => Promise<string | null>
  onFolderNameChange: (value: string) => void
  onBaseNameChange: (value: string) => void
  onStartChapterChange: (value: string) => void
  onEndChapterChange: (value: string) => void
  onIncludeDraftsChange: (checked: boolean) => void
  onFirstLineIndentChange: (checked: boolean) => void
  onIncludeBomChange: (checked: boolean) => void
  t: TFunction
}) {
  const {
    folderName, baseName, startChapterInput, endChapterInput, includeDrafts,
    firstLineIndent, includeBom, rangeInvalid, pickDirectoryImpl,
    onFolderNameChange, onBaseNameChange, onStartChapterChange, onEndChapterChange,
    onIncludeDraftsChange, onFirstLineIndentChange, onIncludeBomChange, t,
  } = props
  return (
    <div className="flex flex-col gap-2.5 rounded-md border border-border bg-background px-3 py-2.5 text-xs">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-1.5 text-muted-foreground">
          <Label htmlFor="export-folder-name" className="text-xs font-normal text-muted-foreground">
            {t("novel.exportCenter.folderLabel")}
          </Label>
          <input
            id="export-folder-name"
            data-testid="export-folder-name"
            value={folderName}
            onChange={(event) => onFolderNameChange(event.target.value)}
            className="w-32 rounded border border-border bg-background px-2 py-1 text-foreground"
          />
          <button
            type="button"
            data-testid="export-pick-directory"
            className="rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent"
            onClick={() =>
              void (async () => {
                try {
                  const pick = pickDirectoryImpl ?? (await import("@/lib/platform")).pickDirectory
                  const dir = await pick()
                  if (dir) onFolderNameChange(dir)
                } catch (err) {
                  logger.warn("ExportCenterView", "pickDirectory failed or cancelled", { error: toErrorMessage(err) })
                }
              })()
            }
          >
            {t("novel.exportCenter.pickDirectory")}
          </button>
        </div>
        <div className="flex items-center gap-1.5 text-muted-foreground">
          <Label htmlFor="export-file-name" className="text-xs font-normal text-muted-foreground">
            {t("novel.exportCenter.fileNameLabel")}
          </Label>
          <input
            id="export-file-name"
            data-testid="export-file-name"
            value={baseName}
            onChange={(event) => onBaseNameChange(event.target.value)}
            className="w-40 rounded border border-border bg-background px-2 py-1 text-foreground"
          />
        </div>
      </div>
      <ExportScopeAndTxtOptions
        startChapterInput={startChapterInput}
        endChapterInput={endChapterInput}
        includeDrafts={includeDrafts}
        firstLineIndent={firstLineIndent}
        includeBom={includeBom}
        rangeInvalid={rangeInvalid}
        onStartChapterChange={onStartChapterChange}
        onEndChapterChange={onEndChapterChange}
        onIncludeDraftsChange={onIncludeDraftsChange}
        onFirstLineIndentChange={onFirstLineIndentChange}
        onIncludeBomChange={onIncludeBomChange}
        t={t}
      />
    </div>
  )
}

function ExportScopeAndTxtOptions(props: {
  startChapterInput: string
  endChapterInput: string
  includeDrafts: boolean
  firstLineIndent: boolean
  includeBom: boolean
  rangeInvalid: boolean
  onStartChapterChange: (value: string) => void
  onEndChapterChange: (value: string) => void
  onIncludeDraftsChange: (checked: boolean) => void
  onFirstLineIndentChange: (checked: boolean) => void
  onIncludeBomChange: (checked: boolean) => void
  t: TFunction
}) {
  const {
    startChapterInput, endChapterInput, includeDrafts, firstLineIndent, includeBom,
    rangeInvalid, onStartChapterChange, onEndChapterChange, onIncludeDraftsChange,
    onFirstLineIndentChange, onIncludeBomChange, t,
  } = props
  return (
    <>
      <div className="flex flex-wrap items-center gap-3 border-t border-border/50 pt-2">
        <div className="flex items-center gap-1.5">
          <Label htmlFor="export-start-chapter" className="text-xs font-normal text-muted-foreground">
            {t("novel.exportCenter.startChapter")}
          </Label>
          <input
            id="export-start-chapter"
            data-testid="export-start-chapter"
            type="number"
            min={1}
            placeholder={t("novel.exportCenter.allPlaceholder")}
            value={startChapterInput}
            onChange={(e) => onStartChapterChange(e.target.value)}
            className="w-20 rounded border border-border bg-background px-2 py-1 text-foreground"
          />
        </div>
        <div className="flex items-center gap-1.5">
          <Label htmlFor="export-end-chapter" className="text-xs font-normal text-muted-foreground">
            {t("novel.exportCenter.endChapter")}
          </Label>
          <input
            id="export-end-chapter"
            data-testid="export-end-chapter"
            type="number"
            min={1}
            placeholder={t("novel.exportCenter.allPlaceholder")}
            value={endChapterInput}
            onChange={(e) => onEndChapterChange(e.target.value)}
            className="w-20 rounded border border-border bg-background px-2 py-1 text-foreground"
          />
        </div>
        <div className="flex items-center gap-1.5">
          <input
            id="export-include-drafts"
            data-testid="export-include-drafts"
            type="checkbox"
            checked={includeDrafts}
            onChange={(e) => onIncludeDraftsChange(e.target.checked)}
            className="rounded border-border"
          />
          <Label htmlFor="export-include-drafts" className="inline-flex min-h-6 cursor-pointer items-center text-xs font-normal text-foreground">
            {t("novel.exportCenter.includeDrafts")}
          </Label>
        </div>
      </div>
      {rangeInvalid ? (
        <p role="alert" data-testid="export-range-error" className="text-xs text-destructive">
          {t("novel.exportCenter.rangeInvalid")}
        </p>
      ) : null}
      {includeDrafts ? (
        <div
          role="alert"
          data-testid="export-include-drafts-alert"
          className="flex w-full items-center gap-1.5 rounded border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-xs text-warning-foreground"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>
            {t("novel.exportCenter.includeDraftsWarning")}
          </span>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-4 border-t border-border/50 pt-2 text-muted-foreground">
        <span className="font-medium text-foreground">
          {t("novel.exportCenter.txtOptionsLabel")}
        </span>
        <div className="flex items-center gap-1.5">
          <input
            id="export-txt-indent"
            data-testid="export-txt-indent"
            type="checkbox"
            checked={firstLineIndent}
            onChange={(e) => onFirstLineIndentChange(e.target.checked)}
            className="rounded border-border"
          />
          <Label htmlFor="export-txt-indent" className="inline-flex min-h-6 cursor-pointer items-center text-xs font-normal text-muted-foreground">
            {t("novel.exportCenter.txtFirstLineIndent")}
          </Label>
        </div>
        <div className="flex items-center gap-1.5">
          <input
            id="export-txt-bom"
            data-testid="export-txt-bom"
            type="checkbox"
            checked={includeBom}
            onChange={(e) => onIncludeBomChange(e.target.checked)}
            className="rounded border-border"
          />
          <Label htmlFor="export-txt-bom" className="inline-flex min-h-6 cursor-pointer items-center text-xs font-normal text-muted-foreground">
            {t("novel.exportCenter.txtIncludeBom")}
          </Label>
        </div>
      </div>
    </>
  )
}

function ExportActionsSection(props: {
  projectPath: string
  folderName: string
  baseName: string
  pendingOverwrite: ManuscriptExportFormat | null
  canExport: boolean
  exporting: ManuscriptExportFormat | null
  canPlatformBundle: boolean
  onExport: (format: ManuscriptExportFormat, confirmed?: boolean) => void
  onCancelOverwrite: () => void
  onOpenPlatformBundle: () => void
  t: TFunction
}) {
  const {
    projectPath, folderName, baseName, pendingOverwrite,
    canExport, exporting, canPlatformBundle, onExport, onCancelOverwrite, onOpenPlatformBundle, t,
  } = props
  return (
    <>
      <p className="text-xs text-muted-foreground" data-testid="export-target-path">
        {t("novel.exportCenter.targetPathHint", {
          docxPath: manuscriptExportPath(projectPath, folderName, baseName, "DOCX"),
          epubPath: manuscriptExportPath(projectPath, folderName, baseName, "EPUB"),
        })}
      </p>
      {pendingOverwrite !== null ? (
        <div data-testid="export-overwrite-confirm" className="flex flex-wrap items-center gap-2 rounded-md border border-border px-3 py-2">
          <p className="text-xs text-foreground">
            {t("components.novelC.exportCenterView.overwriteWarning", {
              path: manuscriptExportPath(projectPath, folderName, baseName, pendingOverwrite),
            })}
          </p>
          <button
            type="button"
            data-testid="export-overwrite-confirm-button"
            className="rounded border border-border px-2 py-1 text-xs"
            onClick={() => onExport(pendingOverwrite, true)}
          >
            {t("novel.exportCenter.confirmOverwrite")}
          </button>
          <button
            type="button"
            className="rounded border border-border px-2 py-1 text-xs"
            onClick={onCancelOverwrite}
          >
            {t("common.cancel")}
          </button>
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {EXPORT_FORMAT_BUTTONS.map((btn) => (
          <button
            key={btn.format}
            type="button"
            data-testid={btn.testId}
            disabled={!canExport}
            onClick={() => onExport(btn.format)}
            className="rounded border border-border px-3 py-1.5 text-xs hover:bg-accent disabled:opacity-50"
          >
            {exporting === btn.format
              ? t(btn.exportingKey)
              : t(btn.labelKey)}
          </button>
        ))}
        <button
          type="button"
          data-testid="export-platform-bundle-button"
          disabled={!canPlatformBundle}
          onClick={onOpenPlatformBundle}
          className="inline-flex items-center gap-1.5 rounded border border-primary/40 bg-primary/5 px-3 py-1.5 text-xs font-medium text-primary hover:bg-primary/10 disabled:opacity-50"
        >
          <Package className="h-3.5 w-3.5" aria-hidden="true" />
          {t("novel.exportCenter.platformBundleButton")}
        </button>
      </div>
    </>
  )
}

function ExportSinglePdfCard({
  snapshot,
  selectedSingleChapterPath,
  onSelectChapter,
  onOpenSingleChapterPdf,
  t,
}: {
  snapshot: ExportCenterSnapshot
  selectedSingleChapterPath: string
  onSelectChapter: (path: string) => void
  onOpenSingleChapterPdf: () => void
  t: TFunction
}) {
  if (snapshot.finalChapters.length === 0) return null
  return (
    <div
      data-testid="export-single-pdf-card"
      className="flex w-full flex-wrap items-center gap-2 rounded-md border border-border bg-background px-3 py-2 text-xs"
    >
      <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <Label htmlFor="export-single-chapter-select" className="text-xs font-medium text-foreground">
        {t("novel.exportCenter.singleChapterPdfLabel")}
      </Label>
      <select
        id="export-single-chapter-select"
        data-testid="export-single-chapter-select"
        value={selectedSingleChapterPath}
        onChange={(e) => onSelectChapter(e.target.value)}
        className="min-w-[10.5rem] flex-1 rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
      >
        {snapshot.finalChapters.map((ch) => (
          <option key={ch.path} value={ch.path}>
            {t("components.novelC.exportCenterView.singleChapterOption", {
              num: ch.chapterNumber,
              title: ch.title,
            })}
          </option>
        ))}
      </select>
      <button
        type="button"
        data-testid="export-single-pdf-button"
        onClick={onOpenSingleChapterPdf}
        className="rounded border border-border px-2.5 py-1 text-xs hover:bg-accent"
      >
        {t("novel.exportCenter.openSinglePdf")}
      </button>
    </div>
  )
}

function ExportHistorySection({
  records,
  onOpenFolder,
  t,
}: {
  records: readonly ManuscriptExportRecord[]
  onOpenFolder: (path: string) => void
  t: TFunction
}) {
  return (
    <div className="rounded-md border border-border bg-background px-3 py-2">
      <p className="flex items-center gap-1.5 text-sm font-medium text-foreground">
        <History className="h-3.5 w-3.5" aria-hidden="true" />
        {t("novel.exportCenter.historyTitle", {
          count: records.length,
        })}
      </p>
      {records.length === 0 ? (
        <p data-testid="export-history-empty" className="mt-1 text-xs text-muted-foreground">
          {t("novel.exportCenter.historyEmpty")}
        </p>
      ) : (
        <ul data-testid="export-history-list" className="mt-2 grid grid-cols-1 gap-2 @[1680px]/export:grid-cols-2">
          {records.map((record) => (
            <li
              key={record.id}
              data-testid={`export-record-${record.success ? "success" : "failure"}`}
              className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded border border-border/60 bg-muted/20 px-2.5 py-1.5 text-xs text-muted-foreground"
            >
              <span className="rounded bg-muted px-1.5 py-0.5 font-medium text-foreground">{record.format}</span>
              <span className="font-mono text-foreground">{record.path}</span>
              <span>
                {record.success
                  ? t("novel.exportCenter.recordSuccess", {
                      count: record.chapterCount,
                    })
                  : t("novel.exportCenter.recordFailure", {
                      message: record.message,
                    })}
              </span>
              {record.includeDrafts ? (
                <span className="rounded bg-warning/15 px-1.5 py-0.5 text-[0.6875rem] text-warning-foreground">
                  {t("novel.exportCenter.recordIncludedDrafts")}
                </span>
              ) : null}
              {record.success ? (
                <button
                  type="button"
                  data-testid="export-open-folder-button"
                  onClick={() => onOpenFolder(record.path)}
                  className="ml-auto inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 text-[0.6875rem] text-foreground hover:bg-accent"
                >
                  <FolderOpen className="h-3 w-3" aria-hidden="true" />
                  {t("novel.exportCenter.openFolder")}
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function ExportSinglePdfModal({
  projectPath,
  dialog,
  onOpenChange,
  t,
}: {
  projectPath: string
  dialog: SinglePdfDialogState
  onOpenChange: (open: boolean) => void
  t: TFunction
}) {
  return (
    <Dialog open={dialog.open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {t("novel.exportCenter.singlePdfDialogTitle", {
              title: dialog.title,
            })}
          </DialogTitle>
        </DialogHeader>
        <PdfExportDialog
          projectPath={projectPath}
          title={dialog.title}
          paragraphs={dialog.paragraphs}
          chapterPath={dialog.chapterPath}
        />
      </DialogContent>
    </Dialog>
  )
}
