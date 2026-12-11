import { useCallback, useEffect, useLayoutEffect, useRef } from "react"
import { Editor, rootCtx, defaultValueCtx } from "@milkdown/kit/core"
import type { Ctx } from "@milkdown/kit/ctx"
import * as milkdownUtils from "@milkdown/kit/utils"
import { commonmark } from "@milkdown/kit/preset/commonmark"
import { gfm } from "@milkdown/kit/preset/gfm"
import { history } from "@milkdown/kit/plugin/history"
import { listener, listenerCtx } from "@milkdown/kit/plugin/listener"
import { math } from "@milkdown/plugin-math"
import { nord } from "@milkdown/theme-nord"
import { Milkdown, MilkdownProvider, useEditor } from "@milkdown/react"
import "katex/dist/katex.min.css"
import milkdownNordCss from "@milkdown/theme-nord/style.css?inline"
import { useWikiStore } from "@/stores/wiki-store"
import { useEditorUnsavedSignal } from "@/components/layout/use-unsaved-close-guard"
import { logger, toErrorMessage } from "@/lib/utils"

export interface MilkdownWysiwygEditorProps {
  content: string
  onSave: (markdown: string) => void
}

const MILKDOWN_STYLE_ATTR = "data-qmai-milkdown-theme"

function ensureMilkdownNordLayerStyles(): void {
  if (typeof document === "undefined" || !milkdownNordCss) return
  if (document.head.querySelector(`style[${MILKDOWN_STYLE_ATTR}="nord"]`)) return
  const style = document.createElement("style")
  style.setAttribute(MILKDOWN_STYLE_ATTR, "nord")
  // 严格保持原 src/index.css 中 layer(milkdown-theme) 的级联层级，防止覆盖 QMAI 语义主题令牌
  style.textContent = `@layer milkdown-theme {\n${milkdownNordCss}\n}`
  document.head.appendChild(style)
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

function MilkdownEditorInner({ content, onSave }: MilkdownWysiwygEditorProps) {
  const dataVersion = useWikiStore((s) => s?.dataVersion ?? 0)
  const { markDirty } = useEditorUnsavedSignal(dataVersion)

  const onSaveRef = useRef(onSave)
  onSaveRef.current = onSave
  const markDirtyRef = useRef(markDirty)
  markDirtyRef.current = markDirty

  const initialContentRef = useRef(content)
  const lastEmittedMarkdownRef = useRef(content)
  // 记录已对齐的序列化基线，避免未编辑直接卸载时因序列化格式差异误触发 onSave。
  const lastSerializedBaselineRef = useRef<string | null>(null)
  const isSyncingExternalRef = useRef(false)

  const emitMarkdownIfChanged = useCallback((latestMarkdown: string | null) => {
    if (latestMarkdown === null || isSyncingExternalRef.current) return
    const baseline = lastSerializedBaselineRef.current ?? lastEmittedMarkdownRef.current
    if (latestMarkdown === baseline) return
    lastEmittedMarkdownRef.current = latestMarkdown
    lastSerializedBaselineRef.current = latestMarkdown
    markDirtyRef.current()
    onSaveRef.current(latestMarkdown)
  }, [])

  const editorHandle = useEditor(
    (root) =>
      Editor.make()
        .config(nord)
        .config((ctx) => {
          ctx.set(rootCtx, root)
          ctx.set(defaultValueCtx, initialContentRef.current)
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
            markDirtyRef.current()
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
        .use(commonmark)
        .use(gfm)
        .use(math)
        .use(history)
        .use(listener),
    [],
  )

  const getEditorRef = useRef(editorHandle?.get)
  getEditorRef.current = editorHandle?.get
  const isLoading = Boolean(editorHandle?.loading)

  // @milkdown/plugin-listener 默认 200ms 防抖并在 destroy 时仅 cancel 不 flush；
  // 卸载阶段在子组件 <Milkdown /> 的 useEffect(editor.destroy) 之前同步刷出未落盘的尾部编辑。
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
      // flush=true 重建 EditorState 并初始化 listener 基线，避免外部内容同步回声触发 onSave。
      editor.action(milkdownUtils.replaceAll(content, true))
      lastSerializedBaselineRef.current = readEditorMarkdown(editor) ?? content
    } finally {
      isSyncingExternalRef.current = false
    }
  }, [content, isLoading])

  return <Milkdown />
}

export function MilkdownWysiwygEditor({ content, onSave }: MilkdownWysiwygEditorProps) {
  useEffect(() => {
    ensureMilkdownNordLayerStyles()
  }, [])

  return (
    <MilkdownProvider>
      <MilkdownEditorInner content={content} onSave={onSave} />
    </MilkdownProvider>
  )
}

export default MilkdownWysiwygEditor
