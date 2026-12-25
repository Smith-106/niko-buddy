// SPDX-License-Identifier: GPL-3.0-only
// @vitest-environment jsdom

import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { KeyboardEvent as ReactKeyboardEvent } from "react"

const uiMocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  lockState: vi.fn(async () => "locked" as "locked" | "unlocked" | "not_configured"),
  verifyPassphrase: vi.fn(async (_v: string) => false),
  lockAppNow: vi.fn(async () => "locked" as "locked" | "unlocked" | "not_configured"),
  startAppLockIdleMonitor: vi.fn((..._args: unknown[]) => vi.fn()),
  notifyAppLockStateChanged: vi.fn(),
  dispatchAppLockNow: vi.fn(),
  getAppLockIdleMinutes: vi.fn(() => 15),
  setActiveView: vi.fn(),
  setSelectedFile: vi.fn(),
  projectPath: "C:/workspace/novel",
  transcript: [] as unknown[],
}))

vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>()
  return {
    ...actual,
    useTranslation: () => ({ t: (k: string) => k }),
  }
})

vi.mock("@/lib/platform", () => ({
  isTauri: () => uiMocks.isTauri(),
}))

vi.mock("@/lib/app-lock/lock-client", () => ({
  MIN_PASSPHRASE_LEN: 8,
  isPassphraseAcceptable: (v: string) => v.length >= 8,
  shouldShowOverlay: (s: string) => s === "locked",
  lockState: () => uiMocks.lockState(),
  verifyPassphrase: (v: string) => uiMocks.verifyPassphrase(v),
}))

vi.mock("@/lib/app-lock-idle", () => ({
  APP_LOCK_NOW_EVENT: "niko:app-lock-now",
  APP_LOCK_STATE_CHANGED_EVENT: "niko:app-lock-state-changed",
  dispatchAppLockNow: () => uiMocks.dispatchAppLockNow(),
  getAppLockIdleMinutes: () => uiMocks.getAppLockIdleMinutes(),
  lockAppNow: () => uiMocks.lockAppNow(),
  notifyAppLockStateChanged: (...args: unknown[]) => uiMocks.notifyAppLockStateChanged(...args),
  startAppLockIdleMonitor: (...args: unknown[]) => uiMocks.startAppLockIdleMonitor(...args),
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: (selector: (s: unknown) => unknown) =>
    selector({
      project: uiMocks.projectPath ? { path: uiMocks.projectPath } : null,
      setActiveView: uiMocks.setActiveView,
      setSelectedFile: uiMocks.setSelectedFile,
    }),
}))

vi.mock("@/stores/antigravity-acp-store", () => ({
  useAntigravityAcpStore: (selector: (s: unknown) => unknown) =>
    selector({ transcript: uiMocks.transcript }),
}))

import {
  clearChapterUndoHistory,
  useWritingUndoHistory,
} from "@/components/editor/writing-undo-history"
import { MonacoDiffEditor } from "@/components/novel/monaco-diff-editor"
import { WorldGeographyPlanesPanel } from "@/components/novel/world-geography-planes-panel"
import { AcpStewardReceiptStrip } from "@/components/novel/antigravity-acp-steward-strip"
import {
  APP_LOCK_CONFIGURED_STORAGE_KEY,
  AppLockOverlay,
} from "@/components/lock/AppLockOverlay"
import { STEWARD_NAVIGATE_EVENT } from "@/lib/mcp/steward-bridge"
import type { WorldBlueprint } from "@/lib/novel/canon"

describe("v2.52.0 coverage UI batch 7", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearChapterUndoHistory()
    localStorage.clear()
    uiMocks.isTauri.mockReturnValue(true)
    uiMocks.lockState.mockResolvedValue("locked")
    uiMocks.verifyPassphrase.mockResolvedValue(false)
    uiMocks.lockAppNow.mockResolvedValue("locked")
    uiMocks.projectPath = "C:/workspace/novel"
    uiMocks.transcript = []
  })

  afterEach(() => {
    vi.restoreAllMocks()
    clearChapterUndoHistory()
  })

  it("covers writing-undo-history char budget redo eviction, >16 LRU chapters, coalesce branches, and 500-entry cap", () => {
    const textarea = document.createElement("textarea")
    textarea.value = "init"
    const textareaRef = { current: textarea }
    const headingRef = { current: "H1" }
    const valueRef = { current: "init" }
    const setValue = vi.fn((next: string) => {
      valueRef.current = next
      textarea.value = next
    })
    const markDirty = vi.fn()
    const rebuild = vi.fn()
    const scheduleRaf = vi.fn((_k, task: () => void) => {
      task()
      return () => undefined
    })
    const resize = vi.fn()

    // >16 chapters LRU eviction
    const { result, rerender } = renderHook(
      ({ filePath }: { filePath: string }) =>
        useWritingUndoHistory({
          filePath,
          textareaRef,
          headingRef,
          valueRef,
          setValue,
          markDirty,
          rebuild,
          scheduleRaf,
          resize,
        }),
      { initialProps: { filePath: "C:/proj/ch0.md" } },
    )
    for (let i = 1; i <= 18; i += 1) {
      rerender({ filePath: `C:/proj/ch${i}.md` })
      act(() => {
        result.current.recordSnapshot({ value: `v${i}`, start: 0, end: 0 }, { forceCommit: true })
      })
    }

    // clearChapterUndoHistory exact path without :: and recordExternalReplacement after clear
    clearChapterUndoHistory("C:/proj/ch18.md")
    act(() => {
      result.current.recordExternalReplacement({ value: "ignored-after-clear", start: 0, end: 0 })
      result.current.recordSnapshot({ value: "base", start: 0, end: 0 }, { forceCommit: true })
      // Coalesce branch: cursor jump > 12 chars within 500ms -> does NOT coalesce
      result.current.recordSnapshot({ value: "base+jump", start: 20, end: 20 })
      // Coalesce branch: nextValue undefined within delta <= 12 -> coalesces
      result.current.recordSnapshot({ value: "base+jump2", start: 21, end: 21 })
      // Coalesce branch: nextValue delta > 12 -> forces push
      result.current.recordSnapshot(
        { value: "base+jump3", start: 22, end: 22 },
        { nextValue: "base+jump3_plus_more_than_twelve_chars" },
      )
    })

    // Redo char-budget eviction (>8_000_000 chars)
    const bigChunk = "a".repeat(2_200_000)
    const makeKeyEvt = (key: string, shiftKey = false) =>
      ({
        key,
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey,
        preventDefault: vi.fn(),
        currentTarget: textarea,
        nativeEvent: { isComposing: false, keyCode: 0 },
      }) as unknown as ReactKeyboardEvent<HTMLTextAreaElement>

    rerender({ filePath: "C:/proj/big.md" })
    act(() => {
      for (let i = 0; i < 4; i += 1) {
        result.current.recordSnapshot({ value: `${i}${bigChunk}`, start: 0, end: 0 }, { forceCommit: true })
      }
      valueRef.current = `4${bigChunk}`
      textarea.value = valueRef.current
      for (let i = 0; i < 4; i += 1) {
        result.current.handleUndoRedoKeyDown(makeKeyEvt("z"))
      }
    })
    expect(setValue).toHaveBeenCalled()

    // >500 entries destStack cap
    rerender({ filePath: "C:/proj/many.md" })
    act(() => {
      for (let i = 0; i < 505; i += 1) {
        result.current.recordSnapshot({ value: `s-${i}`, start: 0, end: 0 }, { forceCommit: true })
      }
      for (let i = 0; i < 505; i += 1) {
        result.current.handleUndoRedoKeyDown(makeKeyEvt("z"))
      }
    })
    expect(markDirty).toHaveBeenCalled()
  })

  it("covers MonacoDiffEditor empty state, long-line fallback, unified mode, editing, and missing MutationObserver", () => {
    const origMO = globalThis.MutationObserver
    try {
      // @ts-expect-error testing missing MutationObserver guard
      globalThis.MutationObserver = undefined
      const { unmount } = render(<MonacoDiffEditor original="" modified="" readOnly />)
      expect(screen.getByTestId("diff-empty-state")).toBeTruthy()
      unmount()

      const longA = "A".repeat(2100)
      const longB = "B".repeat(2100)
      const onChange = vi.fn()
      render(
        <MonacoDiffEditor
          original={`same\n\n${longA}\nremoved-line`}
          modified={`same\n\n${longB}\n\ninserted-line`}
          language="json"
          onModifiedChange={onChange}
        />,
      )
      fireEvent.click(screen.getByTestId("diff-view-unified"))
      expect(screen.getByTestId("lightweight-diff-editor").getAttribute("data-view-mode")).toBe("unified")

      const ta = screen.getByTestId("diff-modified-textarea")
      fireEvent.change(ta, { target: { value: "same\nupdated" } })
      expect(onChange).toHaveBeenCalledWith("same\nupdated")

      fireEvent.click(screen.getByTestId("diff-edit-toggle"))
      expect(screen.queryByTestId("diff-modified-textarea")).toBeNull()
    } finally {
      globalThis.MutationObserver = origMO
    }
  })

  it("covers WorldGeographyPlanesPanel Escape handling, validation errors, cyclic locations, and planes", async () => {
    const onUpsertLocation = vi.fn(async () => true)
    const onRemoveLocation = vi.fn(async () => true)
    const onUpsertPlane = vi.fn(async () => true)
    const onRemovePlane = vi.fn(async () => true)

    const blueprint: WorldBlueprint = {
      locations: [
        { id: "l1", name: "北境", parentId: "l2", regionType: "region", faction: "玄宗" },
        { id: "l2", name: "雪原", parentId: "l1", regionType: "city" },
      ],
      planes: [{ id: "p1", name: "秘境一", ruleOverride: "禁飞", timeRatio: "1:10", entryCondition: "筑基", riskNote: "雷劫" }],
      layers: { factions: ["玄宗", "赤盟"] },
    } as unknown as WorldBlueprint

    render(
      <WorldGeographyPlanesPanel
        blueprint={blueprint}
        castLocations={[{ location: "未收录古镇" }]}
        projectPath="/proj"
        saving={false}
        onUpsertLocation={onUpsertLocation}
        onRemoveLocation={onRemoveLocation}
        onUpsertPlane={onUpsertPlane}
        onRemovePlane={onRemovePlane}
      />,
    )

    // Capture unlisted cast location
    fireEvent.click(screen.getByTestId("world-location-capture-未收录古镇"))
    expect(onUpsertLocation).toHaveBeenCalled()

    // InlineConfirmDelete Escape closes confirm
    fireEvent.click(screen.getByTestId("world-location-delete-l1"))
    const alertDialog = screen.getByRole("alertdialog")
    fireEvent.keyDown(alertDialog, { key: "Escape" })
    expect(screen.queryByRole("alertdialog")).toBeNull()

    // LocationEditorForm Escape closes form
    fireEvent.click(screen.getByTestId("world-location-add-btn"))
    const locForm = screen.getByTestId("world-location-form")
    fireEvent.keyDown(locForm, { key: "Escape" })
    expect(screen.queryByTestId("world-location-form")).toBeNull()

    // Open planes accordion -> open plane form -> Escape -> reopen & save valid plane
    fireEvent.click(screen.getByTestId("world-planes-toggle"))
    fireEvent.click(screen.getByTestId("world-plane-add-btn"))
    fireEvent.keyDown(screen.getByTestId("world-plane-form"), { key: "Escape" })
    expect(screen.queryByTestId("world-plane-form")).toBeNull()

    fireEvent.click(screen.getByTestId("world-plane-add-btn"))
    fireEvent.change(screen.getByTestId("world-plane-name-input"), { target: { value: "虚界" } })
    fireEvent.change(screen.getByTestId("world-plane-rule-input"), { target: { value: "灵力翻倍" } })
    fireEvent.click(screen.getByTestId("world-plane-save-btn"))
    await waitFor(() => expect(onUpsertPlane).toHaveBeenCalled())
  })

  it("covers AcpStewardReceiptStrip navigation branches, invalid root guard, pagination, and dismiss", () => {
    uiMocks.transcript = [
      {
        id: "m1",
        tools: [
          { id: "t1", title: "planning.upsert_scene_beat", status: "completed" },
          { id: "t2", title: "planning.upsert_storyline", status: "completed" },
          { id: "t3", title: "planning.upsert_chronicle", status: "completed" },
          { id: "t4", title: "planning.upsert_character_state", status: "completed" },
          { id: "t5", title: "world.set_genre", status: "completed" },
          { id: "t6", title: "world.upsert_section", status: "completed" },
          { id: "t7", title: "character.upsert_aura", status: "completed" },
          { id: "t8", title: "review.update_anti_ai_rule", status: "completed" },
          { id: "t9", title: "ops.export_book", status: "completed" },
        ],
      },
    ]
    const t = ((k: string) => k) as unknown as Parameters<typeof AcpStewardReceiptStrip>[0]["t"]

    const { rerender } = render(<AcpStewardReceiptStrip activeSlot="reviewer" t={t} />)
    expect(screen.queryByTestId("acp-steward-receipt-strip")).toBeNull()

    // Invalid lexical projectPath root prevents open_file navigation
    uiMocks.projectPath = "C:invalid-relative-drive"
    rerender(<AcpStewardReceiptStrip activeSlot="writer" t={t} />)

    act(() => {
      window.dispatchEvent(
        new CustomEvent(STEWARD_NAVIGATE_EVENT, {
          detail: { action: "open_file", filePath: "wiki/ch1.md", timestamp: 100 },
        }),
      )
    })
    fireEvent.click(screen.getByTestId("acp-steward-receipt-open-btn"))
    expect(uiMocks.setSelectedFile).not.toHaveBeenCalled()

    // Valid root + open_file (new t reference bypasses React.memo)
    uiMocks.projectPath = "C:/workspace/novel"
    const t2 = ((k: string) => k) as unknown as Parameters<typeof AcpStewardReceiptStrip>[0]["t"]
    rerender(<AcpStewardReceiptStrip activeSlot="writer" t={t2} />)
    fireEvent.click(screen.getByTestId("acp-steward-receipt-open-btn"))
    expect(uiMocks.setSelectedFile).toHaveBeenCalledWith("C:/workspace/novel/wiki/ch1.md")
    expect(uiMocks.setActiveView).toHaveBeenCalledWith("wiki")

    // Dismiss nav receipt and step through tool receipts (ops.export_book, review.update_anti_ai_rule, character, world, world.set_genre)
    fireEvent.click(screen.getByTestId("acp-steward-receipt-dismiss-current"))
    fireEvent.click(screen.getByTestId("acp-steward-receipt-open-btn"))
    expect(uiMocks.setActiveView).toHaveBeenCalledWith("workbench")

    fireEvent.click(screen.getByTestId("acp-steward-receipt-next"))
    fireEvent.click(screen.getByTestId("acp-steward-receipt-open-btn"))
    expect(uiMocks.setActiveView).toHaveBeenCalledWith("antiAiRules")

    fireEvent.click(screen.getByTestId("acp-steward-receipt-next"))
    fireEvent.click(screen.getByTestId("acp-steward-receipt-open-btn"))
    expect(uiMocks.setActiveView).toHaveBeenCalledWith("soul")

    fireEvent.click(screen.getByTestId("acp-steward-receipt-next"))
    fireEvent.click(screen.getByTestId("acp-steward-receipt-open-btn"))
    expect(uiMocks.setActiveView).toHaveBeenCalledWith("worldLibrary")

    fireEvent.click(screen.getByTestId("acp-steward-receipt-next"))
    fireEvent.click(screen.getByTestId("acp-steward-receipt-open-btn"))
    expect(uiMocks.setActiveView).toHaveBeenCalledWith("genreLibrary")

    fireEvent.click(screen.getByTestId("acp-steward-receipt-prev"))
    fireEvent.click(screen.getByTestId("acp-steward-receipt-dismiss"))
    expect(screen.queryByTestId("acp-steward-receipt-strip")).toBeNull()
  })

  it("covers AppLockOverlay not_configured marker clear, Escape shield, concurrent lock, and unmount mid-lock", async () => {
    localStorage.setItem(APP_LOCK_CONFIGURED_STORAGE_KEY, "1")
    const onReady = vi.fn()
    const onLockStateChange = vi.fn()
    uiMocks.lockState.mockResolvedValueOnce("not_configured")

    const { unmount } = render(
      <AppLockOverlay onReady={onReady} onLockStateChange={onLockStateChange} />,
    )
    await waitFor(() => expect(onReady).toHaveBeenCalledTimes(1))
    expect(localStorage.getItem(APP_LOCK_CONFIGURED_STORAGE_KEY)).toBeNull()
    expect(onLockStateChange).toHaveBeenCalledWith(false)
    unmount()

    // Locked overlay Escape keydown inside and outside overlay
    const { unmount: unmountLocked } = render(<AppLockOverlay initialState="locked" />)
    const overlay = screen.getByTestId("app-lock-overlay")
    const escInside = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
    overlay.dispatchEvent(escInside)
    expect(escInside.defaultPrevented).toBe(true)

    const outsideBtn = document.createElement("button")
    document.body.appendChild(outsideBtn)
    const outsideKey = new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true })
    outsideBtn.dispatchEvent(outsideKey)
    expect(outsideKey.defaultPrevented).toBe(true)
    outsideBtn.remove()

    // Already locked ignores APP_LOCK_NOW_EVENT
    act(() => {
      window.dispatchEvent(new Event("niko:app-lock-now"))
    })
    expect(uiMocks.lockAppNow).not.toHaveBeenCalled()
    unmountLocked()

    // Unlocked -> concurrent lock triggers once; unmount before resolve hits mountedRef guard
    let resolveLock!: (s: "locked" | "unlocked" | "not_configured") => void
    uiMocks.lockAppNow.mockImplementationOnce(
      () => new Promise<"locked" | "unlocked" | "not_configured">((res) => { resolveLock = res }),
    )
    const { unmount: unmountUnlocked } = render(<AppLockOverlay initialState="unlocked" />)
    act(() => {
      window.dispatchEvent(new Event("niko:app-lock-now"))
      window.dispatchEvent(new Event("niko:app-lock-now"))
    })
    expect(uiMocks.lockAppNow).toHaveBeenCalledTimes(1)
    unmountUnlocked()
    await act(async () => {
      resolveLock("locked")
      await Promise.resolve()
    })

    // Unlocked -> lockAppNow rejects after unmount hits catch mountedRef guard
    let rejectLock!: (e: Error) => void
    uiMocks.lockAppNow.mockImplementationOnce(
      () => new Promise<"locked" | "unlocked" | "not_configured">((_res, rej) => { rejectLock = rej }),
    )
    const { unmount: unmountUnlocked2 } = render(<AppLockOverlay initialState="unlocked" />)
    act(() => {
      window.dispatchEvent(new Event("niko:app-lock-now"))
    })
    unmountUnlocked2()
    await act(async () => {
      rejectLock(new Error("ipc dropped"))
      await Promise.resolve()
    })
  })
})
