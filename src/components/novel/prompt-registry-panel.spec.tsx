// @vitest-environment jsdom
/** 提示词注册表面板：只读枚举 + 展开预览 + 两条显式 N/A + PromptLab 项目级覆写持久化测试。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { PromptRegistryPanel } from "./prompt-registry-panel"
import type { PromptRegistryEntry } from "@/lib/novel/skills"
import zhLocale from "@/i18n/zh.json"
import enLocale from "@/i18n/en.json"

const mockState = vi.hoisted(() => ({
  files: new Map<string, string>(),
  readFile: vi.fn<(path: string) => Promise<string>>(),
  writeFileAtomic: vi.fn<(path: string, content: string) => Promise<void>>(),
  createDirectory: vi.fn<(path: string) => Promise<void>>(),
  bumpDataVersion: vi.fn<() => void>(),
  omitBump: false,
}))

vi.mock("@/commands/fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/commands/fs")>()),
  readFile: mockState.readFile,
  writeFileAtomic: mockState.writeFileAtomic,
  createDirectory: mockState.createDirectory,
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  const useWikiStore = Object.assign(
    (selector: (s: Record<string, unknown>) => unknown) => selector({}),
    {
      getState: () => ({
        bumpDataVersion: mockState.omitBump ? undefined : mockState.bumpDataVersion,
      }),
    },
  )
  return { ...actual, useWikiStore }
})

beforeEach(() => {
  mockState.files.clear()
  mockState.omitBump = false
  mockState.bumpDataVersion.mockReset()
  mockState.createDirectory.mockReset().mockResolvedValue(undefined)
  mockState.readFile.mockReset().mockImplementation(async (filePath: string) => {
    const existing = mockState.files.get(filePath)
    if (existing !== undefined) return existing
    const err: NodeJS.ErrnoException = new Error("ENOENT")
    err.code = "ENOENT"
    throw err
  })
  mockState.writeFileAtomic.mockReset().mockImplementation(async (filePath: string, content: string) => {
    mockState.files.set(filePath, content)
  })
})

const entries: PromptRegistryEntry[] = [
  {
    id: "chapterGeneration",
    scene: "chapter",
    declaredParams: 2,
    slotCount: 2,
    slotCountExceedsDeclared: false,
    slotProbeCapped: false,
    missingSlots: [],
    preview: "«arg1»\n\n请根据以上上下文包和大纲，撰写以下章节：\n«arg2»",
    truncated: false,
    error: null,
  },
  {
    id: "chapterBroken",
    scene: "chapter",
    declaredParams: 1,
    slotCount: 1,
    slotCountExceedsDeclared: false,
    slotProbeCapped: false,
    preview: null,
    truncated: false,
    missingSlots: [],
    error: "boom",
  },
  {
    id: "standalone",
    scene: "misc",
    declaredParams: 0,
    slotCount: 0,
    slotCountExceedsDeclared: false,
    slotProbeCapped: false,
    preview: "固定提示词",
    truncated: false,
    missingSlots: [],
    error: null,
  },
]

describe("PromptRegistryPanel", () => {
  afterEach(cleanup)

  it("按场景分组 + 头行计数齐全", () => {
    render(<PromptRegistryPanel entries={entries} />)
    expect(screen.getByTestId("prompt-registry-panel").textContent).toContain("3 条")
    expect(screen.getByTestId("prompt-registry-panel").textContent).toContain("2 个场景")
    expect(screen.getByTestId("prompt-registry-scene-chapter")).toBeTruthy()
    expect(screen.getByTestId("prompt-registry-scene-misc")).toBeTruthy()
  })

  it("预览默认收起，点击后显示占位符骨架", () => {
    render(<PromptRegistryPanel entries={entries} />)
    expect(screen.queryByTestId("prompt-registry-preview-chapterGeneration")).toBeNull()
    fireEvent.click(screen.getByTestId("prompt-registry-toggle-chapterGeneration"))
    expect(screen.getByTestId("prompt-registry-preview-chapterGeneration").textContent).toContain("«arg1»")
  })

  it("预览不可用的条目：按钮文案显式说明，展开显示错误原因", () => {
    render(<PromptRegistryPanel entries={entries} />)
    expect(screen.getByTestId("prompt-registry-toggle-chapterBroken").textContent).toContain("预览不可用")
    fireEvent.click(screen.getByTestId("prompt-registry-toggle-chapterBroken"))
    expect(screen.getByTestId("prompt-registry-preview-chapterBroken").textContent).toBe("boom")
  })

  it("两条 N/A 明示未实现（不伪装成已有功能）", () => {
    render(<PromptRegistryPanel entries={entries} />)
    expect(screen.getByTestId("prompt-registry-na-usage").textContent).toContain("N/A")
    expect(screen.getByTestId("prompt-registry-na-compose").textContent).toContain("N/A")
    expect(screen.getByTestId("prompt-registry-scope").textContent).toContain("«argN»")
  })

  it("默认（不注入）：真的从 PROMPTS 枚举，条数 > 0", () => {
    render(<PromptRegistryPanel />)
    expect(screen.getByTestId("prompt-registry-panel").textContent).toMatch(/\d+ 条/)
    expect(screen.getByTestId("prompt-registry-scene-chapter")).toBeTruthy()
  })

  it("展开的注册表预览再次点击可收起", () => {
    render(<PromptRegistryPanel entries={entries} />)
    fireEvent.click(screen.getByTestId("prompt-registry-toggle-chapterGeneration"))
    expect(screen.getByTestId("prompt-registry-preview-chapterGeneration")).toBeTruthy()
    fireEvent.click(screen.getByTestId("prompt-registry-toggle-chapterGeneration"))
    expect(screen.queryByTestId("prompt-registry-preview-chapterGeneration")).toBeNull()
  })

  it("注册表条目含默认参数/截断/无错误空预览等元数据标记时完整展示", () => {
    const richEntries: PromptRegistryEntry[] = [
      {
        id: "withExtra",
        scene: "misc",
        declaredParams: 1,
        slotCount: 2,
        slotCountExceedsDeclared: true,
        slotProbeCapped: true,
        missingSlots: ["«arg2»"],
        preview: "truncated...",
        truncated: true,
        error: null,
      },
      {
        id: "truncatedNoMissing",
        scene: "misc",
        declaredParams: 1,
        slotCount: 1,
        slotCountExceedsDeclared: false,
        slotProbeCapped: false,
        missingSlots: [],
        preview: "cut",
        truncated: true,
        error: null,
      },
      {
        id: "nullBoth",
        scene: "misc",
        declaredParams: 0,
        slotCount: 0,
        slotCountExceedsDeclared: false,
        slotProbeCapped: false,
        missingSlots: [],
        preview: null,
        truncated: false,
        error: null,
      },
    ]
    render(<PromptRegistryPanel entries={richEntries} />)
    const extraBtn = screen.getByTestId("prompt-registry-toggle-withExtra")
    expect(extraBtn.textContent).toContain("含默认参数")
    expect(extraBtn.textContent).toContain("可能有剩余参数")
    expect(extraBtn.textContent).toContain("未出现 «arg2»")
    expect(screen.getByTestId("prompt-registry-toggle-truncatedNoMissing").textContent).toContain("预览已截断")
    fireEvent.click(screen.getByTestId("prompt-registry-toggle-nullBoth"))
    expect(screen.getByTestId("prompt-registry-preview-nullBoth").textContent).toBe("")
  })

  it("未传或传入空白 projectPath：显示只读提示、隐藏保存与恢复按钮且不读写磁盘", () => {
    render(<PromptRegistryPanel entries={entries} projectPath="   " />)
    expect(screen.getByTestId("prompt-overrides-section")).toBeTruthy()
    expect(screen.getByTestId("prompt-registry-readonly-notice").textContent).toContain("只读模式")
    expect(mockState.readFile).not.toHaveBeenCalled()

    // 可展开查看默认模板与零 Key 变量实时预览，但编辑框为只读且无保存/恢复按钮
    fireEvent.click(screen.getByTestId("prompt-override-toggle-outlineGeneration"))
    const editor = screen.getByTestId("prompt-override-editor-outlineGeneration") as HTMLTextAreaElement
    expect(editor.readOnly).toBe(true)
    expect(screen.queryByTestId("prompt-override-save-outlineGeneration")).toBeNull()
    expect(screen.queryByTestId("prompt-override-reset-outlineGeneration")).toBeNull()

    // 试填样例变量仍可在不调用 LLM 的前提下实时更新渲染预览
    const genreInput = screen.getByTestId("prompt-override-var-outlineGeneration-genre") as HTMLInputElement
    fireEvent.change(genreInput, { target: { value: "科幻悬疑" } })
    expect(screen.getByTestId("prompt-override-preview-outlineGeneration").textContent).toContain("科幻悬疑")

    // 再次点击可折叠
    fireEvent.click(screen.getByTestId("prompt-override-toggle-outlineGeneration"))
    expect(screen.queryByTestId("prompt-override-editor-outlineGeneration")).toBeNull()
  })

  it("传入 projectPath：支持读取已自定义徽标、编辑模板、实时变量预览、保存写盘与恢复默认", async () => {
    mockState.files.set(
      "E:/Novel/.novel/prompt-overrides.json",
      JSON.stringify({
        version: 1,
        updatedAt: "2026-12-01T00:00:00.000Z",
        overrides: {
          deepChapterDraft: {
            template: "既有自定义草稿：{{chapterTargetLine}} / {{userRequest}}",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
        },
      }),
    )

    const view = render(<PromptRegistryPanel entries={entries} projectPath="E:/Novel" />)
    expect(screen.getByTestId("prompt-registry-writable-notice")).toBeTruthy()

    await waitFor(() => {
      expect(screen.getByTestId("prompt-override-badge-deepChapterDraft").textContent).toContain("已自定义")
    })

    // 展开深章阶段覆写，验证前缀缓存提示条存在，且编辑内容与变量输入联动实时预览
    fireEvent.click(screen.getByTestId("prompt-override-toggle-deepChapterDraft"))
    expect(screen.getByTestId("prompt-override-prefix-note-deepChapterDraft").textContent).toContain("前缀缓存保护")
    const editor = screen.getByTestId("prompt-override-editor-deepChapterDraft") as HTMLTextAreaElement
    expect(editor.readOnly).toBe(false)
    expect(editor.value).toContain("既有自定义草稿")

    fireEvent.change(editor, { target: { value: "新版模板：{{userRequest}} :: {{taskBrief}}" } })
    const userRequestInput = screen.getByTestId("prompt-override-var-deepChapterDraft-userRequest")
    fireEvent.change(userRequestInput, { target: { value: "深夜查验族谱" } })
    expect(screen.getByTestId("prompt-override-preview-deepChapterDraft").textContent).toContain(
      "新版模板：深夜查验族谱 :: ",
    )

    // 保存覆盖 → 原子写盘并触发 bumpDataVersion
    fireEvent.click(screen.getByTestId("prompt-override-save-deepChapterDraft"))
    await waitFor(() => {
      expect(screen.getByTestId("prompt-override-status-deepChapterDraft").textContent).toContain("已保存")
    })
    expect(mockState.writeFileAtomic).toHaveBeenCalledTimes(1)
    expect(mockState.writeFileAtomic.mock.calls[0]?.[0]).toBe("E:/Novel/.novel/prompt-overrides.json")
    expect(mockState.bumpDataVersion).toHaveBeenCalledTimes(1)

    // 恢复默认 → 移除覆盖条目与徽标，恢复默认模板
    fireEvent.click(screen.getByTestId("prompt-override-reset-deepChapterDraft"))
    await waitFor(() => {
      expect(screen.getByTestId("prompt-override-status-deepChapterDraft").textContent).toContain("恢复默认")
    })
    expect(screen.queryByTestId("prompt-override-badge-deepChapterDraft")).toBeNull()
    expect(mockState.bumpDataVersion).toHaveBeenCalledTimes(2)

    // 切换到无项目时清空缓存状态；再切到有覆盖项目后再卸载（测试异步 cancelled 防护与清理）
    view.rerender(<PromptRegistryPanel entries={entries} projectPath="E:/Novel" />)
    fireEvent.change(screen.getByTestId("prompt-override-editor-deepChapterDraft"), {
      target: { value: "重新覆盖：{{userRequest}}" },
    })
    mockState.omitBump = true
    fireEvent.click(screen.getByTestId("prompt-override-save-deepChapterDraft"))
    await waitFor(() => {
      expect(screen.getByTestId("prompt-override-badge-deepChapterDraft")).toBeTruthy()
    })
    view.rerender(<PromptRegistryPanel entries={entries} projectPath="" />)
    expect(screen.queryByTestId("prompt-override-badge-deepChapterDraft")).toBeNull()
  })

  it("空白模板保存校验与写盘失败报错；挂起期卸载不触发过期状态更新", async () => {
    let resolveDeferredRead!: (value: string) => void
    mockState.readFile.mockImplementationOnce(
      () => new Promise<string>((resolve) => {
        resolveDeferredRead = resolve
      }),
    )

    const pendingView = render(<PromptRegistryPanel entries={entries} projectPath="E:/Deferred" />)
    pendingView.unmount()
    resolveDeferredRead(JSON.stringify({ version: 1, updatedAt: "2026-12-01T00:00:00.000Z", overrides: {} }))

    render(<PromptRegistryPanel entries={entries} projectPath="E:/Novel" />)
    fireEvent.click(screen.getByTestId("prompt-override-toggle-reviewChapterSystem"))

    // 空白模板拒绝保存并在界面显示错误提示
    fireEvent.change(screen.getByTestId("prompt-override-editor-reviewChapterSystem"), {
      target: { value: "   \n  " },
    })
    fireEvent.click(screen.getByTestId("prompt-override-save-reviewChapterSystem"))
    await waitFor(() => {
      expect(screen.getByTestId("prompt-override-error-reviewChapterSystem").textContent).toContain("不能为空白")
    })
    expect(mockState.writeFileAtomic).not.toHaveBeenCalled()

    // 展开另一项未编辑过的条目直接点击保存，覆盖 defaultTemplate / savedEntry 回退链
    fireEvent.click(screen.getByTestId("prompt-override-toggle-chapterGeneration"))
    fireEvent.click(screen.getByTestId("prompt-override-save-chapterGeneration"))
    await waitFor(() => {
      expect(screen.getByTestId("prompt-override-status-chapterGeneration").textContent).toContain("已保存")
    })

    // 恢复默认 IO 失败时同样展示错误提示
    mockState.writeFileAtomic.mockRejectedValueOnce(new Error("disk read-only"))
    fireEvent.click(screen.getByTestId("prompt-override-reset-chapterGeneration"))
    await waitFor(() => {
      expect(screen.getByTestId("prompt-override-error-chapterGeneration").textContent).toContain("disk read-only")
    })
  })

  it("legacy 描述符展示历史兼容徽标与展开提示，active 描述符不展示 legacy 徽标", () => {
    render(<PromptRegistryPanel entries={entries} projectPath="E:/Novel" />)

    const legacyIds = [
      "chapterGeneration",
      "chapterContinuation",
      "chapterRevision",
      "consistencyCheck",
    ] as const
    const activeIds = [
      "outlineGeneration",
      "outlineRefinementGeneration",
      "deepChapterBrief",
      "deepChapterDraft",
      "deepChapterRevision",
      "deepChapterExpansion",
      "deepChapterFinalPolish",
      "reviewChapterSystem",
    ] as const

    for (const id of legacyIds) {
      expect(screen.getByTestId(`prompt-override-legacy-badge-${id}`).textContent).toContain("历史兼容")
    }
    for (const id of activeIds) {
      expect(screen.queryByTestId(`prompt-override-legacy-badge-${id}`)).toBeNull()
    }

    fireEvent.click(screen.getByTestId("prompt-override-toggle-chapterGeneration"))
    expect(screen.getByTestId("prompt-override-legacy-note-chapterGeneration").textContent).toContain("deepChapter")

    fireEvent.click(screen.getByTestId("prompt-override-toggle-consistencyCheck"))
    expect(screen.getByTestId("prompt-override-legacy-note-consistencyCheck").textContent).toContain(
      "reviewChapterSystem",
    )
  })

  it("任意卡片保存或恢复默认进行中时，全局禁用同卡与兄弟卡片的保存/恢复按钮", async () => {
    let resolveFirstWrite: (() => void) | undefined
    mockState.writeFileAtomic.mockImplementationOnce(
      () => new Promise<void>((resolve) => {
        resolveFirstWrite = resolve
      }),
    )

    render(<PromptRegistryPanel entries={entries} projectPath="E:/Novel" />)

    fireEvent.click(screen.getByTestId("prompt-override-toggle-outlineGeneration"))
    fireEvent.click(screen.getByTestId("prompt-override-save-outlineGeneration"))

    expect(
      (screen.getByTestId("prompt-override-save-outlineGeneration") as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByTestId("prompt-override-reset-outlineGeneration") as HTMLButtonElement).disabled,
    ).toBe(true)

    // 保存尚未结束时切换到兄弟卡片，兄弟卡片的保存/恢复按钮同样处于禁用态
    fireEvent.click(screen.getByTestId("prompt-override-toggle-deepChapterDraft"))
    expect(
      (screen.getByTestId("prompt-override-save-deepChapterDraft") as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByTestId("prompt-override-reset-deepChapterDraft") as HTMLButtonElement).disabled,
    ).toBe(true)

    await waitFor(() => {
      expect(resolveFirstWrite).toBeTypeOf("function")
    })
    resolveFirstWrite!()
    await waitFor(() => {
      expect(
        (screen.getByTestId("prompt-override-save-deepChapterDraft") as HTMLButtonElement).disabled,
      ).toBe(false)
    })
    expect(
      (screen.getByTestId("prompt-override-reset-deepChapterDraft") as HTMLButtonElement).disabled,
    ).toBe(false)

    // 恢复默认挂起期间同样禁用兄弟卡片按钮
    let resolveSecondWrite: (() => void) | undefined
    mockState.writeFileAtomic.mockImplementationOnce(
      () => new Promise<void>((resolve) => {
        resolveSecondWrite = resolve
      }),
    )

    fireEvent.click(screen.getByTestId("prompt-override-reset-deepChapterDraft"))
    expect(screen.getByTestId("prompt-override-toggle-deepChapterDraft").getAttribute("aria-expanded")).toBe("true")
    expect(screen.getByTestId("prompt-override-reset-deepChapterDraft").textContent).toContain("恢复中")
    expect(screen.getByTestId("prompt-override-save-deepChapterDraft").textContent).toContain("保存覆盖")
    fireEvent.click(screen.getByTestId("prompt-override-toggle-outlineGeneration"))
    expect(
      (screen.getByTestId("prompt-override-save-outlineGeneration") as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByTestId("prompt-override-reset-outlineGeneration") as HTMLButtonElement).disabled,
    ).toBe(true)

    await waitFor(() => {
      expect(resolveSecondWrite).toBeTypeOf("function")
    })
    resolveSecondWrite!()
    await waitFor(() => {
      expect(
        (screen.getByTestId("prompt-override-save-outlineGeneration") as HTMLButtonElement).disabled,
      ).toBe(false)
    })
    fireEvent.click(screen.getByTestId("prompt-override-toggle-deepChapterDraft"))
    expect(screen.getByTestId("prompt-override-reset-deepChapterDraft").textContent).toContain("恢复默认")
  })

  it("zh.json 与 en.json 均完整登记 legacyBadge / legacyNotice / resettingAction 且英文文案无中文回落（STD-W4G-01）", () => {
    const zhRegistry = zhLocale.novel.promptRegistry as Record<string, string>
    const enRegistry = enLocale.novel.promptRegistry as Record<string, string>
    for (const key of ["legacyBadge", "legacyNotice", "resettingAction"] as const) {
      expect(typeof zhRegistry[key]).toBe("string")
      expect(zhRegistry[key].trim().length).toBeGreaterThan(0)
      expect(typeof enRegistry[key]).toBe("string")
      expect(enRegistry[key].trim().length).toBeGreaterThan(0)
      expect(/[\u4e00-\u9fff]/.test(enRegistry[key])).toBe(false)
    }
  })

  it("保存/恢复进行中切换 projectPath 会立刻复位忙碌状态，且旧项目迟到完成或失败不污染新项目（STD-W4G-02）", async () => {
    mockState.files.set(
      "E:/ProjB/.novel/prompt-overrides.json",
      JSON.stringify({
        version: 1,
        updatedAt: "2026-12-01T00:00:00.000Z",
        overrides: {
          outlineGeneration: {
            template: "项目B保留大纲：{{genre}} / {{premise}}",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
        },
      }),
    )

    let resolveSaveA!: () => void
    mockState.writeFileAtomic.mockImplementationOnce(
      () => new Promise<void>((resolve) => {
        resolveSaveA = resolve
      }),
    )

    const { rerender } = render(<PromptRegistryPanel entries={entries} projectPath="E:/ProjA" />)
    fireEvent.click(screen.getByTestId("prompt-override-toggle-deepChapterDraft"))
    fireEvent.change(screen.getByTestId("prompt-override-editor-deepChapterDraft"), {
      target: { value: "项目A延迟保存：{{userRequest}}" },
    })
    fireEvent.click(screen.getByTestId("prompt-override-save-deepChapterDraft"))

    expect(
      (screen.getByTestId("prompt-override-save-deepChapterDraft") as HTMLButtonElement).disabled,
    ).toBe(true)

    await waitFor(() => {
      expect(resolveSaveA).toBeTypeOf("function")
    })

    // 在项目A保存尚未完成时切换到项目B：按钮立刻可用，且切后显示项目B覆盖状态
    rerender(<PromptRegistryPanel entries={entries} projectPath="E:/ProjB" />)
    expect(
      (screen.getByTestId("prompt-override-save-deepChapterDraft") as HTMLButtonElement).disabled,
    ).toBe(false)
    await waitFor(() => {
      expect(screen.getByTestId("prompt-override-badge-outlineGeneration")).toBeTruthy()
    })
    const bumpsBeforeStaleResolve = mockState.bumpDataVersion.mock.calls.length

    // 项目A迟到成功：冲刷完整异步链（含 withProjectLock 与 React 提交）后，不得覆盖项目B的 overrideStore / feedback / error，也不得触发 bumpDataVersion
    await act(async () => {
      resolveSaveA()
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    })
    expect(screen.queryByTestId("prompt-override-badge-deepChapterDraft")).toBeNull()
    expect(screen.queryByTestId("prompt-override-status-deepChapterDraft")).toBeNull()
    expect(screen.getByTestId("prompt-override-badge-outlineGeneration")).toBeTruthy()
    expect(mockState.bumpDataVersion).toHaveBeenCalledTimes(bumpsBeforeStaleResolve)

    // 再测项目B挂起 reset 且在结束前切回项目A后失败：迟到 catch 不得写入项目A错误状态
    let rejectResetB!: (err: Error) => void
    mockState.writeFileAtomic.mockImplementationOnce(
      () => new Promise<void>((_, reject) => {
        rejectResetB = reject
      }),
    )
    fireEvent.click(screen.getByTestId("prompt-override-toggle-outlineGeneration"))
    fireEvent.click(screen.getByTestId("prompt-override-reset-outlineGeneration"))
    await waitFor(() => {
      expect(rejectResetB).toBeTypeOf("function")
    })

    rerender(<PromptRegistryPanel entries={entries} projectPath="E:/ProjA" />)
    expect(
      (screen.getByTestId("prompt-override-reset-outlineGeneration") as HTMLButtonElement).disabled,
    ).toBe(false)

    await act(async () => {
      rejectResetB(new Error("ProjB late reset failure"))
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    })
    expect(screen.queryByTestId("prompt-override-error-outlineGeneration")).toBeNull()
    expect(mockState.bumpDataVersion).toHaveBeenCalledTimes(bumpsBeforeStaleResolve)
  })
})
