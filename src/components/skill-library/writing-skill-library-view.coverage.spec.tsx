// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { setupDomGlobals } from "@/test-helpers/component-test-utils"
import { useWikiStore } from "@/stores/wiki-store"
import { resetConfirmDialogForTests, setConfirmDialogHandler } from "@/lib/confirm-dialog"
import { DEFAULT_BUILTIN_WRITING_SKILLS, type SkillBundleImportResult, type UserSkill, type UserSkillConfig } from "@/lib/novel/skills"
import type { ImportResult } from "@/lib/novel/export-kit"
import { WritingSkillLibraryView } from "./writing-skill-library-view"

const mocks = vi.hoisted(() => ({
  pickOpen: vi.fn(),
  pickSave: vi.fn(),
  readFile: vi.fn(),
  writeFileAtomic: vi.fn(),
  listDirectory: vi.fn(),
  appDataDir: vi.fn<() => Promise<string>>(async () => "C:/Users/test/AppData"),
  join: vi.fn(async (...parts: string[]) => parts.join("/")),
  bundleDialogProps: [] as Array<{
    open: boolean
    bundlePath: string | null
    destRoot: string | null
    onClose: () => void
    onImported?: (res: SkillBundleImportResult) => void
  }>,
  packPanelProps: [] as Array<{
    onImported: (result: ImportResult) => void
  }>,
  mdPanelProps: [] as Array<{
    open: boolean
    previewError: string
    onPasteMarkdownChange: (v: string) => void
    onCopyMarkdown: () => void
    onExportMarkdown: () => void
    onImportMarkdownFile: () => void
    onImportMarkdownPaste: () => void
    onClose: () => void
  }>,
  nextLoadLinkedSkillResult: undefined as string | undefined,
  nextExportMarkdownError: null as Error | null,
  emptySkillConfig: false,
}))

vi.mock("@/lib/novel/skills", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/skills")>()
  return {
    ...actual,
    loadLinkedSkillContent: (...args: Parameters<typeof actual.loadLinkedSkillContent>) => {
      if (mocks.nextLoadLinkedSkillResult !== undefined) {
        const val = mocks.nextLoadLinkedSkillResult
        mocks.nextLoadLinkedSkillResult = undefined
        return Promise.resolve(val)
      }
      return actual.loadLinkedSkillContent(...args)
    },
    exportSkillToMarkdown: (...args: Parameters<typeof actual.exportSkillToMarkdown>) => {
      if (mocks.nextExportMarkdownError) {
        const err = mocks.nextExportMarkdownError
        mocks.nextExportMarkdownError = null
        throw err
      }
      return actual.exportSkillToMarkdown(...args)
    },
    loadUserSkillConfig: (...args: Parameters<typeof actual.loadUserSkillConfig>) => {
      if (mocks.emptySkillConfig) {
        return Promise.resolve({
          version: 1,
          selectedSkillId: null,
          disabledSkillIds: [],
          categories: [{ id: "cat-1", name: "文风", order: 0 }],
          skills: [],
        })
      }
      return actual.loadUserSkillConfig(...args)
    },
  }
})

vi.mock("@tauri-apps/api/path", () => ({
  appDataDir: mocks.appDataDir,
  join: mocks.join,
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    pickOpen: mocks.pickOpen,
    pickSave: mocks.pickSave,
    readFile: mocks.readFile,
    writeFileAtomic: mocks.writeFileAtomic,
    listDirectory: mocks.listDirectory,
  }
})

vi.mock("@/components/skills/SkillBundleImportDialog", () => ({
  SkillBundleImportDialog: (props: {
    open: boolean
    bundlePath: string | null
    destRoot: string | null
    onClose: () => void
    onImported?: (res: SkillBundleImportResult) => void
  }) => {
    mocks.bundleDialogProps.push(props)
    return props.open ? <div data-testid="bundle-dialog-open" /> : null
  },
}))

vi.mock("@/components/skills/SkillPackPanel", () => ({
  SkillPackPanel: (props: { onImported: (result: ImportResult) => void }) => {
    mocks.packPanelProps.push(props)
    return <div data-testid="mock-skill-pack-panel" />
  },
}))

vi.mock("./writing-skill-md-panel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./writing-skill-md-panel")>()
  return {
    ...actual,
    WritingSkillMdPanel: (props: {
      open: boolean
      previewError: string
      onPasteMarkdownChange: (v: string) => void
      onCopyMarkdown: () => void
      onExportMarkdown: () => void
      onImportMarkdownFile: () => void
      onImportMarkdownPaste: () => void
      onClose: () => void
    }) => {
      mocks.mdPanelProps.push(props)
      return actual.WritingSkillMdPanel({
        hasSelectedSkill: false,
        previewMarkdown: "",
        pasteMarkdown: "",
        canImport: true,
        saving: false,
        ...props,
      })
    },
  }
})

function makeConfig(skills: UserSkill[]): UserSkillConfig {
  return {
    version: 1,
    selectedSkillId: skills[0]?.id ?? null,
    disabledSkillIds: [],
    categories: [{ id: "cat-1", name: "文风" }],
    skills,
  }
}

function makeSkill(overrides: Partial<UserSkill> = {}): UserSkill {
  return {
    id: "sk-1",
    name: "叙事节奏",
    description: "紧凑叙事",
    kind: ["style"],
    stages: ["drafting"],
    modes: ["standard"],
    content: "保持句式短促。",
    source: "project",
    priority: 50,
    tags: ["节奏"],
    categoryId: "cat-1",
    ...overrides,
  }
}

function makeBundleResult(overrides: Partial<SkillBundleImportResult> = {}): SkillBundleImportResult {
  return {
    ok: true,
    id: "bundle-1",
    name: "Bundle",
    version: "1.0.0",
    trust_level: "untrusted",
    installed_dir: "C:/elsewhere/bundle-1",
    content_hash: "000",
    manifest_sha256: "sha256-000",
    file_count: 1,
    total_bytes: 64,
    readable_state: [],
    writable_artifacts: [],
    warnings: [],
    ...overrides,
  }
}

describe("WritingSkillLibraryView branch coverage", () => {
  let savedConfigJson = ""
  const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard")

  const readSavedConfigOrThrow = (p: string): string => {
    if (savedConfigJson && (p.endsWith("skills.json") || p.endsWith("user-skills.json"))) {
      return savedConfigJson
    }
    throw new Error("not found")
  }

  beforeEach(() => {
    setupDomGlobals()
    vi.clearAllMocks()
    mocks.bundleDialogProps.length = 0
    mocks.packPanelProps.length = 0
    mocks.mdPanelProps.length = 0
    mocks.nextLoadLinkedSkillResult = undefined
    mocks.nextExportMarkdownError = null
    mocks.emptySkillConfig = false
    savedConfigJson = ""
    mocks.appDataDir.mockResolvedValue("C:/Users/test/AppData")
    mocks.join.mockImplementation(async (...parts: string[]) => parts.join("/"))
    mocks.writeFileAtomic.mockImplementation(async (path: string, content: string) => {
      if (path.endsWith("skills.json") || path.endsWith("user-skills.json")) {
        savedConfigJson = content
      }
    })
    mocks.readFile.mockImplementation(async (path: string) => readSavedConfigOrThrow(path))
    useWikiStore.getState().setProject({ id: "p1", name: "测试项目", path: "C:/proj" })
    useWikiStore.getState().setSelectedWritingSkillLibrarySkillId(null)
    useWikiStore.getState().setWritingSkillLibraryDraftDirty(false)
    setConfirmDialogHandler(async () => true)
  })

  afterEach(() => {
    cleanup()
    resetConfirmDialogForTests()
    vi.restoreAllMocks()
    if (originalClipboardDescriptor) {
      Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor)
    }
  })

  it("handles empty skill list import modal toggles and empty-state SKILL.md file import cancellation/failures", async () => {
    mocks.emptySkillConfig = true
    render(<WritingSkillLibraryView />)

    await waitFor(() => {
      expect(screen.getByTestId("writing-skill-import-md-empty-button")).toBeInTheDocument()
    })

    // Toggle MD panel open/close from empty state button
    fireEvent.click(screen.getByTestId("writing-skill-toggle-md-panel-empty-button"))
    const lastMd = mocks.mdPanelProps[mocks.mdPanelProps.length - 1]
    expect(lastMd.open).toBe(true)
    act(() => {
      lastMd.onClose()
    })
    expect(mocks.mdPanelProps[mocks.mdPanelProps.length - 1].open).toBe(false)

    // Cancel pickOpen on empty-state import -> no error; then readFile failure -> importSkillMdFailed
    mocks.pickOpen.mockResolvedValueOnce(null)
    fireEvent.click(screen.getByTestId("writing-skill-import-md-empty-button"))
    await waitFor(() => {
      expect(mocks.pickOpen).toHaveBeenCalledTimes(1)
    })

    mocks.pickOpen.mockResolvedValueOnce("C:/tmp/missing.SKILL.md")
    mocks.readFile.mockImplementation(async (p: string) => {
      if (p === "C:/tmp/missing.SKILL.md") throw new Error("read fail")
      return savedConfigJson
    })
    fireEvent.click(screen.getByTestId("writing-skill-import-md-empty-button"))
    await waitFor(() => {
      expect(mocks.readFile).toHaveBeenCalledWith("C:/tmp/missing.SKILL.md")
    })
  })

  it("handles bundle registration (skills subdir + root SKILL.md + failures), clone editable (linked & dirty guard), MD copy/export/paste & preview error", async () => {
    const linkedSkill = makeSkill({
      id: "sk-linked",
      name: "链接技能",
      content: "",
      source: "linked",
      linkedPath: "${USER_ASSET_ROOT}/pack-1/skills/s1",
    })
    savedConfigJson = JSON.stringify(makeConfig([linkedSkill]))

    const writeClipboard = vi.fn(async () => {})
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeClipboard },
    })

    render(<WritingSkillLibraryView />)
    await waitFor(() => {
      expect(screen.getByTestId("writing-skill-clone-editable-button")).toBeInTheDocument()
    })
    await waitFor(() => {
      expect(mocks.bundleDialogProps[mocks.bundleDialogProps.length - 1]?.destRoot).toBe(
        "C:/Users/test/AppData/.niko-buddy/user-assets",
      )
    })

    // Bundle import: res.ok === false -> early return; then valid subdir skills (dot/file/empty/valid) + asset ref save error caught
    const latestBundleProps = mocks.bundleDialogProps[mocks.bundleDialogProps.length - 1]
    await act(async () => {
      latestBundleProps.onImported?.(
        makeBundleResult({
          ok: false,
          id: "b0",
          name: "Bad",
          installed_dir: "",
          content_hash: "",
        }),
      )
    })

    mocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("user-asset-refs.json")) throw new Error("ref load fail")
      if (p === "C:/Users/test/AppData/.niko-buddy/user-assets/my-pack/skills/empty-sk/SKILL.md") return "   "
      if (p === "C:/Users/test/AppData/.niko-buddy/user-assets/my-pack/skills/good-sk/SKILL.md") {
        return "---\nname: 好技能\ndescription: 描述\n---\n\n正文体"
      }
      if (p.endsWith("bad-sk/SKILL.md")) throw new Error("no skill md")
      return readSavedConfigOrThrow(p)
    })
    mocks.listDirectory.mockResolvedValueOnce([
      { name: ".hidden", path: "/x/.hidden", is_dir: true },
      { name: "readme.md", path: "/x/readme.md", is_dir: false },
      { name: "empty-sk", path: "/x/empty-sk", is_dir: true },
      { name: "good-sk", path: "/x/good-sk", is_dir: true },
      { name: "bad-sk", path: "/x/bad-sk", is_dir: true },
    ])

    await act(async () => {
      mocks.bundleDialogProps[mocks.bundleDialogProps.length - 1].onImported?.(
        makeBundleResult({
          id: "my-pack",
          name: "My Pack",
          installed_dir: "C:/Users/test/AppData/.niko-buddy/user-assets/my-pack",
          content_hash: "abc",
          trust_level: "reviewed",
        }),
      )
    })
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "好技能" })).toBeInTheDocument()
    })

    // Bundle import falling back to root SKILL.md when listDirectory fails, then empty bundle (0 discovered)
    mocks.listDirectory.mockRejectedValueOnce(new Error("no skills dir"))
    mocks.readFile.mockImplementation(async (p: string) => {
      if (p === "C:/elsewhere/pack2/SKILL.md") return "---\ndescription: ''\n---\n\n根技能内容"
      if (p.endsWith("user-asset-refs.json")) return JSON.stringify({ version: 1, assets: [] })
      return readSavedConfigOrThrow(p)
    })
    await act(async () => {
      mocks.bundleDialogProps[mocks.bundleDialogProps.length - 1].onImported?.(
        makeBundleResult({
          id: "pack2",
          name: "Pack2",
          version: "2.0.0",
          installed_dir: "C:/elsewhere/pack2",
          content_hash: "def",
        }),
      )
    })
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "pack2" })).toBeInTheDocument()
    })

    mocks.listDirectory.mockRejectedValueOnce(new Error("no skills dir"))
    mocks.readFile.mockImplementation(async (p: string) => {
      if (p === "C:/elsewhere/empty-pack/SKILL.md") throw new Error("missing root")
      return readSavedConfigOrThrow(p)
    })
    await act(async () => {
      mocks.bundleDialogProps[mocks.bundleDialogProps.length - 1].onImported?.(
        makeBundleResult({
          id: "empty-pack",
          name: "Empty",
          installed_dir: "C:/elsewhere/empty-pack",
        }),
      )
    })

    // Bundle dialog close callback & open button cancel
    act(() => {
      mocks.bundleDialogProps[mocks.bundleDialogProps.length - 1].onClose()
    })
    mocks.pickOpen.mockResolvedValueOnce(null)
    fireEvent.click(screen.getByTestId("skill-bundle-import-open"))

    // Select linkedSkill and test handleCloneAsEditable: dirty cancel -> empty content -> clone success
    act(() => {
      useWikiStore.getState().setSelectedWritingSkillLibrarySkillId(linkedSkill.id)
    })
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "链接技能" })).toBeInTheDocument()
    })
    fireEvent.change(screen.getByTestId("writing-skill-name-input"), { target: { value: "修改草稿" } })
    act(() => {
      useWikiStore.getState().setWritingSkillLibraryDraftDirty(true)
    })
    setConfirmDialogHandler(async () => false)
    fireEvent.click(screen.getByTestId("writing-skill-clone-editable-button"))
    await waitFor(() => {
      expect(screen.getByTestId("writing-skill-clone-editable-button")).toBeInTheDocument()
    })

    setConfirmDialogHandler(async () => true)
    mocks.nextLoadLinkedSkillResult = ""
    fireEvent.click(screen.getByTestId("writing-skill-clone-editable-button"))
    await waitFor(() => {
      expect(screen.getByText("源技能内容为空，无法复制为可编辑技能")).toBeInTheDocument()
    })

    // Select a real trusted built-in skill to hit built-in branch of clone, plus Copy / Export / Paste / Preview error
    const builtIn = { ...DEFAULT_BUILTIN_WRITING_SKILLS[0]! }
    savedConfigJson = JSON.stringify(makeConfig([builtIn]))
    act(() => {
      useWikiStore.getState().setSelectedWritingSkillLibrarySkillId(builtIn.id)
      useWikiStore.getState().bumpDataVersion()
    })
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: builtIn.name })).toBeInTheDocument()
    })

    fireEvent.click(screen.getByTestId("writing-skill-clone-editable-button"))
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: `${builtIn.name}（可编辑副本）` })).toBeInTheDocument()
    })

    // MD panel preview error when exportSkillToMarkdown throws
    mocks.nextExportMarkdownError = new Error("md fail")
    fireEvent.click(screen.getByTestId("writing-skill-toggle-md-panel-button"))
    await waitFor(() => {
      expect(mocks.mdPanelProps[mocks.mdPanelProps.length - 1].previewError).toBeTruthy()
    })

    // Copy success & failure
    await act(async () => {
      mocks.mdPanelProps[mocks.mdPanelProps.length - 1].onCopyMarkdown()
    })
    expect(writeClipboard).toHaveBeenCalled()

    writeClipboard.mockRejectedValueOnce(new Error("clipboard denied"))
    await act(async () => {
      mocks.mdPanelProps[mocks.mdPanelProps.length - 1].onCopyMarkdown()
    })

    // Export cancel, success & error
    mocks.pickSave.mockResolvedValueOnce(null)
    await act(async () => {
      mocks.mdPanelProps[mocks.mdPanelProps.length - 1].onExportMarkdown()
    })
    mocks.pickSave.mockResolvedValueOnce("C:/tmp/out.SKILL.md")
    await act(async () => {
      mocks.mdPanelProps[mocks.mdPanelProps.length - 1].onExportMarkdown()
    })
    expect(mocks.writeFileAtomic).toHaveBeenCalledWith("C:/tmp/out.SKILL.md", expect.any(String))

    mocks.pickSave.mockRejectedValueOnce(new Error("save boom"))
    await act(async () => {
      mocks.mdPanelProps[mocks.mdPanelProps.length - 1].onExportMarkdown()
    })

    // Import paste: dirty declined -> invalid md -> valid md with fallback category & known category
    act(() => {
      useWikiStore.getState().setWritingSkillLibraryDraftDirty(true)
    })
    setConfirmDialogHandler(async () => false)
    await act(async () => {
      mocks.mdPanelProps[mocks.mdPanelProps.length - 1].onImportMarkdownFile()
      mocks.mdPanelProps[mocks.mdPanelProps.length - 1].onImportMarkdownPaste()
    })

    setConfirmDialogHandler(async () => true)
    await act(async () => {
      mocks.mdPanelProps[mocks.mdPanelProps.length - 1].onPasteMarkdownChange("无效")
    })
    await act(async () => {
      mocks.mdPanelProps[mocks.mdPanelProps.length - 1].onImportMarkdownPaste()
    })
    await act(async () => {
      mocks.mdPanelProps[mocks.mdPanelProps.length - 1].onPasteMarkdownChange(
        "---\nname: 粘贴技能\ndescription: 描述\n---\n\n内容体",
      )
    })
    await act(async () => {
      mocks.mdPanelProps[mocks.mdPanelProps.length - 1].onImportMarkdownPaste()
    })
  })
})
