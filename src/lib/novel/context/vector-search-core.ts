import { listDirectory, readFile } from "@/commands/fs"
import type { PageSearchResult } from "@/lib/embedding"
import type { EmbeddingConfig } from "@/types/app-config"
import { getWikiStorePort } from "../host-port"
import { getFileStem } from "@/lib/path-utils"
import { flattenMdFilesBase, isDraftChapterFile } from "../chapter/chapter-utils"
import { sanitizeEntitySlug } from "../kernel/entity-slug"
import { VECTOR_WIKI_DIRS } from "../kernel/vector-wiki-dirs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { logger, toErrorMessage } from "@/lib/utils"

/** 剥离 YAML frontmatter 后围绕查询命中词切片 snippet，避免前 300 字被元信息占满（#127.7）。 */
function extractQueryCenteredSnippet(content: string, query: string, maxLen = 300): string {
  const parsed = parseFrontmatter(content)
  const rawBody = (typeof parsed?.body === "string" ? parsed.body.trim() : "") || content
  const normalizedBody = rawBody.replace(/\r?\n+/g, " ").replace(/[ \t]{2,}/g, " ").trim()
  if (normalizedBody.length <= maxLen) return normalizedBody

  const q = query.trim()
  if (q) {
    const lowerBody = normalizedBody.toLowerCase()
    const terms: string[] = []
    const asciiWords = q.toLowerCase().match(/[a-z0-9]{2,}/g) ?? []
    terms.push(...asciiWords)
    const cjkRuns = q.match(/[\u4e00-\u9fff]{2,}/g) ?? []
    for (const run of cjkRuns) {
      terms.push(run)
      if (run.length > 2) {
        for (let i = 0; i < run.length - 1; i++) {
          terms.push(run.slice(i, i + 2))
        }
      }
    }
    let bestPos = -1
    for (const term of terms) {
      const idx = lowerBody.indexOf(term)
      if (idx !== -1 && (bestPos === -1 || idx < bestPos)) {
        bestPos = idx
      }
    }
    if (bestPos > 0) {
      const lead = 80
      const start = Math.max(0, bestPos - lead)
      const slice = normalizedBody.slice(start, start + maxLen)
      return start > 0 ? `…${slice}` : slice
    }
  }
  return normalizedBody.slice(0, maxLen)
}

export { VECTOR_WIKI_DIRS } from "../kernel/vector-wiki-dirs"

/**
 * P1-IMP-14 (PAT-G2 孪生归一): 向量检索共享核心。
 *
 * search-adapter.runVectorSearch 与 context-engine.runVectorSearchForContext 是同形
 * 孪生（PERF-NEW-06 并行 probe / SEC-001 sanitize / 300 字 snippet 折叠 / dirs 优先
 * 序），此前双份实现各自演化 —— 任一侧改 sanitize 或 probe 顺序，另一侧静默漂移。
 * 本模块把公共流程收一，只参数化两侧真实存在的差异：
 *   1. selectCandidates（候选分组/筛选）：adapter = slice(0, limit)（无门控）；
 *      context = IC-02 相关性门控 + ContextGap 记账（回调在调用侧完成，
 *      保持 vector-relevance / contextGaps 不下沉到检索适配层）。
 *   2. perItemGuard（逐条异常守卫）：adapter 单条 throw → 跳过该条；
 *      context 无内层 try → 冒泡外层 catch → 整批 []。默认 false（context 语义）。
 *   3. sanitize / dirs 可注入（默认共用 sanitizeEntitySlug + 14 目录序）—— 两侧当前
 *      完全一致，参数化只为后续单侧调整时有显式接缝。
 * 命中投影（NovelSearchResult vs {title,snippet,path}）留在各自薄包装里，
 * 投影是纯函数（不抛错），后置映射与原先循环内 push 逐元素等价（顺序守恒）。
 *
 * 独立成模块（而非留在 search-adapter.ts）的原因：context-engine.spec /
 * context-pack-freeze.spec 以 `vi.mock("./search-adapter")` 整体替换该模块，
 * 若核心挂在 search-adapter 导出面上，两处既有 spec 会拿到 undefined。
 * 本模块无既有 mock 覆盖，两侧孪生共用同一份真实实现。
 */

/** 标题三级回退：Markdown H1 → frontmatter title → 兜底 slug。 */
export function extractTitle(content: string, fallback: string): string {
  const match = content.match(/^#\s+(.+)/m)
  if (match) return match[1].trim()
  // 收敛 canonical frontmatter（arch-risk W3）——私有 regex → parseFrontmatter
  const { frontmatter } = parseFrontmatter(content)
  const fmTitle = (frontmatter?.title as string | undefined)?.trim()
  if (fmTitle) return fmTitle
  return fallback
}

export interface VectorSearchProbeHit {
  /** 原始向量结果（LanceDB page_id + score）；relevance 由调用方自取。 */
  vr: PageSearchResult
  /** sanitize 后的 slug（同时是标题回退值）。 */
  safeId: string
  /** 首个命中的 wiki 路径（dirs 声明序优先，再回退 wiki 根）。 */
  path: string
  /** H1 → frontmatter title → safeId。 */
  title: string
  /** 正文前 300 字，换行折叠为空格。 */
  snippet: string
}

export interface VectorSearchSharedOptions {
  pp: string
  query: string
  /** 结果上限（缺省决定 fetch 宽度 Math.max(limit * 2, 10)）。 */
  limit: number
  /** W1-1：解耦后的向量召回池宽度（缺省回退 Math.max(limit * 2, 10)）。 */
  fetchLimit?: number
  /** 显式 embedding 配置（缺省回退 useWikiStore，两侧原语义一致）。 */
  embCfg?: EmbeddingConfig
  /** 显式离线开关；传入时优先于全局 store，为 true 时直接返回空集。 */
  offlineMode?: boolean
  /** 候选 wiki 子目录（声明序 = probe 优先级）。 */
  dirs?: readonly string[]
  /** id → 安全 slug（SEC-001, CWE-22 唯一路径穿越边界）。 */
  sanitize?: (id: string) => string
  /** 候选筛选（差异点 1）；缺省 slice(0, limit)。 */
  selectCandidates?: (results: PageSearchResult[], limit: number) => PageSearchResult[]
  /** 逐条异常守卫（差异点 2）；缺省 false = 冒泡外层 catch。 */
  perItemGuard?: boolean
  /** 可选回调：回传已计算的查询向量，供下游本地混合重排复用（消除重复嵌入）。 */
  onQueryEmbedding?: (embedding: number[]) => void
}

type ProbedFile = { path: string; content: string }
type WikiStemEntry = { path: string; rank: number }

function createWikiPathProber(): (tryPath: string) => Promise<ProbedFile | null> {
  const probeCache = new Map<string, Promise<ProbedFile | null>>()
  return (tryPath: string): Promise<ProbedFile | null> => {
    if (isDraftChapterFile(tryPath)) return Promise.resolve(null)
    const cached = probeCache.get(tryPath)
    if (cached) return cached
    const task = readFile(tryPath)
      .then((content) => ({ path: tryPath, content }))
      .catch((err) => { logger.warn("vector-search-core", "probe readFile failed, fallback null", { tryPath, error: toErrorMessage(err) }); return null })
    probeCache.set(tryPath, task)
    return task
  }
}

async function buildWikiStemIndex(
  pp: string,
  dirs: readonly string[],
): Promise<Map<string, WikiStemEntry>> {
  const ppNorm = pp.replace(/\\/g, "/").replace(/\/+$/, "")
  const wikiPrefix = `${ppNorm}/wiki/`
  const dirRankMap = new Map<string, number>()
  dirs.forEach((dir, idx) => {
    if (!dirRankMap.has(dir)) dirRankMap.set(dir, idx)
  })
  const index = new Map<string, WikiStemEntry>()
  const register = (key: string, filePath: string, rank: number) => {
    if (!key) return
    const existing = index.get(key)
    if (!existing || rank < existing.rank) {
      index.set(key, { path: filePath, rank })
    }
  }
  try {
    const tree = await listDirectory(`${pp}/wiki`)
    const files = flattenMdFilesBase(tree)
    for (const file of files) {
      if (isDraftChapterFile(file.name) || isDraftChapterFile(file.path)) continue
      const stem = getFileStem(file.path)
      if (!stem) continue
      const normPath = file.path.replace(/\\/g, "/")
      if (!normPath.startsWith(wikiPrefix)) continue
      const rel = normPath.slice(wikiPrefix.length)
      const suffix = `/${stem}.md`
      if (rel === `${stem}.md`) {
        register(stem, file.path, dirs.length + 1)
        continue
      }
      if (rel.endsWith(suffix)) {
        const relDir = rel.slice(0, -suffix.length)
        const dirRank = dirRankMap.get(relDir)
        if (dirRank !== undefined) {
          register(stem, file.path, dirRank)
          if (relDir === "chapters") {
            const numericAlias = stem.match(/^chapter-(\d{3,})$/i)?.[1]
            if (numericAlias) register(numericAlias, file.path, dirs.length)
          }
          continue
        }
      }
      if (rel.startsWith("chapters/")) {
        register(stem, file.path, dirs.length + 2)
        const numericAlias = stem.match(/^chapter-(\d{3,})$/i)?.[1]
        if (numericAlias) register(numericAlias, file.path, dirs.length + 2)
      }
    }
  } catch (err) {
    // listDirectory 不可用或不可读 → 返回空索引，回退既有路径探测逻辑
    logger.warn("vector-search-core", "buildWikiStemIndex listDirectory failed, fallback empty", { projectPath: pp, error: toErrorMessage(err) })
  }
  return index
}

async function buildChapterFallbackIndex(pp: string): Promise<Map<string, string>> {
  const index = new Map<string, string>()
  try {
    const tree = await listDirectory(`${pp}/wiki/chapters`)
    const files = flattenMdFilesBase(tree)
    for (const file of files) {
      if (isDraftChapterFile(file.name) || isDraftChapterFile(file.path)) continue
      const stem = getFileStem(file.path)
      if (stem && !index.has(stem)) index.set(stem, file.path)
      const numericAlias = stem.match(/^chapter-(\d{3,})$/i)?.[1]
      if (numericAlias && !index.has(numericAlias)) index.set(numericAlias, file.path)
    }
  } catch (err) {
    // wiki/chapters 目录不存在或不可读 → 返回空索引，不影响主探测
    logger.warn("vector-search-core", "buildChapterFallbackIndex listDirectory failed, fallback empty", { projectPath: pp, error: toErrorMessage(err) })
  }
  return index
}

export async function runVectorSearchShared(
  options: VectorSearchSharedOptions,
): Promise<VectorSearchProbeHit[]> {
  const {
    pp,
    query,
    limit,
    embCfg,
    dirs = VECTOR_WIKI_DIRS,
    sanitize = sanitizeEntitySlug,
    selectCandidates = (results, n) => results.slice(0, n),
    perItemGuard = false,
  } = options

  const offlineMode = options.offlineMode ?? getWikiStorePort().getState().offlineMode
  if (offlineMode) return []

  const embCfgResolved = embCfg ?? getWikiStorePort().getState().embeddingConfig
  if (!embCfgResolved.enabled || !embCfgResolved.model) return []

  try {
    const { searchByEmbedding } = await import("@/lib/embedding")
    const searchOpts = {
      ...(options.offlineMode !== undefined ? { offlineMode } : {}),
      ...(options.onQueryEmbedding ? { onQueryEmbedding: options.onQueryEmbedding } : {}),
    }
    const resolvedFetchLimit =
      typeof options.fetchLimit === "number" && Number.isFinite(options.fetchLimit) && options.fetchLimit > 0
        ? Math.max(limit, Math.floor(options.fetchLimit))
        : Math.max(limit * 2, 10)
    const vectorResults = Object.keys(searchOpts).length > 0
      ? await searchByEmbedding(pp, query, embCfgResolved, resolvedFetchLimit, searchOpts)
      : await searchByEmbedding(pp, query, embCfgResolved, resolvedFetchLimit)
    if (vectorResults.length === 0) return []

    const candidates = selectCandidates(vectorResults, limit)

    // PERF-NEW-06/PAT-G2 + W4-a-4: 单次检索粒度的路径探测 Promise 缓存 + 懒构建 wiki 文件索引。
    const probePath = createWikiPathProber()
    let wikiStemIndexPromise: Promise<Map<string, WikiStemEntry>> | null = null
    const getWikiStemIndex = () => (wikiStemIndexPromise ??= buildWikiStemIndex(pp, dirs))

    // R3-M03: 惰性递归扫描 wiki/chapters（仅直接路径探测未命中时触发）。
    let chapterFallbackIndexPromise: Promise<Map<string, string>> | null = null
    const resolveNestedChapterPath = async (safeId: string): Promise<string | null> => {
      const index = await (chapterFallbackIndexPromise ??= buildChapterFallbackIndex(pp))
      return (
        index.get(safeId) ??
        (/^\d{3,}$/.test(safeId) ? index.get(`chapter-${safeId}`) ?? null : null)
      )
    }

    // ISS-20260709-036: N 个 vr 间串行改并行（Promise.all 保序回填）。
    // 改前 `for (const vr of candidates)` 逐 vr 串行 await 7 路 probe（N×7 串行 IPC）；
    // 现 N 个 vr 并发 probe，Promise.all 按输入序回填 → hits 顺序与改前 serial push
    // 逐元素一致。perItemGuard=false（context 语义）时任一 vr 抛错即 Promise.all
    // 整体 reject → 外层 catch 整批 []，与改前循环内 throw 中断语义等价；
    // perItemGuard=true（adapter 语义）时单条失败只丢该条，其余保序保留。
    const probed = await Promise.all(
      candidates.map(async (vr): Promise<VectorSearchProbeHit | null> => {
        // SEC-001 (odyssey-review, CWE-22): sanitize vr.id (LanceDB page_id) before
        // path construction. vr.id 是 LanceDB 外部存储态（手工改库 / 非实体写入路径 /
        // 未来 embedPage 调用方均可污染）；Rust readFile 无项目根约束，本 TS path join
        // 是唯一的穿越边界（写入侧 chapter-ingest 已 sanitize，读侧必须自洽）。
        // F-002 (odyssey-review): 标题回退值取 safeId（等价于改前 context 侧 probePath
        // 显式接收的 vrId 参数），不依赖循环变量闭包。
        try {
          const safeId = sanitize(vr.id)
          if (isDraftChapterFile(`${safeId}.md`)) return null
          const wikiIndex = await getWikiStemIndex()
          let hit: { path: string; content: string } | undefined
          if (wikiIndex.size > 0) {
            const indexed = wikiIndex.get(safeId)
            if (indexed) {
              hit = (await probePath(indexed.path)) ?? undefined
            }
          } else {
            const candidatePaths = [
              ...dirs.map((dir) => `${pp}/wiki/${dir}/${safeId}.md`),
              // 仅对纯数字遗留 page_id（如 "001"/"1000"）额外兼容探测 wiki/chapters/chapter-${safeId}.md
              ...(/^\d{3,}$/.test(safeId) ? [`${pp}/wiki/chapters/chapter-${safeId}.md`] : []),
              `${pp}/wiki/${safeId}.md`,
            ].filter((p) => !isDraftChapterFile(p))
            const probed = await Promise.all(candidatePaths.map((p) => probePath(p)))
            // Priority order: dirs first (in declared order), then root fallback.
            hit = probed.find((v): v is { path: string; content: string } => v !== null)
            // R3-M03: 直接探测未命中时，回退查询递归扫描的分卷章节目录 wiki/chapters/<vol>/*.md
            if (!hit) {
              const nestedChapterPath = await resolveNestedChapterPath(safeId)
              if (nestedChapterPath) {
                hit = (await probePath(nestedChapterPath)) ?? undefined
              }
            }
          }
          if (hit) {
            return {
              vr,
              safeId,
              path: hit.path,
              title: extractTitle(hit.content, safeId),
              snippet: extractQueryCenteredSnippet(hit.content, query, 300),
            }
          }
          return null
        } catch (err) {
          // 差异点 2：adapter 单条失败只丢该条；context 语义（perItemGuard=false）原样
          // 冒泡到外层 catch → 整批 []（与改前逐字一致，不包新 Error）。
          if (!perItemGuard) throw err
          return null
        }
      }),
    )
    return probed.filter((h): h is VectorSearchProbeHit => h !== null)
  } catch (err) {
    logger.warn("vector-search-core", "runVectorSearchShared failed, fallback empty", { projectPath: pp, error: toErrorMessage(err) })
    return []
  }
}

/**
 * W15 (R4-A02): 为 Canon 混合检索按需解析 query embedding（search-adapter 与 context-retrieval 共用）。
 * 离线、未启用、缺失模型或异常时安全返回 undefined，由上游回退词面/图谱检索。
 */
/**
 * D2.2: 批量解析本地混合重排缺失候选向量（优先单次 HTTP 批量 POST + LRU 缓存，消除查询期 N 路扇出）。
 */
export async function resolveCanonCandidateEmbeddingsBatch(
  texts: readonly string[],
  options: {
    offlineMode?: boolean
    embeddingConfig?: EmbeddingConfig
    onError?: (err: unknown) => void
  } = {},
): Promise<Array<number[] | undefined>> {
  if (texts.length === 0) return []
  const state = getWikiStorePort().getState()
  const offlineMode = options.offlineMode ?? state.offlineMode
  const embCfg = options.embeddingConfig ?? state.embeddingConfig
  if (offlineMode || !embCfg?.enabled || !embCfg.model) {
    return texts.map(() => undefined)
  }
  const fallbackSingle = (text: string) =>
    resolveCanonQueryEmbedding(text, {
      offlineMode,
      embeddingConfig: embCfg,
      onError: options.onError,
    })
  try {
    const embMod = await import("@/lib/embedding")
    if (typeof embMod.fetchEmbeddingsBatch === "function") {
      return await embMod.fetchEmbeddingsBatch(texts, embCfg, {
        offlineMode,
        fallbackSingle,
      })
    }
    const { runBoundedEmbeddingFallback } = await import("@/lib/embedding-batch")
    return await runBoundedEmbeddingFallback(texts, fallbackSingle)
  } catch (err) {
    options.onError?.(err)
    return texts.map(() => undefined)
  }
}

export async function resolveCanonQueryEmbedding(
  query: string,
  options: {
    offlineMode?: boolean
    embeddingConfig?: EmbeddingConfig
    onError?: (err: unknown) => void
  } = {},
): Promise<number[] | undefined> {
  const trimmed = query.trim()
  const state = getWikiStorePort().getState()
  const offlineMode = options.offlineMode ?? state.offlineMode
  const embCfg = options.embeddingConfig ?? state.embeddingConfig
  if (!trimmed || offlineMode || !embCfg?.enabled || !embCfg.model) {
    return undefined
  }
  try {
    const { fetchEmbedding } = await import("@/lib/embedding")
    const vec = await fetchEmbedding(trimmed, embCfg, 3, undefined, { offlineMode })
    return Array.isArray(vec) && vec.length > 0 && vec.every((v) => typeof v === "number" && Number.isFinite(v))
      ? vec
      : undefined
  } catch (err) {
    options.onError?.(err)
    return undefined
  }
}
