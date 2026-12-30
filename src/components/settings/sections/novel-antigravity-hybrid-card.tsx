// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * Antigravity 黄金混合（golden_hybrid）就绪卡片与审稿模型合规指引组件。
 *
 * - 严格遵守 Google Antigravity ToS §6 与 Draft-first 红线：绝不将 AGY 接入原生 LLM 下拉框，
 *   所有 AGY 审稿入口均指向官方合规通道（ACP `reviewer [RO]` 独立槽位 / 外部双配置 MCP）。
 * - 复用 `@/lib/novel/memory` 的 `detectAntigravityMemoryMode` 真源判定当前记忆摄取模式。
 */

import { useMemo } from "react"
import { useTranslation } from "react-i18next"
import {
  Bot,
  CheckCircle2,
  Circle,
  Database,
  Route,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { resolveNovelTaskModels } from "@/lib/novel-config-defaults"
import { detectAntigravityMemoryMode } from "@/lib/novel/memory"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import type {
  EmbeddingConfig,
  LlmConfig,
  NovelConfig,
  ProviderConfigs,
  SettingsCategoryId,
  WikiState,
} from "@/stores/wiki-store"

/**
 * 从已启用的模型服务商中选取第一个已保存模型的 `providerId/modelId` 键，
 * 供「取消跟随 AI 会话模型」且无主会话模型时智能回填（与 ChatModelSelector 过滤语义一致）。
 */
export function resolveFirstSavedModelKey(
  providerConfigs?: ProviderConfigs | null,
): string | null {
  if (!providerConfigs) return null
  const keys = Object.keys(providerConfigs)
  const builtinKeys = keys.filter((k) => !k.startsWith("custom-"))
  for (const key of builtinKeys) {
    const cfg = providerConfigs[key]
    if (cfg?.enabled !== true) continue
    const first = cfg.savedModels?.find((m) => m.model?.trim())
    if (first) return `${key}/${first.model.trim()}`
  }
  const customKeys = keys.filter((k) => k.startsWith("custom-"))
  for (const key of customKeys) {
    const cfg = providerConfigs[key]
    if (cfg?.enabled === false) continue
    const first = cfg?.savedModels?.find((m) => m.model?.trim())
    if (first) return `${key}/${first.model.trim()}`
  }
  return null
}

const HYBRID_SKIPPED_CLI_PROVIDERS = new Set(["claude-code", "codex-cli", "antigravity-cli"])
const HYBRID_LIGHTWEIGHT_MODEL_RE =
  /(^|[-_/:.])(flash|mini|haiku|lite|nano|small|7b|8b|14b|turbo|deepseek-chat|glm-4-flash|qwen-turbo|qwen-plus)/i

/**
 * 推荐适合黄金混合后台摘要/记忆提取的已保存模型键（`providerId/modelId`）。
 *
 * 优先级：
 *   1. 已启用的本地 Ollama 模型（零边际 API 成本）；
 *   2. 轻量/低成本模型（flash/mini/haiku/lite/7b/8b/14b/turbo/deepseek-chat 等）；
 *   3. 其余已启用服务商的首个非 CLI 已保存模型。
 */
export function resolveRecommendedHybridModelKey(
  providerConfigs?: ProviderConfigs | null,
): string | null {
  if (!providerConfigs) return null
  const candidates: Array<{ providerId: string; key: string; model: string }> = []
  const keys = Object.keys(providerConfigs)
  const ordered = [
    ...keys.filter((k) => !k.startsWith("custom-")),
    ...keys.filter((k) => k.startsWith("custom-")),
  ]
  for (const key of ordered) {
    if (HYBRID_SKIPPED_CLI_PROVIDERS.has(key)) continue
    const cfg = providerConfigs[key]
    if (!cfg) continue
    const isCustom = key.startsWith("custom-")
    if (!isCustom && cfg.enabled !== true) continue
    if (isCustom && cfg.enabled === false) continue
    for (const saved of cfg.savedModels ?? []) {
      const model = saved.model?.trim()
      if (!model) continue
      candidates.push({ providerId: key, key: `${key}/${model}`, model })
    }
  }
  if (candidates.length === 0) return null
  const ollamaPick = candidates.find((c) => c.providerId === "ollama")
  if (ollamaPick) return ollamaPick.key
  const lightPick = candidates.find((c) => HYBRID_LIGHTWEIGHT_MODEL_RE.test(c.model))
  if (lightPick) return lightPick.key
  return candidates[0]!.key
}

/** 统计已启用服务商下的已保存模型总数（过滤未启用内置源与空 model 项）。 */
export function countEnabledSavedModels(
  providerConfigs?: ProviderConfigs | null,
): number {
  if (!providerConfigs) return 0
  let total = 0
  for (const [key, cfg] of Object.entries(providerConfigs)) {
    if (!cfg) continue
    const isCustom = key.startsWith("custom-")
    if (!isCustom && cfg.enabled !== true) continue
    if (isCustom && cfg.enabled === false) continue
    total += cfg.savedModels?.filter((m) => Boolean(m.model?.trim())).length ?? 0
  }
  return total
}

/** 合规跳转至 Antigravity ACP 面板并预先切换到隔离只读的 `reviewer` 审校槽（绝不自动发送消息）。 */
export function openAntigravityAcpReviewerSlot(
  setActiveView?: WikiState["setActiveView"],
): void {
  useAntigravityAcpStore.getState().requestSlotHandoff("reviewer")
  setActiveView?.("antigravityAcp")
}

interface ChecklistItemProps {
  ready: boolean
  title: string
  detail: string
  actionLabel?: string
  actionTestId?: string
  onAction?: () => void
  testId: string
}

function HybridChecklistItem({
  ready,
  title,
  detail,
  actionLabel,
  actionTestId,
  onAction,
  testId,
}: ChecklistItemProps) {
  return (
    <div
      data-testid={testId}
      data-ready={ready ? "true" : "false"}
      className="flex items-start justify-between gap-2 rounded-lg border border-border/60 bg-background/70 px-3 py-2 text-xs"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        {ready ? (
          <CheckCircle2
            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success-foreground"
            aria-hidden="true"
          />
        ) : (
          <Circle
            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
        )}
        <div className="min-w-0 flex-1">
          <div className="font-medium text-foreground">{title}</div>
          <p className="mt-0.5 break-words text-[0.6875rem] leading-4 text-muted-foreground">
            {detail}
          </p>
        </div>
      </div>
      {actionLabel && onAction ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-6 shrink-0 px-2 text-[0.6875rem]"
          data-testid={actionTestId}
          onClick={onAction}
        >
          {actionLabel}
        </Button>
      ) : null}
    </div>
  )
}

export interface NovelAntigravityHybridCardProps {
  llmConfig: LlmConfig
  novelConfig: NovelConfig
  embeddingConfig?: Partial<EmbeddingConfig> | null
  providerConfigs?: ProviderConfigs | null
  defaultLlmModel?: string
  aiChatModel?: string
  hasProject: boolean
  onUpdateNovelConfig: (patch: Partial<NovelConfig>) => void
  onOpenSettingsCategory: (category: SettingsCategoryId) => void
  onOpenAntigravityReviewer: () => void
  showNovelSettingsLink?: boolean
  hasInlineRoutesBelow?: boolean
  testId?: string
}

function HybridCardHeader({
  mode,
  hasProject,
  showNovelSettingsLink,
  testId,
  onOpenAntigravityReviewer,
  onOpenSettingsCategory,
}: {
  mode: "golden_hybrid" | "full_api" | "pure_subscription"
  hasProject: boolean
  showNovelSettingsLink: boolean
  testId: string
  onOpenAntigravityReviewer: () => void
  onOpenSettingsCategory: (category: SettingsCategoryId) => void
}) {
  const { t } = useTranslation()
  const isGoldenHybrid = mode === "golden_hybrid"
  const isPureSubscription = mode === "pure_subscription"

  return (
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <Database className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
          <h4 className="text-sm font-semibold text-foreground">
            {t("novel.hybridCard.title", { defaultValue: "AGY Golden Hybrid Readiness" })}
          </h4>
          <span
            data-testid={`${testId}-mode-badge`}
            className={`inline-flex items-center rounded-full px-2 py-0.5 text-[0.6875rem] font-medium ${
              isGoldenHybrid
                ? "bg-success/20 text-success-foreground"
                : isPureSubscription
                  ? "bg-warning/20 text-warning-foreground"
                  : "bg-secondary text-foreground"
            }`}
          >
            {t(`antigravityAcp.memoryMode.modes.${mode}`, { defaultValue: mode })}
          </span>
        </div>
        <p className="text-xs leading-5 text-muted-foreground">
          {t("novel.hybridCard.subtitle", {
            defaultValue:
              "Recommended workflow: keep prose drafting and isolated review on Antigravity subscription (ACP / dual-profile MCP), while assigning a lightweight API or local Ollama model for automatic summaries and memory extraction.",
          })}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="h-7 px-2.5 text-xs"
          disabled={!hasProject}
          title={
            !hasProject
              ? t("novel.hybridCard.openReviewerNoProject", {
                  defaultValue: "Open a novel project first before switching to the Antigravity ACP reviewer slot.",
                })
              : undefined
          }
          data-testid="hybrid-open-acp-reviewer"
          onClick={onOpenAntigravityReviewer}
        >
          <Bot className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
          {t("novel.hybridCard.openAcpReviewerBtn", {
            defaultValue: "Open AGY Reviewer (reviewer [RO])",
          })}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 px-2.5 text-xs"
          data-testid="hybrid-open-external-control"
          onClick={() => onOpenSettingsCategory("external-control")}
        >
          <Settings2 className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
          {t("novel.hybridCard.openExternalControlBtn", {
            defaultValue: "Dual-Profile External MCP",
          })}
        </Button>
        {showNovelSettingsLink ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs"
            data-testid="hybrid-open-novel-settings"
            onClick={() => onOpenSettingsCategory("novel")}
          >
            <SlidersHorizontal className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            {t("novel.hybridCard.openNovelSettingsBtn", {
              defaultValue: "All Novel Settings",
            })}
          </Button>
        ) : null}
      </div>
    </div>
  )
}

function HybridChecklistGrid({
  savedModelCount,
  extractModel,
  summaryModel,
  canAutoExtract,
  hasInlineRoutesBelow,
  autoIngestOnSave,
  embeddingEnabled,
  onUpdateNovelConfig,
  onOpenSettingsCategory,
}: {
  savedModelCount: number
  extractModel: string
  summaryModel: string
  canAutoExtract: boolean
  hasInlineRoutesBelow: boolean
  autoIngestOnSave: boolean
  embeddingEnabled: boolean
  onUpdateNovelConfig: (patch: Partial<NovelConfig>) => void
  onOpenSettingsCategory: (category: SettingsCategoryId) => void
}) {
  const { t } = useTranslation()
  const notConfiguredLabel = t("novel.modelRoutes.notConfigured", { defaultValue: "Not configured" })
  const hasExtractAndSummary = Boolean(extractModel && summaryModel)
  const extractModelInactive = Boolean(extractModel) && !canAutoExtract
  const extractSummaryReady = hasExtractAndSummary && canAutoExtract
  const extractSummaryDetail = extractModelInactive
    ? t("novel.hybridCard.extractSummaryUnavailable", {
        extract: extractModel,
        summary: summaryModel || notConfiguredLabel,
        defaultValue: `Models configured (Extract: ${extractModel} · Summary: ${summaryModel || "Not configured"}), but the provider is disabled or missing a valid API key / endpoint, so auto-extraction is inactive.`,
      })
    : hasExtractAndSummary
      ? t("novel.hybridCard.extractSummaryBothSet", {
          extract: extractModel,
          summary: summaryModel,
          defaultValue: `Extract: ${extractModel} · Summary: ${summaryModel}`,
        })
      : extractModel || summaryModel
        ? t("novel.hybridCard.extractSummaryPartial", {
            extract: extractModel || notConfiguredLabel,
            summary: summaryModel || notConfiguredLabel,
            defaultValue: `Extract: ${extractModel || "Not configured"} · Summary: ${summaryModel || "Not configured"}`,
          })
        : hasInlineRoutesBelow
          ? t("novel.hybridCard.extractSummaryMissing", {
              defaultValue:
                "No dedicated extraction/summary model assigned yet; uncheck Follow below to select a lightweight or local model.",
            })
          : t("novel.hybridCard.extractSummaryMissingNoRoutes", {
              defaultValue:
                "Complete Step 1 to add a lightweight API or local Ollama model first, then assign extraction and summary models directly on this page.",
            })

  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      <HybridChecklistItem
        testId="hybrid-check-provider"
        ready={savedModelCount > 0}
        title={t("novel.hybridCard.stepProviderTitle", {
          defaultValue: "1. Lightweight / local extraction provider",
        })}
        detail={
          savedModelCount > 0
            ? t("novel.hybridCard.stepProviderReady", {
                count: savedModelCount,
                defaultValue: `${savedModelCount} enabled saved model(s) ready for summaries and memory extraction.`,
              })
            : t("novel.hybridCard.stepProviderMissing", {
                defaultValue: "No enabled saved models yet; add local Ollama or a lightweight API provider first.",
              })
        }
        actionLabel={t("novel.hybridCard.configureLlmBtn", { defaultValue: "Configure LLM" })}
        actionTestId="hybrid-open-llm-settings"
        onAction={() => onOpenSettingsCategory("llm")}
      />

      <HybridChecklistItem
        testId="hybrid-check-extract-summary"
        ready={extractSummaryReady}
        title={t("novel.hybridCard.stepExtractSummaryTitle", {
          defaultValue: "2. Explicitly assign extract & summary models",
        })}
        detail={extractSummaryDetail}
      />

      <HybridChecklistItem
        testId="hybrid-check-auto-ingest"
        ready={autoIngestOnSave}
        title={t("novel.hybridCard.stepAutoIngestTitle", {
          defaultValue: "3. Auto-extract memories after saving",
        })}
        detail={
          autoIngestOnSave
            ? t("novel.hybridCard.stepAutoIngestOn", {
                defaultValue: "Enabled: accepting a chapter draft automatically updates characters, foreshadowing, and canon memory.",
              })
            : t("novel.hybridCard.stepAutoIngestOff", {
                defaultValue: "Disabled: accepting a draft will not automatically run the extraction model.",
              })
        }
        actionLabel={
          autoIngestOnSave
            ? t("novel.hybridCard.turnOffBtn", { defaultValue: "Turn Off" })
            : t("novel.hybridCard.turnOnBtn", { defaultValue: "Enable Now" })
        }
        actionTestId="hybrid-toggle-auto-ingest"
        onAction={() => onUpdateNovelConfig({ autoIngestOnSave: !autoIngestOnSave })}
      />

      <HybridChecklistItem
        testId="hybrid-check-embedding"
        ready={embeddingEnabled}
        title={t("novel.hybridCard.stepEmbeddingTitle", {
          defaultValue: "4. Semantic Vector Retrieval (Embedding, optional)",
        })}
        detail={
          embeddingEnabled
            ? t("novel.hybridCard.stepEmbeddingOn", {
                defaultValue: "Enabled: fused with keyword search to improve long-range foreshadowing recall.",
              })
            : t("novel.hybridCard.stepEmbeddingOff", {
                defaultValue: "Not enabled (optional): recommended for 30+ chapter novels to strengthen cross-arc recall.",
              })
        }
        actionLabel={t("novel.hybridCard.configureEmbeddingBtn", {
          defaultValue: "Configure Embedding",
        })}
        actionTestId="hybrid-open-embedding-settings"
        onAction={() => onOpenSettingsCategory("embedding")}
      />
    </div>
  )
}

export function NovelAntigravityHybridCard({
  llmConfig,
  novelConfig,
  embeddingConfig,
  providerConfigs,
  defaultLlmModel = "",
  aiChatModel = "",
  hasProject,
  onUpdateNovelConfig,
  onOpenSettingsCategory,
  onOpenAntigravityReviewer,
  showNovelSettingsLink = false,
  hasInlineRoutesBelow = true,
  testId = "novel-antigravity-hybrid-card",
}: NovelAntigravityHybridCardProps) {
  const { t } = useTranslation()

  const memoryModeInfo = useMemo(
    () =>
      detectAntigravityMemoryMode(llmConfig, novelConfig, embeddingConfig, {
        providerConfigs: providerConfigs ?? {},
        defaultLlmModel,
        aiChatModel,
      }),
    [aiChatModel, defaultLlmModel, embeddingConfig, llmConfig, novelConfig, providerConfigs],
  )

  const savedModelCount = useMemo(
    () => countEnabledSavedModels(providerConfigs),
    [providerConfigs],
  )
  const recommendedModelKey = useMemo(
    () => resolveRecommendedHybridModelKey(providerConfigs),
    [providerConfigs],
  )
  const taskModels = useMemo(() => resolveNovelTaskModels(novelConfig), [novelConfig])
  const extractModel = taskModels.extract.trim()
  const summaryModel = taskModels.summary.trim()
  const autoIngestOnSave = novelConfig.autoIngestOnSave !== false
  const embeddingEnabled = Boolean(embeddingConfig?.enabled)
  const isPureSubscription = memoryModeInfo.mode === "pure_subscription"
  const isGoldenHybrid = memoryModeInfo.mode === "golden_hybrid"
  const canOneClickEnableHybrid =
    Boolean(recommendedModelKey) && (!extractModel || !summaryModel || !autoIngestOnSave)

  return (
    <section
      aria-label={t("novel.hybridCard.title", { defaultValue: "AGY Golden Hybrid Readiness" })}
      data-testid={testId}
      data-memory-mode={memoryModeInfo.mode}
      className={`space-y-3 rounded-xl border p-4 ${
        isGoldenHybrid
          ? "border-success/40 bg-success/5"
          : isPureSubscription
            ? "border-warning/45 bg-warning/5"
            : "border-border/75 bg-card"
      }`}
    >
      <HybridCardHeader
        mode={memoryModeInfo.mode}
        hasProject={hasProject}
        showNovelSettingsLink={showNovelSettingsLink}
        testId={testId}
        onOpenAntigravityReviewer={onOpenAntigravityReviewer}
        onOpenSettingsCategory={onOpenSettingsCategory}
      />
      {canOneClickEnableHybrid && recommendedModelKey ? (
        <div
          data-testid="hybrid-one-click-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-xs"
        >
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              <Sparkles className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
              <span>
                {t("novel.hybridCard.oneClickTitle", {
                  model: recommendedModelKey,
                  defaultValue: `Lightweight model detected: ${recommendedModelKey}`,
                })}
              </span>
            </div>
            <p className="text-[0.6875rem] text-muted-foreground">
              {t("novel.hybridCard.oneClickHint", {
                defaultValue:
                  "Bind empty extraction & summary slots to this lightweight model and turn on auto-extract on save in one click. Existing explicit overrides are preserved.",
              })}
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            className="h-7 shrink-0 px-2.5 text-xs"
            data-testid="hybrid-one-click-enable"
            onClick={() =>
              onUpdateNovelConfig({
                taskModels: {
                  ...taskModels,
                  extract: extractModel || recommendedModelKey,
                  summary: summaryModel || recommendedModelKey,
                },
                autoIngestOnSave: true,
              })
            }
          >
            <Sparkles className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            {t("novel.hybridCard.oneClickEnableBtn", {
              defaultValue: "Enable Golden Hybrid",
            })}
          </Button>
        </div>
      ) : null}
      <HybridChecklistGrid
        savedModelCount={savedModelCount}
        extractModel={extractModel}
        summaryModel={summaryModel}
        canAutoExtract={memoryModeInfo.canAutoExtract}
        hasInlineRoutesBelow={hasInlineRoutesBelow}
        autoIngestOnSave={autoIngestOnSave}
        embeddingEnabled={embeddingEnabled}
        onUpdateNovelConfig={onUpdateNovelConfig}
        onOpenSettingsCategory={onOpenSettingsCategory}
      />
    </section>
  )
}

export interface NovelReviewAntigravityNoticeProps {
  hasProject: boolean
  reviewBeforeSave: boolean
  onOpenAntigravityReviewer: () => void
  onOpenExternalControl: () => void
  onDisableReviewBeforeSave: () => void
  testId?: string
}

/** 审稿模型（reviewModel）下方的 Google Antigravity 合规审稿说明与快捷跳转卡片。 */
export function NovelReviewAntigravityNotice({
  hasProject,
  reviewBeforeSave,
  onOpenAntigravityReviewer,
  onOpenExternalControl,
  onDisableReviewBeforeSave,
  testId = "novel-review-antigravity-notice",
}: NovelReviewAntigravityNoticeProps) {
  const { t } = useTranslation()

  return (
    <div
      role="note"
      data-testid={testId}
      className="space-y-2 rounded-md border border-border/75 bg-muted/30 px-3 py-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium text-foreground">
          <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
          <span>
            {t("novel.reviewAgyNotice.title", {
              defaultValue: "Use Google Antigravity for Review (Compliant Channel)",
            })}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="h-6 px-2 text-[0.6875rem]"
            disabled={!hasProject}
            title={
              !hasProject
                ? t("novel.hybridCard.openReviewerNoProject", {
                    defaultValue: "Open a novel project first before switching to the Antigravity ACP reviewer slot.",
                  })
                : undefined
            }
            data-testid="review-open-acp-reviewer"
            onClick={onOpenAntigravityReviewer}
          >
            <Bot className="mr-1 h-3 w-3" aria-hidden="true" />
            {t("novel.reviewAgyNotice.openAcpReviewerBtn", {
              defaultValue: "Open ACP Reviewer",
            })}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-6 px-2 text-[0.6875rem]"
            data-testid="review-open-external-control"
            onClick={onOpenExternalControl}
          >
            {t("novel.reviewAgyNotice.openExternalControlBtn", {
              defaultValue: "Dual-Profile External MCP",
            })}
          </Button>
        </div>
      </div>
      <p className="leading-5 text-muted-foreground">
        {t("novel.reviewAgyNotice.body", {
          defaultValue:
            "Per Google Antigravity Terms of Service, subscription accounts cannot be exposed as a raw API provider in this dropdown. To review drafts with AGY, use the built-in Antigravity ACP 'reviewer [RO]' read-only slot or dual-profile External MCP (niko-buddy-reviewer).",
        })}
      </p>
      {reviewBeforeSave ? (
        <div
          data-testid="review-before-save-acp-hint"
          className="flex flex-wrap items-center justify-between gap-2 rounded border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-[0.6875rem] text-warning-foreground"
        >
          <span>
            {t("novel.reviewAgyNotice.reviewBeforeSaveHint", {
              defaultValue:
                "Auto-review before saving is enabled; if you review primarily via AGY ACP, disable it to avoid extra API review calls.",
            })}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-6 shrink-0 px-2 text-[0.6875rem]"
            data-testid="review-disable-before-save"
            onClick={onDisableReviewBeforeSave}
          >
            {t("novel.reviewAgyNotice.disableReviewBeforeSaveBtn", {
              defaultValue: "Disable Auto-Review",
            })}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

const SUMMARY_ROUTE_ROLES = [
  { task: "review", slot: "review", labelKey: "novel.modelRoutes.taskReview", defaultLabel: "Chapter Review" },
  { task: "summary", slot: "summary", labelKey: "novel.modelRoutes.taskSummary", defaultLabel: "Plot Summary" },
  { task: "extract", slot: "extract", labelKey: "novel.modelRoutes.taskExtract", defaultLabel: "Memory Extraction" },
  { task: "planner", slot: "planner", labelKey: "novel.modelRoutes.taskPlanner", defaultLabel: "Planning / Breakdown" },
  { task: "polish", slot: "polish", labelKey: "novel.modelRoutes.taskPolish", defaultLabel: "Polish / Repair" },
  {
    task: "canon_audit",
    slot: "canonAudit",
    labelKey: "novel.modelRoutes.taskCanonAudit",
    defaultLabel: "Canon Audit",
  },
] as const

export interface NovelModelRoutesSummaryCardProps {
  llmConfig: LlmConfig
  novelConfig: NovelConfig
  embeddingConfig?: Partial<EmbeddingConfig> | null
  providerConfigs?: ProviderConfigs | null
  aiChatModel?: string
  defaultLlmModel?: string
  onOpenModelRoutes: () => void
  testId?: string
}

interface SummaryRouteItem {
  readonly task: string
  readonly labelKey: string
  readonly defaultLabel: string
  readonly model: string
  readonly followsReview: boolean
}

function ModelRoutesSummaryHeader({
  mode,
  testId,
  onOpenModelRoutes,
}: {
  mode: "golden_hybrid" | "full_api" | "pure_subscription"
  testId: string
  onOpenModelRoutes: () => void
}) {
  const { t } = useTranslation()
  const isGoldenHybrid = mode === "golden_hybrid"
  const isPureSubscription = mode === "pure_subscription"
  return (
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <Route className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
          <h3 className="text-sm font-semibold text-foreground">
            {t("novel.modelRoutesSummary.title", {
              defaultValue: "Model Routing & AGY Hybrid Mode",
            })}
          </h3>
          <span
            data-testid={`${testId}-mode-badge`}
            className={`inline-flex items-center rounded-full px-2 py-0.5 text-[0.6875rem] font-medium ${
              isGoldenHybrid
                ? "bg-success/20 text-success-foreground"
                : isPureSubscription
                  ? "bg-warning/20 text-warning-foreground"
                  : "bg-secondary text-foreground"
            }`}
          >
            {t(`antigravityAcp.memoryMode.modes.${mode}`, {
              defaultValue: mode,
            })}
          </span>
        </div>
        <p className="text-xs leading-5 text-muted-foreground">
          {t("novel.modelRoutesSummary.description", {
            defaultValue:
              "Drafting always follows the active AI chat model. Manage all 6 per-task model overrides and AGY Golden Hybrid readiness in Model Routes.",
          })}
        </p>
      </div>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        className="h-7 shrink-0 px-2.5 text-xs"
        data-testid="novel-open-model-routes"
        onClick={onOpenModelRoutes}
      >
        <Route className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
        {t("novel.modelRoutesSummary.openRoutesBtn", {
          defaultValue: "Open Model Routes",
        })}
      </Button>
    </div>
  )
}

function ModelRoutesSummaryList({ routeItems }: { routeItems: readonly SummaryRouteItem[] }) {
  const { t } = useTranslation()
  return (
    <ul
      data-testid="novel-model-routes-summary-routes"
      className="flex flex-wrap gap-1.5 text-[0.6875rem]"
    >
      {routeItems.map((item) => (
        <li
          key={item.task}
          data-testid={`novel-model-routes-summary-route-${item.task}`}
          className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 ${
            item.model
              ? "border-primary/35 bg-primary/10 text-foreground"
              : "border-border/60 bg-background/70 text-muted-foreground"
          }`}
        >
          <span className="font-medium text-foreground">
            {t(item.labelKey, { defaultValue: item.defaultLabel })}
          </span>
          <span className={item.model ? "font-mono text-primary" : ""}>
            {item.model
              ? item.model
              : item.followsReview
                ? t("novel.modelRoutes.badgeFollowReview", {
                    defaultValue: "Follows Review Model",
                  })
                : t("novel.modelRoutesSummary.followPrimary", {
                    defaultValue: "Follows primary",
                  })}
          </span>
        </li>
      ))}
    </ul>
  )
}

/**
 * 小说设置页顶部的紧凑只读模型路由摘要卡：
 * 实时展示 AGY 混合模式、主模型与 6 角色路由生效状态，一键直达权威编辑页 `ModelRoutesView`
 * （Writer Mode 与 Advanced Mode 下均可直达，零重复表单）。
 */
export function NovelModelRoutesSummaryCard({
  llmConfig,
  novelConfig,
  embeddingConfig,
  providerConfigs,
  aiChatModel = "",
  defaultLlmModel = "",
  onOpenModelRoutes,
  testId = "novel-model-routes-summary-card",
}: NovelModelRoutesSummaryCardProps) {
  const { t } = useTranslation()

  const memoryModeInfo = useMemo(
    () =>
      detectAntigravityMemoryMode(llmConfig, novelConfig, embeddingConfig, {
        providerConfigs: providerConfigs ?? {},
        defaultLlmModel,
        aiChatModel,
      }),
    [aiChatModel, defaultLlmModel, embeddingConfig, llmConfig, novelConfig, providerConfigs],
  )

  const primaryModel =
    aiChatModel.trim() || defaultLlmModel.trim() || llmConfig.model?.trim() || ""
  const taskModels = useMemo(() => resolveNovelTaskModels(novelConfig), [novelConfig])
  const reviewOverride = taskModels.review.trim()

  const routeItems = useMemo(
    () =>
      SUMMARY_ROUTE_ROLES.map((entry) => {
        const model = taskModels[entry.slot].trim()
        const followsReview = entry.task === "canon_audit" && !model && reviewOverride !== ""
        return {
          ...entry,
          model,
          followsReview,
        }
      }),
    [taskModels, reviewOverride],
  )

  const overriddenCount = routeItems.filter((item) => item.model !== "").length
  const isGoldenHybrid = memoryModeInfo.mode === "golden_hybrid"
  const isPureSubscription = memoryModeInfo.mode === "pure_subscription"

  return (
    <section
      aria-label={t("novel.modelRoutesSummary.title", {
        defaultValue: "Model Routing & AGY Hybrid Mode",
      })}
      data-testid={testId}
      data-memory-mode={memoryModeInfo.mode}
      className={`space-y-3 rounded-xl border p-4 ${
        isGoldenHybrid
          ? "border-success/40 bg-success/5"
          : isPureSubscription
            ? "border-warning/45 bg-warning/5"
            : "border-border/75 bg-card"
      }`}
    >
      <ModelRoutesSummaryHeader
        mode={memoryModeInfo.mode}
        testId={testId}
        onOpenModelRoutes={onOpenModelRoutes}
      />

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <div className="flex items-center gap-1.5" data-testid="novel-model-routes-summary-primary">
          <span>
            {t("novel.modelRoutesSummary.primaryModel", { defaultValue: "Primary model" })}:
          </span>
          <span className="font-mono text-foreground">
            {primaryModel ||
              t("novel.modelRoutes.notConfigured", { defaultValue: "Not configured" })}
          </span>
        </div>
        <span data-testid="novel-model-routes-summary-count">
          {overriddenCount > 0
            ? t("novel.modelRoutesSummary.overriddenCount", {
                count: overriddenCount,
                total: SUMMARY_ROUTE_ROLES.length,
                defaultValue: `${overriddenCount} / ${SUMMARY_ROUTE_ROLES.length} task routes overridden`,
              })
            : t("novel.modelRoutesSummary.allFollowing", {
                defaultValue: "All 6 task routes follow the primary / review model",
              })}
        </span>
      </div>

      <ModelRoutesSummaryList routeItems={routeItems} />
    </section>
  )
}
