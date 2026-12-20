import { afterEach, describe, expect, it, vi } from "vitest"

const compilerControl = vi.hoisted(() => ({
  mode: "normal" as "normal" | "empty" | "throw",
}))

const canonMocks = vi.hoisted(() => ({
  loadNovelSessionStatus: vi.fn(),
  queryCanonEdges: vi.fn(),
  resolveChapterPovCharacter: vi.fn(),
  loadTemporalFactsCached: vi.fn(),
}))

vi.mock("../novel-session-status", () => ({
  loadNovelSessionStatus: (...args: unknown[]) => canonMocks.loadNovelSessionStatus(...args),
}))
vi.mock("../canon/canon-graph-client", () => ({
  queryCanonEdges: (...args: unknown[]) => canonMocks.queryCanonEdges(...args),
  searchCanonHybrid: vi.fn(async () => []),
}))
vi.mock("../character/character-cognition", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../character/character-cognition")>()
  return {
    ...actual,
    resolveChapterPovCharacter: (...args: unknown[]) => canonMocks.resolveChapterPovCharacter(...args),
  }
})
vi.mock("./context-engine-temporal", () => ({
  loadTemporalFactsCached: (...args: unknown[]) => canonMocks.loadTemporalFactsCached(...args),
}))
vi.mock("../craft/technique-compiler", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../craft/technique-compiler")>()
  return {
    ...actual,
    compileFromCommittedSnapshot: () => {
      if (compilerControl.mode === "throw") throw new Error("snapshot corrupt")
      const reg = actual.compileFromCommittedSnapshot()
      if (compilerControl.mode === "empty") {
        return { ...reg, universalRulePacks: [] }
      }
      return reg
    },
  }
})

import {
  loadCanonSourceFacts,
  loadReviewUniversalRulesPrompt,
} from "./context-engine-technique-sources"

afterEach(() => {
  compilerControl.mode = "normal"
  vi.clearAllMocks()
})

describe("context-engine-technique-sources coverage branches", () => {
  it("falls back to public-only sentinel when POV resolution rejects and falls back to legacy facts when canon is empty", async () => {
    canonMocks.loadNovelSessionStatus.mockResolvedValue({ canon_migration: "dual" })
    canonMocks.queryCanonEdges.mockResolvedValue([])
    canonMocks.resolveChapterPovCharacter.mockRejectedValue(new Error("pov parse fail"))
    canonMocks.loadTemporalFactsCached.mockResolvedValueOnce([
      { id: "tf1", entity: "林渊", fact: "持青霜剑", chapter: 1 },
    ])

    const resWithFallback = await loadCanonSourceFacts("/proj", 5)
    expect(resWithFallback.current).toHaveLength(1)
    expect(canonMocks.queryCanonEdges).toHaveBeenLastCalledWith(
      "/proj",
      expect.objectContaining({ known_by: "__pov_unresolved_public_only__" }),
    )

    // When legacy fallback throws -> returns empty current array
    canonMocks.loadTemporalFactsCached.mockRejectedValueOnce(new Error("legacy disk fail"))
    const resEmpty = await loadCanonSourceFacts("/proj", 5)
    expect(resEmpty).toEqual({ current: [], former: [] })
  })

  it("loadReviewUniversalRulesPrompt covers continuity, quality, empty packs, and compiler throw", () => {
    const allPrompt = loadReviewUniversalRulesPrompt()
    expect(typeof allPrompt).toBe("string")
    const consPrompt = loadReviewUniversalRulesPrompt("consistency")
    expect(typeof consPrompt).toBe("string")
    const qualPrompt = loadReviewUniversalRulesPrompt("pacing")
    expect(typeof qualPrompt).toBe("string")

    compilerControl.mode = "empty"
    expect(loadReviewUniversalRulesPrompt("consistency")).toBe("")

    compilerControl.mode = "throw"
    expect(loadReviewUniversalRulesPrompt("consistency")).toBe("")
  })
})
