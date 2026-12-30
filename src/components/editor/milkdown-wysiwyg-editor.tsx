// SPDX-License-Identifier: MIT
// Three-mode Milkdown Markdown editor (WYSIWYG / Source / Preview) with 24 pinyin slash commands.

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import { Bold, Eye, Heading2, Italic, List, Save, Search, Slash, Sparkles } from "lucide-react"
import { useTranslation } from "react-i18next"
import milkdownNordCss from "@milkdown/theme-nord/style.css?inline"
import { Button } from "@/components/ui/button"
import { isImeComposing } from "@/lib/keyboard-utils"
import { cn } from "@/lib/utils"
import i18n from "@/i18n"
import { useWikiStore } from "@/stores/wiki-store"
import { useEditorUnsavedSignal } from "@/components/layout/use-unsaved-close-guard"
import {
  applySlashCommand,
  computeSlashMenuState,
  createClosedSlashMenuState,
  filterSlashCommands,
  moveSlashMenuIndex,
  type ResolvedSlashCommand,
  type SlashCommandCategory,
  type SlashMenuState,
} from "@/lib/milkdown-slash-menu"
import {
  MilkdownProseMirrorSurface,
  type MilkdownFormatId,
  type MilkdownRichHandle,
} from "./milkdown-prosemirror-surface"
import { MilkdownSlashPopover } from "./milkdown-slash-popover"
import { MilkdownFindReplaceBar, useMilkdownFindReplace } from "./milkdown-find-replace-bar"
import {
  decodeWikilinksFromMilkdown,
  encodeWikilinksForMilkdown,
} from "./wikilink-markdown-codec"

export interface MilkdownWysiwygEditorProps {
  content: string
  onSave: (markdown: string) => void
  onExplicitSave?: (markdown: string) => void
  onChange?: (markdown: string) => void
  readOnly?: boolean
  placeholder?: string
  className?: string
  textareaTestId?: string
  defaultSurfaceMode?: "source" | "wysiwyg" | "preview"
}

const MILKDOWN_STYLE_ATTR = "data-qmai-milkdown-theme"

function ensureMilkdownNordLayerStyles(): void {
  if (typeof document === "undefined" || !milkdownNordCss) return
  if (document.head.querySelector(`style[${MILKDOWN_STYLE_ATTR}="nord"]`)) return
  const style = document.createElement("style")
  style.setAttribute(MILKDOWN_STYLE_ATTR, "nord")
  // Preserve layer(milkdown-theme) cascade ordering from src/index.css so semantic tokens win.
  style.textContent = `@layer milkdown-theme {\n${milkdownNordCss}\n}`
  document.head.appendChild(style)
}

const SAFE_INLINE_TOKEN_RE =
  /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|~~[^~]+~~|\[\[[^\]]+\]\]|\[[^\]]+\]\([^)]+\))/g

function renderSafeInlineLink(part: string, idx: number): ReactNode {
  const m = part.match(/^\[([^\]]+)\]\(([^)]+)\)$/)
  if (!m) return part
  const label = m[1]
  const href = m[2].trim()
  if (/^https?:\/\//i.test(href)) {
    return (
      <a
        key={idx}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="text-primary underline underline-offset-2 hover:opacity-80"
      >
        {label}
      </a>
    )
  }
  return label
}

function renderSafeInlineMarkdown(text: string): ReactNode {
  const parts = text.split(SAFE_INLINE_TOKEN_RE)
  if (parts.length === 1) return text
  return parts.map((part, idx) => {
    if (!part) return null
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      return (
        <code key={idx} className="rounded bg-muted px-1 py-0.5 font-mono text-[12px]">
          {part.slice(1, -1)}
        </code>
      )
    }
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return <strong key={idx}>{part.slice(2, -2)}</strong>
    }
    if (part.startsWith("*") && part.endsWith("*") && part.length > 2) {
      return <em key={idx}>{part.slice(1, -1)}</em>
    }
    if (part.startsWith("~~") && part.endsWith("~~") && part.length > 4) {
      return <del key={idx}>{part.slice(2, -2)}</del>
    }
    if (part.startsWith("[[") && part.endsWith("]]") && part.length > 4) {
      return (
        <span key={idx} className="rounded bg-primary/10 px-1 text-primary">
          {part.slice(2, -2)}
        </span>
      )
    }
    if (part.startsWith("[") && part.endsWith(")")) {
      return renderSafeInlineLink(part, idx)
    }
    return part
  })
}

function splitMarkdownTableRow(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim())
}

function isMarkdownTableSeparator(line: string): boolean {
  return /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?$/.test(line.trim())
}

function renderSingleMarkdownLine(line: string, key: string): ReactNode {
  const trimmed = line.trim()
  if (!trimmed) return <div key={key} className="h-2" />
  if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) return <hr key={key} className="my-2 border-border" />
  if (line.startsWith("#### ")) return <h4 key={key} className="text-sm font-semibold">{renderSafeInlineMarkdown(line.slice(5))}</h4>
  if (line.startsWith("### ")) return <h3 key={key} className="text-base font-semibold">{renderSafeInlineMarkdown(line.slice(4))}</h3>
  if (line.startsWith("## ")) return <h2 key={key} className="text-lg font-semibold">{renderSafeInlineMarkdown(line.slice(3))}</h2>
  if (line.startsWith("# ")) return <h1 key={key} className="text-xl font-bold">{renderSafeInlineMarkdown(line.slice(2))}</h1>
  const taskMatch = line.match(/^[-*]\s+\[([ xX])\]\s+(.*)$/)
  if (taskMatch) {
    const checked = taskMatch[1].toLowerCase() === "x"
    return (
      <div key={key} className="flex items-start gap-2 pl-2">
        <span aria-hidden="true">{checked ? "\u2611" : "\u2610"}</span>
        <span className={checked ? "line-through text-muted-foreground" : undefined}>{renderSafeInlineMarkdown(taskMatch[2])}</span>
      </div>
    )
  }
  const orderedMatch = line.match(/^(\d+\.)\s+(.*)$/)
  if (orderedMatch) {
    return (
      <div key={key} className="flex items-start gap-2 pl-2">
        <span aria-hidden="true" className="text-muted-foreground">{orderedMatch[1]}</span>
        <span>{renderSafeInlineMarkdown(orderedMatch[2])}</span>
      </div>
    )
  }
  if (line.startsWith("- ") || line.startsWith("* ")) {
    return (
      <div key={key} className="flex items-start gap-2 pl-2">
        <span aria-hidden="true">{"\u2022"}</span>
        <span>{renderSafeInlineMarkdown(line.slice(2))}</span>
      </div>
    )
  }
  if (line.startsWith("> ")) {
    return (
      <blockquote key={key} className="border-l-2 border-primary/40 pl-3 text-muted-foreground">
        {renderSafeInlineMarkdown(line.slice(2))}
      </blockquote>
    )
  }
  return <p key={key} className="whitespace-pre-wrap">{renderSafeInlineMarkdown(line)}</p>
}

function SafeMarkdownPreview({ markdown }: { markdown: string }) {
  useTranslation()
  const lines = markdown.replace(/\r\n/g, "\n").split("\n")
  const blocks: ReactNode[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    if (line.trim().startsWith("```")) {
      const lang = line.trim().slice(3).trim()
      const codeLines: string[] = []
      const startIdx = i
      i += 1
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i])
        i += 1
      }
      if (i < lines.length) i += 1
      blocks.push(
        <pre
          key={`code-${startIdx}`}
          data-lang={lang || undefined}
          className="overflow-x-auto rounded-md border border-border bg-muted/60 p-3 font-mono text-xs"
        >
          <code>{codeLines.join("\n")}</code>
        </pre>,
      )
      continue
    }

    if (line.includes("|") && i + 1 < lines.length && isMarkdownTableSeparator(lines[i + 1])) {
      const startIdx = i
      const headers = splitMarkdownTableRow(line)
      const rows: string[][] = []
      i += 2
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        rows.push(splitMarkdownTableRow(lines[i]))
        i += 1
      }
      blocks.push(
        <div key={`tbl-${startIdx}`} className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border bg-muted/40">
                {headers.map((h, ci) => (
                  <th key={ci} className="px-2 py-1.5 font-semibold">{renderSafeInlineMarkdown(h)}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border/60">
              {rows.map((row, ri) => (
                <tr key={ri}>
                  {headers.map((_, ci) => (
                    <td key={ci} className="px-2 py-1.5">{renderSafeInlineMarkdown(row[ci] ?? "")}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      )
      continue
    }

    blocks.push(renderSingleMarkdownLine(line, `line-${i}`))
    i += 1
  }

  return (
    <div
      data-testid="milkdown-preview-surface"
      className="editorial-prose editorial-prose-sm max-w-none space-y-2 p-4 text-sm leading-relaxed text-foreground"
    >
      {blocks}
    </div>
  )
}

type FormatToolbarAction = {
  readonly id: MilkdownFormatId
  readonly ariaLabelKey: string
  readonly fallback: string
  readonly prefix: string
  readonly suffix?: string
  readonly Icon: typeof Heading2
}

const FORMAT_TOOLBAR_ACTIONS: readonly FormatToolbarAction[] = [
  { id: "heading2", ariaLabelKey: "editor.wysiwyg.insertHeading2", fallback: "Heading 2", prefix: "## ", suffix: "", Icon: Heading2 },
  { id: "bold", ariaLabelKey: "editor.wysiwyg.bold", fallback: "Bold", prefix: "**", Icon: Bold },
  { id: "italic", ariaLabelKey: "editor.wysiwyg.italic", fallback: "Italic", prefix: "*", Icon: Italic },
  { id: "list", ariaLabelKey: "editor.wysiwyg.bulletList", fallback: "Bullet list", prefix: "- ", suffix: "", Icon: List },
]

type SurfaceMode = "source" | "wysiwyg" | "preview"

function MilkdownSlashPopoverSlot({
  slashState,
  onSelect,
  onHoverIndex,
  onCategoryChange,
  onDismiss,
}: {
  slashState: SlashMenuState
  onSelect: (cmd: ResolvedSlashCommand) => void
  onHoverIndex: (idx: number) => void
  onCategoryChange: (category: SlashCommandCategory | "all") => void
  onDismiss: () => void
}) {
  if (!slashState.open) return null
  return (
    <div className="px-4 pb-3">
      <MilkdownSlashPopover
        open={slashState.open}
        query={slashState.query}
        items={slashState.items}
        activeIndex={slashState.activeIndex}
        activeCategory={slashState.activeCategory}
        onSelect={onSelect}
        onHoverIndex={onHoverIndex}
        onCategoryChange={onCategoryChange}
        onDismiss={onDismiss}
      />
    </div>
  )
}

function MilkdownEditorToolbar({
  readOnly,
  previewMode,
  wysiwygMode,
  slashOpen,
  findOpen,
  dirty,
  onApplyWrap,
  onToggleSlash,
  onToggleFind,
  onToggleWysiwyg,
  onTogglePreview,
  onSave,
}: {
  readOnly: boolean
  previewMode: boolean
  wysiwygMode: boolean
  slashOpen: boolean
  findOpen: boolean
  dirty: boolean
  onApplyWrap: (id: MilkdownFormatId, prefix: string, suffix?: string) => void
  onToggleSlash: () => void
  onToggleFind: () => void
  onToggleWysiwyg: () => void
  onTogglePreview: () => void
  onSave: () => void
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/30 px-3 py-1.5">
      <div className="flex items-center gap-1">
        {FORMAT_TOOLBAR_ACTIONS.map(({ id, ariaLabelKey, fallback, prefix, suffix, Icon }) => (
          <Button
            aria-label={i18n.t(ariaLabelKey, { defaultValue: fallback })}
            disabled={readOnly || previewMode}
            key={id}
            onClick={() => onApplyWrap(id, prefix, suffix)}
            onMouseDown={(e) => {
              if (wysiwygMode) e.preventDefault()
            }}
            size="sm"
            type="button"
            variant="ghost"
          >
            <Icon aria-hidden="true" className="h-3.5 w-3.5" />
          </Button>
        ))}
        <Button
          aria-label={i18n.t("editor.wysiwyg.slashCommandMenu", { defaultValue: "Slash command menu" })}
          data-testid="milkdown-slash-trigger"
          disabled={readOnly || previewMode}
          onClick={onToggleSlash}
          size="sm"
          type="button"
          variant={slashOpen ? "secondary" : "ghost"}
        >
          <Slash aria-hidden="true" className="h-3.5 w-3.5" />
        </Button>
        <Button aria-label={i18n.t("editor.milkdownFindReplace.toggleButton", { defaultValue: "Find & Replace" })} data-testid="milkdown-find-trigger" onClick={onToggleFind} size="sm" type="button" variant={findOpen ? "secondary" : "ghost"}>
          <Search aria-hidden="true" className="h-3.5 w-3.5" />
        </Button>
      </div>

      <div className="flex items-center gap-1.5">
        <Button
          type="button"
          variant={wysiwygMode ? "secondary" : "ghost"}
          size="sm"
          aria-pressed={wysiwygMode}
          onClick={onToggleWysiwyg}
          data-testid="milkdown-toggle-wysiwyg"
        >
          <Sparkles className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
          {wysiwygMode
            ? i18n.t("editor.wysiwyg.sourceMode", { defaultValue: "Source" })
            : i18n.t("editor.wysiwyg.wysiwyg", { defaultValue: "WYSIWYG" })}
        </Button>
        <Button
          data-testid="milkdown-toggle-preview"
          size="sm"
          variant="ghost"
          type="button"
          aria-pressed={previewMode}
          onClick={onTogglePreview}
        >
          <Eye className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
          {previewMode
            ? i18n.t("editor.wysiwyg.backToEdit", { defaultValue: "Edit" })
            : i18n.t("editor.wysiwyg.readingPreview", { defaultValue: "Preview" })}
        </Button>
        {!readOnly && (
          <Button
            type="button"
            size="sm"
            variant={dirty ? "default" : "outline"}
            onClick={onSave}
            data-testid="milkdown-save-btn"
          >
            <Save className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            {dirty
              ? i18n.t("editor.wysiwyg.saveChanges", { defaultValue: "Save" })
              : i18n.t("editor.wysiwyg.synced", { defaultValue: "Synced" })}
          </Button>
        )}
      </div>
    </div>
  )
}

function MilkdownSourceEditorSurface({
  textareaRef,
  textareaTestId,
  draft,
  readOnly,
  placeholder,
  slashState,
  setSlashState,
  onTextChange,
  onCompositionStart,
  onCompositionEnd,
  onBlurFlush,
  onCommitSave,
  onSelectSlashCommand,
  onSlashCategoryChange,
}: {
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  textareaTestId: string
  draft: string
  readOnly: boolean
  placeholder: string
  slashState: SlashMenuState
  setSlashState: React.Dispatch<React.SetStateAction<SlashMenuState>>
  onTextChange: (next: string, cursorPos?: number) => void
  onCompositionStart: () => void
  onCompositionEnd: (next: string, cursorPos: number) => void
  onBlurFlush: () => void
  onCommitSave: () => void
  onSelectSlashCommand: (cmd: ResolvedSlashCommand) => void
  onSlashCategoryChange: (category: SlashCommandCategory | "all") => void
}) {
  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposing(e)) return
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault()
      e.stopPropagation()
      onCommitSave()
      return
    }
    if (!slashState.open) return
    if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault()
      const currentSlice = draft.slice(slashState.triggerStart, slashState.triggerEnd)
      setSlashState(createClosedSlashMenuState())
      if (slashState.query === "" && currentSlice === "/") {
        return
      }
      const insertPos = Math.max(0, Math.min(slashState.triggerEnd, draft.length))
      onTextChange(`${draft.slice(0, insertPos)}/${draft.slice(insertPos)}`)
      return
    }
    if (e.key === "ArrowDown") {
      e.preventDefault()
      setSlashState((prev) => ({ ...prev, activeIndex: moveSlashMenuIndex(prev.activeIndex, 1, prev.items.length) }))
    } else if (e.key === "ArrowUp") {
      e.preventDefault()
      setSlashState((prev) => ({ ...prev, activeIndex: moveSlashMenuIndex(prev.activeIndex, -1, prev.items.length) }))
    } else if (e.key === "Enter" && slashState.items[slashState.activeIndex]) {
      e.preventDefault()
      onSelectSlashCommand(slashState.items[slashState.activeIndex])
    } else if (e.key === "Escape") {
      e.preventDefault()
      setSlashState(createClosedSlashMenuState())
    }
  }

  return (
    <div className="relative flex flex-1 flex-col">
      <textarea
        ref={textareaRef}
        data-testid={textareaTestId}
        aria-label={i18n.t("editor.wysiwyg.markdownEditor", { defaultValue: "Markdown editor" })}
        value={draft}
        readOnly={readOnly}
        placeholder={placeholder}
        onChange={(e) => onTextChange(e.target.value, e.currentTarget.selectionStart ?? e.target.value.length)}
        onCompositionStart={onCompositionStart}
        onCompositionEnd={(e) => {
          const target = e.currentTarget
          const cursorPos = target.selectionStart ?? target.value.length
          onCompositionEnd(target.value, cursorPos)
          if (readOnly) return
          setSlashState((prev) => computeSlashMenuState(target.value, cursorPos, prev.activeCategory))
        }}
        onBlur={onBlurFlush}
        onKeyDown={handleKeyDown}
        className="min-h-[260px] w-full flex-1 resize-none bg-transparent p-4 font-mono text-sm leading-relaxed text-foreground outline-none"
      />
      <MilkdownSlashPopoverSlot
        slashState={slashState}
        onSelect={onSelectSlashCommand}
        onHoverIndex={(idx) => setSlashState((prev) => ({ ...prev, activeIndex: idx }))}
        onCategoryChange={onSlashCategoryChange}
        onDismiss={() => setSlashState(createClosedSlashMenuState())}
      />
    </div>
  )
}

function useTextareaSaveShortcut(
  textareaRef: React.RefObject<HTMLTextAreaElement | null>,
  commitSave: () => void,
) {
  useEffect(() => {
    const handleGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "s") return
      if (textareaRef.current && document.activeElement === textareaRef.current) {
        event.preventDefault()
        commitSave()
      }
    }
    window.addEventListener("keydown", handleGlobalKeyDown)
    return () => window.removeEventListener("keydown", handleGlobalKeyDown)
  }, [commitSave, textareaRef])
}

function useSourceAutoSaveSync(params: {
  draftRef: React.RefObject<string>
  composingRef: React.RefObject<boolean>
  readOnly: boolean
  onSaveRef: React.RefObject<(markdown: string) => void>
  setDirty: React.Dispatch<React.SetStateAction<boolean>>
}) {
  const { draftRef, composingRef, readOnly, onSaveRef, setDirty } = params
  const sourceDirtyRef = useRef(false)
  const sourceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const readOnlyRef = useRef(readOnly)
  readOnlyRef.current = readOnly

  const pauseSourceTimer = useCallback(() => {
    if (sourceTimerRef.current !== null) {
      clearTimeout(sourceTimerRef.current)
      sourceTimerRef.current = null
    }
  }, [])

  const clearSourcePending = useCallback(() => {
    pauseSourceTimer()
    sourceDirtyRef.current = false
  }, [pauseSourceTimer])

  const flushSourceDraft = useCallback(() => {
    pauseSourceTimer()
    if (!sourceDirtyRef.current || readOnlyRef.current || composingRef.current) return
    sourceDirtyRef.current = false
    onSaveRef.current(draftRef.current)
    setDirty(false)
  }, [composingRef, draftRef, onSaveRef, pauseSourceTimer, setDirty])

  const scheduleSourceAutoSave = useCallback(() => {
    if (readOnlyRef.current) return
    sourceDirtyRef.current = true
    pauseSourceTimer()
    if (composingRef.current) return
    sourceTimerRef.current = setTimeout(flushSourceDraft, 200)
  }, [composingRef, flushSourceDraft, pauseSourceTimer])

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") flushSourceDraft()
    }
    window.addEventListener("pagehide", flushSourceDraft, true)
    document.addEventListener("visibilitychange", onVisibilityChange, true)
    return () => {
      window.removeEventListener("pagehide", flushSourceDraft, true)
      document.removeEventListener("visibilitychange", onVisibilityChange, true)
      flushSourceDraft()
    }
  }, [flushSourceDraft])

  return { clearSourcePending, pauseSourceTimer, flushSourceDraft, scheduleSourceAutoSave }
}

function useSourceCompositionHandlers(params: {
  content: string
  wysiwygMode: boolean
  readOnly: boolean
  composingRef: React.MutableRefObject<boolean>
  draftRef: React.MutableRefObject<string>
  dirtyRef: React.MutableRefObject<boolean>
  setDraft: React.Dispatch<React.SetStateAction<string>>
  setDirty: React.Dispatch<React.SetStateAction<boolean>>
  markDirty: () => void
  markClean: () => void
  pauseSourceTimer: () => void
  clearSourcePending: () => void
  scheduleSourceAutoSave: () => void
}) {
  const {
    content, wysiwygMode, readOnly, composingRef, draftRef, dirtyRef,
    setDraft, setDirty, markDirty, markClean, pauseSourceTimer, clearSourcePending, scheduleSourceAutoSave,
  } = params
  const handleSourceCompositionStart = useCallback(() => {
    composingRef.current = true
    pauseSourceTimer()
  }, [composingRef, pauseSourceTimer])
  const handleSourceCompositionEnd = useCallback((next: string, _cursorPos: number) => {
    composingRef.current = false
    const nextDirty = next !== content
    setDraft(next); draftRef.current = next; dirtyRef.current = nextDirty; setDirty(nextDirty)
    if (nextDirty && !wysiwygMode && !readOnly) {
      markDirty()
      scheduleSourceAutoSave()
    } else if (!nextDirty) {
      markClean()
      clearSourcePending()
    }
  }, [clearSourcePending, composingRef, content, dirtyRef, draftRef, markClean, markDirty, readOnly, scheduleSourceAutoSave, setDirty, setDraft, wysiwygMode])
  return { handleSourceCompositionStart, handleSourceCompositionEnd }
}

function focusTextareaSelection(
  mountedRef: React.RefObject<boolean>,
  textareaRef: React.RefObject<HTMLTextAreaElement | null>,
  start: number,
  end: number,
) {
  requestAnimationFrame(() => {
    if (!mountedRef.current || !textareaRef.current) return
    textareaRef.current.focus()
    textareaRef.current.setSelectionRange(start, end)
  })
}

function isSlashQueryKeyInput(e: React.KeyboardEvent): boolean {
  if (e.ctrlKey || e.metaKey || e.altKey) return false
  const key = e.key
  if (!key || /\s/.test(key)) return false
  if (/^[A-Za-z][A-Za-z0-9]+$/.test(key)) return false
  const codePoints = Array.from(key)
  if (codePoints.length === 1) {
    const cp = codePoints[0].codePointAt(0) ?? 0
    return cp >= 0x20 && cp !== 0x7f
  }
  return codePoints.some((ch) => (ch.codePointAt(0) ?? 0) > 0x7f)
}

function createRichSlashKeyHandler(
  slashState: SlashMenuState,
  setSlashState: React.Dispatch<React.SetStateAction<SlashMenuState>>,
  onSelect: (cmd: ResolvedSlashCommand) => void,
  onInsertLiteralSlash: (query: string) => void,
): (e: React.KeyboardEvent<HTMLDivElement>) => boolean {
  return (e) => {
    if (!slashState.open || isImeComposing(e)) return false
    if (e.key === "ArrowDown") {
      e.preventDefault()
      setSlashState((prev) => ({ ...prev, activeIndex: moveSlashMenuIndex(prev.activeIndex, 1, prev.items.length) }))
      return true
    }
    if (e.key === "ArrowUp") {
      e.preventDefault()
      setSlashState((prev) => ({ ...prev, activeIndex: moveSlashMenuIndex(prev.activeIndex, -1, prev.items.length) }))
      return true
    }
    if (e.key === "Enter" && slashState.items[slashState.activeIndex]) {
      e.preventDefault()
      onSelect(slashState.items[slashState.activeIndex])
      return true
    }
    if (e.key === "Escape") {
      e.preventDefault()
      setSlashState(createClosedSlashMenuState())
      return true
    }
    if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault()
      onInsertLiteralSlash(slashState.query)
      return true
    }
    if (e.key === "Backspace") {
      e.preventDefault()
      setSlashState((prev) => {
        if (!prev.query) return createClosedSlashMenuState()
        const nextQuery = Array.from(prev.query).slice(0, -1).join("")
        return { ...prev, query: nextQuery, activeIndex: 0, items: filterSlashCommands(nextQuery, prev.activeCategory, 14) }
      })
      return true
    }
    if (isSlashQueryKeyInput(e)) {
      e.preventDefault()
      setSlashState((prev) => {
        const nextQuery = `${prev.query}${e.key}`
        return { ...prev, query: nextQuery, activeIndex: 0, items: filterSlashCommands(nextQuery, prev.activeCategory, 14) }
      })
      return true
    }
    return false
  }
}

function MilkdownRichEditorSlot(props: {
  draft: string
  readOnly: boolean
  slashState: SlashMenuState
  setSlashState: React.Dispatch<React.SetStateAction<SlashMenuState>>
  onRichSave: (next: string) => void
  onRichChange: (next: string) => void
  onMarkDirty: () => void
  onSaveShortcut: () => void
  onHandleReady: (h: MilkdownRichHandle | null) => void
  onSlashKey: () => void
  onInsertLiteralSlash: (query: string) => void
  onSlashCompositionEnd: (committedText: string) => void
  onSelectSlashCommand: (cmd: ResolvedSlashCommand) => void
  onSlashCategoryChange: (cat: SlashCommandCategory | "all") => void
}) {
  const {
    draft, readOnly, slashState, setSlashState, onRichSave, onRichChange, onMarkDirty,
    onSaveShortcut, onHandleReady, onSlashKey, onInsertLiteralSlash, onSlashCompositionEnd,
    onSelectSlashCommand, onSlashCategoryChange,
  } = props
  const onSlashKeyDown = createRichSlashKeyHandler(
    slashState,
    setSlashState,
    onSelectSlashCommand,
    onInsertLiteralSlash,
  )
  return (
    <div className="relative flex flex-1 flex-col">
      <MilkdownProseMirrorSurface
        content={draft}
        readOnly={readOnly}
        onSave={onRichSave}
        onChange={onRichChange}
        onMarkDirty={onMarkDirty}
        onSaveShortcut={onSaveShortcut}
        onHandleReady={onHandleReady}
        onSlashKey={onSlashKey}
        slashOpen={slashState.open}
        onSlashKeyDown={onSlashKeyDown}
        onSlashCompositionEnd={onSlashCompositionEnd}
      />
      <MilkdownSlashPopoverSlot
        slashState={slashState}
        onSelect={onSelectSlashCommand}
        onHoverIndex={(idx) => setSlashState((prev) => ({ ...prev, activeIndex: idx }))}
        onCategoryChange={onSlashCategoryChange}
        onDismiss={() => setSlashState(createClosedSlashMenuState())}
      />
    </div>
  )
}

function applyMilkdownSlashSelection(params: {
  cmd: ResolvedSlashCommand
  wysiwygMode: boolean
  slashState: SlashMenuState
  draftRef: React.MutableRefObject<string>
  richHandleRef: React.MutableRefObject<MilkdownRichHandle | null>
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  mountedRef: React.MutableRefObject<boolean>
  onTextChange: (next: string) => void
}) {
  if (params.wysiwygMode) {
    if (!(params.richHandleRef.current?.insertMarkdown(encodeWikilinksForMilkdown(params.cmd.snippet)) ?? false)) {
      const prefix = params.draftRef.current.length > 0 && !params.draftRef.current.endsWith("\n") ? "\n" : ""
      params.onTextChange(`${params.draftRef.current}${prefix}${params.cmd.snippet}`)
    }
    return
  }
  const applied = applySlashCommand(
    params.draftRef.current,
    {
      triggerStart: params.slashState.triggerStart,
      triggerEnd: params.slashState.triggerEnd,
      query: params.slashState.query,
    },
    params.cmd,
  )
  params.onTextChange(applied.nextText)
  focusTextareaSelection(params.mountedRef, params.textareaRef, applied.nextCursor, applied.nextCursor)
}

function applyMilkdownWrapFormat(params: {
  readOnly: boolean
  wysiwygMode: boolean
  id: MilkdownFormatId
  prefix: string
  suffix: string
  draftRef: React.MutableRefObject<string>
  richHandleRef: React.MutableRefObject<MilkdownRichHandle | null>
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  mountedRef: React.MutableRefObject<boolean>
  onTextChange: (next: string) => void
}) {
  if (params.readOnly) return
  if (params.wysiwygMode) {
    if (params.richHandleRef.current?.applyFormat(params.id)) return
    const cur = params.draftRef.current
    const sep = cur.length > 0 && !cur.endsWith("\n") && params.suffix === "" ? "\n" : ""
    params.onTextChange(`${cur}${sep}${params.prefix}${params.suffix}`)
    return
  }
  const el = params.textareaRef.current
  if (!el) return
  const cur = params.draftRef.current
  const start = el.selectionStart ?? cur.length
  const end = el.selectionEnd ?? start
  const selected = cur.slice(start, end)
  params.onTextChange(`${cur.slice(0, start)}${params.prefix}${selected}${params.suffix}${cur.slice(end)}`)
  focusTextareaSelection(
    params.mountedRef,
    params.textareaRef,
    start + params.prefix.length,
    start + params.prefix.length + selected.length,
  )
}

function useSyncMilkdownExternalContent(params: {
  content: string
  dirtyRef: React.RefObject<boolean>
  draftRef: React.MutableRefObject<string>
  lastRichEncodedRef: React.MutableRefObject<{ decoded: string; encoded: string } | null>
  clearSourcePending: () => void
  setDraft: React.Dispatch<React.SetStateAction<string>>
  setDirty: React.Dispatch<React.SetStateAction<boolean>>
  setSlashState: React.Dispatch<React.SetStateAction<SlashMenuState>>
}) {
  const { content, dirtyRef, draftRef, lastRichEncodedRef, clearSourcePending, setDraft, setDirty, setSlashState } = params
  useEffect(() => {
    // #126.3: 仅在编辑区干净（!dirty）时应用外部 content 同步，防止静默覆盖未保存草稿
    if (dirtyRef.current || content === draftRef.current) return
    clearSourcePending()
    setDraft(content)
    draftRef.current = content
    lastRichEncodedRef.current = null
    setDirty(false)
    setSlashState(createClosedSlashMenuState())
  }, [clearSourcePending, content, dirtyRef, draftRef, lastRichEncodedRef, setDirty, setDraft, setSlashState])
}

function useMilkdownSlashControls(params: {
  readOnly: boolean
  wysiwygMode: boolean
  slashState: SlashMenuState
  setSlashState: React.Dispatch<React.SetStateAction<SlashMenuState>>
  draftRef: React.MutableRefObject<string>
  richHandleRef: React.MutableRefObject<MilkdownRichHandle | null>
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  mountedRef: React.MutableRefObject<boolean>
  handleTextChange: (next: string, cursorPos?: number) => void
}) {
  const {
    readOnly, wysiwygMode, slashState, setSlashState, draftRef, richHandleRef,
    textareaRef, mountedRef, handleTextChange,
  } = params

  const openSlashMenuAtEnd = useCallback(() => {
    if (readOnly) return
    setSlashState((prev) => ({
      open: true, query: "", triggerStart: draftRef.current.length, triggerEnd: draftRef.current.length,
      activeIndex: 0, activeCategory: prev.activeCategory, items: filterSlashCommands("", prev.activeCategory, 14),
    }))
  }, [draftRef, readOnly, setSlashState])

  const handleInsertLiteralSlash = useCallback((query: string) => {
    setSlashState(createClosedSlashMenuState())
    const literal = query ? `/${query}/` : "/"
    if (richHandleRef.current?.insertText?.(literal)) return
    if (richHandleRef.current?.insertMarkdown(literal)) return
    handleTextChange(`${draftRef.current}${literal}`)
  }, [draftRef, handleTextChange, richHandleRef, setSlashState])

  const handleRichSlashCompositionEnd = useCallback((committedText: string) => {
    setSlashState((prev) => {
      if (!prev.open) return prev
      const nextQuery = `${prev.query}${committedText}`
      return {
        ...prev,
        query: nextQuery,
        activeIndex: 0,
        items: filterSlashCommands(nextQuery, prev.activeCategory, 14),
      }
    })
  }, [setSlashState])

  const handleSelectSlashCommand = (cmd: ResolvedSlashCommand) => {
    setSlashState(createClosedSlashMenuState())
    applyMilkdownSlashSelection({ cmd, wysiwygMode, slashState, draftRef, richHandleRef, textareaRef, mountedRef, onTextChange: handleTextChange })
  }

  const handleSlashCategoryChange = (category: SlashCommandCategory | "all") => {
    setSlashState((prev) => ({ ...prev, activeCategory: category, activeIndex: 0, items: filterSlashCommands(prev.query, category, 14) }))
  }

  return {
    openSlashMenuAtEnd,
    handleInsertLiteralSlash,
    handleRichSlashCompositionEnd,
    handleSelectSlashCommand,
    handleSlashCategoryChange,
  }
}

export function MilkdownWysiwygEditor({
  content,
  onSave,
  onExplicitSave,
  onChange,
  readOnly = false,
  placeholder = i18n.t("editor.wysiwyg.placeholder", { defaultValue: "Start writing markdown..." }),
  className,
  textareaTestId = "milkdown-editor-textarea",
  defaultSurfaceMode = "wysiwyg",
}: MilkdownWysiwygEditorProps) {
  useTranslation()
  useEffect(() => { ensureMilkdownNordLayerStyles() }, [])
  const dataVersion = useWikiStore((s) => s?.dataVersion ?? 0)
  const { markDirty, markClean } = useEditorUnsavedSignal(dataVersion)

  const [draft, setDraft] = useState<string>(content)
  const [surfaceMode, setSurfaceMode] = useState<SurfaceMode>(defaultSurfaceMode)
  const [slashState, setSlashState] = useState<SlashMenuState>(() => createClosedSlashMenuState())
  const [dirty, setDirty] = useState<boolean>(false)
  const previewMode = surfaceMode === "preview"
  const wysiwygMode = surfaceMode === "wysiwyg"

  const containerRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const richHandleRef = useRef<MilkdownRichHandle | null>(null)
  const prePreviewModeRef = useRef<"wysiwyg" | "source">(surfaceMode === "wysiwyg" ? "wysiwyg" : "source")
  const draftRef = useRef<string>(content)
  const dirtyRef = useRef<boolean>(false)
  const composingRef = useRef<boolean>(false)
  dirtyRef.current = dirty
  const lastRichEncodedRef = useRef<{ decoded: string; encoded: string } | null>(null)
  const onSaveRef = useRef(onSave)
  const onExplicitSaveRef = useRef(onExplicitSave)
  const mountedRef = useRef(true)
  onSaveRef.current = onSave
  onExplicitSaveRef.current = onExplicitSave

  const { clearSourcePending, pauseSourceTimer, flushSourceDraft, scheduleSourceAutoSave } = useSourceAutoSaveSync({
    draftRef, composingRef, readOnly, onSaveRef, setDirty,
  })
  useSyncMilkdownExternalContent({
    content, dirtyRef, draftRef, lastRichEncodedRef, clearSourcePending, setDraft, setDirty, setSlashState,
  })

  const handleRichHandleReady = useCallback((h: MilkdownRichHandle | null) => { richHandleRef.current = h }, [])
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false } }, [])

  const commitSave = useCallback(() => {
    if (!mountedRef.current || readOnly) return
    clearSourcePending()
    ;(onExplicitSaveRef.current ?? onSaveRef.current)(draftRef.current)
    setDirty(false)
  }, [clearSourcePending, readOnly])

  useTextareaSaveShortcut(textareaRef, commitSave)

  const handleTextChange = useCallback((next: string, cursorPos?: number) => {
    lastRichEncodedRef.current = null
    const nextDirty = next !== content
    setDraft(next); draftRef.current = next; dirtyRef.current = nextDirty; setDirty(nextDirty)
    if (nextDirty) {
      markDirty()
      if (!wysiwygMode && !readOnly && !composingRef.current) scheduleSourceAutoSave()
    } else {
      markClean()
      clearSourcePending()
    }
    onChange?.(next)
    if (typeof cursorPos === "number" && !readOnly && !composingRef.current) {
      setSlashState((prev) => computeSlashMenuState(next, cursorPos, prev.activeCategory))
    }
  }, [clearSourcePending, content, markClean, markDirty, onChange, readOnly, scheduleSourceAutoSave, wysiwygMode])

  const { handleSourceCompositionStart, handleSourceCompositionEnd } = useSourceCompositionHandlers({
    content, wysiwygMode, readOnly, composingRef, draftRef, dirtyRef,
    setDraft, setDirty, markDirty, markClean, pauseSourceTimer, clearSourcePending, scheduleSourceAutoSave,
  })

  const handleRichSave = useCallback((encodedNext: string) => {
    const next = decodeWikilinksFromMilkdown(encodedNext)
    lastRichEncodedRef.current = { decoded: next, encoded: encodedNext }
    setDraft(next); draftRef.current = next; setDirty(false); onSaveRef.current(next)
  }, [])

  const handleRichChange = useCallback((encodedNext: string) => {
    const next = decodeWikilinksFromMilkdown(encodedNext)
    lastRichEncodedRef.current = { decoded: next, encoded: encodedNext }
    setDraft(next); draftRef.current = next; onChange?.(next)
  }, [onChange])

  const richDraft = lastRichEncodedRef.current?.decoded === draft
    ? lastRichEncodedRef.current.encoded
    : encodeWikilinksForMilkdown(draft)

  const {
    openSlashMenuAtEnd, handleInsertLiteralSlash, handleRichSlashCompositionEnd,
    handleSelectSlashCommand, handleSlashCategoryChange,
  } = useMilkdownSlashControls({
    readOnly, wysiwygMode, slashState, setSlashState, draftRef, richHandleRef, textareaRef, mountedRef, handleTextChange,
  })
  const applyWrap = (id: MilkdownFormatId, prefix: string, suffix = prefix) => {
    applyMilkdownWrapFormat({ readOnly, wysiwygMode, id, prefix, suffix, draftRef, richHandleRef, textareaRef, mountedRef, onTextChange: handleTextChange })
  }
  const handleFindReplaceApply = useCallback((next: string) => {
    handleTextChange(next)
    if (wysiwygMode && !readOnly) onSaveRef.current(next)
  }, [handleTextChange, readOnly, wysiwygMode])
  const findReplace = useMilkdownFindReplace({ containerRef, textareaRef, content: draft, readOnly, surfaceMode, onApplyContent: handleFindReplaceApply })

  return (
    <div ref={containerRef} data-testid="milkdown-wysiwyg-editor" className={cn("flex h-full flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground", className)}>
      <MilkdownEditorToolbar
        readOnly={readOnly} previewMode={previewMode} wysiwygMode={wysiwygMode} slashOpen={slashState.open} findOpen={findReplace.isOpen} dirty={dirty}
        onApplyWrap={applyWrap}
        onToggleSlash={() => (slashState.open ? setSlashState(createClosedSlashMenuState()) : openSlashMenuAtEnd())}
        onToggleFind={findReplace.toggleBar}
        onToggleWysiwyg={() => setSurfaceMode((prev) => (prePreviewModeRef.current = prev === "wysiwyg" ? "source" : "wysiwyg"))}
        onTogglePreview={() => setSurfaceMode((prev) => (prev === "preview" ? prePreviewModeRef.current : ((prePreviewModeRef.current = prev), "preview")))}
        onSave={commitSave}
      />
      <MilkdownFindReplaceBar controller={findReplace} readOnly={readOnly} />
      {previewMode ? (
        <div className="flex-1 overflow-auto"><SafeMarkdownPreview markdown={draft} /></div>
      ) : wysiwygMode ? (
        <MilkdownRichEditorSlot
          draft={richDraft} readOnly={readOnly} slashState={slashState} setSlashState={setSlashState}
          onRichSave={handleRichSave} onRichChange={handleRichChange} onMarkDirty={markDirty} onSaveShortcut={commitSave}
          onHandleReady={handleRichHandleReady} onSlashKey={openSlashMenuAtEnd}
          onInsertLiteralSlash={handleInsertLiteralSlash}
          onSlashCompositionEnd={handleRichSlashCompositionEnd}
          onSelectSlashCommand={handleSelectSlashCommand} onSlashCategoryChange={handleSlashCategoryChange}
        />
      ) : (
        <MilkdownSourceEditorSurface
          textareaRef={textareaRef} textareaTestId={textareaTestId} draft={draft} readOnly={readOnly}
          placeholder={placeholder} slashState={slashState} setSlashState={setSlashState}
          onTextChange={handleTextChange}
          onCompositionStart={handleSourceCompositionStart}
          onCompositionEnd={handleSourceCompositionEnd}
          onBlurFlush={flushSourceDraft} onCommitSave={commitSave}
          onSelectSlashCommand={handleSelectSlashCommand} onSlashCategoryChange={handleSlashCategoryChange}
        />
      )}
    </div>
  )
}

export default MilkdownWysiwygEditor
