// @vitest-environment jsdom
// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { CharacterStateStore } from "@/lib/novel/character"
import type { ForeshadowingStore, ResourceLedgerStore } from "@/lib/novel/memory"
import type { WorldSnapshotAsOf } from "@/lib/novel/world-replay"
import { StateLedgerTimeSlider } from "./state-ledger-time-slider"

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}))

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

function makeSampleStores(): {
  characterStore: CharacterStateStore
  resourceStore: ResourceLedgerStore
  foreshadowingStore: ForeshadowingStore
} {
  return {
    characterStore: {
      lastUpdated: "2026-12-30",
      characters: [
        {
          characterName: "Lin Yuan",
          currentLocation: "Sword Peak",
          status: "Peak",
          equipment: ["Frost Blade"],
          abilities: ["Sword Flight"],
          relationships: {},
          isAlive: true,
          lastUpdatedChapter: 5,
          lastUpdatedAt: "2026-12-30",
          chapterSnapshots: {
            "1": {
              chapterNumber: 1,
              currentLocation: "Outer Valley",
              status: "Calm",
              equipment: ["Iron Sword"],
              abilities: [],
              isAlive: true,
            },
            "3": {
              chapterNumber: 3,
              currentLocation: "Cloud Sect",
              status: "Training",
              equipment: ["Frost Blade"],
              abilities: ["Sword Flight"],
              isAlive: true,
            },
            "5": {
              chapterNumber: 5,
              currentLocation: "Sword Peak",
              status: "Peak",
              equipment: ["Frost Blade"],
              abilities: ["Sword Flight"],
              isAlive: true,
            },
          },
        },
        {
          characterName: "Su Qi",
          currentLocation: "Black Market",
          status: "Active",
          equipment: ["Dagger"],
          abilities: ["Stealth"],
          relationships: {},
          isAlive: true,
          lastUpdatedChapter: 4,
          lastUpdatedAt: "2026-12-30",
          chapterSnapshots: {
            "4": {
              chapterNumber: 4,
              currentLocation: "Black Market",
              status: "Active",
              equipment: ["Dagger"],
              abilities: ["Stealth"],
              isAlive: true,
            },
          },
        },
      ],
    },
    resourceStore: {
      lastUpdated: "2026-12-30",
      entries: [
        {
          item: "Bronze Token",
          canonicalKey: "bronze_token",
          currentHolder: "Su Qi",
          acquiredChapter: 1,
          currentBalance: 1,
          unit: "token",
          lastAuditedChapter: 5,
          transferHistory: [
            { fromChapter: 1, fromHolder: "Ruins", toHolder: "Lin Yuan", kind: "gain", stockBalance: 1, unit: "token" },
            { fromChapter: 5, fromHolder: "Lin Yuan", toHolder: "Su Qi", kind: "transfer", stockBalance: 1, unit: "token" },
          ],
          chapterBalances: {
            "1": { chapterNumber: 1, balance: 1, holder: "Lin Yuan", unit: "token" },
            "5": { chapterNumber: 5, balance: 1, holder: "Su Qi", unit: "token" },
          },
        },
      ],
    },
    foreshadowingStore: {
      lastUpdated: "2026-12-30",
      items: [
        {
          id: "fs-seal",
          name: "Sword Seal",
          description: "Ancient seal",
          status: "resolved",
          plantedChapter: 1,
          advancedChapters: [3],
          resolvedChapter: 5,
          relatedCharacters: ["Lin Yuan"],
          relatedEvents: [],
          notes: "",
        },
      ],
    },
  }
}

describe("StateLedgerTimeSlider — 截止第 N 章时间轴滑块与 Ch.A -> Ch.B Diff", () => {
  it("supports scrubbing chapters, locks read-only replay banner on historical chapters, and resets to head", () => {
    const stores = makeSampleStores()
    const onChapterChange = vi.fn<(chapter: number, snapshot: WorldSnapshotAsOf) => void>()
    const onReadOnlyReplayChange = vi.fn<(locked: boolean, snapshot: WorldSnapshotAsOf) => void>()

    render(
      <StateLedgerTimeSlider
        characterStore={stores.characterStore}
        resourceStore={stores.resourceStore}
        foreshadowingStore={stores.foreshadowingStore}
        onChapterChange={onChapterChange}
        onReadOnlyReplayChange={onReadOnlyReplayChange}
      />,
    )

    // 初始停留在主线最新第 5 章（非只读回放态）
    expect(screen.getByTestId("time-replay-head-badge")).toBeTruthy()
    expect(screen.queryByTestId("time-replay-readonly-banner")).toBeNull()
    expect(onReadOnlyReplayChange).toHaveBeenLastCalledWith(
      false,
      expect.objectContaining({ asOfChapter: 5, isReadOnlyReplay: false }),
    )

    // 拖动滑块到第 2 章：进入只读历史回放态并回调宿主锁定编辑/保存
    fireEvent.change(screen.getByTestId("time-replay-slider"), { target: { value: "2" } })
    expect(screen.getByTestId("time-replay-readonly-badge")).toBeTruthy()
    expect(screen.getByTestId("time-replay-readonly-banner")).toBeTruthy()
    expect(screen.getByTestId("time-replay-filtered-future")).toBeTruthy()
    expect(onChapterChange).toHaveBeenLastCalledWith(
      2,
      expect.objectContaining({ asOfChapter: 2, isReadOnlyReplay: true }),
    )
    expect(onReadOnlyReplayChange).toHaveBeenLastCalledWith(
      true,
      expect.objectContaining({ asOfChapter: 2, isReadOnlyReplay: true }),
    )

    // 点击回到最新章：解锁只读态
    fireEvent.click(screen.getByTestId("time-replay-reset-head"))
    expect(screen.getByTestId("time-replay-head-badge")).toBeTruthy()
    expect(screen.queryByTestId("time-replay-readonly-banner")).toBeNull()
    expect(onReadOnlyReplayChange).toHaveBeenLastCalledWith(
      false,
      expect.objectContaining({ asOfChapter: 5, isReadOnlyReplay: false }),
    )
  })

  it("displays explicit truncatedCharacters warning alert when chapter falls inside a pruned window", () => {
    const truncatedCharacterStore: CharacterStateStore = {
      lastUpdated: "2026-12-30",
      characters: [
        {
          characterName: "Ancient Wanderer",
          currentLocation: "North Sea",
          status: "Meditating",
          equipment: [],
          abilities: [],
          relationships: {},
          isAlive: true,
          lastUpdatedChapter: 12,
          lastUpdatedAt: "2026-12-30",
          snapshotWindowTruncated: true,
          chapterSnapshots: {
            "1": {
              chapterNumber: 1,
              currentLocation: "South Village",
              status: "Young",
              equipment: [],
              abilities: [],
              isAlive: true,
            },
            "10": {
              chapterNumber: 10,
              currentLocation: "East Harbor",
              status: "Traveling",
              equipment: [],
              abilities: [],
              isAlive: true,
            },
            "12": {
              chapterNumber: 12,
              currentLocation: "North Sea",
              status: "Meditating",
              equipment: [],
              abilities: [],
              isAlive: true,
            },
          },
        },
      ],
    }

    render(
      <StateLedgerTimeSlider
        characterStore={truncatedCharacterStore}
        resourceStore={{ entries: [], lastUpdated: "2026-12-30" }}
        defaultAsOfChapter={5}
        defaultDiffOpen
        defaultDiffFromChapter={5}
        defaultDiffToChapter={12}
      />,
    )

    const warning = screen.getByTestId("time-replay-truncated-warning")
    expect(warning.getAttribute("role")).toBe("alert")
    expect(warning.textContent).toContain("Ancient Wanderer")

    const diffWarning = screen.getByTestId("time-replay-diff-truncated-warning")
    expect(diffWarning.textContent).toContain("Ancient Wanderer")
  })

  it("renders Ch.A -> Ch.B diff drawer with character, resource, and foreshadowing changes and chapter swap", () => {
    const stores = makeSampleStores()
    render(
      <StateLedgerTimeSlider
        characterStore={stores.characterStore}
        resourceStore={stores.resourceStore}
        foreshadowingStore={stores.foreshadowingStore}
      />,
    )

    expect(screen.queryByTestId("time-replay-diff-drawer")).toBeNull()
    fireEvent.click(screen.getByTestId("time-replay-diff-toggle"))
    expect(screen.getByTestId("time-replay-diff-drawer")).toBeTruthy()

    // 切换为 Ch.1 -> Ch.5
    fireEvent.change(screen.getByTestId("time-replay-diff-from"), { target: { value: "1" } })
    fireEvent.change(screen.getByTestId("time-replay-diff-to"), { target: { value: "5" } })

    expect(screen.getByTestId("time-replay-diff-characters")).toBeTruthy()
    expect(screen.getByTestId("time-replay-diff-char-Lin Yuan")).toBeTruthy()
    expect(screen.getByTestId("time-replay-diff-char-Su Qi")).toBeTruthy()
    expect(screen.getByTestId("time-replay-diff-res-bronzetoken")).toBeTruthy()
    expect(screen.getByTestId("time-replay-diff-fs-fs-seal")).toBeTruthy()

    // 交换起始与目标章号（Ch.5 -> Ch.1）
    fireEvent.click(screen.getByTestId("time-replay-diff-swap"))
    expect((screen.getByTestId("time-replay-diff-from") as HTMLSelectElement).value).toBe("5")
    expect((screen.getByTestId("time-replay-diff-to") as HTMLSelectElement).value).toBe("1")

    // 同章比对展示空变更提示
    fireEvent.change(screen.getByTestId("time-replay-diff-to"), { target: { value: "5" } })
    expect(screen.getByTestId("time-replay-diff-empty")).toBeTruthy()
  })

  it("supports step prev/next and auto-playback stepping until reaching headChapter", () => {
    vi.useFakeTimers()
    const stores = makeSampleStores()

    render(
      <StateLedgerTimeSlider
        characterStore={stores.characterStore}
        resourceStore={stores.resourceStore}
        foreshadowingStore={stores.foreshadowingStore}
        defaultAsOfChapter={3}
        playbackIntervalMs={200}
      />,
    )

    fireEvent.click(screen.getByTestId("time-replay-prev"))
    expect((screen.getByTestId("time-replay-slider") as HTMLInputElement).value).toBe("2")

    fireEvent.click(screen.getByTestId("time-replay-next"))
    expect((screen.getByTestId("time-replay-slider") as HTMLInputElement).value).toBe("3")

    // 启动自动步进播放：3 -> 4 -> 5 并自动停止
    fireEvent.click(screen.getByTestId("time-replay-play"))
    expect(screen.getByTestId("time-replay-play").getAttribute("aria-pressed")).toBe("true")

    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect((screen.getByTestId("time-replay-slider") as HTMLInputElement).value).toBe("4")

    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect((screen.getByTestId("time-replay-slider") as HTMLInputElement).value).toBe("5")
    expect(screen.getByTestId("time-replay-play").getAttribute("aria-pressed")).toBe("false")
  })

  it("auto-follows headChapter when advancing from 10 to 11 in live mode, while staying pinned at Ch.5 during historical replay", () => {
    const stores = makeSampleStores()
    const onReadOnlyReplayChange = vi.fn()

    const { rerender } = render(
      <StateLedgerTimeSlider
        characterStore={stores.characterStore}
        resourceStore={stores.resourceStore}
        foreshadowingStore={stores.foreshadowingStore}
        headChapter={10}
        onReadOnlyReplayChange={onReadOnlyReplayChange}
      />,
    )

    expect((screen.getByTestId("time-replay-slider") as HTMLInputElement).value).toBe("10")
    expect(screen.queryByTestId("time-replay-readonly-banner")).toBeNull()
    expect(onReadOnlyReplayChange).toHaveBeenLastCalledWith(
      false,
      expect.objectContaining({ asOfChapter: 10, headChapter: 10, isReadOnlyReplay: false }),
    )

    // Head 从 10 推进至 11：live 态应自动跟随至 11，绝不误锁只读回放态
    rerender(
      <StateLedgerTimeSlider
        characterStore={stores.characterStore}
        resourceStore={stores.resourceStore}
        foreshadowingStore={stores.foreshadowingStore}
        headChapter={11}
        onReadOnlyReplayChange={onReadOnlyReplayChange}
      />,
    )
    expect((screen.getByTestId("time-replay-slider") as HTMLInputElement).value).toBe("11")
    expect(screen.queryByTestId("time-replay-readonly-banner")).toBeNull()
    expect(onReadOnlyReplayChange).toHaveBeenLastCalledWith(
      false,
      expect.objectContaining({ asOfChapter: 11, headChapter: 11, isReadOnlyReplay: false }),
    )

    // 用户主动拖到历史章 Ch.5 后，Head 再推进至 12 仍钉选在 Ch.5（只读回放态）
    fireEvent.change(screen.getByTestId("time-replay-slider"), { target: { value: "5" } })
    expect(screen.getByTestId("time-replay-readonly-banner")).toBeTruthy()
    rerender(
      <StateLedgerTimeSlider
        characterStore={stores.characterStore}
        resourceStore={stores.resourceStore}
        foreshadowingStore={stores.foreshadowingStore}
        headChapter={12}
        onReadOnlyReplayChange={onReadOnlyReplayChange}
      />,
    )
    expect((screen.getByTestId("time-replay-slider") as HTMLInputElement).value).toBe("5")
    expect(screen.getByTestId("time-replay-readonly-banner")).toBeTruthy()
    expect(onReadOnlyReplayChange).toHaveBeenLastCalledWith(
      true,
      expect.objectContaining({ asOfChapter: 5, headChapter: 12, isReadOnlyReplay: true }),
    )

    // 点击「返回最新」后恢复跟随 live head（12 -> 13 自动跟随）
    fireEvent.click(screen.getByTestId("time-replay-reset-head"))
    expect((screen.getByTestId("time-replay-slider") as HTMLInputElement).value).toBe("12")
    expect(screen.queryByTestId("time-replay-readonly-banner")).toBeNull()
    rerender(
      <StateLedgerTimeSlider
        characterStore={stores.characterStore}
        resourceStore={stores.resourceStore}
        foreshadowingStore={stores.foreshadowingStore}
        headChapter={13}
        onReadOnlyReplayChange={onReadOnlyReplayChange}
      />,
    )
    expect((screen.getByTestId("time-replay-slider") as HTMLInputElement).value).toBe("13")
    expect(screen.queryByTestId("time-replay-readonly-banner")).toBeNull()
  })
})
