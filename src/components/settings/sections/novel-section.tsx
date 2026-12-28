// SPDX-License-Identifier: GPL-3.0-only

import { useEffect, useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Label } from "@/components/ui/label"
import { Button } from "@/components/ui/button"
import { TooltipProvider } from "@/components/ui/tooltip"
import { useWikiStore } from "@/stores/wiki-store"

import { persistNovelConfigPatch, NovelConfigPersistError } from "@/lib/novel/control-plane"
import { applyAntiAiTelemetryConsentOnProjectOpen, loadAntiAiTelemetryConsent, saveAntiAiTelemetryConsent } from "@/lib/novel/de-ai"
import { goldenCoverageOf, goldenKbShadowCases, runKbShadowArmsIfConsented } from "@/lib/novel/memory"
import { WritingPreferenceSection } from "./writing-preference-section"
import { NovelBaseSettingsSection } from "./novel-base-settings-section"
import { NovelModelRoutesSummaryCard } from "./novel-antigravity-hybrid-card"
import { NovelCollapsibleSection, NovelSettingTooltip, NovelSwitchRow } from "./novel-section-panels"
import {
  NovelCraftPresetPanel,
  TaskSkillChipPicker,
  useProjectAvailableWritingSkills,
} from "./novel-craft-preset-panel"
import type { UserSkill } from "@/lib/novel/skills"
import { NOVEL_GROUP_HEADING_CLASS } from "./novel-section-style"
import { CommitCsvInput, CommitNumberInput, CommitTextarea, CommitTextInput } from "../settings-widgets"
import type { SettingsDraft, DraftSetter } from "../settings-types"
import type {
  NovelConfig,
  RevisionFeedbackWindowConfig,
} from "@/stores/wiki-store"
import { TASK_PROMPT_KEYS } from "@/stores/wiki-store"
import { CONSENSUS_DEBATE_ROUNDS_MAX, CONSENSUS_DEBATE_ROUNDS_MIN } from "@/lib/novel-config-defaults"
import { toErrorMessage } from "@/lib/utils"
import { toast } from "@/lib/toast"

interface Props {
  draft: SettingsDraft
  setDraft: DraftSetter
}

interface KbShadowRunState {
  running: boolean
  written: number | null
  failed: number
  skipped: boolean
  error: string | null
}

const CONSENSUS_DIMENSION_KEYS = [
  "thrill",
  "consistency",
  "pacing",
  "character",
  "continuity",
  "pull",
] as const

function useNovelConfigUpdater({
  novelConfig,
  setDraft,
  projectId,
  projectPath,
  setNovelConfigStore,
}: {
  novelConfig: NovelConfig
  setDraft: DraftSetter
  projectId?: string
  projectPath?: string
  setNovelConfigStore: (config: Partial<NovelConfig>) => void
}) {
  // 最新草稿与串行队列：落盘失败回滚时以它为底，同时保证连续输入不会并发乱序覆盖
  const latestNovelConfigRef = useRef(novelConfig)
  const persistQueueRef = useRef<Promise<void>>(Promise.resolve())
  useEffect(() => {
    latestNovelConfigRef.current = novelConfig
  }, [novelConfig])

  return (patch: Partial<NovelConfig>) => {
    const prevConfig = latestNovelConfigRef.current
    const newConfig = { ...prevConfig, ...patch }
    latestNovelConfigRef.current = newConfig
    setDraft("novelConfig", newConfig)
    const run = async () => {
      try {
        // store 内存态与落盘统一由共享函数负责（逐键回滚语义唯一实现）
        await persistNovelConfigPatch({
          patch,
          prev: prevConfig,
          projectId,
          projectPath,
          apply: setNovelConfigStore,
        })
      } catch (err) {
        // 落盘失败：共享函数已按 patch 键集回滚 store，这里只同步 draft（UI 状态）
        const rollback = err instanceof NovelConfigPersistError ? err.rollback : {}
        const rolledBack = { ...latestNovelConfigRef.current, ...rollback }
        latestNovelConfigRef.current = rolledBack
        setDraft("novelConfig", rolledBack)
        toast.error(toErrorMessage(err))
      }
    }
    const next = persistQueueRef.current.then(run, run)
    persistQueueRef.current = next
    return next
  }
}

function useAntiAiTelemetryState(projectPath?: string) {
  const { t } = useTranslation()
  // F-34: 反 AI 遥测同意（app 级 store，不走 draft.novelConfig；null = 加载中）
  const [antiAiTelemetryConsent, setAntiAiTelemetryConsent] = useState<boolean | null>(null)
  const [consentError, setConsentError] = useState<string | null>(null)
  const [kbShadowRun, setKbShadowRun] = useState<KbShadowRunState>({
    running: false,
    written: null,
    failed: 0,
    skipped: false,
    error: null,
  })

  useEffect(() => {
    let cancelled = false
    loadAntiAiTelemetryConsent()
      .then((v) => { if (!cancelled) setAntiAiTelemetryConsent(v) })
      .catch(() => { if (!cancelled) setAntiAiTelemetryConsent(false) })
    return () => { cancelled = true }
  }, [])

  const toggleAntiAiTelemetryConsent = async () => {
    const next = !(antiAiTelemetryConsent === true)
    const prev = antiAiTelemetryConsent
    setAntiAiTelemetryConsent(next)
    setConsentError(null)
    try {
      await saveAntiAiTelemetryConsent(next)
    } catch (error) {
      setAntiAiTelemetryConsent(prev)
      setConsentError(toErrorMessage(error))
      return
    }
    try {
      if (projectPath) {
        await applyAntiAiTelemetryConsentOnProjectOpen(projectPath)
      }
    } catch (error) {
      // store 已写入 next，UI 保持 next；sink 半态由下次项目打开自愈
      setConsentError(toErrorMessage(error))
    }
  }

  const runKbShadowCollection = async () => {
    if (!projectPath) {
      setKbShadowRun({ running: false, written: null, failed: 0, skipped: false, error: t("novel.settings.kbShadowNoProject") })
      return
    }
    setKbShadowRun({ running: true, written: null, failed: 0, skipped: false, error: null })
    try {
      const result = await runKbShadowArmsIfConsented(
        projectPath,
        "golden34",
        goldenKbShadowCases(),
        undefined,
        undefined,
        goldenCoverageOf,
      )
      setKbShadowRun({
        running: false,
        written: result.written,
        failed: result.failed,
        skipped: result.skipped,
        error: null,
      })
    } catch (error) {
      setKbShadowRun({
        running: false,
        written: null,
        failed: 0,
        skipped: false,
        error: toErrorMessage(error),
      })
    }
  }

  return {
    antiAiTelemetryConsent,
    consentError,
    kbShadowRun,
    toggleAntiAiTelemetryConsent,
    runKbShadowCollection,
  }
}

function NovelConsensusSection({
  ids,
  novelConfig,
  updateNovelConfig,
}: {
  ids: string
  novelConfig: NovelConfig
  updateNovelConfig: (patch: Partial<NovelConfig>) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="space-y-3">
      <label className="flex min-h-6 cursor-pointer items-center gap-2">
        <input
          type="checkbox"
          className="h-4 w-4"
          checked={novelConfig.consensusEnabled}
          onChange={(e) => updateNovelConfig({ consensusEnabled: e.target.checked })}
        />
        <span className="text-sm">{t("novel.settings.consensusEnabled")}</span>
      </label>
      {novelConfig.consensusEnabled ? (
        <>
          <div className="space-y-2">
            <Label htmlFor={`${ids}-consensus-writing`} className="text-sm">{t("novel.settings.consensusWritingModels")}</Label>
            <CommitCsvInput
              id={`${ids}-consensus-writing`}
              className="w-full rounded-md border bg-transparent px-3 py-2 text-sm"
              placeholder="providerId/modelId, providerId/modelId"
              values={novelConfig.consensusWritingModels}
              onCommit={(next) => updateNovelConfig({ consensusWritingModels: next })}
            />
            <p className="text-xs leading-5 text-muted-foreground">{t("novel.settings.consensusWritingModelsHint")}</p>
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${ids}-consensus-rounds`} className="text-sm">{t("novel.settings.consensusDebateRounds")}</Label>
            <CommitNumberInput
              id={`${ids}-consensus-rounds`}
              min={CONSENSUS_DEBATE_ROUNDS_MIN}
              max={CONSENSUS_DEBATE_ROUNDS_MAX}
              value={novelConfig.consensusDebateRounds}
              onCommit={(n) => updateNovelConfig({ consensusDebateRounds: n })}
              className="w-24"
            />
          </div>
          <div role="group" aria-labelledby={`${ids}-consensus-review`} className="space-y-2">
            <span id={`${ids}-consensus-review`} className="block text-sm leading-none font-medium">
              {t("novel.settings.consensusReviewModels")}
            </span>
            {CONSENSUS_DIMENSION_KEYS.map((key) => (
              <div key={key} className="flex items-center gap-2">
                <Label
                  htmlFor={`${ids}-consensus-review-${key}`}
                  className="w-16 shrink-0 truncate text-xs font-normal text-muted-foreground"
                  title={t(`reviewCenter.dimension.${key}`)}
                >
                  {t(`reviewCenter.dimension.${key}`)}
                </Label>
                <CommitCsvInput
                  id={`${ids}-consensus-review-${key}`}
                  className="w-full rounded-md border bg-transparent px-3 py-2 text-sm"
                  placeholder="providerId/modelId, ..."
                  values={novelConfig.consensusReviewModels[key] ?? []}
                  onCommit={(next) =>
                    updateNovelConfig({
                      consensusReviewModels: {
                        ...novelConfig.consensusReviewModels,
                        [key]: next,
                      },
                    })
                  }
                />
              </div>
            ))}
            <p className="text-xs leading-5 text-muted-foreground">{t("novel.settings.consensusReviewModelsHint")}</p>
          </div>
        </>
      ) : null}
    </div>
  )
}

function NovelTaskCustomSection({
  ids,
  novelConfig,
  availableWritingSkills,
  maxContextSize,
  updateNovelConfig,
}: {
  ids: string
  novelConfig: NovelConfig
  availableWritingSkills: readonly UserSkill[]
  maxContextSize: number
  updateNovelConfig: (patch: Partial<NovelConfig>) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="space-y-3">
      {TASK_PROMPT_KEYS.map((key) => (
        <div key={key} className="space-y-1.5 rounded-md border p-3">
          <Label htmlFor={`${ids}-task-skill-${key}`} className="text-sm">
            {t(`novel.settings.taskCustom_${key}`)}
          </Label>
          <CommitCsvInput
            id={`${ids}-task-skill-${key}`}
            className="w-full rounded-md border bg-transparent px-3 py-2 text-sm"
            placeholder={t("novel.settings.taskCustomSkillPlaceholder")}
            values={novelConfig.taskSkillNames?.[key] ?? []}
            onCommit={(next) =>
              updateNovelConfig({
                taskSkillNames: {
                  ...novelConfig.taskSkillNames,
                  [key]: next,
                },
              })
            }
          />
          <TaskSkillChipPicker
            taskKey={key}
            selectedNames={novelConfig.taskSkillNames?.[key] ?? []}
            availableSkills={availableWritingSkills}
            windowTokens={maxContextSize}
            onChange={(nextNames) =>
              updateNovelConfig({
                taskSkillNames: {
                  ...novelConfig.taskSkillNames,
                  [key]: nextNames,
                },
              })
            }
          />
          <CommitTextarea
            rows={2}
            aria-label={t("novel.settings.taskCustomPromptAria", { task: t(`novel.settings.taskCustom_${key}`) })}
            className="w-full rounded-md border bg-transparent px-3 py-2 text-sm"
            placeholder={t("novel.settings.taskCustomPromptPlaceholder")}
            value={novelConfig.taskPrompts?.[key]?.extra ?? ""}
            onCommit={(next) =>
              updateNovelConfig({
                taskPrompts: {
                  ...novelConfig.taskPrompts,
                  [key]: { extra: next },
                },
              })
            }
          />
        </div>
      ))}
    </div>
  )
}

function NovelFeedbackWindowSection({
  ids,
  config,
  onChange,
}: {
  ids: string
  config: RevisionFeedbackWindowConfig
  onChange: (next: RevisionFeedbackWindowConfig) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="grid gap-4">
        <div className="space-y-2">
          <div className="flex items-center gap-1.5">
            <Label htmlFor={`${ids}-lookback`}>
              {t("settings.sections.novel.feedbackWindow.lookbackChapterCount")}
            </Label>
            <NovelSettingTooltip tipKey="feedbackWindowLookbackChapterCountHelp" />
          </div>
          <CommitNumberInput
            id={`${ids}-lookback`}
            min={0}
            max={Number.MAX_SAFE_INTEGER}
            value={config.lookbackChapterCount}
            describedBy={`${ids}-lookback-hint`}
            onCommit={(n) => onChange({ ...config, lookbackChapterCount: n })}
            className="w-24"
          />
          <p id={`${ids}-lookback-hint`} className="text-xs text-muted-foreground">
            {t("settings.sections.novel.feedbackWindow.lookbackChapterCountHint")}
          </p>
        </div>

        <NovelSwitchRow
          label={t("settings.sections.novel.feedbackWindow.currentChapterIncludeShouldImprove")}
          tipKey="feedbackWindowCurrentChapterIncludeShouldImproveHelp"
          hint={t("settings.sections.novel.feedbackWindow.currentChapterIncludeShouldImproveHint")}
          checked={config.currentChapterIncludeShouldImprove}
          onChange={() => onChange({ ...config, currentChapterIncludeShouldImprove: !config.currentChapterIncludeShouldImprove })}
        />

        <NovelSwitchRow
          label={t("settings.sections.novel.feedbackWindow.previousChapterCarryEnabled")}
          tipKey="feedbackWindowPreviousChapterCarryEnabledHelp"
          hint={t("settings.sections.novel.feedbackWindow.previousChapterCarryEnabledHint")}
          checked={config.previousChapterCarryEnabled}
          onChange={() => onChange({ ...config, previousChapterCarryEnabled: !config.previousChapterCarryEnabled })}
        />

        <NovelSwitchRow
          label={t("settings.sections.novel.feedbackWindow.lookbackIncludeMustFixOnly")}
          tipKey="feedbackWindowLookbackIncludeMustFixOnlyHelp"
          hint={t("settings.sections.novel.feedbackWindow.lookbackIncludeMustFixOnlyHint")}
          checked={config.lookbackIncludeMustFixOnly}
          onChange={() => onChange({ ...config, lookbackIncludeMustFixOnly: !config.lookbackIncludeMustFixOnly })}
        />
    </div>
  )
}

function NovelSpellingConventionSection({
  ids,
  novelConfig,
  updateNovelConfig,
}: {
  ids: string
  novelConfig: NovelConfig
  updateNovelConfig: (patch: Partial<NovelConfig>) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="grid gap-4">
        <div className="space-y-2">
          <div className="flex items-center gap-1.5">
            <Label htmlFor={`${ids}-spelling-dialoguePunctuationStyle`}>
              {t("settings.sections.novel.spellingConvention.dialoguePunctuationStyle")}
            </Label>
            <NovelSettingTooltip tipKey="spellingConventionDialoguePunctuationStyleHint" />
          </div>
          <CommitTextInput
            id={`${ids}-spelling-dialoguePunctuationStyle`}
            value={novelConfig.dialoguePunctuationStyle}
            onCommit={(next) => updateNovelConfig({ dialoguePunctuationStyle: next })}
            placeholder={t("settings.sections.novel.spellingConvention.dialoguePunctuationPlaceholder")}
            className="w-full"
          />
        </div>
        <div className="space-y-2">
          <div className="flex items-center gap-1.5">
            <Label htmlFor={`${ids}-spelling-paragraphIndent`}>
              {t("settings.sections.novel.spellingConvention.paragraphIndent")}
            </Label>
            <NovelSettingTooltip tipKey="spellingConventionParagraphIndentHint" />
          </div>
          <CommitTextInput
            id={`${ids}-spelling-paragraphIndent`}
            value={novelConfig.paragraphIndent}
            onCommit={(next) => updateNovelConfig({ paragraphIndent: next })}
            placeholder={t("settings.sections.novel.spellingConvention.paragraphIndentPlaceholder")}
            className="w-full"
          />
        </div>
        <div className="space-y-2">
          <div className="flex items-center gap-1.5">
            <Label htmlFor={`${ids}-spelling-quoteConvention`}>
              {t("settings.sections.novel.spellingConvention.quoteConvention")}
            </Label>
            <NovelSettingTooltip tipKey="spellingConventionQuoteConventionHint" />
          </div>
          <CommitTextInput
            id={`${ids}-spelling-quoteConvention`}
            value={novelConfig.quoteConvention}
            onCommit={(next) => updateNovelConfig({ quoteConvention: next })}
            placeholder={t("settings.sections.novel.spellingConvention.quoteConventionPlaceholder")}
            className="w-full"
          />
        </div>
    </div>
  )
}

function NovelAntiAiTelemetrySection({
  antiAiTelemetryConsent,
  consentError,
  kbShadowRun,
  onToggleConsent,
  onRunKbShadow,
}: {
  antiAiTelemetryConsent: boolean | null
  consentError: string | null
  kbShadowRun: KbShadowRunState
  onToggleConsent: () => Promise<void>
  onRunKbShadow: () => Promise<void>
}) {
  const { t } = useTranslation()
  return (
    <div className="grid gap-4">
        <NovelSwitchRow
          label={t("novel.settings.antiAiTelemetryConsent")}
          tipKey="antiAiTelemetryConsentHint"
          checked={antiAiTelemetryConsent === true}
          onChange={() => { void onToggleConsent() }}
        />
        {consentError ? (
          <p className="text-xs text-destructive">
            {t("novel.settings.antiAiTelemetryConsentError", { message: consentError })}
          </p>
        ) : null}
        <div className="space-y-2">
          <div className="flex items-center gap-1.5">
            <h4 className="text-sm leading-none font-medium">{t("novel.settings.kbShadowCollectionSection")}</h4>
            <NovelSettingTooltip tipKey="kbShadowCollectionHint" />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={kbShadowRun.running}
              onClick={() => { void onRunKbShadow() }}
            >
              {t("novel.settings.kbShadowRunButton")}
            </Button>
            {kbShadowRun.running ? (
              <span className="text-xs text-muted-foreground">{t("novel.settings.kbShadowRunning")}</span>
            ) : null}
          </div>
          {kbShadowRun.skipped ? (
            <p className="text-xs text-muted-foreground">{t("novel.settings.kbShadowSkipped")}</p>
          ) : null}
          {kbShadowRun.written !== null && !kbShadowRun.skipped ? (
            <p className="text-xs text-muted-foreground">
              {t("novel.settings.kbShadowDone", { written: kbShadowRun.written, failed: kbShadowRun.failed })}
            </p>
          ) : null}
          {kbShadowRun.error ? (
            <p className="text-xs text-destructive">
              {t("novel.settings.kbShadowError", { message: kbShadowRun.error })}
            </p>
          ) : null}
        </div>
    </div>
  )
}

function NovelAdvancedCollapsibleSections({
  ids,
  draft,
  setDraft,
  project,
  availableWritingSkills,
  maxContextSize,
  updateNovelConfig,
  setNovelConfigStore,
  antiAiTelemetryConsent,
  consentError,
  kbShadowRun,
  toggleAntiAiTelemetryConsent,
  runKbShadowCollection,
}: {
  ids: string
  draft: SettingsDraft
  setDraft: DraftSetter
  project: { id?: string; path?: string } | null
  availableWritingSkills: readonly UserSkill[]
  maxContextSize: number
  updateNovelConfig: (patch: Partial<NovelConfig>) => void
  setNovelConfigStore: (config: Partial<NovelConfig>) => void
  antiAiTelemetryConsent: boolean | null
  consentError: string | null
  kbShadowRun: KbShadowRunState
  toggleAntiAiTelemetryConsent: () => Promise<void>
  runKbShadowCollection: () => Promise<void>
}) {
  const { t } = useTranslation()
  return (
    <>
      {/* 多模型共识（consensus feature）：默认折叠，关闭时零行为变更 */}
      <NovelCollapsibleSection
        testId="novel-section-consensus"
        title={t("novel.settings.consensusTitle")}
        description={t("novel.settings.consensusSummary")}
        tooltip={<NovelSettingTooltip tipKey="consensusHelp" />}
      >
        <NovelConsensusSection
          ids={ids}
          novelConfig={draft.novelConfig}
          updateNovelConfig={updateNovelConfig}
        />
      </NovelCollapsibleSection>

      {/* Phase 3：流派工艺预设（4 文件原子事务 + 围栏提示合并 + 一键回滚） */}
      <NovelCollapsibleSection
        testId="novel-section-craft-preset"
        title={t("novel.craftPreset.title")}
        description={t("novel.craftPreset.description")}
        badge={
          draft.novelConfig.activeCraftPresetId ? (
            <span className="rounded-full bg-primary/10 px-2.5 py-0.5 text-xs font-medium text-primary">
              {t("novel.craftPreset.activeBadge", { id: draft.novelConfig.activeCraftPresetId })}
            </span>
          ) : undefined
        }
      >
        <NovelCraftPresetPanel
          hideHeader
          projectPath={project?.path}
          novelConfig={draft.novelConfig}
          availableSkills={availableWritingSkills}
          windowTokens={maxContextSize}
          onPresetApplied={(nextCfg) => {
            setDraft("novelConfig", nextCfg)
            setNovelConfigStore(nextCfg)
          }}
          onRollbackApplied={async () => {
            const { loadNovelConfig } = await import("@/lib/project-store")
            const reloaded = await loadNovelConfig(project?.id, project?.path)
            if (reloaded) {
              setDraft("novelConfig", reloaded)
              setNovelConfigStore(reloaded)
            }
          }}
        />
      </NovelCollapsibleSection>

      {/* 任务提示词与技能（task customization）：默认折叠，空=行为与现状一致 */}
      <NovelCollapsibleSection
        testId="novel-section-task-custom"
        title={t("novel.settings.taskCustomTitle")}
        description={t("novel.settings.taskCustomSummary")}
        tooltip={<NovelSettingTooltip tipKey="taskCustomHelp" />}
      >
        <NovelTaskCustomSection
          ids={ids}
          novelConfig={draft.novelConfig}
          availableWritingSkills={availableWritingSkills}
          maxContextSize={maxContextSize}
          updateNovelConfig={updateNovelConfig}
        />
      </NovelCollapsibleSection>

      <NovelCollapsibleSection
        testId="novel-section-feedback-window"
        title={t("settings.sections.novel.feedbackWindow.title")}
        description={t("novel.settings.feedbackWindowSummary")}
      >
        <NovelFeedbackWindowSection
          ids={ids}
          config={draft.revisionFeedbackWindowConfig}
          onChange={(next) => setDraft("revisionFeedbackWindowConfig", next)}
        />
      </NovelCollapsibleSection>

      {/* F-011: Voice Preservation 第一层 — spelling convention 全局拼写约定 */}
      <NovelCollapsibleSection
        testId="novel-section-spelling-convention"
        title={t("settings.sections.novel.spellingConvention.title")}
        description={t("settings.sections.novel.spellingConvention.description")}
      >
        <NovelSpellingConventionSection
          ids={ids}
          novelConfig={draft.novelConfig}
          updateNovelConfig={updateNovelConfig}
        />
      </NovelCollapsibleSection>

      {/* F-34: 反 AI 遥测显式同意（app 级 store，不走 draft.novelConfig） */}
      <NovelCollapsibleSection
        testId="novel-section-anti-ai-telemetry"
        title={t("settings.sections.novel.antiAiTelemetry.title")}
        description={t("settings.sections.novel.antiAiTelemetry.description")}
      >
        <NovelAntiAiTelemetrySection
          antiAiTelemetryConsent={antiAiTelemetryConsent}
          consentError={consentError}
          kbShadowRun={kbShadowRun}
          onToggleConsent={toggleAntiAiTelemetryConsent}
          onRunKbShadow={runKbShadowCollection}
        />
      </NovelCollapsibleSection>

      <NovelCollapsibleSection
        testId="novel-section-writing-preference"
        title={t("settings.sections.novel.writingPreference.title")}
        description={t("settings.sections.novel.writingPreference.description", {
          defaultValue: "Manually configure personalized review scoring weights and de-AI writing preferences for this project.",
        })}
      >
        <WritingPreferenceSection hideHeader />
      </NovelCollapsibleSection>
    </>
  )
}

export function NovelSection({ draft, setDraft }: Props) {
  const { t } = useTranslation()
  const setNovelConfigStore = useWikiStore((s) => s.setNovelConfig)
  const storeNovelConfig = useWikiStore((s) => s.novelConfig)
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const embeddingConfig = useWikiStore((s) => s.embeddingConfig)
  const providerConfigs = useWikiStore((s) => s.providerConfigs)
  const defaultLlmModel = useWikiStore((s) => s.defaultLlmModel) ?? ""
  const aiChatModel = useWikiStore((s) => s.aiChatModel)
  const project = useWikiStore((s) => s.project)
  const setActiveSettingsCategory = useWikiStore((s) => s.setActiveSettingsCategory)

  const ids = useId()
  const availableWritingSkills = useProjectAvailableWritingSkills(project?.path)
  const updateNovelConfig = useNovelConfigUpdater({
    novelConfig: draft.novelConfig,
    setDraft,
    projectId: project?.id,
    projectPath: project?.path,
    setNovelConfigStore,
  })
  const {
    antiAiTelemetryConsent,
    consentError,
    kbShadowRun,
    toggleAntiAiTelemetryConsent,
    runKbShadowCollection,
  } = useAntiAiTelemetryState(project?.path)

  return (
    <TooltipProvider>
      <div className="space-y-6">
        <div>
          <h2 className="text-xl font-semibold">
            {t("settings.sections.novel.title")}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("settings.sections.novel.description")}
          </p>
        </div>

        <NovelModelRoutesSummaryCard
          llmConfig={llmConfig}
          novelConfig={storeNovelConfig ?? draft.novelConfig}
          embeddingConfig={embeddingConfig}
          providerConfigs={providerConfigs}
          aiChatModel={aiChatModel}
          defaultLlmModel={defaultLlmModel}
          onOpenModelRoutes={() => setActiveSettingsCategory?.("llm")}
        />

        <div className="space-y-2">
          <h3 className={NOVEL_GROUP_HEADING_CLASS}>{t("novel.settings.title")}</h3>
          <div className="grid gap-4 rounded-lg border p-4">
            <NovelBaseSettingsSection
              draft={draft}
              setDraft={setDraft}
              updateNovelConfig={updateNovelConfig}
            />
          </div>
        </div>

        <NovelAdvancedCollapsibleSections
          ids={ids}
          draft={draft}
          setDraft={setDraft}
          project={project}
          availableWritingSkills={availableWritingSkills}
          maxContextSize={llmConfig.maxContextSize}
          updateNovelConfig={updateNovelConfig}
          setNovelConfigStore={setNovelConfigStore}
          antiAiTelemetryConsent={antiAiTelemetryConsent}
          consentError={consentError}
          kbShadowRun={kbShadowRun}
          toggleAntiAiTelemetryConsent={toggleAntiAiTelemetryConsent}
          runKbShadowCollection={runKbShadowCollection}
        />
      </div>
    </TooltipProvider>
  )
}
