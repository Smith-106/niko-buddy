// @vitest-environment jsdom
/**
 * CoverPromptWorkbench — 封面 Prompt 工作台（F-012）。
 * 覆盖：平台选择、模板加载（默认 config 导入）、Prompt 生成占位符替换、
 * 一键复制、空模板优雅降级、非法条目过滤。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, waitFor } from "@/test-helpers/component-test-utils"
import type { CoverImagePort } from "@/lib/novel/export-kit"
import { loadRunEventLedgerStore, type RunEventLedgerStoreDeps } from "@/lib/novel/pipeline"
import { computePromptTemplateHash, type PromptArtifact } from "@/lib/novel/skills"
import { VISUAL_APPLIES_TO } from "@/lib/novel/tools"
import type { CoverPlatformTemplate } from "./cover-prompt-workbench"

const tMock = vi.hoisted(() => ({
  t: vi.fn((key: string) => key),
}))

const fsMock = vi.hoisted(() => ({
  fileExists: vi.fn<(path: string) => Promise<boolean>>(async () => false),
  createDirectory: vi.fn<(path: string) => Promise<void>>(async () => undefined),
  writeFile: vi.fn<(path: string, contents: string) => Promise<void>>(async () => undefined),
}))

const historyMock = vi.hoisted(() => ({
  saveGenerationHistoryEntry: vi.fn(async () => ({ id: "h1" })),
}))

const storeMock = vi.hoisted(() => ({
  projectPath: "/p/book" as string | null,
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: tMock.t }),
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: (selector: (s: { project: { path: string } | null }) => unknown) =>
      selector({ project: storeMock.projectPath === null ? null : { path: storeMock.projectPath } }),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    fileExists: fsMock.fileExists,
    createDirectory: fsMock.createDirectory,
    writeFile: fsMock.writeFile,
  }
})

vi.mock("@/lib/novel/review/generation-history", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/review/generation-history")>()
  return {
    ...actual,
    saveGenerationHistoryEntry: historyMock.saveGenerationHistoryEntry,
  }
})

import {
  CoverPromptWorkbench,
  buildCoverPrompt,
  normalizeCoverPlatforms,
} from "./cover-prompt-workbench"

const TEMPLATES: CoverPlatformTemplate[] = [
  {
    platform: "番茄",
    style: "高饱和度竖版网文封面",
    dimensions: { width: 600, height: 800 },
    promptTemplate: "为《{{title}}》设计{{platform}}封面：{{style}}，{{width}}x{{height}}，题材 {{genre}}，氛围 {{keywords}}。",
  },
  {
    platform: "起点",
    style: "写实国风插画",
    dimensions: { width: 600, height: 800 },
    promptTemplate: "{{platform}}封面：《{{title}}》",
  },
]

const clipboard = vi.hoisted(() => ({
  writeText: vi.fn<(text: string) => Promise<void>>(async () => {}),
}))

beforeEach(() => {
  vi.clearAllMocks()
  storeMock.projectPath = "/p/book"
  fsMock.fileExists.mockResolvedValue(false)
  fsMock.createDirectory.mockResolvedValue(undefined)
  fsMock.writeFile.mockResolvedValue(undefined)
  historyMock.saveGenerationHistoryEntry.mockResolvedValue({ id: "h1" })
  clipboard.writeText.mockResolvedValue(undefined)
  Object.defineProperty(globalThis.navigator, "clipboard", {
    value: clipboard,
    configurable: true,
    writable: true,
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  cleanup()
})

describe("CoverPromptWorkbench", () => {
  it("renders platform buttons from the default externalized config", () => {
    render(<CoverPromptWorkbench />)
    // 默认 config 含番茄/起点/晋江三平台
    for (const platform of ["番茄", "起点", "晋江"]) {
      expect(document.querySelector(`[data-cover-platform="${platform}"]`)).toBeTruthy()
    }
    // 默认选中第一个平台并展示尺寸
    expect(document.querySelector('[data-cover-dimensions="true"]')?.textContent).toBeTruthy()
  })

  it("switching platform updates style/dimensions and regenerates the prompt", async () => {
    render(<CoverPromptWorkbench templates={TEMPLATES} />)
    fireEvent.input(document.querySelector('[data-cover-input="title"]') as HTMLElement, {
      target: { value: "测试书名" },
    })
    let preview = (document.querySelector("[data-cover-prompt-preview]") as HTMLTextAreaElement).value
    expect(preview).toContain("番茄")
    expect(preview).toContain("测试书名")

    fireEvent.click(document.querySelector('[data-cover-platform="起点"]') as HTMLElement)
    await waitFor(() => {
      preview = (document.querySelector("[data-cover-prompt-preview]") as HTMLTextAreaElement).value
      expect(preview).toContain("起点")
    })
    expect(preview).toContain("《测试书名》")
  })

  it("substitutes all placeholders (title/genre/keywords/style/dimensions)", () => {
    render(<CoverPromptWorkbench templates={TEMPLATES} />)
    fireEvent.input(document.querySelector('[data-cover-input="title"]') as HTMLElement, { target: { value: " 书名A " } })
    fireEvent.input(document.querySelector('[data-cover-input="genre"]') as HTMLElement, { target: { value: "东方玄幻" } })
    fireEvent.input(document.querySelector('[data-cover-input="keywords"]') as HTMLElement, { target: { value: "热血 逆袭" } })
    const preview = (document.querySelector("[data-cover-prompt-preview]") as HTMLTextAreaElement).value
    expect(preview).toBe(
      "为《书名A》设计番茄封面：高饱和度竖版网文封面，600x800，题材 东方玄幻，氛围 热血 逆袭。",
    )
  })

  it("copies the generated prompt to the clipboard with feedback", async () => {
    render(<CoverPromptWorkbench templates={TEMPLATES} />)
    const copyBtn = document.querySelector("[data-cover-copy]") as HTMLButtonElement
    expect(copyBtn.hasAttribute("disabled")).toBe(false)
    fireEvent.click(copyBtn)
    await waitFor(() => expect(clipboard.writeText).toHaveBeenCalledTimes(1))
    expect(clipboard.writeText).toHaveBeenCalledWith(expect.stringContaining("番茄"))
    await waitFor(() => expect(screen.getByText("novel.coverWorkbench.copied")).toBeInTheDocument())
  })

  it("degrades gracefully when the template list is empty", () => {
    render(<CoverPromptWorkbench templates={[]} />)
    expect(screen.getByText("novel.coverWorkbench.emptyTemplates")).toBeInTheDocument()
    expect(document.querySelector("[data-cover-prompt-preview]")).toBeNull()
    expect(document.querySelector("[data-cover-copy]")).toBeNull()
  })

  it("filters invalid template entries via normalization", () => {
    const cleaned = normalizeCoverPlatforms({
      platforms: [
        { platform: "番茄", style: "s", dimensions: { width: 600, height: 800 }, promptTemplate: "ok" },
        { platform: "", promptTemplate: "no platform" },
        { platform: "无模板", promptTemplate: "" },
        null,
        "junk",
        { platform: "缺尺寸", promptTemplate: "p" },
        { platform: "坏尺寸", promptTemplate: "p", dimensions: { width: -1, height: 0 } },
      ],
    })
    expect(cleaned.map((c) => c.platform)).toEqual(["番茄", "缺尺寸", "坏尺寸"])
    // 非法尺寸回退默认
    expect(cleaned[1].dimensions).toEqual({ width: 600, height: 800 })
    expect(cleaned[2].dimensions).toEqual({ width: 600, height: 800 })
  })

  it("normalizeCoverPlatforms returns an empty list for malformed roots", () => {
    expect(normalizeCoverPlatforms(null)).toEqual([])
    expect(normalizeCoverPlatforms({})).toEqual([])
    expect(normalizeCoverPlatforms({ platforms: "not-array" })).toEqual([])
  })

  it("P1-02: only renders CoverGenerateCard when imagePort is provided", () => {
    const { rerender } = render(<CoverPromptWorkbench templates={TEMPLATES} />)
    expect(screen.queryByTestId("cover-generate-card")).toBeNull()

    const mockPort: CoverImagePort = { generate: vi.fn(async () => new Uint8Array([1])) }
    rerender(<CoverPromptWorkbench templates={TEMPLATES} imagePort={mockPort} />)
    expect(screen.getByTestId("cover-generate-card")).toBeTruthy()
  })

  it("renders visual lineage preview refs and updates with title, keywords (capped at 6), and platform", async () => {
    render(<CoverPromptWorkbench templates={TEMPLATES} />)
    const lineageEl = document.querySelector('[data-cover-lineage="true"]')
    expect(lineageEl?.textContent).toContain("visual:cover-preview:cover-template:番茄")
    expect(lineageEl?.textContent).toContain("prompt:cover-template:番茄@v1")
    expect(lineageEl?.textContent).toContain("entry:cover-template:番茄")

    fireEvent.input(document.querySelector('[data-cover-input="title"]') as HTMLElement, {
      target: { value: "雾都" },
    })
    fireEvent.input(document.querySelector('[data-cover-input="keywords"]') as HTMLElement, {
      target: { value: "雾, 巷, , 雨, 夜, 灯, 影, 霜" },
    })
    expect(lineageEl?.textContent).toContain("visual:cover-preview:雾都")
    expect(lineageEl?.textContent).toContain("entry:keyword:雾")
    expect(lineageEl?.textContent).toContain("entry:keyword:影")
    expect(lineageEl?.textContent).not.toContain("entry:keyword:霜")

    fireEvent.click(document.querySelector('[data-cover-platform="起点"]') as HTMLElement)
    await waitFor(() => {
      expect(document.querySelector('[data-cover-lineage="true"]')?.textContent).toContain("prompt:cover-template:起点@v1")
    })
    expect(document.querySelector('[data-cover-lineage="true"]')?.textContent).toContain("entry:cover-template:起点")
  })

  it("supports custom module:visual promptArtifact and explicit sourceEntryIds (filtering blanks, falling back when all blank)", () => {
    const artifact: PromptArtifact = {
      artifactId: "pa-workbench-v2",
      version: "v2",
      template: "模板 {{title}}",
      vars: ["title"],
      appliesTo: VISUAL_APPLIES_TO,
      contentHash: computePromptTemplateHash("模板 {{title}}"),
      testRefs: [],
    }
    const { rerender } = render(
      <CoverPromptWorkbench
        templates={TEMPLATES}
        promptArtifact={artifact}
        sourceEntryIds={["  ", "world-sample-7", "arch-hero"]}
      />,
    )
    const lineageEl = document.querySelector('[data-cover-lineage="true"]')
    expect(lineageEl?.textContent).toContain("prompt:pa-workbench-v2@v2")
    expect(lineageEl?.textContent).toContain("entry:world-sample-7")
    expect(lineageEl?.textContent).toContain("entry:arch-hero")

    rerender(
      <CoverPromptWorkbench
        templates={TEMPLATES}
        promptArtifact={artifact}
        sourceEntryIds={["   "]}
      />,
    )
    expect(document.querySelector('[data-cover-lineage="true"]')?.textContent).toContain("entry:cover-template:番茄")
  })

  it("renders a visible warning alert without crashing when promptArtifact is not scoped to module:visual", () => {
    const wrongArtifact: PromptArtifact = {
      artifactId: "prompt-gate-wrong",
      version: "v1",
      template: "x",
      vars: [],
      appliesTo: "gate:consistency",
      contentHash: computePromptTemplateHash("x"),
      testRefs: [],
    }
    const mockPort: CoverImagePort = { generate: vi.fn(async () => new Uint8Array([1])) }
    render(<CoverPromptWorkbench templates={TEMPLATES} promptArtifact={wrongArtifact} imagePort={mockPort} />)

    const alert = screen.getByRole("alert")
    expect(alert.textContent).toContain("prompt-gate-wrong")
    expect(alert.textContent).toContain("module:visual")
    expect(document.querySelector('[data-cover-lineage="true"]')).toBeNull()
    expect(document.querySelector('[data-cover-prompt-preview="true"]')).toBeTruthy()
    expect(screen.getByTestId("cover-generate-card")).toBeTruthy()
  })

  it("handles active=null gracefully when templates update and drop selectedPlatform", () => {
    const mockPort: CoverImagePort = { generate: vi.fn(async () => new Uint8Array([1])) }
    const { rerender } = render(<CoverPromptWorkbench templates={TEMPLATES} imagePort={mockPort} />)
    expect(document.querySelector('[data-cover-lineage="true"]')).toBeTruthy()

    rerender(
      <CoverPromptWorkbench
        templates={[{ platform: "晋江", style: "", dimensions: { width: 540, height: 720 }, promptTemplate: "p" }]}
        imagePort={mockPort}
      />,
    )
    expect(document.querySelector('[data-cover-lineage="true"]')).toBeNull()
    expect(document.querySelector('[data-cover-dimensions="true"]')).toBeNull()
    expect(screen.getByTestId("cover-generate-card")).toBeTruthy()
  })

  it("propagates promptArtifact, sourceEntryIds, ledgerDeps, and now to CoverGenerateCard to record visual lineage events", async () => {
    const files = new Map<string, string>()
    const ledgerDeps: RunEventLedgerStoreDeps = {
      readText: async (path) => files.get(path) ?? null,
      appendText: async (path, text) => {
        files.set(path, (files.get(path) ?? "") + text)
      },
    }
    const imagePort: CoverImagePort = {
      generate: vi.fn(async () => new Uint8Array([1, 2, 3])),
    }

    render(
      <CoverPromptWorkbench
        templates={TEMPLATES}
        imagePort={imagePort}
        sourceEntryIds={["arch-hero", "world-7"]}
        ledgerDeps={ledgerDeps}
        now={() => new Date("2026-12-01T00:00:00.000Z")}
      />,
    )
    fireEvent.input(document.querySelector('[data-cover-input="title"]') as HTMLElement, {
      target: { value: "星海" },
    })
    fireEvent.click(screen.getByText("novel.coverGen.generate"))

    const lineageCardEl = await screen.findByTestId("cover-visual-lineage")
    expect(lineageCardEl.textContent).toContain("visual:星海-cover.png")
    expect(lineageCardEl.textContent).toContain("prompt:cover-template:番茄@v1")
    expect(lineageCardEl.textContent).toContain("entry:arch-hero")
    expect(lineageCardEl.textContent).toContain("entry:world-7")

    const ledger = await loadRunEventLedgerStore(ledgerDeps, "/p/book")
    expect(ledger.events).toHaveLength(1)
    expect(ledger.events[0]).toMatchObject({
      kind: "stage",
      ts: "2026-12-01T00:00:00.000Z",
      evidenceRefs: ["visual:星海-cover.png", "prompt:cover-template:番茄@v1", "entry:arch-hero", "entry:world-7"],
    })
  })
})

describe("buildCoverPrompt — 纯函数", () => {
  const template: CoverPlatformTemplate = {
    platform: "晋江",
    style: "柔美言情风",
    dimensions: { width: 540, height: 720 },
    promptTemplate: "{{platform}}|{{style}}|{{width}}|{{height}}|{{title}}|{{genre}}|{{keywords}}",
  }

  it("replaces every placeholder and trims user input", () => {
    expect(buildCoverPrompt(template, { title: " A ", genre: " B ", keywords: " C " })).toBe(
      "晋江|柔美言情风|540|720|A|B|C",
    )
  })

  it("leaves empty user input as empty substitutions", () => {
    expect(buildCoverPrompt(template, { title: "", genre: "", keywords: "" })).toBe(
      "晋江|柔美言情风|540|720|||",
    )
  })
})

describe("复制反馈自动复位", () => {
  it("复制成功后 1500ms 复位 copied 状态（标签回到 copy）", async () => {
    render(<CoverPromptWorkbench templates={TEMPLATES} />)
    const copyBtn = document.querySelector("[data-cover-copy]") as HTMLButtonElement
    fireEvent.click(copyBtn)
    await waitFor(() => expect(screen.getByText("novel.coverWorkbench.copied")).toBeInTheDocument())
    await waitFor(() => expect(screen.getByText("novel.coverWorkbench.copy")).toBeInTheDocument(), {
      timeout: 4000,
    })
    expect(clipboard.writeText).toHaveBeenCalledTimes(1)
  })
})

describe("previewLineage 异常降级（STD-W4G-JC-08）", () => {
  it("当 module:visual 工件缺少 artifactId 或 version 时在渲染期捕获 ZodError 并展示非致命告警", () => {
    const emptyIdArtifact: PromptArtifact = {
      artifactId: "",
      version: "v1",
      template: "模板 {{title}}",
      vars: ["title"],
      appliesTo: VISUAL_APPLIES_TO,
      contentHash: computePromptTemplateHash("模板 {{title}}"),
      testRefs: [],
    }
    const mockPort: CoverImagePort = { generate: vi.fn(async () => new Uint8Array([1])) }
    render(<CoverPromptWorkbench templates={TEMPLATES} promptArtifact={emptyIdArtifact} imagePort={mockPort} />)

    expect(screen.getByRole("alert")).toBeInTheDocument()
    expect(document.querySelector('[data-cover-artifact-warning="true"]')).toBeTruthy()
    expect(document.querySelector('[data-cover-lineage="true"]')).toBeNull()
    expect(screen.getByTestId("cover-generate-card")).toBeTruthy()

    cleanup()

    const emptyVersionArtifact: PromptArtifact = {
      ...emptyIdArtifact,
      artifactId: "pa-valid",
      version: "",
    }
    const { rerender } = render(
      <CoverPromptWorkbench templates={TEMPLATES} promptArtifact={emptyVersionArtifact} imagePort={mockPort} />,
    )
    expect(document.querySelector('[data-cover-artifact-warning="true"]')).toBeTruthy()
    expect(document.querySelector('[data-cover-lineage="true"]')).toBeNull()

    const recoveredArtifact: PromptArtifact = {
      ...emptyIdArtifact,
      artifactId: "pa-valid",
      version: "v1",
    }
    rerender(<CoverPromptWorkbench templates={TEMPLATES} promptArtifact={recoveredArtifact} imagePort={mockPort} />)
    expect(document.querySelector('[data-cover-artifact-warning="true"]')).toBeNull()
    expect(document.querySelector('[data-cover-lineage="true"]')).toBeTruthy()
  })
})
