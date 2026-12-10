/**
 * Wave 3 零 LLM 沙箱化推演只读工具（`deduction.list` / `deduction.read`）。
 *
 * 严格约束：
 * 1. 纯只读、零写盘、零 LLM 调用（不导入 `@/lib/novel/*` 或写文件命令）；
 * 2. 所有文件访问严格限定在 `<projectRoot>/.niko-buddy/simulations/` 沙箱内；
 * 3. SEC-4 防护：拒绝 `..`、URL 编码逃逸、控制字符、绝对路径/盘符/UNC、前缀欺骗、dotfile、保留设备名、非白名单扩展名及符号链接/联接点。
 */
import { listDirectory, readFile } from "@/commands/fs"
import {
  hasUnsafeEncodedPathTokens,
  isPathInside,
  normalizeLexicalPath,
} from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"

export const DEDUCTION_SIMULATIONS_SUBDIR = ".niko-buddy/simulations" as const

export const DEDUCTION_CATEGORIES = [
  "all",
  "frameworks",
  "results",
  "bindings",
  "interviews",
  "exports",
] as const

export type DeductionCategory = (typeof DEDUCTION_CATEGORIES)[number]
export type DeductionEntryCategory = Exclude<DeductionCategory, "all"> | "other"

export const DEDUCTION_ALLOWED_EXTENSIONS = [".md", ".json"] as const
export type DeductionAllowedExt = (typeof DEDUCTION_ALLOWED_EXTENSIONS)[number]

export const DEDUCTION_LIST_DEFAULT_LIMIT = 50
export const DEDUCTION_LIST_MAX_LIMIT = 200
export const DEDUCTION_MAX_OFFSET = 100_000
export const DEDUCTION_MAX_QUERY_CHARS = 200

export const DEDUCTION_READ_DEFAULT_LIMIT = 20_000
export const DEDUCTION_READ_MAX_LIMIT = 50_000
export const DEDUCTION_READ_MAX_OFFSET = 10_000_000
export const DEDUCTION_MAX_REL_PATH_CHARS = 320

 
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/
const ENCODED_TRAVERSAL_RE = /%(?:25|2e|2f|5c|7f|0[0-9a-f]|1[0-9a-f])/i
const PERCENT_ENCODED_BYTE_RE = /%[0-9a-f]{2}/i
const MAX_PERCENT_DECODE_PASSES = 16
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i
const MISSING_PATH_ERROR_RE =
  /enoent|no such file|not found|does not exist|cannot find|不存在|找不到/i

const KNOWN_TOP_LEVEL_CATEGORIES = new Set<Exclude<DeductionCategory, "all">>([
  "frameworks",
  "results",
  "bindings",
  "interviews",
  "exports",
])

export interface DeductionReadMeta {
  readonly zeroLlm: true
  readonly readOnly: true
  readonly writesPerformed: 0
  readonly sandboxRoot: typeof DEDUCTION_SIMULATIONS_SUBDIR
}

const READ_ONLY_META: DeductionReadMeta = {
  zeroLlm: true,
  readOnly: true,
  writesPerformed: 0,
  sandboxRoot: DEDUCTION_SIMULATIONS_SUBDIR,
}

export interface DeductionReadDeps {
  readFileText?: (path: string) => Promise<string>
  listDirectory?: (path: string, options?: { maxDepth?: number }) => Promise<FileNode[]>
  isSymlinkOrReparse?: (path: string) => Promise<boolean>
}

export interface DeductionSimulationEntry {
  relativePath: string
  category: DeductionEntryCategory
  name: string
  ext: DeductionAllowedExt
  mtimeMs: number | null
}

export interface DeductionListResult {
  rootRelative: typeof DEDUCTION_SIMULATIONS_SUBDIR
  exists: boolean
  category: DeductionCategory
  query: string | null
  total: number
  offset: number
  limit: number
  returned: number
  hasMore: boolean
  items: DeductionSimulationEntry[]
  meta: DeductionReadMeta
}

export interface DeductionReadResult {
  relativePath: string
  category: DeductionEntryCategory
  ext: DeductionAllowedExt
  content: string
  totalChars: number
  offset: number
  limit: number
  returnedChars: number
  truncated: boolean
  hasMore: boolean
  meta: DeductionReadMeta
}

function assertObjectParams(
  params: unknown,
  allowedKeys: readonly string[],
): Record<string, unknown> {
  if (params === undefined) {
    return {}
  }
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw new Error("deduction params must be a JSON object")
  }
  const obj = params as Record<string, unknown>
  const allowedSet = new Set(allowedKeys)
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new Error(`Unexpected parameter "${key}"`)
    }
  }
  return obj
}

function readOptionalIntInRange(
  obj: Record<string, unknown>,
  field: string,
  min: number,
  max: number,
  defaultValue: number,
): number {
  const raw = obj[field]
  if (raw === undefined || raw === null) {
    return defaultValue
  }
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    throw new Error(`'${field}' must be an integer`)
  }
  if (raw < min || raw > max) {
    throw new Error(`'${field}' must be between ${min} and ${max}`)
  }
  return raw
}

function readOptionalCategory(obj: Record<string, unknown>): DeductionCategory {
  const raw = obj.category
  if (raw === undefined || raw === null) {
    return "all"
  }
  if (typeof raw !== "string") {
    throw new Error("'category' must be a string")
  }
  if (!(DEDUCTION_CATEGORIES as readonly string[]).includes(raw)) {
    throw new Error(
      `'category' must be one of: ${DEDUCTION_CATEGORIES.join(", ")}`,
    )
  }
  return raw as DeductionCategory
}

function readOptionalQuery(obj: Record<string, unknown>): string | null {
  const raw = obj.query
  if (raw === undefined || raw === null) {
    return null
  }
  if (typeof raw !== "string") {
    throw new Error("'query' must be a string")
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    throw new Error("'query' must not contain control characters")
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    throw new Error("'query' must not be empty when provided")
  }
  if (trimmed.length > DEDUCTION_MAX_QUERY_CHARS) {
    throw new Error(`'query' must be at most ${DEDUCTION_MAX_QUERY_CHARS} characters`)
  }
  return trimmed
}

function resolveSimulationRoot(projectPath: string): string {
  if (typeof projectPath !== "string" || projectPath.trim().length === 0) {
    throw new Error("projectPath must be a non-empty string")
  }
  if (CONTROL_CHAR_RE.test(projectPath)) {
    throw new Error("projectPath contains control characters")
  }
  const normalizedRoot = normalizeLexicalPath(projectPath)
  if (!normalizedRoot) {
    throw new Error("Invalid projectPath")
  }
  const simRoot = normalizeLexicalPath(`${normalizedRoot}/${DEDUCTION_SIMULATIONS_SUBDIR}`)
  if (!simRoot || !isPathInside(simRoot, normalizedRoot)) {
    throw new Error("Failed to resolve simulation sandbox root")
  }
  return simRoot
}

function parseAllowlistedExtension(segment: string): DeductionAllowedExt {
  const lower = segment.toLowerCase()
  for (const ext of DEDUCTION_ALLOWED_EXTENSIONS) {
    if (lower.endsWith(ext) && segment.length > ext.length) {
      return ext
    }
  }
  throw new Error(
    `Unsupported simulation file extension; allowed: ${DEDUCTION_ALLOWED_EXTENSIONS.join(", ")}`,
  )
}

function classifySimulationCategory(relativePath: string): DeductionEntryCategory {
  const firstSlash = relativePath.indexOf("/")
  const topDir = firstSlash === -1 ? "" : relativePath.slice(0, firstSlash)
  if (KNOWN_TOP_LEVEL_CATEGORIES.has(topDir as Exclude<DeductionCategory, "all">)) {
    return topDir as Exclude<DeductionCategory, "all">
  }
  return "other"
}

function assertSafeLexicalSimulationPathShape(candidate: string): void {
  if (candidate.length === 0 || candidate.trim().length === 0) {
    throw new Error("'relativePath' must not be empty")
  }
  if (candidate !== candidate.trim()) {
    throw new Error("'relativePath' must not have leading or trailing whitespace")
  }
  if (CONTROL_CHAR_RE.test(candidate)) {
    throw new Error("'relativePath' must not contain control characters")
  }
  if (
    candidate.includes("\\") ||
    candidate.includes(":") ||
    candidate.startsWith("/") ||
    candidate.startsWith("~")
  ) {
    throw new Error(
      "'relativePath' must be a relative forward-slash path inside .niko-buddy/simulations/",
    )
  }

  for (const seg of candidate.split("/")) {
    if (
      seg.length === 0 ||
      seg === "." ||
      seg === ".." ||
      seg.startsWith(".") ||
      WINDOWS_RESERVED_NAME_RE.test(seg)
    ) {
      throw new Error(`Unsafe path segment "${seg}" in 'relativePath'`)
    }
  }
}

function assertNoUnsafeEncodedSimulationPathTokens(raw: string): void {
  let current = raw
  let decodedAny = false

  for (let pass = 0; pass < MAX_PERCENT_DECODE_PASSES; pass += 1) {
    if (
      hasUnsafeEncodedPathTokens(current) ||
      ENCODED_TRAVERSAL_RE.test(current)
    ) {
      throw new Error("'relativePath' must not contain encoded path traversal tokens")
    }
    assertSafeLexicalSimulationPathShape(current)

    if (!PERCENT_ENCODED_BYTE_RE.test(current)) {
      break
    }

    let decoded: string
    try {
      decoded = decodeURIComponent(current)
    } catch {
      throw new Error("'relativePath' contains malformed percent-encoding")
    }

    if (decoded === current) {
      break
    }
    decodedAny = true

    if (
      decoded.includes("%") ||
      decoded.split("/").length !== current.split("/").length
    ) {
      throw new Error("'relativePath' must not contain encoded path traversal tokens")
    }
    current = decoded
  }

  if (
    PERCENT_ENCODED_BYTE_RE.test(current) ||
    ENCODED_TRAVERSAL_RE.test(current) ||
    hasUnsafeEncodedPathTokens(current) ||
    (decodedAny && current.includes("%"))
  ) {
    throw new Error("'relativePath' must not contain multi-layer encoded path tokens")
  }
  assertSafeLexicalSimulationPathShape(current)
}

function validateSafeSimulationRelativePath(raw: unknown): {
  relativePath: string
  ext: DeductionAllowedExt
  category: DeductionEntryCategory
} {
  if (typeof raw !== "string") {
    throw new Error("'relativePath' is required and must be a string")
  }
  if (raw.length > DEDUCTION_MAX_REL_PATH_CHARS) {
    throw new Error(
      `'relativePath' must be at most ${DEDUCTION_MAX_REL_PATH_CHARS} characters`,
    )
  }
  assertSafeLexicalSimulationPathShape(raw)
  assertNoUnsafeEncodedSimulationPathTokens(raw)

  const segments = raw.split("/")
  const ext = parseAllowlistedExtension(segments[segments.length - 1] ?? "")
  const category = classifySimulationCategory(raw)
  return {
    relativePath: raw,
    ext,
    category,
  }
}

function resolveContainedSimulationFile(
  simRoot: string,
  rawRelativePath: unknown,
): {
  relativePath: string
  resolvedAbs: string
  ext: DeductionAllowedExt
  category: DeductionEntryCategory
} {
  const validated = validateSafeSimulationRelativePath(rawRelativePath)
  const resolvedAbs = normalizeLexicalPath(`${simRoot}/${validated.relativePath}`)
  if (
    !resolvedAbs ||
    resolvedAbs === simRoot ||
    !isPathInside(resolvedAbs, simRoot)
  ) {
    throw new Error("Resolved path escapes .niko-buddy/simulations sandbox")
  }
  return {
    ...validated,
    resolvedAbs,
  }
}

const SYMLINK_CHECK_CONCURRENCY = 16

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let cursor = 0
  const workerCount = Math.min(concurrency, items.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const index = cursor
        cursor += 1
        if (index >= items.length) break
        results[index] = await worker(items[index]!)
      }
    }),
  )
  return results
}

type PrunedSimulationCandidate =
  | { kind: "dir"; node: FileNode }
  | { kind: "file"; node: FileNode; entry: DeductionSimulationEntry }

function pruneLexicalSimulationNode(
  simRoot: string,
  node: FileNode,
): PrunedSimulationCandidate | null {
  const normalizedNode = normalizeLexicalPath(node.path)
  if (
    !normalizedNode ||
    normalizedNode === simRoot ||
    !isPathInside(normalizedNode, simRoot)
  ) {
    return null
  }
  const rel = normalizedNode.slice(simRoot.length + 1)
  if (!rel) {
    return null
  }
  const segments = rel.split("/")
  if (
    segments.some(
      (seg) =>
        seg.length === 0 ||
        seg === "." ||
        seg === ".." ||
        seg.startsWith(".") ||
        WINDOWS_RESERVED_NAME_RE.test(seg),
    )
  ) {
    return null
  }

  if (node.is_dir) {
    return { kind: "dir", node }
  }

  try {
    const validated = validateSafeSimulationRelativePath(rel)
    return {
      kind: "file",
      node,
      entry: {
        relativePath: validated.relativePath,
        category: validated.category,
        name: node.name,
        ext: validated.ext,
        mtimeMs:
          typeof node.mtime_ms === "number" && Number.isFinite(node.mtime_ms)
            ? node.mtime_ms
            : null,
      },
    }
  } catch (err) {
    // 跳过非白名单扩展名或非法命名条目
    logger.warn("mcp:deduction-read", "skip unsafe simulation path entry", {
      relativePath: rel,
      error: toErrorMessage(err),
    })
    return null
  }
}

async function assertNoSymlinkInPrefixes(
  simRoot: string,
  relativePath: string,
  isSymlinkOrReparse?: (path: string) => Promise<boolean>,
): Promise<void> {
  if (!isSymlinkOrReparse) {
    return
  }
  const prefixes: string[] = [simRoot]
  let current = simRoot
  for (const seg of relativePath.split("/")) {
    current = `${current}/${seg}`
    prefixes.push(current)
  }
  // 并行校验所有路径前缀，但严格按由浅入深（shallowest-first）顺序抛错
  const outcomes = await Promise.allSettled(
    prefixes.map((target) => isSymlinkOrReparse(target)),
  )
  for (let i = 0; i < outcomes.length; i += 1) {
    const outcome = outcomes[i]!
    if (outcome.status === "rejected") {
      throw outcome.reason
    }
    if (outcome.value) {
      throw new Error(
        i === 0
          ? "Symlink or reparse point is forbidden at simulation root"
          : `Symlink or reparse point is forbidden inside .niko-buddy/simulations: ${relativePath}`,
      )
    }
  }
}

async function collectSafeEntries(
  simRoot: string,
  nodes: FileNode[],
  isSymlinkOrReparse?: (path: string) => Promise<boolean>,
): Promise<DeductionSimulationEntry[]> {
  const entries: DeductionSimulationEntry[] = []
  let frontier: FileNode[] = [...nodes]

  while (frontier.length > 0) {
    // 先执行零 I/O 词法、dotfile、沙箱与白名单扩展名剪枝，再对存活节点做有界并行 symlink 校验
    const candidates: PrunedSimulationCandidate[] = []
    for (const node of frontier) {
      if (!node) continue
      const pruned = pruneLexicalSimulationNode(simRoot, node)
      if (pruned) candidates.push(pruned)
    }
    if (candidates.length === 0) break

    const symlinkFlags = isSymlinkOrReparse
      ? await mapWithConcurrency(candidates, SYMLINK_CHECK_CONCURRENCY, (item) =>
          isSymlinkOrReparse(item.node.path),
        )
      : null

    const nextFrontier: FileNode[] = []
    for (let i = 0; i < candidates.length; i += 1) {
      if (symlinkFlags?.[i]) continue
      const candidate = candidates[i]!
      if (candidate.kind === "dir") {
        if (Array.isArray(candidate.node.children)) {
          for (const child of candidate.node.children) {
            nextFrontier.push(child)
          }
        }
      } else {
        entries.push(candidate.entry)
      }
    }
    frontier = nextFrontier
  }

  entries.sort((a, b) => a.relativePath.localeCompare(b.relativePath, "en"))
  return entries
}

/**
 * 零 LLM、只读列举 `<projectRoot>/.niko-buddy/simulations/` 下的推演产物。
 */
export async function listSimulations(
  projectPath: string,
  params: unknown = {},
  deps: DeductionReadDeps = {},
): Promise<DeductionListResult> {
  const obj = assertObjectParams(params, ["category", "query", "offset", "limit"])
  const category = readOptionalCategory(obj)
  const query = readOptionalQuery(obj)
  const offset = readOptionalIntInRange(obj, "offset", 0, DEDUCTION_MAX_OFFSET, 0)
  const limit = readOptionalIntInRange(
    obj,
    "limit",
    1,
    DEDUCTION_LIST_MAX_LIMIT,
    DEDUCTION_LIST_DEFAULT_LIMIT,
  )

  const simRoot = resolveSimulationRoot(projectPath)
  const listDir = deps.listDirectory ?? listDirectory

  let tree: FileNode[]
  let exists = true
  try {
    if (deps.isSymlinkOrReparse && (await deps.isSymlinkOrReparse(simRoot))) {
      throw new Error("Symlink or reparse point is forbidden at simulation root")
    }
    tree = await listDir(simRoot, { maxDepth: 10 })
  } catch (err) {
    const msg = toErrorMessage(err)
    if (MISSING_PATH_ERROR_RE.test(msg)) {
      exists = false
      tree = []
    } else {
      throw err
    }
  }

  const allEntries = exists
    ? await collectSafeEntries(simRoot, tree, deps.isSymlinkOrReparse)
    : []

  const filtered = allEntries.filter((entry) => {
    if (category !== "all" && entry.category !== category) {
      return false
    }
    if (query) {
      const needle = query.toLowerCase()
      return (
        entry.relativePath.toLowerCase().includes(needle) ||
        entry.name.toLowerCase().includes(needle)
      )
    }
    return true
  })

  const page = filtered.slice(offset, offset + limit)
  return {
    rootRelative: DEDUCTION_SIMULATIONS_SUBDIR,
    exists,
    category,
    query,
    total: filtered.length,
    offset,
    limit,
    returned: page.length,
    hasMore: offset + page.length < filtered.length,
    items: page,
    meta: READ_ONLY_META,
  }
}

/**
 * 零 LLM、只读读取 `<projectRoot>/.niko-buddy/simulations/` 内的指定白名单推演文件。
 */
export async function readSimulation(
  projectPath: string,
  params: unknown,
  deps: DeductionReadDeps = {},
): Promise<DeductionReadResult> {
  const obj = assertObjectParams(params, ["relativePath", "offset", "limit"])
  const simRoot = resolveSimulationRoot(projectPath)
  const resolved = resolveContainedSimulationFile(simRoot, obj.relativePath)
  const offset = readOptionalIntInRange(
    obj,
    "offset",
    0,
    DEDUCTION_READ_MAX_OFFSET,
    0,
  )
  const limit = readOptionalIntInRange(
    obj,
    "limit",
    1,
    DEDUCTION_READ_MAX_LIMIT,
    DEDUCTION_READ_DEFAULT_LIMIT,
  )

  await assertNoSymlinkInPrefixes(
    simRoot,
    resolved.relativePath,
    deps.isSymlinkOrReparse,
  )

  const readText = deps.readFileText ?? ((p: string) => readFile(p))
  let raw: string
  try {
    raw = await readText(resolved.resolvedAbs)
  } catch (err) {
    const msg = toErrorMessage(err)
    if (MISSING_PATH_ERROR_RE.test(msg)) {
      throw new Error(`Simulation file not found: ${resolved.relativePath}`)
    }
    throw new Error(`Failed to read simulation file: ${resolved.relativePath} (${msg})`)
  }

  const totalChars = raw.length
  const content = raw.slice(offset, offset + limit)
  const returnedChars = content.length
  const hasMore = offset + returnedChars < totalChars
  const truncated = offset > 0 || hasMore

  return {
    relativePath: resolved.relativePath,
    category: resolved.category,
    ext: resolved.ext,
    content,
    totalChars,
    offset,
    limit,
    returnedChars,
    truncated,
    hasMore,
    meta: READ_ONLY_META,
  }
}
