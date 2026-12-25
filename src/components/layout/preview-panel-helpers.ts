import i18n from "@/i18n"
import type { TFunction } from "i18next"
import { fileExists } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { getFileCategory } from "@/lib/file-types"
import { isFinalChapter, parseChapterMeta } from "@/lib/novel/chapter"
import { parseFrontmatter } from "@/lib/frontmatter"
import { formatChapterWriting } from "@/lib/chapter-formatting"
import { makeChapterFileName } from "@/lib/wiki-filename"
import type { FinalChapterSavePhase, WikiState } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"

const READ_ONLY_AUTO_GENERATED_SEGMENTS = [
  "/reviews/",
  "/reports/",
  "/snapshots/",
  "/.novel/",
  "/.niko-buddy/",
] as const

export function inferEditorMode(path: string): "read" | "edit" {
  const normalized = path.trim().replace(/\\/g, "/")
  if (!normalized) return "read"
  const wrapped = normalized.startsWith("/") ? normalized : `/${normalized}`
  // wikilink-markdown-codec 已提供无损双链编解码：所有章节/大纲/设定/角色/世界观 .md 默认进入编辑态，
  // 仅明确只读的自动生成审稿/报告/快照及内部元数据目录保持阅读态。
  if (READ_ONLY_AUTO_GENERATED_SEGMENTS.some((segment) => wrapped.includes(segment))) {
    return "read"
  }
  return "edit"
}

// 选中文本去AI味/AI润色入口：组件级 deadline（统一约束 HTTP 与 Claude-CLI 通道，
// 并截断 5 分钟网络重试）。不改动 llm-client.ts 的全局 30 分钟默认值。
export const DE_AI_SELECTION_TIMEOUT_MS = 90_000

// 区分「模型全程零输出（疑似网络黑洞/冷启动失败）」与「部分生成后超时」的中文报错。
export function selectionTimeoutMessage(label: string, gotAnyToken: boolean): string {
  if (gotAnyToken) {
    return i18n.t("components.layout.previewPanelHelpers.selectionPartialTimeout", { label })
  }
  return i18n.t("components.layout.previewPanelHelpers.selectionNoTokenTimeout", { label })
}

export function isChapterPath(path: string): boolean {
  const n = path.replace(/\\/g, "/")
  return n.includes("/wiki/chapters/") || n.includes("/QM/chapters/")
}

export function isOutlinePath(path: string): boolean {
  const n = path.replace(/\\/g, "/")
  return n.includes("/wiki/outlines/") || n.includes("/QM/outlines/")
}

export function getDirName(path: string): string {
  const normalized = normalizePath(path)
  const index = normalized.lastIndexOf("/")
  return index >= 0 ? normalized.slice(0, index) : ""
}

export async function getUniqueSiblingPath(dir: string, fileName: string, currentPath: string): Promise<string> {
  const firstPath = `${dir}/${fileName}`
  if (firstPath === currentPath || !(await fileExists(firstPath))) return firstPath
  const extensionIndex = fileName.lastIndexOf(".")
  const stem = extensionIndex > 0 ? fileName.slice(0, extensionIndex) : fileName
  const extension = extensionIndex > 0 ? fileName.slice(extensionIndex) : ""
  for (let i = 2; i <= 99; i++) {
    const candidate = `${dir}/${stem}-${i}${extension}`
    if (candidate === currentPath || !(await fileExists(candidate))) return candidate
  }
  return `${dir}/${stem}-${Date.now()}${extension}`
}

export async function getCanonicalChapterPath(currentPath: string, markdown: string, chapterNumber: number | null): Promise<string> {
  const { frontmatter, body } = parseFrontmatter(markdown)
  const title = typeof (frontmatter as Record<string, unknown> | null)?.title === "string"
    ? String((frontmatter as Record<string, unknown>).title).trim()
    : body.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? ""
  if (!title) return currentPath
  return getUniqueSiblingPath(getDirName(currentPath), makeChapterFileName(title, chapterNumber), currentPath)
}

export function extractChapterNumberFromMarkdown(markdown: string): number | null {
  const { frontmatter } = parseFrontmatter(markdown)
  if (!frontmatter || typeof frontmatter !== "object") return null
  return parseChapterMeta(frontmatter as Record<string, unknown>)?.chapterNumber ?? null
}

export interface PreviewCapabilitiesInput {
  novelMode: boolean
  hasProject: boolean
  selectedFile: string | null
  chapterFrontmatter: Record<string, unknown> | null
  chapterNumber: number | null
}

export interface PreviewCapabilities {
  isSelectedChapter: boolean
  canSaveAsFinal: boolean
  alreadyFinal: boolean
  canFormatWriting: boolean
  canIngestOutline: boolean
  canViewSnapshot: boolean
}

export function derivePreviewCapabilities(input: PreviewCapabilitiesInput): PreviewCapabilities {
  const { novelMode, hasProject, selectedFile, chapterFrontmatter, chapterNumber } = input
  const isMarkdown = Boolean(selectedFile && getFileCategory(selectedFile) === "markdown")
  const isSelectedChapter = Boolean(selectedFile && isChapterPath(selectedFile))
  const canNovelProject = novelMode && hasProject
  return {
    isSelectedChapter,
    canSaveAsFinal: Boolean(canNovelProject && selectedFile && chapterFrontmatter),
    alreadyFinal: chapterFrontmatter ? isFinalChapter(chapterFrontmatter) : false,
    canFormatWriting: isMarkdown && isSelectedChapter,
    canIngestOutline: Boolean(canNovelProject && isMarkdown && selectedFile && isOutlinePath(selectedFile)),
    canViewSnapshot: Boolean(canNovelProject && chapterNumber !== null),
  }
}

// R4 共识（deepseek+glm）: 原 map 存的是**译文**，visibleSaveStatus 又对译文调 t(label, params)
// ⇒ 二次翻译且 params 永远无法插值。改为存**键**，统一在 visibleSaveStatus 解析一次。
const PHASE_LABEL_MAP: Record<FinalChapterSavePhase, string> = {
  saving: "novel.chapter.savingAsFinal",
  reviewing: "novel.chapter.reviewInProgress",
  saved: "novel.chapter.savedAsFinal",
  reingesting: "novel.chapter.savingAsFinal",
  reingest_verified: "novel.chapter.reingestVerified",
  reingest_unverified: "novel.chapter.reingestUnverified",
  ingested: "novel.chapter.ingestSuccess",
  ingest_incomplete: "novel.chapter.savedWithMemoryStatus",
  blocked_by_review: "novel.chapter.reviewBlockedWithErrors",
  ingest_failed: "novel.chapter.ingestFailedRetry",
  ingest_no_llm: "novel.chapter.ingestNoLlmKey",
  ingest_no_chapter_number: "novel.chapter.ingestNoChapterNumber",
  ingest_not_final: "mainControl.draftIngestSkippedNotFinal",
  ingest_extract_failed: "novel.chapter.ingestExtractFailed",
  review_warnings: "novel.chapter.reviewWarningsButProceeding",
  review_failed_proceed: "novel.chapter.reviewFailedProceeding",
}

export function resolveVisibleSaveStatus(
  saveStatus: string,
  currentFinalChapterSave: WikiState["finalChapterSave"],
  t: TFunction,
): string {
  if (saveStatus || !currentFinalChapterSave?.phase) return saveStatus
  const phase = currentFinalChapterSave.phase
  const label = PHASE_LABEL_MAP[phase]
  const rawParams = currentFinalChapterSave.params
  const params = (phase === "ingest_failed" || phase === "ingest_extract_failed") && !rawParams?.message
    ? { ...rawParams, message: "unknown" }
    : rawParams
  const result = t(label, (params ?? {}) as never)
  return typeof result === "string" ? result : saveStatus
}

export function computeOutlineSnapshotNumber(selectedFile: string): number {
  const normalizedOutlinePath = normalizePath(selectedFile)
  const fileName = normalizedOutlinePath.split("/").pop()!
  const outlineName = fileName.replace(/\.\w+$/, "")
  let hash = 0
  for (let i = 0; i < outlineName.length; i++) {
    hash = ((hash << 5) - hash + outlineName.charCodeAt(i)) | 0
  }
  return -(Math.abs(hash % 999) + 1)
}

function formatWritingBodyWithIndent(markdown: string): string {
  return formatChapterWriting(markdown)
}

export function normalizeChapterWriting(markdown: string): string {
  return formatWritingBodyWithIndent(syncChapterFrontmatterTitle(markdown))
}

export function updateChapterHeading(markdown: string, nextTitle: string): string {
  const { rawBlock, body } = parseFrontmatter(markdown)
  const normalizedTitle = nextTitle.trim()
  const bodyWithoutHeading = body.replace(/^#\s+.+$(\r?\n)?/m, "").replace(/^\n+/, "")
  const nextBody = normalizedTitle
    ? `# ${normalizedTitle}${bodyWithoutHeading ? `\n\n${bodyWithoutHeading}` : "\n"}`
    : bodyWithoutHeading
  return rawBlock + nextBody
}

function syncChapterFrontmatterTitle(markdown: string): string {
  const { rawBlock, body, frontmatter } = parseFrontmatter(markdown)
  if (!rawBlock || !frontmatter) return markdown
  const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim()
  if (!heading) return markdown
  const fmTitle = typeof (frontmatter as Record<string, unknown>).title === "string"
    ? String((frontmatter as Record<string, unknown>).title).trim()
    : ""
  if (!fmTitle || fmTitle === heading) return markdown
  const escaped = heading.replace(/"/g, '\\"')
  const nextRaw = rawBlock.replace(/^title:\s*.*$/m, `title: "${escaped}"`)
  return nextRaw + body
}

export function getChapterTitleFromPath(path: string): string {
  const normalized = normalizePath(path)
  const slashIndex = normalized.lastIndexOf("/")
  const fileName = slashIndex >= 0 ? normalized.slice(slashIndex + 1) : normalized
  return fileName.replace(/\.md$/i, "").trim()
}

export const CHAPTER_TITLE_MIN_WIDTH_PX = 48

/** 文件树 → 章节快捷入口（展示层只读投影：按章号倒序，最多 6 条）。 */
function chapterOrderFromFileName(name: string): number {
  const match = name.match(/(\d{1,4})/)
  return match ? Number(match[1]) : 0
}

export function collectRecentChapterFiles(nodes: FileNode[]): { path: string; label: string; order: number }[] {
  const out: { path: string; label: string; order: number }[] = []
  const walk = (list: FileNode[]) => {
    for (const node of list) {
      if (node.is_dir) {
        if (node.children) walk(node.children)
        continue
      }
      if (!/\.md$/i.test(node.name)) continue
      if (!isChapterPath(node.path)) continue
      out.push({ path: node.path, label: getChapterTitleFromPath(node.path), order: chapterOrderFromFileName(node.name) })
    }
  }
  walk(nodes)
  return out.sort((a, b) => b.order - a.order).slice(0, 6)
}
export const CHAPTER_TITLE_RESTING_EXTRA_WIDTH_PX = 2
export const CHAPTER_TITLE_EDITING_EXTRA_WIDTH_PX = 16

/* ------------------------------------------------------------------------- *
 * 编辑区统一写入协议（G2 统一写入门）—— 纯瞬时协调层
 *
 * 只协调「意图 / 实际 I/O 准入 / 采纳栅栏 / lease 归属」这四件瞬时事实：
 * - 意图（ChapterWriteIntent）在任何 await 之前捕获，只取一个逻辑序号，不占 I/O 尾链；
 *   未完成的评审/路径解析因此永远不会进入别人必须等待的尾链。
 * - 实际 mutation（admitMutation）先同步登记受影响路径组的真实前驱，再执行；同目标的
 *   后续 mutation 等的是这一整条 FIFO 尾链，而不是「最后一笔」单槽。
 * - 已开始的真实 I/O 不可取消：栅栏只拦「尚未准入」的旧意图，已准入者先落定。
 * - 采纳（beginAdoption）推进该目标栅栏并独占 lease；比较的是「意图序号 vs 最近采纳序号」，
 *   所以采纳解锁之后迟到的旧意图仍然被拒绝。
 *
 * 本层不持有正文/标题/草稿/状态权威：正文与标题快照仍由 PreviewPanel 与采纳调用方持有；
 * 只有「UI 已不在场时不得丢稿」所需的恢复登记是这里的瞬时条目（永不自动回写正式文件）。
 * ------------------------------------------------------------------------- */

/** 编辑区与目录树对章节的全部写者（都必须经过同一个准入入口）。 */
export const CHAPTER_WRITE_KINDS = [
  "debounce-save",
  "leave-flush",
  "title",
  "format",
  "final-save",
  "de-ai-draft",
  "tree-rename",
  "tree-move",
  "chat-edit",
  "tree-reorder",
  "tree-delete",
] as const

export type ChapterWriteKind = (typeof CHAPTER_WRITE_KINDS)[number]

/** 一次写入意图：必须在任何 await 之前捕获。 */
export interface ChapterWriteIntent {
  /** 单调逻辑序号：只用于比较「本意图开始之后是否发生过采纳」。 */
  readonly id: number
  readonly kind: ChapterWriteKind
  /** 发起时的请求路径（解析后的实际目标另算受影响路径组）。 */
  readonly requestedPath: string
  /** 调用方观察到该路径有效时的协调序号（用于拦截加载后发生的重定位）。 */
  readonly observedSeq?: number
}

export interface ChapterWriteFenceRefusal {
  readonly path: string
  readonly adoptionSeq: number
  readonly leased: boolean
}

/** 一次已准入的实际 mutation（受影响路径组 + 该组唯一的新 barrier）。 */
export interface ChapterWriteAdmission<T> {
  readonly kind: "admitted"
  readonly paths: readonly string[]
  /** 实际 mutation 的结果；业务错误按原样向上传递。 */
  readonly result: Promise<T>
  /** 仅表示 continuation 已释放（永不 reject），让后继 mutation 继续。 */
  readonly barrier: Promise<void>
  /** 这些路径上是否仍是最后一笔：提交后动作 / ingest 的归属校验用。 */
  isCurrent(): boolean
}

export type ChapterWriteAdmissionResult<T> =
  | ChapterWriteAdmission<T>
  | { readonly kind: "fenced"; readonly refusals: readonly ChapterWriteFenceRefusal[] }

/** 采纳 lease：按 owner 归属，只有持有者（或同 owner 的清理）能释放。 */
export interface ChapterAdoptionLease {
  readonly id: number
  readonly path: string
  readonly owner: object
}

export interface ChapterTargetRelocation {
  readonly fromPath: string
  readonly toPath: string
  readonly intentId: number
  /** 新路径写入已完成、旧路径 delete 已发出；不把 throw 当作「零 I/O」。 */
  readonly deleteIssued: true
}

export interface ChapterAdoptionBegin {
  readonly ok: true
  readonly fenceSeq: number
  readonly lease: ChapterAdoptionLease | null
  /** 受理本 begin 之前已准入的全部真实 I/O（不含未完成的评审/解析）。 */
  readonly admittedTail: Promise<void>
}

/** 仅内部编排错误，不新增 novel/draft/ingest 状态。 */
export class ChapterAdoptionUnavailableError extends Error {
  constructor(readonly reason: "cancelled" | "relocated", readonly relocation: ChapterTargetRelocation | null = null) {
    super(i18n.t(reason === "relocated"
      ? "components.layout.previewPanelHelpers.adoptionRelocated"
      : "components.layout.previewPanelHelpers.adoptionCancelled"))
  }
}

export type ChapterAdoptionBeginResult =
  | ChapterAdoptionBegin
  | { readonly ok: false; readonly reason: "busy" }

/** UI 不在场时保留的未存输入归属（永不自动回写正式文件）。 */
export interface ChapterWriteRecovery {
  readonly path: string
  /** 标题失败可以只恢复标题，不拿旧正文覆盖后来读到的正文。 */
  readonly buffer?: string
  readonly titleDraft: string
  readonly titleEditing: boolean
  readonly message?: string
  readonly adoptionId?: number
  /** 正式采纳已落盘，但旧输入要等权威读成功后才消费。 */
  readonly adoptionCommitted?: boolean
  /** 显式迁移的原归属，只搬恢复输入，不用它重定向 confirmed accept。 */
  readonly originalPath?: string
}

export type ChapterWriteCoordinatorEvent = "lease" | "recovery" | "release" | "relocation"

export interface ChapterWriteCoordinator {
  currentSequence(): number
  wasRelocatedSince(path: string, sinceSeq?: number): boolean
  captureIntent(kind: ChapterWriteKind, requestedPath: string, observedSeq?: number): ChapterWriteIntent
  admitMutation<T>(
    intent: ChapterWriteIntent,
    affectedPaths: readonly string[],
    run: () => Promise<T>,
  ): ChapterWriteAdmissionResult<T>
  beginAdoption(
    targetPath: string,
    owner: object,
    options?: { exclusive?: boolean },
  ): ChapterAdoptionBeginResult
  /** confirmed accept 本身也登记到同一目标尾链，不随 UI 卸载取消在途 I/O。 */
  runAdoption<T>(lease: ChapterAdoptionLease, run: () => Promise<T>): Promise<T>
  /** 实际 accept 或匹配的旧成功令牌确认本 lease，读失败仍保留快照。 */
  markAdoptionCommitted(lease: ChapterAdoptionLease): void
  /** 权威读与安装 refs 同属本 lease；卸载只能移交观察，不能提前释放在途读。 */
  runAdoptionReload<T>(lease: ChapterAdoptionLease, run: () => Promise<T>): Promise<T>
  adoptionSettled(lease: ChapterAdoptionLease): Promise<void>
  /** 只查这一份恢复输入的归属（包括已登记的实际迁移），不重定向采纳参数。 */
  recoveryForAdoption(lease: ChapterAdoptionLease): ChapterWriteRecovery | null
  relocationSinceBegin(lease: ChapterAdoptionLease): ChapterTargetRelocation | null
  noteRelocation(intent: ChapterWriteIntent, fromPath: string, toPath: string): void
  tailOf(path: string): Promise<void>
  subscribe(path: string, listener: (event: ChapterWriteCoordinatorEvent) => void): () => void
  releaseAdoption(lease: ChapterAdoptionLease): boolean
  releaseOwnedAdoptions(owner: object): number
  leaseOf(path: string): ChapterAdoptionLease | null
  isFenced(path: string): boolean
  retainRecovery(entry: ChapterWriteRecovery): void
  peekRecovery(path: string): ChapterWriteRecovery | null
  dropRecovery(path: string): void
}

interface ChapterWriteTargetState {
  /** 该目标全部已准入 mutation 的 FIFO 尾链（永不 reject）。 */
  tail: Promise<void>
  /** 最近一次采纳受理序号；比较对象是「意图捕获序号」。 */
  adoptionSeq: number
  lease: ChapterAdoptionLease | null
  /** 单次实际迁移事实；不是永久 alias 链，也不是路径解析权威。 */
  relocation: ChapterTargetRelocation | null
  relocationSeq: number
  /** 最近一次从本路径迁出后的规范目标路径（仅作瞬时重定位事实）。 */
  relocatedTo: string | null
}

interface ChapterAdoptionLifetime {
  phase: "preparing" | "writing" | "settled"
  relocationAtBegin: ChapterTargetRelocation | null
  settled: Promise<void>
  resolve: () => void
  releaseAfterIo: boolean
  pendingReloads: number
}

const RESOLVED_TAIL: Promise<void> = Promise.resolve()

interface ChapterWriteCoordinatorStore {
  sequence: number
  targets: Map<string, ChapterWriteTargetState>
  recoveries: Map<string, ChapterWriteRecovery>
  lifetimes: WeakMap<ChapterAdoptionLease, ChapterAdoptionLifetime>
  listeners: Map<string, Set<(event: ChapterWriteCoordinatorEvent) => void>>
}

function getOrCreateTargetState(store: ChapterWriteCoordinatorStore, path: string): ChapterWriteTargetState {
  const key = normalizePath(path)
  const existing = store.targets.get(key)
  if (existing) return existing
  const created: ChapterWriteTargetState = {
    tail: RESOLVED_TAIL, adoptionSeq: 0, lease: null, relocation: null, relocationSeq: 0, relocatedTo: null,
  }
  store.targets.set(key, created)
  return created
}

function notifyTargetListeners(store: ChapterWriteCoordinatorStore, path: string, event: ChapterWriteCoordinatorEvent): void {
  for (const listener of store.listeners.get(normalizePath(path)) ?? []) listener(event)
}

function retainCoordinatorRecovery(store: ChapterWriteCoordinatorStore, entry: ChapterWriteRecovery): void {
  store.recoveries.set(normalizePath(entry.path), { ...entry, path: normalizePath(entry.path) })
  notifyTargetListeners(store, entry.path, "recovery")
}

function releaseCoordinatorAdoption(store: ChapterWriteCoordinatorStore, lease: ChapterAdoptionLease): boolean {
  const state = getOrCreateTargetState(store, lease.path)
  if (state.lease !== lease) return false
  const lifetime = store.lifetimes.get(lease)
  if (lifetime && (lifetime.phase === "writing" || lifetime.pendingReloads > 0)) {
    lifetime.releaseAfterIo = true
    return false
  }
  state.lease = null
  if (lifetime) {
    lifetime.phase = "settled"
    lifetime.resolve()
  }
  notifyTargetListeners(store, lease.path, "release")
  return true
}

function admitMutationInStore<T>(
  store: ChapterWriteCoordinatorStore,
  intent: ChapterWriteIntent,
  affectedPaths: readonly string[],
  run: () => Promise<T>,
): ChapterWriteAdmissionResult<T> {
  const paths = Array.from(new Set(affectedPaths.map(normalizePath)))
  const refusals: ChapterWriteFenceRefusal[] = []
  for (const path of paths) {
    const state = getOrCreateTargetState(store, path)
    if (state.lease) {
      refusals.push({ path, adoptionSeq: state.adoptionSeq, leased: true })
      continue
    }
    if (state.adoptionSeq > intent.id) {
      refusals.push({ path, adoptionSeq: state.adoptionSeq, leased: false })
    }
  }
  if (refusals.length > 0) return { kind: "fenced", refusals }

  const effectiveSeq = intent.observedSeq !== undefined ? Math.min(intent.id, intent.observedSeq) : intent.id
  const predecessor = Promise.all(paths.map((path) => getOrCreateTargetState(store, path).tail))
  const result = predecessor.then(() => {
    const relocatedPath = paths.find((path) => {
      const threshold = path === intent.requestedPath ? effectiveSeq : intent.id
      return getOrCreateTargetState(store, path).relocationSeq > threshold
    })
    if (relocatedPath) {
      throw new ChapterAdoptionUnavailableError("relocated", getOrCreateTargetState(store, relocatedPath).relocation)
    }
    return run()
  })
  const barrier = result.then(() => undefined, () => undefined)
  for (const path of paths) getOrCreateTargetState(store, path).tail = barrier
  return {
    kind: "admitted", paths, result, barrier,
    isCurrent: () => paths.every((path) => {
      const state = getOrCreateTargetState(store, path)
      return state.tail === barrier && state.adoptionSeq <= intent.id && state.lease === null
    }),
  }
}

function beginAdoptionInStore(
  store: ChapterWriteCoordinatorStore,
  targetPath: string,
  owner: object,
  options?: { exclusive?: boolean },
): ChapterAdoptionBeginResult {
  const path = normalizePath(targetPath)
  const state = getOrCreateTargetState(store, path)
  if (state.lease) return { ok: false, reason: "busy" }
  store.sequence += 1
  const fenceSeq = store.sequence
  state.adoptionSeq = fenceSeq
  const admittedTail = state.tail
  const exclusive = options?.exclusive ?? true
  const lease: ChapterAdoptionLease | null = exclusive ? { id: fenceSeq, path, owner } : null
  if (lease) {
    let resolve!: () => void
    const settled = new Promise<void>((done) => { resolve = done })
    store.lifetimes.set(lease, { phase: "preparing", relocationAtBegin: state.relocation, settled, resolve, releaseAfterIo: false, pendingReloads: 0 })
    state.lease = lease
    const recovery = store.recoveries.get(path) ?? null
    if (recovery) retainCoordinatorRecovery(store, { ...recovery, adoptionId: lease.id, adoptionCommitted: false })
    notifyTargetListeners(store, path, "lease")
  }
  return { ok: true, fenceSeq, lease, admittedTail }
}

function runAdoptionInStore<T>(
  store: ChapterWriteCoordinatorStore,
  lease: ChapterAdoptionLease,
  run: () => Promise<T>,
  relocationSinceBegin: (l: ChapterAdoptionLease) => ChapterTargetRelocation | null,
  markAdoptionCommitted: (l: ChapterAdoptionLease) => void,
): Promise<T> {
  const state = getOrCreateTargetState(store, lease.path)
  const lifetime = store.lifetimes.get(lease)
  if (state.lease !== lease || !lifetime || lifetime.phase !== "preparing") {
    return Promise.reject(new ChapterAdoptionUnavailableError("cancelled"))
  }
  lifetime.phase = "writing"
  const result = state.tail.then(() => {
    const relocation = relocationSinceBegin(lease)
    if (relocation) throw new ChapterAdoptionUnavailableError("relocated", relocation)
    return run()
  })
  const finish = () => {
    lifetime.phase = "settled"
    lifetime.resolve()
    if (lifetime.releaseAfterIo && lifetime.pendingReloads === 0 && !store.listeners.has(lease.path)) {
      releaseCoordinatorAdoption(store, lease)
    }
  }
  state.tail = result.then(
    () => { markAdoptionCommitted(lease); finish() },
    () => { finish() },
  )
  return result
}

function noteRelocationInStore(
  store: ChapterWriteCoordinatorStore,
  intent: ChapterWriteIntent,
  fromPath: string,
  toPath: string,
): void {
  const from = normalizePath(fromPath)
  const to = normalizePath(toPath)
  if (from === to) return
  const state = getOrCreateTargetState(store, from)
  state.relocationSeq = ++store.sequence
  state.relocatedTo = to
  state.relocation = { fromPath: from, toPath: to, intentId: intent.id, deleteIssued: true }
  const destState = store.targets.get(to)
  if (destState) destState.relocatedTo = null
  const recovery = store.recoveries.get(from)
  if (recovery && !store.recoveries.has(to)) {
    store.recoveries.delete(from)
    retainCoordinatorRecovery(store, { ...recovery, path: to, originalPath: recovery.originalPath ?? from })
  }
  notifyTargetListeners(store, from, "relocation")
}

export function createChapterWriteCoordinator(): ChapterWriteCoordinator {
  const store: ChapterWriteCoordinatorStore = {
    sequence: 0, targets: new Map(), recoveries: new Map(), lifetimes: new WeakMap(), listeners: new Map(),
  }

  function relocationSinceBegin(lease: ChapterAdoptionLease): ChapterTargetRelocation | null {
    const lifetime = store.lifetimes.get(lease)
    const relocation = getOrCreateTargetState(store, lease.path).relocation
    return lifetime && relocation !== lifetime.relocationAtBegin ? relocation : null
  }

  function markAdoptionCommitted(lease: ChapterAdoptionLease): void {
    if (getOrCreateTargetState(store, lease.path).lease !== lease) return
    const recovery = store.recoveries.get(normalizePath(lease.path)) ?? null
    if (recovery?.adoptionId === lease.id) retainCoordinatorRecovery(store, { ...recovery, adoptionCommitted: true })
  }

  function subscribe(path: string, listener: (event: ChapterWriteCoordinatorEvent) => void): () => void {
    const key = normalizePath(path)
    const group = store.listeners.get(key) ?? new Set()
    group.add(listener)
    store.listeners.set(key, group)
    return () => {
      group.delete(listener)
      if (group.size === 0) {
        store.listeners.delete(key)
        const lease = getOrCreateTargetState(store, key).lease
        const lifetime = lease ? store.lifetimes.get(lease) : undefined
        if (lease && lifetime?.releaseAfterIo && lifetime.phase !== "writing" && lifetime.pendingReloads === 0) {
          releaseCoordinatorAdoption(store, lease)
        }
      }
    }
  }

  return {
    currentSequence: () => store.sequence,
    wasRelocatedSince: (path, sinceSeq = 0) => {
      const state = store.targets.get(normalizePath(path))
      return Boolean(state && state.relocationSeq !== 0 && state.relocationSeq > sinceSeq)
    },
    captureIntent: (kind, requestedPath, observedSeq) => {
      store.sequence += 1
      return observedSeq !== undefined
        ? { id: store.sequence, kind, requestedPath: normalizePath(requestedPath), observedSeq }
        : { id: store.sequence, kind, requestedPath: normalizePath(requestedPath) }
    },
    admitMutation: (intent, affectedPaths, run) => admitMutationInStore(store, intent, affectedPaths, run),
    beginAdoption: (targetPath, owner, options) => beginAdoptionInStore(store, targetPath, owner, options),
    runAdoption: (lease, run) => runAdoptionInStore(store, lease, run, relocationSinceBegin, markAdoptionCommitted),
    markAdoptionCommitted,
    runAdoptionReload: (lease, run) => {
      const lifetime = store.lifetimes.get(lease)
      if (getOrCreateTargetState(store, lease.path).lease !== lease || !lifetime) {
        return Promise.reject(new ChapterAdoptionUnavailableError("cancelled"))
      }
      lifetime.pendingReloads += 1
      return Promise.resolve().then(run).finally(() => {
        lifetime.pendingReloads -= 1
        if (lifetime.releaseAfterIo && lifetime.phase !== "writing" && lifetime.pendingReloads === 0) {
          releaseCoordinatorAdoption(store, lease)
        }
      })
    },
    adoptionSettled: (lease) => store.lifetimes.get(lease)?.settled ?? RESOLVED_TAIL,
    recoveryForAdoption: (lease) => {
      for (const entry of store.recoveries.values()) {
        if (entry.adoptionId === lease.id) return entry
      }
      return store.recoveries.get(lease.path)
        ?? Array.from(store.recoveries.values()).find((entry) => entry.originalPath === lease.path)
        ?? null
    },
    relocationSinceBegin,
    noteRelocation: (intent, fromPath, toPath) => noteRelocationInStore(store, intent, fromPath, toPath),
    tailOf: (path) => getOrCreateTargetState(store, path).tail,
    subscribe,
    releaseAdoption: (lease) => releaseCoordinatorAdoption(store, lease),
    releaseOwnedAdoptions: (owner) => {
      let released = 0
      for (const state of store.targets.values()) {
        if (state.lease?.owner === owner && releaseCoordinatorAdoption(store, state.lease)) released += 1
      }
      return released
    },
    leaseOf: (path) => getOrCreateTargetState(store, path).lease,
    isFenced: (path) => getOrCreateTargetState(store, path).lease !== null,
    retainRecovery: (entry) => retainCoordinatorRecovery(store, entry),
    peekRecovery: (path) => store.recoveries.get(normalizePath(path)) ?? null,
    dropRecovery: (path) => { store.recoveries.delete(normalizePath(path)) },
  }
}

/** 仅在权威读成功且 refs 已安装后消费已确认采纳的旧正文；raw 标题仍属用户。 */
export function settleChapterAdoptionRecoveryAfterRead(coordinator: ChapterWriteCoordinator, path: string): void {
  const recovery = coordinator.peekRecovery(path)
  if (!recovery?.adoptionCommitted) return
  if (recovery.titleEditing) {
    coordinator.retainRecovery({
      ...recovery,
      buffer: undefined,
      adoptionCommitted: false,
      message: i18n.t("components.layout.previewPanelHelpers.adoptionReadBackRetainedTitle"),
    })
  } else coordinator.dropRecovery(path)
}

/** 只消费这笔已写正文；更新的脏输入或采纳快照、未提交标题仍归原输入所有。 */
export function settleChapterRecoveryBodyWrite(
  coordinator: ChapterWriteCoordinator,
  intent: ChapterWriteIntent,
  path: string,
  persistedMarkdown: string,
): void {
  const recovery = coordinator.peekRecovery(path)
  if (!recovery || (recovery.adoptionId ?? 0) > intent.id
    || (coordinator.leaseOf(recovery.originalPath ?? path)?.id ?? 0) > intent.id
    || (recovery.buffer !== undefined && normalizeChapterWriting(recovery.buffer) !== persistedMarkdown)) return
  if (recovery.titleEditing) {
    coordinator.retainRecovery({
      ...recovery,
      buffer: undefined,
      adoptionCommitted: false,
      message: i18n.t("components.layout.previewPanelHelpers.bodySavedRetainedTitle"),
    })
  } else coordinator.dropRecovery(path)
}

/** 同进程共享实例：两个互斥挂载点与布局切换后的新实例共用同一条尾链/栅栏。 */
let sharedChapterWriteCoordinator: ChapterWriteCoordinator | null = null

export function getChapterWriteCoordinator(): ChapterWriteCoordinator {
  if (!sharedChapterWriteCoordinator) {
    sharedChapterWriteCoordinator = createChapterWriteCoordinator()
  }
  return sharedChapterWriteCoordinator
}

/** 示意：仅供测试在同一进程内复位瞬时协调状态（不涉及任何内容权威）。 */
export function resetChapterWriteCoordinator(): void {
  sharedChapterWriteCoordinator = null
}
