// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { OutlineModel } from "@/lib/novel/director"
import { validateOutlineModel } from "@/lib/novel/director"
import { mergeImportedOutlinePreservingBeats } from "./scene-beats-model"
import { SceneBeatsView } from "./scene-beats-view"

const mocks = vi.hoisted(() => ({
  project: { id: "p1", name: "测试书", path: "/book" } as { id: string; name: string; path: string } | null,
  dataVersion: 1,
  bumpDataVersion: vi.fn(),
  setSelectedFile: vi.fn(),
  setActiveView: vi.fn(),
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      project: mocks.project,
      dataVersion: mocks.dataVersion,
      bumpDataVersion: mocks.bumpDataVersion,
      setSelectedFile: mocks.setSelectedFile,
      setActiveView: mocks.setActiveView,
    }),
}))

function makeOutlineModel(): OutlineModel {
  return {
    schemaVersion: 2,
    updatedAt: "2026-12-11",
    volumes: [
      {
        number: 1,
        title: "第一卷",
        arc: "试炼",
        chapters: [
          {
            id: "v01c001",
            volume: 1,
            chapter: 1,
            title: "雨夜入宗",
            pov: "林渊",
            arc: "开篇",
            entities: ["林渊"],
            foreshadow: { plant: [], payoff: [] },
            constraints: [],
            prose: { goal: "通过入门试炼", scenes: [], emotion: "紧张" },
            sceneBeats: [
              {
                id: "b1",
                title: "山门遇阻",
                entryState: "林渊淋雨抵达青云山门",
                goal: "递交推荐信入宗",
                keyChoice: "交出祖传玉佩作抵押",
                consequence: "守门弟子放行但暗中盯上玉佩",
                exitState: "踏入外门却失去唯一信物",
                sceneFunction: "hook",
                targetWords: 800,
              },
            ],
            updatedAt: "2026-12-11",
          },
        ],
      },
    ],
  }
}

describe("SceneBeatsView — 6 要素场景细纲编排工作台", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.project = { id: "p1", name: "测试书", path: "/book" }
    mocks.dataVersion = 1
  })

  afterEach(() => {
    document.body.innerHTML = ""
  })

  it("无打开项目时展示空态", () => {
    mocks.project = null
    render(<SceneBeatsView />)
    expect(screen.getByTestId("scene-beats-no-project")).toBeTruthy()
  })

  it("加载既有大纲与磁盘章、套用四拍模板、重排并保存至 outline-model", async () => {
    const outlineSaver = vi.fn().mockResolvedValue(undefined)
    render(
      <SceneBeatsView
        outlineLoader={vi.fn().mockResolvedValue({ model: makeOutlineModel(), migratedFrom: null })}
        outlineSaver={outlineSaver}
        chapterFilesLoader={vi.fn().mockResolvedValue([
          { chapter: 1, title: "第1章 雨夜入宗", filePath: "/book/wiki/chapters/ch001.md" },
          { chapter: 2, title: "第2章 藏经阁", filePath: "/book/wiki/chapters/ch002.md" },
        ])}
      />,
    )

    await waitFor(() => expect(screen.getByTestId("scene-beats-chapter-1")).toBeTruthy())
    expect(screen.getByTestId("scene-beats-chapter-2")).toBeTruthy()
    expect((screen.getByTestId("beat-title-0") as HTMLInputElement).value).toBe("山门遇阻")

    // 切换到第 2 章并套用四拍模板
    fireEvent.click(screen.getByTestId("scene-beats-chapter-2"))
    fireEvent.click(screen.getByTestId("scene-beats-apply-template"))
    expect(screen.getByTestId("scene-beat-card-0")).toBeTruthy()
    expect(screen.getByTestId("scene-beat-card-3")).toBeTruthy()

    // 填写第 1 场进入状态与目标后保存
    fireEvent.change(screen.getByTestId("beat-entryState-0"), { target: { value: "子时藏经阁外" } })
    fireEvent.change(screen.getByTestId("beat-goal-0"), { target: { value: "找到残缺剑谱" } })
    fireEvent.click(screen.getByTestId("beat-move-down-0"))

    await act(async () => {
      fireEvent.click(screen.getByTestId("scene-beats-save"))
    })

    expect(outlineSaver).toHaveBeenCalledTimes(1)
    const saved = outlineSaver.mock.calls[0]?.[1] as OutlineModel
    const ch2 = saved.volumes[0]?.chapters.find((c) => c.chapter === 2)
    expect(ch2?.sceneBeats).toHaveLength(4)
    expect(ch2?.sceneBeats?.[1]?.entryState).toBe("子时藏经阁外")
    expect(ch2?.prose.scenes).toHaveLength(4)
    expect(mocks.bumpDataVersion).toHaveBeenCalledTimes(1)
  })

  it("导入现有大纲 Markdown 遵循 Candidate-first（不自动落盘）且保留已有 sceneBeats", async () => {
    const outlineSaver = vi.fn().mockResolvedValue(undefined)
    const outlineMd = "# 第一卷 初入江湖\n## 第1章 雨夜入宗\n**本章目标**：入宗\n## 第3章 宗门大比\n**本章目标**：夺魁\n"

    render(
      <SceneBeatsView
        outlineLoader={vi.fn().mockResolvedValue({ model: makeOutlineModel(), migratedFrom: null })}
        outlineSaver={outlineSaver}
        chapterFilesLoader={vi.fn().mockResolvedValue([])}
        outlineMarkdownLoader={vi.fn().mockResolvedValue(outlineMd)}
      />,
    )

    await waitFor(() => expect(screen.getByTestId("scene-beats-chapter-1")).toBeTruthy())
    await act(async () => {
      fireEvent.click(screen.getByTestId("scene-beats-import-outline"))
    })

    expect(screen.getByTestId("scene-beats-chapter-3")).toBeTruthy()
    // 未点保存不自动落盘
    expect(outlineSaver).not.toHaveBeenCalled()
    // 第 1 章已有 beat 完整保留
    expect((screen.getByTestId("beat-title-0") as HTMLInputElement).value).toBe("山门遇阻")

    // 切换到候选第 3 章预览后仍保持可保存状态（不清空 modelDirty）
    fireEvent.click(screen.getByTestId("scene-beats-chapter-3"))
    const saveBtn = screen.getByTestId("scene-beats-save") as HTMLButtonElement
    expect(saveBtn.disabled).toBe(false)
    await act(async () => {
      fireEvent.click(saveBtn)
    })
    expect(outlineSaver).toHaveBeenCalledTimes(1)
  })

  it("保存第 2 章后触发 dataVersion 刷新仍停留在第 2 章，且出场人物输入框不吞逗号", async () => {
    let persisted = makeOutlineModel()
    const outlineLoader = vi.fn().mockImplementation(async () => ({ model: persisted, migratedFrom: null }))
    const outlineSaver = vi.fn().mockImplementation(async (_p: string, next: OutlineModel) => {
      persisted = next
    })

    const { rerender } = render(
      <SceneBeatsView
        outlineLoader={outlineLoader}
        outlineSaver={outlineSaver}
        chapterFilesLoader={vi.fn().mockResolvedValue([
          { chapter: 1, title: "第1章 雨夜入宗", filePath: "/book/wiki/chapters/ch001.md" },
          { chapter: 2, title: "第2章 藏经阁", filePath: "/book/wiki/chapters/ch002.md" },
        ])}
      />,
    )

    await waitFor(() => expect(screen.getByTestId("scene-beats-chapter-2")).toBeTruthy())
    fireEvent.click(screen.getByTestId("scene-beats-chapter-2"))
    fireEvent.click(screen.getByTestId("scene-beats-add-beat"))

    // 键入带尾随逗号的出场人物，再补第二名角色
    const charsInput = screen.getByTestId("beat-characters-0") as HTMLInputElement
    fireEvent.focus(charsInput)
    fireEvent.change(charsInput, { target: { value: "林渊, " } })
    expect(charsInput.value).toBe("林渊, ")
    fireEvent.change(charsInput, { target: { value: "林渊, 苏七" } })
    fireEvent.blur(charsInput)

    await act(async () => {
      fireEvent.click(screen.getByTestId("scene-beats-save"))
    })
    // 模拟真实 store 的 dataVersion 递增触发重渲染
    mocks.dataVersion = 2
    rerender(
      <SceneBeatsView
        outlineLoader={outlineLoader}
        outlineSaver={outlineSaver}
        chapterFilesLoader={vi.fn().mockResolvedValue([
          { chapter: 1, title: "第1章 雨夜入宗", filePath: "/book/wiki/chapters/ch001.md" },
          { chapter: 2, title: "第2章 藏经阁", filePath: "/book/wiki/chapters/ch002.md" },
        ])}
      />,
    )
    await waitFor(() => expect(outlineLoader).toHaveBeenCalledTimes(2))
    // 仍停留在第 2 章且出场人物已正确保存为两名角色
    expect(screen.getByText("Ch.2")).toBeTruthy()
    const savedCh2 = persisted.volumes[0]?.chapters.find((c) => c.chapter === 2)
    expect(savedCh2?.sceneBeats?.[0]?.characters).toEqual(["林渊", "苏七"])
  })

  it("加载损坏 outline-model 时锁写并展示重试态，防止空模型覆写磁盘权威文件", async () => {
    const outlineSaver = vi.fn().mockResolvedValue(undefined)
    const outlineLoader = vi
      .fn()
      .mockResolvedValueOnce({ model: null, migratedFrom: null, error: "corrupt JSON" })
      .mockResolvedValueOnce({ model: makeOutlineModel(), migratedFrom: null })

    render(
      <SceneBeatsView
        outlineLoader={outlineLoader}
        outlineSaver={outlineSaver}
        chapterFilesLoader={vi.fn().mockResolvedValue([])}
      />,
    )

    await waitFor(() => expect(screen.getByTestId("scene-beats-load-error")).toBeTruthy())
    expect((screen.getByTestId("scene-beats-add-chapter-btn") as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId("scene-beats-import-outline") as HTMLButtonElement).disabled).toBe(true)
    expect(outlineSaver).not.toHaveBeenCalled()

    await act(async () => {
      fireEvent.click(screen.getByTestId("scene-beats-retry-load"))
    })
    await waitFor(() => expect(screen.getByTestId("scene-beats-chapter-1")).toBeTruthy())
  })

  it("mergeImportedOutlinePreservingBeats 跨卷章号冲突时不产生非法模型且保留卷级 arcs/ioContract", () => {
    const base = makeOutlineModel()
    base.volumes[0].arcs = [{ arc: "试炼弧", chapterRange: [1, 10] }]
    base.volumes[0].ioContract = { threadHandovers: [{ threadId: "t1", status: "open" }] }
    const imported: OutlineModel = {
      schemaVersion: 2,
      updatedAt: "2026-12-12",
      volumes: [
        {
          number: 2,
          title: "第二卷",
          arc: "外门大比",
          chapters: [
            {
              id: "v02c001",
              volume: 2,
              chapter: 1,
              title: "重排第1章",
              pov: "苏七",
              arc: "",
              entities: [],
              foreshadow: { plant: [], payoff: [] },
              constraints: [],
              prose: { goal: "新目标", scenes: [], emotion: "" },
              updatedAt: "2026-12-12",
            },
            {
              id: "v02c004",
              volume: 2,
              chapter: 4,
              title: "第4章 晋级",
              pov: "林渊",
              arc: "",
              entities: [],
              foreshadow: { plant: [], payoff: [] },
              constraints: [],
              prose: { goal: "赢下比试", scenes: [], emotion: "" },
              updatedAt: "2026-12-12",
            },
          ],
        },
      ],
    }

    const merged = mergeImportedOutlinePreservingBeats(base, imported, "2026-12-12")
    expect(validateOutlineModel(merged)).toEqual({ ok: true, issues: [] })
    expect(merged.volumes[0]?.arcs?.[0]?.arc).toBe("试炼弧")
    expect(merged.volumes[0]?.ioContract?.threadHandovers?.[0]?.threadId).toBe("t1")
    expect(merged.volumes[0]?.chapters.find((c) => c.chapter === 1)?.sceneBeats).toHaveLength(1)
    expect(merged.volumes[1]?.chapters.map((c) => c.chapter)).toEqual([4])
  })
})
