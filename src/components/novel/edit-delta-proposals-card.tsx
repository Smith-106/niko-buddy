// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * EditDeltaProposalsCard — 跨章写作偏好候选显式采纳卡片（#190.1）。
 *
 * - 独立 React.lazy 业务卡片，零导入 `src/lib/novel/canon/**`；
 * - 仅展示跨章累计 >= 3 次的内存候选证据与频次，绝不自动写盘；
 * - 用户显式点击「采纳」后，经 `acceptEditDeltaCandidateToUserMemory`
 *   执行 `loadUserMemory(path, { strict: true }) -> addPreference -> saveUserMemory` 原子写入；
 * - 读取或写入失败时 fail-loud 展示错误横幅并保留候选条目。
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import { AlertTriangle, Check, Sparkles, X } from "lucide-react"
import { cn, toErrorMessage } from "@/lib/utils"
import {
  acceptEditDeltaCandidateToUserMemory,
  type EditDeltaCandidate,
} from "@/lib/user-memory/edit-delta-miner"
import {
  clearSessionEditDeltaBuffer,
  dismissEditDeltaCandidate,
  getPendingEditDeltaCandidates,
  markEditDeltaCandidateAccepted,
  subscribeEditDeltaBuffer,
} from "@/lib/user-memory/edit-delta-session-buffer"

export interface EditDeltaProposalsCardProps {
  /** 当前项目根路径；为空时不渲染 */
  projectPath: string | null | undefined
  /** 显式采纳并成功落盘后的可选回调 */
  onAccepted?: (candidate: EditDeltaCandidate) => void
  /** 可选容器样式类 */
  className?: string
}

type FeedbackNotice =
  | { kind: "accepted"; alreadyExisted: boolean }
  | { kind: "error"; message: string }

function formatCandidateKindLabel(candidate: EditDeltaCandidate, t: TFunction): string {
  if (candidate.kind === "deleted_phrase") {
    return t("workbench.editDelta.kind.deletedPhrase", { defaultValue: "Avoid phrase" })
  }
  if (candidate.kind === "replacement_pair") {
    return t("workbench.editDelta.kind.replacementPair", { defaultValue: "Replacement" })
  }
  return t("workbench.editDelta.kind.sentenceLength", { defaultValue: "Sentence length" })
}

function formatCandidateSummary(candidate: EditDeltaCandidate, t: TFunction): string {
  if (candidate.kind === "deleted_phrase") {
    return t("workbench.editDelta.summaryDeletedPhrase", {
      term: candidate.sourceTerm ?? candidate.preferenceValue,
      defaultValue: "Frequently removed phrase: \"{{term}}\"",
    })
  }
  if (candidate.kind === "replacement_pair") {
    return t("workbench.editDelta.summaryReplacementPair", {
      from: candidate.sourceTerm ?? "",
      to: candidate.targetTerm ?? "",
      defaultValue: "Consistent replacement: \"{{from}}\" -> \"{{to}}\"",
    })
  }
  if (candidate.lengthDirection === "longer") {
    return t("workbench.editDelta.summaryLongerSentences", {
      delta: candidate.avgDeltaChars ?? 0,
      defaultValue: "Prefer longer sentences (+{{delta}} chars avg)",
    })
  }
  return t("workbench.editDelta.summaryShorterSentences", {
    delta: candidate.avgDeltaChars ?? 0,
    defaultValue: "Prefer shorter sentences (-{{delta}} chars avg)",
  })
}

interface CandidateRowProps {
  candidate: EditDeltaCandidate
  isAccepting: boolean
  isAnyAccepting: boolean
  onAccept: (candidate: EditDeltaCandidate) => void
  onDismiss: (candidateId: string) => void
}

function CandidateRow({ candidate, isAccepting, isAnyAccepting, onAccept, onDismiss }: CandidateRowProps) {
  const { t } = useTranslation()
  const kindLabel = formatCandidateKindLabel(candidate, t)
  const summaryText = formatCandidateSummary(candidate, t)
  const evidenceText = t("workbench.editDelta.evidenceMeta", {
    count: candidate.occurrenceCount,
    chapters: candidate.chapterKeys.join(", "),
    defaultValue: "Seen in {{count}} chapters ({{chapters}})",
  })

  return (
    <li
      data-testid={`edit-delta-item-${candidate.id}`}
      className="flex flex-col gap-2 rounded-lg border border-border/75 bg-background/70 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="rounded-full bg-secondary px-2 py-0.5 text-[0.6875rem] font-medium text-secondary-foreground">
            {kindLabel}
          </span>
          <span className="text-xs font-medium text-foreground">{summaryText}</span>
        </div>
        <p className="truncate text-[0.6875rem] text-muted-foreground" title={evidenceText}>
          {evidenceText}
        </p>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          disabled={isAnyAccepting}
          onClick={() => onAccept(candidate)}
          data-testid={`edit-delta-accept-${candidate.id}`}
          className="inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
        >
          <Check className="h-3.5 w-3.5" aria-hidden="true" />
          <span>
            {isAccepting
              ? t("workbench.editDelta.acceptingButton", { defaultValue: "Saving..." })
              : t("workbench.editDelta.acceptButton", { defaultValue: "Accept & save" })}
          </span>
        </button>

        <button
          type="button"
          disabled={isAnyAccepting}
          onClick={() => onDismiss(candidate.id)}
          data-testid={`edit-delta-dismiss-${candidate.id}`}
          className="inline-flex items-center gap-1 rounded-md border border-border/80 bg-background px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t("workbench.editDelta.dismissButton", { defaultValue: "Dismiss" })}</span>
        </button>
      </div>
    </li>
  )
}

function FeedbackBanner({ notice }: { notice: FeedbackNotice | null }) {
  const { t } = useTranslation()
  if (!notice) return null

  if (notice.kind === "error") {
    return (
      <div
        role="alert"
        data-testid="edit-delta-error-banner"
        className="flex items-start gap-2 rounded-lg border border-destructive/45 bg-destructive/10 px-3 py-2 text-xs text-destructive"
      >
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>
          {t("workbench.editDelta.saveFailed", {
            error: notice.message,
            defaultValue: "Failed to save preference (aborted to protect user memory): {{error}}",
          })}
        </span>
      </div>
    )
  }

  return (
    <div
      role="status"
      data-testid="edit-delta-accepted-banner"
      className="flex items-center gap-2 rounded-lg border border-success/40 bg-success/10 px-3 py-2 text-xs text-success-foreground"
    >
      <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>
        {notice.alreadyExisted
          ? t("workbench.editDelta.alreadySavedNotice", {
              defaultValue: "This preference is already saved in user memory.",
            })
          : t("workbench.editDelta.acceptedNotice", {
              defaultValue: "Preference saved to user memory.",
            })}
      </span>
    </div>
  )
}

export function EditDeltaProposalsCard({
  projectPath,
  onAccepted,
  className,
}: EditDeltaProposalsCardProps) {
  const { t } = useTranslation()
  const normalizedProjectPath = projectPath?.trim() ?? ""
  const prevProjectPathRef = useRef<string>(normalizedProjectPath)
  const mountedRef = useRef(true)
  const projectEpochRef = useRef(0)
  const acceptingRef = useRef(false)

  const [candidates, setCandidates] = useState<EditDeltaCandidate[]>(() =>
    normalizedProjectPath ? getPendingEditDeltaCandidates(normalizedProjectPath) : [],
  )
  const [acceptingId, setAcceptingId] = useState<string | null>(null)
  const [notice, setNotice] = useState<FeedbackNotice | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    const prevPath = prevProjectPathRef.current
    if (prevPath && prevPath !== normalizedProjectPath) {
      clearSessionEditDeltaBuffer(prevPath)
    }
    prevProjectPathRef.current = normalizedProjectPath
    projectEpochRef.current += 1
    acceptingRef.current = false
    setNotice(null)
    setAcceptingId(null)

    if (!normalizedProjectPath) {
      setCandidates([])
      return
    }

    const sync = () => {
      setCandidates(getPendingEditDeltaCandidates(normalizedProjectPath))
    }
    sync()
    return subscribeEditDeltaBuffer(sync)
  }, [normalizedProjectPath])

  const handleDismiss = useCallback(
    (candidateId: string) => {
      if (!normalizedProjectPath || acceptingRef.current) return
      setNotice(null)
      dismissEditDeltaCandidate(normalizedProjectPath, candidateId)
    },
    [normalizedProjectPath],
  )

  const handleAccept = useCallback(
    async (candidate: EditDeltaCandidate) => {
      if (!normalizedProjectPath || acceptingRef.current) return
      const epoch = projectEpochRef.current
      acceptingRef.current = true
      setAcceptingId(candidate.id)
      setNotice(null)
      try {
        const result = await acceptEditDeltaCandidateToUserMemory(normalizedProjectPath, candidate)
        if (!mountedRef.current || projectEpochRef.current !== epoch) return
        markEditDeltaCandidateAccepted(normalizedProjectPath, candidate.id)
        setNotice({ kind: "accepted", alreadyExisted: result.alreadyExisted })
        onAccepted?.(candidate)
      } catch (err) {
        const message = toErrorMessage(err)
        console.warn("[edit-delta-proposals-card] failed to accept candidate:", err)
        if (!mountedRef.current || projectEpochRef.current !== epoch) return
        setNotice({ kind: "error", message })
      } finally {
        if (projectEpochRef.current === epoch) {
          acceptingRef.current = false
          if (mountedRef.current) {
            setAcceptingId(null)
          }
        }
      }
    },
    [normalizedProjectPath, onAccepted],
  )

  if (!normalizedProjectPath) return null
  if (candidates.length === 0 && !notice) return null

  return (
    <section
      data-testid="edit-delta-proposals-card"
      className={cn("space-y-3 rounded-xl border border-border/80 bg-card/85 p-4", className)}
    >
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5">
          <div className="flex items-center gap-1.5">
            <Sparkles className="h-4 w-4 text-primary" aria-hidden="true" />
            <h3 className="text-sm font-semibold text-foreground">
              {t("workbench.editDelta.title", { defaultValue: "Writing preference proposals" })}
            </h3>
            {candidates.length > 0 ? (
              <span className="rounded-full bg-secondary px-2 py-0.5 text-[0.6875rem] font-medium tabular-nums text-muted-foreground">
                {t("workbench.editDelta.countBadge", {
                  count: candidates.length,
                  defaultValue: "{{count}} ready",
                })}
              </span>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground">
            {t("workbench.editDelta.subtitle", {
              defaultValue: "Detected across 3+ chapters. Nothing is saved until you accept.",
            })}
          </p>
        </div>
      </header>

      <FeedbackBanner notice={notice} />

      {candidates.length > 0 ? (
        <ul className="space-y-2" data-testid="edit-delta-candidate-list">
          {candidates.map((candidate) => (
            <CandidateRow
              key={candidate.id}
              candidate={candidate}
              isAccepting={acceptingId === candidate.id}
              isAnyAccepting={acceptingId !== null}
              onAccept={(item) => {
                void handleAccept(item)
              }}
              onDismiss={handleDismiss}
            />
          ))}
        </ul>
      ) : null}
    </section>
  )
}
