import { useState } from "react"
import { BookOpen, ChevronDown, ChevronLeft, ChevronRight, FolderOpen, KeyRound, Plus, ShieldCheck, Sparkles } from "lucide-react"
import { useTranslation } from "react-i18next"
import { useWikiStore } from "@/stores/wiki-store"
import { WRITER_DEPTH_PROFILES, type WriterDepthProfileId } from "@/lib/novel/skills"

export const WELCOME_WIZARD_STEP_KEY = "niko-buddy-welcome-wizard-step"
export const WELCOME_WIZARD_DISMISSED_KEY = "niko-buddy-welcome-wizard-dismissed"
export const WELCOME_WIZARD_TONE_KEY = "niko-buddy-welcome-wizard-tone"
export const WELCOME_WIZARD_DEPTH_PROFILE_KEY = "niko-buddy-welcome-wizard-depth-profile"

export const WRITER_GENRE_TONES = [
  "fantasy",
  "mystery",
  "scifi",
  "realistic",
  "general",
] as const

export type WriterGenreTone = (typeof WRITER_GENRE_TONES)[number]

export interface WelcomeWizardProps {
  onCreateProject: () => void
  onOpenProject: () => void
  onConfigureLlm?: () => void
  hasRecentProjects?: boolean
  onToneChange?: (tone: WriterGenreTone) => void
}

function readStoredStep(): 0 | 1 | 2 {
  if (typeof localStorage === "undefined") return 0
  const raw = Number(localStorage.getItem(WELCOME_WIZARD_STEP_KEY) ?? "0")
  if (raw === 1 || raw === 2) return raw
  return 0
}

function readStoredDismissed(): boolean {
  if (typeof localStorage === "undefined") return false
  return localStorage.getItem(WELCOME_WIZARD_DISMISSED_KEY) === "1"
}

function readStoredTone(): WriterGenreTone {
  if (typeof localStorage === "undefined") return "fantasy"
  const raw = localStorage.getItem(WELCOME_WIZARD_TONE_KEY)
  return WRITER_GENRE_TONES.includes(raw as WriterGenreTone)
    ? (raw as WriterGenreTone)
    : "fantasy"
}

function readStoredDepthProfile(): WriterDepthProfileId {
  if (typeof localStorage === "undefined") return "balanced_pro"
  const raw = localStorage.getItem(WELCOME_WIZARD_DEPTH_PROFILE_KEY)
  return WRITER_DEPTH_PROFILES.some((p) => p.id === raw)
    ? (raw as WriterDepthProfileId)
    : "balanced_pro"
}

/** 清理向导本地持久化偏好（供单测与重置入口使用）。 */
export function resetWelcomeWizardStorage(): void {
  if (typeof localStorage === "undefined") return
  localStorage.removeItem(WELCOME_WIZARD_STEP_KEY)
  localStorage.removeItem(WELCOME_WIZARD_DISMISSED_KEY)
  localStorage.removeItem(WELCOME_WIZARD_TONE_KEY)
  localStorage.removeItem(WELCOME_WIZARD_DEPTH_PROFILE_KEY)
}

function WizardStep1Panel({
  novelMode,
  selectedTone,
  selectedDepthProfile,
  onModeSelect,
  onToneSelect,
  onDepthProfileSelect,
  onCreateProject,
  onOpenProject,
}: {
  novelMode: boolean
  selectedTone: WriterGenreTone
  selectedDepthProfile: WriterDepthProfileId
  onModeSelect: (mode: boolean) => void
  onToneSelect: (tone: WriterGenreTone) => void
  onDepthProfileSelect: (profileId: WriterDepthProfileId) => void
  onCreateProject: () => void
  onOpenProject: () => void
}) {
  const { t } = useTranslation()
  const toneLabels: Record<WriterGenreTone, string> = {
    fantasy: t("welcome.wizard.toneFantasy", { defaultValue: "东方玄幻 / 仙侠" }),
    mystery: t("welcome.wizard.toneMystery", { defaultValue: "都市悬疑 / 推理" }),
    scifi: t("welcome.wizard.toneScifi", { defaultValue: "科幻星际" }),
    realistic: t("welcome.wizard.toneRealistic", { defaultValue: "现实情感 / 群像" }),
    general: t("welcome.wizard.toneGeneral", { defaultValue: "自由创作 / 未定" }),
  }

  return (
    <div data-testid="welcome-wizard-panel-step-1" className="space-y-3 rounded-md border bg-background/80 p-3">
      <div>
        <div className="text-sm font-medium">
          {t("welcome.wizard.step1Title", { defaultValue: "创建或打开作品，选定题材基调" })}
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          {t("welcome.wizard.step1Desc", {
            defaultValue: "先选定创作模式与题材基调，再用本地目录保存章节正文、大纲与记忆资产。",
          })}
        </p>
      </div>
      <div className="space-y-1.5">
        <div className="text-xs font-medium text-muted-foreground">
          {t("welcome.wizard.modeLabel", { defaultValue: "创作模式" })}
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            data-testid="welcome-wizard-mode-novel"
            aria-pressed={novelMode}
            onClick={() => onModeSelect(true)}
            className={`rounded-md border px-2.5 py-1 text-xs transition-colors ${
              novelMode ? "border-primary bg-primary/10 font-medium text-foreground" : "border-border text-muted-foreground hover:bg-accent"
            }`}
          >
            {t("welcome.wizard.modeNovel", { defaultValue: "长篇小说模式（章节 + 记忆 + 门控）" })}
          </button>
          <button
            type="button"
            data-testid="welcome-wizard-mode-wiki"
            aria-pressed={!novelMode}
            onClick={() => onModeSelect(false)}
            className={`rounded-md border px-2.5 py-1 text-xs transition-colors ${
              !novelMode ? "border-primary bg-primary/10 font-medium text-foreground" : "border-border text-muted-foreground hover:bg-accent"
            }`}
          >
            {t("welcome.wizard.modeWiki", { defaultValue: "通用知识库模式（Wiki + 图谱）" })}
          </button>
        </div>
      </div>
      <div className="space-y-1.5">
        <div className="text-xs font-medium text-muted-foreground">
          {t("welcome.wizard.toneLabel", { defaultValue: "题材基调" })}
        </div>
        <div className="flex flex-wrap gap-1.5">
          {WRITER_GENRE_TONES.map((tone) => (
            <button
              key={tone}
              type="button"
              data-testid={`welcome-wizard-tone-${tone}`}
              aria-pressed={selectedTone === tone}
              onClick={() => onToneSelect(tone)}
              className={`rounded-full border px-2.5 py-0.5 text-xs transition-colors ${
                selectedTone === tone
                  ? "border-primary bg-primary/15 font-medium text-foreground"
                  : "border-border text-muted-foreground hover:bg-accent"
              }`}
            >
              {toneLabels[tone]}
            </button>
          ))}
        </div>
      </div>
      {novelMode ? (
        <div className="space-y-1.5">
          <div className="text-xs font-medium text-muted-foreground">
            {t("welcome.wizard.depthLabel", { defaultValue: "开箱深度档位（默认 100% 激活）" })}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {WRITER_DEPTH_PROFILES.map((profile) => (
              <button
                key={profile.id}
                type="button"
                data-testid={`welcome-wizard-depth-${profile.id}`}
                aria-pressed={selectedDepthProfile === profile.id}
                onClick={() => onDepthProfileSelect(profile.id)}
                className={`rounded-full border px-2.5 py-0.5 text-xs transition-colors ${
                  selectedDepthProfile === profile.id
                    ? "border-primary bg-primary/15 font-medium text-foreground"
                    : "border-border text-muted-foreground hover:bg-accent"
                }`}
              >
                {t(`novel.settings.writerDepthProfiles.${profile.id}.label`)}
              </button>
            ))}
          </div>
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2 pt-1">
        <button
          type="button"
          data-testid="welcome-wizard-create-btn"
          onClick={onCreateProject}
          className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
        >
          <Plus className="h-3.5 w-3.5" />
          {t("welcome.wizard.createAction", { defaultValue: "新建小说项目" })}
        </button>
        <button
          type="button"
          data-testid="welcome-wizard-open-btn"
          onClick={onOpenProject}
          className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium hover:bg-accent"
        >
          <FolderOpen className="h-3.5 w-3.5" />
          {t("welcome.wizard.openAction", { defaultValue: "打开已有目录" })}
        </button>
      </div>
    </div>
  )
}

function WizardStep2Panel({
  onConfigure,
}: {
  onConfigure: () => void
}) {
  const { t } = useTranslation()
  return (
    <div data-testid="welcome-wizard-panel-step-2" className="space-y-3 rounded-md border bg-background/80 p-3">
      <div>
        <div className="text-sm font-medium">
          {t("welcome.wizard.step2Title", { defaultValue: "模型配置或零 API Key 官方 ACP 就绪" })}
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          {t("welcome.wizard.step2Desc", {
            defaultValue: "支持自有 API Key 直连，也可零 API Key 使用官方 Antigravity (ACP) 订阅，绝无中间代理。",
          })}
        </p>
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="rounded-md border p-2.5 text-xs">
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <KeyRound className="h-3.5 w-3.5 text-primary" />
            {t("welcome.wizard.ownKeyTitle", { defaultValue: "自有 API Key 配置" })}
          </div>
          <p className="mt-1 text-muted-foreground">
            {t("welcome.wizard.ownKeyDesc", {
              defaultValue: "配置 OpenAI、Anthropic、Google Gemini 或本地 Ollama，即刻驱动正文与审校。",
            })}
          </p>
          <button
            type="button"
            data-testid="welcome-wizard-own-key-btn"
            onClick={onConfigure}
            className="mt-2 inline-flex items-center rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium hover:bg-accent"
          >
            {t("welcome.wizard.ownKeyAction", { defaultValue: "配置模型服务" })}
          </button>
        </div>
        <div className="rounded-md border border-primary/30 bg-primary/5 p-2.5 text-xs">
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <Sparkles className="h-3.5 w-3.5 text-primary" />
            {t("welcome.wizard.acpTitle", { defaultValue: "零 API Key 官方 Antigravity (ACP)" })}
          </div>
          <div className="mt-1 inline-block rounded bg-primary/10 px-1.5 py-0.5 text-[11px] font-medium text-primary">
            {t("welcome.wizard.acpBadge", { defaultValue: "官方合规直连 · 零 Node Gateway" })}
          </div>
          <p className="mt-1 text-muted-foreground">
            {t("welcome.wizard.acpDesc", {
              defaultValue: "无需填写 Key：建项后在左侧打开「Antigravity 面板（ACP）」，启动官方未修改 agy acp 订阅协作，工具调用需人工逐条授权。",
            })}
          </p>
        </div>
      </div>
    </div>
  )
}

function WizardStep3Panel() {
  const { t } = useTranslation()
  return (
    <div data-testid="welcome-wizard-panel-step-3" className="space-y-2.5 rounded-md border bg-background/80 p-3">
      <div className="flex items-center gap-1.5 text-sm font-medium">
        <ShieldCheck className="h-4 w-4 text-primary" />
        {t("welcome.wizard.step3Title", { defaultValue: "Draft-first 创作保障与门控防线" })}
      </div>
      <p className="text-xs text-muted-foreground">
        {t("welcome.wizard.step3Desc", {
          defaultValue: "AI 生成的文本与修改建议默认进入草稿箱或建议笔记，仅在你确认采纳后才写入正式正文与正史记忆。",
        })}
      </p>
      <ul className="space-y-1.5 text-xs text-muted-foreground">
        <li>• {t("welcome.wizard.draftFirstRule1", { defaultValue: "先草稿后正文：AI 续写与润色不会静默覆盖你当前编辑的章节。" })}</li>
        <li>• {t("welcome.wizard.draftFirstRule2", { defaultValue: "固定门控优先级：Consistency (P0) > Anti-AI (P1) > Quality (P2)，设定一致性永远优先。" })}</li>
        <li>• {t("welcome.wizard.draftFirstRule3", { defaultValue: "退出保护就绪：窗口关闭前如仍有未保存编辑或未处理草稿，将弹出防丢确认。" })}</li>
      </ul>
    </div>
  )
}

function WizardQuickStartChecklist({
  step,
  novelMode,
  onSelectStep,
  onCreateProject,
  onConfigure,
}: {
  step: 0 | 1 | 2
  novelMode: boolean
  onSelectStep: (next: 0 | 1 | 2) => void
  onCreateProject: () => void
  onConfigure: () => void
}) {
  const { t } = useTranslation()
  return (
    <ol className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-3 text-xs text-muted-foreground">
      <li
        className={`flex flex-col gap-1 rounded-md border p-2 transition-colors ${
          step === 0 ? "border-primary/40 bg-primary/5" : "border-border/60 bg-background/60"
        }`}
      >
        <button
          type="button"
          data-testid="welcome-wizard-tab-0"
          aria-current={step === 0 ? "step" : undefined}
          onClick={() => onSelectStep(0)}
          className={`inline-flex w-fit items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors ${
            step === 0 ? "bg-primary text-primary-foreground" : "bg-muted text-foreground hover:bg-accent"
          }`}
        >
          {t("welcome.wizard.step1Tab", { defaultValue: "1. 作品与基调" })}
        </button>
        <button
          type="button"
          onClick={onCreateProject}
          className="line-clamp-2 text-left text-[11px] leading-snug underline decoration-dotted underline-offset-2 hover:text-foreground"
          title={t("welcome.quickStart1Action", { defaultValue: "新建项目，开始快速上手第一步" })}
        >
          {t("welcome.quickStart1", {
            defaultValue: novelMode
              ? "新建小说：选一个文件夹存放书稿和记忆"
              : "新建项目 —— 选择目录，创建 wiki 知识库工作区",
          })}
        </button>
      </li>
      <li
        className={`flex flex-col gap-1 rounded-md border p-2 transition-colors ${
          step === 1 ? "border-primary/40 bg-primary/5" : "border-border/60 bg-background/60"
        }`}
      >
        <button
          type="button"
          data-testid="welcome-wizard-tab-1"
          aria-current={step === 1 ? "step" : undefined}
          onClick={() => onSelectStep(1)}
          className={`inline-flex w-fit items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors ${
            step === 1 ? "bg-primary text-primary-foreground" : "bg-muted text-foreground hover:bg-accent"
          }`}
        >
          {t("welcome.wizard.step2Tab", { defaultValue: "2. 模型 / ACP" })}
        </button>
        <button
          type="button"
          data-testid="welcome-configure-llm"
          onClick={onConfigure}
          className="line-clamp-2 text-left text-[11px] leading-snug underline decoration-dotted underline-offset-2 hover:text-foreground"
        >
          {t("welcome.quickStart2", {
            defaultValue:
              "配置 AI 模型（零 API Key 也可直接写作）：可在新建窗口配置 API Key，或建项后打开左侧「Antigravity 面板（ACP）」直接使用官方 Antigravity 订阅",
          })}
        </button>
      </li>
      <li
        className={`flex flex-col gap-1 rounded-md border p-2 transition-colors ${
          step === 2 ? "border-primary/40 bg-primary/5" : "border-border/60 bg-background/60"
        }`}
      >
        <button
          type="button"
          data-testid="welcome-wizard-tab-2"
          aria-current={step === 2 ? "step" : undefined}
          onClick={() => onSelectStep(2)}
          className={`inline-flex w-fit items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors ${
            step === 2 ? "bg-primary text-primary-foreground" : "bg-muted text-foreground hover:bg-accent"
          }`}
        >
          {t("welcome.wizard.step3Tab", { defaultValue: "3. Draft-first 保障" })}
        </button>
        <span className="line-clamp-2 text-[11px] leading-snug">
          {t("welcome.quickStart3", {
            defaultValue: novelMode
              ? "开始写作：AI 写的内容先放进草稿，你点「采纳」后才写入正文和记忆"
              : "使用功能 —— 搜索/图谱/导入导出在顶部工具栏",
          })}
        </span>
      </li>
    </ol>
  )
}

function WizardFooter({
  step,
  onPrev,
  onNext,
  onFinish,
}: {
  step: 0 | 1 | 2
  onPrev: () => void
  onNext: () => void
  onFinish: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-2">
        <button
          type="button"
          data-testid="welcome-wizard-prev"
          disabled={step === 0}
          onClick={onPrev}
          className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs disabled:cursor-not-allowed disabled:opacity-40 hover:bg-accent"
        >
          <ChevronLeft className="h-3.5 w-3.5" />
          {t("welcome.wizard.prev", { defaultValue: "上一步" })}
        </button>
        {step < 2 && (
          <button
            type="button"
            data-testid="welcome-wizard-next"
            onClick={onNext}
            className="inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90"
          >
            {t("welcome.wizard.next", { defaultValue: "下一步" })}
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      <button
        type="button"
        data-testid="welcome-wizard-finish"
        onClick={onFinish}
        className="rounded-md px-2.5 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        {t("welcome.wizard.finishAndHide", { defaultValue: "完成并隐藏引导" })}
      </button>
    </div>
  )
}

/**
 * Writer-first 3 步新手引导向导：
 * 1) 作品创建/打开与题材基调；
 * 2) 自有 API Key 与零 Key 官方 Antigravity (ACP) 合规模式；
 * 3) Draft-first 创作保障说明与本地步骤持久化。
 */
export function WelcomeWizard({
  onCreateProject,
  onOpenProject,
  onConfigureLlm,
  hasRecentProjects = false,
  onToneChange,
}: WelcomeWizardProps) {
  const { t } = useTranslation()
  const storeNovelMode = useWikiStore((s) => Boolean(s?.novelMode))
  const setStoreNovelMode = useWikiStore((s) => (s as { setNovelMode?: (v: boolean) => void } | undefined)?.setNovelMode)
  const [localNovelMode, setLocalNovelMode] = useState(storeNovelMode)
  const [step, setStep] = useState<0 | 1 | 2>(readStoredStep)
  const [dismissed, setDismissed] = useState<boolean>(readStoredDismissed)
  const [manualExpanded, setManualExpanded] = useState<boolean | null>(null)
  const [selectedTone, setSelectedTone] = useState<WriterGenreTone>(readStoredTone)
  const [selectedDepthProfile, setSelectedDepthProfile] = useState<WriterDepthProfileId>(
    readStoredDepthProfile,
  )

  const novelMode = setStoreNovelMode ? storeNovelMode : localNovelMode
  const isExpanded = manualExpanded ?? (!dismissed && !hasRecentProjects)
  const configureAction = onConfigureLlm ?? onCreateProject

  const persistStep = (next: 0 | 1 | 2) => {
    setStep(next)
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(WELCOME_WIZARD_STEP_KEY, String(next))
    }
  }

  const handleToneSelect = (tone: WriterGenreTone) => {
    setSelectedTone(tone)
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(WELCOME_WIZARD_TONE_KEY, tone)
    }
    onToneChange?.(tone)
  }

  const handleDepthProfileSelect = (profileId: WriterDepthProfileId) => {
    setSelectedDepthProfile(profileId)
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(WELCOME_WIZARD_DEPTH_PROFILE_KEY, profileId)
    }
  }

  const handleModeSelect = (mode: boolean) => {
    setLocalNovelMode(mode)
    setStoreNovelMode?.(mode)
  }

  const handleFinishAndHide = () => {
    setDismissed(true)
    setManualExpanded(false)
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(WELCOME_WIZARD_DISMISSED_KEY, "1")
    }
  }

  const handleExpand = () => {
    setDismissed(false)
    setManualExpanded(true)
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(WELCOME_WIZARD_DISMISSED_KEY)
    }
  }

  if (!isExpanded) {
    return (
      <div className="flex justify-center">
        <button
          type="button"
          data-testid="welcome-wizard-expand"
          onClick={handleExpand}
          className="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted/30 px-3 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <BookOpen className="h-3.5 w-3.5" />
          {t("welcome.wizard.expand", { defaultValue: "展开 3 步新手引导" })}
          <ChevronDown className="h-3 w-3" />
        </button>
      </div>
    )
  }

  return (
    <section
      data-testid="welcome-wizard"
      aria-label={t("welcome.wizard.title", { defaultValue: "Writer-first 3 步创作引导" })}
      className="soft-card w-full p-4"
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="flex items-center gap-2 text-sm font-medium">
            <span>{t("welcome.wizard.title", { defaultValue: "Writer-first 3 步创作引导" })}</span>
            <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[11px] text-primary">
              {t("welcome.wizard.stepProgress", { current: step + 1, total: 3, defaultValue: `第 ${step + 1} / 3 步` })}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t("welcome.wizard.subtitle", { defaultValue: "按创作工作流完成起步，随时可收起或跳过。" })}
          </p>
        </div>
        <button
          type="button"
          data-testid="welcome-wizard-collapse"
          onClick={() => setManualExpanded(false)}
          className="rounded px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {t("welcome.wizard.collapse", { defaultValue: "收起引导" })}
        </button>
      </div>

      <WizardQuickStartChecklist
        step={step}
        novelMode={novelMode}
        onSelectStep={persistStep}
        onCreateProject={onCreateProject}
        onConfigure={configureAction}
      />

      <div className="mt-3">
        {step === 0 && (
          <WizardStep1Panel
            novelMode={novelMode}
            selectedTone={selectedTone}
            selectedDepthProfile={selectedDepthProfile}
            onModeSelect={handleModeSelect}
            onToneSelect={handleToneSelect}
            onDepthProfileSelect={handleDepthProfileSelect}
            onCreateProject={onCreateProject}
            onOpenProject={onOpenProject}
          />
        )}
        {step === 1 && <WizardStep2Panel onConfigure={configureAction} />}
        {step === 2 && <WizardStep3Panel />}
      </div>

      <WizardFooter
        step={step}
        onPrev={() => persistStep((step - 1) as 0 | 1 | 2)}
        onNext={() => persistStep((step + 1) as 0 | 1 | 2)}
        onFinish={handleFinishAndHide}
      />
    </section>
  )
}
