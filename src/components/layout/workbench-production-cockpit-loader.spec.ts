// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it, vi } from "vitest"
import { createEmptyPacingBlueprintStore } from "@/lib/novel/planning"
import type { FileNode } from "@/types/wiki"
import {
  archiveWorkbenchStaleDraft,
  loadWorkbenchProductionCockpitData,
  resolveCockpitInitialDailyTargetWords,
  type CockpitChapterDraftLike,
  type CockpitDraftGateStatus,
  type WorkbenchProductionCockpitLoaderDeps,
} from "./workbench-production-cockpit-loader"

function makeDraft(
  overrides: Partial<CockpitChapterDraftLike> & { id: string; chapterName: string },
): CockpitChapterDraftLike {
  return {
    id: overrides.id,
    chapterName: overrides.chapterName,
    content: overrides.content ?? "草稿正文内容示例",
    createdAt: overrides.createdAt ?? 1_700_100_000_000,
    status: overrides.status ?? "draft",
    partial: overrides.partial,
    adoptionGate: overrides.adoptionGate,
  }
}

describe("workbench-production-cockpit-loader", () => {
  it("loads >60 chapters across QM/chapters and wiki/chapters without 60-chapter truncation, collects real mtimeMs, and never maps formal chapters to buffered", async () => {
    const qmNodes: FileNode[] = Array.from({ length: 45 }, (_, idx) => ({
      name: `chapter-${String(idx + 1).padStart(3, "0")}.md`,
      path: `/book/QM/chapters/chapter-${String(idx + 1).padStart(3, "0")}.md`,
      is_dir: false,
      mtime_ms: 1_700_000_000_000 + idx * 1000,
    }))
    const wikiNodes: FileNode[] = Array.from({ length: 30 }, (_, idx) => ({
      name: `chapter-${String(idx + 46).padStart(3, "0")}.md`,
      path: `/book/wiki/chapters/chapter-${String(idx + 46).padStart(3, "0")}.md`,
      is_dir: false,
    }))

    const statCalls: string[] = []
    const deps: WorkbenchProductionCockpitLoaderDeps = {
      listDirectory: vi.fn(async (dir: string) => {
        if (dir === "/book/QM/chapters") return qmNodes
        if (dir === "/book/wiki/chapters") return wikiNodes
        if (dir === "/book/.qm-drafts") {
          return [
            { name: "draft-ready.md", path: "/book/.qm-drafts/draft-ready.md", is_dir: false, mtime_ms: 1_700_100_000_000 },
            { name: "draft-wip.md", path: "/book/.qm-drafts/draft-wip.md", is_dir: false, mtime_ms: 1_700_100_500_000 },
            { name: "draft-failed.md", path: "/book/.qm-drafts/draft-failed.md", is_dir: false, mtime_ms: 1_690_000_000_000 },
          ]
        }
        throw new Error("ENOENT: no such file or directory")
      }),
      readFile: vi.fn(async (path: string) => `# Heading\n\nBody text for ${path}`),
      getFileModifiedTime: vi.fn(async (path: string) => {
        statCalls.push(path)
        return 1_700_050_000_000
      }),
      listChapterDrafts: vi.fn(async () => [
        makeDraft({
          id: "draft-ready",
          chapterName: "chapter-076",
          content: "A".repeat(3200),
          status: "draft",
          adoptionGate: { status: "passed" },
        }),
        makeDraft({
          id: "draft-wip",
          chapterName: "chapter-077",
          content: "B".repeat(1500),
          status: "draft",
          partial: true,
        }),
        makeDraft({
          id: "draft-failed",
          chapterName: "chapter-010",
          content: "old discarded draft",
          status: "failed",
        }),
      ]),
      getDraftGateStatus: vi.fn((draft): CockpitDraftGateStatus => {
        if (draft.partial) return "partial"
        return draft.adoptionGate?.status === "passed" ? "passed" : "unassessed"
      }),
      readDraftChapterNumber: vi.fn((name: string) => {
        const m = /(\d+)/.exec(name)
        return m ? Number(m[1]) : undefined
      }),
      loadPacingBlueprint: vi.fn(async () => createEmptyPacingBlueprintStore()),
    }

    const data = await loadWorkbenchProductionCockpitData("/book", {
      chapterTargetChars: 3500,
      deps,
    })

    // 75 formal chapters + 2 unpromoted draft chapters = 77 total (not truncated at 60)
    const published = data.chapters.filter((ch) => ch.status === "published")
    const buffered = data.chapters.filter((ch) => ch.status === "buffered")
    const drafts = data.chapters.filter((ch) => ch.status === "draft")

    expect(published).toHaveLength(75)
    expect(published.every((ch) => typeof ch.mtimeMs === "number" && ch.mtimeMs > 0)).toBe(true)
    // wikiNodes had no mtime_ms so getFileModifiedTime was called for those 30 files
    expect(statCalls).toHaveLength(30)

    expect(buffered).toHaveLength(1)
    expect(buffered[0]?.chapterNumber).toBe(76)
    expect(buffered[0]?.words).toBe(3200)

    expect(drafts).toHaveLength(1)
    expect(drafts[0]?.chapterNumber).toBe(77)

    // Volume burndown target derived non-empty
    expect(data.volumes.length).toBeGreaterThan(0)
    expect(data.volumes[0]?.targetWords).toBeGreaterThan(0)

    // Discarded draft mapped to "archived" so stale list excludes it
    expect(data.drafts).toHaveLength(3)
    expect(data.drafts.find((d) => d.id === "draft-failed")?.status).toBe("archived")
  })

  it("uses explicit blueprint volumes when present", async () => {
    const bp = createEmptyPacingBlueprintStore()
    bp.volumes = [
      {
        volumeNumber: 1,
        title: "First Arc",
        startChapter: 1,
        plannedEndChapter: 20,
        targetWordCount: 60_000,
      },
    ]

    const deps: WorkbenchProductionCockpitLoaderDeps = {
      listDirectory: vi.fn(async (dir: string) => {
        if (dir === "/book/QM/chapters") {
          return [{ name: "chapter-001.md", path: "/book/QM/chapters/chapter-001.md", is_dir: false, mtime_ms: 1_700_000_000_000 }]
        }
        throw new Error("ENOENT")
      }),
      readFile: vi.fn(async () => "---\nchapter_number: 1\ntitle: Opening\n---\n\nHelloWorld"),
      getFileModifiedTime: vi.fn(async () => 1_700_000_000_000),
      listChapterDrafts: vi.fn(async () => []),
      getDraftGateStatus: vi.fn((): CockpitDraftGateStatus => "unassessed"),
      readDraftChapterNumber: vi.fn(() => undefined),
      loadPacingBlueprint: vi.fn(async () => bp),
    }

    const data = await loadWorkbenchProductionCockpitData("/book", { deps })
    expect(data.volumes).toEqual([
      {
        volumeNumber: 1,
        title: "First Arc",
        targetWords: 60_000,
        plannedChapters: 20,
        startChapter: 1,
        endChapter: 20,
      },
    ])
    expect(data.chapters[0]?.volumeNumber).toBe(1)
  })

  it("archives stale draft non-destructively via discardChapterDraft", async () => {
    const discardChapterDraft = vi.fn(async () => {})
    await archiveWorkbenchStaleDraft(
      "/book/",
      { id: "draft-old-1" },
      { discardChapterDraft },
    )
    expect(discardChapterDraft).toHaveBeenCalledWith("/book", "draft-old-1")
  })

  it("resolves initial daily target words from novelConfig with safe bounds", () => {
    expect(resolveCockpitInitialDailyTargetWords(null)).toBe(4000)
    expect(resolveCockpitInitialDailyTargetWords({ chapterTargetChars: 5000 } as never)).toBe(5000)
    expect(
      resolveCockpitInitialDailyTargetWords({ dailyTargetWords: 6500, chapterTargetChars: 3000 } as never),
    ).toBe(6500)
  })
})
