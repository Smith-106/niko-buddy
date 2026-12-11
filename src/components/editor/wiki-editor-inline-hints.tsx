// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { memo, useDeferredValue, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { BookmarkPlus, ChevronDown, ChevronUp, MapPin, ScanText, Trash2, X } from "lucide-react"
import {
  analyzeInlineWritingHints,
  formatHintAsDraftNote,
  groupDiagnosticsByLine,
  type InlineHintDiagnostic,
  type InlineHintKind,
} from "./wiki-editor-gutter-helpers"

export interface InlineSuggestionNote {
  id: string
  diagnosticId: string
  line: number
  kind: InlineHintKind
  excerpt: string
  noteText: string
}

export interface WikiEditorInlineHintsProps {
  text: string
  /** 当前文档/章节标识（项目路径+文件路径）；切换时防御性重置忽略项、笔记与弹窗状态。 */
  filePath?: string | null
  defaultEnabled?: boolean
  onLocateHint?: (hint: InlineHintDiagnostic) => void
  /** Draft-first：仅回调/存储建议笔记，严禁修改编辑框正文或触发 onSave。 */
  onAdoptHintNote?: (note: InlineSuggestionNote) => void
  showWavyGutter?: boolean
}

function InlineHintsPopover({
  hints,
  notes,
  onLocate,
  onAdopt,
  onDismiss,
  onRemoveNote,
  onClose,
}: {
  hints: InlineHintDiagnostic[]
  notes: InlineSuggestionNote[]
  onLocate: (hint: InlineHintDiagnostic) => void
  onAdopt: (hint: InlineHintDiagnostic) => void
  onDismiss: (id: string) => void
  onRemoveNote: (id: string) => void
  onClose: () => void
}) {
  const { t } = useTranslation()

  return (
    <div
      data-testid="inline-hints-popover"
      role="region"
      aria-label={t("editor.inlineHints.popoverTitle", { defaultValue: "Tidy Scan 本地内联审校（零 LLM）" })}
      className="mt-1.5 rounded-lg border border-border/80 bg-background/95 p-3 text-xs elevation-2 backdrop-blur"
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="font-medium text-foreground">
            {t("editor.inlineHints.popoverTitle", { defaultValue: "Tidy Scan 本地内联审校（零 LLM）" })}
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t("editor.inlineHints.popoverSubtitle", {
              defaultValue: "点击条目可高亮定位段落；采纳仅存入建议笔记，绝不自动改写正文。",
            })}
          </p>
        </div>
        <button
          type="button"
          data-testid="inline-hints-popover-close"
          onClick={onClose}
          aria-label={t("editor.inlineHints.closePopover", { defaultValue: "收起审校列表" })}
          className="inline-flex min-h-6 min-w-6 items-center justify-center rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {hints.length === 0 ? (
        <div data-testid="inline-hints-empty" className="mt-2 rounded border border-dashed px-2.5 py-2 text-muted-foreground">
          {t("editor.inlineHints.emptyHint", { defaultValue: "当前段落未检测到明显抽象告知词或口吻违和信号。" })}
        </div>
      ) : (
        <ul className="mt-2 max-h-56 space-y-2 overflow-auto">
          {hints.map((hint) => (
            <li key={hint.id} data-testid={`inline-hint-item-${hint.id}`} className="rounded-md border border-border/70 bg-muted/20 p-2">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <div className="flex items-center gap-1.5">
                  <span
                    className={
                      hint.kind === "show-tell"
                        ? "rounded bg-warning/15 px-1.5 py-0.5 text-xs font-medium text-warning-foreground"
                        : "rounded bg-info/15 px-1.5 py-0.5 text-xs font-medium text-info-foreground"
                    }
                  >
                    {hint.kind === "show-tell"
                      ? t("editor.inlineHints.kindShowTell", { defaultValue: "Show / Tell" })
                      : t("editor.inlineHints.kindVoice", { defaultValue: "角色口吻" })}
                  </span>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {t("editor.inlineHints.lineLabel", { line: hint.line, defaultValue: `第 ${hint.line} 行` })}
                  </span>
                  <span
                    data-testid="inline-hint-wavy-excerpt"
                    className={`font-medium underline decoration-wavy underline-offset-4 ${
                      hint.kind === "show-tell" ? "decoration-warning/80" : "decoration-info/80"
                    }`}
                  >
                    {hint.excerpt}
                  </span>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    data-testid={`inline-hint-locate-${hint.id}`}
                    onClick={() => onLocate(hint)}
                    className="inline-flex min-h-6 items-center gap-1 rounded border border-border px-1.5 py-0.5 text-xs hover:bg-accent"
                  >
                    <MapPin className="h-3 w-3" />
                    {t("editor.inlineHints.locate", { defaultValue: "定位" })}
                  </button>
                  <button
                    type="button"
                    data-testid={`inline-hint-adopt-${hint.id}`}
                    onClick={() => onAdopt(hint)}
                    className="inline-flex min-h-6 items-center gap-1 rounded border border-primary/40 bg-primary/10 px-1.5 py-0.5 text-xs font-medium text-primary hover:bg-primary/20"
                  >
                    <BookmarkPlus className="h-3 w-3" />
                    {t("editor.inlineHints.adoptNote", { defaultValue: "采纳为建议笔记" })}
                  </button>
                  <button
                    type="button"
                    data-testid={`inline-hint-dismiss-${hint.id}`}
                    onClick={() => onDismiss(hint.id)}
                    className="inline-flex min-h-6 items-center rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    {t("editor.inlineHints.dismiss", { defaultValue: "忽略本条" })}
                  </button>
                </div>
              </div>
              <p className="mt-1 text-foreground/90">{hint.message}</p>
              <p className="mt-0.5 text-xs text-muted-foreground">{hint.suggestion}</p>
            </li>
          ))}
        </ul>
      )}

      {notes.length > 0 && (
        <div data-testid="inline-hint-notes-list" className="mt-2.5 border-t pt-2">
          <div className="mb-1.5 text-xs font-medium text-foreground">
            {t("editor.inlineHints.notesSectionTitle", { defaultValue: "已采纳建议笔记（Draft-first · 未改写正文）" })}
          </div>
          <ul className="space-y-1">
            {notes.map((note) => (
              <li key={note.id} className="flex items-center justify-between gap-2 rounded bg-muted/40 px-2 py-1 text-xs">
                <span className="min-w-0 truncate">{note.noteText}</span>
                <button
                  type="button"
                  data-testid={`inline-hint-note-remove-${note.id}`}
                  aria-label={t("editor.inlineHints.removeNote", { defaultValue: "移除笔记" })}
                  onClick={() => onRemoveNote(note.id)}
                  className="inline-flex min-h-6 min-w-6 shrink-0 items-center justify-center rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

function InlineHintGutterStrip({
  hintsByLine,
  onSelectLineHint,
}: {
  hintsByLine: Map<number, InlineHintDiagnostic[]>
  onSelectLineHint: (hint: InlineHintDiagnostic) => void
}) {
  return (
    <div
      data-testid="inline-hint-gutter"
      className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs"
    >
      {[...hintsByLine.entries()].map(([lineNumber, lineHints]) => {
        const first = lineHints[0]!
        return (
          <button
            key={lineNumber}
            type="button"
            data-testid={`inline-hint-gutter-line-${lineNumber}`}
            data-hint-kind={first.kind}
            onClick={() => onSelectLineHint(first)}
            className={`inline-flex min-h-6 items-center gap-1 rounded border px-1.5 py-0.5 tabular-nums transition-colors hover:bg-accent ${
              first.kind === "show-tell"
                ? "border-warning/40 bg-warning/10 text-warning-foreground"
                : "border-info/40 bg-info/10 text-info-foreground"
            }`}
          >
            <span className="underline decoration-wavy underline-offset-2">L{lineNumber}</span>
            <span className="max-w-28 truncate">{first.excerpt}</span>
          </button>
        )
      })}
    </div>
  )
}

const INLINE_HINTS_DEBOUNCE_MS = 250

function useInlineHintsDocumentState(
  text: string,
  filePath: string | null | undefined,
  defaultEnabled: boolean,
) {
  const [enabled, setEnabled] = useState(defaultEnabled)
  const [popoverOpen, setPopoverOpen] = useState(false)
  const [dismissedIds, setDismissedIds] = useState<Set<string>>(() => new Set())
  const [notes, setNotes] = useState<InlineSuggestionNote[]>([])
  const [debouncedText, setDebouncedText] = useState(text)
  const prevFilePathRef = useRef(filePath)

  // 防御性纵深：即使父组件未用 key 卸载重建，filePath 变化也立刻清空上一章的忽略项、笔记与弹窗态（DISC-012）
  useEffect(() => {
    if (prevFilePathRef.current === filePath) return
    prevFilePathRef.current = filePath
    setPopoverOpen(false)
    setDismissedIds(new Set())
    setNotes([])
    setDebouncedText(text)
  }, [filePath, text])

  useEffect(() => {
    if (!enabled) return
    if (text === debouncedText) return
    const timer = window.setTimeout(() => {
      setDebouncedText(text)
    }, INLINE_HINTS_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [enabled, text, debouncedText])

  return {
    enabled,
    setEnabled,
    popoverOpen,
    setPopoverOpen,
    dismissedIds,
    setDismissedIds,
    notes,
    setNotes,
    debouncedText,
  }
}

/**
 * 紧凑可交互的 Tidy Scan / 内联审校开关条 + 非阻断波浪线边栏标记与提示列表弹出层。
 */
export const WikiEditorInlineHints = memo(function WikiEditorInlineHints({
  text,
  filePath,
  defaultEnabled = true,
  onLocateHint,
  onAdoptHintNote,
  showWavyGutter = false,
}: WikiEditorInlineHintsProps) {
  const { t } = useTranslation()
  const {
    enabled,
    setEnabled,
    popoverOpen,
    setPopoverOpen,
    dismissedIds,
    setDismissedIds,
    notes,
    setNotes,
    debouncedText,
  } = useInlineHintsDocumentState(text, filePath, defaultEnabled)

  const deferredText = useDeferredValue(debouncedText)

  const allHints = useMemo(
    () => (enabled ? analyzeInlineWritingHints(deferredText) : []),
    [enabled, deferredText],
  )
  const visibleHints = useMemo(
    () => allHints.filter((hint) => !dismissedIds.has(hint.id)),
    [allHints, dismissedIds],
  )
  const hintsByLine = useMemo(() => groupDiagnosticsByLine(visibleHints), [visibleHints])

  const handleDismiss = (id: string) => {
    setDismissedIds((prev) => new Set(prev).add(id))
  }

  const handleAdopt = (hint: InlineHintDiagnostic) => {
    const note: InlineSuggestionNote = {
      id: `note-${hint.id}`,
      diagnosticId: hint.id,
      line: hint.line,
      kind: hint.kind,
      excerpt: hint.excerpt,
      noteText: formatHintAsDraftNote(hint),
    }
    setNotes((prev) => (prev.some((n) => n.diagnosticId === hint.id) ? prev : [...prev, note]))
    setDismissedIds((prev) => new Set(prev).add(hint.id))
    onAdoptHintNote?.(note)
  }

  const handleRemoveNote = (id: string) => {
    setNotes((prev) => prev.filter((n) => n.id !== id))
  }

  return (
    <div className="mb-2">
      <div data-testid="tidy-scan-bar" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          data-testid="tidy-scan-toggle"
          title={t("editor.inlineHints.toggleTooltip", {
            defaultValue: "开启或关闭本地确定性 Show/Tell 与口吻一致性提示（零 LLM 调用）",
          })}
          onClick={() => setEnabled((prev) => !prev)}
          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 transition-colors ${
            enabled
              ? "border-primary/40 bg-primary/10 font-medium text-foreground"
              : "border-border bg-background hover:bg-accent"
          }`}
        >
          <ScanText className="h-3.5 w-3.5" />
          <span>{t("editor.inlineHints.toggleLabel", { defaultValue: "内联审校" })}</span>
        </button>

        {enabled && (
          <button
            type="button"
            data-testid="tidy-scan-popover-trigger"
            aria-expanded={popoverOpen}
            onClick={() => setPopoverOpen((prev) => !prev)}
            className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 tabular-nums transition-colors hover:bg-accent ${
              visibleHints.length > 0
                ? "border-warning/40 bg-warning/10 text-warning-foreground"
                : "border-border/70 bg-background"
            }`}
          >
            <span className={visibleHints.length > 0 ? "underline decoration-wavy underline-offset-2" : ""}>
              {visibleHints.length > 0
                ? t("editor.inlineHints.statusCount", {
                    count: visibleHints.length,
                    defaultValue: `${visibleHints.length} 条提示`,
                  })
                : t("editor.inlineHints.statusClean", { defaultValue: "无待提醒项" })}
            </span>
            {popoverOpen ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
          </button>
        )}

        {notes.length > 0 && (
          <span
            data-testid="inline-hints-notes-badge"
            className="rounded-full border border-primary/30 bg-primary/5 px-2 py-0.5 text-xs tabular-nums text-primary"
          >
            {t("editor.inlineHints.notesCount", {
              count: notes.length,
              defaultValue: `${notes.length} 条建议笔记`,
            })}
          </span>
        )}
      </div>

      {showWavyGutter && enabled && visibleHints.length > 0 && (
        <InlineHintGutterStrip
          hintsByLine={hintsByLine}
          onSelectLineHint={(first) => {
            setPopoverOpen(true)
            onLocateHint?.(first)
          }}
        />
      )}

      {enabled && popoverOpen && (
        <InlineHintsPopover
          hints={visibleHints}
          notes={notes}
          onLocate={(hint) => onLocateHint?.(hint)}
          onAdopt={handleAdopt}
          onDismiss={handleDismiss}
          onRemoveNote={handleRemoveNote}
          onClose={() => setPopoverOpen(false)}
        />
      )}
    </div>
  )
})
