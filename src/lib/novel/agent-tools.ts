/**
 * Agent Tools - 文件操作工具层
 *
 * 为 AI Agent 提供安全的文件读写能力：
 * - 读取指定范围的文件
 * - 应用修改（search & replace）
 * - 列出可操作的文件
 */

import { readFile, writeFile, listDirectory } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { getFileStem, normalizePath } from "@/lib/path-utils"
import { isSafeIngestPath } from "@/lib/ingest"
import { logger, toErrorMessage } from "@/lib/utils"
import type { FileEditAction } from "./control-plane/agent-parser"
import { isDraftChapterFile } from "./chapter/chapter-utils"
import {
  discardChapterDraft,
  externalDraftTargetKey,
  readDraftChapterNumber,
  writeDraft,
} from "./chapter/draft-manager"
import { syncExternalDraftToSessionStatus } from "./novel-session-status"
import { validateOutlineModel } from "./planning/outline-model"
import { parseOutlineMarkdownToModel } from "./planning/outline-model-parse"
import { saveOutlineModel } from "./planning/outline-model-store"
import { DRAFTS_DIR } from "./lifecycle-types"

export interface FileEditResult {
  filePath: string
  success: boolean
  error?: string
  /** 修改前的完整内容（用于 undo） */
  originalContent?: string
  /** 修改后的完整内容 */
  newContent?: string
  /** 是否因 Draft-first 边界改道写入待审草稿箱（.qm-drafts/）而非直写正式章 */
  routedToDraft?: boolean
  /** 改道写入草稿箱时生成的草稿 ID */
  draftId?: string
  /** 改道写入草稿箱时的草稿文件路径 */
  draftPath?: string
}

function isSafeAgentEditPath(filePath: string): boolean {
  if (isSafeIngestPath(filePath)) return true
  if (typeof filePath !== "string" || filePath.trim().length === 0) return false
  if (/[\x00-\x1f]/.test(filePath)) return false
  if (filePath.startsWith("/") || filePath.startsWith("\\")) return false
  if (/^[a-zA-Z]:/.test(filePath)) return false
  const normalized = filePath.replace(/\\/g, "/")
  if (!normalized.startsWith("QM/chapters/") && !normalized.startsWith("QM/outlines/")) return false
  return isSafeIngestPath(`wiki/${normalized.slice("QM/".length)}`)
}

function isExcludedDraftChapterName(name: string): boolean {
  const lower = name.toLowerCase()
  return isDraftChapterFile(name) || lower === "draft.md" || lower.endsWith("-draft.md")
}

/**
 * 列出指定目录下的所有 markdown 文件（优先 `QM/<scope>`，缺失或为空时回退 `wiki/<scope>`；章节作用域自动排除草稿文件）
 */
export async function listScopeFiles(
  projectPath: string,
  scope: "chapters" | "outlines",
): Promise<{ name: string; path: string }[]> {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  const dirs = [`${pp}/QM/${scope}`, `${pp}/wiki/${scope}`]
  for (const dir of dirs) {
    try {
      const tree = await listDirectory(dir, { maxDepth: 1 })
      const files = tree
        .filter(
          (f) => !f.is_dir && f.name.endsWith(".md") && (scope !== "chapters" || !isExcludedDraftChapterName(f.name)),
        )
        .map((f) => ({ name: f.name, path: f.path ? normalizePath(f.path) : `${dir}/${f.name}` }))
      if (files.length > 0) return files
    } catch (err) {
      logger.warn("agent-tools", "listScopeFiles failed", { dir, error: toErrorMessage(err) })
    }
  }
  return []
}

/**
 * 读取指定范围内的文件内容（用于注入 Agent 上下文）
 */
export async function readScopeFileContents(
  projectPath: string,
  scope: "chapters" | "outlines",
  maxFiles = 20,
): Promise<{ name: string; path: string; content: string }[]> {
  const files = await listScopeFiles(projectPath, scope)
  // PAT-IM: 独立项并行 —— 并发 readFile（Promise.all 保序回填），再按切片原序串行 push，顺序与跳过语义不变。
  const scopeSlice = files.slice(0, maxFiles)
  const scopeContents = await Promise.all(
    scopeSlice.map((file) => readFile(file.path).then(
      (content) => ({ ok: true as const, content }),
      (err: unknown) => {
        logger.warn("agent-tools", "readFile failed in readScopeFileContents", { path: file.path, error: toErrorMessage(err) })
        return { ok: false as const, content: "" }
      },
    )),
  )
  const results: { name: string; path: string; content: string }[] = []
  for (let scopeIndex = 0; scopeIndex < scopeSlice.length; scopeIndex += 1) {
    const read = scopeContents[scopeIndex]
    if (!read.ok) continue
    try {
      results.push({ ...scopeSlice[scopeIndex], content: read.content })
    } catch (err) {
      logger.warn("agent-tools", "skip unreadable scope file", { error: toErrorMessage(err) })
    }
  }

  return results
}

/**
 * 应用单个文件修改
 * 使用 search & replace 策略：在文件中找到 search 文本，替换为 replace 文本
 */
export async function applyFileEdit(
  projectPath: string,
  edit: FileEditAction,
): Promise<FileEditResult> {
  const pp = normalizePath(projectPath)
  
  // 🔴 ISS-20260731-001: 路径遍历守卫 (PAT-G2 twin mirror fix, 对齐 ingest.ts:253)
  // LLM 可构造 wiki/chapters/../../../../etc/passwd 绕过字符串包含检查
  // 拒绝：绝对路径 / .. segments / 控制字符 / 非 wiki/ 或 QM/chapters/ 前缀
  if (!isSafeAgentEditPath(edit.filePath)) {
    console.warn(`[agent-tools] Blocked unsafe path: ${edit.filePath}`)
    return {
      filePath: edit.filePath,
      success: false,
      error: "路径不安全：必须位于 wiki/ 或 QM/chapters/ 下，禁止 '..'、绝对路径和控制字符",
    }
  }
  
  // 安全检查：确保路径在允许范围内
  const fullPath = edit.filePath.startsWith(pp)
    ? edit.filePath
    : `${pp}/${edit.filePath}`

  const normalizedPath = normalizePath(fullPath)

  // 检查路径是否在 QM/chapters、wiki/chapters、QM/outlines 或 wiki/outlines 下（双重防御）
  const isChapterTarget =
    normalizedPath.includes("/QM/chapters/") || normalizedPath.includes("/wiki/chapters/")
  const isOutlineTarget =
    normalizedPath.includes("/QM/outlines/") || normalizedPath.includes("/wiki/outlines/")
  if (!isChapterTarget && !isOutlineTarget) {
    return {
      filePath: edit.filePath,
      success: false,
      error: "只能修改 QM/chapters/、wiki/chapters/、QM/outlines/ 或 wiki/outlines/ 下的文件",
    }
  }

  try {
    const originalContent = await readFile(normalizedPath)

    if (!originalContent.includes(edit.search)) {
      return {
        filePath: edit.filePath,
        success: false,
        error: "未找到要替换的内容（search 文本不匹配）",
        originalContent,
      }
    }

    // 替换所有匹配项（如果有多处相同内容）
    const newContent = originalContent.split(edit.search).join(edit.replace)

    // Draft-first 边界：章节目标一律改道写入 .qm-drafts/ 待审草稿箱，禁止直写正式章节
    if (isChapterTarget) {
      const parsed = parseFrontmatter(newContent.replace(/^\uFEFF/, ""))
      const draftBody = parsed.rawBlock
        ? parsed.body.replace(/^(?:\r?\n)+/, "")
        : newContent
      const chapterName = getFileStem(normalizedPath).trim() || "chapter"
      const draft = await writeDraft(pp, chapterName, draftBody, {
        sourceConversationId: "agent:file-edit",
      })
      const root = pp.replace(/\/+$/, "")
      const draftPath = `${root}/${DRAFTS_DIR}/${draft.id}.md`
      const chapterNumber = readDraftChapterNumber(chapterName)
      try {
        const targetKey = externalDraftTargetKey(pp, chapterName)
        await syncExternalDraftToSessionStatus({
          projectPath: pp,
          draftId: draft.id,
          draftPath,
          chapterName,
          ...(chapterNumber !== undefined ? { chapterNumber } : {}),
          targetKey,
          sourceConversationId: "agent:file-edit",
        })
      } catch (err) {
        console.warn("[agent-tools] Failed to sync external draft to session status (non-fatal):", toErrorMessage(err))
      }
      return {
        filePath: edit.filePath,
        success: true,
        originalContent,
        newContent,
        routedToDraft: true,
        draftId: draft.id,
        draftPath,
      }
    }

    // wiki/outlines/ 维持直写，保持大纲对话体验不受影响
    await writeFile(normalizedPath, newContent)

    try {
      const parsedOutline = parseOutlineMarkdownToModel(newContent, { updatedAt: new Date().toISOString() })
      const validation = validateOutlineModel(parsedOutline.model)
      if (validation.ok && validation.issues.length === 0 && parsedOutline.signals.chapterCount > 0) {
        await saveOutlineModel(pp, parsedOutline.model)
      }
    } catch (err) {
      console.warn("[agent-tools] Failed to sync outline model sidecar (non-fatal):", toErrorMessage(err))
    }

    return {
      filePath: edit.filePath,
      success: true,
      originalContent,
      newContent,
      routedToDraft: false,
    }
  } catch (err) {
    return {
      filePath: edit.filePath,
      success: false,
      error: toErrorMessage(err),
    }
  }
}

const FILE_EDITS_CONCURRENCY = 6

/**
 * 批量应用文件修改：同一目标路径保持严格串行以防竞态，不同路径按有界并发执行并按原索引回填结果。
 */
export async function applyFileEdits(
  projectPath: string,
  edits: FileEditAction[],
): Promise<FileEditResult[]> {
  if (edits.length === 0) return []
  if (edits.length === 1) {
    return [await applyFileEdit(projectPath, edits[0]!)]
  }
  const pp = normalizePath(projectPath)
  const groups = new Map<string, Array<{ index: number; edit: FileEditAction }>>()
  for (let index = 0; index < edits.length; index += 1) {
    const edit = edits[index]!
    const candidate = edit.filePath.startsWith(pp) ? edit.filePath : `${pp}/${edit.filePath}`
    const pathKey = normalizePath(candidate).toLowerCase()
    const list = groups.get(pathKey)
    if (list) list.push({ index, edit })
    else groups.set(pathKey, [{ index, edit }])
  }

  const results = new Array<FileEditResult>(edits.length)
  const groupList = Array.from(groups.values())
  const workerCount = Math.min(FILE_EDITS_CONCURRENCY, groupList.length)
  let nextGroup = 0

  async function runGroupWorker(): Promise<void> {
    while (nextGroup < groupList.length) {
      const group = groupList[nextGroup]!
      nextGroup += 1
      for (const item of group) {
        results[item.index] = await applyFileEdit(projectPath, item.edit)
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => runGroupWorker()))
  return results
}

/**
 * 撤销文件修改（恢复原始内容；改道草稿箱的章节修改仅丢弃草稿，绝不覆盖正式章节）
 */
export async function undoFileEdit(
  result: FileEditResult,
  projectPath?: string,
): Promise<boolean> {
  if (!result.success) return false
  if (result.routedToDraft === true) {
    if (!projectPath || !result.draftId) return false
    try {
      await discardChapterDraft(projectPath, result.draftId)
      return true
    } catch (err) {
      logger.warn("agent-tools", "discardChapterDraft failed during undo", { error: toErrorMessage(err) })
      return false
    }
  }
  if (!result.originalContent) return false
  try {
    const pp = result.filePath
    await writeFile(pp, result.originalContent)
    return true
  } catch (err) {
    logger.warn("agent-tools", "restore file failed during undo", { error: toErrorMessage(err) })
    return false
  }
}
