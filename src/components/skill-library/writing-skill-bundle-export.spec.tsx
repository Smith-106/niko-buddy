// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useWikiStore } from "@/stores/wiki-store"
import { WritingSkillLibraryView } from "./writing-skill-library-view"

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const pickSaveMock = vi.hoisted(() => vi.fn())
const readFileMock = vi.hoisted(() => vi.fn())
const exportSkillBundleMock = vi.hoisted(() => vi.fn())
const listInstalledBundlesMock = vi.hoisted(() => vi.fn())

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    pickSave: pickSaveMock,
    readFile: readFileMock,
  }
})

vi.mock("@/lib/novel/skills", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/skills")>()
  return {
    ...actual,
    exportSkillBundle: exportSkillBundleMock,
    listInstalledBundles: listInstalledBundlesMock,
  }
})

vi.mock("@/components/skills/SkillBundleImportDialog", () => ({
  SkillBundleImportDialog: () => null,
}))

const appDataDirMock = vi.hoisted(() => vi.fn(async () => "C:/AppData/NikoBuddy"))

vi.mock("@tauri-apps/api/path", () => ({
  join: vi.fn(async (...parts: string[]) => parts.join("/")),
  appDataDir: appDataDirMock,
}))

async function flush() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

async function renderView() {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root: Root = createRoot(container)
  await act(async () => {
    root.render(<WritingSkillLibraryView />)
  })
  await flush()
  return { container, root }
}

function cleanup(root: Root, container: HTMLElement) {
  act(() => root.unmount())
  document.body.removeChild(container)
}

async function click(el: HTMLElement | null) {
  if (!el) throw new Error("target element not found")
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }))
  })
  await flush()
}

describe("WritingSkillLibraryView skill bundle export IPC", () => {
  let savedConfigContent = ""

  beforeEach(() => {
    vi.clearAllMocks()
    savedConfigContent = JSON.stringify({
      version: 1,
      selectedSkillId: "skill:bundle-one",
      disabledSkillIds: [],
      categories: [{ id: "cat-a", name: "通用" }],
      skills: [
        {
          id: "skill:bundle-one",
          name: "冷硬对白",
          description: "对白压缩规范",
          content: "每句对白不超过 18 字。",
          kind: ["style"],
          stages: ["drafting"],
          modes: ["strict"],
          priority: 20,
          tags: ["对白"],
          categoryId: "cat-a",
          source: "uploaded",
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })
    readFileMock.mockImplementation(async () => savedConfigContent)
    listInstalledBundlesMock.mockResolvedValue([])
    useWikiStore.getState().setProject({
      id: "p1",
      name: "测试书稿",
      path: "C:/project/",
    })
    useWikiStore.getState().setWritingSkillLibraryDraftDirty(false)
    useWikiStore.getState().setSelectedWritingSkillLibrarySkillId("skill:bundle-one")
  })

  afterEach(() => {
    useWikiStore.getState().setSelectedWritingSkillLibrarySkillId(null)
  })

  it("exports selected skill bundle via skill_bundle_export IPC and handles cancel/error", async () => {
    const { container, root } = await renderView()
    const exportBtn = container.querySelector<HTMLButtonElement>('[data-testid="skill-bundle-export-open"]')
    expect(exportBtn).not.toBeNull()

    // 1. 取消保存对话框不调用后端 IPC
    pickSaveMock.mockResolvedValueOnce(null)
    await click(exportBtn)
    expect(exportSkillBundleMock).not.toHaveBeenCalled()

    // 2. 正常导出成功并反馈文件数量与字节数
    pickSaveMock.mockResolvedValueOnce("D:/out/cold-dialogue.nbskill.zip")
    exportSkillBundleMock.mockResolvedValueOnce({
      bundle_path: "D:/out/cold-dialogue.nbskill.zip",
      id: "skill:bundle-one",
      version: "1.0.0",
      content_hash: "abc",
      manifest_sha256: "def",
      file_count: 3,
      total_bytes: 2048,
    })
    await click(exportBtn)
    expect(exportSkillBundleMock).toHaveBeenCalledWith(
      ["skill:bundle-one"],
      expect.stringContaining("C:/AppData/NikoBuddy"),
      "D:/out/cold-dialogue.nbskill.zip",
    )
    expect(container.textContent).toContain("已导出技能包（3 个文件，2048 B）")

    // 3. 后端报错时安全捕获并展示错误提示
    pickSaveMock.mockResolvedValueOnce("D:/out/fail.nbskill.zip")
    exportSkillBundleMock.mockRejectedValueOnce(new Error("zip permission denied"))
    await click(exportBtn)
    expect(container.textContent).toContain("导出技能包失败：zip permission denied")

    cleanup(root, container)
  })

  it("exports all skills when no skill is selected and reports empty when library is empty", async () => {
    useWikiStore.getState().setSelectedWritingSkillLibrarySkillId(null)
    const { container, root } = await renderView()
    const exportBtn = container.querySelector<HTMLButtonElement>('[data-testid="skill-bundle-export-open"]')

    pickSaveMock.mockResolvedValueOnce("D:/out/all.nbskill.zip")
    exportSkillBundleMock.mockResolvedValueOnce({
      bundle_path: "D:/out/all.nbskill.zip",
      id: "skills",
      version: "1.0.0",
      content_hash: "abc",
      manifest_sha256: "def",
      file_count: 2,
      total_bytes: 512,
    })
    await click(exportBtn)
    expect(exportSkillBundleMock).toHaveBeenCalledWith(
      expect.arrayContaining(["skill:bundle-one"]),
      expect.any(String),
      "D:/out/all.nbskill.zip",
    )
    cleanup(root, container)

    // 无技能时提示暂无可导出技能，且覆盖 bundleDestRoot=null 时回退到项目 .niko-buddy/skills 路径
    appDataDirMock.mockRejectedValueOnce(new Error("no appDataDir"))
    savedConfigContent = JSON.stringify({
      version: 1,
      selectedSkillId: null,
      disabledSkillIds: [],
      categories: [{ id: "cat-a", name: "通用" }],
      skills: [],
    })
    useWikiStore.getState().setSelectedWritingSkillLibrarySkillId(null)
    const emptyView = await renderView()
    const emptyBtn = emptyView.container.querySelector<HTMLButtonElement>('[data-testid="skill-bundle-export-open"]')
    exportSkillBundleMock.mockClear()
    await click(emptyBtn)
    expect(exportSkillBundleMock).not.toHaveBeenCalled()
    cleanup(emptyView.root, emptyView.container)
  })
})
