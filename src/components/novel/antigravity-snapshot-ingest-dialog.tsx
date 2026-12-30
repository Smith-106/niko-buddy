// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * Human-in-the-loop interactive chapter snapshot ingest dialog for Zero-API-Key
 * / Pure Subscription Antigravity workflows (and manual commits in Golden Hybrid).
 *
 * Strict Google Antigravity ToS & Draft-first safety boundaries:
 * 1. Zero silent background LLM calls and zero extra IPC calls on mount.
 * 2. Step 1 ONLY pre-fills a read-only extraction prompt (`chapter.read` only)
 *    into the ACP composer — never auto-sends.
 * 3. Step 2 runs strictly read-only validation & preview (`prepareInteractiveChapterSnapshot`).
 * 4. Step 3 commits to formal memory ONLY on explicit user click (`confirmed: true`)
 *    when the preview matches the current chapter selection and JSON text verbatim.
 */

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from "react"
import { useTranslation } from "react-i18next"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { useFocusTrap } from "@/hooks/use-focus-trap"
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  Loader2,
  X,
} from "lucide-react"
import { isDraftChapterFile, parseChapterOrdinal } from "@/lib/novel/chapter"
import { removeStagedSnapshot } from "@/lib/mcp/snapshot-staging-tool"
import { buildInteractiveIngestPrompt, commitInteractiveChapterSnapshot, prepareInteractiveChapterSnapshot } from "@/lib/novel/memory"
import type { CommitInteractiveSnapshotResult, PreparedInteractiveChapterSnapshot } from "@/lib/novel/memory"
import type { FileNode } from "@/types/wiki"
import {
  collectPartialCommitDetails,
  SnapshotIngestPreviewSection,
  SnapshotIngestResultBanner,
  SnapshotIngestStep1Section,
  SnapshotIngestStep2Section,
} from "./antigravity-snapshot-ingest-sections"

export interface FormalChapterCandidate {
  chapterNumber: number
  path: string
  title: string
}

export interface AntigravitySnapshotIngestDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectPath: string
  fileTree: FileNode[]
  defaultChapterPath?: string | null
  /** Optional pre-filled ChapterSnapshot JSON text (e.g. from an ACP assistant message). */
  initialRawJson?: string | null
  /** Optional positive integer chapter number used to pre-select the matching formal chapter. */
  initialChapterNumber?: number | null
  /** When true and `initialRawJson` is provided, automatically runs read-only Step 2 preview ONCE per open cycle (never auto-commits Step 3). */
  autoPreview?: boolean
  onPrefillPrompt: (prompt: string) => void
  onCommitted?: (result: CommitInteractiveSnapshotResult) => void
}

interface ValidatedSnapshotState {
  validationId: number
  rawJson: string
  chapterPath: string
  chapterNumber: number
  prepared: PreparedInteractiveChapterSnapshot
}

const CHAPTER_FILE_RE = /(?:^|\/)(?:wiki\/)?chapters\/([^/]+)\.md$/i
const FALLBACK_CHAPTER_PATTERNS: readonly RegExp[] = [
  /^(?:chapter|ch|c)[_\-\s]*0*(\d+)(?:$|[_\-\s.])/i,
  /^0*(\d+)(?:$|[_\-\s.])/,
]

function normalizeSlashes(rawPath: string): string {
  return rawPath.replace(/\\/g, "/")
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message
  return String(err)
}

function parseCandidateChapterNumber(stem: string): number | null {
  const ordinal = parseChapterOrdinal(stem)
  if (ordinal !== null && Number.isSafeInteger(ordinal) && ordinal >= 1) {
    return ordinal
  }
  for (const re of FALLBACK_CHAPTER_PATTERNS) {
    const match = stem.match(re)
    if (match?.[1]) {
      const parsed = Number.parseInt(match[1], 10)
      if (Number.isSafeInteger(parsed) && parsed >= 1) {
        return parsed
      }
    }
  }
  return null
}

/**
 * Pure in-memory collector that walks `wiki/chapters/` (or `chapters/`) in `fileTree`,
 * filters out draft files via `isDraftChapterFile`, parses chapter ordinals, and sorts
 * ascending by chapter number. Zero filesystem or Tauri IPC calls.
 */
export function collectFormalChapterCandidates(
  fileTree: FileNode[],
): FormalChapterCandidate[] {
  const candidates: FormalChapterCandidate[] = []
  const seenNormalizedPaths = new Set<string>()

  const walk = (nodes: FileNode[]): void => {
    for (const node of nodes) {
      if (node.is_dir) {
        if (node.children && node.children.length > 0) {
          walk(node.children)
        }
        continue
      }
      const normalized = normalizeSlashes(node.path)
      const match = normalized.match(CHAPTER_FILE_RE)
      if (!match) continue

      const stem = match[1]?.trim() ?? ""
      if (!stem) continue

      const filename = `${stem}.md`
      if (isDraftChapterFile(node.name) || isDraftChapterFile(filename)) {
        continue
      }

      const chapterNumber = parseCandidateChapterNumber(stem)
      if (chapterNumber === null) continue

      if (seenNormalizedPaths.has(normalized)) continue
      seenNormalizedPaths.add(normalized)

      candidates.push({
        chapterNumber,
        path: node.path,
        title: stem,
      })
    }
  }

  walk(fileTree)

  candidates.sort((a, b) =>
    a.chapterNumber !== b.chapterNumber
      ? a.chapterNumber - b.chapterNumber
      : normalizeSlashes(a.path).localeCompare(normalizeSlashes(b.path)),
  )

  return candidates
}

const KNOWN_FAIL_REASONS = new Set([
  "source_changed",
  "source_unavailable",
  "not_final",
  "duplicate_chapter_number",
  "not_chapter",
  "invalid_chapter_number",
  "cancelled",
])

function resolveInitialCandidatePath(
  candidates: FormalChapterCandidate[],
  initialChapterNumber: number | null | undefined,
  defaultChapterPath: string | null | undefined,
  currentSelectedPath: string,
): string {
  if (candidates.length === 0) return ""
  if (
    typeof initialChapterNumber === "number" &&
    Number.isSafeInteger(initialChapterNumber) &&
    initialChapterNumber >= 1
  ) {
    const matchedByNumber = candidates.find(
      (c) => c.chapterNumber === initialChapterNumber,
    )
    if (matchedByNumber) return matchedByNumber.path
  }
  if (currentSelectedPath && candidates.some((c) => c.path === currentSelectedPath)) {
    return currentSelectedPath
  }
  if (defaultChapterPath) {
    const normalizedDefault = normalizeSlashes(defaultChapterPath)
    const matchedDefault = candidates.find(
      (c) => normalizeSlashes(c.path) === normalizedDefault,
    )
    if (matchedDefault) return matchedDefault.path
  }
  return candidates[candidates.length - 1]!.path
}

function useSnapshotIngestDialogLifecycle(params: {
  open: boolean
  candidates: FormalChapterCandidate[]
  defaultChapterPath: string | null | undefined
  initialChapterNumber: number | null | undefined
  initialRawJson: string | null | undefined
  autoPreview: boolean
  projectPath: string
  committing: boolean
  onOpenChange: (open: boolean) => void
  selectedPath: string
  setSelectedPath: (path: string) => void
  setErrorMsg: (msg: string | null) => void
  setCommitResult: (res: CommitInteractiveSnapshotResult | null) => void
  setPreparedState: (fn: ValidatedSnapshotState | null | ((prev: ValidatedSnapshotState | null) => ValidatedSnapshotState | null)) => void
  setCommittedValidationId: (id: number | null) => void
  setRawJsonText: (text: string) => void
  setValidating: (v: boolean) => void
  setCommitting: (v: boolean) => void
  runReadOnlyValidation: (candidate: FormalChapterCandidate, jsonSnapshot: string) => Promise<void>
}) {
  const {
    open, candidates, defaultChapterPath, initialChapterNumber, initialRawJson, autoPreview, projectPath, committing, onOpenChange,
    setSelectedPath, setErrorMsg, setCommitResult, setPreparedState, setCommittedValidationId, setRawJsonText,
    setValidating, setCommitting, runReadOnlyValidation,
  } = params
  const mountedRef = useRef(true)
  const opGenRef = useRef(0)
  const committingRef = useRef(false)
  const committedValidationIdRef = useRef<number | null>(null)
  const selectedPathRef = useRef<string>(params.selectedPath)
  selectedPathRef.current = params.selectedPath
  const openCycleRef = useRef(0)
  const autoPreviewedOpenCycleRef = useRef(0)
  const hadPresetOpenRef = useRef(false)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const suppressFocusRestoreRef = useRef(false)
  const wasOpenRef = useRef(false)
  useFocusTrap(dialogRef, { active: open, autoFocus: false, restoreFocus: false })

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      opGenRef.current += 1
      committingRef.current = false
    }
  }, [])

  useEffect(() => {
    if (candidates.length === 0) {
      setSelectedPath("")
      return
    }
    setSelectedPath(resolveInitialCandidatePath(candidates, null, defaultChapterPath, open ? selectedPathRef.current : ""))
  }, [candidates, defaultChapterPath, open, setSelectedPath])

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      const currentCycle = ++openCycleRef.current
      previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      suppressFocusRestoreRef.current = false
      setErrorMsg(null)
      setCommitResult(null)
      const prevCommittedId = committedValidationIdRef.current
      if (prevCommittedId !== null) {
        setPreparedState((prev) => (prev && prev.validationId === prevCommittedId ? null : prev))
      }
      committedValidationIdRef.current = null
      setCommittedValidationId(null)

      const hasInitialJson = typeof initialRawJson === "string" && initialRawJson.trim().length > 0
      const resolvedPath = resolveInitialCandidatePath(candidates, initialChapterNumber, defaultChapterPath, "")
      if (resolvedPath !== selectedPathRef.current) {
        selectedPathRef.current = resolvedPath
        setSelectedPath(resolvedPath)
      }
      if (hasInitialJson) {
        hadPresetOpenRef.current = true
        setRawJsonText(initialRawJson)
        setPreparedState(null)
        const targetCandidate = candidates.find((c) => c.path === resolvedPath) ?? null
        if (autoPreview && targetCandidate && projectPath.trim() && autoPreviewedOpenCycleRef.current !== currentCycle) {
          autoPreviewedOpenCycleRef.current = currentCycle
          void runReadOnlyValidation(targetCandidate, initialRawJson)
        }
      } else if (initialRawJson === null && hadPresetOpenRef.current) {
        hadPresetOpenRef.current = false
        setRawJsonText("")
        setPreparedState(null)
      }
      dialogRef.current?.focus()
    } else if (!open && wasOpenRef.current) {
      opGenRef.current += 1
      committingRef.current = false
      setValidating(false)
      setCommitting(false)
      if (!suppressFocusRestoreRef.current) {
        const prevEl = previousFocusRef.current
        if (prevEl && prevEl.isConnected) prevEl.focus()
      }
      suppressFocusRestoreRef.current = false
      previousFocusRef.current = null
    }
    wasOpenRef.current = open
  }, [autoPreview, candidates, defaultChapterPath, initialChapterNumber, initialRawJson, open, projectPath, runReadOnlyValidation, setCommitResult, setCommittedValidationId, setCommitting, setErrorMsg, setPreparedState, setRawJsonText, setSelectedPath, setValidating])

  useEffect(() => {
    if (!open) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        if (!committing) onOpenChange(false)
      }
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [committing, onOpenChange, open])

  return { mountedRef, opGenRef, committingRef, committedValidationIdRef, suppressFocusRestoreRef, dialogRef }
}

async function runSnapshotReadOnlyValidation(params: {
  projectPath: string
  targetCandidate: FormalChapterCandidate
  jsonSnapshot: string
  refs: { mountedRef: { current: boolean }; opGenRef: { current: number }; committingRef: { current: boolean }; committedValidationIdRef: { current: number | null } }
  setCommittedValidationId: (id: number | null) => void
  setValidating: (v: boolean) => void
  setErrorMsg: (msg: string | null) => void
  setCommitResult: (res: CommitInteractiveSnapshotResult | null) => void
  setPreparedState: (state: ValidatedSnapshotState | null) => void
}) {
  const { projectPath, targetCandidate, jsonSnapshot, refs } = params
  if (!projectPath.trim() || !jsonSnapshot.trim() || refs.committingRef.current) return
  const gen = ++refs.opGenRef.current
  refs.committedValidationIdRef.current = null
  params.setCommittedValidationId(null)
  params.setValidating(true)
  params.setErrorMsg(null)
  params.setCommitResult(null)
  try {
    const res = await prepareInteractiveChapterSnapshot(projectPath, targetCandidate.path, targetCandidate.chapterNumber, jsonSnapshot)
    if (!refs.mountedRef.current || gen !== refs.opGenRef.current) return
    if (res.ok) {
      params.setPreparedState({
        validationId: gen, rawJson: jsonSnapshot, chapterPath: targetCandidate.path,
        chapterNumber: targetCandidate.chapterNumber, prepared: res.prepared,
      })
    } else {
      params.setPreparedState(null)
      params.setErrorMsg(res.error)
    }
  } catch (err) {
    if (!refs.mountedRef.current || gen !== refs.opGenRef.current) return
    params.setPreparedState(null)
    params.setErrorMsg(formatErrorMessage(err))
  } finally {
    if (refs.mountedRef.current && gen === refs.opGenRef.current) params.setValidating(false)
  }
}

async function executeSnapshotCommit(params: {
  projectPath: string
  preparedState: ValidatedSnapshotState
  refs: { mountedRef: { current: boolean }; opGenRef: { current: number }; committingRef: { current: boolean }; committedValidationIdRef: { current: number | null } }
  t: (key: string, opts?: Record<string, unknown>) => string
  setCommitting: (v: boolean) => void
  setErrorMsg: (msg: string | null) => void
  setCommitResult: (res: CommitInteractiveSnapshotResult | null) => void
  setPreparedState: (state: ValidatedSnapshotState | null) => void
  setCommittedValidationId: (id: number | null) => void
  onCommitted?: (result: CommitInteractiveSnapshotResult) => void
}) {
  const { projectPath, preparedState, refs, t } = params
  const gen = ++refs.opGenRef.current
  const targetValidationId = preparedState.validationId
  refs.committingRef.current = true
  params.setCommitting(true)
  params.setErrorMsg(null)
  params.setCommitResult(null)
  try {
    const result = await commitInteractiveChapterSnapshot(projectPath, preparedState.prepared, { confirmed: true })
    if (!refs.mountedRef.current || gen !== refs.opGenRef.current) return
    const ingest = result.ingestResult
    if (ingest.snapshot === null) {
      const reason = ingest.failReason ?? "unknown"
      const mappedError = KNOWN_FAIL_REASONS.has(reason)
        ? t(`antigravityAcp.snapshotIngest.failReasons.${reason}`)
        : t("antigravityAcp.snapshotIngest.failReasons.unknown", { reason })
      if (reason === "source_changed" || reason === "source_unavailable") params.setPreparedState(null)
      params.setErrorMsg(mappedError)
      return
    }
    refs.committedValidationIdRef.current = targetValidationId
    params.setCommittedValidationId(targetValidationId)
    params.setCommitResult(result)
    await removeStagedSnapshot(projectPath, preparedState.chapterNumber)
    params.onCommitted?.(result)
  } catch (err) {
    if (!refs.mountedRef.current || gen !== refs.opGenRef.current) return
    params.setErrorMsg(formatErrorMessage(err))
  } finally {
    if (gen === refs.opGenRef.current) refs.committingRef.current = false
    if (refs.mountedRef.current && gen === refs.opGenRef.current) params.setCommitting(false)
  }
}

function deriveCommitBannerMeta(
  commitResult: CommitInteractiveSnapshotResult | null,
  t: ReturnType<typeof useTranslation>["t"],
) {
  const committedIngest = commitResult && commitResult.ingestResult.snapshot !== null ? commitResult.ingestResult : null
  const committedMemoryStatus = committedIngest && commitResult ? commitResult.memoryStatus : null
  const effectiveCanonOutcome = committedIngest?.canonOutcome ?? committedMemoryStatus?.canonOutcome
  const canonOutcomeStatus = effectiveCanonOutcome?.status ?? "unknown"
  const canonOutcomeLabel = canonOutcomeStatus === "completed" || canonOutcomeStatus === "skipped" || canonOutcomeStatus === "failed"
    ? t(`antigravityAcp.snapshotIngest.result.canonOutcomes.${canonOutcomeStatus}`)
    : t("antigravityAcp.snapshotIngest.result.canonOutcomes.unknown")
  const canonOutcomeDetail = effectiveCanonOutcome && (effectiveCanonOutcome.status === "failed" || effectiveCanonOutcome.status === "skipped")
    ? effectiveCanonOutcome.reason
    : null
  const partialDetails = collectPartialCommitDetails({ committedIngest, committedMemoryStatus, effectiveCanonOutcome, t })
  const hasPartialCommitWarnings = Boolean(committedIngest && committedMemoryStatus && (partialDetails.length > 0 || committedMemoryStatus.ingest !== "ok"))
  return { committedIngest, committedMemoryStatus, canonOutcomeLabel, canonOutcomeDetail, partialDetails, hasPartialCommitWarnings }
}

function SnapshotIngestDialogFooter({
  t,
  committing,
  canCommit,
  onClose,
  onCommit,
}: {
  t: ReturnType<typeof useTranslation>["t"]
  committing: boolean
  canCommit: boolean
  onClose: () => void
  onCommit: () => void
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 bg-muted/10 px-5 py-3 text-xs">
      <span className="text-[0.6875rem] text-muted-foreground">{t("antigravityAcp.snapshotIngest.step3Title")}</span>
      <div className="flex items-center gap-2">
        <button type="button" onClick={onClose} disabled={committing} className="inline-flex h-8 items-center rounded-md border border-border bg-background px-3 text-xs font-medium text-foreground hover:bg-muted disabled:pointer-events-none disabled:opacity-50">{t("antigravityAcp.snapshotIngest.close")}</button>
        <button type="button" disabled={!canCommit} aria-busy={committing} onClick={onCommit} data-testid="snapshot-ingest-commit-btn" className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:pointer-events-none disabled:opacity-50">
          {committing ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />}
          <span>{committing ? t("antigravityAcp.snapshotIngest.committing") : t("antigravityAcp.snapshotIngest.commitBtn")}</span>
        </button>
      </div>
    </div>
  )
}

function SnapshotIngestDialogHeader({
  t,
  titleId,
  descId,
  committing,
  onClose,
}: {
  t: ReturnType<typeof useTranslation>["t"]
  titleId: string
  descId: string
  committing: boolean
  onClose: () => void
}) {
  return (
    <div className="flex items-start justify-between gap-3 border-b border-border/60 px-5 py-4">
      <div className="space-y-1">
        <div className="flex items-center gap-2">
          <Database className="h-4 w-4 text-primary" aria-hidden="true" />
          <DialogTitle id={titleId} className="text-base font-semibold">{t("antigravityAcp.snapshotIngest.title")}</DialogTitle>
        </div>
        <DialogDescription id={descId} className="text-xs text-muted-foreground">{t("antigravityAcp.snapshotIngest.description")}</DialogDescription>
      </div>
      <button type="button" onClick={onClose} disabled={committing} aria-label={t("antigravityAcp.snapshotIngest.close")} data-testid="snapshot-ingest-close-btn" className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-transparent text-muted-foreground hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-50">
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  )
}

function SnapshotIngestDialogBody(props: {
  t: ReturnType<typeof useTranslation>["t"]
  chapterSelectId: string
  jsonInputId: string
  projectPath: string
  candidates: FormalChapterCandidate[]
  selectedPath: string
  selectedCandidate: FormalChapterCandidate | null
  rawJsonText: string
  validating: boolean
  committing: boolean
  isPreviewStale: boolean
  errorMsg: string | null
  preparedState: ValidatedSnapshotState | null
  banner: ReturnType<typeof deriveCommitBannerMeta>
  onSelectPath: (path: string) => void
  onPrefillPrompt: () => void
  onJsonChange: (text: string) => void
  onValidate: () => void
}) {
  const { t, banner, preparedState } = props
  return (
    <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4 text-xs">
      <SnapshotIngestStep1Section t={t} chapterSelectId={props.chapterSelectId} candidates={props.candidates} selectedPath={props.selectedPath} selectedCandidate={props.selectedCandidate} validating={props.validating} committing={props.committing} onSelectPath={props.onSelectPath} onPrefillPrompt={props.onPrefillPrompt} />
      <SnapshotIngestStep2Section t={t} jsonInputId={props.jsonInputId} projectPath={props.projectPath} selectedCandidate={props.selectedCandidate} rawJsonText={props.rawJsonText} validating={props.validating} committing={props.committing} onJsonChange={props.onJsonChange} onValidate={props.onValidate} />
      {props.isPreviewStale && (
        <div role="status" aria-live="polite" data-testid="snapshot-ingest-stale-notice" className="flex items-start gap-2 rounded-md border border-warning/50 bg-warning/15 px-3 py-2 text-xs text-warning-foreground">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{t("antigravityAcp.snapshotIngest.staleNotice")}</span>
        </div>
      )}
      {props.errorMsg && (
        <div role="alert" data-testid="snapshot-ingest-error" className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="break-words">{props.errorMsg}</span>
        </div>
      )}
      {preparedState && (
        <SnapshotIngestPreviewSection t={t} chapterNumber={preparedState.chapterNumber} chapterPath={preparedState.chapterPath} prepared={preparedState.prepared} />
      )}
      {banner.committedIngest && banner.committedIngest.snapshot && banner.committedMemoryStatus && (
        <SnapshotIngestResultBanner t={t} chapterNumber={banner.committedIngest.snapshot.chapterNumber} ingestStatus={banner.committedMemoryStatus.ingest} hasPartialCommitWarnings={banner.hasPartialCommitWarnings} canonOutcomeLabel={banner.canonOutcomeLabel} canonOutcomeDetail={banner.canonOutcomeDetail} partialDetails={banner.partialDetails} />
      )}
    </div>
  )
}

export function AntigravitySnapshotIngestDialog({
  open,
  onOpenChange,
  projectPath,
  fileTree,
  defaultChapterPath = null,
  initialRawJson,
  initialChapterNumber = null,
  autoPreview = false,
  onPrefillPrompt,
  onCommitted,
}: AntigravitySnapshotIngestDialogProps) {
  const { t, i18n } = useTranslation()
  const titleId = useId()
  const descId = useId()
  const chapterSelectId = useId()
  const jsonInputId = useId()

  const candidates = useMemo(() => collectFormalChapterCandidates(fileTree), [fileTree])
  const [selectedPath, setSelectedPath] = useState<string>(() => resolveInitialCandidatePath(candidates, initialChapterNumber, defaultChapterPath, ""))
  const [rawJsonText, setRawJsonText] = useState<string>("")
  const [validating, setValidating] = useState(false)
  const [committing, setCommitting] = useState(false)
  const [preparedState, setPreparedState] = useState<ValidatedSnapshotState | null>(null)
  const [committedValidationId, setCommittedValidationId] = useState<number | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [commitResult, setCommitResult] = useState<CommitInteractiveSnapshotResult | null>(null)

  const lifecycleRefsRef = useRef<{
    mountedRef: { current: boolean }
    opGenRef: { current: number }
    committingRef: { current: boolean }
    committedValidationIdRef: { current: number | null }
  } | null>(null)

  const runReadOnlyValidation = useCallback(
    async (targetCandidate: FormalChapterCandidate, jsonSnapshot: string) => {
      if (!lifecycleRefsRef.current) return
      await runSnapshotReadOnlyValidation({
        projectPath, targetCandidate, jsonSnapshot, refs: lifecycleRefsRef.current,
        setCommittedValidationId, setValidating, setErrorMsg, setCommitResult, setPreparedState,
      })
    },
    [projectPath],
  )

  const lifecycle = useSnapshotIngestDialogLifecycle({
    open, candidates, defaultChapterPath, initialChapterNumber, initialRawJson, autoPreview, projectPath, committing, onOpenChange,
    selectedPath, setSelectedPath, setErrorMsg, setCommitResult, setPreparedState, setCommittedValidationId, setRawJsonText,
    setValidating, setCommitting, runReadOnlyValidation,
  })
  lifecycleRefsRef.current = lifecycle

  const selectedCandidate = useMemo(() => candidates.find((c) => c.path === selectedPath) ?? null, [candidates, selectedPath])
  const isPreviewFresh = Boolean(
    preparedState && selectedCandidate && preparedState.rawJson === rawJsonText &&
      preparedState.chapterPath === selectedCandidate.path && preparedState.chapterNumber === selectedCandidate.chapterNumber,
  )
  const isPreviewStale = Boolean(preparedState && !isPreviewFresh)
  const hasCommittedCurrentPreview = Boolean(
    isPreviewFresh && preparedState && committedValidationId !== null && committedValidationId === preparedState.validationId,
  )

  const handleClose = useCallback(() => { if (!committing) onOpenChange(false) }, [committing, onOpenChange])
  const handleBackdropClick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget && !committing) onOpenChange(false)
  }, [committing, onOpenChange])

  const handlePrefillPrompt = useCallback(() => {
    if (!selectedCandidate || committing) return
    const prompt = buildInteractiveIngestPrompt({
      chapterNumber: selectedCandidate.chapterNumber, chapterPath: selectedCandidate.path,
      chapterTitle: selectedCandidate.title, lang: i18n?.language || "zh",
    })
    lifecycle.suppressFocusRestoreRef.current = true
    onPrefillPrompt(prompt)
    onOpenChange(false)
  }, [committing, i18n?.language, lifecycle.suppressFocusRestoreRef, onOpenChange, onPrefillPrompt, selectedCandidate])

  const handleValidate = useCallback(async () => {
    if (!selectedCandidate || !projectPath.trim() || !rawJsonText.trim() || validating || committing) return
    await runReadOnlyValidation(selectedCandidate, rawJsonText)
  }, [committing, projectPath, rawJsonText, runReadOnlyValidation, selectedCandidate, validating])

  const handleCommit = useCallback(async () => {
    if (
      !isPreviewFresh || !preparedState || hasCommittedCurrentPreview ||
      lifecycle.committedValidationIdRef.current === preparedState.validationId ||
      !projectPath.trim() || validating || committing || lifecycle.committingRef.current
    ) return
    await executeSnapshotCommit({
      projectPath, preparedState, refs: lifecycle, t,
      setCommitting, setErrorMsg, setCommitResult, setPreparedState, setCommittedValidationId, onCommitted,
    })
  }, [committing, hasCommittedCurrentPreview, isPreviewFresh, lifecycle, onCommitted, preparedState, projectPath, t, validating])

  if (!open) return null

  const banner = deriveCommitBannerMeta(commitResult, t)
  const canCommit = Boolean(isPreviewFresh && !hasCommittedCurrentPreview && !validating && !committing && projectPath.trim())

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !committing) handleClose() }}>
      <DialogContent
        initialFocus={false}
        finalFocus={false}
        ref={(el) => {
          lifecycle.dialogRef.current = el
          if (el && open) el.focus()
        }}
        showCloseButton={false}
        aria-labelledby={titleId}
        aria-describedby={descId}
        tabIndex={-1}
        data-testid="acp-snapshot-ingest-dialog"
        overlayProps={{
          onMouseDown: handleBackdropClick,
          "data-testid": "acp-snapshot-ingest-backdrop",
        } as Record<string, unknown>}
        className="flex max-h-[88vh] w-full max-w-2xl flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl"
      >
        <SnapshotIngestDialogHeader t={t} titleId={titleId} descId={descId} committing={committing} onClose={handleClose} />
        <SnapshotIngestDialogBody
          t={t}
          chapterSelectId={chapterSelectId}
          jsonInputId={jsonInputId}
          projectPath={projectPath}
          candidates={candidates}
          selectedPath={selectedPath}
          selectedCandidate={selectedCandidate}
          rawJsonText={rawJsonText}
          validating={validating}
          committing={committing}
          isPreviewStale={isPreviewStale}
          errorMsg={errorMsg}
          preparedState={preparedState}
          banner={banner}
          onSelectPath={(path) => { setSelectedPath(path); setErrorMsg(null); setCommitResult(null) }}
          onPrefillPrompt={handlePrefillPrompt}
          onJsonChange={(text) => { setRawJsonText(text); setErrorMsg(null); setCommitResult(null) }}
          onValidate={() => void handleValidate()}
        />
        <SnapshotIngestDialogFooter t={t} committing={committing} canCommit={canCommit} onClose={handleClose} onCommit={() => void handleCommit()} />
      </DialogContent>
    </Dialog>
  )
}
