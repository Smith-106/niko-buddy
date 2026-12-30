// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import {
  Suspense,
  lazy,
  useEffect,
  useState,
  type CompositionEvent,
  type KeyboardEvent,
  type MouseEvent,
  type MutableRefObject,
  type RefObject,
} from "react"
import { useTranslation } from "react-i18next"
import { SlidersHorizontal } from "lucide-react"
import { WikilinkAutocompletePopover } from "@/components/editor/wikilink-autocomplete"
import { SlashCommandMenu } from "@/components/editor/slash-command-menu"
import type { useWritingAutocompleteOverlays } from "@/components/editor/use-editor-slash-commands"
import { EditorInlineAiBar, type SelectionTransformOptions, type useEditorInlineAi } from "./editor-inline-ai-bar"
import type { ChapterBodySelection, ChapterSelectionAction } from "@/lib/chapter-selection"
import type { FloatingToolbarPosition } from "./selection-toolbar-position"
import { useEntityAsofHud } from "./use-entity-asof-hud"
import { useEditorTypography } from "./use-editor-typography"
import { useEditorTypographyStore } from "@/stores/editor-typography-store"
import { useWikiStore } from "@/stores/wiki-store"

const EntityAsofHud = lazy(() =>
  import("./entity-asof-hud").then((m) => ({ default: m.EntityAsofHud })),
)
const PaperTypographyPopover = lazy(() =>
  import("./paper-typography-popover").then((m) => ({ default: m.PaperTypographyPopover })),
)

function SelectionFloatingToolbar({
  selection,
  toolbarPosition,
  selectionActionDisabled,
  onTriggerAction,
  onOpenInlineAi,
}: {
  selection: ChapterBodySelection
  toolbarPosition: FloatingToolbarPosition
  selectionActionDisabled: boolean
  onTriggerAction: (action: ChapterSelectionAction, activeSelection: ChapterBodySelection) => void
  onOpenInlineAi: (activeSelection: ChapterBodySelection) => void
}) {
  const { t } = useTranslation()
  return (
    <div
      data-selection-toolbar="true"
      data-placement={toolbarPosition.placement}
      className="fixed z-20 flex items-center gap-1 rounded-full border border-border/80 bg-popover/95 px-2 py-1 text-popover-foreground elevation-3 backdrop-blur"
      style={{
        top: toolbarPosition.top,
        left: toolbarPosition.left,
        transform: toolbarPosition.placement === "below" ? "translate(-50%, 0)" : "translate(-50%, -100%)",
      }}
    >
      <button
        type="button"
        disabled={selectionActionDisabled}
        className="rounded-full px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => onTriggerAction("polish", selection)}
      >{t("editor.selectionToolbar.polish")}</button>
      <button
        type="button"
        disabled={selectionActionDisabled}
        className="rounded-full px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => onTriggerAction("de-ai", selection)}
        aria-label={t("editor.selectionToolbar.deAi")}
      >
        {t("editor.selectionToolbar.deAi")}
      </button>
      <button
        type="button"
        data-testid="selection-toolbar-custom-rewrite"
        disabled={selectionActionDisabled}
        className="rounded-full px-2 py-1 text-xs font-medium text-primary transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => onOpenInlineAi(selection)}
        title={t("editor.selectionToolbar.customRewriteTitle")}
      >
        {t("editor.selectionToolbar.customRewrite")}
      </button>
    </div>
  )
}

export function WritingTextareaOverlays({
  selection,
  toolbarPosition,
  selectionActionDisabled,
  onSelectionAction,
  onTriggerSelectionAction,
  inlineAi,
  overlays,
}: {
  selection: ChapterBodySelection | null
  toolbarPosition: FloatingToolbarPosition | null
  selectionActionDisabled: boolean
  onSelectionAction?: (
    action: ChapterSelectionAction,
    selection: ChapterBodySelection,
    options?: SelectionTransformOptions,
  ) => void
  onTriggerSelectionAction: (
    action: ChapterSelectionAction,
    activeSelection: ChapterBodySelection,
    handler: (
      action: ChapterSelectionAction,
      selection: ChapterBodySelection,
      options?: SelectionTransformOptions,
    ) => void,
  ) => void
  inlineAi: ReturnType<typeof useEditorInlineAi>
  overlays: ReturnType<typeof useWritingAutocompleteOverlays>
}) {
  const { wikilink, slash } = overlays
  return (
    <>
      {selection && toolbarPosition && onSelectionAction && !inlineAi.isOpen ? (
        <SelectionFloatingToolbar
          selection={selection}
          toolbarPosition={toolbarPosition}
          selectionActionDisabled={selectionActionDisabled}
          onTriggerAction={(action, activeSelection) =>
            onTriggerSelectionAction(action, activeSelection, onSelectionAction)
          }
          onOpenInlineAi={(activeSelection) => inlineAi.openForSelection(activeSelection, toolbarPosition)}
        />
      ) : null}
      <EditorInlineAiBar controller={inlineAi} disabled={selectionActionDisabled} />
      {wikilink.isOpen && wikilink.position ? (
        <WikilinkAutocompletePopover
          candidates={wikilink.candidates}
          activeIndex={wikilink.activeIndex}
          query={wikilink.query}
          position={wikilink.position}
          onSelect={wikilink.insertCandidate}
          onHoverIndex={wikilink.setActiveIndex}
          onDismiss={wikilink.dismiss}
        />
      ) : null}
      {!wikilink.isOpen && slash.isOpen && slash.position ? (
        <SlashCommandMenu
          commands={slash.commands}
          activeIndex={slash.activeIndex}
          query={slash.query}
          position={slash.position}
          onSelect={slash.executeCommand}
          onHoverIndex={slash.setActiveIndex}
          onDismiss={slash.dismiss}
        />
      ) : null}
    </>
  )
}

export function useWikiEditorStageD1Extensions(params: {
  projectPath: string
  filePath?: string | null
  text: string
  textareaRef: RefObject<HTMLTextAreaElement | null>
  composingRef: MutableRefObject<boolean>
  dataVersion: number
}) {
  const [typographyOpen, setTypographyOpen] = useState(false)
  const chapterTargetChars = useWikiStore((s) => s?.novelConfig?.chapterTargetChars)

  useEffect(() => {
    useEditorTypographyStore.getState().hydrateFromStorage()
  }, [])

  const asofHud = useEntityAsofHud({
    projectPath: params.projectPath,
    text: params.text,
    filePath: params.filePath,
    textareaRef: params.textareaRef,
    enabled: Boolean(params.projectPath),
    dataVersion: params.dataVersion,
  })

  const typography = useEditorTypography({
    projectPath: params.projectPath,
    filePath: params.filePath,
    text: params.text,
    textareaRef: params.textareaRef,
    targetChars: chapterTargetChars,
    isComposingRef: params.composingRef,
  })

  return { asofHud, typography, typographyOpen, setTypographyOpen }
}

type StageD1ExtensionsController = ReturnType<typeof useWikiEditorStageD1Extensions>

export function buildD1TextareaEventProps(
  inputHandlers: {
    onCompositionStart: (e: CompositionEvent<HTMLTextAreaElement>) => void
    onCompositionEnd: (e: CompositionEvent<HTMLTextAreaElement>) => void
    onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void
  },
  d1: StageD1ExtensionsController,
  onAfterKeyUp: () => void,
) {
  return {
    onCompositionStart: (e: CompositionEvent<HTMLTextAreaElement>) => {
      inputHandlers.onCompositionStart(e)
      d1.typography.editorEventHandlers.onCompositionStart(e)
    },
    onCompositionEnd: (e: CompositionEvent<HTMLTextAreaElement>) => {
      inputHandlers.onCompositionEnd(e)
      d1.typography.editorEventHandlers.onCompositionEnd(e)
    },
    onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (d1.asofHud.handleKeyDown(e)) return
      d1.typography.editorEventHandlers.onKeyDown(e)
      inputHandlers.onKeyDown(e)
    },
    onKeyUp: (e: KeyboardEvent<HTMLTextAreaElement>) => {
      d1.typography.editorEventHandlers.onKeyUp(e)
      onAfterKeyUp()
    },
    onPaste: () => {
      d1.typography.editorEventHandlers.onPaste()
    },
    onMouseMove: (e: MouseEvent<HTMLTextAreaElement>) => {
      d1.asofHud.handleMouseMove(e)
    },
    onMouseLeave: () => {
      d1.asofHud.handleMouseLeave()
    },
  }
}

export function WikiEditorStageD1Extensions({
  projectPath,
  d1,
}: {
  readonly projectPath: string
  readonly d1: StageD1ExtensionsController
}) {
  const { t } = useTranslation()
  const { dailyNetWords, chapterGoal, isImePaused } = d1.typography
  const signedNet = dailyNetWords.netWords > 0 ? `+${dailyNetWords.netWords}` : String(dailyNetWords.netWords)

  return (
    <>
      <div className="mb-2 flex justify-end">
        <div
          data-testid="paper-typography-status-capsule"
          className="relative inline-flex items-center gap-2 rounded-full border border-border/70 bg-background/90 px-2.5 py-0.5 text-[0.6875rem] text-muted-foreground"
        >
          <span
            data-testid="writing-daily-net-words"
            title={
              dailyNetWords.pastedChars > 0
                ? t("editor.paperTypography.pastedTooltip", {
                    pasted: dailyNetWords.pastedChars,
                  })
                : undefined
            }
          >
            {t("editor.paperTypography.capsuleDailyNet", {
              count: signedNet,
            })}
          </span>
          <span className="text-border">|</span>
          <span data-testid="writing-chapter-goal-progress" className="font-mono tabular-nums">
            {chapterGoal.currentWords}/{chapterGoal.targetChars} ({chapterGoal.percent}%)
          </span>
          <button
            type="button"
            data-testid="paper-typography-trigger"
            aria-expanded={d1.typographyOpen}
            onClick={() => d1.setTypographyOpen((prev) => !prev)}
            className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-foreground transition-colors hover:bg-accent"
          >
            <SlidersHorizontal className="h-3 w-3" aria-hidden="true" />
            <span>{t("editor.paperTypography.triggerLabel")}</span>
          </button>
          {d1.typographyOpen ? (
            <div className="absolute right-0 top-full z-30 mt-1.5">
              <Suspense fallback={null}>
                <PaperTypographyPopover
                  open={d1.typographyOpen}
                  onOpenChange={d1.setTypographyOpen}
                  dailyNetWords={dailyNetWords}
                  chapterGoal={chapterGoal}
                  isImePaused={isImePaused}
                  hideTrigger
                />
              </Suspense>
            </div>
          ) : null}
        </div>
      </div>

      {d1.asofHud.hudState.open && projectPath ? (
        <Suspense fallback={null}>
          <EntityAsofHud
            state={d1.asofHud.hudState}
            projectPath={projectPath}
            onClose={d1.asofHud.closeHud}
            onMouseEnter={d1.asofHud.handleCardMouseEnter}
            onMouseLeave={d1.asofHud.handleCardMouseLeave}
          />
        </Suspense>
      ) : null}
    </>
  )
}
