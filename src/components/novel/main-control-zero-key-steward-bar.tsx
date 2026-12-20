// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { useCallback, useState } from "react"
import type { TFunction } from "i18next"
import { Activity, CheckCircle2, Database, FileCheck2, ListChecks, Loader2, X } from "lucide-react"
import { listChapterDrafts, readDraftChapterNumber } from "@/lib/novel/chapter"
import { runMechanicalGateForMcp } from "@/lib/mcp/mechanical-gate"
import { runStewardBridgeRequest } from "@/lib/mcp/steward-bridge"
import { logger, toErrorMessage } from "@/lib/utils"

type ZeroKeyActionId = "overview" | "mechanical_gate" | "memory_lint" | "follow_up"

interface ZeroKeyStewardResult {
  action: ZeroKeyActionId
  summary: string
  details: string[]
}

function summarizeRecord(raw: unknown, fallback: string): { summary: string; details: string[] } {
  if (!raw || typeof raw !== "object") {
    return { summary: typeof raw === "string" && raw.trim() ? raw.trim() : fallback, details: [] }
  }
  const rec = raw as Record<string, unknown>
  const summary =
    (typeof rec.summary === "string" && rec.summary.trim()) ||
    (typeof rec.workflowHint === "string" && rec.workflowHint.trim()) ||
    (typeof rec.verdict === "string" && rec.verdict.trim()) ||
    fallback
  const details: string[] = []
  for (const [key, val] of Object.entries(rec)) {
    if (key === "summary" || key === "workflowHint" || key === "meta" || details.length >= 4) continue
    if (typeof val === "number" || typeof val === "boolean") {
      details.push(`${key}: ${String(val)}`)
    } else if (typeof val === "string" && val.trim() && val.length <= 80) {
      details.push(`${key}: ${val.trim()}`)
    } else if (Array.isArray(val)) {
      details.push(`${key}: ${val.length}`)
    }
  }
  return { summary, details }
}

async function executeZeroKeyStewardAction(
  action: ZeroKeyActionId,
  projectPath: string,
  t: TFunction,
): Promise<ZeroKeyStewardResult> {
  if (action === "overview") {
    const out = await runStewardBridgeRequest("steward-ops-read", projectPath, {
      action: "inspect_workbench_overview",
    })
    return { action, ...summarizeRecord(out, t("mainControl.providerGap.zeroKeySteward.overviewReady")) }
  }
  if (action === "memory_lint") {
    const out = await runStewardBridgeRequest("steward-review-read", projectPath, {
      action: "inspect_memory_lint",
    })
    return { action, ...summarizeRecord(out, t("mainControl.providerGap.zeroKeySteward.memoryLintReady")) }
  }
  if (action === "follow_up") {
    const out = await runStewardBridgeRequest("steward-review-read", projectPath, {
      action: "inspect_follow_up_queue",
    })
    return { action, ...summarizeRecord(out, t("mainControl.providerGap.zeroKeySteward.followUpReady")) }
  }
  const drafts = await listChapterDrafts(projectPath)
  const pending = drafts
    .filter((d) => d.status !== "saved" && d.status !== "failed" && Boolean(d.content?.trim()))
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
  const latest = pending[0] ?? drafts[0]
  if (!latest || !latest.content?.trim()) {
    return {
      action,
      summary: t("mainControl.providerGap.zeroKeySteward.noDraftFound"),
      details: [],
    }
  }
  const chapterNumber = readDraftChapterNumber(latest.chapterName) ?? undefined
  const report = await runMechanicalGateForMcp({
    projectPath,
    text: latest.content,
    chapterNumber,
    detailLevel: "compact",
  })
  const gatePassed = report.verdict !== "fail"
  const summary = gatePassed
    ? t("mainControl.providerGap.zeroKeySteward.gatePass", { draft: latest.id })
    : t("mainControl.providerGap.zeroKeySteward.gateBlocked", {
        draft: latest.id,
        p0: report.summary.p0ErrorCount,
        p1: report.summary.p1ErrorCount,
      })
  return {
    action,
    summary,
    details: [
      `P0: ${report.summary.p0ErrorCount}E/${report.summary.p0WarningCount}W`,
      `P1: ${report.summary.p1ErrorCount}E/${report.summary.p1WarningCount}W`,
      `slop: ${report.metricsSummary.slopClassification}`,
    ],
  }
}

/**
 * 零 API Key 确定性总管自检条（strictly 0 LLM calls, 0 disk writes）。
 * 在 MainControl 尚未配置内部 HTTP API 模型时，仍可直接运行确定性总管只读工具与机械门控。
 */
export function MainControlZeroKeyStewardBar({
  projectPath,
  t,
}: {
  projectPath: string
  t: TFunction
}) {
  const [runningAction, setRunningAction] = useState<ZeroKeyActionId | null>(null)
  const [result, setResult] = useState<ZeroKeyStewardResult | null>(null)
  const [error, setError] = useState<string | null>(null)

  const trimmedPath = projectPath.trim()

  const runAction = useCallback(
    async (action: ZeroKeyActionId) => {
      if (!trimmedPath || runningAction !== null) return
      setRunningAction(action)
      setError(null)
      try {
        const nextResult = await executeZeroKeyStewardAction(action, trimmedPath, t)
        setResult(nextResult)
      } catch (err) {
        const msg = toErrorMessage(err)
        logger.warn("MainControlZeroKeyStewardBar", `zero-key steward action ${action} failed`, {
          error: msg,
        })
        setError(msg)
      } finally {
        setRunningAction(null)
      }
    },
    [runningAction, t, trimmedPath],
  )

  if (!trimmedPath) return null

  return (
    <div
      data-testid="main-control-zero-key-steward-bar"
      className="mt-2 w-full space-y-1.5 border-t border-warning/30 pt-2 text-[11px]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1 font-medium text-foreground">
          <CheckCircle2 className="h-3.5 w-3.5 text-success-foreground" aria-hidden="true" />
          {t("mainControl.providerGap.zeroKeySteward.title")}
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={runningAction !== null}
            onClick={() => void runAction("overview")}
            data-testid="main-control-zero-key-overview-btn"
            className="inline-flex h-6 items-center gap-1 rounded border border-border bg-background px-2 text-[11px] hover:bg-accent disabled:opacity-50"
          >
            {runningAction === "overview" ? (
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
            ) : (
              <Activity className="h-3 w-3" aria-hidden="true" />
            )}
            <span>{t("mainControl.providerGap.zeroKeySteward.overviewBtn")}</span>
          </button>
          <button
            type="button"
            disabled={runningAction !== null}
            onClick={() => void runAction("mechanical_gate")}
            data-testid="main-control-zero-key-gate-btn"
            className="inline-flex h-6 items-center gap-1 rounded border border-border bg-background px-2 text-[11px] hover:bg-accent disabled:opacity-50"
          >
            {runningAction === "mechanical_gate" ? (
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
            ) : (
              <FileCheck2 className="h-3 w-3" aria-hidden="true" />
            )}
            <span>{t("mainControl.providerGap.zeroKeySteward.gateBtn")}</span>
          </button>
          <button
            type="button"
            disabled={runningAction !== null}
            onClick={() => void runAction("memory_lint")}
            data-testid="main-control-zero-key-memory-lint-btn"
            className="inline-flex h-6 items-center gap-1 rounded border border-border bg-background px-2 text-[11px] hover:bg-accent disabled:opacity-50"
          >
            {runningAction === "memory_lint" ? (
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
            ) : (
              <Database className="h-3 w-3" aria-hidden="true" />
            )}
            <span>{t("mainControl.providerGap.zeroKeySteward.memoryLintBtn")}</span>
          </button>
          <button
            type="button"
            disabled={runningAction !== null}
            onClick={() => void runAction("follow_up")}
            data-testid="main-control-zero-key-followup-btn"
            className="inline-flex h-6 items-center gap-1 rounded border border-border bg-background px-2 text-[11px] hover:bg-accent disabled:opacity-50"
          >
            {runningAction === "follow_up" ? (
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
            ) : (
              <ListChecks className="h-3 w-3" aria-hidden="true" />
            )}
            <span>{t("mainControl.providerGap.zeroKeySteward.followUpBtn")}</span>
          </button>
        </div>
      </div>
      {error ? (
        <p role="alert" data-testid="main-control-zero-key-error" className="text-destructive">
          {error}
        </p>
      ) : null}
      {result ? (
        <div
          role="status"
          data-testid="main-control-zero-key-result"
          className="flex flex-wrap items-start justify-between gap-2 rounded border border-border/60 bg-background/80 px-2 py-1.5 text-foreground"
        >
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="font-medium">{result.summary}</div>
            {result.details.length > 0 ? (
              <div className="flex flex-wrap gap-1.5 font-mono text-[10px] text-muted-foreground">
                {result.details.map((item) => (
                  <span key={item} className="rounded bg-muted px-1 py-0.5">
                    {item}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
          <button
            type="button"
            onClick={() => setResult(null)}
            aria-label={t("mainControl.providerGap.zeroKeySteward.dismissResult")}
            data-testid="main-control-zero-key-dismiss-btn"
            className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X className="h-3 w-3" aria-hidden="true" />
          </button>
        </div>
      ) : null}
    </div>
  )
}
