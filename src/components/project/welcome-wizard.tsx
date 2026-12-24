import { useEffect, useState } from "react"
import { BookOpen, ChevronDown, ChevronLeft, ChevronRight, FolderOpen, KeyRound, Plus, RefreshCw, ShieldCheck, Sparkles } from "lucide-react"
import { useTranslation } from "react-i18next"
import { useWikiStore } from "@/stores/wiki-store"
import { assessLlmHealth } from "@/lib/llm-health"
import type { LocalCliDetectResult } from "@/lib/local-cli-config"
import { isTauri } from "@/lib/platform"
import { logger, toErrorMessage } from "@/lib/utils"
import { WRITER_DEPTH_PROFILES, type WriterDepthProfileId } from "@/lib/writer-depth-profile-catalog"
import {
  WELCOME_WIZARD_DEPTH_PROFILE_KEY,
  WELCOME_WIZARD_DISMISSED_KEY,
  WELCOME_WIZARD_FUNNEL_KEY,
  WELCOME_WIZARD_STEP_KEY,
  WELCOME_WIZARD_TONE_KEY,
  WRITER_GENRE_TONES,
  clearOnboardingForceExpand,
  ensureOnboardingFunnelStarted,
  readOnboardingForceExpand,
  readOnboardingFunnelMetrics,
  readStoredDepthProfile,
  readStoredDismissed,
  readStoredStep,
  readStoredTone,
  recordOnboardingCompleted,
  recordOnboardingMilestone,
  recordOnboardingSkipped,
  resetWelcomeWizardStorage,
  restartOnboardingWizard,
  updateOnboardingFunnel,
  type OnboardingFunnelMetrics,
  type WriterGenreTone,
} from "@/lib/onboarding-funnel"

export {
  WELCOME_WIZARD_STEP_KEY,
  WELCOME_WIZARD_DISMISSED_KEY,
  WELCOME_WIZARD_TONE_KEY,
  WELCOME_WIZARD_DEPTH_PROFILE_KEY,
  WELCOME_WIZARD_FUNNEL_KEY,
  WRITER_GENRE_TONES,
  readOnboardingFunnelMetrics,
  resetWelcomeWizardStorage,
}
export type { OnboardingFunnelMetrics, WriterGenreTone }

export interface WelcomeWizardProps {
  onCreateProject: () => void
  onOpenProject: () => void
  onConfigureLlm?: () => void
  hasRecentProjects?: boolean
  onToneChange?: (tone: WriterGenreTone) => void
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
    fantasy: t("welcome.wizard.toneFantasy"),
    mystery: t("welcome.wizard.toneMystery"),
    scifi: t("welcome.wizard.toneScifi"),
    realistic: t("welcome.wizard.toneRealistic"),
    general: t("welcome.wizard.toneGeneral"),
  }

  return (
    <div data-testid="welcome-wizard-panel-step-1" className="space-y-3 rounded-md border bg-background/80 p-3">
      <div>
        <div className="text-sm font-medium">
          {t("welcome.wizard.step1Title")}
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          {t("welcome.wizard.step1Desc")}
        </p>
      </div>
      <div className="space-y-1.5">
        <div className="text-xs font-medium text-muted-foreground">
          {t("welcome.wizard.modeLabel")}
        </div>
        <div role="group" aria-label={t("welcome.wizard.modeLabel")} className="flex flex-wrap gap-2">
          <button
            type="button"
            data-testid="welcome-wizard-mode-novel"
            aria-pressed={novelMode}
            onClick={() => onModeSelect(true)}
            className={`inline-flex min-h-6 items-center rounded-md border px-2.5 py-1 text-xs transition-colors ${
              novelMode ? "border-primary bg-primary/10 font-medium text-foreground" : "border-border text-muted-foreground hover:bg-accent"
            }`}
          >
            {t("welcome.wizard.modeNovel")}
          </button>
          <button
            type="button"
            data-testid="welcome-wizard-mode-wiki"
            aria-pressed={!novelMode}
            onClick={() => onModeSelect(false)}
            className={`inline-flex min-h-6 items-center rounded-md border px-2.5 py-1 text-xs transition-colors ${
              !novelMode ? "border-primary bg-primary/10 font-medium text-foreground" : "border-border text-muted-foreground hover:bg-accent"
            }`}
          >
            {t("welcome.wizard.modeWiki")}
          </button>
        </div>
      </div>
      <div className="space-y-1.5">
        <div className="text-xs font-medium text-muted-foreground">
          {t("welcome.wizard.toneLabel")}
        </div>
        <div role="group" aria-label={t("welcome.wizard.toneLabel")} className="flex flex-wrap gap-1.5">
          {WRITER_GENRE_TONES.map((tone) => (
            <button
              key={tone}
              type="button"
              data-testid={`welcome-wizard-tone-${tone}`}
              aria-pressed={selectedTone === tone}
              onClick={() => onToneSelect(tone)}
              className={`inline-flex min-h-6 items-center rounded-full border px-2.5 py-1 text-xs transition-colors ${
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
            {t("welcome.wizard.depthLabel")}
          </div>
          <div role="group" aria-label={t("welcome.wizard.depthLabel")} className="flex flex-wrap gap-1.5">
            {WRITER_DEPTH_PROFILES.map((profile) => (
              <button
                key={profile.id}
                type="button"
                data-testid={`welcome-wizard-depth-${profile.id}`}
                aria-pressed={selectedDepthProfile === profile.id}
                onClick={() => onDepthProfileSelect(profile.id)}
                className={`inline-flex min-h-6 items-center rounded-full border px-2.5 py-1 text-xs transition-colors ${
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
          className="inline-flex min-h-7 items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          {t(novelMode ? "welcome.wizard.createAction" : "welcome.wizard.createWikiAction")}
        </button>
        <button
          type="button"
          data-testid="welcome-wizard-open-btn"
          onClick={onOpenProject}
          className="inline-flex min-h-7 items-center gap-1.5 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium hover:bg-accent"
        >
          <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
          {t("welcome.wizard.openAction")}
        </button>
      </div>
    </div>
  )
}

function WizardStep2Panel({
  onConfigure,
  llmCanWrite,
  llmModel,
}: {
  onConfigure: () => void
  llmCanWrite: boolean
  llmModel?: string
}) {
  const { t } = useTranslation()
  const [acpDetecting, setAcpDetecting] = useState(false)
  const [acpResult, setAcpResult] = useState<LocalCliDetectResult | null>(null)

  const handleDetectAcp = async () => {
    if (acpDetecting) return
    setAcpDetecting(true)
    try {
      const { detectLocalCliConfig } = await import("@/lib/local-cli-config")
      const detected = await detectLocalCliConfig("antigravity-cli", { forceRefresh: true })
      setAcpResult(detected)
    } catch (err) {
      logger.warn("WelcomeWizard", "detectLocalCliConfig failed", { error: toErrorMessage(err) })
      setAcpResult({ installed: false, version: null, path: null, error: t("antigravityAcp.cliMissing") })
    } finally {
      setAcpDetecting(false)
    }
  }

  const acpStatusText = acpResult
    ? acpResult.installed
      ? t("settings.sections.llm.cliStatus.antigravityReady", {
          versionSuffix: acpResult.version ? ` (${acpResult.version})` : "",
        })
      : !isTauri()
        ? t("settings.sections.llm.cliStatus.desktopOnly")
        : acpResult.error || t("antigravityAcp.cliMissing")
    : null

  return (
    <div data-testid="welcome-wizard-panel-step-2" className="space-y-3 rounded-md border bg-background/80 p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="text-sm font-medium">
            {t("welcome.wizard.step2Title")}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {t("welcome.wizard.step2Desc")}
          </p>
        </div>
        <span
          data-testid="welcome-wizard-llm-status"
          className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${
            llmCanWrite
              ? "border-success/40 bg-success/15 text-success-foreground"
              : "border-warning/40 bg-warning/15 text-warning-foreground"
          }`}
        >
          {llmCanWrite
            ? t("welcome.wizard.llmStatusReady", { model: llmModel || "LLM" })
            : t("welcome.wizard.llmStatusPending")}
        </span>
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="rounded-md border p-2.5 text-xs">
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <KeyRound className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
            {t("welcome.wizard.ownKeyTitle")}
          </div>
          <p className="mt-1 text-muted-foreground">
            {t("welcome.wizard.ownKeyDesc")}
          </p>
          <button
            type="button"
            data-testid="welcome-wizard-own-key-btn"
            onClick={onConfigure}
            className="mt-2 inline-flex min-h-6 items-center rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium hover:bg-accent"
          >
            {t("welcome.wizard.ownKeyAction")}
          </button>
        </div>
        <div className="rounded-md border border-primary/30 bg-primary/5 p-2.5 text-xs">
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <Sparkles className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
            {t("welcome.wizard.acpTitle")}
          </div>
          <div className="mt-1 inline-block rounded bg-primary/10 px-1.5 py-0.5 text-[11px] font-medium text-primary">
            {t("welcome.wizard.acpBadge")}
          </div>
          <p className="mt-1 text-muted-foreground">
            {t("welcome.wizard.acpDesc")}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="welcome-wizard-detect-acp-btn"
              disabled={acpDetecting}
              onClick={() => { void handleDetectAcp() }}
              className="inline-flex min-h-6 items-center gap-1 rounded-md border border-primary/40 bg-background px-2.5 py-1 text-xs font-medium text-foreground hover:bg-accent disabled:opacity-60"
            >
              <RefreshCw className={`h-3 w-3 ${acpDetecting ? "animate-spin" : ""}`} aria-hidden="true" />
              {acpDetecting ? t("settings.sections.llm.cliStatus.checking") : t("antigravityAcp.recheck")}
            </button>
            {acpStatusText ? (
              <span
                data-testid="welcome-wizard-acp-status"
                className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                  acpResult?.installed
                    ? "border-success/40 bg-success/15 text-success-foreground"
                    : "border-warning/40 bg-warning/15 text-warning-foreground"
                }`}
              >
                {acpStatusText}
              </span>
            ) : null}
          </div>
        </div>
      </div>
      <details
        data-testid="welcome-wizard-step2-tech-note"
        className="rounded-md border border-border/60 bg-muted/20 px-2.5 py-1.5 text-[11px] text-muted-foreground"
      >
        <summary className="cursor-pointer font-medium text-foreground/80">
          {t("welcome.wizard.step2TechSummary", {
            defaultValue: "查看连接方式技术说明（可选）",
          })}
        </summary>
        <p className="mt-1.5 leading-relaxed">
          {t("welcome.wizard.step2TechDetail", {
            defaultValue: "外部协作模式由本地桌面端直连官方未修改 Antigravity (ACP) 进程（零 Node Gateway、零中转代理），每次写文件或调用工具均需作者逐条确认；也可随时在侧栏切换为「外部 Agent 协作 (ACP)」。",
          })}
        </p>
      </details>
    </div>
  )
}

function WizardStep3Panel() {
  const { t } = useTranslation()
  return (
    <div data-testid="welcome-wizard-panel-step-3" className="space-y-2.5 rounded-md border bg-background/80 p-3">
      <div className="flex items-center gap-1.5 text-sm font-medium">
        <ShieldCheck className="h-4 w-4 text-primary" aria-hidden="true" />
        {t("welcome.wizard.step3Title")}
      </div>
      <p className="text-xs text-muted-foreground">
        {t("welcome.wizard.step3Desc")}
      </p>
      <ul className="space-y-1.5 text-xs text-muted-foreground">
        <li>• {t("welcome.wizard.draftFirstRule1")}</li>
        <li>• {t("welcome.wizard.draftFirstRule2")}</li>
        <li>• {t("welcome.wizard.draftFirstRule3")}</li>
      </ul>
      <details
        data-testid="welcome-wizard-step3-tech-note"
        className="rounded-md border border-border/60 bg-muted/20 px-2.5 py-1.5 text-[11px] text-muted-foreground"
      >
        <summary className="cursor-pointer font-medium text-foreground/80">
          {t("welcome.wizard.step3TechSummary", {
            defaultValue: "查看审校门控优先级说明（可选）",
          })}
        </summary>
        <p className="mt-1.5 leading-relaxed">
          {t("welcome.wizard.step3TechDetail", {
            defaultValue: "底层质量防线固定按 Consistency (P0) > Anti-AI (P1) > Quality (P2) 执行：设定不穿帮永远排在第一，高文笔分不会掩盖剧情或人设冲突。",
          })}
        </p>
      </details>
      <div
        data-testid="welcome-wizard-shortcuts-hint"
        className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-2 text-[11px] text-muted-foreground"
      >
        <span className="font-medium text-foreground">
          {t("welcome.wizard.shortcutsLabel")}
        </span>
        <kbd className="rounded border bg-muted px-1.5 py-0.5 font-mono text-[10px]">Ctrl/⌘ + K</kbd>
        <span>{t("welcome.wizard.shortcutPalette")}</span>
        <kbd className="rounded border bg-muted px-1.5 py-0.5 font-mono text-[10px]">Ctrl/⌘ + S</kbd>
        <span>{t("welcome.wizard.shortcutSave")}</span>
        <kbd className="rounded border bg-muted px-1.5 py-0.5 font-mono text-[10px]">Esc</kbd>
        <span>{t("welcome.wizard.shortcutEscape")}</span>
      </div>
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
          className={`inline-flex min-h-6 w-fit items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${
            step === 0 ? "bg-primary text-primary-foreground" : "bg-muted text-foreground hover:bg-accent"
          }`}
        >
          {t("welcome.wizard.step1Tab")}
        </button>
        <button
          type="button"
          onClick={onCreateProject}
          className="line-clamp-2 min-h-6 text-left text-[11px] leading-snug underline decoration-dotted underline-offset-2 hover:text-foreground"
          title={t("welcome.quickStart1Action")}
        >
          {t(novelMode ? "welcome.quickStart1" : "welcome.quickStart1Wiki")}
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
          className={`inline-flex min-h-6 w-fit items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${
            step === 1 ? "bg-primary text-primary-foreground" : "bg-muted text-foreground hover:bg-accent"
          }`}
        >
          {t("welcome.wizard.step2Tab")}
        </button>
        <button
          type="button"
          data-testid="welcome-configure-llm"
          onClick={onConfigure}
          className="line-clamp-2 min-h-6 text-left text-[11px] leading-snug underline decoration-dotted underline-offset-2 hover:text-foreground"
        >
          {t("welcome.quickStart2")}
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
          className={`inline-flex min-h-6 w-fit items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${
            step === 2 ? "bg-primary text-primary-foreground" : "bg-muted text-foreground hover:bg-accent"
          }`}
        >
          {t("welcome.wizard.step3Tab")}
        </button>
        <span className="line-clamp-2 text-[11px] leading-snug">
          {t(novelMode ? "welcome.quickStart3" : "welcome.quickStart3Wiki")}
        </span>
      </li>
    </ol>
  )
}

function WizardFooter({
  step,
  onPrev,
  onNext,
  onSkip,
  onFinish,
}: {
  step: 0 | 1 | 2
  onPrev: () => void
  onNext: () => void
  onSkip: () => void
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
          className="inline-flex min-h-6 items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs disabled:cursor-not-allowed disabled:opacity-40 hover:bg-accent"
        >
          <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
          {t("welcome.wizard.prev")}
        </button>
        {step < 2 && (
          <button
            type="button"
            data-testid="welcome-wizard-next"
            onClick={onNext}
            className="inline-flex min-h-6 items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90"
          >
            {t("welcome.wizard.next")}
            <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
      </div>
      {step === 2 ? (
        <button
          type="button"
          data-testid="welcome-wizard-finish"
          onClick={onFinish}
          className="min-h-6 rounded-md bg-primary/10 px-2.5 py-1 text-xs font-medium text-primary hover:bg-primary/20"
        >
          {t("welcome.wizard.finishAndHide")}
        </button>
      ) : (
        <button
          type="button"
          data-testid="welcome-wizard-skip"
          onClick={onSkip}
          className="min-h-6 rounded-md px-2.5 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {t("welcome.wizard.skipAndHide")}
        </button>
      )}
    </div>
  )
}

function WizardCollapsedButton({ onExpand }: { onExpand: () => void }) {
  const { t } = useTranslation()
  return (
    <div className="flex justify-center">
      <button
        type="button"
        data-testid="welcome-wizard-expand"
        onClick={onExpand}
        className="inline-flex min-h-6 items-center gap-1.5 rounded-full border border-border bg-muted/30 px-3 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      >
        <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
        {t("welcome.wizard.expand")}
        <ChevronDown className="h-3 w-3" aria-hidden="true" />
      </button>
    </div>
  )
}

function WizardHeader({
  step,
  onReset,
  onCollapse,
}: {
  step: 0 | 1 | 2
  onReset: () => void
  onCollapse: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="flex items-start justify-between gap-2">
      <div>
        <div className="flex items-center gap-2 text-sm font-medium">
          <span>{t("welcome.wizard.title")}</span>
          <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[11px] text-primary">
            {t("welcome.wizard.stepProgress", { current: step + 1, total: 3 })}
          </span>
        </div>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {t("welcome.wizard.subtitle")}
        </p>
      </div>
      <div className="flex items-center gap-1">
        <button
          type="button"
          data-testid="welcome-wizard-reset"
          onClick={onReset}
          className="min-h-6 rounded px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {t("welcome.wizard.reset")}
        </button>
        <button
          type="button"
          data-testid="welcome-wizard-collapse"
          onClick={onCollapse}
          className="min-h-6 rounded px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {t("welcome.wizard.collapse")}
        </button>
      </div>
    </div>
  )
}

function resetWizardPreferencesInStorage(): void {
  if (typeof localStorage !== "undefined") {
    localStorage.removeItem(WELCOME_WIZARD_TONE_KEY)
    localStorage.removeItem(WELCOME_WIZARD_DEPTH_PROFILE_KEY)
  }
  restartOnboardingWizard()
  updateOnboardingFunnel((prev) => ({
    ...prev,
    selectedTone: "fantasy",
    selectedDepthProfile: "balanced_pro",
    forceExpand: true,
  }))
}

function saveWizardStepInStorage(next: 0 | 1 | 2): void {
  if (typeof localStorage !== "undefined") {
    localStorage.setItem(WELCOME_WIZARD_STEP_KEY, String(next))
  }
  updateOnboardingFunnel((prev) => ({
    ...prev,
    visitedSteps: prev.visitedSteps.includes(next)
      ? prev.visitedSteps
      : [...prev.visitedSteps, next],
  }))
}

function persistWizardDefaultsToStorage(
  tone: WriterGenreTone,
  depthProfile: WriterDepthProfileId,
): void {
  clearOnboardingForceExpand()
  if (typeof localStorage === "undefined") return
  if (!localStorage.getItem(WELCOME_WIZARD_TONE_KEY)) {
    localStorage.setItem(WELCOME_WIZARD_TONE_KEY, tone)
  }
  if (!localStorage.getItem(WELCOME_WIZARD_DEPTH_PROFILE_KEY)) {
    localStorage.setItem(WELCOME_WIZARD_DEPTH_PROFILE_KEY, depthProfile)
  }
}

function dismissWizardInStorage(kind: "complete" | "skip"): void {
  if (typeof localStorage !== "undefined") {
    localStorage.setItem(WELCOME_WIZARD_DISMISSED_KEY, "1")
  }
  if (kind === "complete") recordOnboardingCompleted()
  else recordOnboardingSkipped()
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
  const llmConfig = useWikiStore((s) => (s as { llmConfig?: Parameters<typeof assessLlmHealth>[0] } | undefined)?.llmConfig)
  const llmHealth = assessLlmHealth(llmConfig)
  const [localNovelMode, setLocalNovelMode] = useState(storeNovelMode)
  const [step, setStep] = useState<0 | 1 | 2>(readStoredStep)
  const [dismissed, setDismissed] = useState<boolean>(readStoredDismissed)
  const [initialForceExpand] = useState<boolean>(readOnboardingForceExpand)
  const [manualExpanded, setManualExpanded] = useState<boolean | null>(null)
  const [selectedTone, setSelectedTone] = useState<WriterGenreTone>(readStoredTone)
  const [selectedDepthProfile, setSelectedDepthProfile] = useState<WriterDepthProfileId>(
    readStoredDepthProfile,
  )

  const novelMode = setStoreNovelMode ? storeNovelMode : localNovelMode
  const isExpanded = manualExpanded ?? (initialForceExpand || (!dismissed && !hasRecentProjects))
  const configureAction = onConfigureLlm ?? onCreateProject

  useEffect(() => {
    if (isExpanded) ensureOnboardingFunnelStarted()
  }, [isExpanded])

  useEffect(() => {
    if (llmHealth.canWrite) recordOnboardingMilestone("llmConfiguredAt")
  }, [llmHealth.canWrite])

  const handleCreateProject = () => {
    persistWizardDefaultsToStorage(selectedTone, selectedDepthProfile)
    onCreateProject()
  }
  const handleOpenProject = () => {
    clearOnboardingForceExpand()
    onOpenProject()
  }
  const handleResetOnboarding = () => {
    resetWizardPreferencesInStorage()
    setStep(0)
    setDismissed(false)
    setManualExpanded(true)
    setSelectedTone("fantasy")
    setSelectedDepthProfile("balanced_pro")
    onToneChange?.("fantasy")
  }
  const persistStep = (next: 0 | 1 | 2) => {
    setStep(next)
    saveWizardStepInStorage(next)
  }
  const handleToneSelect = (tone: WriterGenreTone) => {
    setSelectedTone(tone)
    if (typeof localStorage !== "undefined") localStorage.setItem(WELCOME_WIZARD_TONE_KEY, tone)
    updateOnboardingFunnel((prev) => ({ ...prev, selectedTone: tone }))
    onToneChange?.(tone)
  }
  const handleDepthProfileSelect = (profileId: WriterDepthProfileId) => {
    setSelectedDepthProfile(profileId)
    if (typeof localStorage !== "undefined") localStorage.setItem(WELCOME_WIZARD_DEPTH_PROFILE_KEY, profileId)
    updateOnboardingFunnel((prev) => ({ ...prev, selectedDepthProfile: profileId }))
  }
  const handleModeSelect = (mode: boolean) => {
    setLocalNovelMode(mode)
    setStoreNovelMode?.(mode)
  }
  const handleFinishAndHide = () => {
    setDismissed(true)
    setManualExpanded(false)
    dismissWizardInStorage("complete")
  }
  const handleSkipAndHide = () => {
    setDismissed(true)
    setManualExpanded(false)
    dismissWizardInStorage("skip")
  }
  const handleCollapse = () => {
    setManualExpanded(false)
    clearOnboardingForceExpand()
    updateOnboardingFunnel((prev) => ({ ...prev, collapsedCount: prev.collapsedCount + 1, forceExpand: false }))
  }
  const handleExpand = () => {
    setDismissed(false)
    setManualExpanded(true)
    if (typeof localStorage !== "undefined") localStorage.removeItem(WELCOME_WIZARD_DISMISSED_KEY)
  }

  if (!isExpanded) {
    return <WizardCollapsedButton onExpand={handleExpand} />
  }

  return (
    <section
      data-testid="welcome-wizard"
      aria-label={t("welcome.wizard.title")}
      className="soft-card w-full p-4"
    >
      <WizardHeader step={step} onReset={handleResetOnboarding} onCollapse={handleCollapse} />

      <WizardQuickStartChecklist
        step={step}
        novelMode={novelMode}
        onSelectStep={persistStep}
        onCreateProject={handleCreateProject}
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
            onCreateProject={handleCreateProject}
            onOpenProject={handleOpenProject}
          />
        )}
        {step === 1 && (
          <WizardStep2Panel
            onConfigure={configureAction}
            llmCanWrite={llmHealth.canWrite}
            llmModel={llmConfig?.model}
          />
        )}
        {step === 2 && <WizardStep3Panel />}
      </div>

      <WizardFooter
        step={step}
        onPrev={() => persistStep((step - 1) as 0 | 1 | 2)}
        onNext={() => persistStep((step + 1) as 0 | 1 | 2)}
        onSkip={handleSkipAndHide}
        onFinish={handleFinishAndHide}
      />
    </section>
  )
}
