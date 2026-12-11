/**
 * Wave 4 (v2.5.0): 批量去AI味 — 草稿工件 IO。
 *
 * 草稿内容落 .novel/de-ai-batch-drafts/{chapterNumber}.json（与既有
 * .novel/drafts/ 工件模式同构）；状态/指针在 status.json de_ai_batch 字段。
 * 草稿工件是内容工件而非会话状态文件，不违反 status.json 唯一真源。
 */

import { createDirectory, deleteFile, fileExists, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import {
  DE_AI_BATCH_MAX_CHAPTER_NUMBER,
  DE_AI_BATCH_MIN_CHAPTER_NUMBER,
  DE_AI_BATCH_SCHEMA,
  isValidDeAiBatchChapterNumber,
  type DeAiBatchDraftArtifact,
} from "./types"

const DE_AI_BATCH_DRAFTS_DIR = "de-ai-batch-drafts"

export function deAiBatchDraftsDirPath(projectPath: string): string {
  return `${normalizePath(projectPath)}/.novel/${DE_AI_BATCH_DRAFTS_DIR}`
}

/**
 * 校验批量去AI味章节号为 1..100_000 的正安全整数（fail-closed 路径穿越防护，DISC-006 / CWE-22）。
 * 防止运行期传入 `"../status"`、`0`、`-1`、`1.5`、`NaN`、`Infinity` 或超大值逃逸草稿目录。
 */
export function assertValidDeAiBatchChapterNumber(
  chapterNumber: unknown,
): asserts chapterNumber is number {
  if (!isValidDeAiBatchChapterNumber(chapterNumber)) {
    throw new Error(
      `非法批量去AI味章节号：${String(chapterNumber)}（必须为 ${DE_AI_BATCH_MIN_CHAPTER_NUMBER}..${DE_AI_BATCH_MAX_CHAPTER_NUMBER} 的正安全整数）`,
    )
  }
}

export function deAiBatchDraftPath(projectPath: string, chapterNumber: number): string {
  assertValidDeAiBatchChapterNumber(chapterNumber)
  return `${deAiBatchDraftsDirPath(projectPath)}/${chapterNumber}.json`
}

export async function saveDeAiBatchDraft(
  projectPath: string,
  artifact: DeAiBatchDraftArtifact,
): Promise<string> {
  const path = deAiBatchDraftPath(projectPath, artifact.chapterNumber)
  await createDirectory(deAiBatchDraftsDirPath(projectPath))
  await writeFileAtomic(path, JSON.stringify(artifact, null, 2))
  return path
}

export interface DeAiBatchDraftLoadResult {
  artifact: DeAiBatchDraftArtifact | null
  reason?: "missing" | "corrupt" | "read_error" | "schema_mismatch" | "batch_mismatch"
  error?: string
}

export async function loadDeAiBatchDraftDetailed(
  projectPath: string,
  chapterNumber: number,
  expectedBatchId?: string,
): Promise<DeAiBatchDraftLoadResult> {
  if (!isValidDeAiBatchChapterNumber(chapterNumber)) {
    const error = `非法章节号：${String(chapterNumber)}`
    logger.warn("de-ai-batch-drafts", "invalid chapter number requested", { chapterNumber, error })
    return { artifact: null, reason: "schema_mismatch", error }
  }
  const path = deAiBatchDraftPath(projectPath, chapterNumber)
  let raw: string
  try {
    raw = await readFile(path)
  } catch (err) {
    if (isFileNotFoundError(err)) {
      return { artifact: null, reason: "missing" }
    }
    const error = toErrorMessage(err)
    logger.warn("de-ai-batch-drafts", "failed to read draft artifact", { path, error })
    return { artifact: null, reason: "read_error", error }
  }
  let parsed: DeAiBatchDraftArtifact
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as DeAiBatchDraftArtifact
  } catch (err) {
    const error = toErrorMessage(err)
    logger.warn("de-ai-batch-drafts", "draft artifact JSON corrupt", { path, error })
    return { artifact: null, reason: "corrupt", error }
  }
  if (
    parsed?.schemaVersion !== DE_AI_BATCH_SCHEMA
    || parsed.chapterNumber !== chapterNumber
    || typeof parsed.batchId !== "string"
    || !parsed.batchId.trim()
  ) {
    const error = `草稿 schema 或章节号不匹配（期望 ${DE_AI_BATCH_SCHEMA} / #${chapterNumber}）`
    logger.warn("de-ai-batch-drafts", "draft artifact schema mismatch", { path, error })
    return { artifact: null, reason: "schema_mismatch", error }
  }
  if (expectedBatchId !== undefined && parsed.batchId !== expectedBatchId) {
    const error = `草稿批次不匹配（期望 ${expectedBatchId}，实际 ${parsed.batchId}）`
    logger.warn("de-ai-batch-drafts", "draft artifact batchId mismatch", {
      path,
      expectedBatchId,
      actualBatchId: parsed.batchId,
    })
    return { artifact: null, reason: "batch_mismatch", error }
  }
  return { artifact: parsed }
}

export async function loadDeAiBatchDraft(
  projectPath: string,
  chapterNumber: number,
  expectedBatchId?: string,
): Promise<DeAiBatchDraftArtifact | null> {
  const loaded = await loadDeAiBatchDraftDetailed(projectPath, chapterNumber, expectedBatchId)
  return loaded.artifact
}

export async function deleteDeAiBatchDraft(projectPath: string, chapterNumber: number): Promise<boolean> {
  const path = deAiBatchDraftPath(projectPath, chapterNumber)
  if (!(await fileExists(path))) return false
  await deleteFile(path)
  return true
}
