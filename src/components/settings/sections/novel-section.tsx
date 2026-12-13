// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { useEffect, useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Label } from "@/components/ui/label"
import { Button } from "@/components/ui/button"
import { TooltipProvider } from "@/components/ui/tooltip"
import { useWikiStore } from "@/stores/wiki-store"

import { persistNovelConfigPatch, NovelConfigPersistError } from "@/lib/novel/control-plane"
import { applyAntiAiTelemetryConsentOnProjectOpen, loadAntiAiTelemetryConsent, saveAntiAiTelemetryConsent } from "@/lib/novel/de-ai"
import { goldenCoverageOf, goldenKbShadowCases, runKbShadowArmsIfConsented } from "@/lib/novel/memory"
import { NOVEL_ROLE_TEMPERATURES, testNovelModel } from "@/lib/novel/tools"
import type { TestableNovelModelTask } from "@/lib/novel/tools"
import { ChatModelSelector } from "@/components/chat/chat-model-selector"
import { WritingPreferenceSection } from "./writing-preference-section"
import { NovelBaseSettingsSection } from "./novel-base-settings-section"
import {
  NovelAntigravityHybridCard,
  NovelReviewAntigravityNotice,
  openAntigravityAcpReviewerSlot,
  resolveFirstSavedModelKey,
} from "./novel-antigravity-hybrid-card"
import { NovelSettingTooltip, NovelSwitchRow } from "./novel-section-panels"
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
  EmbeddingConfig,
  LlmConfig,
  NovelConfig,
  ProviderConfigs,
  RevisionFeedbackWindowConfig,
  SettingsCategoryId,
} from "@/stores/wiki-store"
import { TASK_PROMPT_KEYS } from "@/stores/wiki-store"
import { CONSENSUS_DEBATE_ROUNDS_MAX, CONSENSUS_DEBATE_ROUNDS_MIN } from "@/lib/novel-config-defaults"
import { toErrorMessage } from "@/lib/utils"
import { toast } from "@/lib/toast"

interface Props {
  draft: SettingsDraft
  setDraft: DraftSetter
}

type ModelFieldKey =
  | "reviewModel"
  | "summaryModel"
  | "extractModel"
  | "plannerModel"
  | "polishModel"
  | "canonAuditModel"

interface ModelTestState {
  loading: boolean
  message: string
  success: boolean
}

type ModelTestStates = Record<TestableNovelModelTask, ModelTestState | undefined>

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

const MODEL_ITEMS: ReadonlyArray<{
  task: TestableNovelModelTask
  field: ModelFieldKey
  wrapperClassName: string
}> = [
  { task: "review", field: "reviewModel", wrapperClassName: "space-y-2" },
  { task: "summary", field: "summaryModel", wrapperClassName: "space-y-2" },
  {
    task: "extract",
    field: "extractModel",
    wrapperClassName: "space-y-2 rounded-md border border-primary/30 bg-primary/5 p-3",
  },
]

const OPTIONAL_ROLE_MODEL_ITEMS: ReadonlyArray<{
  task: TestableNovelModelTask
  field: ModelFieldKey
  temperature: number
  followLabelKey: string
}> = [
  {
    task: "planner",
    field: "plannerModel",
    temperature: NOVEL_ROLE_TEMPERATURES.planner,
    followLabelKey: "novel.settings.followChatModel",
  },
  {
    task: "polish",
    field: "polishModel",
    temperature: NOVEL_ROLE_TEMPERATURES.polish,
    followLabelKey: "novel.settings.followChatModel",
  },
  {
    task: "canon_audit",
    field: "canonAuditModel",
    temperature: NOVEL_ROLE_TEMPERATURES.canon_audit,
    followLabelKey: "novel.settings.followReviewModel",
  },
]

const INITIAL_TEST_STATES: ModelTestStates = {
  writing: undefined,
  review: undefined,
  summary: undefined,
  extract: undefined,
  planner: undefined,
  polish: undefined,
  canon_audit: undefined,
}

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

function useNovelModelTester(llmConfig: LlmConfig, novelConfig: NovelConfig) {
  const { t } = useTranslation()
  const [testStates, setTestStates] = useState<ModelTestStates>(INITIAL_TEST_STATES)

  const runModelTest = async (task: TestableNovelModelTask) => {
    setTestStates((prev) => ({
      ...prev,
      [task]: {
        loading: true,
        message: t("novel.settings.testingModel"),
        success: false,
      },
    }))

    try {
      const result = await testNovelModel(llmConfig, novelConfig, task)
      const suffix = result.usedFallbackModel
        ? task === "canon_audit" && Boolean(novelConfig.reviewModel?.trim())
          ? t("novel.settings.testUsingReviewModel", { model: result.model })
          : t("novel.settings.testUsingDefaultMainModel", { model: result.model })
        : t("novel.settings.testUsingCurrentModel", { model: result.model })
      setTestStates((prev) => ({
        ...prev,
        [task]: {
          loading: false,
          message: `${t("novel.settings.testSuccess")} ${suffix}`,
          success: true,
        },
      }))
    } catch (error) {
      setTestStates((prev) => ({
        ...prev,
        [task]: {
          loading: false,
          message: t("novel.settings.testFailed", {
            message: toErrorMessage(error),
          }),
          success: false,
        },
      }))
    }
  }

  return { testStates, runModelTest }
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

function NovelModelOverrideRow({
  ids,
  task,
  field,
  modelValue,
  fallbackInit,
  followLabelKey,
  temperature,
  extraHintKey,
  wrapperClassName,
  testId,
  extraFooter,
  state,
  onUpdateConfig,
  onRunTest,
}: {
  ids: string
  task: TestableNovelModelTask
  field: ModelFieldKey
  modelValue: string
  fallbackInit: string
  followLabelKey: string
  temperature?: number
  extraHintKey?: string
  wrapperClassName: string
  testId?: string
  extraFooter?: React.ReactNode
  state: ModelTestState | undefined
  onUpdateConfig: (patch: Partial<NovelConfig>) => void
  onRunTest: (task: TestableNovelModelTask) => void
}) {
  const { t } = useTranslation()
  const isFollowing = !modelValue
  const displayValue = isFollowing ? "" : modelValue
  const modelLabelId = `${ids}-${field}`

  return (
    <div
      data-testid={testId}
      role="group"
      aria-labelledby={modelLabelId}
      className={wrapperClassName}
    >
      <div className="flex items-center gap-1.5">
        <span id={modelLabelId} className="text-sm leading-none font-medium">
          {t(`novel.settings.${field}`)}
        </span>
        {temperature !== undefined ? (
          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
            {t("novel.settings.roleTempTag", { temp: temperature })}
          </span>
        ) : null}
        <NovelSettingTooltip tipKey={`${field}Hint`} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-2">
          <label className="flex min-h-6 cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={isFollowing}
              onChange={(e) => {
                onUpdateConfig({
                  [field]: e.target.checked ? "" : fallbackInit,
                } as Partial<NovelConfig>)
              }}
              className="h-4 w-4"
            />
            <span className="text-sm">{t(followLabelKey)}</span>
          </label>
          <ChatModelSelector
            value={displayValue}
            onChange={(model) => onUpdateConfig({ [field]: model } as Partial<NovelConfig>)}
            disabled={isFollowing}
          />
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={state?.loading}
          onClick={() => onRunTest(task)}
        >
          {state?.loading ? t("novel.settings.testingModel") : t("novel.settings.testModel")}
        </Button>
      </div>
      {extraHintKey ? (
        <p className="text-xs leading-5 text-muted-foreground">{t(extraHintKey)}</p>
      ) : null}
      {extraFooter}
      {state?.message ? (
        <p className={`text-xs ${state.success ? "text-success-foreground" : "text-destructive"}`}>
          {state.message}
        </p>
      ) : null}
    </div>
  )
}

function NovelRoleTempLocksCard({ ids }: { ids: string }) {
  const { t } = useTranslation()
  return (
    <div
      data-testid="novel-role-temp-locks"
      role="region"
      aria-labelledby={`${ids}-role-temp-locks`}
      className="space-y-1.5 rounded-md border bg-muted/30 p-3"
    >
      <h4 id={`${ids}-role-temp-locks`} className="text-sm font-medium">
        {t("novel.settings.roleTempLockTitle")}
      </h4>
      <p className="text-xs leading-5 text-muted-foreground">
        {t("novel.settings.roleTempLockHint")}
      </p>
      <div className="flex flex-wrap gap-1.5 font-mono text-xs">
        <span
          data-testid="novel-role-temp-planner"
          className="rounded border bg-background px-2 py-0.5 text-foreground"
        >
          {t("novel.settings.roleTempBadgePlanner", { temp: NOVEL_ROLE_TEMPERATURES.planner })}
        </span>
        <span
          data-testid="novel-role-temp-writing"
          className="rounded border bg-background px-2 py-0.5 text-foreground"
        >
          {t("novel.settings.roleTempBadgeWriting", { temp: NOVEL_ROLE_TEMPERATURES.writing })}
        </span>
        <span
          data-testid="novel-role-temp-polish"
          className="rounded border bg-background px-2 py-0.5 text-foreground"
        >
          {t("novel.settings.roleTempBadgePolish", { temp: NOVEL_ROLE_TEMPERATURES.polish })}
        </span>
        <span
          data-testid="novel-role-temp-review"
          className="rounded border bg-background px-2 py-0.5 text-foreground"
        >
          {t("novel.settings.roleTempBadgeReviewAudit", { temp: NOVEL_ROLE_TEMPERATURES.review })}
        </span>
      </div>
    </div>
  )
}

function NovelCoreSettingsGroup({
  ids,
  draft,
  setDraft,
  llmConfig,
  embeddingConfig,
  providerConfigs,
  defaultLlmModel,
  aiChatModel,
  hasProject,
  testStates,
  updateNovelConfig,
  runModelTest,
  onOpenSettingsCategory,
  onOpenAntigravityReviewer,
}: {
  ids: string
  draft: SettingsDraft
  setDraft: DraftSetter
  llmConfig: LlmConfig
  embeddingConfig?: Partial<EmbeddingConfig> | null
  providerConfigs?: ProviderConfigs | null
  defaultLlmModel: string
  aiChatModel: string
  hasProject: boolean
  testStates: ModelTestStates
  updateNovelConfig: (patch: Partial<NovelConfig>) => Promise<void>
  runModelTest: (task: TestableNovelModelTask) => Promise<void>
  onOpenSettingsCategory: (category: SettingsCategoryId) => void
  onOpenAntigravityReviewer: () => void
}) {
  const { t } = useTranslation()
  const firstSavedModelKey = resolveFirstSavedModelKey(providerConfigs)
  return (
    <div className="space-y-2">
      <h3 className={NOVEL_GROUP_HEADING_CLASS}>{t("novel.settings.title")}</h3>
      <div className="grid gap-4 rounded-lg border p-4">
        <NovelBaseSettingsSection draft={draft} setDraft={setDraft} updateNovelConfig={updateNovelConfig} />

        <NovelAntigravityHybridCard
          llmConfig={llmConfig}
          novelConfig={draft.novelConfig}
          embeddingConfig={embeddingConfig}
          providerConfigs={providerConfigs}
          defaultLlmModel={defaultLlmModel}
          aiChatModel={aiChatModel}
          hasProject={hasProject}
          onUpdateNovelConfig={(patch) => void updateNovelConfig(patch)}
          onOpenSettingsCategory={onOpenSettingsCategory}
          onOpenAntigravityReviewer={onOpenAntigravityReviewer}
        />

        {MODEL_ITEMS.map((item) => (
          <NovelModelOverrideRow
            key={item.task}
            ids={ids}
            task={item.task}
            field={item.field}
            modelValue={draft.novelConfig[item.field] || ""}
            fallbackInit={aiChatModel?.trim() || firstSavedModelKey || " "}
            followLabelKey="novel.settings.followChatModel"
            extraHintKey={item.task === "extract" ? "novel.settings.extractModelHint" : undefined}
            extraFooter={
              item.task === "review" ? (
                <NovelReviewAntigravityNotice
                  hasProject={hasProject}
                  reviewBeforeSave={Boolean(draft.novelConfig.reviewBeforeSave)}
                  onOpenAntigravityReviewer={onOpenAntigravityReviewer}
                  onOpenExternalControl={() => onOpenSettingsCategory("external-control")}
                  onDisableReviewBeforeSave={() => void updateNovelConfig({ reviewBeforeSave: false })}
                />
              ) : item.task === "extract" ? (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                    data-testid="novel-extract-open-embedding"
                    onClick={() => onOpenSettingsCategory("embedding")}
                  >
                    {t("novel.modelRoutes.openEmbeddingSettingsShort", {
                      defaultValue: "前往向量检索设置",
                    })}
                  </Button>
                </div>
              ) : null
            }
            wrapperClassName={item.wrapperClassName}
            state={testStates[item.task]}
            onUpdateConfig={updateNovelConfig}
            onRunTest={runModelTest}
          />
        ))}

        <NovelRoleTempLocksCard ids={ids} />

        <div className="space-y-3 border-t pt-3">
          <div className="space-y-1">
            <h4 className="text-sm font-medium">{t("novel.settings.optionalRoleModelsTitle")}</h4>
            <p className="text-xs leading-5 text-muted-foreground">
              {t("novel.settings.optionalRoleModelsHint")}
            </p>
          </div>
          {OPTIONAL_ROLE_MODEL_ITEMS.map((item) => {
            const fallbackInit =
              item.task === "canon_audit"
                ? draft.novelConfig.reviewModel?.trim() || aiChatModel?.trim() || firstSavedModelKey || " "
                : aiChatModel?.trim() || firstSavedModelKey || " "
            return (
              <NovelModelOverrideRow
                key={item.task}
                ids={ids}
                task={item.task}
                field={item.field}
                modelValue={draft.novelConfig[item.field] || ""}
                fallbackInit={fallbackInit}
                followLabelKey={item.followLabelKey}
                temperature={item.temperature}
                wrapperClassName="space-y-2"
                testId={`novel-optional-role-${item.task}`}
                state={testStates[item.task]}
                onUpdateConfig={updateNovelConfig}
                onRunTest={runModelTest}
              />
            )
          })}
        </div>
      </div>
    </div>
  )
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
    <div className="space-y-3 rounded-lg border p-4">
      <div className="flex items-center gap-1.5">
        <h3 className={NOVEL_GROUP_HEADING_CLASS}>{t("novel.settings.consensusTitle")}</h3>
        <NovelSettingTooltip tipKey="consensusHelp" />
      </div>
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
    <div className="space-y-3 rounded-lg border p-4">
      <div className="flex items-center gap-1.5">
        <h3 className={NOVEL_GROUP_HEADING_CLASS}>{t("novel.settings.taskCustomTitle")}</h3>
        <NovelSettingTooltip tipKey="taskCustomHelp" />
      </div>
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
            aria-label={t("novel.settings.taskCustomPromptAria", {
              task: t(`novel.settings.taskCustom_${key}`),
              defaultValue: "{{task}} 附加提示词",
            })}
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
    <div className="space-y-2">
      <h3 className={NOVEL_GROUP_HEADING_CLASS}>
        {t("settings.sections.novel.feedbackWindow.title", {
          defaultValue: "修改反馈窗口",
        })}
      </h3>
      <div className="grid gap-4 rounded-lg border p-4">
        <div className="space-y-2">
          <div className="flex items-center gap-1.5">
            <Label htmlFor={`${ids}-lookback`}>
              {t("settings.sections.novel.feedbackWindow.lookbackChapterCount", {
                defaultValue: "回溯章节数量",
              })}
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
            {t("settings.sections.novel.feedbackWindow.lookbackChapterCountHint", {
              defaultValue: "将多少章前序章节折叠回当前写作上下文。",
            })}
          </p>
        </div>

        <NovelSwitchRow
          label={t("settings.sections.novel.feedbackWindow.currentChapterIncludeShouldImprove", { defaultValue: "包含当前章节改进建议" })}
          tipKey="feedbackWindowCurrentChapterIncludeShouldImproveHelp"
          hint={t("settings.sections.novel.feedbackWindow.currentChapterIncludeShouldImproveHint", {
            defaultValue: "关闭后，当前章节仅贡献必须修复项和延续指示。",
          })}
          checked={config.currentChapterIncludeShouldImprove}
          onChange={() => onChange({ ...config, currentChapterIncludeShouldImprove: !config.currentChapterIncludeShouldImprove })}
        />

        <NovelSwitchRow
          label={t("settings.sections.novel.feedbackWindow.previousChapterCarryEnabled", { defaultValue: "读取上一章延续事项" })}
          tipKey="feedbackWindowPreviousChapterCarryEnabledHelp"
          hint={t("settings.sections.novel.feedbackWindow.previousChapterCarryEnabledHint", {
            defaultValue: "关闭后，上一章的延续事项不会注入当前上下文。",
          })}
          checked={config.previousChapterCarryEnabled}
          onChange={() => onChange({ ...config, previousChapterCarryEnabled: !config.previousChapterCarryEnabled })}
        />

        <NovelSwitchRow
          label={t("settings.sections.novel.feedbackWindow.lookbackIncludeMustFixOnly", { defaultValue: "回溯章节仅保留必须修复项" })}
          tipKey="feedbackWindowLookbackIncludeMustFixOnlyHelp"
          hint={t("settings.sections.novel.feedbackWindow.lookbackIncludeMustFixOnlyHint", {
            defaultValue: "关闭后，回溯章节也贡献改进建议。",
          })}
          checked={config.lookbackIncludeMustFixOnly}
          onChange={() => onChange({ ...config, lookbackIncludeMustFixOnly: !config.lookbackIncludeMustFixOnly })}
        />
      </div>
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
    <div className="space-y-2">
      <h3 className={NOVEL_GROUP_HEADING_CLASS}>
        {t("settings.sections.novel.spellingConvention.title", {
          defaultValue: "拼写约定（Voice Preservation）",
        })}
      </h3>
      <p className="text-xs text-muted-foreground">
        {t("settings.sections.novel.spellingConvention.description", {
          defaultValue: "全局拼写约定，作为 Voice Preservation 三层映射的第一层。",
        })}
      </p>
      <div className="grid gap-4 rounded-lg border p-4">
        <div className="space-y-2">
          <div className="flex items-center gap-1.5">
            <Label htmlFor={`${ids}-spelling-dialoguePunctuationStyle`}>
              {t("settings.sections.novel.spellingConvention.dialoguePunctuationStyle", {
                defaultValue: "对话标点风格",
              })}
            </Label>
            <NovelSettingTooltip tipKey="spellingConventionDialoguePunctuationStyleHint" />
          </div>
          <CommitTextInput
            id={`${ids}-spelling-dialoguePunctuationStyle`}
            value={novelConfig.dialoguePunctuationStyle}
            onCommit={(next) => updateNovelConfig({ dialoguePunctuationStyle: next })}
            placeholder={t("settings.sections.novel.spellingConvention.dialoguePunctuationPlaceholder", {
              defaultValue: "例如：使用中文引号「」、对话后不加破折号",
            })}
            className="w-full"
          />
        </div>
        <div className="space-y-2">
          <div className="flex items-center gap-1.5">
            <Label htmlFor={`${ids}-spelling-paragraphIndent`}>
              {t("settings.sections.novel.spellingConvention.paragraphIndent", {
                defaultValue: "段落缩进",
              })}
            </Label>
            <NovelSettingTooltip tipKey="spellingConventionParagraphIndentHint" />
          </div>
          <CommitTextInput
            id={`${ids}-spelling-paragraphIndent`}
            value={novelConfig.paragraphIndent}
            onCommit={(next) => updateNovelConfig({ paragraphIndent: next })}
            placeholder={t("settings.sections.novel.spellingConvention.paragraphIndentPlaceholder", {
              defaultValue: "例如：每段首行缩进两字符",
            })}
            className="w-full"
          />
        </div>
        <div className="space-y-2">
          <div className="flex items-center gap-1.5">
            <Label htmlFor={`${ids}-spelling-quoteConvention`}>
              {t("settings.sections.novel.spellingConvention.quoteConvention", {
                defaultValue: "引号规范",
              })}
            </Label>
            <NovelSettingTooltip tipKey="spellingConventionQuoteConventionHint" />
          </div>
          <CommitTextInput
            id={`${ids}-spelling-quoteConvention`}
            value={novelConfig.quoteConvention}
            onCommit={(next) => updateNovelConfig({ quoteConvention: next })}
            placeholder={t("settings.sections.novel.spellingConvention.quoteConventionPlaceholder", {
              defaultValue: "例如：对话用双引号，引用用单引号",
            })}
            className="w-full"
          />
        </div>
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
    <div className="space-y-2">
      <h3 className={NOVEL_GROUP_HEADING_CLASS}>
        {t("settings.sections.novel.antiAiTelemetry.title", {
          defaultValue: "反 AI 遥测诊断",
        })}
      </h3>
      <p className="text-xs text-muted-foreground">
        {t("settings.sections.novel.antiAiTelemetry.description", {
          defaultValue: "应用级设置：仅控制本机匿名诊断遥测，与项目级小说设置相互独立。",
        })}
      </p>
      <div className="grid gap-4 rounded-lg border p-4">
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
    </div>
  )
}

export function NovelSection({ draft, setDraft }: Props) {
  const { t } = useTranslation()
  const setNovelConfigStore = useWikiStore((s) => s.setNovelConfig)
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const embeddingConfig = useWikiStore((s) => s.embeddingConfig)
  const providerConfigs = useWikiStore((s) => s.providerConfigs)
  const defaultLlmModel = useWikiStore((s) => s.defaultLlmModel) ?? ""
  const aiChatModel = useWikiStore((s) => s.aiChatModel)
  const project = useWikiStore((s) => s.project)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const setActiveSettingsCategory = useWikiStore((s) => s.setActiveSettingsCategory)

  const handleOpenSettingsCategory = (category: SettingsCategoryId) => {
    setActiveSettingsCategory?.(category)
    setActiveView?.("settings")
  }
  const handleOpenAntigravityReviewer = () => openAntigravityAcpReviewerSlot(setActiveView)

  const ids = useId()
  const availableWritingSkills = useProjectAvailableWritingSkills(project?.path)
  const updateNovelConfig = useNovelConfigUpdater({
    novelConfig: draft.novelConfig,
    setDraft,
    projectId: project?.id,
    projectPath: project?.path,
    setNovelConfigStore,
  })
  const { testStates, runModelTest } = useNovelModelTester(llmConfig, draft.novelConfig)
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
            {t("settings.sections.novel.title", { defaultValue: "小说设置" })}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("settings.sections.novel.description", {
              defaultValue: "项目级写作模式和小说工作流修改反馈窗口控制。",
            })}
          </p>
        </div>

        <NovelCoreSettingsGroup
          ids={ids}
          draft={draft}
          setDraft={setDraft}
          llmConfig={llmConfig}
          embeddingConfig={embeddingConfig}
          providerConfigs={providerConfigs}
          defaultLlmModel={defaultLlmModel}
          aiChatModel={aiChatModel}
          hasProject={Boolean(project?.path?.trim())}
          testStates={testStates}
          updateNovelConfig={updateNovelConfig}
          runModelTest={runModelTest}
          onOpenSettingsCategory={handleOpenSettingsCategory}
          onOpenAntigravityReviewer={handleOpenAntigravityReviewer}
        />

        {/* 多模型共识（consensus feature）：关闭时零行为变更 */}
        <NovelConsensusSection
          ids={ids}
          novelConfig={draft.novelConfig}
          updateNovelConfig={updateNovelConfig}
        />

        {/* Phase 3：流派工艺预设（4 文件原子事务 + 围栏提示合并 + 一键回滚） */}
        <NovelCraftPresetPanel
          projectPath={project?.path}
          novelConfig={draft.novelConfig}
          availableSkills={availableWritingSkills}
          windowTokens={llmConfig.maxContextSize}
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

        {/* 任务提示词与技能（task customization）：默认空=行为与现状一致 */}
        <NovelTaskCustomSection
          ids={ids}
          novelConfig={draft.novelConfig}
          availableWritingSkills={availableWritingSkills}
          maxContextSize={llmConfig.maxContextSize}
          updateNovelConfig={updateNovelConfig}
        />

        <NovelFeedbackWindowSection
          ids={ids}
          config={draft.revisionFeedbackWindowConfig}
          onChange={(next) => setDraft("revisionFeedbackWindowConfig", next)}
        />

        {/* F-011: Voice Preservation 第一层 — spelling convention 全局拼写约定 */}
        <NovelSpellingConventionSection
          ids={ids}
          novelConfig={draft.novelConfig}
          updateNovelConfig={updateNovelConfig}
        />

        {/* F-34: 反 AI 遥测显式同意（app 级 store，不走 draft.novelConfig） */}
        <NovelAntiAiTelemetrySection
          antiAiTelemetryConsent={antiAiTelemetryConsent}
          consentError={consentError}
          kbShadowRun={kbShadowRun}
          onToggleConsent={toggleAntiAiTelemetryConsent}
          onRunKbShadow={runKbShadowCollection}
        />

        <WritingPreferenceSection />
      </div>
    </TooltipProvider>
  )
}
