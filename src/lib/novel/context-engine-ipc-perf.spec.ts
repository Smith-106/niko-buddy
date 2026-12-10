import { beforeEach, describe, expect, it, vi } from "vitest"
import type { FileNode } from "@/types/wiki"

const fsState = vi.hoisted(() => ({
  files: new Map<string, { content: string; mtimeMs: number }>(),
  readCounts: new Map<string, number>(),
  listCounts: new Map<string, number>(),
  totalReads: 0,
  totalLists: 0,
}))

function normalizeMockPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "")
}

function buildTreeForDir(dir: string, maxDepth?: number): FileNode[] {
  const prefix = `${dir}/`
  const directChildren = new Map<string, FileNode>()
  const subDirs = new Set<string>()
  for (const [fullPath, meta] of fsState.files.entries()) {
    if (!fullPath.startsWith(prefix)) continue
    const rel = fullPath.slice(prefix.length)
    const slashIdx = rel.indexOf("/")
    if (slashIdx === -1) {
      directChildren.set(rel, {
        name: rel,
        path: fullPath,
        is_dir: false,
        mtime_ms: meta.mtimeMs,
        size: meta.content.length,
      })
    } else {
      const subName = rel.slice(0, slashIdx)
      subDirs.add(subName)
    }
  }
  const nodes: FileNode[] = [...directChildren.values()]
  for (const subName of [...subDirs].sort()) {
    const subPath = `${dir}/${subName}`
    nodes.push({
      name: subName,
      path: subPath,
      is_dir: true,
      children: maxDepth === 1 ? undefined : buildTreeForDir(subPath, maxDepth ? maxDepth - 1 : undefined),
    })
  }
  return nodes.sort((a, b) => a.name.localeCompare(b.name))
}

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: vi.fn(async (path: string) => {
      const norm = normalizeMockPath(path)
      fsState.totalReads += 1
      fsState.readCounts.set(norm, (fsState.readCounts.get(norm) ?? 0) + 1)
      const entry = fsState.files.get(norm)
      if (!entry) throw new Error(`ENOENT: no such file ${norm}`)
      return entry.content
    }),
    listDirectory: vi.fn(async (path: string, opts?: { maxDepth?: number }) => {
      const norm = normalizeMockPath(path)
      fsState.totalLists += 1
      fsState.listCounts.set(norm, (fsState.listCounts.get(norm) ?? 0) + 1)
      const nodes = buildTreeForDir(norm, opts?.maxDepth)
      if (nodes.length === 0) throw new Error(`ENOENT: no such directory ${norm}`)
      return nodes
    }),
    fileExists: vi.fn(async (path: string) => fsState.files.has(normalizeMockPath(path))),
    getFileModifiedTime: vi.fn(async (path: string) => {
      const entry = fsState.files.get(normalizeMockPath(path))
      if (!entry) throw new Error(`ENOENT: ${path}`)
      return entry.mtimeMs
    }),
    writeFileAtomic: vi.fn(async (path: string, content: string) => {
      fsState.files.set(normalizeMockPath(path), { content, mtimeMs: Date.now() })
    }),
    createDirectory: vi.fn(async () => undefined),
  }
})

import {
  buildContextPack,
  clearTemporalFactsCache,
} from "./context-engine"
import {
  clearDriftSampleCache,
  createBuildReadCache,
  sampleTruthFoldDriftCached,
  searchWikiViaFtsOrFallback,
} from "./context-engine-temporal"
import { clearGraphCache } from "@/lib/graph-relevance"
import { buildFtsIndex } from "./fts-index"

const PROJECT = "/perf-novel"

function seedNovelProject(chapterCount: number, mtimeMs = 1_700_000_000_000): void {
  fsState.files.clear()
  const put = (rel: string, content: string, ts = mtimeMs) => {
    fsState.files.set(`${PROJECT}/${rel}`, { content, mtimeMs: ts })
  }

  put(".novel/foreshadowing.json", JSON.stringify({ version: 1, items: [] }))
  put(".novel/subplot-board.json", JSON.stringify({ version: 1, items: [] }))
  put(".novel/timeline.json", JSON.stringify({ version: 1, entries: [] }))
  put(".novel/chapter-ledger.json", JSON.stringify({ version: 1, entries: [] }))
  put(".novel/projection-status-ledger.json", JSON.stringify({
    version: 1,
    entries: Array.from({ length: chapterCount }, (_, idx) => ({
      chapterNumber: idx + 1,
      status: "committed",
      updatedAt: "2026-12-01T00:00:00Z",
    })),
  }))

  put("wiki/outlines/总大纲.md", "# 总大纲\n林澈踏上寻剑之路。\n")
  put("wiki/outlines/chapter-026.md", "---\ntype: outline\nchapter_number: 26\n---\n# 第26章大纲\n林澈与青霜剑破局。\n")
  put("wiki/entities/林澈.md", "---\ntype: entity\ntitle: 林澈\n---\n# 林澈\n主角剑修。\n")
  put("wiki/entities/青霜剑.md", "---\ntype: entity\ntitle: 青霜剑\n---\n# 青霜剑\n上古灵剑。\n")
  put(
    ".niko-buddy/fts-index.json",
    JSON.stringify(
      buildFtsIndex([
        { id: "林澈", title: "林澈", text: "主角剑修", path: `${PROJECT}/wiki/entities/林澈.md` },
        { id: "青霜剑", title: "青霜剑", text: "上古灵剑", path: `${PROJECT}/wiki/entities/青霜剑.md` },
      ], { now: "2026-12-01T00:00:00Z" }),
    ),
  )

  for (let ch = 1; ch <= chapterCount; ch += 1) {
    const padded = String(ch).padStart(3, "0")
    put(
      `wiki/chapters/chapter-${padded}.md`,
      `---\ntype: chapter\nchapter_number: ${ch}\nchapter_status: final\ntitle: 第${ch}章 风起\n---\n# 第${ch}章 风起\n林澈挥动青霜剑迎战强敌，第 ${ch} 章正文内容。\n`,
    )
    put(
      `.novel/snapshots/${padded}.snapshot.json`,
      JSON.stringify({
        chapterId: `chapter-${padded}`,
        chapterNumber: ch,
        revision: 1,
        summary: `第${ch}章摘要：林澈与青霜剑`,
        characters: ["林澈"],
        locations: ["青云宗"],
        organizations: [],
        items: ["青霜剑"],
        events: [`第${ch}章交锋`],
        characterStateChanges: [],
        relationshipChanges: [],
        newCanonFacts: [],
        timelineEvents: [],
        endingHook: `第${ch}章尾钩`,
        beliefFacts: [],
        hypothesisFacts: [],
        povCharacter: "林澈",
      }),
    )
  }
}

function resetCounters(): void {
  fsState.readCounts.clear()
  fsState.listCounts.clear()
  fsState.totalReads = 0
  fsState.totalLists = 0
}

describe("PERF-B4: buildContextPack 请求级共享读缓存与漂移采样缓存回归", () => {
  beforeEach(() => {
    clearTemporalFactsCache()
    clearDriftSampleCache()
    clearGraphCache()
    seedNovelProject(25)
    resetCounters()
  })

  it("BuildReadCache 在并发、串行与 exactUtf8 复用下将同一文件/目录 IPC 削减至 1 次，且遇 U+FFFD 严格不复用", async () => {
    const cache = createBuildReadCache()
    const foPath = `${PROJECT}/.novel/foreshadowing.json`
    const chaptersDir = `${PROJECT}/wiki/chapters`

    const [a, b, c] = await Promise.all([
      cache.readFile(foPath),
      cache.readFile(foPath),
      cache.readFileOrNull(foPath),
    ])
    const d = await cache.readFile(foPath)
    const e = await cache.readFile(foPath, { exactUtf8: true })
    expect(a).toBe(b)
    expect(b).toBe(c)
    expect(c).toBe(d)
    expect(d).toBe(e)
    expect(fsState.readCounts.get(foPath)).toBe(1)

    // 含 U+FFFD 替换符时，exactUtf8 请求不可复用 lossy raw 缓存（fail-closed）
    const corruptPath = `${PROJECT}/wiki/corrupt.md`
    fsState.files.set(corruptPath, { content: "bad\uFFFDutf8", mtimeMs: 1_700_000_000_000 })
    await cache.readFile(corruptPath)
    await cache.readFile(corruptPath, { exactUtf8: true })
    expect(fsState.readCounts.get(corruptPath)).toBe(2)

    await Promise.all([
      cache.listDirectory(chaptersDir),
      cache.listDirectory(chaptersDir),
    ])
    await cache.listDirectory(chaptersDir)
    expect(fsState.listCounts.get(chaptersDir)).toBe(1)
  })

  it("searchWikiViaFtsOrFallback 6 次并发数据源查询仅读取 1 次 fts-index.json，零全盘 wiki 扫描", async () => {
    const cache = createBuildReadCache()
    const fallback = vi.fn(async () => [])
    const queries = [
      "林澈",
      "青霜剑",
      "伏笔 foreshadowing",
      "timeline 时间线",
      "setting 设定",
      "canon 正史",
    ]
    const results = await Promise.all(
      queries.map((q) => searchWikiViaFtsOrFallback(PROJECT, q, 5, cache, fallback)),
    )
    expect(results[0].length).toBeGreaterThan(0)
    expect(results[1].length).toBeGreaterThan(0)
    expect(fallback).not.toHaveBeenCalled()
    // 6 次查询共享同一次 fts-index.json 读取，且 0 次读章节文件
    expect(fsState.readCounts.get(`${PROJECT}/.niko-buddy/fts-index.json`)).toBe(1)
    expect(fsState.totalReads).toBe(1)
  })

  it("25 章项目连续二次 buildContextPack 命中时序/图谱/漂移缓存，显著削减 readFile IPC 且消除重复全书重读", async () => {
    const firstPack = await buildContextPack(PROJECT, "续写第26章：林澈持青霜剑破局", 26, {
      includeVector: false,
      includeGraph: false,
    })
    expect(firstPack.task).toBe("续写第26章：林澈持青霜剑破局")

    const firstTotalReads = fsState.totalReads
    const firstSnap001Reads = fsState.readCounts.get(`${PROJECT}/.novel/snapshots/001.snapshot.json`) ?? 0
    // 洁净区共享缓存已消除 chapter-ingest-history/drift/context-data-sources 的重复读盘
    // fts-index.json 至多读 2 次（BuildReadCache 合并 7 处 wiki 查询为 1 次 + search-adapter 1 次）
    expect(fsState.readCounts.get(`${PROJECT}/.niko-buddy/fts-index.json`) ?? 0).toBeLessThanOrEqual(2)
    expect(fsState.readCounts.get(`${PROJECT}/wiki/chapters/chapter-025.md`) ?? 0).toBeLessThanOrEqual(4)
    // 冷构建（25 章 + 25 快照 + 冷图谱 + 漂移首次采样 + store 探测）受控在 300 次以内
    expect(firstTotalReads).toBeLessThan(300)

    // 连续第二次构建（状态文件与快照 mtime 未变）：命中时序缓存、图谱缓存与漂移采样缓存
    resetCounters()
    const secondPack = await buildContextPack(PROJECT, "续写第26章：林澈持青霜剑破局", 26, {
      includeVector: false,
      includeGraph: false,
    })
    expect(secondPack.task).toBe("续写第26章：林澈持青霜剑破局")
    expect(fsState.totalReads).toBeLessThan(Math.floor(firstTotalReads * 0.75))
    // 命中时序缓存与漂移采样缓存后，早期快照（第 1 章）读盘次数显著下降（至少少 2 次全书扫描）
    const secondSnap001Reads = fsState.readCounts.get(`${PROJECT}/.novel/snapshots/001.snapshot.json`) ?? 0
    expect(secondSnap001Reads).toBeLessThan(firstSnap001Reads)
    expect(fsState.readCounts.get(`${PROJECT}/.niko-buddy/fts-index.json`) ?? 0).toBeLessThanOrEqual(2)
  })

  it("sampleTruthFoldDriftCached 在 mtime 未变时复用结果，mtime 变化后立即失效重采", async () => {
    const sampleFn = vi.fn(async () => ({ driftCount: 0, driftedFiles: [] }))
    const cache1 = createBuildReadCache()

    const r1 = await sampleTruthFoldDriftCached(PROJECT, sampleFn, { readCache: cache1 })
    expect(r1).toEqual({ driftCount: 0, driftedFiles: [] })
    expect(sampleFn).toHaveBeenCalledTimes(1)

    // mtime 未变 → 命中缓存，0 次重跑 9× fold
    const cache2 = createBuildReadCache()
    const r2 = await sampleTruthFoldDriftCached(PROJECT, sampleFn, { readCache: cache2 })
    expect(r2).toEqual({ driftCount: 0, driftedFiles: [] })
    expect(sampleFn).toHaveBeenCalledTimes(1)

    // 任意 .novel/*.json 的 mtime 变更 → 指纹失效并重新采样
    const existing = fsState.files.get(`${PROJECT}/.novel/foreshadowing.json`)!
    fsState.files.set(`${PROJECT}/.novel/foreshadowing.json`, {
      content: existing.content,
      mtimeMs: existing.mtimeMs + 1000,
    })
    sampleFn.mockResolvedValueOnce({ driftCount: 1, driftedFiles: ["foreshadowing.json"] })

    const cache3 = createBuildReadCache()
    const r3 = await sampleTruthFoldDriftCached(PROJECT, sampleFn, { readCache: cache3 })
    expect(r3).toEqual({ driftCount: 1, driftedFiles: ["foreshadowing.json"] })
    expect(sampleFn).toHaveBeenCalledTimes(2)
  })
})
