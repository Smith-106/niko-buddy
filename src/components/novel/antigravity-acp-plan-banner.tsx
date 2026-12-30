// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * Presentational banners for background-slot permission alerts and live ACP
 * agent execution plans (`plan` session/update).
 */

import { memo } from "react"
import type { TFunction } from "i18next"
import { CheckCircle2, Circle, ListChecks, Loader2, ShieldAlert } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { AcpPlanEntry, AcpRoleSlotId } from "@/lib/antigravity-acp-client"

export const AcpBackgroundPermissionBanner = memo(function AcpBackgroundPermissionBanner({
  backgroundPermissionSlots,
  busy,
  onSwitchSlot,
  t,
}: {
  backgroundPermissionSlots?: Array<{ slot: AcpRoleSlotId; count: number }>
  busy: boolean
  onSwitchSlot?: (slot: AcpRoleSlotId) => void
  t: TFunction
}) {
  if (!backgroundPermissionSlots || backgroundPermissionSlots.length === 0 || !onSwitchSlot) {
    return null
  }
  return (
    <div
      role="alert"
      data-testid="acp-background-permission-banner"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning bg-warning/15 px-3 py-2 text-xs"
    >
      <div className="flex items-center gap-2 font-medium text-warning-foreground">
        <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span>
          {t("antigravityAcp.permission.backgroundSlotAlert", {
            slots: backgroundPermissionSlots
              .map((item) => `${t(`antigravityAcp.slots.${item.slot}`)} (${item.count})`)
              .join(" / "),
          })}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {backgroundPermissionSlots.map((item) => (
          <Button
            key={item.slot}
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            className="h-6 border-warning/60 px-2 text-[0.6875rem] text-warning-foreground"
            onClick={() => onSwitchSlot(item.slot)}
            data-testid={`acp-bg-perm-jump-${item.slot}`}
          >
            {t("antigravityAcp.permission.jumpToSlotBtn", {
              slot: t(`antigravityAcp.slots.${item.slot}`),
              count: item.count,
            })}
          </Button>
        ))}
      </div>
    </div>
  )
})

export const AcpLivePlanPanel = memo(function AcpLivePlanPanel({
  planEntries,
  t,
}: {
  planEntries?: readonly AcpPlanEntry[]
  t: TFunction
}) {
  if (!planEntries || planEntries.length === 0) return null
  const completedPlanCount = planEntries.filter((e) => e.status.toLowerCase() === "completed").length
  return (
    <details
      open
      data-testid="acp-live-plan-panel"
      className="rounded-md border border-primary/30 bg-primary/5 px-3 py-2 text-xs"
    >
      <summary className="flex cursor-pointer select-none items-center justify-between gap-2 font-medium text-foreground">
        <span className="inline-flex items-center gap-1.5">
          <ListChecks className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          {t("antigravityAcp.planPanelTitle", {
            done: completedPlanCount,
            total: planEntries.length,
          })}
        </span>
      </summary>
      <ul className="mt-2 space-y-1">
        {planEntries.map((entry, idx) => {
          const statusLower = entry.status.toLowerCase()
          const isDone = statusLower === "completed"
          const isActive = statusLower === "in_progress"
          return (
            <li
              key={`${idx}-${entry.content.slice(0, 24)}`}
              className="flex items-start gap-1.5 text-[0.6875rem]"
            >
              {isDone ? (
                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success-foreground" aria-hidden="true" />
              ) : isActive ? (
                <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-primary" aria-hidden="true" />
              ) : (
                <Circle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              )}
              <span className={isDone ? "text-muted-foreground line-through" : "text-foreground"}>
                {entry.content}
              </span>
            </li>
          )
        })}
      </ul>
    </details>
  )
})
