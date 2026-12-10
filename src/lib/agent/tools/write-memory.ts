import type { Tool } from "../types"
import { readFile, writeFileAtomic, fileExists } from "@/commands/fs"
import {
  hasUnsafeEncodedPathTokens,
  isAbsolutePath,
  isPathInside,
  normalizeLexicalPath,
  normalizePath,
} from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { syncWikiFtsAfterWrite } from "@/lib/wiki-fts-sync"

function resolveMemoryPath(memoryDir: string, rawName: unknown): string | null {
  const normalizedBase = normalizeLexicalPath(memoryDir)
  if (!normalizedBase) return null

  const name = typeof rawName === "string" ? rawName.trim() : ""
  if (!name || hasUnsafeEncodedPathTokens(name) || isAbsolutePath(name)) return null

  const normalizedName = normalizePath(name)
  if (/^[A-Za-z]:/.test(normalizedName) || normalizedName.includes(":")) return null
  const segments = normalizedName.split("/").filter((segment) => segment && segment !== ".")
  if (segments.length === 0 || segments.some((segment) => segment === "..")) return null

  const candidate = normalizeLexicalPath(`${normalizedBase}/${segments.join("/")}.md`)
  if (!candidate || candidate === normalizedBase || !isPathInside(candidate, normalizedBase)) {
    return null
  }
  return candidate
}

interface WriteMemoryOptions {
  projectPath?: string
}

export function createWriteMemoryTool(memoryDir: string, options: WriteMemoryOptions = {}): Tool {
  return {
    name: "write_memory",
    description: "写入或更新记忆条目。参数 name 为记忆名称，content 为记忆内容。",
    category: "write",
    permission: "confirm",
    parameters: {
      name: { type: "string", description: "记忆条目名称", required: true },
      content: { type: "string", description: "记忆内容", required: true },
    },
    generatePreview: async (params) => {
      const name = typeof params.name === "string" ? params.name.trim() : String(params.name ?? "")
      const content = params.content as string
      const path = resolveMemoryPath(memoryDir, params.name)
      if (!path) {
        return `错误：非法记忆名称「${name}」，文件路径必须位于记忆目录内`
      }
      let isNew = true
      try {
        if (await fileExists(path)) {
          isNew = false
        }
      } catch (error) {
        // 存在性未知时按「新建」预览降级（execute 路径仍有覆盖守卫，非数据风险）；留痕便于诊断
        logger.info("AgentTools/write_memory", `preview 存在性检查失败，按新建降级: ${toErrorMessage(error)}`)
      }
      if (isNew) {
        return `将新建记忆「${name}」\n\n预览：\n${content}`
      } else {
        return `将更新记忆「${name}」\n\n预览：\n${content}\n原记忆将被覆盖。`
      }
    },
    execute: async (params) => {
      const name = typeof params.name === "string" ? params.name.trim() : String(params.name ?? "")
      const content = params.content as string
      const path = resolveMemoryPath(memoryDir, params.name)
      if (!path) {
        return `错误：非法记忆名称「${name}」，文件路径必须位于记忆目录内`
      }
      try {
        await writeFileAtomic(path, content)
        // FTS 同步与回读校验并行启动且不阻塞返回，保留其内部失败队列与遥测语义。
        void syncWikiFtsAfterWrite(options.projectPath, [path]).catch((err) => {
          logger.warn("AgentTools/write_memory", "background syncWikiFtsAfterWrite failed", {
            path,
            error: toErrorMessage(err),
          })
        })
        const verified = await readFile(path)
        if (verified !== content) {
          return `已写入记忆「${name}」，警告：写入后读回验证失败，请手动检查文件内容。`
        }
        return `已写入记忆「${name}」，读回验证通过。`
      } catch (err) {
        return `错误：写入记忆失败 — ${toErrorMessage(err)}`
      }
    },
  }
}
