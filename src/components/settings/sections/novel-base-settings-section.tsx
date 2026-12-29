// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { useTranslation } from "react-i18next"
import { Label } from "@/components/ui/label"
import type { AiWorkflowMode } from "@/lib/agent/workflow-mode"
import { OUTLINE_GENRE_CODES } from "@/lib/novel/canon"
import { DEFAULT_CHAPTER_BUDGET_LIMITS, estimateChapterGenerationBudget } from "@/lib/novel/chapter"
import { loadWorkflowConfig, sanitizeJournalTtlMs, type WorkflowConfig } from "@/lib/novel/pipeline"
import { saveAiWorkflowMode } from "@/lib/project-store"
import { toast } from "@/lib/toast"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  getDiscardedWritingConfig,
  getDiscardedWritingConfigRevision,
  subscribeDiscardedWritingConfig,
} from "@/lib/discarded-writing-config-notice"
import { useWikiStore, type NovelConfig } from "@/stores/wiki-store"
import {
  DEFAULT_NOVEL_CONFIG,
  L9_MAX_LIFT_ROUNDS_DEFAULT,
  L9_MAX_LIFT_ROUNDS_MAX,
  L9_MAX_LIFT_ROUNDS_MIN,
  L9_TARGET_OVERALL_DEFAULT,
  L9_TARGET_OVERALL_MAX,
  L9_TARGET_OVERALL_MIN,
  clampL9MaxLiftRounds,
  clampL9TargetOverall,
  resolveNovelCommunitySummary,
  resolveNovelRetrieval,
} from "@/lib/novel-config-defaults"
import type { SettingsDraft, DraftSetter } from "../settings-types"
import {
  NovelDecimalField,
  NovelExperimentalDetails,
  NovelNumberField,
  NovelSettingTooltip,
  NovelSwitchRow,
} from "./novel-section-panels"
import { WriterDepthProfileCard } from "./writer-depth-profile-card"

// 兼容旧导入路径：NovelToggle / NovelSettingTooltip 现在实现于 novel-section-panels。

/**
 * journalTtlMs 输入框边界（毫秒）。
 * `sanitizeJournalTtlMs` 只保证「有限正数」，没有上限（premium 全局链同样无上限），
 * 因此上限在 UI 侧收口：下限 1 分钟避免填出「立即过期」的极小值，
 * 上限 7 天避免把任务书缓存配成事实上的「永不过期」。
 */
const JOURNAL_TTL_MIN_MS = 60_000
const JOURNAL_TTL_MAX_MS = 7 * 24 * 60 * 60 * 1000

/**
 * 一次性告知横幅的关闭状态（只存浏览器侧，不新增配置项）。
 *
 * key 带作用域后缀：关闭是「某个项目看过了」而不是「所有人所有项目都别再提示」。
 * 上一版用单一全局 key，在 A 项目关掉后 B 项目的另一条不同原值永远不会被告知，
 * 与「按作用域留痕」的粒度自相矛盾。
 */
const DISMISSED_NOTICE_STORAGE_KEY_PREFIX = "niko-buddy.discarded-writing-config-notice.dismissed"

/**
 * DEBT-residual-04「告知」：旧写作模型配置被丢弃时，设置页用可关闭横幅显示**原值**。
 *
 * 为什么需要（用户已拍板「接受切换，但留痕 + 告知」）：字段真删除后写作改走 AI 会话当前模型，
 * 已有非空配置的项目会发生行为变化。只打 console 用户看不到，因此在这里显式告知并留下原值，
 * 便于用户自行决定是否在别处重新配置等价模型。字段不复活（DEC-R2=A 不变）。
 */
function DiscardedWritingConfigNoticeBanner(): React.ReactElement | null {
  const { t } = useTranslation()
  const projectPath = useWikiStore((s) => s.project?.path ?? null)
  // 订阅留痕版本号：留痕若晚于首次渲染写入（或设置页被单独挂载），横幅也能出现，
  // 不再靠父组件偶然重渲染。
  const revision = useSyncExternalStore(
    subscribeDiscardedWritingConfig,
    getDiscardedWritingConfigRevision,
    getDiscardedWritingConfigRevision,
  )
  const notice = useMemo(
    () => (revision >= 0 ? getDiscardedWritingConfig(projectPath) : null),
    [revision, projectPath],
  )
  const storageKey = useMemo(
    () => `${DISMISSED_NOTICE_STORAGE_KEY_PREFIX}.${notice?.key ?? "none"}`,
    [notice?.key],
  )
  const [dismissed, setDismissed] = useState(
    () => typeof localStorage !== "undefined" && localStorage.getItem(storageKey) === "1",
  )
  useEffect(() => {
    // 切换项目后关闭态要跟着换 key 重新读：上一个项目的关闭不该盖住这一个。
    if (typeof localStorage === "undefined") return
    setDismissed(localStorage.getItem(storageKey) === "1")
  }, [storageKey])
  if (dismissed || !notice || notice.value === "") return null
  return (
    <div
      data-testid="novel-writing-model-discarded-notice"
      className="flex items-start gap-3 rounded-md border border-primary/40 bg-primary/5 px-3 py-2 text-xs"
    >
      <div className="flex-1 space-y-1">
        <p className="font-medium text-foreground">{t("mainControl.settingsWritingModelDiscardedTitle")}</p>
        <p className="text-muted-foreground">
          {t("mainControl.settingsWritingModelDiscardedBody", { value: notice.value ?? "" })}
        </p>
      </div>
      <button
        type="button"
        data-testid="novel-writing-model-discarded-notice-dismiss"
        className="shrink-0 rounded px-2 py-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        onClick={() => {
          setDismissed(true)
          try {
            localStorage.setItem(storageKey, "1")
          } catch (err) {
            // 隐私模式/存储禁用：关掉本次即可，不阻断设置页
            logger.warn("NovelBaseSettingsSection", "dismiss discarded writing config notice failed", {
              error: toErrorMessage(err),
            })
          }
        }}
      >
        {t("common.close")}
      </button>
    </div>
  )
}

/** E-06 治理与 Agent / MCP 自主编排开关组（trustFilterEnabled 默认开启，Agent/MCP 为显式 opt-in）。 */
function NovelOrchestrationSwitches({
  draft,
  updateNovelConfig,
}: {
  draft: SettingsDraft
  updateNovelConfig: (patch: Partial<NovelConfig>) => void
}) {
  const { t } = useTranslation()
  const retrieval = resolveNovelRetrieval(draft.novelConfig)
  return (
    <>
      <div className="space-y-2 rounded-md border p-3">
        <div className="flex items-center gap-1.5">
          <h4 className="text-sm font-medium">{t("novel.settings.governanceSection")}</h4>
          <NovelSettingTooltip tipKey="governanceSectionHint" />
        </div>
        {/* DEC-02 / W15 (R4-A02): trustFilterEnabled 读取语义为 ?? true，控件与 autoPlanningEnabled 一致用 !== false 判开。 */}
        <NovelSwitchRow
          label={t("novel.settings.trustFilterEnabled")}
          tipKey="trustFilterEnabledHint"
          checked={retrieval.trustFilterEnabled}
          onChange={() =>
            updateNovelConfig({
              retrieval: { ...retrieval, trustFilterEnabled: !retrieval.trustFilterEnabled },
            })
          }
        />
      </div>
      <div className="space-y-2 rounded-md border p-3">
        <h4 className="text-sm font-medium">{t("novel.settings.orchestrationSection")}</h4>
        <NovelSwitchRow
          label={t("novel.settings.enableMultiAgentOutline")}
          tipKey="enableMultiAgentOutlineHint"
          checked={draft.novelConfig.enableMultiAgentOutline === true}
          onChange={() => updateNovelConfig({ enableMultiAgentOutline: !(draft.novelConfig.enableMultiAgentOutline === true) })}
        />
        <NovelSwitchRow
          label={t("novel.settings.enableUserMcpTools")}
          tipKey="enableUserMcpToolsHint"
          checked={draft.novelConfig.enableUserMcpTools === true}
          onChange={() => updateNovelConfig({ enableUserMcpTools: !(draft.novelConfig.enableUserMcpTools === true) })}
        />
      </div>
    </>
  )
}

interface NovelBaseSettingsSectionProps {
  draft: SettingsDraft
  setDraft: DraftSetter
  updateNovelConfig: (patch: Partial<NovelConfig>) => Promise<void>
}

const CONTENT_ASSEMBLY_RETRIEVAL_KEYS = [
  "exemplarEnabled",
  "relatedChaptersEnabled",
  "referenceEnabled",
  "conditionalRoutingEnabled",
] as const

const CONTENT_ASSEMBLY_TOP_LEVEL_KEYS = [
  "sceneBreakdownEnabled",
  "inspectorEnabled",
  "stateDeltaBlocksTrackA",
] as const

const WORKFLOW_MODE_OVERRIDE_KEYS: Record<AiWorkflowMode, string> = {
  fast: "novel.workflowEditor.modeFast",
  standard: "novel.workflowEditor.modeStandard",
  strict: "novel.workflowEditor.modeStrict",
}

function hasActiveWorkflowOverrides(config: WorkflowConfig | null): boolean {
  if (!config) return false
  return (
    config.workflowModeOverride != null ||
    config.stageSettings.literaryPolishAfterGate !== undefined
  )
}

/** 按钮组选中态样式（chat 历史长度 / 审查推理强度共用）。 */
function choiceClass(active: boolean, size: "md" | "sm"): string {
  const base = size === "md" ? "rounded-md border px-3 py-1.5 text-sm" : "min-h-6 rounded-md border px-2.5 py-1 text-xs"
  return `${base} transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
    active ? "border-primary bg-primary text-primary-foreground" : "border-border hover:bg-accent"
  }`
}

function formatActiveWorkflowOverrides(
  workflowConfig: WorkflowConfig | null,
  t: (key: string) => string,
): string[] {
  if (!workflowConfig) return []
  const items: string[] = []
  if (workflowConfig.workflowModeOverride != null) {
    items.push(
      `${t("novel.workflowEditor.modeLabel")}: ${t(WORKFLOW_MODE_OVERRIDE_KEYS[workflowConfig.workflowModeOverride])}`,
    )
  }
  if (workflowConfig.stageSettings.literaryPolishAfterGate !== undefined) {
    items.push(
      `${t("novel.workflowEditor.polishLabel")}: ${t(
        workflowConfig.stageSettings.literaryPolishAfterGate
          ? "novel.workflowEditor.toggleEnabled"
          : "novel.workflowEditor.toggleDisabled",
      )}`,
    )
  }
  return items
}

function NovelAiWorkflowModeBlock({
  draft,
  setDraft,
}: {
  draft: SettingsDraft
  setDraft: DraftSetter
}) {
  const { t } = useTranslation()
  const aiWorkflowLabelId = `${useId()}-ai-workflow-mode`
  const projectPath = useWikiStore((s) => s.project?.path ?? null)
  const storeAiWorkflowMode = useWikiStore((s) => s.aiWorkflowMode)
  const setAiWorkflowMode = useWikiStore((s) => s.setAiWorkflowMode)
  const activeWorkflowMode = storeAiWorkflowMode ?? draft.aiWorkflowMode
  const [workflowConfig, setWorkflowConfig] = useState<WorkflowConfig | null>(null)
  const saveSeqRef = useRef(0)
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve())
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (!projectPath) {
      setWorkflowConfig((prev) => (prev === null ? prev : null))
      return
    }
    let cancelled = false
    void loadWorkflowConfig(projectPath)
      .then((loaded) => {
        if (!cancelled) {
          setWorkflowConfig((prev) =>
            hasActiveWorkflowOverrides(loaded) ? loaded : prev === null ? prev : null,
          )
        }
      })
      .catch((err) => {
        logger.warn("NovelBaseSettingsSection", "loadWorkflowConfig failed", {
          error: toErrorMessage(err),
        })
        if (!cancelled) {
          setWorkflowConfig((prev) => (prev === null ? prev : null))
        }
      })
    return () => {
      cancelled = true
    }
  }, [projectPath])

  const activeWorkflowOverrides = useMemo(
    () => formatActiveWorkflowOverrides(workflowConfig, t),
    [workflowConfig, t],
  )

  function handleSelectAiWorkflowMode(mode: AiWorkflowMode): Promise<void> {
    const seq = ++saveSeqRef.current
    const next = saveQueueRef.current.then(async () => {
      if (seq !== saveSeqRef.current) return
      try {
        await saveAiWorkflowMode(mode)
        if (!mountedRef.current || seq !== saveSeqRef.current) return
        setAiWorkflowMode?.(mode)
        setDraft("aiWorkflowMode", mode)
      } catch (err) {
        if (!mountedRef.current || seq !== saveSeqRef.current) return
        toast.error(t("mainControl.settingsSaveFailed", { message: toErrorMessage(err) }))
      }
    })
    saveQueueRef.current = next
    return next
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1.5">
        <span id={aiWorkflowLabelId} className="text-sm leading-none font-medium">
          {t("mainControl.settingsAiWorkflowMode")}
        </span>
      </div>
      <div role="group" aria-labelledby={aiWorkflowLabelId} className="flex flex-wrap gap-2">
        {([
          ["fast", "mainControl.workflowModeFast"],
          ["standard", "mainControl.workflowModeStandard"],
          ["strict", "mainControl.workflowModeStrict"],
        ] as const).map(([mode, labelKey]) => {
          const active = activeWorkflowMode === mode
          return (
            <button
              key={mode}
              type="button"
              data-testid={`novel-ai-workflow-mode-${mode}`}
              aria-pressed={active}
              onClick={() => void handleSelectAiWorkflowMode(mode)}
              className={choiceClass(active, "md")}
            >
              {t(labelKey)}
            </button>
          )
        })}
      </div>
      <p className="text-xs text-muted-foreground">{t("mainControl.settingsAiWorkflowModeHint")}</p>
      {activeWorkflowOverrides.length > 0 ? (
        <div
          data-testid="novel-workflow-override-notice"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs"
        >
          <div className="space-y-0.5">
            <p className="font-medium text-foreground">
              {t("novel.settings.workflowOverrideNotice", {
                defaultValue:
                  "Project-level overrides are active in Workflow Editor and take precedence over the defaults above:",
              })}
            </p>
            <p className="text-muted-foreground">{activeWorkflowOverrides.join(" · ")}</p>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function NovelExperimentalSettingsBlock({
  draft,
  updateNovelConfig,
}: {
  draft: SettingsDraft
  updateNovelConfig: (patch: Partial<NovelConfig>) => Promise<void>
}) {
  const { t } = useTranslation()
  const retrieval = resolveNovelRetrieval(draft.novelConfig)
  return (
    <NovelExperimentalDetails>
      <div className="space-y-2 rounded-md border p-3">
        <div className="flex items-center gap-1.5">
          <h4 className="text-sm font-medium">{t("novel.settings.retrievalRoutingSection")}</h4>
          <NovelSettingTooltip tipKey="retrievalRoutingSectionHint" />
        </div>
        <NovelSwitchRow
          label={t("novel.settings.dualKbRoutingEnabled")}
          tipKey="dualKbRoutingEnabledHint"
          checked={retrieval.dualKbRoutingEnabled}
          onChange={() =>
            updateNovelConfig({
              retrieval: { ...retrieval, dualKbRoutingEnabled: !retrieval.dualKbRoutingEnabled },
            })
          }
        />
        <NovelSwitchRow
          label={t("novel.settings.usefulnessRerankEnabled")}
          tipKey="usefulnessRerankEnabledHint"
          checked={retrieval.usefulnessRerankEnabled}
          onChange={() =>
            updateNovelConfig({
              retrieval: { ...retrieval, usefulnessRerankEnabled: !retrieval.usefulnessRerankEnabled },
            })
          }
        />
        <NovelSwitchRow
          label={t("novel.settings.hardInjectEnabled")}
          tipKey="hardInjectEnabledHint"
          checked={retrieval.hardInjectEnabled}
          onChange={() =>
            updateNovelConfig({
              retrieval: { ...retrieval, hardInjectEnabled: !retrieval.hardInjectEnabled },
            })
          }
        />
        <NovelDecimalField
          label={t("novel.settings.entityBoostWeight")}
          tipKey="entityBoostWeightHint"
          value={retrieval.entityBoostWeight}
          min={0}
          max={1}
          step={0.05}
          onCommit={(n) =>
            updateNovelConfig({
              retrieval: { ...retrieval, entityBoostWeight: n },
            })
          }
        />
      </div>

      <div className="space-y-2 rounded-md border p-3">
        <h4 className="text-sm font-medium">{t("novel.settings.contentAssemblySection")}</h4>
        {CONTENT_ASSEMBLY_RETRIEVAL_KEYS.map((configKey) => {
          const isEnabled = retrieval[configKey] === true
          return (
            <NovelSwitchRow
              key={configKey}
              label={t(`novel.settings.${configKey}`)}
              tipKey={`${configKey}Hint`}
              checked={isEnabled}
              onChange={() =>
                updateNovelConfig({
                  retrieval: { ...retrieval, [configKey]: !isEnabled },
                })
              }
            />
          )
        })}
        {CONTENT_ASSEMBLY_TOP_LEVEL_KEYS.map((configKey) => {
          // DEF-058: 从 DEFAULT_NOVEL_CONFIG 派生缺省态，避免 sceneBreakdownEnabled / stateDeltaBlocksTrackA 被误渲染为默认开启。
          const isEnabled = (draft.novelConfig[configKey] ?? DEFAULT_NOVEL_CONFIG[configKey]) === true
          return (
            <NovelSwitchRow
              key={configKey}
              label={t(`novel.settings.${configKey}`)}
              tipKey={`${configKey}Hint`}
              checked={isEnabled}
              onChange={() => updateNovelConfig({ [configKey]: !isEnabled } as Partial<NovelConfig>)}
            />
          )
        })}
      </div>

      <NovelOrchestrationSwitches draft={draft} updateNovelConfig={updateNovelConfig} />
    </NovelExperimentalDetails>
  )
}

function NovelCoreWindowAndGenreControls({
  draft,
  setDraft,
  updateNovelConfig,
}: NovelBaseSettingsSectionProps) {
  const { t } = useTranslation()
  const baseId = useId()
  const chatHistoryLabelId = `${baseId}-chat-history`
  const genreSelectId = `${baseId}-genre`
  return (
    <>
      <WriterDepthProfileCard novelConfig={draft.novelConfig} onApplyProfile={(patch) => updateNovelConfig(patch)} />
      <NovelNumberField label={t("novel.settings.recentSummaryWindow")} tipKey="recentSummaryWindowHint" value={draft.novelConfig.recentSummaryWindow} min={1} max={30} onCommit={(n) => updateNovelConfig({ recentSummaryWindow: n })} />
      <NovelNumberField label={t("novel.settings.searchTopK")} tipKey="searchTopKHint" value={draft.novelConfig.searchTopK} min={1} max={20} onCommit={(n) => updateNovelConfig({ searchTopK: n })} />
      <NovelNumberField label={t("novel.settings.contextTokenBudget")} tipKey="contextTokenBudgetHelp" hint={t("novel.settings.contextTokenBudgetHint")} value={draft.novelConfig.contextTokenBudget} min={0} max={200000} onCommit={(n) => updateNovelConfig({ contextTokenBudget: n })} className="w-32" />
      <div className="space-y-2">
        <div className="flex items-center gap-1.5">
          <span id={chatHistoryLabelId} className="text-sm leading-none font-medium">{t("novel.settings.chatHistoryLength")}</span>
          <NovelSettingTooltip tipKey="chatHistoryLengthHint" />
        </div>
        <div role="group" aria-labelledby={chatHistoryLabelId} className="flex flex-wrap gap-2">
          {[2, 4, 6, 8, 10, 20].map((n) => {
            const active = draft.maxHistoryMessages === n
            return (
              <button key={n} type="button" aria-pressed={active} onClick={() => setDraft("maxHistoryMessages", n)} className={choiceClass(active, "md")}>
                {n}
              </button>
            )
          })}
        </div>
        <p className="text-xs text-muted-foreground">
          {t("novel.settings.chatHistoryLengthCurrent", { count: draft.maxHistoryMessages, turns: draft.maxHistoryMessages / 2 })}
        </p>
      </div>
      <div className="space-y-2">
        <div className="flex items-center gap-1.5">
          <Label htmlFor={genreSelectId}>{t("novel.settings.genre")}</Label>
          <NovelSettingTooltip tipKey="genreHint" />
        </div>
        <select
          id={genreSelectId} data-testid="novel-genre-select" value={draft.novelConfig.genre ?? ""}
          onChange={(e) => {
            const value = e.target.value
            void updateNovelConfig({ genre: value && value !== "general" ? value : undefined })
          }}
          className="h-9 w-48 rounded-md border border-input bg-background px-3 py-1 text-sm"
        >
          <option value="">{t("novel.settings.genreUnset")}</option>
          {OUTLINE_GENRE_CODES.map((code) => (
            <option key={code} value={code}>{t(`novel.outlineGenerator.genres.${code}`)}</option>
          ))}
        </select>
        <p className="text-xs text-muted-foreground">{t("novel.settings.genreHint")}</p>
      </div>
      <NovelNumberField label={t("novel.settings.chapterTargetChars")} tipKey="chapterTargetCharsHint" hint={t("novel.settings.chapterTargetCharsHint")} value={draft.novelConfig.chapterTargetChars} min={500} max={20000} step={100} onCommit={(n) => updateNovelConfig({ chapterTargetChars: n })} className="w-32" />
    </>
  )
}

function NovelChapterBudgetEstimateBadge({
  novelConfig,
}: {
  novelConfig: Partial<NovelConfig>
}) {
  const { t } = useTranslation()
  const targetWords = novelConfig.chapterTargetChars ?? DEFAULT_NOVEL_CONFIG.chapterTargetChars
  const deepChapterReview = novelConfig.deepChapterReview ?? DEFAULT_NOVEL_CONFIG.deepChapterReview
  const enableStage6Polish = novelConfig.literaryPolishAfterGate === true
  const enableL9Lift = novelConfig.l9AutoLiftEnabled === true
  const l9MaxRounds = novelConfig.l9MaxLiftRounds ?? L9_MAX_LIFT_ROUNDS_DEFAULT
  const rawContextTokenBudget = novelConfig.contextTokenBudget ?? DEFAULT_NOVEL_CONFIG.contextTokenBudget
  const contextTokens =
    typeof rawContextTokenBudget === "number" && Number.isFinite(rawContextTokenBudget) && rawContextTokenBudget > 0
      ? rawContextTokenBudget
      : undefined

  const estimate = useMemo(
    () =>
      estimateChapterGenerationBudget({
        targetWords,
        deepChapterReview,
        enableStage6Polish,
        enableL9Lift,
        l9MaxRounds,
        contextTokens,
      }),
    [targetWords, deepChapterReview, enableStage6Polish, enableL9Lift, l9MaxRounds, contextTokens],
  )

  const minTokensK = Math.max(1, Math.round(estimate.estimatedMinTokens / 1000))
  const maxTokensK = Math.max(minTokensK, Math.round(estimate.effectiveMaxTokens / 1000))
  const capTokensK = Math.round(DEFAULT_CHAPTER_BUDGET_LIMITS.maxTotalTokens / 1000)

  return (
    <div
      data-testid="novel-chapter-budget-estimate"
      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-muted/30 px-3 py-2 text-xs"
    >
      <span className="font-medium text-foreground">
        {t("novel.settings.chapterBudgetEstimateTitle", {
          defaultValue: "Pre-write Cost Estimate",
        })}
      </span>
      <span className="text-muted-foreground">
        {t("novel.settings.chapterBudgetEstimateRange", {
          defaultValue:
            "{{minCalls}}-{{maxCalls}} LLM calls · ~{{minTokens}}k-{{maxTokens}}k tokens (cap {{capCalls}} calls / {{capTokens}}k tokens)",
          minCalls: estimate.estimatedMinCalls,
          maxCalls: estimate.effectiveMaxCalls,
          minTokens: minTokensK,
          maxTokens: maxTokensK,
          capCalls: DEFAULT_CHAPTER_BUDGET_LIMITS.maxLlmCalls,
          capTokens: capTokensK,
        })}
      </span>
    </div>
  )
}

function NovelWritingAndCampaignControls({
  draft,
  setDraft,
  updateNovelConfig,
}: NovelBaseSettingsSectionProps) {
  const { t } = useTranslation()
  return (
    <>
      <NovelSwitchRow label={t("novel.settings.autoIngestOnSave")} tipKey="autoIngestOnSaveHint" checked={draft.novelConfig.autoIngestOnSave} onChange={() => updateNovelConfig({ autoIngestOnSave: !draft.novelConfig.autoIngestOnSave })} />
      <NovelSwitchRow label={t("novel.settings.reviewBeforeSave")} tipKey="reviewBeforeSaveHint" checked={draft.novelConfig.reviewBeforeSave} onChange={() => updateNovelConfig({ reviewBeforeSave: !draft.novelConfig.reviewBeforeSave })} />
      <NovelSwitchRow label={t("novel.settings.deepPreviousChaptersAnalysis")} tipKey="deepPreviousChaptersAnalysisHint" checked={draft.novelConfig.deepPreviousChaptersAnalysis} onChange={() => updateNovelConfig({ deepPreviousChaptersAnalysis: !draft.novelConfig.deepPreviousChaptersAnalysis })} />
      <NovelSwitchRow label={t("novel.settings.deepChapterReview")} tipKey="deepChapterReviewHint" checked={draft.novelConfig.deepChapterReview} onChange={() => updateNovelConfig({ deepChapterReview: !draft.novelConfig.deepChapterReview })} />
      <NovelSwitchRow label={t("novel.settings.literaryPolishAfterGate")} tipKey="literaryPolishAfterGateHint" checked={!!draft.novelConfig.literaryPolishAfterGate} onChange={() => updateNovelConfig({ literaryPolishAfterGate: !draft.novelConfig.literaryPolishAfterGate })} />
      <NovelSwitchRow label={t("novel.settings.l9AutoLiftEnabled")} tipKey="l9AutoLiftEnabledHint" checked={draft.novelConfig.l9AutoLiftEnabled === true} onChange={() => updateNovelConfig({ l9AutoLiftEnabled: !(draft.novelConfig.l9AutoLiftEnabled === true) })} />
      {draft.novelConfig.l9AutoLiftEnabled === true && (
        <div className="grid grid-cols-1 gap-3 pl-4 sm:grid-cols-2">
          <NovelDecimalField
            label={t("novel.settings.l9TargetOverall")}
            tipKey="l9TargetOverallHint"
            value={draft.novelConfig.l9TargetOverall ?? L9_TARGET_OVERALL_DEFAULT}
            min={L9_TARGET_OVERALL_MIN}
            max={L9_TARGET_OVERALL_MAX}
            step={0.1}
            onCommit={(n) => updateNovelConfig({ l9TargetOverall: clampL9TargetOverall(n) })}
          />
          <NovelNumberField
            label={t("novel.settings.l9MaxLiftRounds")}
            tipKey="l9MaxLiftRoundsHint"
            value={draft.novelConfig.l9MaxLiftRounds ?? L9_MAX_LIFT_ROUNDS_DEFAULT}
            min={L9_MAX_LIFT_ROUNDS_MIN}
            max={L9_MAX_LIFT_ROUNDS_MAX}
            step={1}
            onCommit={(n) => updateNovelConfig({ l9MaxLiftRounds: clampL9MaxLiftRounds(n) })}
          />
        </div>
      )}
      <NovelChapterBudgetEstimateBadge novelConfig={draft.novelConfig} />
      <NovelSwitchRow label={t("novel.settings.autoGenerateChapterTitle")} tipKey="autoGenerateChapterTitleHint" checked={!!draft.novelConfig.autoGenerateChapterTitle} onChange={() => updateNovelConfig({ autoGenerateChapterTitle: !draft.novelConfig.autoGenerateChapterTitle })} />
      <NovelSwitchRow label={t("novel.settings.autoPlanningEnabled")} tipKey="autoPlanningEnabledHint" checked={draft.novelConfig.autoPlanningEnabled !== false} onChange={() => updateNovelConfig({ autoPlanningEnabled: !(draft.novelConfig.autoPlanningEnabled !== false) })} />
      <NovelAiWorkflowModeBlock draft={draft} setDraft={setDraft} />
      <DiscardedWritingConfigNoticeBanner />
      <p data-testid="novel-writing-model-removed" className="text-xs text-muted-foreground">{t("mainControl.settingsWritingModelRemoved")}</p>
      <NovelSwitchRow label={t("novel.settings.residualCampaignEnabled")} tipKey="residualCampaignEnabledHint" checked={!!draft.novelConfig.residualCampaignEnabled} onChange={() => updateNovelConfig({ residualCampaignEnabled: !draft.novelConfig.residualCampaignEnabled })} />
      <NovelSwitchRow
        label={t("novel.settings.residualCampaignIncludeFreezeChapters")}
        hint={t("novel.settings.residualCampaignIncludeFreezeChaptersHint")}
        checked={draft.novelConfig.residualCampaignIncludeFreezeChapters === true}
        onChange={() => updateNovelConfig({ residualCampaignIncludeFreezeChapters: !(draft.novelConfig.residualCampaignIncludeFreezeChapters === true) })}
      />
      <NovelSwitchRow label={t("novel.settings.stageJournalEnabled")} tipKey="stageJournalEnabledHint" checked={draft.novelConfig.stageJournalEnabled !== false} onChange={() => updateNovelConfig({ stageJournalEnabled: draft.novelConfig.stageJournalEnabled === false })} />
      <NovelNumberField
        label={t("novel.settings.journalTtlMs")} hint={t("novel.settings.journalTtlMsHint")}
        value={draft.novelConfig.journalTtlMs} min={JOURNAL_TTL_MIN_MS} max={JOURNAL_TTL_MAX_MS} step={60_000}
        onCommit={(n) => updateNovelConfig({ journalTtlMs: sanitizeJournalTtlMs(n) })}
        onClear={() => updateNovelConfig({ journalTtlMs: undefined })} className="w-32"
      />
    </>
  )
}

function NovelReviewAndMemoryControls({
  draft,
  updateNovelConfig,
}: Pick<NovelBaseSettingsSectionProps, "draft" | "updateNovelConfig">) {
  const { t } = useTranslation()
  const reasoningLabelId = `${useId()}-reasoning`
  const communitySummary = resolveNovelCommunitySummary(draft.novelConfig)
  const retrieval = resolveNovelRetrieval(draft.novelConfig)
  return (
    <>
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-1.5">
          <span id={reasoningLabelId} className="text-sm leading-none font-medium">{t("novel.settings.reviewReasoningEffort")}</span>
          <NovelSettingTooltip tipKey="reviewReasoningEffortHint" />
        </div>
        <div role="group" aria-labelledby={reasoningLabelId} className="flex flex-wrap gap-1.5">
          {(["low", "medium", "high"] as const).map((m) => {
            const active = (draft.novelConfig.reviewReasoningEffort ?? "high") === m
            return (
              <button key={m} type="button" aria-pressed={active} onClick={() => updateNovelConfig({ reviewReasoningEffort: m })} className={choiceClass(active, "sm")}>
                {t(`settings.sections.llm.reasoning.${m}`)}
              </button>
            )
          })}
        </div>
      </div>
      <NovelSwitchRow
        label={t("novel.settings.communitySummaryEnabled")}
        tipKey="communitySummaryEnabledHint"
        checked={communitySummary.enabled}
        onChange={() =>
          updateNovelConfig({
            communitySummary: { ...communitySummary, enabled: !communitySummary.enabled },
          })
        }
      />
      <NovelSwitchRow
        label={t("novel.settings.temporalFactsEnabled")}
        tipKey="temporalFactsEnabledHint"
        checked={retrieval.temporalFactsEnabled}
        onChange={() =>
          updateNovelConfig({
            retrieval: { ...retrieval, temporalFactsEnabled: !retrieval.temporalFactsEnabled },
          })
        }
      />
      <NovelSwitchRow
        label={t("novel.settings.entityBoostEnabled")}
        tipKey="entityBoostEnabledHint"
        checked={retrieval.entityBoostEnabled}
        onChange={() =>
          updateNovelConfig({
            retrieval: { ...retrieval, entityBoostEnabled: !retrieval.entityBoostEnabled },
          })
        }
      />
      <NovelSwitchRow label={t("novel.settings.stateDeltaLightCheckEnabled")} tipKey="stateDeltaLightCheckEnabledHint" checked={draft.novelConfig.stateDeltaLightCheckEnabled !== false} onChange={() => updateNovelConfig({ stateDeltaLightCheckEnabled: !(draft.novelConfig.stateDeltaLightCheckEnabled !== false) })} />
      <NovelSwitchRow label={t("novel.settings.outlineThrillSoftGateEnabled")} tipKey="outlineThrillSoftGateEnabledHint" checked={draft.novelConfig.outlineThrillSoftGateEnabled !== false} onChange={() => updateNovelConfig({ outlineThrillSoftGateEnabled: !(draft.novelConfig.outlineThrillSoftGateEnabled !== false) })} />
      <NovelExperimentalSettingsBlock draft={draft} updateNovelConfig={updateNovelConfig} />
      {communitySummary.enabled && (
        <>
          <NovelNumberField
            label={t("novel.settings.communitySummaryInterval")}
            tipKey="communitySummaryIntervalHint"
            value={communitySummary.interval}
            min={1}
            max={50}
            onCommit={(n) =>
              updateNovelConfig({
                communitySummary: { ...communitySummary, interval: n },
              })
            }
          />
          <NovelSwitchRow
            label={t("novel.settings.communitySummaryAsync")}
            tipKey="communitySummaryAsyncHint"
            checked={communitySummary.async}
            onChange={() =>
              updateNovelConfig({
                communitySummary: { ...communitySummary, async: !communitySummary.async },
              })
            }
          />
        </>
      )}
    </>
  )
}

/**
 * 基础小说设置网格体（novel-section 增量切片 M11-2）。
 */
export function NovelBaseSettingsSection({ draft, setDraft, updateNovelConfig }: NovelBaseSettingsSectionProps) {
  return (
    <>
      <NovelCoreWindowAndGenreControls draft={draft} setDraft={setDraft} updateNovelConfig={updateNovelConfig} />
      <NovelWritingAndCampaignControls draft={draft} setDraft={setDraft} updateNovelConfig={updateNovelConfig} />
      <NovelReviewAndMemoryControls draft={draft} updateNovelConfig={updateNovelConfig} />
    </>
  )
}
