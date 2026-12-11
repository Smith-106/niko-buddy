import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { DiffEditor, type DiffOnMount } from "@monaco-editor/react"
import { configureMonaco } from "@/lib/novel/tools"
import { isDarkEffectiveTheme, readEffectiveThemeFromDocument } from "@/lib/theme-utils"

// P0-15：loader.config 全局 once，多实例/多路由不再重复初始化。
let monacoConfiguredOnce = false

function resolveMonacoTheme(): "vs" | "vs-dark" {
  return isDarkEffectiveTheme(readEffectiveThemeFromDocument()) ? "vs-dark" : "vs"
}

export interface MonacoDiffEditorProps {
  original: string
  modified: string
  language?: string
  height?: number
  readOnly?: boolean
  onModifiedChange?: (text: string) => void
}

/**
 * Monaco 差异编辑器封装（RPC-2 / TASK-004）。
 * 渲染 original ↔ modified 的可编辑 diff（左右分栏），供 de-ai 预览与
 * review finding 改写对比复用，并实时同步 QMAI 6 主题（含 .deep-blue 深色适配）。
 */
export function MonacoDiffEditor({
  original,
  modified,
  language = "markdown",
  height = 480,
  readOnly = false,
  onModifiedChange,
}: MonacoDiffEditorProps) {
  const configured = useRef(false)
  const [monacoTheme, setMonacoTheme] = useState<"vs" | "vs-dark">(resolveMonacoTheme)
  // P0-2：onDidChangeModelContent 返回的 disposable 必须显式释放，否则
  // model 重建/组件卸载时旧监听器残留导致内存泄漏。
  const contentDisposable = useRef<{ dispose(): void } | null>(null)
  const onModifiedChangeRef = useRef(onModifiedChange)
  onModifiedChangeRef.current = onModifiedChange
  useEffect(() => {
    if (monacoConfiguredOnce) {
      configured.current = true
      return
    }
    if (!configured.current) {
      configureMonaco()
      configured.current = true
      monacoConfiguredOnce = true
    }
  }, [])
  useEffect(() => {
    setMonacoTheme(resolveMonacoTheme())
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return
    const observer = new MutationObserver(() => setMonacoTheme(resolveMonacoTheme()))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] })
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    return () => {
      contentDisposable.current?.dispose()
      contentDisposable.current = null
    }
  }, [])

  const handleMount = useCallback<DiffOnMount>((editor) => {
    const modifiedEditor = editor.getModifiedEditor()
    contentDisposable.current?.dispose()
    contentDisposable.current = modifiedEditor.onDidChangeModelContent(() => {
      onModifiedChangeRef.current?.(modifiedEditor.getValue())
    })
  }, [])

  const editorOptions = useMemo(
    () => ({
      readOnly,
      renderSideBySide: true,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
    }),
    [readOnly],
  )

  return (
    <DiffEditor
      original={original}
      modified={modified}
      language={language}
      height={height}
      theme={monacoTheme}
      onMount={handleMount}
      options={editorOptions}
    />
  )
}
