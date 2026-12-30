// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * draft-cherry-pick-dialog.tsx — `.qm-drafts/` 多稿血缘树与段落级 Cherry-Pick 拼装台弹窗（#189.1）。
 *
 * 独立 React.lazy chunk：
 * - 零静态引入 `src/lib/novel/canon/**`；
 * - 仅经 `@/lib/novel/chapter` 公开 barrel 调用血缘树、段落拆分、拼装与 `commitCherryPickAsPendingDraft`；
 * - 提交时严格走 Draft-first（仅经 `writeDraft` 生成新 `pending` 待审草稿，绝不覆写正式章）。
 */

import { useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { ArrowDown, ArrowUp, CheckSquare, GitBranch, Layers, Square, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  assembleCherryPickedDraft,
  buildDraftLineageTree,
  commitCherryPickAsPendingDraft,
  splitDraftIntoParagraphs,
  type CherryPickSelection,
  type CommitCherryPickDeps,
  type CommitCherryPickResult,
  type DraftLineageNode,
} from "@/lib/novel/chapter"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import { logger, toErrorMessage } from "@/lib/utils"

export interface DraftCherryPickDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectPath: string
  chapterName: string
  drafts: readonly ChapterDraft[]
  commitDeps?: CommitCherryPickDeps
  onDraftCreated?: (result: CommitCherryPickResult) => void
}

function flattenLineageNodes(nodes: readonly DraftLineageNode[]): DraftLineageNode[] {
  const flat: DraftLineageNode[] = []
  const stack: DraftLineageNode[] = [...nodes].reverse()
  while (stack.length > 0) {
    const node = stack.pop()!
    flat.push(node)
    for (let i = node.children.length - 1; i >= 0; i -= 1) {
      stack.push(node.children[i]!)
    }
  }
  return flat
}

function formatDraftLabel(draft: ChapterDraft): string {
  const round = draft.revisionRound !== undefined ? `R${draft.revisionRound}` : "R0"
  const shortId = draft.id.length > 16 ? `${draft.id.slice(0, 16)}…` : draft.id
  const chapter = draft.chapterName?.trim()
  return chapter ? `${round} · ${chapter} · ${shortId}` : `${round} · ${shortId}`
}

function selectionKey(sel: CherryPickSelection): string {
  return `${sel.draftId}::${sel.paragraphIndex}`
}

interface LineageTreePaneProps {
  nodes: readonly DraftLineageNode[]
  activeIds: readonly string[]
  primaryParentId: string | null
  onToggleCompare: (draftId: string) => void
  onSelectPrimaryParent: (draftId: string) => void
}

function LineageTreePane({
  nodes,
  activeIds,
  primaryParentId,
  onToggleCompare,
  onSelectPrimaryParent,
}: LineageTreePaneProps) {
  const { t } = useTranslation()
  const flatNodes = useMemo(() => flattenLineageNodes(nodes), [nodes])
  const activeSet = useMemo(() => new Set(activeIds), [activeIds])

  return (
    <section
      data-testid="cherry-pick-lineage-tree"
      className="flex min-h-0 flex-col gap-2 rounded-lg border border-border bg-muted/20 p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <GitBranch className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          {t("editor.cherryPick.lineageTreeTitle", { count: flatNodes.length })}
        </h3>
        <span className="text-[0.6875rem] text-muted-foreground">{t("editor.cherryPick.maxCompareHint")}</span>
      </div>

      {flatNodes.length === 0 ? (
        <p className="py-6 text-center text-xs text-muted-foreground">{t("editor.cherryPick.emptyDrafts")}</p>
      ) : (
        <ul className="flex max-h-72 flex-col gap-1.5 overflow-y-auto pr-1">
          {flatNodes.map((node) => {
            const isActive = activeSet.has(node.draft.id)
            const isPrimary = primaryParentId === node.draft.id
            const indentPx = Math.min(node.depth, 5) * 14
            return (
              <li key={node.draft.id} style={{ paddingLeft: `${indentPx}px` }}>
                <div
                  data-testid={`cherry-pick-tree-node-${node.draft.id}`}
                  data-depth={node.depth}
                  className={`flex flex-col gap-1 rounded-md border px-2 py-1.5 text-xs transition-colors ${
                    isActive
                      ? "border-primary/60 bg-primary/10 text-foreground"
                      : "border-border/60 bg-background text-muted-foreground hover:bg-muted/40"
                  }`}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <button
                      type="button"
                      data-testid={`cherry-pick-compare-btn-${node.draft.id}`}
                      title={formatDraftLabel(node.draft)}
                      onClick={() => onToggleCompare(node.draft.id)}
                      className="min-w-0 flex-1 truncate text-left font-medium text-foreground"
                    >
                      {formatDraftLabel(node.draft)}
                    </button>
                    <button
                      type="button"
                      data-testid={`cherry-pick-parent-btn-${node.draft.id}`}
                      onClick={() => onSelectPrimaryParent(node.draft.id)}
                      className={`shrink-0 rounded px-1.5 py-0.5 text-[0.625rem] font-medium ${
                        isPrimary
                          ? "bg-primary text-primary-foreground"
                          : "border border-border bg-muted/40 text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {isPrimary ? t("editor.cherryPick.primaryParentBadge") : t("editor.cherryPick.setPrimaryParent")}
                    </button>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-[0.6875rem] text-muted-foreground">
                    <span>{t("editor.cherryPick.statusLabel", { status: node.draft.status })}</span>
                    {node.parentId
                      ? <span>{t("editor.cherryPick.parentDraftLabel", { parentId: node.parentId.slice(0, 12) })}</span>
                      : <span>{t("editor.cherryPick.rootDraftLabel")}</span>}
                    {node.cycleBroken ? <span className="text-amber-600">{t("editor.cherryPick.cycleBrokenBadge")}</span> : null}
                    {node.missingParentId ? <span className="text-amber-600">{t("editor.cherryPick.missingParentBadge")}</span> : null}
                  </div>
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

interface ParagraphColumnProps {
  draft: ChapterDraft
  orderByKey: ReadonlyMap<string, number>
  onToggleParagraph: (draftId: string, paragraphIndex: number) => void
  onPickAllFromDraft: (draft: ChapterDraft) => void
}

function ParagraphColumn({
  draft,
  orderByKey,
  onToggleParagraph,
  onPickAllFromDraft,
}: ParagraphColumnProps) {
  const { t } = useTranslation()
  const segments = useMemo(() => splitDraftIntoParagraphs(draft.content), [draft.content])

  return (
    <div
      data-testid={`cherry-pick-column-${draft.id}`}
      className="flex min-h-0 flex-col gap-2 rounded-lg border border-border bg-background p-2.5"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/60 pb-1.5">
        <span className="truncate text-xs font-semibold text-foreground">
          {t("editor.cherryPick.columnHeader", { label: formatDraftLabel(draft), count: segments.length })}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 px-2 text-[0.6875rem]"
          onClick={() => onPickAllFromDraft(draft)}
          disabled={segments.length === 0}
        >
          {t("editor.cherryPick.pickAll")}
        </Button>
      </div>

      {segments.length === 0 ? (
        <p className="py-4 text-center text-xs text-muted-foreground">{t("editor.cherryPick.emptyContent")}</p>
      ) : (
        <ul className="flex max-h-72 flex-col gap-1.5 overflow-y-auto pr-1">
          {segments.map((seg) => {
            const key = `${draft.id}::${seg.index}`
            const order = orderByKey.get(key)
            const picked = order !== undefined
            return (
              <li key={key}>
                <button
                  type="button"
                  data-testid={`cherry-pick-toggle-${draft.id}-${seg.index}`}
                  aria-pressed={picked}
                  onClick={() => onToggleParagraph(draft.id, seg.index)}
                  className={`flex w-full items-start gap-2 rounded-md border p-2 text-left text-xs transition-colors ${
                    picked
                      ? "border-primary bg-primary/10 text-foreground"
                      : "border-border/60 bg-muted/15 text-foreground hover:bg-muted/40"
                  }`}
                >
                  {picked ? (
                    <CheckSquare className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                  ) : (
                    <Square className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  )}
                  <span className="min-w-0 flex-1 space-y-1">
                    <span className="flex items-center justify-between gap-2 text-[0.6875rem] text-muted-foreground">
                      <span>{t("editor.cherryPick.paragraphMeta", { index: seg.index + 1, chars: seg.charCount })}</span>
                      {picked ? (
                        <span className="rounded bg-primary px-1.5 py-0.5 text-[0.625rem] font-medium text-primary-foreground">
                          #{order + 1}
                        </span>
                      ) : null}
                    </span>
                    <span className="line-clamp-3 block whitespace-pre-wrap text-foreground">
                      {seg.text}
                    </span>
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

interface AssemblyPreviewPaneProps {
  selections: readonly CherryPickSelection[]
  draftsById: ReadonlyMap<string, ChapterDraft>
  previewContent: string
  paragraphCount: number
  totalChars: number
  onMoveSelection: (index: number, delta: -1 | 1) => void
  onRemoveSelection: (index: number) => void
  onClearSelections: () => void
}

function AssemblyPreviewPane({
  selections,
  draftsById,
  previewContent,
  paragraphCount,
  totalChars,
  onMoveSelection,
  onRemoveSelection,
  onClearSelections,
}: AssemblyPreviewPaneProps) {
  const { t } = useTranslation()
  return (
    <section
      data-testid="cherry-pick-preview"
      className="flex min-h-0 flex-col gap-2 rounded-lg border border-border bg-muted/20 p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <Layers className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          {t("editor.cherryPick.previewTitle", { paragraphs: paragraphCount, chars: totalChars })}
        </h3>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 px-2 text-[0.6875rem]"
          onClick={onClearSelections}
          disabled={selections.length === 0}
        >
          {t("editor.cherryPick.clearSelections")}
        </Button>
      </div>

      {selections.length > 0 ? (
        <ul className="flex max-h-28 flex-col gap-1 overflow-y-auto pr-1">
          {selections.map((sel, idx) => {
            const draft = draftsById.get(sel.draftId)
            return (
              <li
                key={`${selectionKey(sel)}-${idx}`}
                className="flex items-center justify-between gap-2 rounded border border-border/60 bg-background px-2 py-1 text-[0.6875rem]"
              >
                <span className="min-w-0 truncate text-foreground">
                  {t("editor.cherryPick.selectionItem", {
                    order: idx + 1,
                    draft: draft ? formatDraftLabel(draft) : sel.draftId,
                    index: sel.paragraphIndex + 1,
                  })}
                </span>
                <span className="flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    aria-label={t("editor.cherryPick.moveUpAria")}
                    data-testid={`cherry-pick-move-up-${idx}`}
                    disabled={idx === 0}
                    onClick={() => onMoveSelection(idx, -1)}
                    className="rounded p-0.5 text-muted-foreground hover:bg-muted disabled:opacity-30"
                  >
                    <ArrowUp className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    aria-label={t("editor.cherryPick.moveDownAria")}
                    data-testid={`cherry-pick-move-down-${idx}`}
                    disabled={idx === selections.length - 1}
                    onClick={() => onMoveSelection(idx, 1)}
                    className="rounded p-0.5 text-muted-foreground hover:bg-muted disabled:opacity-30"
                  >
                    <ArrowDown className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    aria-label={t("editor.cherryPick.removeAria")}
                    data-testid={`cherry-pick-remove-${idx}`}
                    onClick={() => onRemoveSelection(idx)}
                    className="rounded p-0.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </span>
              </li>
            )
          })}
        </ul>
      ) : null}

      <div
        data-testid="cherry-pick-preview-text"
        className="max-h-36 min-h-20 overflow-y-auto whitespace-pre-wrap rounded-md border border-border/60 bg-background p-2.5 text-xs leading-relaxed text-foreground"
      >
        {previewContent || t("editor.cherryPick.previewEmptyHint")}
      </div>
    </section>
  )
}

function useDraftCherryPickState(params: {
  open: boolean
  projectPath: string
  chapterName: string
  drafts: readonly ChapterDraft[]
  commitDeps?: CommitCherryPickDeps
  onDraftCreated?: (result: CommitCherryPickResult) => void
  onOpenChange: (open: boolean) => void
}) {
  const { open, projectPath, chapterName, drafts, commitDeps, onDraftCreated, onOpenChange } = params
  const lineage = useMemo(() => buildDraftLineageTree(drafts), [drafts])
  const draftsById = useMemo(() => new Map(drafts.map((d) => [d.id, d])), [drafts])
  const [activeDraftIds, setActiveDraftIds] = useState<string[]>([])
  const [primaryParentId, setPrimaryParentId] = useState<string | null>(null)
  const [selections, setSelections] = useState<CherryPickSelection[]>([])
  const [submitting, setSubmitting] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    const initialActive = lineage.orderedIds.slice(-2)
    setActiveDraftIds(initialActive)
    setPrimaryParentId(initialActive[initialActive.length - 1] ?? null)
    setSelections([])
    setErrorMessage(null)
  }, [open, lineage.orderedIds])

  const activeDrafts = useMemo(
    () => activeDraftIds.map((id) => draftsById.get(id)).filter((d): d is ChapterDraft => d !== undefined),
    [activeDraftIds, draftsById],
  )
  const assembly = useMemo(() => assembleCherryPickedDraft(drafts, selections), [drafts, selections])
  const orderByKey = useMemo(() => {
    const map = new Map<string, number>()
    selections.forEach((sel, idx) => map.set(selectionKey(sel), idx))
    return map
  }, [selections])

  const handleToggleCompare = (draftId: string) => {
    setActiveDraftIds((prev) => {
      if (prev.includes(draftId)) return prev.length > 1 ? prev.filter((id) => id !== draftId) : prev
      return prev.length >= 2 ? [prev[1]!, draftId] : [...prev, draftId]
    })
  }

  const handleToggleParagraph = (draftId: string, paragraphIndex: number) => {
    const key = `${draftId}::${paragraphIndex}`
    setSelections((prev) => {
      const exists = prev.some((item) => selectionKey(item) === key)
      return exists ? prev.filter((item) => selectionKey(item) !== key) : [...prev, { draftId, paragraphIndex }]
    })
    setErrorMessage(null)
  }

  const handlePickAllFromDraft = (draft: ChapterDraft) => {
    const segs = splitDraftIntoParagraphs(draft.content)
    setSelections(segs.map((seg) => ({ draftId: draft.id, paragraphIndex: seg.index })))
    setPrimaryParentId(draft.id)
    setErrorMessage(null)
  }

  const handleMoveSelection = (index: number, delta: -1 | 1) => {
    setSelections((prev) => {
      const target = index + delta
      if (target < 0 || target >= prev.length) return prev
      const next = [...prev]
      const current = next[index]!
      next[index] = next[target]!
      next[target] = current
      return next
    })
  }

  const handleRemoveSelection = (index: number) => {
    setSelections((prev) => prev.filter((_, idx) => idx !== index))
  }

  const handleSubmit = async () => {
    if (submitting || assembly.paragraphCount === 0) return
    setSubmitting(true)
    setErrorMessage(null)
    try {
      const result = await commitCherryPickAsPendingDraft(
        {
          projectPath,
          chapterName,
          drafts,
          selections,
          ...(primaryParentId ? { primaryParentDraftId: primaryParentId } : {}),
        },
        commitDeps,
      )
      onDraftCreated?.(result)
      onOpenChange(false)
    } catch (err) {
      const message = toErrorMessage(err)
      logger.warn("draft-cherry-pick-dialog", "commitCherryPickAsPendingDraft failed", { error: message })
      setErrorMessage(message)
    } finally {
      setSubmitting(false)
    }
  }

  return {
    lineage,
    draftsById,
    activeDraftIds,
    activeDrafts,
    primaryParentId,
    setPrimaryParentId,
    selections,
    setSelections,
    assembly,
    orderByKey,
    submitting,
    errorMessage,
    handleToggleCompare,
    handleToggleParagraph,
    handlePickAllFromDraft,
    handleMoveSelection,
    handleRemoveSelection,
    handleSubmit,
  }
}

export function DraftCherryPickDialog({
  open,
  onOpenChange,
  projectPath,
  chapterName,
  drafts,
  commitDeps,
  onDraftCreated,
}: DraftCherryPickDialogProps) {
  const { t } = useTranslation()
  const state = useDraftCherryPickState({
    open,
    projectPath,
    chapterName,
    drafts,
    commitDeps,
    onDraftCreated,
    onOpenChange,
  })

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="draft-cherry-pick-dialog" className="sm:max-w-5xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <GitBranch className="h-4 w-4 text-primary" aria-hidden="true" />
            {t("editor.cherryPick.title")}
          </DialogTitle>
          <DialogDescription>
            {t("editor.cherryPick.description", { chapter: chapterName })}
          </DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
          <div className="lg:col-span-4">
            <LineageTreePane
              nodes={state.lineage.roots}
              activeIds={state.activeDraftIds}
              primaryParentId={state.primaryParentId}
              onToggleCompare={state.handleToggleCompare}
              onSelectPrimaryParent={state.setPrimaryParentId}
            />
          </div>

          <div
            data-testid="cherry-pick-paragraph-columns"
            className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:col-span-8"
          >
            {state.activeDrafts.map((draft) => (
              <ParagraphColumn
                key={draft.id}
                draft={draft}
                orderByKey={state.orderByKey}
                onToggleParagraph={state.handleToggleParagraph}
                onPickAllFromDraft={state.handlePickAllFromDraft}
              />
            ))}
          </div>
        </div>

        <AssemblyPreviewPane
          selections={state.selections}
          draftsById={state.draftsById}
          previewContent={state.assembly.content}
          paragraphCount={state.assembly.paragraphCount}
          totalChars={state.assembly.totalChars}
          onMoveSelection={state.handleMoveSelection}
          onRemoveSelection={state.handleRemoveSelection}
          onClearSelections={() => state.setSelections([])}
        />

        {state.errorMessage ? (
          <p role="alert" data-testid="cherry-pick-error" className="text-xs text-destructive">
            {state.errorMessage}
          </p>
        ) : null}

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={state.submitting}>
            {t("editor.cherryPick.cancel")}
          </Button>
          <Button
            type="button"
            data-testid="cherry-pick-submit-btn"
            onClick={state.handleSubmit}
            disabled={state.submitting || state.assembly.paragraphCount === 0}
          >
            {state.submitting ? t("editor.cherryPick.submitting") : t("editor.cherryPick.submit")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
