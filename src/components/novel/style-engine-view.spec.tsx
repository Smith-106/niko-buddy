// @vitest-environment jsdom
/**
 * StyleEngineView 测试
 *
 * 组件经 barrel（@/lib/novel）调用真实 writing-style-store 逻辑，
 * 在 @/commands/fs 边界 mock（实际函数名：readFile / writeFileAtomic /
 * createDirectory；writeFile 存在但 store 写盘走 writeFileAtomic）。
 * 覆盖：预设列表渲染、启用/关闭开关写盘、选中预设 sidecar 预览、
 * 无预设诚实空态、写盘失败显式报错。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { render, screen, fireEvent, waitFor, within, setupDomGlobals } from "@/test-helpers/component-test-utils"
import { StyleEngineView } from "./style-engine-view"
import type { BookStyleProfile } from "@/lib/novel/character"
import type { StyleExemplar } from "@/lib/novel/de-ai"
import type { WritingStylePreset } from "@/lib/novel/skills"

// 覆盖补齐：load 失败分支经 barrel 注入（默认透传真实实现，既有用例行为不变）。
vi.mock("@/lib/novel/de-ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/de-ai")>()
  return {
    ...actual,
    loadStyleExemplars: vi.fn((...args: [string]) => actual.loadStyleExemplars(...args)),
  }
})
vi.mock("@/lib/novel/skills", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/skills")>()
  return {
    ...actual,
    loadWritingStyleStore: vi.fn((...args: [string]) => actual.loadWritingStyleStore(...args)),
  }
})

import { loadStyleExemplars } from "@/lib/novel/de-ai"
import { loadWritingStyleStore } from "@/lib/novel/skills"
import { useWikiStore } from "@/stores/wiki-store"

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  writeFileAtomic: vi.fn(),
  createDirectory: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: fsMocks.readFile,
    writeFileAtomic: fsMocks.writeFileAtomic,
    createDirectory: fsMocks.createDirectory,
  }
})

function makeProfile(overrides?: Partial<BookStyleProfile>): BookStyleProfile {
  return {
    schemaVersion: 1,
    generatedAt: 1700000000000,
    sampledChapterIds: ["ch1"],
    narrativeDensity: "高密度叙事",
    descriptionWeight: "描写克制",
    emotionRendering: "白描",
    sentenceStyle: "短句为主",
    rhetoricDensity: "低比喻",
    transitionStyle: "跳切",
    narrativeVoice: "第三人称全知视角",
    dialogueStyle: "短促对白",
    thematicHabits: "留白",
    constitution: "宪法：只学文风，不借人物。",
    samples: ["样本一段", "样本二段", "样本三段"],
    ...overrides,
  }
}

function makePreset(
  id: string,
  name: string,
  sourceBook: string,
  profileOverrides?: Partial<BookStyleProfile>,
): WritingStylePreset {
  return {
    id,
    name,
    sourceBook,
    profile: makeProfile(profileOverrides),
    createdAt: 1700000000000,
    updatedAt: 1700000000001,
  }
}

function storeJson(styles: WritingStylePreset[], enabledStyleId: string | null): string {
  return JSON.stringify({ version: 1, enabledStyleId, styles })
}

function lastWritePayload(): { enabledStyleId: string | null; styles: WritingStylePreset[] } {
  const calls = fsMocks.writeFileAtomic.mock.calls
  return JSON.parse(calls[calls.length - 1][1])
}

const PROJECT_PATH = "E:/Novel"

beforeEach(() => {
  setupDomGlobals({ scrollTo: true })
  vi.clearAllMocks()
  fsMocks.createDirectory.mockResolvedValue(undefined)
  fsMocks.writeFileAtomic.mockResolvedValue(undefined)
  fsMocks.readFile.mockResolvedValue(storeJson([], null))
})

afterEach(() => {
  cleanup()
})

describe("StyleEngineView", () => {
  it("渲染预设列表（name/sourceBook）与当前启用态", async () => {
    const presets = [
      makePreset("s1", "沧海文风", "沧海卷"),
      makePreset("s2", "市井文风", "市井篇", { constitution: "宪法：市井气。" }),
    ]
    fsMocks.readFile.mockResolvedValue(storeJson(presets, "s1"))
    render(<StyleEngineView projectPath={PROJECT_PATH} />)

    expect(await screen.findByTestId("style-engine-view")).toBeInTheDocument()
    const list = await screen.findByTestId("style-list")
    expect(list).toBeInTheDocument()
    const items = within(list)
    expect(items.getByText("沧海文风")).toBeInTheDocument()
    expect(items.getByText("《沧海卷》")).toBeInTheDocument()
    expect(items.getByText("市井文风")).toBeInTheDocument()
    expect(items.getByText("《市井篇》")).toBeInTheDocument()
    // s1 已启用徽标 + 开关打开
    expect(items.getByText("已启用")).toBeInTheDocument()
    expect(items.getByRole("switch", { name: "启用风格预设「沧海文风」" })).toBeChecked()
    expect(items.getByRole("switch", { name: "启用风格预设「市井文风」" })).not.toBeChecked()
    // store 路径：<projectPath>/.niko-buddy/writing-style.json
    expect(fsMocks.readFile).toHaveBeenCalledWith(expect.stringContaining("writing-style.json"))
    // 头部汇总当前启用
    expect(screen.getByText(/当前启用：沧海文风/)).toBeInTheDocument()
  })

  it("启用开关切换并写盘（setEnabledWritingStyle 内部 save 落盘）", async () => {
    const presets = [makePreset("s1", "沧海文风", "沧海卷"), makePreset("s2", "市井文风", "市井篇")]
    fsMocks.readFile.mockResolvedValue(storeJson(presets, null))
    render(<StyleEngineView projectPath={PROJECT_PATH} />)
    const list = await screen.findByTestId("style-list")

    fireEvent.click(within(list).getByRole("switch", { name: "启用风格预设「市井文风」" }))
    await waitFor(() => {
      expect(fsMocks.writeFileAtomic).toHaveBeenCalled()
    })
    const payload = lastWritePayload()
    expect(payload.enabledStyleId).toBe("s2")
    expect(payload.styles).toHaveLength(2)
    // 写盘路径同样指向 writing-style.json
    const writeCalls = fsMocks.writeFileAtomic.mock.calls
    expect(writeCalls[writeCalls.length - 1][0]).toContain("writing-style.json")
    // 成功提示 + 启用徽标
    expect(await screen.findByRole("status")).toHaveTextContent("已启用风格预设「市井文风」")
    expect(within(list).getByRole("switch", { name: "启用风格预设「市井文风」" })).toBeChecked()
  })

  it("关闭已启用预设（开关 off → enabledStyleId=null 写盘）", async () => {
    const presets = [makePreset("s1", "沧海文风", "沧海卷")]
    fsMocks.readFile.mockResolvedValue(storeJson(presets, "s1"))
    render(<StyleEngineView projectPath={PROJECT_PATH} />)
    const list = await screen.findByTestId("style-list")
    const toggle = await within(list).findByRole("switch", { name: "启用风格预设「沧海文风」" })
    expect(toggle).toBeChecked()

    fsMocks.writeFileAtomic.mockClear()
    fireEvent.click(toggle)
    await waitFor(() => {
      expect(fsMocks.writeFileAtomic).toHaveBeenCalled()
    })
    expect(lastWritePayload().enabledStyleId).toBeNull()
    expect(await screen.findByRole("status")).toHaveTextContent("已关闭风格预设「沧海文风」的启用")
    expect(within(list).getByRole("switch", { name: "启用风格预设「沧海文风」" })).not.toBeChecked()
  })

  it("选中预设切换 sidecar 预览文本", async () => {
    const presets = [
      makePreset("s1", "沧海文风", "沧海卷"),
      makePreset("s2", "市井文风", "市井篇", {
        constitution: "宪法：市井气。",
        narrativeVoice: "第一人称市井视角",
        samples: ["市井样本一", "市井样本二"],
      }),
    ]
    fsMocks.readFile.mockResolvedValue(storeJson(presets, "s1"))
    render(<StyleEngineView projectPath={PROJECT_PATH} />)

    const preview = await screen.findByTestId("style-preview")
    // 默认选中启用项 s1
    expect(preview).toHaveTextContent("宪法：只学文风，不借人物。")
    expect(preview).toHaveTextContent("源作品：沧海卷")
    expect(preview).toHaveTextContent("第三人称全知视角")
    // 只取前 2 段样本
    expect(preview).toHaveTextContent("样本一段")
    expect(preview).toHaveTextContent("样本二段")
    expect(preview).not.toHaveTextContent("样本三段")

    // 点击选中 s2 → 预览切换
    const list = await screen.findByTestId("style-list")
    fireEvent.click(within(list).getByRole("button", { name: /市井文风/ }))
    await waitFor(() => {
      expect(screen.getByTestId("style-preview")).toHaveTextContent("宪法：市井气。")
    })
    expect(screen.getByTestId("style-preview")).toHaveTextContent("源作品：市井篇")
    expect(screen.getByTestId("style-preview")).toHaveTextContent("第一人称市井视角")
    expect(screen.getByTestId("style-preview")).toHaveTextContent("市井样本一")
  })

  it("无预设时显示诚实空态（文件缺失 → load 兜底空 store）", async () => {
    fsMocks.readFile.mockRejectedValue(new Error("no such file"))
    render(<StyleEngineView projectPath={PROJECT_PATH} />)

    expect(await screen.findByTestId("style-empty")).toBeInTheDocument()
    expect(screen.getByTestId("style-empty")).toHaveTextContent("暂无风格预设")
    expect(screen.queryByTestId("style-list")).not.toBeInTheDocument()
    expect(screen.queryByTestId("style-preview")).not.toBeInTheDocument()
  })

  it("空 styles 数组同样显示空态", async () => {
    fsMocks.readFile.mockResolvedValue(storeJson([], null))
    render(<StyleEngineView projectPath={PROJECT_PATH} />)
    expect(await screen.findByTestId("style-empty")).toBeInTheDocument()
  })

  it("写盘失败显式报错不静默（启用态保持原值）", async () => {
    const presets = [makePreset("s1", "沧海文风", "沧海卷"), makePreset("s2", "市井文风", "市井篇")]
    fsMocks.readFile.mockResolvedValue(storeJson(presets, null))
    render(<StyleEngineView projectPath={PROJECT_PATH} />)
    const list = await screen.findByTestId("style-list")

    fsMocks.writeFileAtomic.mockRejectedValueOnce(new Error("磁盘只读"))
    fireEvent.click(within(list).getByRole("switch", { name: "启用风格预设「沧海文风」" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("磁盘只读")
    // 未静默：开关保持关闭，无成功提示
    expect(within(list).getByRole("switch", { name: "启用风格预设「沧海文风」" })).not.toBeChecked()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it("挂载零写盘（M3：只读装载，不调用写盘）", async () => {
    fsMocks.readFile.mockResolvedValue(storeJson([makePreset("s1", "沧海文风", "沧海卷")], null))
    render(<StyleEngineView projectPath={PROJECT_PATH} />)
    await screen.findByTestId("style-list")
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()
  })

  it("projectPath 变化时重新加载", async () => {
    fsMocks.readFile.mockResolvedValue(storeJson([makePreset("s1", "沧海文风", "沧海卷")], null))
    const { rerender } = render(<StyleEngineView projectPath={PROJECT_PATH} />)
    await screen.findByTestId("style-list")
    expect(fsMocks.readFile).toHaveBeenCalledWith(expect.stringContaining("E:/Novel"))

    fsMocks.readFile.mockResolvedValue(storeJson([makePreset("s9", "边塞文风", "边塞篇")], null))
    rerender(<StyleEngineView projectPath="F:/Other" />)
    await waitFor(() => {
      expect(fsMocks.readFile).toHaveBeenCalledWith(expect.stringContaining("F:/Other"))
    })
    expect(await screen.findByTestId("style-list")).toHaveTextContent("边塞文风")
  })
})

describe("StyleEngineView 覆盖补齐：空项目/装载失败/空态导航", () => {
  it("projectPath 为空 → 清空预设并结束加载（不读盘）", async () => {
    render(<StyleEngineView projectPath="" />)
    expect(await screen.findByTestId("style-empty")).toBeInTheDocument()
    expect(fsMocks.readFile).not.toHaveBeenCalled()
  })

  it("装载依赖抛错 → 显式报错（启用态保持原值，不静默空态）", async () => {
    vi.mocked(loadWritingStyleStore).mockRejectedValueOnce(new Error("store gone"))
    render(<StyleEngineView projectPath={PROJECT_PATH} />)
    const alert = await screen.findByTestId("style-error")
    expect(alert.textContent).toContain("store gone")
    expect(screen.queryByTestId("style-list")).not.toBeInTheDocument()
  })

  it("空态按钮 → 跳转拆文库（setActiveView bookAnalysis）", async () => {
    render(<StyleEngineView projectPath={PROJECT_PATH} />)
    expect(await screen.findByTestId("style-empty")).toBeInTheDocument()
    fireEvent.click(screen.getByText("去拆文库提取文风"))
    expect(useWikiStore.getState().activeView).toBe("bookAnalysis")
  })
})

describe("StyleEngineView 分支覆盖补齐：预览空段/幽灵启用/装载竞态/保存守卫", () => {
  it("极简预设预览：空源书/空宪法/空维度/缺 samples → 各段全部隐藏", async () => {
    const minimal = makePreset("sx", "极简文风", "", {
      constitution: "",
      narrativeVoice: "",
      dialogueStyle: "",
      sentenceStyle: "",
    })
    delete (minimal.profile as Partial<BookStyleProfile>).samples
    fsMocks.readFile.mockResolvedValue(storeJson([minimal], null))
    render(<StyleEngineView projectPath={PROJECT_PATH} />)

    const preview = await screen.findByTestId("style-preview")
    expect(preview).toHaveTextContent("预设：极简文风")
    expect(preview).not.toHaveTextContent("源作品")
    expect(preview).not.toHaveTextContent("风格宪法")
    expect(preview).not.toHaveTextContent("关键维度")
    expect(preview).not.toHaveTextContent("模仿锚点")
  })

  it("启用 ID 幽灵（不在 styles 中）→ findSelected 回退首项 + 显示未启用", async () => {
    fsMocks.readFile.mockResolvedValue(storeJson([makePreset("s1", "沧海文风", "沧海卷")], "ghost"))
    render(<StyleEngineView projectPath={PROJECT_PATH} />)

    const preview = await screen.findByTestId("style-preview")
    expect(preview).toHaveTextContent("预设：沧海文风")
    expect(screen.getByText(/当前未启用任何风格预设/)).toBeInTheDocument()
  })

  it("切换项目后复选保持（store 仍含该项 → 复用 current）", async () => {
    const presets = [makePreset("s1", "沧海文风", "沧海卷"), makePreset("s2", "市井文风", "市井篇")]
    fsMocks.readFile.mockResolvedValue(storeJson(presets, null))
    const { rerender } = render(<StyleEngineView projectPath={PROJECT_PATH} />)
    const list = await screen.findByTestId("style-list")
    fireEvent.click(within(list).getByRole("button", { name: /市井文风/ }))
    await waitFor(() => {
      expect(screen.getByTestId("style-preview")).toHaveTextContent("预设：市井文风")
    })

    fsMocks.readFile.mockResolvedValue(storeJson(presets, null))
    rerender(<StyleEngineView projectPath="F:/Other" />)
    await waitFor(() => {
      expect(screen.getByTestId("style-preview")).toHaveTextContent("预设：市井文风")
    })
  })

  it("装载飞行中卸载 → cancelled 直接返回且不关 loading（不报错）", async () => {
    let resolveRead!: (value: string) => void
    fsMocks.readFile.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        resolveRead = resolve
      }),
    )
    const { unmount } = render(<StyleEngineView projectPath={PROJECT_PATH} />)
    expect(fsMocks.readFile).toHaveBeenCalledTimes(1)
    unmount()
    resolveRead(storeJson([makePreset("s1", "沧海文风", "沧海卷")], null))
    await Promise.resolve()
    await Promise.resolve()
    expect(screen.queryByTestId("style-engine-view")).toBeNull()
    expect(screen.queryByTestId("style-list")).toBeNull()
  })

  it("装载抛非 Error → 透出错误文本；空错误消息 → 回退默认加载失败文案", async () => {
    vi.mocked(loadWritingStyleStore).mockRejectedValueOnce("string-fail")
    const view1 = render(<StyleEngineView projectPath={PROJECT_PATH} />)
    const alert1 = await screen.findByTestId("style-error")
    expect(alert1.textContent).toContain("string-fail")
    view1.unmount()

    vi.mocked(loadWritingStyleStore).mockRejectedValueOnce(new Error("   "))
    render(<StyleEngineView projectPath={PROJECT_PATH} />)
    const alert2 = await screen.findByTestId("style-error")
    expect(alert2.textContent).toContain("风格预设加载失败")
  })

  it("装载失败后才卸载 → 跳过 setError（无报错残留）", async () => {
    // loadWritingStyleStore 真实实现吞掉读盘错（返回空 store），
    // 112 的 catch 只能经模块 mock 抛错到达：延迟 reject + 先卸载。
    let rejectLoad!: (reason: unknown) => void
    vi.mocked(loadWritingStyleStore).mockReturnValueOnce(
      new Promise<never>((_, reject) => {
        rejectLoad = reject
      }),
    )
    const { unmount } = render(<StyleEngineView projectPath={PROJECT_PATH} />)
    unmount()
    rejectLoad(new Error("late failure"))
    await Promise.resolve()
    await Promise.resolve()
    expect(document.body.querySelector('[role="alert"]')).toBeNull()
  })

  it("保存中重复切换 → 直接返回（写盘只调一次）", async () => {
    fsMocks.readFile.mockResolvedValue(storeJson([makePreset("s1", "沧海文风", "沧海卷")], null))
    let resolveWrite!: (value: void) => void
    fsMocks.writeFileAtomic.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveWrite = resolve
      }),
    )
    render(<StyleEngineView projectPath={PROJECT_PATH} />)
    const list = await screen.findByTestId("style-list")
    const toggle = within(list).getByRole("switch", { name: "启用风格预设「沧海文风」" })
    fireEvent.click(toggle)
    fireEvent.click(toggle)
    resolveWrite(undefined)
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("已启用风格预设「沧海文风」")
    })
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledTimes(1)
  })

  it("保存抛非 Error → 透出错误文本；空错误消息 → 回退默认保存失败文案", async () => {
    fsMocks.readFile.mockResolvedValue(storeJson([makePreset("s1", "沧海文风", "沧海卷")], null))
    const view1 = render(<StyleEngineView projectPath={PROJECT_PATH} />)
    const list1 = await screen.findByTestId("style-list")
    fsMocks.writeFileAtomic.mockRejectedValueOnce("disk-gone-string")
    fireEvent.click(within(list1).getByRole("switch", { name: "启用风格预设「沧海文风」" }))
    const alert1 = await screen.findByRole("alert")
    expect(alert1.textContent).toContain("disk-gone-string")
    view1.unmount()

    render(<StyleEngineView projectPath={PROJECT_PATH} />)
    const list2 = await screen.findByTestId("style-list")
    fsMocks.writeFileAtomic.mockRejectedValueOnce("")
    fireEvent.click(within(list2).getByRole("switch", { name: "启用风格预设「沧海文风」" }))
    const alert2 = await screen.findByRole("alert")
    expect(alert2.textContent).toContain("风格预设保存失败")
  })
})

function setupVirtualFs(initial?: {
  styleStore?: { enabledStyleId: string | null; styles: WritingStylePreset[] }
  exemplars?: StyleExemplar[]
}) {
  let styleJson = initial?.styleStore ? storeJson(initial.styleStore.styles, initial.styleStore.enabledStyleId) : null
  let exemplarJson = initial?.exemplars ? JSON.stringify(initial.exemplars) : null

  fsMocks.readFile.mockImplementation(async (path: string) => {
    const normalized = path.replace(/\\/g, "/")
    if (normalized.endsWith("/.niko-buddy/writing-style.json")) {
      if (styleJson === null) throw new Error("ENOENT")
      return styleJson
    }
    if (normalized.endsWith("/.novel/style-exemplars.json")) {
      if (exemplarJson === null) throw new Error("ENOENT")
      return exemplarJson
    }
    throw new Error(`unexpected read path: ${normalized}`)
  })

  fsMocks.writeFileAtomic.mockImplementation(async (path: string, content: string) => {
    const normalized = path.replace(/\\/g, "/")
    expect(normalized).not.toContain("book-analysis/")
    expect(normalized).not.toContain("style-profile.json")
    if (normalized.endsWith("/.niko-buddy/writing-style.json")) {
      styleJson = content
      return
    }
    if (normalized.endsWith("/.novel/style-exemplars.json")) {
      exemplarJson = content
      return
    }
    throw new Error(`unexpected write path: ${normalized}`)
  })

  return {
    readStyleStore: () => (styleJson ? (JSON.parse(styleJson) as { enabledStyleId: string | null; styles: WritingStylePreset[] }) : null),
    readExemplars: () => (exemplarJson ? (JSON.parse(exemplarJson) as StyleExemplar[]) : []),
  }
}

describe("StyleEngineView CRUD 与范例标定", () => {
  it("空态新建预设校验空名称、取消恢复、完整保存 voiceStyleGuide 并触发 bumpDataVersion", async () => {
    const vfs = setupVirtualFs()
    const versionBefore = useWikiStore.getState().dataVersion

    render(<StyleEngineView projectPath={PROJECT_PATH} />)
    await screen.findByTestId("style-empty")

    fireEvent.click(screen.getByTestId("preset-empty-new-btn"))
    expect(await screen.findByTestId("preset-form")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("preset-save-btn"))
    expect(await screen.findByTestId("style-error")).toHaveTextContent("风格预设名称不能为空")

    fireEvent.click(screen.getByTestId("preset-cancel-btn"))
    expect(await screen.findByTestId("style-empty")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("preset-empty-new-btn"))
    fireEvent.change(screen.getByTestId("preset-input-name"), { target: { value: "冷峻白描风" } })
    fireEvent.change(screen.getByTestId("preset-input-source-book"), { target: { value: "凡人修仙传" } })
    fireEvent.change(screen.getByTestId("preset-input-constitution"), { target: { value: "严禁浮夸抒情。" } })
    fireEvent.change(screen.getByTestId("preset-input-narrative-voice"), { target: { value: "第三人称贴身" } })
    fireEvent.change(screen.getByTestId("preset-input-dialogue-style"), { target: { value: "简短克制" } })
    fireEvent.change(screen.getByTestId("preset-input-sentence-style"), { target: { value: "短句为主" } })
    fireEvent.change(screen.getByTestId("preset-input-samples"), { target: { value: "样本甲\n样本乙" } })
    fireEvent.change(screen.getByTestId("preset-input-punctuation-style"), { target: { value: "少用感叹号" } })
    fireEvent.change(screen.getByTestId("preset-input-paragraph-style"), { target: { value: "三行一换段" } })
    fireEvent.change(screen.getByTestId("preset-input-dialogue-tag-style"), { target: { value: "少用修饰副词" } })

    fireEvent.click(screen.getByTestId("preset-save-btn"))

    const preview = await screen.findByTestId("style-preview")
    expect(preview).toHaveTextContent("预设：冷峻白描风（《凡人修仙传》）")
    expect(preview).toHaveTextContent("风格画像辅助 (P14 sidecar)")
    expect(preview).toHaveTextContent("源作品：凡人修仙传")
    expect(preview).toHaveTextContent("严禁浮夸抒情。")
    expect(preview).toHaveTextContent("样本甲")
    const guide = screen.getByTestId("style-voice-guide-preview")
    expect(guide).toHaveTextContent("少用感叹号")
    expect(guide).toHaveTextContent("三行一换段")
    expect(guide).toHaveTextContent("少用修饰副词")
    expect(screen.getByRole("status")).toHaveTextContent("已新建风格预设「冷峻白描风」")

    const stored = vfs.readStyleStore()
    expect(stored?.styles).toHaveLength(1)
    expect(stored?.styles[0]?.profile.voiceStyleGuide?.punctuationStyle).toBe("少用感叹号")
    expect(useWikiStore.getState().dataVersion).toBeGreaterThan(versionBefore)
  })

  it("编辑预设、复制、删除（含清空 voiceStyleGuide 与无 samples 预设编辑）完整写盘", async () => {
    const minimalPreset = makePreset("s1", "极简预设", "", {
      samples: undefined,
      voiceStyleGuide: undefined,
    })
    const guidedPreset = makePreset("s2", "带指南预设", "旧卷", {
      voiceStyleGuide: {
        punctuationStyle: "旧标点",
        paragraphStyle: "旧段落",
        dialogueTagStyle: "旧标签",
      },
    })
    const vfs = setupVirtualFs({ styleStore: { enabledStyleId: "s2", styles: [minimalPreset, guidedPreset] } })

    render(<StyleEngineView projectPath={PROJECT_PATH} />)
    await screen.findByTestId("style-list")

    // 当前默认选中启用预设 s2（带 voiceStyleGuide），编辑并清空 punctuation/paragraph 只保留 dialogueTagStyle
    expect(screen.getByTestId("style-voice-guide-preview")).toHaveTextContent("旧标点")
    fireEvent.click(screen.getByTestId("preset-edit-btn"))
    expect(screen.getByTestId("preset-form")).toHaveTextContent("编辑风格预设")
    fireEvent.change(screen.getByTestId("preset-input-name"), { target: { value: "带指南预设·修订" } })
    fireEvent.change(screen.getByTestId("preset-input-punctuation-style"), { target: { value: "" } })
    fireEvent.change(screen.getByTestId("preset-input-paragraph-style"), { target: { value: "" } })
    fireEvent.change(screen.getByTestId("preset-input-dialogue-tag-style"), { target: { value: "白描对白" } })
    fireEvent.click(screen.getByTestId("preset-save-btn"))

    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("已更新风格预设「带指南预设·修订」")
    })
    const guideAfter = screen.getByTestId("style-voice-guide-preview")
    expect(guideAfter).not.toHaveTextContent("标点与引号规范")
    expect(guideAfter).not.toHaveTextContent("段落与排版风格")
    expect(guideAfter).toHaveTextContent("白描对白")

    // 再次编辑改为只保留标点规范并清空 dialogueTagStyle（覆盖 dialogueTagStyle 空分支）
    fireEvent.click(screen.getByTestId("preset-edit-btn"))
    fireEvent.change(screen.getByTestId("preset-input-punctuation-style"), { target: { value: "保留标点" } })
    fireEvent.change(screen.getByTestId("preset-input-dialogue-tag-style"), { target: { value: "" } })
    fireEvent.click(screen.getByTestId("preset-save-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("style-voice-guide-preview")).toHaveTextContent("保留标点")
    })
    expect(screen.getByTestId("style-voice-guide-preview")).not.toHaveTextContent("对话标签风格")

    // 清空全部 voiceStyleGuide 三项后，预览卡片整体隐藏（覆盖 getActiveVoiceStyleGuide 全空返回 null 分支）
    fireEvent.click(screen.getByTestId("preset-edit-btn"))
    fireEvent.change(screen.getByTestId("preset-input-punctuation-style"), { target: { value: "  " } })
    fireEvent.click(screen.getByTestId("preset-save-btn"))
    await waitFor(() => {
      expect(screen.queryByTestId("style-voice-guide-preview")).toBeNull()
    })

    // 复制当前预设
    fireEvent.click(screen.getByTestId("preset-duplicate-btn"))
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("已复制风格预设「带指南预设·修订 (副本)」")
    })
    expect(vfs.readStyleStore()?.styles).toHaveLength(3)

    // 切换到无 samples / 无 voiceStyleGuide 的极简预设并编辑再取消，随后逐一删除至空态
    const list = screen.getByTestId("style-list")
    fireEvent.click(within(list).getByRole("button", { name: /极简预设/ }))
    expect(screen.queryByTestId("style-voice-guide-preview")).toBeNull()
    fireEvent.click(screen.getByTestId("preset-edit-btn"))
    expect((screen.getByTestId("preset-input-samples") as HTMLTextAreaElement).value).toBe("")
    fireEvent.click(screen.getByTestId("preset-cancel-btn"))

    // 列表顶部“新建预设”按钮可打开并直接取消
    fireEvent.click(screen.getByTestId("preset-new-btn"))
    expect(screen.getByTestId("preset-form")).toHaveTextContent("新建风格预设")
    fireEvent.click(screen.getByTestId("preset-cancel-btn"))

    // 连续删除全部 3 个预设直至回到空态
    fireEvent.click(screen.getByTestId("preset-delete-btn"))
    await waitFor(() => {
      expect(vfs.readStyleStore()?.styles).toHaveLength(2)
    })
    fireEvent.click(screen.getByTestId("preset-delete-btn"))
    await waitFor(() => {
      expect(vfs.readStyleStore()?.styles).toHaveLength(1)
    })
    fireEvent.click(screen.getByTestId("preset-delete-btn"))
    expect(await screen.findByTestId("style-empty")).toBeInTheDocument()
  })

  it("启用预设 ID 悬空、projectPath 变化保留选中与 bumpDataVersion 缺失容错", async () => {
    const storeSpy = vi.spyOn(useWikiStore, "getState").mockImplementation(
      () =>
        ({
          setActiveView: vi.fn(),
          dataVersion: 0,
          bumpDataVersion: undefined,
        }) as unknown as ReturnType<typeof useWikiStore.getState>,
    )
    try {
      const p1 = makePreset("s1", "甲风", "")
      const p2 = makePreset("s2", "乙风", "")
      setupVirtualFs({ styleStore: { enabledStyleId: "missing-id", styles: [p1, p2] } })

      const { rerender } = render(<StyleEngineView projectPath={PROJECT_PATH} />)
      const list = await screen.findByTestId("style-list")
      expect(screen.getByText(/当前未启用/)).toBeInTheDocument()
      // 悬空 enabledId 回退到第一个预设甲风
      expect(screen.getByTestId("style-preview")).toHaveTextContent("预设：甲风")

      // 手动选中乙风后切换 projectPath，若新目录仍含 s2 则保留选中
      fireEvent.click(within(list).getByRole("button", { name: /乙风/ }))
      rerender(<StyleEngineView projectPath="E:/Novel2" />)
      await waitFor(() => {
        expect(screen.getByTestId("style-preview")).toHaveTextContent("预设：乙风")
      })

      // bumpDataVersion 为 undefined 时切换启用态也不抛错
      fireEvent.click(within(screen.getByTestId("style-list")).getByRole("switch", { name: "启用风格预设「乙风」" }))
      await waitFor(() => {
        expect(screen.getByRole("status")).toHaveTextContent("已启用风格预设「乙风」")
      })
    } finally {
      storeSpy.mockRestore()
    }
  })

  it("风格范例页签：全 6 类 markType 新增、编辑、删除与校验", async () => {
    const vfs = setupVirtualFs()
    const versionBefore = useWikiStore.getState().dataVersion

    render(<StyleEngineView projectPath={PROJECT_PATH} />)
    await screen.findByTestId("style-empty")

    fireEvent.click(screen.getByTestId("tab-exemplars"))
    expect(await screen.findByTestId("exemplar-empty")).toBeInTheDocument()

    // 空正文校验 + 取消关闭
    fireEvent.click(screen.getByTestId("exemplar-new-btn"))
    const markSelect = screen.getByTestId("exemplar-input-mark-type") as HTMLSelectElement
    const options = Array.from(markSelect.options).map((opt) => opt.value)
    expect(options).toEqual(["style", "voice", "pacing", "thrill", "pull", "consistency"])

    fireEvent.click(screen.getByTestId("exemplar-save-btn"))
    expect(await screen.findByTestId("style-error")).toHaveTextContent("范例正文不能为空")
    fireEvent.click(screen.getByTestId("exemplar-cancel-btn"))
    expect(screen.queryByTestId("exemplar-form")).toBeNull()

    // 新增 thrill（空章节默认 manual，无 note）
    fireEvent.click(screen.getByTestId("exemplar-new-btn"))
    fireEvent.change(screen.getByTestId("exemplar-input-mark-type"), { target: { value: "thrill" } })
    fireEvent.change(screen.getByTestId("exemplar-input-text"), { target: { value: "反手夺印，全场死寂。" } })
    fireEvent.click(screen.getByTestId("exemplar-save-btn"))

    const list = await screen.findByTestId("exemplar-list")
    expect(list).toHaveTextContent("爽点兑现 (thrill)")
    expect(list).toHaveTextContent("manual")
    expect(list).toHaveTextContent("反手夺印，全场死寂。")
    expect(screen.getByRole("status")).toHaveTextContent("已新增风格范例")
    expect(useWikiStore.getState().dataVersion).toBeGreaterThan(versionBefore)

    // 编辑该范例为 pull + 填写 chapterId 与 note
    const createdId = vfs.readExemplars()[0]!.exemplarId
    fireEvent.click(screen.getByTestId(`exemplar-edit-${createdId}`))
    expect(screen.getByTestId("exemplar-form")).toHaveTextContent("编辑风格范例")
    fireEvent.change(screen.getByTestId("exemplar-input-mark-type"), { target: { value: "pull" } })
    fireEvent.change(screen.getByTestId("exemplar-input-chapter-id"), { target: { value: "ch-012" } })
    fireEvent.change(screen.getByTestId("exemplar-input-text"), { target: { value: "门外突然响起第三声叩门。" } })
    fireEvent.change(screen.getByTestId("exemplar-input-note"), { target: { value: "章末留钩子" } })
    fireEvent.click(screen.getByTestId("exemplar-save-btn"))

    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("已更新风格范例")
    })
    expect(screen.getByTestId("exemplar-list")).toHaveTextContent("追读钩子 (pull)")
    expect(screen.getByTestId("exemplar-list")).toHaveTextContent("ch-012")
    expect(screen.getByTestId("exemplar-list")).toHaveTextContent("章末留钩子")

    // 新增第二条带 chapterId 与 note 的 pacing 范例，随后在未打开编辑表单时直接删除
    fireEvent.click(screen.getByTestId("exemplar-new-btn"))
    fireEvent.change(screen.getByTestId("exemplar-input-mark-type"), { target: { value: "pacing" } })
    fireEvent.change(screen.getByTestId("exemplar-input-chapter-id"), { target: { value: "ch-015" } })
    fireEvent.change(screen.getByTestId("exemplar-input-text"), { target: { value: "三句话推完转场。" } })
    fireEvent.change(screen.getByTestId("exemplar-input-note"), { target: { value: "紧凑节奏" } })
    fireEvent.click(screen.getByTestId("exemplar-save-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("exemplar-list")).toHaveTextContent("紧凑节奏")
    })
    const secondId = vfs.readExemplars().find((item) => item.markType === "pacing")!.exemplarId
    fireEvent.click(screen.getByTestId(`exemplar-delete-${secondId}`))
    await waitFor(() => {
      expect(vfs.readExemplars()).toHaveLength(1)
    })

    // 打开编辑该条目期间直接点删除：同步关闭编辑表单并回到空态
    fireEvent.click(screen.getByTestId(`exemplar-edit-${createdId}`))
    expect(screen.getByTestId("exemplar-form")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId(`exemplar-delete-${createdId}`))
    expect(await screen.findByTestId("exemplar-empty")).toBeInTheDocument()
    expect(screen.queryByTestId("exemplar-form")).toBeNull()
    expect(screen.getByRole("status")).toHaveTextContent("已删除风格范例")

    // 切回预设页签可正常切换
    fireEvent.click(screen.getByTestId("tab-presets"))
    expect(await screen.findByTestId("style-empty")).toBeInTheDocument()
  })

  it("风格范例边界：空 projectPath、加载失败（Error/非 Error）及卸载竞态", async () => {
    // 1. projectPath 为空时切到范例页签：按钮禁用且不读盘
    render(<StyleEngineView projectPath="" />)
    fireEvent.click(screen.getByTestId("tab-exemplars"))
    expect(await screen.findByTestId("exemplar-empty")).toBeInTheDocument()
    expect(screen.getByTestId("exemplar-new-btn")).toBeDisabled()
    expect(loadStyleExemplars).not.toHaveBeenCalled()
    cleanup()

    // 2. 加载抛 Error 与非 Error，以及无 chapterId/无 note 范例渲染
    vi.mocked(loadStyleExemplars)
      .mockResolvedValueOnce([
        {
          exemplarId: "ex-no-ch",
          chapterId: "",
          text: "无章节只记文本",
          markType: "consistency",
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ])
      .mockRejectedValueOnce(new Error("范例权限拒绝"))
      .mockRejectedValueOnce("unknown-fail")
      .mockRejectedValueOnce(new Error(""))

    const view1 = render(<StyleEngineView projectPath={PROJECT_PATH} />)
    fireEvent.click(screen.getByTestId("tab-exemplars"))
    const exList = await screen.findByTestId("exemplar-list")
    expect(exList).toHaveTextContent("设定自洽 (consistency)")
    expect(exList).toHaveTextContent("无章节只记文本")
    view1.unmount()

    const view2 = render(<StyleEngineView projectPath={PROJECT_PATH} />)
    fireEvent.click(screen.getByTestId("tab-exemplars"))
    expect(await screen.findByTestId("style-error")).toHaveTextContent("范例权限拒绝")
    view2.unmount()

    const view3 = render(<StyleEngineView projectPath={PROJECT_PATH} />)
    fireEvent.click(screen.getByTestId("tab-exemplars"))
    expect(await screen.findByTestId("style-error")).toHaveTextContent("unknown-fail")
    view3.unmount()

    const view3b = render(<StyleEngineView projectPath={PROJECT_PATH} />)
    fireEvent.click(screen.getByTestId("tab-exemplars"))
    expect(await screen.findByTestId("style-error")).toHaveTextContent("风格范例加载失败")
    view3b.unmount()

    // 3. resolve/reject 在卸载后到达：安全忽略
    let resolveLate!: (rows: StyleExemplar[]) => void
    vi.mocked(loadStyleExemplars).mockReturnValueOnce(
      new Promise<StyleExemplar[]>((resolve) => {
        resolveLate = resolve
      }),
    )
    const view4 = render(<StyleEngineView projectPath={PROJECT_PATH} />)
    fireEvent.click(screen.getByTestId("tab-exemplars"))
    view4.unmount()
    resolveLate([])
    await Promise.resolve()
    await Promise.resolve()

    let rejectLate!: (reason: unknown) => void
    vi.mocked(loadStyleExemplars).mockReturnValueOnce(
      new Promise<StyleExemplar[]>((_, reject) => {
        rejectLate = reject
      }),
    )
    const view5 = render(<StyleEngineView projectPath={PROJECT_PATH} />)
    fireEvent.click(screen.getByTestId("tab-exemplars"))
    view5.unmount()
    rejectLate(new Error("late exemplar error"))
    await Promise.resolve()
    await Promise.resolve()
    expect(document.body.querySelector('[role="alert"]')).toBeNull()
  })

  it("切换 projectPath 时重置 presetForm、exemplarForm、exemplars、notice 与 error（STD-W4-07）", async () => {
    const presetA = makePreset("pa-1", "甲风A", "卷A")
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const normalized = path.replace(/\\/g, "/")
      if (normalized.startsWith("E:/NovelA/") && normalized.endsWith("/writing-style.json")) {
        return storeJson([presetA], null)
      }
      if (normalized.startsWith("E:/NovelB/") && normalized.endsWith("/writing-style.json")) {
        return storeJson([], null)
      }
      throw new Error("ENOENT")
    })
    vi.mocked(loadStyleExemplars).mockImplementation(async (projectPath: string) => {
      if (projectPath === "E:/NovelA") {
        return [
          {
            exemplarId: "ex-a1",
            chapterId: "ch1",
            text: "项目A范例正文",
            markType: "pacing",
            createdAt: "2026-12-01T00:00:00.000Z",
          },
        ]
      }
      return []
    })

    const { rerender } = render(<StyleEngineView projectPath="E:/NovelA" />)
    await screen.findByTestId("style-list")

    // 1. 打开预设表单并制造校验错误，切换 projectPath 后表单与错误均清空
    fireEvent.click(screen.getByTestId("preset-new-btn"))
    expect(await screen.findByTestId("preset-form")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("preset-save-btn"))
    expect(await screen.findByTestId("style-error")).toHaveTextContent("风格预设名称不能为空")

    rerender(<StyleEngineView projectPath="E:/NovelB" />)
    await screen.findByTestId("style-empty")
    expect(screen.queryByTestId("preset-form")).toBeNull()
    expect(screen.queryByTestId("style-error")).toBeNull()

    // 2. 切回 NovelA：启用预设产生 notice，进入范例页签展示 ex-a1 并打开 exemplar-form；再切 NovelB
    rerender(<StyleEngineView projectPath="E:/NovelA" />)
    const listA = await screen.findByTestId("style-list")
    fireEvent.click(within(listA).getByRole("switch", { name: "启用风格预设「甲风A」" }))
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("已启用风格预设「甲风A」")
    })

    fireEvent.click(screen.getByTestId("tab-exemplars"))
    expect(await screen.findByText(/项目A范例正文/)).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("exemplar-new-btn"))
    expect(screen.getByTestId("exemplar-form")).toBeInTheDocument()

    rerender(<StyleEngineView projectPath="E:/NovelB" />)
    await screen.findByTestId("exemplar-empty")
    expect(screen.queryByTestId("exemplar-form")).toBeNull()
    expect(screen.queryByRole("status")).toBeNull()
    expect(screen.queryByText(/项目A范例正文/)).toBeNull()
  })

  it("切换 projectPath 后旧项目迟到异步加载与保存不得污染新项目状态或触发 bumpDataVersion（STD-W4-07）", async () => {
    const presetA = makePreset("pa-stale", "旧风A", "旧卷A")
    const presetB = makePreset("pb-fresh", "新风B", "新卷B")
    let resolveSlowWrite!: () => void

    fsMocks.readFile.mockImplementation(async (path: string) => {
      const normalized = path.replace(/\\/g, "/")
      if (normalized.startsWith("E:/NovelA/") && normalized.endsWith("/writing-style.json")) {
        return storeJson([presetA], null)
      }
      if (normalized.startsWith("E:/NovelB/") && normalized.endsWith("/writing-style.json")) {
        return storeJson([presetB], null)
      }
      return storeJson([], null)
    })

    const { rerender } = render(<StyleEngineView projectPath="E:/NovelA" />)
    const listA = await screen.findByTestId("style-list")

    // 让 NovelA 的一次变更写盘卡在半途，然后立刻切到 NovelB
    fsMocks.writeFileAtomic.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveSlowWrite = resolve
        }),
    )
    const versionBeforeSwitch = useWikiStore.getState().dataVersion
    fireEvent.click(within(listA).getByRole("switch", { name: "启用风格预设「旧风A」" }))

    rerender(<StyleEngineView projectPath="E:/NovelB" />)
    const listB = await screen.findByTestId("style-list")
    expect(within(listB).getByText("新风B")).toBeInTheDocument()
    expect(within(listB).queryByText("旧风A")).toBeNull()

    // 旧项目写盘迟到完成：不得覆盖新项目列表、不得弹出旧 notice、不得触发 bumpDataVersion
    resolveSlowWrite()
    await Promise.resolve()
    await Promise.resolve()
    expect(within(screen.getByTestId("style-list")).getByText("新风B")).toBeInTheDocument()
    expect(within(screen.getByTestId("style-list")).queryByText("旧风A")).toBeNull()
    expect(screen.queryByRole("status")).toBeNull()
    expect(useWikiStore.getState().dataVersion).toBe(versionBeforeSwitch)

    // 切到 NovelC 时让 loadWritingStyleStore 延迟失败，在返回前切回 NovelB，错误不得污染 NovelB
    let rejectStaleLoad!: (err: unknown) => void
    vi.mocked(loadWritingStyleStore).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectStaleLoad = reject
        }),
    )
    rerender(<StyleEngineView projectPath="E:/NovelC" />)
    rerender(<StyleEngineView projectPath="E:/NovelB" />)
    await screen.findByTestId("style-list")

    rejectStaleLoad(new Error("NovelC 迟到加载失败"))
    await Promise.resolve()
    await Promise.resolve()
    expect(screen.queryByTestId("style-error")).toBeNull()
    expect(within(screen.getByTestId("style-list")).getByText("新风B")).toBeInTheDocument()
  })

  it("DISC-015: WAI-ARIA tablist/tabpanel 关联、roving tabIndex 与 ArrowLeft/ArrowRight/Home/End 键盘导航", async () => {
    const presets = [makePreset("s1", "沧海文风", "沧海卷")]
    fsMocks.readFile.mockImplementation(async (filePath: string) => {
      if (filePath.includes("writing-style.json")) return storeJson(presets, "s1")
      return JSON.stringify({ version: 1, exemplars: [] })
    })
    render(<StyleEngineView projectPath={PROJECT_PATH} />)
    await screen.findByTestId("style-list")

    const tablist = screen.getByRole("tablist")
    expect(tablist).toHaveAttribute("aria-orientation", "horizontal")

    const presetsTab = screen.getByTestId("tab-presets")
    const exemplarsTab = screen.getByTestId("tab-exemplars")
    const panel = screen.getByRole("tabpanel")

    expect(presetsTab).toHaveAttribute("aria-selected", "true")
    expect(presetsTab).toHaveAttribute("tabindex", "0")
    expect(presetsTab.id).toBeTruthy()
    expect(presetsTab).toHaveAttribute("aria-controls", panel.id)
    expect(panel).toHaveAttribute("aria-labelledby", presetsTab.id)
    expect(exemplarsTab).toHaveAttribute("aria-selected", "false")
    expect(exemplarsTab).toHaveAttribute("tabindex", "-1")
    expect(exemplarsTab).not.toHaveAttribute("aria-controls")

    // ArrowRight -> exemplars
    presetsTab.focus()
    fireEvent.keyDown(presetsTab, { key: "ArrowRight" })
    expect(document.activeElement).toBe(exemplarsTab)
    expect(exemplarsTab).toHaveAttribute("aria-selected", "true")
    expect(exemplarsTab).toHaveAttribute("tabindex", "0")
    expect(presetsTab).toHaveAttribute("tabindex", "-1")
    const exPanel = screen.getByRole("tabpanel")
    expect(exemplarsTab).toHaveAttribute("aria-controls", exPanel.id)
    expect(exPanel).toHaveAttribute("aria-labelledby", exemplarsTab.id)
    expect(await screen.findByTestId("exemplars-panel")).toBeInTheDocument()

    // ArrowLeft -> presets
    fireEvent.keyDown(exemplarsTab, { key: "ArrowLeft" })
    expect(document.activeElement).toBe(presetsTab)
    expect(presetsTab).toHaveAttribute("aria-selected", "true")
    expect(screen.getByRole("tabpanel")).toHaveAttribute("aria-labelledby", presetsTab.id)

    // End -> exemplars, Home -> presets
    fireEvent.keyDown(presetsTab, { key: "End" })
    expect(document.activeElement).toBe(exemplarsTab)
    expect(exemplarsTab).toHaveAttribute("aria-selected", "true")
    expect(await screen.findByTestId("exemplars-panel")).toBeInTheDocument()

    fireEvent.keyDown(exemplarsTab, { key: "Home" })
    expect(document.activeElement).toBe(presetsTab)
    expect(presetsTab).toHaveAttribute("aria-selected", "true")
    expect(await screen.findByTestId("style-list")).toBeInTheDocument()
  })
})
