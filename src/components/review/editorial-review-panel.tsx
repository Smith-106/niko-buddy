// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * EditorialReviewPanel — 人类主编沉浸式终审工作台组件（Issue #119）。
 *
 * 能力闭环：
 * 1. 本地 Web Speech API TTS 变速听书（0.75x–2.0x）+ 零 LLM 声学可读性徽章；
 * 2. 可选修订版本行级差异对照（`previousContent` vs `content`）；
 * 3. 结构化划词批注录入与持久化（`.novel/editorial-annotations.json`）；
 * 4. 一键编译为带 `expectedSha256` 锚定的 `draft.patch` 施工单并预览 JSON。
 */

import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react"
import { useTranslation } from "react-i18next"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import {
  analyzeTtsReadability,
  compileEditorialPatchPlan,
  listEditorialAnnotations,
  resolveEditorialAnnotation,
  upsertEditorialAnnotation,
  type CompiledEditorialPatchPlan,
  type EditorialAnnotation,
  type EditorialAnnotationCategory,
  type EditorialAnnotationSeverity,
  type TtsReadabilityReport,
} from "@/lib/novel/review"
import { buildEditorialPatchPlanAcpPrefillPrompt } from "@/components/novel/antigravity-acp-handoff-helpers"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import { useWikiStore } from "@/stores/wiki-store"
import { toast } from "@/lib/toast"
import { logger, toErrorMessage } from "@/lib/utils"
import { useProjectPovCharacterRoster } from "./use-project-pov-character-roster"

const MobileReaderSimulator = lazy(() =>
  import("./mobile-reader-simulator").then((m) => ({ default: m.MobileReaderSimulator })),
)
const PovHeadHopBadge = lazy(() =>
  import("./pov-head-hop-badge").then((m) => ({ default: m.PovHeadHopBadge })),
)

export interface EditorialReviewPanelProps {
  projectPath: string
  chapterNumber: number
  chapterTitle?: string
  content: string
  previousContent?: string
  /** 当当前选中的 `content` 本身为较旧正式章、而对照文本为较新草稿时，传入 `candidateContent` 以保持 `content (-) → candidateContent (+)` 极性。 */
  candidateContent?: string
  /** 可选差异方向说明，用于在差异视图顶部明确标注 `-` 旧版与 `+` 新版来源。 */
  diffDirectionLabel?: string
  /** 可选项目角色名表（透传给 POV 头跳检测器；省略时在打开 POV 徽章时按需从项目状态加载）。 */
  knownCharacters?: readonly string[]
  /** 可选角色别名映射表（透传给 POV 头跳检测器）。 */
  characterAliases?: Readonly<Record<string, readonly string[]>>
  onPatchPlanCompiled?: (plan: unknown) => void
}

const TTS_RATES = [0.75, 1.0, 1.25, 1.5, 2.0] as const

const CATEGORIES: readonly EditorialAnnotationCategory[] = [
  "logic",
  "wording",
  "pacing",
  "tone",
  "continuity",
]

const SEVERITIES: readonly EditorialAnnotationSeverity[] = ["p0", "p1", "p2"]

type TtsStatus = "idle" | "playing" | "paused"

interface DiffLineItem {
  kind: "equal" | "added" | "removed"
  lineNumber: number
  text: string
}

function isWebSpeechSupported(): boolean {
  return (
    typeof window !== "undefined"
    && "speechSynthesis" in window
    && typeof window.speechSynthesis?.speak === "function"
    && typeof window.SpeechSynthesisUtterance === "function"
  )
}

function inferLineRange(content: string, quote: string): { lineStart: number; lineEnd: number } {
  const trimmed = quote.trim()
  if (!trimmed) return { lineStart: 1, lineEnd: 1 }
  const idx = content.indexOf(trimmed)
  if (idx < 0) return { lineStart: 1, lineEnd: 1 }
  const before = content.slice(0, idx)
  const lineStart = before.split("\n").length
  const spanLines = trimmed.split("\n").length
  return { lineStart, lineEnd: lineStart + spanLines - 1 }
}

function computeSimpleLineDiff(previousText: string, currentText: string): DiffLineItem[] {
  const prevLines = previousText.replace(/\r\n/g, "\n").split("\n")
  const currLines = currentText.replace(/\r\n/g, "\n").split("\n")
  const maxLen = Math.max(prevLines.length, currLines.length)
  const items: DiffLineItem[] = []

  for (let i = 0; i < maxLen; i += 1) {
    const prev = prevLines[i]
    const curr = currLines[i]
    if (prev === curr && curr !== undefined) {
      items.push({ kind: "equal", lineNumber: i + 1, text: curr })
      continue
    }
    if (prev !== undefined) {
      items.push({ kind: "removed", lineNumber: i + 1, text: prev })
    }
    if (curr !== undefined) {
      items.push({ kind: "added", lineNumber: i + 1, text: curr })
    }
  }
  return items
}

function splitTtsSentences(raw: string): string[] {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n")
  let body = normalized
  if (normalized.startsWith("---\n")) {
    const closeIdx = normalized.indexOf("\n---", 3)
    if (closeIdx >= 0) {
      const afterClose = normalized.indexOf("\n", closeIdx + 4)
      body = afterClose >= 0 ? normalized.slice(afterClose + 1) : ""
    }
  }
  const sentences: string[] = []
  for (const rawLine of body.split("\n")) {
    const line = rawLine.trim()
    if (!line) continue
    const parts = line.match(/[^。！？!?]+(?:[。！？!?]+[”’」』）)》】]*)?|[。！？!?]+[”’」』）)》】]*/g)
    if (!parts) continue
    for (const part of parts) {
      const trimmed = part.trim()
      if (trimmed) sentences.push(trimmed)
    }
  }
  return sentences
}

function TtsActiveSentenceBanner({
  sentence,
  index,
  total,
  onAnchorSentence,
}: {
  sentence: string
  index: number
  total: number
  onAnchorSentence?: (sentence: string) => void
}) {
  const { t } = useTranslation()
  return (
    <div
      className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded border border-primary/30 bg-primary/10 px-2.5 py-1.5 text-xs"
      data-testid="tts-active-sentence"
      data-tts-active="true"
      data-tts-sentence-index={index}
    >
      <span className="min-w-0 flex-1 font-medium text-foreground">
        <span className="mr-1.5 font-mono text-[0.6875rem] text-muted-foreground">
          [{index + 1}/{total}]
        </span>
        {sentence}
      </span>
      {onAnchorSentence && (
        <button
          type="button"
          className="shrink-0 rounded border border-primary/40 bg-background px-2 py-0.5 text-[0.6875rem] font-medium hover:bg-muted"
          onClick={() => onAnchorSentence(sentence)}
          data-testid="tts-anchor-annotate-btn"
        >
          {t("editorialReview.ttsAnchorAnnotateBtn")}
        </button>
      )}
    </div>
  )
}

function TtsPlaybackButtons({
  status,
  rate,
  hasSentences,
  onPlay,
  onPause,
  onStop,
  onRateChange,
}: {
  status: TtsStatus
  rate: number
  hasSentences: boolean
  onPlay: () => void
  onPause: () => void
  onStop: () => void
  onRateChange: (rate: number) => void
}) {
  const { t } = useTranslation()
  return (
    <>
      <button
        type="button"
        className="rounded border px-2.5 py-1 text-xs font-medium hover:bg-muted"
        onClick={onPlay}
        disabled={status === "playing" || !hasSentences}
        data-testid="tts-play-btn"
      >
        {status === "paused" ? t("editorialReview.ttsResume") : t("editorialReview.ttsPlay")}
      </button>
      <button
        type="button"
        className="rounded border px-2.5 py-1 text-xs font-medium hover:bg-muted"
        onClick={onPause}
        disabled={status !== "playing"}
        data-testid="tts-pause-btn"
      >
        {t("editorialReview.ttsPause")}
      </button>
      <button
        type="button"
        className="rounded border px-2.5 py-1 text-xs font-medium hover:bg-muted"
        onClick={onStop}
        disabled={status === "idle"}
        data-testid="tts-stop-btn"
      >
        {t("editorialReview.ttsStop")}
      </button>
      <label className="flex items-center gap-1 text-xs text-muted-foreground">
        <span>{t("editorialReview.ttsRateLabel")}</span>
        <select
          aria-label={t("editorialReview.ttsRateLabel")}
          className="rounded border bg-background px-1.5 py-1 text-xs text-foreground"
          value={rate}
          onChange={(e) => onRateChange(Number(e.target.value))}
          data-testid="tts-rate-select"
        >
          {TTS_RATES.map((r) => (
            <option key={r} value={r}>
              {r.toFixed(2).replace(/\.00$/, ".0")}x
            </option>
          ))}
        </select>
      </label>
    </>
  )
}

function TtsReadabilityIssuesList({ issues }: { issues: TtsReadabilityReport["issues"] }) {
  return (
    <ul className="mt-2 space-y-1 border-t pt-2 text-xs" data-testid="tts-readability-issues">
      {issues.map((issue, idx) => (
        <li key={`${issue.kind}-${issue.lineNumber}-${idx}`} className="rounded bg-muted/50 px-2 py-1">
          <span className="font-semibold uppercase">[{issue.severity}]</span> L{issue.lineNumber} · {issue.detail}
        </li>
      ))}
    </ul>
  )
}

function useTtsPlayback({
  projectPath,
  chapterNumber,
  content,
}: {
  projectPath: string
  chapterNumber: number
  content: string
}) {
  const supported = useMemo(() => isWebSpeechSupported(), [])
  const sentences = useMemo(() => splitTtsSentences(content), [content])
  const [status, setStatus] = useState<TtsStatus>("idle")
  const [rate, setRate] = useState<number>(1.0)
  const [activeSentenceIndex, setActiveSentenceIndex] = useState<number>(-1)
  const ttsSessionRef = useRef(0)
  const rateRef = useRef(rate)
  const speakSentenceAtRef = useRef<(index: number, sessionId: number) => void>(() => {})

  useEffect(() => {
    rateRef.current = rate
  }, [rate])

  const handleRateChange = useCallback((nextRate: number) => {
    rateRef.current = nextRate
    setRate(nextRate)
  }, [])

  const cancelPlayback = useCallback(() => {
    ttsSessionRef.current += 1
    if (isWebSpeechSupported()) {
      window.speechSynthesis.cancel()
    }
    setStatus("idle")
    setActiveSentenceIndex(-1)
  }, [])

  // 切书、切章、切换正文内容或组件卸载时立即取消朗读，防止串读上一章。
  useEffect(() => {
    cancelPlayback()
    return () => {
      ttsSessionRef.current += 1
      if (isWebSpeechSupported()) {
        window.speechSynthesis.cancel()
      }
    }
  }, [projectPath, chapterNumber, content, cancelPlayback])

  const speakSentenceAt = useCallback(
    (index: number, sessionId: number) => {
      if (!supported || index < 0 || index >= sentences.length) {
        if (ttsSessionRef.current === sessionId) {
          setStatus("idle")
          setActiveSentenceIndex(-1)
        }
        return
      }
      const utterance = new window.SpeechSynthesisUtterance(sentences[index]!)
      utterance.lang = "zh-CN"
      utterance.rate = rateRef.current
      utterance.onend = () => {
        if (ttsSessionRef.current !== sessionId) return
        if (index + 1 < sentences.length) speakSentenceAtRef.current(index + 1, sessionId)
        else {
          setStatus("idle")
          setActiveSentenceIndex(-1)
        }
      }
      utterance.onerror = () => {
        if (ttsSessionRef.current !== sessionId) return
        setStatus("idle")
        setActiveSentenceIndex(-1)
      }
      setActiveSentenceIndex(index)
      setStatus("playing")
      window.speechSynthesis.speak(utterance)
    },
    [sentences, supported],
  )

  useEffect(() => {
    speakSentenceAtRef.current = speakSentenceAt
  }, [speakSentenceAt])

  const handlePlay = useCallback(() => {
    if (!supported || sentences.length === 0) return
    const synth = window.speechSynthesis
    if (status === "paused" && typeof synth.resume === "function") {
      synth.resume()
      setStatus("playing")
      return
    }
    const sessionId = ++ttsSessionRef.current
    synth.cancel()
    speakSentenceAt(0, sessionId)
  }, [sentences.length, speakSentenceAt, status, supported])

  const handlePause = useCallback(() => {
    if (!supported || typeof window.speechSynthesis.pause !== "function") return
    window.speechSynthesis.pause()
    setStatus("paused")
  }, [supported])

  return {
    supported,
    sentences,
    status,
    rate,
    activeSentenceIndex,
    handlePlay,
    handlePause,
    cancelPlayback,
    handleRateChange,
  }
}

function TtsControlBar({
  projectPath,
  chapterNumber,
  content,
  readability,
  onAnchorSentence,
}: {
  projectPath: string
  chapterNumber: number
  content: string
  readability: TtsReadabilityReport
  onAnchorSentence?: (sentence: string) => void
}) {
  const { t } = useTranslation()
  const [showIssues, setShowIssues] = useState(false)
  const tts = useTtsPlayback({ projectPath, chapterNumber, content })
  const activeSentence = tts.activeSentenceIndex >= 0 ? tts.sentences[tts.activeSentenceIndex] : undefined

  return (
    <section
      className="rounded-lg border bg-card p-3"
      aria-label={t("editorialReview.ttsSectionLabel")}
      data-testid="editorial-tts-bar"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {tts.supported ? (
            <TtsPlaybackButtons
              status={tts.status}
              rate={tts.rate}
              hasSentences={tts.sentences.length > 0}
              onPlay={tts.handlePlay}
              onPause={tts.handlePause}
              onStop={tts.cancelPlayback}
              onRateChange={tts.handleRateChange}
            />
          ) : (
            <span
              className="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-xs text-amber-700 dark:text-amber-300"
              data-testid="tts-unsupported-badge"
            >
              {t("editorialReview.ttsUnsupported")}
            </span>
          )}
        </div>
        <button
          type="button"
          className="rounded-full border px-2.5 py-1 text-xs font-medium"
          onClick={() => setShowIssues((prev) => !prev)}
          data-testid="tts-readability-badge"
        >
          {t("editorialReview.ttsReadabilityBadge", {
            score: readability.score,
            count: readability.issues.length,
            seconds: readability.estimatedReadSeconds,
          })}
        </button>
      </div>
      {activeSentence && (
        <TtsActiveSentenceBanner
          sentence={activeSentence}
          index={tts.activeSentenceIndex}
          total={tts.sentences.length}
          onAnchorSentence={onAnchorSentence}
        />
      )}
      {showIssues && readability.issues.length > 0 && (
        <TtsReadabilityIssuesList issues={readability.issues} />
      )}
    </section>
  )
}

function RevisionDiffViewer({
  previousContent,
  content,
  directionLabel,
}: {
  previousContent: string
  content: string
  directionLabel?: string
}) {
  const { t } = useTranslation()
  const lines = useMemo(() => computeSimpleLineDiff(previousContent, content), [previousContent, content])

  return (
    <section
      className="max-h-60 overflow-auto rounded-lg border bg-muted/20 p-2 font-mono text-xs"
      aria-label={t("editorialReview.diffViewLabel")}
      data-testid="editorial-diff-viewer"
    >
      {directionLabel && (
        <div
          className="mb-1.5 border-b pb-1 font-sans text-[0.6875rem] text-muted-foreground"
          data-testid="editorial-diff-direction"
        >
          {directionLabel}
        </div>
      )}
      {lines.map((item, idx) => {
        const prefix = item.kind === "added" ? "+" : item.kind === "removed" ? "-" : " "
        const tone =
          item.kind === "added"
            ? "bg-emerald-500/15 text-emerald-800 dark:text-emerald-200"
            : item.kind === "removed"
              ? "bg-rose-500/15 text-rose-800 dark:text-rose-200"
              : "text-muted-foreground"
        return (
          <div
            key={`${item.kind}-${item.lineNumber}-${idx}`}
            data-diff-kind={item.kind}
            className={`whitespace-pre-wrap px-1.5 py-0.5 ${tone}`}
          >
            <span className="mr-2 select-none opacity-60">{prefix} L{item.lineNumber}</span>
            <span>{item.text}</span>
          </div>
        )
      })}
    </section>
  )
}

function AnnotationComposer({
  disabled,
  externalQuote,
  onSubmitAnnotation,
}: {
  disabled: boolean
  externalQuote?: { text: string; nonce: number } | null
  onSubmitAnnotation: (draft: {
    quote: string
    category: EditorialAnnotationCategory
    severity: EditorialAnnotationSeverity
    comment: string
    suggestedReplacement?: string
  }) => Promise<void>
}) {
  const { t } = useTranslation()
  const [quote, setQuote] = useState("")
  const [category, setCategory] = useState<EditorialAnnotationCategory>("logic")
  const [severity, setSeverity] = useState<EditorialAnnotationSeverity>("p1")
  const [comment, setComment] = useState("")
  const [replacement, setReplacement] = useState("")
  const commentInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (!externalQuote) return
    setQuote(externalQuote.text)
    commentInputRef.current?.focus()
  }, [externalQuote])

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (!quote.trim() || !comment.trim()) return
    await onSubmitAnnotation({
      quote,
      category,
      severity,
      comment: comment.trim(),
      ...(replacement.length > 0 ? { suggestedReplacement: replacement } : {}),
    })
    setQuote("")
    setComment("")
    setReplacement("")
  }

  return (
    <form className="space-y-2 rounded-lg border bg-card p-3" onSubmit={handleSubmit} data-testid="editorial-annotation-form">
      <div className="text-xs font-semibold text-foreground">
        {t("editorialReview.composerTitle")}
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="space-y-1 text-xs">
          <span className="text-muted-foreground">{t("editorialReview.quoteLabel")}</span>
          <input
            type="text"
            className="w-full rounded border bg-background px-2 py-1 text-xs"
            value={quote}
            onChange={(e) => setQuote(e.target.value)}
            placeholder={t("editorialReview.quotePlaceholder")}
            data-testid="annotation-quote-input"
            required
          />
        </label>
        <div className="grid grid-cols-2 gap-2">
          <label className="space-y-1 text-xs">
            <span className="text-muted-foreground">{t("editorialReview.categoryLabel")}</span>
            <select
              className="w-full rounded border bg-background px-2 py-1 text-xs"
              value={category}
              onChange={(e) => setCategory(e.target.value as EditorialAnnotationCategory)}
              data-testid="annotation-category-select"
            >
              {CATEGORIES.map((value) => (
                <option key={value} value={value}>
                  {t(`editorialReview.category.${value}`)}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1 text-xs">
            <span className="text-muted-foreground">{t("editorialReview.severityLabel")}</span>
            <select
              className="w-full rounded border bg-background px-2 py-1 text-xs"
              value={severity}
              onChange={(e) => setSeverity(e.target.value as EditorialAnnotationSeverity)}
              data-testid="annotation-severity-select"
            >
              {SEVERITIES.map((value) => (
                <option key={value} value={value}>
                  {t(`editorialReview.severity.${value}`)}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      <label className="block space-y-1 text-xs">
        <span className="text-muted-foreground">{t("editorialReview.commentLabel")}</span>
        <input
          ref={commentInputRef}
          type="text"
          className="w-full rounded border bg-background px-2 py-1 text-xs"
          value={comment}
          onChange={(e) => setComment(e.target.value)}
          placeholder={t("editorialReview.commentPlaceholder")}
          data-testid="annotation-comment-input"
          required
        />
      </label>

      <label className="block space-y-1 text-xs">
        <span className="text-muted-foreground">
          {t("editorialReview.replacementLabel")}
        </span>
        <input
          type="text"
          className="w-full rounded border bg-background px-2 py-1 text-xs"
          value={replacement}
          onChange={(e) => setReplacement(e.target.value)}
          placeholder={t("editorialReview.replacementPlaceholder")}
          data-testid="annotation-replacement-input"
        />
      </label>

      <div className="flex justify-end">
        <button
          type="submit"
          disabled={disabled || !quote.trim() || !comment.trim()}
          className="rounded bg-primary px-3 py-1 text-xs font-medium text-primary-foreground disabled:opacity-50"
          data-testid="annotation-submit-btn"
        >
          {t("editorialReview.addAnnotationBtn")}
        </button>
      </div>
    </form>
  )
}

function PatchPlanPreviewCard({ plan, chapterTitle }: { plan: CompiledEditorialPatchPlan; chapterTitle?: string }) {
  const { t, i18n } = useTranslation()
  const [copied, setCopied] = useState(false)
  const [copyError, setCopyError] = useState<string | null>(null)

  const handleDispatchToAcp = useCallback(() => {
    const prompt = buildEditorialPatchPlanAcpPrefillPrompt({ chapterNumber: plan.chapterNumber, chapterTitle, plan, lang: i18n?.language ?? "zh" })
    const acp = useAntigravityAcpStore.getState()
    acp.requestSlotHandoff("writer")
    acp.setComposerText(prompt)
    useWikiStore.getState().setActiveView?.("antigravityAcp")
  }, [chapterTitle, i18n?.language, plan])

  useEffect(() => {
    setCopied(false)
    setCopyError(null)
  }, [plan])

  const handleCopyJson = useCallback(async () => {
    const serialized = JSON.stringify(plan, null, 2)
    setCopyError(null)
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
      const msg = t("editorialReview.patchPlanCopyUnavailable")
      setCopied(false)
      setCopyError(msg)
      toast.error(msg)
      return
    }
    try {
      await navigator.clipboard.writeText(serialized)
      setCopied(true)
    } catch (err) {
      const reason = toErrorMessage(err)
      logger.warn("editorial-review-panel", "Failed to copy compiled patch plan JSON", {
        error: reason,
      })
      const msg = t("editorialReview.patchPlanCopyFailed", { message: reason })
      setCopied(false)
      setCopyError(msg)
      toast.error(msg)
    }
  }, [plan, t])

  return (
    <section className="space-y-2 rounded-lg border bg-card p-3" data-testid="editorial-patch-plan-preview">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="font-semibold">
          {t("editorialReview.patchPlanTitle")}
        </span>
        <div className="flex items-center gap-2">
          <span
            className="rounded border px-1.5 py-0.5 text-[0.6875rem]"
            data-testid="patch-plan-ready-badge"
          >
            {plan.readyForDraftPatch ? "readyForDraftPatch" : t("editorialReview.patchPlanManualReview")}
          </span>
          <button
            type="button"
            className="rounded border px-2 py-0.5 text-[0.6875rem] hover:bg-muted"
            onClick={handleDispatchToAcp}
            data-testid="patch-plan-dispatch-acp-btn"
          >
            {t("editorialReview.patchPlanDispatchAcpBtn")}
          </button>
          <button
            type="button"
            className="rounded border px-2 py-0.5 text-[0.6875rem] hover:bg-muted"
            onClick={() => void handleCopyJson()}
            data-testid="patch-plan-copy-btn"
          >
            {copied ? t("editorialReview.patchPlanCopied") : t("editorialReview.patchPlanCopyJson")}
          </button>
        </div>
      </div>
      {copyError && (
        <div
          role="alert"
          className="rounded border border-destructive/50 bg-destructive/10 px-2 py-1 text-xs text-destructive"
          data-testid="patch-plan-copy-error"
        >
          {copyError}
        </div>
      )}
      <div className="font-mono text-[0.6875rem] text-muted-foreground" data-testid="patch-plan-sha256">
        expectedSha256: {plan.expectedSha256}
      </div>
      <div className="flex flex-wrap gap-3 text-xs">
        <span data-testid="patch-plan-edits-count">
          {t("editorialReview.patchPlanEdits", { count: plan.edits.length })}
        </span>
        <span data-testid="patch-plan-guidance-count">
          {t("editorialReview.patchPlanGuidance", { count: plan.manualGuidance.length })}
        </span>
        <span data-testid="patch-plan-unmatched-count">
          {t("editorialReview.patchPlanUnmatched", { count: plan.unmatchedAnnotations.length })}
        </span>
      </div>
      <pre className="max-h-56 overflow-auto rounded bg-muted p-2 text-[0.6875rem]" data-testid="patch-plan-json">
        {JSON.stringify(plan, null, 2)}
      </pre>
    </section>
  )
}

function EditorialAnnotationListSection({
  annotations,
  loading,
  busy,
  onToggleResolve,
}: {
  annotations: EditorialAnnotation[]
  loading: boolean
  busy: boolean
  onToggleResolve: (ann: EditorialAnnotation) => void
}) {
  const { t } = useTranslation()
  return (
    <section className="space-y-2 rounded-lg border bg-card p-3" data-testid="editorial-annotation-list">
      <div className="flex items-center justify-between text-xs">
        <span className="font-semibold">
          {t("editorialReview.listTitle", { count: annotations.length })}
        </span>
        {loading && <span className="text-muted-foreground">{t("editorialReview.loading")}</span>}
      </div>
      {annotations.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="editorial-annotation-empty">
          {t("editorialReview.emptyList")}
        </p>
      ) : (
        <ul className="space-y-2">
          {annotations.map((ann) => (
            <li
              key={ann.id}
              className="flex flex-wrap items-start justify-between gap-2 rounded border p-2 text-xs"
              data-testid={`editorial-annotation-item-${ann.id}`}
            >
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="rounded bg-muted px-1.5 py-0.5 font-mono uppercase">{ann.severity}</span>
                  <span className="rounded bg-muted px-1.5 py-0.5">
                    {t(`editorialReview.category.${ann.category}`)}
                  </span>
                  <span className="text-muted-foreground">L{ann.lineStart}–L{ann.lineEnd}</span>
                  <span className="rounded border px-1.5 py-0.5">
                    {t(`editorialReview.status.${ann.status}`)}
                  </span>
                </div>
                <div className="font-mono text-muted-foreground">&ldquo;{ann.quote}&rdquo;</div>
                <div>{ann.comment}</div>
                {ann.suggestedReplacement !== undefined && (
                  <div className="text-emerald-700 dark:text-emerald-300">
                    → {ann.suggestedReplacement}
                  </div>
                )}
              </div>
              <button
                type="button"
                className="rounded border px-2 py-1 text-xs hover:bg-muted"
                disabled={busy}
                onClick={() => onToggleResolve(ann)}
                data-testid={`annotation-toggle-${ann.id}`}
              >
                {ann.status === "resolved"
                  ? t("editorialReview.reopenBtn")
                  : t("editorialReview.resolveBtn")}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function EditorialReviewHeader({
  chapterNumber,
  chapterTitle,
  hasPrevious,
  showDiff,
  showMobilePreview,
  showPovHeadHop,
  busy,
  onToggleDiff,
  onToggleMobilePreview,
  onTogglePovHeadHop,
  onCompile,
}: {
  chapterNumber: number
  chapterTitle?: string
  hasPrevious: boolean
  showDiff: boolean
  showMobilePreview: boolean
  showPovHeadHop: boolean
  busy: boolean
  onToggleDiff: () => void
  onToggleMobilePreview: () => void
  onTogglePovHeadHop: () => void
  onCompile: () => void
}) {
  const { t } = useTranslation()
  return (
    <header className="flex flex-wrap items-center justify-between gap-2">
      <div>
        <h3 className="text-sm font-semibold text-foreground">
          {t("editorialReview.title", { chapter: chapterNumber })}
          {chapterTitle ? ` · ${chapterTitle}` : ""}
        </h3>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="rounded border px-2.5 py-1 text-xs font-medium hover:bg-muted aria-[pressed=true]:border-primary/50 aria-[pressed=true]:bg-accent"
          aria-pressed={showMobilePreview}
          onClick={onToggleMobilePreview}
          data-testid="editorial-mobile-simulator-toggle"
        >
          {t("editorialReview.mobilePreviewToggle")}
        </button>
        <button
          type="button"
          className="rounded border px-2.5 py-1 text-xs font-medium hover:bg-muted aria-[expanded=true]:border-primary/50 aria-[expanded=true]:bg-accent"
          aria-expanded={showPovHeadHop}
          onClick={onTogglePovHeadHop}
          data-testid="editorial-pov-head-hop-toggle"
        >
          {t("editorialReview.povHeadHopToggle")}
        </button>
        {hasPrevious && (
          <button
            type="button"
            className="rounded border px-2.5 py-1 text-xs font-medium hover:bg-muted"
            onClick={onToggleDiff}
            data-testid="editorial-diff-toggle"
          >
            {showDiff
              ? t("editorialReview.hideDiff")
              : t("editorialReview.showDiff")}
          </button>
        )}
        <button
          type="button"
          className="rounded bg-primary px-3 py-1 text-xs font-medium text-primary-foreground disabled:opacity-50"
          onClick={onCompile}
          disabled={busy}
          data-testid="compile-patch-plan-btn"
        >
          {t("editorialReview.compilePatchPlanBtn")}
        </button>
      </div>
    </header>
  )
}

function useEditorialReviewState({
  projectPath,
  chapterNumber,
  content,
  onPatchPlanCompiled,
}: Pick<EditorialReviewPanelProps, "projectPath" | "chapterNumber" | "content" | "onPatchPlanCompiled">) {
  const [annotations, setAnnotations] = useState<EditorialAnnotation[]>([])
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [showDiff, setShowDiff] = useState(false)
  const [compiledPlan, setCompiledPlan] = useState<CompiledEditorialPatchPlan | null>(null)
  const [anchorQuote, setAnchorQuote] = useState<{ text: string; nonce: number } | null>(null)
  const requestSeqRef = useRef(0)
  const compileSeqRef = useRef(0)
  const isMountedRef = useRef(true)
  const prevTargetKeyRef = useRef(`${projectPath}\0${chapterNumber}`)

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      requestSeqRef.current += 1
      compileSeqRef.current += 1
    }
  }, [])

  const refreshAnnotations = useCallback(async () => {
    const seq = ++requestSeqRef.current
    setLoading(true)
    setErrorMsg(null)
    try {
      const next = await listEditorialAnnotations(projectPath, { chapterNumber })
      if (!isMountedRef.current || requestSeqRef.current !== seq) return
      setAnnotations(next)
    } catch (err) {
      if (!isMountedRef.current || requestSeqRef.current !== seq) return
      setErrorMsg(toErrorMessage(err))
    } finally {
      if (isMountedRef.current && requestSeqRef.current === seq) setLoading(false)
    }
  }, [projectPath, chapterNumber])

  // 切书或切章时立刻清理旧章编译结果、错误态与差异视图，防止旧章 SHA-256 残留；
  // 首次挂载不重复重置初始态，避免冲掉用户在首帧被动 effect 刷新前的交互操作。
  useEffect(() => {
    const targetKey = `${projectPath}\0${chapterNumber}`
    if (prevTargetKeyRef.current !== targetKey) {
      prevTargetKeyRef.current = targetKey
      compileSeqRef.current += 1
      setCompiledPlan(null)
      setErrorMsg(null)
      setShowDiff(false)
      setAnnotations([])
      setAnchorQuote(null)
    }
    void refreshAnnotations()
  }, [projectPath, chapterNumber, refreshAnnotations])

  const handleAddAnnotation = useCallback(
    async (draft: {
      quote: string
      category: EditorialAnnotationCategory
      severity: EditorialAnnotationSeverity
      comment: string
      suggestedReplacement?: string
    }) => {
      setBusy(true)
      setErrorMsg(null)
      try {
        const range = inferLineRange(content, draft.quote)
        await upsertEditorialAnnotation(projectPath, {
          chapterNumber,
          lineStart: range.lineStart,
          lineEnd: range.lineEnd,
          quote: draft.quote,
          category: draft.category,
          severity: draft.severity,
          comment: draft.comment,
          ...(draft.suggestedReplacement !== undefined ? { suggestedReplacement: draft.suggestedReplacement } : {}),
        })
        await refreshAnnotations()
      } catch (err) {
        if (isMountedRef.current) setErrorMsg(toErrorMessage(err))
      } finally {
        if (isMountedRef.current) setBusy(false)
      }
    },
    [chapterNumber, content, projectPath, refreshAnnotations],
  )

  const handleToggleResolve = useCallback(
    async (ann: EditorialAnnotation) => {
      setBusy(true)
      setErrorMsg(null)
      try {
        await resolveEditorialAnnotation(projectPath, ann.id, ann.status === "resolved" ? "open" : "resolved")
        await refreshAnnotations()
      } catch (err) {
        if (isMountedRef.current) setErrorMsg(toErrorMessage(err))
      } finally {
        if (isMountedRef.current) setBusy(false)
      }
    },
    [projectPath, refreshAnnotations],
  )

  const handleCompilePatchPlan = useCallback(async () => {
    const seq = ++compileSeqRef.current
    setBusy(true)
    setErrorMsg(null)
    try {
      const draftSha256 = (await computeCheckpointDigest(content)).toLowerCase()
      const plan = await compileEditorialPatchPlan(projectPath, {
        chapterNumber,
        draftContent: content,
        draftSha256,
        includeUnreplacedAsGuidance: true,
      })
      if (!isMountedRef.current || compileSeqRef.current !== seq) return
      setCompiledPlan(plan)
      onPatchPlanCompiled?.(plan)
    } catch (err) {
      if (isMountedRef.current && compileSeqRef.current === seq) setErrorMsg(toErrorMessage(err))
    } finally {
      if (isMountedRef.current && compileSeqRef.current === seq) setBusy(false)
    }
  }, [chapterNumber, content, onPatchPlanCompiled, projectPath])

  const handleAnchorSentence = useCallback((sentence: string) => {
    setAnchorQuote((prev) => ({ text: sentence, nonce: (prev?.nonce ?? 0) + 1 }))
  }, [])

  return {
    annotations,
    loading,
    busy,
    errorMsg,
    showDiff,
    setShowDiff,
    compiledPlan,
    anchorQuote,
    handleAddAnnotation,
    handleToggleResolve,
    handleCompilePatchPlan,
    handleAnchorSentence,
  }
}

export function EditorialReviewPanel({
  projectPath,
  chapterNumber,
  chapterTitle,
  content,
  previousContent,
  candidateContent,
  diffDirectionLabel,
  knownCharacters,
  characterAliases,
  onPatchPlanCompiled,
}: EditorialReviewPanelProps) {
  const { t } = useTranslation()
  const [showMobilePreview, setShowMobilePreview] = useState(false)
  const [showPovHeadHop, setShowPovHeadHop] = useState(false)
  const readability = useMemo(() => analyzeTtsReadability(content), [content])
  const state = useEditorialReviewState({ projectPath, chapterNumber, content, onPatchPlanCompiled })
  const povRoster = useProjectPovCharacterRoster({
    projectPath,
    enabled: showPovHeadHop,
    explicitCharacters: knownCharacters,
    explicitAliases: characterAliases,
  })
  const diffPair =
    previousContent !== undefined
      ? { oldContent: previousContent, newContent: content }
      : candidateContent !== undefined
        ? { oldContent: content, newContent: candidateContent }
        : null

  return (
    <div className="space-y-3" data-testid="editorial-review-panel">
      <EditorialReviewHeader
        chapterNumber={chapterNumber}
        chapterTitle={chapterTitle}
        hasPrevious={diffPair !== null}
        showDiff={state.showDiff}
        showMobilePreview={showMobilePreview}
        showPovHeadHop={showPovHeadHop}
        busy={state.busy}
        onToggleDiff={() => state.setShowDiff((prev) => !prev)}
        onToggleMobilePreview={() => setShowMobilePreview((prev) => !prev)}
        onTogglePovHeadHop={() => setShowPovHeadHop((prev) => !prev)}
        onCompile={() => void state.handleCompilePatchPlan()}
      />
      {state.errorMsg && (
        <div
          role="alert"
          className="rounded border border-destructive/50 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          data-testid="editorial-error-banner"
        >
          {state.errorMsg}
        </div>
      )}
      {showMobilePreview && (
        <Suspense fallback={<div className="rounded border p-3 text-xs text-muted-foreground">{t("common.loading")}</div>}>
          <MobileReaderSimulator
            key={`${projectPath}:${chapterNumber}`}
            content={content}
            chapterNumber={chapterNumber}
            chapterTitle={chapterTitle}
            onClose={() => setShowMobilePreview(false)}
          />
        </Suspense>
      )}
      {showPovHeadHop && (
        <Suspense fallback={<div className="rounded border p-3 text-xs text-muted-foreground">{t("common.loading")}</div>}>
          <PovHeadHopBadge
            key={`${projectPath}:${chapterNumber}`}
            content={content}
            chapterNumber={chapterNumber}
            chapterTitle={chapterTitle}
            knownCharacters={povRoster.knownCharacters}
            characterAliases={povRoster.characterAliases}
          />
        </Suspense>
      )}
      <TtsControlBar
        projectPath={projectPath}
        chapterNumber={chapterNumber}
        content={content}
        readability={readability}
        onAnchorSentence={state.handleAnchorSentence}
      />
      {state.showDiff && diffPair && (
        <RevisionDiffViewer
          previousContent={diffPair.oldContent}
          content={diffPair.newContent}
          directionLabel={diffDirectionLabel}
        />
      )}
      <AnnotationComposer
        disabled={state.busy}
        externalQuote={state.anchorQuote}
        onSubmitAnnotation={state.handleAddAnnotation}
      />
      <EditorialAnnotationListSection
        annotations={state.annotations}
        loading={state.loading}
        busy={state.busy}
        onToggleResolve={(ann) => void state.handleToggleResolve(ann)}
      />
      {state.compiledPlan && <PatchPlanPreviewCard plan={state.compiledPlan} chapterTitle={chapterTitle} />}
    </div>
  )
}
