// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  STYLE07_QUESTION_KEYS,
  buildStyle07ReviewPromptFragment,
  evaluateStyle07Immersion,
  parseStyle07ImmersionFromUnknown,
} from "./style07-immersion"

describe("style07-immersion", () => {
  it("evaluates missing, partial, and passing checks", () => {
    expect(STYLE07_QUESTION_KEYS).toEqual(["emotionalArc", "sensoryAnchor", "readerQuestion"])
    expect(evaluateStyle07Immersion(null)).toMatchObject({
      passed: false,
      answeredCount: 0,
      missingKeys: ["emotionalArc", "sensoryAnchor", "readerQuestion"],
    })
    expect(
      evaluateStyle07Immersion({
        emotionalArc: true,
        sensoryAnchor: false,
        readerQuestion: true,
      }),
    ).toMatchObject({
      passed: false,
      answeredCount: 2,
      missingKeys: ["sensoryAnchor"],
    })
    expect(
      evaluateStyle07Immersion({
        emotionalArc: true,
        sensoryAnchor: true,
        readerQuestion: true,
      }),
    ).toMatchObject({
      passed: true,
      answeredCount: 3,
      missingKeys: [],
    })
  })

  it("parses valid STYLE-07 payloads defensively and rejects incomplete ones", () => {
    expect(parseStyle07ImmersionFromUnknown(null)).toBeNull()
    expect(parseStyle07ImmersionFromUnknown([])).toBeNull()
    expect(parseStyle07ImmersionFromUnknown({ emotionalArc: true })).toBeNull()
    expect(
      parseStyle07ImmersionFromUnknown({
        emotionalArc: true,
        sensoryAnchor: false,
        readerQuestion: true,
        notes: "  第三段缺乏触觉描写  ",
      }),
    ).toEqual({
      emotionalArc: true,
      sensoryAnchor: false,
      readerQuestion: true,
      notes: "第三段缺乏触觉描写",
    })
    expect(
      parseStyle07ImmersionFromUnknown({
        emotionalArc: true,
        sensoryAnchor: true,
        readerQuestion: true,
        notes: "   ",
      }),
    ).toEqual({
      emotionalArc: true,
      sensoryAnchor: true,
      readerQuestion: true,
    })
  })

  it("builds prompt fragment mentioning all three structured keys", () => {
    const prompt = buildStyle07ReviewPromptFragment()
    expect(prompt).toContain("STYLE-07")
    expect(prompt).toContain("emotionalArc")
    expect(prompt).toContain("sensoryAnchor")
    expect(prompt).toContain("readerQuestion")
  })
})
