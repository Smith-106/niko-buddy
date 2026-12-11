// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { setupDomGlobals } from "@/test-helpers/component-test-utils"

setupDomGlobals()

const mocks = vi.hoisted(() => ({
  wikiState: {
    project: { path: "/books/demo-novel", name: "Demo" } as { path: string; name: string } | null,
    dataVersion: 1,
    bumpDataVersion: vi.fn(),
    navigateWithReturn: vi.fn(),
    setSelectedReviewDimension: vi.fn(),
  },
  loadSettingProjection: vi.fn(),
  listBindableNovelCharacters: vi.fn(),
  loadAssetLibrarySnapshot: vi.fn(),
  loadAssetLibraryArtifact: vi.fn(),
  loadCharacterWorkstationStore: vi.fn(),
  migrateLegacyWorkstationDrafts: vi.fn(),
  saveCharacterWorkstationDraft: vi.fn(),
  syncWorkstationDraftToCanonicalEntity: vi.fn(),
  relationSectionRenderSpy: vi.fn(),
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: (selector: (s: typeof mocks.wikiState) => unknown) => selector(mocks.wikiState),
  }
})

vi.mock("@/lib/novel/control-plane", () => ({
  loadSettingProjection: (...args: unknown[]) => mocks.loadSettingProjection(...args),
}))

vi.mock("@/lib/novel/skills", () => ({
  loadAssetLibrarySnapshot: (...args: unknown[]) => mocks.loadAssetLibrarySnapshot(...args),
  loadAssetLibraryArtifact: (...args: unknown[]) => mocks.loadAssetLibraryArtifact(...args),
}))

vi.mock("@/lib/novel/character", () => ({
  listBindableNovelCharacters: (...args: unknown[]) => mocks.listBindableNovelCharacters(...args),
  loadCharacterWorkstationStore: (...args: unknown[]) => mocks.loadCharacterWorkstationStore(...args),
  migrateLegacyWorkstationDrafts: (...args: unknown[]) => mocks.migrateLegacyWorkstationDrafts(...args),
  saveCharacterWorkstationDraft: (...args: unknown[]) => mocks.saveCharacterWorkstationDraft(...args),
  syncWorkstationDraftToCanonicalEntity: (...args: unknown[]) =>
    mocks.syncWorkstationDraftToCanonicalEntity(...args),
  toCharacterWorkstationDraftMap: (store: { entries?: Record<string, { draft: string }> }) => {
    const out: Record<string, string> = {}
    for (const [id, entry] of Object.entries(store.entries ?? {})) {
      out[id] = entry.draft
    }
    return out
  },
}))

vi.mock("./character-relation-canvas", () => ({
  CharacterRelationSection: (props: {
    activeCharacterId?: string | null
    onSelectCharacter?: (id: string) => void
  }) => {
    mocks.relationSectionRenderSpy(props)
    return (
      <div
        data-testid="mock-character-relation-section"
        data-active-id={props.activeCharacterId ?? ""}
      />
    )
  },
}))

import { SoulCharacterWorkstation } from "./soul-character-workstation"

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

describe("SoulCharacterWorkstation (REV2-023 debounced persistence & relation graph isolation)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.wikiState.project = { path: "/books/demo-novel", name: "Demo" }
    mocks.wikiState.dataVersion = 1

    mocks.loadSettingProjection.mockResolvedValue({
      cast: [
        { name: "林烬", location: "旧城", relationCount: 2, isAlive: true },
        { name: "苏晚", location: "医馆", relationCount: 1, isAlive: true },
      ],
      edges: [{ from: "林烬", to: "苏晚", description: "同伴", lastChapter: 1 }],
    })
    mocks.listBindableNovelCharacters.mockResolvedValue(["林烬", "苏晚"])
    mocks.loadAssetLibrarySnapshot.mockResolvedValue({ present: false })
    mocks.loadAssetLibraryArtifact.mockResolvedValue(null)
    mocks.loadCharacterWorkstationStore.mockResolvedValue({
      version: 1,
      updatedAt: "2026-12-11T00:00:00Z",
      entries: {
        林烬: { draft: "初始草稿", updatedAt: "2026-12-11T00:00:00Z" },
      },
    })
    mocks.migrateLegacyWorkstationDrafts.mockResolvedValue({
      version: 1,
      updatedAt: "2026-12-11T00:00:00Z",
      entries: {},
    })
    mocks.saveCharacterWorkstationDraft.mockResolvedValue({
      version: 1,
      updatedAt: "2026-12-11T00:00:01Z",
      entries: {},
    })
    mocks.syncWorkstationDraftToCanonicalEntity.mockResolvedValue({
      entityPath: "wiki/entities/characters/林烬.md",
      committedAt: "2026-12-11T00:00:02Z",
    })
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it("coalesces rapid keystrokes into a single debounced disk write after 400ms", async () => {
    vi.useFakeTimers()
    render(<SoulCharacterWorkstation />)
    await flushMicrotasks()

    const textarea = screen.getByTestId("station-draft-林烬") as HTMLTextAreaElement
    expect(textarea.value).toBe("初始草稿")

    // 连续高速输入 30 次按键（总耗时 < 400ms）
    for (let i = 1; i <= 30; i += 1) {
      fireEvent.change(textarea, { target: { value: `草稿更新-${i}` } })
      await act(async () => {
        vi.advanceTimersByTime(10)
      })
    }

    // 界面受控输入立即可见，但磁盘写入在防抖窗口内应为 0 次
    expect(textarea.value).toBe("草稿更新-30")
    expect(mocks.saveCharacterWorkstationDraft).not.toHaveBeenCalled()

    // 再过 390ms 达到 400ms 防抖窗口，仅触发 1 次写盘且保留最终稿
    await act(async () => {
      vi.advanceTimersByTime(400)
    })
    await flushMicrotasks()

    expect(mocks.saveCharacterWorkstationDraft).toHaveBeenCalledTimes(1)
    expect(mocks.saveCharacterWorkstationDraft).toHaveBeenCalledWith(
      "/books/demo-novel",
      "林烬",
      "草稿更新-30",
    )
  })

  it("flushes pending draft immediately on character switch and on unmount without losing keystrokes", async () => {
    vi.useFakeTimers()
    const { unmount } = render(<SoulCharacterWorkstation />)
    await flushMicrotasks()

    const linTextarea = screen.getByTestId("station-draft-林烬")
    fireEvent.change(linTextarea, { target: { value: "切人前未到防抖窗口的草稿" } })
    expect(mocks.saveCharacterWorkstationDraft).not.toHaveBeenCalled()

    // 立即切换到「苏晚」工位，触发同步冲刷
    fireEvent.click(screen.getByTestId("workstation-tab-苏晚"))
    await flushMicrotasks()

    expect(mocks.saveCharacterWorkstationDraft).toHaveBeenCalledTimes(1)
    expect(mocks.saveCharacterWorkstationDraft).toHaveBeenCalledWith(
      "/books/demo-novel",
      "林烬",
      "切人前未到防抖窗口的草稿",
    )

    // 在「苏晚」工位输入后立即卸载组件，触发卸载冲刷
    const suTextarea = screen.getByTestId("station-draft-苏晚")
    fireEvent.change(suTextarea, { target: { value: "卸载前最后草稿" } })
    expect(mocks.saveCharacterWorkstationDraft).toHaveBeenCalledTimes(1)

    unmount()
    await flushMicrotasks()

    expect(mocks.saveCharacterWorkstationDraft).toHaveBeenCalledTimes(2)
    expect(mocks.saveCharacterWorkstationDraft).toHaveBeenLastCalledWith(
      "/books/demo-novel",
      "苏晚",
      "卸载前最后草稿",
    )
  })

  it("flushes pending draft before committing to canonical entity and avoids duplicate delayed writes", async () => {
    vi.useFakeTimers()
    const callOrder: string[] = []
    mocks.saveCharacterWorkstationDraft.mockImplementation(async () => {
      callOrder.push("saveDraft")
      return { version: 1, updatedAt: "2026-12-11T00:00:01Z", entries: {} }
    })
    mocks.syncWorkstationDraftToCanonicalEntity.mockImplementation(async () => {
      callOrder.push("commitCanonical")
      return { entityPath: "wiki/entities/characters/林烬.md", committedAt: "2026-12-11T00:00:02Z" }
    })

    render(<SoulCharacterWorkstation />)
    await flushMicrotasks()

    fireEvent.change(screen.getByTestId("station-draft-林烬"), {
      target: { value: "欲望：守住旧城" },
    })
    expect(mocks.saveCharacterWorkstationDraft).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId("station-commit-btn-林烬"))
    fireEvent.click(screen.getByTestId("station-commit-confirm-action-林烬"))
    await flushMicrotasks()

    expect(callOrder).toEqual(["saveDraft", "commitCanonical"])

    // 等待防抖时间过去后，不应重复触发过期写盘
    await act(async () => {
      vi.advanceTimersByTime(600)
    })
    await flushMicrotasks()
    expect(mocks.saveCharacterWorkstationDraft).toHaveBeenCalledTimes(1)
  })

  it("isolates memoized CharacterRelationSection so typing in draft fields does not re-render it", async () => {
    render(<SoulCharacterWorkstation />)
    await screen.findByTestId("mock-character-relation-section")

    const initialRenderCount = mocks.relationSectionRenderSpy.mock.calls.length
    expect(initialRenderCount).toBeGreaterThanOrEqual(1)

    const textarea = screen.getByTestId("station-draft-林烬")
    for (let i = 1; i <= 20; i += 1) {
      fireEvent.change(textarea, { target: { value: `高频打字-${i}` } })
    }

    // 高频输入期间关系图画布渲染次数完全不变（0 次多余重渲染）
    expect(mocks.relationSectionRenderSpy).toHaveBeenCalledTimes(initialRenderCount)

    // 切换选中角色后，关系图画布按预期响应并更新 activeCharacterId
    fireEvent.click(screen.getByTestId("workstation-tab-苏晚"))
    expect(mocks.relationSectionRenderSpy).toHaveBeenCalledTimes(initialRenderCount + 1)
    expect(screen.getByTestId("mock-character-relation-section")).toHaveAttribute(
      "data-active-id",
      "苏晚",
    )
  })
})
