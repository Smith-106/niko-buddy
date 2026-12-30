import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { FolderOpen, Zap } from "lucide-react"
import { createProject, writeFileAtomic, createDirectory, getExecutableDir, listDirectory } from "@/commands/fs"
import { getTemplate, type WikiTemplate } from "@/lib/templates"
import { TemplatePicker } from "./template-picker"
import type { WikiProject } from "@/types/wiki"
import { normalizePath } from "@/lib/path-utils"
import { useWikiStore, type OutputLanguage } from "@/stores/wiki-store"
import { saveOutputLanguage } from "@/lib/project-store"
import { isTauri, pickDirectory } from "@/lib/platform"
import { formatOperationError } from "@/lib/format-operation-error"
import { buildDefaultNovelDir } from "@/lib/default-paths"
import { assessLlmHealth } from "@/lib/llm-health"
import {
  applyOutOfBoxWritingPresetBestEffort,
  applyWriterDepthProfileBestEffort,
} from "@/lib/novel/skills"
import {
  CreateProjectNovelPresetsSection,
  useCreateProjectOutOfBoxSelections,
} from "./create-project-depth-profile-picker"
import { CreateProjectLlmServiceSection } from "./create-project-llm-service-section"
import {
  WELCOME_WIZARD_TONE_KEY,
  WRITER_GENRE_TONES,
  type WriterGenreTone,
} from "./welcome-wizard"
import { recordOnboardingMilestone } from "@/lib/onboarding-funnel"

const WIZARD_TONE_LABEL_KEYS: Record<WriterGenreTone, string> = {
  fantasy: "welcome.wizard.toneFantasy",
  mystery: "welcome.wizard.toneMystery",
  scifi: "welcome.wizard.toneScifi",
  realistic: "welcome.wizard.toneRealistic",
  general: "welcome.wizard.toneGeneral",
}

function readStoredWizardTone(): WriterGenreTone | null {
  if (typeof localStorage === "undefined") return null
  const raw = localStorage.getItem(WELCOME_WIZARD_TONE_KEY)
  return raw && WRITER_GENRE_TONES.includes(raw as WriterGenreTone)
    ? (raw as WriterGenreTone)
    : null
}

function appendWizardToneToPurpose(
  purpose: string,
  tone: WriterGenreTone | null,
  toneLabel: string | null,
): string {
  if (!tone || !toneLabel) return purpose
  const trimmed = purpose.trimEnd()
  return `${trimmed}\n\n## Genre Tone\n\n- ${toneLabel} (${tone})\n`
}

interface CreateProjectDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: (
    project: WikiProject,
    options?: { landingView?: "antigravityAcp" | "director" | "wiki" },
  ) => void
  onConfigureLlm?: () => void
}

/** J01-T03 (F-003)：空名项目的无冲突暂名生成。
 * 首个空名用本地化「未命名项目 / Untitled Project」；父目录已存在同名则追加序号「… 2/3/…」。
 * 列目录失败（如目录刚创建为空/权限）按无冲突处理，直接返回基础名。 */
async function resolveUntitledName(parentDir: string, baseName: string): Promise<string> {
  const base = baseName.trim() || "Untitled Project"
  let existingNames: Set<string>
  try {
    const nodes = await listDirectory(parentDir)
    existingNames = new Set(nodes.map((n) => n.name))
  } catch {
    existingNames = new Set()
  }
  if (!existingNames.has(base)) return base
  let i = 2
  while (existingNames.has(`${base} ${i}`)) i += 1
  return `${base} ${i}`
}

async function resolveDefaultParentDir(): Promise<string> {
  let defaultPath = buildDefaultNovelDir("")
  try {
    const executableDir = await getExecutableDir()
    defaultPath = buildDefaultNovelDir(executableDir)
  } catch {
    // Keep fallback path.
  }
  return defaultPath
}

const FAST_START_CHAPTER_DIR = "wiki/chapters"
const FAST_START_CHAPTER_REL_PATH = `${FAST_START_CHAPTER_DIR}/chapter-001.md`
const DEFAULT_FAST_START_CHAPTER_HEADING = "# Chapter 1\n\n"

function buildFastStartChapterContent(seedHeadingRaw: string): string {
  const trimmed = seedHeadingRaw.trimStart()
  if (trimmed.startsWith("---\n") || trimmed.startsWith("---\r\n")) {
    return seedHeadingRaw
  }
  const headingLine = trimmed.split(/\r?\n/, 1)[0] ?? ""
  const title = headingLine.replace(/^#+\s*/, "").trim() || "Chapter 1"
  const yamlTitle = /[:#[\]{}&*!|>'"%@`]/.test(title) ? JSON.stringify(title) : title
  const body = trimmed ? (seedHeadingRaw.endsWith("\n") ? seedHeadingRaw : `${seedHeadingRaw}\n`) : DEFAULT_FAST_START_CHAPTER_HEADING
  return [
    "---",
    "type: chapter",
    "chapter_number: 1",
    "chapter_status: draft",
    `title: ${yamlTitle}`,
    "---",
    "",
    body,
  ].join("\n")
}

function resolveDefaultOutputLanguage(language?: string): OutputLanguage {
  return language?.toLowerCase().startsWith("en") ? "English" : "Chinese"
}

async function scaffoldProjectFiles(
  projectPath: string,
  template: WikiTemplate,
  purposeContent: string,
  options?: { fastStart?: boolean; starterChapterContent?: string },
): Promise<string | null> {
  const extraDirs = [...template.extraDirs]
  const seedFiles = [...(template.seedFiles ?? [])]
  let starterChapterPath: string | null = null

  if (options?.fastStart) {
    if (!extraDirs.some((dir) => normalizePath(dir) === FAST_START_CHAPTER_DIR)) {
      extraDirs.push(FAST_START_CHAPTER_DIR)
    }
    const hasStarter = seedFiles.some(
      (seed) => normalizePath(seed.path) === FAST_START_CHAPTER_REL_PATH,
    )
    if (!hasStarter) {
      seedFiles.push({
        path: FAST_START_CHAPTER_REL_PATH,
        content: buildFastStartChapterContent(
          options.starterChapterContent ?? DEFAULT_FAST_START_CHAPTER_HEADING,
        ),
      })
    }
    starterChapterPath = `${projectPath}/${FAST_START_CHAPTER_REL_PATH}`
  }

  // PAT-IM1: 独立路径并行写 —— schema/purpose/extraDirs/seedFiles 路径互异，Promise.all 并发，语义不变。
  await Promise.all([
    writeFileAtomic(`${projectPath}/schema.md`, template.schema),
    writeFileAtomic(`${projectPath}/purpose.md`, purposeContent),
    ...extraDirs.map((dir) => createDirectory(`${projectPath}/${dir}`)),
    ...seedFiles.map((seed) => writeFileAtomic(`${projectPath}/${seed.path}`, seed.content)),
  ])
  return starterChapterPath
}

function CreateProjectFastStartCard({
  creating,
  onFastStart,
}: {
  creating: boolean
  onFastStart: () => void
}) {
  const { t } = useTranslation()
  return (
    <div
      data-testid="create-project-fast-start-card"
      className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2.5"
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <Zap className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
          <span>{t("project.fastStartTitle")}</span>
        </div>
        <p className="mt-0.5 text-[0.6875rem] text-muted-foreground">
          {t("project.fastStartDesc")}
        </p>
      </div>
      <Button
        type="button"
        size="sm"
        disabled={creating}
        data-testid="create-project-fast-start"
        onClick={onFastStart}
        className="shrink-0"
      >
        <Zap className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
        {t("project.fastStartAction")}
      </Button>
    </div>
  )
}

function CreateProjectStepHeader({ currentStep }: { currentStep: number }) {
  const { t } = useTranslation()
  const steps = [
    t("project.stepName"),
    t("project.stepPath"),
    t("project.stepLlm"),
    t("project.stepCreate"),
  ]
  return (
    <DialogHeader className="shrink-0">
      <DialogTitle>{t("project.createTitle")}</DialogTitle>
      {/* J01-T06：步骤进度指示（逻辑分区，非分页） */}
      <div className="flex flex-wrap items-center gap-1 pt-2 text-xs text-muted-foreground" aria-label={t("project.stepProgress")}>
        {steps.map((label, i) => (
          <span
            key={`step-${label.slice(0, 24)}-${i}`}
            className="flex items-center"
            aria-current={i === currentStep ? "step" : undefined}
            data-testid={`create-step-${i}`}
          >
            <span
              className={i <= currentStep
                ? "rounded-full bg-primary px-1.5 py-0.5 text-primary-foreground"
                : "rounded-full bg-muted px-1.5 py-0.5"}
            >
              {i + 1}
            </span>
            <span className="ml-1 mr-2">{label}</span>
            {i < steps.length - 1 && <span className="mr-2 text-border">→</span>}
          </span>
        ))}
      </div>
    </DialogHeader>
  )
}

export function CreateProjectDialog({ open: isOpen, onOpenChange, onCreated, onConfigureLlm }: CreateProjectDialogProps) {
  const { t, i18n } = useTranslation()
  const [name, setName] = useState("")
  const [path, setPath] = useState("")
  const [error, setError] = useState("")
  const [creating, setCreating] = useState(false)
  const novelMode = useWikiStore((s) => s.novelMode)
  const wizardTone = isOpen && novelMode ? readStoredWizardTone() : null
  const wizardToneLabel = wizardTone ? t(WIZARD_TONE_LABEL_KEYS[wizardTone]) : null
  const defaultTemplateId = novelMode ? "novel-blank" : "general"
  const [selectedTemplateId, setSelectedTemplateId] = useState(defaultTemplateId)
  const templateTouchedRef = useRef(false)
  const outOfBox = useCreateProjectOutOfBoxSelections(isOpen, novelMode, wizardTone)
  const pathTouchedRef = useRef(false)
  const setOutputLanguage = useWikiStore((s) => s.setOutputLanguage)
  const setNovelConfig = useWikiStore((s) => s.setNovelConfig)
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const [llmExpanded, setLlmExpanded] = useState(() => !assessLlmHealth(useWikiStore.getState().llmConfig).canWrite)
  const llmHealth = assessLlmHealth(llmConfig)
  const hasName = name.trim().length > 0
  const hasPath = path.trim().length > 0
  const currentStep = !hasName ? 0 : !hasPath ? 1 : llmHealth.canWrite || creating ? 3 : 2

  useEffect(() => {
    if (!templateTouchedRef.current) setSelectedTemplateId(defaultTemplateId)
  }, [defaultTemplateId])

  useEffect(() => {
    if (!isOpen) {
      if (!pathTouchedRef.current) setPath("")
      return
    }
    if (pathTouchedRef.current || path.trim()) return
    let cancelled = false
    void resolveDefaultParentDir().then((defaultPath) => {
      /* v8 ignore next -- async effect unmount cancellation guard for default path resolution */
      if (!cancelled && !pathTouchedRef.current) setPath((cur) => (cur.trim() ? cur : defaultPath))
    })
    return () => { cancelled = true }
  }, [isOpen, path])

  async function handleBrowse() {
    try {
      const dir = await pickDirectory()
      if (dir) {
        pathTouchedRef.current = true
        setPath(dir)
      }
    } catch (err) {
      setError(formatOperationError(t, err))
    }
  }

  async function handleCreate(opts?: { landingView?: "antigravityAcp"; fastStart?: boolean }) {
    const rawName = name.trim()
    const isFastStart = Boolean(opts?.fastStart)
    setCreating(true)
    setError("")
    if (!isTauri()) {
      setError(t("project.desktopRequired"))
      setCreating(false)
      return
    }
    try {
      const parentDir = normalizePath(path.trim() || await resolveDefaultParentDir())
      if (!parentDir.trim()) {
        setError(t("project.errorParentDirRequired"))
        return
      }
      setPath(parentDir)
      const finalName = rawName || await resolveUntitledName(parentDir, t("project.untitledName"))
      const project = await createProject(finalName, parentDir)
      recordOnboardingMilestone("firstProjectCreatedAt")
      const pp = normalizePath(project.path)

      const template = getTemplate(selectedTemplateId)
      const purposeContent = appendWizardToneToPurpose(template.purpose, wizardTone, wizardToneLabel)
      const starterChapterPath = await scaffoldProjectFiles(pp, template, purposeContent, {
        fastStart: isFastStart,
        starterChapterContent: t("project.fastStartChapterSeed", { defaultValue: DEFAULT_FAST_START_CHAPTER_HEADING }),
      })

      const lang: OutputLanguage = resolveDefaultOutputLanguage(i18n?.language)
      setOutputLanguage(lang)
      await saveOutputLanguage(lang, project.id)

      if (novelMode) {
        await applyOutOfBoxWritingPresetBestEffort(pp, outOfBox.selectedWritingPresetId)
        await applyWriterDepthProfileBestEffort(project.id, pp, outOfBox.selectedDepthProfileId, {
          prev: useWikiStore.getState().novelConfig,
          apply: (patch) => setNovelConfig?.(patch),
        })
      }

      if (isFastStart && starterChapterPath) {
        await Promise.resolve(onCreated(project, { landingView: "wiki" }))
        useWikiStore.getState().setSelectedFile?.(starterChapterPath)
      } else if (opts?.landingView) {
        onCreated(project, { landingView: opts.landingView })
      } else {
        onCreated(project)
      }
      onOpenChange(false)
      setName("")
      setPath("")
      pathTouchedRef.current = false
      templateTouchedRef.current = false
      setSelectedTemplateId(defaultTemplateId)
      outOfBox.resetSelections()
    } catch (err) {
      setError(formatOperationError(t, err))
    } finally {
      setCreating(false)
    }
  }

  return (
    <Dialog open={isOpen} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[min(88dvh,760px)] flex-col overflow-hidden sm:max-w-2xl">
        <CreateProjectStepHeader currentStep={currentStep} />
        <form
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(event) => {
            event.preventDefault()
            if (!creating) void handleCreate()
          }}
        >
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto py-3 pr-1 subtle-scroll">
            <CreateProjectFastStartCard
              creating={creating}
              onFastStart={() => { if (!creating) void handleCreate({ fastStart: true }) }}
            />
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="name">{t("project.name")}</Label>
                <Input id="name" value={name} onChange={(e) => setName(e.target.value)} placeholder={t("project.namePlaceholder")} />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="path">{t("project.parentDir")}</Label>
                <div className="flex gap-2">
                  <Input
                    id="path"
                    value={path}
                    onChange={(e) => { pathTouchedRef.current = true; setPath(e.target.value) }}
                    placeholder={t("project.parentDirPlaceholder")}
                    className="flex-1"
                  />
                  <Button variant="outline" size="icon" onClick={handleBrowse} type="button" title={t("project.browseParentDir")} aria-label={t("project.browseParentDir")}>
                    <FolderOpen className="h-4 w-4" />
                  </Button>
                </div>
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <span id="project-template-label" className="text-sm font-medium leading-none">{t("project.templateLabel")}</span>
              <TemplatePicker
                ariaLabelledBy="project-template-label"
                selected={selectedTemplateId}
                onSelect={(id) => { templateTouchedRef.current = true; setSelectedTemplateId(id) }}
              />
              {wizardToneLabel ? (
                <p data-testid="create-project-wizard-tone" className="text-xs text-muted-foreground">
                  {t("project.wizardToneHint", { tone: wizardToneLabel })}
                </p>
              ) : null}
            </div>
            {novelMode ? (
              <CreateProjectNovelPresetsSection
                selectedWritingPresetId={outOfBox.selectedWritingPresetId}
                recommendedWritingPresetId={outOfBox.recommendedWritingPresetId}
                selectedDepthProfileId={outOfBox.selectedDepthProfileId}
                recommendedDepthProfileId={outOfBox.recommendedDepthProfileId}
                disabled={creating}
                onSelectWritingPreset={outOfBox.selectWritingPreset}
                onSelectDepthProfile={outOfBox.selectDepthProfile}
              />
            ) : null}
            <CreateProjectLlmServiceSection
              llmHealth={llmHealth}
              expanded={llmExpanded}
              onToggleExpanded={() => setLlmExpanded((v) => !v)}
              onConfigureClick={() => {
                onOpenChange(false)
                if (onConfigureLlm) onConfigureLlm()
                else setActiveView("settings")
              }}
            />
            {error && <p className="text-sm text-destructive">{error}</p>}
          </div>
          <DialogFooter className="shrink-0 flex-wrap gap-2 border-t pt-3">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>{t("project.cancel")}</Button>
            {!llmHealth.canWrite && (
              <Button
                type="button"
                variant="secondary"
                disabled={creating}
                data-testid="create-project-open-acp"
                onClick={() => { if (!creating) void handleCreate({ landingView: "antigravityAcp" }) }}
              >
                {t("project.createAndOpenAcp")}
              </Button>
            )}
            <Button type="submit" disabled={creating}>{creating ? t("project.creating") : t("project.createSubmit")}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
