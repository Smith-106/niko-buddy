// @vitest-environment jsdom

import fs from "node:fs"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { logger } from "./utils"
import {
  THEME_CATALOG,
  applyTheme,
  commitThemeChange,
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
  document.documentElement.removeAttribute("data-theme")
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

  it("REV2-032: reads valid data-theme fallback and ignores phantom midnight theme", () => {
    document.documentElement.setAttribute("data-theme", "dark")
    expect(readEffectiveThemeFromDocument()).toBe("dark")
    expect(isDarkEffectiveTheme(readEffectiveThemeFromDocument())).toBe(true)

    document.documentElement.setAttribute("data-theme", "deep-blue")
    expect(readEffectiveThemeFromDocument()).toBe("deep-blue")
    expect(isDarkEffectiveTheme(readEffectiveThemeFromDocument())).toBe(true)

    document.documentElement.setAttribute("data-theme", "midnight")
    expect(readEffectiveThemeFromDocument()).toBe("light")
    expect(isDarkEffectiveTheme(readEffectiveThemeFromDocument())).toBe(false)
  })
})

describe("REV2-032: THEME_CATALOG & commitThemeChange SSOT", () => {
  it("contains all 6 canonical themes with OKLCH swatches aligned to src/index.css", () => {
    expect(THEME_CATALOG.map((item) => item.id)).toEqual([
      "paper-ink",
      "light",
      "eye-care",
      "dark",
      "deep-blue",
      "system",
    ])
    const indexCss = fs.readFileSync(path.resolve(process.cwd(), "src/index.css"), "utf-8")
    const concrete = THEME_CATALOG.filter((item) => item.id !== "system")
    for (const entry of concrete) {
      expect(indexCss).toContain(entry.card)
      expect(indexCss).toContain(entry.accent)
      expect(entry.pickerLabelKey).toMatch(/^theme\.option\./)
      expect(entry.settingsLabelKey).toMatch(/^settings\.sections\.interface\.themes\./)
      expect(entry.paletteLabelKey).toMatch(/^commandPalette\.theme/)
    }
  })

  it("commits setTheme + applyTheme + saveTheme and logs failures via logger.warn", async () => {
    const setTheme = vi.fn()
    const apply = vi.fn()
    const saveOk = vi.fn(async () => undefined)
    commitThemeChange("paper-ink", {
      setTheme,
      applyTheme: apply,
      saveTheme: saveOk,
      source: "ThemeSpec",
    })
    expect(setTheme).toHaveBeenCalledWith("paper-ink")
    expect(apply).toHaveBeenCalledWith("paper-ink")
    expect(saveOk).toHaveBeenCalledWith("paper-ink")

    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    try {
      commitThemeChange("dark", {
        setTheme,
        applyTheme: apply,
        saveTheme: vi.fn(async () => {
          throw new Error("disk full")
        }),
        source: "ThemeSpec",
      })
      await Promise.resolve()
      await Promise.resolve()
      expect(warnSpy).toHaveBeenCalledWith("ThemeSpec", "saveTheme failed", {
        theme: "dark",
        error: "disk full",
      })

      commitThemeChange("deep-blue", {
        setTheme,
        applyTheme: apply,
        saveTheme: () => {
          throw new Error("sync failure")
        },
        source: "ThemeSpec",
      })
      expect(warnSpy).toHaveBeenCalledWith("ThemeSpec", "saveTheme failed", {
        theme: "deep-blue",
        error: "sync failure",
      })
    } finally {
      warnSpy.mockRestore()
    }
  })
})
