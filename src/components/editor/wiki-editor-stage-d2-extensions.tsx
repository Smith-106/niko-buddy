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

import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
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
const CHAPTER_ROOT_DIRS = ["QM/chapters", "wiki/chapters", "chapters"] as const
const DRAFT_SUFFIX_RE = /(?:^|[-_.])draft\.md$|\.tmp$/i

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

function getParentDir(normalizedPath: string): string | null {
  const slash = normalizedPath.lastIndexOf("/")
  return slash > 0 ? normalizedPath.slice(0, slash) : null
}

function resolveProofreadSectionNodes(
  fileTree: readonly FileNode[],
  projectPath: string,
  currentPath: string | null,
): readonly FileNode[] {
  const normProject = normalizePath(projectPath).replace(/\/+$/, "")
  const normCurrent = currentPath ? normalizePath(currentPath) : null
  const candidateDirs = CHAPTER_ROOT_DIRS.map((rel) => `${normProject}/${rel}`)

  // 优先命中当前章节所属的标准章节目录（支持 QM/chapters、wiki/chapters、chapters）
  if (normCurrent) {
    for (const dir of candidateDirs) {
      if (normCurrent.startsWith(`${dir}/`)) {
        const nodes = findChaptersSectionNodes(fileTree, dir)
        if (nodes.length > 0) return nodes
      }
    }
    const parentDir = getParentDir(normCurrent)
    if (parentDir && parentDir !== normProject) {
      const parentNodes = findChaptersSectionNodes(fileTree, parentDir)
      if (parentNodes.length > 0) return parentNodes
    }
  }

  for (const dir of candidateDirs) {
    const nodes = findChaptersSectionNodes(fileTree, dir)
    if (nodes.length > 0) return nodes
  }
  return []
}

function collectProofreadChapters(nodes: readonly FileNode[]): ProofreadChapterItem[] {
  const seen = new Set<string>()
  const items: ProofreadChapterItem[] = []
  const visit = (list: readonly FileNode[]) => {
    for (const node of list) {
      if (node.is_dir) {
        if (Array.isArray(node.children)) visit(node.children)
        continue
      }
      if (!node.name.toLowerCase().endsWith(".md")) continue
      if (DRAFT_SUFFIX_RE.test(node.name)) continue
      const normPath = normalizePath(node.path)
      if (seen.has(normPath)) continue
      seen.add(normPath)
      const title = node.name.replace(/\.md$/i, "")
      const chapterNumber = parseChapterNumber(title) ?? undefined
      items.push({
        path: normPath,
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
  const prevProjectPathRef = useRef(projectPath)
  const fileTree = useWikiStore((s) => s?.fileTree ?? EMPTY_FILE_TREE)
  const setSelectedFile = useWikiStore((s) => s?.setSelectedFile)
  const dataVersion = useWikiStore((s) => s?.dataVersion ?? 0)
  const fileContentPath = useWikiStore((s) => s?.fileContentPath ?? null)
  const hasUnsavedChanges = useUnsavedRegistryDirty()

  // #209-10：切书或退出沉浸写作/清空当前章时自动退出校对阅读态，防止跨书残留
  useEffect(() => {
    const projectChanged = normalizePath(prevProjectPathRef.current) !== normalizePath(projectPath)
    prevProjectPathRef.current = projectPath
    if (projectChanged || !immersiveWriting || !currentPath) {
      setOpen(false)
    }
  }, [immersiveWriting, currentPath, projectPath])

  const chapters = useMemo(() => {
    if (!projectPath || !open) return []
    const sectionNodes = resolveProofreadSectionNodes(fileTree, projectPath, currentPath)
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

  return (
    <>
      {!activeProofread && immersiveWriting && currentPath ? (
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
      {/* 校对态仅隐藏而不卸载编辑器子树，防止 WritingTextarea 的脏标记与撤销栈被清零 */}
      <div
        className={activeProofread ? "hidden" : "flex min-h-0 flex-1 flex-col"}
        aria-hidden={activeProofread || undefined}
        data-testid="wiki-editor-edit-stage"
      >
        {children}
      </div>
      {activeProofread ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="wiki-editor-proofread-stage">
          <Suspense
            fallback={
              <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
                {t("common.loading")}
              </div>
            }
          >
            <DesktopProofreadReader
              key={projectPath}
              projectPath={projectPath}
              dataVersion={dataVersion}
              chapters={chapters}
              currentPath={currentPath}
              currentContent={currentContent}
              contentPath={fileContentPath}
              hasUnsavedChanges={hasUnsavedChanges}
              hostLoadsSelectedChapter
              onSelectChapter={handleSelectChapter}
              onExitToEdit={handleExit}
            />
          </Suspense>
        </div>
      ) : null}
    </>
  )
}
