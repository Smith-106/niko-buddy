import { listDirectory, readFile } from "@/commands/fs"
import {
  hasUnsafeEncodedPathTokens,
  isAbsolutePath,
  isPathInside,
  normalizeLexicalPath,
  normalizePath,
} from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"

interface MarkdownCandidate {
  name: string
  path: string
}

interface DirectoryCandidate {
  name: string
  path: string
  children: MarkdownCandidate[]
}

export type ReadTextFile = (path: string) => Promise<string>

export type ListDirectoryFn = (
  path: string,
  options?: { maxDepth?: number },
) => Promise<FileNode[]>

export interface RunDirectoryCache {
  listDirectory: ListDirectoryFn
  invalidate: () => void
}

interface AttachedReadFileMeta {
  cache: RunDirectoryCache
  isDefaultReadFile: boolean
}

const attachedReadFileMeta = new WeakMap<ReadTextFile, AttachedReadFileMeta>()

/** 为单次 Agent 运行创建轻量级目录列举缓存，任何写入工具触发后立即失效。 */
export function createRunDirectoryCache(
  baseListDirectory: ListDirectoryFn = listDirectory,
): RunDirectoryCache {
  const entries = new Map<string, Promise<FileNode[]>>()
  let version = 0

  return {
    listDirectory: (dirPath, options) => {
      const normalizedDir = normalizePath(dirPath).replace(/\/+$/, "") || dirPath
      const key = `${normalizedDir}::${options?.maxDepth ?? "all"}`
      const hit = entries.get(key)
      if (hit) return hit

      const capturedVersion = version
      const promise = (
        options === undefined
          ? baseListDirectory(dirPath)
          : baseListDirectory(dirPath, options)
      ).catch((err) => {
        if (entries.get(key) === promise) entries.delete(key)
        throw err
      })

      if (capturedVersion === version) {
        entries.set(key, promise)
      }
      return promise
    },
    invalidate: () => {
      version += 1
      entries.clear()
    },
  }
}

/** 将运行期目录缓存绑定到 readTextFile 包装器上，供 read_* / list_outlines 等读取工具透明复用。 */
export function attachRunDirectoryCache(
  readTextFile: ReadTextFile,
  cache: RunDirectoryCache,
  isDefaultReadFile: boolean,
): ReadTextFile {
  const wrapped: ReadTextFile = (filePath) => readTextFile(filePath)
  attachedReadFileMeta.set(wrapped, { cache, isDefaultReadFile })
  return wrapped
}

export function resolveRunDirectoryCache(readTextFile?: ReadTextFile): RunDirectoryCache | undefined {
  return readTextFile ? attachedReadFileMeta.get(readTextFile)?.cache : undefined
}

export function isDefaultReadTextFile(readTextFile?: ReadTextFile): boolean {
  if (!readTextFile || readTextFile === readFile) return true
  return attachedReadFileMeta.get(readTextFile)?.isDefaultReadFile === true
}

type ReadMarkdownResourceOutcome =
  | { kind: "file"; content: string; resolvedPath: string }
  | { kind: "directory"; content: string }
  | { kind: "error"; content: string }

function resolveExplicitResourcePath(baseDir: string, path: string): string | null {
  const normalizedBase = normalizeLexicalPath(baseDir)
  const trimmedPath = normalizePath(path).trim()
  if (!normalizedBase || !trimmedPath || hasUnsafeEncodedPathTokens(trimmedPath)) return null
  if (/^[A-Za-z]:(?![/])/.test(trimmedPath)) return null
  if (trimmedPath.split("/").some((segment) => segment === "..")) return null

  let candidate: string | null
  if (!isAbsolutePath(trimmedPath)) {
    if (/^[A-Za-z]:/.test(trimmedPath) || trimmedPath.includes(":")) return null
    const segments = trimmedPath.split("/").filter((segment) => segment && segment !== ".")
    if (segments.length === 0) return null
    candidate = normalizeLexicalPath(`${normalizedBase}/${segments.join("/")}`)
  } else {
    candidate = normalizeLexicalPath(trimmedPath)
  }

  return candidate && isPathInside(candidate, normalizedBase) ? candidate : null
}

function ensureMarkdownName(name: string): string {
  return name.toLowerCase().endsWith(".md") ? name : `${name}.md`
}

function stripMarkdownExt(name: string): string {
  return name.replace(/\.md$/i, "")
}

function normalizeResourceName(value: string): string {
  return stripMarkdownExt(value)
    .toLowerCase()
    .replace(/[\s\-_\u2013\u2014,，、.。:：;；"'“”‘’《》<>【】\[\]()（）{}]/g, "")
}

function extractChapterNumber(value: string): number | null {
  const raw = stripMarkdownExt(value).toLowerCase()
  const patterns = [
    /第\s*0*(\d{1,5})\s*章/,
    /chapter[\s\-_]*0*(\d{1,5})/,
    /\bch[\s\-_]*0*(\d{1,5})\b/,
  ]
  for (const pattern of patterns) {
    const match = raw.match(pattern)
    if (match?.[1]) return Number.parseInt(match[1], 10)
  }
  return null
}

async function safeListDirectory(
  path: string,
  options?: { maxDepth?: number },
  listDir: ListDirectoryFn = listDirectory,
): Promise<FileNode[]> {
  try {
    return options === undefined ? await listDir(path) : await listDir(path, options)
  } catch (err) {
    logger.warn("read-markdown-resource", "failed to list directory, fallback empty", {
      path,
      error: toErrorMessage(err),
    })
    return []
  }
}

async function walkMarkdownEntries(
  entries: FileNode[],
  depth: number,
  maxDepth: number,
  listDir: ListDirectoryFn,
): Promise<{ files: MarkdownCandidate[]; directories: DirectoryCandidate[] }> {
  const files: MarkdownCandidate[] = []
  const directories: DirectoryCandidate[] = []

  // 仅当后端未预填 children（例如扁平 mock 或浅层列举）时才按层并行补拉子目录。
  const unexpandedDirs = entries.filter(
    (entry) => entry.is_dir && depth < maxDepth && entry.children === undefined,
  )
  const fetchedByPath = new Map<string, FileNode[]>()
  if (unexpandedDirs.length > 0) {
    const remainingDepth = Math.max(1, maxDepth - depth)
    const fetched = await Promise.all(
      unexpandedDirs.map(async (dir) => ({
        path: dir.path,
        children: await safeListDirectory(dir.path, { maxDepth: remainingDepth }, listDir),
      })),
    )
    for (const item of fetched) {
      fetchedByPath.set(item.path, item.children)
    }
  }

  for (const entry of entries) {
    if (!entry.is_dir) {
      if (entry.name.toLowerCase().endsWith(".md")) {
        files.push({ name: stripMarkdownExt(entry.name), path: entry.path })
      }
      continue
    }

    if (depth >= maxDepth) {
      directories.push({ name: entry.name, path: entry.path, children: [] })
      continue
    }

    const childNodes = Array.isArray(entry.children)
      ? entry.children
      : (fetchedByPath.get(entry.path) ?? [])
    const childResult = await walkMarkdownEntries(childNodes, depth + 1, maxDepth, listDir)
    directories.push({ name: entry.name, path: entry.path, children: childResult.files })
    files.push(...childResult.files)
    directories.push(...childResult.directories)
  }

  return { files, directories }
}

async function collectMarkdownCandidates(
  rootDir: string,
  depth = 0,
  maxDepth = 3,
  listDir: ListDirectoryFn = listDirectory,
): Promise<{ files: MarkdownCandidate[]; directories: DirectoryCandidate[] }> {
  const entries = await safeListDirectory(rootDir, { maxDepth: maxDepth + 1 }, listDir)
  return walkMarkdownEntries(entries, depth, maxDepth, listDir)
}

function scoreCandidate(query: string, candidate: MarkdownCandidate): number {
  const normalizedQuery = normalizeResourceName(query)
  const normalizedName = normalizeResourceName(candidate.name)
  if (!normalizedQuery || !normalizedName) return 0
  if (normalizedName === normalizedQuery) return 100
  if (normalizedName.includes(normalizedQuery) || normalizedQuery.includes(normalizedName)) return 80

  const chapterMatch = normalizedQuery.match(/第?(\d+)章/)
  if (chapterMatch && normalizedName.includes(chapterMatch[1]) && normalizedName.includes("章")) {
    return 60
  }

  const queryChapterNumber = extractChapterNumber(query)
  const candidateChapterNumber = extractChapterNumber(candidate.name)
  if (
    queryChapterNumber !== null &&
    candidateChapterNumber !== null &&
    queryChapterNumber === candidateChapterNumber
  ) {
    return 70
  }

  return 0
}

function formatCandidateList(candidates: MarkdownCandidate[], limit = 8): string {
  return candidates
    .slice(0, limit)
    .map((candidate, index) => `${index + 1}. ${candidate.name}`)
    .join("\n")
}

function pickSingleMatch(query: string, candidates: MarkdownCandidate[]): MarkdownCandidate | null {
  const ranked = candidates
    .map((candidate) => ({ candidate, score: scoreCandidate(query, candidate) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)

  if (ranked.length === 0) return null
  if (ranked.length === 1) return ranked[0].candidate
  return ranked[0].score > ranked[1].score ? ranked[0].candidate : null
}

function findDirectoryMatch(query: string, directories: DirectoryCandidate[]): DirectoryCandidate | null {
  const normalizedQuery = normalizeResourceName(query)
  return directories.find((directory) => normalizeResourceName(directory.name) === normalizedQuery) ?? null
}

/**
 * Resolve and read a markdown resource. On success, mutates `params.path` to the
 * absolute file that was actually read so citation builders don't invent a
 * shallow `wiki/outlines/<name>.md` path that drops nested folders (设定/章纲/…).
 */
export async function readMarkdownResource(
  baseDir: string,
  params: Record<string, unknown>,
  label: string,
  readTextFile: ReadTextFile = readFile,
): Promise<string> {
  const outcome = await resolveMarkdownResource(baseDir, params, label, readTextFile)
  if (outcome.kind === "file") {
    params.path = outcome.resolvedPath
    if (typeof params.name !== "string" || !params.name.trim()) {
      const fileName = outcome.resolvedPath.replace(/\\/g, "/").split("/").pop() ?? ""
      params.name = fileName.replace(/\.md$/i, "")
    }
  }
  return outcome.content
}

async function resolveMarkdownResource(
  baseDir: string,
  params: Record<string, unknown>,
  label: string,
  readTextFile: ReadTextFile = readFile,
): Promise<ReadMarkdownResourceOutcome> {
  const name = typeof params.name === "string" ? params.name.trim() : ""
  const explicitPath = typeof params.path === "string" ? params.path.trim() : ""
  const displayName = name || explicitPath

  if (explicitPath) {
    const resolvedPath = resolveExplicitResourcePath(baseDir, explicitPath)
    if (!resolvedPath) {
      return {
        kind: "error",
        content: `错误：无法读取${label}「${displayName}」，文件路径必须位于${label}目录内`,
      }
    }
    try {
      const content = await readTextFile(resolvedPath)
      return { kind: "file", content, resolvedPath }
    } catch (err) {
      // May be a directory path, or a bare folder name with .md wrongly appended.
      // Fall through to directory / fuzzy resolution using the basename.
      logger.warn("read-markdown-resource", "explicit path read failed, falling back to fuzzy resolution", {
        path: resolvedPath,
        error: toErrorMessage(err),
      })
    }
  }

  const queryName = name
    || (explicitPath ? stripMarkdownExt(explicitPath.replace(/\\/g, "/").split("/").pop() ?? "") : "")
  if (!queryName) {
    return { kind: "error", content: `错误：缺少${label}名称或文件路径` }
  }

  const directPath = isAbsolutePath(queryName)
    ? null
    : resolveExplicitResourcePath(baseDir, ensureMarkdownName(queryName))
  if (!directPath) {
    return {
      kind: "error",
      content: `错误：无法读取${label}「${displayName}」，文件路径必须位于${label}目录内`,
    }
  }
  try {
    const content = await readTextFile(directPath)
    return { kind: "file", content, resolvedPath: directPath }
  } catch (err) {
    // 继续用目录候选纠错。
    logger.warn("read-markdown-resource", "direct path read failed, falling back to directory scan", {
      path: directPath,
      error: toErrorMessage(err),
    })
  }

  const normalizedBase = normalizeLexicalPath(baseDir)
  const listDir = resolveRunDirectoryCache(readTextFile)?.listDirectory ?? listDirectory
  const { files, directories } = await collectMarkdownCandidates(baseDir, 0, 3, listDir)
  const directoryMatch = findDirectoryMatch(queryName, directories)
  if (directoryMatch) {
    const nestedList = formatCandidateList(directoryMatch.children)
    return {
      kind: "directory",
      content: nestedList
        ? `「${queryName}」是目录，不是单个${label}。可读取以下条目：\n${nestedList}`
        : `「${queryName}」是目录，但目录下没有找到可读取的 .md 条目。`,
    }
  }

  const singleMatch = pickSingleMatch(queryName, files)
  if (singleMatch) {
    const normalizedMatch =
      normalizedBase && isPathInside(singleMatch.path, normalizedBase)
        ? normalizeLexicalPath(singleMatch.path)
        : null
    if (!normalizedMatch) {
      return {
        kind: "error",
        content: `错误：无法读取${label}「${displayName}」，文件路径必须位于${label}目录内`,
      }
    }
    try {
      const content = await readTextFile(normalizedMatch)
      return { kind: "file", content, resolvedPath: normalizedMatch }
    } catch (err) {
      logger.warn("read-markdown-resource", "matched resource read failed", {
        path: normalizedMatch,
        error: toErrorMessage(err),
      })
      return {
        kind: "error",
        content: `错误：已匹配到${label}「${singleMatch.name}」，但无法读取文件，请确认文件存在`,
      }
    }
  }

  const available = formatCandidateList(files)
  return {
    kind: "error",
    content: available
      ? `错误：无法读取${label}「${displayName}」。可用候选：\n${available}`
      : `错误：无法读取${label}「${displayName}」，请确认文件存在`,
  }
}
