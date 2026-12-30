// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ChapterDraft, MainControlStep } from "@/lib/novel/control-plane"
import type { AcceptDraftAndIngestResult } from "@/lib/novel/pipeline"
import {
  ChapterDraftDock,
  type ChapterDraftDockAdoptAndIngest,
  type ChapterDraftDockAdoptAndIngestInput,
} from "./chapter-draft-dock"

const draft: ChapterDraft = {
  id: "d1",
  chapterName: "第01章",
  content: "正文",
  createdAt: 1,
  status: "draft",
}

afterEach(() => cleanup())

describe("ChapterDraftDock", () => {
  it("采纳先确认，取消不写入", async () => {
    const acceptDraft = vi.fn()
    render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        listDrafts={async () => [draft]}
        acceptDraft={acceptDraft}
        pathExists={async () => false}
      />,
    )
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
    expect(acceptDraft).not.toHaveBeenCalled()
    expect((await screen.findByTestId("chapter-draft-confirm")).textContent).toContain("确认前不会写入")
    fireEvent.click(screen.getByTestId("chapter-draft-confirm-cancel"))
    expect(screen.queryByTestId("chapter-draft-confirm")).toBeNull()
    expect(acceptDraft).not.toHaveBeenCalled()
  })

  it("确认后才回填当前章", async () => {
    const acceptDraft = vi.fn(async () => ({ formalChapterPath: "C:/book/正文/第01章.md" }))
    const onAdopted = vi.fn()
    render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        listDrafts={async () => [draft]}
        acceptDraft={acceptDraft}
        pathExists={async () => true}
        onAdopted={onAdopted}
      />,
    )
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
    expect((await screen.findByTestId("chapter-draft-confirm")).textContent).toContain("会覆盖")
    fireEvent.click(screen.getByTestId("chapter-draft-confirm-accept"))
    await waitFor(() => expect(acceptDraft).toHaveBeenCalledTimes(1))
    expect(acceptDraft).toHaveBeenCalledWith({
      projectPath: "C:/book",
      draftId: "d1",
      formalChapterPath: "C:/book/正文/第01章.md",
      confirmed: true,
      expectedDraftContent: "正文",
    })
    expect(onAdopted).toHaveBeenCalledWith("C:/book/正文/第01章.md")
  })

  it("partial 截断稿在列表与确认块都标出来（RF-1）", async () => {
    const partialDraft: ChapterDraft = { ...draft, partial: true }
    render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        listDrafts={async () => [partialDraft]}
        acceptDraft={vi.fn()}
        pathExists={async () => false}
      />,
    )
    expect(await screen.findByTestId("chapter-draft-partial-d1")).toBeTruthy()
    expect(screen.getByTestId("chapter-draft-partial-d1").textContent).toContain("截断稿")

    // partial 草稿走门控路径：无 adopt 按钮，先复核再采纳。
    expect(screen.queryByTestId("chapter-draft-adopt-d1")).toBeNull()
    expect(await screen.findByTestId("chapter-draft-gate-d1")).toBeTruthy()
  })

  it("完整草稿不渲染 partial 提示", async () => {
    render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        listDrafts={async () => [draft]}
        acceptDraft={vi.fn()}
        pathExists={async () => false}
      />,
    )
    expect(await screen.findByTestId("chapter-draft-adopt-d1")).toBeTruthy()
    expect(screen.queryByTestId("chapter-draft-partial-d1")).toBeNull()
    fireEvent.click(screen.getByTestId("chapter-draft-adopt-d1"))
    expect(screen.queryByTestId("chapter-draft-confirm-partial")).toBeNull()
  })

  it("Q14-B 有告警时渲染连续性告警条（critical 用 destructive 色）", async () => {
    render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        listDrafts={async () => [draft]}
        pathExists={async () => true}
        alerts={{ critical: 2, warning: 3 }}
      />,
    )
    const bar = await screen.findByTestId("chapter-draft-continuity-alert")
    expect(bar.textContent).toContain("严重2")
    expect(bar.textContent).toContain("提示3")
    expect(bar.className).toContain("border-destructive/40")
  })

  it("Q14-B 仅 warning 时用琥珀色；无告警或全 0 时不渲染告警条", async () => {
    const { unmount } = render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        listDrafts={async () => [draft]}
        pathExists={async () => true}
        alerts={{ critical: 0, warning: 4 }}
      />,
    )
    const bar = await screen.findByTestId("chapter-draft-continuity-alert")
    expect(bar.className).toContain("border-warning/40")
    unmount()

    render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        listDrafts={async () => [draft]}
        pathExists={async () => true}
        alerts={{ critical: 0, warning: 0 }}
      />,
    )
    await screen.findByTestId("chapter-draft-dock")
    expect(screen.queryByTestId("chapter-draft-continuity-alert")).toBeNull()
  })
it("批次二·7：空态说明草稿从哪来，并提供「去主控生成」", async () => {
    const onGenerateDraft = vi.fn()
    render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile={null}
        listDrafts={async () => []}
        onGenerateDraft={onGenerateDraft}
      />,
    )
    const empty = await screen.findByTestId("chapter-draft-empty")
    expect(empty.textContent).toContain("点「采纳」后才写入正文")
    fireEvent.click(screen.getByTestId("chapter-draft-empty-generate"))
    expect(onGenerateDraft).toHaveBeenCalledTimes(1)
  })

  it("批次二·7：采纳成功提示带「查看记忆更新」入口", async () => {
    const onOpenMemory = vi.fn()
    render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        listDrafts={async () => [draft]}
        acceptDraft={async () => ({ formalChapterPath: "C:/book/正文/第01章.md" }) as never}
        pathExists={async () => false}
        onOpenMemory={onOpenMemory}
      />,
    )
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
    fireEvent.click(await screen.findByTestId("chapter-draft-confirm-accept"))
    fireEvent.click(await screen.findByTestId("chapter-draft-open-memory"))
    expect(onOpenMemory).toHaveBeenCalledTimes(1)
  })
})

describe("ChapterDraftDock statements 补齐（s6-execute-statements）", () => {
  it("listDrafts 拒绝 → 草稿读不出来", async () => {
    render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        listDrafts={async () => {
          throw new Error("io")
        }}
      />,
    )
    expect((await screen.findByTestId("chapter-draft-note")).textContent).toContain("草稿读不出来。")
  })

  it("章节名非法 formalChapterPathForDraft 抛错 → 提示且不弹窗确认", async () => {
    const bad: ChapterDraft = { id: "bad", chapterName: "///", content: "x", createdAt: 1, status: "draft" }
    const acceptDraft = vi.fn()
    render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        listDrafts={async () => [bad]}
        acceptDraft={acceptDraft}
        pathExists={async () => false}
      />,
    )
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-bad"))
    expect((await screen.findByTestId("chapter-draft-note")).textContent).toContain("草稿没有章节名")
    expect(screen.queryByTestId("chapter-draft-confirm")).toBeNull()
    expect(acceptDraft).not.toHaveBeenCalled()
  })

  it("pathExists 拒绝 → 回退已占用（会覆盖）", async () => {
    render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        listDrafts={async () => [draft]}
        pathExists={async () => {
          throw new Error("fs")
        }}
      />,
    )
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
    expect((await screen.findByTestId("chapter-draft-confirm")).textContent).toContain("会覆盖")
  })

  it("acceptDraft 拒绝（Error）→ 透出错误 message", async () => {
    const acceptDraft = vi.fn(async () => {
      throw new Error("写入失败")
    })
    render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        listDrafts={async () => [draft]}
        acceptDraft={acceptDraft}
        pathExists={async () => false}
      />,
    )
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
    fireEvent.click(await screen.findByTestId("chapter-draft-confirm-accept"))
    expect((await screen.findByTestId("chapter-draft-note")).textContent).toContain("写入失败")
  })

  it("acceptDraft 非 Error 拒绝 → 兜底文案", async () => {
    const acceptDraft = vi.fn(async (): Promise<never> => {
       
      throw "plain"
    })
    render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        listDrafts={async () => [draft]}
        acceptDraft={acceptDraft}
        pathExists={async () => false}
      />,
    )
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
    fireEvent.click(await screen.findByTestId("chapter-draft-confirm-accept"))
    expect((await screen.findByTestId("chapter-draft-note")).textContent).toContain("没有写入正式章")
  })

  it("projectPath 为空 → 先开书提示（早期返回）", () => {
    render(<ChapterDraftDock projectPath="" selectedFile={null} listDrafts={async () => []} />)
    expect(screen.getByText("先打开一本书，才能采纳草稿。")).toBeTruthy()
  })

  it("saved 状态草稿显示已写入且无采纳按钮", async () => {
    const saved: ChapterDraft = { ...draft, status: "saved" }
    render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile={null}
        listDrafts={async () => [saved]}
      />,
    )
    expect(await screen.findByText("已写入正式章")).toBeTruthy()
    expect(screen.queryByTestId("chapter-draft-adopt-d1")).toBeNull()
  })
})

describe("G2 采纳即回填四态", () => {
  const resolvedPath = "C:/book/正文/第01章.md"

  function renderDock(overrides: {
    adoptAndIngest?: ChapterDraftDockAdoptAndIngest
    acceptDraft?: () => Promise<unknown>
    onAdopted?: (path: string) => void
    onOpenMemory?: () => void
    listDrafts?: () => Promise<ChapterDraft[]>
  }) {
    return render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile={resolvedPath}
        listDrafts={overrides.listDrafts ?? (async () => [draft])}
        acceptDraft={overrides.acceptDraft as never}
        adoptAndIngest={overrides.adoptAndIngest}
        onAdopted={overrides.onAdopted}
        onOpenMemory={overrides.onOpenMemory}
        pathExists={async () => false}
      />,
    )
  }

  it("C3-0 两步确认：第一步只展开确认面板，不写盘、不 ingest", async () => {
    const adoptAndIngest = vi.fn<ChapterDraftDockAdoptAndIngest>()
    const acceptDraft = vi.fn()
    renderDock({ adoptAndIngest, acceptDraft })
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
    expect(await screen.findByTestId("chapter-draft-confirm")).toBeTruthy()
    expect(screen.getByTestId("chapter-draft-confirm-accept")).toBeTruthy()
    expect(adoptAndIngest).not.toHaveBeenCalled()
    expect(acceptDraft).not.toHaveBeenCalled()
  })

  it("C3-1 ok：采纳 + 记忆回填完成，庆祝态与「查看记忆更新」入口可点", async () => {
    const onAdopted = vi.fn()
    const onOpenMemory = vi.fn()
    const listDrafts = vi.fn(async () => [draft])
    const adoptAndIngest = vi.fn(async (input: ChapterDraftDockAdoptAndIngestInput) => {
      input.onAcceptSettled?.()
      return { formalChapterPath: resolvedPath, ingest: "ok" as const }
    })
    renderDock({ adoptAndIngest, onAdopted, onOpenMemory, listDrafts })
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
    fireEvent.click(await screen.findByTestId("chapter-draft-confirm-accept"))
    const note = await screen.findByTestId("chapter-draft-note")
    await waitFor(() => expect(note.textContent).toContain("记忆回填完成"))
    expect(adoptAndIngest).toHaveBeenCalledTimes(1)
    expect(adoptAndIngest).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: "C:/book",
        draftId: "d1",
        chapterName: "第01章",
        chapterNumber: 1,
        formalChapterPath: resolvedPath,
        onAcceptSettled: expect.any(Function),
      }),
    )
    expect(note.textContent).toContain("已写入正式章：C:/book/正文/第01章.md")
    expect(note.getAttribute("role")).toBe("status")
    // 语气分层：只有 ok 才是绿色成功庆祝块。
    expect(note.getAttribute("data-tone")).toBe("success")
    expect(note.className).toContain("bg-success/10")
    expect(note.className).toContain("border-success/40")
    expect(note.className).toContain("draft-celebrate")
    expect(note.className).not.toContain("bg-warning")
    expect(note.className).not.toContain("bg-destructive")
    expect(onAdopted).toHaveBeenCalledWith(resolvedPath)
    expect(listDrafts.mock.calls.length).toBeGreaterThan(1)
    fireEvent.click(screen.getByTestId("chapter-draft-open-memory"))
    expect(onOpenMemory).toHaveBeenCalledTimes(1)
  })

  it("C3-2 skipped-config：按设置跳过回填", async () => {
    const adoptAndIngest = vi.fn(async (input: ChapterDraftDockAdoptAndIngestInput) => {
      input.onAcceptSettled?.()
      return { formalChapterPath: resolvedPath, ingest: "skipped-config" as const }
    })
    renderDock({ adoptAndIngest })
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
    fireEvent.click(await screen.findByTestId("chapter-draft-confirm-accept"))
    const note = await screen.findByTestId("chapter-draft-note")
    await waitFor(() => expect(note.textContent).toContain("已按设置跳过记忆回填"))
    expect(note.textContent).toContain("已写入正式章：")
    expect(note.textContent).toContain("autoIngestOnSave 关闭")
    expect(note.textContent).not.toContain("记忆回填完成")
    expect(note.textContent).not.toContain("记忆回填失败")
    // 跳过不是成功：警示语气，无绿色/庆祝语义。
    expect(note.getAttribute("data-tone")).toBe("warning")
    expect(note.className).toContain("border-warning/40")
    expect(note.className).toContain("bg-warning/10")
    expect(note.className).not.toContain("bg-success")
    expect(note.className).not.toContain("draft-celebrate")
  })

  it("C3-3 skipped-no-model：无可用模型跳过", async () => {
    const adoptAndIngest = vi.fn(async (input: ChapterDraftDockAdoptAndIngestInput) => {
      input.onAcceptSettled?.()
      return { formalChapterPath: resolvedPath, ingest: "skipped-no-model" as const }
    })
    renderDock({ adoptAndIngest })
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
    fireEvent.click(await screen.findByTestId("chapter-draft-confirm-accept"))
    const note = await screen.findByTestId("chapter-draft-note")
    await waitFor(() => expect(note.textContent).toContain("未配置可用提取模型，记忆回填已跳过"))
    expect(note.textContent).not.toContain("记忆回填完成")
    expect(note.textContent).not.toContain("记忆回填失败")
    expect(note.textContent).not.toContain("autoIngestOnSave")
    // 与 skipped-config 同属警示语气，但文案仍各自可区分（见 C3-7）。
    expect(note.getAttribute("data-tone")).toBe("warning")
    expect(note.className).toContain("bg-warning/10")
    expect(note.className).not.toContain("bg-success")
    expect(note.className).not.toContain("draft-celebrate")
  })

  it("C3-4 failed：回填失败如实呈现（不掩盖已写正文）", async () => {
    const onAdopted = vi.fn()
    const adoptAndIngest = vi.fn(
      async (input: ChapterDraftDockAdoptAndIngestInput): Promise<AcceptDraftAndIngestResult> => {
        input.onAcceptSettled?.()
        return { formalChapterPath: resolvedPath, ingest: "failed", failReason: "extract_failed" }
      },
    )
    renderDock({ adoptAndIngest, onAdopted })
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
    fireEvent.click(await screen.findByTestId("chapter-draft-confirm-accept"))
    const note = await screen.findByTestId("chapter-draft-note")
    await waitFor(() => expect(note.textContent).toContain("记忆回填失败：extract_failed"))
    expect(note.textContent).toContain("已写入正式章：")
    expect(onAdopted).toHaveBeenCalledWith(resolvedPath)
    // 回填失败用错误语气，仍保留「已写入正式章」事实。
    expect(note.getAttribute("data-tone")).toBe("error")
    expect(note.className).toContain("border-destructive/40")
    expect(note.className).toContain("bg-destructive/10")
    expect(note.className).not.toContain("bg-success")
    expect(note.className).not.toContain("draft-celebrate")
  })

  it("C3-7 四态语气可区分：ok=成功块，skipped-*=警示块，failed=错误块，文案四态各异", async () => {
    const cases = [
      { ingest: "ok" as const, expectText: "记忆回填完成", tone: "success", has: "bg-success/10", hasNot: "bg-warning/10" },
      {
        ingest: "skipped-config" as const,
        expectText: "已按设置跳过记忆回填",
        tone: "warning",
        has: "bg-warning/10",
        hasNot: "bg-success",
      },
      {
        ingest: "skipped-no-model" as const,
        expectText: "记忆回填已跳过",
        tone: "warning",
        has: "border-warning/40",
        hasNot: "bg-success",
      },
      {
        ingest: "failed" as const,
        expectText: "记忆回填失败：extract_failed",
        tone: "error",
        has: "bg-destructive/10",
        hasNot: "bg-success",
      },
    ]
    const seen: { tone: string | null; text: string }[] = []
    for (const item of cases) {
      const adoptAndIngest = vi.fn(
        async (input: ChapterDraftDockAdoptAndIngestInput): Promise<AcceptDraftAndIngestResult> => {
          input.onAcceptSettled?.()
          return {
            formalChapterPath: resolvedPath,
            ingest: item.ingest,
            failReason: item.ingest === "failed" ? "extract_failed" : undefined,
          }
        },
      )
      const { unmount } = renderDock({ adoptAndIngest })
      fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
      fireEvent.click(await screen.findByTestId("chapter-draft-confirm-accept"))
      const note = await screen.findByTestId("chapter-draft-note")
      await waitFor(() => expect(note.textContent).toContain(item.expectText))
      expect(note.getAttribute("data-tone")).toBe(item.tone)
      expect(note.className).toContain(item.has)
      expect(note.className).not.toContain(item.hasNot)
      // 「已落盘」事实在任何语气下都不丢。
      expect(note.textContent).toContain("已写入正式章：")
      seen.push({ tone: note.getAttribute("data-tone"), text: note.textContent ?? "" })
      unmount()
    }
    // 三种语气覆盖四态（两种 skipped 共享警示语气），四态文案两两不同。
    expect(seen.map((entry) => entry.tone)).toEqual(["success", "warning", "warning", "error"])
    expect(new Set(seen.map((entry) => entry.text)).size).toBe(4)
  })

  it("C3-5 accept 抛错不 ingest（settled 回调未触发）", async () => {
    const onAdopted = vi.fn()
    const acceptDraft = vi.fn()
    const adoptAndIngest = vi.fn(
      async (_input: ChapterDraftDockAdoptAndIngestInput): Promise<AcceptDraftAndIngestResult> => {
        throw new Error("采纳草稿必须先确认")
      },
    )
    renderDock({ adoptAndIngest, acceptDraft, onAdopted })
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
    fireEvent.click(await screen.findByTestId("chapter-draft-confirm-accept"))
    const note = await screen.findByTestId("chapter-draft-note")
    await waitFor(() => expect(note.textContent).toBe("采纳草稿必须先确认"))
    expect(note.textContent).not.toContain("已写入正式章：")
    expect(note.textContent).not.toContain("记忆回填")
    expect(note.getAttribute("role")).toBe("status")
    expect(acceptDraft).not.toHaveBeenCalled()
    expect(onAdopted).not.toHaveBeenCalled()
  })

  it("C3-6 accept 已落盘后 ingest 抛错：不掩盖已写正文、不回滚、确认面板已关", async () => {
    const onAdopted = vi.fn()
    const listDrafts = vi.fn(async () => [draft])
    const adoptAndIngest = vi.fn(
      async (input: ChapterDraftDockAdoptAndIngestInput): Promise<AcceptDraftAndIngestResult> => {
        input.onAcceptSettled?.()
        throw new Error("snapshot 写盘失败")
      },
    )
    renderDock({ adoptAndIngest, onAdopted, listDrafts })
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
    fireEvent.click(await screen.findByTestId("chapter-draft-confirm-accept"))
    const note = await screen.findByTestId("chapter-draft-note")
    await waitFor(() => expect(note.textContent).toContain("记忆回填失败：snapshot 写盘失败"))
    expect(note.textContent).toContain("已写入正式章：C:/book/正文/第01章.md")
    expect(note.textContent).not.toContain("采纳失败")
    expect(note.getAttribute("role")).toBe("status")
    // 已落盘但回填抛错 → 错误语气（不得用绿色成功块）。
    expect(note.getAttribute("data-tone")).toBe("error")
    expect(note.className).toContain("bg-destructive/10")
    expect(note.className).not.toContain("bg-success")
    expect(note.className).not.toContain("draft-celebrate")
    expect(onAdopted).toHaveBeenCalledWith(resolvedPath)
    expect(listDrafts.mock.calls.length).toBeGreaterThan(1)
    // 面板已关：无法二次确认造成重复 accept/ingest
    expect(screen.queryByTestId("chapter-draft-confirm")).toBeNull()
    expect(adoptAndIngest).toHaveBeenCalledTimes(1)
  })
})

describe("ChapterDraftDock A01 门禁", () => {
  it("绑定 manual_review 草稿显示门禁提示且不可点采纳；普通草稿照旧可采纳", async () => {
    const bound: ChapterDraft = {
      ...draft,
      adoptionGate: { status: "manual_review" },
    }
    const ordinary: ChapterDraft = {
      ...draft,
      id: "d2",
      chapterName: "第02章",
      content: "第二章正文",
    }
    const acceptDraft = vi.fn(async () => ({ formalChapterPath: "C:/book/正文/第01章.md" }))
    render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        listDrafts={async () => [bound, ordinary]}
        acceptDraft={acceptDraft}
        pathExists={async () => false}
      />,
    )
    expect(await screen.findByTestId("chapter-draft-gate-d1")).toBeTruthy()
    expect(screen.queryByTestId("chapter-draft-adopt-d1")).toBeNull()
    expect(await screen.findByTestId("chapter-draft-adopt-d2")).toBeTruthy()
  })

  it("passed 回执草稿走确认流并把复核期正文透传进 accept", async () => {
    const passed: ChapterDraft = {
      ...draft,
      adoptionGate: { status: "passed", bodySha256: "a".repeat(64) },
    }
    const acceptDraft = vi.fn(async () => ({ formalChapterPath: "C:/book/正文/第01章.md" }))
    render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        listDrafts={async () => [passed]}
        acceptDraft={acceptDraft}
        pathExists={async () => false}
      />,
    )
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
    fireEvent.click(await screen.findByTestId("chapter-draft-confirm-accept"))
    await waitFor(() => expect(acceptDraft).toHaveBeenCalledTimes(1))
    expect(acceptDraft).toHaveBeenCalledWith(expect.objectContaining({
      draftId: "d1",
      expectedDraftContent: "正文",
    }))
  })

  it("U-5：门控拦截草稿在传入 onOpenGateRerun 时渲染「前往重跑门控」按钮并触发回调", async () => {
    const bound: ChapterDraft = {
      ...draft,
      adoptionGate: { status: "manual_review" },
    }
    const onOpenGateRerun = vi.fn()
    const { unmount } = render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        listDrafts={async () => [bound]}
        pathExists={async () => false}
        onOpenGateRerun={onOpenGateRerun}
      />,
    )
    const gateNote = await screen.findByTestId("chapter-draft-gate-d1")
    expect(gateNote.textContent).toContain("主控 → AI 实况")
    const goBtn = screen.getByTestId("chapter-draft-gate-go-d1")
    expect(goBtn.textContent).toContain("前往重跑门控")
    fireEvent.click(goBtn)
    expect(onOpenGateRerun).toHaveBeenCalledTimes(1)
    unmount()

    render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        listDrafts={async () => [bound]}
        pathExists={async () => false}
      />,
    )
    await screen.findByTestId("chapter-draft-gate-d1")
    expect(screen.queryByTestId("chapter-draft-gate-go-d1")).toBeNull()
  })

  it("R2-U02 / BLOCKING-3：展示 5 态门控徽章、预览正文、覆盖对比、截断稿去编辑器修订与 discardChapterDraft 丢弃", async () => {
    const { useWikiStore } = await import("@/stores/wiki-store")
    useWikiStore.setState({ selectedFile: null, activeView: "antigravityAcp" })

    const partialDraft: ChapterDraft = { ...draft, id: "d_partial", partial: true, content: "半截正文" }
    const discardedDraft: ChapterDraft = { ...draft, id: "d_failed", status: "failed", content: "已废弃" }
    const discardDraft = vi.fn(async () => {})
    const readTargetFile = vi.fn(async () => "旧正式章第一行")

    render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        listDrafts={async () => [draft, partialDraft, discardedDraft]}
        discardDraft={discardDraft}
        readTargetFile={readTargetFile}
        pathExists={async () => true}
      />,
    )

    // status=failed 默认隐藏
    await screen.findByTestId("chapter-draft-d1")
    expect(screen.queryByTestId("chapter-draft-d_failed")).toBeNull()

    // 5 态门控徽章
    expect(screen.getByTestId("chapter-draft-gate-badge-d1").getAttribute("data-gate-status")).toBe("passed")
    expect(screen.getByTestId("chapter-draft-gate-badge-d_partial").getAttribute("data-gate-status")).toBe("partial")

    // 预览正文
    fireEvent.click(screen.getByTestId("chapter-draft-preview-d1"))
    expect((await screen.findByTestId("draft-preview-body")).textContent).toContain("正文")
    fireEvent.click(screen.getAllByRole("button", { name: "关闭" })[0])

    // 覆盖对比 (Diff)
    fireEvent.click(screen.getByTestId("chapter-draft-adopt-d1"))
    fireEvent.click(await screen.findByTestId("chapter-draft-confirm-diff"))
    await waitFor(() => expect(readTargetFile).toHaveBeenCalledWith("C:/book/正文/第01章.md"))
    expect((await screen.findByTestId("draft-diff-line-1")).textContent).toContain("- 旧正式章第一行")
    fireEvent.click(screen.getAllByRole("button", { name: "关闭" })[0])

    // partial 截断稿：去编辑器修订选中 .qm-drafts/{id}.md 并切 wiki
    fireEvent.click(screen.getByTestId("chapter-draft-edit-d_partial"))
    expect(useWikiStore.getState().selectedFile).toBe("C:/book/.qm-drafts/d_partial.md")
    expect(useWikiStore.getState().activeView).toBe("wiki")

    // partial 截断稿：丢弃走 discardChapterDraft
    fireEvent.click(screen.getByTestId("chapter-draft-discard-d_partial"))
    await waitFor(() => expect(discardDraft).toHaveBeenCalledWith("C:/book", "d_partial"))
  })

  it("S3-PR2：右 Dock 原地生成草稿后，门控拦截期间不解锁采纳", async () => {
    const store: ChapterDraft[] = []
    const onRunInlineGenerate = vi.fn(async (_goal: string) => {
      store.push({
        ...draft,
        id: "d_inline",
        chapterName: "第02章 起风",
        adoptionGate: { status: "manual_review" },
      })
      return { ok: true, message: "草稿已生成，请在下方运行门控复核后再采纳定稿。" }
    })
    const onRunInlineGateReview = vi.fn(async (target: ChapterDraft) => {
      target.adoptionGate = { status: "blocked" }
      return { passed: false, status: "blocked" as const, summary: "设定一致性拦截" }
    })

    render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        listDrafts={async () => [...store]}
        pathExists={async () => false}
        onRunInlineGenerate={onRunInlineGenerate}
        onRunInlineGateReview={onRunInlineGateReview}
      />,
    )

    const goalInput = await screen.findByTestId("chapter-draft-inline-goal")
    fireEvent.change(goalInput, { target: { value: "  让主角进城探访  " } })
    fireEvent.click(screen.getByTestId("chapter-draft-inline-generate-btn"))

    await waitFor(() => expect(onRunInlineGenerate).toHaveBeenCalledWith("让主角进城探访"))
    expect(await screen.findByTestId("chapter-draft-d_inline")).toBeTruthy()
    expect(screen.getByTestId("chapter-draft-inline-feedback").getAttribute("data-tone")).toBe("success")
    expect(screen.queryByTestId("chapter-draft-adopt-d_inline")).toBeNull()

    fireEvent.click(screen.getByTestId("chapter-draft-inline-gate-d_inline"))
    await waitFor(() => expect(onRunInlineGateReview).toHaveBeenCalledTimes(1))
    const feedback = screen.getByTestId("chapter-draft-inline-feedback")
    expect(feedback.getAttribute("data-tone")).toBe("error")
    expect(feedback.textContent).toContain("设定一致性拦截")
    expect(screen.queryByTestId("chapter-draft-adopt-d_inline")).toBeNull()
  })

  it("S3-PR2：右 Dock 原地门控复核通过后立即解锁采纳并完成二次确认定稿", async () => {
    const store: ChapterDraft[] = [
      {
        ...draft,
        id: "d_gate_ok",
        adoptionGate: { status: "manual_review" },
      },
    ]
    const acceptDraft = vi.fn(async () => ({ formalChapterPath: "C:/book/正文/第01章.md" }))
    const onRunInlineGateReview = vi.fn(async (target: ChapterDraft) => {
      target.adoptionGate = { status: "passed" }
      return { passed: true, status: "passed" as const, summary: "全部门控通过" }
    })

    render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        listDrafts={async () => [...store]}
        acceptDraft={acceptDraft}
        pathExists={async () => false}
        onRunInlineGateReview={onRunInlineGateReview}
      />,
    )

    const gateBtn = await screen.findByTestId("chapter-draft-inline-gate-d_gate_ok")
    expect(screen.queryByTestId("chapter-draft-adopt-d_gate_ok")).toBeNull()
    fireEvent.click(gateBtn)

    await waitFor(() => expect(onRunInlineGateReview).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId("chapter-draft-inline-feedback").getAttribute("data-tone")).toBe("success")

    const adoptBtn = await screen.findByTestId("chapter-draft-adopt-d_gate_ok")
    fireEvent.click(adoptBtn)
    fireEvent.click(await screen.findByTestId("chapter-draft-confirm-accept"))
    await waitFor(() =>
      expect(acceptDraft).toHaveBeenCalledWith(
        expect.objectContaining({ projectPath: "C:/book", draftId: "d_gate_ok" }),
      ),
    )
  })

  it("S3-PR2：切换 projectPath 时重置进行中的原地起草与反馈，阻止旧书回调污染新书", async () => {
    let resolveStaleGenerate!: (v: { ok: boolean; message: string }) => void
    const staleGen = new Promise<{ ok: boolean; message: string }>((resolve) => {
      resolveStaleGenerate = resolve
    })
    const onRunInlineGenerate = vi.fn(async () => staleGen)

    const { rerender } = render(
      <ChapterDraftDock
        projectPath="C:/book-a"
        selectedFile={null}
        listDrafts={async () => []}
        onRunInlineGenerate={onRunInlineGenerate}
      />,
    )

    fireEvent.change(await screen.findByTestId("chapter-draft-inline-goal"), {
      target: { value: "旧书草稿" },
    })
    fireEvent.click(screen.getByTestId("chapter-draft-inline-generate-btn"))
    await waitFor(() => expect(onRunInlineGenerate).toHaveBeenCalledTimes(1))
    expect((screen.getByTestId("chapter-draft-inline-generate-btn") as HTMLButtonElement).disabled).toBe(true)

    // 切换到新书：按钮立即恢复可用，输入框清空
    rerender(
      <ChapterDraftDock
        projectPath="C:/book-b"
        selectedFile={null}
        listDrafts={async () => []}
        onRunInlineGenerate={onRunInlineGenerate}
      />,
    )
    await waitFor(() => {
      expect((screen.getByTestId("chapter-draft-inline-generate-btn") as HTMLButtonElement).disabled).toBe(false)
    })
    expect((screen.getByTestId("chapter-draft-inline-goal") as HTMLInputElement).value).toBe("")

    // 旧书异步完成后不得污染新书界面
    await act(async () => {
      resolveStaleGenerate({ ok: true, message: "旧书完成提示" })
    })
    expect(screen.queryByTestId("chapter-draft-inline-feedback")).toBeNull()
  })

  it("W3-05：展示待确认写入预览，保留现有采纳控制且确认/拒绝分别触发对应回调", async () => {
    const pendingStep: MainControlStep = {
      callId: "pending-stage2-1",
      name: "director_commit_phase",
      params: { phase: "stage2" },
      status: "approval_required",
      preview: "- 目标文件：.novel/director-pipeline.json\n- 推进第二阶段导演节点",
      at: 100,
    }
    const acceptDraft = vi.fn()
    const onApprovePendingWrite = vi.fn(async () => ({
      ok: true,
      message: "已确认并写入目标文件。",
    }))
    const onRejectPendingWrite = vi.fn(async () => ({
      ok: true,
      message: "已拒绝该写入操作，未修改任何文件。",
    }))

    const { rerender } = render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        listDrafts={async () => [draft]}
        acceptDraft={acceptDraft}
        pathExists={async () => false}
        pendingApprovals={[pendingStep]}
        onApprovePendingWrite={onApprovePendingWrite}
        onRejectPendingWrite={onRejectPendingWrite}
      />,
    )

    expect(await screen.findByTestId("chapter-draft-pending-approval")).toBeTruthy()
    expect(screen.getByTestId("pending-approval-target-pending-stage2-1").textContent).toBe(
      ".novel/director-pipeline.json",
    )
    // 原有草稿采纳控件依然保持可用
    expect(await screen.findByTestId("chapter-draft-adopt-d1")).toBeTruthy()
    expect(onApprovePendingWrite).not.toHaveBeenCalled()
    expect(onRejectPendingWrite).not.toHaveBeenCalled()
    expect(acceptDraft).not.toHaveBeenCalled()

    await act(async () => {
      fireEvent.click(screen.getByTestId("pending-approval-confirm-pending-stage2-1"))
    })
    expect(onApprovePendingWrite).toHaveBeenCalledWith(pendingStep)
    expect(screen.getByTestId("chapter-draft-inline-feedback").textContent).toContain("已确认并写入目标文件")

    await act(async () => {
      fireEvent.click(screen.getByTestId("pending-approval-reject-pending-stage2-1"))
    })
    expect(onRejectPendingWrite).toHaveBeenCalledWith(pendingStep)
    expect(screen.getByTestId("chapter-draft-inline-feedback").textContent).toContain("已拒绝该写入操作")

    // 切换项目时废弃旧书中挂起的审批异步响应
    let resolveStaleApprove!: (value: { ok: boolean; message: string }) => void
    const slowApprove = vi.fn(
      () =>
        new Promise<{ ok: boolean; message: string }>((resolve) => {
          resolveStaleApprove = resolve
        }),
    )
    rerender(
      <ChapterDraftDock
        projectPath="C:/book-a"
        selectedFile={null}
        listDrafts={async () => []}
        pendingApprovals={[pendingStep]}
        onApprovePendingWrite={slowApprove}
      />,
    )
    fireEvent.click(await screen.findByTestId("pending-approval-confirm-pending-stage2-1"))
    await waitFor(() => expect(slowApprove).toHaveBeenCalledTimes(1))

    rerender(
      <ChapterDraftDock
        projectPath="C:/book-b"
        selectedFile={null}
        listDrafts={async () => []}
        pendingApprovals={[]}
        onApprovePendingWrite={slowApprove}
      />,
    )
    await act(async () => {
      resolveStaleApprove({ ok: true, message: "旧书写入完成" })
    })
    expect(screen.queryByTestId("chapter-draft-inline-feedback")).toBeNull()
  })

  it("TASK-W3-09：skipped-no-model 展示恢复引导并透传设置/手动回填回调，其余状态不展示且缺省平滑降级", async () => {
    const onOpenExtractSettings = vi.fn()
    const onOpenSnapshotIngest = vi.fn()
    let currentIngest: AcceptDraftAndIngestResult["ingest"] = "skipped-no-model"
    const adoptAndIngest = vi.fn<ChapterDraftDockAdoptAndIngest>(async (input) => {
      input.onAcceptSettled?.()
      return { formalChapterPath: "C:/book/正文/第01章.md", ingest: currentIngest }
    })

    const { rerender } = render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        listDrafts={async () => [draft]}
        adoptAndIngest={adoptAndIngest}
        pathExists={async () => false}
        onOpenExtractSettings={onOpenExtractSettings}
        onOpenSnapshotIngest={onOpenSnapshotIngest}
      />,
    )

    // 未采纳前不渲染恢复引导
    expect(screen.queryByTestId("chapter-draft-ingest-guidance")).toBeNull()

    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
    fireEvent.click(await screen.findByTestId("chapter-draft-confirm-accept"))
    expect(await screen.findByTestId("chapter-draft-ingest-guidance")).toBeTruthy()
    const settingsBtn = document.getElementById("chapter-draft-open-extract-settings")
    const ingestBtn = document.getElementById("chapter-draft-open-snapshot-ingest")
    expect(settingsBtn).toBeTruthy()
    expect(ingestBtn).toBeTruthy()
    fireEvent.click(settingsBtn!)
    fireEvent.click(ingestBtn!)
    expect(onOpenExtractSettings).toHaveBeenCalledTimes(1)
    expect(onOpenSnapshotIngest).toHaveBeenCalledTimes(1)

    // 下一轮采纳为 ok 时清除 skipped-no-model 引导
    currentIngest = "ok"
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
    expect(screen.queryByTestId("chapter-draft-ingest-guidance")).toBeNull()
    fireEvent.click(await screen.findByTestId("chapter-draft-confirm-accept"))
    await waitFor(() =>
      expect(screen.getByTestId("chapter-draft-note").textContent).toContain("记忆回填完成"),
    )
    expect(screen.queryByTestId("chapter-draft-ingest-guidance")).toBeNull()

    // 未传可选回调时平滑降级：仍展示指引文案，但不渲染无响应按钮
    currentIngest = "skipped-no-model"
    rerender(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        listDrafts={async () => [draft]}
        adoptAndIngest={adoptAndIngest}
        pathExists={async () => false}
      />,
    )
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
    fireEvent.click(await screen.findByTestId("chapter-draft-confirm-accept"))
    expect(await screen.findByTestId("chapter-draft-ingest-guidance")).toBeTruthy()
    expect(screen.getByTestId("chapter-draft-ingest-guidance-fallback")).toBeTruthy()
    expect(screen.queryByTestId("chapter-draft-open-extract-settings")).toBeNull()
    expect(screen.queryByTestId("chapter-draft-open-snapshot-ingest")).toBeNull()
  })

  it("TASK-W3-09 回归：confirmAdopt 异步等待期间切换 projectPath，阻止旧书污染 lastIngestStatus/note/onAdopted", async () => {
    let resolveAdoptA!: (res: AcceptDraftAndIngestResult) => void
    let rejectAdoptB!: (err: unknown) => void
    const adoptAndIngest = vi
      .fn<ChapterDraftDockAdoptAndIngest>()
      .mockImplementationOnce(
        () =>
          new Promise<AcceptDraftAndIngestResult>((resolve) => {
            resolveAdoptA = resolve
          }),
      )
      .mockImplementationOnce(
        (input) =>
          new Promise<AcceptDraftAndIngestResult>((_, reject) => {
            input.onAcceptSettled?.()
            rejectAdoptB = reject
          }),
      )
    const onAdopted = vi.fn()
    const { useWikiStore } = await import("@/stores/wiki-store")
    const versionBefore = useWikiStore.getState().dataVersion

    const { rerender } = render(
      <ChapterDraftDock
        projectPath="C:/book-a"
        selectedFile={null}
        listDrafts={async () => [draft]}
        adoptAndIngest={adoptAndIngest}
        pathExists={async () => false}
        onAdopted={onAdopted}
      />,
    )

    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
    fireEvent.click(await screen.findByTestId("chapter-draft-confirm-accept"))
    await waitFor(() => expect(adoptAndIngest).toHaveBeenCalledTimes(1))

    // 1) 在 book-a 采纳尚未完成时切到 book-b
    rerender(
      <ChapterDraftDock
        projectPath="C:/book-b"
        selectedFile={null}
        listDrafts={async () => [draft]}
        adoptAndIngest={adoptAndIngest}
        pathExists={async () => false}
        onAdopted={onAdopted}
      />,
    )
    expect(screen.queryByTestId("chapter-draft-confirm")).toBeNull()

    await act(async () => {
      resolveAdoptA({ formalChapterPath: "C:/book-a/wiki/chapters/第01章.md", ingest: "skipped-no-model" })
    })
    expect(onAdopted).not.toHaveBeenCalled()
    expect(screen.queryByTestId("chapter-draft-note")).toBeNull()
    expect(screen.queryByTestId("chapter-draft-ingest-guidance")).toBeNull()
    expect(useWikiStore.getState().dataVersion).toBe(versionBefore)

    // 2) 在 book-b 发起采纳并标记 acceptSettled，随后切到 book-c 再 reject
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
    fireEvent.click(await screen.findByTestId("chapter-draft-confirm-accept"))
    await waitFor(() => expect(adoptAndIngest).toHaveBeenCalledTimes(2))

    rerender(
      <ChapterDraftDock
        projectPath="C:/book-c"
        selectedFile={null}
        listDrafts={async () => [draft]}
        adoptAndIngest={adoptAndIngest}
        pathExists={async () => false}
        onAdopted={onAdopted}
      />,
    )
    await act(async () => {
      rejectAdoptB(new Error("late ingest failure from book-b"))
    })
    expect(onAdopted).not.toHaveBeenCalled()
    expect(screen.queryByTestId("chapter-draft-note")).toBeNull()
    expect(useWikiStore.getState().dataVersion).toBe(versionBefore)
  })

  it("TASK-W3-09 回归：confirmAdopt 异步等待期间组件卸载，不调用 onAdopted 或 bumpDataVersion", async () => {
    let resolveAdopt!: (res: AcceptDraftAndIngestResult) => void
    const adoptAndIngest = vi.fn<ChapterDraftDockAdoptAndIngest>(
      () =>
        new Promise<AcceptDraftAndIngestResult>((resolve) => {
          resolveAdopt = resolve
        }),
    )
    const onAdopted = vi.fn()
    const { useWikiStore } = await import("@/stores/wiki-store")
    const versionBefore = useWikiStore.getState().dataVersion

    const { unmount } = render(
      <ChapterDraftDock
        projectPath="C:/book-a"
        selectedFile={null}
        listDrafts={async () => [draft]}
        adoptAndIngest={adoptAndIngest}
        pathExists={async () => false}
        onAdopted={onAdopted}
      />,
    )

    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
    fireEvent.click(await screen.findByTestId("chapter-draft-confirm-accept"))
    await waitFor(() => expect(adoptAndIngest).toHaveBeenCalledTimes(1))

    unmount()
    await act(async () => {
      resolveAdopt({ formalChapterPath: "C:/book-a/wiki/chapters/第01章.md", ingest: "skipped-no-model" })
    })
    expect(onAdopted).not.toHaveBeenCalled()
    expect(useWikiStore.getState().dataVersion).toBe(versionBefore)
  })

  it("Wave A: 展示归档旧草稿按钮与 +5 轮精磨放行按钮", async () => {
    const oldDraft: ChapterDraft = { ...draft, id: "d_old", createdAt: 100 }
    const latestDraft: ChapterDraft = { ...draft, id: "d_latest", createdAt: 200, revisionRound: 5 }
    render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile={null}
        listDrafts={async () => [oldDraft, latestDraft]}
        pathExists={async () => false}
      />,
    )
    expect(await screen.findByTestId("chapter-draft-archive-stale")).toBeTruthy()
    expect(screen.getByTestId("chapter-draft-extend-fuse-d_latest")).toBeTruthy()
    expect(screen.queryByTestId("chapter-draft-extend-fuse-d_old")).toBeNull()
    expect(screen.getByTestId("chapter-draft-discard-d_old")).toBeTruthy()
    expect(screen.getByTestId("chapter-draft-discard-d_latest")).toBeTruthy()
  })

  it("Wave B coverage: covers edit-in-editor, Escape cancel, overwrite diff success/failure/unoccupied, pathExists fallback, and openMemory action", async () => {
    const { useWikiStore } = await import("@/stores/wiki-store")
    const setSelectedFileSpy = vi.fn()
    const setActiveViewSpy = vi.fn()
    const origSelected = useWikiStore.getState().setSelectedFile
    const origActive = useWikiStore.getState().setActiveView
    useWikiStore.setState({ setSelectedFile: setSelectedFileSpy, setActiveView: setActiveViewSpy })

    try {
      const partialDraft: ChapterDraft = { ...draft, id: "d_partial", partial: true }
      const onOpenMemory = vi.fn()
      const readTargetFile = vi.fn()
        .mockResolvedValueOnce("旧正文内容")
        .mockRejectedValueOnce(new Error("read diff fail"))
      const adoptAndIngest = vi.fn<ChapterDraftDockAdoptAndIngest>(async () => ({
        formalChapterPath: "C:/book/wiki/chapters/第01章.md",
        ingest: "ok",
      }))

      const { rerender } = render(
        <ChapterDraftDock
          projectPath="C:/book"
          selectedFile="C:/book/正文/第01章.md"
          listDrafts={async () => [draft, partialDraft]}
          readTargetFile={readTargetFile}
          adoptAndIngest={adoptAndIngest}
          pathExists={async () => {
            throw new Error("stat fail")
          }}
          onOpenMemory={onOpenMemory}
        />,
      )

      // 1) 编辑 partial 草稿跳转到编辑器
      fireEvent.click(await screen.findByTestId("chapter-draft-edit-d_partial"))
      expect(setSelectedFileSpy).toHaveBeenCalledWith("C:/book/.qm-drafts/d_partial.md")
      expect(setActiveViewSpy).toHaveBeenCalledWith("wiki")

      // 2) pathExists 抛错回退为 occupied=true，打开覆盖 diff（成功与失败）及 Escape 取消确认
      fireEvent.click(screen.getByTestId("chapter-draft-adopt-d1"))
      expect((await screen.findByTestId("chapter-draft-confirm")).textContent).toContain("会覆盖")
      fireEvent.click(screen.getByTestId("chapter-draft-confirm-diff"))
      await waitFor(() => expect(readTargetFile).toHaveBeenCalledTimes(1))
      fireEvent.keyDown(window, { key: "Tab" })
      expect(screen.getByTestId("chapter-draft-confirm")).toBeTruthy()
      fireEvent.keyDown(window, { key: "Escape" })
      expect(screen.queryByTestId("chapter-draft-confirm")).toBeNull()

      fireEvent.click(screen.getByTestId("chapter-draft-adopt-d1"))
      await screen.findByTestId("chapter-draft-confirm")
      fireEvent.click(screen.getByTestId("chapter-draft-confirm-diff"))
      await waitFor(() => expect(readTargetFile).toHaveBeenCalledTimes(2))

      // 3) 采纳成功后点击「查看记忆更新」
      fireEvent.click(screen.getByTestId("chapter-draft-confirm-accept"))
      const memBtn = await screen.findByTestId("chapter-draft-open-memory")
      fireEvent.click(memBtn)
      expect(onOpenMemory).toHaveBeenCalledTimes(1)

      // 4) unoccupied=false 场景触发 diff（直接跳过 readTargetFile）
      rerender(
        <ChapterDraftDock
          projectPath="C:/book-unocc"
          selectedFile="C:/book-unocc/正文/第01章.md"
          listDrafts={async () => [draft]}
          readTargetFile={readTargetFile}
          pathExists={async () => false}
        />,
      )
      fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
      await screen.findByTestId("chapter-draft-confirm")
      fireEvent.click(screen.getByTestId("chapter-draft-confirm-diff"))
      expect(readTargetFile).toHaveBeenCalledTimes(2)
    } finally {
      useWikiStore.setState({ setSelectedFile: origSelected, setActiveView: origActive })
    }
  })

  it("#196.2/#196.3 渲染 Stage 6 局部精修按钮与 replanDraft 人工确认写回卡片且不绕过 Draft-first", async () => {
    const acceptDraft = vi.fn()
    const onRunStage6Polish = vi.fn(async () => ({
      polishResult: {
        content: "精修后的正文",
        mode: "span_edits" as const,
        rolledBack: false,
        appliedEditsCount: 2,
        properNounCheck: { ok: true, missing: [], altered: [], summary: "ok" } as never,
        metaLeakResult: { leaked: false, matchedPatterns: [] } as never,
        qualityGateReport: { cleanedText: "精修后的正文", watermarkRemovedCount: 0, invisibleCharsStripped: 0 } as never,
      },
      draftUpdated: true,
      updatedDraftId: "d1-polished",
      updatedContent: "精修后的正文",
    }))
    const onApplyReplan = vi.fn(async () => ({
      ok: true,
      outlinePath: "C:/book/wiki/outlines/总大纲.md",
      appliedItemCount: 1,
    }))
    const pendingReplanEntries = [
      {
        id: "prop-replan-1",
        chapterNumber: 1,
        createdAt: "2026-12-30T00:00:00Z",
        replanDraft: {
          status: "pending_draft" as const,
          draftOnly: true as const,
          riskLevel: "medium" as const,
          totalStaleChapters: 1,
          boundedCount: 1,
          truncated: false,
          items: [
            {
              chapterNumber: 2,
              action: "replan_outline" as const,
              reason: "第1章改写导致铜钥匙线索前置",
              affectedEntities: ["铜钥匙"],
              suggestedPrompts: ["更新第2章冲突起点"],
            },
          ],
          summary: "第2章大纲受影响需重规划",
        },
      },
    ]

    render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        listDrafts={async () => [draft]}
        acceptDraft={acceptDraft}
        pathExists={async () => false}
        onRunStage6Polish={onRunStage6Polish}
        pendingReplanEntries={pendingReplanEntries}
        onApplyReplan={onApplyReplan}
      />,
    )

    // 1) Stage 6 局部精修按钮仅写回草稿，绝不调用 acceptDraft 绕过 Draft-first
    const polishBtn = await screen.findByTestId("chapter-draft-stage6-polish-d1")
    expect(onApplyReplan).not.toHaveBeenCalled()
    fireEvent.click(polishBtn)
    await waitFor(() => expect(onRunStage6Polish).toHaveBeenCalledTimes(1))
    expect(acceptDraft).not.toHaveBeenCalled()
    expect((await screen.findByTestId("chapter-draft-note")).textContent).toContain("Stage 6 局部精修")

    // 2) replanDraft 审阅卡片仅在人工点击确认按钮后才调用 applyReplanDraftToOutline(confirmed: true)
    expect(await screen.findByTestId("post-accept-replan-card")).toBeTruthy()
    expect(onApplyReplan).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("post-accept-replan-confirm-prop-replan-1"))
    await waitFor(() => expect(onApplyReplan).toHaveBeenCalledTimes(1))
    expect(onApplyReplan).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: "C:/book",
        confirmed: true,
        sourceChapterNumber: 1,
      }),
    )
    expect((await screen.findByTestId("chapter-draft-note")).textContent).toContain("原子写回大纲")
  })
})
