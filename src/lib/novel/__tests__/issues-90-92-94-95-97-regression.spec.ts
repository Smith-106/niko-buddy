// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * Wave 1C 回归测试（Issues #90 TS / #92 / #94 / #95 / #97）。
 * 严格零 LLM、零真盘写入（仅内存虚拟文件 / mock deps），覆盖全部 5 项修复与边界保护。
 */

import { beforeEach, describe, expect, it, vi } from "vitest"
import { computeContextBudget } from "@/lib/context-budget"
import { buildContextUsage } from "@/lib/context-usage"

const memFs = vi.hoisted(() => new Map<string, string>())
const dirEntries = vi.hoisted(() => new Map<string, Array<{ name: string; path: string; is_dir: boolean; children?: unknown[] }>>())
const invokeMock = vi.hoisted(() => vi.fn())
const isTauriMock = vi.hoisted(() => vi.fn(() => false))
const searchWikiMock = vi.hoisted(() => vi.fn(async () => [] as Array<{ path: string; title: string; snippet: string; score: number; titleMatch: boolean }>))

vi.mock("@/lib/tauri-ipc-contracts.generated", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri-ipc-contracts.generated")>()
  return {
    ...actual,
    invokeTyped: invokeMock,
  }
})

vi.mock("@/lib/platform", () => ({
  isTauri: isTauriMock,
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: vi.fn(async (path: string) => {
      const key = path.replace(/\\/g, "/")
      const hit = memFs.get(key)
      if (hit !== undefined) return hit
      throw Object.assign(new Error(`ENOENT: no such file ${key}`), { code: "ENOENT" })
    }),
    writeFileAtomic: vi.fn(async (path: string, content: string) => {
      memFs.set(path.replace(/\\/g, "/"), content)
    }),
    createDirectory: vi.fn(async () => undefined),
    fileExists: vi.fn(async (path: string) => {
      const key = path.replace(/\\/g, "/")
      return memFs.has(key) || dirEntries.has(key)
    }),
    pathIsDirectory: vi.fn(async (path: string) => {
      const key = path.replace(/\\/g, "/")
      return dirEntries.has(key)
    }),
    listDirectory: vi.fn(async (path: string) => {
      const key = path.replace(/\\/g, "/")
      return dirEntries.get(key) ?? []
    }),
  }
})

vi.mock("@/lib/search", async () => {
  const actual = await vi.importActual<typeof import("@/lib/search")>("@/lib/search")
  return {
    ...actual,
    searchWiki: searchWikiMock,
  }
})

import { resolveProjectKnowledgeDirName, toProjectKnowledgeDisplayPath } from "../canon/wiki-root-display"
import { syncWikiOverviewProgress } from "../canon/wiki-living-docs"
import { readOutlineContent } from "../context/context-engine-outline"
import { getDerivedStoreGapRepairHint, readAuraEvolutionText } from "../context/context-derived-stores"
import { formatSimulationCardPromptSection } from "../context/pre-chapter-simulation-card"
import {
  createWritingStylePreset,
  inspectWritingStyleCorruption,
  loadWritingStyleStore,
  normalizeStyleSampleForWrite,
  updateWritingStylePreset,
} from "../skills/writing-style-store"
import { runKnowledgeList, runKnowledgeRead, runKnowledgeSearch } from "@/lib/mcp/knowledge-web-tools"
import { runWorkflowSettleArc } from "@/lib/mcp/workflow-settle-arc-tool"
import { runWorkflowNext } from "@/lib/mcp/workflow-next-tool"
import { runPrepareWriteContext, createPrepareWriteCache } from "@/lib/mcp/context-inspection-prepare"
import { DEFAULT_NOVEL_CONFIG } from "@/lib/novel-config-defaults"
import { DEFAULT_REVISION_FEEDBACK_WINDOW_CONFIG } from "../review/revision-feedback"
import type { RerankConfig } from "@/types/app-config"
import { createWorldStudioTool } from "../control-plane/main-control-steward-world"
import { createResearchCreativeStudioTool } from "../control-plane/main-control-steward-creative"
import { createMaintenanceOpsStudioTool } from "../control-plane/main-control-steward-ops"
import { emptyPack } from "../context/context-engine-outline"

const TEST_DISABLED_RERANK: RerankConfig = {
  enabled: false,
  useMainLlm: false,
  provider: "openai",
  apiKey: "",
  model: "",
  ollamaUrl: "",
  customEndpoint: "",
  maxCandidates: 5,
}

const PROJECT = "/books/wave1c-demo"

describe("Wave 1C 回归：Issues #90 / #92 / #94 / #95 / #97", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    memFs.clear()
    dirEntries.clear()
    isTauriMock.mockReturnValue(false)
    searchWikiMock.mockResolvedValue([])
  })

  // ── Issue #90 (TS) ────────────────────────────────────────────────────────
  describe("Issue #90: raw dir probe 与双前缀 QM/ + wiki/ 统一", () => {
    it("Tauri 环境下优先以 { path, raw: true } 探测物理目录，准确识别纯 QM/ 项目", async () => {
      isTauriMock.mockReturnValue(true)
      invokeMock.mockImplementation(async (cmd: string, args: { path?: string; raw?: boolean }) => {
        if (cmd === "path_is_directory" && args.raw === true) {
          return args.path === `${PROJECT}/QM`
        }
        return true // 模拟旧无 raw 映射会将 wiki/ 透明映射到 QM/ 造成假阳
      })

      const dir = await resolveProjectKnowledgeDirName(PROJECT)
      expect(dir).toBe("QM")
      expect(invokeMock).toHaveBeenCalledWith("path_is_directory", { path: `${PROJECT}/QM`, raw: true })
      expect(invokeMock).toHaveBeenCalledWith("path_is_directory", { path: `${PROJECT}/wiki`, raw: true })
      expect(toProjectKnowledgeDisplayPath(PROJECT, "wiki/entities/lin.md", dir)).toBe("QM/entities/lin.md")
    })

    it("knowledge-web-tools 同时放行 QM/ 与 wiki/ 前缀并按物理目录归一展示路径", async () => {
      dirEntries.set(`${PROJECT}/QM`, [
        { name: "entities", path: `${PROJECT}/QM/entities`, is_dir: true, children: [
          { name: "lin.md", path: `${PROJECT}/QM/entities/lin.md`, is_dir: false },
        ] },
      ])
      memFs.set(`${PROJECT}/QM/entities/lin.md`, "# 林渊\n主角核心设定")
      memFs.set(`${PROJECT}/QM/index.md`, "# 知识库索引\n- 林渊")

      const listRes = await runKnowledgeList(PROJECT, { pathPrefix: "QM/entities" })
      expect(listRes.totalFiles).toBe(1)
      expect(listRes.items[0]?.relativePath).toBe("QM/entities/lin.md")
      expect(listRes.indexSummary).toContain("知识库索引")

      const readRes = await runKnowledgeRead(PROJECT, { relativePath: "QM/entities/lin.md" })
      expect(readRes.relativePath).toBe("QM/entities/lin.md")
      expect(readRes.content).toContain("林渊")

      // 逻辑 wiki/ 路径在纯 QM/ 项目中同样可读取且返回归一后的 QM/ 展示路径
      const readViaWiki = await runKnowledgeRead(PROJECT, { relativePath: "wiki/entities/lin.md" })
      expect(readViaWiki.relativePath).toBe("QM/entities/lin.md")
      expect(readViaWiki.content).toContain("林渊")

      searchWikiMock.mockResolvedValueOnce([
        { path: `${PROJECT}/wiki/entities/lin.md`, title: "林渊", snippet: "主角", score: 0.9, titleMatch: true },
      ])
      const searchRes = await runKnowledgeSearch(PROJECT, { query: "林渊", pathPrefix: "QM/entities", includeRelated: false })
      expect(searchRes.totalHits).toBe(1)
      expect(searchRes.hits[0]?.relativePath).toBe("QM/entities/lin.md")
    })

    it("world steward list_sources 在 QM/ 项目下动态列举 QM/entities 与 QM/outlines", async () => {
      dirEntries.set(`${PROJECT}/QM`, [])
      dirEntries.set(`${PROJECT}/sources`, [{ name: "ref.md", path: `${PROJECT}/sources/ref.md`, is_dir: false }])
      dirEntries.set(`${PROJECT}/QM/entities`, [{ name: "hero.md", path: `${PROJECT}/QM/entities/hero.md`, is_dir: false }])
      dirEntries.set(`${PROJECT}/QM/outlines`, [{ name: "v1.md", path: `${PROJECT}/QM/outlines/v1.md`, is_dir: false }])

      const worldTool = createWorldStudioTool(PROJECT, "high_autonomy")
      const out = JSON.parse(await worldTool.execute({ action: "list_sources" })) as {
        ok: boolean
        knowledgeDir: string
        directories: Record<string, string[]>
      }
      expect(out.ok).toBe(true)
      expect(out.knowledgeDir).toBe("QM")
      expect(out.directories["QM/entities"]).toEqual(["QM/entities/hero.md"])
      expect(out.directories["QM/outlines"]).toEqual(["QM/outlines/v1.md"])
    })
  })

  // ── Issue #92 ─────────────────────────────────────────────────────────────
  describe("Issue #92: QM/outlines 内容 SHA-256 去重与分级预算封顶", () => {
    it("重复内容的大纲文件按 SHA-256 去重并触发重复警告，且优先保留当前窗口并硬封顶总字数", async () => {
      const dupContent = "# 第一卷 滚动细纲\n第10章 核心高潮推进与反转设计。".repeat(30)
      const distantContent = "# 第三卷 远期设定（第90-120章）\n" + "远期伏笔与地理百科。".repeat(1500)
      const currentWinContent = "# 第20章细纲\n主角在黑风谷破阵。".repeat(15)

      searchWikiMock.mockResolvedValueOnce([
        { path: `${PROJECT}/QM/outlines/vol3-distant.md`, title: "vol3", snippet: "", score: 0.9, titleMatch: false },
        { path: `${PROJECT}/QM/outlines/dup-a.md`, title: "dup-a", snippet: "", score: 0.8, titleMatch: false },
        { path: `${PROJECT}/QM/outlines/dup-b.md`, title: "dup-b", snippet: "", score: 0.7, titleMatch: false },
        { path: `${PROJECT}/QM/outlines/ch20-current.md`, title: "ch20", snippet: "", score: 0.6, titleMatch: false },
      ])
      memFs.set(`${PROJECT}/QM/outlines/vol3-distant.md`, distantContent)
      memFs.set(`${PROJECT}/QM/outlines/dup-a.md`, dupContent)
      memFs.set(`${PROJECT}/QM/outlines/dup-b.md`, `${dupContent}   \r\n`)
      memFs.set(`${PROJECT}/QM/outlines/ch20-current.md`, currentWinContent)

      const duplicates: Array<{ keptPath: string; duplicatePath: string }> = []
      const rendered = await readOutlineContent(PROJECT, {
        chapterNumber: 20,
        maxTotalChars: 4_000,
        onDuplicate: (w) => duplicates.push({ keptPath: w.keptPath, duplicatePath: w.duplicatePath }),
      })

      expect(duplicates).toHaveLength(1)
      expect(duplicates[0]?.duplicatePath).toContain("dup-b.md")
      expect(rendered.length).toBeLessThanOrEqual(4_200)
      expect(rendered.indexOf("第20章细纲")).toBeLessThan(
        rendered.indexOf("远期设定") === -1 ? Number.POSITIVE_INFINITY : rendered.indexOf("远期设定"),
      )
    })
  })

  // ── Issue #94 ─────────────────────────────────────────────────────────────
  describe("Issue #94: writing-style-store [object Object] 防护与原始损坏巡检", () => {
    it("normalizeStyleSampleForWrite 接受字符串与 { text }，拒绝 [object Object]/空白/非法对象", () => {
      expect(normalizeStyleSampleForWrite("  干净短句。  ")).toBe("干净短句。")
      expect(normalizeStyleSampleForWrite({ text: "  对象文本。 " })).toBe("对象文本。")
      expect(() => normalizeStyleSampleForWrite("[object Object]")).toThrow(/INVALID_PARAMS/)
      expect(() => normalizeStyleSampleForWrite("   ")).toThrow(/INVALID_PARAMS/)
      expect(() => normalizeStyleSampleForWrite({ foo: "bar" })).toThrow(/INVALID_PARAMS/)
      expect(() => normalizeStyleSampleForWrite(42)).toThrow(/INVALID_PARAMS/)
    })

    it("create/update 拒绝 [object Object] 写入；sanitize 读时过滤污染；inspectWritingStyleCorruption 读原始 JSON 检出污染", async () => {
      await expect(
        createWritingStylePreset(PROJECT, {
          name: "坏样本预设",
          profile: { samples: ["[object Object]"] },
        }),
      ).rejects.toThrow(/INVALID_PARAMS/)

      const created = await createWritingStylePreset(PROJECT, {
        name: "正常预设",
        profile: { constitution: "克制凝练", samples: ["好句子一"] },
      })
      await expect(
        updateWritingStylePreset(PROJECT, created.id, {
          profile: { samples: [{ bad: 1 } as unknown as string] },
        }),
      ).rejects.toThrow(/INVALID_PARAMS/)

      // 模拟历史脏落盘
      memFs.set(
        `${PROJECT}/.niko-buddy/writing-style.json`,
        JSON.stringify({
          version: 1,
          enabledStyleId: "p-dirty",
          styles: [
            {
              id: "p-dirty",
              name: "历史脏预设",
              sourceBook: "旧书",
              createdAt: 1,
              updatedAt: 2,
              profile: {
                schemaVersion: 1,
                generatedAt: 1,
                sampledChapterIds: [],
                constitution: "冷峻",
                samples: ["[object Object]", "   ", { text: "obj" }, "有效样段"],
              },
            },
          ],
        }),
      )

      const report = await inspectWritingStyleCorruption(PROJECT)
      expect(report.exists).toBe(true)
      expect(report.corrupted).toBe(true)
      expect(report.corruptedSampleCount).toBe(3)
      expect(report.affectedPresets[0]).toMatchObject({
        presetId: "p-dirty",
        objectStringCount: 1,
        nonStringCount: 1,
        blankStringCount: 1,
      })

      const loaded = await loadWritingStyleStore(PROJECT)
      expect(loaded.styles[0]?.profile.samples).toEqual(["有效样段"])

      // creative.inspect_style_engine 与 ops.diagnostics 均暴露 styleCorruption
      const creativeTool = createResearchCreativeStudioTool(PROJECT, { autonomyMode: "high_autonomy" })
      const creativeOut = JSON.parse(await creativeTool.execute({ action: "inspect_style_engine" })) as {
        styleCorruption?: { corrupted: boolean; corruptedSampleCount: number }
      }
      expect(creativeOut.styleCorruption?.corrupted).toBe(true)
      expect(creativeOut.styleCorruption?.corruptedSampleCount).toBe(3)
    })
  })

  // ── Issue #95 ─────────────────────────────────────────────────────────────
  describe("Issue #95: overview.md 单调护栏与 workflow.next 滚动大纲尾端判定", () => {
    it("syncWikiOverviewProgress 永不将既有更高章节/字数倒退，且 workflow.settle_arc 历史弧结算取盘面最大章号", async () => {
      await syncWikiOverviewProgress(PROJECT, {
        finalChapterCount: 38,
        latestChapterNumber: 38,
        latestChapterTitle: "破晓之战",
        totalWords: 120_000,
        nowIso: "2026-12-28T00:00:00.000Z",
      })

      // 滞后/历史回写尝试写入第 28 章 -> 单调护栏保留第 38 章与 120,000 字
      await syncWikiOverviewProgress(PROJECT, {
        finalChapterCount: 28,
        latestChapterNumber: 28,
        totalWords: 80_000,
        lastMilestone: "补结算第 28 章弧末",
        nowIso: "2026-12-29T00:00:00.000Z",
      })
      const overviewText = memFs.get(`${PROJECT}/wiki/overview.md`) ?? ""
      expect(overviewText).toContain("正式定稿章节数：38 章")
      expect(overviewText).toContain("最新定稿章节：第 38 章《破晓之战》")
      expect(overviewText).toContain("120,000 字")

      // workflow.settle_arc 在盘面已有第 38 章时补结算第 28 章 -> overview 收到 latestChapterNumber=38
      const syncedInputs: Array<{ finalChapterCount: number; latestChapterNumber?: number }> = []
      await runWorkflowSettleArc(
        PROJECT,
        { chapterNumber: 28, arcReview: true, arcSummary: "第一弧回顾", createBackup: false },
        {
          listChapters: async () => [
            { name: "第28章-旧弧末.md", path: `${PROJECT}/chapters/第28章-旧弧末.md` },
            { name: "第38章-最新.md", path: `${PROJECT}/chapters/第38章-最新.md` },
          ],
          loadOutlineModel: async () => ({
            model: null,
            source: "none" as const,
            migratedFrom: null,
            warnings: [],
          }),
          getChapterVolumes: async () => [],
          loadSegmentSummaries: async () => ({}),
          saveSegmentSummaries: async () => true,
          recordArcSettlement: async () => ({
            version: 1,
            project_path: PROJECT,
            status: "writing",
            current_chapter: 38,
            draft: { status: "none", draft_id: null, target_chapter: null, path: null },
            gates: { consistency: "pass", anti_ai: "pass", quality: "pass" },
            arc_settlement_completed: { "chapter:28": { arc_review: true, arc_summary: true, updated_at: "2026-12-29T00:00:00Z" } },
            updated_at: "2026-12-29T00:00:00Z",
          } as never),
          loadStoryCompass: async () => ({
            endingDirection: "",
            openThreads: [],
            estimatedScale: "",
            finalVolumeDeclared: false,
            lastUpdated: "",
          }),
          collectCompletionChecklistInput: async () => ({}) as never,
          now: () => "2026-12-29T00:00:00.000Z",
          appendMilestoneLog: async () => ({ updated: true, path: `${PROJECT}/wiki/log.md` }),
          syncOverviewProgress: async (_pp, input) => {
            syncedInputs.push({
              finalChapterCount: input.finalChapterCount,
              latestChapterNumber: input.latestChapterNumber,
            })
            return { updated: true, path: `${PROJECT}/wiki/overview.md` }
          },
        },
      )
      expect(syncedInputs[0]?.latestChapterNumber).toBe(38)
    })

    it("workflow.next 区分 outlineHorizonChapter 与 volumePlannedEndChapter：滚动细纲到第38章但本卷计划至第75章时不误判 isVolumeEnd", async () => {
      const chapters = Array.from({ length: 38 }, (_, i) => ({
        name: `第${i + 1}章.md`,
        path: `${PROJECT}/chapters/第${i + 1}章.md`,
      }))
      const vol2Chapters = Array.from({ length: 8 }, (_, i) => ({
        chapter: 31 + i,
        title: `第${31 + i}章`,
        arc: "中盘博弈",
        prose: { goal: "推进剧情", scenes: [] },
      }))

      const res = await runWorkflowNext(PROJECT, {}, {
        loadStatus: async () => null,
        listChapters: async () => chapters,
        listDrafts: async () => [],
        hasPersistedDirectorState: async () => true,
        loadDirectorPersisted: async () => ({
          schemaVersion: 1,
          phase: "writing",
          steps: [],
          updatedAt: "",
        } as never),
        loadWorldBlueprint: async () => ({ schemaVersion: 1, title: "测试书", rules: [] } as never),
        collectProjectSnapshot: async () => ({
          chapterCount: 38,
          entityCount: 10,
          outlineExists: true,
        } as never),
        loadOutlineModel: async () => ({
          source: "json" as const,
          migratedFrom: null,
          warnings: [],
          model: {
            version: 2,
            volumes: [
              {
                number: 2,
                title: "第二卷 风起云涌（第31-75章）",
                arc: "宗门暗战",
                chapters: vol2Chapters,
              },
            ],
          } as never,
        }),
        getChapterVolumes: async () => [
          { volumeNumber: 2, title: "第二卷", chapterRangeStart: 31, chapterRangeEnd: 75, summary: "" },
        ],
        loadSegmentSummaries: async () => ({}),
        loadStoryCompass: async () => null,
        loadFrameworks: async () => [],
      })

      expect(res.instruction.action).not.toBe("arc_transition")
      expect(res.controlState.arcBoundary).toBeUndefined()
      expect(res.outlineHorizonChapter).toBe(38)
      expect(res.volumePlannedEndChapter).toBe(75)
      expect(res.rollingOutlineTail).toBe(true)
      expect(res.rollingOutlineHint).toBe("extend_rolling_outline")
      expect(res.recommendedAction).toBe("extend_rolling_outline")
      expect(res.workflowHint).toContain("extend_rolling_outline")
    })
  })

  // ── Issue #97 ─────────────────────────────────────────────────────────────
  describe("Issue #97: context_prepare_write、diagnostics、contextUsage 与 simulationCard 4 项修复", () => {
    it("1) 未初始化 aura-evolution.json 时不误报 auraEvolution gap；resourceLedger 缺历史时提供修复建议", async () => {
      const gaps: Array<[string, string | undefined]> = []
      const text = await readAuraEvolutionText(PROJECT, {
        beforeChapter: 10,
        recordGap: (ref, reason) => gaps.push([ref, reason]),
      })
      expect(text).toBe("")
      expect(gaps).toEqual([])

      const hint = getDerivedStoreGapRepairHint("resourceLedger", "temporal_history_unavailable")
      expect(hint).toContain("rebuild_projections")
    })

    it("2) context.prepare_write 透出 segmentSummaries、surface resourceLedger 修复建议，并在未授权/不可达远程检索时优雅降级 local_only", async () => {
      const baseConfig = {
        novelMode: true,
        llmConfig: { provider: "openai" as const, model: "gpt-test", apiKey: "k", ollamaUrl: "", customEndpoint: "", maxContextSize: 128_000 },
        novelConfig: { ...DEFAULT_NOVEL_CONFIG },
        embeddingConfig: { enabled: true, endpoint: "http://127.0.0.1:9999", apiKey: "k", model: "emb" },
        rerankConfig: TEST_DISABLED_RERANK,
        revisionFeedbackWindowConfig: { ...DEFAULT_REVISION_FEEDBACK_WINDOW_CONFIG },
      }
      const packWithSegments = {
        ...emptyPack("写第10章"),
        segmentSummaries: "【第1-5章段摘要】主角筑基成功。",
        gaps: [{ type: "load_failed" as const, ref: "resourceLedger", reason: "temporal_history_unavailable" as const, originalLength: 0, retainedLength: 0 }],
      }

      // 未显式允许联网 -> 优雅降级 local_only + 透出 segmentSummaries + resourceLedger 修复建议
      const res1 = await runPrepareWriteContext(PROJECT, {}, {
        readProjectPath: () => PROJECT,
        readRuntimeConfig: () => baseConfig,
        listChapters: async () => [{ name: "第9章.md", path: `${PROJECT}/chapters/第9章.md` }],
        listDrafts: async () => [],
        readDraft: async () => null,
        buildContextPack: async () => packWithSegments,
        buildChapterPlan: async () => ({}) as never,
        loadGoldMaterials: async () => ({ anchorCount: 0, merged: [], byCategory: {} }) as never,
        prepareCache: createPrepareWriteCache(),
        now: () => 1_700_000_000_000,
      })
      expect(res1.buildPolicy.retrievalMode).toBe("local_only")
      expect(res1.segmentSummaries).toBe("【第1-5章段摘要】主角筑基成功。")
      expect(res1.warnings.some((w) => w.includes("local_only"))).toBe(true)
      expect(res1.warnings.some((w) => w.includes("rebuild_projections"))).toBe(true)

      // 显式 allowRetrievalNetwork=true 但远程不可达 -> 自动降级 local_only 重试成功
      let attempts = 0
      const res2 = await runPrepareWriteContext(PROJECT, { allowRetrievalNetwork: true }, {
        readProjectPath: () => PROJECT,
        readRuntimeConfig: () => baseConfig,
        listChapters: async () => [{ name: "第9章.md", path: `${PROJECT}/chapters/第9章.md` }],
        listDrafts: async () => [],
        readDraft: async () => null,
        buildContextPack: async (_pp, _task, _ch, opts) => {
          attempts += 1
          if (opts?.embeddingConfig?.enabled) {
            throw new Error("fetch failed: ECONNREFUSED 127.0.0.1:9999")
          }
          return packWithSegments
        },
        buildChapterPlan: async () => ({}) as never,
        loadGoldMaterials: async () => ({ anchorCount: 0, merged: [], byCategory: {} }) as never,
        prepareCache: createPrepareWriteCache(),
        now: () => 1_700_000_000_000,
      })
      expect(attempts).toBe(2)
      expect(res2.buildPolicy.retrievalMode).toBe("local_only")
      expect(res2.warnings.some((w) => w.includes("远程检索不可达"))).toBe(true)
    })

    it("3) ops.diagnostics 接入 projectionStatusLedger 与 writingStyleCorruption，上报 community_summary 连续失败与非法模型警告", async () => {
      memFs.set(
        `${PROJECT}/.novel/projection-status.json`,
        JSON.stringify({
          schemaVersion: "2",
          projections: {
            community_summary: "mutates_existing_non_rebuildable",
          },
          chapters: {
            "1": {
              community_summary: {
                projection: "community_summary",
                category: "mutates_existing_non_rebuildable",
                status: "failed",
                updated_at: "2026-12-28T00:00:00.000Z",
                last_error: "HTTP 404 invalid model: bad-model-id",
              },
            },
            "2": {
              community_summary: {
                projection: "community_summary",
                category: "mutates_existing_non_rebuildable",
                status: "failed",
                updated_at: "2026-12-29T00:00:00.000Z",
                last_error: "HTTP 404 invalid model: bad-model-id",
              },
            },
          },
          auditTrail: [
            { projection: "community_summary", chapter: 1, status: "failed", durationMs: 12, error: "invalid model", timestamp: "2026-12-28T00:00:00.000Z" },
            { projection: "community_summary", chapter: 2, status: "failed", durationMs: 15, error: "invalid model", timestamp: "2026-12-29T00:00:00.000Z" },
            { projection: "community_summary", chapter: 3, status: "failed", durationMs: 18, error: "invalid model", timestamp: "2026-12-29T01:00:00.000Z" },
          ],
        }),
      )
      memFs.set(
        `${PROJECT}/.niko-buddy/writing-style.json`,
        JSON.stringify({
          version: 1,
          enabledStyleId: "s1",
          styles: [{ id: "s1", name: "脏风", sourceBook: "书", createdAt: 1, updatedAt: 1, profile: { samples: ["[object Object]"] } }],
        }),
      )

      const opsTool = createMaintenanceOpsStudioTool(PROJECT, {
        autonomyMode: "high_autonomy",
        llmConfig: { provider: "openai", model: "gpt-4o", apiKey: "k", ollamaUrl: "", customEndpoint: "", maxContextSize: 128_000 },
        novelConfig: { ...DEFAULT_NOVEL_CONFIG, summaryModel: "[object Object]" },
      })
      const diag = JSON.parse(await opsTool.execute({ action: "run_diagnostics" })) as {
        ok: boolean
        projectionHealth: { communitySummaryConsecutiveFailures: number; failedCount: number; warnings: string[] }
        writingStyleCorruption: { corrupted: boolean; corruptedSampleCount: number }
        warnings: string[]
      }
      expect(diag.ok).toBe(true)
      expect(diag.projectionHealth.failedCount).toBe(2)
      expect(diag.projectionHealth.communitySummaryConsecutiveFailures).toBe(3)
      expect(diag.writingStyleCorruption.corrupted).toBe(true)
      expect(diag.warnings.some((w) => w.includes("community_summary"))).toBe(true)
      expect(diag.warnings.some((w) => w.includes("novel.summaryModel"))).toBe(true)
    })

    it("4) buildContextUsage 输出 renderedChars + budgetCap 双轨明细，并统计真实 Canon/Snapshot 字符；simulationCard 过滤纯标点占位", () => {
      const budget = computeContextBudget(128_000, 10)
      const usage = buildContextUsage(budget, null, {
        canonMemoryChars: 2400,
        snapshotMemoryChars: 1100,
        retrievalChars: 900,
        graphChars: 450,
        bodyChars: 6000,
        outlineChars: 1500,
      })
      expect(usage.memoryChars).toBe(3500)
      expect(usage.renderedChars).toMatchObject({
        userMemoryChars: 0,
        canonMemoryChars: 2400,
        snapshotMemoryChars: 1100,
        memoryChars: 3500,
        retrievalChars: 900,
        graphChars: 450,
        bodyChars: 6000,
        outlineChars: 1500,
        totalRenderedChars: 12350,
      })
      expect(usage.budgetCap).toMatchObject({
        retrievalCap: budget.indexBudget,
        bodyCap: budget.pageBudget,
        responseReserve: budget.responseReserve,
        maxCtx: budget.maxCtx,
      })

      expect(
        formatSimulationCardPromptSection({
          frameworkId: "fw-1",
          frameworkTitle: "空占位测试",
          minefields: ["   ", "---", "。", "暂无", "N/A"],
          rhythmHints: ["……", "无", "  "],
          riskSignals: ["•", "none"],
          recommendationSummary: "  ---  ",
        }),
      ).toBe("")

      const filtered = formatSimulationCardPromptSection({
        frameworkId: "fw-2",
        frameworkTitle: "有效混合测试",
        minefields: ["---", "避免主角无故降智", "无"],
        rhythmHints: ["。", "前段慢蓄力，末段爆发"],
        riskSignals: ["N/A", "核心冲突：宗门暗算"],
      })
      expect(filtered).toContain("【避雷】避免主角无故降智")
      expect(filtered).toContain("前段慢蓄力，末段爆发")
      expect(filtered).toContain("核心冲突：宗门暗算")
      expect(filtered).not.toContain("---")
      expect(filtered).not.toContain("N/A")
    })
  })
})
