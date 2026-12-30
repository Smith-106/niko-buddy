// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * Accessible multi-role ACP slot switcher bar (`Writer`, `Reviewer [RO]`,
 * `Architect`) with non-destructive Reviewer-slot handoff trigger.
 *
 * Strictly presentational & keyboard-accessible — never invokes Tauri IPC or
 * sends prompts directly.
 */

import { useCallback, useRef, type KeyboardEvent } from "react"
import { useTranslation } from "react-i18next"
import { ArrowRightLeft, Eye, GitFork, Loader2, PenLine } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ACP_ROLE_SLOTS, type AcpRoleSlotId } from "@/lib/antigravity-acp-client"
import type { AcpRoleSlotState } from "@/stores/antigravity-acp-store"

export interface AntigravityAcpSlotBarProps {
  activeSlot: AcpRoleSlotId
  slots: Record<AcpRoleSlotId, AcpRoleSlotState>
  connected: boolean
  busy: boolean
  workspaceReady: boolean
  hasRecentDraftWrite: boolean
  hidden?: boolean
  blindReviewHandoffMode?: boolean
  onToggleBlindReviewMode?: () => void
  onSwitchSlot: (slot: AcpRoleSlotId) => void
  onHandOffToReviewer: () => void
  onHandOffReviewerToWriter?: () => void
  onHandOffArchitectToWriter?: () => void
  onPrepareParallelAudit?: () => void
}

function AcpSlotHandoffActions({
  activeSlot,
  handoffDisabled,
  writerHandoffDisabled,
  hasRecentDraftWrite,
  hasReviewerAssistantReply,
  hasArchitectAssistantReply,
  blindReviewHandoffMode,
  onToggleBlindReviewMode,
  onHandOffToReviewer,
  onHandOffReviewerToWriter,
  onHandOffArchitectToWriter,
  onPrepareParallelAudit,
}: {
  activeSlot: AcpRoleSlotId
  handoffDisabled: boolean
  writerHandoffDisabled: boolean
  hasRecentDraftWrite: boolean
  hasReviewerAssistantReply: boolean
  hasArchitectAssistantReply: boolean
  blindReviewHandoffMode?: boolean
  onToggleBlindReviewMode?: () => void
  onHandOffToReviewer: () => void
  onHandOffReviewerToWriter?: () => void
  onHandOffArchitectToWriter?: () => void
  onPrepareParallelAudit?: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {activeSlot === "reviewer" && onHandOffReviewerToWriter && (
        <Button
          type="button"
          variant={hasReviewerAssistantReply ? "default" : "outline"}
          size="sm"
          className="h-7 px-2.5 text-xs"
          disabled={writerHandoffDisabled}
          onClick={onHandOffReviewerToWriter}
          data-testid="acp-handoff-writer-revision-btn"
        >
          <ArrowRightLeft className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
          {t("antigravityAcp.handoff.toWriterRevisionBtn")}
        </Button>
      )}
      {activeSlot === "architect" && onHandOffArchitectToWriter && (
        <Button
          type="button"
          variant={hasArchitectAssistantReply ? "default" : "outline"}
          size="sm"
          className="h-7 px-2.5 text-xs"
          disabled={writerHandoffDisabled}
          onClick={onHandOffArchitectToWriter}
          data-testid="acp-handoff-architect-to-writer-btn"
        >
          <PenLine className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
          {t("antigravityAcp.handoff.architectToWriterBtn")}
        </Button>
      )}
      {onToggleBlindReviewMode && (
        <Button
          type="button"
          variant={blindReviewHandoffMode ? "default" : "outline"}
          size="sm"
          className="h-7 px-2 text-xs"
          aria-pressed={Boolean(blindReviewHandoffMode)}
          onClick={onToggleBlindReviewMode}
          data-testid="acp-blind-review-toggle-btn"
          title={t("antigravityAcp.handoff.blindReviewTooltip")}
        >
          {blindReviewHandoffMode
            ? t("antigravityAcp.handoff.blindReviewToggleActive")
            : t("antigravityAcp.handoff.blindReviewToggle")}
        </Button>
      )}
      <Button
        type="button"
        variant={hasRecentDraftWrite ? "default" : "outline"}
        size="sm"
        className={`h-7 px-2.5 text-xs ${
          hasRecentDraftWrite ? "ring-1 ring-success/50" : ""
        }`}
        disabled={handoffDisabled}
        onClick={onHandOffToReviewer}
        data-testid="acp-handoff-reviewer-slot-btn"
        data-highlighted={hasRecentDraftWrite ? "true" : "false"}
      >
        <Eye className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
        {t("antigravityAcp.handoff.toReviewerBtn")}
      </Button>
      {onPrepareParallelAudit && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 px-2.5 text-xs"
          disabled={handoffDisabled}
          onClick={onPrepareParallelAudit}
          data-testid="acp-handoff-parallel-audit-btn"
          title={t("antigravityAcp.handoff.parallelAuditTooltip")}
        >
          <GitFork className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
          {t("antigravityAcp.handoff.parallelAuditBtn")}
        </Button>
      )}
    </div>
  )
}

function AcpSlotTabButton({
  slot,
  slotState,
  isSelected,
  connected,
  busy,
  buttonRef,
  onSelect,
  onKeyDown,
}: {
  slot: AcpRoleSlotId
  slotState: AcpRoleSlotState
  isSelected: boolean
  connected: boolean
  busy: boolean
  buttonRef: (el: HTMLButtonElement | null) => void
  onSelect: () => void
  onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => void
}) {
  const { t } = useTranslation()
  const isConnectedSlot = connected && Boolean(slotState.sessionId)
  const hasPersistedResume = !isConnectedSlot && Boolean(slotState.resumableSessionId)
  const pendingCount = slotState.pendingPermissions.length
  const isReviewer = slot === "reviewer"
  return (
    <button
      ref={buttonRef}
      type="button"
      role="tab"
      id={`acp-slot-tab-${slot}`}
      aria-controls="acp-slot-tabpanel"
      aria-selected={isSelected}
      tabIndex={isSelected ? 0 : -1}
      disabled={busy}
      data-testid={`acp-slot-tab-${slot}`}
      data-slot-resumable={hasPersistedResume ? "true" : "false"}
      onClick={onSelect}
      onKeyDown={onKeyDown}
      className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 ${
        isSelected
          ? "border-primary/60 bg-primary/15 text-foreground elevation-1"
          : "border-border/60 bg-background/80 text-muted-foreground hover:bg-muted/60 hover:text-foreground"
      }`}
    >
      {isConnectedSlot && (
        <span
          data-testid={`acp-slot-connected-${slot}`}
          className="h-2 w-2 shrink-0 rounded-full bg-success"
          title={t("antigravityAcp.slots.connectedHint", {
            sessionId: slotState.sessionId!.slice(0, 8),
          })}
          aria-label={t("antigravityAcp.slots.connectedBadge")}
        />
      )}
      {hasPersistedResume && (
        <span
          data-testid={`acp-slot-resumable-${slot}`}
          className="h-2 w-2 shrink-0 rounded-full bg-warning"
          title={t("antigravityAcp.slots.resumableHint", {
            sessionId: slotState.resumableSessionId!.slice(0, 8),
          })}
          aria-label={t("antigravityAcp.slots.resumableBadge")}
        />
      )}
      <span>{t(`antigravityAcp.slots.${slot}`)}</span>
      {isReviewer ? (
        <span
          data-testid="acp-slot-ro-badge"
          className="rounded bg-warning/20 px-1.5 py-0.5 text-[0.625rem] font-semibold text-warning-foreground"
        >
          {t("antigravityAcp.slots.roBadge")}
          <span className="sr-only">[RO]</span>
        </span>
      ) : (
        <span className="rounded bg-muted px-1.5 py-0.5 text-[0.625rem] text-muted-foreground">
          {t(`antigravityAcp.profiles.short.${slotState.mcpProfile}`)}
          <span className="sr-only">[{slotState.mcpProfile}]</span>
        </span>
      )}
      {(slotState.preferredModel || slotState.preferredEffort) && (
        <span
          data-testid={`acp-slot-model-badge-${slot}`}
          className="max-w-[9rem] truncate rounded border border-border/60 bg-background/80 px-1.5 py-0.5 text-[0.625rem] text-muted-foreground"
          title={t("antigravityAcp.slots.modelPrefBadgeTitle", {
            model: slotState.preferredModel ?? "-",
            effort: slotState.preferredEffort ?? "-",
          })}
        >
          {[slotState.preferredModel, slotState.preferredEffort].filter(Boolean).join(" · ")}
        </span>
      )}
      {slotState.prompting && (
        <span
          data-testid={`acp-slot-prompting-${slot}`}
          className="inline-flex items-center text-primary"
          aria-label={t("antigravityAcp.slots.promptingBadge")}
        >
          <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
        </span>
      )}
      {pendingCount > 0 && (
        <span
          data-testid={`acp-slot-perm-badge-${slot}`}
          className="inline-flex min-w-[1.1rem] items-center justify-center rounded-full border border-warning/50 bg-warning/20 px-1 text-[0.625rem] font-semibold text-warning-foreground"
          aria-label={t("antigravityAcp.slots.pendingPermissionsBadge", { count: pendingCount })}
        >
          {pendingCount}
        </span>
      )}
    </button>
  )
}

export function AntigravityAcpSlotBar({
  activeSlot, slots, connected, busy, workspaceReady, hasRecentDraftWrite,
  hidden = false, blindReviewHandoffMode = false, onToggleBlindReviewMode,
  onSwitchSlot, onHandOffToReviewer,
  onHandOffReviewerToWriter, onHandOffArchitectToWriter, onPrepareParallelAudit,
}: AntigravityAcpSlotBarProps) {
  const { t } = useTranslation()
  const tabRefs = useRef<Partial<Record<AcpRoleSlotId, HTMLButtonElement | null>>>({})

  const handleTabKeyDown = useCallback(
    (e: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
      if (busy) return
      let nextIndex: number | null = null
      if (e.key === "ArrowRight") {
        nextIndex = (currentIndex + 1) % ACP_ROLE_SLOTS.length
      } else if (e.key === "ArrowLeft") {
        nextIndex = (currentIndex - 1 + ACP_ROLE_SLOTS.length) % ACP_ROLE_SLOTS.length
      } else if (e.key === "Home") {
        nextIndex = 0
      } else if (e.key === "End") {
        nextIndex = ACP_ROLE_SLOTS.length - 1
      }
      if (nextIndex === null) return
      e.preventDefault()
      const nextSlot = ACP_ROLE_SLOTS[nextIndex]!
      tabRefs.current[nextSlot]?.focus()
      if (nextSlot !== activeSlot) {
        onSwitchSlot(nextSlot)
      }
    },
    [activeSlot, busy, onSwitchSlot],
  )

  const reviewerPrompting = slots.reviewer.prompting
  const writerPrompting = slots.writer.prompting
  const handoffDisabled = !connected || busy || !workspaceReady || reviewerPrompting
  const writerHandoffDisabled = !connected || busy || !workspaceReady || writerPrompting
  const hasReviewerAssistantReply = slots.reviewer.transcript.some(
    (m) => m.role === "assistant" && m.text.trim().length > 0,
  )
  const hasArchitectAssistantReply = slots.architect.transcript.some(
    (m) => m.role === "assistant" && m.text.trim().length > 0,
  )
  const runningSlotCount = ACP_ROLE_SLOTS.filter((s) => slots[s].prompting).length
  const connectedSlotCount = connected
    ? ACP_ROLE_SLOTS.filter((s) => Boolean(slots[s].sessionId)).length
    : 0

  return (
    <div
      data-testid="acp-slot-bar"
      hidden={hidden}
      className={hidden ? "hidden" : "flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/20 px-3 py-2 text-xs"}
    >
      <div
        role="tablist"
        aria-label={t("antigravityAcp.slots.tablistLabel")}
        className="flex flex-wrap items-center gap-1.5"
      >
        {ACP_ROLE_SLOTS.map((slot, index) => (
          <AcpSlotTabButton
            key={slot}
            slot={slot}
            slotState={slots[slot]}
            isSelected={slot === activeSlot}
            connected={connected}
            busy={busy}
            buttonRef={(el) => { tabRefs.current[slot] = el }}
            onSelect={() => { if (slot !== activeSlot) onSwitchSlot(slot) }}
            onKeyDown={(e) => handleTabKeyDown(e, index)}
          />
        ))}
        {runningSlotCount >= 2 ? (
          <span
            data-testid="acp-slot-parallel-badge"
            data-parallel-state="running"
            className="inline-flex items-center gap-1 rounded-full border border-primary/40 bg-primary/15 px-2 py-0.5 text-[0.625rem] font-medium text-primary"
          >
            <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
            {t("antigravityAcp.slots.parallelRunningBadge", { count: runningSlotCount })}
          </span>
        ) : connectedSlotCount >= 2 ? (
          <span
            data-testid="acp-slot-parallel-badge"
            data-parallel-state="ready"
            className="inline-flex items-center gap-1 rounded-full bg-success/15 px-2 py-0.5 text-[0.625rem] font-medium text-success-foreground"
          >
            {t("antigravityAcp.slots.parallelReadyBadge", { count: connectedSlotCount })}
          </span>
        ) : null}
      </div>

      <AcpSlotHandoffActions
        activeSlot={activeSlot}
        handoffDisabled={handoffDisabled}
        writerHandoffDisabled={writerHandoffDisabled}
        hasRecentDraftWrite={hasRecentDraftWrite}
        hasReviewerAssistantReply={hasReviewerAssistantReply}
        hasArchitectAssistantReply={hasArchitectAssistantReply}
        blindReviewHandoffMode={blindReviewHandoffMode}
        onToggleBlindReviewMode={onToggleBlindReviewMode}
        onHandOffToReviewer={onHandOffToReviewer}
        onHandOffReviewerToWriter={onHandOffReviewerToWriter}
        onHandOffArchitectToWriter={onHandOffArchitectToWriter}
        onPrepareParallelAudit={onPrepareParallelAudit}
      />
    </div>
  )
}
