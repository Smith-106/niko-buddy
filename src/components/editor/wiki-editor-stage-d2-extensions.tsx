// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * wiki-editor-stage-d2-extensions.tsx — D2 批次沉浸编辑器扩展薄壳：
 *   - #179 DesktopProofreadReader 纯阅读校对态与跨章无缝连读切换（React.lazy 按需加载）
 *
 * 严格约束：
 *   - 保护 `wiki-editor.tsx` 净增 <= 8 行（总行 <= 1188L），零修改 `WritingTextarea`；
 *   - 存在未保存脏稿时经 `hasUnsavedChanges` 保护，绝不静默丢弃或覆写脏稿；
 *   - 零静态导入 `src/lib/novel/canon/**`，零硬编码 CJK。
 */

import { Suspense, lazy, useCallback, useEffect, useMemo, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { BookOpen } from "lucide-react"
import { parseChapterNumber } from "@/lib/chapter-meta"
import { normalizePath } from "@/lib/path-utils"
import { useWikiStore } from "@/stores/wiki-store"
import { useUnsavedRegistryDirty } from "@/components/layout/use-unsaved-close-guard"
import type { FileNode } from "@/types/wiki"
import type { ProofreadChapterItem } from "./desktop-proofread-reader"

const DesktopProofreadReader = lazy(() =>
  import("./desktop-proofread-reader").then((m) => ({ default: m.DesktopProofreadReader })),
)

const EMPTY_FILE_TREE: FileNode[] = []

function findChaptersSectionNodes(nodes: readonly FileNode[], chaptersDir: string): readonly FileNode[] {
  for (const node of nodes) {
    if (!node.is_dir) continue
    const norm = normalizePath(node.path)
    if (norm === chaptersDir) {
      return node.children ?? []
    }
    if (chaptersDir.startsWith(`${norm}/`) && Array.isArray(node.children)) {
      const found = findChaptersSectionNodes(node.children, chaptersDir)
      if (found.length > 0) return found
    }
  }
  return []
}

function collectProofreadChapters(nodes: readonly FileNode[]): ProofreadChapterItem[] {
  const items: ProofreadChapterItem[] = []
  const visit = (list: readonly FileNode[]) => {
    for (const node of list) {
      if (node.is_dir) {
        if (Array.isArray(node.children)) visit(node.children)
        continue
      }
      if (!node.name.toLowerCase().endsWith(".md")) continue
      const title = node.name.replace(/\.md$/i, "")
      const chapterNumber = parseChapterNumber(title) ?? undefined
      items.push({
        path: normalizePath(node.path),
        title,
        ...(chapterNumber !== undefined ? { chapterNumber } : {}),
      })
    }
  }
  visit(nodes)
  return items.sort((a, b) => {
    if (a.chapterNumber !== undefined && b.chapterNumber !== undefined && a.chapterNumber !== b.chapterNumber) {
      return a.chapterNumber - b.chapterNumber
    }
    if (a.chapterNumber !== undefined && b.chapterNumber === undefined) return -1
    if (a.chapterNumber === undefined && b.chapterNumber !== undefined) return 1
    return a.title.localeCompare(b.title)
  })
}

export function WikiEditorStageD2Extensions({
  immersiveWriting,
  projectPath,
  currentPath,
  currentContent,
  children,
}: {
  readonly immersiveWriting: boolean
  readonly projectPath: string
  readonly currentPath: string | null
  readonly currentContent: string
  readonly children: ReactNode
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const fileTree = useWikiStore((s) => s?.fileTree ?? EMPTY_FILE_TREE)
  const setSelectedFile = useWikiStore((s) => s?.setSelectedFile)
  const hasUnsavedChanges = useUnsavedRegistryDirty()

  useEffect(() => {
    if (!immersiveWriting || !currentPath) {
      setOpen(false)
    }
  }, [immersiveWriting, currentPath])

  const chapters = useMemo(() => {
    if (!projectPath || !open) return []
    const chaptersDir = `${normalizePath(projectPath)}/wiki/chapters`
    const sectionNodes = findChaptersSectionNodes(fileTree, chaptersDir)
    const collected = collectProofreadChapters(sectionNodes)
    if (collected.length > 0 || !currentPath) return collected
    const normCurrent = normalizePath(currentPath)
    const fileName = normCurrent.slice(normCurrent.lastIndexOf("/") + 1).replace(/\.md$/i, "")
    return [{ path: normCurrent, title: fileName || t("editor.proofreadReader.untitledChapter") }]
  }, [currentPath, fileTree, open, projectPath, t])

  const handleSelectChapter = useCallback(
    (chapterPath: string) => {
      setSelectedFile?.(chapterPath)
    },
    [setSelectedFile],
  )

  const handleExit = useCallback(
    (targetPath?: string) => {
      if (targetPath && (!currentPath || normalizePath(targetPath) !== normalizePath(currentPath))) {
        setSelectedFile?.(targetPath)
      }
      setOpen(false)
    },
    [currentPath, setSelectedFile],
  )

  const activeProofread = immersiveWriting && Boolean(currentPath) && open
  if (activeProofread) {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="wiki-editor-proofread-stage">
        <Suspense
          fallback={
            <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
              {t("common.loading")}
            </div>
          }
        >
          <DesktopProofreadReader
            chapters={chapters}
            currentPath={currentPath}
            currentContent={currentContent}
            hasUnsavedChanges={hasUnsavedChanges}
            onSelectChapter={handleSelectChapter}
            onExitToEdit={handleExit}
          />
        </Suspense>
      </div>
    )
  }

  return (
    <>
      {immersiveWriting && currentPath ? (
        <button
          type="button"
          data-testid="wiki-editor-proofread-toggle"
          onClick={() => setOpen(true)}
          title={t("editor.proofreadReader.enterTitle")}
          className="absolute right-3 top-3 z-10 inline-flex items-center gap-1 rounded-md border border-border/60 bg-background/90 px-2 py-1 text-xs text-muted-foreground elevation-1 transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t("editor.proofreadReader.enterLabel")}</span>
        </button>
      ) : null}
      {children}
    </>
  )
}
