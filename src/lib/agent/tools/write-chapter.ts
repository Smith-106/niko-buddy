import type { Tool } from "../types"
import { readFile, writeFileAtomic, fileExists, createDirectory } from "@/commands/fs"
import {
  hasUnsafeEncodedPathTokens,
  isAbsolutePath,
  isPathInside,
  normalizeLexicalPath,
  normalizePath,
} from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { syncWikiFtsAfterWrite } from "@/lib/wiki-fts-sync"

const WINDOWS_RESERVED_DEVICE_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i

/** 校验并解析章节写入路径，统一收口穿越/编码/保留设备名/沙箱越界检测。 */
export function resolveChapterWritePath(chaptersDir: string, rawName: unknown): string | null {
  const normalizedBase = normalizeLexicalPath(chaptersDir)
  if (!normalizedBase) return null

  const name = typeof rawName === "string" ? rawName.trim() : ""
  if (!name) return null
  if (/[\x00-\x1f\x7f]/.test(name) || hasUnsafeEncodedPathTokens(name)) return null
  if (isAbsolutePath(name)) return null

  const normalizedName = normalizePath(name)
  if (normalizedName.includes("/") || normalizedName.includes(":")) return null
  if (name === "." || name === ".." || name.endsWith(".")) return null

  const stem = name.replace(/\.+$/, "").split(".")[0] ?? ""
  if (WINDOWS_RESERVED_DEVICE_RE.test(stem)) return null

  const candidate = normalizeLexicalPath(`${normalizedBase}/${name}.md`)
  if (!candidate || candidate === normalizedBase || !isPathInside(candidate, normalizedBase)) {
    return null
  }
  return candidate
}

interface WriteChapterOptions {
  draftMode?: boolean
  projectPath?: string
  sourceConversationId?: string
  sourceMessageId?: string
}

export function createWriteChapterTool(chaptersDir: string, options: WriteChapterOptions = {}): Tool {
  const { draftMode = false, projectPath, sourceConversationId, sourceMessageId } = options

  return {
    name: "write_chapter",
    description: draftMode
      ? "将章节内容写入草稿区，等待用户确认后保存到正式库。参数 name 为章节名称，content 为完整 Markdown 内容。"
      : "写入或更新章节内容。参数 name 为章节名称，content 为完整 Markdown 内容。会覆盖已有文件。",
    category: "write",
    permission: "confirm",
    parameters: {
      name: { type: "string", description: "章节名称（不含 .md 后缀）", required: true },
      content: { type: "string", description: "章节完整 Markdown 内容", required: true },
    },
    generatePreview: async (params) => {
      const displayName = typeof params.name === "string" ? params.name.trim() : ""
      const content = typeof params.content === "string" ? params.content : ""
      const resolvedPath = resolveChapterWritePath(chaptersDir, params.name)
      if (!resolvedPath) {
        return `错误：无效的章节名称「${displayName}」`
      }
      const excerpt = content.slice(0, 600)
      if (draftMode && projectPath) {
        return `将写入草稿「${displayName}」（尚未保存，等待确认；字数：${content.length}字）\n\n预览：\n${excerpt}`
      }
      return `将写入章节「${displayName}」（尚未保存，等待确认；路径：${resolvedPath}；字数：${content.length}字）\n\n预览：\n${excerpt}`
    },
    execute: async (params) => {
      const displayName = typeof params.name === "string" ? params.name.trim() : ""
      const content = params.content as string

      const resolvedPath = resolveChapterWritePath(chaptersDir, params.name)
      if (!resolvedPath) {
        return `错误：无效的章节名称「${displayName}」`
      }

      if (draftMode && projectPath) {
        try {
          const { writeDraft } = await import("@/lib/novel/chapter")
          const draft = await writeDraft(projectPath, displayName, content, {
            sourceConversationId,
            sourceMessageId,
          })
          return `已生成章节草稿「${displayName}」，等待确认保存。\n草稿ID: ${draft.id}\n字数：${content.length}字`
        } catch (err) {
          return `错误：写入草稿失败 — ${toErrorMessage(err)}`
        }
      }

      const path = resolvedPath
      try {
        const dir = normalizeLexicalPath(chaptersDir) ?? chaptersDir
        if (!await fileExists(dir)) {
          await createDirectory(dir)
        }
        await writeFileAtomic(path, content)
        // FTS 同步与回读校验并行启动且不阻塞返回，保留其内部失败队列与遥测语义。
        void syncWikiFtsAfterWrite(projectPath, [path]).catch((err) => {
          logger.warn("AgentTools/write_chapter", "background syncWikiFtsAfterWrite failed", {
            path,
            error: toErrorMessage(err),
          })
        })
        const verified = await readFile(path)
        if (verified !== content) {
          return `已写入章节「${displayName}」，警告：写入后读回验证失败，请手动检查文件内容。`
        }
        return `已写入章节「${displayName}」，读回验证通过。`
      } catch (err) {
        return `错误：写入章节失败 — ${toErrorMessage(err)}`
      }
    },
  }
}
