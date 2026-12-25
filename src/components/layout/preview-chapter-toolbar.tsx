import type { ReactNode, RefObject } from "react"
import { useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Popover } from "@base-ui/react/popover"
import { AlertTriangle, Columns2, Keyboard, MoreHorizontal, X } from "lucide-react"
import { InspectorPanel } from "@/components/inspector/inspector-panel"
import type { buildChapterEditorHeader } from "@/lib/chapter-editor-header"
import { isImeComposing } from "@/lib/keyboard-utils"
import { normalizePath } from "@/lib/path-utils"
import { useWikiStore } from "@/stores/wiki-store"

// M5-2：从 preview-panel.tsx 剥出的章节工具栏头（标题输入 + 紧凑/展开操作组 +
// saveStatus 行 + Inspector 行）。纯展示组件：全部状态与副作用留在 PreviewPanel，
// 本文件只做 props 透传渲染；DOM 结构与原内联 JSX 逐行一致。

export interface ChapterToolbarHeaderProps {
  toolbarRef: RefObject<HTMLDivElement | null>
  titleMeasureRef: RefObject<HTMLSpanElement | null>
  chapterHeader: ReturnType<typeof buildChapterEditorHeader> | null
  chapterTitleDraft: string
  chapterDisplayTitle: string
  chapterTitleMeasureText: string
  chapterTitleWidthPx: number
  chapterToolbarCompact: boolean
  chapterMeta: ReactNode
  hasChapterToolbarActions: boolean
  chapterToolbarMoreOpen: boolean
  onToggleMoreOpen: () => void
  onCloseMoreMenu: () => void
  chatExpanded: boolean
  onToggleChat: () => void
  deAiProcessing: boolean
  onDeAiProcess: () => void
  hasProject: boolean
  batchRunning: boolean
  onDeAiBatchStart: () => void
  canIngestOutline: boolean
  onIngestOutline: () => void
  isOutlineIngesting: boolean
  outlineIngested: boolean
  onOpenUnpackOutline: () => void
  outlineSnapshotNumber: number | null
  onShowOutlineSnapshot: () => void
  canSaveAsFinal: boolean
  alreadyFinal: boolean
  onSaveAsFinal: () => void
  onReingest: () => void
  isFinalChapterSaving: boolean
  canFormatWriting: boolean
  onFormatWriting: () => void
  canViewSnapshot: boolean
  onShowSnapshot: () => void
  novelMode: boolean
  onShowCognition: () => void
  onShowPersona: () => void
  onClosePreview: () => void
  onTitleFocus: () => void
  onTitleChange: (value: string) => void
  onTitleCommit: () => void
  onTitleCancel: () => void
  visibleSaveStatus: string
  onCopyReingestReceipt?: () => void
  selectionActionPending: boolean
  onCancelSelectionAction: () => void
  showInspector: boolean
  inspectorProjectPath: string
  inspectorChapterId: string
  inspectorRefreshKey: string
  splitReferenceOpen?: boolean
  onToggleSplitReference?: () => void
  onOpenShortcuts?: () => void
}

interface CompactMenuItemProps {
  label: string
  onSelect: () => void
  disabled?: boolean
  ariaLabel?: string
}

function CompactMenuItem({ label, onSelect, disabled, ariaLabel }: CompactMenuItemProps) {
  return (
    <button
      type="button"
      onClick={onSelect}
      disabled={disabled}
      aria-label={ariaLabel}
      className={
        disabled !== undefined
          ? "block w-full rounded px-2 py-1.5 text-left hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
          : "block w-full rounded px-2 py-1.5 text-left hover:bg-accent"
      }
    >
      {label}
    </button>
  )
}

function ChapterTitleInput({ p, focusMode = false }: { p: ChapterToolbarHeaderProps; focusMode?: boolean }) {
  const skipNextBlurCommitRef = useRef(false)
  const { t } = useTranslation()
  return (
    <div className="relative flex min-w-0 sm:min-w-[12rem] max-w-full flex-1 items-center gap-1 overflow-hidden">
      <h1 className="sr-only">{p.chapterDisplayTitle || t("preview.chapterTitle")}</h1>
      {p.chapterHeader ? (
        <>
          <span
            ref={p.titleMeasureRef}
            aria-hidden="true"
            className={`pointer-events-none absolute left-0 top-0 whitespace-pre border-0 p-0 font-bold opacity-0 ${focusMode ? "text-lg leading-7" : "text-2xl leading-10"}`}
            style={{ fontFamily: "inherit" }}
          >
            {p.chapterTitleMeasureText}
          </span>
          <input
            type="text"
            aria-label={t("preview.chapterTitle")}
            value={p.chapterTitleDraft}
            onFocus={() => {
              skipNextBlurCommitRef.current = false
              p.onTitleFocus()
            }}
            onChange={(e) => p.onTitleChange(e.target.value)}
            onBlur={() => {
              if (skipNextBlurCommitRef.current) {
                skipNextBlurCommitRef.current = false
                return
              }
              p.onTitleCommit()
            }}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (isImeComposing(e)) return
              if (e.key === "Enter") {
                e.preventDefault()
                skipNextBlurCommitRef.current = true
                p.onTitleCommit()
                e.currentTarget.blur()
                return
              }
              if (e.key === "Escape") {
                e.preventDefault()
                skipNextBlurCommitRef.current = true
                p.onTitleCancel()
                e.currentTarget.blur()
              }
            }}
            className={`min-w-[4rem] shrink-0 truncate border-0 bg-transparent p-0 font-bold text-foreground outline-none ${focusMode ? "text-lg leading-7" : "text-2xl leading-10"}`}
            style={{
              width: `${p.chapterTitleWidthPx}px`,
              maxWidth: p.chapterToolbarCompact ? "12rem" : "min(28rem, 100%)",
              fontFamily: "inherit",
            }}
            title={p.chapterDisplayTitle}
            spellCheck={false}
          />
          {!focusMode && p.chapterMeta}
        </>
      ) : null}
    </div>
  )
}

interface CompactMenuActionSpec {
  key: string
  label: string
  onSelect: () => void
  disabled?: boolean
  ariaLabel?: string
}

function buildPrimaryCompactMenuItems(
  p: ChapterToolbarHeaderProps,
  t: (key: string) => string,
): CompactMenuActionSpec[] {
  const items: CompactMenuActionSpec[] = []
  if (p.chapterHeader) {
    items.push({
      key: "chat",
      label: p.chatExpanded ? t("preview.closeChatSession") : t("preview.openChatSession"),
      onSelect: p.onToggleChat,
    })
    const deAiLabel = p.deAiProcessing ? t("preview.deAiProcessing") : t("preview.deAi")
    items.push({
      key: "deAi",
      label: deAiLabel,
      ariaLabel: deAiLabel,
      disabled: p.deAiProcessing,
      onSelect: p.onDeAiProcess,
    })
  }
  if (p.hasProject) {
    const batchLabel = p.batchRunning ? t("preview.deAiBatchRunning") : t("preview.deAiBatch")
    items.push({
      key: "deAiBatch",
      label: batchLabel,
      ariaLabel: batchLabel,
      disabled: p.batchRunning || p.deAiProcessing,
      onSelect: p.onDeAiBatchStart,
    })
  }
  if (p.canIngestOutline) {
    const ingestLabel = p.isOutlineIngesting
      ? t("novel.outlineGenerator.ingesting")
      : p.outlineIngested
        ? t("preview.deAiIngested")
        : t("novel.outlineGenerator.ingest")
    items.push(
      {
        key: "ingestOutline",
        label: ingestLabel,
        ariaLabel: ingestLabel,
        disabled: p.isOutlineIngesting,
        onSelect: p.onIngestOutline,
      },
      { key: "unpackOutline", label: t("preview.unpackOutline"), onSelect: p.onOpenUnpackOutline },
    )
    if (p.outlineIngested && p.outlineSnapshotNumber !== null) {
      items.push({
        key: "outlineSnapshot",
        label: t("novel.snapshot.viewButton"),
        onSelect: p.onShowOutlineSnapshot,
      })
    }
  }
  return items
}

function buildSecondaryCompactMenuItems(
  p: ChapterToolbarHeaderProps,
  t: (key: string) => string,
): CompactMenuActionSpec[] {
  const items: CompactMenuActionSpec[] = []
  if (p.canSaveAsFinal) {
    const label = p.isFinalChapterSaving
      ? t("novel.chapter.savingAsFinal")
      : p.alreadyFinal
        ? t("novel.chapter.reingestButton")
        : t("novel.chapter.saveAsCanon")
    items.push({
      key: p.alreadyFinal ? "reingest" : "saveAsFinal",
      label,
      ariaLabel: label,
      disabled: p.isFinalChapterSaving,
      onSelect: p.alreadyFinal ? p.onReingest : p.onSaveAsFinal,
    })
  }
  if (p.canFormatWriting) {
    items.push({ key: "formatWriting", label: t("preview.formatWriting"), onSelect: p.onFormatWriting })
  }
  if (p.canViewSnapshot) {
    items.push({ key: "snapshot", label: t("novel.snapshot.viewButton"), onSelect: p.onShowSnapshot })
  }
  if (p.novelMode && p.hasProject) {
    items.push(
      { key: "cognition", label: t("novel.cognition.title"), onSelect: p.onShowCognition },
      { key: "persona", label: t("novel.persona.title"), onSelect: p.onShowPersona },
    )
  }
  if (p.onToggleSplitReference) {
    items.push({
      key: "splitReference",
      label: t("editor.splitReference.toggleLabel"),
      onSelect: p.onToggleSplitReference,
    })
  }
  if (p.onOpenShortcuts) {
    items.push({
      key: "shortcuts",
      label: t("editor.shortcuts.toolbarLabel"),
      onSelect: p.onOpenShortcuts,
    })
  }
  return items
}

function ChapterToolbarCompactMenu({ p }: { p: ChapterToolbarHeaderProps }) {
  const moreButtonRef = useRef<HTMLButtonElement>(null)
  const moreActionsId = useId()
  const { t } = useTranslation()
  const closeMoreAndRestoreFocus = () => {
    p.onCloseMoreMenu()
    moreButtonRef.current?.focus()
  }
  const runAndClose = (fn: () => void) => () => {
    closeMoreAndRestoreFocus()
    fn()
  }
  const menuItems = p.chapterToolbarMoreOpen
    ? [...buildPrimaryCompactMenuItems(p, t), ...buildSecondaryCompactMenuItems(p, t)]
    : []

  return (
    <div
      className="relative shrink-0"
      onKeyDown={(event) => {
        if (event.key === "Escape" && p.chapterToolbarMoreOpen) {
          event.preventDefault()
          event.stopPropagation()
          closeMoreAndRestoreFocus()
        }
      }}
      onBlur={(event) => {
        if (p.chapterToolbarMoreOpen && !event.currentTarget.contains(event.relatedTarget)) p.onCloseMoreMenu()
      }}
    >
      <button
        type="button"
        onClick={p.onToggleMoreOpen}
        ref={moreButtonRef}
        className="rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        title={t("preview.moreActions")}
        aria-label={t("preview.moreActions")}
        aria-expanded={p.chapterToolbarMoreOpen}
        aria-controls={moreActionsId}
      >
        <MoreHorizontal className="h-3.5 w-3.5 shrink-0" />
      </button>
      {p.chapterToolbarMoreOpen ? (
        <div
          id={moreActionsId}
          role="group"
          aria-label={t("preview.moreActions")}
          className="absolute right-0 top-8 z-30 w-40 max-h-[min(60vh,24rem)] overflow-y-auto rounded-md border bg-popover p-1 text-xs text-popover-foreground elevation-3"
        >
          {menuItems.map((item) => (
            <CompactMenuItem
              key={item.key}
              label={item.label}
              ariaLabel={item.ariaLabel}
              disabled={item.disabled}
              onSelect={runAndClose(item.onSelect)}
            />
          ))}
        </div>
      ) : null}
    </div>
  )
}

function ChapterToolbarExpandedMoreMenu({ p }: { p: ChapterToolbarHeaderProps }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const batchLabel = p.batchRunning ? t("preview.deAiBatchRunning") : t("preview.deAiBatch")
  const hasOutlineSnapshot = p.canIngestOutline && p.outlineIngested && p.outlineSnapshotNumber !== null
  const hasSecondaryItems = Boolean(
    p.canFormatWriting ||
      p.hasProject ||
      p.canIngestOutline ||
      p.canViewSnapshot,
  )
  if (!hasSecondaryItems) return null

  const runAndClose = (fn: () => void) => () => {
    setOpen(false)
    fn()
  }

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        type="button"
        data-testid="chapter-toolbar-more-btn"
        aria-label={t("preview.moreActions")}
        title={t("preview.moreActions")}
        className="shrink-0 rounded-md border border-border px-2 py-1 text-xs text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <MoreHorizontal className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="end" sideOffset={6} className="z-40">
          <Popover.Popup
            role="group"
            data-testid="chapter-toolbar-more-popover"
            aria-label={t("preview.moreActions")}
            className="w-44 max-h-[min(60vh,24rem)] overflow-y-auto rounded-lg border border-border/80 bg-popover p-1 text-xs text-popover-foreground elevation-3 outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95"
          >
            {p.canFormatWriting ? (
              <CompactMenuItem label={t("preview.formatWriting")} onSelect={runAndClose(p.onFormatWriting)} />
            ) : null}
            {p.hasProject ? (
              <CompactMenuItem
                label={batchLabel}
                ariaLabel={batchLabel}
                disabled={p.batchRunning || p.deAiProcessing}
                onSelect={runAndClose(p.onDeAiBatchStart)}
              />
            ) : null}
            {p.canIngestOutline ? (
              <CompactMenuItem label={t("preview.unpackOutline")} onSelect={runAndClose(p.onOpenUnpackOutline)} />
            ) : null}
            {hasOutlineSnapshot ? (
              <CompactMenuItem label={t("novel.snapshot.viewButton")} onSelect={runAndClose(p.onShowOutlineSnapshot)} />
            ) : null}
            {p.canViewSnapshot ? (
              <CompactMenuItem label={t("novel.snapshot.viewButton")} onSelect={runAndClose(p.onShowSnapshot)} />
            ) : null}
            {p.novelMode && p.hasProject ? (
              <CompactMenuItem label={t("novel.cognition.title")} onSelect={runAndClose(p.onShowCognition)} />
            ) : null}
            {p.novelMode && p.hasProject ? (
              <CompactMenuItem label={t("novel.persona.title")} onSelect={runAndClose(p.onShowPersona)} />
            ) : null}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  )
}

function ChapterToolbarExpandedActions({ p }: { p: ChapterToolbarHeaderProps }) {
  const { t } = useTranslation()
  const secondaryBtn = "shrink-0 rounded-md border border-border px-2 py-1 text-xs text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
  const primaryBtn = "shrink-0 rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
  const deAiLabel = p.deAiProcessing ? t("preview.deAiProcessing") : t("preview.deAi")
  return (
    <div className="flex shrink-0 items-center gap-1" data-testid="chapter-toolbar-calm-slots">
      {/* 槽位 1：唯一上下文主操作胶囊 */}
      {p.canSaveAsFinal && !p.alreadyFinal ? (
        <button
          type="button"
          onClick={p.onSaveAsFinal}
          disabled={p.isFinalChapterSaving}
          className={primaryBtn}
          title={t("novel.chapter.saveAsCanon")}
        >
          {p.isFinalChapterSaving ? t("novel.chapter.savingAsFinal") : t("novel.chapter.saveAsCanon")}
        </button>
      ) : p.canSaveAsFinal && p.alreadyFinal ? (
        <button
          type="button"
          onClick={p.onReingest}
          disabled={p.isFinalChapterSaving}
          className={`${secondaryBtn} bg-accent/55 font-medium`}
          title={t("preview.reingestTitle")}
        >
          {p.isFinalChapterSaving ? t("novel.chapter.savingAsFinal") : t("novel.chapter.reingestButton")}
        </button>
      ) : p.canIngestOutline ? (
        <button
          type="button"
          onClick={p.onIngestOutline}
          disabled={p.isOutlineIngesting}
          className={`shrink-0 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 ${
            p.outlineIngested
              ? "border-success/50 bg-success/10 text-success-foreground hover:bg-success/20"
              : "border-primary bg-primary text-primary-foreground hover:bg-primary/90"
          }`}
          title={p.outlineIngested ? t("preview.reingestTitleTip") : t("novel.outlineGenerator.ingest")}
        >
          {p.isOutlineIngesting
            ? t("novel.outlineGenerator.ingesting")
            : p.outlineIngested
              ? t("preview.deAiIngested")
              : t("novel.outlineGenerator.ingest")}
        </button>
      ) : null}

      {/* 槽位 2：高频双开关（AI 会话 + 去 AI 味） */}
      {p.chapterHeader ? (
        <button
          type="button"
          onClick={p.onToggleChat}
          className={`${secondaryBtn} ${p.chatExpanded ? "bg-accent font-medium" : ""}`}
          title={p.chatExpanded ? t("preview.closeChatSession") : t("preview.openChatSession")}
        >
          {t("preview.chatSession")}
        </button>
      ) : null}
      {p.chapterHeader ? (
        <button
          type="button"
          onClick={p.onDeAiProcess}
          disabled={p.deAiProcessing}
          aria-label={deAiLabel}
          className={secondaryBtn}
        >
          {deAiLabel}
        </button>
      ) : null}
      {p.onToggleSplitReference ? (
        <button
          type="button"
          data-testid="chapter-toolbar-split-ref-btn"
          aria-pressed={Boolean(p.splitReferenceOpen)}
          onClick={p.onToggleSplitReference}
          title={t("editor.splitReference.toggleTitle")}
          className={`${secondaryBtn} inline-flex items-center gap-1 ${p.splitReferenceOpen ? "bg-accent font-medium" : ""}`}
        >
          <Columns2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{t("editor.splitReference.toggleLabel")}</span>
        </button>
      ) : null}
      {p.onOpenShortcuts ? (
        <button
          type="button"
          data-testid="chapter-toolbar-shortcuts-btn"
          onClick={p.onOpenShortcuts}
          aria-label={t("editor.shortcuts.toolbarTitle")}
          title={t("editor.shortcuts.toolbarTitle")}
          className={secondaryBtn}
        >
          <Keyboard className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        </button>
      ) : null}

      {/* 槽位 3：Base UI 更多操作弹层收纳低频工具 */}
      <ChapterToolbarExpandedMoreMenu p={p} />
    </div>
  )
}

function ChapterToolbarStatusRow({
  visibleSaveStatus,
  selectionActionPending,
  onCancelSelectionAction,
  onCopyReingestReceipt,
}: Pick<
  ChapterToolbarHeaderProps,
  "visibleSaveStatus" | "selectionActionPending" | "onCancelSelectionAction" | "onCopyReingestReceipt"
>) {
  const { t } = useTranslation()
  return (
    <div className="mt-1 flex flex-wrap items-center justify-end gap-2 text-right min-w-0">
      {selectionActionPending ? (
        <button
          type="button"
          onClick={onCancelSelectionAction}
          className="shrink-0 rounded border border-border px-2 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {t("preview.cancel")}
        </button>
      ) : null}
      <span role="status" aria-atomic="true" className="min-w-0 break-words text-xs text-muted-foreground">
        {visibleSaveStatus}
      </span>
      {onCopyReingestReceipt ? (
        <button
          type="button"
          onClick={onCopyReingestReceipt}
          className="shrink-0 rounded border border-border px-2 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {t("novel.chapter.copyReingestReceipt")}
        </button>
      ) : null}
    </div>
  )
}

export function ChapterToolbarHeader(props: ChapterToolbarHeaderProps) {
  const { t } = useTranslation()
  // BLOCKING-8：直接订阅 store，零修改 ChapterToolbarHeaderProps 接口
  const finalChapterSave = useWikiStore((s) => s.finalChapterSave)
  const selectedFile = useWikiStore((s) => s.selectedFile)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const focusMode = useWikiStore((s) => Boolean(s?.focusMode))
  const isBlockedByReview = Boolean(
    finalChapterSave?.phase === "blocked_by_review" &&
      selectedFile &&
      normalizePath(finalChapterSave.filePath) === normalizePath(selectedFile),
  )
  const hasStatusRow = Boolean(props.visibleSaveStatus || props.selectionActionPending || props.onCopyReingestReceipt)
  return (
    <div className={focusMode ? "border-b border-border/50 px-3 py-1" : "border-b px-3 py-1.5"}>
      <div ref={props.toolbarRef} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <ChapterTitleInput p={props} focusMode={focusMode} />
        <div className="relative ml-auto flex shrink-0 items-center justify-end gap-1">
          {(focusMode || props.chapterToolbarCompact) && props.hasChapterToolbarActions ? (
            <ChapterToolbarCompactMenu p={props} />
          ) : null}
          {!focusMode && !props.chapterToolbarCompact ? <ChapterToolbarExpandedActions p={props} /> : null}
          <button
            type="button"
            aria-label={t("novel.preview.closePreview")}
            onClick={props.onClosePreview}
            className="shrink-0 rounded p-1 text-muted-foreground hover:bg-accent"
          >
            <X className="h-3.5 w-3.5 shrink-0" />
          </button>
        </div>
      </div>
      {hasStatusRow ? (
        <ChapterToolbarStatusRow
          visibleSaveStatus={props.visibleSaveStatus}
          selectionActionPending={props.selectionActionPending}
          onCancelSelectionAction={props.onCancelSelectionAction}
          onCopyReingestReceipt={props.onCopyReingestReceipt}
        />
      ) : null}
      {isBlockedByReview ? (
        <div
          role="alert"
          data-testid="chapter-review-blocked-banner"
          className="mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
        >
          <span className="flex items-center gap-1.5 font-medium">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            {t("novel.chapter.reviewBlockedBannerTitle")}
          </span>
          <button
            type="button"
            data-testid="chapter-go-review-center"
            onClick={() => setActiveView?.("reviewCenter")}
            className="shrink-0 rounded border border-destructive/50 bg-background px-2 py-0.5 text-xs font-medium text-destructive hover:bg-destructive/10"
          >
            {t("novel.chapter.goReviewCenter")}
          </button>
        </div>
      ) : null}
      {props.showInspector && !focusMode ? (
        <InspectorPanel
          projectPath={props.inspectorProjectPath}
          chapterId={props.inspectorChapterId}
          refreshKey={props.inspectorRefreshKey}
        />
      ) : null}
    </div>
  )
}
