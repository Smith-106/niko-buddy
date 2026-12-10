// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it } from "vitest"
import type { NovelSessionStatus } from "@/lib/novel/control-plane"
import { deriveWorkbenchStatusProjection } from "./workbench-status-projection"

describe("deriveWorkbenchStatusProjection", () => {
  it("returns no_project when no project is open", () => {
    const res = deriveWorkbenchStatusProjection({
      hasProject: false,
      status: null,
      chapterFileNames: [],
      loaded: true,
    })
    expect(res.stage).toBe("no_project")
    expect(res.chapterCount).toBe(0)
  })

  it("returns new_book when project has 0 formal chapters", () => {
    const res = deriveWorkbenchStatusProjection({
      hasProject: true,
      status: null,
      chapterFileNames: ["index.md", "README.md"],
      loaded: true,
    })
    expect(res.stage).toBe("new_book")
    expect(res.chapterCount).toBe(0)
  })

  it("returns imported_book when chapters exist without active serial status", () => {
    const res = deriveWorkbenchStatusProjection({
      hasProject: true,
      status: null,
      chapterFileNames: ["ch-001.md", "ch-002.md", "ch-012.md"],
      loaded: true,
    })
    expect(res.stage).toBe("imported_book")
    expect(res.chapterCount).toBe(3)
    expect(res.latestChapterNumber).toBe(12)
  })

  it("returns active_serial when chapters exist alongside status.json session signals", () => {
    const mockStatus = {
      status: "completed",
      current_task: { chapter_number: 15 },
      draft: { draft_status: "pending" },
      book_optimization: { runId: "opt-1" },
    } as unknown as NovelSessionStatus
    const res = deriveWorkbenchStatusProjection({
      hasProject: true,
      status: mockStatus,
      chapterFileNames: ["ch-001.md", "ch-014.md"],
      loaded: true,
    })
    expect(res.stage).toBe("active_serial")
    expect(res.chapterCount).toBe(2)
    expect(res.latestChapterNumber).toBe(15)
    expect(res.hasPendingDraft).toBe(true)
    expect(res.hasOptimizationBaseline).toBe(true)
  })
})
