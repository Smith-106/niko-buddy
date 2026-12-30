// SPDX-License-Identifier: GPL-3.0-only

import { readFile, writeFileAtomic } from "@/commands/fs"
import i18n from "@/i18n"
import { diffLines, type FileDiffModel, type LineDiffEntry, type ReplaceRule } from "@/lib/novel/review"
import { getRelativePath, normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"

export type BatchReplaceScope = "current" | "all" | "volume" | "world"

export interface GroupedFileDiffs {
  readonly group: string
  readonly files: FileDiffModel[]
}

const EXCLUDED_SEGMENTS = new Set([
  ".git",
  "node_modules",
  "target",
  "dist",
  ".novel",
  ".qm-drafts",
  ".niko-buddy",
  "backups",
  "exports",
  "raw",
  "out",
])

const WORLD_DIR_SEGMENTS = new Set([
  "world",
  "characters",
  "settings",
  "lore",
  "entities",
  "factions",
  "items",
  "locations",
  "rules",
])

function getWorldDirSegments(): Set<string> {
  const segments = new Set(WORLD_DIR_SEGMENTS)
  for (const lng of [undefined, "zh"] as const) {
    const raw = lng
      ? i18n.t("workspace.tools.batchReplaceWorldDirSegments", { lng, defaultValue: "" })
      : i18n.t("workspace.tools.batchReplaceWorldDirSegments", { defaultValue: "" })
    if (typeof raw === "string" && raw !== "workspace.tools.batchReplaceWorldDirSegments") {
      for (const token of raw.split(",")) {
        const cleaned = token.trim().toLowerCase()
        if (cleaned) segments.add(cleaned)
      }
    }
  }
  return segments
}

function isExcludedProjectFile(relPath: string): boolean {
  const parts = relPath.toLowerCase().split("/").filter(Boolean)
  return parts.length === 0 || parts.some((part) => EXCLUDED_SEGMENTS.has(part))
}

function isWorldSettingRelPath(relPath: string): boolean {
  const worldSegments = getWorldDirSegments()
  const parts = relPath.toLowerCase().split("/").filter(Boolean)
  return parts.some((part) => worldSegments.has(part))
}

function joinProjectRelPath(projectPath: string, relPath: string): string {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  const rel = normalizePath(relPath).replace(/^\/+/, "")
  return `${root}/${rel}`
}

/** 从项目文件树提取全部可参与批量替换的 Markdown 相对路径。 */
export function collectProjectMarkdownFiles(
  nodes: readonly FileNode[] | null | undefined,
  projectPath: string,
): string[] {
  if (!nodes || nodes.length === 0 || !projectPath.trim()) return []
  const out: string[] = []
  const stack: FileNode[] = [...nodes].reverse()
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.is_dir) {
      const children = node.children ?? []
      for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]!)
      continue
    }
    if (!/\.md$/i.test(node.name)) continue
    const rel = normalizePath(getRelativePath(node.path, projectPath))
    if (!rel || rel.startsWith("/") || rel.includes("..") || isExcludedProjectFile(rel)) continue
    out.push(rel)
  }
  return Array.from(new Set(out)).sort((a, b) => a.localeCompare(b, "zh-Hans-CN", { numeric: true }))
}

/** 提取可选分卷 / 目录分组（优先识别显式分卷目录，否则退化为文件所在目录）。 */
export function extractVolumeGroups(projectFiles: readonly string[]): string[] {
  const groups = new Set<string>()
  for (const rel of projectFiles) {
    const norm = normalizePath(rel)
    const idx = norm.lastIndexOf("/")
    if (idx > 0) {
      groups.add(norm.slice(0, idx))
    }
  }
  return [...groups].sort((a, b) => a.localeCompare(b, "zh-Hans-CN", { numeric: true }))
}

/** 根据用户选择的范围解析目标文件列表。 */
export function resolveScopeTargetFiles(input: {
  scope: BatchReplaceScope
  selectedVolume: string
  targets: readonly string[]
  projectFiles: readonly string[]
}): string[] {
  const { scope, selectedVolume, targets, projectFiles } = input
  if (scope === "current") return [...targets]
  const pool = projectFiles.length > 0 ? projectFiles : targets
  if (scope === "all") return Array.from(new Set([...pool, ...targets]))
  if (scope === "world") return pool.filter((rel) => isWorldSettingRelPath(rel))
  if (scope === "volume") {
    if (!selectedVolume) return []
    const prefix = `${selectedVolume.replace(/\/+$/, "")}/`
    return pool.filter((rel) => normalizePath(rel).startsWith(prefix))
  }
  return [...targets]
}

/** 编译正则表达式；无效表达式返回错误详情而非抛异常。 */
export function compileBatchReplaceRegex(
  pattern: string,
  caseSensitive: boolean,
): { regex: RegExp | null; error: string | null } {
  if (!pattern) return { regex: null, error: null }
  try {
    return { regex: new RegExp(pattern, caseSensitive ? "gm" : "gim"), error: null }
  } catch (err) {
    const detail = toErrorMessage(err)
    logger.warn("BatchReplacePanel", "invalid batch replace regex pattern", {
      pattern,
      error: detail,
    })
    return { regex: null, error: detail }
  }
}

function escapeLiteralRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function countAndReplaceLine(
  line: string,
  find: string,
  replace: string,
  caseSensitive: boolean,
  useRegex: boolean,
): { next: string; count: number } {
  const flags = caseSensitive ? "g" : "gi"
  const source = useRegex ? find : escapeLiteralRegex(find)
  const re = new RegExp(source, flags)
  let count = 0
  const next = line.replace(re, (...args) => {
    count += 1
    if (!useRegex) return replace
    const fullMatch = String(args[0] ?? "")
    const groups = args.slice(1, -2) as Array<string | undefined>
    return replace.replace(/\$(?:\$|&|(\d{1,2}))/g, (token, digits: string | undefined) => {
      if (token === "$$") return "$"
      if (token === "$&") return fullMatch
      if (digits) {
        const idx = Number.parseInt(digits, 10)
        if (idx >= 1 && idx <= groups.length) return groups[idx - 1] ?? ""
      }
      return token
    })
  })
  return { next, count }
}

/** 正则模式只读预览：逐文件读取并产出标准 FileDiffModel[]。 */
export async function previewRegexBatchReplace(params: {
  projectPath: string
  files: readonly string[]
  pattern: string
  replace: string
  caseSensitive: boolean
}): Promise<FileDiffModel[]> {
  const { projectPath, files, pattern, replace, caseSensitive } = params
  if (!pattern) return []
  const compiled = compileBatchReplaceRegex(pattern, caseSensitive)
  if (!compiled.regex) {
    throw new Error(compiled.error ?? "Invalid regular expression")
  }
  const results: FileDiffModel[] = []
  for (const relPath of files) {
    if (relPath.startsWith("/") || relPath.includes("..")) {
      results.push({ path: relPath, replacements: 0, changes: [] })
      continue
    }
    const absPath = joinProjectRelPath(projectPath, relPath)
    const content = await readFile(absPath)
    const lines = content.split("\n")
    let totalCount = 0
    const nextLines = lines.map((line) => {
      const { next, count } = countAndReplaceLine(line, pattern, replace, caseSensitive, true)
      totalCount += count
      return next
    })
    const changes = totalCount > 0 ? diffLines(content, nextLines.join("\n")) : []
    results.push({ path: relPath, replacements: totalCount, changes })
  }
  return results
}

export function buildChangeKey(filePath: string, line: number): string {
  return `${filePath}::${line}`
}

/** 按排除集合过滤 FileDiffModel[]（支持单条排除与整文件排除）。 */
export function filterExcludedDiffs(
  files: readonly FileDiffModel[],
  excludedKeys: ReadonlySet<string>,
): FileDiffModel[] {
  if (excludedKeys.size === 0) return [...files]
  return files.map((file) => {
    if (file.changes.length === 0) return file
    const keptChanges: LineDiffEntry[] = file.changes.filter(
      (change) => !excludedKeys.has(buildChangeKey(file.path, change.line)),
    )
    if (keptChanges.length === file.changes.length) return file
    const ratio = file.changes.length > 0 ? keptChanges.length / file.changes.length : 0
    const keptReplacements =
      keptChanges.length === 0
        ? 0
        : Math.max(keptChanges.length, Math.round(file.replacements * ratio))
    return { ...file, replacements: keptReplacements, changes: keptChanges }
  })
}

/** 将命中文件按目录分组，供分组预览渲染。 */
export function groupFileDiffsByDirectory(files: readonly FileDiffModel[]): GroupedFileDiffs[] {
  const map = new Map<string, FileDiffModel[]>()
  for (const file of files) {
    const norm = normalizePath(file.path)
    const idx = norm.lastIndexOf("/")
    const group = idx > 0 ? norm.slice(0, idx) : "."
    const list = map.get(group) ?? []
    list.push(file)
    map.set(group, list)
  }
  return [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b, "zh-Hans-CN", { numeric: true }))
    .map(([group, groupFiles]) => ({ group, files: groupFiles }))
}

/** 判断某文件是否存在单行级部分排除（全选与全不选不算部分排除）。 */
export function hasPartialLineExclusion(
  file: FileDiffModel,
  excludedKeys: ReadonlySet<string>,
): boolean {
  if (file.changes.length === 0) return false
  let excludedCount = 0
  for (const change of file.changes) {
    if (excludedKeys.has(buildChangeKey(file.path, change.line))) excludedCount += 1
  }
  return excludedCount > 0 && excludedCount < file.changes.length
}

/** 对正则模式或存在行级排除的文件执行精确行级替换并原子写回。 */
export async function applySelectiveBatchReplace(params: {
  projectPath: string
  files: readonly FileDiffModel[]
  rule: ReplaceRule
  useRegex: boolean
  excludedKeys: ReadonlySet<string>
}): Promise<{ totalReplacements: number; updatedFiles: string[] }> {
  const { projectPath, files, rule, useRegex, excludedKeys } = params
  let totalReplacements = 0
  const updatedFiles: string[] = []
  for (const file of files) {
    const keptLines = new Set(
      file.changes
        .filter((change) => !excludedKeys.has(buildChangeKey(file.path, change.line)))
        .map((change) => change.line),
    )
    if (keptLines.size === 0) continue
    const absPath = joinProjectRelPath(projectPath, file.path)
    try {
      const content = await readFile(absPath)
      const lines = content.split("\n")
      let fileReplacements = 0
      const nextLines = lines.map((line, index) => {
        if (!keptLines.has(index + 1)) return line
        const { next, count } = countAndReplaceLine(
          line,
          rule.find,
          rule.replace,
          Boolean(rule.caseSensitive),
          useRegex,
        )
        fileReplacements += count
        return next
      })
      if (fileReplacements > 0) {
        await writeFileAtomic(absPath, nextLines.join("\n"))
        totalReplacements += fileReplacements
        updatedFiles.push(file.path)
      }
    } catch (err) {
      logger.warn("BatchReplacePanel", "selective replace write failed", {
        path: file.path,
        error: toErrorMessage(err),
      })
      throw err
    }
  }
  return { totalReplacements, updatedFiles }
}
