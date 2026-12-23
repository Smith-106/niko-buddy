// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"
import type { BookRules, StagedProhibitionRule } from "@/lib/novel/canon"
import { BookRulesStagedSection } from "./book-rules-staged-section"
import { BookRulesPanel } from "./book-rules-panel"

const novelMocks = vi.hoisted(() => ({
  loadBookRules: vi.fn(),
  saveBookRules: vi.fn(),
}))

vi.mock("@/lib/novel/canon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon")>()
  return {
    ...actual,
    loadBookRules: novelMocks.loadBookRules,
    saveBookRules: novelMocks.saveBookRules,
  }
})

describe("BookRulesStagedSection & BookRulesPanel staged rules integration (W2-4)", () => {
  beforeEach(() => {
    setupDomGlobals()
    novelMocks.loadBookRules.mockReset()
    novelMocks.saveBookRules.mockReset()
  })

  afterEach(() => {
    cleanup()
  })

  it("supports adding, patching chapter range/rule, handling duplicate IDs, and removing staged rules", () => {
    const onChange = vi.fn()
    const initial: StagedProhibitionRule[] = [
      { id: "staged-2", rule: "初始禁令", phaseLabel: "第一卷", fromChapter: 1, toChapter: 10 },
    ]
    const { rerender } = render(
      <BookRulesStagedSection items={initial} disabled={false} onChange={onChange} />,
    )

    // 新增时避开已存在的 staged-2
    fireEvent.click(screen.getByTestId("book-rules-staged-add"))
    expect(onChange).toHaveBeenLastCalledWith([
      initial[0],
      { id: "staged-3", rule: "", phaseLabel: "" },
    ])

    // 编辑各字段（含非法/清空章节号）
    fireEvent.change(screen.getByLabelText("阶段标签"), { target: { value: "第二卷" } })
    expect(onChange).toHaveBeenLastCalledWith([{ ...initial[0], phaseLabel: "第二卷" }])

    fireEvent.change(screen.getByLabelText("起始章"), { target: { value: "5" } })
    expect(onChange).toHaveBeenLastCalledWith([{ ...initial[0], fromChapter: 5 }])

    fireEvent.change(screen.getByLabelText("起始章"), { target: { value: "" } })
    expect(onChange).toHaveBeenLastCalledWith([{ ...initial[0], fromChapter: undefined }])

    fireEvent.change(screen.getByLabelText("结束章"), { target: { value: "0" } })
    expect(onChange).toHaveBeenLastCalledWith([{ ...initial[0], toChapter: undefined }])

    fireEvent.change(screen.getByLabelText("阶段红线内容"), { target: { value: "禁止泄露天机" } })
    expect(onChange).toHaveBeenLastCalledWith([{ ...initial[0], rule: "禁止泄露天机" }])

    // 删除
    fireEvent.click(screen.getByTestId("book-rules-staged-remove-0"))
    expect(onChange).toHaveBeenLastCalledWith([])

    // 覆盖 phaseLabel 为 undefined 的受控项回退
    rerender(<BookRulesStagedSection items={[{ id: "s-only", rule: "仅规则" }]} disabled={false} onChange={onChange} />)
    expect(screen.getByLabelText("阶段标签")).toHaveValue("")

    // 空状态展示
    rerender(<BookRulesStagedSection items={[]} disabled onChange={onChange} />)
    expect(screen.getByTestId("book-rules-staged-empty")).toBeInTheDocument()
    expect(screen.getByTestId("book-rules-staged-add")).toBeDisabled()
  })

  it("loads, edits, previews, and saves stagedProhibitions inside BookRulesPanel", async () => {
    novelMocks.loadBookRules.mockResolvedValueOnce({
      version: "1.1",
      prohibitions: [],
      allowedDeviations: [],
      stagedProhibitions: [
        { id: "s1", phaseLabel: "开篇", fromChapter: 1, toChapter: 20, rule: "不得突破筑基" },
      ],
    } satisfies BookRules)
    novelMocks.saveBookRules.mockResolvedValueOnce(undefined)

    render(<BookRulesPanel projectPath="/proj" />)
    expect(await screen.findByTestId("book-rules-staged-section")).toBeInTheDocument()
    expect(screen.getByDisplayValue("不得突破筑基")).toBeInTheDocument()
    expect(screen.getByText(/分阶段红线：\[开篇 · 第1-20章\] 不得突破筑基/)).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("book-rules-staged-add"))
    const ruleInputs = screen.getAllByLabelText("阶段红线内容")
    fireEvent.change(ruleInputs[1]!, { target: { value: "禁止提前公开真相" } })

    fireEvent.click(screen.getByTestId("book-rules-save"))
    await waitFor(() => expect(novelMocks.saveBookRules).toHaveBeenCalledTimes(1))
    const saved = novelMocks.saveBookRules.mock.calls[0]?.[1] as BookRules
    expect(saved.stagedProhibitions).toHaveLength(2)
    expect(saved.stagedProhibitions?.[1]?.rule).toBe("禁止提前公开真相")
  })
})
