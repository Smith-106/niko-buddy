// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * Issues #73 / #74 / #75 / #76 实机验收回流综合回归测试：
 * - #73：entity.merge_aliases 走受治理的 archiveAndRemoveEntityPage（不走 generic deleteFile）
 * - #74：projection.retry_failed 治愈 sync_snapshot_to_memory 并在子投影失败时返回 reason/targetEntity/subProjectionErrors
 * - #75：era_anachronism_hit 对传统古汉语成语（连本带利、声震云霄等）免误报，单字模糊命中降级为 warn，真穿越词仍 P0 阻断
 * - #76：snapshot_stage_candidate 传入结构化对象数组 knowledgeChanges 后完整折叠到 cognition-state.json（并向后兼容字符串数组）
 */

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { FileNode } from "@/types/wiki"
import type { ChapterSnapshot } from "@/lib/novel/chapter/chapter-ingest"
import {
  emptyLedger,
  PROJECTION_REGISTRY,
  recordProjectionStatus,
  type ProjectionStatusLedger,
} from "@/lib/novel/projection-status-ledger"

const virtualFiles = new Map<string, string>()
const archiveCalls: Array<{ sourcePath: string; archivePath: string; reason: string }> = []
const deleteCalls: string[] = []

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
      directChildren.set(rel, { name: rel, path: filePath, is_dir: false })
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
      if (value === undefined) throw new Error(`ENOENT: no such file: ${key}`)
      return value
    }),
    writeFile: vi.fn(async (path: string, contents: string) => {
      virtualFiles.set(norm(path), contents)
    }),
    writeFileAtomic: vi.fn(async (path: string, contents: string) => {
      virtualFiles.set(norm(path), contents)
    }),
    deleteFile: vi.fn(async (path: string) => {
      deleteCalls.push(norm(path))
      throw new Error("GATE_DENIED:denied:target is a protected truth surface; not bypassable")
    }),
    archiveAndRemoveEntityPage: vi.fn(async (sourcePath: string, archivePath: string, reason: string) => {
      const srcKey = norm(sourcePath)
      const arcKey = norm(archivePath)
      archiveCalls.push({ sourcePath: srcKey, archivePath: arcKey, reason })
      const content = virtualFiles.get(srcKey)
      if (content !== undefined) {
        virtualFiles.set(arcKey, content)
        virtualFiles.delete(srcKey)
      }
    }),
    listDirectory: vi.fn(async (path: string) => buildTreeForDir(path)),
  }
})

import { mergeEntityAliases } from "@/lib/novel/canon/entity-alias-merge"
import { retryFailedProjections } from "@/lib/novel/chapter/projection-retry"
import {
  normalizeChapterSnapshot,
  normalizeKnowledgeChanges,
} from "@/lib/novel/chapter/chapter-snapshot-normalize"
import {
  cognitionToContextText,
  emptyCognitionState,
  mergeCognitionFromSnapshot,
} from "@/lib/novel/character/character-cognition"
import {
  evaluateBookRulesMechanicalPreflight,
  validateAgainstBookRules,
  type BookRules,
} from "@/lib/novel/planning/book-rules"
import { runSnapshotStageCandidate } from "./snapshot-staging-tool"

const PROJECT = "/mock/project"

beforeEach(() => {
  virtualFiles.clear()
  archiveCalls.length = 0
  deleteCalls.length = 0
})

describe("Issue #73: entity.merge_aliases 走受治理实体页归档通道（不触发通用 deleteFile 硬拒绝）", () => {
  it("合并分裂角色页（吕掌柜 → 吕老掌柜）时调用 archiveAndRemoveEntityPage 并刷新 index.md", async () => {
    const canonPath = norm(`${PROJECT}/wiki/entities/characters/吕老掌柜.md`)
    const aliasPath = norm(`${PROJECT}/wiki/entities/characters/吕掌柜.md`)
    virtualFiles.set(
      canonPath,
      "---\ntype: entity\nentity_subtype: character\ntitle: \"吕老掌柜\"\naliases: []\ntags: [\"character\"]\nrelated: []\n---\n\n# 吕老掌柜\n\n老字号东家。\n",
    )
    virtualFiles.set(
      aliasPath,
      "---\ntype: entity\nentity_subtype: character\ntitle: \"吕掌柜\"\naliases: []\ntags: [\"character\"]\nrelated: []\n---\n\n# 吕掌柜\n\n第 12 章账房出场。\n",
    )

    const res = await mergeEntityAliases(PROJECT, {
      canonicalName: "吕老掌柜",
      aliasNames: ["吕掌柜"],
      entityType: "character",
    })

    expect(res.ok).toBe(true)
    expect(deleteCalls).toHaveLength(0)
    expect(archiveCalls).toHaveLength(1)
    expect(archiveCalls[0]!.sourcePath).toBe(aliasPath)
    expect(archiveCalls[0]!.archivePath).toContain("/.novel/archived-entity-aliases/")
    expect(archiveCalls[0]!.reason).toBe("entity_alias_merge")
    expect(virtualFiles.has(aliasPath)).toBe(false)
    expect(virtualFiles.get(archiveCalls[0]!.archivePath)).toContain("第 12 章账房出场")
    expect(virtualFiles.get(canonPath)).toContain("## 合并别称档案（来源：吕掌柜）")
    const indexMd = virtualFiles.get(norm(`${PROJECT}/wiki/index.md`)) ?? ""
    expect(indexMd).toContain("[[吕老掌柜]]")
    expect(indexMd).not.toContain("[[吕掌柜]]")
  })
})

describe("Issue #74: projection.retry_failed 返回子投影失败原因与 targetEntity 诊断信息", () => {
  it("sync_snapshot_to_memory 子投影失败时在 stillFailed 中透传 reason、targetEntity 与 subProjectionErrors", async () => {
    let ledger: ProjectionStatusLedger = recordProjectionStatus(
      emptyLedger(),
      28,
      "sync_snapshot_to_memory",
      "failed",
      "Snapshot memory projections did not all complete.",
    )
    const snap: ChapterSnapshot = {
      chapterId: "ch-28",
      chapterNumber: 28,
      summary: "第 28 章摘要",
      characters: ["周守业"],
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
    }

    const res = await retryFailedProjections(
      PROJECT,
      { chapterNumber: 28, projection: "sync_snapshot_to_memory" },
      {
        loadLedger: async () => ledger,
        mergeLedgerDelta: async (_pp, delta) => {
          ledger = {
            ...ledger,
            chapters: { ...ledger.chapters, ...(delta.chapters ?? {}) },
          }
          return new Set()
        },
        loadChapterSnapshot: async () => snap,
        syncMemory: async () => ({
          writtenEntityPaths: [],
          memoryPagePaths: [],
          memorySyncedAt: "2026-12-28T00:00:00.000Z",
          driftSuspected: [],
          failedProjections: ["graph_entity_pages"],
          failedProjectionDetails: [
            {
              projection: "graph_entity_pages",
              reason: "[cleanup_superseded] EBUSY: file locked",
              targetEntity: `${PROJECT}/wiki/entities/characters/旧角色.md`,
            },
          ],
        }),
      },
    )

    expect(res.ok).toBe(false)
    expect(res.stillFailed).toHaveLength(1)
    expect(res.stillFailed[0]!.reason).toBe("[cleanup_superseded] EBUSY: file locked")
    expect(res.stillFailed[0]!.targetEntity).toBe(`${PROJECT}/wiki/entities/characters/旧角色.md`)
    expect(res.stillFailed[0]!.subProjectionErrors).toEqual([
      {
        projection: "graph_entity_pages",
        reason: "[cleanup_superseded] EBUSY: file locked",
        targetEntity: `${PROJECT}/wiki/entities/characters/旧角色.md`,
      },
    ])
    expect(res.stillFailed[0]!.error).toContain("旧角色.md")
  })
})

describe("Issue #75: era_anachronism_hit 传统古汉语成语豁免与单字模糊降级", () => {
  const baseRules: BookRules = {
    version: "7.0",
    prohibitions: [],
    allowedDeviations: [],
    eraConstraints: {
      enabled: true,
      period: "纯中式青铜民俗与古制商律",
      severity: "error",
      anachronismTerms: ["连本带利", "声震云霄", "智能手机", "KPI", "电"],
    },
  }

  it("普通古汉语成语「连本带利」「声震云霄」不触发 P0 era_anachronism_hit", () => {
    const ch60 =
      "“多吃两口攒力气，天亮找那群畜生连本带利讨回来！”\n" +
      "两山三千九百余名手艺人瞬间沸腾欢呼，声震云霄！\n" +
      "电光火石间，山谷闪电划破夜空。"
    const res = validateAgainstBookRules(baseRules, ch60)
    expect(res.verdict).toBe("comply")
    expect(res.findings).toEqual([])
  })

  it("真实穿越词（智能手机、KPI）仍触发 P0 error，单字模糊词（电）在非成语语境降级为 warn", () => {
    const modern = "他掏出智能手机核对季度KPI。"
    const modernRes = evaluateBookRulesMechanicalPreflight(baseRules, modern)
    expect(modernRes.validation.verdict).toBe("violate")
    expect(modernRes.validation.findings.map((f) => [f.term, f.severity])).toEqual([
      ["智能手机", "error"],
      ["KPI", "error"],
    ])

    const singleChar = "墙上拉着一排电线杆。"
    const singleRes = validateAgainstBookRules(baseRules, singleChar)
    expect(singleRes.verdict).toBe("comply")
    expect(singleRes.findings).toHaveLength(1)
    expect(singleRes.findings[0]!.term).toBe("电")
    expect(singleRes.findings[0]!.severity).toBe("warn")
  })

  it("若作者在 prohibitions 中显式禁写某成语，prohibitions 仍按明文约束生效", () => {
    const explicitBan: BookRules = {
      version: "1.0",
      prohibitions: ["声震云霄"],
      allowedDeviations: [],
    }
    const res = validateAgainstBookRules(explicitBan, "众人齐呼，声震云霄。")
    expect(res.verdict).toBe("violate")
    expect(res.findings[0]!.code).toBe("prohibition_hit")
  })
})

describe("Issue #76: knowledgeChanges 结构化对象数组端到端折叠至 cognition-state.json", () => {
  it("normalizeKnowledgeChanges 同时支持对象数组（learns/forgets/misbelieves）与旧版字符串数组", () => {
    const normalized = normalizeKnowledgeChanges([
      {
        character: "周守业",
        learns: ["司契院旧账藏在铜匣夹层"],
        forgets: ["外坊暗语旧口诀"],
        misbelieves: ["吕掌柜已经逃出山门"],
        readerKnows: ["铜匣夹层另有第二把钥匙"],
      },
      "林清晏得知后山暗道已塌",
    ])
    expect(normalized).toEqual([
      "周守业知道司契院旧账藏在铜匣夹层",
      "周守业不知道外坊暗语旧口诀",
      "周守业误以为吕掌柜已经逃出山门",
      "读者知道铜匣夹层另有第二把钥匙",
      "林清晏得知后山暗道已塌",
    ])
  })

  it("snapshot_stage_candidate → normalizeChapterSnapshot → PROJECTION_REGISTRY.cognition → cognition-state 完整增量", async () => {
    const staged = await runSnapshotStageCandidate(PROJECT, {
      chapterNumber: 58,
      snapshot: {
        summary: "第 58 章：周守业查出暗账线索，同时误判吕掌柜行踪。",
        povCharacter: "周守业",
        characterDetails: { 周守业: { arcChange: "从克制试探转向正面反击" } },
        itemDetails: { 青铜契匣: { holder: "周守业" } },
        knowledgeChanges: [
          {
            character: "周守业",
            learns: ["司契院暗账藏在夹层"],
            forgets: ["旧库门禁暗语"],
            misbelieves: ["吕掌柜已连夜出逃"],
          },
        ],
      },
    })
    expect(staged.staged).toBe(true)
    expect(staged.assetHints).toBeUndefined()

    const rawEnvelope = JSON.parse(virtualFiles.get(norm(String(staged.path))) ?? "{}") as {
      snapshot: Record<string, unknown>
    }
    const normalized = normalizeChapterSnapshot(rawEnvelope.snapshot, { chapterNumber: 58 })
    expect(normalized).not.toBeNull()
    expect(normalized!.knowledgeChanges).toEqual([
      "周守业知道司契院暗账藏在夹层",
      "周守业不知道旧库门禁暗语",
      "周守业误以为吕掌柜已连夜出逃",
    ])
    expect(PROJECTION_REGISTRY.cognition?.shouldApply?.(normalized!)).toBe(true)

    const folded = mergeCognitionFromSnapshot(emptyCognitionState(), normalized!)
    expect(folded.lastUpdatedChapter).toBe(58)
    expect(folded.characters).toHaveLength(1)
    expect(folded.characters[0]).toEqual({
      character: "周守业",
      knows: ["司契院暗账藏在夹层"],
      doesNotKnow: ["旧库门禁暗语"],
      misbelieves: ["吕掌柜已连夜出逃"],
    })
    const ctxText = cognitionToContextText(folded)
    expect(ctxText).toContain("周守业知道：司契院暗账藏在夹层")
    expect(ctxText).toContain("周守业不知道：旧库门禁暗语")
    expect(ctxText).toContain("周守业误以为：吕掌柜已连夜出逃")
  })
})
