// SPDX-License-Identifier: GPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  EDITOR_FONT_OPTIONS,
  EDITOR_TYPOGRAPHY_BOUNDS,
  EDITOR_TYPOGRAPHY_PRESETS,
  typographyToCssVars,
  useEditorTypographyStore,
} from "./editor-typography-store"

const STORAGE_KEY = "niko-buddy-editor-typography-v1"

beforeEach(() => {
  localStorage.clear()
  useEditorTypographyStore.getState().resetTypography()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("editor-typography-store", () => {
  it("provides independent default settings and valid preset/font metadata", () => {
    const state = useEditorTypographyStore.getState()
    expect(state.presetId).toBe("default")
    expect(state.fontFamily).toBe("sans")
    expect(state.fontSizePx).toBe(17)
    expect(state.lineHeight).toBe(1.95)
    expect(state.paragraphSpacingEm).toBe(0.8)
    expect(state.firstLineIndentEm).toBe(0)
    expect(state.maxWidthPx).toBe(840)
    expect(state.typewriterMode).toBe(false)
    expect(EDITOR_TYPOGRAPHY_PRESETS.length).toBe(4)
    expect(EDITOR_FONT_OPTIONS.length).toBe(4)
  })

  it("switches presets while preserving typewriterMode and switches to custom on manual edits", () => {
    const store = useEditorTypographyStore.getState()
    store.setTypewriterMode(true)
    store.applyPreset("print-book")

    let state = useEditorTypographyStore.getState()
    expect(state.presetId).toBe("print-book")
    expect(state.fontFamily).toBe("serif")
    expect(state.fontSizePx).toBe(18)
    expect(state.lineHeight).toBe(2.0)
    expect(state.firstLineIndentEm).toBe(2)
    expect(state.maxWidthPx).toBe(720)
    expect(state.typewriterMode).toBe(true)

    store.setTypography({ fontSizePx: 21 })
    state = useEditorTypographyStore.getState()
    expect(state.presetId).toBe("custom")
    expect(state.fontSizePx).toBe(21)

    // 调回匹配预设的值时自动识别回原 presetId
    store.setTypography({ fontSizePx: 18 })
    expect(useEditorTypographyStore.getState().presetId).toBe("print-book")
  })

  it("clamps out-of-range and non-finite typography values to strict bounds", () => {
    useEditorTypographyStore.getState().setTypography({
      fontSizePx: 999,
      lineHeight: 0.2,
      paragraphSpacingEm: -5,
      firstLineIndentEm: 12,
      maxWidthPx: 100,
    })

    let state = useEditorTypographyStore.getState()
    expect(state.fontSizePx).toBe(EDITOR_TYPOGRAPHY_BOUNDS.fontSizePx.max)
    expect(state.lineHeight).toBe(EDITOR_TYPOGRAPHY_BOUNDS.lineHeight.min)
    expect(state.paragraphSpacingEm).toBe(EDITOR_TYPOGRAPHY_BOUNDS.paragraphSpacingEm.min)
    expect(state.firstLineIndentEm).toBe(EDITOR_TYPOGRAPHY_BOUNDS.firstLineIndentEm.max)
    expect(state.maxWidthPx).toBe(EDITOR_TYPOGRAPHY_BOUNDS.maxWidthPx.min)

    useEditorTypographyStore.getState().setTypography({
      fontSizePx: Number.NaN,
      lineHeight: Number.POSITIVE_INFINITY,
      fontFamily: "invalid-font" as unknown as "sans",
    })
    state = useEditorTypographyStore.getState()
    expect(state.fontSizePx).toBe(17)
    expect(state.lineHeight).toBe(1.95)
    expect(state.fontFamily).toBe("sans")
  })

  it("persists to localStorage and rehydrates cleanly without touching global UI scale key", () => {
    localStorage.setItem("niko-buddy-ui-font-size-scale", "1.3")
    useEditorTypographyStore.getState().applyPreset("eye-comfort")
    useEditorTypographyStore.getState().setTypewriterMode(true)

    const savedRaw = localStorage.getItem(STORAGE_KEY)
    expect(savedRaw).toBeTruthy()
    expect(localStorage.getItem("niko-buddy-ui-font-size-scale")).toBe("1.3")

    // 模拟内存状态重置后再从 localStorage 恢复
    useEditorTypographyStore.setState({
      fontFamily: "sans",
      fontSizePx: 17,
      lineHeight: 1.95,
      paragraphSpacingEm: 0.8,
      firstLineIndentEm: 0,
      maxWidthPx: 840,
      typewriterMode: false,
      presetId: "default",
    })
    useEditorTypographyStore.getState().hydrateFromStorage()

    const restored = useEditorTypographyStore.getState()
    expect(restored.presetId).toBe("eye-comfort")
    expect(restored.fontFamily).toBe("kai")
    expect(restored.fontSizePx).toBe(20)
    expect(restored.typewriterMode).toBe(true)
  })

  it("recovers safely with warning when localStorage contains corrupt JSON or throws", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    localStorage.setItem(STORAGE_KEY, "{not-valid-json")

    useEditorTypographyStore.getState().hydrateFromStorage()
    expect(useEditorTypographyStore.getState().presetId).toBe("default")
    expect(warnSpy).toHaveBeenCalledTimes(1)

    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError")
    })
    useEditorTypographyStore.getState().setTypography({ fontSizePx: 22 })
    expect(useEditorTypographyStore.getState().fontSizePx).toBe(22)
    expect(warnSpy).toHaveBeenCalledTimes(2)
  })

  it("generates CSS variables in px/em decoupled from root rem scaling", () => {
    const vars = typographyToCssVars({
      fontFamily: "serif",
      fontSizePx: 19,
      lineHeight: 2.1,
      paragraphSpacingEm: 1.2,
      firstLineIndentEm: 2,
      maxWidthPx: 760,
      typewriterMode: true,
      presetId: "custom",
    })

    expect(vars["--paper-font-family"]).toContain("Source Han Serif SC")
    expect(vars["--paper-font-size"]).toBe("19px")
    expect(vars["--paper-line-height"]).toBe("2.1")
    expect(vars["--paper-paragraph-spacing"]).toBe("1.2em")
    expect(vars["--paper-first-line-indent"]).toBe("2em")
    expect(vars["--paper-max-width"]).toBe("760px")
    // 确认无 rem 耦合
    expect(Object.values(vars).some((v) => v.includes("rem"))).toBe(false)
  })

  it("resets all settings including typewriterMode back to defaults", () => {
    useEditorTypographyStore.getState().applyPreset("eye-comfort")
    useEditorTypographyStore.getState().setTypewriterMode(true)
    useEditorTypographyStore.getState().resetTypography()

    const state = useEditorTypographyStore.getState()
    expect(state.presetId).toBe("default")
    expect(state.fontSizePx).toBe(17)
    expect(state.typewriterMode).toBe(false)
  })
})
