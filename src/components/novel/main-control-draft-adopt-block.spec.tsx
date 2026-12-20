/**
 * main-control-draft-adopt-block.spec — 主控采纳块的 selectedFile 透传（F16，jsdom）。
 *
 * 覆盖：
 * 1. selectedFile 与草稿同名 ⇒ 确认面板复用当前打开的文件（不新建同名新章）；
 * 2. selectedFile 为空 ⇒ 走 wiki/chapters 新建路径；
 * 3. selectedFile 异名 ⇒ 不误复用，仍新建 wiki/chapters 路径；
 * 4. 回归点：主控视图把 store.selectedFile 真的传进采纳块（此前恒 null ⇒ 分支不可达）。
 *
 * 路径解析用真实现（`resolveMainControlDraftTarget` → `formalChapterPathForDraft`），
 * 只把副作用边界（列草稿 / 采纳通道 / 文件探测）换成 mock，断言的是真语义。
 */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ChapterDraft } from "@/lib/novel/lifecycle-types"

const fileExists = vi.fn(async (_path: string) => false)
const readFile = vi.fn(async (_path: string) => "既有章节正文")
const listChapterDrafts = vi.fn(async (): Promise<unknown[]> => [])
const adoptMainControlDraft = vi.fn()
const discardChapterDraft = vi.fn(async () => {})
const runMainControlAgent = vi.fn()
const resolveWikiPath = vi.fn(async () => "/proj/wiki")
const saveTraceSnapshot = vi.fn(async (_projectPath: string, _snapshot: unknown) => true)
const rerunMainControlGates = vi.fn()
const listPendingTrainingProposalRules = vi.fn(async (_projectPath: string) => ({
  proposalPath: "/proj/.novel/post-accept-proposals.json",
  status: "empty",
  pendingRules: [] as unknown[],
  totalRules: 0,
}))
const reviewPendingTrainingProposalRules = vi.fn(async () => ({
  acceptedRules: [],
  rejectedIds: [],
  pendingCount: 0,
  rulePack: { id: "pack.learned-training", rules: [] },
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return { ...actual, fileExists, readFile }
})

const beginDraftConfirmation = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({})))
const cancelDraftConfirmation = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({})))

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    listChapterDrafts,
    discardChapterDraft,
    beginDraftConfirmation,
    cancelDraftConfirmation,
  }
})
vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    adoptMainControlDraft,
    runMainControlAgent,
    resolveWikiPath,
    saveTraceSnapshot,
    rerunMainControlGates,
    listPendingTrainingProposalRules,
    reviewPendingTrainingProposalRules,
  }
})

// 真实设置块由 main-control-settings-block.spec.tsx 覆盖
// （避免 ChatModelSelector 读 providerConfigs 在 jsdom 抛错）。
vi.mock("./main-control-settings-block", () => ({
  MainControlSettingsBlock: () => <div data-testid="main-control-settings" />,
}))

const wikiState = vi.hoisted(() => ({
  project: { id: "p1", path: "/proj" } as { id: string; path: string } | null,
  selectedFile: null as string | null,
  llmConfig: { provider: "openai", model: "gpt-test", apiKey: "k", baseUrl: "" },
  aiWorkflowMode: "standard" as "fast" | "standard" | "strict",
  novelMode: true,
  dataVersion: 1,
  novelConfig: {
    stageJournalEnabled: true as boolean | undefined,
    journalTtlMs: 3_600_000,
    chapterTargetChars: 3000,
    preWriteGateMode: "warn" as "warn" | "block" | undefined,
    reviewModel: "",
    sceneBreakdownEnabled: false,
    literaryPolishAfterGate: false,
    autoIngestOnSave: false,
  },
  setActiveView: vi.fn(),
  setSelectedFile: vi.fn(),
  bumpDataVersion: vi.fn(),
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  const state = {
    get project() {
      return wikiState.project
    },
    get selectedFile() {
      return wikiState.selectedFile
    },
    llmConfig: wikiState.llmConfig,
    get aiWorkflowMode() {
      return wikiState.aiWorkflowMode
    },
    get novelMode() {
      return wikiState.novelMode
    },
    get novelConfig() {
      return wikiState.novelConfig
    },
    get dataVersion() {
      return wikiState.dataVersion
    },
    get setActiveView() {
      return wikiState.setActiveView
    },
    get setSelectedFile() {
      return wikiState.setSelectedFile
    },
    get bumpDataVersion() {
      return wikiState.bumpDataVersion
    },
  }
  const useWikiStore = <T,>(selector: (s: typeof state) => T) => selector(state)
  return { ...actual, useWikiStore }
})

const { MainControlDraftAdoptBlock } = await import("./main-control-draft-adopt-block")
const { MainControlView } = await import("./main-control-view")
const { useMainControlRuntimeStore } = await import("@/stores/main-control-runtime-store")
const { getChapterWriteCoordinator } = await import("@/components/layout/preview-panel-helpers")

/** 草稿名与「当前打开的章」同名（复用分支的命中条件）。 */
const draftRow = { id: "draft_1_abc", chapterName: "第3章 旧梦", content: "正文", createdAt: 1, status: "draft" }
const CHAPTER_FILE = "/proj/wiki/volumes/第3章 旧梦.md"
const NEW_CHAPTER_PATH = "/proj/wiki/chapters/第3章 旧梦.md"

beforeEach(() => {
  fileExists.mockClear()
  fileExists.mockResolvedValue(false)
  readFile.mockReset()
  readFile.mockResolvedValue("既有章节正文")
  listChapterDrafts.mockReset()
  listChapterDrafts.mockResolvedValue([draftRow])
  adoptMainControlDraft.mockReset()
  adoptMainControlDraft.mockResolvedValue({ formalChapterPath: NEW_CHAPTER_PATH, ingest: "skipped-config" })
  discardChapterDraft.mockReset()
  discardChapterDraft.mockResolvedValue(undefined)
  runMainControlAgent.mockReset()
  saveTraceSnapshot.mockReset()
  saveTraceSnapshot.mockResolvedValue(true)
  rerunMainControlGates.mockReset()
  listPendingTrainingProposalRules.mockReset()
  listPendingTrainingProposalRules.mockResolvedValue({
    proposalPath: "/proj/.novel/post-accept-proposals.json",
    status: "empty",
    pendingRules: [],
    totalRules: 0,
  })
  reviewPendingTrainingProposalRules.mockReset()
  reviewPendingTrainingProposalRules.mockResolvedValue({
    acceptedRules: [],
    rejectedIds: [],
    pendingCount: 0,
    rulePack: { id: "pack.learned-training", rules: [] },
  })
  wikiState.selectedFile = null
  wikiState.dataVersion = 1
  wikiState.setActiveView.mockReset()
  wikiState.setSelectedFile.mockReset()
  wikiState.bumpDataVersion.mockReset()
})

afterEach(() => {
  cleanup()
  useMainControlRuntimeStore.getState().reset()
})

/** 展开第一步确认面板（解析目标路径并持久化 `confirming` 状态，不写正式章正文）。 */
async function openConfirmPanel(): Promise<string> {
  await waitFor(() => expect(screen.getByTestId("main-control-draft-adopt-draft_1_abc")).toBeTruthy())
  fireEvent.click(screen.getByTestId("main-control-draft-adopt-draft_1_abc"))
  await waitFor(() => expect(screen.getByTestId("main-control-draft-adopt-confirm")).toBeTruthy())
  return screen.getByTestId("main-control-draft-adopt-confirm").textContent ?? ""
}

describe("MainControlDraftAdoptBlock selectedFile（F16）", () => {
  it("selectedFile 与草稿同名：复用当前文件路径，确认采纳也带同一个 selectedFile", async () => {
    render(<MainControlDraftAdoptBlock projectPath="/proj" selectedFile={CHAPTER_FILE} />)
    const text = await openConfirmPanel()
    // 复用：目标就是当前打开的章，而不是 wiki/chapters 下另建一个同名文件。
    expect(text).toContain(CHAPTER_FILE)
    expect(text).not.toContain(NEW_CHAPTER_PATH)

    fireEvent.click(screen.getByTestId("main-control-draft-adopt-confirm-accept"))
    await waitFor(() => expect(adoptMainControlDraft).toHaveBeenCalledTimes(1))
    expect(adoptMainControlDraft).toHaveBeenCalledWith(
      expect.objectContaining({ draftId: "draft_1_abc", chapterName: "第3章 旧梦", confirmed: true, formalChapterPath: CHAPTER_FILE }),
    )
  })

  it("selectedFile 为空：落到 wiki/chapters 新建路径", async () => {
    render(<MainControlDraftAdoptBlock projectPath="/proj" selectedFile={null} />)
    const text = await openConfirmPanel()
    expect(text).toContain(NEW_CHAPTER_PATH)

    fireEvent.click(screen.getByTestId("main-control-draft-adopt-confirm-accept"))
    await waitFor(() => expect(adoptMainControlDraft).toHaveBeenCalledTimes(1))
    expect(adoptMainControlDraft).toHaveBeenCalledWith(
      expect.objectContaining({ formalChapterPath: NEW_CHAPTER_PATH, confirmed: true }),
    )
  })

  it("selectedFile 异名：不误复用当前文件，仍新建同名章", async () => {
    render(<MainControlDraftAdoptBlock projectPath="/proj" selectedFile="/proj/wiki/chapters/第9章 别梦.md" />)
    const text = await openConfirmPanel()
    expect(text).toContain(NEW_CHAPTER_PATH)
    expect(text).not.toContain("第9章 别梦")
  })
})

/**
 * 回归点：缺陷在入口（主控视图没传 prop），采纳块自身逻辑本来就是对的，
 * 所以必须渲染 MainControlView 才能守住这条路径。
 */
describe("MainControlView → 采纳块 selectedFile 透传（F16 回归）", () => {
  it("store.selectedFile 为当前章时，主控 drafts 页签的确认面板复用它", async () => {
    wikiState.selectedFile = CHAPTER_FILE
    render(<MainControlView />)
    fireEvent.click(screen.getByTestId("main-control-tab-drafts"))
    const text = await openConfirmPanel()
    expect(text).toContain(CHAPTER_FILE)
    expect(text).not.toContain(NEW_CHAPTER_PATH)
  })

  it("store.selectedFile 为空时，主控 drafts 页签仍走新建路径", async () => {
    wikiState.selectedFile = null
    render(<MainControlView />)
    fireEvent.click(screen.getByTestId("main-control-tab-drafts"))
    const text = await openConfirmPanel()
    expect(text).toContain(NEW_CHAPTER_PATH)
  })
})

/**
 * 错误面与入口守卫（可达路径）：
 * 列草稿失败、草稿脏数据（空章名）、目标探测失败、确认采纳失败，都必须给出人话文案，
 * 且不得把「失败」渲染成「已采纳」；没有项目路径时不得发起任何探测/写盘。
 */
describe("MainControlDraftAdoptBlock 错误面与入口守卫", () => {
  it("没有项目路径：不列草稿，直接呈现空态", async () => {
    render(<MainControlDraftAdoptBlock projectPath="" />)
    expect(await screen.findByTestId("main-control-draft-adopt-empty")).toBeTruthy()
    expect(listChapterDrafts).not.toHaveBeenCalled()
  })

  it("列草稿失败：把原因显示为状态文案（不静默吞错）", async () => {
    listChapterDrafts.mockRejectedValue(new Error("drafts dir gone"))
    render(<MainControlDraftAdoptBlock projectPath="/proj" />)
    const note = await waitFor(() => screen.getByTestId("main-control-draft-adopt-note"))
    expect(note.textContent).toContain("drafts dir gone")
    // 失败不是「没有草稿也行」：不得渲染采纳入口
    expect(screen.queryByTestId("main-control-draft-adopt-draft_1_abc")).toBeNull()
  })

  it("草稿章名为空（脏数据）：采纳失败并说明原因，不进入确认面板、不探测目标", async () => {
    listChapterDrafts.mockResolvedValue([{ ...draftRow, id: "draft_blank", chapterName: "   " }])
    render(<MainControlDraftAdoptBlock projectPath="/proj" />)

    const adoptBtn = await waitFor(() => screen.getByTestId("main-control-draft-adopt-draft_blank"))
    fireEvent.click(adoptBtn)

    const note = await waitFor(() => screen.getByTestId("main-control-draft-adopt-note"))
    expect(note.textContent).toContain("采纳失败")
    // 真实现（formalChapterPathForDraft）给出的原因必须透出，而不是笼统的「失败」
    expect(note.textContent).toContain("草稿没有章节名")
    expect(screen.queryByTestId("main-control-draft-adopt-confirm")).toBeNull()
    expect(fileExists).not.toHaveBeenCalled()
    expect(adoptMainControlDraft).not.toHaveBeenCalled()
  })

  it("目标文件探测失败：按「已存在」保守提示（不误报可安全新建）", async () => {
    fileExists.mockRejectedValue(new Error("eacces"))
    render(<MainControlDraftAdoptBlock projectPath="/proj" />)

    const text = await openConfirmPanel()
    expect(text).toContain("目标文件已存在，继续将覆盖。")
    expect(text).not.toContain("草稿需在草稿区确认后才会写入正式正文")
  })

  it("确认采纳失败：文案带原因，确认面板保留可重试，且不上报活动事件", async () => {
    const onActivityEvent = vi.fn()
    adoptMainControlDraft.mockRejectedValue(new Error("write denied"))
    render(<MainControlDraftAdoptBlock projectPath="/proj" onActivityEvent={onActivityEvent} />)

    await openConfirmPanel()
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-confirm-accept"))

    const note = await waitFor(() => screen.getByTestId("main-control-draft-adopt-note"))
    expect(note.textContent).toContain("采纳失败")
    expect(note.textContent).toContain("write denied")
    // 失败后可重试：确认面板与按钮仍在，且按钮已从 busy 恢复
    expect(screen.getByTestId("main-control-draft-adopt-confirm")).toBeTruthy()
    expect((screen.getByTestId("main-control-draft-adopt-confirm-accept") as HTMLButtonElement).disabled).toBe(false)
    // 没有写盘成功 → 不得伪造 ingest 活动事件
    expect(onActivityEvent).not.toHaveBeenCalled()
  })

  it("草稿加载后项目路径被清空：采纳入口不再解析目标、不探测文件", async () => {
    const { rerender } = render(<MainControlDraftAdoptBlock projectPath="/proj" />)
    await waitFor(() => expect(screen.getByTestId("main-control-draft-adopt-draft_1_abc")).toBeTruthy())

    rerender(<MainControlDraftAdoptBlock projectPath="" />)
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-draft_1_abc"))

    // 没有项目 = 目标路径无从解析：不弹确认面板、不探测文件、不发写盘
    await act(async () => {})
    expect(screen.queryByTestId("main-control-draft-adopt-confirm")).toBeNull()
    expect(fileExists).not.toHaveBeenCalled()
    expect(adoptMainControlDraft).not.toHaveBeenCalled()
    // 行的可见性不变（列表不清空，用户仍能看到有草稿）
    expect(screen.getByTestId("main-control-draft-adopt-draft_1_abc")).toBeTruthy()
  })
})

describe("MainControlDraftAdoptBlock 第二步确认可撤销", () => {
  it("取消确认面板：不写盘，且下次仍可重新展开确认", async () => {
    render(<MainControlDraftAdoptBlock projectPath="/proj" />)
    await openConfirmPanel()

    fireEvent.click(screen.getByTestId("main-control-draft-adopt-confirm-cancel"))
    // 取消确认面板：回退 confirming 状态，不写正式章正文
    expect(screen.queryByTestId("main-control-draft-adopt-confirm")).toBeNull()
    expect(adoptMainControlDraft).not.toHaveBeenCalled()

    // 可重入：再次点「采纳」仍能展开确认面板
    const reopened = await openConfirmPanel()
    expect(reopened).toContain(NEW_CHAPTER_PATH)
  })
})

describe("MainControlDraftAdoptBlock 换项目竞态", () => {
  it("旧项目的列草稿失败晚到：不覆盖新项目的状态（cancelled 守卫）", async () => {
    let rejectOld!: (error: unknown) => void
    const oldPending = new Promise<unknown[]>((_, reject) => {
      rejectOld = reject
    })
    listChapterDrafts
      .mockImplementationOnce(() => oldPending)
      .mockResolvedValueOnce([draftRow])

    const { rerender } = render(<MainControlDraftAdoptBlock projectPath="/proj-a" />)
    await waitFor(() => expect(listChapterDrafts).toHaveBeenCalledTimes(1))

    // 换项目：旧请求尚未返回，新请求先成功
    rerender(<MainControlDraftAdoptBlock projectPath="/proj-b" />)
    await waitFor(() => expect(screen.getByTestId("main-control-draft-adopt-draft_1_abc")).toBeTruthy())

    // 旧项目的失败此刻才到达 → 必须被丢弃，不能污染新项目的状态面
    rejectOld(new Error("stale project failure"))
    await act(async () => {})
    expect(screen.queryByTestId("main-control-draft-adopt-note")).toBeNull()
    expect(screen.getByTestId("main-control-draft-adopt-draft_1_abc")).toBeTruthy()
  })
})

describe("MainControlDraftAdoptBlock / MainControlView U-5 门控一键直达", () => {
  const gatedDraft = {
    ...draftRow,
    id: "draft_gated_1",
    adoptionGate: { status: "manual_review" as const },
  }

  it("门控拦截提示旁提供「前往重跑门控」按钮并触发 onOpenGateRerun；缺省回调不渲染按钮", async () => {
    listChapterDrafts.mockResolvedValue([gatedDraft])
    const onOpenGateRerun = vi.fn()
    const { unmount } = render(
      <MainControlDraftAdoptBlock projectPath="/proj" onOpenGateRerun={onOpenGateRerun} />,
    )
    const gateNote = await screen.findByTestId("main-control-draft-gate-draft_gated_1")
    expect(gateNote.textContent).toContain("主控 → AI 实况")
    const goBtn = screen.getByTestId("main-control-draft-gate-go-draft_gated_1")
    expect(goBtn.textContent).toContain("前往重跑门控")
    fireEvent.click(goBtn)
    expect(onOpenGateRerun).toHaveBeenCalledTimes(1)
    unmount()

    render(<MainControlDraftAdoptBlock projectPath="/proj" />)
    await screen.findByTestId("main-control-draft-gate-draft_gated_1")
    expect(screen.queryByTestId("main-control-draft-gate-go-draft_gated_1")).toBeNull()
  })

  it("MainControlView：drafts 页签点击「前往重跑门控」切到 live 页签", async () => {
    listChapterDrafts.mockResolvedValue([gatedDraft])
    render(<MainControlView />)
    fireEvent.click(screen.getByTestId("main-control-tab-drafts"))
    const goBtn = await screen.findByTestId("main-control-draft-gate-go-draft_gated_1")
    fireEvent.click(goBtn)
    expect(screen.getByTestId("main-control-tab-live").getAttribute("aria-selected")).toBe("true")
    expect(await screen.findByTestId("main-control-gate-rerun")).toBeTruthy()
  })

  it("MainControlView：通过 setMainControlTabHandoff('live') 挂载即直达 live 页签并一次性消费", async () => {
    const handoff = await import("./main-control-handoff")
    handoff.setMainControlTabHandoff("live", "/proj")
    try {
      const { unmount } = render(<MainControlView />)
      expect(screen.getByTestId("main-control-tab-live").getAttribute("aria-selected")).toBe("true")
      expect(handoff.peekMainControlTabHandoff("/proj")).toBeNull()
      unmount()

      render(<MainControlView />)
      expect(screen.getByTestId("main-control-tab-run").getAttribute("aria-selected")).toBe("true")
    } finally {
      handoff.clearMainControlTabHandoff("/proj")
    }
  })

  it("R2-U02 / R2-U07 / BLOCKING-3：采纳接入 coordinator + bumpDataVersion、错误态 role=alert、截断稿修订/丢弃与 Diff 对比", async () => {
    const partialDraft = { ...draftRow, id: "draft_partial_1", partial: true }
    const discardedDraft = { ...draftRow, id: "draft_failed_1", status: "failed" as const }
    listChapterDrafts.mockResolvedValue([draftRow, partialDraft, discardedDraft])
    fileExists.mockResolvedValue(true)

    render(<MainControlDraftAdoptBlock projectPath="/proj" selectedFile={CHAPTER_FILE} />)

    // status=failed 默认隐藏
    await waitFor(() => expect(screen.getByTestId("main-control-draft-row-draft_1_abc")).toBeTruthy())
    expect(screen.queryByTestId("main-control-draft-row-draft_failed_1")).toBeNull()

    // 预览与 Diff
    fireEvent.click(screen.getByTestId("main-control-draft-preview-draft_1_abc"))
    expect((await screen.findByTestId("draft-preview-body")).textContent).toContain("正文")
    fireEvent.click(screen.getAllByRole("button", { name: "关闭" })[0])

    fireEvent.click(screen.getByTestId("main-control-draft-adopt-draft_1_abc"))
    fireEvent.click(await screen.findByTestId("main-control-draft-adopt-confirm-diff"))
    await waitFor(() => expect(readFile).toHaveBeenCalledWith(CHAPTER_FILE))
    expect((await screen.findByTestId("draft-diff-line-1")).textContent).toContain("- 既有章节正文")
    fireEvent.click(screen.getAllByRole("button", { name: "关闭" })[0])

    // coordinator 占用期间采纳报 role=alert 错误，不触碰 adoptMainControlDraft
    const coord = getChapterWriteCoordinator()
    const externalOwner = {}
    const held = coord.beginAdoption(CHAPTER_FILE, externalOwner)
    expect(held.ok).toBe(true)
    try {
      fireEvent.click(screen.getByTestId("main-control-draft-adopt-confirm-accept"))
      const alertNote = await screen.findByTestId("main-control-draft-adopt-note")
      expect(alertNote.getAttribute("role")).toBe("alert")
      expect(adoptMainControlDraft).not.toHaveBeenCalled()
    } finally {
      coord.releaseOwnedAdoptions(externalOwner)
    }

    // 释放后采纳成功并 bumpDataVersion
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-confirm-accept"))
    await waitFor(() => expect(adoptMainControlDraft).toHaveBeenCalledTimes(1))
    expect(wikiState.bumpDataVersion).toHaveBeenCalled()

    // partial 截断稿：去编辑器修订 + discardChapterDraft 丢弃
    fireEvent.click(screen.getByTestId("main-control-draft-edit-draft_partial_1"))
    expect(wikiState.setSelectedFile).toHaveBeenCalledWith("/proj/.qm-drafts/draft_partial_1.md")
    expect(wikiState.setActiveView).toHaveBeenCalledWith("wiki")

    fireEvent.click(screen.getByTestId("main-control-draft-discard-draft_partial_1"))
    await waitFor(() => expect(discardChapterDraft).toHaveBeenCalledWith("/proj", "draft_partial_1"))
  })

  it("TASK-W3-09：主控采纳块仅在 skipped-no-model 时展示恢复引导并支持回调透传与平滑降级", async () => {
    const onOpenExtractSettings = vi.fn()
    const onOpenSnapshotIngest = vi.fn()
    adoptMainControlDraft
      .mockResolvedValueOnce({ formalChapterPath: NEW_CHAPTER_PATH, ingest: "skipped-no-model" })
      .mockResolvedValueOnce({ formalChapterPath: NEW_CHAPTER_PATH, ingest: "ok" })
      .mockResolvedValueOnce({ formalChapterPath: NEW_CHAPTER_PATH, ingest: "skipped-no-model" })

    const { rerender } = render(
      <MainControlDraftAdoptBlock
        projectPath="/proj"
        selectedFile={CHAPTER_FILE}
        onOpenExtractSettings={onOpenExtractSettings}
        onOpenSnapshotIngest={onOpenSnapshotIngest}
      />,
    )

    fireEvent.click(await screen.findByTestId("main-control-draft-adopt-draft_1_abc"))
    fireEvent.click(await screen.findByTestId("main-control-draft-adopt-confirm-accept"))

    const guidance = await screen.findByTestId("chapter-draft-ingest-guidance")
    expect(guidance).toBeTruthy()
    const settingsBtn = document.getElementById("chapter-draft-open-extract-settings")
    const ingestBtn = document.getElementById("chapter-draft-open-snapshot-ingest")
    expect(settingsBtn).toBeTruthy()
    expect(ingestBtn).toBeTruthy()

    fireEvent.click(settingsBtn!)
    fireEvent.click(ingestBtn!)
    expect(onOpenExtractSettings).toHaveBeenCalledTimes(1)
    expect(onOpenSnapshotIngest).toHaveBeenCalledTimes(1)

    // 下一轮采纳返回 ok 时不展示引导
    fireEvent.click(await screen.findByTestId("main-control-draft-adopt-draft_1_abc"))
    expect(screen.queryByTestId("chapter-draft-ingest-guidance")).toBeNull()
    fireEvent.click(await screen.findByTestId("main-control-draft-adopt-confirm-accept"))
    await waitFor(() =>
      expect(screen.getByTestId("main-control-draft-adopt-note").textContent).toContain("记忆回填完成"),
    )
    expect(screen.queryByTestId("chapter-draft-ingest-guidance")).toBeNull()

    // 未传可选回调时平滑降级
    rerender(<MainControlDraftAdoptBlock projectPath="/proj-degraded" selectedFile={null} />)
    fireEvent.click(await screen.findByTestId("main-control-draft-adopt-draft_1_abc"))
    fireEvent.click(await screen.findByTestId("main-control-draft-adopt-confirm-accept"))
    expect(await screen.findByTestId("chapter-draft-ingest-guidance")).toBeTruthy()
    expect(screen.getByTestId("chapter-draft-ingest-guidance-fallback")).toBeTruthy()
    expect(screen.queryByTestId("chapter-draft-open-extract-settings")).toBeNull()
    expect(screen.queryByTestId("chapter-draft-open-snapshot-ingest")).toBeNull()
  })
})

describe("MainControlDraftAdoptBlock TASK-W3-09 回归：onAdopted 与异步竞态守卫", () => {
  it("采纳落盘后向 onAdopted 透传规范化 formalChapterPath", async () => {
    const onAdopted = vi.fn()
    adoptMainControlDraft.mockResolvedValueOnce({
      formalChapterPath: "\\proj\\wiki\\chapters\\第3章 旧梦.md",
      ingest: "skipped-no-model",
    })

    render(
      <MainControlDraftAdoptBlock
        projectPath="/proj"
        selectedFile={null}
        onAdopted={onAdopted}
      />,
    )

    fireEvent.click(await screen.findByTestId("main-control-draft-adopt-draft_1_abc"))
    fireEvent.click(await screen.findByTestId("main-control-draft-adopt-confirm-accept"))

    await waitFor(() => {
      expect(onAdopted).toHaveBeenCalledWith("/proj/wiki/chapters/第3章 旧梦.md")
    })
  })

  it("异步 confirmAdopt 完成前切换项目或卸载组件：不触碰状态、不卡死 busy、不触发 onAdopted", async () => {
    let resolveAdoptA!: (val: { formalChapterPath: string; ingest: "skipped-no-model" }) => void
    let rejectAdoptB!: (err: unknown) => void
    let resolveAdoptC!: (val: { formalChapterPath: string; ingest: "skipped-no-model" }) => void

    adoptMainControlDraft
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveAdoptA = resolve
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectAdoptB = reject
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveAdoptC = resolve
          }),
      )

    const onAdopted = vi.fn()
    const onActivityEvent = vi.fn()
    const { rerender, unmount } = render(
      <MainControlDraftAdoptBlock
        projectPath="/proj-a"
        onAdopted={onAdopted}
        onActivityEvent={onActivityEvent}
      />,
    )

    // 1) 在 /proj-a 发起异步采纳
    fireEvent.click(await screen.findByTestId("main-control-draft-adopt-draft_1_abc"))
    fireEvent.click(await screen.findByTestId("main-control-draft-adopt-confirm-accept"))
    await waitFor(() => expect(adoptMainControlDraft).toHaveBeenCalledTimes(1))

    // 未完成前切到 /proj-b：确认面板清空且不继承 busy
    rerender(
      <MainControlDraftAdoptBlock
        projectPath="/proj-b"
        onAdopted={onAdopted}
        onActivityEvent={onActivityEvent}
      />,
    )
    expect(screen.queryByTestId("main-control-draft-adopt-confirm")).toBeNull()

    // 旧项目 /proj-a 异步成功晚到：必须被丢弃
    await act(async () => {
      resolveAdoptA({
        formalChapterPath: "/proj-a/wiki/chapters/第3章 旧梦.md",
        ingest: "skipped-no-model",
      })
    })
    expect(onAdopted).not.toHaveBeenCalled()
    expect(onActivityEvent).not.toHaveBeenCalled()
    expect(wikiState.bumpDataVersion).not.toHaveBeenCalled()
    expect(screen.queryByTestId("main-control-draft-adopt-note")).toBeNull()
    expect(screen.queryByTestId("chapter-draft-ingest-guidance")).toBeNull()

    // 2) 在 /proj-b 发起异步采纳并随后切到 /proj-c，旧项目失败晚到也不能污染 /proj-c
    fireEvent.click(await screen.findByTestId("main-control-draft-adopt-draft_1_abc"))
    fireEvent.click(await screen.findByTestId("main-control-draft-adopt-confirm-accept"))
    await waitFor(() => expect(adoptMainControlDraft).toHaveBeenCalledTimes(2))

    rerender(
      <MainControlDraftAdoptBlock
        projectPath="/proj-c"
        onAdopted={onAdopted}
        onActivityEvent={onActivityEvent}
      />,
    )
    await act(async () => {
      rejectAdoptB(new Error("stale failure from proj-b"))
    })
    expect(screen.queryByTestId("main-control-draft-adopt-note")).toBeNull()

    // 3) 在 /proj-c 发起异步采纳后直接卸载：resolve 后不得调用任何父层回调
    fireEvent.click(await screen.findByTestId("main-control-draft-adopt-draft_1_abc"))
    fireEvent.click(await screen.findByTestId("main-control-draft-adopt-confirm-accept"))
    await waitFor(() => expect(adoptMainControlDraft).toHaveBeenCalledTimes(3))
    unmount()
    await act(async () => {
      resolveAdoptC({
        formalChapterPath: "/proj-c/wiki/chapters/第3章 旧梦.md",
        ingest: "skipped-no-model",
      })
    })
    expect(onAdopted).not.toHaveBeenCalled()
    expect(onActivityEvent).not.toHaveBeenCalled()
    expect(wikiState.bumpDataVersion).not.toHaveBeenCalled()
  })
})

describe("MainControlDraftAdoptBlock D4 盲续写训练开关与待审规则审阅面板", () => {
  it("勾选盲续写训练开关后采纳透传 continuationTraining: { enabled: true }，且不勾选时不透传", async () => {
    render(<MainControlDraftAdoptBlock projectPath="/proj" selectedFile={CHAPTER_FILE} />)
    await openConfirmPanel()

    const toggle = screen.getByTestId("main-control-draft-continuation-training-toggle") as HTMLInputElement
    expect(toggle.checked).toBe(false)
    fireEvent.click(toggle)
    expect(toggle.checked).toBe(true)

    fireEvent.click(screen.getByTestId("main-control-draft-adopt-confirm-accept"))
    await waitFor(() => expect(adoptMainControlDraft).toHaveBeenCalledTimes(1))
    expect(adoptMainControlDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        confirmed: true,
        continuationTraining: { enabled: true },
      }),
    )

    // 下一轮不勾选时恢复默认不透传
    await openConfirmPanel()
    const nextToggle = screen.getByTestId("main-control-draft-continuation-training-toggle") as HTMLInputElement
    expect(nextToggle.checked).toBe(false)
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-confirm-accept"))
    await waitFor(() => expect(adoptMainControlDraft).toHaveBeenCalledTimes(2))
    const secondCallArg = adoptMainControlDraft.mock.calls[1]?.[0] as Record<string, unknown>
    expect(secondCallArg.continuationTraining).toBeUndefined()
  })

  it("在草稿 A 勾选续写训练后直接切换草稿 B，askAdopt 重置开关为未勾选", async () => {
    const draftB = { id: "draft_2_xyz", chapterName: "第4章 新程", content: "新章正文", createdAt: 2, status: "draft" }
    listChapterDrafts.mockResolvedValue([draftRow, draftB])
    render(<MainControlDraftAdoptBlock projectPath="/proj" selectedFile={CHAPTER_FILE} />)
    await openConfirmPanel()

    const toggleA = screen.getByTestId("main-control-draft-continuation-training-toggle") as HTMLInputElement
    fireEvent.click(toggleA)
    expect(toggleA.checked).toBe(true)

    fireEvent.click(screen.getByTestId("main-control-draft-adopt-draft_2_xyz"))
    await waitFor(() => expect(screen.getByTestId("main-control-draft-adopt-confirm").textContent ?? "").toContain("第4章 新程"))
    const toggleB = screen.getByTestId("main-control-draft-continuation-training-toggle") as HTMLInputElement
    expect(toggleB.checked).toBe(false)
  })

  it("挂载并刷新 MainControlTrainingRulesPanel，支持人工审阅 pending 规则", async () => {
    listPendingTrainingProposalRules.mockResolvedValue({
      proposalPath: "/proj/.novel/post-accept-proposals.json",
      status: "pending_review",
      pendingRules: [
        {
          id: "lt-panel-1",
          sourceChapter: 3,
          dimension: "pacing",
          pattern: "cadence_tighten",
          directive: "打斗场景保持短句推进",
          confidence: 0.85,
          status: "pending",
          promotedFrom: "blind_continuation_10ch",
        },
      ],
      totalRules: 1,
    })

    render(<MainControlDraftAdoptBlock projectPath="/proj" />)
    expect(await screen.findByTestId("main-control-training-rule-lt-panel-1")).toBeTruthy()

    fireEvent.click(screen.getByTestId("main-control-training-rule-accept-lt-panel-1"))
    await waitFor(() =>
      expect(reviewPendingTrainingProposalRules).toHaveBeenCalledWith({
        projectPath: "/proj",
        confirmed: true,
        acceptIds: ["lt-panel-1"],
        rejectIds: [],
      }),
    )
    expect(wikiState.bumpDataVersion).toHaveBeenCalled()
  })

  it("D1.3: 主控采纳点击触发 beginDraftConfirmation，切换草稿或取消时触发 cancelDraftConfirmation（五态闭环）", async () => {
    beginDraftConfirmation.mockClear()
    cancelDraftConfirmation.mockClear()
    const draftA: ChapterDraft = {
      id: "draft_confirm_1",
      chapterName: "第5章 暗夜",
      content: "第五章正文。",
      createdAt: 1_700_000_000_000,
      status: "draft",
    }
    const draftB: ChapterDraft = {
      id: "draft_confirm_2",
      chapterName: "第6章 黎明",
      content: "第六章正文。",
      createdAt: 1_700_000_001_000,
      status: "draft",
    }
    listChapterDrafts.mockResolvedValue([draftA, draftB])
    fileExists.mockResolvedValue(false)

    render(<MainControlDraftAdoptBlock projectPath="/proj" />)
    fireEvent.click(await screen.findByTestId("main-control-draft-adopt-draft_confirm_1"))
    await waitFor(() =>
      expect(beginDraftConfirmation).toHaveBeenCalledWith(
        "/proj",
        "draft_confirm_1",
        undefined,
        expect.stringContaining("/proj/wiki/chapters/"),
      ),
    )

    // 切换到另一草稿时先回退上一草稿确认态
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-draft_confirm_2"))
    await waitFor(() => expect(cancelDraftConfirmation).toHaveBeenCalledWith("/proj", "draft_confirm_1"))
    await waitFor(() =>
      expect(beginDraftConfirmation).toHaveBeenCalledWith(
        "/proj",
        "draft_confirm_2",
        undefined,
        expect.stringContaining("/proj/wiki/chapters/"),
      ),
    )

    // 取消确认时触发 cancelDraftConfirmation 回退至 draft
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-confirm-cancel"))
    await waitFor(() => expect(cancelDraftConfirmation).toHaveBeenCalledWith("/proj", "draft_confirm_2"))
  })

  it("D1.3: beginDraftConfirmation 失败时 fail-closed（展示告警且不展开确认面板），切换草稿旧取消失败仅告警不阻断新草稿", async () => {
    beginDraftConfirmation.mockReset()
    cancelDraftConfirmation.mockReset()
    const draftA: ChapterDraft = {
      id: "draft_fc_1",
      chapterName: "第7章 试炼",
      content: "第七章正文。",
      createdAt: 1_700_000_002_000,
      status: "draft",
    }
    const draftB: ChapterDraft = {
      id: "draft_fc_2",
      chapterName: "第8章 破晓",
      content: "第八章正文。",
      createdAt: 1_700_000_003_000,
      status: "draft",
    }
    listChapterDrafts.mockResolvedValue([draftA, draftB])
    fileExists.mockResolvedValue(false)

    // 1) beginDraftConfirmation 失败 → fail-closed，不弹出确认面板且展示 role=alert
    beginDraftConfirmation.mockRejectedValueOnce(new Error("confirm state write denied"))
    render(<MainControlDraftAdoptBlock projectPath="/proj" />)
    fireEvent.click(await screen.findByTestId("main-control-draft-adopt-draft_fc_1"))
    const alertNote = await screen.findByTestId("main-control-draft-adopt-note")
    expect(alertNote.getAttribute("role")).toBe("alert")
    expect(alertNote.textContent).toContain("confirm state write denied")
    expect(screen.queryByTestId("main-control-draft-adopt-confirm")).toBeNull()

    // 2) 正常进入 draftA confirming，再切换 draftB 时旧 cancelDraftConfirmation 失败但新 beginDraftConfirmation 成功
    beginDraftConfirmation.mockResolvedValue({})
    cancelDraftConfirmation.mockRejectedValueOnce(new Error("stale cancel io error"))
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-draft_fc_1"))
    expect(await screen.findByTestId("main-control-draft-adopt-confirm")).toBeTruthy()
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-draft_fc_2"))
    await waitFor(() =>
      expect(screen.getByTestId("main-control-draft-adopt-confirm").textContent ?? "").toContain("第8章 破晓"),
    )
    expect(cancelDraftConfirmation).toHaveBeenCalledWith("/proj", "draft_fc_1")
    expect(beginDraftConfirmation).toHaveBeenCalledWith(
      "/proj",
      "draft_fc_2",
      undefined,
      expect.stringContaining("/proj/wiki/chapters/"),
    )

    // 3) 已有 draftB pending，再切换回 draftA 且 draftA 的 beginDraftConfirmation 失败 → 必须清空旧确认面板
    beginDraftConfirmation.mockRejectedValueOnce(new Error("second confirm write denied"))
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-draft_fc_1"))
    await waitFor(() => {
      expect(screen.queryByTestId("main-control-draft-adopt-confirm")).toBeNull()
    })
    expect(screen.getByTestId("main-control-draft-adopt-note").textContent).toContain("second confirm write denied")
  })
})

