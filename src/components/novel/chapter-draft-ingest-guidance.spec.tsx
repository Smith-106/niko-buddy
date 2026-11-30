// @vitest-environment jsdom
// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import * as jestDomMatchers from "@testing-library/jest-dom/matchers"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen } from "@/test-helpers/component-test-utils"

expect.extend(jestDomMatchers)

import { ChapterDraftIngestGuidance } from "./chapter-draft-ingest-guidance"

afterEach(() => {
  cleanup()
})

describe("ChapterDraftIngestGuidance", () => {
  it("renders guidance and both actionable recovery controls ONLY when ingestStatus is skipped-no-model", () => {
    const onOpenExtractSettings = vi.fn()
    const onOpenSnapshotIngest = vi.fn()

    render(
      <ChapterDraftIngestGuidance
        ingestStatus="skipped-no-model"
        onOpenExtractSettings={onOpenExtractSettings}
        onOpenSnapshotIngest={onOpenSnapshotIngest}
      />,
    )

    const root = screen.getByTestId("chapter-draft-ingest-guidance")
    expect(root).toBeInTheDocument()
    expect(root).toHaveAttribute("id", "chapter-draft-ingest-guidance")
    expect(screen.queryByRole("alert")).toBeNull()

    const settingsBtn = screen.getByTestId("chapter-draft-open-extract-settings")
    expect(settingsBtn).toHaveAttribute("id", "chapter-draft-open-extract-settings")
    const ingestBtn = screen.getByTestId("chapter-draft-open-snapshot-ingest")
    expect(ingestBtn).toHaveAttribute("id", "chapter-draft-open-snapshot-ingest")

    fireEvent.click(settingsBtn)
    fireEvent.click(ingestBtn)
    expect(onOpenExtractSettings).toHaveBeenCalledTimes(1)
    expect(onOpenSnapshotIngest).toHaveBeenCalledTimes(1)
  })

  it.each([
    "ok",
    "ingested",
    "skipped",
    "skipped-config",
    "skipped-not-final",
    "pending",
    "partial",
    "failed",
    "",
    null,
    undefined,
  ])("renders null for non-skipped-no-model ingestStatus=%p", (ingestStatus) => {
    const { container } = render(
      <ChapterDraftIngestGuidance
        ingestStatus={ingestStatus}
        onOpenExtractSettings={vi.fn()}
        onOpenSnapshotIngest={vi.fn()}
      />,
    )

    expect(container.firstChild).toBeNull()
    expect(screen.queryByTestId("chapter-draft-ingest-guidance")).toBeNull()
    expect(screen.queryByTestId("chapter-draft-open-extract-settings")).toBeNull()
    expect(screen.queryByTestId("chapter-draft-open-snapshot-ingest")).toBeNull()
  })

  it("degrades cleanly without dead buttons when optional callbacks are omitted or partially supplied", () => {
    const { rerender } = render(<ChapterDraftIngestGuidance ingestStatus="skipped-no-model" />)

    expect(screen.getByTestId("chapter-draft-ingest-guidance")).toBeInTheDocument()
    expect(screen.getByTestId("chapter-draft-ingest-guidance-fallback")).toBeInTheDocument()
    expect(screen.queryByTestId("chapter-draft-open-extract-settings")).toBeNull()
    expect(screen.queryByTestId("chapter-draft-open-snapshot-ingest")).toBeNull()

    const onOpenExtractSettings = vi.fn()
    rerender(
      <ChapterDraftIngestGuidance
        ingestStatus="skipped-no-model"
        onOpenExtractSettings={onOpenExtractSettings}
      />,
    )
    expect(screen.getByTestId("chapter-draft-open-extract-settings")).toBeInTheDocument()
    expect(screen.queryByTestId("chapter-draft-open-snapshot-ingest")).toBeNull()
    expect(screen.queryByTestId("chapter-draft-ingest-guidance-fallback")).toBeNull()
    fireEvent.click(screen.getByTestId("chapter-draft-open-extract-settings"))
    expect(onOpenExtractSettings).toHaveBeenCalledTimes(1)

    const onOpenSnapshotIngest = vi.fn()
    rerender(
      <ChapterDraftIngestGuidance
        ingestStatus="skipped-no-model"
        onOpenSnapshotIngest={onOpenSnapshotIngest}
      />,
    )
    expect(screen.queryByTestId("chapter-draft-open-extract-settings")).toBeNull()
    expect(screen.getByTestId("chapter-draft-open-snapshot-ingest")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("chapter-draft-open-snapshot-ingest"))
    expect(onOpenSnapshotIngest).toHaveBeenCalledTimes(1)
  })
})
