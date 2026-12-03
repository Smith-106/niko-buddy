import { describe, expect, it } from "vitest"
import {
  DEFAULT_MATRYOSHKA_DIM,
  isExcludedVectorPageId,
  isExcludedVectorSubdir,
  isVectorIndexablePath,
  normalizeMatryoshkaVector,
  resolveEmbeddingTargetDim,
} from "./vector-index-filter"

describe("vector-index-filter", () => {
  it("excludes structural and rolling-tracker page IDs", () => {
    expect(isExcludedVectorPageId("index")).toBe(true)
    expect(isExcludedVectorPageId("chapter-snapshots")).toBe(true)
    expect(isExcludedVectorPageId("foreshadowing-tracker")).toBe(true)
    expect(isExcludedVectorPageId("canon-facts")).toBe(true)
    expect(isExcludedVectorPageId("timeline")).toBe(true)
    expect(isExcludedVectorPageId("白曦")).toBe(false)
    expect(isExcludedVectorPageId("chapter-001")).toBe(false)
  })

  it("excludes memory subdirectory and draft paths while keeping chapters/entities/outlines", () => {
    expect(isExcludedVectorSubdir("memory")).toBe(true)
    expect(isExcludedVectorSubdir("entities")).toBe(false)
    expect(isVectorIndexablePath("/book/QM/memory/custom-log.md", "custom-log")).toBe(false)
    expect(isVectorIndexablePath("/book/QM/chapters/chapter-001.draft.md", "chapter-001.draft")).toBe(false)
    expect(isVectorIndexablePath("/book/QM/chapters/chapter-001.md", "chapter-001")).toBe(true)
    expect(isVectorIndexablePath("/book/QM/outlines/story-outline.md", "story-outline")).toBe(true)
    expect(isVectorIndexablePath("/book/QM/entities/characters/白曦.md", "白曦")).toBe(true)
  })

  it("resolves positive integer target dimension cleanly", () => {
    expect(DEFAULT_MATRYOSHKA_DIM).toBe(1024)
    expect(resolveEmbeddingTargetDim({})).toBeUndefined()
    expect(resolveEmbeddingTargetDim({ outputDimensionality: 0 })).toBeUndefined()
    expect(resolveEmbeddingTargetDim({ outputDimensionality: -8 })).toBeUndefined()
    expect(resolveEmbeddingTargetDim({ outputDimensionality: 1024.9 })).toBe(1024)
  })

  it("slices Matryoshka prefixes and L2-renormalizes when targetDim < vec.length", () => {
    const raw = [3, 4, 100, 200]
    const out = normalizeMatryoshkaVector(raw, 2)
    expect(out).toHaveLength(2)
    expect(out[0]).toBeCloseTo(0.6, 5)
    expect(out[1]).toBeCloseTo(0.8, 5)
    // Untouched when no targetDim is requested
    expect(normalizeMatryoshkaVector(raw)).toBe(raw)
  })
})
