// SPDX-License-Identifier: MIT
// Milkdown ProseMirror rich-text surface with REV2-017 unmount/blur flush and mock-safe namespace imports.

import { useCallback, useEffect, useLayoutEffect, useRef, type KeyboardEvent as ReactKeyboardEvent } from "react"
import * as milkdownCore from "@milkdown/kit/core"
import type { Editor } from "@milkdown/kit/core"
import type { Ctx } from "@milkdown/kit/ctx"
import * as milkdownUtils from "@milkdown/kit/utils"
import * as milkdownCommonmark from "@milkdown/kit/preset/commonmark"
import { gfm } from "@milkdown/kit/preset/gfm"
import { history } from "@milkdown/kit/plugin/history"
import { listener, listenerCtx } from "@milkdown/kit/plugin/listener"
import * as milkdownMath from "@milkdown/plugin-math"
import { nord } from "@milkdown/theme-nord"
import { Milkdown, MilkdownProvider, useEditor } from "@milkdown/react"
import "katex/dist/katex.min.css"
import { isImeComposing } from "@/lib/keyboard-utils"
import { logger, toErrorMessage } from "@/lib/utils"

export type MilkdownFormatId = "heading2" | "bold" | "italic" | "list"

export interface MilkdownRichHandle {
  applyFormat: (id: MilkdownFormatId) => boolean
  insertMarkdown: (markdown: string) => boolean
  insertText?: (text: string) => boolean
}

export interface MilkdownProseMirrorSurfaceProps {
  content: string
  readOnly: boolean
  onSave: (markdown: string) => void
  onChange?: (markdown: string) => void
  onMarkDirty?: () => void
  onSaveShortcut: () => void
  onHandleReady?: (handle: MilkdownRichHandle | null) => void
  onSlashKey?: () => void
  slashOpen?: boolean
  onSlashKeyDown?: (e: ReactKeyboardEvent<HTMLDivElement>) => boolean
  onSlashCompositionEnd?: (committedText: string) => void
}

function resolveGetMarkdownMacro(): (typeof milkdownUtils.getMarkdown) | null {
  if (!Object.prototype.hasOwnProperty.call(milkdownUtils, "getMarkdown")) return null
  return typeof milkdownUtils.getMarkdown === "function" ? milkdownUtils.getMarkdown : null
}

function readMarkdownFromCtx(ctx: Ctx | null | undefined): string | null {
  const getMarkdownMacro = resolveGetMarkdownMacro()
  if (!ctx || !getMarkdownMacro) return null
  try {
    const markdown = getMarkdownMacro()(ctx)
    return typeof markdown === "string" ? markdown : null
  } catch (err) {
    logger.warn("MilkdownWysiwygEditor", "failed to serialize markdown from editor ctx", {
      error: toErrorMessage(err),
    })
    return null
  }
}

function readEditorMarkdown(editor: Editor | undefined): string | null {
  const getMarkdownMacro = resolveGetMarkdownMacro()
  if (!editor || typeof editor.action !== "function" || !getMarkdownMacro) return null
  if (editor.status !== undefined && editor.status !== "Created") return null
  try {
    const markdown = editor.action(getMarkdownMacro())
    return typeof markdown === "string" ? markdown : null
  } catch (err) {
    logger.warn("MilkdownWysiwygEditor", "failed to serialize markdown from editor instance", {
      error: toErrorMessage(err),
    })
    return null
  }
}

function isCursorAtSlashTriggerPosition(): boolean {
  if (typeof window === "undefined" || typeof window.getSelection !== "function") {
    return true
  }
  const sel = window.getSelection()
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return true
  const anchor = sel.anchorNode
  if (!anchor || anchor.nodeType !== 3) return true
  const offset = sel.anchorOffset
  if (offset <= 0) return true
  return /\s/.test((anchor.textContent ?? "").charAt(offset - 1))
}

function configureOptionalRichPlugins(ctx: Ctx, readOnly: boolean): void {
  const hasEditorViewOpts =
    "editorViewOptionsCtx" in milkdownCore && milkdownCore.editorViewOptionsCtx !== undefined
  if (hasEditorViewOpts && typeof ctx.update === "function") {
    ctx.update(milkdownCore.editorViewOptionsCtx, (prev) => ({
      ...prev,
      editable: () => !readOnly,
    }))
  }
  const hasKatexOpts =
    "katexOptionsCtx" in milkdownMath && milkdownMath.katexOptionsCtx !== undefined
  if (hasKatexOpts && typeof ctx.set === "function") {
    ctx.set(milkdownMath.katexOptionsCtx.key, {
      throwOnError: false,
      strict: false,
    })
  }
}

function executeMilkdownFormat(editor: Editor, id: MilkdownFormatId): boolean {
  if (!("callCommand" in milkdownUtils) || typeof milkdownUtils.callCommand !== "function") {
    return false
  }
  const callCmd = milkdownUtils.callCommand
  switch (id) {
    case "bold":
      if (!("toggleStrongCommand" in milkdownCommonmark) || !milkdownCommonmark.toggleStrongCommand) return false
      editor.action(callCmd(milkdownCommonmark.toggleStrongCommand.key))
      return true
    case "italic":
      if (!("toggleEmphasisCommand" in milkdownCommonmark) || !milkdownCommonmark.toggleEmphasisCommand) return false
      editor.action(callCmd(milkdownCommonmark.toggleEmphasisCommand.key))
      return true
    case "heading2":
      if (!("wrapInHeadingCommand" in milkdownCommonmark) || !milkdownCommonmark.wrapInHeadingCommand) return false
      editor.action(callCmd(milkdownCommonmark.wrapInHeadingCommand.key, 2))
      return true
    case "list":
      if (!("wrapInBulletListCommand" in milkdownCommonmark) || !milkdownCommonmark.wrapInBulletListCommand) return false
      editor.action(callCmd(milkdownCommonmark.wrapInBulletListCommand.key))
      return true
  }
}

function insertLiteralTextIntoEditor(editor: Editor | undefined, text: string): boolean {
  if (!editor || typeof editor.action !== "function") return false
  try {
    if ("editorViewCtx" in milkdownCore && milkdownCore.editorViewCtx !== undefined) {
      let inserted = false
      editor.action((ctx) => {
        const view = ctx.get(milkdownCore.editorViewCtx)
        if (view) {
          view.dispatch(view.state.tr.insertText(text))
          inserted = true
        }
      })
      if (inserted) return true
    }
    if ("insert" in milkdownUtils && typeof milkdownUtils.insert === "function") {
      editor.action(milkdownUtils.insert(text))
      return true
    }
    return false
  } catch (err) {
    logger.warn("MilkdownWysiwygEditor", "failed to insert literal text", {
      error: toErrorMessage(err),
    })
    return false
  }
}

function removeCommittedImeTextFromEditor(editor: Editor | undefined, text: string): void {
  if (!text || !editor || typeof editor.action !== "function") return
  if (!("editorViewCtx" in milkdownCore) || milkdownCore.editorViewCtx === undefined) return
  try {
    editor.action((ctx) => {
      const view = ctx.get(milkdownCore.editorViewCtx)
      if (!view) return
      const { from, to } = view.state.selection
      if (from !== to || from < text.length) return
      const preceding = view.state.doc.textBetween(from - text.length, from)
      if (preceding === text) {
        view.dispatch(view.state.tr.delete(from - text.length, from))
      }
    })
  } catch (err) {
    logger.warn("MilkdownWysiwygEditor", "failed to clear committed IME slash query text", {
      error: toErrorMessage(err),
    })
  }
}

function createMilkdownRichHandle(
  readOnly: boolean,
  getEditorRef: React.MutableRefObject<(() => Editor | undefined) | undefined>,
): MilkdownRichHandle {
  return {
    applyFormat(id) {
      if (readOnly) return false
      const editor = typeof getEditorRef.current === "function" ? getEditorRef.current() : undefined
      if (!editor || typeof editor.action !== "function") return false
      try {
        return executeMilkdownFormat(editor, id)
      } catch (err) {
        logger.warn("MilkdownWysiwygEditor", "failed to apply format command", {
          format: id,
          error: toErrorMessage(err),
        })
        return false
      }
    },
    insertMarkdown(markdown) {
      if (readOnly) return false
      if (!("insert" in milkdownUtils) || typeof milkdownUtils.insert !== "function") return false
      const editor = typeof getEditorRef.current === "function" ? getEditorRef.current() : undefined
      if (!editor || typeof editor.action !== "function") return false
      try {
        editor.action(milkdownUtils.insert(markdown))
        return true
      } catch (err) {
        logger.warn("MilkdownWysiwygEditor", "failed to insert markdown snippet", {
          error: toErrorMessage(err),
        })
        return false
      }
    },
    insertText(text) {
      if (readOnly) return false
      const editor = typeof getEditorRef.current === "function" ? getEditorRef.current() : undefined
      return insertLiteralTextIntoEditor(editor, text)
    },
  }
}

function MilkdownProseMirrorInner({
  content,
  readOnly,
  onSave,
  onChange,
  onMarkDirty,
  onHandleReady,
  editorGetterRef,
}: Pick<
  MilkdownProseMirrorSurfaceProps,
  "content" | "readOnly" | "onSave" | "onChange" | "onMarkDirty" | "onHandleReady"
> & {
  editorGetterRef: React.MutableRefObject<(() => Editor | undefined) | undefined>
}) {
  const onSaveRef = useRef(onSave)
  onSaveRef.current = onSave
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const markDirtyRef = useRef(onMarkDirty)
  markDirtyRef.current = onMarkDirty

  const initialContentRef = useRef(content)
  const lastEmittedMarkdownRef = useRef(content)
  const lastSerializedBaselineRef = useRef<string | null>(null)
  const isSyncingExternalRef = useRef(false)

  const emitMarkdownIfChanged = useCallback((latestMarkdown: string | null) => {
    if (latestMarkdown === null || isSyncingExternalRef.current) return
    const baseline = lastSerializedBaselineRef.current ?? lastEmittedMarkdownRef.current
    if (latestMarkdown === baseline) return
    lastEmittedMarkdownRef.current = latestMarkdown
    lastSerializedBaselineRef.current = latestMarkdown
    markDirtyRef.current?.()
    onChangeRef.current?.(latestMarkdown)
    onSaveRef.current(latestMarkdown)
  }, [])

  const editorHandle = useEditor(
    (root) =>
      milkdownCore.Editor.make()
        .config(nord)
        .config((ctx) => {
          ctx.set(milkdownCore.rootCtx, root)
          ctx.set(milkdownCore.defaultValueCtx, initialContentRef.current)
          configureOptionalRichPlugins(ctx, readOnly)
          const listenerManager = ctx.get(listenerCtx)
          listenerManager.markdownUpdated((_ctx, markdown) => {
            if (isSyncingExternalRef.current) {
              lastEmittedMarkdownRef.current = markdown
              lastSerializedBaselineRef.current = markdown
              return
            }
            if (markdown === lastSerializedBaselineRef.current) {
              lastEmittedMarkdownRef.current = markdown
              return
            }
            lastEmittedMarkdownRef.current = markdown
            lastSerializedBaselineRef.current = markdown
            markDirtyRef.current?.()
            onChangeRef.current?.(markdown)
            onSaveRef.current(markdown)
          })
          listenerManager.mounted?.((mountedCtx) => {
            const initialSerialized = readMarkdownFromCtx(mountedCtx)
            if (initialSerialized !== null && lastSerializedBaselineRef.current === null) {
              lastSerializedBaselineRef.current = initialSerialized
            }
          })
          listenerManager.blur?.((blurCtx) => {
            emitMarkdownIfChanged(readMarkdownFromCtx(blurCtx))
          })
        })
        .use(milkdownCommonmark.commonmark)
        .use(gfm)
        .use(milkdownMath.math)
        .use(history)
        .use(listener),
    [readOnly],
  )

  const getEditorRef = useRef(editorHandle?.get)
  getEditorRef.current = editorHandle?.get
  editorGetterRef.current = editorHandle?.get
  const isLoading = Boolean(editorHandle?.loading)

  // @milkdown/plugin-listener defaults to 200ms debounce and cancels without flushing on destroy;
  // flush any trailing edit synchronously in useLayoutEffect before <Milkdown /> destroys the editor.
  useLayoutEffect(() => {
    return () => {
      const editor = typeof getEditorRef.current === "function" ? getEditorRef.current() : undefined
      emitMarkdownIfChanged(readEditorMarkdown(editor))
    }
  }, [emitMarkdownIfChanged])

  useEffect(() => {
    if (isLoading) return
    if (content === lastEmittedMarkdownRef.current) return
    const editor = typeof getEditorRef.current === "function" ? getEditorRef.current() : undefined
    if (!editor) return
    lastEmittedMarkdownRef.current = content
    isSyncingExternalRef.current = true
    try {
      // flush=true rebuilds EditorState and resets listener baseline to suppress echo saves.
      editor.action(milkdownUtils.replaceAll(content, true))
      lastSerializedBaselineRef.current = readEditorMarkdown(editor) ?? content
    } finally {
      isSyncingExternalRef.current = false
    }
  }, [content, isLoading])

  useEffect(() => {
    if (!onHandleReady) return
    onHandleReady(createMilkdownRichHandle(readOnly, getEditorRef))
    return () => {
      onHandleReady(null)
    }
  }, [onHandleReady, readOnly])

  return <Milkdown />
}

export function MilkdownProseMirrorSurface({
  content,
  readOnly,
  onSave,
  onChange,
  onMarkDirty,
  onSaveShortcut,
  onHandleReady,
  onSlashKey,
  slashOpen = false,
  onSlashKeyDown,
  onSlashCompositionEnd,
}: MilkdownProseMirrorSurfaceProps) {
  const editorGetterRef = useRef<(() => Editor | undefined) | undefined>(undefined)
  return (
    <div
      data-testid="milkdown-rich-surface"
      onKeyDownCapture={(e) => {
        if (isImeComposing(e)) return
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
          e.preventDefault()
          onSaveShortcut()
          return
        }
        if (slashOpen && onSlashKeyDown && onSlashKeyDown(e)) {
          return
        }
        if (
          !readOnly &&
          e.key === "/" &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.altKey &&
          onSlashKey &&
          isCursorAtSlashTriggerPosition()
        ) {
          e.preventDefault()
          onSlashKey()
        }
      }}
      onCompositionEnd={(e) => {
        if (!slashOpen || readOnly || !onSlashCompositionEnd) return
        const rawData = e.data ?? ""
        const committed = rawData.trim()
        if (!committed) return
        const editor = typeof editorGetterRef.current === "function" ? editorGetterRef.current() : undefined
        removeCommittedImeTextFromEditor(editor, rawData)
        onSlashCompositionEnd(committed)
      }}
      className="milkdown-editor-layer editorial-prose editorial-prose-sm min-h-[260px] max-w-none flex-1 overflow-auto p-4 text-sm leading-relaxed text-foreground focus-within:outline-none"
    >
      <MilkdownProvider>
        <MilkdownProseMirrorInner
          content={content}
          readOnly={readOnly}
          onSave={onSave}
          onChange={onChange}
          onMarkDirty={onMarkDirty}
          onHandleReady={onHandleReady}
          editorGetterRef={editorGetterRef}
        />
      </MilkdownProvider>
    </div>
  )
}
