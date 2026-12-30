// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { render, screen } from "@/test-helpers/component-test-utils"
import type {
  DraftArtifactEntry,
  ProductionChapterRecord,
  ProductionVolumeTarget,
} from "@/lib/novel/planning"
import { ProductionCockpitView } from "./production-cockpit-view"

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const DAY_MS = 86_400_000
const NOW_MS = Date.parse("2026-08-20T12:00:00.000Z")

const SAMPLE_CHAPTERS: ProductionChapterRecord[] = [
  {
    chapterNumber: 1,
    volumeNumber: 1,
    words: 4_000,
    status: "published",
    mtimeMs: NOW_MS - 3 * DAY_MS,
  },
  {
    chapterNumber: 2,
    volumeNumber: 1,
    words: 4_000,
    status: "published",
    mtimeMs: NOW_MS - 2 * DAY_MS,
  },
  {
    chapterNumber: 3,
    volumeNumber: 1,
    words: 8_000,
    status: "buffered",
    mtimeMs: NOW_MS - 1 * DAY_MS,
  },
  {
    chapterNumber: 4,
    volumeNumber: 2,
    words: 12_000,
    status: "buffered",
    mtimeMs: NOW_MS,
  },
]

const SAMPLE_VOLUMES: ProductionVolumeTarget[] = [
  { volumeNumber: 1, title: "Volume 1 Origin", targetWords: 20_000, plannedChapters: 5 },
  { volumeNumber: 2, title: "Volume 2 Storm", targetWords: 24_000, plannedChapters: 6 },
]

const SAMPLE_DRAFTS: DraftArtifactEntry[] = [
  {
    id: "stale_1",
    filePath: ".qm-drafts/ch03_alt_old.md",
    chapterNumber: 3,
    chapterName: "Ch03 Alt Draft",
    words: 3_100,
    mtimeMs: NOW_MS - 21 * DAY_MS,
    status: "draft",
  },
  {
    id: "fresh_1",
    filePath: ".qm-drafts/ch05_new.md",
    chapterNumber: 5,
    chapterName: "Ch05 Fresh Draft",
    words: 2_500,
    mtimeMs: NOW_MS - 2 * DAY_MS,
    status: "draft",
  },
]

describe("ProductionCockpitView (#145.1)", () => {
  it("renders runway KPIs, SVG charts, and updates runway alert level when daily target changes", async () => {
    const user = userEvent.setup()
    const onDailyTargetChange = vi.fn()

    render(
      <ProductionCockpitView
        chapters={SAMPLE_CHAPTERS}
        volumes={SAMPLE_VOLUMES}
        drafts={SAMPLE_DRAFTS}
        initialDailyTargetWords={4_000}
        initialWindowDays={7}
        nowMs={NOW_MS}
        onDailyTargetChange={onDailyTargetChange}
      />,
    )

    // 20,000 buffered / 4,000 = 5 days -> warning
    expect(screen.getByTestId("cockpit-runway-days")).toHaveTextContent("5")
    expect(screen.getByTestId("cockpit-runway-badge")).toHaveAttribute("data-alert-level", "warning")

    // Pure SVG daily output chart & volume burndown chart rendered
    expect(screen.getByTestId("cockpit-daily-output-svg")).toBeInTheDocument()
    expect(screen.getByTestId("cockpit-burndown-svg")).toBeInTheDocument()
    expect(screen.getByTestId("cockpit-burndown-ideal-line")).toBeInTheDocument()
    expect(screen.getByTestId("cockpit-burndown-actual-line")).toBeInTheDocument()

    // Switch volume tab to Volume 2
    await user.click(screen.getByTestId("cockpit-volume-tab-2"))
    expect(screen.getByTestId("cockpit-volume-tab-2")).toHaveAttribute("aria-pressed", "true")

    // Switch daily window to 14d
    await user.click(screen.getByTestId("cockpit-window-14"))
    expect(screen.getByTestId("cockpit-window-14")).toHaveAttribute("aria-pressed", "true")

    // Change daily target to 10,000 -> 20,000 / 10,000 = 2 days -> critical
    const input = screen.getByTestId("cockpit-daily-target-input")
    fireEvent.change(input, { target: { value: "10000" } })

    expect(onDailyTargetChange).toHaveBeenCalledWith(10_000)
    expect(screen.getByTestId("cockpit-runway-days")).toHaveTextContent("2")
    expect(screen.getByTestId("cockpit-runway-badge")).toHaveAttribute("data-alert-level", "critical")

    // Lower daily target to 2,000 -> 20,000 / 2,000 = 10 days -> healthy
    fireEvent.change(input, { target: { value: "2000" } })
    expect(screen.getByTestId("cockpit-runway-days")).toHaveTextContent("10")
    expect(screen.getByTestId("cockpit-runway-badge")).toHaveAttribute("data-alert-level", "healthy")
  })

  it("enforces explicit confirmation dialog before invoking archive callback and prevents accidental removal", async () => {
    const user = userEvent.setup()
    const onArchiveDraft = vi.fn(async () => {})

    render(
      <ProductionCockpitView
        chapters={SAMPLE_CHAPTERS}
        volumes={SAMPLE_VOLUMES}
        drafts={SAMPLE_DRAFTS}
        nowMs={NOW_MS}
        onArchiveDraft={onArchiveDraft}
      />,
    )

    // Only stale_1 appears; fresh_1 is excluded
    expect(screen.getByTestId("cockpit-stale-draft-stale_1")).toBeInTheDocument()
    expect(screen.queryByTestId("cockpit-stale-draft-fresh_1")).not.toBeInTheDocument()

    // Click archive -> opens confirmation dialog, callback NOT called yet
    await user.click(screen.getByTestId("cockpit-archive-btn-stale_1"))
    expect(screen.getByTestId("cockpit-archive-confirm-dialog")).toBeInTheDocument()
    expect(onArchiveDraft).not.toHaveBeenCalled()

    // Cancel confirmation -> callback still NOT called, item remains listed
    await user.click(screen.getByTestId("cockpit-archive-confirm-cancel"))
    await waitFor(() => {
      expect(screen.queryByTestId("cockpit-archive-confirm-dialog")).not.toBeInTheDocument()
    })
    expect(onArchiveDraft).not.toHaveBeenCalled()
    expect(screen.getByTestId("cockpit-stale-draft-stale_1")).toBeInTheDocument()

    // Re-open and explicitly confirm archive -> callback invoked once with artifact
    await user.click(screen.getByTestId("cockpit-archive-btn-stale_1"))
    await user.click(screen.getByTestId("cockpit-archive-confirm-submit"))

    await waitFor(() => {
      expect(onArchiveDraft).toHaveBeenCalledTimes(1)
    })
    expect(onArchiveDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "stale_1",
        filePath: ".qm-drafts/ch03_alt_old.md",
      }),
    )
    await waitFor(() => {
      expect(screen.queryByTestId("cockpit-stale-draft-stale_1")).not.toBeInTheDocument()
    })
    expect(screen.getByTestId("cockpit-archive-notice")).toBeInTheDocument()
  })

  it("logs warning and surfaces error notice without dropping item when archive callback rejects", async () => {
    const user = userEvent.setup()
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const onArchiveDraft = vi.fn(async () => {
      throw new Error("disk locked")
    })

    render(
      <ProductionCockpitView
        chapters={SAMPLE_CHAPTERS}
        drafts={SAMPLE_DRAFTS}
        nowMs={NOW_MS}
        onArchiveDraft={onArchiveDraft}
      />,
    )

    await user.click(screen.getByTestId("cockpit-archive-btn-stale_1"))
    await user.click(screen.getByTestId("cockpit-archive-confirm-submit"))

    await waitFor(() => {
      expect(screen.getByTestId("cockpit-archive-notice")).toHaveTextContent("disk locked")
    })
    expect(warnSpy).toHaveBeenCalled()
    expect(screen.getByTestId("cockpit-stale-draft-stale_1")).toBeInTheDocument()
  })

  it("keeps archive button disabled in read-only mode when no archive callback is provided", () => {
    render(
      <ProductionCockpitView
        chapters={SAMPLE_CHAPTERS}
        drafts={SAMPLE_DRAFTS}
        nowMs={NOW_MS}
      />,
    )

    expect(screen.getByTestId("cockpit-archive-btn-stale_1")).toBeDisabled()
  })
})
