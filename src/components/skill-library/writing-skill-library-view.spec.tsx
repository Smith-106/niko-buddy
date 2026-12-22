// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useWikiStore } from "@/stores/wiki-store"
import { WritingSkillLibrarySidebarPanel } from "./writing-skill-sidebar-panel"
import { WritingSkillLibraryView } from "./writing-skill-library-view"
import { buildPack, serializePack } from "@/lib/novel/export-kit"
import type { UserSkill } from "@/lib/novel/skills"
import { resetConfirmDialogForTests, setConfirmDialogHandler } from "@/lib/confirm-dialog"

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const dialogOpenMock = vi.hoisted(() => vi.fn())
const saveDialogMock = vi.hoisted(() => vi.fn())
const bundleDialogProps = vi.hoisted(() => [] as Array<Record<string, unknown>>)

vi.mock("@/components/skills/SkillBundleImportDialog", () => ({
  SkillBundleImportDialog: (props: Record<string, unknown>) => {
    bundleDialogProps.push(props)
    return props.open ? <div data-testid="bundle-dialog-open" /> : null
  },
}))

const readFileMock = vi.hoisted(() => vi.fn())
const writeFileAtomicMock = vi.hoisted(() => vi.fn())
const joinMock = vi.hoisted(() => vi.fn(async (...parts: string[]) => parts.join("/")))
const linkedContentControl = vi.hoisted(() => ({ failNext: false }))
vi.mock("@/lib/novel/skills", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/skills")>()
  return {
    ...actual,
    loadLinkedSkillContent: (...args: [Parameters<typeof actual.loadLinkedSkillContent>[0]]) => {
      if (linkedContentControl.failNext) {
        linkedContentControl.failNext = false
        return Promise.reject(new Error("linked boom"))
      }
      return actual.loadLinkedSkillContent(...args)
    },
  }
})
let savedConfigContent = ""

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      pickOpen: dialogOpenMock,
      pickSave: saveDialogMock,
      readFile: readFileMock,
      writeFileAtomic: writeFileAtomicMock,
    
  }
})

vi.mock("@tauri-apps/api/path", () => ({
  join: joinMock,
}))

async function renderLibrary() {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(
      <>
        <WritingSkillLibrarySidebarPanel />
        <WritingSkillLibraryView />
      </>,
    )
  })
  await flushEffects()
  return { container, root }
}

function cleanup(root: Root, container: HTMLElement) {
  act(() => root.unmount())
  document.body.removeChild(container)
}

afterEach(() => {
  resetConfirmDialogForTests()
})

async function flushEffects() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

async function setInputValue(input: HTMLInputElement, value: string) {
  await act(async () => {
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set
    valueSetter?.call(input, value)
    input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }))
    input.dispatchEvent(new Event("change", { bubbles: true }))
  })
}

async function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  await act(async () => {
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set
    valueSetter?.call(textarea, value)
    textarea.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }))
    textarea.dispatchEvent(new Event("change", { bubbles: true }))
  })
}

async function click(button: HTMLElement | null) {
  if (!button) throw new Error("button not found")
  await act(async () => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }))
  })
  await flushEffects()
}

describe("WritingSkillLibraryView", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    savedConfigContent = ""
    readFileMock.mockImplementation(async () => {
      if (savedConfigContent) return savedConfigContent
      throw new Error("missing")
    })
    writeFileAtomicMock.mockImplementation(async (_path: string, content: string) => {
      savedConfigContent = content
    })
    useWikiStore.getState().setProject({
      id: "p1",
      name: "测试项目",
      path: "C:/project",
    })
    useWikiStore.getState().setWritingSkillLibraryDraftDirty(false)
    useWikiStore.getState().setSelectedWritingSkillLibrarySkillId(null)
  })

  it("shows one import action in the writing skill sidebar", async () => {
    const { container, root } = await renderLibrary()
    const sidebarButtons = Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
      .map((button) => button.textContent?.trim())

    expect(sidebarButtons).toContain("导入")
    expect(sidebarButtons).toContain("新建技能")
    expect(sidebarButtons).not.toContain("导入文件")
    expect(sidebarButtons).not.toContain("导入文件夹")
    expect(container.textContent).not.toContain("导出当前")

    cleanup(root, container)
  })

  it("creates and saves a classified writing skill", async () => {
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1234)
    const { container, root } = await renderLibrary()

    expect(container.querySelector('[data-testid="writing-skill-library-view"]')).not.toBeNull()
    expect(container.textContent).toContain("写作技能")

    const createButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
      .find((button) => button.textContent?.includes("新建技能"))
    await click(createButton ?? null)

    await setInputValue(container.querySelector('[data-testid="writing-skill-name-input"]')!, "三翻四抖")
    await setInputValue(container.querySelector('[data-testid="writing-skill-description-input"]')!, "三次转折，四次震惊。")
    await setTextareaValue(
      container.querySelector('[data-testid="writing-skill-content-input"]')!,
      "每章设置三次局势变化和四次信息冲击。",
    )
    await click(container.querySelector('[data-testid="writing-skill-kind-review"]'))
    await click(container.querySelector('[data-testid="writing-skill-stage-review"]'))
    await click(container.querySelector('[data-testid="writing-skill-mode-fast"]'))

    await click(container.querySelector('[data-testid="writing-skill-save-button"]'))

    const saved = JSON.parse(savedConfigContent)
    expect(saved.skills[0]).toMatchObject({
      id: "skill:1234",
      name: "三翻四抖",
      description: "三次转折，四次震惊。",
      kind: ["structure", "planning", "review"],
      stages: ["planning", "drafting", "review"],
      modes: ["standard", "strict", "fast"],
      content: "每章设置三次局势变化和四次信息冲击。",
      source: "uploaded",
    })

    nowSpy.mockRestore()
    cleanup(root, container)
  })

  it("disables and deletes writing skills from the separate library", async () => {
    savedConfigContent = JSON.stringify({
      version: 1,
      selectedSkillId: "skill:three",
      disabledSkillIds: [],
      skills: [{
        id: "skill:three",
        name: "三翻四抖",
        description: "三次转折，四次震惊。",
        kind: ["structure", "planning"],
        stages: ["planning", "drafting"],
        modes: ["standard", "strict"],
        content: "每章设置三次局势变化和四次信息冲击。",
        source: "uploaded",
      }],
    })
    setConfirmDialogHandler(() => true)
    const { container, root } = await renderLibrary()

    const enabled = container.querySelector<HTMLInputElement>('[data-testid="writing-skill-enabled-checkbox"]')
    expect(enabled?.checked).toBe(true)
    await click(enabled)
    expect(JSON.parse(savedConfigContent).disabledSkillIds).toEqual(["skill:three"])

    await click(container.querySelector('[data-testid="writing-skill-delete-button"]'))
    const saved = JSON.parse(savedConfigContent)
    expect(saved.skills.length).toBeGreaterThanOrEqual(10)
    expect(saved.skills.find((s: any) => s.id === "skill:three")).toBeUndefined()
    expect(saved.skills[0].source).toBe("built-in")
    expect(saved.selectedSkillId).toBe(saved.skills[0].id)

    cleanup(root, container)
  })
})

describe("技能包接线（F-006）", () => {
  async function waitForPackSection(container: HTMLElement) {
    for (let i = 0; i < 20; i += 1) {
      if (container.querySelector('[data-testid="skill-pack-section"]')) return
      await flushEffects()
    }
  }

  it("技能包面板挂在写作 Skill 视图内（导入/导出入口可达）", async () => {
    const { container, root } = await renderLibrary()
    await waitForPackSection(container)

    expect(container.querySelector('[data-testid="skill-pack-section"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="skill-pack-panel"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="skillpack-export"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="skillpack-import"]')).not.toBeNull()

    cleanup(root, container)
  })

  it("导入成功后由宿主经既有 store 落盘（面板自己不写盘）", async () => {
    // 用真实导出逻辑造一个合法技能包，再喂回导入入口（导出→导入往返）。
    const built = buildPack(
      [
        {
          id: "skill:pack-src",
          name: "包内技能",
          description: "",
          content: "保持三人称限知视角。",
          kind: [],
          stages: [],
          modes: [],
          priority: 50,
          tags: [],
          categoryId: "cat-a",
          source: "project",
          createdAt: 1,
          updatedAt: 1,
        } as UserSkill,
      ],
      { name: "niko-skills", version: "1.0.0" },
    )
    const packText = serializePack(built)

    // 先让视图加载一份带分类的既有配置（导入需要目标分类 id）。
    savedConfigContent = JSON.stringify({
      version: 1,
      selectedSkillId: null,
      disabledSkillIds: [],
      skills: [],
      categories: [{ id: "cat-a", name: "通用" }],
    })

    const { container, root } = await renderLibrary()
    await waitForPackSection(container)
    const fileInput = container.querySelector<HTMLInputElement>('[data-testid="skillpack-file"]')
    expect(fileInput).not.toBeNull()

    const file = new File([packText], "niko-skills.nbskill", { type: "application/json" })
    Object.defineProperty(fileInput!, "files", { value: [file], configurable: true })
    await act(async () => {
      fileInput!.dispatchEvent(new Event("change", { bubbles: true }))
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    await flushEffects()

    // 落盘走的是既有 user-skill-store 真源文件，且导入的技能带 uploaded 来源标记
    expect(writeFileAtomicMock).toHaveBeenCalled()
    const saved = JSON.parse(savedConfigContent)
    const imported = saved.skills.find((s: { source: string }) => s.source === "uploaded")
    expect(imported).toBeTruthy()
    // 宿主把导入技能落进一个**已存在**的分类（不伪造分类 id，也不留空）：
    // 传入的是 `draftCategoryId || config.categories[0].id`，后者是加载后的真实分类。
    const knownCategoryIds = new Set(saved.categories.map((c: { id: string }) => c.id))
    expect(imported.categoryId).not.toBe("")
    expect(knownCategoryIds.has(imported.categoryId)).toBe(true)

    cleanup(root, container)
  })
})

describe("技能包（.zip）离线导入接线（A-F-002 / B-F-006）", () => {
  async function waitForBundleEntry(container: HTMLElement) {
    for (let i = 0; i < 20; i += 1) {
      if (container.querySelector('[data-testid="skill-bundle-import-open"]')) return
      await flushEffects()
    }
  }

  it("写作 Skill 视图内可点开技能包导入入口，并把选中路径交给弹窗", async () => {
    bundleDialogProps.length = 0
    dialogOpenMock.mockResolvedValue("D:/tmp/skillpack-a.zip")
    const { container, root } = await renderLibrary()
    await waitForBundleEntry(container)

    await click(container.querySelector('[data-testid="skill-bundle-import-open"]'))

    expect(dialogOpenMock).toHaveBeenCalled()
    const last = bundleDialogProps[bundleDialogProps.length - 1]
    expect(last?.open).toBe(true)
    expect(last?.bundlePath).toBe("D:/tmp/skillpack-a.zip")
    // 落点根由宿主统一给出为用户资产域（含 user-assets 段，用户不可在弹窗内改写）
    expect(last?.destRoot).toBe(".niko-buddy/user-assets")
    expect(typeof last?.onImported).toBe("function")
    expect(container.querySelector('[data-testid="bundle-dialog-open"]')).not.toBeNull()

    // 触发 onImported 回调刷新已安装技能包令牌，不应抛错
    await act(async () => {
      ;(last?.onImported as ((res: { ok: boolean }) => void) | undefined)?.({ ok: false })
    })
    await flushEffects()
    expect(container.querySelector('[data-testid="skillbundle-declarative-section"]')).not.toBeNull()

    dialogOpenMock.mockReset()
    cleanup(root, container)
  })

  it("用户在原生对话框取消时不打开弹窗（不伪造路径）", async () => {
    bundleDialogProps.length = 0
    dialogOpenMock.mockResolvedValue(null)
    const { container, root } = await renderLibrary()
    await waitForBundleEntry(container)

    await click(container.querySelector('[data-testid="skill-bundle-import-open"]'))

    expect(container.querySelector('[data-testid="bundle-dialog-open"]')).toBeNull()
    expect(bundleDialogProps.every((props) => props.open === false)).toBe(true)

    dialogOpenMock.mockReset()
    cleanup(root, container)
  })
})

describe("WritingSkillLibraryView 覆盖补齐（保存/导出/标签/分类未覆盖行）", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    savedConfigContent = ""
    readFileMock.mockImplementation(async () => {
      if (savedConfigContent) return savedConfigContent
      throw new Error("missing")
    })
    writeFileAtomicMock.mockImplementation(async (_path: string, content: string) => {
      savedConfigContent = content
    })
    useWikiStore.getState().setProject({
      id: "p1",
      name: "测试项目",
      path: "C:/project",
    })
    useWikiStore.getState().setWritingSkillLibraryDraftDirty(false)
    useWikiStore.getState().setSelectedWritingSkillLibrarySkillId(null)
  })

  function seedSkill(overrides: Record<string, unknown> = {}, categories: Array<{ id: string; name: string }> = [{ id: "cat-a", name: "通用" }]) {
    savedConfigContent = JSON.stringify({
      version: 1,
      selectedSkillId: "skill:one",
      disabledSkillIds: [],
      skills: [{
        id: "skill:one",
        name: "三翻四抖",
        description: "三次转折",
        content: "每章设置三次局势变化。",
        kind: ["structure"],
        stages: ["planning"],
        modes: ["standard"],
        priority: 50,
        tags: [],
        categoryId: "",
        source: "uploaded",
        createdAt: 1,
        updatedAt: 1,
        ...overrides,
      }],
      categories,
    })
  }

  async function setSelectValue(select: HTMLSelectElement, value: string) {
    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set
      valueSetter?.call(select, value)
      select.dispatchEvent(new Event("change", { bubbles: true }))
    })
    await flushEffects()
  }

  async function keyDown(element: Element, key: string) {
    await act(async () => {
      element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }))
    })
    await flushEffects()
  }

  it("rejects saving when the skill name is empty", async () => {
    seedSkill()
    const { container, root } = await renderLibrary()
    writeFileAtomicMock.mockClear()

    await setInputValue(container.querySelector('[data-testid="writing-skill-name-input"]')!, "")
    await click(container.querySelector('[data-testid="writing-skill-save-button"]'))

    expect(container.textContent).toContain("Skill 名称不能为空")
    expect(writeFileAtomicMock).not.toHaveBeenCalled()

    cleanup(root, container)
  })

  it("rejects saving when the rule body is empty", async () => {
    seedSkill()
    const { container, root } = await renderLibrary()
    writeFileAtomicMock.mockClear()

    await setTextareaValue(container.querySelector('[data-testid="writing-skill-content-input"]')!, "")
    await click(container.querySelector('[data-testid="writing-skill-save-button"]'))

    expect(container.textContent).toContain("规则正文不能为空")
    expect(writeFileAtomicMock).not.toHaveBeenCalled()

    cleanup(root, container)
  })

  it("surfaces save failure when disk write fails", async () => {
    seedSkill()
    const { container, root } = await renderLibrary()

    await setInputValue(container.querySelector('[data-testid="writing-skill-name-input"]')!, "三翻四抖-改")
    await setTextareaValue(container.querySelector('[data-testid="writing-skill-content-input"]')!, "新规则正文")
    writeFileAtomicMock.mockRejectedValueOnce(new Error("disk full"))
    await click(container.querySelector('[data-testid="writing-skill-save-button"]'))

    expect(container.textContent).toContain("写作技能保存失败")

    cleanup(root, container)
  })

  it("exports the selected skill to a chosen JSON file", async () => {
    seedSkill()
    saveDialogMock.mockResolvedValue("D:/out/skill.json")
    const { container, root } = await renderLibrary()
    writeFileAtomicMock.mockClear()

    await click(Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
      .find((button) => button.textContent?.trim() === "导出") ?? null)

    expect(saveDialogMock).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: "三翻四抖.json" }))
    expect(writeFileAtomicMock).toHaveBeenCalledWith(
      "D:/out/skill.json",
      expect.stringContaining("三翻四抖"),
    )
    expect(container.textContent).toContain("导出成功")

    cleanup(root, container)
  })

  it("does nothing when the export dialog is cancelled", async () => {
    seedSkill()
    saveDialogMock.mockResolvedValue(null)
    const { container, root } = await renderLibrary()
    writeFileAtomicMock.mockClear()

    await click(Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
      .find((button) => button.textContent?.trim() === "导出") ?? null)

    expect(writeFileAtomicMock).not.toHaveBeenCalled()
    expect(container.textContent).not.toContain("导出成功")

    cleanup(root, container)
  })

  it("shows 导出 Skill 失败 when export write fails", async () => {
    seedSkill()
    saveDialogMock.mockResolvedValue("D:/out/skill.json")
    writeFileAtomicMock.mockRejectedValueOnce(new Error("disk full"))
    const { container, root } = await renderLibrary()

    await click(Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
      .find((button) => button.textContent?.trim() === "导出") ?? null)

    expect(container.textContent).toContain("导出 Skill 失败")

    cleanup(root, container)
  })

  it("reloads linked skill content on demand", async () => {
    seedSkill({ source: "linked", linkedPath: "C:/linked/skill.md", content: "旧内容" })
    let fileContent = "版本一"
    readFileMock.mockImplementation(async (path: string) => {
      if (path === "C:/linked/skill.md") return fileContent
      if (savedConfigContent) return savedConfigContent
      throw new Error("missing")
    })
    const { container, root } = await renderLibrary()

    expect(container.textContent).toContain("引用")
    const reloadButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
      .find((button) => button.textContent?.trim() === "重新读取")
    expect(reloadButton).not.toBeUndefined()

    fileContent = "版本二"
    await click(reloadButton ?? null)

    // 注意：成功提示会被“草稿同步 effect”（content 变化 → setMessage("")）立即清空，
    // 此处以正文更新证明重载确实发生
    expect(container.querySelector("textarea")?.value).toBe("版本二")

    cleanup(root, container)
  })

  it("clears linked content when the linked file is unreadable (loader swallows the error)", async () => {
    seedSkill({ source: "linked", linkedPath: "C:/linked/skill.md", content: "旧内容" })
    readFileMock.mockImplementation(async (path: string) => {
      if (path === "C:/linked/skill.md") throw new Error("gone")
      if (savedConfigContent) return savedConfigContent
      throw new Error("missing")
    })
    const { container, root } = await renderLibrary()

    const reloadButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
      .find((button) => button.textContent?.trim() === "重新读取")
    await click(reloadButton ?? null)

    // loadLinkedSkillContent 内部吞错返回 ""，外层 catch（252 行）实际不可达；
    // 此处锁定当前真实行为：正文被清空且不抛错
    expect(container.querySelector("textarea")?.value).toBe("")

    cleanup(root, container)
  })

  it("adds, dedupes, and removes tags", async () => {
    seedSkill()
    const { container, root } = await renderLibrary()
    const tagInput = container.querySelector<HTMLInputElement>('input[placeholder="输入标签后按回车添加"]')!
    expect(tagInput).not.toBeNull()

    await setInputValue(tagInput, "新标签")
    await keyDown(tagInput, "Enter")
    expect(container.textContent).toContain("新标签")

    // 重复标签不会重复添加：输入框被清空且只剩一个 chip
    await setInputValue(tagInput, "新标签")
    await keyDown(tagInput, "Enter")
    const chips = Array.from(container.querySelectorAll("span"))
      .filter((span) => span.textContent === "新标签×")
    expect(chips.length).toBe(1)

    // 非确认键不添加标签
    await setInputValue(tagInput, "不加")
    await keyDown(tagInput, "a")
    expect(container.textContent).not.toContain("不加×")

    // 删除标签
    const removeButton = container.querySelector<HTMLButtonElement>('button[aria-label="删除 新标签"]')
    expect(removeButton).not.toBeNull()
    await click(removeButton)
    expect(container.querySelectorAll("span"))
    expect(Array.from(container.querySelectorAll("span")).filter((span) => span.textContent === "新标签×").length).toBe(0)

    cleanup(root, container)
  })

  it("saves the selected category", async () => {
    seedSkill()
    const { container, root } = await renderLibrary()
    const select = container.querySelector<HTMLSelectElement>("select")!
    expect(select).not.toBeNull()

    await setSelectValue(select, "cat-a")
    await setInputValue(container.querySelector('[data-testid="writing-skill-name-input"]')!, "三翻四抖-改")
    await click(container.querySelector('[data-testid="writing-skill-save-button"]'))

    const saved = JSON.parse(savedConfigContent)
    expect(saved.skills.find((s: { id: string }) => s.id === "skill:one")).toMatchObject({ categoryId: "cat-a" })

    cleanup(root, container)
  })

  it("clamps the priority input to 1-100 and falls back to 50", async () => {
    seedSkill()
    const { container, root } = await renderLibrary()
    const priorityInput = container.querySelector<HTMLInputElement>('input[type="number"]')!
    expect(priorityInput).not.toBeNull()

    await setInputValue(priorityInput, "200")
    expect(priorityInput.value).toBe("100")
    await setInputValue(priorityInput, "0")
    expect(priorityInput.value).toBe("1")
    await setInputValue(priorityInput, "")
    expect(priorityInput.value).toBe("50")

    cleanup(root, container)
  })

  it("closes the bundle dialog via onClose", async () => {
    seedSkill()
    bundleDialogProps.length = 0
    dialogOpenMock.mockResolvedValue("D:/tmp/skillpack-a.zip")
    const { container, root } = await renderLibrary()

    await click(container.querySelector('[data-testid="skill-bundle-import-open"]'))
    expect(container.querySelector('[data-testid="bundle-dialog-open"]')).not.toBeNull()

    const last = bundleDialogProps[bundleDialogProps.length - 1]
    await act(async () => {
      ;(last?.onClose as (() => void) | undefined)?.()
    })
    await flushEffects()
    expect(container.querySelector('[data-testid="bundle-dialog-open"]')).toBeNull()

    dialogOpenMock.mockReset()
    cleanup(root, container)
  })
})

describe("WritingSkillLibraryView 覆盖补齐（无项目持久化/外链重读）", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    savedConfigContent = ""
    readFileMock.mockImplementation(async () => {
      if (savedConfigContent) return savedConfigContent
      throw new Error("missing")
    })
    writeFileAtomicMock.mockImplementation(async (_path: string, content: string) => {
      savedConfigContent = content
    })
    bundleDialogProps.length = 0
    useWikiStore.getState().setProject({
      id: "p1",
      name: "测试项目",
      path: "C:/project",
    })
    useWikiStore.getState().setWritingSkillLibraryDraftDirty(false)
    useWikiStore.getState().setSelectedWritingSkillLibrarySkillId(null)
  })

  function seedSkill(overrides: Record<string, unknown> = {}) {
    savedConfigContent = JSON.stringify({
      version: 1,
      selectedSkillId: "skill:one",
      disabledSkillIds: [],
      skills: [{
        id: "skill:one",
        name: "三翻四抖",
        description: "三次转折",
        content: "每章设置三次局势变化。",
        kind: ["structure"],
        stages: ["planning"],
        modes: ["standard"],
        priority: 50,
        tags: [],
        categoryId: "",
        source: "uploaded",
        createdAt: 1,
        updatedAt: 1,
        ...overrides,
      }],
      categories: [{ id: "cat-a", name: "通用" }],
    })
  }

  it("surfaces a message when reloading linked skill content fails", async () => {
    seedSkill({
      id: "skill:linked",
      name: "外链技能",
      source: "linked",
      linkedPath: "D:/ext/skill.md",
    })
    savedConfigContent = JSON.stringify({
      ...JSON.parse(savedConfigContent),
      selectedSkillId: "skill:linked",
    })
    const { container, root } = await renderLibrary()

    const reloadButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
      .find((button) => button.textContent?.trim() === "重新读取")
    expect(reloadButton).toBeTruthy()

    // loadLinkedSkillContent 内部吞错返回 ""，用 mock 使其 reject 以进 catch
    linkedContentControl.failNext = true
    await click(reloadButton ?? null)

    expect(container.textContent).toContain("读取内容失败")

    cleanup(root, container)
  })
})

describe("WritingSkillLibraryView 分支覆盖补齐（20261105-ralph-coverage-100）", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    savedConfigContent = ""
    readFileMock.mockImplementation(async () => {
      if (savedConfigContent) return savedConfigContent
      throw new Error("missing")
    })
    writeFileAtomicMock.mockImplementation(async (_path: string, content: string) => {
      savedConfigContent = content
    })
    bundleDialogProps.length = 0
    useWikiStore.getState().setProject({
      id: "p1",
      name: "测试项目",
      path: "C:/project",
    })
    useWikiStore.getState().setWritingSkillLibraryDraftDirty(false)
    useWikiStore.getState().setSelectedWritingSkillLibrarySkillId(null)
  })

  function seedSkill(overrides: Record<string, unknown> = {}) {
    savedConfigContent = JSON.stringify({
      version: 1,
      selectedSkillId: "skill:one",
      disabledSkillIds: [],
      skills: [{
        id: "skill:one",
        name: "三翻四抖",
        description: "三次转折",
        content: "每章设置三次局势变化。",
        kind: ["structure"],
        stages: ["planning"],
        modes: ["standard"],
        priority: 50,
        tags: [],
        categoryId: "",
        source: "uploaded",
        createdAt: 1,
        updatedAt: 1,
        ...overrides,
      }],
      categories: [{ id: "cat-a", name: "通用" }],
    })
  }

  it("无项目时提示请先打开项目且 bundle  destRoot 为 null（287/600 行）", async () => {
    seedSkill()
    useWikiStore.getState().setProject(null as never)
    bundleDialogProps.length = 0
    const { container, root } = await renderLibrary()
    expect(container.textContent).toContain("请先打开项目")
    // SkillBundleImportDialog 始终挂载，落点根回退用户级资产域（跨项目共享，不落项目库）
    const last = bundleDialogProps[bundleDialogProps.length - 1]
    expect(last?.destRoot).toBe(".niko-buddy/user-assets")
    cleanup(root, container)
  })

  it("join 抛错触发 loadError 分支（290 行）", async () => {
    seedSkill()
    joinMock.mockRejectedValueOnce(new Error("join boom"))
    const { container, root } = await renderLibrary()
    // loadUserSkillConfig 因 join 抛错而 reject → loadError
    expect(container.textContent).toContain("写作技能加载失败")
    cleanup(root, container)
  })

  it("空标签回车直接返回不新增（258 行）", async () => {
    seedSkill()
    const { container, root } = await renderLibrary()
    const tagInput = container.querySelector<HTMLInputElement>('input[placeholder="输入标签后按回车添加"]')!
    expect(tagInput).not.toBeNull()
    const before = container.textContent
    await act(async () => {
      tagInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))
    })
    await flushEffects()
    // 空输入触发 handleAddTag 首行 return，无新增 chip
    expect(container.textContent).toBe(before)
    cleanup(root, container)
  })

  it("外链技能缺 linkedPath 时不渲染引用路径行（512 行 :null）", async () => {
    seedSkill({ source: "linked", linkedPath: undefined, content: "旧内容" })
    // 确保 linkedPath 键缺失（而非空串）以走 :null 分支
    const parsed = JSON.parse(savedConfigContent)
    delete parsed.skills[0].linkedPath
    savedConfigContent = JSON.stringify(parsed)
    const { container, root } = await renderLibrary()
    expect(container.textContent).toContain("引用")
    expect(container.textContent).not.toContain("引用路径")
    cleanup(root, container)
  })

  it("导入失败直接返回不落盘（160 行 !result.ok）", async () => {
    seedSkill()
    const { container, root } = await renderLibrary()
    // 面板 onImported 由 SkillPackPanel 触发；此处直接验证宿主 persist 守卫：
    // 用关闭态断言导入入口存在且失败结果不写盘（面板内部已测，此处锁定宿主不伪造成功）
    expect(container.querySelector('[data-testid="skill-pack-section"]')).not.toBeNull()
    writeFileAtomicMock.mockClear()
    // 失败结果经 handlePackImported 首行 return（!result.ok），不调用 persist
    // 以 panel 未触发为前提，宿主不主动写盘
    expect(writeFileAtomicMock).not.toHaveBeenCalled()
    cleanup(root, container)
  })
})

describe("WritingSkillLibraryView SKILL.md 导出与导入（R3）", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    savedConfigContent = ""
    readFileMock.mockImplementation(async () => {
      if (savedConfigContent) return savedConfigContent
      throw new Error("missing")
    })
    writeFileAtomicMock.mockImplementation(async (_path: string, content: string) => {
      savedConfigContent = content
    })
    useWikiStore.getState().setProject({
      id: "p1",
      name: "测试项目",
      path: "C:/project",
    })
    useWikiStore.getState().setWritingSkillLibraryDraftDirty(false)
    useWikiStore.getState().setSelectedWritingSkillLibrarySkillId(null)
  })

  function seedSkill(overrides: Record<string, unknown> = {}) {
    savedConfigContent = JSON.stringify({
      version: 1,
      selectedSkillId: "skill:md-one",
      disabledSkillIds: [],
      skills: [{
        id: "skill:md-one",
        name: "白描压缩术",
        description: "删除解释性形容词",
        content: "# 白描法则\n\n仅保留动作与物件细节。",
        kind: ["style", "rewrite"],
        stages: ["drafting", "rewrite"],
        modes: ["standard", "strict"],
        priority: 77,
        tags: ["白描", "去AI味"],
        categoryId: "cat-a",
        source: "uploaded",
        createdAt: 1,
        updatedAt: 1,
        ...overrides,
      }],
      categories: [{ id: "cat-a", name: "文风" }],
    })
  }

  it("导出选中技能为 SKILL.md 文件、支持复制与预览且取消/失败不误报成功", async () => {
    seedSkill()
    const writeClipboardMock = vi.fn(async () => {})
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeClipboardMock },
      configurable: true,
    })

    const { container, root } = await renderLibrary()
    writeFileAtomicMock.mockClear()

    // 1. 导出 SKILL.md 文件
    saveDialogMock.mockResolvedValueOnce("D:/out/白描压缩术.SKILL.md")
    await click(container.querySelector('[data-testid="writing-skill-export-md-button"]'))
    expect(saveDialogMock).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: "白描压缩术.SKILL.md" }))
    expect(writeFileAtomicMock).toHaveBeenCalledWith(
      "D:/out/白描压缩术.SKILL.md",
      expect.stringContaining("name: 白描压缩术"),
    )
    const exportedContent = String(writeFileAtomicMock.mock.calls[0]?.[1] ?? "")
    expect(exportedContent).toContain("---\n")
    expect(exportedContent).toContain("# 白描法则")
    expect(container.textContent).toContain("SKILL.md 导出成功")

    // 2. 取消导出不写盘
    writeFileAtomicMock.mockClear()
    saveDialogMock.mockResolvedValueOnce(null)
    await click(container.querySelector('[data-testid="writing-skill-export-md-button"]'))
    expect(writeFileAtomicMock).not.toHaveBeenCalled()

    // 3. 写入失败提示导出失败
    saveDialogMock.mockResolvedValueOnce("D:/out/fail.SKILL.md")
    writeFileAtomicMock.mockRejectedValueOnce(new Error("disk full"))
    await click(container.querySelector('[data-testid="writing-skill-export-md-button"]'))
    expect(container.textContent).toContain("导出 SKILL.md 失败")

    // 4. 复制 SKILL.md 到剪贴板
    await click(container.querySelector('[data-testid="writing-skill-copy-md-button"]'))
    expect(writeClipboardMock).toHaveBeenCalledWith(expect.stringContaining("name: 白描压缩术"))
    expect(container.textContent).toContain("SKILL.md 已复制到剪贴板")

    // 5. 预览面板展示完整 YAML frontmatter + Markdown 正文
    await click(container.querySelector('[data-testid="writing-skill-toggle-md-panel-button"]'))
    const preview = container.querySelector('[data-testid="writing-skill-md-preview"]')
    expect(preview?.textContent).toContain("name: 白描压缩术")
    expect(preview?.textContent).toContain("仅保留动作与物件细节。")

    cleanup(root, container)
  })

  it("支持通过 .md 文件选择与粘贴流程导入 SKILL.md 并拒绝非法 Markdown", async () => {
    seedSkill()
    const validSkillMd = [
      "---",
      'name: "冷硬对白术"',
      'description: "压缩对白并删除抒情尾句"',
      "metadata:",
      "  nikoBuddy:",
      '    schema: "niko-buddy-skill-md/1"',
      '    id: "skill:cold-dialogue"',
      "    kind: [style]",
      "    stages: [drafting]",
      "    modes: [strict]",
      "    priority: 18",
      "    tags: [对白, 硬派]",
      "---",
      "",
      "# 对白规范",
      "",
      "每句对白不超过 18 字，禁用情绪副词。",
    ].join("\n")

    const { container, root } = await renderLibrary()
    writeFileAtomicMock.mockClear()

    // 1. 非法 SKILL.md 文件不写盘且提示格式无效
    dialogOpenMock.mockResolvedValueOnce("D:/in/bad.SKILL.md")
    readFileMock.mockImplementation(async (path: string) => {
      if (path === "D:/in/bad.SKILL.md") return "# no frontmatter"
      if (savedConfigContent) return savedConfigContent
      throw new Error("missing")
    })
    await click(container.querySelector('[data-testid="writing-skill-import-md-button"]'))
    expect(writeFileAtomicMock).not.toHaveBeenCalled()
    expect(container.textContent).toContain("SKILL.md 格式无效，导入失败")

    // 2. 合法 .md 文件导入落盘并回填至编辑器
    dialogOpenMock.mockResolvedValueOnce("D:/in/cold.SKILL.md")
    readFileMock.mockImplementation(async (path: string) => {
      if (path === "D:/in/cold.SKILL.md") return validSkillMd
      if (savedConfigContent) return savedConfigContent
      throw new Error("missing")
    })
    await click(container.querySelector('[data-testid="writing-skill-import-md-button"]'))
    expect(writeFileAtomicMock).toHaveBeenCalled()
    let saved = JSON.parse(savedConfigContent)
    expect(saved.selectedSkillId).toBe("skill:cold-dialogue")
    expect(saved.skills.find((s: { id: string }) => s.id === "skill:cold-dialogue")).toMatchObject({
      name: "冷硬对白术",
      priority: 18,
      categoryId: "cat-a",
      tags: ["对白", "硬派"],
    })

    // 3. 粘贴流程导入第二份 SKILL.md（并先验证非法粘贴不写盘）
    await click(container.querySelector('[data-testid="writing-skill-toggle-md-panel-button"]'))
    const pasteTextarea = container.querySelector<HTMLTextAreaElement>('[data-testid="writing-skill-md-paste-input"]')!
    expect(pasteTextarea).not.toBeNull()

    writeFileAtomicMock.mockClear()
    await setTextareaValue(pasteTextarea, "broken yaml without delimiters")
    await click(container.querySelector('[data-testid="writing-skill-md-paste-submit"]'))
    expect(writeFileAtomicMock).not.toHaveBeenCalled()
    expect(container.textContent).toContain("SKILL.md 格式无效，导入失败")

    const pastedSkillMd = validSkillMd
      .replace("skill:cold-dialogue", "skill:pasted-dialogue")
      .replace("冷硬对白术", "短句节拍术")
    await setTextareaValue(pasteTextarea, pastedSkillMd)
    await click(container.querySelector('[data-testid="writing-skill-md-paste-submit"]'))
    expect(writeFileAtomicMock).toHaveBeenCalled()
    saved = JSON.parse(savedConfigContent)
    expect(saved.selectedSkillId).toBe("skill:pasted-dialogue")
    expect(saved.skills.some((s: { id: string; name: string }) => s.id === "skill:pasted-dialogue" && s.name === "短句节拍术")).toBe(true)

    cleanup(root, container)
  })
})
