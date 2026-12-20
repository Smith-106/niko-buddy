// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  BOOK_OPTIMIZATION_CHAPTER_STATUSES,
  BOOK_OPTIMIZATION_INGEST_STATUSES,
  BOOK_OPTIMIZATION_PHASES,
  BOOK_OPTIMIZATION_SCHEMA_LITERAL,
  bookOptimizationGateSnapshotSchema,
} from "./schema"
import { BOOK_OPTIMIZATION_SCHEMA } from "./types"

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url))

describe("REV2-034: book-optimization/schema.ts pure leaf SSOT", () => {
  it("contains zero runtime imports of any src/lib/novel/* module (only zod + type-only imports)", () => {
    const schemaSource = fs.readFileSync(path.join(CURRENT_DIR, "schema.ts"), "utf-8")
    const stripped = schemaSource
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "")
    const runtimeImports = [...stripped.matchAll(/^\s*import\s+(?!type\b)[\s\S]*?from\s+["']([^"']+)["']/gm)]
      .map((match) => match[1])
    expect(runtimeImports).toEqual(["zod"])
    expect(stripped).not.toMatch(/\bimport\s*\(/)
  })

  it("matches BOOK_OPTIMIZATION_SCHEMA and exports canonical phase/status/ingest enums", () => {
    expect(BOOK_OPTIMIZATION_SCHEMA_LITERAL).toBe(BOOK_OPTIMIZATION_SCHEMA)
    expect(BOOK_OPTIMIZATION_PHASES).toEqual(["idle", "running", "paused", "completed", "failed"])
    expect(BOOK_OPTIMIZATION_CHAPTER_STATUSES).toEqual([
      "pending",
      "running",
      "passed",
      "ready",
      "manual_review",
      "accepted",
      "rejected",
      "failed",
      "skipped",
    ])
    expect(BOOK_OPTIMIZATION_INGEST_STATUSES).toEqual(["ok", "partial", "failed", "skipped"])
  })

  it("validates well-formed gate snapshots and rejects malformed ones consistently", () => {
    const validSnapshot = {
      p0Passed: true,
      p0ErrorCount: 0,
      p1Passed: true,
      p1ErrorCount: 0,
      slopPenalty: 1.25,
      slopPer1k: 0.4,
      slopHitCount: 1,
      p2Passed: true,
      p2Evaluated: true,
      sixDimScores: { plot: 8.6, character: 8.5 },
      sixDimMedian: 8.55,
      minDimensionScore: 8.5,
      overallPassed: true,
      failedReasons: [],
      weakestDimensions: ["character"],
      extraFutureField: "preserved-by-passthrough",
    }
    const parsed = bookOptimizationGateSnapshotSchema.safeParse(validSnapshot)
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect((parsed.data as Record<string, unknown>).extraFutureField).toBe("preserved-by-passthrough")
    }

    const invalidCases: unknown[] = [
      { ...validSnapshot, p0ErrorCount: -1 },
      { ...validSnapshot, slopPenalty: Number.NaN },
      { ...validSnapshot, slopPer1k: Number.POSITIVE_INFINITY },
      { ...validSnapshot, p2Passed: "yes" },
      { ...validSnapshot, failedReasons: "not-array" },
      { ...validSnapshot, sixDimScores: { plot: Number.NaN } },
    ]
    for (const invalid of invalidCases) {
      expect(bookOptimizationGateSnapshotSchema.safeParse(invalid).success).toBe(false)
    }
  })

  it("is consumed as the single SSOT by both drafts.ts and novel-session-status-validation.ts", () => {
    const draftsSource = fs.readFileSync(path.join(CURRENT_DIR, "drafts.ts"), "utf-8")
    const validationSource = fs.readFileSync(
      path.join(CURRENT_DIR, "..", "pipeline", "novel-session-status-validation.ts"),
      "utf-8",
    )
    expect(draftsSource).toContain('from "./schema"')
    expect(draftsSource).not.toContain("bookOptimizationDraftGateSnapshotSchema")
    expect(validationSource).toContain('from "../book-optimization/schema"')
    expect(validationSource).not.toContain("bookOptimizationGateSnapshotLoadSchema")
  })
})
