// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useMemo, type Dispatch, type SetStateAction } from "react"
import type { TFunction } from "i18next"
import i18n, { getActiveLocale } from "@/i18n"
import { copyFile, deleteFile, fileExists, listDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { requestConfirm } from "@/lib/confirm-dialog"
import { normalizePath } from "@/lib/path-utils"
import { toast } from "@/lib/toast"
import { moveFileToTrash } from "@/lib/trash"
import { toErrorMessage } from "@/lib/utils"
import { makeChapterFileName, makeDefaultChapterTitle, makeSafeFileSlug } from "@/lib/wiki-filename"
import { syncWikiFtsAfterDelete, syncWikiFtsAfterWrite } from "@/lib/wiki-fts-sync"
import { useWikiStore } from "@/stores/wiki-store"
import type { FileNode, WikiProject } from "@/types/wiki"
import {
  cleanupDeletedSourceMemory,
  coordinateChapterDelete,
  coordinateChapterRelocation,
  coordinateChapterReorder,
  extractChapterNumberFromContent,
  extractPageOrderFromTitle,
  findNodeByPath,
  flattenAllFiles,
  flattenMdFiles,
  getChapterWriteCoordinator,
  getDirName,
  getRelocationFailureMessage,
  getUniquePagePath,
  isChapterPath,
  parsePageInfo,
  updatePageTitleContent,
  type CreateMenuState,
  type WikiPageInfo,
} from "./knowledge-tree-helpers"

export function syncMovedFts(projectPath: string | null | undefined, fromPath: string, toPath: string) {
  void syncWikiFtsAfterWrite(projectPath, [toPath])
  if (normalizePath(fromPath) !== normalizePath(toPath)) void syncWikiFtsAfterDelete(projectPath, [fromPath])
}

const WIKI_TREE_READ_CONCURRENCY = 12
const WIKI_PAGE_CACHE_LIMIT = 2000

interface CachedWikiPageEntry {
  mtimeMs: number
  info: WikiPageInfo | null
}

const wikiPageInfoCache = new Map<string, CachedWikiPageEntry>()

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workerCount = Math.min(Math.max(1, limit), items.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const currentIndex = nextIndex
        nextIndex += 1
        results[currentIndex] = await worker(items[currentIndex], currentIndex)
      }
    }),
  )
  return results
}

function setWikiPageCacheEntry(key: string, entry: CachedWikiPageEntry) {
  if (wikiPageInfoCache.has(key)) wikiPageInfoCache.delete(key)
  else if (wikiPageInfoCache.size >= WIKI_PAGE_CACHE_LIMIT) {
    const oldestKey = wikiPageInfoCache.keys().next().value
    if (oldestKey !== undefined) wikiPageInfoCache.delete(oldestKey)
  }
  wikiPageInfoCache.set(key, entry)
}

export async function loadWikiTreePages(projectPath: string): Promise<WikiPageInfo[]> {
  const normalizedProject = normalizePath(projectPath)
  const wikiDir = `${normalizedProject}/wiki`
  const wikiPrefix = `${wikiDir}/`
  try {
    // #126.6e: 优先复用 store 已加载的 fileTree，避免重复发 listDirectory IPC
    const storeTree = typeof useWikiStore.getState === "function" ? useWikiStore.getState()?.fileTree : undefined
    const existingWikiNode = Array.isArray(storeTree) ? findNodeByPath(storeTree, wikiDir) : undefined
    const wikiTree = existingWikiNode?.is_dir && Array.isArray(existingWikiNode.children)
      ? existingWikiNode.children
      : await listDirectory(wikiDir)
    // 受控并发读取 + mtime 缓存复用：避免 200+ 章瞬间打爆 IPC，同时严格保序回填。
    const pageFiles = flattenMdFiles(wikiTree).filter(
      (file) => file.name !== "index.md" && file.name !== "log.md",
    )
    const activePaths = new Set<string>()
    const resolvedPages = await mapWithConcurrency(
      pageFiles,
      WIKI_TREE_READ_CONCURRENCY,
      async (file): Promise<WikiPageInfo | null> => {
        const normalizedFilePath = normalizePath(file.path)
        activePaths.add(normalizedFilePath)
        const validMtimeMs = typeof file.mtime_ms === "number" && Number.isFinite(file.mtime_ms) && file.mtime_ms > 0
          ? file.mtime_ms
          : null
        if (validMtimeMs !== null) {
          const cached = wikiPageInfoCache.get(normalizedFilePath)
          if (cached && cached.mtimeMs === validMtimeMs) {
            return cached.info
          }
        }
        const read = await readFile(file.path).then(
          (content) => ({ ok: true as const, content }),
          (readError) => {
            console.warn("[KnowledgeTree] skip unreadable wiki page:", file.path, toErrorMessage(readError))
            wikiPageInfoCache.delete(normalizedFilePath)
            return { ok: false as const, content: "" }
          },
        )
        if (!read.ok) return null
        try {
          const info = parsePageInfo(file.path, file.name, read.content)
          if (validMtimeMs !== null) {
            setWikiPageCacheEntry(normalizedFilePath, { mtimeMs: validMtimeMs, info })
          }
          return info
        } catch (parseError) {
          console.warn("[KnowledgeTree] skip unparseable wiki page:", file.path, toErrorMessage(parseError))
          wikiPageInfoCache.delete(normalizedFilePath)
          return null
        }
      },
    )
    for (const cachedKey of wikiPageInfoCache.keys()) {
      if (cachedKey.startsWith(wikiPrefix) && !activePaths.has(cachedKey)) {
        wikiPageInfoCache.delete(cachedKey)
      }
    }
    const nextPages: WikiPageInfo[] = []
    for (const info of resolvedPages) {
      if (info) nextPages.push(info)
    }
    return nextPages
  } catch (error) {
    console.error("[KnowledgeTree] loadPages failed:", error)
    return []
  }
}

export interface UseKnowledgeTreeDerivedParams {
  projectPath: string | null | undefined
  filterType: "chapter" | "outline"
  pages: WikiPageInfo[]
  pendingPages: WikiPageInfo[]
  fileTree: FileNode[]
}

export function useKnowledgeTreeDerived(params: UseKnowledgeTreeDerivedParams) {
  const { projectPath, filterType, pages, pendingPages, fileTree } = params

  const pageInfoByPath = useMemo(() => {
    const map = new Map<string, WikiPageInfo>()
    for (const page of pages) {
      if (page.type === filterType) map.set(page.path, page)
    }
    for (const page of pendingPages) {
      if (page.type === filterType) map.set(normalizePath(page.path), page)
    }
    return map
  }, [filterType, pages, pendingPages])

  const effectivePages = useMemo(() => [...pageInfoByPath.values()], [pageInfoByPath])

  const sortedChapterPages = useMemo(() => {
    return effectivePages
      .filter((page): page is WikiPageInfo & { type: "chapter" } => page.type === "chapter")
      .sort((left, right) => {
        const leftOrder = left.chapterNumber ?? extractPageOrderFromTitle(left.title)
        const rightOrder = right.chapterNumber ?? extractPageOrderFromTitle(right.title)
        if (leftOrder !== null && rightOrder !== null && leftOrder !== rightOrder) return leftOrder - rightOrder
        if (leftOrder !== null && rightOrder === null) return -1
        if (leftOrder === null && rightOrder !== null) return 1
        return left.title.localeCompare(right.title, getActiveLocale())
      })
  }, [effectivePages])

  const sectionRootPath = useMemo(() => {
    if (!projectPath) return null
    return `${normalizePath(projectPath)}/wiki/${filterType === "chapter" ? "chapters" : "outlines"}`
  }, [filterType, projectPath])

  const sectionNodes = useMemo(() => {
    if (!sectionRootPath) return []
    const sectionNode = findNodeByPath(fileTree, sectionRootPath)
    return sectionNode?.children ?? []
  }, [fileTree, sectionRootPath])

  const volumeFolders = useMemo(() => {
    return sectionNodes.filter((node) => node.is_dir).map((node) => ({
      name: node.name,
      path: normalizePath(node.path),
    }))
  }, [sectionNodes])

  return { pageInfoByPath, effectivePages, sortedChapterPages, sectionNodes, volumeFolders }
}

export interface MovePageToVolumeParams {
  project: WikiProject
  normalizedSource: string
  destPath: string
  t: TFunction
  loadPages: () => Promise<void>
  setFileTree: (tree: FileNode[]) => void
  bumpDataVersion: () => void
  setSelectedFile: (path: string | null) => void
  setMoveMenuTarget: Dispatch<SetStateAction<string | null>>
  setPageMenu: Dispatch<SetStateAction<{ path: string; x: number; y: number } | null>>
}

function spliceSubtreeIntoFileTree(
  nodes: readonly FileNode[],
  targetDirPath: string,
  nextChildren: FileNode[],
): { tree: FileNode[]; replaced: boolean } {
  let replaced = false
  const nextTree = nodes.map((node) => {
    const normPath = normalizePath(node.path)
    if (node.is_dir && normPath === targetDirPath) {
      replaced = true
      return { ...node, children: nextChildren }
    }
    if (node.is_dir && Array.isArray(node.children) && targetDirPath.startsWith(`${normPath}/`)) {
      const nested = spliceSubtreeIntoFileTree(node.children, targetDirPath, nextChildren)
      if (nested.replaced) {
        replaced = true
        return { ...node, children: nested.tree }
      }
    }
    return node
  })
  return { tree: nextTree, replaced }
}

/**
 * #204.5：单章/单卷操作后仅局部刷新 `wiki` 子树并拼接回现有 `fileTree`，
 * 避免每次重命名/删章/移卷/重排都触发全项目 `listDirectory(projectPath)` 递归 stat 风暴。
 * 仅当现有 `fileTree` 尚未包含 `wiki` 目录节点时回退一次全项目列目录。
 */
export async function refreshKnowledgeTreeSubtree(
  projectPath: string,
  setFileTree: (tree: FileNode[]) => void,
): Promise<void> {
  const normalizedProject = normalizePath(projectPath).replace(/\/+$/, "")
  const wikiDir = `${normalizedProject}/wiki`
  const currentTree = useWikiStore.getState().fileTree
  const hasWikiNode = Array.isArray(currentTree) && findNodeByPath(currentTree, wikiDir)?.is_dir === true
  if (hasWikiNode) {
    const wikiChildren = await listDirectory(wikiDir)
    const spliced = spliceSubtreeIntoFileTree(currentTree, wikiDir, wikiChildren)
    if (spliced.replaced) {
      setFileTree(spliced.tree)
      return
    }
  }
  const tree = await listDirectory(normalizedProject)
  setFileTree(tree)
}

export async function movePageToVolumeCore(params: MovePageToVolumeParams): Promise<void> {
  const {
    project, normalizedSource, destPath, t, loadPages,
    setFileTree, bumpDataVersion, setSelectedFile, setMoveMenuTarget, setPageMenu,
  } = params

  const moveIntent = isChapterPath(normalizedSource)
    ? getChapterWriteCoordinator().captureIntent("tree-move", normalizedSource)
    : undefined

  if (await fileExists(destPath)) {
    toast.error(t("knowledgeTree.moveTargetExists"))
    return
  }

  try {
    if (isChapterPath(normalizedSource)) {
      const outcome = await coordinateChapterRelocation({
        kind: "tree-move",
        fromPath: normalizedSource,
        toPath: destPath,
        intent: moveIntent,
        rebindTaint: { projectPath: project.path },
        run: async ({ markRelocated }) => {
          await copyFile(normalizedSource, destPath)
          await deleteFile(normalizedSource)
          markRelocated()
          const currentSelected = useWikiStore.getState().selectedFile
          if (currentSelected !== null && normalizePath(currentSelected) === normalizedSource) {
            setSelectedFile(destPath)
          }
        },
      })
      if (outcome.status !== "committed") {
        toast.error(getRelocationFailureMessage(outcome.status))
        return
      }
    } else {
      await copyFile(normalizedSource, destPath)
      await deleteFile(normalizedSource)
      const currentSelected = useWikiStore.getState().selectedFile
      if (currentSelected !== null && normalizePath(currentSelected) === normalizedSource) {
        setSelectedFile(destPath)
      }
    }

    syncMovedFts(project.path, normalizedSource, destPath)
    await loadPages()
    await refreshKnowledgeTreeSubtree(project.path, setFileTree)
    bumpDataVersion()
  } catch (error) {
    console.error("[KnowledgeTree] move to volume failed:", error)
  } finally {
    setMoveMenuTarget(null)
    setPageMenu(null)
  }
}

export interface DeletePageParams {
  project: WikiProject
  pagePath: string
  armedPath: string | null
  filterType: "chapter" | "outline"
  selectedFile: string | null
  setArmedPath: Dispatch<SetStateAction<string | null>>
  setDeletingPath: Dispatch<SetStateAction<string | null>>
  setSelectedFile: (path: string | null) => void
  onRemovePendingPage?: (pagePath: string) => void
  loadPages: () => Promise<void>
  setFileTree: (tree: FileNode[]) => void
  bumpDataVersion: () => void
}

async function deleteSinglePageFile(
  projectPath: string,
  pagePath: string,
  normalizedPagePath: string,
  filterType: "chapter" | "outline",
  selectedFile: string | null,
  setSelectedFile: (path: string | null) => void,
  markDeleted?: () => void,
): Promise<string | undefined> {
  let contentBeforeDelete: string | undefined
  if (filterType === "chapter") {
    try {
      contentBeforeDelete = await readFile(pagePath)
    } catch (readError) {
      console.warn("[KnowledgeTree] read before delete failed:", pagePath, toErrorMessage(readError))
    }
  }
  await moveFileToTrash(projectPath, pagePath, filterType)
  markDeleted?.()
  const storeState = useWikiStore.getState()
  storeState.clearFinalChapterSaveForPath?.(pagePath)
  const currentSelected = "selectedFile" in storeState ? storeState.selectedFile : selectedFile
  if (currentSelected !== null && normalizePath(currentSelected) === normalizedPagePath) {
    setSelectedFile(null)
  }
  return contentBeforeDelete
}

export async function deletePageCore(params: DeletePageParams): Promise<void> {
  const {
    project, pagePath, armedPath, filterType, selectedFile,
    setArmedPath, setDeletingPath, setSelectedFile, onRemovePendingPage,
    loadPages, setFileTree, bumpDataVersion,
  } = params

  if (armedPath !== pagePath) {
    setArmedPath(pagePath)
    if (filterType === "chapter" && isChapterPath(normalizePath(pagePath))) {
      void import("@/lib/novel/memory")
        .then(({ previewDeleteNovelSourceMemory }) =>
          previewDeleteNovelSourceMemory(normalizePath(project.path), { kind: "chapter", pagePath }),
        )
        .then((preview) => {
          const lp = preview?.lineagePreview
          if (!lp?.lineageAvailable) return
          const entities = lp.removedEntityIds.length
          const edges = lp.removedEdgeIds.length
          const manualEdges = lp.removedWithEndpointRelations.length
          if (entities === 0 && edges === 0 && manualEdges === 0) return
          toast.warning(
            i18n.t("knowledgeTree.deleteLineageWarning", { entities, edges, manualEdges }),
          )
        })
        .catch((err) => {
          console.warn("[KnowledgeTree] delete lineage preview unavailable:", toErrorMessage(err))
        })
    }
    return
  }

  setArmedPath(null)
  setDeletingPath(pagePath)
  try {
    const projectPath = normalizePath(project.path)
    const normalizedPagePath = normalizePath(pagePath)
    let sourceContent: string | undefined

    if (isChapterPath(normalizedPagePath)) {
      const outcome = await coordinateChapterDelete({
        path: normalizedPagePath,
        run: async ({ markDeleted }) => deleteSinglePageFile(
          projectPath, pagePath, normalizedPagePath, filterType, selectedFile, setSelectedFile, markDeleted,
        ),
      })
      if (outcome.status !== "committed") {
        toast.error(getRelocationFailureMessage(outcome.status))
        return
      }
      sourceContent = outcome.value
    } else {
      sourceContent = await deleteSinglePageFile(
        projectPath, pagePath, normalizedPagePath, filterType, selectedFile, setSelectedFile,
      )
    }

    try {
      await cleanupDeletedSourceMemory(projectPath, {
        kind: filterType,
        pagePath,
        content: sourceContent,
      })
    } catch (e) {
      // 记忆清理失败不影响文件删除本身
      console.warn("[KnowledgeTree] failed to clean up related memory:", e)
    }
    await loadPages()
    onRemovePendingPage?.(pagePath)
    await refreshKnowledgeTreeSubtree(projectPath, setFileTree)
    bumpDataVersion()
  } catch (error) {
    console.error("[KnowledgeTree] delete failed:", error)
  } finally {
    setDeletingPath(null)
  }
}

export interface DeleteFolderParams {
  project: WikiProject
  folderPath: string
  filterType: "chapter" | "outline"
  sectionNodes: FileNode[]
  selectedFile: string | null
  t: TFunction
  setArmedPath: Dispatch<SetStateAction<string | null>>
  setDeletingPath: Dispatch<SetStateAction<string | null>>
  setSelectedFile: (path: string | null) => void
  onRemovePendingPage?: (pagePath: string) => void
  loadPages: () => Promise<void>
  setFileTree: (tree: FileNode[]) => void
  bumpDataVersion: () => void
}

async function trashFolderMarkdownFiles(
  projectPath: string,
  mdFiles: string[],
  fileKind: "chapter" | "outline",
  onRemovePendingPage?: (pagePath: string) => void,
) {
  let blockedCount = 0
  const deletedPaths = new Set<string>()
  for (const filePath of mdFiles) {
    try {
      // #201.5：移入回收站前先读取章节正文透传给 cleanupDeletedSourceMemory，
      // 确保优先解析 frontmatter chapter_number，避免分卷文件名（如 v2-015.md）误删第 2 章记忆。
      let contentBeforeDelete: string | undefined
      if (fileKind === "chapter") {
        try {
          contentBeforeDelete = await readFile(filePath)
        } catch (readError) {
          console.warn("[KnowledgeTree] read before folder delete failed:", filePath, toErrorMessage(readError))
        }
      }
      if (isChapterPath(filePath)) {
        const outcome = await coordinateChapterDelete({
          path: filePath,
          run: async ({ markDeleted }) => {
            await moveFileToTrash(projectPath, filePath, fileKind)
            markDeleted()
            useWikiStore.getState().clearFinalChapterSaveForPath?.(filePath)
          },
        })
        if (outcome.status !== "committed") {
          blockedCount += 1
          continue
        }
      } else {
        await moveFileToTrash(projectPath, filePath, fileKind)
      }
      deletedPaths.add(filePath)
      await cleanupDeletedSourceMemory(projectPath, {
        kind: fileKind,
        pagePath: filePath,
        content: contentBeforeDelete,
      })
    } catch (e) {
      // 单个文件删除失败不影响整体流程（如文件已不存在的幽灵条目）
      console.warn("[KnowledgeTree] failed to delete file, continuing with next:", filePath, e)
    }
    onRemovePendingPage?.(filePath)
  }
  return { blockedCount, deletedPaths }
}

export async function deleteFolderCore(params: DeleteFolderParams): Promise<void> {
  const {
    project, folderPath, filterType, sectionNodes, selectedFile, t,
    setArmedPath, setDeletingPath, setSelectedFile, onRemovePendingPage,
    loadPages, setFileTree, bumpDataVersion,
  } = params

  const normalizedFolderPath = normalizePath(folderPath)
  const folderNode = findNodeByPath(sectionNodes, normalizedFolderPath)
  if (!folderNode?.is_dir) return

  const mdFiles = flattenMdFiles([folderNode]).map((file) => normalizePath(file.path))
  const folderName = folderNode.name
  const fileKind = filterType === "chapter" ? "chapter" : "outline"
  const confirmed = await requestConfirm(
    mdFiles.length > 0
      ? t("knowledgeTree.deleteFolderConfirm", { name: folderName, count: mdFiles.length })
      : t("knowledgeTree.deleteEmptyFolderConfirm", { name: folderName }),
  )
  if (!confirmed) return

  setArmedPath(null)
  setDeletingPath(normalizedFolderPath)
  try {
    const projectPath = normalizePath(project.path)
    const { blockedCount, deletedPaths } = await trashFolderMarkdownFiles(
      projectPath, mdFiles, fileKind, onRemovePendingPage,
    )

    if (blockedCount > 0) {
      toast.error(t("components.layout.knowledgeTreeActions.deleteFolderPartialBlocked"))
    } else {
      // 尝试删除文件夹：如果目录不存在或已空，直接删除；
      // 这样能清理掉那些文件已丢失、只剩空壳目录的幽灵条目
      try {
        const remainingNodes = await listDirectory(normalizedFolderPath).catch(() => [])
        if (flattenAllFiles(remainingNodes).length === 0) {
          await deleteFile(normalizedFolderPath)
        } else {
          toast.error(t("knowledgeTree.deleteFolderBlocked", { name: folderName }))
        }
      } catch (dirError) {
        // 目录可能已经不存在了，记诊断后视为删除成功
        console.warn("[KnowledgeTree] delete folder cleanup warning:", normalizedFolderPath, toErrorMessage(dirError))
      }
    }

    await loadPages()
    await refreshKnowledgeTreeSubtree(projectPath, setFileTree)
    bumpDataVersion()
    const storeState = useWikiStore.getState()
    const currentSelected = "selectedFile" in storeState ? storeState.selectedFile : selectedFile
    if (currentSelected) {
      const normalizedSelected = normalizePath(currentSelected)
      if (normalizedSelected.startsWith(`${normalizedFolderPath}/`) && (blockedCount === 0 || deletedPaths.has(normalizedSelected))) {
        setSelectedFile(null)
      }
    }
  } catch (error) {
    console.error("[KnowledgeTree] folder delete failed:", error)
  } finally {
    setDeletingPath(null)
  }
}

export type PreparedRenamePlan =
  | { status: "error"; message: string }
  | {
      status: "ready"
      current: WikiPageInfo
      chapterNumber: number | null
      normalizedRenamingPath: string
      renameIntent: ReturnType<ReturnType<typeof getChapterWriteCoordinator>["captureIntent"]> | undefined
      normalizedTitle: string
      nextContent: string
      targetPath: string
    }

export async function validateAndPrepareRename(
  renamingPath: string,
  current: WikiPageInfo,
  newTitle: string,
  effectivePages: WikiPageInfo[],
  t: TFunction,
): Promise<PreparedRenamePlan> {
  const duplicate = effectivePages.find(
    (page) => page.path !== renamingPath && page.type === current.type && page.title.trim() === newTitle,
  )
  if (duplicate) {
    const msg = current.type === "chapter"
      ? t("knowledgeTree.renameDuplicateChapterTitle", { title: newTitle })
      : t("knowledgeTree.renameDuplicateOutlineTitle", { title: newTitle })
    return { status: "error", message: msg }
  }

  const normalizedRenamingPath = normalizePath(renamingPath)
  const renameIntent = current.type === "chapter"
    ? getChapterWriteCoordinator().captureIntent("tree-rename", normalizedRenamingPath)
    : undefined

  const content = await readFile(renamingPath)
  const oldChapterNumber = extractChapterNumberFromContent(content) ?? extractPageOrderFromTitle(current.title)
  const userChapterNumber = extractPageOrderFromTitle(newTitle)
  const chapterNumber = (current.type === "chapter" && userChapterNumber !== null) ? userChapterNumber : oldChapterNumber
  const conflictPage = current.type === "chapter" && typeof chapterNumber === "number"
    ? effectivePages.find((page) => (
        page.path !== renamingPath
        && page.type === "chapter"
        && page.chapterNumber === chapterNumber
      ))
    : undefined
  if (conflictPage && typeof chapterNumber === "number") {
    const msg = t("knowledgeTree.renameChapterNumberConflict", {
      chapter: chapterNumber,
      title: conflictPage.title,
    })
    return { status: "error", message: msg }
  }
  const normalizedTitle = current.type === "chapter" && chapterNumber
    ? makeDefaultChapterTitle(chapterNumber, newTitle)
    : newTitle
  const nextContent = updatePageTitleContent(content, normalizedTitle, current.type === "chapter" ? chapterNumber : null)
  const targetFileName = current.type === "chapter"
    ? makeChapterFileName(normalizedTitle, chapterNumber)
    : `${makeSafeFileSlug(newTitle)}.md`
  const targetPath = normalizePath(await getUniquePagePath(getDirName(renamingPath), targetFileName, normalizedRenamingPath))

  return {
    status: "ready",
    current,
    chapterNumber,
    normalizedRenamingPath,
    renameIntent,
    normalizedTitle,
    nextContent,
    targetPath,
  }
}

export async function commitRenamePageCore(params: {
  renamingPath: string
  project: WikiProject | null
  prepared: Extract<PreparedRenamePlan, { status: "ready" }>
  setSelectedFile: (path: string | null) => void
  onRemovePendingPage?: (pagePath: string) => void
}): Promise<boolean> {
  const { renamingPath, project, prepared, setSelectedFile, onRemovePendingPage } = params
  const { current, chapterNumber, normalizedRenamingPath, renameIntent, normalizedTitle, nextContent, targetPath } = prepared

  if (current.type === "chapter") {
    const outcome = await coordinateChapterRelocation({
      kind: "tree-rename",
      fromPath: normalizedRenamingPath,
      toPath: targetPath,
      intent: renameIntent,
      rebindTaint: project ? { projectPath: project.path, chapterNumber: typeof chapterNumber === "number" ? chapterNumber : undefined } : undefined,
      run: async ({ markRelocated }) => {
        // 在前驱写盘全部落定后重读最新磁盘正文，避免覆盖编辑区刚落盘的正文或终稿状态
        const latestContent = await readFile(renamingPath)
        const latestNextContent = updatePageTitleContent(latestContent, normalizedTitle, chapterNumber)
        await writeFileAtomic(targetPath, latestNextContent)
        if (targetPath !== normalizedRenamingPath) {
          await deleteFile(renamingPath)
          markRelocated()
          const currentSelected = useWikiStore.getState().selectedFile
          if (currentSelected !== null && normalizePath(currentSelected) === normalizedRenamingPath) {
            setSelectedFile(targetPath)
          }
          onRemovePendingPage?.(renamingPath)
        }
      },
    })
    if (outcome.status !== "committed") {
      toast.error(getRelocationFailureMessage(outcome.status))
      return false
    }
  } else {
    await writeFileAtomic(targetPath, nextContent)
    if (targetPath !== normalizedRenamingPath) {
      await deleteFile(renamingPath)
      const currentSelected = useWikiStore.getState().selectedFile
      if (currentSelected !== null && normalizePath(currentSelected) === normalizedRenamingPath) {
        setSelectedFile(targetPath)
      }
      onRemovePendingPage?.(renamingPath)
    }
  }

  syncMovedFts(project?.path, renamingPath, targetPath)
  return true
}

export async function executeChapterReorderCore(params: {
  projectPath: string
  affectedItems: { path: string; nextNumber: number }[]
  updateChapterNumberContent: (content: string, nextNumber: number) => string
}): Promise<boolean> {
  const { projectPath, affectedItems, updateChapterNumberContent } = params
  const outcome = await coordinateChapterReorder({
    paths: affectedItems.map((item) => item.path),
    run: async () => {
      // 在协调器临界区内重读最新磁盘正文，避免覆盖编辑区刚刚落盘的修改
      const writes: { path: string; content: string; nextNumber: number }[] = []
      for (const item of affectedItems) {
        const content = await readFile(item.path)
        writes.push({ path: item.path, content, nextNumber: item.nextNumber })
      }

      const appliedWrites: { path: string; content: string }[] = []
      try {
        for (const item of writes) {
          await writeFileAtomic(item.path, updateChapterNumberContent(item.content, item.nextNumber))
          appliedWrites.push({ path: item.path, content: item.content })
        }
      } catch (error) {
        for (const item of appliedWrites.reverse()) {
          try {
            await writeFileAtomic(item.path, item.content)
          } catch (rollbackError) {
            console.warn("[KnowledgeTree] chapter reorder rollback failed:", item.path, toErrorMessage(rollbackError))
          }
        }
        void syncWikiFtsAfterWrite(projectPath, appliedWrites.map((item) => item.path))
        throw error
      }
    },
  })
  if (outcome.status !== "committed") {
    toast.error(i18n.t(outcome.status === "relocated"
      ? "components.layout.knowledgeTreeActions.reorderRelocated"
      : "components.layout.knowledgeTreeActions.reorderBusy"))
    return false
  }
  return true
}

export type PageMenuState = { path: string; x: number; y: number }
export type TreeCreateMenuState = CreateMenuState
