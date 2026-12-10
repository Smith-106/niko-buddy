// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * WorldHistoryTimeline — 世界蓝图「历史与冲突」横向宣纸纪元时间轴。
 *
 * 只读派生自 `blueprint.layers.history` 与 `blueprint.layers.conflicts`（零新真源）。
 */

import { useMemo } from "react"
import { useTranslation } from "react-i18next"
import { Flame, ScrollText } from "lucide-react"
import type { WorldBlueprint } from "@/lib/novel/canon"

export interface WorldTimelineEvent {
  readonly id: string
  readonly kind: "history" | "conflict"
  readonly era: string
  readonly title: string
  readonly detail: string
}

const ERA_SPLIT_RE = /^(?:【([^】]+)】|\[([^\]]+)\]|([^：:\-—]{1,18})[：:\-—])\s*(.+)$/

function parseEntry(raw: string, kind: "history" | "conflict", index: number): WorldTimelineEvent {
  const text = raw.trim()
  const match = text.match(ERA_SPLIT_RE)
  if (match) {
    const era = (match[1] ?? match[2] ?? match[3] ?? "").trim()
    const rest = (match[4] ?? "").trim()
    const titleEnd = rest.search(/[。；;!！?？]/)
    const title = titleEnd > 0 && titleEnd < 32 ? rest.slice(0, titleEnd) : rest.slice(0, 28)
    return {
      id: `${kind}-${index}`,
      kind,
      era: era || (kind === "history" ? `#${index + 1}` : `C${index + 1}`),
      title,
      detail: rest,
    }
  }
  return {
    id: `${kind}-${index}`,
    kind,
    era: kind === "history" ? `#${index + 1}` : `C${index + 1}`,
    title: text.slice(0, 28),
    detail: text,
  }
}

/** 纯函数：将蓝图历史与冲突文本条目解析为有序时间轴节点。 */
export function parseWorldTimelineEvents(blueprint: WorldBlueprint): WorldTimelineEvent[] {
  const history = (blueprint.layers.history ?? [])
    .filter((entry) => entry.trim().length > 0)
    .map((entry, idx) => parseEntry(entry, "history", idx))
  const conflicts = (blueprint.layers.conflicts ?? [])
    .filter((entry) => entry.trim().length > 0)
    .map((entry, idx) => parseEntry(entry, "conflict", idx))
  return [...history, ...conflicts]
}

export function WorldHistoryTimeline({ blueprint }: { readonly blueprint: WorldBlueprint }) {
  const { t } = useTranslation()
  const events = useMemo(() => parseWorldTimelineEvents(blueprint), [blueprint])

  if (events.length === 0) {
    return (
      <div
        data-testid="world-history-timeline-empty"
        className="rounded-xl border border-dashed border-border/75 bg-muted/20 px-4 py-4 text-xs text-muted-foreground"
      >
        {t("novel.worldLibrary.timeline.empty")}
      </div>
    )
  }

  return (
    <section
      aria-label={t("novel.worldLibrary.timeline.title")}
      data-testid="world-history-timeline"
      className="rounded-xl border border-border/75 bg-background/60 p-4"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
          <ScrollText className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          <span>{t("novel.worldLibrary.timeline.title")}</span>
        </div>
        <div className="flex items-center gap-3 text-[11px] text-muted-foreground">
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-primary" aria-hidden="true" />
            {t("novel.worldLibrary.timeline.historyLegend")}
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-destructive" aria-hidden="true" />
            {t("novel.worldLibrary.timeline.conflictLegend")}
          </span>
        </div>
      </div>

      <div className="subtle-scroll relative overflow-x-auto pb-2">
        <div className="relative flex min-w-max items-stretch gap-3 pt-5">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute left-4 right-4 top-2.5 h-px bg-border"
          />
          {events.map((event) => {
            const isConflict = event.kind === "conflict"
            return (
              <article
                key={event.id}
                data-testid={`world-timeline-card-${event.id}`}
                className="relative flex w-56 shrink-0 flex-col rounded-xl border border-border/75 bg-card p-3 elevation-1"
              >
                <span
                  aria-hidden="true"
                  className={`absolute -top-3.5 left-4 flex h-3.5 w-3.5 items-center justify-center rounded-full border-2 border-card ${
                    isConflict ? "bg-destructive" : "bg-primary"
                  }`}
                />
                <div className="flex items-center justify-between gap-1.5">
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                      isConflict
                        ? "bg-destructive/10 text-destructive"
                        : "bg-primary/10 text-primary"
                    }`}
                  >
                    {isConflict ? (
                      <Flame className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                    ) : (
                      <ScrollText className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                    )}
                    <span className="max-w-[9rem] truncate">{event.era}</span>
                  </span>
                </div>
                <p className="mt-2 line-clamp-3 text-xs leading-relaxed text-foreground">
                  {event.detail}
                </p>
              </article>
            )
          })}
        </div>
      </div>
    </section>
  )
}
