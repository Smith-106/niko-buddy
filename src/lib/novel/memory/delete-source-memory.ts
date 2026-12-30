import { normalizePath } from "@/lib/path-utils"
import { extractChapterNumber } from "../chapter/chapter-utils"
import { snapshotSourceFileNameCandidates } from "./snapshot-paths"

// ISS-20260712-MAINT-4: 本地双态候选已收敛至 snapshot-paths 唯一真源（exact token
// 口径 + outline 双变体）。保留函数名作薄包装，防既有 import 面变化。
import { logger, toErrorMessage } from "@/lib/utils"
import { deleteFile, listDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { parseSources, writeSources } from "@/lib/sources-merge"
import {
  previewDeleteChunkKgRefsNative,
  type WikiDeleteChunkKgRefsPreview,
} from "../context/wiki-fts-native"
import { retractCanonTransaction } from "../canon"
import type { FileNode } from "@/types/wiki"

export type NovelSourceKind = "chapter" | "outline"

export interface DeleteNovelSourceMemoryInput {
  kind: NovelSourceKind
  pagePath: string
  content?: string
}

export interface DeleteNovelSourceMemoryPreview {
  snapshotNumber: number | null
  docRelPaths: string[]
  lineagePreview: WikiDeleteChunkKgRefsPreview | null
}

export function getOutlineSnapshotNumberFromPath(outlinePath: string): number {
  const normalizedPath = normalizePath(outlinePath)
  const fileName = normalizedPath.split("/").pop()!
  const outlineName = fileName.replace(/\.\w+$/, "")
  let hash = 0
  for (let i = 0; i < outlineName.length; i += 1) {
    hash = ((hash << 5) - hash + outlineName.charCodeAt(i)) | 0
  }
  return -(Math.abs(hash % 999) + 1)
}

function getChapterSnapshotNumberFromDeletedSource(input: DeleteNovelSourceMemoryInput): number | null {
  if (input.kind === "outline") {
    return getOutlineSnapshotNumberFromPath(input.pagePath)
  }

  const frontmatterNumber = input.content?.match(/^chapter_number:\s*(\d+)\s*$/m)?.[1]
  if (frontmatterNumber) {
    const parsed = Number.parseInt(frontmatterNumber, 10)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }

  const fileName = normalizePath(input.pagePath).split("/").pop()!
  // #201.5：复用分卷感知 extractChapterNumber，避免 v2-015.md / 第2卷-015.md 误将卷号当章号
  const parsed = extractChapterNumber(fileName)
  return parsed !== null && Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

function flattenEntityFiles(nodes: readonly FileNode[]): FileNode[] {
  const files: FileNode[] = []
  for (const node of nodes) {
    if (node.is_dir && node.children) {
      files.push(...flattenEntityFiles(node.children))
      continue
    }
    if (!node.is_dir && node.name.toLowerCase().endsWith(".md")) {
      files.push(node)
    }
  }
  return files
}

async function cleanupDeletedSourceEntities(projectPath: string, snapshotNumber: number): Promise<void> {
  const pp = normalizePath(projectPath)
  // ISS-20260712-MAINT-4: 经 snapshot-paths 唯一真源取候选（exact token 口径）。
  const deletedSources = new Set(snapshotSourceFileNameCandidates(snapshotNumber))
  let entityFiles: FileNode[] = []

  try {
    entityFiles = flattenEntityFiles(await listDirectory(`${pp}/wiki/entities`))
  } catch (err) {
    // ISS-20260712-REL-1: 空 catch 收敛 — 记诊断，控制流不变（列目录失败即跳过清理）。
    logger.warn("Delete Source Memory", "list entities failed, skip cleanup (non-fatal)", { error: toErrorMessage(err) })
    return
  }

  for (const file of entityFiles) {
    try {
      const content = await readFile(file.path)
      const sources = parseSources(content)
      const remainingSources = sources.filter((source) => !deletedSources.has(source))
      if (remainingSources.length === sources.length) continue

      if (remainingSources.length === 0) {
        await deleteFile(file.path)
        continue
      }

      await writeFileAtomic(file.path, writeSources(content, remainingSources))
    } catch (error) {
      logger.error("Delete Source Memory", "failed to clean entity source", { path: file.path, error: toErrorMessage(error) })
    }
  }
}

function deriveDocRelPath(projectPath: string, pagePath: string): string {
  const normProj = normalizePath(projectPath).replace(/\/+$/, "")
  const normPage = normalizePath(pagePath)
  const prefix = `${normProj}/`
  const rel = normPage.startsWith(prefix) ? normPage.slice(prefix.length) : normPage
  // #201.5：同时剥离 wiki/ 与 QM/ 知识库根前缀，与 canon-dual-write 写入的 docRelPath 保持一致
  return rel.replace(/^(?:wiki|QM)\//i, "").replace(/^\/+/, "")
}

/**
 * W2-1: 删章前基于 `chunk_kg_refs` 血缘索引预览将被回收的孤儿实体/边与连带手工边。
 */
export async function previewDeleteNovelSourceMemory(
  projectPath: string,
  input: DeleteNovelSourceMemoryInput,
): Promise<DeleteNovelSourceMemoryPreview> {
  const snapshotNumber = getChapterSnapshotNumberFromDeletedSource(input)
  const docRelPath = deriveDocRelPath(projectPath, input.pagePath)
  const docRelPaths = docRelPath ? [docRelPath] : []
  if (snapshotNumber === null && docRelPaths.length === 0) {
    return { snapshotNumber: null, docRelPaths: [], lineagePreview: null }
  }
  const lineagePreview = await previewDeleteChunkKgRefsNative(
    projectPath,
    docRelPaths,
    snapshotNumber ?? undefined,
    false,
  )
  return { snapshotNumber, docRelPaths, lineagePreview }
}

export async function deleteNovelSourceMemory(
  projectPath: string,
  input: DeleteNovelSourceMemoryInput,
): Promise<void> {
  const snapshotNumber = getChapterSnapshotNumberFromDeletedSource(input)
  if (snapshotNumber === null) return
  const { deleteChapterSnapshots } = await import("@/lib/novel/chapter/chapter-ingest")
  const snapshotDeleted = input.pagePath
    ? await deleteChapterSnapshots(projectPath, snapshotNumber, { chapterPath: input.pagePath })
    : await deleteChapterSnapshots(projectPath, snapshotNumber)
  if (snapshotDeleted === false) return

  // 仅对章节清理 SQLite chunk_kg_refs 血缘行；大纲及所有章节均继续执行 wiki/entities/*.md 清理，
  // 防止历史章、大纲或仅含实体页而无 canon 双写记录的章节遗留孤儿实体页
  if (input.kind === "chapter" && snapshotNumber > 0) {
    const docRelPath = deriveDocRelPath(projectPath, input.pagePath)
    await previewDeleteChunkKgRefsNative(
      projectPath,
      docRelPath ? [docRelPath] : [],
      snapshotNumber,
      true,
    )
    const { deleteChapterScenes } = await import("@/lib/novel/chapter/scene-breakdown")
    await deleteChapterScenes(projectPath, String(snapshotNumber)).catch((err) => {
      logger.warn("Delete Source Memory", "deleteChapterScenes failed (non-fatal)", {
        snapshotNumber,
        error: toErrorMessage(err),
      })
    })
    await retractCanonTransaction(projectPath, { chapterNumber: snapshotNumber }).catch((err) => {
      logger.warn("Delete Source Memory", "retractCanonTransaction failed (non-fatal)", {
        snapshotNumber,
        error: toErrorMessage(err),
      })
    })
  }
  await cleanupDeletedSourceEntities(projectPath, snapshotNumber)
}
