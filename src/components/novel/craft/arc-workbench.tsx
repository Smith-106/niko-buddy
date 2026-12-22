/**
 * arc-workbench.tsx — F-06 弧光工作台
 *
 * 通过 arc-tracker 的 detectArcProgression 数据，以视觉化 stepper 展示
 * 七阶段弧光推进 + 置信度指标。
 *
 * 数据源：只读消费 T27 arc-tracker 纯算术输出，不修改上游模块。
 * 分组：与 review-center-view 子面板 tab 集成，不新增 activeView。
 */
import { useMemo, useId } from "react"
import { useTranslation } from "react-i18next"
import { CheckCircle2, Circle, ArrowRight, AlertTriangle, PenLine, BookOpen } from "lucide-react"
import { useWikiStore } from "@/stores/wiki-store"
import { ARC_STAGE_VALUES } from "@/lib/novel/canon"
import { detectArcProgression } from "@/lib/novel/review"
import type { ArcStage } from "@/lib/novel/canon"
import type { ArcProgressionResult, ArcProgressionInput } from "@/lib/novel/review"

// ============================================================================
// 中文化映射
// ============================================================================

const STAGE_LABEL_KEYS: Record<ArcStage, string> = {
  ghost_exposed: "components.novelCraft.arcWorkbench.stageGhostExposed",
  refusal: "components.novelCraft.arcWorkbench.stageRefusal",
  commitment: "components.novelCraft.arcWorkbench.stageCommitment",
  active: "components.novelCraft.arcWorkbench.stageActive",
  crisis: "components.novelCraft.arcWorkbench.stageCrisis",
  climax: "components.novelCraft.arcWorkbench.stageClimax",
  resolution: "components.novelCraft.arcWorkbench.stageResolution",
}

const STAGE_DESC_KEYS: Record<ArcStage, string> = {
  ghost_exposed: "components.novelCraft.arcWorkbench.stageDescGhostExposed",
  refusal: "components.novelCraft.arcWorkbench.stageDescRefusal",
  commitment: "components.novelCraft.arcWorkbench.stageDescCommitment",
  active: "components.novelCraft.arcWorkbench.stageDescActive",
  crisis: "components.novelCraft.arcWorkbench.stageDescCrisis",
  climax: "components.novelCraft.arcWorkbench.stageDescClimax",
  resolution: "components.novelCraft.arcWorkbench.stageDescResolution",
}

// ============================================================================
// Props
// ============================================================================

export interface ArcWorkbenchProps {
  /** arc-tracker 输入数据（原始摄取字段）。缺省时显示空状态。 */
  input?: ArcProgressionInput | null
  /** 可选覆盖检测结果（若已外部计算）。缺省则内部调用 detectArcProgression。 */
  result?: ArcProgressionResult | null
  /** 角色名（可选，用于标题）。 */
  characterName?: string
}

// ============================================================================
// 组件
// ============================================================================

function ArcEmptyState({ t }: { t: ReturnType<typeof useTranslation>["t"] }) {
  const goWrite = () => useWikiStore.getState().setActiveView("wiki")
  const goImport = () => useWikiStore.getState().setActiveView("bookAnalysis")
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
      <Circle className="mb-1 h-8 w-8 opacity-40" aria-hidden="true" />
      <p className="text-sm font-medium text-foreground">{t("craft.arcWorkbench.noData")}</p>
      <p className="text-xs text-muted-foreground">{t("components.novelCraft.arcWorkbench.emptyHint")}</p>
      <div className="mt-1 flex gap-2">
        <button type="button" onClick={goWrite} className="rounded border border-border px-2.5 py-1 text-xs font-medium text-foreground hover:bg-accent/40">
          <span className="inline-flex items-center gap-1"><PenLine className="h-3 w-3" aria-hidden="true" />{t("components.novelCraft.arcWorkbench.goWrite")}</span>
        </button>
        <button type="button" onClick={goImport} className="rounded border border-border px-2.5 py-1 text-xs font-medium text-foreground hover:bg-accent/40">
          <span className="inline-flex items-center gap-1"><BookOpen className="h-3 w-3" aria-hidden="true" />{t("components.novelCraft.arcWorkbench.goImport")}</span>
        </button>
      </div>
    </div>
  )
}

function ArcStageStepper({
  currentIdx,
  t,
}: {
  currentIdx: number
  t: ReturnType<typeof useTranslation>["t"]
}) {
  return (
    <div className="flex-1 overflow-y-auto">
      <div className="relative flex flex-col gap-0">
        {ARC_STAGE_VALUES.map((stage, idx) => {
          const isCurrent = idx === currentIdx
          const isPast = idx < currentIdx
          const isFuture = idx > currentIdx
          const isActive = isCurrent || isPast

          return (
            <div key={stage} className="flex items-start gap-3">
              {/* 连接线 + 图标 */}
              <div className="flex flex-col items-center">
                <div
                  className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${
                    isPast
                      ? "bg-primary text-primary-foreground"
                      : isCurrent
                        ? "border-2 border-primary bg-primary/10 text-primary"
                        : "border border-muted-foreground/30 bg-muted/20 text-muted-foreground"
                  }`}
                >
                  {isPast ? (
                    <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                  ) : isCurrent ? (
                    <Circle className="h-3 w-3 fill-primary" aria-hidden="true" />
                  ) : (
                    <span className="h-2 w-2 rounded-full bg-muted-foreground/30" />
                  )}
                </div>
                {idx < ARC_STAGE_VALUES.length - 1 && (
                  <div
                    className={`my-0.5 h-6 w-px ${
                      isPast ? "bg-primary" : "bg-muted-foreground/20"
                    }`}
                  />
                )}
              </div>

              {/* 阶段标签 */}
              <div className={`min-w-0 pb-4 ${isFuture ? "opacity-40" : ""}`}>
                <div className="flex items-center gap-2">
                  <span
                    className={`text-xs font-medium ${
                      isActive ? "text-foreground" : "text-muted-foreground"
                    }`}
                  >
                    {t(STAGE_LABEL_KEYS[stage])}
                  </span>
                  {isCurrent && (
                    <span className="rounded bg-primary/10 px-1.5 py-0.5 text-xs font-medium text-primary">
                      {t("craft.arcWorkbench.current")}
                    </span>
                  )}
                </div>
                <p className="mt-0.5 text-xs leading-tight text-muted-foreground">
                  {t(STAGE_DESC_KEYS[stage])}
                </p>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

export function ArcWorkbench({ input, result, characterName }: ArcWorkbenchProps) {
  const { t } = useTranslation()
  const headingId = useId()

  // 计算或直接使用检测结果
  const progression = useMemo<ArcProgressionResult | null>(() => {
    if (result) return result
    if (input) return detectArcProgression(input)
    return null
  }, [input, result])

  if (!progression) {
    return <ArcEmptyState t={t} />
  }

  const currentIdx = ARC_STAGE_VALUES.indexOf(progression.currentStage)
  const confidencePct = Math.round(progression.confidence * 100)

  return (
    <div className="flex h-full flex-col gap-4 p-4" role="region" aria-labelledby={headingId}>
      <h3 id={headingId} className="text-sm font-semibold text-foreground">
        {characterName
          ? t("craft.arcWorkbench.titleWithChar", { name: characterName })
          : t("craft.arcWorkbench.title")}
      </h3>

      {/* 当前阶段与置信度 */}
      <div className="flex items-center gap-3 rounded-lg border bg-muted/20 p-3">
        <div className="flex-1">
          <div className="text-xs text-muted-foreground">
            {t("craft.arcWorkbench.currentStage")}
          </div>
          <div className="mt-0.5 text-base font-bold text-foreground">
            {t(STAGE_LABEL_KEYS[progression.currentStage])}
          </div>
          <div className="mt-1 text-xs leading-tight text-muted-foreground">
            {t(STAGE_DESC_KEYS[progression.currentStage])}
          </div>
        </div>
        <div className="flex flex-col items-center gap-1" title={t("components.novelCraft.arcWorkbench.confidenceTooltip")}>
          <div
            className="flex h-14 w-14 items-center justify-center rounded-full text-base font-extrabold tabular-nums"
            style={{
              background: `conic-gradient(var(--primary) ${confidencePct}%, var(--muted) ${confidencePct}% 100%)`,
            }}
          >
            <span className="flex h-11 w-11 items-center justify-center rounded-full bg-background text-foreground">
              {confidencePct}%
            </span>
          </div>
          <span className="text-xs text-muted-foreground">
            {t("craft.arcWorkbench.confidence")}
          </span>
        </div>
      </div>

      {/* 是否推进 */}
      {progression.progressed && (
        <div className="flex items-center gap-2 rounded-md border border-primary/20 bg-primary/5 px-3 py-2 text-xs text-primary">
          <ArrowRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>
            {t("craft.arcWorkbench.progressed", {
              from: t(STAGE_LABEL_KEYS[progression.previousStage ?? "ghost_exposed"]),
              to: t(STAGE_LABEL_KEYS[progression.currentStage]),
            })}
          </span>
        </div>
      )}

      {/* 七阶段 stepper */}
      <ArcStageStepper currentIdx={currentIdx} t={t} />

      {/* 推进理由 */}
      <div className="rounded-md border bg-muted/10 p-2.5">
        <div className="flex items-start gap-2">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <div className="min-w-0">
            <div className="text-xs font-medium text-muted-foreground">
              {t("craft.arcWorkbench.reason")}
            </div>
            <p className="mt-0.5 text-xs leading-relaxed text-foreground">
              {progression.reason}
            </p>
          </div>
        </div>
      </div>
    </div>
  )
}