import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { FolderOpen } from "lucide-react"
import { createProject, writeFileAtomic, createDirectory, getExecutableDir, listDirectory } from "@/commands/fs"
import { getTemplate } from "@/lib/templates"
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

function resolveDefaultOutputLanguage(language?: string): OutputLanguage {
  return language?.toLowerCase().startsWith("en") ? "English" : "Chinese"
}

export function CreateProjectDialog({ open: isOpen, onOpenChange, onCreated, onConfigureLlm }: CreateProjectDialogProps) {
  const { t, i18n } = useTranslation()
  const [name, setName] = useState("")
  const [path, setPath] = useState("")
  const [error, setError] = useState("")
  const [creating, setCreating] = useState(false)
  // ②-3 + P0-02：模板选择（TemplatePicker 接入）；默认随 novelMode 同步，用户手动选定后不再覆盖
  const novelMode = useWikiStore((s) => s.novelMode)
  const wizardTone = isOpen && novelMode ? readStoredWizardTone() : null
  const wizardToneLabel = wizardTone ? t(WIZARD_TONE_LABEL_KEYS[wizardTone]) : null
  const defaultTemplateId = novelMode ? "novel-demo" : "general"
  const [selectedTemplateId, setSelectedTemplateId] = useState(defaultTemplateId)
  const templateTouchedRef = useRef(false)
  const outOfBox = useCreateProjectOutOfBoxSelections(isOpen, novelMode, wizardTone)
  const pathTouchedRef = useRef(false)
  const setOutputLanguage = useWikiStore((s) => s.setOutputLanguage)
  const setNovelConfig = useWikiStore((s) => s.setNovelConfig)

  useEffect(() => {
    if (!templateTouchedRef.current) {
      setSelectedTemplateId(defaultTemplateId)
    }
  }, [defaultTemplateId])
  // J01-T01 (F-007)：模型服务健康检查——建项时可见 LLM 状态，可展开配置或明示跳过。
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  // 未配 key 时默认展开模型服务（第一小时：配了 key 的老用户保持折叠不打扰）。
  const [llmExpanded, setLlmExpanded] = useState(() => !assessLlmHealth(useWikiStore.getState().llmConfig).canWrite)
  const llmHealth = assessLlmHealth(llmConfig)
  const hasName = name.trim().length > 0
  const hasPath = path.trim().length > 0
  const currentStep = !hasName ? 0 : !hasPath ? 1 : llmHealth.canWrite || creating ? 3 : 2
  const STEPS = [
    t("project.stepName"),
    t("project.stepPath"),
    t("project.stepLlm"),
    t("project.stepCreate"),
  ]

  useEffect(() => {
    if (!isOpen) {
      // 用户未手动修改过路径时清空默认目录，便于下次打开刷新默认路径；
      // 若用户已输入或选择过目录（如前往配置模型后返回），保留草稿输入不丢失。
      if (!pathTouchedRef.current) {
        setPath("")
      }
      return
    }
    if (path.trim()) {
      return
    }

    let cancelled = false

    const initializePath = async () => {
      const defaultPath = await resolveDefaultParentDir()

      /* v8 ignore next -- async effect unmount cancellation guard for default path resolution */
      if (!cancelled) {
        setPath((currentPath) => (currentPath.trim() ? currentPath : defaultPath))
      }
    }

    void initializePath()

    return () => {
      cancelled = true
    }
  }, [isOpen, path])

  async function handleBrowse() {
    try {
      const dir = await pickDirectory()
      if (dir) {
        pathTouchedRef.current = true
        setPath(dir)
      }
    } catch (err) {
      // 本地化引导 + 原始诊断：目录选择失败不能静默无反馈。
      setError(formatOperationError(t, err))
    }
  }

  async function handleCreate(landingView?: "antigravityAcp") {
    const rawName = name.trim()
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

      // J01-T03 (F-003)：空名→生成不冲突暂名「未命名项目 N」，后续可改名/题目工坊回填。
      // 冲突检测以父目录现有条目为准；序号从 2 起（首个直接「未命名项目」）。
      const finalName = rawName || await resolveUntitledName(parentDir, t("project.untitledName"))
      const project = await createProject(finalName, parentDir)
      recordOnboardingMilestone("firstProjectCreatedAt")
      const pp = normalizePath(project.path)

      const template = getTemplate(selectedTemplateId)
      const purposeContent = appendWizardToneToPurpose(template.purpose, wizardTone, wizardToneLabel)
      // PAT-IM1: 独立路径并行写 —— schema/purpose/extraDirs/seedFiles 路径互异，Promise.all 并发，语义不变。
      await Promise.all([
        writeFileAtomic(`${pp}/schema.md`, template.schema),
        writeFileAtomic(`${pp}/purpose.md`, purposeContent),
        ...template.extraDirs.map((dir) => createDirectory(`${pp}/${dir}`)),
        ...(template.seedFiles ?? []).map((seed) => writeFileAtomic(`${pp}/${seed.path}`, seed.content)),
      ])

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

      if (landingView) {
        onCreated(project, { landingView })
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
      // 本地化引导 + 原始诊断：统一走 formatOperationError，避免 raw String(err) / [object Object]。
      setError(formatOperationError(t, err))
    } finally {
      setCreating(false)
    }
  }

  return (
    <Dialog open={isOpen} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[min(88dvh,760px)] flex-col overflow-hidden sm:max-w-2xl">
        <DialogHeader className="shrink-0">
          <DialogTitle>{t("project.createTitle")}</DialogTitle>
          {/* J01-T06：步骤进度指示（逻辑分区，非分页） */}
          <div className="flex flex-wrap items-center gap-1 pt-2 text-xs text-muted-foreground" aria-label={t("project.stepProgress")}>
            {STEPS.map((label, i) => (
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
                {i < STEPS.length - 1 && <span className="mr-2 text-border">→</span>}
              </span>
            ))}
          </div>
        </DialogHeader>
        <form
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(event) => {
            event.preventDefault()
            if (!creating) {
              void handleCreate()
            }
          }}
        >
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto py-3 pr-1 subtle-scroll">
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
              <span id="project-template-label" className="text-sm font-medium leading-none">
                {t("project.templateLabel")}
              </span>
              <TemplatePicker
                ariaLabelledBy="project-template-label"
                selected={selectedTemplateId}
                onSelect={(id) => {
                  templateTouchedRef.current = true
                  setSelectedTemplateId(id)
                }}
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
            {/* J01-T01：模型服务状态——可展开，不阻塞创建，但明示跳过后果 */}
            <CreateProjectLlmServiceSection
              llmHealth={llmHealth}
              expanded={llmExpanded}
              onToggleExpanded={() => setLlmExpanded((v) => !v)}
              onConfigureClick={() => {
                onOpenChange(false)
                if (onConfigureLlm) {
                  onConfigureLlm()
                } else {
                  setActiveView("settings")
                }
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
                onClick={() => {
                  if (!creating) {
                    void handleCreate("antigravityAcp")
                  }
                }}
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
