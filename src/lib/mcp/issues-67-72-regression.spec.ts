// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * Issues #69 / #70 / #72 综合回归测试：
 * - #69：snapshot.stage_candidate assetHints 提示 + planning.upsert_emotional_arc /
 *   planning.upsert_resource_ledger MCP 写入 + preserveManualEmotionalArcOverlay 叠加层保护
 * - #70：projection.retry_failed 定向失败投影重试（dryRun / 单章 / 按投影过滤 / 跳过与降级）
 * - #72：syncWikiIndex 自动增量维护（幂等 + 保留人工区）+ entity.merge_aliases 无损归档与双链重写
 *
 * 注：Issue #67 回归测试在 `deterministic-continuity-extended-detectors.spec.ts`，
 * Issue #68 与 #71 Rust 测试在 `state_bridge_tests.rs` / `formal_commit_tests.rs` /
 * `antigravity_config_tests.rs`，#71 UI 测试在 `external-control-section.spec.tsx`。
 */

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { FileNode } from "@/types/wiki"
import type { ChapterSnapshot } from "@/lib/novel/chapter/chapter-ingest"
import {
  emptyLedger,
  type ProjectionStatusEntry,
  type ProjectionStatusLedger,
} from "@/lib/novel/projection-status-ledger"
import type { EmotionalArcStore } from "@/lib/novel/planning/emotional-arcs"

const virtualFiles = new Map<string, string>()

function norm(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/$/, "")
}

function buildTreeForDir(dirPath: string): FileNode[] {
  const prefix = `${norm(dirPath)}/`
  const directChildren = new Map<string, FileNode>()
  for (const filePath of virtualFiles.keys()) {
    if (!filePath.startsWith(prefix)) continue
    const rel = filePath.slice(prefix.length)
    const slashIdx = rel.indexOf("/")
    if (slashIdx === -1) {
      directChildren.set(rel, {
        name: rel,
        path: filePath,
        is_dir: false,
      })
    } else {
      const subName = rel.slice(0, slashIdx)
      const subPath = `${norm(dirPath)}/${subName}`
      if (!directChildren.has(subName)) {
        directChildren.set(subName, {
          name: subName,
          path: subPath,
          is_dir: true,
          children: buildTreeForDir(subPath),
        })
      }
    }
  }
  return Array.from(directChildren.values()).sort((a, b) => a.name.localeCompare(b.name))
}

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    createDirectory: vi.fn(async () => {}),
    fileExists: vi.fn(async (path: string) => virtualFiles.has(norm(path))),
    readFile: vi.fn(async (path: string) => {
      const key = norm(path)
      const value = virtualFiles.get(key)
      if (value === undefined) {
        throw new Error(`ENOENT: no such file: ${key}`)
      }
      return value
    }),
    writeFile: vi.fn(async (path: string, contents: string) => {
      virtualFiles.set(norm(path), contents)
    }),
    writeFileAtomic: vi.fn(async (path: string, contents: string) => {
      virtualFiles.set(norm(path), contents)
    }),
    deleteFile: vi.fn(async (path: string) => {
      virtualFiles.delete(norm(path))
    }),
    archiveAndRemoveEntityPage: vi.fn(async (sourcePath: string, archivePath: string) => {
      const srcKey = norm(sourcePath)
      const content = virtualFiles.get(srcKey)
      if (content !== undefined) {
        virtualFiles.set(norm(archivePath), content)
        virtualFiles.delete(srcKey)
      }
    }),
    listDirectory: vi.fn(async (path: string) => buildTreeForDir(path)),
  }
})

import { runSnapshotStageCandidate } from "./snapshot-staging-tool"
import {
  handleUpsertEmotionalArc,
  handleUpsertResourceLedger,
} from "@/lib/novel/control-plane/main-control-steward-planning-ledgers"
import {
  preserveManualEmotionalArcOverlay,
  preserveManualResourceLedgerOverlay,
} from "@/lib/novel/chapter/chapter-ingest-fold-registry"
import { loadEmotionalArcs } from "@/lib/novel/planning/emotional-arcs"
import { loadResourceLedger } from "@/lib/novel/memory/resource-ledger"
import { retryFailedProjections } from "@/lib/novel/chapter/projection-retry"
import { syncWikiIndex } from "@/lib/novel/canon/wiki-index-sync"
import { mergeEntityAliases } from "@/lib/novel/canon/entity-alias-merge"
import {
  loadEntityAliases,
  mergeProjectAliasesIntoSnapshot,
} from "@/lib/novel/canon/entity-alias-store"

const PROJECT = "/mock/project"

beforeEach(() => {
  virtualFiles.clear()
})

describe("Issue #69: 快照长篇资产提示、情感弧线/资源台账 MCP 写入与叠加层保护", () => {
  it("snapshot.stage_candidate 缺失三类长篇字段时返回非阻断 assetHints，补齐后消除提示", async () => {
    const minimal = await runSnapshotStageCandidate(PROJECT, {
      chapterNumber: 12,
      snapshot: {
        summary: "周守业探查断龙崖。",
        povCharacter: "周守业",
        characters: ["周守业"],
      },
    })
    expect(minimal.staged).toBe(true)
    expect(minimal.formalMemoryMutated).toBe(false)
    expect(Array.isArray(minimal.assetHints)).toBe(true)
    expect((minimal.assetHints as string[]).length).toBe(3)
    expect((minimal.assetHints as string[]).join("\n")).toContain("arcChange")
    expect((minimal.assetHints as string[]).join("\n")).toContain("itemDetails")
    expect((minimal.assetHints as string[]).join("\n")).toContain("knowledgeChanges")

    const complete = await runSnapshotStageCandidate(PROJECT, {
      chapterNumber: 13,
      snapshot: {
        summary: "周守业获玄铁令并察觉内鬼线索。",
        povCharacter: "周守业",
        characters: ["周守业"],
        characterDetails: {
          周守业: { arcChange: "从隐忍试探转为果断反制" },
        },
        itemDetails: {
          玄铁令: { holder: "周守业", status: "随身携带" },
        },
        knowledgeChanges: [
          { character: "周守业", fact: "账房主管私吞灵石", action: "learns" },
        ],
      },
    })
    expect(complete.staged).toBe(true)
    expect(complete.assetHints).toBeUndefined()
  })

  it("handleUpsertEmotionalArc 写入 source=mcp 且在快照重放时被 preserveManualEmotionalArcOverlay 保留", async () => {
    const rawOut = await handleUpsertEmotionalArc(PROJECT, {
      beats: [
        {
          character: "周守业",
          chapterNumber: 5,
          emotion: "警觉克制",
          intensity: 0.72,
          trigger: "察觉账目异常",
          notes: "人工/MCP 补录",
        },
        {
          character: "林清晏",
          chapterNumber: 6,
          emotion: "暗生疑虑",
          intensity: 0.65,
        },
      ],
    })
    expect(rawOut).toContain("upsert_emotional_arc")

    const liveStore = await loadEmotionalArcs(PROJECT)
    expect(liveStore.beats).toHaveLength(2)
    expect(liveStore.beats.every((b) => b.source === "mcp")).toBe(true)

    const replayed: EmotionalArcStore = {
      beats: [
        {
          character: "周守业",
          chapterNumber: 5,
          emotion: "平静",
          intensity: 0,
          trigger: "",
          notes: "",
          source: "snapshot",
        },
        {
          character: "赵九",
          chapterNumber: 7,
          emotion: "恼羞成怒",
          intensity: 0.5,
          trigger: "计划败露",
          notes: "",
          source: "snapshot",
        },
      ],
      lastUpdated: "2026-12-28T00:00:00Z",
    }

    const merged = preserveManualEmotionalArcOverlay(liveStore, replayed)
    const zhouCh5 = merged.beats.find((b) => b.character === "周守业" && b.chapterNumber === 5)
    const linCh6 = merged.beats.find((b) => b.character === "林清晏" && b.chapterNumber === 6)
    const zhaoCh7 = merged.beats.find((b) => b.character === "赵九" && b.chapterNumber === 7)
    expect(zhouCh5?.emotion).toBe("警觉克制")
    expect(zhouCh5?.intensity).toBe(0.72)
    expect(zhouCh5?.source).toBe("mcp")
    expect(linCh6?.emotion).toBe("暗生疑虑")
    expect(zhaoCh7?.emotion).toBe("恼羞成怒")
  })

  it("handleUpsertResourceLedger 写入 source=mcp 与流转记录并在快照重放时被叠加层保留", async () => {
    const out = await handleUpsertResourceLedger(PROJECT, {
      entries: [
        {
          item: "玄铁令",
          currentHolder: "周守业",
          acquiredChapter: 5,
          unit: "枚",
          currentBalance: 1,
          transfer: {
            fromChapter: 5,
            fromHolder: "赵九",
            toHolder: "周守业",
            kind: "transfer",
            delta: 1,
            evidence: "夜袭缴获",
          },
        },
      ],
    })
    expect(out).toContain("upsert_resource_ledger")

    const liveStore = await loadResourceLedger(PROJECT)
    expect(liveStore.entries).toHaveLength(1)
    expect(liveStore.entries[0]?.source).toBe("mcp")
    expect(liveStore.entries[0]?.transferHistory).toHaveLength(1)

    const merged = preserveManualResourceLedgerOverlay(liveStore, {
      entries: [],
      lastUpdated: "2026-12-28T00:00:00Z",
    })
    expect(merged.entries).toHaveLength(1)
    expect(merged.entries[0]?.item).toBe("玄铁令")
    expect(merged.entries[0]?.currentHolder).toBe("周守业")
  })
})

describe("Issue #70: projection.retry_failed 定向失败投影重试", () => {
  function makeLedger(): ProjectionStatusLedger {
    return {
      ...emptyLedger(),
      chapters: {
        "12": {
          character: {
            projection: "character",
            category: "fold_rebuildable",
            status: "failed",
            last_error: "disk busy",
            updated_at: "2026-12-28T00:00:00Z",
          },
          graph_entity_pages: {
            projection: "graph_entity_pages",
            category: "mutates_existing_non_rebuildable",
            status: "failed",
            last_error: "wiki lock",
            updated_at: "2026-12-28T00:00:00Z",
          },
          community_summary: {
            projection: "community_summary",
            category: "mutates_existing_non_rebuildable",
            status: "failed",
            last_error: "model missing",
            updated_at: "2026-12-28T00:00:00Z",
          },
          vector: {
            projection: "vector",
            category: "single_snapshot_idempotent",
            status: "failed",
            last_error: "offline",
            updated_at: "2026-12-28T00:00:00Z",
          },
        },
        "13": {
          sync_snapshot_to_memory: {
            projection: "sync_snapshot_to_memory",
            category: "fold_rebuildable",
            status: "failed",
            last_error: "transient",
            updated_at: "2026-12-28T00:00:00Z",
          },
        },
      },
      auditTrail: [],
    }
  }

  function makeSnapshot(chapterNumber: number): ChapterSnapshot {
    return {
      chapterId: `ch-${chapterNumber}`,
      chapterNumber,
      chapterTitle: `第${chapterNumber}章`,
      summary: `第 ${chapterNumber} 章摘要`,
      characters: ["周守业"],
      locations: ["断龙崖"],
      organizations: [],
      items: [],
      events: ["发现暗道"],
      characterStateChanges: [],
      relationshipChanges: [],
      knowledgeChanges: [],
      newCanonFacts: [],
      foreshadowingChanges: [],
      timelineEvents: [],
      conflicts: [],
      endingHook: "",
      graphNodes: [],
      graphEdges: [],
    }
  }

  it("dryRun 仅返回命中清单，不触发任何重放也不改写账本", async () => {
    const ledger = makeLedger()
    const mergeSpy = vi.fn()
    const rebuildSpy = vi.fn()

    const res = await retryFailedProjections(
      PROJECT,
      { dryRun: true, chapterNumber: 12 },
      {
        loadLedger: async () => ledger,
        mergeLedgerDelta: mergeSpy,
        rebuildRegistry: rebuildSpy,
      },
    )

    expect(res.ok).toBe(true)
    expect(res.dryRun).toBe(true)
    expect(res.beforeFailedCount).toBe(5)
    expect(res.afterFailedCount).toBe(5)
    expect(res.matchedCount).toBe(4)
    expect(res.retriedCount).toBe(0)
    expect(mergeSpy).not.toHaveBeenCalled()
    expect(rebuildSpy).not.toHaveBeenCalled()
  })

  it("按章与投影类型精准重试：成功项转 committed，未启用的 vector 返回 skipped，缺快照安全跳过", async () => {
    let currentLedger = makeLedger()
    const mergeLedgerDelta = vi.fn(
      async (
        _pp: string,
        delta: Pick<ProjectionStatusLedger, "chapters" | "auditTrail">,
      ): Promise<Set<ProjectionStatusEntry>> => {
        const applied = new Set<ProjectionStatusEntry>()
        const next: ProjectionStatusLedger = {
          ...currentLedger,
          chapters: { ...currentLedger.chapters },
          auditTrail: [...(currentLedger.auditTrail ?? []), ...(delta.auditTrail ?? [])],
        }
        for (const [ch, cells] of Object.entries(delta.chapters ?? {})) {
          next.chapters[ch] = { ...(next.chapters[ch] ?? {}), ...cells }
          for (const entry of Object.values(cells)) applied.add(entry)
        }
        currentLedger = next
        return applied
      },
    )

    const res = await retryFailedProjections(
      PROJECT,
      {
        now: "2026-12-28T10:00:00Z",
        embeddingConfig: {
          enabled: false,
          endpoint: "",
          apiKey: "",
          model: "",
        },
        rebuildCommunitySummary: async () => ({ ok: true, rebuilt: true }),
      },
      {
        loadLedger: async () => currentLedger,
        mergeLedgerDelta,
        rebuildRegistry: vi.fn(async () => ({
          rebuilt: ["character"],
          snapshots: [makeSnapshot(12)],
        })),
        loadChapterSnapshot: vi.fn(async (_pp: string, ch: number) =>
          ch === 12 ? makeSnapshot(12) : null,
        ),
        writeWiki: vi.fn(async () => []),
      },
    )

    expect(res.ok).toBe(true)
    expect(res.beforeFailedCount).toBe(5)
    // ch12 的 character / graph_entity_pages / community_summary 已自愈，
    // 剩余 ch12:vector（skipped）与 ch13:sync_snapshot_to_memory（缺快照 skipped）仍为 failed
    expect(res.healed.map((i) => `${i.chapterNumber}:${i.projection}`).sort()).toEqual([
      "12:character",
      "12:community_summary",
      "12:graph_entity_pages",
    ])
    expect(res.skipped.map((i) => `${i.chapterNumber}:${i.projection}`).sort()).toEqual([
      "12:vector",
      "13:sync_snapshot_to_memory",
    ])
    expect(res.stillFailed).toHaveLength(0)
    expect(res.afterFailedCount).toBe(2)
    expect(currentLedger.chapters["12"]?.character?.status).toBe("committed")
    expect(currentLedger.chapters["12"]?.community_summary?.status).toBe("committed")
    expect(currentLedger.auditTrail?.some((a) => a.status === "rebuild")).toBe(true)
  })
})

describe("Issue #72: wiki/index.md 自动维护与 entity.merge_aliases 无损合并", () => {
  it("syncWikiIndex 幂等刷新标准目录并完整保留手写说明与自定义章节", async () => {
    virtualFiles.set(
      norm(`${PROJECT}/wiki/index.md`),
      [
        "# 项目知识库索引",
        "",
        "## 人物",
        "",
        "> 人工维护注记：优先盯紧周家三兄弟。",
        "",
        "## 创作随笔（人工）",
        "",
        "这是一段不应被覆盖的手写分区。",
        "",
      ].join("\n"),
    )
    virtualFiles.set(norm(`${PROJECT}/wiki/entities/characters/周守业.md`), "# 周守业\n")
    virtualFiles.set(norm(`${PROJECT}/wiki/entities/locations/断龙崖.md`), "# 断龙崖\n")
    virtualFiles.set(norm(`${PROJECT}/wiki/chapters/ch-001.md`), "# 第一章\n")
    virtualFiles.set(norm(`${PROJECT}/wiki/outlines/master-outline.md`), "# 总纲\n")

    const first = await syncWikiIndex(PROJECT)
    expect(first.updated).toBe(true)
    expect(first.counts.characters).toBe(1)
    expect(first.counts.settings).toBe(1)
    expect(first.counts.chapters).toBe(1)
    expect(first.counts.outlines).toBe(1)

    const content = virtualFiles.get(norm(`${PROJECT}/wiki/index.md`)) ?? ""
    expect(content).toContain("- [[周守业]]")
    expect(content).toContain("- [[断龙崖]]")
    expect(content).toContain("- [[ch-001]]")
    expect(content).toContain("- [[master-outline]]")
    expect(content).toContain("> 人工维护注记：优先盯紧周家三兄弟。")
    expect(content).toContain("## 创作随笔（人工）")
    expect(content).toContain("这是一段不应被覆盖的手写分区。")

    const second = await syncWikiIndex(PROJECT)
    expect(second.updated).toBe(false)
  })

  it("mergeEntityAliases 登记别称表、无损归档旧页、合并正文与关系并重写他页双链", async () => {
    const canonicalPath = norm(`${PROJECT}/wiki/entities/characters/周守业.md`)
    const aliasPath = norm(`${PROJECT}/wiki/entities/characters/周师弟.md`)
    const siblingPath = norm(`${PROJECT}/wiki/entities/characters/林清晏.md`)

    virtualFiles.set(
      canonicalPath,
      [
        "---",
        "type: entity",
        "entity_subtype: character",
        'title: "周守业"',
        "aliases: []",
        'tags: ["character"]',
        'related: ["林清晏"]',
        "created: 2026-12-20",
        "updated: 2026-12-20",
        "---",
        "",
        "# 周守业",
        "",
        "## 人物关系",
        "- [[林清晏]] — 同门",
        "",
      ].join("\n"),
    )
    virtualFiles.set(
      aliasPath,
      [
        "---",
        "type: entity",
        "entity_subtype: character",
        'title: "周师弟"',
        "aliases: []",
        'tags: ["character", "外门"]',
        'related: ["赵九"]',
        "created: 2026-12-21",
        "updated: 2026-12-21",
        "---",
        "",
        "# 周师弟",
        "",
        "外门弟子口中的称谓，曾在第 3 章于药庐露面。",
        "",
      ].join("\n"),
    )
    virtualFiles.set(
      siblingPath,
      [
        "---",
        "type: entity",
        "entity_subtype: character",
        'title: "林清晏"',
        "---",
        "",
        "# 林清晏",
        "",
        "- [[周师弟]] — 暗中照拂",
        "- 与 [[周师弟|那位师弟]] 约定亥时相见。",
        "",
      ].join("\n"),
    )

    const res = await mergeEntityAliases(PROJECT, {
      canonicalName: "周守业",
      aliasNames: ["周师弟"],
      entityType: "character",
    })

    expect(res.ok).toBe(true)
    expect(res.registeredAliases).toEqual(["周师弟"])
    expect(res.mergedAliasPages).toHaveLength(1)
    expect(res.archivedPaths).toHaveLength(1)
    expect(res.archivedPaths[0]).toContain("/.novel/archived-entity-aliases/")
    expect(res.rewrittenBacklinks).toBe(2)
    expect(res.indexUpdated).toBe(true)

    // 原别名页已从活跃目录移出，但完整归档保留
    expect(virtualFiles.has(aliasPath)).toBe(false)
    expect(virtualFiles.get(norm(res.archivedPaths[0]!))).toContain("药庐露面")

    // 规范页已吸收别称、标签、关系与完整归档正文（#127 改用 js-yaml 多行序列化保留全部列表项）
    const mergedCanonical = virtualFiles.get(canonicalPath) ?? ""
    expect(mergedCanonical).toMatch(/aliases:[\s\S]*周师弟/)
    expect(mergedCanonical).toMatch(/related:[\s\S]*赵九/)
    expect(mergedCanonical).toContain("## 合并别称档案（来源：周师弟）")
    expect(mergedCanonical).toContain("药庐露面")

    // 他页双链已全部改写为规范名
    const updatedSibling = virtualFiles.get(siblingPath) ?? ""
    expect(updatedSibling).toContain("[[周守业]]")
    expect(updatedSibling).toContain("[[周守业|那位师弟]]")
    expect(updatedSibling).not.toContain("[[周师弟")

    // 持久化别称表已写入并可自动合入未来章节快照
    const aliasStore = await loadEntityAliases(PROJECT)
    expect(aliasStore.aliases["周守业"]).toEqual(["周师弟"])
    const enriched = mergeProjectAliasesIntoSnapshot(
      {
        chapterId: "ch-28",
        chapterNumber: 28,
        chapterTitle: "第28章",
        summary: "摘要",
        characters: ["周师弟"],
        locations: [],
        organizations: [],
        items: [],
        events: [],
        characterStateChanges: [],
        relationshipChanges: [],
        knowledgeChanges: [],
        newCanonFacts: [],
        foreshadowingChanges: [],
        timelineEvents: [],
        conflicts: [],
        endingHook: "",
        graphNodes: [],
        graphEdges: [],
      },
      aliasStore,
    )
    expect(enriched.characterAliases?.["周守业"]).toContain("周师弟")

    // wiki/index.md 已刷新且不含被合并的旧别称
    const indexMd = virtualFiles.get(norm(`${PROJECT}/wiki/index.md`)) ?? ""
    expect(indexMd).toContain("- [[周守业]]")
    expect(indexMd).toContain("- [[林清晏]]")
    expect(indexMd).not.toContain("- [[周师弟]]")
  })
})
