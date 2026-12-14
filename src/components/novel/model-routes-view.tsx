/**
 * model-routes-view.tsx — 写作模型分工与 AGY 黄金混合配置视图（响应式订阅 + 页内直编）。
 *
 * ## 职责
 *   - 响应式订阅 `useWikiStore`（切设置返回立即同步，不留陈旧缓存）；
 *   - 使用 `@/lib/novel` 的 `resolveNovelModel` 真实解析四条核心写作任务路由与三条可选角色路由，
 *     明确标出「专用覆盖」或「跟随主模型/审稿模型」，并支持页内直改与模型联通测试；
 *   - 集成 AGY 黄金混合（`golden_hybrid`）就绪状态卡与审稿合规通道入口（ACP `reviewer [RO]`）；
 *   - 若已开启多模型共识，展示写作共识与审稿共识席位；
 *   - 提供「前往模型设置」「前往向量检索设置」「前往写作规则设置」快捷入口。
 *
 * @license MIT © Niko Buddy
 */

import { useMemo } from "react"
import { useTranslation } from "react-i18next"
import { Cpu, Database, Settings2, Users } from "lucide-react"
import { ReportPage, ReportSection } from "./report-page"
import { Button } from "@/components/ui/button"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import {
  NovelAntigravityHybridCard,
  countEnabledSavedModels,
  openAntigravityAcpReviewerSlot,
} from "@/components/settings/sections/novel-antigravity-hybrid-card"
import {
  InlineRouteControls,
  useModelRoutesTester,
  useModelRoutesUpdater,
  type RouteModelTestStates,
} from "./model-routes-editor-section"
import {
  NOVEL_ROLE_TEMPERATURES,
  resolveNovelModel,
  type NovelTaskType,
  type TestableNovelModelTask,
} from "@/lib/novel/tools"
import {
  useWikiStore,
  type LlmConfig,
  type NovelConfig,
  type ProviderConfigs,
  type SettingsCategoryId,
} from "@/stores/wiki-store"

/** 四条核心写作任务路由（与 model-resolver.ts 的真实解析对齐）。 */
export type CoreNovelRouteTask = Extract<NovelTaskType, "writing" | "review" | "summary" | "extract">

/** 三条可选分角色路由（留空沿用主模型/审稿模型，零行为变更）。 */
export type OptionalRoleRouteTask = Extract<NovelTaskType, "planner" | "polish" | "canon_audit">

const CORE_ROUTE_TASKS: readonly {
  readonly task: CoreNovelRouteTask
  readonly labelKey: string
  readonly defaultLabel: string
  readonly lockedTemperature?: number
}[] = [
  {
    task: "writing",
    labelKey: "novel.modelRoutes.taskWriting",
    defaultLabel: "正文写作",
    lockedTemperature: NOVEL_ROLE_TEMPERATURES.writing,
  },
  {
    task: "review",
    labelKey: "novel.modelRoutes.taskReview",
    defaultLabel: "章节审稿",
    lockedTemperature: NOVEL_ROLE_TEMPERATURES.review,
  },
  { task: "summary", labelKey: "novel.modelRoutes.taskSummary", defaultLabel: "剧情摘要" },
  { task: "extract", labelKey: "novel.modelRoutes.taskExtract", defaultLabel: "记忆提取" },
]

const OPTIONAL_ROLE_TASKS: readonly {
  readonly task: OptionalRoleRouteTask
  readonly labelKey: string
  readonly defaultLabel: string
  readonly lockedTemperature: number
  readonly fallbackTarget: "primary" | "review"
}[] = [
  {
    task: "planner",
    labelKey: "novel.modelRoutes.taskPlanner",
    defaultLabel: "规划/分镜",
    lockedTemperature: NOVEL_ROLE_TEMPERATURES.planner,
    fallbackTarget: "primary",
  },
  {
    task: "polish",
    labelKey: "novel.modelRoutes.taskPolish",
    defaultLabel: "润色/返修",
    lockedTemperature: NOVEL_ROLE_TEMPERATURES.polish,
    fallbackTarget: "primary",
  },
  {
    task: "canon_audit",
    labelKey: "novel.modelRoutes.taskCanonAudit",
    defaultLabel: "正典审计",
    lockedTemperature: NOVEL_ROLE_TEMPERATURES.canon_audit,
    fallbackTarget: "review",
  },
]

export interface CoreModelRouteRow {
  readonly task: CoreNovelRouteTask
  readonly labelKey: string
  readonly defaultLabel: string
  readonly configuredModel: string
  readonly resolvedModel: string
  readonly isOverride: boolean
  readonly lockedTemperature?: number
}

export interface OptionalRoleRouteRow {
  readonly task: OptionalRoleRouteTask
  readonly labelKey: string
  readonly defaultLabel: string
  readonly configuredModel: string
  readonly resolvedModel: string
  readonly isOverride: boolean
  readonly lockedTemperature: number
  readonly fallbackTarget: "primary" | "review"
}

export interface ModelSourceRow {
  readonly id: string
  readonly label: string
  readonly savedModelCount: number
}

export interface ConsensusSeatSummary {
  readonly enabled: boolean
  readonly draftModels: readonly string[]
  readonly reviewGroups: ReadonlyArray<{ readonly dimension: string; readonly models: readonly string[] }>
  readonly debateRounds: number
}

export interface ModelRoutesSnapshot {
  readonly primaryModelId: string
  readonly defaultLlmModel: string
  readonly aiChatModel: string
  readonly routes: readonly CoreModelRouteRow[]
  readonly roleRoutes: readonly OptionalRoleRouteRow[]
  readonly consensus: ConsensusSeatSummary
  readonly sources: readonly ModelSourceRow[]
}

/** 装载输入（全局 store 切片；显式传参以便脱离 Tauri 单元测试）。 */
export interface ModelRoutesStoreSlice {
  readonly llmConfig: LlmConfig
  readonly novelConfig: NovelConfig
  readonly defaultLlmModel: string
  readonly aiChatModel: string
  readonly providerConfigs: ProviderConfigs
}

/**
 * 纯装载：基于真实 `resolveNovelModel` 解析四条写作任务路由 + 多模型共识席位 + 已配置服务商摘要。
 * 主模型与所有任务覆盖均为空 → 返回 null（诚实「未配置」，不编造绑定）。
 */
export function loadModelRoutesSnapshot(slice: ModelRoutesStoreSlice): ModelRoutesSnapshot | null {
  const aiChat = slice.aiChatModel?.trim() ?? ""
  const defaultModel = slice.defaultLlmModel?.trim() ?? ""
  const baseConfigModel = slice.llmConfig.model?.trim() ?? ""
  const primaryModelId = aiChat || defaultModel || baseConfigModel

  const taskOverrides: Record<CoreNovelRouteTask, string> = {
    writing: "",
    review: slice.novelConfig.reviewModel?.trim() ?? "",
    summary: slice.novelConfig.summaryModel?.trim() ?? "",
    extract: slice.novelConfig.extractModel?.trim() ?? "",
  }

  const optionalOverrides: Record<OptionalRoleRouteTask, string> = {
    planner: slice.novelConfig.plannerModel?.trim() ?? "",
    polish: slice.novelConfig.polishModel?.trim() ?? "",
    canon_audit: slice.novelConfig.canonAuditModel?.trim() ?? "",
  }

  const hasAnyModel =
    primaryModelId !== "" ||
    Object.values(taskOverrides).some((m) => m !== "") ||
    Object.values(optionalOverrides).some((m) => m !== "") ||
    countEnabledSavedModels(slice.providerConfigs) > 0
  if (!hasAnyModel) return null

  const storeSnapshot = {
    providerConfigs: slice.providerConfigs,
    defaultLlmModel: slice.defaultLlmModel,
    aiChatModel: slice.aiChatModel,
  }

  const routes: readonly CoreModelRouteRow[] = CORE_ROUTE_TASKS.map((entry) => {
    const override = taskOverrides[entry.task]
    const resolved = resolveNovelModel(slice.llmConfig, slice.novelConfig, entry.task, storeSnapshot)
    const resolvedLabel = override || resolved.model?.trim() || primaryModelId
    return {
      task: entry.task,
      labelKey: entry.labelKey,
      defaultLabel: entry.defaultLabel,
      configuredModel: override,
      resolvedModel: resolvedLabel,
      isOverride: override !== "",
      ...(entry.lockedTemperature !== undefined ? { lockedTemperature: entry.lockedTemperature } : {}),
    }
  })

  const reviewOverride = taskOverrides.review
  const roleRoutes: readonly OptionalRoleRouteRow[] = OPTIONAL_ROLE_TASKS.map((entry) => {
    const override = optionalOverrides[entry.task]
    const resolved = resolveNovelModel(slice.llmConfig, slice.novelConfig, entry.task, storeSnapshot)
    const followsReview = entry.task === "canon_audit" && !override && reviewOverride !== ""
    const resolvedLabel =
      override || (followsReview ? reviewOverride : "") || resolved.model?.trim() || primaryModelId
    return {
      task: entry.task,
      labelKey: entry.labelKey,
      defaultLabel: entry.defaultLabel,
      configuredModel: override,
      resolvedModel: resolvedLabel,
      isOverride: override !== "",
      lockedTemperature: entry.lockedTemperature,
      fallbackTarget: entry.fallbackTarget,
    }
  })

  const draftModels = (slice.novelConfig.consensusWritingModels ?? [])
    .map((m) => m.trim())
    .filter(Boolean)
  const reviewGroups = Object.entries(slice.novelConfig.consensusReviewModels ?? {})
    .map(([dimension, models]) => ({
      dimension,
      models: (models ?? []).map((m) => m.trim()).filter(Boolean),
    }))
    .filter((group) => group.models.length > 0)

  const sources: readonly ModelSourceRow[] = Object.entries(slice.providerConfigs).map(
    ([id, override]) => ({
      id,
      label: override.label?.trim() || id,
      savedModelCount: override.savedModels?.length ?? 0,
    }),
  )

  return {
    primaryModelId,
    defaultLlmModel: slice.defaultLlmModel,
    aiChatModel: slice.aiChatModel,
    routes,
    roleRoutes,
    consensus: {
      enabled: Boolean(slice.novelConfig.consensusEnabled),
      draftModels,
      reviewGroups,
      debateRounds: slice.novelConfig.consensusDebateRounds ?? 1,
    },
    sources,
  }
}

export interface ModelRoutesViewProps {
  /** 项目根路径（统一签名；本视图展示全局模型分工，未指定时显示空态）。 */
  readonly projectPath: string
}

export function ModelRoutesView({ projectPath }: ModelRoutesViewProps) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const novelConfig = useWikiStore((s) => s.novelConfig)
  const embeddingConfig = useWikiStore((s) => s.embeddingConfig)
  const defaultLlmModel = useWikiStore((s) => s.defaultLlmModel)
  const aiChatModel = useWikiStore((s) => s.aiChatModel)
  const providerConfigs = useWikiStore((s) => s.providerConfigs)
  const setNovelConfig = useWikiStore((s) => s.setNovelConfig)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const setActiveSettingsCategory = useWikiStore((s) => s.setActiveSettingsCategory)

  const trimmedProjectPath = projectPath.trim()
  const effectiveProjectPath = trimmedProjectPath || project?.path?.trim() || ""
  const hasProject = effectiveProjectPath !== ""

  const updateNovelConfig = useModelRoutesUpdater({
    novelConfig,
    projectId: project?.id,
    projectPath: effectiveProjectPath || undefined,
    setNovelConfigStore: setNovelConfig,
  })
  const { testStates, runModelTest } = useModelRoutesTester(llmConfig, novelConfig)

  const snapshot = useMemo(() => {
    if (trimmedProjectPath === "") return null
    return loadModelRoutesSnapshot({
      llmConfig,
      novelConfig,
      defaultLlmModel,
      aiChatModel,
      providerConfigs,
    })
  }, [aiChatModel, defaultLlmModel, llmConfig, novelConfig, providerConfigs, trimmedProjectPath])

  const openSettingsCategory = (category: SettingsCategoryId) => {
    setActiveSettingsCategory?.(category)
    setActiveView?.("settings")
  }

  const openLlmSettings = () => openSettingsCategory("llm")
  const openEmbeddingSettings = () => openSettingsCategory("embedding")
  const openNovelRouteSettings = () => openSettingsCategory("novel")
  const openExternalControlSettings = () => openSettingsCategory("external-control")
  const openAntigravityReviewer = () => openAntigravityAcpReviewerSlot(setActiveView)

  const hasOverride =
    (snapshot?.routes.some((row) => row.isOverride) ||
      snapshot?.roleRoutes.some((row) => row.isOverride)) ??
    false

  return (
    <ReportPage
      testId="model-routes-view"
      title={t("novel.modelRoutes.title", { defaultValue: "模型分工" })}
      description={t("novel.modelRoutes.descriptionEditable", {
        defaultValue:
          "查看并直接配置正文写作、章节审稿、剧情摘要、记忆提取及分角色使用的模型，实时掌控 AGY 黄金混合就绪状态。",
      })}
      actions={
        snapshot !== null ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="model-routes-open-llm-settings"
              onClick={openLlmSettings}
            >
              <Settings2 className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
              {t("novel.modelRoutes.openLlmSettings", { defaultValue: "前往模型设置" })}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="model-routes-open-embedding-settings"
              onClick={openEmbeddingSettings}
            >
              <Database className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
              {t("novel.modelRoutes.openEmbeddingSettings", { defaultValue: "向量检索设置" })}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="model-routes-open-novel-settings"
              onClick={openNovelRouteSettings}
            >
              <Settings2 className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
              {t("novel.modelRoutes.openNovelSettings", { defaultValue: "Novel Writing Settings" })}
            </Button>
          </div>
        ) : null
      }
    >
      {snapshot === null ? (
        <div className="flex flex-1 flex-col gap-4">
          <EditorialEmptyState
            testId="model-routes-empty"
            className="flex-1"
            icon={<Cpu className="h-5 w-5" />}
            title={t("novel.modelRoutes.nextStepTitle", { defaultValue: "当前状态" })}
            description={
              trimmedProjectPath === ""
                ? t("novel.modelRoutes.noProject", { defaultValue: "未指定项目路径，打开任意项目后查看全局模型分工" })
                : t("novel.modelRoutes.noModelConfigured", {
                    defaultValue: "尚未配置可用模型，请先前往模型设置完成接入",
                  })
            }
            primaryAction={{
              label: t("novel.modelRoutes.openLlmSettings", { defaultValue: "前往模型设置" }),
              onClick: openLlmSettings,
              testId: "model-routes-open-llm-settings",
              icon: <Settings2 className="h-3.5 w-3.5" />,
            }}
            secondaryAction={{
              label: t("novel.modelRoutes.openNovelSettings", { defaultValue: "Novel Writing Settings" }),
              onClick: openNovelRouteSettings,
              testId: "model-routes-open-novel-settings",
              icon: <Settings2 className="h-3.5 w-3.5" />,
            }}
          />
          {trimmedProjectPath !== "" ? (
            <NovelAntigravityHybridCard
              llmConfig={llmConfig}
              novelConfig={novelConfig}
              embeddingConfig={embeddingConfig}
              providerConfigs={providerConfigs}
              defaultLlmModel={defaultLlmModel}
              aiChatModel={aiChatModel}
              hasProject={hasProject}
              onUpdateNovelConfig={(patch) => void updateNovelConfig(patch)}
              onOpenSettingsCategory={openSettingsCategory}
              onOpenAntigravityReviewer={openAntigravityReviewer}
              showNovelSettingsLink
              hasInlineRoutesBelow={false}
              testId="model-routes-hybrid-card"
            />
          ) : null}
        </div>
      ) : (
        <div className="flex flex-1 flex-col gap-4">
          <NovelAntigravityHybridCard
            llmConfig={llmConfig}
            novelConfig={novelConfig}
            embeddingConfig={embeddingConfig}
            providerConfigs={providerConfigs}
            defaultLlmModel={defaultLlmModel}
            aiChatModel={aiChatModel}
            hasProject={hasProject}
            onUpdateNovelConfig={(patch) => void updateNovelConfig(patch)}
            onOpenSettingsCategory={openSettingsCategory}
            onOpenAntigravityReviewer={openAntigravityReviewer}
            showNovelSettingsLink
            testId="model-routes-hybrid-card"
          />
          <ModelRoutesSummaryStrip snapshot={snapshot} hasOverride={hasOverride} t={t} />
          <ModelRoutesCoreSection
            snapshot={snapshot}
            aiChatModel={aiChatModel}
            reviewModel={novelConfig.reviewModel ?? ""}
            reviewBeforeSave={Boolean(novelConfig.reviewBeforeSave)}
            hasProject={hasProject}
            providerConfigs={providerConfigs}
            testStates={testStates}
            onUpdateConfig={(patch) => void updateNovelConfig(patch)}
            onRunTest={(task) => void runModelTest(task)}
            onOpenEmbeddingSettings={openEmbeddingSettings}
            onOpenExternalControl={openExternalControlSettings}
            onOpenAntigravityReviewer={openAntigravityReviewer}
            t={t}
          />
          <ModelRoutesProvidersSection snapshot={snapshot} t={t} />
        </div>
      )}
    </ReportPage>
  )
}

type RoutesTranslator = (key: string, opts?: Record<string, unknown>) => string

function ModelRoutesSummaryStrip({
  snapshot,
  hasOverride,
  t,
}: {
  snapshot: ModelRoutesSnapshot
  hasOverride: boolean
  t: RoutesTranslator
}) {
  return (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
      <ReportSection title={t("novel.modelRoutes.nextStepTitle", { defaultValue: "当前状态" })} className="h-full">
        <p className="text-sm font-semibold text-foreground">
          {hasOverride
            ? t("novel.modelRoutes.hasOverridesSummary", {
                defaultValue: "部分环节已指定专用模型，其余环节跟随主模型运行。",
              })
            : t("novel.modelRoutes.allFollowPrimarySummary", {
                defaultValue:
                  "All four core stages currently follow the primary model. You can assign dedicated models for review, summary, extraction, or optional roles directly below.",
              })}
        </p>
      </ReportSection>
      <div
        data-testid="model-routes-temp-locks"
        role="region"
        aria-label={t("novel.modelRoutes.tempLockTitle", { defaultValue: "分角色温度锁定（原生 API）" })}
        className="flex h-full flex-col justify-between rounded-2xl border border-border/75 bg-card p-4 text-xs text-muted-foreground"
      >
        <p className="font-semibold text-foreground">
          {t("novel.modelRoutes.tempLockTitle", { defaultValue: "分角色温度锁定（原生 API）" })}
        </p>
        <p className="mt-1.5 font-mono text-foreground">
          {t("novel.modelRoutes.tempLockSummary", {
            planner: NOVEL_ROLE_TEMPERATURES.planner,
            writing: NOVEL_ROLE_TEMPERATURES.writing,
            polish: NOVEL_ROLE_TEMPERATURES.polish,
            review: NOVEL_ROLE_TEMPERATURES.review,
            defaultValue: `规划 ${NOVEL_ROLE_TEMPERATURES.planner} · 正文 ${NOVEL_ROLE_TEMPERATURES.writing} · 润色 ${NOVEL_ROLE_TEMPERATURES.polish} · 审稿/正典审计 ${NOVEL_ROLE_TEMPERATURES.review}`,
          })}
        </p>
        <p className="mt-1 leading-5">
          {t("novel.modelRoutes.tempLockHint", {
            defaultValue: "各写作阶段温度由引擎按角色自动锁定，只读展示以确保创意与正典一致性平衡。",
          })}
        </p>
      </div>
      <div
        data-testid="model-routes-base"
        className="flex h-full flex-col rounded-2xl border border-border/75 bg-card p-4"
      >
        <div className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
          <Cpu className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          {t("novel.modelRoutes.primarySectionTitle", { defaultValue: "当前主模型" })}
        </div>
        <dl className="mt-2 flex flex-col gap-1.5 text-xs text-muted-foreground">
          <div className="flex flex-wrap gap-1">
            <dt>{t("novel.modelRoutes.primaryModelLabel", { defaultValue: "生效主模型：" })}</dt>
            <dd data-testid="model-routes-base-id" className="font-mono text-foreground">
              {snapshot.primaryModelId || t("novel.modelRoutes.notConfigured", { defaultValue: "未配置" })}
            </dd>
          </div>
          <div className="flex flex-wrap gap-1">
            <dt>{t("novel.modelRoutes.chatModelLabel", { defaultValue: "会话模型：" })}</dt>
            <dd className="font-mono">
              {snapshot.aiChatModel.trim() || t("novel.modelRoutes.notConfigured", { defaultValue: "未配置" })}
            </dd>
          </div>
          <div className="flex flex-wrap gap-1">
            <dt>{t("novel.modelRoutes.defaultModelLabel", { defaultValue: "全局默认模型：" })}</dt>
            <dd className="font-mono">
              {snapshot.defaultLlmModel.trim() || t("novel.modelRoutes.notConfigured", { defaultValue: "未配置" })}
            </dd>
          </div>
        </dl>
      </div>
    </div>
  )
}

function ModelRoutesPrimaryListCard({
  routes,
  aiChatModel,
  reviewModel,
  reviewBeforeSave,
  hasProject,
  providerConfigs,
  testStates,
  onUpdateConfig,
  onRunTest,
  onOpenEmbeddingSettings,
  onOpenExternalControl,
  onOpenAntigravityReviewer,
  t,
}: {
  routes: ModelRoutesSnapshot["routes"]
  aiChatModel: string
  reviewModel: string
  reviewBeforeSave: boolean
  hasProject: boolean
  providerConfigs: ProviderConfigs
  testStates: RouteModelTestStates
  onUpdateConfig: (patch: Partial<NovelConfig>) => void
  onRunTest: (task: TestableNovelModelTask) => void
  onOpenEmbeddingSettings: () => void
  onOpenExternalControl: () => void
  onOpenAntigravityReviewer: () => void
  t: RoutesTranslator
}) {
  return (
    <div data-testid="model-routes-roles" className="flex h-full flex-col rounded-2xl border border-border/75 bg-card p-4">
      <p className="border-b border-border/70 pb-2 text-sm font-semibold text-foreground">
        {t("novel.modelRoutes.coreRoutesTitle", { defaultValue: "核心写作环节分工" })}
      </p>
      <ul className="mt-2.5 flex flex-col gap-2.5">
        {routes.map((row) => (
          <li
            key={row.task}
            data-testid={`model-route-${row.task}`}
            className="flex flex-col rounded-xl bg-secondary/45 px-3 py-2.5 text-xs text-muted-foreground"
          >
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="font-semibold text-foreground">
                {t(row.labelKey, { defaultValue: row.defaultLabel })}
              </span>
              <span className="font-mono text-foreground">
                {row.resolvedModel || t("novel.modelRoutes.notConfigured", { defaultValue: "未配置" })}
              </span>
              {row.lockedTemperature !== undefined ? (
                <span
                  data-testid={`model-route-temp-${row.task}`}
                  className="rounded-full bg-background/80 px-2 py-0.5 font-mono text-[11px] text-muted-foreground"
                >
                  {t("novel.modelRoutes.tempBadge", {
                    temp: row.lockedTemperature,
                    defaultValue: `温度 ${row.lockedTemperature}`,
                  })}
                </span>
              ) : null}
              <span
                className={
                  row.isOverride
                    ? "rounded-full bg-primary/10 px-2 py-0.5 text-primary"
                    : "rounded-full bg-secondary px-2 py-0.5 text-muted-foreground"
                }
              >
                {row.isOverride
                  ? t("novel.modelRoutes.badgeOverride", { defaultValue: "专用覆盖" })
                  : t("novel.modelRoutes.badgeFollowPrimary", { defaultValue: "跟随主模型" })}
              </span>
            </div>
            {row.task === "writing" ? (
              <p className="mt-1.5 text-[11px] leading-4 text-muted-foreground">
                {t("novel.modelRoutes.writingFollowsChatHint", {
                  defaultValue:
                    "正文写作始终使用当前 AI 会话所选模型；若使用 Antigravity 订阅创作，请直接通过 ACP 面板或外部 MCP 驱动。",
                })}
              </p>
            ) : (
              <InlineRouteControls
                task={row.task}
                configuredModel={row.configuredModel}
                followTarget="primary"
                aiChatModel={aiChatModel}
                reviewModel={reviewModel}
                reviewBeforeSave={reviewBeforeSave}
                hasProject={hasProject}
                providerConfigs={providerConfigs}
                testState={testStates[row.task]}
                onUpdateConfig={onUpdateConfig}
                onRunTest={onRunTest}
                onOpenEmbeddingSettings={onOpenEmbeddingSettings}
                onOpenExternalControl={onOpenExternalControl}
                onOpenAntigravityReviewer={onOpenAntigravityReviewer}
              />
            )}
          </li>
        ))}
      </ul>
    </div>
  )
}

function ModelRoutesOptionalRolesCard({
  roleRoutes,
  aiChatModel,
  reviewModel,
  reviewBeforeSave,
  hasProject,
  providerConfigs,
  testStates,
  onUpdateConfig,
  onRunTest,
  onOpenEmbeddingSettings,
  onOpenExternalControl,
  onOpenAntigravityReviewer,
  t,
}: {
  roleRoutes: ModelRoutesSnapshot["roleRoutes"]
  aiChatModel: string
  reviewModel: string
  reviewBeforeSave: boolean
  hasProject: boolean
  providerConfigs: ProviderConfigs
  testStates: RouteModelTestStates
  onUpdateConfig: (patch: Partial<NovelConfig>) => void
  onRunTest: (task: TestableNovelModelTask) => void
  onOpenEmbeddingSettings: () => void
  onOpenExternalControl: () => void
  onOpenAntigravityReviewer: () => void
  t: RoutesTranslator
}) {
  return (
    <div
      data-testid="model-routes-optional-roles"
      className="flex h-full flex-col rounded-2xl border border-border/75 bg-card p-4"
    >
      <p className="border-b border-border/70 pb-2 text-sm font-semibold text-foreground">
        {t("novel.modelRoutes.optionalRolesTitle", { defaultValue: "可选分角色模型分工" })}
      </p>
      <ul className="mt-2.5 flex flex-col gap-2.5">
        {roleRoutes.map((row) => (
          <li
            key={row.task}
            data-testid={`model-route-${row.task}`}
            className="flex flex-col rounded-xl bg-secondary/45 px-3 py-2.5 text-xs text-muted-foreground"
          >
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="font-semibold text-foreground">
                {t(row.labelKey, { defaultValue: row.defaultLabel })}
              </span>
              <span className="font-mono text-foreground">
                {row.resolvedModel || t("novel.modelRoutes.notConfigured", { defaultValue: "未配置" })}
              </span>
              <span
                data-testid={`model-route-temp-${row.task}`}
                className="rounded-full bg-background/80 px-2 py-0.5 font-mono text-[11px] text-muted-foreground"
              >
                {t("novel.modelRoutes.tempBadge", {
                  temp: row.lockedTemperature,
                  defaultValue: `温度 ${row.lockedTemperature}`,
                })}
              </span>
              <span
                className={
                  row.isOverride
                    ? "rounded-full bg-primary/10 px-2 py-0.5 text-primary"
                    : "rounded-full bg-secondary px-2 py-0.5 text-muted-foreground"
                }
              >
                {row.isOverride
                  ? t("novel.modelRoutes.badgeOverride", { defaultValue: "专用覆盖" })
                  : row.fallbackTarget === "review"
                    ? t("novel.modelRoutes.badgeFollowReview", { defaultValue: "跟随审稿模型" })
                    : t("novel.modelRoutes.badgeFollowPrimary", { defaultValue: "跟随主模型" })}
              </span>
            </div>
            <InlineRouteControls
              task={row.task}
              configuredModel={row.configuredModel}
              followTarget={row.fallbackTarget}
              aiChatModel={aiChatModel}
              reviewModel={reviewModel}
              reviewBeforeSave={reviewBeforeSave}
              hasProject={hasProject}
              providerConfigs={providerConfigs}
              testState={testStates[row.task]}
              onUpdateConfig={onUpdateConfig}
              onRunTest={onRunTest}
              onOpenEmbeddingSettings={onOpenEmbeddingSettings}
              onOpenExternalControl={onOpenExternalControl}
              onOpenAntigravityReviewer={onOpenAntigravityReviewer}
            />
          </li>
        ))}
      </ul>
    </div>
  )
}

function ModelRoutesCoreSection({
  snapshot,
  aiChatModel,
  reviewModel,
  reviewBeforeSave,
  hasProject,
  providerConfigs,
  testStates,
  onUpdateConfig,
  onRunTest,
  onOpenEmbeddingSettings,
  onOpenExternalControl,
  onOpenAntigravityReviewer,
  t,
}: {
  snapshot: ModelRoutesSnapshot
  aiChatModel: string
  reviewModel: string
  reviewBeforeSave: boolean
  hasProject: boolean
  providerConfigs: ProviderConfigs
  testStates: RouteModelTestStates
  onUpdateConfig: (patch: Partial<NovelConfig>) => void
  onRunTest: (task: TestableNovelModelTask) => void
  onOpenEmbeddingSettings: () => void
  onOpenExternalControl: () => void
  onOpenAntigravityReviewer: () => void
  t: RoutesTranslator
}) {
  const sharedProps = {
    aiChatModel,
    reviewModel,
    reviewBeforeSave,
    hasProject,
    providerConfigs,
    testStates,
    onUpdateConfig,
    onRunTest,
    onOpenEmbeddingSettings,
    onOpenExternalControl,
    onOpenAntigravityReviewer,
    t,
  }
  return (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
      <ModelRoutesPrimaryListCard routes={snapshot.routes} {...sharedProps} />
      <ModelRoutesOptionalRolesCard roleRoutes={snapshot.roleRoutes} {...sharedProps} />
    </div>
  )
}

function ModelRoutesProvidersSection({
  snapshot,
  t,
}: {
  snapshot: ModelRoutesSnapshot
  t: RoutesTranslator
}) {
  const providersCard = (
    <div
      data-testid="model-routes-providers"
      className="flex h-full flex-col rounded-2xl border border-border/75 bg-card p-4"
    >
      <p className="border-b border-border/70 pb-2 text-sm font-semibold text-foreground">
        {t("novel.modelRoutes.sourcesTitle", {
          count: snapshot.sources.length,
          defaultValue: `已配置的模型服务（共 ${snapshot.sources.length} 个）`,
        })}
      </p>
      {snapshot.sources.length === 0 ? (
        <EditorialEmptyState
          surface="plain"
          testId="model-routes-no-providers"
          className="min-h-[112px] flex-1 p-3 sm:p-4"
          description={t("novel.modelRoutes.noSources", { defaultValue: "尚未保存任何模型服务配置" })}
        />
      ) : (
        <ul
          className={`mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2 ${
            snapshot.consensus.enabled ? "" : "lg:grid-cols-3"
          }`}
        >
          {snapshot.sources.map((source) => (
            <li
              key={source.id}
              data-testid={`model-provider-${source.id}`}
              className="flex flex-wrap items-center justify-between gap-x-2 rounded-xl bg-secondary/45 px-3 py-2 text-xs text-muted-foreground"
            >
              <span className="font-semibold text-foreground">{source.label}</span>
              <span className="tabular-nums">
                {t("novel.modelRoutes.savedModelsCount", {
                  count: source.savedModelCount,
                  defaultValue: `已保存模型 ${source.savedModelCount} 个`,
                })}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )

  if (!snapshot.consensus.enabled) return providersCard

  return (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
      <div
        data-testid="model-routes-consensus"
        className="flex h-full flex-col rounded-2xl border border-border/75 bg-card p-4"
      >
        <div className="flex items-center gap-1.5 border-b border-border/70 pb-2 text-sm font-semibold text-foreground">
          <Users className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          {t("novel.modelRoutes.consensusTitle", { defaultValue: "多模型协同席位（已开启）" })}
        </div>
        <div className="mt-2.5 space-y-2 text-xs text-muted-foreground">
          <div className="rounded-xl bg-secondary/45 px-3 py-2">
            <span className="font-semibold text-foreground">
              {t("novel.modelRoutes.consensusWritingLabel", { defaultValue: "写作协同席位：" })}
            </span>
            {snapshot.consensus.draftModels.length > 0 ? (
              <span className="font-mono text-foreground">{snapshot.consensus.draftModels.join("、")}</span>
            ) : (
              <span>{t("novel.modelRoutes.consensusFallbackPrimary", { defaultValue: "跟随主模型（未单独配置席位）" })}</span>
            )}
          </div>
          <div className="rounded-xl bg-secondary/45 px-3 py-2">
            <span className="font-semibold text-foreground">
              {t("novel.modelRoutes.consensusReviewLabel", { defaultValue: "审稿协同席位：" })}
            </span>
            {snapshot.consensus.reviewGroups.length > 0 ? (
              <ul className="mt-1 space-y-0.5 pl-3">
                {snapshot.consensus.reviewGroups.map((group) => (
                  <li key={group.dimension}>
                    <span>{group.dimension}：</span>
                    <span className="font-mono text-foreground">{group.models.join("、")}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <span>{t("novel.modelRoutes.consensusFallbackReview", { defaultValue: "跟随章节审稿模型" })}</span>
            )}
          </div>
        </div>
      </div>
      {providersCard}
    </div>
  )
}
