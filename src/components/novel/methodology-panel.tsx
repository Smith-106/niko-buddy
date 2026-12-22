import { useMemo } from "react"
import { useTranslation } from "react-i18next"
import { Activity } from "lucide-react"

import { projectMethodologyUsage } from "@/lib/novel/control-plane"
import type { MethodologyProjection } from "@/lib/novel/control-plane"

/**
 * 创作方法论生效面板（**只读**）。真源 = 钩子注册表投影（`projectMethodologyUsage()`，
 * 经 `@/lib/novel` barrel 进入 —— boundaries 门禁禁止深导入）。
 *
 * 本组件不写状态、不执行钩子、不调 LLM；**所有计数都来自 projection**（不硬编码）。
 * 缺真源的格子渲染显式 N/A。
 */
export interface MethodologyPanelProps {
  /** 注入投影（测试可替换）；默认读钩子注册表。 */
  readonly projection?: MethodologyProjection
}

const STAGE_PLAIN_KEY: Readonly<Record<string, string>> = {
  pre_write_prompt: "components.novelD.methodologyPanel.stagePreWritePrompt",
  pre_six_dim_review: "components.novelD.methodologyPanel.stagePreSixDimReview",
  post_draft_light_check: "components.novelD.methodologyPanel.stagePostDraftLightCheck",
}

function stagePlainKey(stage: string): string {
  return STAGE_PLAIN_KEY[stage] ?? "components.novelD.methodologyPanel.stageFallback"
}

function missingPlainKey(reason: string): string {
  if (reason.includes("promptHint")) return "components.novelD.methodologyPanel.missingPromptHint"
  if (/触发/.test(reason)) return "components.novelD.methodologyPanel.missingTrigger"
  if (reason.includes("promptFragments") || reason.includes("notes")) {
    return "components.novelD.methodologyPanel.missingPromptFragments"
  }
  return "components.novelD.methodologyPanel.missingFallback"
}

export function MethodologyPanel({ projection }: MethodologyPanelProps) {
  const { t } = useTranslation()
  const resolved = useMemo(() => projection ?? projectMethodologyUsage(), [projection])

  return (
    <section data-testid="methodology-panel" className="flex flex-col gap-2">
      <h3 className="flex items-center gap-1 text-sm font-semibold text-foreground">
        <Activity className="h-4 w-4" />
        {t("components.novelD.methodologyPanel.title")}
      </h3>
      <p className="text-xs text-muted-foreground" data-testid="methodology-panel-scope">
        {t("components.novelD.methodologyPanel.scopeSummary", {
          stages: resolved.stages.length,
          enabled: resolved.enabledHookCount,
          declared: resolved.declaredHookCount,
          known: resolved.knownStages.length,
        })}
      </p>
      <p className="text-xs text-muted-foreground" data-testid="methodology-panel-boundary">
        {t("components.novelD.methodologyPanel.boundaryNotice")}
      </p>

      {resolved.stages.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="methodology-panel-empty">
          {t("components.novelD.methodologyPanel.emptyNotice")}
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {resolved.stages.map((row) => (
            <li
              key={row.stage}
              data-testid={`methodology-stage-${row.stage}`}
              className="rounded border border-border px-2 py-1"
            >
              <p className="text-xs font-medium text-foreground">
                {t("components.novelD.methodologyPanel.stageHookCount", {
                  label: t(stagePlainKey(row.stage)),
                  count: row.hookCount,
                })}
                <span className="sr-only">
                  {t("components.novelD.methodologyPanel.stageHookCount", {
                    label: row.stage,
                    count: row.hookCount,
                  })}
                </span>
                {row.declaredHookCount > row.hookCount
                  ? t("components.novelD.methodologyPanel.declaredDisabledSuffix", {
                      declared: row.declaredHookCount,
                      disabled: row.declaredHookCount - row.hookCount,
                    })
                  : ""}
              </p>
              <p className="text-xs text-muted-foreground">
                {row.hookIds.length > 0 ? (
                  <>
                    {t("components.novelD.methodologyPanel.hooksRegistered")}
                    <span className="sr-only">{row.hookIds.join(" ")}</span>
                  </>
                ) : (
                  t("components.novelD.methodologyPanel.hooksNoneDisabledOnly")
                )}
              </p>
              <ul className="flex flex-col gap-0.5 text-xs text-muted-foreground">
                <li data-testid={`methodology-na-prompt-hint-${row.stage}`}>
                  {row.hasPromptHint === null ? (
                    <>
                      {t("components.novelD.methodologyPanel.promptHintNaVisible")}
                      <span className="sr-only">{t("components.novelD.methodologyPanel.promptHintNaSr")}</span>
                    </>
                  ) : row.hasPromptHint ? (
                    t("components.novelD.methodologyPanel.promptHintYes")
                  ) : (
                    t("components.novelD.methodologyPanel.promptHintNo")
                  )}
                </li>
                <li data-testid={`methodology-na-trigger-${row.stage}`}>
                  {row.triggerCount === null ? (
                    <>
                      {t("components.novelD.methodologyPanel.triggerNaVisible")}
                      <span className="sr-only">{t("components.novelD.methodologyPanel.triggerNaSr")}</span>
                    </>
                  ) : (
                    t("components.novelD.methodologyPanel.triggerHits", { count: row.triggerCount })
                  )}
                </li>
              </ul>
            </li>
          ))}
        </ul>
      )}

      <div className="flex flex-col gap-0.5">
        <p className="text-xs font-medium text-muted-foreground">
          {t("components.novelD.methodologyPanel.missingSourcesTitle")}
        </p>
        <ul className="flex flex-col gap-0.5 text-xs text-muted-foreground">
          {resolved.missingSources.map((reason, index) => (
            <li key={reason} data-testid={`methodology-na-source-${index}`}>
              {t(missingPlainKey(reason))}
              <span className="sr-only">{t("components.novelD.methodologyPanel.naReasonSr", { reason })}</span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  )
}
