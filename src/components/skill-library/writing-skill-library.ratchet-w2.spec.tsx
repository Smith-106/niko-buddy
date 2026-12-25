// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as jestDomMatchers from "@testing-library/jest-dom/matchers"
import { cleanup } from "@testing-library/react"
import { act, fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"
import type { SkillBundleImportResult, UserSkill, UserSkillConfig } from "@/lib/novel/skills"

expect.extend(jestDomMatchers)

const mocks = vi.hoisted(() => ({
  appDataDir: vi.fn<() => Promise<string>>(),
  join: vi.fn(async (...parts: string[]) => parts.join("/")),
  listDirectory: vi.fn(),
  pickOpen: vi.fn(),
  pickSave: vi.fn(),
  readFile: vi.fn(),
  writeFileAtomic: vi.fn(),
  exportSkillBundle: vi.fn(),
  listInstalledBundles: vi.fn(async (..._args: unknown[]) => []),
  loadUserAssetRefs: vi.fn(async (..._args: unknown[]) => ({ version: 1, assets: [] })),
  saveUserAssetRefs: vi.fn(async (..._args: unknown[]) => {}),
  loadUserSkillConfig: vi.fn(),
  loadAllLinkedSkillsContent: vi.fn(async (cfg: UserSkillConfig) => cfg),
  saveUserSkillConfig: vi.fn(async (..._args: unknown[]) => {}),
  loadLinkedSkillContent: vi.fn(async (..._args: unknown[]) => "外链正文内容"),
  confirmDiscardSkillLibraryDraft: vi.fn(async () => true),
  onImportedRef: { current: null as ((res: SkillBundleImportResult) => void) | null },
}))

vi.mock("@tauri-apps/api/path", () => ({
  appDataDir: (...args: []) => mocks.appDataDir(...args),
  join: (...args: string[]) => mocks.join(...args),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    listDirectory: (...args: unknown[]) => mocks.listDirectory(...args),
    pickOpen: (...args: unknown[]) => mocks.pickOpen(...args),
    pickSave: (...args: unknown[]) => mocks.pickSave(...args),
    readFile: (...args: unknown[]) => mocks.readFile(...args),
    writeFileAtomic: (...args: unknown[]) => mocks.writeFileAtomic(...args),
  }
})


vi.mock("@/lib/novel/skills", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/skills")>()
  return {
    ...actual,
    loadUserAssetRefs: (...args: unknown[]) => mocks.loadUserAssetRefs(...args),
    saveUserAssetRefs: (...args: unknown[]) => mocks.saveUserAssetRefs(...args),
    loadUserSkillConfig: (...args: unknown[]) => mocks.loadUserSkillConfig(...args),
    loadAllLinkedSkillsContent: (cfg: UserSkillConfig) => mocks.loadAllLinkedSkillsContent(cfg),
    saveUserSkillConfig: (...args: unknown[]) => mocks.saveUserSkillConfig(...args),
    loadLinkedSkillContent: (...args: unknown[]) => mocks.loadLinkedSkillContent(...args),
    exportSkillBundle: (...args: unknown[]) => mocks.exportSkillBundle(...args),
    listInstalledBundles: (...args: unknown[]) => mocks.listInstalledBundles(...args),
  }
})

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    confirmDiscardSkillLibraryDraft: () => mocks.confirmDiscardSkillLibraryDraft(),
  }
})

vi.mock("@/components/skills/SkillBundleImportDialog", () => ({
  SkillBundleImportDialog: ({
    onImported,
  }: {
    onImported: (res: SkillBundleImportResult) => void
  }) => {
    mocks.onImportedRef.current = onImported
    return <div data-testid="mock-bundle-import-dialog" />
  },
}))

vi.mock("@/components/skills/SkillPackPanel", () => ({
  SkillPackPanel: () => <div data-testid="mock-skill-pack-panel" />,
}))

import { useWikiStore } from "@/stores/wiki-store"
import { WritingSkillLibraryView } from "./writing-skill-library-view"

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeSkill(overrides: Partial<UserSkill> = {}): UserSkill {
  return {
    id: "skill-1",
    name: "叙事节奏",
    description: "控节奏",
    content: "保持短句推进。",
    kind: ["style"],
    stages: ["drafting"],
    modes: ["strict"],
    priority: 10,
    tags: ["节奏"],
    categoryId: "",
    source: "uploaded",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function makeConfig(overrides: Partial<UserSkillConfig> = {}): UserSkillConfig {
  return {
    version: 1,
    selectedSkillId: "skill-1",
    disabledSkillIds: [],
    categories: [],
    skills: [makeSkill()],
    ...overrides,
  }
}

describe("WritingSkillLibraryView ratchet w2", () => {
  const originalClipboard = navigator.clipboard

  beforeEach(() => {
    setupDomGlobals({ scrollTo: true })
    vi.clearAllMocks()
    mocks.onImportedRef.current = null
    mocks.appDataDir.mockResolvedValue("C:/AppData/NikoBuddy")
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadUserSkillConfig.mockResolvedValue(makeConfig())
    mocks.loadAllLinkedSkillsContent.mockImplementation(async (cfg: UserSkillConfig) => cfg)
    mocks.readFile.mockResolvedValue("")
    mocks.writeFileAtomic.mockResolvedValue(undefined)
    mocks.exportSkillBundle.mockResolvedValue({ file_count: 2, total_bytes: 512 })
    mocks.confirmDiscardSkillLibraryDraft.mockResolvedValue(true)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn(async () => {}) },
      configurable: true,
    })
    useWikiStore.getState().setProject({ id: "p1", name: "测试书", path: "C:/project/" })
    useWikiStore.getState().setSelectedWritingSkillLibrarySkillId("skill-1")
    useWikiStore.getState().setWritingSkillLibraryDraftDirty(false)
  })

  afterEach(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: originalClipboard,
      configurable: true,
    })
    useWikiStore.getState().setSelectedWritingSkillLibrarySkillId(null)
    useWikiStore.getState().setWritingSkillLibraryDraftDirty(false)
    cleanup()
  })

  it("covers useUserAssetDestRoot unmount before resolve (L75#1) and before reject (L81#1)", async () => {
    // 1. Unmount before resolve
    const d1 = deferred<string>()
    mocks.appDataDir.mockReturnValueOnce(d1.promise)
    const r1 = render(<WritingSkillLibraryView />)
    r1.unmount()
    await act(async () => {
      d1.resolve("C:/AppData/Late")
      await Promise.resolve()
    })

    // 2. Unmount before reject
    const d2 = deferred<string>()
    mocks.appDataDir.mockReturnValueOnce(d2.promise)
    const r2 = render(<WritingSkillLibraryView />)
    r2.unmount()
    await act(async () => {
      d2.reject(new Error("no tauri"))
      await Promise.resolve()
    })
  })

  it("covers registerSkillBundleToConfig with null bundleDestRoot, reviewed trust, empty categories, non-string description, and empty body fallback (L100, L114, L128, L137, L143, L670)", async () => {
    const appDirDef = deferred<string>()
    mocks.appDataDir.mockReturnValueOnce(appDirDef.promise)
    const emptyCatConfig = makeConfig({
      categories: [],
      skills: [makeSkill({ id: "linked-1", source: "linked", content: "", linkedPath: "x/SKILL.md", categoryId: "" })],
      selectedSkillId: "linked-1",
    })
    useWikiStore.getState().setSelectedWritingSkillLibrarySkillId("linked-1")
    mocks.loadUserSkillConfig.mockResolvedValueOnce(emptyCatConfig)
    mocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("SKILL.md")) return "---\nname: 极简技能\n---\n"
      return ""
    })
    mocks.listDirectory.mockResolvedValueOnce([{ name: "sub", path: "C:/inst/skills/sub", is_dir: true }])

    render(<WritingSkillLibraryView />)
    await screen.findByTestId("skill-pack-section")

    // Clone linked skill while bundleDestRoot is still null -> hits L418#1
    fireEvent.click(screen.getByTestId("writing-skill-clone-editable-button"))
    await waitFor(() => {
      expect(mocks.loadLinkedSkillContent).toHaveBeenCalledWith(
        expect.objectContaining({ id: "linked-1" }),
        expect.objectContaining({ userAssetRoot: undefined }),
      )
    })

    // Trigger bundle import while bundleDestRoot is still null -> hits L100#1, L114#0, L128#2, L137#1, L143#1
    await act(async () => {
      mocks.onImportedRef.current?.({
        ok: true,
        id: "bundle-rev",
        name: "审阅技能包",
        version: "1.0.0",
        installed_dir: "C:/inst",
        content_hash: "abc",
        trust_level: "reviewed",
      } as SkillBundleImportResult)
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(mocks.saveUserAssetRefs).toHaveBeenCalled()
    })

    await act(async () => {
      appDirDef.resolve("C:/AppData/NikoBuddy")
      await Promise.resolve()
      await Promise.resolve()
    })
  })

  it("covers applyImportedSkillMd category matching/fallbacks (L265, L266, L270) and dirty-draft file import (L280)", async () => {
    const configWithCats = makeConfig({
      categories: [{ id: "cat-style", name: "文风" }],
      skills: [makeSkill({ id: "skill-1", categoryId: "", content: "" })],
    })
    const skillMdWithExistingCat = [
      "---",
      "name: 导入技能A",
      "categoryId: cat-style",
      "description: 描述",
      "---",
      "",
      "规则正文 A",
    ].join("\n")
    const skillMdWithoutCat = [
      "---",
      "name: 导入技能B",
      "description: 描述B",
      "---",
      "",
      "规则正文 B",
    ].join("\n")

    mocks.loadUserSkillConfig.mockResolvedValueOnce(configWithCats)
    mocks.readFile.mockImplementation(async (p: string) => {
      if (p === "C:/import-a.md") return skillMdWithExistingCat
      if (p === "C:/import-b.md") return skillMdWithoutCat
      return ""
    })

    render(<WritingSkillLibraryView />)
    await screen.findByTestId("writing-skill-import-md-button")
    await waitFor(() => {
      expect(screen.getByTestId("writing-skill-name-input")).toHaveValue("叙事节奏")
    })

    // Edit content textarea while skill.content === "" so draftContent is non-empty and draftDirty=true,
    // then copy SKILL.md -> hits L186#1 (fallbackContent branch), then import -> hits L280, L265#1, L266, L270#1
    const contentArea = screen.getByTestId("writing-skill-content-input")
    fireEvent.change(contentArea, { target: { value: "临时草稿正文" } })
    expect(contentArea).toHaveValue("临时草稿正文")
    fireEvent.click(screen.getByTestId("writing-skill-copy-md-button"))
    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expect.stringContaining("临时草稿正文"))
    })
    mocks.pickOpen.mockResolvedValueOnce("C:/import-a.md")
    fireEvent.click(screen.getByTestId("writing-skill-import-md-button"))
    await waitFor(() => {
      expect(mocks.saveUserSkillConfig).toHaveBeenCalledTimes(1)
    })

    // Also test empty categories + no draftCategoryId -> hits L265#2
    cleanup()
    const emptyCatCfg = makeConfig({ categories: [], skills: [], selectedSkillId: null })
    useWikiStore.getState().setSelectedWritingSkillLibrarySkillId(null)
    mocks.loadUserSkillConfig.mockResolvedValueOnce(emptyCatCfg)
    render(<WritingSkillLibraryView />)
    const emptyImportBtn = await screen.findByTestId("writing-skill-import-md-empty-button")
    mocks.pickOpen.mockResolvedValueOnce("C:/import-b.md")
    fireEvent.click(emptyImportBtn)
    await waitFor(() => {
      expect(mocks.saveUserSkillConfig).toHaveBeenCalledTimes(2)
    })
  })

  it("covers handleExportSkillBundle empty skills, cancel, null bundleDestRoot success, and error (L383-404, L674)", async () => {
    // 1. Empty skills + null selectedSkillId -> "暂无可导出的技能" (L384#1, L385#0)
    useWikiStore.getState().setSelectedWritingSkillLibrarySkillId(null)
    mocks.loadUserSkillConfig.mockResolvedValueOnce(makeConfig({ skills: [], selectedSkillId: null }))
    const r1 = render(<WritingSkillLibraryView />)
    fireEvent.click(await screen.findByTestId("skill-bundle-export-open"))
    expect(mocks.pickSave).not.toHaveBeenCalled()
    r1.unmount()

    // 2. selectedSkillId=null with 1 skill, bundleDestRoot=null: cancel pickSave (L391#1, L394#0), then succeed (L395#1)
    const appDirDef = deferred<string>()
    mocks.appDataDir.mockReturnValueOnce(appDirDef.promise)
    mocks.loadUserSkillConfig.mockResolvedValueOnce(makeConfig({ selectedSkillId: null }))
    useWikiStore.getState().setSelectedWritingSkillLibrarySkillId(null)
    const r2 = render(<WritingSkillLibraryView />)
    const exportBtn2 = await screen.findByTestId("skill-bundle-export-open")
    // Ensure selectedSkillId in store is cleared after useWritingSkillConfig auto-selects first skill
    await act(async () => {
      useWikiStore.getState().setSelectedWritingSkillLibrarySkillId(null)
    })

    mocks.pickSave.mockResolvedValueOnce(null)
    fireEvent.click(exportBtn2)
    await waitFor(() => {
      expect(mocks.pickSave).toHaveBeenCalledTimes(1)
    })
    expect(mocks.exportSkillBundle).not.toHaveBeenCalled()

    // Export succeeds with null bundleDestRoot (fallback sourceRoot L395#1)
    mocks.pickSave.mockResolvedValueOnce("C:/out/skills.nbskill.zip")
    fireEvent.click(exportBtn2)
    await waitFor(() => {
      expect(mocks.exportSkillBundle).toHaveBeenCalledWith(
        ["skill-1"],
        "C:/project/.niko-buddy/skills",
        "C:/out/skills.nbskill.zip",
      )
    })

    // Resolve bundleDestRoot, select skill-1, then fail exportSkillBundle -> hits L384#0, L391#0, L395#0, L399-402
    await act(async () => {
      appDirDef.resolve("C:/AppData/NikoBuddy")
      await Promise.resolve()
      await Promise.resolve()
    })
    useWikiStore.getState().setSelectedWritingSkillLibrarySkillId("skill-1")
    mocks.pickSave.mockResolvedValueOnce("C:/out/skill-1.nbskill.zip")
    mocks.exportSkillBundle.mockRejectedValueOnce(new Error("zip error"))
    fireEvent.click(exportBtn2)
    await waitFor(() => {
      expect(mocks.exportSkillBundle).toHaveBeenCalledTimes(2)
    })
    r2.unmount()
  })
})
