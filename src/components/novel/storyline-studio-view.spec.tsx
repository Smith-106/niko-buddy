// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"
import type { SubplotBoardStore } from "@/lib/novel/canon"
import type { OutlineModel } from "@/lib/novel/director"
import {
  appendSubplotProgressInStore,
  buildStorylineKpis,
  deriveMainArcTracks,
  deriveSubplotTracks,
  upsertSubplotInStore,
} from "./storyline-studio-model"

let mockProject: { name: string; path: string } | null = { name: "测试长篇", path: "/book" }
const setActiveView = vi.fn()
const setSelectedFile = vi.fn()
const bumpDataVersion = vi.fn()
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
      bumpDataVersion,
    }),
}))

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    findChapterFileByNumber: (...args: [string, number]) => findChapterFileByNumberMock(...args),
  }
})

import { StorylineStudioView } from "./storyline-studio-view"

setupDomGlobals()

function makeOutline(): OutlineModel {
  return {
    schemaVersion: 2,
    updatedAt: "2026-12-10",
    volumes: [
      {
        number: 1,
        title: "第一卷 潜龙起势",
        arc: "立稳根基",
        chapters: [
          {
            id: "v01c001",
            volume: 1,
            chapter: 1,
            title: "签约",
            pov: "林渊",
            arc: "立稳根基",
            entities: ["林渊"],
            foreshadow: { plant: [], payoff: [] },
            constraints: [],
            prose: { goal: "签下第一份契约", scenes: ["城北档案室"], emotion: "紧绷" },
            updatedAt: "2026-12-10",
          },
          {
            id: "v01c008",
            volume: 1,
            chapter: 8,
            title: "破局",
            pov: "林渊",
            arc: "立稳根基",
            entities: ["林渊", "周恒"],
            foreshadow: { plant: [], payoff: [] },
            constraints: [],
            prose: { goal: "反制天枢风控", scenes: ["仲裁大厅"], emotion: "高燃" },
            updatedAt: "2026-12-10",
          },
        ],
      },
    ],
  }
}

function makeSubplotStore(): SubplotBoardStore {
  return {
    lastUpdated: "2026-12-10",
    items: [
      {
        id: "sp-dormant",
        title: "母亲遗嘱谜团",
        summary: "寻找档案库原始签约记录",
        status: "active",
        startChapter: 2,
        lastSeenChapter: 3,
        targetResolutionChapter: 15,
        relatedCharacters: ["林渊"],
        progress: ["第3章获得线索"],
        notes: "",
      },
      {
        id: "sp-overdue",
        title: "旧债追讨线",
        summary: "天枢风控讨债倒计时",
        status: "active",
        startChapter: 4,
        lastSeenChapter: 10,
        targetResolutionChapter: 10,
        relatedCharacters: ["周恒"],
        progress: [],
        notes: "",
      },
    ],
  }
}

describe("storyline-studio-model 纯派生与不可变 CRUD", () => {
  it("派生主线卷弧（只读）与支线健康态（dormant / overdue），并计算 KPI", () => {
    const mainArcs = deriveMainArcTracks(makeOutline(), [], 12)
    const subplots = deriveSubplotTracks(makeSubplotStore(), [], 12)
    expect(mainArcs).toHaveLength(1)
    expect(mainArcs[0]?.editable).toBe(false)
    expect(mainArcs[0]?.chapterPoints).toEqual([1, 8])

    expect(subplots.find((s) => s.id === "sp-dormant")?.health).toBe("dormant")
    expect(subplots.find((s) => s.id === "sp-overdue")?.health).toBe("overdue")

    const kpis = buildStorylineKpis([...mainArcs, ...subplots])
    expect(kpis.totalTracks).toBe(3)
    expect(kpis.alertCount).toBe(2)
  })

  it("upsertSubplotInStore 与 appendSubplotProgressInStore 不可变更新并推进 lastSeenChapter", () => {
    const base = makeSubplotStore()
    const created = upsertSubplotInStore(base, {
      title: "新支线",
      summary: "支线简介",
      notes: "",
      status: "proposed",
      startChapter: 5,
      relatedCharacters: ["林渊"],
    }, "2026-12-11")
    expect(created.nextStore.items).toHaveLength(3)

    const progressed = appendSubplotProgressInStore(
      created.nextStore,
      created.savedId,
      "第9章首次交锋",
      9,
      "2026-12-11",
    )
    const item = progressed.items.find((s) => s.id === created.savedId)
    expect(item?.lastSeenChapter).toBe(9)
    expect(item?.progress.some((p) => p.includes("第9章首次交锋"))).toBe(true)
  })

  it("编辑已弃置与已收束支线时保留 abandoned 标志与原始 resolvedChapter", () => {
    const store: SubplotBoardStore = {
      lastUpdated: "2026-12-10",
      items: [
        {
          id: "sp-abandoned",
          title: "弃置支线",
          summary: "旧构思",
          status: "paused",
          abandoned: true,
          startChapter: 2,
          lastSeenChapter: 3,
          relatedCharacters: [],
          progress: [],
          notes: "",
        },
        {
          id: "sp-done",
          title: "已收束支线",
          summary: "第5章已完结",
          status: "resolved",
          startChapter: 1,
          lastSeenChapter: 5,
          resolvedChapter: 5,
          relatedCharacters: [],
          progress: [],
          notes: "",
        },
      ],
    }
    const res1 = upsertSubplotInStore(store, {
      id: "sp-abandoned",
      title: "弃置支线（改名）",
      status: "paused",
      startChapter: 2,
      relatedCharacters: [],
      summary: "更新说明",
      notes: "",
    }, "2026-12-11")
    expect(res1.nextStore.items.find((i) => i.id === "sp-abandoned")?.abandoned).toBe(true)

    const res2 = upsertSubplotInStore(res1.nextStore, {
      id: "sp-done",
      title: "已收束支线（微调笔记）",
      status: "resolved",
      startChapter: 1,
      relatedCharacters: [],
      summary: "第5章已完结",
      notes: "补充备注",
    }, "2026-12-11")
    expect(res2.nextStore.items.find((i) => i.id === "sp-done")?.resolvedChapter).toBe(5)
  })
})

describe("StorylineStudioView 交互工作室", () => {
  beforeEach(() => {
    mockProject = { name: "测试长篇", path: "/book" }
    setActiveView.mockClear()
    setSelectedFile.mockClear()
    bumpDataVersion.mockClear()
    findChapterFileByNumberMock.mockClear()
  })
  afterEach(() => cleanup())

  it("无项目时显示诚实空态", () => {
    mockProject = null
    render(<StorylineStudioView />)
    expect(screen.getByTestId("storyline-no-project")).toBeTruthy()
  })

  it("支持泳道节点直跳正文、切换四阶段看板、新建支线并持久化、追加进度里程碑", async () => {
    let savedStore: SubplotBoardStore | null = null
    const subplotLoader = vi.fn(async () => makeSubplotStore())
    const subplotSaver = vi.fn(async (_p: string, next: SubplotBoardStore) => {
      savedStore = next
    })
    const outlineLoader = vi.fn(async () => makeOutline())
    const foreshadowLoader = vi.fn(async () => [])
    const snapshotLoader = vi.fn(async () => [1, 2, 12])

    render(
      <StorylineStudioView
        subplotLoader={subplotLoader}
        subplotSaver={subplotSaver}
        outlineLoader={outlineLoader}
        foreshadowLoader={foreshadowLoader}
        snapshotLoader={snapshotLoader}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId("storyline-swimlane-board")).toBeTruthy()
    })

    // 泳道点击章节节点直跳正文
    fireEvent.click(screen.getByTestId("storyline-dot-main-arc-v1-8"))
    await waitFor(() => {
      expect(setSelectedFile).toHaveBeenCalledWith("/book/wiki/chapters/ch8.md")
      expect(setActiveView).toHaveBeenCalledWith("wiki")
    })

    // 切换四阶段看板
    fireEvent.click(screen.getByTestId("storyline-mode-board"))
    expect(screen.getByTestId("storyline-stage-board")).toBeTruthy()

    // 新建支线并保存
    fireEvent.click(screen.getByTestId("storyline-new-btn"))
    fireEvent.change(screen.getByTestId("storyline-input-title"), {
      target: { value: "秘境试炼支线" },
    })
    fireEvent.click(screen.getByTestId("storyline-save-btn"))
    await waitFor(() => {
      expect(subplotSaver).toHaveBeenCalledTimes(1)
      expect(savedStore?.items.some((s) => s.title === "秘境试炼支线")).toBe(true)
      expect(bumpDataVersion).toHaveBeenCalled()
    })

    // 切回泳道并打开既有支线追加进度日志
    fireEvent.click(screen.getByTestId("storyline-mode-swimlane"))
    fireEvent.click(screen.getByTestId("storyline-select-sp-dormant"))
    fireEvent.change(screen.getByTestId("storyline-milestone-input"), {
      target: { value: "找到母亲留下的契约副本" },
    })
    fireEvent.click(screen.getByTestId("storyline-milestone-add"))
    await waitFor(() => {
      expect(subplotSaver).toHaveBeenCalledTimes(2)
      const updated = savedStore?.items.find((s) => s.id === "sp-dormant")
      expect(updated?.lastSeenChapter).toBe(12)
      expect(updated?.progress.some((p) => p.includes("找到母亲留下的契约副本"))).toBe(true)
    })
  })

  it("保存失败展示 alert 且不清空里程碑输入，加载失败时锁定写入，缺章跳转给出提示", async () => {
    const failingSaver = vi.fn(async () => {
      throw new Error("disk full")
    })
    const { unmount } = render(
      <StorylineStudioView
        subplotLoader={vi.fn(async () => makeSubplotStore())}
        subplotSaver={failingSaver}
        outlineLoader={vi.fn(async () => makeOutline())}
        foreshadowLoader={vi.fn(async () => [])}
        snapshotLoader={vi.fn(async () => [1, 12])}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId("storyline-select-sp-dormant")).toBeTruthy()
    })

    fireEvent.click(screen.getByTestId("storyline-select-sp-dormant"))
    const input = screen.getByTestId("storyline-milestone-input") as HTMLInputElement
    fireEvent.change(input, { target: { value: "不应被清空的进度" } })
    fireEvent.click(screen.getByTestId("storyline-milestone-add"))

    await waitFor(() => {
      expect(screen.getByTestId("storyline-error-alert")).toBeTruthy()
    })
    expect(input.value).toBe("不应被清空的进度")

    findChapterFileByNumberMock.mockResolvedValueOnce(null as unknown as string)
    fireEvent.click(screen.getByTestId("storyline-dot-main-arc-v1-8"))
    await waitFor(() => {
      expect(screen.getByTestId("storyline-status-notice")).toBeTruthy()
    })
    unmount()

    // 加载损坏账本时 fail-closed 展示 alert 并禁用新建写入
    render(
      <StorylineStudioView
        subplotLoader={vi.fn(async () => {
          throw new Error("corrupt subplot-board.json")
        })}
        outlineLoader={vi.fn(async () => null)}
        foreshadowLoader={vi.fn(async () => [])}
        snapshotLoader={vi.fn(async () => [])}
      />,
    )
    await waitFor(() => {
      expect(screen.getByTestId("storyline-error-alert")).toBeTruthy()
      expect((screen.getByTestId("storyline-new-btn") as HTMLButtonElement).disabled).toBe(true)
    })
  })
})
