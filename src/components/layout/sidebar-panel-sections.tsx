// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import type { Dispatch, RefObject, SetStateAction } from "react"
import type { TFunction } from "i18next"
import { ChevronDown, Plus, RefreshCw, Sparkles, Wand2, type LucideIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { PanelHeaderWithHelp } from "@/components/layout/panel-header-with-help"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { buildChapterTotalWordCountLabel } from "@/lib/chapter-display"
import { isImeComposing } from "@/lib/keyboard-utils"
import { MemoryCenterListButton } from "./sidebar-panels"

export interface SidebarResolvedLabels {
  batchExtract: string
  importChapterMenu: string
  importWholeTxt: string
  importOutlineMenu: string
  chapterImportDecisionTitle: string
  chapterImportDecisionDesc: (count: number) => string
  chapterImportDecisionHint: string
  cancelImport: string
  importAsDraft: string
  importAsFinalOnly: string
  importAsFinalAndExtract: string
}

export interface MemoryCenterSidebarEntry {
  key: string
  label: string
  count: number
  icon: LucideIcon
  disabled: boolean
}

interface SidebarMemoryCenterViewProps {
  entries: MemoryCenterSidebarEntry[]
  hasData: boolean
  memoryLoading: boolean
  memoryError: string | null
  selectedEntry: string | null
  t: TFunction
  onRefresh: () => void
  onSelectEntry: (key: string) => void
}

/** 渲染小说模式下的记忆中心侧栏列表。 */
export function SidebarMemoryCenterView({
  entries,
  hasData,
  memoryLoading,
  memoryError,
  selectedEntry,
  t,
  onRefresh,
  onSelectEntry,
}: SidebarMemoryCenterViewProps) {
  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center justify-between border-b px-3 py-2">
        <div className="flex items-center gap-1.5 text-sm font-semibold">
          <PanelHeaderWithHelp title={t("novel.memoryCenter.title")} helpKey="memory" />
        </div>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="h-8 w-8"
          onClick={onRefresh}
          disabled={memoryLoading}
          title={t("novel.memoryCenter.refresh")}
          aria-label={t("novel.memoryCenter.refresh")}
        >
          <RefreshCw className={`h-4 w-4 ${memoryLoading ? "animate-spin" : ""}`} />
        </Button>
      </div>

      <div className="scroll-fade-bottom subtle-scroll flex-1 overflow-y-auto px-2 py-3 pb-5">
        {memoryError ? (
          <div className="mb-3 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {memoryError}
          </div>
        ) : null}

        {memoryLoading && !hasData ? (
          <div className="flex items-center justify-center py-6 text-xs text-muted-foreground">
            <RefreshCw className="mr-2 h-3.5 w-3.5 animate-spin" />
            {t("novel.memoryCenter.loading")}
          </div>
        ) : (
          <div className="space-y-2">
            {entries.map((entry) => (
              <MemoryCenterListButton
                key={entry.key}
                label={entry.label}
                count={entry.count}
                selected={selectedEntry === entry.key}
                icon={entry.icon}
                disabled={entry.disabled}
                onClick={() => onSelectEntry(entry.key)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

interface SidebarHeaderBarProps {
  isChapter: boolean
  hasProject: boolean
  creating: boolean
  sidebarTotalWordCount: number | null
  sidebarWordCountFailed: number
  chapterImporting: boolean
  chapterImportMenuOpen: boolean
  setChapterImportMenuOpen: Dispatch<SetStateAction<boolean>>
  chapterImportMenuRef: RefObject<HTMLDivElement | null>
  outlineImporting: boolean
  outlineImportMenuOpen: boolean
  setOutlineImportMenuOpen: Dispatch<SetStateAction<boolean>>
  outlineImportMenuRef: RefObject<HTMLDivElement | null>
  labels: SidebarResolvedLabels
  t: TFunction
  onOpenIncubator: () => void
  onOpenBatchExtract: () => void
  onImportChapterFiles: () => void
  onImportChapterFolder: () => void
  onImportWholeTxtNovel: () => void
  onImportOutlineFiles: () => void
  onImportOutlineFolder: () => void
  onClickCreate: () => void
  onSwitchTreeMode?: (mode: "chapter" | "outline") => void
  onQuickOpenWorld?: () => void
  onQuickOpenWorkstation?: () => void
}

/** 渲染章节或大纲导入下拉菜单。 */
function SidebarImportDropdown({
  menuRef,
  open,
  setOpen,
  importing,
  ariaLabel,
  widthClass,
  t,
  items,
}: {
  menuRef: RefObject<HTMLDivElement | null>
  open: boolean
  setOpen: Dispatch<SetStateAction<boolean>>
  importing: boolean
  ariaLabel: string
  widthClass: string
  t: TFunction
  items: ReadonlyArray<{ label: string; onClick: () => void }>
}) {
  return (
    <div ref={menuRef} className="relative">
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="h-7 px-1.5 text-xs"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        disabled={importing}
      >
        {importing ? t("sources.importing") : t("sources.import")}
        <ChevronDown className={`ml-0.5 h-3.5 w-3.5 transition-transform duration-150 ${open ? "rotate-180" : ""}`} />
      </Button>
      {open ? (
        <div
          role="menu"
          aria-label={ariaLabel}
          className={`absolute right-0 top-full z-20 mt-1 ${widthClass} rounded-md border bg-popover py-1 text-xs text-popover-foreground elevation-3`}
        >
          {items.map((item) => (
            <button key={item.label} type="button" role="menuitem" className="block w-full px-3 py-1.5 text-left hover:bg-accent" onClick={item.onClick}>
              {item.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}

/** 渲染章节/大纲侧栏两行面板头（标题与总字数 + 动作与导入下拉菜单）。 */
export function SidebarHeaderBar(props: SidebarHeaderBarProps) {
  const { isChapter, labels, t } = props
  return (
    <div className="flex shrink-0 flex-col border-b px-2.5 py-2">
      <div className="flex min-w-0 items-center gap-1.5">
        <div className="flex min-w-0 items-center gap-1 text-sm font-semibold whitespace-nowrap">
          <PanelHeaderWithHelp
            title={isChapter ? t("sidebar.knowledge") : t("sidebar.files")}
            helpKey={isChapter ? "chapter" : "outline"}
            helpTitle={t(isChapter ? "sidebar.chapterHelpTitle" : "sidebar.outlineHelpTitle")}
          />
        </div>
        {isChapter && props.sidebarTotalWordCount !== null ? (
          <div className="shrink-0 whitespace-nowrap rounded-md border border-border/70 bg-muted px-1.5 py-0.5 text-xs font-medium tabular-nums text-foreground">
            {buildChapterTotalWordCountLabel(props.sidebarTotalWordCount)}
            {props.sidebarWordCountFailed > 0 ? (
              <span role="note" className="text-xs font-normal text-muted-foreground">
                {t("sidebar.wordCountFailedSuffix", { count: props.sidebarWordCountFailed })}
              </span>
            ) : null}
          </div>
        ) : null}
        <button
          type="button"
          onClick={props.onClickCreate}
          className="ml-auto inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          title={isChapter ? t("sidebar.newChapter") : t("sidebar.newOutline")}
          aria-label={isChapter ? t("sidebar.newChapter") : t("sidebar.newOutline")}
          disabled={props.creating || props.outlineImporting || props.chapterImporting}
        >
          <Plus className="h-4 w-4" />
        </button>
      </div>
      {props.onSwitchTreeMode && (
        <div
          data-testid="sidebar-quick-bridges"
          className="mt-1.5 flex items-center gap-1 border-b border-border/55 pb-1.5 text-xs"
        >
          <div className="inline-flex rounded-md border border-border/70 bg-muted/40 p-0.5">
            <button
              type="button"
              data-testid="sidebar-switch-chapters"
              aria-pressed={isChapter}
              onClick={() => props.onSwitchTreeMode?.("chapter")}
              className={`inline-flex h-6 items-center rounded px-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                isChapter ? "bg-card font-semibold text-foreground" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {t("sidebar.switchChapters")}
            </button>
            <button
              type="button"
              data-testid="sidebar-switch-outlines"
              aria-pressed={!isChapter}
              onClick={() => props.onSwitchTreeMode?.("outline")}
              className={`inline-flex h-6 items-center rounded px-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                !isChapter ? "bg-card font-semibold text-foreground" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {t("sidebar.switchOutlines")}
            </button>
          </div>
          {props.onQuickOpenWorld && (
            <button
              type="button"
              data-testid="sidebar-bridge-world"
              onClick={props.onQuickOpenWorld}
              className="ml-auto inline-flex h-6 items-center rounded-md px-1.5 text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {t("sidebar.quickWorldLibrary")}
            </button>
          )}
          {props.onQuickOpenWorkstation && (
            <button
              type="button"
              data-testid="sidebar-bridge-workstation"
              onClick={props.onQuickOpenWorkstation}
              className="inline-flex h-6 items-center rounded-md px-1.5 text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {t("sidebar.quickWorkstation")}
            </button>
          )}
        </div>
      )}
      <div className="mt-1.5 flex flex-wrap items-center gap-1">
        {isChapter ? (
          <>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 shrink-0 gap-1 border-kind-purple/30 px-1.5 text-xs text-kind-purple hover:bg-kind-purple/10 dark:text-kind-purple"
              onClick={props.onOpenIncubator}
              title={t("sidebar.incubatorTitle")}
            >
              <Wand2 className="h-3.5 w-3.5 shrink-0" />
              <span>{t("sidebar.incubatorShort")}</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="sidebar-batch-extract-button"
              className="h-7 shrink-0 gap-1 px-1.5 text-xs"
              onClick={props.onOpenBatchExtract}
              disabled={!props.hasProject}
              title={t("extract.batchEntry")}
            >
              <Sparkles className="h-3.5 w-3.5 shrink-0" />
              <span>{labels.batchExtract}</span>
            </Button>
            <SidebarImportDropdown
              menuRef={props.chapterImportMenuRef}
              open={props.chapterImportMenuOpen}
              setOpen={props.setChapterImportMenuOpen}
              importing={props.chapterImporting}
              ariaLabel={labels.importChapterMenu}
              widthClass="w-40"
              t={t}
              items={[
                { label: t("sources.importFiles"), onClick: props.onImportChapterFiles },
                { label: t("sidebar.importFolder"), onClick: props.onImportChapterFolder },
                { label: labels.importWholeTxt, onClick: props.onImportWholeTxtNovel },
              ]}
            />
          </>
        ) : (
          <SidebarImportDropdown
            menuRef={props.outlineImportMenuRef}
            open={props.outlineImportMenuOpen}
            setOpen={props.setOutlineImportMenuOpen}
            importing={props.outlineImporting}
            ariaLabel={labels.importOutlineMenu}
            widthClass="w-28"
            t={t}
            items={[
              { label: t("sources.importFiles"), onClick: props.onImportOutlineFiles },
              { label: t("sources.importFolder"), onClick: props.onImportOutlineFolder },
            ]}
          />
        )}
      </div>
    </div>
  )
}

interface SidebarInlineCreateBarProps {
  inputTitle: string
  inputPlaceholder: string
  creating: boolean
  t: TFunction
  onChangeTitle: (value: string) => void
  onSubmit: () => void
  onCancel: () => void
}

/** 渲染内联新建大纲 / 卷 / 文件夹输入条。 */
export function SidebarInlineCreateBar({
  inputTitle,
  inputPlaceholder,
  creating,
  t,
  onChangeTitle,
  onSubmit,
  onCancel,
}: SidebarInlineCreateBarProps) {
  return (
    <div className="flex items-center gap-1 border-b px-2 py-1">
      <input
        type="text"
        value={inputTitle}
        onChange={(event) => onChangeTitle(event.target.value)}
        onKeyDown={(event) => {
          if (isImeComposing(event)) return
          if (event.key === "Enter" && inputTitle.trim()) {
            onSubmit()
          } else if (event.key === "Escape") {
            onCancel()
          }
        }}
        placeholder={inputPlaceholder}
        className="flex-1 rounded-md border bg-background px-2 py-1 text-xs outline-none focus:ring-1 focus:ring-ring"
        autoFocus
        disabled={creating}
      />
      <button
        type="button"
        onClick={onSubmit}
        disabled={!inputTitle.trim() || creating}
        className="rounded-md bg-primary px-2 py-1 text-xs text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
      >
        {creating ? "..." : t("sidebar.create")}
      </button>
      <button
        type="button"
        onClick={onCancel}
        className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:text-foreground"
      >
        {t("common.cancel")}
      </button>
    </div>
  )
}

export interface SidebarMemoryDecisionRequest {
  kind: "chapter" | "outline"
  count: number
  sourceSummary?: string
}

interface SidebarMemoryDecisionDialogProps {
  request: SidebarMemoryDecisionRequest | null
  labels: SidebarResolvedLabels
  t: TFunction
  onDecision: (choice: "cancel" | "draft" | "final-only" | "final-and-batch-extract" | "import-only" | "extract") => void
}

/** 渲染章节/大纲导入后的状态与记忆提取决策对话框。 */
export function SidebarMemoryDecisionDialog({
  request,
  labels,
  t,
  onDecision,
}: SidebarMemoryDecisionDialogProps) {
  return (
    <Dialog
      open={Boolean(request)}
      onOpenChange={(open) => {
        if (!open) onDecision("cancel")
      }}
    >
      <DialogContent className="sm:max-w-md">
        {request?.kind === "chapter" ? (
          <>
            <DialogHeader>
              <DialogTitle>{labels.chapterImportDecisionTitle}</DialogTitle>
              <DialogDescription>
                {request.sourceSummary ?? labels.chapterImportDecisionDesc(request.count)}
              </DialogDescription>
            </DialogHeader>
            <div className="rounded-md bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
              {labels.chapterImportDecisionHint}
            </div>
            <DialogFooter className="flex-wrap gap-2">
              <Button type="button" variant="outline" onClick={() => onDecision("cancel")}>
                {labels.cancelImport}
              </Button>
              <Button type="button" variant="secondary" onClick={() => onDecision("draft")}>
                {labels.importAsDraft}
              </Button>
              <Button type="button" variant="secondary" onClick={() => onDecision("final-only")}>
                {labels.importAsFinalOnly}
              </Button>
              <Button type="button" onClick={() => onDecision("final-and-batch-extract")}>
                {labels.importAsFinalAndExtract}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>{t("novel.outlineImport.extractMemory")}</DialogTitle>
              <DialogDescription>
                {t("sidebar.outlineMemoryDecisionDesc", { count: request?.count ?? 0 })}
              </DialogDescription>
            </DialogHeader>
            <div className="rounded-md bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
              {t("sidebar.outlineMemoryDecisionHint")}
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onDecision("cancel")}>
                {t("sidebar.cancelImport")}
              </Button>
              <Button type="button" variant="secondary" onClick={() => onDecision("import-only")}>
                {t("sidebar.importOnly")}
              </Button>
              <Button type="button" onClick={() => onDecision("extract")}>
                {t("sidebar.extractMemoryAction")}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
