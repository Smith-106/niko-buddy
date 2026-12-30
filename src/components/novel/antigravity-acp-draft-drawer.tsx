// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * Inline Draft-first drawer embedded inside `AntigravityAcpView`.
 *
 * Strict Draft-first & Google Antigravity ToS safety invariants:
 * - Renders `null` when closed so mounting `AntigravityAcpView` performs zero extra I/O.
 * - Reuses `ChapterDraftDock` + `acceptDraftAndIngest` + `createMainControlAcceptSeam`,
 *   passing `confirmed: true` STRICTLY inside `ChapterDraftDock`'s post-Step-2 callback
 *   (matching `writing-workspace.tsx:199-205`).
 * - Keeps `activeView` on `"antigravityAcp"` after adoption while syncing `selectedFile`
 *   and bumping `dataVersion`.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Database, ExternalLink, FileText, Loader2, ShieldCheck, Wrench, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  ChapterDraftDock,
  type ChapterDraftDockAdoptAndIngest,
} from "@/components/layout/chapter-draft-dock"
import { getChapterWriteCoordinator } from "@/components/layout/preview-panel-helpers"
import {
  runMechanicalGateForMcp,
  type MechanicalGateCompactReport,
} from "@/lib/mcp/mechanical-gate"
import { listChapterDrafts, readDraftChapterNumber } from "@/lib/novel/chapter"
import { createMainControlAcceptSeam } from "@/lib/novel/control-plane"
import { acceptDraftAndIngest } from "@/lib/novel/pipeline"
import { toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"
import {
  buildMechanicalGateFixPrompt,
  buildZeroKeySnapshotExtractionPrompt,
} from "./antigravity-acp-handoff-helpers"
import { AcpDraftDrawerReviewScorecard } from "./antigravity-acp-review-scorecard"
import { AntigravityAcpVerifiedAutoAcceptBar } from "./antigravity-acp-verified-auto-accept-bar"
import { StagedSnapshotsPanel } from "./staged-snapshots-panel"

export interface AntigravityAcpDraftDrawerProps {
  open: boolean
  onClose: () => void
  projectPath: string
  selectedFile: string | null
  onOpenMainControlDrafts?: () => void
  onOpenGateRerun?: () => void
  onOpenMemory?: () => void
  onOpenExtractSettings?: () => void
  onOpenSnapshotIngest?: () => void
  onPreviewStagedSnapshot?: (rawJson: string, chapterNumber: number | null) => void
  onPrefillFixPrompt?: (prompt: string) => void
  onAdopted?: (formalChapterPath: string) => void
}

function AcpDraftDrawerMechanicalGatePanel({
  projectPath,
  onPrefillFixPrompt,
}: {
  projectPath: string
  onPrefillFixPrompt?: (prompt: string) => void
}) {
  const { t, i18n } = useTranslation()
  const [gateBusy, setGateBusy] = useState(false)
  const [gateError, setGateError] = useState<string | null>(null)
  const [gateResult, setGateResult] = useState<{
    draftId: string
    chapterName: string
    report: MechanicalGateCompactReport
  } | null>(null)

  const handleRunMechanicalGate = useCallback(async () => {
    const trimmed = projectPath.trim()
    if (!trimmed || gateBusy) return
    setGateBusy(true)
    setGateError(null)
    try {
      const drafts = await listChapterDrafts(trimmed)
      const latestPending = drafts
        .filter((d) => d.status !== "saved" && d.status !== "failed" && d.content?.trim())
        .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0]
      if (!latestPending) {
        setGateResult(null)
        setGateError(t("antigravityAcp.draftDrawer.noPendingDraftForGate"))
        return
      }
      const chapterNumber = readDraftChapterNumber(latestPending.chapterName) ?? undefined
      const report = await runMechanicalGateForMcp({
        projectPath: trimmed,
        text: latestPending.content,
        chapterNumber,
        detailLevel: "compact",
      })
      setGateResult({
        draftId: latestPending.id,
        chapterName: latestPending.chapterName,
        report,
      })
    } catch (e) {
      setGateError(toErrorMessage(e))
    } finally {
      setGateBusy(false)
    }
  }, [gateBusy, projectPath, t])

  const handlePrefillGateFix = useCallback(() => {
    if (!gateResult || !onPrefillFixPrompt) return
    const prompt = buildMechanicalGateFixPrompt({
      draftId: gateResult.draftId,
      chapterName: gateResult.chapterName,
      report: gateResult.report,
      lang: i18n.language || "zh",
    })
    onPrefillFixPrompt(prompt)
  }, [gateResult, i18n.language, onPrefillFixPrompt])

  return (
    <div className="border-b border-border/50 bg-muted/20 px-3 py-2 text-xs" data-testid="acp-draft-drawer-gate-panel">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <span className="inline-flex items-center gap-1 font-medium text-foreground">
          <ShieldCheck className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          {t("antigravityAcp.draftDrawer.zeroLlmGateTitle")}
        </span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-6 px-2 text-[0.6875rem]"
          disabled={gateBusy || !projectPath.trim()}
          onClick={() => void handleRunMechanicalGate()}
          data-testid="acp-draft-drawer-run-gate-btn"
        >
          {gateBusy ? (
            <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" />
          ) : (
            <ShieldCheck className="mr-1 h-3 w-3" aria-hidden="true" />
          )}
          {t("antigravityAcp.draftDrawer.runGateBtn")}
        </Button>
      </div>
      {gateError && (
        <p className="mt-1.5 text-[0.6875rem] text-destructive" data-testid="acp-draft-drawer-gate-error">
          {gateError}
        </p>
      )}
      {gateResult && (
        <div className="mt-2 space-y-1.5 rounded border border-border/60 bg-background/80 p-2" data-testid="acp-draft-drawer-gate-result">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <span className="truncate font-medium text-foreground">{gateResult.chapterName}</span>
            <span
              className={`rounded px-1.5 py-0.5 text-[0.625rem] font-semibold ${
                gateResult.report.verdict === "fail"
                  ? "bg-destructive/15 text-destructive"
                  : gateResult.report.verdict === "warning"
                    ? "bg-warning/20 text-warning-foreground"
                    : "bg-success/15 text-success-foreground"
              }`}
            >
              {gateResult.report.verdict}
            </span>
          </div>
          <div className="text-[0.6875rem] text-muted-foreground">
            P0: {gateResult.report.summary.p0ErrorCount}E/{gateResult.report.summary.p0WarningCount}W · P1:{" "}
            {gateResult.report.summary.p1ErrorCount}E/{gateResult.report.summary.p1WarningCount}W · Slop:{" "}
            {gateResult.report.metricsSummary.slopClassification}
          </div>
          {gateResult.report.issues.length > 0 && (
            <ul className="space-y-0.5 text-[0.6875rem] text-foreground">
              {gateResult.report.issues.slice(0, 4).map((issue, idx) => (
                <li key={`${issue.type}-${idx}`} className="truncate">
                  <span className="font-mono text-[0.625rem] text-primary">[{issue.priority}]</span>{" "}
                  {issue.message}
                </li>
              ))}
            </ul>
          )}
          {onPrefillFixPrompt && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="h-6 w-full text-[0.6875rem]"
              onClick={handlePrefillGateFix}
              data-testid="acp-draft-drawer-prefill-fix-btn"
            >
              <Wrench className="mr-1 h-3 w-3" aria-hidden="true" />
              {t("antigravityAcp.draftDrawer.prefillFixBtn")}
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

function AcpDraftDrawerHeader({
  onOpenMainControlDrafts,
  onClose,
}: {
  onOpenMainControlDrafts?: () => void
  onClose: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="flex items-start justify-between gap-2 border-b border-border/60 px-3 py-2.5">
      <div className="min-w-0 space-y-0.5">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <FileText className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
          <span className="truncate">{t("antigravityAcp.draftDrawer.title")}</span>
        </div>
        <p className="text-[0.6875rem] text-muted-foreground">
          {t("antigravityAcp.draftDrawer.subtitle")}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {onOpenMainControlDrafts && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-1.5 text-[0.6875rem] text-muted-foreground"
            onClick={onOpenMainControlDrafts}
            title={t("antigravityAcp.draftDrawer.openMainControl")}
            aria-label={t("antigravityAcp.draftDrawer.openMainControl")}
            data-testid="acp-draft-drawer-open-main-control"
          >
            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 w-6 p-0 text-muted-foreground"
          onClick={onClose}
          aria-label={t("antigravityAcp.draftDrawer.close")}
          data-testid="acp-draft-drawer-close"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      </div>
    </div>
  )
}

function AcpZeroKeyMemoryClosureBanner({
  formalChapterPath,
  chapterNumber,
  language,
  onPrefillFixPrompt,
  onDismiss,
}: {
  formalChapterPath: string
  chapterNumber: number | null
  language: string
  onPrefillFixPrompt: (prompt: string) => void
  onDismiss: () => void
}) {
  const { t } = useTranslation()
  return (
    <div
      className="border-b border-warning/40 bg-warning/10 px-3 py-2 text-xs"
      data-testid="acp-draft-drawer-zero-key-memory-closure"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-warning-foreground">
          {t("antigravityAcp.draftDrawer.zeroKeyMemoryTitle")}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-5 w-5 p-0 text-muted-foreground"
          onClick={onDismiss}
          aria-label={t("antigravityAcp.draftDrawer.close")}
        >
          <X className="h-3 w-3" aria-hidden="true" />
        </Button>
      </div>
      <p className="mt-1 text-[0.6875rem] text-muted-foreground">
        {t("antigravityAcp.draftDrawer.zeroKeyMemoryDesc")}
      </p>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        className="mt-1.5 h-6 w-full text-[0.6875rem]"
        data-testid="acp-draft-drawer-zero-key-snapshot-btn"
        onClick={() =>
          onPrefillFixPrompt(
            buildZeroKeySnapshotExtractionPrompt({
              formalChapterPath,
              chapterNumber,
              lang: language || "zh",
            }),
          )
        }
      >
        <Database className="mr-1 h-3 w-3" aria-hidden="true" />
        {t("antigravityAcp.draftDrawer.zeroKeySnapshotBtn")}
      </Button>
    </div>
  )
}

function useDraftDrawerAdoption(projectPath: string) {
  const { t } = useTranslation()
  const novelConfig = useWikiStore((s) => s.novelConfig)
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const [zeroKeyAdopted, setZeroKeyAdopted] = useState<{
    formalChapterPath: string
    chapterNumber: number | null
  } | null>(null)

  const adoptionOwnerRef = useRef<object>({})
  const adoptionCoordinator = getChapterWriteCoordinator()

  useEffect(() => {
    setZeroKeyAdopted(null)
  }, [projectPath])

  useEffect(() => {
    const owner = adoptionOwnerRef.current
    return () => {
      adoptionCoordinator.releaseOwnedAdoptions(owner)
    }
  }, [adoptionCoordinator])

  // Matches writing-workspace.tsx:173-225: `confirmed: true` is passed STRICTLY
  // inside ChapterDraftDock's post-Step-2 `adoptAndIngest` callback.
  const adoptDraftAndIngest = useCallback<ChapterDraftDockAdoptAndIngest>(
    async (input) => {
      const resolvedChapterNumber =
        input.chapterNumber
        ?? (input.chapterName ? readDraftChapterNumber(input.chapterName) : undefined)
      const outcome = await acceptDraftAndIngest({
        projectPath: input.projectPath,
        formalChapterPath: input.formalChapterPath,
        draftId: input.draftId,
        ...(input.chapterName ? { chapterName: input.chapterName } : {}),
        ...(resolvedChapterNumber !== undefined ? { chapterNumber: resolvedChapterNumber } : {}),
        accept: async (formalChapterPath) => {
          const begin = adoptionCoordinator.beginAdoption(
            formalChapterPath,
            adoptionOwnerRef.current,
          )
          if (!begin.ok || !begin.lease) {
            throw new Error(t("mainControl.draftAdoptBusy"))
          }
          const lease = begin.lease
          await begin.admittedTail
          try {
            const accepted = adoptionCoordinator.runAdoption(lease, () =>
              createMainControlAcceptSeam({
                projectPath: input.projectPath,
                draftId: input.draftId,
                confirmed: true,
                expectedDraftContent: input.expectedDraftContent,
              })(formalChapterPath),
            )
            adoptionCoordinator.releaseAdoption(lease)
            await accepted
          } catch (error) {
            adoptionCoordinator.releaseAdoption(lease)
            throw error
          }
          input.onAcceptSettled?.()
        },
        novelConfig,
        llmConfig,
      })
      if (outcome.ingest === "skipped-no-model") {
        setZeroKeyAdopted({
          formalChapterPath: outcome.formalChapterPath,
          chapterNumber: resolvedChapterNumber ?? null,
        })
      } else {
        setZeroKeyAdopted(null)
      }
      return outcome
    },
    [adoptionCoordinator, llmConfig, novelConfig, t],
  )

  return { zeroKeyAdopted, setZeroKeyAdopted, adoptDraftAndIngest }
}

export function AntigravityAcpDraftDrawer({
  open,
  onClose,
  projectPath,
  selectedFile,
  onOpenMainControlDrafts,
  onOpenGateRerun,
  onOpenMemory,
  onOpenExtractSettings,
  onOpenSnapshotIngest,
  onPreviewStagedSnapshot,
  onPrefillFixPrompt,
  onAdopted,
}: AntigravityAcpDraftDrawerProps) {
  const { t, i18n } = useTranslation()
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const { zeroKeyAdopted, setZeroKeyAdopted, adoptDraftAndIngest } =
    useDraftDrawerAdoption(projectPath)

  const handleAdopted = useCallback(
    (formalChapterPath: string) => {
      // Keep `activeView` on `antigravityAcp` while keeping selected file and dataVersion synced.
      setSelectedFile?.(formalChapterPath)
      bumpDataVersion?.()
      onAdopted?.(formalChapterPath)
    },
    [bumpDataVersion, onAdopted, setSelectedFile],
  )

  if (!open) return null

  return (
    <aside
      aria-label={t("antigravityAcp.draftDrawer.title")}
      data-testid="acp-draft-drawer"
      className="flex h-full w-80 shrink-0 flex-col overflow-hidden rounded-lg border border-border/70 bg-card/95 lg:w-96"
    >
      <AcpDraftDrawerHeader onOpenMainControlDrafts={onOpenMainControlDrafts} onClose={onClose} />

      <AntigravityAcpVerifiedAutoAcceptBar projectPath={projectPath} />

      <AcpDraftDrawerMechanicalGatePanel
        projectPath={projectPath}
        onPrefillFixPrompt={onPrefillFixPrompt}
      />

      <AcpDraftDrawerReviewScorecard
        projectPath={projectPath}
        onPrefillFixPrompt={onPrefillFixPrompt}
      />

      <StagedSnapshotsPanel
        open={open}
        projectPath={projectPath}
        testIdPrefix="acp"
        onPreviewStagedSnapshot={onPreviewStagedSnapshot}
        onOpenSnapshotIngest={onOpenSnapshotIngest}
      />

      {zeroKeyAdopted && onPrefillFixPrompt && (
        <AcpZeroKeyMemoryClosureBanner
          formalChapterPath={zeroKeyAdopted.formalChapterPath}
          chapterNumber={zeroKeyAdopted.chapterNumber}
          language={i18n.language || "zh"}
          onPrefillFixPrompt={onPrefillFixPrompt}
          onDismiss={() => setZeroKeyAdopted(null)}
        />
      )}

      <div className="min-h-0 flex-1 overflow-y-auto p-1">
        <ChapterDraftDock
          projectPath={projectPath}
          selectedFile={selectedFile}
          adoptAndIngest={adoptDraftAndIngest}
          onAdopted={handleAdopted}
          onOpenGateRerun={onOpenGateRerun}
          onOpenMemory={onOpenMemory}
          onOpenExtractSettings={onOpenExtractSettings}
          onOpenSnapshotIngest={onOpenSnapshotIngest}
          hideStagedSnapshots={true}
        />
      </div>
    </aside>
  )
}
