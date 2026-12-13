// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * model-routes-editor-section.tsx — 模型分工页内编辑与测试控制块。
 *
 * 复用唯一落盘入口 `persistNovelConfigPatch`（串行队列 + 逐键回滚 + toast）
 * 与 `testNovelModel`，让用户在侧栏「模型分工」直接调整 `reviewModel` / `summaryModel` /
 * `extractModel` 及三条可选角色覆盖，无需往返设置页翻找。
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { ChatModelSelector } from "@/components/chat/chat-model-selector"
import {
  NovelReviewAntigravityNotice,
  resolveFirstSavedModelKey,
} from "@/components/settings/sections/novel-antigravity-hybrid-card"
import { NovelConfigPersistError, persistNovelConfigPatch } from "@/lib/novel/control-plane"
import { testNovelModel, type TestableNovelModelTask } from "@/lib/novel/tools"
import { toast } from "@/lib/toast"
import { toErrorMessage } from "@/lib/utils"
import type { LlmConfig, NovelConfig, ProviderConfigs } from "@/stores/wiki-store"

export type EditableRouteField =
  | "reviewModel"
  | "summaryModel"
  | "extractModel"
  | "plannerModel"
  | "polishModel"
  | "canonAuditModel"

export const ROUTE_TASK_TO_FIELD: Record<
  Exclude<TestableNovelModelTask, "writing">,
  EditableRouteField
> = {
  review: "reviewModel",
  summary: "summaryModel",
  extract: "extractModel",
  planner: "plannerModel",
  polish: "polishModel",
  canon_audit: "canonAuditModel",
}

export interface RouteModelTestState {
  loading: boolean
  message: string
  success: boolean
}

export type RouteModelTestStates = Partial<
  Record<TestableNovelModelTask, RouteModelTestState>
>

/** 串行队列持久化 novelConfig patch，失败时经共享回滚契约恢复 store 并弹出错误提示。 */
export function useModelRoutesUpdater({
  novelConfig,
  projectId,
  projectPath,
  setNovelConfigStore,
}: {
  novelConfig: NovelConfig
  projectId?: string
  projectPath?: string
  setNovelConfigStore: (patch: Partial<NovelConfig>) => void
}) {
  const latestRef = useRef(novelConfig)
  const pendingCountRef = useRef(0)
  const queueRef = useRef<Promise<void>>(Promise.resolve())
  useEffect(() => {
    if (pendingCountRef.current === 0) {
      latestRef.current = novelConfig
    }
  }, [novelConfig])

  return useCallback(
    (patch: Partial<NovelConfig>) => {
      pendingCountRef.current += 1
      const run = async () => {
        const prevConfig = latestRef.current
        try {
          const { next } = await persistNovelConfigPatch({
            patch,
            prev: prevConfig,
            projectId,
            projectPath,
            apply: setNovelConfigStore,
          })
          latestRef.current = next
        } catch (err) {
          const rollback = err instanceof NovelConfigPersistError ? err.rollback : {}
          latestRef.current = { ...prevConfig, ...rollback }
          toast.error(toErrorMessage(err))
        } finally {
          pendingCountRef.current = Math.max(0, pendingCountRef.current - 1)
        }
      }
      const next = queueRef.current.then(run, run)
      queueRef.current = next
      return next
    },
    [projectId, projectPath, setNovelConfigStore],
  )
}

/** 各任务行内「测试模型」状态管理（支持逐任务独立并发测试与结果反馈）。 */
export function useModelRoutesTester(llmConfig: LlmConfig, novelConfig: NovelConfig) {
  const { t } = useTranslation()
  const [testStates, setTestStates] = useState<RouteModelTestStates>({})
  const mountedRef = useRef(true)
  const inFlightRef = useRef<Partial<Record<TestableNovelModelTask, boolean>>>({})

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const runModelTest = useCallback(
    async (task: TestableNovelModelTask) => {
      if (inFlightRef.current[task]) return
      inFlightRef.current[task] = true
      setTestStates((prev) => ({
        ...prev,
        [task]: {
          loading: true,
          message: t("novel.settings.testingModel", { defaultValue: "Testing..." }),
          success: false,
        },
      }))
      try {
        const result = await testNovelModel(llmConfig, novelConfig, task)
        if (!mountedRef.current) return
        const suffix = result.usedFallbackModel
          ? task === "canon_audit" && Boolean(novelConfig.reviewModel?.trim())
            ? t("novel.settings.testUsingReviewModel", {
                model: result.model,
                defaultValue: `(using review model: ${result.model})`,
              })
            : t("novel.settings.testUsingDefaultMainModel", {
                model: result.model,
                defaultValue: `(using main model: ${result.model})`,
              })
          : t("novel.settings.testUsingCurrentModel", {
              model: result.model,
              defaultValue: `(current model: ${result.model})`,
            })
        setTestStates((prev) => ({
          ...prev,
          [task]: {
            loading: false,
            message: `${t("novel.settings.testSuccess", { defaultValue: "Test succeeded" })} ${suffix}`,
            success: true,
          },
        }))
      } catch (error) {
        if (!mountedRef.current) return
        setTestStates((prev) => ({
          ...prev,
          [task]: {
            loading: false,
            message: t("novel.settings.testFailed", {
              message: toErrorMessage(error),
              defaultValue: `Test failed: ${toErrorMessage(error)}`,
            }),
            success: false,
          },
        }))
      } finally {
        inFlightRef.current[task] = false
      }
    },
    [llmConfig, novelConfig, t],
  )

  return { testStates, runModelTest }
}

export interface InlineRouteControlsProps {
  task: Exclude<TestableNovelModelTask, "writing">
  configuredModel: string
  followTarget: "primary" | "review"
  aiChatModel: string
  reviewModel: string
  reviewBeforeSave: boolean
  hasProject: boolean
  providerConfigs: ProviderConfigs
  testState?: RouteModelTestState
  onUpdateConfig: (patch: Partial<NovelConfig>) => void
  onRunTest: (task: TestableNovelModelTask) => void
  onOpenEmbeddingSettings: () => void
  onOpenExternalControl: () => void
  onOpenAntigravityReviewer: () => void
}

export function InlineRouteControls({
  task,
  configuredModel,
  followTarget,
  aiChatModel,
  reviewModel,
  reviewBeforeSave,
  hasProject,
  providerConfigs,
  testState,
  onUpdateConfig,
  onRunTest,
  onOpenEmbeddingSettings,
  onOpenExternalControl,
  onOpenAntigravityReviewer,
}: InlineRouteControlsProps) {
  const { t } = useTranslation()
  const field = ROUTE_TASK_TO_FIELD[task]
  const [unfollowDraft, setUnfollowDraft] = useState(false)
  const trimmedConfigured = configuredModel.trim()
  const isFollowing = !trimmedConfigured && !unfollowDraft
  const firstSaved = resolveFirstSavedModelKey(providerConfigs)
  const smartInit =
    followTarget === "review"
      ? reviewModel.trim() || aiChatModel.trim() || firstSaved || ""
      : aiChatModel.trim() || firstSaved || ""

  return (
    <div className="mt-2 w-full space-y-2 border-t border-border/50 pt-2">
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex min-h-6 cursor-pointer items-center gap-1.5 text-xs text-foreground">
          <input
            type="checkbox"
            data-testid={`model-route-follow-${task}`}
            checked={isFollowing}
            onChange={(e) => {
              if (e.target.checked) {
                setUnfollowDraft(false)
                if (trimmedConfigured) {
                  onUpdateConfig({ [field]: "" } as Partial<NovelConfig>)
                }
              } else if (smartInit) {
                setUnfollowDraft(false)
                onUpdateConfig({ [field]: smartInit } as Partial<NovelConfig>)
              } else {
                // 无可回填模型时仅展开本地选择器，绝不向磁盘写入脏空格
                setUnfollowDraft(true)
              }
            }}
            className="h-3.5 w-3.5"
          />
          <span>
            {followTarget === "review"
              ? t("novel.settings.followReviewModel", { defaultValue: "Follow review model" })
              : t("novel.settings.followChatModel", { defaultValue: "Follow AI chat model" })}
          </span>
        </label>
        <ChatModelSelector
          value={isFollowing ? "" : trimmedConfigured}
          onChange={(model) => {
            setUnfollowDraft(false)
            onUpdateConfig({ [field]: model } as Partial<NovelConfig>)
          }}
          disabled={isFollowing}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-8 px-2.5 text-xs"
          data-testid={`model-route-test-${task}`}
          disabled={testState?.loading}
          onClick={() => onRunTest(task)}
        >
          {testState?.loading
            ? t("novel.settings.testingModel", { defaultValue: "Testing..." })
            : t("novel.settings.testModel", { defaultValue: "Test Model" })}
        </Button>
      </div>

      {task === "extract" ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
          <span>
            {t("novel.modelRoutes.extractNotEmbeddingNote", {
              defaultValue:
                "Used for chapter/outline memory extraction (not a vector embedding model); configure semantic retrieval separately in Embedding settings.",
            })}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-[11px]"
            data-testid="model-route-open-embedding"
            onClick={onOpenEmbeddingSettings}
          >
            {t("novel.modelRoutes.openEmbeddingSettingsShort", {
              defaultValue: "Vector Retrieval Settings",
            })}
          </Button>
        </div>
      ) : null}

      {task === "review" ? (
        <NovelReviewAntigravityNotice
          hasProject={hasProject}
          reviewBeforeSave={reviewBeforeSave}
          onOpenAntigravityReviewer={onOpenAntigravityReviewer}
          onOpenExternalControl={onOpenExternalControl}
          onDisableReviewBeforeSave={() => onUpdateConfig({ reviewBeforeSave: false })}
          testId="model-route-review-agy-notice"
        />
      ) : null}

      {testState?.message ? (
        <p
          role={testState.loading || testState.success ? "status" : "alert"}
          aria-live="polite"
          data-testid={`model-route-test-result-${task}`}
          className={`text-[11px] ${
            testState.loading
              ? "text-muted-foreground"
              : testState.success
                ? "text-success-foreground"
                : "text-destructive"
          }`}
        >
          {testState.message}
        </p>
      ) : null}
    </div>
  )
}
