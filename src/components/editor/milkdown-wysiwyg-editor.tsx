import { useEffect, useRef } from "react"
import { Editor, rootCtx, defaultValueCtx } from "@milkdown/kit/core"
import { replaceAll } from "@milkdown/kit/utils"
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

function MilkdownEditorInner({ content, onSave }: MilkdownWysiwygEditorProps) {
  const dataVersion = useWikiStore((s) => s?.dataVersion ?? 0)
  const { markDirty } = useEditorUnsavedSignal(dataVersion)

  const onSaveRef = useRef(onSave)
  onSaveRef.current = onSave
  const markDirtyRef = useRef(markDirty)
  markDirtyRef.current = markDirty

  const initialContentRef = useRef(content)
  const lastEmittedMarkdownRef = useRef(content)
  const isSyncingExternalRef = useRef(false)

  const editorHandle = useEditor(
    (root) =>
      Editor.make()
        .config(nord)
        .config((ctx) => {
          ctx.set(rootCtx, root)
          ctx.set(defaultValueCtx, initialContentRef.current)
          ctx.get(listenerCtx).markdownUpdated((_ctx, markdown) => {
            lastEmittedMarkdownRef.current = markdown
            if (isSyncingExternalRef.current) return
            markDirtyRef.current()
            onSaveRef.current(markdown)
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

  useEffect(() => {
    if (isLoading) return
    if (content === lastEmittedMarkdownRef.current) return
    const editor = typeof getEditorRef.current === "function" ? getEditorRef.current() : undefined
    if (!editor) return
    lastEmittedMarkdownRef.current = content
    isSyncingExternalRef.current = true
    try {
      // flush=true 重建 EditorState 并初始化 listener 基线，避免外部内容同步回声触发 onSave。
      editor.action(replaceAll(content, true))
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
