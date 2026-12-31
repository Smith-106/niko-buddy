import { writeFile, writeFileAtomic, writeFilesAtomic, fileExists, createDirectory, readFile, readFileAsBase64, listDirectory } from "@/commands/fs"
import { parseFrontmatter, type FrontmatterParseResult } from "@/lib/frontmatter"
import { getFileStem, normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"
import i18n from "@/i18n"
import { findChapterFileByNumber } from "./chapter-utils"
import type { ChapterDraft, DraftAdoptionGate, DraftGateStatus, DraftStatus } from "../lifecycle-types"
import { DRAFTS_DIR } from "../lifecycle-types"
import { computeCheckpointDigest } from "../pipeline/checkpoint-digest"
import { isChapterPage, parseChapterNumber } from "./chapter-meta"
import { parseChapterOrdinal } from "./chapter-typography"
import { finalizeChapterFrontmatterBlock } from "./formal-writeback"
import { withProjectLock } from "../novel-locks"

const DRAFT_ID = /^[a-zA-Z0-9_-]+$/
const BASE_SNAPSHOT_SHA256 = /^[a-f0-9]{64}$/

/** 计算正式章基底快照 SHA-256（64 位小写 hex），供 `base_snapshot_id` 乐观锁比对。 */
export function computeBaseSnapshotId(text: string): Promise<string> {
  return computeCheckpointDigest(text)
}

function generateDraftId(): string {
  return `draft_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
}

function draftsDir(projectPath: string): string {
  return `${projectRoot(projectPath)}/${DRAFTS_DIR}`
}

async function ensureDraftsDir(projectPath: string): Promise<void> {
  const dir = draftsDir(projectPath)
  if (!await fileExists(dir)) {
    await createDirectory(dir)
  }
}

function buildDraftContent(draft: ChapterDraft): string {
  const metaLines: string[] = [
    `draft_id: ${draft.id}`,
    `chapter_name: ${JSON.stringify(draft.chapterName)}`,
    `status: ${draft.status}`,
    `created_at: ${draft.createdAt}`,
  ]
  if (draft.sourceConversationId) metaLines.push(`source_conversation_id: ${draft.sourceConversationId}`)
  if (draft.sourceMessageId) metaLines.push(`source_message_id: ${draft.sourceMessageId}`)
  if (typeof draft.parentDraftId === "string" && DRAFT_ID.test(draft.parentDraftId)) {
    metaLines.push(`parent_draft_id: ${draft.parentDraftId}`)
  }
  if (typeof draft.revisionRound === "number" && Number.isInteger(draft.revisionRound) && draft.revisionRound >= 1) {
    metaLines.push(`revision_round: ${draft.revisionRound}`)
  }
  if (typeof draft.baseSnapshotId === "string" && BASE_SNAPSHOT_SHA256.test(draft.baseSnapshotId)) {
    metaLines.push(`base_snapshot_id: ${draft.baseSnapshotId}`)
  }
  if (typeof draft.targetPath === "string" && draft.targetPath.trim().length > 0) {
    metaLines.push(`target_path: ${JSON.stringify(draft.targetPath.trim())}`)
  }
  // 截断稿只在持久化层留 trace：采纳决策点必须能看出「这是截断稿，不是完整章」。
  if (draft.partial) metaLines.push("partial: true")
  if (draft.adoptionGate) {
    metaLines.push(`adoption_gate: ${draft.adoptionGate.status}`)
    if (draft.adoptionGate.bodySha256) metaLines.push(`reviewed_body_sha256: ${draft.adoptionGate.bodySha256}`)
  }
  return `---\n${metaLines.join("\n")}\n---\n\n${draft.content}`
}

export async function writeDraft(
  projectPath: string,
  chapterName: string,
  content: string,
  meta?: {
    sourceConversationId?: string
    sourceMessageId?: string
    partial?: boolean
    adoptionGate?: DraftGateStatus
    parentDraftId?: string
    revisionRound?: number
    baseSnapshotId?: string
  },
): Promise<ChapterDraft> {
  await ensureDraftsDir(projectPath)
  const partial = meta?.partial === true || meta?.adoptionGate === "partial"
  let gateStatus = partial ? "partial" : meta?.adoptionGate
  if (gateStatus === "passed" && readDraftChapterNumber(chapterName) === undefined) gateStatus = "unassessed"
  const adoptionGate: DraftAdoptionGate | undefined = gateStatus === "passed"
    ? { status: gateStatus, bodySha256: await digestDraftBody(chapterName, content) }
    : gateStatus ? { status: gateStatus } : undefined
  const parentDraftId =
    typeof meta?.parentDraftId === "string" && DRAFT_ID.test(meta.parentDraftId)
      ? meta.parentDraftId
      : undefined
  const revisionRound =
    typeof meta?.revisionRound === "number" && Number.isInteger(meta.revisionRound) && meta.revisionRound >= 1
      ? meta.revisionRound
      : undefined
  const baseSnapshotId =
    typeof meta?.baseSnapshotId === "string" && BASE_SNAPSHOT_SHA256.test(meta.baseSnapshotId)
      ? meta.baseSnapshotId
      : undefined
  const draft: ChapterDraft = {
    id: generateDraftId(),
    chapterName,
    content,
    createdAt: Date.now(),
    status: "draft",
    sourceConversationId: meta?.sourceConversationId,
    sourceMessageId: meta?.sourceMessageId,
    ...(parentDraftId ? { parentDraftId } : {}),
    ...(revisionRound !== undefined ? { revisionRound } : {}),
    ...(baseSnapshotId ? { baseSnapshotId } : {}),
    ...(partial ? { partial: true } : {}),
    ...(adoptionGate ? { adoptionGate } : {}),
  }
  const filePath = `${draftsDir(projectPath)}/${draft.id}.md`
  await writeFileAtomic(filePath, buildDraftContent(draft))
  if (draft.adoptionGate === undefined && !isExplicitManualSource(meta?.sourceConversationId)) {
    return { ...draft, adoptionGate: { status: "unassessed" } }
  }
  return draft
}

export interface DraftManagerDeps {
  fileExists: (path: string) => Promise<boolean>
  createDirectory: (path: string) => Promise<void>
  writeFile: (path: string, contents: string) => Promise<void>
  writeFileAtomic: (path: string, contents: string) => Promise<void>
  readFile: (path: string) => Promise<string>
  listDirectory: (path: string) => Promise<FileNode[]>
  // 保留旧依赖注入形状；实际读写必须有精确字节与批量写能力，不降级。
  readFileAsBase64?: typeof readFileAsBase64
  writeFilesAtomic?: typeof writeFilesAtomic
}

const defaultDeps: DraftManagerDeps = {
  fileExists,
  createDirectory,
  writeFile,
  writeFileAtomic,
  readFile,
  listDirectory,
  readFileAsBase64: (path) => readFileAsBase64(path),
  writeFilesAtomic,
}

const MARKDOWN_PATH = /\/[^/]+\.md$/i
const DRAFT_STATUSES: readonly DraftStatus[] = ["draft", "confirming", "saving", "saved", "failed"]

const DRAFT_GATE_STATES = new Set<string>(["passed", "unassessed", "blocked", "manual_review", "partial"] satisfies DraftGateStatus[])

export function readDraftChapterNumber(chapterName: string): number | undefined {
  // #162.2：先取 basename 并剥离 .md 后缀，兼容 chapter-001.md..chapter-084.md 与带目录路径。
  const normalized = normalizePath(chapterName).trim()
  const baseName = normalized.split("/").pop() ?? normalized
  const stem = baseName.replace(/\.md$/i, "").trim()
  if (!stem) return undefined
  const canonical = parseChapterOrdinal(stem)
  if (canonical !== null) return Number.isSafeInteger(canonical) && canonical > 0 ? canonical : undefined
  const english = Number(/^(?:chapter|ch)[-_\s]?0*(\d+)(?:$|[-_\s.])/i.exec(stem)?.[1])
  return Number.isSafeInteger(english) && english > 0 ? english : undefined
}

function digestDraftBody(chapterName: string, content: string): Promise<string> {
  return computeCheckpointDigest(JSON.stringify([chapterName, content]))
}

export function getDraftGateStatus(draft: Pick<ChapterDraft, "partial" | "adoptionGate">): DraftGateStatus {
  if (draft.partial === true || draft.adoptionGate?.status === "partial") return "partial"
  if (draft.adoptionGate == null) return "passed"
  const status = draft.adoptionGate.status
  return typeof status === "string" && DRAFT_GATE_STATES.has(status)
    ? (status as DraftGateStatus)
    : "unassessed"
}

export function draftNeedsGateReview(draft: Pick<ChapterDraft, "partial" | "adoptionGate">): boolean {
  return getDraftGateStatus(draft) !== "passed"
}

export function isExplicitManualSource(source: unknown): boolean {
  return typeof source === "string" && (source === "manual" || source.startsWith("user:"))
}

function parseDraftAdoptionGate(raw: Record<string, unknown>): DraftAdoptionGate | undefined {
  const source = raw.source_conversation_id
  const status = raw.adoption_gate
  if (status === undefined && isExplicitManualSource(source)) return undefined
  if (typeof status !== "string" || !DRAFT_GATE_STATES.has(status)) return { status: "unassessed" }
  if (status !== "passed") return { status: status as DraftGateStatus }
  const bodySha256 = raw.reviewed_body_sha256
  return typeof bodySha256 === "string" && /^[a-f0-9]{64}$/.test(bodySha256)
    ? { status: "passed", bodySha256 }
    : { status: "unassessed" }
}

function projectRoot(projectPath: string): string {
  return normalizePath(projectPath).replace(/\/+$/, "")
}

function parseStoredDraft(text: string, fallbackId: string): ChapterDraft | null {
  // 头部后的第一个空行属于存储格式，余下字节全是正文。通用解析器会贪婪消费空行。
  const header = /^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)?.[0]
  if (!header) return null
  const { frontmatter } = parseFrontmatter(header.replace(/^\uFEFF/, ""))
  if (!frontmatter) return null
  const raw = frontmatter as Record<string, unknown>
  const id = String(raw.draft_id ?? fallbackId)
  const chapterName = String(raw.chapter_name ?? "")
  if (id !== fallbackId || !chapterName.trim()) return null
  const statusRaw = String(raw.status ?? "draft")
  const status = DRAFT_STATUSES.includes(statusRaw as DraftStatus) ? statusRaw as DraftStatus : "draft"
  const createdAt = Number(raw.created_at)
  const partial = raw.partial === true || raw.partial === "true" || raw.adoption_gate === "partial"
  const adoptionGate = partial ? { status: "partial" as const } : parseDraftAdoptionGate(raw)
  const rawParentDraftId = typeof raw.parent_draft_id === "string" ? raw.parent_draft_id.trim() : ""
  const parentDraftId = rawParentDraftId && DRAFT_ID.test(rawParentDraftId) ? rawParentDraftId : undefined
  const rawRevisionRound =
    typeof raw.revision_round === "number"
      ? raw.revision_round
      : typeof raw.revision_round === "string" && /^\d+$/.test(raw.revision_round.trim())
        ? Number(raw.revision_round.trim())
        : NaN
  const revisionRound = Number.isSafeInteger(rawRevisionRound) && rawRevisionRound >= 1 ? rawRevisionRound : undefined
  const rawBaseSnapshotId = typeof raw.base_snapshot_id === "string" ? raw.base_snapshot_id.trim() : ""
  const baseSnapshotId = BASE_SNAPSHOT_SHA256.test(rawBaseSnapshotId) ? rawBaseSnapshotId : undefined
  const rawTargetPath = typeof raw.target_path === "string" ? raw.target_path.trim() : ""
  const targetPath = rawTargetPath.length > 0 ? normalizePath(rawTargetPath) : undefined
  return {
    id,
    chapterName,
    content: text.slice(header.length).replace(/^\r?\n/, ""),
    createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
    status,
    sourceConversationId: raw.source_conversation_id ? String(raw.source_conversation_id) : undefined,
    sourceMessageId: raw.source_message_id ? String(raw.source_message_id) : undefined,
    ...(parentDraftId ? { parentDraftId } : {}),
    ...(revisionRound !== undefined ? { revisionRound } : {}),
    ...(baseSnapshotId ? { baseSnapshotId } : {}),
    ...(targetPath ? { targetPath } : {}),
    ...(partial ? { partial: true } : {}),
    ...(adoptionGate ? { adoptionGate } : {}),
  }
}

async function readExactMarkdown(path: string, deps: DraftManagerDeps): Promise<string> {
  if (!deps.readFileAsBase64) throw new Error("Draft storage requires byte-exact reads")
  const { base64 } = await deps.readFileAsBase64(path)
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
    .decode(Uint8Array.from(atob(base64), (byte) => byte.charCodeAt(0)))
}

async function validateStoredDraft(text: string, id: string): Promise<ChapterDraft | null> {
  const draft = parseStoredDraft(text, id)
  if (draft?.adoptionGate?.status === "passed" && (readDraftChapterNumber(draft.chapterName) === undefined
    || await digestDraftBody(draft.chapterName, draft.content) !== draft.adoptionGate.bodySha256)) {
    draft.adoptionGate = { status: "unassessed" }
  }
  return draft
}

async function readStoredDraft(path: string, id: string, deps: DraftManagerDeps): Promise<ChapterDraft | null> {
  return validateStoredDraft(await readExactMarkdown(path, deps), id)
}

function isChapterLeaf(root: string, target: string): boolean {
  const normalizedTarget = normalizePath(target)
  const inChaptersDir =
    normalizedTarget.startsWith(`${root}/wiki/chapters/`) ||
    normalizedTarget.startsWith(`${root}/QM/chapters/`)
  if (!inChaptersDir || !MARKDOWN_PATH.test(normalizedTarget)) return false
  // #201.3：允许分卷子目录（wiki/chapters/** 与 QM/chapters/**），同时拒绝路径穿越与草稿目录
  const relativePath = normalizedTarget.slice(root.length + 1)
  const segments = relativePath.split("/")
  return !segments.some((seg) => !seg || seg === "." || seg === ".." || seg === DRAFTS_DIR)
}

function gatedFilenameNumber(stem: string): number | undefined {
  const canonical = /^chapter-(\d+)$/i.exec(stem)
  // 不让无效的规范文件名被匹配的 header 掩盖。
  return canonical ? Number(canonical[1]) : readDraftChapterNumber(stem)
}

export function formalChapterPathForDraft(
  projectPath: string,
  chapterName: string,
  selectedFile: string | null,
  gated = false,
): string {
  const safeName = chapterName.replace(/[\\/]/g, "").trim()
  if (!safeName) throw new Error("草稿没有章节名")
  const root = projectRoot(projectPath)
  if (!root) throw new Error("没有项目，不能写入正式章")
  if (gated) {
    const chapterNumber = readDraftChapterNumber(chapterName)
    if (chapterNumber === undefined) throw new Error(i18n.t("chat.draftReviewNeedsChapter"))
    const selected = normalizePath(selectedFile ?? "")
    if (isChapterLeaf(root, selected) && gatedFilenameNumber(getFileStem(selected)) === chapterNumber) {
      return selected
    }
    // #201.3：当未命中同章文件且当前选中位于分卷子目录内时，保持新建章落在当前分卷子目录
    if (isChapterLeaf(root, selected)) {
      const selectedParent = selected.slice(0, selected.lastIndexOf("/"))
      if (selectedParent !== `${root}/wiki/chapters` && selectedParent !== `${root}/QM/chapters`) {
        return `${selectedParent}/chapter-${String(chapterNumber).padStart(3, "0")}.md`
      }
    }
    return `${root}/wiki/chapters/chapter-${String(chapterNumber).padStart(3, "0")}.md`
  }
  if (selectedFile) {
    const selected = normalizePath(selectedFile)
    if (getFileStem(selected) === safeName && selected.startsWith(`${root}/`)) {
      return selected
    }
  }
  return `${root}/wiki/chapters/${safeName}.md`
}

/**
 * 归一化外部草稿的目标键（章节级持久熔断键）：
 * 优先按解析出的章号归一（`chapter:<N>`），确保改标题/换写法无法重置同一章的修订轮次；
 * 无章号草稿（如序章/番外）按项目相对正式路径小写归一（`path:<relative>`）。
 */
export function externalDraftTargetKey(projectPath: string, chapterName: string): string {
  const chapterNumber = readDraftChapterNumber(chapterName)
  if (chapterNumber !== undefined) {
    return `chapter:${chapterNumber}`
  }
  const safeName = chapterName.replace(/[\\/]/g, "").trim()
  if (!safeName) throw new Error("草稿没有章节名")
  const root = projectRoot(projectPath)
  if (!root) {
    return `path:${safeName.toLowerCase()}`
  }
  const formalPath = normalizePath(formalChapterPathForDraft(root, safeName, null))
  const relative = formalPath.startsWith(`${root}/`)
    ? formalPath.slice(root.length + 1)
    : formalPath
  return `path:${relative.toLowerCase()}`
}

const DRAFT_LIST_CONCURRENCY = 16

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workerCount = Math.min(Math.max(1, concurrency), items.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex
        nextIndex += 1
        results[index] = await worker(items[index]!)
      }
    }),
  )
  return results
}

export async function readChapterDraftById(
  projectPath: string,
  draftId: string,
  deps: DraftManagerDeps = defaultDeps,
): Promise<ChapterDraft | null> {
  if (!DRAFT_ID.test(draftId)) return null
  const path = `${draftsDir(projectPath)}/${draftId}.md`
  if (!await deps.fileExists(path)) return null
  try {
    return await readStoredDraft(path, draftId, deps)
  } catch (err) {
    if (err instanceof Error && err.message === "Draft storage requires byte-exact reads") {
      throw err
    }
    logger.warn("draft-manager", "readChapterDraftById failed to read draft", {
      draftId,
      path,
      error: toErrorMessage(err),
    })
    return null
  }
}

export interface ChapterDraftSummary extends Omit<ChapterDraft, "content"> {
  readonly hasContent: boolean
  readonly contentLength: number
}

export async function listChapterDraftSummaries(
  projectPath: string,
  deps: DraftManagerDeps = defaultDeps,
): Promise<ChapterDraftSummary[]> {
  const drafts = await listChapterDrafts(projectPath, deps)
  return drafts.map(({ content, ...meta }) => {
    const trimmedLen = content.trim().length
    return {
      ...meta,
      hasContent: trimmedLen > 0,
      contentLength: trimmedLen,
    }
  })
}

export interface ListChapterDraftsOptions {
  readonly status?: DraftStatus
  readonly chapterNumber?: number
  readonly limit?: number
  readonly offset?: number
  /** 列表查询默认 false（仅解析 frontmatter，不将全文驻留内存）；显式 true 时仅对分页后子集读取完整正文。 */
  readonly includeBody?: boolean
  readonly onMeta?: (meta: { total: number; hasMore: boolean }) => void
}

function parseStoredDraftMetaOnly(text: string, fallbackId: string): ChapterDraft | null {
  const header = /^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)?.[0]
  if (!header) return null
  const draft = parseStoredDraft(header, fallbackId)
  if (!draft) return null
  return { ...draft, content: "" }
}

async function readStoredDraftMetaOnly(
  path: string,
  id: string,
  deps: DraftManagerDeps,
): Promise<ChapterDraft | null> {
  let raw: string
  try {
    raw = await deps.readFile(path)
  } catch (err) {
    if (!deps.readFileAsBase64) {
      logger.warn("draft-manager", "readStoredDraftMetaOnly readFile failed", {
        id,
        path,
        error: toErrorMessage(err),
      })
      return null
    }
    raw = await readExactMarkdown(path, deps)
  }
  return parseStoredDraftMetaOnly(raw, id)
}

function collectDraftFileCandidates(
  dir: string,
  nodes: readonly FileNode[],
): Array<{ id: string; path: string }> {
  const candidates: Array<{ id: string; path: string }> = []
  for (const node of nodes) {
    if (node.is_dir !== false || !node.name.endsWith(".md")) continue
    const id = node.name.slice(0, -3)
    const path = `${dir}/${node.name}`
    if (!DRAFT_ID.test(id) || (node.path && normalizePath(node.path) !== path)) continue
    candidates.push({ id, path })
  }
  return candidates
}

function matchesDraftListFilters(draft: ChapterDraft, options: ListChapterDraftsOptions): boolean {
  if (options.status !== undefined && draft.status !== options.status) return false
  if (options.chapterNumber !== undefined && readDraftChapterNumber(draft.chapterName) !== options.chapterNumber) {
    return false
  }
  return true
}

export async function listChapterDrafts(
  projectPath: string,
  deps: DraftManagerDeps = defaultDeps,
  options?: ListChapterDraftsOptions,
): Promise<ChapterDraft[]> {
  const dir = draftsDir(projectPath)
  if (!await deps.fileExists(dir)) {
    options?.onMeta?.({ total: 0, hasMore: false })
    return []
  }
  const candidates = collectDraftFileCandidates(dir, await deps.listDirectory(dir))
  if (candidates.length === 0) {
    options?.onMeta?.({ total: 0, hasMore: false })
    return []
  }
  if (options === undefined) {
    const loaded = await mapWithConcurrency(candidates, DRAFT_LIST_CONCURRENCY, ({ id, path }) =>
      readStoredDraft(path, id, deps),
    )
    return loaded.filter((draft): draft is ChapterDraft => draft !== null)
  }

  const pathById = new Map<string, string>()
  for (const c of candidates) pathById.set(c.id, c.path)

  const headerLoaded = await mapWithConcurrency(candidates, DRAFT_LIST_CONCURRENCY, ({ id, path }) =>
    readStoredDraftMetaOnly(path, id, deps),
  )
  const filtered = headerLoaded
    .filter((draft): draft is ChapterDraft => draft !== null && matchesDraftListFilters(draft, options))
    .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))

  const offset =
    typeof options.offset === "number" && Number.isFinite(options.offset) && options.offset > 0
      ? Math.floor(options.offset)
      : 0
  const limit =
    typeof options.limit === "number" && Number.isFinite(options.limit) && options.limit >= 1
      ? Math.floor(options.limit)
      : undefined
  const sliced = limit !== undefined ? filtered.slice(offset, offset + limit) : filtered.slice(offset)
  const hasMore = offset + sliced.length < filtered.length
  options.onMeta?.({ total: filtered.length, hasMore })

  if (options.includeBody !== true || sliced.length === 0) {
    return sliced
  }
  const hydrated = await mapWithConcurrency(sliced, DRAFT_LIST_CONCURRENCY, async (metaDraft) => {
    const path = pathById.get(metaDraft.id)
    if (!path) return metaDraft
    return (await readStoredDraft(path, metaDraft.id, deps)) ?? metaDraft
  })
  return hydrated
}

/**
 * 采集既有正式章要保留的头部（含 frontmatter 及任何前置脏行）。
 *
 * 采纳只换正文：`parseFrontmatter().rawBlock` 在正常文件里就是文件前缀；
 * LLM 写过脏行的页靠 fallback 扫描命中，rawBlock 不在开头，此时要把前缀一起带上，
 * 否则采纳会顺手删掉并非本函数拥有的内容。
 */
function preserveExistingPrefix(text: string, header: FrontmatterParseResult, gated: boolean): string {
  const { rawBlock, frontmatter } = header
  if (!rawBlock) return text.startsWith("\uFEFF") ? "\uFEFF" : ""
  let blockStart = text.indexOf(rawBlock)
  let block = rawBlock
  // parseFrontmatter 的 fallback 扫描（前置脏行）在定位时跳过首字符 `-`，使 rawBlock 以 `--` 开头、
  // 缺失的 `-` 落在 prefix 末尾；此处补齐起始 `-`，保证 prefix + block 与原头部逐字节一致且为合法 YAML 围栏。
  if (!block.startsWith("---") && blockStart > 0 && text[blockStart - 1] === "-") {
    blockStart -= 1
    block = text.slice(blockStart, blockStart + rawBlock.length + 1)
  }
  const prefix = text.slice(0, blockStart)
  const separator = block.endsWith("\n") ? "" : block.includes("\r\n") ? "\r\n\r\n" : "\n\n"
  // R2-W01：任意非 final 的章节页（含 draft/revised/outline/planned/缺失 chapter_status）采纳后自动升级为 final，
  // 避免正式写回后被下游摄取判定为 skipped-not-final；非章节普通页（无 type: chapter 且无 chapter_number）原样保留。
  const shouldFinalize = gated || (frontmatter != null && isChapterPage(frontmatter))
  if (!shouldFinalize) return `${prefix}${block}${separator}`
  const nextBlock = finalizeChapterFrontmatterBlock(block)
  return `${prefix}${nextBlock}${separator}`
}

async function ensureParent(path: string, deps: DraftManagerDeps): Promise<void> {
  const parent = path.slice(0, path.lastIndexOf("/"))
  if (!parent || await deps.fileExists(parent)) return
  const missingDirs: string[] = [parent]
  let cursor = parent
  for (let depth = 0; depth < 8; depth += 1) {
    const idx = cursor.lastIndexOf("/")
    if (idx <= 0) break
    cursor = cursor.slice(0, idx)
    if (await deps.fileExists(cursor)) break
    missingDirs.unshift(cursor)
  }
  for (const dir of missingDirs) {
    await deps.createDirectory(dir)
  }
}

interface ValidatedDraftAdoptionContext {
  originalDraft: string
  draft: ChapterDraft
  existing: string | null
  header: ReturnType<typeof parseFrontmatter> | null
  gated: boolean
  chapterNumber: number | undefined
  filenameNumber: number | undefined
}

async function validateDraftAdoptionPreconditionsUnlocked(
  input: {
    draftId: string
    expectedDraftContent?: string
    force?: boolean
  },
  root: string,
  target: string,
  draftPath: string,
  deps: DraftManagerDeps,
): Promise<ValidatedDraftAdoptionContext> {
  if (!await deps.fileExists(draftPath)) throw new Error("找不到草稿")
  const originalDraft = await readExactMarkdown(draftPath, deps)
  const draft = await validateStoredDraft(originalDraft, input.draftId)
  assertDraftEligibleForAdoption(draft, input.expectedDraftContent, input.force === true)
  const gated = draft.adoptionGate !== undefined
  const chapterNumber = readDraftChapterNumber(draft.chapterName)
  const stem = getFileStem(target)
  const filenameNumber = gated ? gatedFilenameNumber(stem) : readDraftChapterNumber(stem)
  if (gated && !isChapterLeaf(root, target)) {
    throw new Error("Reviewed drafts require a direct chapter file in wiki/chapters or QM/chapters")
  }
  if (gated && filenameNumber !== undefined && filenameNumber !== chapterNumber) {
    throw new Error(i18n.t("mainControl.draftWrongChapter"))
  }
  const existing = await deps.fileExists(target) ? await readExactMarkdown(target, deps) : null
  if (draft.baseSnapshotId && input.force !== true) {
    if (existing === null || await computeBaseSnapshotId(existing) !== draft.baseSnapshotId) {
      throw new Error("草稿基底已过期：正式章在草稿生成后已被修改，请重新生成草稿或确认强制覆盖")
    }
  }
  const header = existing === null ? null : parseFrontmatter(existing.replace(/^\uFEFF/, ""))
  assertDraftTargetChapterMatches({ gated, chapterNumber, filenameNumber, header })
  return { originalDraft, draft, existing, header, gated, chapterNumber, filenameNumber }
}

async function acceptChapterDraftUnlocked(
  input: {
    projectPath: string
    draftId: string
    formalChapterPath: string
    confirmed: boolean
    expectedDraftContent?: string
    force?: boolean
  },
  root: string,
  target: string,
  draftPath: string,
  deps: DraftManagerDeps,
): Promise<{ formalChapterPath: string }> {
  const { originalDraft, draft, existing, header, gated, chapterNumber, filenameNumber } =
    await validateDraftAdoptionPreconditionsUnlocked(input, root, target, draftPath, deps)
  const existingBlock = buildAdoptedChapterPrefix({
    root, target, existing, header, gated, chapterNumber, filenameNumber, chapterName: draft.chapterName,
  })
  const nextContent = `${existingBlock}${draft.content}`
  if (!deps.writeFilesAtomic) throw new Error("Draft acceptance requires a verified batch writer")
  await ensureParent(target, deps)
  await deps.writeFilesAtomic(
    [
      [target, nextContent],
      [draftPath, buildDraftContent({ ...draft, status: "saved" })],
    ],
    [existing, originalDraft],
  )
  return { formalChapterPath: target }
}

export async function acceptChapterDraft(
  input: {
    projectPath: string
    draftId: string
    formalChapterPath: string
    confirmed: boolean
    expectedDraftContent?: string
    /** 为 true 时跳过 baseSnapshotId 基底一致性校验，强制覆写正式章。 */
    force?: boolean
  },
  deps: DraftManagerDeps = defaultDeps,
): Promise<{ formalChapterPath: string }> {
  if (!input.confirmed) throw new Error("采纳草稿必须先确认")
  const root = projectRoot(input.projectPath)
  const target = normalizePath(input.formalChapterPath)
  if (!root || !target.startsWith(`${root}/`) || target.includes("..") || !MARKDOWN_PATH.test(target)) {
    throw new Error("正式章必须写在这本书里")
  }
  if (!DRAFT_ID.test(input.draftId)) throw new Error("Invalid draft identifier")
  const draftPath = `${draftsDir(input.projectPath)}/${input.draftId}.md`
  // R2-W01：按字典序同时锁目标正式章与草稿文件，消除多草稿并发采纳竞态与 AB/BA 死锁。
  const [firstLock, secondLock] = [`chapter:${target}`, `draft:${draftPath}`].sort()
  return withProjectLock(firstLock, () => withProjectLock(secondLock, () =>
    acceptChapterDraftUnlocked(input, root, target, draftPath, deps),
  ))
}

function assertDraftTargetChapterMatches(params: {
  gated: boolean
  chapterNumber: number | undefined
  filenameNumber: number | undefined
  header: ReturnType<typeof parseFrontmatter> | null
}): void {
  const { gated, chapterNumber, filenameNumber, header } = params
  const existingNumber = parseChapterNumber(header?.frontmatter?.chapter_number)
  if (gated) {
    if ((header?.rawBlock && existingNumber !== chapterNumber)
      || (existingNumber !== chapterNumber && filenameNumber !== chapterNumber)) {
      throw new Error(i18n.t("mainControl.draftWrongChapter"))
    }
    return
  }
  const targetNumber = existingNumber !== null && Number.isSafeInteger(existingNumber) && existingNumber > 0
    ? existingNumber
    : filenameNumber
  if (chapterNumber !== undefined && targetNumber !== undefined && targetNumber !== chapterNumber) {
    throw new Error(i18n.t("mainControl.draftWrongChapter"))
  }
}

function buildAdoptedChapterPrefix(params: {
  root: string
  target: string
  existing: string | null
  header: ReturnType<typeof parseFrontmatter> | null
  gated: boolean
  chapterNumber: number | undefined
  filenameNumber: number | undefined
  chapterName: string
}): string {
  const { root, target, existing, header, gated, chapterNumber, filenameNumber, chapterName } = params
  const isFormalChapterDir =
    target.startsWith(`${root}/wiki/chapters/`) || target.startsWith(`${root}/QM/chapters/`)
  const resolvedChapterNumber = chapterNumber ?? filenameNumber
  const buildCanonicalFrontmatter = (num: number, bomPrefix = ""): string =>
    `${bomPrefix}---\ntype: chapter\nchapter_number: ${num}\nchapter_status: final\ntitle: ${JSON.stringify(chapterName)}\n---\n\n`
  if (existing !== null && header) {
    if (!header.rawBlock && isFormalChapterDir && resolvedChapterNumber !== undefined) {
      return buildCanonicalFrontmatter(resolvedChapterNumber, existing.startsWith("\uFEFF") ? "\uFEFF" : "")
    }
    return preserveExistingPrefix(existing, header, gated)
  }
  return chapterNumber !== undefined ? buildCanonicalFrontmatter(chapterNumber) : ""
}

function assertDraftEligibleForAdoption(
  draft: ChapterDraft | null,
  expectedDraftContent: string | undefined,
  force = false,
): asserts draft is ChapterDraft {
  if (!draft) throw new Error("找不到草稿")
  if (!draft.content.trim()) throw new Error("草稿没有正文")
  if (expectedDraftContent !== undefined && draft.content !== expectedDraftContent) {
    throw new Error(i18n.t("mainControl.draftContentChanged"))
  }
  const gated = draft.adoptionGate !== undefined
  const chapterNumber = readDraftChapterNumber(draft.chapterName)
  if (gated && chapterNumber === undefined) throw new Error(i18n.t("chat.draftReviewNeedsChapter"))
  if (draft.partial === true || draft.adoptionGate?.status === "partial") {
    throw new Error(i18n.t("mainControl.draftGateRequired"))
  }
  if (!force && draftNeedsGateReview(draft)) throw new Error(i18n.t("mainControl.draftGateRequired"))
  if (draft.status === "saved") throw new Error(i18n.t("mainControl.draftSavedAlready"))
  if (draft.status === "failed") throw new Error("草稿已丢弃，不能采纳")
}

/**
 * 丢弃（标废）草稿：严禁对 `.qm-drafts` 调用 `deleteFile`（防破坏性删除策略拦截），
 * 改为锁内校验存在且未采纳（`status !== "saved"`），经 `writeFilesAtomic` 原位更新 `status: "failed"`。
 */
export async function discardChapterDraft(
  projectPath: string,
  draftId: string,
  deps: DraftManagerDeps = defaultDeps,
): Promise<void> {
  const root = projectRoot(projectPath)
  if (!root) throw new Error("没有项目，不能丢弃草稿")
  if (!DRAFT_ID.test(draftId)) throw new Error("Invalid draft identifier")
  const draftPath = `${draftsDir(projectPath)}/${draftId}.md`
  await withProjectLock(`draft:${draftPath}`, async () => {
    if (!await deps.fileExists(draftPath)) throw new Error("找不到草稿")
    const originalDraft = await readExactMarkdown(draftPath, deps)
    const draft = await validateStoredDraft(originalDraft, draftId)
    if (!draft) throw new Error("找不到草稿")
    if (draft.status === "saved") {
      throw new Error(i18n.t("mainControl.draftSavedAlready"))
    }
    if (draft.status === "failed") return
    if (!deps.writeFilesAtomic) throw new Error("Draft discard requires a verified batch writer")
    const nextContent = buildDraftContent({ ...draft, status: "failed" })
    await deps.writeFilesAtomic([[draftPath, nextContent]], [originalDraft])
  })
}

/**
 * 在下游（如 Campaign 批量验收）已通过受管晋升写入正式章后，将 `.qm-drafts/<draftId>.md`
 * 同步标记为 `status: "saved"`（遵循已废稿拒绝、已保存幂等、锁内原位原子更新）。
 */
async function transitionDraftLifecycleStatusUnlocked(
  draftPath: string,
  draftId: string,
  allowedFrom: readonly DraftStatus[],
  nextStatus: DraftStatus,
  deps: DraftManagerDeps,
  normalizedTarget?: string,
): Promise<ChapterDraft> {
  if (!await deps.fileExists(draftPath)) throw new Error("找不到草稿")
  const originalDraft = await readExactMarkdown(draftPath, deps)
  const draft = await validateStoredDraft(originalDraft, draftId)
  if (!draft) throw new Error("找不到草稿")
  if (draft.status === nextStatus && (!normalizedTarget || draft.targetPath === normalizedTarget)) return draft
  if (!allowedFrom.includes(draft.status)) {
    throw new Error(`非法草稿状态转换: ${draft.status} -> ${nextStatus}`)
  }
  if (!deps.writeFilesAtomic) throw new Error("Draft lifecycle transition requires a verified batch writer")
  const updated: ChapterDraft = {
    ...draft,
    status: nextStatus,
    ...(normalizedTarget ? { targetPath: normalizedTarget } : {}),
  }
  await deps.writeFilesAtomic([[draftPath, buildDraftContent(updated)]], [originalDraft])
  return updated
}

async function transitionDraftLifecycleStatus(
  projectPath: string,
  draftId: string,
  allowedFrom: readonly DraftStatus[],
  nextStatus: DraftStatus,
  deps: DraftManagerDeps = defaultDeps,
  targetPath?: string,
): Promise<ChapterDraft> {
  const root = projectRoot(projectPath)
  if (!root) throw new Error("没有项目，不能更新草稿状态")
  if (!DRAFT_ID.test(draftId)) throw new Error("Invalid draft identifier")
  const draftPath = `${draftsDir(projectPath)}/${draftId}.md`
  const normalizedTarget = typeof targetPath === "string" && targetPath.trim().length > 0
    ? normalizePath(targetPath.trim())
    : undefined
  return withProjectLock(`draft:${draftPath}`, () =>
    transitionDraftLifecycleStatusUnlocked(draftPath, draftId, allowedFrom, nextStatus, deps, normalizedTarget),
  )
}

/** 将草稿持久化切换为 `confirming`（五态契约：进入人工确认态时真实落盘，可选绑定目标路径）。 */
export function beginDraftConfirmation(
  projectPath: string,
  draftId: string,
  deps: DraftManagerDeps = defaultDeps,
  targetPath?: string,
): Promise<ChapterDraft> {
  return transitionDraftLifecycleStatus(projectPath, draftId, ["draft", "confirming"], "confirming", deps, targetPath)
}

/** 取消确认并将草稿从 `confirming` / `saving` 原子回退至 `draft`。 */
export function cancelDraftConfirmation(
  projectPath: string,
  draftId: string,
  deps: DraftManagerDeps = defaultDeps,
): Promise<ChapterDraft> {
  return transitionDraftLifecycleStatus(projectPath, draftId, ["confirming", "saving", "draft"], "draft", deps)
}

/** 将草稿持久化切换为 `saving`（正式章写回前落盘，崩溃重启后可由 `recoverInterruptedDrafts` 识别恢复）。 */
export function markChapterDraftSaving(
  projectPath: string,
  draftId: string,
  deps: DraftManagerDeps = defaultDeps,
  targetPath?: string,
): Promise<ChapterDraft> {
  return transitionDraftLifecycleStatus(projectPath, draftId, ["draft", "confirming", "saving"], "saving", deps, targetPath)
}

/**
 * 完整五态持久化采纳入口：`draft -> confirming -> saving -> [atomic formal+saved]`；
 * 全链路持有同一 `(chapter, draft)` 互斥锁范围，消除锁间隙竞态；
 * 若正式章落盘失败，锁内自动将 `saving` 原子回滚回 `draft`，绝不将草稿卡死在中间态。
 */
export async function acceptChapterDraftWithLifecycle(
  input: Parameters<typeof acceptChapterDraft>[0],
  deps: DraftManagerDeps = defaultDeps,
): Promise<{ formalChapterPath: string }> {
  if (!input.confirmed) throw new Error("采纳草稿必须先确认")
  const root = projectRoot(input.projectPath)
  const target = normalizePath(input.formalChapterPath)
  if (!root || !target.startsWith(`${root}/`) || target.includes("..") || !MARKDOWN_PATH.test(target)) {
    throw new Error("正式章必须写在这本书里")
  }
  if (!DRAFT_ID.test(input.draftId)) throw new Error("Invalid draft identifier")
  const draftPath = `${draftsDir(input.projectPath)}/${input.draftId}.md`
  const [firstLock, secondLock] = [`chapter:${target}`, `draft:${draftPath}`].sort()
  return withProjectLock(firstLock, () => withProjectLock(secondLock, async () => {
    // 锁内前置资格与乐观锁（baseSnapshotId）预检：未通过时零中间态落盘，避免无效 confirming/saving 写入。
    await validateDraftAdoptionPreconditionsUnlocked(input, root, target, draftPath, deps)
    await transitionDraftLifecycleStatusUnlocked(draftPath, input.draftId, ["draft", "confirming"], "confirming", deps, target)
    try {
      await transitionDraftLifecycleStatusUnlocked(draftPath, input.draftId, ["draft", "confirming", "saving"], "saving", deps, target)
      return await acceptChapterDraftUnlocked(input, root, target, draftPath, deps)
    } catch (err) {
      try {
        await transitionDraftLifecycleStatusUnlocked(draftPath, input.draftId, ["saving", "confirming"], "draft", deps)
      } catch (rollbackErr) {
        logger.warn("draft-manager", "rollback saving->draft failed after accept error", {
          draftId: input.draftId,
          error: toErrorMessage(rollbackErr),
        })
      }
      throw err
    }
  }))
}

export interface InterruptedDraftRecoveryReport {
  readonly recoveredToDraft: string[]
  readonly finalizedToSaved: string[]
  readonly unchanged: string[]
}

/**
 * 崩溃恢复：扫描 `.qm-drafts/*.md` 中残留的 `confirming` / `saving` 中间态草稿。
 * 若为 `saving` 且目标正式章正文（优先使用持久化 `targetPath`）已与草稿逐字节一致，则补齐为 `saved`；否则原子回滚至 `draft`。
 */
function resolveRecoveryCandidatePath(projectPath: string, draft: ChapterDraft): string {
  const root = projectRoot(projectPath)
  const persistedTarget =
    draft.targetPath && root && normalizePath(draft.targetPath).startsWith(`${root}/`)
      ? normalizePath(draft.targetPath)
      : null
  return persistedTarget ?? formalChapterPathForDraft(
    projectPath,
    draft.chapterName,
    null,
    draft.adoptionGate !== undefined,
  )
}

async function doesFormalChapterMatchDraftBody(
  projectPath: string,
  draft: ChapterDraft,
  deps: DraftManagerDeps,
): Promise<boolean> {
  if (draft.content.trim().length === 0) return false
  try {
    const candidatePath = resolveRecoveryCandidatePath(projectPath, draft)
    if (!await deps.fileExists(candidatePath)) return false
    const formalRaw = await readExactMarkdown(candidatePath, deps)
    const formalBody = parseFrontmatter(formalRaw.replace(/^\uFEFF/, "")).body
    const normalizeBody = (text: string): string => text.replace(/^\uFEFF/, "").replace(/^(?:\r?\n)+/, "")
    const [formalHash, draftHash] = await Promise.all([
      computeBaseSnapshotId(normalizeBody(formalBody)),
      computeBaseSnapshotId(normalizeBody(draft.content)),
    ])
    return formalHash === draftHash
  } catch (err) {
    logger.warn("draft-manager", "recoverInterruptedDrafts formal probe failed", {
      draftId: draft.id,
      error: toErrorMessage(err),
    })
    return false
  }
}

async function recoverSingleInterruptedDraftLocked(
  projectPath: string,
  draft: ChapterDraft,
  deps: DraftManagerDeps,
): Promise<"finalized" | "recovered" | "unchanged"> {
  const draftPath = `${draftsDir(projectPath)}/${draft.id}.md`
  const candidatePath = resolveRecoveryCandidatePath(projectPath, draft)
  const [firstLock, secondLock] = [`chapter:${candidatePath}`, `draft:${draftPath}`].sort()
  return withProjectLock(firstLock, () => withProjectLock(secondLock, async () => {
    if (!await deps.fileExists(draftPath)) return "unchanged"
    const latest = await validateStoredDraft(await readExactMarkdown(draftPath, deps), draft.id)
    if (!latest || (latest.status !== "confirming" && latest.status !== "saving")) return "unchanged"
    if (latest.status === "saving" && await doesFormalChapterMatchDraftBody(projectPath, latest, deps)) {
      const originalDraft = await readExactMarkdown(draftPath, deps)
      if (!deps.writeFilesAtomic) throw new Error("Draft status sync requires a verified batch writer")
      await deps.writeFilesAtomic([[draftPath, buildDraftContent({ ...latest, status: "saved" })]], [originalDraft])
      return "finalized"
    }
    await transitionDraftLifecycleStatusUnlocked(draftPath, latest.id, ["confirming", "saving"], "draft", deps)
    return "recovered"
  }))
}

export async function recoverInterruptedDrafts(
  projectPath: string,
  deps: DraftManagerDeps = defaultDeps,
): Promise<InterruptedDraftRecoveryReport> {
  const drafts = await listChapterDrafts(projectPath, deps)
  const recoveredToDraft: string[] = []
  const finalizedToSaved: string[] = []
  const unchanged: string[] = []

  for (const draft of drafts) {
    if (draft.status !== "confirming" && draft.status !== "saving") {
      unchanged.push(draft.id)
      continue
    }
    const outcome = await recoverSingleInterruptedDraftLocked(projectPath, draft, deps)
    if (outcome === "finalized") finalizedToSaved.push(draft.id)
    else if (outcome === "recovered") recoveredToDraft.push(draft.id)
    else unchanged.push(draft.id)
  }
  return { recoveredToDraft, finalizedToSaved, unchanged }
}

export async function markChapterDraftSaved(
  projectPath: string,
  draftId: string,
  deps: DraftManagerDeps = defaultDeps,
): Promise<void> {
  const root = projectRoot(projectPath)
  if (!root) throw new Error("没有项目，不能更新草稿状态")
  if (!DRAFT_ID.test(draftId)) throw new Error("Invalid draft identifier")
  const draftPath = `${draftsDir(projectPath)}/${draftId}.md`
  await withProjectLock(`draft:${draftPath}`, async () => {
    if (!await deps.fileExists(draftPath)) throw new Error("找不到草稿")
    const originalDraft = await readExactMarkdown(draftPath, deps)
    const draft = await validateStoredDraft(originalDraft, draftId)
    if (!draft) throw new Error("找不到草稿")
    if (draft.status === "saved") return
    if (draft.status === "failed") {
      throw new Error("草稿已丢弃，不能标记已采纳")
    }
    if (!deps.writeFilesAtomic) throw new Error("Draft status sync requires a verified batch writer")
    const nextContent = buildDraftContent({ ...draft, status: "saved" })
    await deps.writeFilesAtomic([[draftPath, nextContent]], [originalDraft])
  })
}

export async function resolveChapterDraftAdoptionTarget(
  projectPath: string,
  draft: Pick<ChapterDraft, "chapterName" | "adoptionGate">,
  selectedFile: string | null,
): Promise<string> {
  if (draft.adoptionGate === undefined) return formalChapterPathForDraft(projectPath, draft.chapterName, selectedFile)
  const root = projectRoot(projectPath)
  const chapterNumber = readDraftChapterNumber(draft.chapterName)
  if (chapterNumber === undefined) throw new Error(i18n.t("chat.draftReviewNeedsChapter"))
  const existing = await findChapterFileByNumber(root, chapterNumber)
  if (existing === null) {
    return formalChapterPathForDraft(root, draft.chapterName, selectedFile, true)
  }
  const target = normalizePath(existing)
  if (!isChapterLeaf(root, target)) throw new Error(i18n.t("mainControl.draftWrongChapter"))
  return target
}

export async function recordDraftAdoptionGate(
  projectPath: string,
  reviewed: ChapterDraft,
  status: DraftGateStatus,
  deps: DraftManagerDeps = defaultDeps,
): Promise<void> {
  const { id, content, chapterName, partial, adoptionGate: reviewedGate } = reviewed
  if (!DRAFT_ID.test(id)) throw new Error("Invalid draft identifier")
  const previousStatus = reviewedGate?.status
  const previousDigest = reviewedGate?.bodySha256
  const path = `${draftsDir(projectPath)}/${id}.md`
  await withProjectLock(`draft:${path}`, async () => {
    const originalDraft = await readExactMarkdown(path, deps)
    const draft = await validateStoredDraft(originalDraft, id)
    if (!draft || draft.status === "saved" || draft.status === "failed"
      || draft.content !== content || draft.chapterName !== chapterName || draft.partial !== partial
      || draft.adoptionGate?.status !== previousStatus || draft.adoptionGate?.bodySha256 !== previousDigest) {
      throw new Error("Draft changed during review; run the checks again")
    }
    if (status === "passed") {
      if (draft.partial) throw new Error(i18n.t("mainControl.draftGateRequired"))
      if (readDraftChapterNumber(draft.chapterName) === undefined) {
        throw new Error(i18n.t("chat.draftReviewNeedsChapter"))
      }
    }
    const adoptionGate: DraftAdoptionGate = status === "passed"
      ? { status, bodySha256: await digestDraftBody(draft.chapterName, draft.content) }
      : { status: draft.partial ? "partial" : status }
    const next = buildDraftContent({ ...draft, adoptionGate })
    if (!deps.writeFilesAtomic) throw new Error("Draft review receipt requires a verified batch writer")
    await deps.writeFilesAtomic([[path, next]], [originalDraft])
    if (await readExactMarkdown(path, deps) !== next) {
      throw new Error("Could not verify the draft review receipt; run the checks again")
    }
  })
}

import {
  appendStaleDraftArchiveAuditLog,
  classifyStaleChapterDrafts,
  type ArchiveStaleDraftAuditRecord,
} from "./stale-draft-archive"

export interface ArchiveStaleDraftsReport {
  readonly archivedIds: string[]
  readonly keptIds: string[]
  readonly protectedReadyIds: string[]
  readonly skippedIds: string[]
  readonly auditRecords: ArchiveStaleDraftAuditRecord[]
  readonly auditLogPath?: string
}

export interface ArchiveStaleDraftsOptions {
  keepLatestPerChapter?: number
  targetKey?: string
  readyDraftIds?: ReadonlySet<string>
  formalChapterNumbers?: ReadonlySet<number>
  formalChapterUpdatedAtMs?: ReadonlyMap<number, number>
  archiveUnreviewedForFormalChapters?: boolean
  actor?: string
}

/**
 * 归档同章旧草稿（Wave D 安全增强）：
 * 1. 每章最新 1 份 ready 终稿永久受保护、绝不被归档或删除；
 * 2. 其余早期未审或已被更新草稿替代的旧草稿原位原子标废为 `status: "failed"`（严禁调用 `deleteFile`）；
 * 3. 追加 JSONL 审计记录至 `.qm-drafts/archive-audit.jsonl`。
 */
export async function archiveStaleChapterDrafts(
  projectPath: string,
  options?: ArchiveStaleDraftsOptions,
  deps: DraftManagerDeps = defaultDeps,
): Promise<ArchiveStaleDraftsReport> {
  const root = projectRoot(projectPath)
  if (!root) throw new Error("没有项目，不能归档旧草稿")

  const drafts = await listChapterDrafts(projectPath, deps)
  const classified = classifyStaleChapterDrafts(projectPath, drafts, options, {
    getTargetKey: externalDraftTargetKey,
    getGateStatus: getDraftGateStatus,
    readChapterNumber: readDraftChapterNumber,
  })

  const archivedIds: string[] = []
  const auditRecords: ArchiveStaleDraftAuditRecord[] = []
  const actor = options?.actor ?? "system:archive_stale"
  const timestamp = new Date().toISOString()

  for (const item of classified.toArchive) {
    await discardChapterDraft(projectPath, item.draft.id, deps)
    archivedIds.push(item.draft.id)
    auditRecords.push({
      timestamp,
      draftId: item.draft.id,
      chapterName: item.draft.chapterName,
      targetKey: item.targetKey,
      previousGateStatus: item.previousGateStatus,
      reason: item.reason,
      ...(item.supersededByDraftId ? { supersededByDraftId: item.supersededByDraftId } : {}),
      actor,
    })
  }

  const auditLogPath = await appendStaleDraftArchiveAuditLog(projectPath, auditRecords, {
    fileExists: deps.fileExists,
    readFile: deps.readFile,
    writeFileAtomic: deps.writeFileAtomic,
  })

  return {
    archivedIds,
    keptIds: classified.kept.map((d) => d.id),
    protectedReadyIds: classified.protectedReadyIds,
    skippedIds: classified.skippedIds,
    auditRecords,
    ...(auditLogPath ? { auditLogPath } : {}),
  }
}
