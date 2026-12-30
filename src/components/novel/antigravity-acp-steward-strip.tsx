// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { memo, useCallback, useEffect, useMemo, useState } from "react"
import type { TFunction } from "i18next"
import { ChevronLeft, ChevronRight, Compass, ExternalLink, FileText, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { AcpRoleSlotId } from "@/lib/antigravity-acp-client"
import { STEWARD_NAVIGATE_EVENT } from "@/lib/mcp/steward-bridge"
import { resolveCanonicalView } from "@/lib/canonical-view"
import { STEWARD_VIEW_CAPABILITY_MAP, isValidStewardView } from "@/lib/novel/control-plane"
import { getFileName, isPathInside, normalizeLexicalPath, normalizePath } from "@/lib/path-utils"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import { useWikiStore } from "@/stores/wiki-store"
import {
  extractRecentCompletedStewardActions,
  parseStewardNavigateEventDetail,
  resolveStewardDomainI18nKey,
  type StewardReceiptItem,
} from "./antigravity-acp-view-helpers"

const MAX_STEWARD_RECEIPTS = 6

const STEWARD_TOOL_TARGET_VIEW: Record<string, import("@/types/app-config").AppActiveView> = {
  "ops.export_book": "backupExport",
  "planning.upsert_storyline": "foreshadowingMap",
  "planning.upsert_chronicle": "stateLedger",
  "planning.upsert_character_state": "stateLedger",
  "planning.upsert": "director",
  "review.update_anti_ai_rule": "reviewCenter",
}

const STEWARD_DOMAIN_TARGET_VIEW: Record<string, import("@/types/app-config").AppActiveView> = {
  planning: "wiki",
  world: "canonEditor",
  character: "soul",
  review: "reviewCenter",
}

function resolveStewardReceiptTargetView(
  receipt: StewardReceiptItem,
): import("@/types/app-config").AppActiveView | null {
  if (receipt.toolName && receipt.toolName in STEWARD_TOOL_TARGET_VIEW) {
    return STEWARD_TOOL_TARGET_VIEW[receipt.toolName]
  }
  if (receipt.domain && receipt.domain in STEWARD_DOMAIN_TARGET_VIEW) {
    return STEWARD_DOMAIN_TARGET_VIEW[receipt.domain]
  }
  return null
}

interface AcpStewardReceiptStripProps {
  activeSlot: AcpRoleSlotId
  t: TFunction
}

/**
 * 渲染总管家 `ui.navigate` 与 7 大工作室域写/导出动作的无缝联动回执条（支持最多 6 条历史回执切换）。
 *
 * 独立于 `AntigravityAcpView` 主视图与流式消息列表，仅订阅低频导航事件与已完成的总管家写入。
 */
export const AcpStewardReceiptStrip = memo(function AcpStewardReceiptStrip({
  activeSlot,
  t,
}: AcpStewardReceiptStripProps) {
  const [navReceipts, setNavReceipts] = useState<StewardReceiptItem[]>([])
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [selectedIndex, setSelectedIndex] = useState(0)
  const transcript = useAntigravityAcpStore((s) => s.transcript)
  const projectPath = useWikiStore((s) => s.project?.path ?? "")
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)

  useEffect(() => {
    const handleNavigateEvent = (evt: Event) => {
      const detail = evt instanceof CustomEvent ? evt.detail : null
      const parsed = parseStewardNavigateEventDetail(detail)
      if (!parsed) return
      setNavReceipts((prev) =>
        [parsed, ...prev.filter((item) => item.id !== parsed.id)].slice(0, MAX_STEWARD_RECEIPTS),
      )
      setSelectedIndex(0)
    }
    window.addEventListener(STEWARD_NAVIGATE_EVENT, handleNavigateEvent)
    return () => {
      window.removeEventListener(STEWARD_NAVIGATE_EVENT, handleNavigateEvent)
    }
  }, [])

  const toolReceipts = useMemo(
    () => extractRecentCompletedStewardActions(transcript, MAX_STEWARD_RECEIPTS),
    [transcript],
  )

  // Reviewer 槽位物理禁止写入/导航，仅在非 reviewer 槽位展示写/导航回执条。
  const visibleReceipts = useMemo(() => {
    if (activeSlot === "reviewer") return []
    const combined: StewardReceiptItem[] = []
    const seen = new Set<string>()
    for (const item of [...navReceipts, ...toolReceipts]) {
      if (dismissedIds.has(item.id) || seen.has(item.id)) continue
      seen.add(item.id)
      combined.push(item)
      if (combined.length >= MAX_STEWARD_RECEIPTS) break
    }
    return combined
  }, [activeSlot, dismissedIds, navReceipts, toolReceipts])

  const clampedIndex =
    visibleReceipts.length > 0 ? Math.min(selectedIndex, visibleReceipts.length - 1) : 0
  const activeReceipt: StewardReceiptItem | null = visibleReceipts[clampedIndex] ?? null

  const handleOpenTargetView = useCallback(() => {
    if (!activeReceipt) return
    if (activeReceipt.action === "open_view" && activeReceipt.view) {
      const resolved = resolveCanonicalView(activeReceipt.view)
      if (resolved) {
        setActiveView(resolved.view)
        if (resolved.view === "settings" && resolved.settingsCategory) {
          useWikiStore.getState().setActiveSettingsCategory?.(resolved.settingsCategory)
        }
      }
      return
    }
    if (activeReceipt.action === "open_file" && activeReceipt.filePath) {
      const root = normalizeLexicalPath(projectPath)
      const resolved = root
        ? normalizeLexicalPath(`${root}/${normalizePath(activeReceipt.filePath)}`)
        : ""
      if (root && resolved && isPathInside(resolved, root)) {
        setSelectedFile(resolved)
        setActiveView("wiki")
      }
      return
    }
    const mappedView = resolveStewardReceiptTargetView(activeReceipt)
    if (mappedView) {
      setActiveView(mappedView)
    }
  }, [activeReceipt, projectPath, setActiveView, setSelectedFile])

  const handleDismissCurrent = useCallback(() => {
    if (!activeReceipt) return
    const targetId = activeReceipt.id
    setNavReceipts((prev) => prev.filter((item) => item.id !== targetId))
    setDismissedIds((prev) => {
      const next = new Set(prev)
      next.add(targetId)
      return next
    })
    setSelectedIndex((idx) => Math.max(0, Math.min(idx, visibleReceipts.length - 2)))
  }, [activeReceipt, visibleReceipts.length])

  const handleDismiss = useCallback(() => {
    if (visibleReceipts.length === 0) return
    setNavReceipts([])
    setDismissedIds((prev) => {
      const next = new Set(prev)
      for (const item of visibleReceipts) {
        next.add(item.id)
      }
      return next
    })
    setSelectedIndex(0)
  }, [visibleReceipts])

  if (!activeReceipt) {
    return null
  }

  const domainLabel = t(resolveStewardDomainI18nKey(activeReceipt.domain))
  const resolvedReceiptView =
    activeReceipt.view ? resolveCanonicalView(activeReceipt.view) : null
  const targetViewLabel =
    resolvedReceiptView && isValidStewardView(resolvedReceiptView.view)
      ? STEWARD_VIEW_CAPABILITY_MAP[resolvedReceiptView.view].label
      : activeReceipt.view
  const targetFileLabel = activeReceipt.filePath ? getFileName(activeReceipt.filePath) : null

  const summaryText =
    activeReceipt.action === "open_view" && targetViewLabel
      ? t("antigravityAcp.steward.receipt.navigatedView", { view: targetViewLabel })
      : activeReceipt.action === "open_file" && targetFileLabel
        ? t("antigravityAcp.steward.receipt.openedFile", { file: targetFileLabel })
        : activeReceipt.toolName === "ops.export_book"
          ? t("antigravityAcp.steward.receipt.exportedBook")
          : t("antigravityAcp.steward.receipt.toolCompleted", {
              domain: domainLabel,
              tool: activeReceipt.toolName,
            })

  const canJump =
    (activeReceipt.action === "open_view" && Boolean(resolvedReceiptView)) ||
    (activeReceipt.action === "open_file" &&
      Boolean(activeReceipt.filePath && projectPath.trim())) ||
    activeReceipt.toolName === "ops.export_book" ||
    activeReceipt.domain === "planning" ||
    activeReceipt.domain === "world" ||
    activeReceipt.domain === "character" ||
    activeReceipt.domain === "review"

  return (
    <div
      role="status"
      data-testid="acp-steward-receipt-strip"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-xs"
    >
      <div className="flex min-w-0 items-center gap-2">
        <Compass className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
        <span
          data-testid="acp-steward-receipt-domain"
          className="shrink-0 rounded bg-primary/15 px-1.5 py-0.5 text-[0.6875rem] font-medium text-primary"
        >
          {domainLabel}
        </span>
        <span className="truncate text-foreground" data-testid="acp-steward-receipt-summary">
          {summaryText}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {visibleReceipts.length > 1 && (
          <div className="flex items-center gap-0.5 text-[0.6875rem] text-muted-foreground" data-testid="acp-steward-receipt-pager">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 w-6 p-0"
              disabled={clampedIndex <= 0}
              onClick={() => setSelectedIndex((idx) => Math.max(0, idx - 1))}
              aria-label={t("antigravityAcp.steward.receipt.prev")}
              data-testid="acp-steward-receipt-prev"
            >
              <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
            <span className="px-0.5 font-mono text-[0.625rem]">
              {clampedIndex + 1}/{visibleReceipts.length}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 w-6 p-0"
              disabled={clampedIndex >= visibleReceipts.length - 1}
              onClick={() => setSelectedIndex((idx) => Math.min(visibleReceipts.length - 1, idx + 1))}
              aria-label={t("antigravityAcp.steward.receipt.next")}
              data-testid="acp-steward-receipt-next"
            >
              <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </div>
        )}
        {canJump && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-2.5 text-xs"
            onClick={handleOpenTargetView}
            data-testid="acp-steward-receipt-open-btn"
          >
            {activeReceipt.action === "open_file" ? (
              <FileText className="mr-1 h-3 w-3" aria-hidden="true" />
            ) : (
              <ExternalLink className="mr-1 h-3 w-3" aria-hidden="true" />
            )}
            {activeReceipt.action === "open_file"
              ? t("antigravityAcp.steward.receipt.openInEditor")
              : t("antigravityAcp.steward.receipt.openTargetView")}
          </Button>
        )}
        {visibleReceipts.length > 1 && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-[0.6875rem]"
            onClick={handleDismissCurrent}
            data-testid="acp-steward-receipt-dismiss-current"
          >
            {t("antigravityAcp.steward.receipt.dismissCurrent")}
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 px-2 text-xs"
          onClick={handleDismiss}
          data-testid="acp-steward-receipt-dismiss"
          aria-label={t("antigravityAcp.steward.receipt.dismiss")}
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      </div>
    </div>
  )
})
