/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { MainControlStep } from "@/lib/novel/control-plane"
import {
  ChapterDraftPendingApproval,
  resolvePendingApprovalSummary,
  resolvePendingApprovalTargetPath,
} from "./chapter-draft-pending-approval"

afterEach(() => cleanup())

function makeStep(overrides: Partial<MainControlStep> = {}): MainControlStep {
  return {
    callId: "call-cov-1",
    name: "custom_write_tool",
    params: {},
    status: "approval_required",
    at: 2000,
    ...overrides,
  }
}

describe("chapter-draft-pending-approval coverage", () => {
  it("resolves target paths across result fallback, character_upsert, paramPath, outline, draft_create, and default", () => {
    expect(
      resolvePendingApprovalTargetPath(
        makeStep({ preview: undefined, result: "Target file: wiki\\chapters\\ch1.md" }),
      ),
    ).toBe("wiki/chapters/ch1.md")

    expect(
      resolvePendingApprovalTargetPath(
        makeStep({ preview: "Target file:    ", name: "write_outline_node" }),
      ),
    ).toBe(".novel/outline.json")

    expect(
      resolvePendingApprovalTargetPath(
        makeStep({ name: "character_upsert", params: { name: 123, characterName: "   " } }),
      ),
    ).toBe("wiki/entities/characters/character.md")

    expect(
      resolvePendingApprovalTargetPath(
        makeStep({ name: "character_upsert", params: { title: '林<晚>:"/\\|?*晴' } }),
      ),
    ).toBe("wiki/entities/characters/林_晚_晴.md")

    expect(
      resolvePendingApprovalTargetPath(
        makeStep({ name: "generic_tool", params: { filePath: "wiki\\concepts\\realm.md" } }),
      ),
    ).toBe("wiki/concepts/realm.md")

    expect(
      resolvePendingApprovalTargetPath(
        makeStep({ name: "draft_create", params: { chapter_number: 12 } }),
      ),
    ).toBe(".qm-drafts/ch12.md")

    expect(
      resolvePendingApprovalTargetPath(
        makeStep({ name: "write_chapter", params: { chapterNumber: Number.NaN, chapterId: "arc1/ch3" } }),
      ),
    ).toBe(".qm-drafts/arc1_ch3.md")

    expect(
      resolvePendingApprovalTargetPath(
        makeStep({ name: "draft_create", params: { chapterNumber: Number.POSITIVE_INFINITY } }),
      ),
    ).toBe(".qm-drafts/pending-draft.md")

    expect(
      resolvePendingApprovalTargetPath(
        makeStep({ name: "unmapped_tool", params: {} }),
      ),
    ).toBe("unmapped_tool")
  })

  it("builds summaries for truncated preview, empty params, primitive/array/object values, and >360 formatted params", () => {
    const longPreview = "摘".repeat(380)
    const truncatedPreview = resolvePendingApprovalSummary(makeStep({ preview: longPreview }))
    expect(truncatedPreview.length).toBe(360)
    expect(truncatedPreview.endsWith("...")).toBe(true)

    expect(
      resolvePendingApprovalSummary(
        makeStep({ name: "empty_tool", preview: "   ", params: { skip: undefined } }),
      ),
    ).toBe("empty_tool")

    const longString = "文".repeat(95)
    const mixedSummary = resolvePendingApprovalSummary(
      makeStep({
        params: {
          text: `  ${longString}  `,
          count: 42,
          flag: true,
          tags: ["a", "b", "c"],
          ignoredFifth: "should-slice",
        },
      }),
    )
    expect(mixedSummary).toContain(`text: ${"文".repeat(77)}...`)
    expect(mixedSummary).toContain("count: 42")
    expect(mixedSummary).toContain("flag: true")
    expect(mixedSummary).toContain("tags: [3]")
    expect(mixedSummary).not.toContain("ignoredFifth")

    const objSummary = resolvePendingApprovalSummary(
      makeStep({
        params: {
          meta: { nested: 1 },
          emptyObj: null,
          shortStr: "a\nb\tc",
        },
      }),
    )
    expect(objSummary).toBe("meta: {...} | emptyObj: {...} | shortStr: a b c")

    const wideKeyA = "k".repeat(40) + "a"
    const wideKeyB = "k".repeat(40) + "b"
    const wideKeyC = "k".repeat(40) + "c"
    const wideKeyD = "k".repeat(40) + "d"
    const val78 = "x".repeat(78)
    const hugeFormatted = resolvePendingApprovalSummary(
      makeStep({
        params: {
          [wideKeyA]: val78,
          [wideKeyB]: val78,
          [wideKeyC]: val78,
          [wideKeyD]: val78,
        },
      }),
    )
    expect(hugeFormatted.length).toBe(360)
    expect(hugeFormatted.endsWith("...")).toBe(true)
  })

  it("renders approval list with non-matching busyCallId disabling buttons while preserving default label", () => {
    const onApprove = vi.fn()
    const onReject = vi.fn()
    const step = makeStep({
      callId: "c-other",
      name: "draft_create",
      params: { chapterId: "prologue", draft: true },
    })

    const { rerender } = render(
      <ChapterDraftPendingApproval
        steps={[step]}
        busyCallId="different-id"
        onApprove={onApprove}
        onReject={onReject}
      />,
    )

    const confirmBtn = screen.getByTestId("pending-approval-confirm-c-other") as HTMLButtonElement
    expect(confirmBtn.disabled).toBe(true)
    expect(confirmBtn.textContent).toContain("确认写入")
    expect(screen.getByTestId("pending-approval-target-c-other").textContent).toBe(".qm-drafts/prologue.md")

    rerender(
      <ChapterDraftPendingApproval steps={[step]} onApprove={onApprove} onReject={onReject} />,
    )
    fireEvent.click(screen.getByTestId("pending-approval-confirm-c-other"))
    fireEvent.click(screen.getByTestId("pending-approval-reject-c-other"))
    expect(onApprove).toHaveBeenCalledWith(step)
    expect(onReject).toHaveBeenCalledWith(step)
  })
})
