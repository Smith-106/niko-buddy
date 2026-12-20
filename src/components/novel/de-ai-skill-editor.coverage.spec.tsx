// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { act, fireEvent, render, screen, waitFor } from "@/test-helpers/component-test-utils"
import type { DeAiTieredOverrides, TieredDeAiCategory, TieredDeAiTier } from "@/lib/novel/de-ai"

const wiki = vi.hoisted(() => ({
  state: {
    project: { id: "p1", name: "Novel", path: "E:/Novel" } as {
      id: string
      name: string
      path: string
    } | null,
  },
}))

const fsMock = vi.hoisted(() => ({
  readFile: vi.fn(async () => "自定义去AI规则"),
  writeFileAtomic: vi.fn(async () => {}),
}))

const pathMock = vi.hoisted(() => ({
  join: vi.fn(async (...parts: string[]) => parts.join("/")),
}))

const overrideMocks = vi.hoisted(() => ({
  loadDeAiTieredOverrides: vi.fn<(projectPath: string) => Promise<DeAiTieredOverrides | null>>(
    async () => null,
  ),
  saveDeAiTieredOverrides: vi.fn<
    (projectPath: string, overrides: DeAiTieredOverrides) => Promise<void>
  >(async () => {}),
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: (selector: (s: typeof wiki.state) => unknown) => selector(wiki.state),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: fsMock.readFile,
    writeFileAtomic: fsMock.writeFileAtomic,
  }
})

vi.mock("@tauri-apps/api/path", () => ({
  join: pathMock.join,
}))

vi.mock("@/lib/novel/de-ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/de-ai")>()
  return {
    ...actual,
    loadDeAiTieredOverrides: (projectPath: string) =>
      overrideMocks.loadDeAiTieredOverrides(projectPath),
    saveDeAiTieredOverrides: (projectPath: string, overrides: DeAiTieredOverrides) =>
      overrideMocks.saveDeAiTieredOverrides(projectPath, overrides),
  }
})

import { DeAiSkillEditor } from "./de-ai-skill-editor"
import { TIERED_DEAI_TABLE, createEmptyDeAiTieredOverrides } from "@/lib/novel/de-ai"

function altTier(tier: TieredDeAiTier): TieredDeAiTier {
  if (tier === "1A") return "1B"
  if (tier === "1B") return "3"
  return "1A"
}

function altWeight(weight: number): number {
  return weight >= 0.5 ? 0.2 : 0.8
}

async function renderAndOpenTiered() {
  const utils = render(<DeAiSkillEditor />)
  await screen.findByRole("textbox")
  fireEvent.click(screen.getByText("结构化分级"))
  await screen.findByTestId("deai-add-term-form")
  return utils
}

beforeEach(() => {
  vi.clearAllMocks()
  wiki.state.project = { id: "p1", name: "Novel", path: "E:/Novel" }
  fsMock.readFile.mockResolvedValue("自定义去AI规则")
  fsMock.writeFileAtomic.mockResolvedValue(undefined)
  pathMock.join.mockImplementation(async (...parts: string[]) => parts.join("/"))
  overrideMocks.loadDeAiTieredOverrides.mockResolvedValue(null)
  overrideMocks.saveDeAiTieredOverrides.mockResolvedValue(undefined)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe("DeAiSkillEditor coverage", () => {
  it("loads persisted overrides (disabled, tier override, custom built-in overrides, new custom active & disabled)", async () => {
    const e0 = TIERED_DEAI_TABLE[0]
    const e1 = TIERED_DEAI_TABLE[1]
    const e2 = TIERED_DEAI_TABLE[2]
    const e3 = TIERED_DEAI_TABLE[3]
    const e4 = TIERED_DEAI_TABLE[4]
    const baseOverrides = createEmptyDeAiTieredOverrides()

    overrideMocks.loadDeAiTieredOverrides.mockResolvedValue({
      ...baseOverrides,
      disabledTerms: [e0.term, "自定义已禁用"],
      tierOverrides: {
        [e1.term]: altTier(e1.tier),
      },
      customEntries: [
        {
          term: e2.term,
          tier: altTier(e2.tier),
          category: e2.category,
          weight: altWeight(e2.weight),
          suggestion: "自定义改写二",
        },
        {
          term: e3.term,
          tier: e3.tier,
          category: e3.category,
          weight: altWeight(e3.weight),
          suggestion: e3.suggestion,
        },
        {
          term: e4.term,
          tier: e4.tier,
          category: e4.category,
          weight: e4.weight,
          suggestion: `${e4.suggestion}-微调`,
        },
        {
          term: "自定义禁词甲",
          tier: "1A",
          category: "AI特征词" as TieredDeAiCategory,
          weight: 0.9,
          suggestion: "删去",
        },
        {
          term: "自定义已禁用",
          tier: "3",
          category: "AI特征词" as TieredDeAiCategory,
          weight: 0.4,
          suggestion: "改为动作",
        },
      ],
    })

    const { container } = await renderAndOpenTiered()

    await waitFor(() => {
      expect(screen.getByText("自定义 +2")).toBeInTheDocument()
      expect(screen.getByText("已豁免 2")).toBeInTheDocument()
    })

    // Built-in disabled row shows line-through and restore button
    const disabledBtn = screen.getByTestId(`deai-toggle-disabled-${e0.term}`)
    expect(disabledBtn.textContent).toBe("恢复")
    const firstRow = disabledBtn.closest("tr")
    expect(firstRow?.className).toContain("opacity-55")
    expect(firstRow?.querySelector("td")?.className).toContain("line-through")

    // Custom entry renders badge and delete button; removing deletes only the custom row
    expect(screen.getByTestId("deai-remove-custom-自定义禁词甲")).toBeInTheDocument()
    expect(screen.queryByTestId(`deai-remove-custom-${e2.term}`)).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("deai-remove-custom-自定义禁词甲"))
    expect(screen.queryByTestId("deai-remove-custom-自定义禁词甲")).not.toBeInTheDocument()
    expect(screen.getByText("自定义 +1")).toBeInTheDocument()

    // Toggle built-in disabled off -> 恢复 becomes 豁免; toggle again -> 恢复
    fireEvent.click(screen.getByTestId(`deai-toggle-disabled-${e0.term}`))
    expect(screen.getByTestId(`deai-toggle-disabled-${e0.term}`).textContent).toBe("豁免")
    expect(screen.getByText("已豁免 1")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId(`deai-toggle-disabled-${e0.term}`))
    expect(screen.getByTestId(`deai-toggle-disabled-${e0.term}`).textContent).toBe("恢复")
    expect(container.querySelectorAll("tbody tr").length).toBe(TIERED_DEAI_TABLE.length + 1)
  })

  it("validates empty/duplicate terms and adds custom terms with default & explicit fields", async () => {
    const { container } = await renderAndOpenTiered()
    const form = screen.getByTestId("deai-add-term-form")
    const termInput = screen.getByTestId("deai-new-term-input")
    const tierSelect = screen.getByTestId("deai-new-tier-select")
    const suggestionInput = screen.getByTestId("deai-new-suggestion-input")
    const addBtn = screen.getByTestId("deai-add-term-btn")
    const formInputs = form.querySelectorAll("input")
    const categoryInput = formInputs[1] as HTMLInputElement
    const weightInput = formInputs[2] as HTMLInputElement

    vi.useFakeTimers()

    // Empty term guard + 2s clear
    fireEvent.change(termInput, { target: { value: "   " } })
    fireEvent.click(addBtn)
    expect(screen.getByText("请输入要新增的禁用词/短语")).toBeInTheDocument()
    act(() => {
      vi.advanceTimersByTime(2000)
    })
    expect(screen.queryByText("请输入要新增的禁用词/短语")).not.toBeInTheDocument()

    // Duplicate term guard + 2s clear
    const existing = TIERED_DEAI_TABLE[0].term
    fireEvent.change(termInput, { target: { value: existing } })
    fireEvent.click(addBtn)
    expect(screen.getByText(`词条「${existing}」已存在`)).toBeInTheDocument()
    act(() => {
      vi.advanceTimersByTime(2000)
    })
    expect(screen.queryByText(`词条「${existing}」已存在`)).not.toBeInTheDocument()

    // Add with blank category, blank suggestion, and NaN weight -> fallback defaults
    fireEvent.change(termInput, { target: { value: "新词默认" } })
    fireEvent.change(categoryInput, { target: { value: "   " } })
    fireEvent.change(weightInput, { target: { value: "" } })
    fireEvent.change(suggestionInput, { target: { value: "  " } })
    fireEvent.click(addBtn)

    expect(screen.getByText("已添加词条「新词默认」，点击保存后生效")).toBeInTheDocument()
    const firstRowCells = container.querySelectorAll("tbody tr:first-child td")
    expect(firstRowCells[0]?.textContent).toContain("新词默认")
    expect(firstRowCells[2]?.textContent).toBe("AI特征词")
    expect(firstRowCells[3]?.textContent).toContain("0.0")
    expect((firstRowCells[4]?.querySelector("input") as HTMLInputElement).value).toBe(
      "删掉或改写为具体动作与感官描写",
    )
    act(() => {
      vi.advanceTimersByTime(2500)
    })
    expect(screen.queryByText("已添加词条「新词默认」，点击保存后生效")).not.toBeInTheDocument()

    // Add with explicit tier, category, valid weight, and custom suggestion
    fireEvent.change(termInput, { target: { value: "新词显式" } })
    fireEvent.change(tierSelect, { target: { value: "1B" } })
    fireEvent.change(categoryInput, { target: { value: "模板腔" } })
    fireEvent.change(weightInput, { target: { value: "0.7" } })
    fireEvent.change(suggestionInput, { target: { value: "改用具体动作" } })
    fireEvent.click(addBtn)

    const topRowCells = container.querySelectorAll("tbody tr:first-child td")
    expect(topRowCells[0]?.textContent).toContain("新词显式")
    expect((topRowCells[1]?.querySelector("select") as HTMLSelectElement).value).toBe("1B")
    expect(topRowCells[2]?.textContent).toBe("模板腔")
    expect(topRowCells[3]?.textContent).toContain("0.7")
    expect((topRowCells[4]?.querySelector("input") as HTMLInputElement).value).toBe("改用具体动作")
  })

  it("saves tiered overrides (pending button label, payload serialization, dirty reset, and timeout)", async () => {
    let resolveSave!: () => void
    overrideMocks.saveDeAiTieredOverrides.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve
        }),
    )

    const { container } = await renderAndOpenTiered()

    // Add a custom term
    fireEvent.change(screen.getByTestId("deai-new-term-input"), { target: { value: "自定义待存" } })
    fireEvent.click(screen.getByTestId("deai-add-term-btn"))

    // Row 0 is custom; rows 1..4 are built-in 0..3
    const rows = container.querySelectorAll("tbody tr")
    const e0 = TIERED_DEAI_TABLE[0]
    const e1 = TIERED_DEAI_TABLE[1]
    const e2 = TIERED_DEAI_TABLE[2]
    const e3 = TIERED_DEAI_TABLE[3]

    // Disable built-in 0
    fireEvent.click(screen.getByTestId(`deai-toggle-disabled-${e0.term}`))
    // Change tier only on built-in 1
    fireEvent.change(rows[2]!.querySelector("select")!, { target: { value: altTier(e1.tier) } })
    // Change weight on built-in 2
    fireEvent.change(rows[3]!.querySelector('input[type="range"]')!, {
      target: { value: String(altWeight(e2.weight)) },
    })
    // Change suggestion only on built-in 3
    fireEvent.change(rows[4]!.querySelector("td:last-child input")!, {
      target: { value: "仅改建议" },
    })

    expect(screen.getByText("(5改)")).toBeInTheDocument()

    vi.useFakeTimers()
    fireEvent.click(screen.getByTestId("deai-save-table-btn"))

    expect(screen.getByTestId("deai-save-table-btn")).toBeDisabled()
    expect(screen.getByTestId("deai-save-table-btn").textContent).toBe("保存中...")

    await act(async () => {
      resolveSave()
      for (let i = 0; i < 6; i++) await Promise.resolve()
    })

    expect(overrideMocks.saveDeAiTieredOverrides).toHaveBeenCalledTimes(1)
    const [savedPath, payload] = overrideMocks.saveDeAiTieredOverrides.mock.calls[0]!
    expect(savedPath).toBe("E:/Novel")
    expect(payload.disabledTerms).toEqual([e0.term])
    expect(payload.tierOverrides).toEqual({ [e1.term]: altTier(e1.tier) })
    const customTerms = payload.customEntries.map((c) => c.term)
    expect(customTerms).toContain("自定义待存")
    expect(customTerms).toContain(e2.term)
    expect(customTerms).toContain(e3.term)
    expect(screen.queryByText(/\(\d+改\)/)).not.toBeInTheDocument()
    expect(screen.getByText("分级表覆盖已保存并生效")).toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(2500)
    })
    expect(screen.queryByText("分级表覆盖已保存并生效")).not.toBeInTheDocument()
  })

  it("handles save failure, reset save rejection, and reset without an open project", async () => {
    overrideMocks.saveDeAiTieredOverrides.mockRejectedValueOnce(new Error("disk full"))
    const { unmount } = await renderAndOpenTiered()

    fireEvent.click(screen.getByTestId("deai-save-table-btn"))
    expect(await screen.findByText("分级表保存失败，请稍后重试")).toBeInTheDocument()

    // Reset with project open when save rejects (caught & logged without unhandled rejection)
    overrideMocks.saveDeAiTieredOverrides.mockRejectedValueOnce(new Error("reset io fail"))
    fireEvent.click(screen.getByText("重置分级表"))
    expect(screen.getByText("已重置分级表为默认")).toBeInTheDocument()
    await waitFor(() => {
      expect(overrideMocks.saveDeAiTieredOverrides).toHaveBeenCalledTimes(2)
    })
    unmount()

    // Reset when no project is open skips saveDeAiTieredOverrides
    wiki.state.project = null
    overrideMocks.saveDeAiTieredOverrides.mockClear()
    render(<DeAiSkillEditor />)
    fireEvent.click(screen.getByText("结构化分级"))
    expect(screen.getByTestId("deai-save-table-btn")).toBeDisabled()
    fireEvent.click(screen.getByText("重置分级表"))
    expect(overrideMocks.saveDeAiTieredOverrides).not.toHaveBeenCalled()
    expect(screen.getByText("已重置分级表为默认")).toBeInTheDocument()
  })
})
