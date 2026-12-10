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
import { DE_AI_BATCH_SCHEMA, type DeAiBatchDraftArtifact } from "./types"

const DE_AI_BATCH_DRAFTS_DIR = "de-ai-batch-drafts"

export function deAiBatchDraftsDirPath(projectPath: string): string {
  return `${normalizePath(projectPath)}/.novel/${DE_AI_BATCH_DRAFTS_DIR}`
}

export function deAiBatchDraftPath(projectPath: string, chapterNumber: number): string {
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
  reason?: "missing" | "corrupt" | "read_error" | "schema_mismatch"
  error?: string
}

export async function loadDeAiBatchDraftDetailed(
  projectPath: string,
  chapterNumber: number,
): Promise<DeAiBatchDraftLoadResult> {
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
    parsed = JSON.parse(raw) as DeAiBatchDraftArtifact
  } catch (err) {
    const error = toErrorMessage(err)
    logger.warn("de-ai-batch-drafts", "draft artifact JSON corrupt", { path, error })
    return { artifact: null, reason: "corrupt", error }
  }
  if (parsed?.schemaVersion !== DE_AI_BATCH_SCHEMA || parsed.chapterNumber !== chapterNumber) {
    const error = `草稿 schema 或章节号不匹配（期望 ${DE_AI_BATCH_SCHEMA} / #${chapterNumber}）`
    logger.warn("de-ai-batch-drafts", "draft artifact schema mismatch", { path, error })
    return { artifact: null, reason: "schema_mismatch", error }
  }
  return { artifact: parsed }
}

export async function loadDeAiBatchDraft(
  projectPath: string,
  chapterNumber: number,
): Promise<DeAiBatchDraftArtifact | null> {
  const loaded = await loadDeAiBatchDraftDetailed(projectPath, chapterNumber)
  return loaded.artifact
}

export async function deleteDeAiBatchDraft(projectPath: string, chapterNumber: number): Promise<boolean> {
  const path = deAiBatchDraftPath(projectPath, chapterNumber)
  if (!(await fileExists(path))) return false
  await deleteFile(path)
  return true
}
