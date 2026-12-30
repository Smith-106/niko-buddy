// SPDX-License-Identifier: GPL-3.0-only

import { useDeferredValue, useEffect, useMemo, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { Columns2, Pencil, Rows3 } from "lucide-react"
import { computeMyersDiff } from "@/lib/novel/tools"
import { isDarkEffectiveTheme, readEffectiveThemeFromDocument } from "@/lib/theme-utils"
import { cn } from "@/lib/utils"

type DiffTheme = "dark" | "light"
type DiffViewMode = "side-by-side" | "unified"

interface InlineSegment { type: "equal" | "delete" | "insert"; text: string; offset: number }
interface DiffComputation { rows: DiffRow[]; added: number; removed: number }
interface LineCounters { origLine: number; modLine: number; added: number; removed: number }
interface DiffRow {
  id: string
  type: "equal" | "delete" | "insert" | "replace"
  originalLine: number | null
  modifiedLine: number | null
  originalText: string
  modifiedText: string
  inlineSegments?: InlineSegment[]
}
interface DiffToolbarProps {
  added: number; removed: number; language: string; readOnly: boolean
  viewMode: DiffViewMode; isEditing: boolean
  onViewModeChange: (mode: DiffViewMode) => void; onToggleEdit: () => void
}

const INLINE_DIFF_MAX_CHARS = 2000
const INLINE_DIFF_CHAPTER_CHAR_BUDGET = 12_000
const INLINE_DIFF_MAX_REPLACE_LINES = 80
const INLINE_TOKEN_RE = /[A-Za-z0-9_]+|\s+|./gu

interface InlineDiffBudget {
  charsUsed: number
  replacedLines: number
}
const MONO_LANGUAGES = new Set(["json", "javascript", "typescript", "yaml", "xml", "css", "html"])

export interface MonacoDiffEditorProps {
  original: string
  modified: string
  language?: string
  height?: number
  readOnly?: boolean
  onModifiedChange?: (text: string) => void
}

function resolveDiffTheme(): DiffTheme {
  return isDarkEffectiveTheme(readEffectiveThemeFromDocument()) ? "dark" : "light"
}

function tokenizeInline(text: string): string[] {
  if (!text) return []
  const tokens: string[] = []
  const re = new RegExp(INLINE_TOKEN_RE.source, INLINE_TOKEN_RE.flags)
  for (let match = re.exec(text); match !== null; match = re.exec(text)) tokens.push(match[0])
  return tokens
}

function computeInlineSegments(before: string, after: string): InlineSegment[] {
  if (before === after) return before ? [{ type: "equal", text: before, offset: 0 }] : []
  const fallback: InlineSegment[] = [
    { type: "delete", text: before, offset: 0 },
    { type: "insert", text: after, offset: before.length },
  ]
  if (before.length + after.length > INLINE_DIFF_MAX_CHARS) return fallback
  const oldTokens = tokenizeInline(before)
  const newTokens = tokenizeInline(after)
  if (oldTokens.length + newTokens.length > INLINE_DIFF_MAX_CHARS) return fallback

  const tokenChanges = computeMyersDiff(oldTokens.join("\n"), newTokens.join("\n"))
  const segments: InlineSegment[] = []
  let cursor = 0
  for (const ch of tokenChanges) {
    const joined = ch.text.split("\n").join("")
    if (!joined) continue
    const last = segments[segments.length - 1]
    if (last && last.type === ch.type) last.text += joined
    else segments.push({ type: ch.type, text: joined, offset: cursor })
    cursor += joined.length
  }
  return segments
}

function expandRawLineChanges(original: string, modified: string): Array<{ type: "equal" | "delete" | "insert"; text: string }> {
  if (original === "" && modified === "") return []
  const chunks = computeMyersDiff(original.replace(/\r\n/g, "\n"), modified.replace(/\r\n/g, "\n"))
  const expanded: Array<{ type: "equal" | "delete" | "insert"; text: string }> = []
  for (const chunk of chunks) {
    for (const line of chunk.text.split("\n")) expanded.push({ type: chunk.type, text: line })
  }
  return expanded
}

function appendChangeGroup(
  rows: DiffRow[],
  deletes: readonly string[],
  inserts: readonly string[],
  c: LineCounters,
  budget: InlineDiffBudget,
): void {
  const pairCount = Math.min(deletes.length, inserts.length)
  for (let p = 0; p < pairCount; p += 1) {
    c.origLine += 1; c.modLine += 1; c.added += 1; c.removed += 1
    const pairChars = deletes[p].length + inserts[p].length
    let inlineSegments: InlineSegment[] | undefined
    if (
      budget.replacedLines < INLINE_DIFF_MAX_REPLACE_LINES &&
      budget.charsUsed + pairChars <= INLINE_DIFF_CHAPTER_CHAR_BUDGET
    ) {
      inlineSegments = computeInlineSegments(deletes[p], inserts[p])
      budget.charsUsed += pairChars
      budget.replacedLines += 1
    }
    rows.push({
      id: `diff-replace-${c.origLine}-${c.modLine}-${rows.length}`, type: "replace",
      originalLine: c.origLine, modifiedLine: c.modLine, originalText: deletes[p], modifiedText: inserts[p],
      inlineSegments,
    })
  }
  for (let d = pairCount; d < deletes.length; d += 1) {
    c.origLine += 1; c.removed += 1
    rows.push({
      id: `diff-delete-${c.origLine}-${rows.length}`, type: "delete",
      originalLine: c.origLine, modifiedLine: null, originalText: deletes[d], modifiedText: "",
    })
  }
  for (let a = pairCount; a < inserts.length; a += 1) {
    c.modLine += 1; c.added += 1
    rows.push({
      id: `diff-insert-${c.modLine}-${rows.length}`, type: "insert",
      originalLine: null, modifiedLine: c.modLine, originalText: "", modifiedText: inserts[a],
    })
  }
}

function buildDiffComputation(original: string, modified: string): DiffComputation {
  const rawItems = expandRawLineChanges(original, modified)
  const rows: DiffRow[] = []
  const c: LineCounters = { origLine: 0, modLine: 0, added: 0, removed: 0 }
  const budget: InlineDiffBudget = { charsUsed: 0, replacedLines: 0 }
  let idx = 0

  while (idx < rawItems.length) {
    const item = rawItems[idx]
    if (item.type === "equal") {
      c.origLine += 1; c.modLine += 1
      rows.push({
        id: `diff-equal-${c.origLine}-${c.modLine}-${rows.length}`,
        type: "equal",
        originalLine: c.origLine,
        modifiedLine: c.modLine,
        originalText: item.text,
        modifiedText: item.text,
      })
      idx += 1
      continue
    }
    const deletes: string[] = []
    const inserts: string[] = []
    while (idx < rawItems.length && rawItems[idx].type !== "equal") {
      if (rawItems[idx].type === "delete") deletes.push(rawItems[idx].text)
      else inserts.push(rawItems[idx].text)
      idx += 1
    }
    appendChangeGroup(rows, deletes, inserts, c, budget)
  }

  return { rows, added: c.added, removed: c.removed }
}

function renderInlineText(row: DiffRow, side: "original" | "modified"): ReactNode {
  const fallback = side === "original" ? row.originalText : row.modifiedText
  if (row.type === "replace" && row.inlineSegments && row.inlineSegments.length > 0) {
    const nodes: ReactNode[] = []
    for (const seg of row.inlineSegments) {
      const key = `${row.id}-${side}-${seg.offset}-${seg.type}`
      if (seg.type === "equal") {
        nodes.push(<span key={key}>{seg.text}</span>)
      } else if (side === "original" && seg.type === "delete") {
        nodes.push(<del key={key} className="rounded-sm bg-destructive/20 px-0.5 text-destructive line-through">{seg.text}</del>)
      } else if (side === "modified" && seg.type === "insert") {
        nodes.push(<ins key={key} className="rounded-sm bg-success/25 px-0.5 text-success-foreground no-underline">{seg.text}</ins>)
      }
    }
    return nodes.length > 0 ? nodes : "\u00A0"
  }
  if (row.type === "delete" && side === "original") return fallback ? <del className="line-through">{fallback}</del> : "\u00A0"
  if (row.type === "insert" && side === "modified") return fallback ? <ins className="no-underline">{fallback}</ins> : "\u00A0"
  return fallback || "\u00A0"
}

function SideBySideRow({ row, textClass }: { row: DiffRow; textClass: string }) {
  const leftTone =
    row.type === "delete" || row.type === "replace" ? "bg-destructive/10 text-destructive"
      : row.type === "insert" ? "bg-muted/20 text-muted-foreground/40" : "text-foreground/85"
  const rightTone =
    row.type === "insert" || row.type === "replace" ? "bg-success/12 text-success-foreground"
      : row.type === "delete" ? "bg-muted/20 text-muted-foreground/40" : "text-foreground/85"

  return (
    <div data-diff-row-type={row.type} className="grid grid-cols-2 divide-x divide-border/60">
      <div className={cn("grid grid-cols-[2.5rem_1fr] gap-2 px-2.5 py-1", leftTone)}>
        <span className="select-none text-right font-mono text-xs tabular-nums opacity-65">{row.originalLine ?? ""}</span>
        <div className={cn("min-w-0 whitespace-pre-wrap break-words", textClass)}>
          {row.type === "insert" ? "\u00A0" : renderInlineText(row, "original")}
        </div>
      </div>
      <div className={cn("grid grid-cols-[2.5rem_1fr] gap-2 px-2.5 py-1", rightTone)}>
        <span className="select-none text-right font-mono text-xs tabular-nums opacity-65">{row.modifiedLine ?? ""}</span>
        <div className={cn("min-w-0 whitespace-pre-wrap break-words", textClass)}>
          {row.type === "delete" ? "\u00A0" : renderInlineText(row, "modified")}
        </div>
      </div>
    </div>
  )
}

function UnifiedRow({ row, textClass }: { row: DiffRow; textClass: string }) {
  if (row.type === "equal") {
    return (
      <div data-diff-row-type="equal" className="grid grid-cols-[2.5rem_2.5rem_1.25rem_1fr] gap-1.5 px-2.5 py-1 text-foreground/85">
        <span className="select-none text-right font-mono text-xs tabular-nums opacity-60">{row.originalLine}</span>
        <span className="select-none text-right font-mono text-xs tabular-nums opacity-60">{row.modifiedLine}</span>
        <span className="select-none text-center font-mono text-xs" aria-hidden="true" />
        <div className={cn("min-w-0 whitespace-pre-wrap break-words", textClass)}>{row.modifiedText || "\u00A0"}</div>
      </div>
    )
  }

  return (
    <div data-diff-row-type={row.type} className="divide-y divide-border/35">
      {(row.type === "delete" || row.type === "replace") && (
        <div className="grid grid-cols-[2.5rem_2.5rem_1.25rem_1fr] gap-1.5 bg-destructive/10 px-2.5 py-1 text-destructive">
          <span className="select-none text-right font-mono text-xs tabular-nums opacity-70">{row.originalLine}</span>
          <span className="select-none text-right font-mono text-xs tabular-nums opacity-40" />
          <span className="select-none text-center font-mono text-xs font-semibold">-</span>
          <div className={cn("min-w-0 whitespace-pre-wrap break-words", textClass)}>{renderInlineText(row, "original")}</div>
        </div>
      )}
      {(row.type === "insert" || row.type === "replace") && (
        <div className="grid grid-cols-[2.5rem_2.5rem_1.25rem_1fr] gap-1.5 bg-success/12 px-2.5 py-1 text-success-foreground">
          <span className="select-none text-right font-mono text-xs tabular-nums opacity-40" />
          <span className="select-none text-right font-mono text-xs tabular-nums opacity-70">{row.modifiedLine}</span>
          <span className="select-none text-center font-mono text-xs font-semibold">+</span>
          <div className={cn("min-w-0 whitespace-pre-wrap break-words", textClass)}>{renderInlineText(row, "modified")}</div>
        </div>
      )}
    </div>
  )
}

function DiffToolbar({ added, removed, language, readOnly, viewMode, isEditing, onViewModeChange, onToggleEdit }: DiffToolbarProps) {
  const { t } = useTranslation()
  const btnCls = (active: boolean) =>
    cn(
      "inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
      active ? "bg-accent font-semibold text-foreground" : "text-muted-foreground hover:text-foreground",
    )

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/35 px-3 py-1.5 text-xs">
      <div className="flex items-center gap-2 tabular-nums">
        <span data-testid="diff-stats-added" className="rounded border border-success/35 bg-success/10 px-1.5 py-0.5 font-mono font-semibold text-success-foreground">+{added}</span>
        <span data-testid="diff-stats-removed" className="rounded border border-destructive/35 bg-destructive/10 px-1.5 py-0.5 font-mono font-semibold text-destructive">-{removed}</span>
        <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.6875rem] text-muted-foreground">{language}</span>
        {readOnly && <span className="rounded bg-muted px-1.5 py-0.5 text-[0.6875rem] text-muted-foreground">{t("diffEditor.readOnlyBadge")}</span>}
      </div>

      <div className="flex items-center gap-1.5">
        <div role="group" aria-label={t("diffEditor.viewModeAria")} className="inline-flex rounded-md border border-border/70 bg-card p-0.5">
          <button type="button" data-testid="diff-view-side-by-side" aria-pressed={viewMode === "side-by-side"} onClick={() => onViewModeChange("side-by-side")} className={btnCls(viewMode === "side-by-side")}>
            <Columns2 className="h-3 w-3" aria-hidden="true" />
            {t("diffEditor.sideBySide")}
          </button>
          <button type="button" data-testid="diff-view-unified" aria-pressed={viewMode === "unified"} onClick={() => onViewModeChange("unified")} className={btnCls(viewMode === "unified")}>
            <Rows3 className="h-3 w-3" aria-hidden="true" />
            {t("diffEditor.unified")}
          </button>
        </div>

        {!readOnly && (
          <button
            type="button"
            data-testid="diff-edit-toggle"
            aria-pressed={isEditing}
            onClick={onToggleEdit}
            className={cn(
              "inline-flex items-center gap-1 rounded-md border border-border/70 px-2 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              isEditing ? "bg-accent font-semibold text-foreground" : "bg-card text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            <Pencil className="h-3 w-3" aria-hidden="true" />
            {isEditing ? t("diffEditor.exitEditMode") : t("diffEditor.editMode")}
          </button>
        )}
      </div>
    </div>
  )
}

/**
 * 轻量差异编辑器（替代 monaco-editor / @monaco-editor/react）。
 * 基于 Myers O(ND) 行级 + 有界行内字符级差异算法，支持并排/统一视图切换、
 * 实时可编辑改写面板及 QMAI 6 主题（含 .deep-blue 深色）同步适配。
 */
export function MonacoDiffEditor({
  original,
  modified,
  language = "markdown",
  height = 480,
  readOnly = false,
  onModifiedChange,
}: MonacoDiffEditorProps) {
  const { t } = useTranslation()
  const [theme, setTheme] = useState<DiffTheme>(resolveDiffTheme)
  const [viewMode, setViewMode] = useState<DiffViewMode>("side-by-side")
  const [isEditing, setIsEditing] = useState<boolean>(() => !readOnly && Boolean(onModifiedChange))
  const [prevModifiedProp, setPrevModifiedProp] = useState(modified)
  const [currentModified, setCurrentModified] = useState(modified)

  if (prevModifiedProp !== modified) {
    setPrevModifiedProp(modified)
    setCurrentModified(modified)
  }

  useEffect(() => {
    setTheme(resolveDiffTheme())
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return
    const observer = new MutationObserver(() => setTheme(resolveDiffTheme()))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme"] })
    return () => observer.disconnect()
  }, [])

  const deferredModified = useDeferredValue(currentModified)
  const diff = useMemo(() => buildDiffComputation(original, deferredModified), [original, deferredModified])
  const textClass = MONO_LANGUAGES.has(language.toLowerCase()) ? "font-mono text-xs leading-relaxed" : "font-sans text-sm leading-relaxed"
  const showEditorPane = !readOnly && isEditing

  return (
    <div
      data-testid="lightweight-diff-editor"
      data-theme={theme}
      data-view-mode={viewMode}
      data-language={language}
      data-readonly={String(readOnly)}
      style={{ height: `${height}px` }}
      className={cn("flex flex-col overflow-hidden rounded-md border border-border text-foreground", theme === "dark" ? "bg-card" : "bg-background")}
    >
      <DiffToolbar
        added={diff.added}
        removed={diff.removed}
        language={language}
        readOnly={readOnly}
        viewMode={viewMode}
        isEditing={showEditorPane}
        onViewModeChange={setViewMode}
        onToggleEdit={() => setIsEditing((prev) => !prev)}
      />

      <div className="min-h-0 flex-1 overflow-auto divide-y divide-border/40">
        {viewMode === "side-by-side" && (
          <div className="sticky top-0 z-10 grid grid-cols-2 divide-x divide-border/60 border-b border-border/60 bg-muted/50 text-xs font-semibold text-muted-foreground">
            <div className="px-3 py-1">{t("diffEditor.originalHeading")}</div>
            <div className="px-3 py-1">{t("diffEditor.modifiedHeading")}</div>
          </div>
        )}
        {diff.rows.length === 0 ? (
          <div data-testid="diff-empty-state" className="px-4 py-8 text-center text-sm text-muted-foreground">
            {t("diffEditor.noChanges")}
          </div>
        ) : (
          diff.rows.map((row) =>
            viewMode === "side-by-side"
              ? <SideBySideRow key={row.id} row={row} textClass={textClass} />
              : <UnifiedRow key={row.id} row={row} textClass={textClass} />,
          )
        )}
      </div>

      {showEditorPane && (
        <div className="flex h-[40%] min-h-[120px] shrink-0 flex-col border-t border-border bg-muted/20">
          <div className="border-b border-border/60 bg-muted/40 px-3 py-1 text-xs font-medium text-muted-foreground">
            {t("diffEditor.modifiedEditorLabel")}
          </div>
          <textarea
            data-testid="diff-modified-textarea"
            aria-label={t("diffEditor.modifiedEditorLabel")}
            value={currentModified}
            onChange={(event) => {
              const nextValue = event.target.value
              setCurrentModified(nextValue)
              onModifiedChange?.(nextValue)
            }}
            className={cn("min-h-0 w-full flex-1 resize-none bg-transparent px-3 py-2 text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", textClass)}
          />
        </div>
      )}
    </div>
  )
}
