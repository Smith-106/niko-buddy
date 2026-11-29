import type { Tool } from "../types"
import { readFile } from "@/commands/fs"
import {
  hasUnsafeEncodedPathTokens,
  isAbsolutePath,
  isPathInside,
  normalizeLexicalPath,
  normalizePath,
} from "@/lib/path-utils"
import type { ReadTextFile } from "./read-markdown-resource"

function resolveDeductionPath(
  simDir: string,
  params: { name?: unknown; path?: unknown },
): string | null {
  const normalizedSimDir = normalizeLexicalPath(simDir)
  if (!normalizedSimDir) return null

  const explicitPath = typeof params.path === "string" ? params.path.trim() : ""
  if (explicitPath) {
    if (hasUnsafeEncodedPathTokens(explicitPath)) return null
    const raw = normalizePath(explicitPath)
    if (/^[A-Za-z]:(?![/])/.test(raw)) return null
    if (raw.split("/").some((segment) => segment === "..")) return null

    let candidate: string | null
    if (isAbsolutePath(raw)) {
      candidate = normalizeLexicalPath(raw)
    } else {
      if (/^[A-Za-z]:/.test(raw) || raw.includes(":")) return null
      const segments = raw.split("/").filter((segment) => segment && segment !== ".")
      if (segments.length === 0) return null
      candidate = normalizeLexicalPath(`${normalizedSimDir}/${segments.join("/")}`)
    }

    if (
      !candidate ||
      candidate === normalizedSimDir ||
      !isPathInside(candidate, normalizedSimDir)
    ) {
      return null
    }
    return candidate
  }

  const name = typeof params.name === "string" ? params.name.trim() : ""
  if (!name || hasUnsafeEncodedPathTokens(name) || isAbsolutePath(name)) return null
  const normalizedName = normalizePath(name)
  if (/^[A-Za-z]:/.test(normalizedName) || normalizedName.includes(":")) return null
  const nameSegments = normalizedName.split("/").filter((segment) => segment && segment !== ".")
  if (nameSegments.length === 0 || nameSegments.some((segment) => segment === "..")) return null

  const candidate = normalizeLexicalPath(`${normalizedSimDir}/${nameSegments.join("/")}.json`)
  if (!candidate || candidate === normalizedSimDir || !isPathInside(candidate, normalizedSimDir)) {
    return null
  }
  return candidate
}

export function createReadDeductionTool(
  simDir: string,
  readTextFile: ReadTextFile = readFile,
): Tool {
  return {
    name: "read_deduction",
    description: "读取推演室的推演结果或故事框架内容。参数 name 为推演结果名称，或 path 为完整文件路径。",
    category: "read",
    parameters: {
      name: { type: "string", description: "推演结果名称" },
      path: { type: "string", description: "推演室文件完整路径（可选，与 name 二选一）" },
    },
    execute: async (params) => {
      const name = typeof params.name === "string" ? params.name : undefined
      const path = typeof params.path === "string" ? params.path : undefined
      const filePath = resolveDeductionPath(simDir, { name: params.name, path: params.path })
      if (!filePath) {
        return `错误：无法读取推演室内容「${name || path || ""}」，文件路径必须位于推演室目录内`
      }
      try {
        return await readTextFile(filePath)
      } catch {
        return `错误：无法读取推演室内容「${name || path}」`
      }
    },
  }
}
