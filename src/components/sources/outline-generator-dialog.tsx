import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from "react"
import type { TFunction } from "i18next"
import { useTranslation } from "react-i18next"
import { Loader2, Sparkles } from "lucide-react"
import i18n from "@/i18n"
import { listDirectory, readFile } from "@/commands/fs"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { isDraftChapterFile } from "@/lib/novel/chapter"
import { addOutlineTaskToSourceList, buildOutlineGenerationPrompt, hasOutlineForRefinement, openGeneratedOutline, OUTLINE_SECTION_GENERATION_CONFIGS, runOutlineGenerationTask, runOutlineRefinementTask, runOutlineIngestTask } from "@/lib/novel/director"
import type { OutlineRefinementWriteMode, OutlineSectionGenerationKey } from "@/lib/novel/director"
import { useOutlineGenerationStore, type OutlineGenerationState, type OutlineGenerationTask } from "@/stores/outline-generation-store"
import { useWikiStore } from "@/stores/wiki-store"
import type { WikiProject } from "@/types/wiki"
import { formatOperationError } from "@/lib/format-operation-error"
import { isOutlinePath } from "@/components/layout/preview-panel-helpers"
import { logger, toErrorMessage } from "@/lib/utils"

const GENRE_KEYS = [
  "mystery",
  "xianxia",
  "romance",
  "military",
  "scifi",
  "fantasy",
  "historical",
  "urban",
  "general",
] as const

const SCALE_KEYS = ["short", "medium", "long", "epic"] as const

export type OutlineGeneratorMode = "outline" | "refine"

interface OutlineFileEntry {
  path: string
  title: string
}

async function loadOutlineFileList(projectPath: string): Promise<OutlineFileEntry[]> {
  const entries: OutlineFileEntry[] = []
  try {
    const tree = await listDirectory(`${projectPath}/wiki/outlines`)
    const flattenFiles = (nodes: typeof tree): typeof tree => {
      const files: typeof tree = []
      for (const node of nodes) {
        if (node.is_dir && node.children) files.push(...flattenFiles(node.children))
        else if (!node.is_dir && node.name.endsWith(".md")) files.push(node)
      }
      return files
    }
    for (const file of flattenFiles(tree)) {
      const title = file.name.replace(/\.md$/, "").replace(/-/g, " ")
      entries.push({ path: file.path, title })
    }
  } catch (err) { logger.warn("OutlineGeneratorDialog", "loadOutlineFileList failed", { error: toErrorMessage(err) }) }
  return entries
}

async function loadChapterList(projectPath: string): Promise<OutlineFileEntry[]> {
  const entries: OutlineFileEntry[] = []
  try {
    const tree = await listDirectory(`${projectPath}/wiki/chapters`)
    const flattenFiles = (nodes: typeof tree): typeof tree => {
      const files: typeof tree = []
      for (const node of nodes) {
        if (node.is_dir && node.children) files.push(...flattenFiles(node.children))
        else if (!node.is_dir && node.name.endsWith(".md") && !isDraftChapterFile(node.name)) files.push(node)
      }
      return files
    }
    const allFiles = flattenFiles(tree)
    allFiles.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"))
    const last10 = allFiles.slice(-10)
    for (const file of last10) {
      const title = file.name.replace(/\.md$/, "").replace(/-/g, " ")
      entries.push({ path: file.path, title })
    }
  } catch (err) { logger.warn("OutlineGeneratorDialog", "loadChapterList failed", { error: toErrorMessage(err) }) }
  return entries
}

async function readSelectedEntriesAppendix(
  entries: OutlineFileEntry[],
  selectedPaths: Set<string>,
): Promise<string> {
  const selectedEntries = entries.filter((f) => selectedPaths.has(f.path))
  const contents = await Promise.all(
    selectedEntries.map(async (f) => {
      try {
        const content = await readFile(f.path)
        return `## ${f.title}\n${content}`
      } catch (err) {
        logger.warn("OutlineGeneratorDialog", "read selected appendix file failed", { path: f.path, error: toErrorMessage(err) }); return `## ${f.title}\n${i18n.t("components.sources.outlineGeneratorDialog.readFailed")}`
      }
    }),
  )
  return contents.join("\n\n")
}

async function buildEffectiveRefineRequest(params: {
  refineRequest: string
  outlineFiles: OutlineFileEntry[]
  selectedOutlineFiles: Set<string>
  chapterFiles: OutlineFileEntry[]
  selectedChapterFiles: Set<string>
}): Promise<string> {
  let effectiveRequest = params.refineRequest.trim()
  if (params.selectedOutlineFiles.size > 0) {
    const selectedContent = await readSelectedEntriesAppendix(params.outlineFiles, params.selectedOutlineFiles)
    effectiveRequest = effectiveRequest
      ? i18n.t("components.sources.outlineGeneratorDialog.selectedOutlinesAppendix", { request: effectiveRequest, content: selectedContent })
      : i18n.t("components.sources.outlineGeneratorDialog.refineSelectedOutlinesPrompt", { content: selectedContent })
  }
  if (params.selectedChapterFiles.size > 0) {
    const selectedContent = await readSelectedEntriesAppendix(params.chapterFiles, params.selectedChapterFiles)
    effectiveRequest = effectiveRequest
      ? i18n.t("components.sources.outlineGeneratorDialog.selectedChaptersAppendix", { request: effectiveRequest, content: selectedContent })
      : i18n.t("components.sources.outlineGeneratorDialog.refineSelectedChaptersPrompt", { content: selectedContent })
  }
  return effectiveRequest
}

function useOutlineRefineAvailability(
  open: boolean,
  mode: OutlineGeneratorMode,
  project: WikiProject | null,
  dataVersion: number,
) {
  const [checkingOutline, setCheckingOutline] = useState(false)
  const [canRefine, setCanRefine] = useState(false)

  useEffect(() => {
    if (!open || mode !== "refine" || !project) {
      setCheckingOutline(false)
      if (!project) {
        setCanRefine(false)
      }
      return
    }

    let cancelled = false
    setCheckingOutline(true)

    void hasOutlineForRefinement(project.path)
      .then((value) => {
        if (cancelled) return
        setCanRefine(value)
      })
      .catch((err) => {
        logger.warn("OutlineGeneratorDialog", "hasOutlineForRefinement check failed", { error: toErrorMessage(err) }); if (cancelled) return
        setCanRefine(false)
      })
      .finally(() => {
        if (!cancelled) {
          setCheckingOutline(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [dataVersion, mode, open, project])

  return { checkingOutline, canRefine }
}

function useOutlineRefineFileLists(
  open: boolean,
  mode: OutlineGeneratorMode,
  project: WikiProject | null,
) {
  const [outlineFiles, setOutlineFiles] = useState<OutlineFileEntry[]>([])
  const [selectedOutlineFiles, setSelectedOutlineFiles] = useState<Set<string>>(new Set())
  const [chapterFiles, setChapterFiles] = useState<OutlineFileEntry[]>([])
  const [selectedChapterFiles, setSelectedChapterFiles] = useState<Set<string>>(new Set())

  useEffect(() => {
    if (!open || mode !== "refine" || !project) {
      setOutlineFiles([])
      setSelectedOutlineFiles(new Set())
      setChapterFiles([])
      setSelectedChapterFiles(new Set())
      return
    }

    let cancelled = false
    void loadOutlineFileList(project.path).then((entries) => {
      if (cancelled) return
      setOutlineFiles(entries)
    })
    void loadChapterList(project.path).then((entries) => {
      if (cancelled) return
      setChapterFiles(entries)
    })

    return () => { cancelled = true }
  }, [open, mode, project])

  return {
    outlineFiles,
    selectedOutlineFiles,
    setSelectedOutlineFiles,
    chapterFiles,
    selectedChapterFiles,
    setSelectedChapterFiles,
  }
}

interface OutlineActionsParams {
  project: WikiProject | null
  llmConfig: ReturnType<typeof useWikiStore.getState>["llmConfig"]
  selectedFile: string | null
  genre: string
  scale: string
  premise: string
  multiAgent: boolean
  generating: boolean
  taskGenerating: boolean
  ingesting: boolean
  addingToList: boolean
  checkingOutline: boolean
  canRefine: boolean
  latestTask: OutlineGenerationTask | null
  tasks: OutlineGenerationTask[]
  refineRequest: string
  refineWriteMode: OutlineRefinementWriteMode
  selectedSectionKey: OutlineSectionGenerationKey | null
  outlineFiles: OutlineFileEntry[]
  selectedOutlineFiles: Set<string>
  chapterFiles: OutlineFileEntry[]
  selectedChapterFiles: Set<string>
  createTask: OutlineGenerationState["createTask"]
  updateTask: OutlineGenerationState["updateTask"]
  setGenerating: Dispatch<SetStateAction<boolean>>
  setError: Dispatch<SetStateAction<string | null>>
  setIngesting: Dispatch<SetStateAction<boolean>>
  setAddingToList: Dispatch<SetStateAction<boolean>>
  setIngestResult: Dispatch<SetStateAction<string | null>>
  setRefineResult: Dispatch<SetStateAction<string | null>>
  onOpenChange: (open: boolean) => void
  t: TFunction
}

async function executeOutlineGeneration(params: OutlineActionsParams) {
  const {
    project, llmConfig, genre, scale, premise, multiAgent, generating, taskGenerating,
    tasks, createTask, updateTask, setGenerating, setError, setIngestResult, t,
  } = params
  if (!project || generating || taskGenerating) return
  setGenerating(true)
  setError(null)
  try {
    const genreLabel = t(`novel.outlineGenerator.genres.${genre}`)
    const scaleLabel = t(`novel.outlineGenerator.scales.${scale}`)
    const prompt = await buildOutlineGenerationPrompt(project.path, genreLabel, scaleLabel, premise)
    const taskId = createTask({ projectPath: project.path, genre, scale, premise, prompt })
    // 55 号设计 W1-1 (54⑧ 收尾): 生成大纲时顺手固化题材到 NovelConfig (运行时单真源)。
    // "general" → undefined (通用基线); 未选 (genre 保持默认 "general") 不覆盖用户已设值。
    if (genre !== "general") {
      const { useWikiStore } = await import("@/stores/wiki-store")
      const { saveNovelConfig } = await import("@/lib/project-store")
      const store = useWikiStore.getState()
      const next = { ...store.novelConfig, genre }
      store.setNovelConfig({ genre })
      await saveNovelConfig(next, project.id, project.path)
    }
    updateTask(taskId, {
      status: "generating",
      message: t("novel.outlineGenerator.generationMayTakeLong"),
      error: null,
    })
    setIngestResult(null)
    void runOutlineGenerationTask(taskId, llmConfig, { multiAgent })
  } catch (err) {
    const message = toErrorMessage(err)
    setError(message)
    /* v8 ignore next -- UI guard: lookup failed outline task only when project is open */
    if (project) {
      const failedTask = tasks
        .filter((task: OutlineGenerationTask) => task.projectPath === project.path)
        .sort((a: OutlineGenerationTask, b: OutlineGenerationTask) => b.updatedAt - a.updatedAt)[0]
      if (failedTask) {
        updateTask(failedTask.id, { status: "error", error: message, message })
      }
    }
  } finally {
    setGenerating(false)
  }
}

async function executeRefineGeneration(params: OutlineActionsParams) {
  const {
    project, llmConfig, selectedFile, taskGenerating, checkingOutline, canRefine,
    refineRequest, refineWriteMode, selectedSectionKey,
    outlineFiles, selectedOutlineFiles, chapterFiles, selectedChapterFiles,
    createTask, updateTask, setError, setRefineResult, t,
  } = params
  if (!project || taskGenerating || checkingOutline || !canRefine) return
  setError(null)
  setRefineResult(null)
  try {
    const effectiveRequest = await buildEffectiveRefineRequest({
      refineRequest, outlineFiles, selectedOutlineFiles, chapterFiles, selectedChapterFiles,
    })
    const currentSection = selectedSectionKey
      ? OUTLINE_SECTION_GENERATION_CONFIGS.find((config) => config.key === selectedSectionKey)!
      : null
    const taskId = createTask({
      projectPath: project.path,
      kind: "refine",
      userRequest: effectiveRequest,
      selectedSectionKey,
      displayTitle: currentSection?.title ?? t("novel.outlineGenerator.refineTitle"),
      writeMode: refineWriteMode,
      targetPath: refineWriteMode === "appendCurrent" ? selectedFile : null,
    })
    updateTask(taskId, {
      status: "generating",
      message: currentSection
        ? t("novel.outlineGenerator.sectionGenerating", { title: currentSection.title })
        : t("novel.outlineGenerator.refining"),
      error: null,
    })
    void runOutlineRefinementTask(taskId, llmConfig)
  } catch (err) {
    setError(formatOperationError(t, err))
  }
}

function useOutlineDialogActions(params: OutlineActionsParams) {
  const {
    project, ingesting, addingToList, latestTask,
    updateTask, setError, setIngesting, setAddingToList,
    setIngestResult, onOpenChange, t,
  } = params

  async function handleOpenOutline() {
    await openGeneratedOutline(latestTask!.id)
    onOpenChange(false)
  }

  async function handleIngestOutline() {
    if (!project || !latestTask?.id || ingesting) return
    setIngesting(true)
    setIngestResult(null)
    try {
      await runOutlineIngestTask(latestTask.id)
      const refreshed = useOutlineGenerationStore.getState().tasks.find((task) => task.id === latestTask.id)
      setIngestResult(refreshed?.message ?? t("novel.outlineGenerator.ingestFailed"))
    } catch (err) {
      const message = toErrorMessage(err)
      setIngestResult(message)
      updateTask(latestTask.id, { status: "error", error: message, message })
    } finally {
      setIngesting(false)
    }
  }

  async function handleAddToOutlineList() {
    if (!latestTask?.id || addingToList) return
    setAddingToList(true)
    try {
      const addedPath = await addOutlineTaskToSourceList(latestTask.id)
      if (addedPath) setIngestResult(t("novel.outlineGenerator.addedToOutlineList"))
    } catch (err) {
      setError(toErrorMessage(err))
    } finally {
      setAddingToList(false)
    }
  }

  return {
    handleGenerate: () => executeOutlineGeneration(params),
    handleOpenOutline,
    handleIngestOutline,
    handleAddToOutlineList,
    handleRefineGenerate: () => executeRefineGeneration(params),
  }
}

function useOutlineTaskSyncEffects(params: {
  open: boolean
  mode: OutlineGeneratorMode
  latestTask: OutlineGenerationTask | null
  setError: Dispatch<SetStateAction<string | null>>
  setSelectedSectionKey: Dispatch<SetStateAction<OutlineSectionGenerationKey | null>>
  setIngestResult: Dispatch<SetStateAction<string | null>>
  setRefineResult: Dispatch<SetStateAction<string | null>>
}) {
  const { open, mode, latestTask, setError, setSelectedSectionKey, setIngestResult, setRefineResult } = params
  useEffect(() => {
    if (!latestTask) return
    if (latestTask.status === "error" && latestTask.error) setError(latestTask.error)
    if (latestTask.status === "done" || latestTask.status === "ingesting") setIngestResult(latestTask.message)
    if (mode === "refine" && latestTask.status === "generated") setRefineResult(latestTask.message)
  }, [latestTask, mode, setError, setIngestResult, setRefineResult])

  useEffect(() => {
    if (!open) return
    setError(null)
    setSelectedSectionKey(null)
    if (mode === "outline") {
      setRefineResult(null)
      return
    }
    setIngestResult(null)
  }, [mode, open, setError, setIngestResult, setRefineResult, setSelectedSectionKey])
}

interface OutlineGeneratorDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  mode: OutlineGeneratorMode
}

export function OutlineGeneratorDialog({
  open,
  onOpenChange,
  mode,
}: OutlineGeneratorDialogProps) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const selectedFile = useWikiStore((s) => s.selectedFile)
  const createTask = useOutlineGenerationStore((s: OutlineGenerationState) => s.createTask)
  const updateTask = useOutlineGenerationStore((s: OutlineGenerationState) => s.updateTask)
  const tasks = useOutlineGenerationStore((s: OutlineGenerationState) => s.tasks)

  const [genre, setGenre] = useState<string>("general")
  const [scale, setScale] = useState<string>("medium")
  const [premise, setPremise] = useState("")
  const [multiAgent, setMultiAgent] = useState(false)
  const [generating, setGenerating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [ingesting, setIngesting] = useState(false)
  const [addingToList, setAddingToList] = useState(false)
  const [ingestResult, setIngestResult] = useState<string | null>(null)
  const [refineRequest, setRefineRequest] = useState("")
  const [refineWriteMode, setRefineWriteMode] = useState<OutlineRefinementWriteMode>("newFileAndAddToList")
  const [selectedSectionKey, setSelectedSectionKey] = useState<OutlineSectionGenerationKey | null>(null)
  const [refineResult, setRefineResult] = useState<string | null>(null)

  const { checkingOutline, canRefine } = useOutlineRefineAvailability(open, mode, project, dataVersion)
  const fileLists = useOutlineRefineFileLists(open, mode, project)
  const taskKind = mode === "refine" ? "refine" : "outline"
  const selectedSectionConfig = useMemo(
    () => OUTLINE_SECTION_GENERATION_CONFIGS.find((config) => config.key === selectedSectionKey) ?? null,
    [selectedSectionKey],
  )
  const latestTask = useMemo(() => {
    if (!project) return null
    return tasks
      .filter((task: OutlineGenerationTask) => task.projectPath === project.path && task.kind === taskKind)
      .sort((a: OutlineGenerationTask, b: OutlineGenerationTask) => b.updatedAt - a.updatedAt)[0] ?? null
  }, [project, taskKind, tasks])

  const taskGenerating = latestTask?.status === "generating"
  const hasGeneratedOutline = Boolean(latestTask?.outlinePath)
  const activeSectionTitle = mode === "refine" ? latestTask?.displayTitle ?? selectedSectionConfig?.title ?? null : null
  const canAppendToCurrentOutline = Boolean(
    selectedFile &&
    selectedFile.replace(/\\/g, "/").endsWith(".md") &&
    isOutlinePath(selectedFile),
  )

  useOutlineTaskSyncEffects({
    open, mode, latestTask, setError, setSelectedSectionKey, setIngestResult, setRefineResult,
  })

  const actions = useOutlineDialogActions({
    project, llmConfig, selectedFile, genre, scale, premise, multiAgent,
    generating, taskGenerating, ingesting, addingToList, checkingOutline, canRefine,
    latestTask, tasks, refineRequest, refineWriteMode, selectedSectionKey,
    ...fileLists, createTask, updateTask, setGenerating, setError, setIngesting,
    setAddingToList, setIngestResult, setRefineResult, onOpenChange, t,
  })

  const dialogTitle = mode === "outline" ? t("novel.outlineGenerator.title") : t("novel.outlineGenerator.refineTitle")
  const dialogDescription = mode === "outline" ? t("novel.outlineGenerator.premisePlaceholder") : t("novel.outlineGenerator.refineDescription")

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{dialogTitle}</DialogTitle>
          <DialogDescription>{dialogDescription}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4">
          {mode === "outline" ? (
            <OutlineCreateSection
              genre={genre} scale={scale} premise={premise} multiAgent={multiAgent}
              generating={generating} taskGenerating={taskGenerating} ingesting={ingesting}
              addingToList={addingToList} ingestResult={ingestResult}
              hasGeneratedOutline={hasGeneratedOutline} latestTask={latestTask}
              setGenre={setGenre} setScale={setScale} setPremise={setPremise}
              setMultiAgent={setMultiAgent} onAddToOutlineList={actions.handleAddToOutlineList}
              onOpenOutline={actions.handleOpenOutline} onIngestOutline={actions.handleIngestOutline}
              t={t}
            />
          ) : (
            <OutlineRefineSection
              checkingOutline={checkingOutline} taskGenerating={taskGenerating} canRefine={canRefine}
              activeSectionTitle={activeSectionTitle} latestTask={latestTask}
              refineWriteMode={refineWriteMode} setRefineWriteMode={setRefineWriteMode}
              canAppendToCurrentOutline={canAppendToCurrentOutline}
              selectedSectionKey={selectedSectionKey} setSelectedSectionKey={setSelectedSectionKey}
              selectedSectionConfig={selectedSectionConfig}
              fileLists={fileLists} refineResult={refineResult}
              refineRequest={refineRequest} setRefineRequest={setRefineRequest}
              onOpenOutline={actions.handleOpenOutline} t={t}
            />
          )}
          {error && (
            <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {mode === "outline" ? `${t("novel.outlineGenerator.error")}：${error}` : error}
            </div>
          )}
        </div>
        <OutlineDialogFooter
          mode={mode} taskGenerating={taskGenerating} ingesting={ingesting}
          hasGeneratedOutline={hasGeneratedOutline} generating={generating}
          premise={premise} checkingOutline={checkingOutline} canRefine={canRefine}
          activeSectionTitle={activeSectionTitle} selectedSectionKey={selectedSectionKey}
          onClose={() => onOpenChange(false)} onIngestOutline={actions.handleIngestOutline}
          onGenerate={actions.handleGenerate} onRefineGenerate={actions.handleRefineGenerate}
          t={t}
        />
      </DialogContent>
    </Dialog>
  )
}

function OutlineCreateSection(props: {
  genre: string
  scale: string
  premise: string
  multiAgent: boolean
  generating: boolean
  taskGenerating: boolean
  ingesting: boolean
  addingToList: boolean
  ingestResult: string | null
  hasGeneratedOutline: boolean
  latestTask: OutlineGenerationTask | null
  setGenre: (value: string) => void
  setScale: (value: string) => void
  setPremise: (value: string) => void
  setMultiAgent: (value: boolean) => void
  onAddToOutlineList: () => void
  onOpenOutline: () => void
  onIngestOutline: () => void
  t: TFunction
}) {
  const {
    genre, scale, premise, multiAgent, generating, taskGenerating, ingesting,
    addingToList, ingestResult, hasGeneratedOutline, latestTask,
    setGenre, setScale, setPremise, setMultiAgent,
    onAddToOutlineList, onOpenOutline, onIngestOutline, t,
  } = props
  return (
    <>
      <div className="flex flex-col gap-1.5">
        <Label>{t("novel.outlineGenerator.genre")}</Label>
        <select
          value={genre}
          onChange={(e) => setGenre(e.target.value)}
          disabled={generating || taskGenerating}
          className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
        >
          {GENRE_KEYS.map((key) => (
            <option key={key} value={key}>{t(`novel.outlineGenerator.genres.${key}`)}</option>
          ))}
        </select>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label>{t("novel.outlineGenerator.scale")}</Label>
        <select
          value={scale}
          onChange={(e) => setScale(e.target.value)}
          disabled={generating || taskGenerating}
          className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
        >
          {SCALE_KEYS.map((key) => (
            <option key={key} value={key}>{t(`novel.outlineGenerator.scales.${key}`)}</option>
          ))}
        </select>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label>{t("novel.outlineGenerator.premise")}</Label>
        <textarea
          value={premise}
          onChange={(e) => setPremise(e.target.value)}
          placeholder={t("novel.outlineGenerator.premisePlaceholder")}
          disabled={generating || taskGenerating}
          rows={4}
          className="w-full resize-none rounded-md border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
        />
        <label className="mt-2 flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={multiAgent}
            onChange={(e) => setMultiAgent(e.target.checked)}
            disabled={generating || taskGenerating}
            className="h-3.5 w-3.5 accent-primary"
          />
          <span>{t("novel.outlineGenerator.multiAgent")}</span>
          <span className="text-muted-foreground">（{t("novel.outlineGenerator.multiAgentHint")}）</span>
        </label>
      </div>
      {taskGenerating && (
        <div className="rounded-md border border-primary/20 bg-primary/5 px-3 py-2 text-xs text-primary">
          <div className="font-medium">{t("novel.outlineGenerator.generatingTitle")}</div>
          <div className="mt-1">{t("novel.outlineGenerator.generationMayTakeLong")}</div>
        </div>
      )}
      {/* ingest 横幅与下方任务正文同文且正文可见时只保留一处，避免重复朗读/断言歧义；正文不可见时横幅仍是唯一出口。 */}
      {ingestResult && !(hasGeneratedOutline && ingestResult === latestTask?.message) && (
        <div className="rounded-md border border-success/40 bg-success/12 px-3 py-2 text-xs text-success-foreground">
          {ingestResult}
        </div>
      )}
      {hasGeneratedOutline && (
        <div className="relative rounded-md border border-primary/20 bg-primary/5 px-3 py-2 text-xs text-primary">
          <div className="flex items-start justify-between gap-2">
            <div>{t("novel.outlineGenerator.ready")}</div>
            <Button type="button" size="sm" variant="outline" onClick={onAddToOutlineList} disabled={addingToList} className="shrink-0">
              {addingToList ? t("novel.outlineGenerator.addingToOutlineList") : t("novel.outlineGenerator.addToOutlineList")}
            </Button>
          </div>
          {latestTask?.message ? (
            <div className="mt-2 whitespace-pre-wrap text-foreground">{latestTask.message}</div>
          ) : null}
          <div className="mt-2 flex gap-2">
            <Button type="button" size="sm" variant="outline" onClick={onOpenOutline}>
              {t("novel.outlineGenerator.openOutline")}
            </Button>
            <Button type="button" size="sm" onClick={onIngestOutline} disabled={ingesting}>
              {ingesting ? t("novel.outlineGenerator.ingesting") : t("novel.outlineGenerator.ingest")}
            </Button>
          </div>
        </div>
      )}
    </>
  )
}

function OutlineRefineResourceList(props: {
  label: string
  entries: OutlineFileEntry[]
  selected: Set<string>
  onSelectChange: Dispatch<SetStateAction<Set<string>>>
  disabled: boolean
}) {
  const { t } = useTranslation()
  const { label, entries, selected, onSelectChange, disabled } = props
  if (entries.length === 0) return null
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between">
        <Label className="text-xs">{label}</Label>
        <div className="flex gap-1">
          <button
            type="button"
            className="text-xs text-primary hover:underline"
            onClick={() => onSelectChange(new Set(entries.map((f) => f.path)))}
          >
            {t("components.sources.outlineGeneratorDialog.selectAll")}
          </button>
          <button
            type="button"
            className="text-xs text-muted-foreground hover:underline"
            onClick={() => onSelectChange(new Set())}
          >
            {t("common.clear")}
          </button>
        </div>
      </div>
      <div className="max-h-24 overflow-y-auto rounded-md border p-1.5 text-xs space-y-0.5">
        {entries.map((file) => (
          <label key={file.path} className="flex items-center gap-1.5 cursor-pointer py-0.5 hover:bg-muted/50 rounded px-1">
            <input
              type="checkbox"
              checked={selected.has(file.path)}
              onChange={(e) => {
                onSelectChange((prev) => {
                  const next = new Set(prev)
                  if (e.target.checked) next.add(file.path)
                  else next.delete(file.path)
                  return next
                })
              }}
              disabled={disabled}
              className="h-3 w-3 rounded border-input"
            />
            <span className="truncate">{file.title}</span>
          </label>
        ))}
      </div>
      {selected.size > 0 && (
        <div className="text-xs text-muted-foreground">
          {t("components.sources.outlineGeneratorDialog.selectedCount", { selected: selected.size, total: entries.length })}
        </div>
      )}
    </div>
  )
}

function OutlineRefineStatusAlerts({
  checkingOutline,
  taskGenerating,
  canRefine,
  activeSectionTitle,
  latestTask,
  onOpenOutline,
  t,
}: {
  checkingOutline: boolean
  taskGenerating: boolean
  canRefine: boolean
  activeSectionTitle: string | null
  latestTask: OutlineGenerationTask | null
  onOpenOutline: () => void
  t: TFunction
}) {
  return (
    <>
      {checkingOutline && (
        <div className="rounded-md border border-primary/20 bg-primary/5 px-3 py-2 text-xs text-primary">
          {t("novel.outlineGenerator.refineCheckingOutline")}
        </div>
      )}
      {taskGenerating && (
        <div className="rounded-md border border-primary/20 bg-primary/5 px-3 py-2 text-xs text-primary">
          <div className="font-medium">
            {activeSectionTitle && activeSectionTitle !== t("novel.outlineGenerator.refineTitle")
              ? t("novel.outlineGenerator.sectionGenerating", { title: activeSectionTitle })
              : t("novel.outlineGenerator.refining")}
          </div>
          <div className="mt-1">{t("novel.outlineGenerator.generationMayTakeLong")}</div>
        </div>
      )}
      {latestTask?.status === "generated" && latestTask.outlinePath ? (
        <div className="rounded-md border border-primary/20 bg-primary/5 px-3 py-2 text-xs text-primary">
          <div className="whitespace-pre-wrap">{latestTask.message}</div>
          <div className="mt-2 flex gap-2">
            <Button type="button" size="sm" variant="outline" onClick={onOpenOutline}>
              {t("novel.outlineGenerator.openOutline")}
            </Button>
          </div>
        </div>
      ) : null}
      {!checkingOutline && !canRefine && (
        <div className="rounded-md border border-warning/45 bg-warning/15 px-3 py-2 text-xs text-warning-foreground">
          <div className="font-medium">{t("novel.outlineGenerator.refineMissingOutline")}</div>
          <div className="mt-1">{t("novel.outlineGenerator.refineMissingOutlineHint")}</div>
        </div>
      )}
    </>
  )
}

function OutlineRefineSection(props: {
  checkingOutline: boolean
  taskGenerating: boolean
  canRefine: boolean
  activeSectionTitle: string | null
  latestTask: OutlineGenerationTask | null
  refineWriteMode: OutlineRefinementWriteMode
  setRefineWriteMode: (mode: OutlineRefinementWriteMode) => void
  canAppendToCurrentOutline: boolean
  selectedSectionKey: OutlineSectionGenerationKey | null
  setSelectedSectionKey: Dispatch<SetStateAction<OutlineSectionGenerationKey | null>>
  selectedSectionConfig: (typeof OUTLINE_SECTION_GENERATION_CONFIGS)[number] | null
  fileLists: ReturnType<typeof useOutlineRefineFileLists>
  refineResult: string | null
  refineRequest: string
  setRefineRequest: (value: string) => void
  onOpenOutline: () => void
  t: TFunction
}) {
  const {
    checkingOutline, taskGenerating, canRefine, activeSectionTitle, latestTask,
    refineWriteMode, setRefineWriteMode, canAppendToCurrentOutline,
    selectedSectionKey, setSelectedSectionKey, selectedSectionConfig,
    fileLists, refineResult, refineRequest, setRefineRequest, onOpenOutline, t,
  } = props
  return (
    <div className="flex gap-4">
      {/* Left column: settings */}
      <div className="w-[42%] shrink-0 flex flex-col gap-2.5">
        <OutlineRefineStatusAlerts
          checkingOutline={checkingOutline}
          taskGenerating={taskGenerating}
          canRefine={canRefine}
          activeSectionTitle={activeSectionTitle}
          latestTask={latestTask}
          onOpenOutline={onOpenOutline}
          t={t}
        />
        <OutlineRefineWriteModeBox
          refineWriteMode={refineWriteMode}
          setRefineWriteMode={setRefineWriteMode}
          canAppendToCurrentOutline={canAppendToCurrentOutline}
          taskGenerating={taskGenerating}
          t={t}
        />
        <div className="grid grid-cols-2 gap-1.5">
          {OUTLINE_SECTION_GENERATION_CONFIGS.map((config) => (
            <Button
              key={config.key}
              type="button"
              size="sm"
              variant={selectedSectionKey === config.key ? "default" : "outline"}
              onClick={() => setSelectedSectionKey((current) => current === config.key ? null : config.key)}
              disabled={taskGenerating || checkingOutline || !canRefine}
              className="text-xs h-7"
            >
              {config.title}
            </Button>
          ))}
        </div>
        {selectedSectionConfig ? (
          <div className="rounded-md border border-primary/20 bg-primary/5 px-2 py-1.5 text-xs text-primary">
            {t("novel.outlineGenerator.sectionGeneratingHint", { title: selectedSectionConfig.title })}
          </div>
        ) : null}
        <OutlineRefineResourceList
          label={t("novel.outlineGenerator.selectedOutline")}
          entries={fileLists.outlineFiles}
          selected={fileLists.selectedOutlineFiles}
          onSelectChange={fileLists.setSelectedOutlineFiles}
          disabled={taskGenerating}
        />
        <OutlineRefineResourceList
          label={t("novel.outlineGenerator.selectedChapters")}
          entries={fileLists.chapterFiles}
          selected={fileLists.selectedChapterFiles}
          onSelectChange={fileLists.setSelectedChapterFiles}
          disabled={taskGenerating}
        />
        {refineResult && (
          <div className="whitespace-pre-wrap rounded-md border border-success/40 bg-success/12 px-3 py-2 text-xs text-success-foreground">
            {refineResult}
          </div>
        )}
      </div>
      {/* Right column: input */}
      <div className="flex-1 flex flex-col gap-2.5 min-w-0">
        <Label className="text-sm">{t("novel.outlineGenerator.refineRequestLabel")}</Label>
        <textarea
          value={refineRequest}
          onChange={(e) => setRefineRequest(e.target.value)}
          placeholder={t("novel.outlineGenerator.refineRequestPlaceholder")}
          disabled={taskGenerating}
          rows={12}
          className="w-full flex-1 resize-none rounded-md border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring min-h-[200px]"
        />
      </div>
    </div>
  )
}

function OutlineRefineWriteModeBox(props: {
  refineWriteMode: OutlineRefinementWriteMode
  setRefineWriteMode: (mode: OutlineRefinementWriteMode) => void
  canAppendToCurrentOutline: boolean
  taskGenerating: boolean
  t: TFunction
}) {
  const { refineWriteMode, setRefineWriteMode, canAppendToCurrentOutline, taskGenerating, t } = props
  return (
    <div className="rounded-md border border-border/70 p-2 text-xs">
      <div className="mb-2 font-medium text-foreground">{t("novel.outlineGenerator.refineWriteModeLabel")}</div>
      <label className="flex cursor-pointer items-center gap-2 py-1">
        <input
          type="radio"
          name="refine-write-mode"
          value="newFileAndAddToList"
          checked={refineWriteMode === "newFileAndAddToList"}
          onChange={() => setRefineWriteMode("newFileAndAddToList")}
          disabled={taskGenerating}
        />
        <span>{t("novel.outlineGenerator.refineWriteModeNewFile")}</span>
      </label>
      <label className={`flex items-center gap-2 py-1 ${canAppendToCurrentOutline ? "cursor-pointer" : "cursor-not-allowed opacity-50"}`}>
        <input
          type="radio"
          name="refine-write-mode"
          value="appendCurrent"
          checked={refineWriteMode === "appendCurrent"}
          onChange={() => setRefineWriteMode("appendCurrent")}
          disabled={taskGenerating || !canAppendToCurrentOutline}
        />
        <span>{t("novel.outlineGenerator.refineWriteModeAppendCurrent")}</span>
      </label>
      {!canAppendToCurrentOutline ? (
        <div className="mt-1 text-xs text-muted-foreground">
          {t("novel.outlineGenerator.refineWriteModeAppendHint")}
        </div>
      ) : null}
    </div>
  )
}

function OutlineDialogFooter(props: {
  mode: OutlineGeneratorMode
  taskGenerating: boolean
  ingesting: boolean
  hasGeneratedOutline: boolean
  generating: boolean
  premise: string
  checkingOutline: boolean
  canRefine: boolean
  activeSectionTitle: string | null
  selectedSectionKey: OutlineSectionGenerationKey | null
  onClose: () => void
  onIngestOutline: () => void
  onGenerate: () => void
  onRefineGenerate: () => void
  t: TFunction
}) {
  const {
    mode, taskGenerating, ingesting, hasGeneratedOutline, generating, premise,
    checkingOutline, canRefine, activeSectionTitle, selectedSectionKey,
    onClose, onIngestOutline, onGenerate, onRefineGenerate, t,
  } = props
  return (
    <DialogFooter>
      <Button variant="outline" onClick={onClose} disabled={ingesting}>
        {(mode === "outline" || mode === "refine") && taskGenerating
          ? t("novel.outlineGenerator.hideAndContinue")
          : t("project.cancel")}
      </Button>
      {mode === "outline" ? (
        hasGeneratedOutline ? (
          <Button onClick={onIngestOutline} disabled={ingesting}>
            {ingesting ? (
              <>
                <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                {t("novel.outlineGenerator.ingesting")}
              </>
            ) : (
              <>
                <Sparkles className="mr-1 h-4 w-4" />
                {t("novel.outlineGenerator.ingest")}
              </>
            )}
          </Button>
        ) : (
          <Button onClick={onGenerate} disabled={generating || taskGenerating || !premise.trim()}>
            {generating ? (
              <>
                <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                {t("novel.outlineGenerator.generating")}
              </>
            ) : (
              <>
                <Sparkles className="mr-1 h-4 w-4" />
                {t("novel.outlineGenerator.title")}
              </>
            )}
          </Button>
        )
      ) : (
        <Button onClick={onRefineGenerate} disabled={taskGenerating || checkingOutline || !canRefine}>
          {taskGenerating ? (
            <>
              <Loader2 className="mr-1 h-4 w-4 animate-spin" />
              {activeSectionTitle && activeSectionTitle !== t("novel.outlineGenerator.refineTitle")
                ? t("novel.outlineGenerator.sectionGenerating", { title: activeSectionTitle })
                : t("novel.outlineGenerator.refining")}
            </>
          ) : (
            <>
              <Sparkles className="mr-1 h-4 w-4" />
              {selectedSectionKey
                ? t(`novel.outlineGenerator.sectionButtons.${selectedSectionKey}`)
                : t("novel.outlineGenerator.refineTitle")}
            </>
          )}
        </Button>
      )}
    </DialogFooter>
  )
}
