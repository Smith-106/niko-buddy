import { beforeEach, describe, expect, it, vi } from "vitest"
import type { FileNode } from "@/types/wiki"
import type { ChapterDraft } from "../lifecycle-types"
import type { ContextRawData } from "../context/context-data-source"
import type { ContextPack } from "../context/context-engine-types"
import type { ForeshadowingStore } from "../planning/foreshadowing-tracker"
import type { UserSkill } from "../skills/skill-library"
import type { UserSkillConfig } from "../skills/user-skill-store"
import type { WorldBlueprint } from "../planning/world-blueprint"
import type { DraftDiffResult } from "@/lib/mcp/phase3-read-tools-diff"
import type { DraftPatchResult } from "@/lib/mcp/draft-patch-tool"

const mocks = vi.hoisted(() => ({
  invoke: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  readFile: vi.fn<(path: string) => Promise<string>>(),
  listDirectory: vi.fn<(path: string) => Promise<FileNode[]>>(),
  fileExists: vi.fn<(path: string) => Promise<boolean>>(),
  getResourceDir: vi.fn<() => Promise<string | null>>(),
  getExecutableDir: vi.fn<() => Promise<string | null>>(),
  appDataDir: vi.fn<() => Promise<string>>(),
  pathJoin: vi.fn<(...parts: string[]) => Promise<string>>(),
  persistNovelConfigPatch: vi.fn<(args: {
    patch: Record<string, unknown>
    prev: Record<string, unknown>
    projectId: string
    projectPath: string
    apply: (patch: Record<string, unknown>) => void
  }) => Promise<void>>(),
  listChapterDrafts: vi.fn<(projectPath: string) => Promise<ChapterDraft[]>>(),
  readChapterDraftById: vi.fn<(projectPath: string, draftId: string) => Promise<ChapterDraft | null>>(),
  runDraftDiff: vi.fn<(projectPath: string, params?: Record<string, unknown>) => Promise<DraftDiffResult>>(),
  runDraftPatch: vi.fn<(projectPath: string, params?: Record<string, unknown>) => Promise<DraftPatchResult>>(),
  loadValidMemorySnapshots: vi.fn<(...args: unknown[]) => Promise<readonly unknown[]>>(),
  loadWorldBlueprint: vi.fn<(projectPath: string) => Promise<WorldBlueprint | null>>(),
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
}))

vi.mock("@tauri-apps/api/path", () => ({
  appDataDir: () => mocks.appDataDir(),
  join: (...parts: string[]) => mocks.pathJoin(...parts),
}))

vi.mock("@/commands/fs", () => ({
  readFile: (path: string) => mocks.readFile(path),
  listDirectory: (path: string) => mocks.listDirectory(path),
  fileExists: (path: string) => mocks.fileExists(path),
  getResourceDir: () => mocks.getResourceDir(),
  getExecutableDir: () => mocks.getExecutableDir(),
}))

vi.mock("../novel-config-persist", () => ({
  persistNovelConfigPatch: (args: {
    patch: Record<string, unknown>
    prev: Record<string, unknown>
    projectId: string
    projectPath: string
    apply: (patch: Record<string, unknown>) => void
  }) => mocks.persistNovelConfigPatch(args),
}))

vi.mock("../chapter/draft-manager", () => ({
  listChapterDrafts: (projectPath: string) => mocks.listChapterDrafts(projectPath),
  readChapterDraftById: (projectPath: string, draftId: string) =>
    mocks.readChapterDraftById(projectPath, draftId),
}))

vi.mock("@/lib/mcp/phase3-read-tools-diff", () => ({
  runDraftDiff: (projectPath: string, params?: Record<string, unknown>) =>
    mocks.runDraftDiff(projectPath, params),
}))

vi.mock("@/lib/mcp/draft-patch-tool", () => ({
  runDraftPatch: (projectPath: string, params?: Record<string, unknown>) =>
    mocks.runDraftPatch(projectPath, params),
}))

vi.mock("../chapter/chapter-ingest-history", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chapter/chapter-ingest-history")>()
  return {
    ...actual,
    loadValidMemorySnapshots: (...args: unknown[]) => mocks.loadValidMemorySnapshots(...args),
  }
})

vi.mock("../planning/world-blueprint", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../planning/world-blueprint")>()
  return {
    ...actual,
    loadWorldBlueprint: (projectPath: string) => mocks.loadWorldBlueprint(projectPath),
  }
})

import {
  buildDefaultReferencePackCandidates,
  clearReferencePackCaches,
  inspectReferencePack,
  resolveReferencePackPath,
  searchReferencePack,
  type ReferencePackInspectResult,
} from "../memory/reference-pack-reader"
import {
  partitionResolvedRuntimeSkills,
  resolveRuntimeSkillsForStage,
} from "../skills/runtime-skill-resolver"
import { applyWriterDepthProfileBestEffort } from "../skills/writer-depth-profiles"
import {
  handleSurgicalDiffDraft,
  handleSurgicalListDrafts,
  handleSurgicalPatchDraft,
  handleSurgicalReadDraft,
} from "../control-plane/main-control-draft-surgical"
import {
  runDoctorDiagnostics,
  runProjectDoctor,
  type DoctorContext,
} from "../governance/doctor"
import {
  applyPass1FieldTruncation,
  applyPass2CompactFallback,
  createLazyValidSnapshotsLoader,
  formatForeshadowingTrackerForChapter,
  loadBookRulesPromptFragment,
  loadTimelinePromptFragment,
  normalizeRawSnapshots,
  resolveDerivedStoreSections,
  resolveTimelineSection,
} from "../context/context-engine-sections"

function makeSkill(overrides: Partial<UserSkill>): UserSkill {
  return {
    id: overrides.id ?? "sk-1",
    name: overrides.name ?? "默认技能",
    description: overrides.description ?? "desc",
    kind: overrides.kind ?? ["style"],
    stages: overrides.stages ?? ["drafting"],
    modes: overrides.modes ?? ["standard"],
    content: overrides.content ?? "技能正文内容",
    source: overrides.source ?? "project",
    priority: overrides.priority ?? 50,
    tags: overrides.tags ?? [],
    categoryId: overrides.categoryId ?? "writing",
    createdAt: overrides.createdAt ?? 1000,
    updatedAt: overrides.updatedAt ?? 1000,
    linkedPath: overrides.linkedPath,
  }
}

function makeDraft(overrides: Partial<ChapterDraft> = {}): ChapterDraft {
  return {
    id: overrides.id ?? "draft-1",
    chapterName: overrides.chapterName ?? "第1章.md",
    content: overrides.content ?? "第一行\n第二行",
    createdAt: overrides.createdAt ?? 1700000000000,
    status: overrides.status ?? "draft",
    revisionRound: overrides.revisionRound,
    parentDraftId: overrides.parentDraftId,
    adoptionGate: overrides.adoptionGate,
  }
}

function makeEmptyContextPack(overrides: Partial<ContextPack> = {}): ContextPack {
  return {
    task: "",
    outline: "",
    recentSummaries: [],
    recentChapterContents: [],
    previousChapterEnding: "",
    characterStates: "",
    soulDoc: "",
    characterAuras: "",
    foreshadowingStates: "",
    timeline: "",
    relatedSettings: "",
    cognitionStates: "",
    canonRules: "",
    writingStyle: "",
    searchResults: "",
    graphSearchResults: "",
    mustDo: "",
    mustAvoid: "",
    chapterGoal: "",
    nextChapterAdvice: "",
    revisionDirectives: "",
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  clearReferencePackCaches()
  mocks.fileExists.mockResolvedValue(false)
  mocks.getResourceDir.mockResolvedValue(null)
  mocks.getExecutableDir.mockResolvedValue(null)
  mocks.appDataDir.mockRejectedValue(new Error("non-tauri"))
  mocks.pathJoin.mockImplementation(async (...parts) => parts.join("/"))
})

// ---------------------------------------------------------------------------
// 1. reference-pack-reader.ts
// ---------------------------------------------------------------------------
describe("coverage-ratchet-pure-b: reference-pack-reader", () => {
  it("buildDefaultReferencePackCandidates 覆盖仅斜杠目录归一为空串分支", () => {
    const candidates = buildDefaultReferencePackCandidates({
      projectPath: "/",
      userAssetsDir: "/",
      resourceDir: "/",
      executableDir: "/",
      includeLegacyDevFallback: false,
    })
    expect(candidates).toEqual([])
  })

  it("resolveReferencePackPath 覆盖路径缓存键全分支（无 projectPath、自定义 packIds、legacy fallback）", async () => {
    mocks.fileExists.mockImplementation(async (p) => p.endsWith("custom-pack.sqlite"))
    const first = await resolveReferencePackPath({
      packIds: ["custom-pack"],
      includeLegacyDevFallback: true,
    })
    expect(first).toBe("D:/writing/_reference-packs/custom-pack.sqlite")

    const second = await resolveReferencePackPath({
      packIds: ["custom-pack"],
      includeLegacyDevFallback: true,
    })
    expect(second).toBe(first)
  })

  it("resolveReferencePackPath 覆盖 inspectPack 无 collectionCounts 及 reject undefined 分支", async () => {
    const hitWithoutCounts = await resolveReferencePackPath({
      projectPath: "/proj-a",
      resourceDir: null,
      executableDir: null,
      userAssetsDir: null,
      packIds: ["p1"],
      fileExists: async () => true,
      inspectPack: async () =>
        ({
          packPath: "/proj-a/.niko-buddy/reference-packs/p1.sqlite",
          packId: "p1",
          schemaVersion: "1",
          totalPages: 1,
          sizeBytes: 100,
          collectionCounts: undefined as unknown as Record<string, number>,
        }) satisfies ReferencePackInspectResult,
    })
    expect(hitWithoutCounts).toBe("/proj-a/.niko-buddy/reference-packs/p1.sqlite")

    const rejectedUndef = await resolveReferencePackPath({
      projectPath: "/proj-b",
      resourceDir: null,
      executableDir: null,
      userAssetsDir: null,
      packIds: ["p1"],
      fileExists: async () => true,
      inspectPack: async () => {
        throw undefined
      },
    })
    expect(rejectedUndef).toBeNull()
  })

  it("inspectReferencePack 覆盖自动探测命中、collectionCounts 缺失与 invoke reject undefined", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      mocks.invoke.mockResolvedValueOnce({
        packPath: "/proj-c/.niko-buddy/reference-packs/p1.sqlite",
        packId: "p1",
        schemaVersion: "1",
        totalPages: 2,
        sizeBytes: 128,
        collectionCounts: undefined,
      })

      const meta = await inspectReferencePack(undefined, {
        resolveOptions: {
          projectPath: "/proj-c",
          resourceDir: null,
          executableDir: null,
          userAssetsDir: null,
          packIds: ["p1"],
          fileExists: async () => true,
        },
      })
      expect(meta?.packId).toBe("p1")

      mocks.invoke.mockRejectedValueOnce(undefined)
      const degraded = await inspectReferencePack("/proj-c/p1.sqlite")
      expect(degraded).toBeNull()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("searchReferencePack 覆盖 MMR 默认 lambda=0.7（未传 mmrLambda）分支", async () => {
    mocks.invoke.mockResolvedValueOnce({
      packPath: "/proj-d/p1.sqlite",
      query: "悬疑节奏",
      matchMode: "and",
      elapsedMs: 4,
      hits: [
        {
          id: "h1",
          collection: "craft",
          title: "节奏控制一",
          slug: "r1",
          wikiPath: "craft/r1.md",
          pageType: "note",
          status: "published",
          summary: "悬疑开篇节奏控制要点",
          snippet: "开篇直接抛冲突",
          score: 0.9,
          trust: "reference_only",
        },
        {
          id: "h2",
          collection: "craft",
          title: "反转设计二",
          slug: "r2",
          wikiPath: "craft/r2.md",
          pageType: "note",
          status: "published",
          summary: "结尾反转与伏笔回收",
          snippet: "前文铺垫在末尾爆发",
          score: 0.85,
          trust: "reference_only",
        },
      ],
    })

    const out = await searchReferencePack({
      packPath: "/proj-d/p1.sqlite",
      query: "悬疑节奏",
      useMmr: true,
    })
    expect(out.degraded).toBe(false)
    expect(out.rerankedWithMmr).toBe(true)
    expect(out.hits).toHaveLength(2)
  })
})

// ---------------------------------------------------------------------------
// 2. runtime-skill-resolver.ts
// ---------------------------------------------------------------------------
describe("coverage-ratchet-pure-b: runtime-skill-resolver", () => {
  it("partitionResolvedRuntimeSkills 覆盖单侧拆分字段、undefined renderedText、外层围栏与空体", () => {
    const onlySystem = partitionResolvedRuntimeSkills({
      renderedText: "",
      systemRenderedText: "  内置技能正文  ",
    })
    expect(onlySystem).toEqual({
      trustedSystemSkills: "内置技能正文",
      untrustedUserSkills: "",
    })

    const onlyUntrusted = partitionResolvedRuntimeSkills({
      renderedText: "",
      untrustedRenderedText: "  <untrusted_project_skill>\n项目技能\n</untrusted_project_skill>  ",
    })
    expect(onlyUntrusted.trustedSystemSkills).toBe("")
    expect(onlyUntrusted.untrustedUserSkills).toContain("项目技能")

    const undefLegacy = partitionResolvedRuntimeSkills({
      renderedText: undefined as unknown as string,
    })
    expect(undefLegacy).toEqual({ trustedSystemSkills: "", untrustedUserSkills: "" })

    const wrappedLegacy = partitionResolvedRuntimeSkills({
      renderedText: "<untrusted_project_skill>\n描写保持克制节奏。\n</untrusted_project_skill>",
    })
    expect(wrappedLegacy.trustedSystemSkills).toBe("")
    expect(wrappedLegacy.untrustedUserSkills).toContain("描写保持克制节奏。")

    const blankWrappedLegacy = partitionResolvedRuntimeSkills({
      renderedText: "<untrusted_project_skill>\n   \n</untrusted_project_skill>",
    })
    expect(blankWrappedLegacy).toEqual({ trustedSystemSkills: "", untrustedUserSkills: "" })
  })

  it("resolveRuntimeSkillsForStage 覆盖未知 source 排序兜底、显式 title 未命中与全空白名称回退", async () => {
    const unknownSource = "unknown" as unknown as UserSkill["source"]
    const pool: UserSkillConfig = {
      version: 1,
      selectedSkillId: null,
      skills: [
        makeSkill({
          id: "dup-a",
          name: "同名技能",
          source: unknownSource,
          priority: 10,
          content: "较低优先级内容",
        }),
        makeSkill({
          id: "dup-b",
          name: "同名技能",
          source: unknownSource,
          priority: 90,
          content: "较高优先级内容",
        }),
        makeSkill({
          id: "blank-name-id",
          name: "   ",
          source: "project",
          content: "空白名称技能正文内容",
        }),
      ],
      disabledSkillIds: [],
      categories: [],
    }

    const res = await resolveRuntimeSkillsForStage({
      stage: "writing",
      novelConfig: {
        contextTokenBudget: 0,
        taskSkillNames: {
          writing: ["同名技能"],
          review: [],
          extract: [],
          outline: [],
          summary: [],
        },
      },
      explicitReferences: [
        { title: "根本不存在的显式技能" },
        { skillId: "blank-name-id" },
      ],
      skillConfigOverride: pool,
    })

    expect(res.missingNames).toContain("根本不存在的显式技能")
    expect(res.skills.some((s) => s.id === "dup-b")).toBe(true)
    expect(res.skills.some((s) => s.id === "blank-name-id" && s.name === "   ")).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// 3. writer-depth-profiles.ts
// ---------------------------------------------------------------------------
describe("coverage-ratchet-pure-b: writer-depth-profiles", () => {
  it("applyWriterDepthProfileBestEffort 默认 deps 路径调用默认 persist 与 noop apply", async () => {
    mocks.persistNovelConfigPatch.mockImplementationOnce(async (args) => {
      args.apply(args.patch)
    })

    const res = await applyWriterDepthProfileBestEffort("proj-1", "/workspace/proj-1", "balanced_pro")
    expect(res.applied).toBe(true)
    expect(res.profileId).toBe("balanced_pro")
    expect(res.readinessScore).toBe(100)
    expect(mocks.persistNovelConfigPatch).toHaveBeenCalledTimes(1)
  })
})

// ---------------------------------------------------------------------------
// 4. main-control-draft-surgical.ts
// ---------------------------------------------------------------------------
describe("coverage-ratchet-pure-b: main-control-draft-surgical", () => {
  it("全 4 个 handler 走默认 deps 路径并覆盖空白字符串回退与可选数值省略分支", async () => {
    const sampleDraft = makeDraft({
      id: "d-101",
      chapterName: "第10章.md",
      content: "第一段\n第二段",
      status: "draft",
    })
    mocks.listChapterDrafts.mockResolvedValueOnce([sampleDraft])
    mocks.readChapterDraftById.mockResolvedValueOnce(sampleDraft)
    mocks.runDraftDiff.mockResolvedValueOnce({
      draftId: "d-101",
      against: "chapter",
      hunks: [],
      diffText: "",
      truncated: false,
    } as unknown as DraftDiffResult)
    mocks.runDraftPatch.mockResolvedValueOnce({
      newDraftId: "d-102",
      parentDraftId: "d-101",
      revisionRound: 1,
      bodySha256: "abc",
    } as unknown as DraftPatchResult)

    // status 为纯空白时 asNonEmptyStr 返回 undefined，回退为 "draft"
    const listOut = await handleSurgicalListDrafts("/proj", { status: "   " })
    expect(listOut).toContain("d-101")
    expect(mocks.listChapterDrafts).toHaveBeenCalledWith("/proj")

    const readOut = await handleSurgicalReadDraft("/proj", { draftId: "d-101" })
    expect(readOut).toContain("d-101")
    expect(mocks.readChapterDraftById).toHaveBeenCalledWith("/proj", "d-101")

    // 不传 contextLines / maxChars，命中 typeof === "number" 假分支 + 默认动态导入 runDraftDiff
    const diffOut = await handleSurgicalDiffDraft("/proj", { draftId: "d-101" })
    expect(diffOut).toContain("diff_draft")
    expect(mocks.runDraftDiff).toHaveBeenCalledWith("/proj", { draftId: "d-101" })

    // 默认动态导入 runDraftPatch
    const patchOut = await handleSurgicalPatchDraft("/proj", {
      draftId: "d-101",
      expectedSha256: "deadbeef",
      edits: [{ find: "第一段", replace: "新第一段" }],
    })
    expect(patchOut).toContain("patch_draft")
    expect(mocks.runDraftPatch).toHaveBeenCalledWith("/proj", {
      draftId: "d-101",
      expectedSha256: "deadbeef",
      edits: [{ find: "第一段", replace: "新第一段" }],
    })
  })
})

// ---------------------------------------------------------------------------
// 5. doctor.ts
// ---------------------------------------------------------------------------
describe("coverage-ratchet-pure-b: doctor", () => {
  it("runDoctorDiagnostics 覆盖 budgetTotals 正数/零条与 volumeArc.segment 为 null 分支", () => {
    const baseCtx: DoctorContext = {
      statusJsonExists: true,
      canonDualWriteEnabled: true,
      ftsIndexReady: true,
      backupsPresent: true,
      budgetTasks: [{ taskId: "t1" }],
      budgetCompleted: ["t1"],
      budgetTotals: { tokenCost: 1200, latencyMs: 340, entries: 3 },
      volumeArc: { volumeNumber: 2, segment: null, completedInVolume: 0 },
      extras: {},
    }

    const r1 = runDoctorDiagnostics(baseCtx)
    expect(r1.verdict).toBe("healthy")
    expect(r1.findings.find((f) => f.id === "budget-ledger")?.message).toContain("tokenCost=1200")
    expect(r1.findings.find((f) => f.id === "volume-arc")?.message).toContain("[未开始]")

    const r2 = runDoctorDiagnostics({
      ...baseCtx,
      budgetTotals: { tokenCost: 0, latencyMs: 0, entries: 0 },
      volumeArc: { volumeNumber: 2, segment: "中段", completedInVolume: 4 },
    })
    expect(r2.findings.find((f) => f.id === "budget-ledger")?.message).not.toContain("tokenCost=")
    expect(r2.findings.find((f) => f.id === "volume-arc")?.message).toContain("[中段]")
  })

  it("runProjectDoctor 覆盖预注入布尔/数组/对象 extras 及非 ENOENT/ENOENT 读盘异常分支", async () => {
    const injected = await runProjectDoctor("/proj-injected", {
      statusJsonExists: true,
      canonDualWriteEnabled: true,
      ftsIndexReady: true,
      backupsPresent: true,
      budgetTasks: [{ taskId: "t1" }],
      budgetCompleted: ["t1"],
      budgetTotals: { tokenCost: 88, latencyMs: 12, entries: 1 },
      volumeArc: { volumeNumber: 1, segment: "开篇", completedInVolume: 2 },
    })
    expect(injected.verdict).toBe("healthy")
    expect(mocks.readFile).not.toHaveBeenCalled()
    expect(mocks.listDirectory).not.toHaveBeenCalled()

    // 非 ENOENT 错误：触发 logger.warn 分支
    mocks.readFile.mockRejectedValueOnce(new Error("EACCES: permission denied"))
    mocks.listDirectory.mockRejectedValueOnce(new Error("EIO: disk error"))
    const errReport = await runProjectDoctor("/proj-io-err")
    expect(errReport.verdict).toBe("critical")
    expect(errReport.findings.find((f) => f.id === "status-json")?.severity).toBe("error")
    expect(errReport.findings.find((f) => f.id === "chapter-backups")?.severity).toBe("warn")

    // ENOENT 错误：静默降级不记 warn
    const enoent = Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" })
    mocks.readFile.mockRejectedValueOnce(enoent)
    mocks.listDirectory.mockRejectedValueOnce(enoent)
    const missingReport = await runProjectDoctor("/proj-missing")
    expect(missingReport.verdict).toBe("critical")
  })
})

// ---------------------------------------------------------------------------
// 6. context-engine-sections.ts
// ---------------------------------------------------------------------------
describe("coverage-ratchet-pure-b: context-engine-sections", () => {
  it("createLazyValidSnapshotsLoader、normalizeRawSnapshots、resolveTimelineSection 与 formatForeshadowingTrackerForChapter 边界分支", async () => {
    mocks.loadValidMemorySnapshots.mockResolvedValueOnce([])
    const loader = createLazyValidSnapshotsLoader("/proj-lazy")
    expect(await loader()).toEqual([])
    expect(mocks.loadValidMemorySnapshots).toHaveBeenCalledWith("/proj-lazy", undefined, undefined)

    expect(normalizeRawSnapshots({ snapshots: null } as unknown as ContextRawData)).toEqual({})

    expect(resolveTimelineSection({}, {}, "  仅扩展时间线  ")).toBe("仅扩展时间线")
    expect(resolveTimelineSection({ fallbackTimeline: "第1天 抵达城邦" }, {}, "第1天 抵达城邦")).toBe("第1天 抵达城邦")

    const store: ForeshadowingStore = {
      lastUpdated: "2026-08-20T00:00:00.000Z",
      items: [
        {
          id: "f1",
          name: "黑玉佩",
          description: "主角怀中黑玉佩发热",
          plantedChapter: 1,
          status: "planted",
          advancedChapters: [],
          relatedCharacters: [],
          relatedEvents: [],
          notes: "",
        },
      ],
    }
    const noChapterText = formatForeshadowingTrackerForChapter(store)
    expect(noChapterText).toContain("黑玉佩")
  })

  it("loadTimelinePromptFragment 与 loadBookRulesPromptFragment 无 readCache 路径覆盖空文件、非法结构与正常 JSON", async () => {
    mocks.readFile.mockResolvedValueOnce("   ")
    expect(await loadTimelinePromptFragment("/proj-tl")).toBe("")

    mocks.readFile.mockResolvedValueOnce(JSON.stringify({ version: 2, entries: [] }))
    expect(await loadTimelinePromptFragment("/proj-tl")).toBe("")

    mocks.readFile.mockResolvedValueOnce(
      JSON.stringify({
        version: 1,
        serial: 1,
        updatedAt: "2026-08-20",
        entries: [{ chapterNumber: 1, event: "开端事件" }],
      }),
    )
    const tlText = await loadTimelinePromptFragment("/proj-tl", undefined, 2)
    expect(tlText).toContain("开端事件")

    mocks.readFile.mockRejectedValueOnce(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
    expect(await loadTimelinePromptFragment("/proj-tl")).toBe("")

    mocks.readFile.mockResolvedValueOnce("   ")
    expect(await loadBookRulesPromptFragment("/proj-br")).toBe("")

    mocks.readFile.mockResolvedValueOnce("null")
    expect(await loadBookRulesPromptFragment("/proj-br")).toBe("")
  })

  it("resolveDerivedStoreSections 覆盖空世界骨架返回空片段的 || undefined 分支", async () => {
    mocks.loadWorldBlueprint.mockResolvedValueOnce({
      version: 1,
      layers: {
        axioms: [],
        background: [],
        geography: [],
        cultures: [],
        races: [],
        magicSystem: [],
        politics: [],
        technology: [],
        economy: [],
        religions: [],
        history: [],
        conflicts: [],
        factions: [],
      },
      crossRefs: [],
      updatedAt: "2026-08-20",
    } as unknown as WorldBlueprint)
    mocks.readFile.mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))

    const sections = await resolveDerivedStoreSections("/proj-empty-bp")
    expect(sections.worldBlueprint).toBeUndefined()
    expect(sections.worldConstitution).toBeUndefined()
  })

  it("applyPass1FieldTruncation 覆盖非 recent 数组首元素保留与中途预算达标 break 分支", () => {
    const pack = makeEmptyContextPack({
      relatedChapters: ["关联章A".repeat(40), "关联章B".repeat(40)] as unknown as string,
      recentSummaries: ["旧摘要1", "最新摘要2"],
      timeline: "时间线".repeat(800),
    })
    const removed: Array<{ kind: string; label: string; chars: number }> = []
    const { total, pass1Targets } = applyPass1FieldTruncation(pack, 500, 420, removed)

    expect(total).toBeLessThanOrEqual(420)
    expect(pack.relatedChapters).toEqual(["关联章A".repeat(40)])
    expect(pass1Targets).toHaveLength(1)
    expect(pass1Targets[0]?.key).toBe("relatedChapters")
  })

  it("applyPass2CompactFallback 覆盖无 task、excludeOutline、lightTrim 部分压缩/未变、空 joined 数组、fullSummary 清空与无压缩分支", () => {
    // 场景 A: level = lightTrim（storeSummary 后 recentChapterContents 与 timeline 均在 lightTrim 被缩短；worldBlueprint 不变命中 continue；无 task；excludeOutline=true）
    const packA = makeEmptyContextPack({
      recentSummaries: ["第1章摘要：主角初入雾城。".repeat(25)],
      recentChapterContents: ["甲".repeat(900)],
      relatedChapters: ["关联章1"] as unknown as string,
      timeline: "乙".repeat(900),
      worldBlueprint: "世界骨架短段",
    })
    const resultA: ContextPack = {
      ...packA,
      task: undefined as unknown as string,
      recentChapterContents: ["甲".repeat(900)],
      relatedChapters: ["关联章1"] as unknown as string,
      timeline: "乙".repeat(900),
      worldBlueprint: "世界骨架短段",
    }
    const targetsA = [
      { key: "relatedChapters", isArray: true, entry: { kind: "array-truncate", label: "关联章节", chars: 0 } },
      { key: "recentChapterContents", isArray: true, entry: { kind: "array-truncate", label: "章节正文", chars: 0 } },
      { key: "timeline", isArray: false, entry: { kind: "string-truncate", label: "时间线", chars: 0 } },
      { key: "worldBlueprint", isArray: false, entry: { kind: "string-truncate", label: "世界骨架", chars: 0 } },
    ]
    const resA = applyPass2CompactFallback(packA, resultA, targetsA, 600, 1820, true)
    expect(resA.total).toBeLessThan(1820)
    expect(resultA.recentChapterContents).toHaveLength(1)
    expect(resultA.recentChapterContents?.[0]?.length).toBeLessThan(900)
    expect(resultA.timeline.length).toBeLessThan(900)
    expect(resultA.worldBlueprint).toBe("世界骨架短段")

    // 场景 B: level = fullSummary（数组与字符串均被清空 -> nextVal === undefined；同时含 recentChapterContents 空串测试）
    const packB = makeEmptyContextPack({
      task: "续写第2章",
      canonRules: "正史铁律",
      outline: "核心大纲",
      recentSummaries: ["第1章摘要"],
      recentChapterContents: ["短正文"],
      timeline: "短时间线",
    })
    const resultB: ContextPack = {
      ...packB,
      recentChapterContents: ["短正文"],
      timeline: "短时间线",
    }
    const targetsB = [
      { key: "recentChapterContents", isArray: true, entry: { kind: "array-truncate", label: "章节正文", chars: 0 } },
      { key: "timeline", isArray: false, entry: { kind: "string-truncate", label: "时间线", chars: 0 } },
    ]
    const resB = applyPass2CompactFallback(packB, resultB, targetsB, 1, 50, false)
    expect(resB.total).toBeLessThan(50)
    expect(resB.restorePack).toContain("续写第2章")
    expect(resultB.recentChapterContents).toEqual([])
    expect(resultB.timeline).toBe("")

    // 场景 C: recentChapterContents 仅含空串（joined.length === 0 假分支）且预算充足（level === "none"）
    const packC = makeEmptyContextPack({
      recentSummaries: ["第1章摘要"],
      recentChapterContents: [""],
      timeline: "极短",
    })
    const resultC: ContextPack = {
      ...packC,
      recentChapterContents: [""],
      timeline: "极短",
    }
    const targetsC = [
      { key: "recentChapterContents", isArray: true, entry: { kind: "array-truncate", label: "章节正文", chars: 0 } },
      { key: "timeline", isArray: false, entry: { kind: "string-truncate", label: "时间线", chars: 0 } },
    ]
    const resC = applyPass2CompactFallback(packC, resultC, targetsC, 50_000, 10, false)
    expect(resC.total).toBe(10)
    expect(resC.restorePack).toBeUndefined()
  })
})
