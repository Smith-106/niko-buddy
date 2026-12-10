// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  applyReviewRewriteEditsToMarkdown,
  generateReviewRewriteEdits,
  type ReviewRewriteEdit,
  type ReviewRewriteIssue,
} from "@/lib/review-rewrite-plan"
import {
  acceptFindingRewriteDraft,
  rejectFindingRewriteDraft,
  writeFindingRewriteDraft,
} from "@/lib/novel/control-plane"
import { extractChapterNumber, invalidateChapterCache } from "@/lib/novel/chapter"
import { withProjectLock } from "@/lib/novel/kernel"
import { reviewChapter, type NovelReviewResult } from "@/lib/novel/review"
import { readFile, writeFileAtomic } from "@/commands/fs"
import { syncWikiFtsAfterWrite } from "@/lib/wiki-fts-sync"
import {
  getFileName,
  hasUnsafeEncodedPathTokens,
  isAbsolutePath,
  isPathInside,
  joinPath,
  normalizeLexicalPath,
  normalizePath,
} from "@/lib/path-utils"
import type { NovelReviewActionItem } from "@/lib/novel-review-action-items"
import { useWikiStore, type LlmConfig } from "@/stores/wiki-store"
import { logger, toErrorMessage } from "@/lib/utils"

const ALLOWED_REL_CHAPTER_RE = /^(?:(?:wiki|QM)\/)?chapters\/.+$/i

/** 校验审校改写目标路径严格位于当前项目的章节目录且为 .md 文件，阻断路径越界写回。 */
export function isAllowedFindingTargetPath(projectPath: string, targetPath: string): boolean {
  if (!projectPath.trim() || !targetPath.trim()) return false
  if (hasUnsafeEncodedPathTokens(targetPath)) return false
  const normalized = normalizeLexicalPath(targetPath)
  if (!normalized || !/\.md$/i.test(normalized)) return false
  if (isAbsolutePath(targetPath)) {
    const normProject = normalizeLexicalPath(projectPath)
    if (!normProject) return false
    const allowedRoots = [
      joinPath(normProject, "wiki/chapters"),
      joinPath(normProject, "QM/chapters"),
    ]
    return allowedRoots.some(
      (root) =>
        isPathInside(normalized, root)
        && normalized.toLowerCase() !== root.toLowerCase(),
    )
  }
  if (normalized === "." || normalized.startsWith("..")) return false
  return ALLOWED_REL_CHAPTER_RE.test(normalized)
}

async function syncFindingRewriteSideEffects(
  projectPath: string,
  targetPath: string,
  nextContent: string,
): Promise<void> {
  invalidateChapterCache(projectPath)
  try {
    await syncWikiFtsAfterWrite(projectPath, [targetPath])
  } catch (err: unknown) {
    logger.warn("[finding-rewrite] syncWikiFtsAfterWrite failed", toErrorMessage(err))
  }
  const store = useWikiStore.getState()
  const normTarget = normalizePath(targetPath)
  if (store.selectedFile && normalizePath(store.selectedFile) === normTarget) {
    store.setFileContent(nextContent)
  }
  store.bumpDataVersion()
}

type FindingAcceptOutcome =
  | { ok: true }
  | { ok: false; cancelled?: boolean; errorMsg?: string; gateErrors?: NovelReviewResult[] }

async function executeFindingRewriteAccept(params: {
  projectPath: string
  sessionId: string
  targetPath: string
  edits: ReviewRewriteEdit[]
  modifiedText: string
  llmConfig: LlmConfig
  t: (key: string) => string
  isCancelled?: () => boolean
}): Promise<FindingAcceptOutcome> {
  const { projectPath, sessionId, targetPath, edits, modifiedText, llmConfig, t, isCancelled } = params
  if (!isAllowedFindingTargetPath(projectPath, targetPath)) {
    return { ok: false, errorMsg: t("review.rewriteReadTargetFailed") }
  }
  const finalEdits = edits.map((edit, index) =>
    index === 0 ? { ...edit, replacementText: modifiedText } : edit,
  )
  const latestContent = await readFile(targetPath).catch((error: unknown) => {
    logger.warn("[finding-rewrite] readFile target failed", toErrorMessage(error))
    return null
  })
  if (isCancelled?.()) return { ok: false, cancelled: true }
  if (latestContent === null) {
    return { ok: false, errorMsg: t("review.rewriteReadTargetFailed") }
  }
  const rewritten = applyReviewRewriteEditsToMarkdown(latestContent, finalEdits)
  if (!rewritten.ok) {
    return {
      ok: false,
      gateErrors: [
        {
          severity: "error",
          type: "rewrite-apply",
          message: t("review.rewriteApplyFailed"),
          evidence: "",
          relatedMemory: "",
          suggestion: "",
          detail: `anchors: ${rewritten.failed.length} failed`,
        } as NovelReviewResult,
      ],
    }
  }

  const chapterNumber = extractChapterNumber(getFileName(targetPath)) ?? undefined
  const results = await reviewChapter(projectPath, rewritten.markdown, chapterNumber, { llmConfig }, undefined)
  if (isCancelled?.()) return { ok: false, cancelled: true }
  const blocking = results.filter((r) => r.severity === "error")
  if (blocking.length > 0) {
    return { ok: false, gateErrors: blocking }
  }

  const writeOutcome = await withProjectLock(projectPath, async () => {
    if (isCancelled?.()) return { ok: false as const, reason: "cancelled" as const }
    const diskBeforeWrite = await readFile(targetPath).catch((error: unknown) => {
      logger.warn("[finding-rewrite] re-read target before write failed", toErrorMessage(error))
      return null
    })
    if (isCancelled?.()) return { ok: false as const, reason: "cancelled" as const }
    if (diskBeforeWrite === null) return { ok: false as const, reason: "read_failed" as const }
    if (diskBeforeWrite !== latestContent) return { ok: false as const, reason: "conflict" as const }
    await writeFileAtomic(targetPath, rewritten.markdown)
    return { ok: true as const }
  }).catch((writeError: unknown) => {
    const message = toErrorMessage(writeError)
    logger.warn("[finding-rewrite] writeFileAtomic failed", message)
    return { ok: false as const, reason: "write_error" as const, message }
  })

  if (!writeOutcome.ok) {
    if (writeOutcome.reason === "cancelled") return { ok: false, cancelled: true }
    const errorMsg =
      writeOutcome.reason === "conflict"
        ? t("review.rewriteApplyFailed")
        : writeOutcome.reason === "read_failed"
          ? t("review.rewriteReadTargetFailed")
          : writeOutcome.message
    return { ok: false, errorMsg }
  }

  await syncFindingRewriteSideEffects(projectPath, targetPath, rewritten.markdown)
  await acceptFindingRewriteDraft(projectPath, sessionId)
  return { ok: true }
}

function startFindingRewriteGeneration(params: {
  projectPath: string
  finding: NovelReviewActionItem
  providedContent: string
  llmConfig: LlmConfig
  targetOriginalText?: string
  t: (key: string) => string
}): Promise<ReviewRewriteEdit[]> {
  const { projectPath, finding, providedContent, llmConfig, targetOriginalText, t } = params
  const runWithContent = (content: string): Promise<ReviewRewriteEdit[]> => {
    const issue: ReviewRewriteIssue = {
      message: finding.message,
      suggestion: finding.suggestion,
      evidence: finding.evidence,
      secondaryEvidence: finding.secondaryEvidence,
      chapterContent: content,
    }
    return generateReviewRewriteEdits(issue, content, llmConfig, { targetOriginalText })
  }
  if (providedContent.length > 0) {
    return runWithContent(providedContent)
  }
  if (!isAllowedFindingTargetPath(projectPath, finding.targetPath)) {
    return Promise.reject(new Error(t("review.rewriteReadTargetFailed")))
  }
  return readFile(finding.targetPath).then(
    (disk) => runWithContent(disk),
    (error: unknown) => {
      logger.warn("[finding-rewrite] readFile source for generation failed", toErrorMessage(error))
      throw new Error(t("review.rewriteReadTargetFailed"))
    },
  )
}

function persistGeneratedRewriteDraft(params: {
  projectPath: string
  sessionId: string
  finding: NovelReviewActionItem
  firstEdit: ReviewRewriteEdit
  isCancelled: () => boolean
  onError: (message: string) => void
}): Promise<boolean> {
  const { projectPath, sessionId, finding, firstEdit, isCancelled, onError } = params
  return writeFindingRewriteDraft(projectPath, sessionId, {
    chapterId: finding.targetPath,
    originalText: firstEdit.originalText,
    replacementText: firstEdit.replacementText,
    findingId: finding.id,
  })
    .then(() => true)
    .catch((error: unknown) => {
      const message = toErrorMessage(error)
      logger.warn("[finding-rewrite] writeFindingRewriteDraft failed", message)
      if (!isCancelled()) onError(message)
      return false
    })
}

export type FindingCompareMode = "prose" | "monaco"

export interface UseFindingRewriteControllerParams {
  open: boolean
  finding: NovelReviewActionItem
  chapterContent: string
  llmConfig: LlmConfig
  targetOriginalText?: string
  projectPath: string
  sessionId: string
  onAccept: () => void
  onReject: () => void
}

export function useFindingRewriteController({
  open,
  finding,
  chapterContent,
  llmConfig,
  targetOriginalText,
  projectPath,
  sessionId,
  onAccept,
  onReject,
}: UseFindingRewriteControllerParams) {
  const { t } = useTranslation()
  const [edits, setEdits] = useState<ReviewRewriteEdit[]>([])
  const [loading, setLoading] = useState(false)
  const [modifiedText, setModifiedText] = useState("")
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [gateChecking, setGateChecking] = useState(false)
  const [gateErrors, setGateErrors] = useState<NovelReviewResult[] | null>(null)
  const [compareMode, setCompareMode] = useState<FindingCompareMode>("prose")

  const latestRef = useRef({ finding, chapterContent, llmConfig, targetOriginalText, t })
  latestRef.current = { finding, chapterContent, llmConfig, targetOriginalText, t }
  const acceptInFlightRef = useRef(false)
  const mountedRef = useRef(true)
  const sessionTokenRef = useRef(0)
  const draftWritePromiseRef = useRef<Promise<boolean> | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      sessionTokenRef.current += 1
    }
  }, [])

  useEffect(() => {
    sessionTokenRef.current += 1
    draftWritePromiseRef.current = null
    setEdits([])
    setModifiedText("")
    if (!open) return
    let cancelled = false
    setLoading(true)
    setErrorMsg(null)
    setGateErrors(null)
    setCompareMode("prose")

    const snap = latestRef.current
    startFindingRewriteGeneration({
      projectPath,
      finding: snap.finding,
      providedContent: snap.chapterContent,
      llmConfig: snap.llmConfig,
      targetOriginalText: snap.targetOriginalText,
      t: snap.t,
    })
      .then((eds) => {
        if (cancelled) return
        setEdits(eds)
        setModifiedText(eds[0]?.replacementText ?? "")
        if (eds.length === 0) {
          setErrorMsg(latestRef.current.t("review.rewriteAnchorNotFound"))
          return
        }
        draftWritePromiseRef.current = persistGeneratedRewriteDraft({
          projectPath,
          sessionId,
          finding: snap.finding,
          firstEdit: eds[0],
          isCancelled: () => cancelled,
          onError: setErrorMsg,
        })
      })
      .catch((error: unknown) => {
        logger.warn("[finding-rewrite] generateReviewRewriteEdits failed", toErrorMessage(error))
        if (!cancelled) setErrorMsg(toErrorMessage(error))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
      sessionTokenRef.current += 1
    }
  }, [open, finding.id, finding.targetPath, targetOriginalText, projectPath, sessionId])

  const handleAccept = async () => {
    if (acceptInFlightRef.current) return
    const token = sessionTokenRef.current
    const isCancelled = () => !mountedRef.current || sessionTokenRef.current !== token
    acceptInFlightRef.current = true
    setGateChecking(true)
    setGateErrors(null)
    try {
      if (draftWritePromiseRef.current && (!(await draftWritePromiseRef.current) || isCancelled())) {
        return
      }
      const outcome = await executeFindingRewriteAccept({
        projectPath,
        sessionId,
        targetPath: latestRef.current.finding.targetPath,
        edits,
        modifiedText,
        llmConfig: latestRef.current.llmConfig,
        t,
        isCancelled,
      })
      if (isCancelled() || (!outcome.ok && outcome.cancelled)) return
      if (!outcome.ok) {
        if (outcome.gateErrors) setGateErrors(outcome.gateErrors)
        if (outcome.errorMsg) setErrorMsg(outcome.errorMsg)
        return
      }
      onAccept()
    } catch (error: unknown) {
      if (!isCancelled()) setErrorMsg(toErrorMessage(error))
    } finally {
      acceptInFlightRef.current = false
      if (mountedRef.current) setGateChecking(false)
    }
  }

  const handleReject = async () => {
    sessionTokenRef.current += 1
    try {
      await rejectFindingRewriteDraft(projectPath, sessionId)
      onReject()
    } catch (error: unknown) {
      logger.warn("[finding-rewrite] rejectFindingRewriteDraft failed", toErrorMessage(error))
      if (mountedRef.current) setErrorMsg(toErrorMessage(error))
    }
  }

  return {
    edits, loading, modifiedText, setModifiedText, errorMsg,
    gateChecking, gateErrors, compareMode, setCompareMode, handleAccept, handleReject,
  }
}
