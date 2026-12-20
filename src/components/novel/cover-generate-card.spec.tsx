/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { loadRunEventLedgerStore, type RunEventLedgerStoreDeps } from "@/lib/novel/pipeline"
import { computePromptTemplateHash, type PromptArtifact } from "@/lib/novel/skills"
import { VISUAL_APPLIES_TO } from "@/lib/novel/tools"
import { logger } from "@/lib/utils"
import { CoverGenerateCard } from "./cover-generate-card"

const mocks = vi.hoisted(() => ({
  t: vi.fn((k: string): string | undefined => k),
  projectPath: "/p/book" as string | null,
  generate: vi.fn(async () => new Uint8Array([1, 2, 3])),
}))

const fsMock = vi.hoisted(() => ({
  fileExists: vi.fn<(path: string) => Promise<boolean>>(async () => false),
  createDirectory: vi.fn<(path: string) => Promise<void>>(async () => undefined),
  writeFile: vi.fn<(path: string, contents: string) => Promise<void>>(async () => undefined),
  readFile: vi.fn<(path: string) => Promise<string>>(async () => {
    throw new Error("ENOENT")
  }),
  writeFileAtomic: vi.fn<(path: string, contents: string) => Promise<void>>(async () => undefined),
}))

const historyMock = vi.hoisted(() => ({
  saveGenerationHistoryEntry: vi.fn(async () => ({ id: "x" })),
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: mocks.t }),
}))
vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: (selector: (s: { project: { path: string } | null }) => unknown) =>
      selector({ project: mocks.projectPath === null ? null : { path: mocks.projectPath } }),
  }
})
vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    fileExists: fsMock.fileExists,
    createDirectory: fsMock.createDirectory,
    writeFile: fsMock.writeFile,
    readFile: fsMock.readFile,
    writeFileAtomic: fsMock.writeFileAtomic,
  }
})
vi.mock("@/lib/novel/review/generation-history", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/review/generation-history")>()
  return {
    ...actual,
    saveGenerationHistoryEntry: historyMock.saveGenerationHistoryEntry,
  }
})

function memoryLedgerDeps(files: Map<string, string>): RunEventLedgerStoreDeps {
  return {
    readText: async (path) => files.get(path) ?? null,
    appendText: async (path, text) => {
      files.set(path, (files.get(path) ?? "") + text)
    },
  }
}

const meta = { title: "雾都", genre: "悬疑", protagonistBrief: "侦探", tone: "冷峻", keyImagery: ["雾", "巷"] }

describe("CoverGenerateCard", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.t.mockImplementation((k: string) => k)
    mocks.projectPath = "/p/book"
    mocks.generate.mockResolvedValue(new Uint8Array([1, 2, 3]))
    fsMock.fileExists.mockResolvedValue(false)
    fsMock.createDirectory.mockResolvedValue(undefined)
    fsMock.writeFile.mockResolvedValue(undefined)
    fsMock.readFile.mockRejectedValue(new Error("ENOENT"))
    fsMock.writeFileAtomic.mockResolvedValue(undefined)
    historyMock.saveGenerationHistoryEntry.mockResolvedValue({ id: "x" })
  })
  afterEach(() => {
    vi.restoreAllMocks()
    cleanup()
  })

  it("未注入 port 时优雅降级（按钮禁用 + 提示）", () => {
    render(<CoverGenerateCard meta={meta} />)
    expect(screen.getByTestId("cover-generate-card")).toBeTruthy()
    expect(screen.getByText("novel.coverGen.noPort")).toBeTruthy()
  })

  it("注入 port 后生成（runCoverImageGeneration 接线 + 幂等路径）", async () => {
    render(<CoverGenerateCard meta={meta} port={{ generate: mocks.generate }} />)
    fireEvent.click(screen.getByText("novel.coverGen.generate"))
    expect(await screen.findByText(/generated|skipped|failed/)).toBeTruthy()
  })

  it("生成成功：构建视觉血缘并落账 stage 事件（buildVisualLineage + visualLineageEvents）", async () => {
    const files = new Map<string, string>()
    const deps = memoryLedgerDeps(files)
    const fixedNow = () => new Date("2026-12-01T00:00:00.000Z")

    render(
      <CoverGenerateCard
        meta={meta}
        port={{ generate: mocks.generate }}
        ledgerDeps={deps}
        now={fixedNow}
      />,
    )
    fireEvent.click(screen.getByText("novel.coverGen.generate"))

    expect(await screen.findByText(/generated/)).toBeTruthy()
    const lineageEl = await screen.findByTestId("cover-visual-lineage")
    expect(lineageEl.textContent).toContain("visual:雾都-cover.png")
    expect(lineageEl.textContent).toContain("prompt:cover-brief@v1")
    expect(lineageEl.textContent).toContain("entry:雾")
    expect(lineageEl.textContent).toContain("entry:巷")

    const ledger = await loadRunEventLedgerStore(deps, "/p/book")
    expect(ledger.events).toHaveLength(1)
    expect(ledger.events[0]).toMatchObject({
      kind: "stage",
      ts: "2026-12-01T00:00:00.000Z",
      evidenceRefs: ["visual:雾都-cover.png", "prompt:cover-brief@v1", "entry:雾", "entry:巷"],
      payload: {
        visualLineage: true,
        count: 1,
        assets: [
          {
            assetId: "雾都-cover.png",
            promptArtifactId: "cover-brief",
            promptArtifactVersion: "v1",
            sourceEntryIds: ["雾", "巷"],
          },
        ],
      },
    })
  })

  it("透传有效 promptArtifact（module:visual）、sourceEntryIds、promptOverride 与 aspect=square", async () => {
    const files = new Map<string, string>()
    const deps = memoryLedgerDeps(files)
    const artifact: PromptArtifact = {
      artifactId: "pa-cover-custom",
      version: "v3",
      template: "自定义模板 {{title}}",
      vars: ["title"],
      appliesTo: VISUAL_APPLIES_TO,
      contentHash: computePromptTemplateHash("自定义模板 {{title}}"),
      testRefs: [],
    }

    render(
      <CoverGenerateCard
        meta={meta}
        aspect="square"
        promptOverride="覆盖提示词"
        promptArtifact={artifact}
        sourceEntryIds={["  ", "world-sample-7", "arch-hero"]}
        port={{ generate: mocks.generate }}
        ledgerDeps={deps}
      />,
    )
    fireEvent.click(screen.getByText("novel.coverGen.generate"))

    await screen.findByTestId("cover-visual-lineage")
    expect(mocks.generate).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: "覆盖提示词", width: 1024, height: 1024 }),
    )
    const ledger = await loadRunEventLedgerStore(deps, "/p/book")
    expect(ledger.events[0]?.evidenceRefs).toEqual([
      "visual:雾都-cover.png",
      "prompt:pa-cover-custom@v3",
      "entry:world-sample-7",
      "entry:arch-hero",
    ])
  })

  it("未传 promptArtifact 时支持透传 promptArtifactId 与 promptArtifactVersion", async () => {
    const files = new Map<string, string>()
    const deps = memoryLedgerDeps(files)

    render(
      <CoverGenerateCard
        meta={meta}
        promptArtifactId="pa-inline-cover"
        promptArtifactVersion="v7"
        port={{ generate: mocks.generate }}
        ledgerDeps={deps}
      />,
    )
    fireEvent.click(screen.getByText("novel.coverGen.generate"))

    const lineageEl = await screen.findByTestId("cover-visual-lineage")
    expect(lineageEl.textContent).toContain("prompt:pa-inline-cover@v7")
  })

  it("挂错面的 promptArtifact（appliesTo 非 module:visual）触发 assertVisualAppliesTo 失败并阻断生成", async () => {
    const files = new Map<string, string>()
    const deps = memoryLedgerDeps(files)
    const wrongArtifact: PromptArtifact = {
      artifactId: "prompt-gate-wrong",
      version: "v1",
      template: "x",
      vars: [],
      appliesTo: "gate:consistency",
      contentHash: computePromptTemplateHash("x"),
      testRefs: [],
    }

    render(
      <CoverGenerateCard
        meta={meta}
        promptArtifact={wrongArtifact}
        port={{ generate: mocks.generate }}
        ledgerDeps={deps}
      />,
    )
    fireEvent.click(screen.getByText("novel.coverGen.generate"))

    const notice = await screen.findByText(/module:visual/)
    expect(notice.textContent).toContain("novel.coverGen.failed")
    expect(mocks.generate).not.toHaveBeenCalled()
    expect(historyMock.saveGenerationHistoryEntry).not.toHaveBeenCalled()
    expect(screen.queryByTestId("cover-visual-lineage")).toBeNull()
    const ledger = await loadRunEventLedgerStore(deps, "/p/book")
    expect(ledger.events).toHaveLength(0)
  })

  it("sourceEntryIds、keyImagery 与 title 均为空时回退 cover-meta:untitled", async () => {
    const files = new Map<string, string>()
    const deps = memoryLedgerDeps(files)

    render(
      <CoverGenerateCard
        meta={{ title: "", genre: "悬疑", protagonistBrief: "", tone: "冷峻", keyImagery: [] }}
        sourceEntryIds={["  "]}
        port={{ generate: mocks.generate }}
        ledgerDeps={deps}
      />,
    )
    fireEvent.click(screen.getByText("novel.coverGen.generate"))

    const lineageEl = await screen.findByTestId("cover-visual-lineage")
    expect(lineageEl.textContent).toContain("visual:untitled-cover.png")
    expect(lineageEl.textContent).toContain("entry:cover-meta:untitled")
  })

  it("幂等 skipped 路径：不重复写入 snapshot-cover 历史，也不重复落账视觉血缘", async () => {
    fsMock.fileExists.mockResolvedValueOnce(true)
    const files = new Map<string, string>()
    const deps = memoryLedgerDeps(files)

    render(
      <CoverGenerateCard
        meta={meta}
        port={{ generate: mocks.generate }}
        ledgerDeps={deps}
      />,
    )
    fireEvent.click(screen.getByText("novel.coverGen.generate"))

    expect(await screen.findByText(/skipped/)).toBeTruthy()
    expect(mocks.generate).not.toHaveBeenCalled()
    expect(historyMock.saveGenerationHistoryEntry).not.toHaveBeenCalled()
    expect(screen.queryByTestId("cover-visual-lineage")).toBeNull()
    const ledger = await loadRunEventLedgerStore(deps, "/p/book")
    expect(ledger.events).toHaveLength(0)
  })

  it("生图失败（result.ok=false）不记录历史且不落账视觉血缘", async () => {
    mocks.generate.mockRejectedValueOnce(new Error("gpu timeout"))
    const files = new Map<string, string>()
    const deps = memoryLedgerDeps(files)

    render(
      <CoverGenerateCard
        meta={meta}
        port={{ generate: mocks.generate }}
        ledgerDeps={deps}
      />,
    )
    fireEvent.click(screen.getByText("novel.coverGen.generate"))

    expect(await screen.findByText(/failed.*gpu timeout/)).toBeTruthy()
    expect(historyMock.saveGenerationHistoryEntry).not.toHaveBeenCalled()
    expect(screen.queryByTestId("cover-visual-lineage")).toBeNull()
    const ledger = await loadRunEventLedgerStore(deps, "/p/book")
    expect(ledger.events).toHaveLength(0)
  })

  it("血缘账本落盘失败非致命：logger.warn 记录告警且不阻断生成结果提示", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    const failingDeps: RunEventLedgerStoreDeps = {
      readText: async () => null,
      appendText: async () => {
        throw new Error("ledger disk error")
      },
    }

    render(
      <CoverGenerateCard
        meta={meta}
        port={{ generate: mocks.generate }}
        ledgerDeps={failingDeps}
      />,
    )
    fireEvent.click(screen.getByText("novel.coverGen.generate"))

    expect(await screen.findByText(/generated/)).toBeTruthy()
    await waitFor(() => expect(warnSpy).toHaveBeenCalled())
    expect(warnSpy).toHaveBeenCalledWith(
      "CoverGenerateCard",
      "visual lineage ledger append failed (non-fatal)",
      { error: "ledger disk error" },
    )
    expect(screen.queryByTestId("cover-visual-lineage")).toBeNull()
  })

  it("history 写入抛错落入外层 catch 并回退默认失败文案", async () => {
    mocks.t.mockImplementation((k: string) => (k === "novel.coverGen.failed" ? undefined : k))
    historyMock.saveGenerationHistoryEntry.mockRejectedValueOnce(new Error("history disk full"))

    render(<CoverGenerateCard meta={meta} port={{ generate: mocks.generate }} />)
    fireEvent.click(screen.getByText("novel.coverGen.generate"))

    const notice = await screen.findByText(/封面生成失败/)
    expect(notice.textContent).toContain("history disk full")
  })

  it("落盘成功后 buildVisualLineage / visualLineageEvents 失败非致命：记 warn 且不误报封面生成失败", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    const files = new Map<string, string>()
    const deps = memoryLedgerDeps(files)

    render(
      <CoverGenerateCard
        meta={meta}
        promptArtifactVersion=""
        port={{ generate: mocks.generate }}
        ledgerDeps={deps}
        now={() => ({ toISOString: () => "" }) as unknown as Date}
      />,
    )
    fireEvent.click(screen.getByText("novel.coverGen.generate"))

    const notice = await screen.findByText(/generated/)
    expect(notice.textContent).not.toContain("封面生成失败")
    expect(notice.textContent).not.toContain("novel.coverGen.failed")
    expect(historyMock.saveGenerationHistoryEntry).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(warnSpy).toHaveBeenCalled())
    expect(warnSpy).toHaveBeenCalledWith(
      "CoverGenerateCard",
      "visual lineage ledger append failed (non-fatal)",
      expect.objectContaining({ error: expect.any(String) }),
    )
    expect(screen.queryByTestId("cover-visual-lineage")).toBeNull()
    const ledger = await loadRunEventLedgerStore(deps, "/p/book")
    expect(ledger.events).toHaveLength(0)
  })
})
