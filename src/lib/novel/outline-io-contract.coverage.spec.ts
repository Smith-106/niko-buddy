// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { OutlineModel, OutlineModelChapter, OutlineModelVolume } from "./outline-model"
import { validateOutlineIoContractTree } from "./outline-io-contract"

function makeChapter(
  chapter: number,
  overrides: Partial<OutlineModelChapter> = {},
): OutlineModelChapter {
  return {
    id: `v01c${String(chapter).padStart(3, "0")}`,
    volume: 1,
    chapter,
    title: `第${chapter}章`,
    pov: "主角",
    arc: "",
    entities: [],
    foreshadow: { plant: [], payoff: [] },
    constraints: [],
    prose: { goal: "推进", scenes: [], emotion: "紧张" },
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  }
}

function makeVolume(
  number: number,
  chapters: OutlineModelChapter[],
  overrides: Partial<OutlineModelVolume> = {},
): OutlineModelVolume {
  return {
    number,
    title: `第${number}卷`,
    arc: "主线",
    chapters,
    ...overrides,
  }
}

function makeModel(volumes: OutlineModelVolume[]): OutlineModel {
  return {
    schemaVersion: 2,
    volumes,
    updatedAt: "2026-01-01T00:00:00Z",
  }
}

describe("outline-io-contract coverage", () => {
  it("skips blank tokens, handles leading-colon/revive/neutral state transitions, and handles empty foreshadow plant", () => {
    const ch1 = makeChapter(1, {
      foreshadow: { plant: ["   ", "legacy-seed"], payoff: [] },
      ioContract: {
        entryRequirements: {
          prerequisiteFacts: ["   ", ""],
        },
        exitDeliverables: {
          producedItems: ["   ", "玉佩"],
          stateTransitions: ["   ", "：死亡", "林风：死亡", "天气：放晴"],
          openedThreads: ["   ", "t-same-node"],
        },
        threadHandovers: [
          { threadId: "   ", status: "open" },
          { threadId: "t-same-node", status: "open" },
          { threadId: "t-handover-only", status: "open" },
        ],
      },
    })
    const ch2 = makeChapter(2, {
      foreshadow: {} as OutlineModelChapter["foreshadow"],
      ioContract: {
        exitDeliverables: {
          stateTransitions: ["林风：复活"],
        },
      },
    })
    const ch3 = makeChapter(3, {
      ioContract: {
        entryRequirements: {
          heldItems: ["玉佩"],
          prerequisiteFacts: ["legacy-seed", "t-same-node", "t-handover-only"],
          presentCharacters: ["林风"],
        },
      },
    })

    const res = validateOutlineIoContractTree(makeModel([makeVolume(1, [ch1, ch2, ch3])]))
    expect(res.ok).toBe(true)
    expect(res.issues).toEqual([])
  })

  it("reports duplicate open via handover, immediate overdue on open, dangling/overdue advance, and dangling/overdue close", () => {
    const ch1 = makeChapter(1, {
      ioContract: {
        exitDeliverables: {
          openedThreads: ["t-dup", "t-adv-overdue", "t-close-overdue", "t-adv-ok"],
        },
        threadHandovers: [
          { threadId: "t-already-overdue", status: "open", dueChapter: 2 },
        ],
      },
    })
    const ch2 = makeChapter(2, {
      ioContract: {
        threadHandovers: [
          { threadId: "t-dup", status: "open" },
          { threadId: "t-adv-ok", status: "advanced" },
          { threadId: "t-missing-adv", status: "advanced", dueChapter: 5 },
          { threadId: "t-missing-close", status: "closed" },
        ],
      },
    })
    const ch3 = makeChapter(3, {
      ioContract: {
        threadHandovers: [
          { threadId: "t-open-late", status: "open", dueChapter: 1 },
        ],
      },
    })
    const ch4 = makeChapter(4, {
      ioContract: {
        threadHandovers: [
          { threadId: "t-already-overdue", status: "advanced" },
          { threadId: "t-already-overdue", status: "closed" },
          { threadId: "t-adv-overdue", status: "advanced", dueChapter: 2 },
          { threadId: "t-close-overdue", status: "closed", dueChapter: 2 },
          { threadId: "t-adv-ok", status: "advanced", dueChapter: 10 },
        ],
      },
    })

    const res = validateOutlineIoContractTree(makeModel([makeVolume(1, [ch1, ch2, ch3, ch4])]))
    expect(res.ok).toBe(false)
    const codesAndRefs = res.issues.map((i) => `${i.code}:${i.ref}`)
    expect(codesAndRefs).toContain("duplicate_open_thread:thread:t-dup")
    expect(codesAndRefs).toContain("dangling_thread_handover:thread:t-missing-adv")
    expect(codesAndRefs).toContain("dangling_thread_handover:thread:t-missing-close")
    expect(codesAndRefs).toContain("overdue_thread:thread:t-open-late")
    expect(codesAndRefs).toContain("overdue_thread:thread:t-adv-overdue")
    expect(codesAndRefs).toContain("overdue_thread:thread:t-close-overdue")
    expect(codesAndRefs.filter((x) => x === "overdue_thread:thread:t-already-overdue")).toHaveLength(1)
  })

  it("resolves arc start/end fallbacks without chapterRange and handles empty volumes/chapters", () => {
    const ch2 = makeChapter(2, { arc: "first-arc" })
    const ch3 = makeChapter(3, { arc: "matched-arc" })
    const vol1 = makeVolume(1, [ch2, ch3], {
      arcs: [
        {
          arc: "matched-arc",
          ioContract: {
            exitDeliverables: { producedItems: ["密钥"] },
          },
        },
        {
          arc: "unmatched-arc",
          ioContract: {
            exitDeliverables: { producedItems: ["令牌"] },
          },
        },
      ],
    })
    const vol2 = makeVolume(2, [], {
      arcs: [{ arc: "empty-vol-arc" }],
      ioContract: {
        entryRequirements: { heldItems: ["密钥", "令牌"] },
      },
    })

    const res = validateOutlineIoContractTree(makeModel([vol1, vol2]))
    expect(res.ok).toBe(true)
  })

  it("handles omitted volumes/chapters fields defensively at runtime", () => {
    const emptyModel = { schemaVersion: 2, updatedAt: "2026-01-01" } as unknown as OutlineModel
    expect(validateOutlineIoContractTree(emptyModel).ok).toBe(true)

    const volWithoutChapters = {
      number: 1,
      title: "空卷",
      arc: "无",
    } as unknown as OutlineModelVolume
    expect(validateOutlineIoContractTree(makeModel([volWithoutChapters])).ok).toBe(true)
  })
})
