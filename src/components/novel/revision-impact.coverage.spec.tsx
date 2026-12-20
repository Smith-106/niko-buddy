// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { FileNode } from "@/types/wiki"
import type { CanonFact } from "@/lib/novel/canon"
import type { OutlineModelLoadResult } from "@/lib/novel/director"
import { setupDomGlobals } from "@/test-helpers/component-test-utils"
import {
  extractSuggestedChapterEntities,
  formatReplanChecklistMarkdown,
  parseCustomTerms,
  runRevisionImpactSimulation,
  type RevisionImpactBundle,
} from "./revision-impact-model"

const mocks = vi.hoisted(() => ({
  project: { name: "测试长篇", path: "/book" } as { name: string; path: string } | null,
  dataVersion: 1,
  isTauri: false,
  setActiveView: vi.fn(),
  setSelectedFile: vi.fn(),
  listDirectory: vi.fn<(path: string) => Promise<FileNode[]>>(),
  readFile: vi.fn<(path: string) => Promise<string>>(),
  findChapterFileByNumber: vi.fn<(projectPath: string, chapter: number) => Promise<string | null>>(),
  loadOutlineModel: vi.fn<(projectPath: string) => Promise<OutlineModelLoadResult>>(),
  loadForeshadowingTracker: vi.fn(),
  loadSubplotBoard: vi.fn(),
  loadCharacterStates: vi.fn(),
  loadResourceLedger: vi.fn(),
  queryCanonEdges: vi.fn<(projectPath: string, opts: Record<string, unknown>) => Promise<CanonFact[]>>(),
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: (sel: (s: Record<string, unknown>) => unknown) =>
    sel({
      project: mocks.project,
      dataVersion: mocks.dataVersion,
      setActiveView: mocks.setActiveView,
      setSelectedFile: mocks.setSelectedFile,
    }),
}))

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
    isTauri: () => mocks.isTauri,
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    listDirectory: (path: string) => mocks.listDirectory(path),
    readFile: (path: string) => mocks.readFile(path),
  }
})

vi.mock("@/lib/novel/canon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon")>()
  return {
    ...actual,
    loadSubplotBoard: (projectPath: string) => mocks.loadSubplotBoard(projectPath),
    queryCanonEdges: (projectPath: string, opts: Record<string, unknown>) =>
      mocks.queryCanonEdges(projectPath, opts),
  }
})
vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    findChapterFileByNumber: (projectPath: string, chapter: number) =>
      mocks.findChapterFileByNumber(projectPath, chapter),
  }
})
vi.mock("@/lib/novel/character", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/character")>()
  return {
    ...actual,
    loadCharacterStates: (projectPath: string) => mocks.loadCharacterStates(projectPath),
  }
})
vi.mock("@/lib/novel/director", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/director")>()
  return {
    ...actual,
    loadOutlineModel: (projectPath: string) => mocks.loadOutlineModel(projectPath),
  }
})
vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    loadForeshadowingTracker: (projectPath: string) => mocks.loadForeshadowingTracker(projectPath),
    loadResourceLedger: (projectPath: string) => mocks.loadResourceLedger(projectPath),
  }
})

import { RevisionImpactView } from "./revision-impact-view"

setupDomGlobals()

function makeRichBundle(): RevisionImpactBundle {
  return {
    chapters: [
      {
        chapterNumber: 1,
        title: "第一章 签约",
        path: "/book/wiki/chapters/ch1.md",
        content: "林渊在城北档案馆签下灵脉合同，开启追查灵脉合同真相的暗线，触发灵脉合同隐藏条款。",
      },
      {
        chapterNumber: 2,
        title: "第二章 伏杀",
        path: "/book/wiki/chapters/ch2.md",
        content: "周恒追击林渊并抢夺灵脉合同，发现黑塔坐标。",
      },
      {
        chapterNumber: 3,
        title: "第三章 仲裁",
        path: "/book/wiki/chapters/ch3.md",
        content: "道契司启动仲裁庭。",
      },
      {
        chapterNumber: 4,
        title: "第四章 平静日常",
        path: "/book/wiki/chapters/ch4.md",
        content: "完全无关的市集游览。",
      },
    ],
    outlineChapters: [
      {
        id: "v01c001",
        volume: 1,
        chapter: 1,
        title: "签约",
        pov: "林渊",
        arc: "起势篇",
        entities: ["林渊", "灵脉合同"],
        foreshadow: { plant: ["fs-1"], payoff: [] },
        constraints: [],
        prose: { goal: "签约", scenes: ["档案馆"], emotion: "紧张" },
        updatedAt: "2026-12-10",
      },
      {
        id: "v01c002",
        volume: 1,
        chapter: 2,
        title: "伏杀",
        pov: "林渊",
        arc: "起势篇",
        entities: ["林渊", "周恒", "灵脉合同"],
        foreshadow: { plant: [], payoff: [] },
        constraints: ["不能暴露甲方"],
        prose: { goal: "周恒抢夺灵脉合同", scenes: ["雨夜伏杀"], emotion: "压迫" },
        updatedAt: "2026-12-10",
      },
      {
        id: "v01c003",
        volume: 1,
        chapter: 3,
        title: "仲裁",
        pov: "林渊",
        arc: "起势篇",
        entities: ["道契司"],
        foreshadow: { plant: [], payoff: [] },
        constraints: [],
        prose: { goal: "仲裁庭审核黑塔线索", scenes: ["对峙"], emotion: "反转" },
        updatedAt: "2026-12-10",
      },
      {
        id: "v01c005",
        volume: 1,
        chapter: 5,
        title: "",
        pov: "苏七",
        arc: "",
        entities: ["孤影令牌"],
        foreshadow: { plant: [], payoff: [] },
        constraints: [],
        prose: { goal: "寻找孤影令牌", scenes: [], emotion: "" },
        updatedAt: "2026-12-10",
      },
    ],
    foreshadows: [
      {
        id: "fs-1",
        name: "灵脉合同隐藏条款",
        description: "城北档案馆副本藏有甲方真名",
        status: "planted",
        plantedChapter: 1,
        advancedChapters: [2],
        resolvedChapter: 3,
        relatedCharacters: ["林渊"],
        relatedEvents: [],
        notes: "",
      },
      {
        id: "fs-2",
        name: "黑塔密匙",
        description: "与黑塔坐标相关",
        status: "planted",
        plantedChapter: 1,
        advancedChapters: [],
        relatedCharacters: ["周恒"],
        relatedEvents: [],
        notes: "",
      },
    ],
    subplots: [
      {
        id: "sp-1",
        title: "追查灵脉合同真相",
        summary: "围绕灵脉合同展开调查",
        status: "active",
        startChapter: 1,
        lastSeenChapter: 2,
        targetResolutionChapter: 3,
        relatedCharacters: ["林渊", "周恒"],
        progress: ["第2章发现破绽"],
        notes: "关联黑塔",
      },
    ],
    characters: [
      {
        characterName: "林渊",
        currentLocation: "城北档案馆",
        status: "alive",
        equipment: ["灵脉合同"],
        abilities: [],
        relationships: {},
        lastUpdatedChapter: 2,
        lastUpdatedAt: "2026-12-10",
      },
      {
        characterName: "甲", // 单字名应被 extractSuggestedChapterEntities 过滤
        currentLocation: "",
        status: "alive",
        equipment: [],
        abilities: [],
        relationships: {},
        lastUpdatedChapter: 1,
        lastUpdatedAt: "2026-12-10",
      },
    ],
    resources: [
      {
        item: "灵脉合同",
        currentHolder: "林渊",
        acquiredChapter: 1,
        transferredFrom: "城北档案馆",
        transferHistory: [
          { fromChapter: 2, fromHolder: "城北档案馆", toHolder: "林渊", evidence: "签约取得" },
        ],
        currentBalance: 1,
        unit: "份",
      },
      {
        item: "星辉石",
        currentHolder: "苏七",
        acquiredChapter: 3,
        transferHistory: [],
      },
    ],
    canonEdges: [
      {
        id: "edge-1",
        source_id: "林渊",
        target_id: "灵脉合同",
        predicate: "持有",
        edge_kind: "attribute",
      },
      {
        id: "edge-world",
        source_id: "天道法典",
        target_id: "禁区规则",
        predicate: "约束",
        edge_kind: "world_fact",
      },
    ],
  }
}

describe("revision-impact-model 全面分支与边界覆盖", () => {
  it("parseCustomTerms 与 extractSuggestedChapterEntities 覆盖空白、去重、短名过滤与 limit 截断", () => {
    expect(parseCustomTerms("  , ;\n\r  ")).toEqual([])
    expect(parseCustomTerms("Alpha, alpha; BETA、beta，Gamma；\nDelta")).toEqual([
      "Alpha",
      "BETA",
      "Gamma",
      "Delta",
    ])

    const bundle = makeRichBundle()
    expect(extractSuggestedChapterEntities("   ", bundle)).toEqual([])
    // 正文包含字符"甲"但长度 < 2 被过滤；且 limit=2 生效
    const limited = extractSuggestedChapterEntities(
      "甲与林渊签下灵脉合同，触发灵脉合同隐藏条款并开启追查灵脉合同真相",
      bundle,
      2,
    )
    expect(limited).toHaveLength(2)
    expect(limited).not.toContain("甲")

    // 不限制时覆盖 character + foreshadow + subplot + resource，且去重
    const allSuggested = extractSuggestedChapterEntities(
      "林渊签下灵脉合同，触发灵脉合同隐藏条款，推进追查灵脉合同真相，拾取星辉石",
      bundle,
      16,
    )
    expect(allSuggested).toEqual(["林渊", "灵脉合同隐藏条款", "追查灵脉合同真相", "灵脉合同", "星辉石"])
  })

  it("runRevisionImpactSimulation 覆盖低/中/高风险、大纲独有章、资源/伏笔/支线/正史世界法则升档、章节编辑模式", () => {
    const bundle = makeRichBundle()

    // 1. 零命中 -> low 风险，空 replan checklist
    const emptyReport = runRevisionImpactSimulation(bundle, {
      mode: "setting_term",
      sourceChapterNumber: 1,
      editedDraftText: "",
      customTerms: [],
      maxReplanChapters: 5,
    })
    expect(emptyReport.riskLevel).toBe("low")
    expect(emptyReport.rippleChapters).toEqual([])
    expect(emptyReport.totalChaptersAfterSource).toBe(4)

    // 2. 仅命中 outline-only 第 5 章（无 doc，空 title 走 #5，单个 outline 信号、单个实体 -> chapterRisk=low，总风险升至 medium）
    const outlineOnlyReport = runRevisionImpactSimulation(bundle, {
      mode: "setting_term",
      sourceChapterNumber: 1,
      editedDraftText: "",
      customTerms: ["孤影令牌"],
      maxReplanChapters: 5,
    })
    expect(outlineOnlyReport.rippleChapters).toHaveLength(1)
    expect(outlineOnlyReport.rippleChapters[0]?.chapterNumber).toBe(5)
    expect(outlineOnlyReport.rippleChapters[0]?.title).toBe("#5")
    expect(outlineOnlyReport.rippleChapters[0]?.signalKinds).toEqual(["outline"])
    expect(outlineOnlyReport.rippleChapters[0]?.riskLevel).toBe("medium")
    expect(outlineOnlyReport.riskLevel).toBe("medium")

    // 3. 命中 world_fact 正史边（无下游章节命中）-> effectiveRisk 升至 high
    const worldFactReport = runRevisionImpactSimulation(bundle, {
      mode: "setting_term",
      sourceChapterNumber: 1,
      editedDraftText: "",
      customTerms: ["天道法典"],
      maxReplanChapters: 5,
    })
    expect(worldFactReport.impact.affectedEdges.some((e) => e.id === "edge-world")).toBe(true)
    expect(worldFactReport.riskLevel).toBe("high")

    // 4. 仅命中资源（星辉石在 ch3 acquiredChapter）-> 触发 resource 信号
    const resourceReport = runRevisionImpactSimulation(bundle, {
      mode: "setting_term",
      sourceChapterNumber: 1,
      editedDraftText: "",
      customTerms: ["星辉石"],
      maxReplanChapters: 5,
    })
    expect(resourceReport.impactedResources.map((r) => r.item)).toEqual(["星辉石"])
    expect(resourceReport.rippleChapters[0]?.signalKinds).toContain("resource")
    expect(resourceReport.rippleChapters[0]?.resourceNames).toEqual(["星辉石"])

    // 5. chapter_edit 模式真实删改（删除灵脉合同），触发 prose + outline + foreshadowing + subplot + resource（高风险）
    const editReport = runRevisionImpactSimulation(bundle, {
      mode: "chapter_edit",
      sourceChapterNumber: 1,
      editedDraftText: "林渊在城北档案馆独自离开。",
      customTerms: ["灵脉合同"],
      maxReplanChapters: 10,
    })
    expect(editReport.riskLevel).toBe("high")
    const ch2 = editReport.rippleChapters.find((c) => c.chapterNumber === 2)
    expect(ch2?.signalKinds).toContain("prose")
    expect(ch2?.signalKinds).toContain("outline")
    expect(ch2?.signalKinds).toContain("foreshadowing")
    expect(ch2?.signalKinds).toContain("subplot")
    expect(ch2?.signalKinds).toContain("resource")
    expect(ch2?.riskLevel).toBe("high")

    // 6. chapter_edit 正文未变但提供 customTerms -> fallbackToTerms=true 且命中下游与 arc 边升档
    const arcBundle: RevisionImpactBundle = {
      ...bundle,
      canonEdges: [
        ...bundle.canonEdges,
        { id: "edge-arc", source_id: "终局秘境", target_id: "青云宗", predicate: "覆灭", edge_kind: "arc" },
      ],
    }
    const unchangedFallback = runRevisionImpactSimulation(arcBundle, {
      mode: "chapter_edit",
      sourceChapterNumber: 1,
      editedDraftText: bundle.chapters[0]!.content,
      customTerms: ["终局秘境"],
      maxReplanChapters: 5,
    })
    expect(unchangedFallback.riskLevel).toBe("high")

    // 7. sourceChapterNumber 不存在于 bundle.chapters 且无改动
    const missingSourceReport = runRevisionImpactSimulation(bundle, {
      mode: "chapter_edit",
      sourceChapterNumber: 99,
      editedDraftText: "",
      customTerms: [],
      maxReplanChapters: 5,
    })
    expect(missingSourceReport.totalChaptersAfterSource).toBe(0)
    expect(missingSourceReport.rippleChapters).toEqual([])

    // 7. formatReplanChecklistMarkdown 同时覆盖 replan_outline 与 recheck_continuity 及空标题
    const syntheticReport = {
      ...editReport,
      replanDraft: {
        ...editReport.replanDraft,
        items: [
          {
            chapterNumber: 2,
            title: "伏杀",
            action: "replan_outline" as const,
            reason: "high risk",
            affectedEntities: ["灵脉合同"],
            suggestedPrompts: [],
          },
          {
            chapterNumber: 5,
            title: "",
            action: "recheck_continuity" as const,
            reason: "check",
            affectedEntities: ["孤影令牌"],
            suggestedPrompts: [],
          },
        ],
      },
    }
    const md = formatReplanChecklistMarkdown(syntheticReport, 1, {
      heading: "Impact Report",
      riskLabel: "Risk",
      affectedEntitiesLabel: "Entities",
      actionReplan: "Replan",
      actionRecheck: "Recheck",
      draftNotice: "Draft Only",
      chapterPrefix: "Ch.",
    })
    expect(md).toContain("- [ ] Ch.2 伏杀 [Replan]")
    expect(md).toContain("- [ ] Ch.5 [Recheck]")
  })
})

describe("RevisionImpactView 交互、默认加载器、剪贴板与键盘导航全覆盖", () => {
  const originalClipboard = navigator.clipboard

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.project = { name: "测试长篇", path: "/book" }
    mocks.dataVersion = 1
    mocks.isTauri = false
    mocks.listDirectory.mockResolvedValue([])
    mocks.readFile.mockResolvedValue("")
    mocks.findChapterFileByNumber.mockResolvedValue("/book/wiki/chapters/ch2.md")
    mocks.loadOutlineModel.mockResolvedValue({ model: null, migratedFrom: null })
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [] })
    mocks.loadSubplotBoard.mockResolvedValue({ items: [] })
    mocks.loadCharacterStates.mockResolvedValue({ characters: [], lastUpdated: "" })
    mocks.loadResourceLedger.mockResolvedValue({ entries: [], lastUpdated: "" })
    mocks.queryCanonEdges.mockResolvedValue([])
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    Object.defineProperty(navigator, "clipboard", {
      value: originalClipboard,
      configurable: true,
      writable: true,
    })
  })

  it("覆盖默认 bundle 加载器：Tauri 正史边映射、章节扫描含可读/不可读/草稿/非章过滤、非 Tauri 与部分失败降级", async () => {
    mocks.isTauri = true
    mocks.listDirectory.mockResolvedValue([
      { name: "ch1-draft.md", path: "/book/wiki/chapters/ch1-draft.md", is_dir: false },
      { name: "notes.md", path: "/book/wiki/chapters/notes.md", is_dir: false },
      { name: "第2章 暗潮.md", path: "/book/wiki/chapters/第2章 暗潮.md", is_dir: false },
      { name: "第1章 初遇.md", path: "/book/wiki/chapters/第1章 初遇.md", is_dir: false },
      { name: "第3章 损坏.md", path: "/book/wiki/chapters/第3章 损坏.md", is_dir: false },
    ])
    mocks.readFile.mockImplementation(async (p: string) => {
      if (p.includes("第1章")) return "林渊获得灵玉。"
      if (p.includes("第2章")) return "林渊使用灵玉抵御敌人。"
      throw new Error("corrupt chapter")
    })
    mocks.loadOutlineModel.mockResolvedValue({
      model: {
        schemaVersion: 2,
        updatedAt: "2026-12-11",
        volumes: [
          {
            number: 1,
            title: "第一卷",
            arc: "",
            chapters: [
              {
                id: "v01c002",
                volume: 1,
                chapter: 2,
                title: "暗潮",
                pov: "林渊",
                arc: "",
                entities: ["林渊", "灵玉"],
                foreshadow: { plant: [], payoff: [] },
                constraints: [],
                prose: { goal: "御敌", scenes: [], emotion: "" },
                updatedAt: "2026-12-11",
              },
            ],
          },
        ],
      },
      migratedFrom: null,
    })
    mocks.queryCanonEdges.mockResolvedValue([
      {
        id: "cf-1",
        sourceId: "林渊",
        targetId: "灵玉",
        predicate: "持有",
        edgeKind: "attribute",
        validAt: 1,
        invalidAt: null,
        referenceTime: 1,
        revealedAt: 1,
        confidence: 0.9,
        sourceChapter: 1,
        beatLabel: "开篇",
        beatHit: true,
        archived: false,
      },
      {
        id: "cf-2",
        sourceId: "林渊",
        targetId: "青云宗",
        predicate: "归属",
        edgeKind: "world_fact",
        archived: false,
      },
    ])

    const { rerender } = render(<RevisionImpactView />)

    await waitFor(() => {
      const sel = screen.getByTestId("revision-impact-chapter-select") as HTMLSelectElement
      expect(sel.options.length).toBe(2)
    })

    // 搜索灵玉 -> 命中第 2 章与 cf-1 正史边
    fireEvent.change(screen.getByTestId("revision-impact-terms-input"), { target: { value: "灵玉" } })
    expect(screen.getByTestId("ripple-chapter-card-2")).toBeTruthy()
    fireEvent.click(screen.getByTestId("revision-impact-tab-canon"))
    expect(screen.getByText("持有")).toBeTruthy()

    // 切换到非 Tauri 且所有加载器抛错/失败 -> 优雅降级为空 bundle，渲染数字输入框
    mocks.isTauri = false
    mocks.listDirectory.mockRejectedValue(new Error("no chapters dir"))
    mocks.loadOutlineModel.mockRejectedValue(new Error("outline err"))
    mocks.loadForeshadowingTracker.mockRejectedValue(new Error("fs err"))
    mocks.loadSubplotBoard.mockRejectedValue(new Error("sp err"))
    mocks.loadCharacterStates.mockRejectedValue(new Error("char err"))
    mocks.loadResourceLedger.mockRejectedValue(new Error("res err"))
    mocks.project = { name: "空书", path: "/book-empty" }
    rerender(<RevisionImpactView />)

    await waitFor(() => expect(screen.getByTestId("revision-impact-chapter-input")).toBeTruthy())
    const numInput = screen.getByTestId("revision-impact-chapter-input") as HTMLInputElement
    fireEvent.change(numInput, { target: { value: "3" } })
    expect(numInput.value).toBe("3")
    fireEvent.change(numInput, { target: { value: "0" } })
    expect(numInput.value).toBe("1")
  })

  it("覆盖模式切换、实体芯片增删模拟、选章、刷新、加载错误、tab 键盘导航与跨视图跳转", async () => {
    const bundle = makeRichBundle()
    const loader = vi
      .fn<(path: string) => Promise<RevisionImpactBundle>>()
      .mockRejectedValueOnce(new Error("bundle-failed"))
      .mockResolvedValue(bundle)

    render(<RevisionImpactView bundleLoader={loader} />)

    await waitFor(() => expect(screen.getByTestId("revision-impact-load-error")).toBeTruthy())
    expect(screen.getByTestId("revision-impact-load-error").textContent).toContain("bundle-failed")

    // 点击刷新恢复正常
    await act(async () => {
      fireEvent.click(screen.getByTestId("revision-impact-refresh"))
    })
    await waitFor(() => expect(screen.getByTestId("revision-impact-chapter-select")).toBeTruthy())
    expect(screen.queryByTestId("revision-impact-load-error")).toBeNull()

    // setting_term 模式点击推荐实体芯片两次：添加后再移除
    const chip = screen.getByTestId("revision-impact-chip-灵脉合同")
    expect(chip.getAttribute("aria-pressed")).toBe("false")
    fireEvent.click(chip)
    expect(chip.getAttribute("aria-pressed")).toBe("true")
    expect((screen.getByTestId("revision-impact-terms-input") as HTMLInputElement).value).toContain("灵脉合同")
    fireEvent.click(chip)
    expect(chip.getAttribute("aria-pressed")).toBe("false")

    // 切换到 chapter_edit 模式：展示草稿编辑框，点击芯片从草稿中删除实体
    fireEvent.click(screen.getByTestId("revision-impact-mode-chapter"))
    const textarea = screen.getByTestId("revision-impact-draft-textarea") as HTMLTextAreaElement
    expect(textarea.value).toContain("灵脉合同")
    fireEvent.click(screen.getByTestId("revision-impact-chip-灵脉合同"))
    expect(textarea.value).not.toContain("灵脉合同")
    expect(screen.getByTestId("revision-impact-chip-灵脉合同").getAttribute("aria-pressed")).toBe("true")

    // 手动修改草稿，切回 setting_term
    fireEvent.change(textarea, { target: { value: "全新章节草稿" } })
    fireEvent.click(screen.getByTestId("revision-impact-mode-setting"))
    expect(screen.queryByTestId("revision-impact-draft-textarea")).toBeNull()

    // 切换源章至第 4 章（正文无已登记实体，触发 suggestedEntities 回退列表）
    fireEvent.change(screen.getByTestId("revision-impact-chapter-select"), { target: { value: "4" } })
    expect(screen.getByTestId("revision-impact-chip-林渊")).toBeTruthy()
    // 同项目再次刷新保持当前所选源章
    await act(async () => {
      fireEvent.click(screen.getByTestId("revision-impact-refresh"))
    })
    expect((screen.getByTestId("revision-impact-chapter-select") as HTMLSelectElement).value).toBe("4")

    // 切回第 1 章并填入关键词，触发四页签完整交互
    fireEvent.change(screen.getByTestId("revision-impact-chapter-select"), { target: { value: "1" } })
    fireEvent.change(screen.getByTestId("revision-impact-terms-input"), { target: { value: "灵脉合同" } })

    // 勾选与取消勾选已核对
    const checkBtn = screen.getByTestId("ripple-chapter-check-2")
    fireEvent.click(checkBtn)
    expect(checkBtn.getAttribute("aria-checked")).toBe("true")
    fireEvent.click(checkBtn)
    expect(checkBtn.getAttribute("aria-checked")).toBe("false")

    // Tab 键盘导航：ArrowRight / ArrowLeft / End / Home / 其它键
    const tabChapters = screen.getByTestId("revision-impact-tab-chapters")
    const tabThreads = screen.getByTestId("revision-impact-tab-threads")
    const tabCanon = screen.getByTestId("revision-impact-tab-canon")
    const tabReplan = screen.getByTestId("revision-impact-tab-replan")

    fireEvent.keyDown(tabChapters, { key: "Enter" })
    expect(tabChapters.getAttribute("aria-selected")).toBe("true")

    fireEvent.keyDown(tabChapters, { key: "ArrowRight" })
    expect(tabThreads.getAttribute("aria-selected")).toBe("true")
    // threads 面板跳转按钮
    fireEvent.click(screen.getByText("visualStudio.revisionImpact.openForeshadowingStudio"))
    expect(mocks.setActiveView).toHaveBeenCalledWith("foreshadowingMap")
    fireEvent.click(screen.getByText("visualStudio.revisionImpact.openStorylineStudio"))
    expect(mocks.setActiveView).toHaveBeenCalledWith("storylineStudio")

    fireEvent.keyDown(tabThreads, { key: "ArrowRight" })
    expect(tabCanon.getAttribute("aria-selected")).toBe("true")
    // canon 面板跳转按钮
    fireEvent.click(screen.getByText("visualStudio.revisionImpact.openCanonEditor"))
    expect(mocks.setActiveView).toHaveBeenCalledWith("canonEditor")
    fireEvent.click(screen.getByText("visualStudio.revisionImpact.openStateLedger"))
    expect(mocks.setActiveView).toHaveBeenCalledWith("stateLedger")

    fireEvent.keyDown(tabCanon, { key: "End" })
    expect(tabReplan.getAttribute("aria-selected")).toBe("true")
    // replan 面板改上限 + 跳转按钮 + 打开章节
    fireEvent.change(screen.getByTestId("revision-impact-max-replan"), { target: { value: "10" } })
    fireEvent.click(screen.getByText("visualStudio.revisionImpact.openSceneBeats"))
    expect(mocks.setActiveView).toHaveBeenCalledWith("sceneBeats")
    fireEvent.click(screen.getByText("visualStudio.revisionImpact.openFollowUp"))
    expect(mocks.setActiveView).toHaveBeenCalledWith("followUpCenter")
    fireEvent.click(screen.getAllByText("visualStudio.revisionImpact.openChapter")[0]!)
    await waitFor(() => expect(mocks.setSelectedFile).toHaveBeenCalledWith("/book/wiki/chapters/ch2.md"))

    fireEvent.keyDown(tabReplan, { key: "ArrowLeft" })
    expect(tabCanon.getAttribute("aria-selected")).toBe("true")
    fireEvent.keyDown(tabCanon, { key: "Home" })
    expect(tabChapters.getAttribute("aria-selected")).toBe("true")
  })

  it("覆盖剪贴板复制成功/定时复位/写入抛错/无 clipboard 与 openChapter 抛错分支", async () => {
    const bundle = makeRichBundle()
    const loader = vi.fn().mockResolvedValue(bundle)
    const { unmount } = render(<RevisionImpactView bundleLoader={loader} />)

    await waitFor(() => expect(loader).toHaveBeenCalledWith("/book"))
    fireEvent.change(screen.getByTestId("revision-impact-terms-input"), { target: { value: "孤影令牌" } })

    // 切到 replan 面板测试剪贴板三条分支（此时 missingChapterNum 为 null，可准确验证 copyFailed 提示）
    fireEvent.click(screen.getByTestId("revision-impact-tab-replan"))

    // 1. navigator.clipboard 缺失 -> copyFailed
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
      writable: true,
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId("revision-impact-copy-checklist"))
    })
    expect(screen.getByTestId("revision-impact-status-notice").textContent).toContain("copyFailed")

    // 2. clipboard.writeText 抛错 -> copyFailed
    const failingWrite = vi.fn().mockRejectedValue(new Error("denied"))
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: failingWrite },
      configurable: true,
      writable: true,
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId("revision-impact-copy-checklist"))
    })
    expect(failingWrite).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("revision-impact-status-notice").textContent).toContain("copyFailed")

    // 3. clipboard.writeText 成功 -> 展示 copied，连续点击清理旧定时器，1800ms 后自动复位
    vi.useFakeTimers()
    const okWrite = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: okWrite },
      configurable: true,
      writable: true,
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId("revision-impact-copy-checklist"))
    })
    expect(screen.getByTestId("revision-impact-copy-checklist").textContent).toContain("copiedChecklist")
    await act(async () => {
      fireEvent.click(screen.getByTestId("revision-impact-copy-checklist"))
    })
    act(() => {
      vi.advanceTimersByTime(1900)
    })
    expect(screen.getByTestId("revision-impact-copy-checklist").textContent).toContain("copyChecklist")

    // 切回 chapters 面板验证第 5 章没有 doc.path -> findChapterFileByNumber 返回 null 与抛错两种分支
    vi.useRealTimers()
    fireEvent.click(screen.getByTestId("revision-impact-tab-chapters"))
    mocks.findChapterFileByNumber.mockResolvedValueOnce(null)
    await act(async () => {
      fireEvent.click(screen.getByTestId("ripple-chapter-open-5"))
    })
    expect(screen.getByTestId("revision-impact-status-notice").textContent).toContain("chapterFileNotFound")

    mocks.findChapterFileByNumber.mockRejectedValueOnce(new Error("io fail"))
    await act(async () => {
      fireEvent.click(screen.getByTestId("ripple-chapter-open-5"))
    })
    expect(screen.getByTestId("revision-impact-status-notice").textContent).toContain("chapterFileNotFound")

    // 再次点击复制后立即卸载以覆盖 unmount clearTimeout
    vi.useFakeTimers()
    fireEvent.click(screen.getByTestId("revision-impact-tab-replan"))
    await act(async () => {
      fireEvent.click(screen.getByTestId("revision-impact-copy-checklist"))
    })
    unmount()
  })

  it("覆盖无项目空态与卸载/切换项目期间挂起异步响应守卫", async () => {
    mocks.project = null
    const { rerender, unmount } = render(<RevisionImpactView />)
    expect(screen.getByTestId("revision-impact-no-project")).toBeTruthy()

    // 启动加载后立刻卸载，随后 resolve/reject 均被忽略
    let resolveBundle!: (b: RevisionImpactBundle) => void
    const deferredLoader = vi.fn(
      () =>
        new Promise<RevisionImpactBundle>((r) => {
          resolveBundle = r
        }),
    )
    mocks.project = { name: "延迟书", path: "/book-delay" }
    rerender(<RevisionImpactView bundleLoader={deferredLoader} />)
    unmount()
    await act(async () => {
      resolveBundle(makeRichBundle())
    })

    // 启动 openChapter 后立即切项目，原章节查询结果被丢弃
    let resolveJump!: (p: string | null) => void
    mocks.findChapterFileByNumber.mockReturnValueOnce(
      new Promise<string | null>((r) => {
        resolveJump = r
      }),
    )
    mocks.project = { name: "书A", path: "/book-a" }
    const bundleLoader = vi.fn().mockResolvedValue(makeRichBundle())
    const view = render(<RevisionImpactView bundleLoader={bundleLoader} />)
    await waitFor(() => expect(bundleLoader).toHaveBeenCalledWith("/book-a"))
    fireEvent.change(screen.getByTestId("revision-impact-terms-input"), { target: { value: "孤影令牌" } })
    fireEvent.click(screen.getByTestId("ripple-chapter-open-5"))
    mocks.project = { name: "书B", path: "/book-b" }
    view.rerender(<RevisionImpactView bundleLoader={bundleLoader} />)
    await act(async () => {
      resolveJump("/book-a/wiki/chapters/ch5.md")
    })
    expect(mocks.setSelectedFile).not.toHaveBeenCalledWith("/book-a/wiki/chapters/ch5.md")
    view.unmount()
  })
})
