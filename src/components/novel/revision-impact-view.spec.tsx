// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"
import type { RevisionImpactBundle } from "./revision-impact-model"
import {
  formatReplanChecklistMarkdown,
  parseCustomTerms,
  runRevisionImpactSimulation,
} from "./revision-impact-model"

let mockProject: { name: string; path: string } | null = { name: "测试长篇", path: "/book" }
const setActiveView = vi.fn()
const setSelectedFile = vi.fn()
const findChapterFileByNumberMock = vi.fn(async (_p: string, n: number) => `/book/wiki/chapters/ch${n}.md`)

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: (sel: (s: unknown) => unknown) =>
    sel({
      project: mockProject,
      dataVersion: 1,
      setActiveView,
      setSelectedFile,
    }),
}))

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    findChapterFileByNumber: (...args: [string, number]) => findChapterFileByNumberMock(...args),
  }
})

import { RevisionImpactView } from "./revision-impact-view"

setupDomGlobals()

function makeSampleBundle(): RevisionImpactBundle {
  return {
    chapters: [
      { chapterNumber: 1, title: "第一章 签约", path: "/book/wiki/chapters/ch1.md", content: "林渊在城北档案馆签下了灵脉合同。" },
      { chapterNumber: 2, title: "第二章 伏杀", path: "/book/wiki/chapters/ch2.md", content: "周恒调查灵脉合同的破绽，并跟踪林渊。" },
      { chapterNumber: 3, title: "第三章 仲裁", path: "/book/wiki/chapters/ch3.md", content: "道契司启动仲裁，要求林渊归还灵脉合同副本。" },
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
        prose: { goal: "林渊签下灵脉合同", scenes: ["城北档案馆签约"], emotion: "紧张" },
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
        constraints: [],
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
        entities: ["林渊", "道契司"],
        foreshadow: { plant: [], payoff: [] },
        constraints: [],
        prose: { goal: "道契司仲裁灵脉合同", scenes: ["仲裁庭对峙"], emotion: "反转" },
        updatedAt: "2026-12-10",
      },
    ],
    foreshadows: [
      {
        id: "fs-1",
        name: "灵脉合同隐藏条款",
        description: "城北档案馆副本中藏有甲方真实身份",
        status: "planted",
        plantedChapter: 1,
        advancedChapters: [2],
        relatedCharacters: ["林渊"],
        relatedEvents: [],
        notes: "",
      },
    ],
    subplots: [
      {
        id: "sp-1",
        title: "追查灵脉合同真相",
        summary: "林渊与周恒围绕灵脉合同展开暗战",
        status: "active",
        startChapter: 1,
        lastSeenChapter: 2,
        relatedCharacters: ["林渊", "周恒"],
        progress: ["第2章发现破绽"],
        notes: "",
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
    ],
    resources: [
      {
        item: "灵脉合同",
        currentHolder: "林渊",
        acquiredChapter: 1,
        transferHistory: [
          { fromChapter: 2, fromHolder: "城北档案馆", toHolder: "林渊", evidence: "签约取得" },
        ],
        currentBalance: 1,
        unit: "份",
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
    ],
  }
}

describe("revision-impact-model 纯推演与 Draft-first 边界", () => {
  it("parseCustomTerms 支持中英文分隔符并去重", () => {
    expect(parseCustomTerms("林渊，灵脉合同, 林渊；城北档案馆\n周恒")).toEqual([
      "林渊",
      "灵脉合同",
      "城北档案馆",
      "周恒",
    ])
  })

  it("runRevisionImpactSimulation 命中下游章节、伏笔、支线、正史边与物品，并产出 pending_draft 限幅草稿", () => {
    const bundle = makeSampleBundle()
    const report = runRevisionImpactSimulation(bundle, {
      mode: "setting_term",
      sourceChapterNumber: 1,
      editedDraftText: "",
      customTerms: ["灵脉合同"],
      maxReplanChapters: 1,
    })

    expect(report.rippleChapters.map((c) => c.chapterNumber)).toEqual([2, 3])
    expect(report.impactedForeshadows.map((f) => f.id)).toEqual(["fs-1"])
    expect(report.impactedSubplots.map((s) => s.id)).toEqual(["sp-1"])
    expect(report.impact.affectedEdges.map((e) => e.id)).toEqual(["edge-1"])
    expect(report.impactedResources.map((r) => r.item)).toEqual(["灵脉合同"])
    expect(report.replanDraft.status).toBe("pending_draft")
    expect(report.replanDraft.draftOnly).toBe(true)
    expect(report.replanDraft.boundedCount).toBe(1)
    expect(report.replanDraft.totalStaleChapters).toBe(2)

    const md = formatReplanChecklistMarkdown(report, 1, {
      heading: "Impact",
      riskLabel: "Risk",
      affectedEntitiesLabel: "Entities",
      actionReplan: "Replan",
      actionRecheck: "Recheck",
      draftNotice: "Draft-only",
      chapterPrefix: "Ch.",
    })
    expect(md).toContain("Ch.2")
    expect(md).toContain("Draft-only")
  })

  it("chapter_edit 模式下正文本身未改动但输入了 customTerms，仍一致命中 affectedEdges 与下游章", () => {
    const bundle = makeSampleBundle()
    const report = runRevisionImpactSimulation(bundle, {
      mode: "chapter_edit",
      sourceChapterNumber: 1,
      editedDraftText: bundle.chapters[0]!.content,
      customTerms: ["灵脉合同"],
      maxReplanChapters: 5,
    })
    expect(report.impact.affectedEdges.map((e) => e.id)).toEqual(["edge-1"])
    expect(report.rippleChapters.map((c) => c.chapterNumber)).toEqual([2, 3])
  })
})

describe("RevisionImpactView 交互工作台", () => {
  beforeEach(() => {
    mockProject = { name: "测试长篇", path: "/book" }
    setActiveView.mockClear()
    setSelectedFile.mockClear()
    findChapterFileByNumberMock.mockClear()
  })
  afterEach(() => cleanup())

  it("无项目时显示诚实空态", () => {
    mockProject = null
    render(<RevisionImpactView />)
    expect(screen.getByTestId("revision-impact-no-project")).toBeTruthy()
  })

  it("关键词推演联动四个页签、人工核对开关、跳转章节与限幅重排草稿", async () => {
    const bundle = makeSampleBundle()
    const loader = vi.fn(async () => bundle)
    render(<RevisionImpactView bundleLoader={loader} />)

    await waitFor(() => {
      expect(loader).toHaveBeenCalledWith("/book")
    })

    fireEvent.change(screen.getByTestId("revision-impact-terms-input"), {
      target: { value: "灵脉合同" },
    })

    expect(screen.getByTestId("ripple-chapter-card-2")).toBeTruthy()
    expect(screen.getByTestId("ripple-chapter-card-3")).toBeTruthy()

    // 切换人工核对状态
    const checkBtn = screen.getByTestId("ripple-chapter-check-2")
    expect(checkBtn.getAttribute("aria-checked")).toBe("false")
    fireEvent.click(checkBtn)
    expect(checkBtn.getAttribute("aria-checked")).toBe("true")

    // 一键打开受波及章节正文
    fireEvent.click(screen.getByTestId("ripple-chapter-open-2"))
    await waitFor(() => {
      expect(setSelectedFile).toHaveBeenCalledWith("/book/wiki/chapters/ch2.md")
      expect(setActiveView).toHaveBeenCalledWith("wiki")
    })

    // 切换伏笔与支线页签
    fireEvent.click(screen.getByTestId("revision-impact-tab-threads"))
    expect(screen.getByTestId("revision-impact-threads-panel")).toBeTruthy()
    expect(screen.getByText("灵脉合同隐藏条款")).toBeTruthy()

    // 切换正史与物品页签
    fireEvent.click(screen.getByTestId("revision-impact-tab-canon"))
    expect(screen.getByTestId("revision-impact-canon-panel")).toBeTruthy()

    // 切换限幅重排草稿页签
    fireEvent.click(screen.getByTestId("revision-impact-tab-replan"))
    expect(screen.getByTestId("revision-impact-replan-panel")).toBeTruthy()
    expect(screen.getByTestId("replan-draft-item-2")).toBeTruthy()
  })

  it("reviewedCount 仅统计当前结果集交集，切换项目重置状态，缺章跳转给出提示", async () => {
    const bundle = makeSampleBundle()
    const loader = vi.fn(async () => bundle)
    const { rerender } = render(<RevisionImpactView bundleLoader={loader} />)

    await waitFor(() => {
      expect(loader).toHaveBeenCalledWith("/book")
    })

    fireEvent.change(screen.getByTestId("revision-impact-terms-input"), {
      target: { value: "灵脉合同" },
    })
    fireEvent.click(screen.getByTestId("ripple-chapter-check-2"))
    fireEvent.click(screen.getByTestId("ripple-chapter-check-3"))

    // 改词只命中第 3 章（道契司仅出现在第 3 章）→ 已核对数收缩为 1/1，不越界
    fireEvent.change(screen.getByTestId("revision-impact-terms-input"), {
      target: { value: "道契司" },
    })
    expect(screen.getByTestId("revision-impact-kpis").textContent).toContain("1/1")

    // 无正文路径且查无章节文件时展示 status 提示
    findChapterFileByNumberMock.mockResolvedValueOnce(null as unknown as string)
    const missingBundle: RevisionImpactBundle = {
      ...bundle,
      chapters: [bundle.chapters[0]!],
    }
    const loader2 = vi.fn(async () => missingBundle)
    mockProject = { name: "第二本书", path: "/book-2" }
    rerender(<RevisionImpactView bundleLoader={loader2} />)

    await waitFor(() => {
      expect(loader2).toHaveBeenCalledWith("/book-2")
    })
    // 切换项目后 termsInput 已重置为空
    expect((screen.getByTestId("revision-impact-terms-input") as HTMLInputElement).value).toBe("")

    fireEvent.change(screen.getByTestId("revision-impact-terms-input"), {
      target: { value: "道契司" },
    })
    fireEvent.click(screen.getByTestId("ripple-chapter-open-3"))
    await waitFor(() => {
      expect(screen.getByTestId("revision-impact-status-notice")).toBeTruthy()
    })
  })
})
