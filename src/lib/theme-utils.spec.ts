// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import {
  applyTheme,
  getSystemTheme,
  isDarkEffectiveTheme,
  isSystemDark,
  readEffectiveThemeFromDocument,
  resolveEffectiveTheme,
  watchSystemTheme,
} from "./theme-utils"

function installMatchMedia(matches: boolean, legacy: boolean) {
  const listeners = new Set<() => void>()
  const mq = {
    matches,
    media: "(prefers-color-scheme: dark)",
    addEventListener: legacy
      ? undefined
      : (_: string, cb: () => void) => {
          listeners.add(cb)
        },
    removeEventListener: legacy
      ? undefined
      : (_: string, cb: () => void) => {
          listeners.delete(cb)
        },
    addListener: legacy ? (cb: () => void) => listeners.add(cb) : undefined,
    removeListener: legacy ? (cb: () => void) => listeners.delete(cb) : undefined,
    trigger: () => listeners.forEach((cb) => cb()),
  }
  vi.stubGlobal("matchMedia", vi.fn(() => mq))
  return mq as typeof mq & { trigger: () => void }
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.documentElement.className = ""
})

describe("isSystemDark / getSystemTheme", () => {
  it("reports the system preference", () => {
    installMatchMedia(true, false)
    expect(isSystemDark()).toBe(true)
    expect(getSystemTheme()).toBe("dark")
  })

  it("reports light when the media query does not match", () => {
    installMatchMedia(false, false)
    expect(isSystemDark()).toBe(false)
    expect(getSystemTheme()).toBe("light")
  })

  it("degrades gracefully when window is unavailable", () => {
    const win = globalThis.window
    // @ts-expect-error deleting the global to simulate a non-DOM environment
    delete globalThis.window
    expect(isSystemDark()).toBe(false)
    expect(getSystemTheme()).toBe("light")
    const stop = watchSystemTheme(() => {})
    expect(typeof stop).toBe("function")
    stop() // execute the no-op cleanup closure
    globalThis.window = win
  })
})

describe("applyTheme", () => {
  it("adds the dark class for dark themes", () => {
    installMatchMedia(false, false)
    applyTheme("dark")
    expect(document.documentElement.classList.contains("dark")).toBe(true)
    expect(document.documentElement.classList.contains("deep-blue")).toBe(false)
  })

  it("adds the eye-care class for eye-care themes", () => {
    installMatchMedia(false, false)
    applyTheme("eye-care")
    expect(document.documentElement.classList.contains("eye-care")).toBe(true)
    expect(document.documentElement.classList.contains("dark")).toBe(false)
    expect(document.documentElement.classList.contains("deep-blue")).toBe(false)
  })

  it("adds the paper-ink class for paper-ink themes and clears previous classes", () => {
    installMatchMedia(false, false)
    applyTheme("dark")
    applyTheme("paper-ink")
    expect(document.documentElement.classList.contains("paper-ink")).toBe(true)
    expect(document.documentElement.classList.contains("dark")).toBe(false)
    expect(document.documentElement.classList.contains("deep-blue")).toBe(false)
    expect(document.documentElement.classList.contains("eye-care")).toBe(false)
  })

  it("clears all theme classes for light themes", () => {
    installMatchMedia(false, false)
    applyTheme("paper-ink")
    applyTheme("light")
    expect(document.documentElement.className).toBe("")
  })

  it("resolves the system theme when mode is system", () => {
    installMatchMedia(true, false)
    applyTheme("system")
    expect(document.documentElement.classList.contains("dark")).toBe(true)
  })

  it("no-ops when document is unavailable", () => {
    const doc = globalThis.document
    // @ts-expect-error deleting the global to simulate a non-DOM environment
    delete globalThis.document
    expect(() => applyTheme("dark")).not.toThrow()
    globalThis.document = doc
  })
})

describe("watchSystemTheme", () => {
  it("listens with addEventListener and stops on cleanup", () => {
    const mq = installMatchMedia(false, false)
    const onChange = vi.fn()
    const stop = watchSystemTheme(onChange)
    expect(onChange).not.toHaveBeenCalled()
    mq.trigger()
    expect(onChange).toHaveBeenCalledTimes(1)
    stop()
    mq.trigger()
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it("falls back to the legacy addListener API", () => {
    const mq = installMatchMedia(false, true)
    const onChange = vi.fn()
    const stop = watchSystemTheme(onChange)
    mq.trigger()
    expect(onChange).toHaveBeenCalledTimes(1)
    stop()
    mq.trigger()
    expect(onChange).toHaveBeenCalledTimes(1)
  })
})

describe("applyTheme deep-blue", () => {
  it("显式 deep-blue 主题 → html 挂 deep-blue 类", () => {
    applyTheme("deep-blue")
    expect(document.documentElement.classList.contains("deep-blue")).toBe(true)
  })
})

describe("resolveEffectiveTheme / isDarkEffectiveTheme / readEffectiveThemeFromDocument", () => {
  it("resolves all 6 themes including system dark/light and deep-blue", () => {
    installMatchMedia(true, false)
    expect(resolveEffectiveTheme("system")).toBe("dark")
    expect(isDarkEffectiveTheme("system")).toBe(true)

    installMatchMedia(false, false)
    expect(resolveEffectiveTheme("system")).toBe("light")
    expect(isDarkEffectiveTheme("system")).toBe(false)

    expect(resolveEffectiveTheme("dark")).toBe("dark")
    expect(resolveEffectiveTheme("deep-blue")).toBe("deep-blue")
    expect(resolveEffectiveTheme("paper-ink")).toBe("paper-ink")
    expect(resolveEffectiveTheme("eye-care")).toBe("eye-care")
    expect(resolveEffectiveTheme("light")).toBe("light")

    expect(isDarkEffectiveTheme("dark")).toBe(true)
    expect(isDarkEffectiveTheme("deep-blue")).toBe(true)
    expect(isDarkEffectiveTheme("paper-ink")).toBe(false)
    expect(isDarkEffectiveTheme("eye-care")).toBe(false)
    expect(isDarkEffectiveTheme("light")).toBe(false)
  })

  it("reads effective theme class from documentElement", () => {
    applyTheme("deep-blue")
    expect(readEffectiveThemeFromDocument()).toBe("deep-blue")
    applyTheme("dark")
    expect(readEffectiveThemeFromDocument()).toBe("dark")
    applyTheme("paper-ink")
    expect(readEffectiveThemeFromDocument()).toBe("paper-ink")
    applyTheme("eye-care")
    expect(readEffectiveThemeFromDocument()).toBe("eye-care")
    applyTheme("light")
    expect(readEffectiveThemeFromDocument()).toBe("light")
  })
})
