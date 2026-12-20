// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  retainLocatedInRelations,
  retainNarrativeDeclarations,
  retainNarrativeEvents,
  retainVisibilityDeclarations,
  TEMPORAL_OPEN,
  type LocatedInRelation,
  type NarrativeDeclaration,
  type NarrativeModality,
  type VisibilityDeclaration,
} from "./narrative-state"

function makeDecl(
  id: string,
  overrides: Partial<NarrativeDeclaration> = {},
): NarrativeDeclaration {
  return {
    declarationId: id,
    entityId: "lin",
    entityType: "character",
    property: "status",
    description: id,
    modality: "fact",
    validFrom: "ch1",
    validTo: TEMPORAL_OPEN,
    recordedAt: "2026-12-01T00:00:00Z",
    ...overrides,
  }
}

function makeVis(
  id: string,
  overrides: Partial<VisibilityDeclaration> = {},
): VisibilityDeclaration {
  return {
    id,
    observerId: "lin",
    declarationId: id,
    knows: true,
    isExplicit: true,
    source: "explicit",
    validFrom: "ch1",
    validTo: TEMPORAL_OPEN,
    recordedAt: "2026-12-01T00:00:00Z",
    ...overrides,
  } as unknown as VisibilityDeclaration
}

function makeLoc(
  id: string,
  overrides: Partial<LocatedInRelation> = {},
): LocatedInRelation {
  return {
    sourceId: "lin",
    targetId: id,
    validFrom: "ch1",
    validTo: TEMPORAL_OPEN,
    ...overrides,
  }
}

describe("narrative-state (Wave 30 branch coverage)", () => {
  it("retainNarrativeDeclarations 覆盖 len<=cap、cap<=0、modality 排序与未知回退 0、validFrom 及 ch/非ch 时间比较", () => {
    const unknownMod = "rumor" as unknown as NarrativeModality
    const small = [makeDecl("d1"), makeDecl("d2")]
    expect(retainNarrativeDeclarations(small, 0)).toEqual([])
    const copied = retainNarrativeDeclarations(small, 5)
    expect(copied).toEqual(small)
    expect(copied).not.toBe(small)

    const items: NarrativeDeclaration[] = [
      makeDecl("unk-a", { modality: unknownMod, validFrom: "prologue" }),
      makeDecl("hyp", { modality: "hypothesis", validFrom: "ch2" }),
      makeDecl("fact-old-ch", { modality: "fact", validFrom: "ch1" }),
      makeDecl("fact-non-ch", { modality: "fact", validFrom: "prologue" }),
      makeDecl("fact-new-ch", { modality: "fact", validFrom: "ch5" }),
      makeDecl("fact-tie-1", { modality: "fact", validFrom: "ch5" }),
      makeDecl("fact-non-ch-b", { modality: "fact", validFrom: "epilogue" }),
      makeDecl("unk-b", { modality: unknownMod, validFrom: "ch3" }),
      makeDecl("closed", { modality: "fact", validTo: "ch4" }),
    ]

    const kept = retainNarrativeDeclarations(items, 3)
    expect(kept).toHaveLength(3)
    expect(kept.map((d) => d.declarationId)).toEqual(["fact-old-ch", "fact-new-ch", "fact-tie-1"])
  })

  it("retainVisibilityDeclarations 覆盖开闭/显隐 tier、source 排序与未知回退 0、recordedAt 缺省/差异与 validFrom 决胜", () => {
    const unknownSrc = "telepathy" as unknown as VisibilityDeclaration["source"]
    const items: VisibilityDeclaration[] = [
      makeVis("closed-imp", { validTo: "ch2", isExplicit: false, source: "inferred" }),
      makeVis("closed-exp", { validTo: "ch2", isExplicit: true, source: "explicit" }),
      makeVis("open-imp-unk1", { isExplicit: false, source: unknownSrc, recordedAt: undefined }),
      makeVis("open-imp-unk2", { isExplicit: false, source: unknownSrc, recordedAt: undefined }),
      makeVis("open-exp-inf", { isExplicit: true, source: "inferred" }),
      makeVis("open-exp-wit-early", {
        isExplicit: true,
        source: "witnessed",
        recordedAt: "2026-12-01T00:00:00Z",
      }),
      makeVis("open-exp-wit-late", {
        isExplicit: true,
        source: "witnessed",
        recordedAt: "2026-12-02T00:00:00Z",
      }),
      makeVis("open-exp-exp-ch1", {
        isExplicit: true,
        source: "explicit",
        validFrom: "ch1",
      }),
      makeVis("open-exp-exp-ch4", {
        isExplicit: true,
        source: "explicit",
        validFrom: "ch4",
      }),
      makeVis("open-exp-exp-pro", {
        isExplicit: true,
        source: "explicit",
        validFrom: "prologue",
      }),
      makeVis("open-exp-exp-tie", {
        isExplicit: true,
        source: "explicit",
        validFrom: "ch4",
      }),
    ]

    const kept = retainVisibilityDeclarations(items, 4)
    expect(kept).toHaveLength(4)
    expect(kept.map((v) => v.declarationId)).toEqual([
      "open-exp-exp-ch1",
      "open-exp-exp-ch4",
      "open-exp-exp-pro",
      "open-exp-exp-tie",
    ])
  })

  it("retainLocatedInRelations 与 retainNarrativeEvents 覆盖同 validTo 下 validFrom 决胜与 ch/非ch 双向比较", () => {
    const locs: LocatedInRelation[] = [
      makeLoc("loc-pro", { validFrom: "prologue", validTo: "ch10" }),
      makeLoc("loc-ch1", { validFrom: "ch1", validTo: "ch10" }),
      makeLoc("loc-ch6", { validFrom: "ch6", validTo: "ch10" }),
      makeLoc("loc-ch6-tie", { validFrom: "ch6", validTo: "ch10" }),
      makeLoc("loc-alpha", { validFrom: "alpha", validTo: "ch10" }),
    ]
    const keptLocs = retainLocatedInRelations(locs, 2)
    expect(keptLocs.map((l) => l.targetId)).toEqual(["loc-ch6", "loc-ch6-tie"])

    const events = [
      { eventId: "e1", type: "talk", storyTime: "prologue", entityId: "lin" },
      { eventId: "e2", type: "talk", storyTime: "ch3", entityId: "lin" },
      { eventId: "e3", type: "talk", storyTime: "ch3", entityId: "lin" },
      { eventId: "e4", type: "talk", storyTime: "epilogue", entityId: "lin" },
    ]
    const keptEvents = retainNarrativeEvents(events, 2)
    expect(keptEvents.map((e) => e.eventId)).toEqual(["e2", "e3"])
  })
})
