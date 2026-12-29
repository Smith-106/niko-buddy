import { describe, it, expect, vi, beforeEach } from "vitest"
import {
  tryAdvanceDirector,
  tryAdvanceDirectorFromProject,
  collectPhaseGateInput,
  collectProjectSnapshot,
  phaseGapHint,
  retryDirector,
  loadDirectorState,
  serializeDirectorState,
  isDirectorStateValid,
  directorStatePath,
  type DirectorSnapshot,
} from "./director-orchestrator"
import { createDirectorPipeline } from "./director-pipeline"
import { createEmptyWorldBlueprint, type WorldBlueprint } from "./world-blueprint"
import { listEntityFiles } from "../canon/entity-subdir-resolver"
import { listSnapshots } from "../chapter/chapter-ingest"
import { listDirectory } from "@/commands/fs"
import { loadWorldBlueprint } from "./world-blueprint"
import { listChapterDraftSummaries } from "../chapter/draft-manager"

vi.mock("../chapter/draft-manager", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chapter/draft-manager")>()
  return { ...actual, listChapterDraftSummaries: vi.fn(async () => []) }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      readFile: vi.fn(async () => {
        throw new Error("ENOENT")
      }),
      listDirectory: vi.fn(async () => []),
  }
})

vi.mock("../canon/entity-subdir-resolver", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../canon/entity-subdir-resolver")>()
  return { ...actual, listEntityFiles: vi.fn(async () => []) }
})

vi.mock("../chapter/chapter-ingest", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chapter/chapter-ingest")>()
  return { ...actual, listSnapshots: vi.fn(async () => []) }
})

vi.mock("./world-blueprint", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./world-blueprint")>()
  return { ...actual, loadWorldBlueprint: vi.fn(async () => null) }
})

const mockListEntityFiles = vi.mocked(listEntityFiles)
const mockListSnapshots = vi.mocked(listSnapshots)
const mockListDirectory = vi.mocked(listDirectory)
const mockLoadWorldBlueprint = vi.mocked(loadWorldBlueprint)
const mockListChapterDraftSummaries = vi.mocked(listChapterDraftSummaries)

const FULL_SNAPSHOT: DirectorSnapshot = {
  idea: { title: "雾都侦探", genre: "悬疑", coreConflict: "连环失踪案与旧案关联" },
  worldComplete: true,
  protagonistNamed: true,
  antagonistNamed: true,
  frameworkChosen: true,
  volumesPlanned: true,
  firstChapterReady: true,
}

describe("director-orchestrator（60 号设计：director-pipeline 接线编排）", () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it("全量快照 → 逐阶段推进至 completed", () => {
    let state = createDirectorPipeline()
    const snap = FULL_SNAPSHOT
    for (let i = 0; i < 5; i++) {
      const out = tryAdvanceDirector(state, snap)
      expect(out.advanced).toBe(true)
      state = out.state
    }
    expect(state.statuses.idea).toBe("done")
    expect(state.statuses.world).toBe("done")
    expect(state.statuses.character).toBe("done")
    expect(state.statuses.outline).toBe("done")
    expect(state.statuses.chapters).toBe("done")
  })

  it("idea 缺核心冲突 → 不推进 + 缺口提示", () => {
    const state = createDirectorPipeline()
    const snap: DirectorSnapshot = {
      ...FULL_SNAPSHOT,
      idea: { title: "雾都侦探", genre: "悬疑", coreConflict: "" },
    }
    const out = tryAdvanceDirector(state, snap)
    expect(out.advanced).toBe(false)
    expect(out.blockedReason).toBe("核心冲突缺失")
    expect(out.gap).toBe("请先描述核心冲突")
    expect(state.statuses.idea).toBe("running")
  })

  it("world 未完备（blueprint 校验失败）→ 不推进", () => {
    const state = createDirectorPipeline()
    // 推进 idea 过门
    const ideaOut = tryAdvanceDirector(state, FULL_SNAPSHOT)
    expect(ideaOut.advanced).toBe(true)
    // world 阶段：提供校验失败的 blueprint
    const bp = createEmptyWorldBlueprint("都市")
    const out = tryAdvanceDirector(ideaOut.state, FULL_SNAPSHOT, bp)
    expect(out.advanced).toBe(false)
    expect(out.blockedReason).toContain("世界骨架未完备")
    expect(out.gap).toContain("世界蓝图校验")
  })

  it("character 缺对手 → 不推进 + 对手缺口提示", () => {
    let state = createDirectorPipeline()
    const snap: DirectorSnapshot = { ...FULL_SNAPSHOT, antagonistNamed: false }
    state = tryAdvanceDirector(state, snap).state // idea
    state = tryAdvanceDirector(state, snap).state // world
    const out = tryAdvanceDirector(state, snap)
    expect(out.advanced).toBe(false)
    expect(out.gap).toBe("对手（反派）尚未建立")
  })

  it("失败后 retryDirector 回 running 可再推进", () => {
    let state = createDirectorPipeline()
    const bad: DirectorSnapshot = { ...FULL_SNAPSHOT, idea: { ...FULL_SNAPSHOT.idea, genre: "" } }
    const out = tryAdvanceDirector(state, bad)
    expect(out.advanced).toBe(false)
    expect(out.state.statuses.idea).toBe("failed")
    // 补全后重试
    const retried = retryDirector(out.state)
    expect(retried.statuses.idea).toBe("running")
    const good = tryAdvanceDirector(retried, FULL_SNAPSHOT)
    expect(good.advanced).toBe(true)
  })

  it("collectPhaseGateInput 无 blueprint 时用快照标记", () => {
    const input = collectPhaseGateInput(FULL_SNAPSHOT)
    expect(input.worldComplete).toBe(true)
    expect(input.idea.title).toBe("雾都侦探")
  })

  it("phaseGapHint 各阶段缺口文案精确", () => {
    expect(phaseGapHint("idea", { ...FULL_SNAPSHOT, idea: { title: "", genre: "", coreConflict: "" } })).toBe("请先填写书名")
    expect(phaseGapHint("character", { ...FULL_SNAPSHOT, protagonistNamed: false })).toBe("主角尚未建立")
    expect(phaseGapHint("outline", { ...FULL_SNAPSHOT, frameworkChosen: false })).toBe("情节框架未选型")
    expect(phaseGapHint("chapters", FULL_SNAPSHOT)).toBe("首章尚未生成")
  })

  it("loadDirectorState 文件缺失 → 新管线", async () => {
    const state = await loadDirectorState("/proj")
    expect(state.statuses.idea).toBe("running")
  })

  it("directorStatePath 同步拼接 .novel 路径", () => {
    expect(directorStatePath("/proj")).toBe("/proj/.novel/director-pipeline.json")
  })

  it("serialize/isValid 往返一致且拒绝 null/数组 statuses (#153)", () => {
    const state = createDirectorPipeline()
    const json = serializeDirectorState(state)
    const parsed = JSON.parse(json)
    expect(isDirectorStateValid(parsed)).toBe(true)
    expect(isDirectorStateValid(null)).toBe(false)
    expect(isDirectorStateValid([])).toBe(false)
    expect(isDirectorStateValid({ foo: 1 })).toBe(false)
    expect(isDirectorStateValid({ ...parsed, statuses: null })).toBe(false)
    expect(isDirectorStateValid({ ...parsed, statuses: [] })).toBe(false)
  })

  it("world blueprint 校验失败（空蓝图）→ worldComplete=false（与 verdict 一致）", () => {
    // 空 blueprint 校验必有 findings（REQUIRED_WORLD_LAYERS 全缺失）→ verdict incomplete
    const bp = createEmptyWorldBlueprint("都市")
    const input = collectPhaseGateInput({ ...FULL_SNAPSHOT, worldComplete: false }, bp)
    expect(input.worldComplete).toBe(false)
  })
})

describe("director-orchestrator · 项目快照采集与异步推进（MIG-001 增补）", () => {
  const COMPLETE_BP: WorldBlueprint = {
    version: "1.0",
    worldType: "都市",
    layers: {
      axioms: ["a"],
      background: ["b"],
      geography: ["g"],
      cultures: ["c"],
      conflicts: ["f"],
    },
  }
  const IDEA = { title: "雾都侦探", genre: "悬疑", coreConflict: "连环失踪案与旧案关联" }

  beforeEach(() => {
    mockListEntityFiles.mockReset()
    mockListSnapshots.mockReset()
    mockListDirectory.mockReset()
    mockLoadWorldBlueprint.mockReset()
    mockListChapterDraftSummaries.mockReset()
    mockListEntityFiles.mockResolvedValue([])
    mockListSnapshots.mockResolvedValue([])
    mockListDirectory.mockResolvedValue([])
    mockLoadWorldBlueprint.mockResolvedValue(null)
    mockListChapterDraftSummaries.mockResolvedValue([])
  })

  it("collectProjectSnapshot 全绿：角色/大纲/快照/world 逐项采真值", async () => {
    mockLoadWorldBlueprint.mockResolvedValue(COMPLETE_BP)
    mockListEntityFiles.mockResolvedValue([
      { name: "主角", path: "wiki/entities/characters/主角.md" },
      { name: "对手", path: "wiki/entities/characters/对手.md" },
      { name: "路人", path: "wiki/entities/others/路人.md" },
    ])
    mockListDirectory.mockResolvedValue([
      { name: "00-framework.md", path: "p/wiki/outlines/00-framework.md", is_dir: false },
      { name: "01-卷一.md", path: "p/wiki/outlines/01-卷一.md", is_dir: false },
      { name: "草稿", path: "p/wiki/outlines/草稿", is_dir: true },
    ])
    mockListSnapshots.mockResolvedValue([1, 2])
    const snap = await collectProjectSnapshot("/proj", IDEA)
    expect(snap.idea).toEqual(IDEA)
    expect(snap.worldComplete).toBe(true)
    expect(snap.protagonistNamed).toBe(true)
    expect(snap.antagonistNamed).toBe(true)
    expect(snap.frameworkChosen).toBe(true)
    expect(snap.volumesPlanned).toBe(true)
    expect(snap.firstChapterReady).toBe(true)
  })

  it("collectProjectSnapshot 数据源全挂 → 保守全 false（不伪报完备）", async () => {
    mockLoadWorldBlueprint.mockRejectedValue(new Error("boom"))
    mockListEntityFiles.mockRejectedValue(new Error("boom"))
    mockListDirectory.mockRejectedValue(new Error("boom"))
    mockListSnapshots.mockRejectedValue(new Error("boom"))
    const snap = await collectProjectSnapshot("/proj", IDEA)
    expect(snap.worldComplete).toBe(false)
    expect(snap.protagonistNamed).toBe(false)
    expect(snap.antagonistNamed).toBe(false)
    expect(snap.frameworkChosen).toBe(false)
    expect(snap.volumesPlanned).toBe(false)
    expect(snap.firstChapterReady).toBe(false)
  })

  it("collectProjectSnapshot 防御分支：无 layers 蓝图/反斜杠路径/负号与零号快照", async () => {
    mockLoadWorldBlueprint.mockResolvedValue({} as unknown as WorldBlueprint)
    mockListEntityFiles.mockResolvedValue([{ name: "主角", path: "wiki\\entities\\characters\\主角.md" }])
    mockListDirectory.mockResolvedValue([
      { name: "a.md", path: "p/wiki/outlines/a.md", is_dir: false },
      { name: "笔记.txt", path: "p/wiki/outlines/笔记.txt", is_dir: false },
    ])
    mockListSnapshots.mockResolvedValue([-1, 0])
    const snap = await collectProjectSnapshot("/proj", IDEA)
    expect(snap.worldComplete).toBe(false)
    expect(snap.protagonistNamed).toBe(true)
    expect(snap.antagonistNamed).toBe(false)
    expect(snap.frameworkChosen).toBe(true)
    expect(snap.volumesPlanned).toBe(false)
    // 0 不是正章快照（大纲快照为负号），首章未就绪
    expect(snap.firstChapterReady).toBe(false)
  })

  it("collectProjectSnapshot 支持单文件多卷大纲判定 volumesPlanned (#153)", async () => {
    const fsMod = await import("@/commands/fs")
    const mockRead = vi.mocked(fsMod.readFile)
    mockListDirectory.mockResolvedValueOnce([
      { name: "master-outline.md", path: "p/wiki/outlines/master-outline.md", is_dir: false },
    ])
    mockRead.mockResolvedValueOnce("# 总大纲\n\n## 第一卷 潜龙入渊\n剧情...\n\n## 第二卷 风起青萍\n剧情...\n")

    const snap = await collectProjectSnapshot("/proj", IDEA)
    expect(snap.frameworkChosen).toBe(true)
    expect(snap.volumesPlanned).toBe(true)

    // 单文件仅含单一卷标题不算多卷
    mockListDirectory.mockResolvedValueOnce([
      { name: "single-vol.md", path: "p/wiki/outlines/single-vol.md", is_dir: false },
    ])
    mockRead.mockResolvedValueOnce("# 第一卷\n## 第一卷 细纲\n仅有单卷。")
    const singleVolSnap = await collectProjectSnapshot("/proj", IDEA)
    expect(singleVolSnap.frameworkChosen).toBe(true)
    expect(singleVolSnap.volumesPlanned).toBe(false)
  })

  it("Issue #184 F-07: single-file outline recognizes list/bold volume headings and deduplicates Chinese vs Arabic numerals", async () => {
    const fsMod = await import("@/commands/fs")
    const mockRead = vi.mocked(fsMod.readFile)
    const outlineEntry = [{ name: "outline.md", path: "p/wiki/outlines/outline.md", is_dir: false }]

    // 1) 无序列表项 (- 第1卷 / - 第2卷)
    mockListDirectory.mockResolvedValueOnce(outlineEntry)
    mockRead.mockResolvedValueOnce("- 第1卷 起势\n- 第2卷 破局")
    expect((await collectProjectSnapshot("/proj", IDEA)).volumesPlanned).toBe(true)

    // 2) 有序列表项 (1. 第一卷 / 2. 第二卷)
    mockListDirectory.mockResolvedValueOnce(outlineEntry)
    mockRead.mockResolvedValueOnce("1. 第一卷 起势\n2. 第二卷 破局")
    expect((await collectProjectSnapshot("/proj", IDEA)).volumesPlanned).toBe(true)

    // 3) 加粗标题 (**第1卷** / **第十二卷**)
    mockListDirectory.mockResolvedValueOnce(outlineEntry)
    mockRead.mockResolvedValueOnce("**第1卷** 起势\n**第十二卷** 终局")
    expect((await collectProjectSnapshot("/proj", IDEA)).volumesPlanned).toBe(true)

    // 4) 中英文/阿拉伯数字同卷去重：第一卷 + 第1卷 + **卷一** + Volume 1 均归一为 1 -> 单卷 false
    mockListDirectory.mockResolvedValueOnce(outlineEntry)
    mockRead.mockResolvedValueOnce("# 第一卷\n- 第1卷 细纲\n**卷一** 摘要\n1. Volume 1")
    expect((await collectProjectSnapshot("/proj", IDEA)).volumesPlanned).toBe(false)

    // 5) 两位/百位中文数字归一去重与多卷识别
    mockListDirectory.mockResolvedValueOnce(outlineEntry)
    mockRead.mockResolvedValueOnce("## 第二十三卷\n- 第23卷 补注")
    expect((await collectProjectSnapshot("/proj", IDEA)).volumesPlanned).toBe(false)

    mockListDirectory.mockResolvedValueOnce(outlineEntry)
    mockRead.mockResolvedValueOnce("- **第九十九卷**\n- **第一百卷**")
    expect((await collectProjectSnapshot("/proj", IDEA)).volumesPlanned).toBe(true)
  })

  it("tryAdvanceDirectorFromProject 全绿 → 推进 idea 阶段", async () => {
    mockLoadWorldBlueprint.mockResolvedValue(COMPLETE_BP)
    mockListEntityFiles.mockResolvedValue([
      { name: "主角", path: "wiki/entities/characters/主角.md" },
      { name: "对手", path: "wiki/entities/characters/对手.md" },
    ])
    mockListDirectory.mockResolvedValue([
      { name: "a.md", path: "p/wiki/outlines/a.md", is_dir: false },
      { name: "b.md", path: "p/wiki/outlines/b.md", is_dir: false },
    ])
    mockListSnapshots.mockResolvedValue([1])
    const state = createDirectorPipeline()
    const out = await tryAdvanceDirectorFromProject("/proj", state, IDEA)
    expect(out.advanced).toBe(true)
    expect(out.completed).toBe(false)
    expect(out.state.currentPhase).toBe("world")
    expect(out.blockedReason).toBeUndefined()
    expect(mockLoadWorldBlueprint).toHaveBeenCalledWith("/proj")
  })

  it("tryAdvanceDirectorFromProject 快照缺口 → 不推进 + gap", async () => {
    const state = createDirectorPipeline()
    const out = await tryAdvanceDirectorFromProject("/proj", state, { title: "", genre: "悬疑", coreConflict: "c" })
    expect(out.advanced).toBe(false)
    expect(out.gap).toBe("请先填写书名")
    expect(out.state.statuses.idea).toBe("failed")
  })

  it("tryAdvanceDirectorFromProject 显式 blueprint 覆盖持久化（门控以显式值为准）", async () => {
    // 磁盘蓝图完备，但显式传入空蓝图 → 门控仍按显式值判 world 未过门
    mockLoadWorldBlueprint.mockResolvedValue(COMPLETE_BP)
    mockListEntityFiles.mockResolvedValue([
      { name: "主角", path: "wiki/entities/characters/主角.md" },
      { name: "对手", path: "wiki/entities/characters/对手.md" },
    ])
    mockListDirectory.mockResolvedValue([
      { name: "a.md", path: "p/wiki/outlines/a.md", is_dir: false },
      { name: "b.md", path: "p/wiki/outlines/b.md", is_dir: false },
    ])
    mockListSnapshots.mockResolvedValue([1])
    const state = createDirectorPipeline()
    const emptyBp = createEmptyWorldBlueprint("都市")
    // 第一步：idea 过门
    const first = await tryAdvanceDirectorFromProject("/proj", state, IDEA, emptyBp)
    expect(first.advanced).toBe(true)
    expect(first.state.currentPhase).toBe("world")
    // 第二步：world 被显式空蓝图挡住（磁盘完备也不顶替显式值）
    const out = await tryAdvanceDirectorFromProject("/proj", first.state, IDEA, emptyBp)
    expect(out.advanced).toBe(false)
    expect(out.blockedReason).toContain("世界骨架未完备")
    expect(out.gap).toContain("世界蓝图校验")
  })
})

describe("director-orchestrator 收尾补齐（战役收尾轮）", () => {
  const IDEA2 = { title: "雾都侦探", genre: "悬疑", coreConflict: "连环失踪案与旧案关联" }

  it("phaseGapHint idea 三要素齐全仍在 idea 阶段 → 通用缺口文案", () => {
    // 三个 trim 均非空时落到 line 176 通用分支（前三个 if 全 false）
    expect(phaseGapHint("idea", FULL_SNAPSHOT)).toBe("开书立意信息不完整")
  })

  it("phaseGapHint outline 已选型未规划分卷 → 分卷缺口文案", () => {
    // frameworkChosen=true 跳过 line 183 真分支，落到 line 184
    expect(phaseGapHint("outline", FULL_SNAPSHOT)).toBe("分卷尚未规划")
  })

  it("loadDirectorState 磁盘存在合法 JSON → 直接复原（覆盖 line 200 成功分支）", async () => {
    const fsMod = await import("@/commands/fs")
    const mockRead = vi.mocked(fsMod.readFile)
    const state = createDirectorPipeline()
    const payload = JSON.stringify({ ...state, currentPhase: "world" })
    mockRead.mockResolvedValueOnce(payload)
    const loaded = await loadDirectorState("/proj")
    expect(loaded.currentPhase).toBe("world")
    // 可观测行为：复原的状态可继续推进（非全新管线）
    expect(loaded.statuses).toBeDefined()

    // DEF-W2-016: 非 ENOENT 或损坏 JSON 必须 fail-closed 抛错
    mockRead.mockRejectedValueOnce(new Error("EACCES: denied"))
    await expect(loadDirectorState("/proj")).rejects.toThrow(/EACCES/)
    mockRead.mockResolvedValueOnce("{corrupt")
    await expect(loadDirectorState("/proj")).rejects.toThrow(/导演状态文件损坏/)
  })

  it("tryAdvanceDirectorFromProject 未传 blueprint 且磁盘加载失败 → catch 回退 null 继续推进", async () => {
    // line 158 箭头 `() => null`：外层 loadWorldBlueprint reject 时经 catch 回退。
    // 注意 tryAdvance 内部先调 collectProjectSnapshot（line 54 亦调 load），两次调用均需拒绝
    // 才能命中外层 catch，故此处用 mockRejectedValue（非 Once）覆盖两次。
    mockLoadWorldBlueprint.mockRejectedValue(new Error("ENOENT"))
    mockListEntityFiles.mockResolvedValue([])
    mockListDirectory.mockResolvedValue([])
    mockListSnapshots.mockResolvedValue([])
    const state = createDirectorPipeline()
    const out = await tryAdvanceDirectorFromProject("/proj", state, IDEA2)
    // 磁盘蓝图缺失 → snapshot.worldComplete=false，但 idea 阶段仍应推进（blueprint=null 不挡 idea）
    expect(mockLoadWorldBlueprint).toHaveBeenCalledWith("/proj")
    expect(out.state.currentPhase).toBe("world")
    expect(out.advanced).toBe(true)
    mockLoadWorldBlueprint.mockResolvedValue(null)
  })

  it("R2-W02：firstChapterReady 兼容非空非 partial 草稿摘要与 wiki/chapters 正式章，listChapterDraftSummaries 异常 warn 降级 false", async () => {
    mockListEntityFiles.mockResolvedValue([])
    mockListSnapshots.mockResolvedValue([])
    mockListDirectory.mockResolvedValue([])
    mockLoadWorldBlueprint.mockResolvedValue(null)

    // 1) 非空非 partial 草稿摘要（零正文泄露至 W2 导演区） → firstChapterReady = true
    mockListChapterDraftSummaries.mockResolvedValueOnce([
      { id: "d1", chapterName: "第1章", hasContent: true, contentLength: 4, createdAt: 1, status: "draft" },
    ])
    expect((await collectProjectSnapshot("/proj", IDEA2)).firstChapterReady).toBe(true)

    // 2) partial / 空内容 / failed 草稿均不算就绪
    mockListChapterDraftSummaries.mockResolvedValueOnce([
      { id: "d2", chapterName: "第1章", hasContent: true, contentLength: 2, createdAt: 1, status: "draft", partial: true },
      { id: "d3", chapterName: "第1章", hasContent: false, contentLength: 0, createdAt: 1, status: "draft" },
      { id: "d4", chapterName: "第1章", hasContent: true, contentLength: 4, createdAt: 1, status: "failed" },
    ])
    expect((await collectProjectSnapshot("/proj", IDEA2)).firstChapterReady).toBe(false)

    // 3) listChapterDraftSummaries 抛错 → warn 降级 false
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      mockListChapterDraftSummaries.mockRejectedValueOnce(new Error("draft io error"))
      expect((await collectProjectSnapshot("/proj", IDEA2)).firstChapterReady).toBe(false)
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("listChapterDraftSummaries failed"))
    } finally {
      warnSpy.mockRestore()
    }

    // 4) wiki/chapters 下非草稿 .md（兼容反斜杠路径）→ firstChapterReady = true；草稿后缀不触发
    mockListChapterDraftSummaries.mockResolvedValue([])
    mockListDirectory.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { name: "chapter-001-去AI味稿.md", path: "p\\wiki\\chapters\\chapter-001-去AI味稿.md", is_dir: false },
    ])
    expect((await collectProjectSnapshot("/proj", IDEA2)).firstChapterReady).toBe(false)

    mockListDirectory.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { name: "chapter-001.md", path: "p\\wiki\\chapters\\chapter-001.md", is_dir: false },
    ])
    expect((await collectProjectSnapshot("/proj", IDEA2)).firstChapterReady).toBe(true)
  })

  it("R2：collectProjectSnapshot 兼容 QM/chapters 正式章、与 wiki/chapters 按路径去重且单目录异常优雅降级", async () => {
    mockListEntityFiles.mockResolvedValue([])
    mockListSnapshots.mockResolvedValue([])
    mockLoadWorldBlueprint.mockResolvedValue(null)
    mockListChapterDraftSummaries.mockResolvedValue([])
    mockListDirectory.mockReset()
    mockListDirectory.mockResolvedValue([])

    // 1) wiki/chapters 为空，QM/chapters 有正式章 → firstChapterReady = true
    mockListDirectory
      .mockResolvedValueOnce([]) // outlines
      .mockResolvedValueOnce([]) // wiki/chapters
      .mockResolvedValueOnce([
        { name: "chapter-001.md", path: "/proj/QM/chapters/chapter-001.md", is_dir: false },
      ]) // QM/chapters
    expect((await collectProjectSnapshot("/proj", IDEA2)).firstChapterReady).toBe(true)

    // 2) QM/chapters 仅有草稿后缀 → firstChapterReady = false
    mockListDirectory
      .mockResolvedValueOnce([]) // outlines
      .mockResolvedValueOnce([]) // wiki/chapters
      .mockResolvedValueOnce([
        { name: "chapter-001-去AI味稿.md", path: "/proj/QM/chapters/chapter-001-去AI味稿.md", is_dir: false },
      ])
    expect((await collectProjectSnapshot("/proj", IDEA2)).firstChapterReady).toBe(false)

    // 3) QM/chapters 列表抛错 → warn 降级，不影响 wiki/chapters 正式章命中
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      mockListDirectory
        .mockResolvedValueOnce([]) // outlines
        .mockResolvedValueOnce([
          { name: "chapter-002.md", path: "/proj/wiki/chapters/chapter-002.md", is_dir: false },
        ])
        .mockRejectedValueOnce(new Error("QM dir missing"))
      expect((await collectProjectSnapshot("/proj", IDEA2)).firstChapterReady).toBe(true)
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("listDirectory(QM/chapters) failed"))
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("#139.P2c: 拒绝仅有 frontmatter/标题/待补充的过期占位桩文件过阶段门", async () => {
    const fsMod = await import("@/commands/fs")
    const mockRead = vi.mocked(fsMod.readFile)
    mockListEntityFiles.mockResolvedValueOnce([
      { name: "主角.md", path: "/proj/wiki/entities/characters/主角.md" },
    ])
    mockListDirectory.mockResolvedValueOnce([
      { name: "00-outline.md", path: "/proj/wiki/outlines/00-outline.md", is_dir: false },
    ])
    mockRead.mockResolvedValueOnce("---\ntype: character\ntitle: 主角\n---\n# 主角\n\n待补充\n")
    mockRead.mockResolvedValueOnce("---\ntype: outline\ntitle: 总大纲\n---\n# 总大纲\n")

    const snap = await collectProjectSnapshot("/proj", IDEA2)
    expect(snap.protagonistNamed).toBe(false)
    expect(snap.frameworkChosen).toBe(false)
  })
})
