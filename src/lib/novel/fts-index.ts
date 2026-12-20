/**
 * 64 号实施（63 号共识 §6 缺口 12）：FtsIndex — 可重建持久 FTS 索引（TS 倒排形态）.
 *
 * 架构需求参考（独立洁净室设计实现，未复制上游源码）：reference/inkos SQLite FTS5/BM25 持久索引形态（对标「FTS5 持久索引
 * 可重建」缺口）；Rust 侧 LanceDB FTS（canon_search.rs fts_query）受 T11 落地
 * 约束不扩展，wiki 池等价形态 = TS 侧持久倒排 + BM25（零新运行时，符合
 * 「IPC 直 invoke、不引入重型运行时」硬约束）。
 *
 * 定位：wiki/*.md 全量构建倒排索引（token 复用 tokenizeForBm25 中文 bigram），
 * 持久化 `.niko-buddy/fts-index.json`（writeFileAtomic 原子写）；重建幂等
 * （同语料同输出）；消费方（search-adapter keyword 分支）索引缺失/损坏 →
 * 现全量扫描字节级回退，绝不让检索挂死。纯函数层零 IO。
 */

import { readFile, listDirectory, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { flattenMdFilesBase } from "./chapter/chapter-utils"
import { tokenizeForBm25 } from "./context/bm25-ranking"
import type { RebuildProgressCallback } from "./chapter/rebuild"
import { toErrorMessage } from "@/lib/utils"
import {
  deleteWikiFtsNative,
  getWikiFtsStatsNative,
  rebuildWikiFtsNative,
  searchWikiFtsNative,
  upsertWikiFtsNative,
} from "./context/wiki-fts-native"

export {
  deleteWikiFtsNative,
  getWikiFtsStatsNative,
  rebuildWikiFtsNative,
  searchWikiFtsNative,
  upsertWikiFtsNative,
}
export type {
  WikiFtsDeleteResult,
  WikiFtsHit,
  WikiFtsRebuildResult,
  WikiFtsStats,
  WikiFtsUpsertResult,
} from "./context/wiki-fts-native"

/** 索引格式版本位（chunk-fingerprint v2 同款纪律：格式变更 bump）。 */
export const FTS_INDEX_VERSION = 1

export interface FtsDocMeta {
  id: string
  title: string
  path: string
  /** 词元数（BM25 长度归一）。 */
  length: number
}

export interface FtsIndex {
  version: number
  docs: Record<string, FtsDocMeta>
  /** token → docId 序（倒排表；同一 doc 出现多次 = tf）。 */
  postings: Record<string, string[]>
  /** token → 含该词的文档数（IDF 计算）。 */
  docFreq: Record<string, number>
  builtAt: string
}

/**
 * 构建倒排索引（纯函数；now 显式注入保持纯性）。
 * 确定性：同语料同输出。postings 保留 token 在 doc 内的每次出现（tf 可数）。
 */
export function buildFtsIndex(
  docs: Array<{ id: string; title: string; text: string; path?: string }>,
  opts: { now?: string } = {},
): FtsIndex {
  const index: FtsIndex = {
    version: FTS_INDEX_VERSION,
    docs: {},
    postings: {},
    docFreq: {},
    builtAt: opts.now ?? "",
  }

  for (const doc of docs) {
    const tokens = tokenizeForBm25(`${doc.title} ${doc.text}`)
    const id = doc.id
    index.docs[id] = {
      id,
      title: doc.title,
      path: doc.path ?? id,
      length: tokens.length,
    }
    const seen = new Set<string>()
    for (const t of tokens) {
      if (!seen.has(t)) {
        seen.add(t)
        index.docFreq[t] = (index.docFreq[t] ?? 0) + 1
      }
      if (!index.postings[t]) index.postings[t] = []
      index.postings[t].push(id)
    }
  }

  return index
}

export interface FtsQueryHit {
  id: string
  path: string
  title: string
  score: number
}

/**
 * BM25 索引查询（纯函数零 IO；tf 由 postings 中 doc 出现次数精确计数）。
 * 零命中 → []。
 */
export function searchFtsIndex(
  idx: FtsIndex,
  query: string,
  topK: number = 5,
): FtsQueryHit[] {
  const qTokens = tokenizeForBm25(query)
  if (qTokens.length === 0) return []

  const uniqueQTokens = Array.from(new Set(qTokens))
  let N = 0
  let totalLen = 0
  for (const docId in idx.docs) {
    if (Object.prototype.hasOwnProperty.call(idx.docs, docId)) {
      N += 1
      totalLen += idx.docs[docId]!.length
    }
  }
  if (N === 0) return []

  const k1 = 1.5
  const b = 0.75
  const avgLenSafe = Math.max(totalLen / N, 1)

  // 单遍按词元聚合 postings → O(N + Σ|postings[q]|)，消除 O(|candidates|×|q|×|postings|) 嵌套扫描
  const scoreByDoc = new Map<string, number>()
  for (const q of uniqueQTokens) {
    const list = idx.postings[q]
    if (!list || list.length === 0) continue

    const tfForToken = new Map<string, number>()
    for (let i = 0; i < list.length; i += 1) {
      const did = list[i]!
      tfForToken.set(did, (tfForToken.get(did) ?? 0) + 1)
    }

    const n = idx.docFreq[q] ?? 0
    const idfQ = Math.log(1 + (N - n + 0.5) / (n + 0.5))
    for (const [id, f] of tfForToken) {
      const meta = idx.docs[id]
      if (!meta) continue
      const denom = f + k1 * (1 - b + b * (meta.length / avgLenSafe))
      const termScore = idfQ * ((f * (k1 + 1)) / denom)
      scoreByDoc.set(id, (scoreByDoc.get(id) ?? 0) + termScore)
    }
  }
  if (scoreByDoc.size === 0) return []

  const scored: FtsQueryHit[] = []
  for (const [id, score] of scoreByDoc) {
    const meta = idx.docs[id]!
    scored.push({ id, path: meta.path, title: meta.title, score })
  }

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
}

const FTS_FILE = ".niko-buddy/fts-index.json"

export function ftsIndexPath(projectPath: string): string {
  return `${normalizePath(projectPath)}/${FTS_FILE}`
}

async function saveFtsIndex(projectPath: string, idx: FtsIndex): Promise<void> {
  await writeFileAtomic(ftsIndexPath(projectPath), JSON.stringify(idx))
}

/** 损坏/缺失 → null（调用方回退全量扫描）。 */
export async function loadFtsIndex(projectPath: string): Promise<FtsIndex | null> {
  try {
    const raw = await readFile(ftsIndexPath(projectPath))
    const parsed = JSON.parse(raw) as Partial<FtsIndex>
    if (parsed && parsed.version === FTS_INDEX_VERSION && parsed.docs && parsed.postings) {
      return parsed as FtsIndex
    }
  } catch {
    // missing / unreadable / invalid — null is the safe default
  }
  return null
}

/**
 * 重建 wiki FTS 索引（IO 层；与 rebuildVectorIndex 并列，构成
 * 「向量 + FTS 双索引可重建」完整形态）。幂等：同语料同输出。
 */
export async function rebuildWikiFtsIndex(
  projectPath: string,
  onProgress?: RebuildProgressCallback,
): Promise<{ indexed: number; errors: string[] }> {
  const pp = normalizePath(projectPath)
  const nativeRes = await rebuildWikiFtsNative(pp)
  if (nativeRes !== null) {
    onProgress?.({
      total: nativeRes.indexed,
      completed: nativeRes.indexed,
      current: "完成",
      errors: nativeRes.errors,
    })
    return { indexed: nativeRes.indexed, errors: nativeRes.errors }
  }

  let files: { name: string; path: string }[] = []
  try {
    const tree = await listDirectory(`${pp}/wiki`)
    files = flattenMdFilesBase(tree)
  } catch {
    try {
      const qmTree = await listDirectory(`${pp}/QM`)
      files = flattenMdFilesBase(qmTree)
    } catch {
      return { indexed: 0, errors: ["无法读取 wiki 目录"] }
    }
  }

  const liveErrors: string[] = []
  const docSlots: Array<{ id: string; title: string; text: string; path: string } | null> = new Array(files.length).fill(null)
  const errorSlots: Array<string | null> = new Array(files.length).fill(null)
  const workerCount = Math.min(12, files.length)
  let cursor = 0
  let reported = 0

  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < files.length) {
      const i = cursor
      cursor += 1
      const file = files[i]!
      const completedBefore = reported
      reported += 1
      onProgress?.({ total: files.length, completed: completedBefore, current: file.name, errors: liveErrors })
      try {
        const content = await readFile(file.path)
        const pageId = file.name.replace(/\.md$/, "")
        const titleMatch = content.match(/^#\s+(.+)/m)
        const title = titleMatch?.[1]?.trim() ?? pageId
        docSlots[i] = { id: pageId, title, text: content, path: file.path }
      } catch (err) {
        const msg = toErrorMessage(err)
        const formatted = `${file.name}：${msg}`
        errorSlots[i] = formatted
        liveErrors.push(formatted)
      }
    }
  })

  await Promise.all(workers)

  const docs: Array<{ id: string; title: string; text: string; path: string }> = []
  const errors: string[] = []
  for (let i = 0; i < files.length; i += 1) {
    const doc = docSlots[i]
    if (doc) docs.push(doc)
    const errText = errorSlots[i]
    if (errText) errors.push(errText)
  }

  const index = buildFtsIndex(docs, { now: new Date().toISOString() })
  await saveFtsIndex(pp, index)

  onProgress?.({ total: files.length, completed: files.length, current: "完成", errors })
  return { indexed: docs.length, errors }
}
