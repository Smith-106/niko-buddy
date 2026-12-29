// @vitest-environment jsdom
/**
 * W4D4 coverage campaign — CreateProjectDialog 全口径 100%。
 * 所有 store / 外部依赖均 vi.mock，参考 src/App.spec.tsx 的 vi.hoisted 可写 state 模式。
 *
 * 已修复（R3，三模型共识轮）：旧版本 effect 内 `setHasInitializedPath(true)` 置位自身依赖
 * → React 重跑 effect 前先执行上一实例 cleanup（`cancelled = true`），该 flush 的微任务先于
 * `await resolveDefaultParentDir()` 的续体入队，因此 `if (!cancelled)` 的真分支（初始化
 * setPath）在当时任何解析延迟（0/2/20/100/300ms）下都不可达——默认父目录永远填不进去。
 * 现删除该 latch 状态（仅 `path.trim()` 守位），默认目录初始化重新可达，并由下列断言覆盖。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import {
  render,
  screen,
  fireEvent,
  waitFor,
  act,
  setupDomGlobals,
} from "@/test-helpers/component-test-utils"
import { CreateProjectDialog } from "./create-project-dialog"
import { WELCOME_WIZARD_TONE_KEY } from "./welcome-wizard"
import type {
  ApplyOutOfBoxWritingPresetResult,
  ApplyWriterDepthProfileResult,
  OutOfBoxWritingPresetId,
  WriterDepthProfileId,
} from "@/lib/novel/skills"
import type { WikiProject } from "@/types/wiki"
import zhLocale from "@/i18n/zh.json"

const mocks = vi.hoisted(() => {
  const wikiState: {
    novelMode: boolean
    setOutputLanguage: ReturnType<typeof vi.fn>
    setActiveView: ReturnType<typeof vi.fn>
    setSelectedFile: ReturnType<typeof vi.fn>
    llmConfig?: { provider: string; apiKey: string; model: string }
  } = {
    novelMode: false,
    setOutputLanguage: vi.fn(),
    setActiveView: vi.fn(),
    setSelectedFile: vi.fn(),
    llmConfig: undefined,
  }
  const template = {
    id: "general",
    schema: "# schema",
    purpose: "# purpose",
    extraDirs: ["wiki", "raw"],
  }
  return {
    wikiState,
    template,
    t: vi.fn((key: string, opts?: { defaultValue?: string }) =>
      key === "project.untitledName" ? zhLocale.project.untitledName : opts?.defaultValue ?? key,
    ),
    language: undefined as string | undefined,
    createProject: vi.fn(async () => ({ id: "proj-1", name: "Novel", path: "C:\\books\\novel" })),
    writeFileAtomic: vi.fn(async () => {}),
    createDirectory: vi.fn(async () => {}),
    listDirectory: vi.fn(async () => [] as Array<{ name: string }>),
    getExecutableDir: vi.fn(async () => "C:\\Program Files\\Niko Buddy"),
    getTemplate: vi.fn(() => template),
    saveOutputLanguage: vi.fn(async () => {}),
    isTauri: vi.fn(() => true),
    pickDirectory: vi.fn<(dir?: string) => Promise<string | null>>(async () => null),
    buildDefaultNovelDir: vi.fn<(p: string) => string>((p: string) => (p.startsWith("C:") ? "C:\\QM-BOOK" : "D:\\QM-BOOK")),
    applyOutOfBoxWritingPresetBestEffort: vi.fn<
      (projectPath: string, presetId: OutOfBoxWritingPresetId) => Promise<ApplyOutOfBoxWritingPresetResult>
    >(async (_projectPath, presetId) => ({
      applied: presetId !== "none",
      presetId,
      ...(presetId === "none" ? { skipped: true } : {}),
    })),
    applyWriterDepthProfileBestEffort: vi.fn<
      (projectPath: string, profileId: WriterDepthProfileId) => Promise<ApplyWriterDepthProfileResult>
    >(async (_projectPath, profileId) => ({
      applied: true,
      profileId,
      readinessScore: 100,
    })),
    onCreated: vi.fn(),
    onOpenChange: vi.fn(),
  }
})

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: mocks.t,
    i18n: {
      get language() {
        return mocks.language
      },
    },
  }),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      createProject: mocks.createProject,
      writeFileAtomic: mocks.writeFileAtomic,
      createDirectory: mocks.createDirectory,
      listDirectory: mocks.listDirectory,
      getExecutableDir: mocks.getExecutableDir,
    
  }
})

vi.mock("@/lib/templates", () => ({
  getTemplate: mocks.getTemplate,
  templates: [
    { id: "novel-blank", name: "空白小说", description: "纯净空骨架", icon: "✍️", schema: "", purpose: "", extraDirs: ["wiki/chapters", "wiki/characters"] },
    { id: "general", name: "空白模板", description: "基础目录", icon: "📄", schema: "", purpose: "", extraDirs: [] },
    { id: "novel-demo", name: "小说演示", description: "演示样例", icon: "📖", schema: "", purpose: "", extraDirs: [] },
  ],
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
      useWikiStore: Object.assign(
        (selector: (s: typeof mocks.wikiState) => unknown) => selector(mocks.wikiState),
        { getState: () => mocks.wikiState },
      ),
    
  }
})

vi.mock("@/lib/project-store", () => ({
  saveOutputLanguage: mocks.saveOutputLanguage,
}))

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
      isTauri: mocks.isTauri,
      pickDirectory: mocks.pickDirectory,
    
  }
})

vi.mock("@/lib/default-paths", () => ({
  buildDefaultNovelDir: mocks.buildDefaultNovelDir,
}))

vi.mock("@/lib/novel/skills", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/skills")>()
  return {
    ...actual,
    applyOutOfBoxWritingPresetBestEffort: (...args: [string, OutOfBoxWritingPresetId]) =>
      mocks.applyOutOfBoxWritingPresetBestEffort(...args),
    applyWriterDepthProfileBestEffort: (...args: [string, WriterDepthProfileId]) =>
      mocks.applyWriterDepthProfileBestEffort(...args),
  }
})

async function flushAsync(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

function renderDialog(open = true, onConfigureLlm?: () => void): ReturnType<typeof render> {
  return render(
    <CreateProjectDialog
      open={open}
      onOpenChange={mocks.onOpenChange}
      onCreated={mocks.onCreated}
      onConfigureLlm={onConfigureLlm}
    />,
  )
}

/** Base UI Dialog 渲染在 portal 中，form 不在 RTL container 内。 */
function formOf(): HTMLFormElement {
  const form = document.querySelector("form") as HTMLFormElement
  if (!form) throw new Error("form not found")
  return form
}

function pathInput(): HTMLInputElement {
  return screen.getByLabelText("project.parentDir") as HTMLInputElement
}

function nameInput(): HTMLInputElement {
  return screen.getByLabelText("project.name") as HTMLInputElement
}

afterEach(() => {
  cleanup()
})

beforeEach(() => {
  setupDomGlobals()
  vi.clearAllMocks()
  localStorage.removeItem(WELCOME_WIZARD_TONE_KEY)
  mocks.wikiState.novelMode = false
  mocks.wikiState.llmConfig = undefined
  mocks.isTauri.mockReturnValue(true)
  mocks.getExecutableDir.mockResolvedValue("C:\\Program Files\\Niko Buddy")
  mocks.buildDefaultNovelDir.mockImplementation((p: string) =>
    p.startsWith("C:") ? "C:\\QM-BOOK" : "D:\\QM-BOOK",
  )
  mocks.applyOutOfBoxWritingPresetBestEffort.mockImplementation(async (_projectPath, presetId) => ({
    applied: presetId !== "none",
    presetId,
    ...(presetId === "none" ? { skipped: true } : {}),
  }))
  mocks.applyWriterDepthProfileBestEffort.mockImplementation(async (_projectPath, profileId) => ({
    applied: true,
    profileId,
    readinessScore: 100,
  }))
})

describe("CreateProjectDialog", () => {
  it("关闭状态：不渲染表单内容", () => {
    const { container } = renderDialog(false)
    expect(container.querySelector("form")).toBeNull()
    expect(screen.queryByLabelText("project.name")).not.toBeInTheDocument()
  })

  it("打开后填充默认父目录（默认目录初始化可达）", async () => {
    renderDialog(true)
    await flushAsync()
    expect(mocks.getExecutableDir).toHaveBeenCalledTimes(1)
    // 旧版本此处为 ""（自取消缺陷）；修复后默认目录真正落到 path。
    expect(pathInput()).toHaveValue("C:\\QM-BOOK")
  })

  it("getExecutableDir 失败时回落到兜底默认目录，不抛错", async () => {
    mocks.getExecutableDir.mockRejectedValue(new Error("no-exec"))
    renderDialog(true)
    await flushAsync()
    expect(mocks.getExecutableDir).toHaveBeenCalledTimes(1)
    // buildDefaultNovelDir("") → mock 返回 D:\\QM-BOOK（兜底路径仍写入 path）
    expect(pathInput()).toHaveValue("D:\\QM-BOOK")
  })

  it("浏览目录失败 → 显示本地化引导 + 原始诊断，不静默", async () => {
    mocks.pickDirectory.mockRejectedValue(new Error("dialog-boom"))
    renderDialog(true)
    await flushAsync()
    const browseBtn = pathInput().nextElementSibling as HTMLElement
    fireEvent.click(browseBtn)
    await flushAsync()
    expect(mocks.pickDirectory).toHaveBeenCalled()
    expect(screen.getByText(/dialog-boom/)).toBeInTheDocument()
  })

  it("浏览目录按钮有可访问名称", async () => {
    renderDialog(true)
    expect(screen.getByLabelText("project.browseParentDir")).toBeInTheDocument()
  })

  it("初始化挂起期间卸载 → cancelled=true，续体不写 path（!cancelled 假分支）", async () => {
    const { unmount } = renderDialog(true)
    unmount()
    await flushAsync()
    expect(mocks.getExecutableDir).toHaveBeenCalledTimes(1)
  })

  it("浏览目录：pickDirectory 返回目录 → 更新 path；取消 → 不变", async () => {
    renderDialog(true)
    await flushAsync()
    const browseBtn = pathInput().nextElementSibling as HTMLElement

    mocks.pickDirectory.mockResolvedValue("E:\\picked")
    fireEvent.click(browseBtn)
    await waitFor(() => {
      expect(pathInput()).toHaveValue("E:\\picked")
    })

    mocks.pickDirectory.mockResolvedValue(null)
    fireEvent.click(browseBtn)
    await flushAsync()
    expect(pathInput()).toHaveValue("E:\\picked")
  })

  it("提交空名称 → 生成暂名「未命名项目」并创建", async () => {
    renderDialog(true)
    fireEvent.submit(formOf())
    await flushAsync()
    // 空名不再拦截 —— 生成无冲突暂名（listDirectory 返回空 → 首个基础名）
    expect(mocks.listDirectory).toHaveBeenCalled()
    expect(mocks.createProject).toHaveBeenCalledWith("未命名项目", expect.any(String))
    expect(mocks.onCreated).toHaveBeenCalled()
  })

  it("提交空白名称（仅空格）→ 按空名处理，同样暂名创建", async () => {
    renderDialog(true)
    fireEvent.change(nameInput(), { target: { value: "   " } })
    fireEvent.submit(formOf())
    await flushAsync()
    expect(mocks.createProject).toHaveBeenCalledWith("未命名项目", expect.any(String))
  })

  it("空名冲突 → 追加序号「未命名项目 2」", async () => {
    mocks.listDirectory.mockResolvedValueOnce([{ name: "未命名项目" }] as never)
    renderDialog(true)
    fireEvent.submit(formOf())
    await flushAsync()
    expect(mocks.createProject).toHaveBeenCalledWith("未命名项目 2", expect.any(String))
  })

  it("#194.1a：小说模式默认使用空白小说模板，不强行注入演示样例，演示模板仍可显式选择", async () => {
    mocks.wikiState.novelMode = true
    renderDialog(true)
    fireEvent.change(nameInput(), { target: { value: "NewNovel" } })
    fireEvent.submit(formOf())
    await flushAsync()
    expect(mocks.getTemplate).toHaveBeenCalledWith("novel-blank")

    // 用户仍可显式选择 novel-demo 演示模板
    fireEvent.click(screen.getByRole("button", { name: /小说演示/ }))
    fireEvent.change(nameInput(), { target: { value: "DemoNovel" } })
    fireEvent.submit(formOf())
    await flushAsync()
    expect(mocks.getTemplate).toHaveBeenLastCalledWith("novel-demo")
  })

  it("F3 (Round-1)：演示模板种子文件被写入（零 API 试写）", async () => {
    mocks.getTemplate.mockReturnValueOnce({
      id: "novel-demo",
      schema: "# demo-schema",
      purpose: "# demo-purpose",
      extraDirs: ["wiki/chapters"],
      seedFiles: [
        { path: "wiki/outline.md", content: "# 演示样例大纲" },
        { path: "wiki/chapters/chapter-001.md", content: "# 演示样例第一章" },
      ],
    } as never)
    renderDialog(true)
    fireEvent.change(nameInput(), { target: { value: "DemoBook" } })
    fireEvent.submit(formOf())
    await flushAsync()
    expect(mocks.writeFileAtomic).toHaveBeenCalledWith(
      expect.stringContaining("outline.md"),
      "# 演示样例大纲",
    )
    expect(mocks.writeFileAtomic).toHaveBeenCalledWith(
      expect.stringContaining("chapter-001.md"),
      "# 演示样例第一章",
    )
    expect(mocks.onCreated).toHaveBeenCalled()
  })

  it("创建成功：完整链路（默认父目录预填）", async () => {
    renderDialog(true)
    await flushAsync()
    // path 为空 → handleCreate 走 fallback（第二次 getExecutableDir）
    fireEvent.change(nameInput(), { target: { value: "MyBook" } })
    fireEvent.submit(formOf())
    await flushAsync()

    // 安全收口：建项前不再对父目录调 pre-bind createDirectory；父/根目录创建交由 Rust create_project_impl
    expect(mocks.createDirectory).not.toHaveBeenCalledWith("C:/QM-BOOK")
    expect(mocks.createProject).toHaveBeenCalledWith("MyBook", "C:/QM-BOOK")
    expect(mocks.writeFileAtomic).toHaveBeenCalledWith("C:/books/novel/schema.md", "# schema")
    expect(mocks.writeFileAtomic).toHaveBeenCalledWith("C:/books/novel/purpose.md", "# purpose")
    expect(mocks.createDirectory).toHaveBeenCalledWith("C:/books/novel/wiki")
    expect(mocks.createDirectory).toHaveBeenCalledWith("C:/books/novel/raw")
    expect(mocks.wikiState.setOutputLanguage).toHaveBeenCalledWith("Chinese")
    expect(mocks.saveOutputLanguage).toHaveBeenCalledWith("Chinese", "proj-1")
    expect(mocks.onCreated).toHaveBeenCalledWith({
      id: "proj-1",
      name: "Novel",
      path: "C:\\books\\novel",
    })
    expect(mocks.onOpenChange).toHaveBeenCalledWith(false)
    await waitFor(() => {
      expect(nameInput()).toHaveValue("")
    })
    // handleCreate 成功后 setPath("")；本用例 onOpenChange 为 mock（对话框仍 open），
    // 于是默认目录初始化 effect 再次触发并重新填入默认父目录。真实链路里 open 变 false，
    // effect 走 !isOpen 分支清空 path。
    expect(pathInput()).toHaveValue("C:\\QM-BOOK")
  })

  it("创建成功：显式输入 parentDir 时直接使用（path.trim() 真分支）", async () => {
    renderDialog(true)
    fireEvent.change(pathInput(), { target: { value: "E:\\books" } })
    fireEvent.change(nameInput(), { target: { value: "Novel2" } })
    fireEvent.submit(formOf())
    await flushAsync()
    expect(mocks.createProject).toHaveBeenCalledWith("Novel2", "E:/books")
    expect(mocks.createDirectory).not.toHaveBeenCalledWith("E:/books")
  })

  it("resolveDefaultParentDir 返回空 → parentDir 为空时报错（父目录专用提示）", async () => {
    renderDialog(true)
    await flushAsync()
    // getExecutableDir 失败 → 保留 fallback 初值；buildDefaultNovelDir 返回空 → parentDir 为空
    mocks.getExecutableDir.mockRejectedValue(new Error("no-exec"))
    mocks.buildDefaultNovelDir.mockReturnValue("")
    // 预填修复后 path 非空，需显式清空才能走到 fallback 分支
    fireEvent.change(pathInput(), { target: { value: "" } })
    fireEvent.change(nameInput(), { target: { value: "MyBook" } })
    fireEvent.submit(formOf())
    await flushAsync()
    // 旧版本此处误用「项目名称必填」提示；现使用父目录专用文案。
    expect(screen.getByText("project.errorParentDirRequired")).toBeInTheDocument()
    expect(mocks.createProject).not.toHaveBeenCalled()
  })

  it("浏览器里创建时说明需要桌面版，不调用文件接口", async () => {
    mocks.isTauri.mockReturnValue(false)
    renderDialog(true)
    fireEvent.change(nameInput(), { target: { value: "MyBook" } })
    fireEvent.submit(formOf())
    expect(await screen.findByText("project.desktopRequired")).toBeInTheDocument()
    expect(mocks.createProject).not.toHaveBeenCalled()
  })

  it("创建失败：错误写入 error 状态并展示", async () => {
    renderDialog(true)
    mocks.createProject.mockRejectedValueOnce(new Error("disk full"))
    fireEvent.change(nameInput(), { target: { value: "MyBook" } })
    fireEvent.submit(formOf())
    await waitFor(() => {
      // String(err) → "Error: disk full"
      expect(screen.getByText(/disk full/)).toBeInTheDocument()
    })
    expect(mocks.onCreated).not.toHaveBeenCalled()
  })

  it("创建中重复提交被阻止（creating guard）", async () => {
    renderDialog(true)
    mocks.createProject.mockReturnValueOnce(new Promise<WikiProject>(() => {}))
    fireEvent.change(nameInput(), { target: { value: "MyBook" } })
    fireEvent.submit(formOf())
    await flushAsync()
    const submitBtn = screen.getByRole("button", { name: "project.creating" })
    expect(submitBtn).toBeDisabled()
    fireEvent.submit(formOf())
    await flushAsync()
    expect(mocks.createProject).toHaveBeenCalledTimes(1)
  })

  it("取消按钮 → onOpenChange(false)", async () => {
    renderDialog(true)
    fireEvent.click(screen.getByRole("button", { name: "project.cancel" }))
    expect(mocks.onOpenChange).toHaveBeenCalledWith(false)
  })

  it("暂名冲突检测时列目录失败 → 按无冲突处理，直接用基础名（catch 兜底分支）", async () => {
    mocks.wikiState.novelMode = false
    mocks.listDirectory.mockRejectedValueOnce(new Error("permission denied"))
    renderDialog(true)
    fireEvent.submit(formOf())
    await flushAsync()
    expect(mocks.listDirectory).toHaveBeenCalled()
    // 异常被吞掉后 existingNames 为空集合 → 无冲突，返回「未命名项目」而非报错
    expect(mocks.createProject).toHaveBeenCalledWith("未命名项目", expect.any(String))
    expect(mocks.onCreated).toHaveBeenCalled()
  })

  it("空名冲突且序号顺延 → 跳过已占用的 2，返回「未命名项目 3」（while 自增分支）", async () => {
    mocks.wikiState.novelMode = false
    mocks.listDirectory.mockResolvedValueOnce([{ name: "未命名项目" }, { name: "未命名项目 2" }] as never)
    renderDialog(true)
    fireEvent.submit(formOf())
    await flushAsync()
    expect(mocks.createProject).toHaveBeenCalledWith("未命名项目 3", expect.any(String))
  })

  it("模型服务区块可折叠：点击标题切换 aria-expanded 与面板可见性", async () => {
    renderDialog(true)
    await flushAsync()
    // 默认 llmConfig 未配置 → 面板默认展开（nextStep 提示可见）
    const toggle = screen.getByRole("button", { name: /project\.llmServiceCollapse/ })
    expect(toggle).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByRole("region", { name: "project.llmService" })).toBeInTheDocument()

    fireEvent.click(toggle)
    const collapsed = screen.getByRole("button", { name: /project\.llmServiceExpand/ })
    expect(collapsed).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByRole("region", { name: "project.llmService" })).not.toBeInTheDocument()

    fireEvent.click(collapsed)
    expect(screen.getByRole("region", { name: "project.llmService" })).toBeInTheDocument()
  })

  it("点「立即配置」→ 未传 onConfigureLlm 时关闭对话框并回退跳转设置视图", async () => {
    renderDialog(true)
    await flushAsync()
    fireEvent.click(screen.getByRole("button", { name: "project.llmConfigure" }))
    expect(mocks.onOpenChange).toHaveBeenCalledWith(false)
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("settings")
  })

  it("P0-02：点「立即配置」且传入 onConfigureLlm → 关闭弹窗并优先调用 onConfigureLlm（不切 settings）", async () => {
    const onConfigureLlm = vi.fn()
    renderDialog(true, onConfigureLlm)
    await flushAsync()
    fireEvent.click(screen.getByRole("button", { name: "project.llmConfigure" }))
    expect(mocks.onOpenChange).toHaveBeenCalledWith(false)
    expect(onConfigureLlm).toHaveBeenCalledTimes(1)
    expect(mocks.wikiState.setActiveView).not.toHaveBeenCalled()
  })

  it("P0-02：未手动选模板时跟随 novelMode 同步；手动选择后保持选择；创建成功后复位为 novelMode 对应默认模板", async () => {
    mocks.wikiState.novelMode = false
    const { rerender } = renderDialog(true)
    await flushAsync()

    // 未触碰模板：novelMode 切为 true 时自动切到 novel-blank
    mocks.wikiState.novelMode = true
    rerender(
      <CreateProjectDialog
        open={true}
        onOpenChange={mocks.onOpenChange}
        onCreated={mocks.onCreated}
      />,
    )
    await flushAsync()

    // 用户手动切回空白模板：锁定选择，不再随 novelMode 覆盖
    fireEvent.click(screen.getByRole("button", { name: /空白模板/ }))
    mocks.wikiState.novelMode = false
    rerender(
      <CreateProjectDialog
        open={true}
        onOpenChange={mocks.onOpenChange}
        onCreated={mocks.onCreated}
      />,
    )
    mocks.wikiState.novelMode = true
    rerender(
      <CreateProjectDialog
        open={true}
        onOpenChange={mocks.onOpenChange}
        onCreated={mocks.onCreated}
      />,
    )
    fireEvent.change(nameInput(), { target: { value: "BookA" } })
    fireEvent.submit(formOf())
    await flushAsync()
    expect(mocks.getTemplate).toHaveBeenLastCalledWith("general")

    // 创建成功后在 novelMode=true 下复位为 novel-blank（不再错复位为 general 或强行回退演示样例）
    fireEvent.change(nameInput(), { target: { value: "BookB" } })
    fireEvent.submit(formOf())
    await flushAsync()
    expect(mocks.getTemplate).toHaveBeenLastCalledWith("novel-blank")
  })

  it("模型服务可用时：状态点用成功色、面板默认折叠（canWrite 真分支）", async () => {
    mocks.wikiState.novelMode = false
    // 零字段即可用的 CLI provider → canWrite=true、nextStep=null
    mocks.wikiState.llmConfig = { provider: "claude-code", apiKey: "", model: "" }
    renderDialog(true)
    await flushAsync()
    // 已配置健康 → 默认折叠（不打扰老用户）
    const toggle = screen.getByRole("button", { name: /project\.llmServiceExpand/ })
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    expect(screen.getByText("模型服务已就绪")).toHaveClass("text-success-foreground")
    expect(screen.queryByRole("region", { name: "project.llmService" })).not.toBeInTheDocument()
    // 展开后也无「下一步」提示（nextStep=null）
    fireEvent.click(toggle)
    expect(screen.queryByText(/尚未配置模型服务/)).not.toBeInTheDocument()
    expect(screen.getByText("project.llmSkipHint")).toBeInTheDocument()
  })

  it("关闭后再打开会重新触发初始化（isOpen 假分支 + 状态重置）", async () => {
    const { rerender } = renderDialog(true)
    await flushAsync()
    expect(mocks.getExecutableDir).toHaveBeenCalledTimes(1)

    rerender(
      <CreateProjectDialog
        open={false}
        onOpenChange={mocks.onOpenChange}
        onCreated={mocks.onCreated}
      />,
    )
    await flushAsync()

    rerender(
      <CreateProjectDialog
        open={true}
        onOpenChange={mocks.onOpenChange}
        onCreated={mocks.onCreated}
      />,
    )
    await flushAsync()
    expect(mocks.getExecutableDir.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it("草稿保留：前往配置模型再返回后保留书名、自定义路径与模板选择", async () => {
    const onConfigureLlm = vi.fn()
    const { rerender } = renderDialog(true, onConfigureLlm)
    await flushAsync()

    fireEvent.change(nameInput(), { target: { value: "DraftSaga" } })
    fireEvent.change(pathInput(), { target: { value: "E:\\CustomDraftDir" } })
    fireEvent.click(screen.getByRole("button", { name: /小说演示/ }))

    fireEvent.click(screen.getByRole("button", { name: "project.llmConfigure" }))
    expect(mocks.onOpenChange).toHaveBeenCalledWith(false)
    expect(onConfigureLlm).toHaveBeenCalledTimes(1)

    rerender(
      <CreateProjectDialog
        open={false}
        onOpenChange={mocks.onOpenChange}
        onCreated={mocks.onCreated}
        onConfigureLlm={onConfigureLlm}
      />,
    )
    await flushAsync()

    rerender(
      <CreateProjectDialog
        open={true}
        onOpenChange={mocks.onOpenChange}
        onCreated={mocks.onCreated}
        onConfigureLlm={onConfigureLlm}
      />,
    )
    await flushAsync()

    expect(nameInput().value).toBe("DraftSaga")
    expect(pathInput().value).toBe("E:\\CustomDraftDir")
    fireEvent.submit(formOf())
    await flushAsync()
    expect(mocks.getTemplate).toHaveBeenLastCalledWith("novel-demo")
    expect(mocks.createProject).toHaveBeenCalledWith("DraftSaga", "E:/CustomDraftDir")
  })

  it("步骤指示器精确映射当前激活步（名称→目录→模型服务→创建）", async () => {
    const { rerender } = renderDialog(true)
    await flushAsync()

    // step 0 active when name is empty (even with default path prefilled)
    expect(screen.getByTestId("create-step-0").getAttribute("aria-current")).toBe("step")
    expect(screen.getByTestId("create-step-1").getAttribute("aria-current")).toBeNull()

    // step 1 active when name filled & path cleared
    fireEvent.change(nameInput(), { target: { value: "StepBook" } })
    fireEvent.change(pathInput(), { target: { value: "" } })
    expect(screen.getByTestId("create-step-1").getAttribute("aria-current")).toBe("step")

    // step 2 active when name & path filled and LLM unconfigured
    fireEvent.change(pathInput(), { target: { value: "C:\\QM-BOOK" } })
    expect(screen.getByTestId("create-step-2").getAttribute("aria-current")).toBe("step")

    // step 3 active when LLM becomes usable
    mocks.wikiState.llmConfig = { provider: "claude-code", apiKey: "", model: "" }
    rerender(
      <CreateProjectDialog
        open={true}
        onOpenChange={mocks.onOpenChange}
        onCreated={mocks.onCreated}
      />,
    )
    expect(screen.getByTestId("create-step-3").getAttribute("aria-current")).toBe("step")
  })

  it("创建失败且抛出非 Error 对象时走 formatOperationError（不输出 [object Object]）", async () => {
    renderDialog(true)
    await flushAsync()
    mocks.createProject.mockRejectedValueOnce({ code: "EACCES", message: "无目录权限" })
    fireEvent.change(nameInput(), { target: { value: "ObjErrBook" } })
    fireEvent.submit(formOf())
    await waitFor(() => {
      const errNode = screen.getByText(/无目录权限/)
      expect(errNode).toBeTruthy()
      expect(errNode.textContent).not.toContain("[object Object]")
    })
  })

  it("零 Key 创建并打开 Antigravity (ACP)：未配模型时可见，点击透传 landingView=antigravityAcp", async () => {
    renderDialog(true)
    await flushAsync()
    const acpBtn = screen.getByTestId("create-project-open-acp")
    expect(acpBtn).toBeTruthy()
    fireEvent.change(nameInput(), { target: { value: "AcpZeroKeyBook" } })
    fireEvent.click(acpBtn)
    await flushAsync()

    expect(mocks.createProject).toHaveBeenCalledWith("AcpZeroKeyBook", "C:/QM-BOOK")
    expect(mocks.onCreated).toHaveBeenCalledWith(
      { id: "proj-1", name: "Novel", path: "C:\\books\\novel" },
      { landingView: "antigravityAcp" },
    )
  })

  it("P1-D [UI-observable]：novelMode 关闭时不渲染预设选择器且建项不触发应用；开启时渲染 4 套预设并按向导题材选中默认推荐", async () => {
    mocks.wikiState.novelMode = false
    const { rerender } = renderDialog(true)
    await flushAsync()
    expect(screen.queryByTestId("create-project-writing-preset-picker")).not.toBeInTheDocument()

    fireEvent.change(nameInput(), { target: { value: "WikiOnlyBook" } })
    fireEvent.submit(formOf())
    await flushAsync()
    expect(mocks.applyOutOfBoxWritingPresetBestEffort).not.toHaveBeenCalled()

    // 开启 novelMode 且向导题材为 mystery → 默认推荐并选中 deathgame-puzzle
    localStorage.setItem(WELCOME_WIZARD_TONE_KEY, "mystery")
    mocks.wikiState.novelMode = true
    rerender(
      <CreateProjectDialog
        open={true}
        onOpenChange={mocks.onOpenChange}
        onCreated={mocks.onCreated}
      />,
    )
    await flushAsync()

    const picker = screen.getByTestId("create-project-writing-preset-picker")
    expect(picker).toBeInTheDocument()
    expect(screen.getByTestId("writing-preset-option-commercial-thrill")).toHaveAttribute("aria-pressed", "false")
    expect(screen.getByTestId("writing-preset-option-deathgame-puzzle")).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByTestId("writing-preset-recommended-deathgame-puzzle")).toBeInTheDocument()
    expect(screen.getByTestId("writing-preset-option-cuttlefish-mystery")).toHaveAttribute("aria-pressed", "false")
    expect(screen.getByTestId("writing-preset-option-literary-wuxia-history")).toHaveAttribute("aria-pressed", "false")
    expect(screen.getByTestId("writing-preset-option-none")).toHaveAttribute("aria-pressed", "false")

    // 桌面冒烟选择器守卫：#name、#path 与唯一 [role="dialog"] button[type="submit"] 持续完好
    expect(document.querySelector("#name")).toBeTruthy()
    expect(document.querySelector("#path")).toBeTruthy()
    const submitButtons = document.querySelectorAll('[role="dialog"] button[type="submit"]')
    expect(submitButtons).toHaveLength(1)
  })

  it("P1-D [UI-observable]：手动切换预设后尊重用户选择、提交按所选 presetId 应用，并在关闭重开后复位推荐默认", async () => {
    localStorage.setItem(WELCOME_WIZARD_TONE_KEY, "scifi")
    mocks.wikiState.novelMode = true
    const { rerender } = renderDialog(true)
    await flushAsync()

    expect(screen.getByTestId("writing-preset-option-cuttlefish-mystery")).toHaveAttribute("aria-pressed", "true")

    // 用户手动切换到文学正剧预设
    fireEvent.click(screen.getByTestId("writing-preset-option-literary-wuxia-history"))
    expect(screen.getByTestId("writing-preset-option-literary-wuxia-history")).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByTestId("writing-preset-option-cuttlefish-mystery")).toHaveAttribute("aria-pressed", "false")

    // 向导题材变动时仍尊重已手动选定的预设
    localStorage.setItem(WELCOME_WIZARD_TONE_KEY, "mystery")
    rerender(
      <CreateProjectDialog
        open={true}
        onOpenChange={mocks.onOpenChange}
        onCreated={mocks.onCreated}
      />,
    )
    expect(screen.getByTestId("writing-preset-option-literary-wuxia-history")).toHaveAttribute("aria-pressed", "true")

    // 提交后精确传递用户选择的 presetId
    fireEvent.change(nameInput(), { target: { value: "HistorySaga" } })
    fireEvent.submit(formOf())
    await flushAsync()
    expect(mocks.applyOutOfBoxWritingPresetBestEffort).toHaveBeenCalledWith(
      "C:/books/novel",
      "literary-wuxia-history",
    )
    expect(mocks.onCreated).toHaveBeenCalledTimes(1)

    // 关闭并重开后复位为当前向导题材对应的推荐预设（mystery → deathgame-puzzle）
    fireEvent.click(screen.getByTestId("writing-preset-option-none"))
    expect(screen.getByTestId("writing-preset-option-none")).toHaveAttribute("aria-pressed", "true")
    rerender(
      <CreateProjectDialog
        open={false}
        onOpenChange={mocks.onOpenChange}
        onCreated={mocks.onCreated}
      />,
    )
    rerender(
      <CreateProjectDialog
        open={true}
        onOpenChange={mocks.onOpenChange}
        onCreated={mocks.onCreated}
      />,
    )
    await flushAsync()
    expect(screen.getByTestId("writing-preset-option-deathgame-puzzle")).toHaveAttribute("aria-pressed", "true")
  })

  it("P1-D：预设应用失败（best-effort 返回 error）与选择跳过（none）及零 Key ACP 建项均不阻断 onCreated", async () => {
    mocks.wikiState.novelMode = true
    mocks.applyOutOfBoxWritingPresetBestEffort.mockResolvedValueOnce({
      applied: false,
      presetId: "commercial-thrill",
      error: "disk write failed",
    })

    renderDialog(true)
    await flushAsync()

    // 1. 普通提交且 best-effort 应用失败 → 仍正常回调 onCreated 与关闭弹窗
    fireEvent.change(nameInput(), { target: { value: "ResilientBook" } })
    fireEvent.submit(formOf())
    await flushAsync()
    expect(mocks.applyOutOfBoxWritingPresetBestEffort).toHaveBeenCalledWith(
      "C:/books/novel",
      "commercial-thrill",
    )
    expect(mocks.onCreated).toHaveBeenCalledTimes(1)
    expect(mocks.onOpenChange).toHaveBeenCalledWith(false)

    // 2. 选择「暂不应用预设」并通过零 Key ACP 按钮建项 → 透传 "none" 与 landingView
    fireEvent.click(screen.getByTestId("writing-preset-option-none"))
    fireEvent.change(nameInput(), { target: { value: "AcpNoPresetBook" } })
    fireEvent.click(screen.getByTestId("create-project-open-acp"))
    await flushAsync()
    expect(mocks.applyOutOfBoxWritingPresetBestEffort).toHaveBeenLastCalledWith(
      "C:/books/novel",
      "none",
    )
    expect(mocks.onCreated).toHaveBeenLastCalledWith(
      { id: "proj-1", name: "Novel", path: "C:\\books\\novel" },
      { landingView: "antigravityAcp" },
    )
    expect(mocks.applyWriterDepthProfileBestEffort).toHaveBeenCalledWith(
      "proj-1",
      "C:/books/novel",
      "balanced_pro",
      expect.any(Object),
    )
  })

  it("DEF-08：长篇深度档位默认选中 6/6 就绪档位，手动切换后随建项持久化", async () => {
    mocks.wikiState.novelMode = true
    renderDialog(true)
    await flushAsync()

    expect(screen.getByTestId("create-project-depth-profile-picker")).toBeInTheDocument()
    expect(screen.getByTestId("depth-profile-option-balanced_pro")).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByTestId("create-project-depth-readiness-badge")).toBeInTheDocument()
    expect(mocks.t).toHaveBeenCalledWith("novel.settings.writerDepthReadiness", {
      active: 6,
      total: 6,
      score: 100,
    })

    fireEvent.click(screen.getByTestId("depth-profile-option-deep_craft"))
    expect(screen.getByTestId("depth-profile-option-deep_craft")).toHaveAttribute("aria-pressed", "true")

    fireEvent.change(nameInput(), { target: { value: "DeepCraftBook" } })
    fireEvent.submit(formOf())
    await flushAsync()

    expect(mocks.applyWriterDepthProfileBestEffort).toHaveBeenLastCalledWith(
      "proj-1",
      "C:/books/novel",
      "deep_craft",
      expect.any(Object),
    )
  })

  it("Wave 3A：新建项目默认输出语言跟随当前 UI 语言（en→English，zh→Chinese）", async () => {
    mocks.language = "en-US"
    try {
      const view = renderDialog(true)
      await flushAsync()
      fireEvent.change(nameInput(), { target: { value: "EnglishBook" } })
      fireEvent.submit(formOf())
      await flushAsync()
      expect(mocks.wikiState.setOutputLanguage).toHaveBeenLastCalledWith("English")
      expect(mocks.saveOutputLanguage).toHaveBeenLastCalledWith("English", "proj-1")
      view.unmount()

      mocks.language = "zh-CN"
      const viewZh = renderDialog(true)
      await flushAsync()
      fireEvent.change(nameInput(), { target: { value: "中文书" } })
      fireEvent.submit(formOf())
      await flushAsync()
      expect(mocks.wikiState.setOutputLanguage).toHaveBeenLastCalledWith("Chinese")
      expect(mocks.saveOutputLanguage).toHaveBeenLastCalledWith("Chinese", "proj-1")
      viewZh.unmount()
    } finally {
      mocks.language = undefined
    }
  })

  it("模板选择器标题不为孤儿 label，通过 aria-labelledby 关联 group", async () => {
    renderDialog(true)
    await flushAsync()
    const heading = document.getElementById("project-template-label")
    expect(heading).toBeTruthy()
    expect(heading?.tagName).toBe("SPAN")
    expect(heading?.textContent).toBe("project.templateLabel")
    const group = screen.getByRole("group", { name: "project.templateLabel" })
    expect(group).toHaveAttribute("aria-labelledby", "project-template-label")
  })

  it("Wave 4B：15 秒极速开写（无 LLM、空项目名）自动建书并直达可编辑的第 1 章", async () => {
    mocks.wikiState.novelMode = true
    mocks.wikiState.llmConfig = undefined
    renderDialog(true)
    await flushAsync()

    // 仍保持单 submit 按钮不变量，Fast-Start 为独立 type="button"
    expect(formOf().querySelectorAll('button[type="submit"]').length).toBe(1)
    const fastStartBtn = screen.getByTestId("create-project-fast-start")
    expect(fastStartBtn).toHaveAttribute("type", "button")

    fireEvent.click(fastStartBtn)
    await flushAsync()

    expect(mocks.createProject).toHaveBeenCalledWith(zhLocale.project.untitledName, "C:/QM-BOOK")
    expect(mocks.createDirectory).toHaveBeenCalledWith("C:/books/novel/wiki/chapters")
    const chWriteCall = (mocks.writeFileAtomic.mock.calls as unknown as Array<[string, string]>).find(
      ([filePath]) => filePath === "C:/books/novel/wiki/chapters/chapter-001.md",
    )
    expect(chWriteCall).toBeDefined()
    expect(chWriteCall?.[1]).toContain("---\n")
    expect(chWriteCall?.[1]).toContain("type: chapter")
    expect(chWriteCall?.[1]).toContain("chapter_number: 1")
    expect(chWriteCall?.[1]).toContain("chapter_status: draft")
    expect(chWriteCall?.[1]).toMatch(/title: (第一章|Chapter 1)/)
    expect(mocks.onCreated).toHaveBeenCalledWith(
      { id: "proj-1", name: "Novel", path: "C:\\books\\novel" },
      { landingView: "wiki" },
    )
    expect(mocks.wikiState.setSelectedFile).toHaveBeenCalledWith(
      "C:/books/novel/wiki/chapters/chapter-001.md",
    )
    expect(mocks.onOpenChange).toHaveBeenCalledWith(false)
  })

  it("Wave 4B：模板已预置 wiki/chapters/chapter-001.md 时，极速开写保留模板正文不覆写", async () => {
    mocks.getTemplate.mockReturnValueOnce({
      id: "novel-demo",
      schema: "# schema",
      purpose: "# purpose",
      extraDirs: ["wiki/chapters"],
      seedFiles: [
        {
          path: "wiki/chapters/chapter-001.md",
          content: "---\ntype: chapter\nchapter_number: 1\nchapter_status: draft\ntitle: 模板开篇\n---\n\n# 第一章 模板开篇\n\n已有正文",
        },
      ],
    } as never)

    renderDialog(true)
    await flushAsync()
    fireEvent.click(screen.getByTestId("create-project-fast-start"))
    await flushAsync()

    const chCalls = (mocks.writeFileAtomic.mock.calls as unknown as Array<[string, string]>).filter(
      ([filePath]) => filePath === "C:/books/novel/wiki/chapters/chapter-001.md",
    )
    expect(chCalls).toHaveLength(1)
    expect(chCalls[0]?.[1]).toContain("# 第一章 模板开篇\n\n已有正文")
    expect(mocks.wikiState.setSelectedFile).toHaveBeenCalledWith(
      "C:/books/novel/wiki/chapters/chapter-001.md",
    )
  })
})
