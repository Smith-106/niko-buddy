// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useRef } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { CharacterStateStore } from "@/lib/novel/character/character-state"
import {
  resolveCharacterStateAsOf,
  sliceCharacterStateStoreAsOf,
} from "@/lib/novel/character/character-state-slice"
import type { ResourceLedgerStore } from "@/lib/novel/memory/resource-ledger"
import {
  normalizeResourceCanonicalKey,
  sliceResourceLedgerAsOf,
} from "@/lib/novel/memory/resource-ledger-slice"
import type { EntityAliasStore } from "@/lib/novel/canon/entity-alias-store"
import type { EntityMatcherEntry } from "@/lib/editor-entity-matcher"
import { EntityAsofHud } from "./entity-asof-hud"
import { useEntityAsofHud } from "./use-entity-asof-hud"

const mocks = vi.hoisted(() => ({
  characterStore: {
    characters: [],
    lastUpdated: "2026-12-30T00:00:00.000Z",
  } as CharacterStateStore,
  resourceLedger: {
    entries: [],
    lastUpdated: "2026-12-30T00:00:00.000Z",
  } as ResourceLedgerStore,
  aliasStore: {
    version: 1 as const,
    aliases: {},
    lastUpdated: "2026-12-30T00:00:00.000Z",
  } as EntityAliasStore,
  loadCharacterStates: vi.fn(),
  loadResourceLedger: vi.fn(),
  loadEntityAliases: vi.fn(),
}))

vi.mock("@/lib/novel/character", () => ({
  loadCharacterStates: (...args: unknown[]) => mocks.loadCharacterStates(...args),
  resolveCharacterStateAsOf,
  sliceCharacterStateStoreAsOf,
}))

vi.mock("@/lib/novel/memory", () => ({
  loadResourceLedger: (...args: unknown[]) => mocks.loadResourceLedger(...args),
  sliceResourceLedgerAsOf,
  normalizeResourceCanonicalKey,
}))

vi.mock("@/lib/novel/canon", () => ({
  loadEntityAliases: (...args: unknown[]) => mocks.loadEntityAliases(...args),
}))

function buildSampleStores() {
  const characterStore: CharacterStateStore = {
    lastUpdated: "2026-12-30T00:00:00.000Z",
    characters: [
      {
        characterName: "林玄",
        currentLocation: "陨神渊",
        status: "于陨神渊战死（未来态）",
        equipment: ["碎星戟"],
        abilities: ["裂空斩"],
        relationships: {},
        cultivation: { system: "灵脉修仙", realm: "元婴期", stage: "圆满" },
        isAlive: false,
        deathChapter: 12,
        lastUpdatedChapter: 12,
        lastUpdatedAt: "2026-12-30T00:00:00.000Z",
        chapterSnapshots: {
          "3": {
            chapterNumber: 3,
            currentLocation: "青云峰",
            status: "外门大比获胜，气息沉稳",
            equipment: ["青锋剑"],
            abilities: ["流云步"],
            cultivation: { system: "灵脉修仙", realm: "炼气期", stage: "三层" },
            isAlive: true,
          },
          "12": {
            chapterNumber: 12,
            currentLocation: "陨神渊",
            status: "于陨神渊战死（未来态）",
            equipment: ["碎星戟"],
            abilities: ["裂空斩"],
            cultivation: { system: "灵脉修仙", realm: "元婴期", stage: "圆满" },
            isAlive: false,
            deathChapter: 12,
          },
        },
      },
      {
        characterName: "赤煞魔君",
        currentLocation: "血魔殿",
        status: "第 20 章首次登场",
        equipment: ["血煞幡"],
        abilities: ["血海领域"],
        relationships: {},
        isAlive: true,
        lastUpdatedChapter: 20,
        lastUpdatedAt: "2026-12-30T00:00:00.000Z",
      },
      {
        characterName: "韩老魔",
        currentLocation: "天南城",
        status: "第 15 章闭关出关",
        equipment: ["青竹蜂云剑"],
        abilities: ["大衍决"],
        relationships: {},
        isAlive: true,
        lastUpdatedChapter: 15,
        lastUpdatedAt: "2026-12-30T00:00:00.000Z",
        snapshotWindowTruncated: true,
        chapterSnapshots: {
          "1": {
            chapterNumber: 1,
            currentLocation: "七玄门",
            status: "初入山门",
            equipment: [],
            abilities: [],
            isAlive: true,
          },
          "15": {
            chapterNumber: 15,
            currentLocation: "天南城",
            status: "第 15 章闭关出关",
            equipment: ["青竹蜂云剑"],
            abilities: ["大衍决"],
            isAlive: true,
          },
        },
      },
    ],
  }

  const resourceLedger: ResourceLedgerStore = {
    lastUpdated: "2026-12-30T00:00:00.000Z",
    entries: [
      {
        item: "玄铁令牌",
        canonicalKey: "玄铁令牌",
        currentHolder: "苏婉",
        acquiredChapter: 2,
        currentBalance: 1,
        unit: "枚",
        itemState: "carried",
        locationNote: "贴身玉囊",
        lastAuditedChapter: 10,
        chapterBalances: {
          "2": { chapterNumber: 2, balance: 3, holder: "林玄", unit: "枚" },
          "10": { chapterNumber: 10, balance: 1, holder: "苏婉", unit: "枚" },
        },
        transferHistory: [
          { fromChapter: 2, fromHolder: "", toHolder: "林玄", kind: "gain", stockBalance: 3, unit: "枚" },
          { fromChapter: 10, fromHolder: "林玄", toHolder: "苏婉", kind: "transfer", stockBalance: 1, unit: "枚" },
        ],
      },
      {
        item: "镇魂钟",
        canonicalKey: "镇魂钟",
        currentHolder: "林玄",
        acquiredChapter: 15,
        currentBalance: 1,
        unit: "口",
        lastAuditedChapter: 15,
        transferHistory: [
          { fromChapter: 15, fromHolder: "", toHolder: "林玄", kind: "gain", stockBalance: 1, unit: "口" },
        ],
      },
    ],
  }

  const aliasStore: EntityAliasStore = {
    version: 1,
    aliases: {
      林玄: ["林师兄", "青云剑子"],
    },
    lastUpdated: "2026-12-30T00:00:00.000Z",
  }

  return { characterStore, resourceLedger, aliasStore }
}

function HudTestHarness({
  text,
  filePath = "chapters/第05章-试炼.md",
  asOfChapter,
  entries,
  projectPath = "/mock/book",
}: {
  readonly text: string
  readonly filePath?: string | null
  readonly asOfChapter?: number | null
  readonly entries?: readonly EntityMatcherEntry[]
  readonly projectPath?: string
}) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const hud = useEntityAsofHud({
    projectPath,
    text,
    filePath,
    asOfChapter,
    textareaRef,
    entries,
  })

  return (
    <div>
      <textarea
        ref={textareaRef}
        data-testid="harness-textarea"
        defaultValue={text}
        onKeyDown={hud.handleKeyDown}
        onMouseMove={hud.handleMouseMove}
        onMouseLeave={hud.handleMouseLeave}
      />
      <EntityAsofHud
        state={hud.hudState}
        projectPath={projectPath}
        onClose={hud.closeHud}
        onMouseEnter={hud.handleCardMouseEnter}
        onMouseLeave={hud.handleCardMouseLeave}
      />
    </div>
  )
}

describe("EntityAsofHud & useEntityAsofHud (#143.1)", () => {
  beforeEach(() => {
    const sample = buildSampleStores()
    mocks.characterStore = sample.characterStore
    mocks.resourceLedger = sample.resourceLedger
    mocks.aliasStore = sample.aliasStore
    mocks.loadCharacterStates.mockReset().mockResolvedValue(mocks.characterStore)
    mocks.loadResourceLedger.mockReset().mockResolvedValue(mocks.resourceLedger)
    mocks.loadEntityAliases.mockReset().mockResolvedValue(mocks.aliasStore)
  })

  afterEach(() => {
    vi.useRealTimers()
    cleanup()
  })

  it("F12 命中别名并严格按 asOfChapter 展示角色第 3 章切片，绝不泄露第 12 章未来态", async () => {
    const text = "石阶之上，林师兄手持长剑默然远眺。"
    render(<HudTestHarness text={text} filePath="chapters/第05章-试炼.md" />)

    const textarea = screen.getByTestId("harness-textarea") as HTMLTextAreaElement
    // 光标停在 "林师兄|" 紧贴词尾（offset = 8）
    textarea.selectionStart = 8
    textarea.selectionEnd = 8

    fireEvent.keyDown(textarea, { key: "F12" })

    const hud = await screen.findByTestId("entity-asof-hud")
    expect(hud.getAttribute("data-trigger")).toBe("f12")
    expect(hud.getAttribute("data-as-of-chapter")).toBe("5")
    expect(screen.getByTestId("entity-asof-hud-alias-hit").textContent).toContain("林师兄")

    const characterBlock = await screen.findByTestId("entity-asof-hud-character")
    expect(characterBlock.textContent).toContain("青云峰")
    expect(characterBlock.textContent).toContain("外门大比获胜，气息沉稳")
    expect(characterBlock.textContent).toContain("炼气期")
    expect(characterBlock.textContent).toContain("青锋剑")
    expect(characterBlock.textContent).toContain("存活")
    expect(characterBlock.textContent).toContain("第 3 章")

    // 防未来态剧透断言：第 12 章死亡/地点/武器/境界绝不可出现
    const fullText = hud.textContent ?? ""
    expect(fullText).not.toContain("陨神渊")
    expect(fullText).not.toContain("战死")
    expect(fullText).not.toContain("碎星戟")
    expect(fullText).not.toContain("元婴期")
    expect(fullText).not.toContain("已故")

    // 严格只读：卡片内部无输入框，仅存在关闭按钮
    expect(hud.querySelectorAll("input, textarea")).toHaveLength(0)
    expect(hud.querySelectorAll("button")).toHaveLength(1)

    // 按 Escape 关闭
    fireEvent.keyDown(window, { key: "Escape" })
    await waitFor(() => {
      expect(screen.queryByTestId("entity-asof-hud")).toBeNull()
    })
  })

  it("Alt+Hover 触发物品截止态切片，截断第 10 章未来转移且非 Alt 悬停不误触发", async () => {
    vi.useFakeTimers()
    const text = "他从袖中取出玄铁令牌放在案上。"
    const entries: EntityMatcherEntry[] = [{ canonicalName: "玄铁令牌", kind: "item" }]
    render(<HudTestHarness text={text} filePath="chapters/第05章-试炼.md" entries={entries} />)

    const textarea = screen.getByTestId("harness-textarea") as HTMLTextAreaElement
    textarea.selectionStart = 7
    textarea.selectionEnd = 7

    // 未按 Alt 悬停不应触发
    fireEvent.mouseMove(textarea, { altKey: false, clientX: 100, clientY: 40 })
    await act(async () => {
      vi.advanceTimersByTime(200)
    })
    expect(screen.queryByTestId("entity-asof-hud")).toBeNull()

    // Alt+Hover 触发
    fireEvent.mouseMove(textarea, { altKey: true, clientX: 120, clientY: 50 })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150)
    })

    const hud = screen.getByTestId("entity-asof-hud")
    expect(hud.getAttribute("data-trigger")).toBe("hover")
    const itemBlock = screen.getByTestId("entity-asof-hud-item")
    expect(itemBlock.textContent).toContain("林玄")
    expect(itemBlock.textContent).toContain("3 枚")
    expect(itemBlock.textContent).toContain("第 2 章")

    // 防未来态剧透：第 10 章转移给苏婉与结余 1 枚不得出现
    expect(hud.textContent).not.toContain("苏婉")
    expect(hud.textContent).not.toContain("Ch.10")

    // 鼠标移入卡片保持开启，离开卡片后延迟自动关闭
    fireEvent.mouseLeave(textarea)
    fireEvent.mouseEnter(hud)
    await act(async () => {
      vi.advanceTimersByTime(250)
    })
    expect(screen.queryByTestId("entity-asof-hud")).not.toBeNull()

    fireEvent.mouseLeave(hud)
    await act(async () => {
      vi.advanceTimersByTime(220)
    })
    expect(screen.queryByTestId("entity-asof-hud")).toBeNull()
  })

  it("未来章才登场角色与未来章才获取物品均进入防剧透屏蔽态，不泄露未来信息", async () => {
    const entries: EntityMatcherEntry[] = [
      { canonicalName: "赤煞魔君", kind: "character" },
      { canonicalName: "镇魂钟", kind: "item" },
    ]
    const text = "传闻赤煞魔君与镇魂钟皆藏于禁地。"
    render(<HudTestHarness text={text} asOfChapter={5} entries={entries} />)

    const textarea = screen.getByTestId("harness-textarea") as HTMLTextAreaElement
    // 命中第 20 章才登场的赤煞魔君
    textarea.selectionStart = 3
    textarea.selectionEnd = 3
    fireEvent.keyDown(textarea, { key: "F12" })

    const guardedChar = await screen.findByTestId("entity-asof-hud-spoiler-guarded")
    expect(guardedChar.textContent).toContain("第 5 章")
    expect(screen.getByTestId("entity-asof-hud").textContent).not.toContain("血魔殿")

    // 切换命中第 15 章才获取的镇魂钟
    textarea.selectionStart = 8
    textarea.selectionEnd = 8
    fireEvent.keyDown(textarea, { key: "F12" })

    await waitFor(() => {
      const hud = screen.getByTestId("entity-asof-hud")
      expect(hud.getAttribute("data-entity-kind")).toBe("item")
      expect(screen.getByTestId("entity-asof-hud-spoiler-guarded").textContent).toContain("第 5 章")
      expect(hud.textContent).not.toContain("林玄")
    })
  })

  it("命中已裁剪历史滑窗时不静默回退第 1 章冒充，且非章节文档显示无章号提示", async () => {
    const entries: EntityMatcherEntry[] = [{ canonicalName: "韩老魔", kind: "character" }]
    const text = "韩老魔神色平静。"
    const { rerender } = render(
      <HudTestHarness text={text} asOfChapter={8} entries={entries} />,
    )

    const textarea = screen.getByTestId("harness-textarea") as HTMLTextAreaElement
    textarea.selectionStart = 1
    textarea.selectionEnd = 1
    fireEvent.keyDown(textarea, { key: "F12" })

    const truncated = await screen.findByTestId("entity-asof-hud-spoiler-guarded")
    expect(truncated.textContent).toContain("已裁剪历史窗口")
    expect(screen.getByTestId("entity-asof-hud").textContent).not.toContain("七玄门")
    expect(screen.getByTestId("entity-asof-hud").textContent).not.toContain("天南城")

    // 非章节文档（无章号）
    rerender(<HudTestHarness text={text} filePath="wiki/人物设定.md" entries={entries} />)
    fireEvent.keyDown(textarea, { key: "F12" })
    const noChapter = await screen.findByTestId("entity-asof-hud-no-chapter")
    expect(noChapter.textContent).toContain("未识别到章号")

    // 点击关闭按钮关闭
    fireEvent.click(screen.getByTestId("entity-asof-hud-close"))
    expect(screen.queryByTestId("entity-asof-hud")).toBeNull()
  })

  it("在途 ensureMatcherIndex 解析前触发 closeHud 或切章时作废旧回调，绝不弹出幽灵 HUD", async () => {
    let resolveChars!: (store: CharacterStateStore) => void
    mocks.loadCharacterStates.mockImplementationOnce(
      () => new Promise<CharacterStateStore>((resolve) => { resolveChars = resolve }),
    )

    const text = "石阶之上，林师兄手持长剑默然远眺。"
    const { rerender } = render(<HudTestHarness text={text} filePath="chapters/第05章-试炼.md" />)
    const textarea = screen.getByTestId("harness-textarea") as HTMLTextAreaElement
    textarea.selectionStart = 6
    textarea.selectionEnd = 6
    fireEvent.keyDown(textarea, { key: "F12" })
    await waitFor(() => expect(mocks.loadCharacterStates).toHaveBeenCalledTimes(1))

    // 在途请求未返回前切换章节，递增 requestSeqRef 作废旧回调
    rerender(<HudTestHarness text={text} filePath="chapters/第06章-新章.md" />)

    await act(async () => {
      resolveChars(mocks.characterStore)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(screen.queryByTestId("entity-asof-hud")).toBeNull()
  })

  it("#209-3: resolves Alt+Hover character offset on soft-wrapped Chinese paragraphs via mirror div Range rects and falls back cleanly in jsdom", async () => {
    // 无换行的长中文段落：前 10 字在第 1 视觉行，第 10..19 字在第 2 视觉行（「林玄」位于 offset 12..13）
    const wrappedText = "青石古道雾气弥漫夜色微凉林玄持剑独立于断崖之畔"
    const { rerender } = render(<HudTestHarness text={wrappedText} filePath="chapters/第05章-试炼.md" />)
    const textarea = screen.getByTestId("harness-textarea") as HTMLTextAreaElement

    vi.spyOn(textarea, "getBoundingClientRect").mockReturnValue({
      x: 100,
      y: 50,
      top: 50,
      left: 100,
      right: 300,
      bottom: 250,
      width: 200,
      height: 200,
      toJSON: () => ({}),
    } as DOMRect)

    // 1. jsdom 默认 Range rect 全 0 时优雅回退不崩溃（含空文本分支）
    fireEvent.mouseMove(textarea, { altKey: true, clientX: 140, clientY: 60 })
    rerender(<HudTestHarness text="" filePath="chapters/第05章-试炼.md" />)
    fireEvent.mouseMove(textarea, { altKey: true, clientX: 140, clientY: 60 })
    rerender(<HudTestHarness text={wrappedText} filePath="chapters/第05章-试炼.md" />)

    // 2. 模拟真实浏览器软折行几何（每行 10 字、每字宽 20px、行高 30px）
    const origCreateRange = document.createRange.bind(document)
    const createRangeSpy = vi.spyOn(document, "createRange").mockImplementation(() => {
      const range = origCreateRange()
      let capturedStart = 0
      const origSetStart = range.setStart.bind(range)
      range.setStart = (node: Node, offset: number) => {
        capturedStart = offset
        origSetStart(node, offset)
      }
      range.getBoundingClientRect = () => {
        const visualLine = Math.floor(capturedStart / 10)
        const col = capturedStart % 10
        const top = visualLine * 30
        const left = col * 20
        return {
          x: left,
          y: top,
          top,
          left,
          right: left + 20,
          bottom: top + 30,
          width: 20,
          height: 30,
          toJSON: () => ({}),
        } as DOMRect
      }
      return range
    })

    try {
      // 悬停在视觉第 2 行（y = 50 + 40 -> relY = 40）、第 3 个字（x = 100 + 50 -> relX = 50）=> offset 12（「林玄」）
      fireEvent.mouseMove(textarea, { altKey: true, clientX: 150, clientY: 90 })
      const hud = await screen.findByTestId("entity-asof-hud")
      expect(hud.getAttribute("data-trigger")).toBe("hover")
      expect(hud.textContent).toContain("林玄")
      const characterBlock = await screen.findByTestId("entity-asof-hud-character")
      expect(characterBlock.textContent).toContain("青云峰")

      // 悬停在视觉第 3 行末尾空白处仍夹取到该行末字且不崩溃
      fireEvent.mouseMove(textarea, { altKey: true, clientX: 290, clientY: 120 })
    } finally {
      createRangeSpy.mockRestore()
    }
  })
})
