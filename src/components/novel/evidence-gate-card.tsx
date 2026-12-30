/**
 * U-波1 — EvidenceGateCard 证据链卡片（纯展示；只读派生，断网渲染）。
 *
 * 共识计划 EB-1：卡片字段 = (gate, display 三态, score, evidenceCount,
 * replayId, modelId, promptArtifact 血缘, ts)；R-04：未评估永不渲染为通过；
 * P0 阻塞语义：被 P0 阻塞时顶部显示阻塞条（而非高分高亮）。
 *
 * 数据层（buildEvidenceSnapshot）与渲染解耦：本组件为纯展示，
 * 数据由调用方（首页/列表/章节页）注入，不自行读 status（可测性）。
 *
 * @license MIT © Niko Buddy
 */

import { cn } from "@/lib/utils"
import type { EvidenceSnapshot } from "@/lib/novel/memory"
import { useTranslation } from "react-i18next"

const DISPLAY_STYLES: Record<string, { dot: string; text: string; card: string }> = {
  pass: {
    dot: "bg-success",
    text: "text-success-foreground",
    card: "border-success/35 bg-background/70",
  },
  fail: {
    dot: "bg-destructive",
    text: "text-destructive",
    card: "border-destructive/40 bg-destructive/5",
  },
  not_evaluated: {
    dot: "bg-muted-foreground",
    text: "text-muted-foreground",
    card: "border-border/80 bg-background/55",
  },
}

function displayClass(display: string): string {
  return DISPLAY_STYLES[display]?.dot ?? DISPLAY_STYLES.not_evaluated.dot
}

function textClass(display: string): string {
  return DISPLAY_STYLES[display]?.text ?? DISPLAY_STYLES.not_evaluated.text
}

function cardClass(display: string): string {
  return DISPLAY_STYLES[display]?.card ?? DISPLAY_STYLES.not_evaluated.card
}

/**
 * 三门证据卡组（P0 > P1 > P2）。blocked（任一门 fail）时渲染阻塞条：
 * 「被 P0 阻塞」而非通过率高分——未通过的门优先可见。
 */
export function EvidenceGateCards({ snapshot }: { snapshot: EvidenceSnapshot | null }) {
  const { t } = useTranslation()
  if (!snapshot) return null
  return (
    <div className="space-y-2.5" data-testid="evidence-gate-cards">
      {snapshot.blocked ? (
        <div
          className="inline-flex w-fit items-center gap-1.5 rounded-full border border-destructive/45 bg-destructive/12 px-3 py-1 text-xs font-medium text-destructive"
          data-testid="evidence-blocked-banner"
        >
          <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-destructive" />
          <span>
            {t("novel.evidenceGate.blockedBanner", {
              gate: snapshot.blockingGate === "consistency" ? "P0" : snapshot.blockingGate === "anti_ai" ? "P1" : "P2",
            })}
          </span>
        </div>
      ) : null}
      <ul className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        {snapshot.cards.map((card) => (
          <li
            key={card.gate}
            data-testid={`evidence-card-${card.gate}`}
            className={cn(
              "flex min-w-0 flex-col justify-between gap-1.5 rounded-lg border px-3 py-2.5 text-xs",
              cardClass(card.display),
            )}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className={cn("h-2 w-2 shrink-0 rounded-full", displayClass(card.display))}
                />
                <span className={cn("shrink-0 font-medium", textClass(card.display))}>{card.label}</span>
              </div>
              {card.evidenceCount > 0 ? (
                <span className="shrink-0 rounded-full bg-secondary px-1.5 py-0.5 text-[0.6875rem] tabular-nums text-muted-foreground">
                  {t("novel.evidenceGate.evidenceCount", { count: card.evidenceCount })}
                </span>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-muted-foreground">
              <span className="font-medium text-foreground">
                {card.gate === "consistency"
                  ? t("novel.evidenceGate.gateConsistency")
                  : card.gate === "anti_ai"
                    ? t("novel.evidenceGate.gateAntiAi")
                    : t("novel.evidenceGate.gateQuality")}
              </span>
              {card.score !== null ? <span className="tabular-nums">{card.score}</span> : null}
              {card.replayId ? (
                <span className="rounded bg-secondary px-1 py-0.5 text-[0.625rem]" title={t("novel.replayable")}>
                  replay
                </span>
              ) : null}
            </div>
            {card.promptArtifact ? (
              <span className="truncate text-[0.6875rem] text-muted-foreground" title={card.promptArtifact}>
                {card.promptArtifact}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span>
          {t("novel.evidenceGate.eventCoverage", { percent: Math.round(snapshot.gateEventCoverage * 100) })}
        </span>
        {snapshot.promptLineageRate !== null ? (
          <span>
            {t("novel.evidenceGate.promptLineage", { percent: Math.round(snapshot.promptLineageRate * 100) })}
          </span>
        ) : null}
        {snapshot.budgetCost.tokens > 0 ? <span className="tabular-nums">token {snapshot.budgetCost.tokens}</span> : null}
      </div>
    </div>
  )
}