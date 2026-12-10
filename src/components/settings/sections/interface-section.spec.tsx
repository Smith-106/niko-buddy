// @vitest-environment jsdom
// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT
//
// 100% coverage spec for src/components/settings/sections/interface-section.tsx

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useState } from "react"
import { cleanup } from "@testing-library/react"
import {
  fireEvent,
  render,
  screen,
  waitFor,
} from "@/test-helpers/component-test-utils"
import { InterfaceSection } from "./interface-section"
import { ANALYTICS_ENABLED_KEY, stopAnalytics } from "@/lib/analytics"
import { useWikiStore } from "@/stores/wiki-store"
import type { SettingsDraft, DraftSetter } from "../settings-types"
import zhLocale from "@/i18n/zh.json"

function lookupZhLocale(key: string): string | undefined {
  let o: unknown = zhLocale
  for (const p of key.split(".")) {
    if (o == null || typeof o !== "object") return undefined
    o = (o as Record<string, unknown>)[p]
  }
  return typeof o === "string" ? o : undefined
}

const mocks = vi.hoisted(() => {
  const data: Record<string, unknown> = {}
  const store = {
    data,
    get: vi.fn(async (key: string) => (key in data ? data[key] : null)),
    set: vi.fn(async (key: string, value: unknown) => {
      data[key] = value
    }),
    save: vi.fn(async () => undefined),
    reset() {
      for (const k of Object.keys(data)) delete data[k]
    },
  }
  return {
    t: vi.fn((key: string, opts?: Record<string, unknown>) => {
      let text = lookupZhLocale(key) ?? (typeof opts?.defaultValue === "string" ? opts.defaultValue : undefined) ?? key
      if (opts) {
        for (const [k, v] of Object.entries(opts)) {
          if (k !== "defaultValue") {
            text = text.split(`{{${k}}}`).join(String(v))
          }
        }
      }
      return text
    }),
    store,
    fetch: vi.fn(async () => new Response(null, { status: 200 })),
  }
})

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: mocks.t }),
}))

vi.mock("@/lib/web-store", () => ({
  getStore: async () => mocks.store,
}))

function makeDraft(overrides: Partial<SettingsDraft> = {}): SettingsDraft {
  return {
    uiLanguage: "zh",
    uiFontSizeScale: 1,
    ...overrides,
  } as SettingsDraft
}

function ControlledSection({
  initial,
  setDraftSpy,
}: {
  initial?: SettingsDraft
  setDraftSpy?: DraftSetter
}) {
  const [draft, setDraft] = useState(initial ?? makeDraft())
  const setter: DraftSetter = (key, value) => {
    setDraftSpy?.(key, value)
    setDraft((prev) => ({ ...prev, [key]: value }))
  }
  return <InterfaceSection draft={draft} setDraft={setter} />
}

beforeEach(() => {
  mocks.t.mockClear()
  mocks.store.reset()
  mocks.store.get.mockClear()
  mocks.store.set.mockClear()
  mocks.store.save.mockClear()
  mocks.fetch.mockClear()
  vi.stubGlobal("fetch", mocks.fetch)
  useWikiStore.getState().setTheme("system")
  document.documentElement.className = ""
})

afterEach(() => {
  stopAnalytics()
  cleanup()
  document.documentElement.className = ""
  useWikiStore.getState().setTheme("system")
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("InterfaceSection", () => {
  it("renders the header and language/font controls", () => {
    render(<ControlledSection />)
    expect(screen.getByText("界面")).toBeInTheDocument()
    expect(screen.getByText("English")).toBeInTheDocument()
    expect(screen.getByText("中文")).toBeInTheDocument()
    expect(screen.getByText("100%")).toBeInTheDocument()
    expect(screen.getByText("默认")).toBeInTheDocument()
    expect(screen.getByRole("group", { name: "书房外观主题" })).toBeInTheDocument()
    expect(screen.getByTestId("theme-swatch-paper-ink")).toBeInTheDocument()
  })

  it("selecting paper-ink theme swatch updates store, applies class, persists, and logs on error", async () => {
    render(<ControlledSection />)
    const paperInkBtn = screen.getByTestId("theme-swatch-paper-ink")
    expect(paperInkBtn).toHaveAttribute("aria-pressed", "false")

    fireEvent.click(paperInkBtn)
    expect(paperInkBtn).toHaveAttribute("aria-pressed", "true")
    expect(document.documentElement.classList.contains("paper-ink")).toBe(true)
    await waitFor(() => {
      expect(mocks.store.set).toHaveBeenCalledWith("theme", "paper-ink")
    })

    // 持久化失败时安全降级、不抛未捕获异常
    mocks.store.set.mockRejectedValueOnce(new Error("theme persist failed"))
    const darkBtn = screen.getByTestId("theme-swatch-dark")
    fireEvent.click(darkBtn)
    expect(darkBtn).toHaveAttribute("aria-pressed", "true")
    expect(document.documentElement.classList.contains("dark")).toBe(true)
    await waitFor(() => {
      expect(mocks.store.set).toHaveBeenCalledWith("theme", "dark")
    })
  })

  it("switching language updates uiLanguage", () => {
    const setDraftSpy = vi.fn()
    render(<ControlledSection setDraftSpy={setDraftSpy as DraftSetter} />)
    fireEvent.click(screen.getByText("English"))
    expect(setDraftSpy).toHaveBeenCalledWith("uiLanguage", "en")
  })

  it("active language button gets the primary styling", () => {
    render(<ControlledSection />)
    const zhBtn = screen.getByText("中文").closest("button")!
    expect(zhBtn.className).toContain("border-primary")
    const enBtn = screen.getByText("English").closest("button")!
    expect(enBtn.className).not.toContain("border-primary")
  })

  it("moving the font-size slider updates uiFontSizeScale as a fraction", () => {
    const setDraftSpy = vi.fn()
    render(<ControlledSection setDraftSpy={setDraftSpy as DraftSetter} />)
    const slider = screen.getByRole("slider", { name: "界面字号" }) as HTMLInputElement
    fireEvent.change(slider, { target: { value: "115" } })
    expect(setDraftSpy).toHaveBeenCalledWith("uiFontSizeScale", 1.15)
  })

  it("preset buttons set the exact font size", () => {
    const setDraftSpy = vi.fn()
    render(<ControlledSection setDraftSpy={setDraftSpy as DraftSetter} />)
    fireEvent.click(screen.getByText("小"))
    expect(setDraftSpy).toHaveBeenCalledWith("uiFontSizeScale", 0.9)
    fireEvent.click(screen.getByText("特大"))
    expect(setDraftSpy).toHaveBeenCalledWith("uiFontSizeScale", 1.3)
  })

  it("active font preset gets primary styling", () => {
    render(<ControlledSection initial={makeDraft({ uiFontSizeScale: 0.9 })} />)
    const small = screen.getByText("小").closest("button")!
    expect(small.className).toContain("border-primary")
    const large = screen.getByText("大").closest("button")!
    expect(large.className).not.toContain("border-primary")
  })

  it("renders the percentage scale from a custom uiFontSizeScale", () => {
    render(<ControlledSection initial={makeDraft({ uiFontSizeScale: 1.3 })} />)
    expect(screen.getByText("130%")).toBeInTheDocument()
  })

  it("A7: visible labels are linked to their controls; choice buttons expose aria-pressed", () => {
    render(<ControlledSection />)
    expect(screen.getByLabelText("界面字号")).toHaveAttribute("type", "range")
    expect(screen.getByLabelText("匿名产品遥测")).toHaveAttribute("role", "switch")
    expect(screen.getByRole("group", { name: "UI 语言" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "中文" })).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByRole("button", { name: "English" })).toHaveAttribute("aria-pressed", "false")
    expect(screen.getByRole("button", { name: "默认" })).toHaveAttribute("aria-pressed", "true")
    const orphans = Array.from(document.querySelectorAll("label")).filter((l) => !(l as HTMLLabelElement).control)
    expect(orphans).toHaveLength(0)
    expect(screen.getByText("调整整个应用的字号，保存后立即生效。")).toBeInTheDocument()
  })

  it("telemetry switch pairs <label htmlFor> with <button role=switch>, persists immediately, and stays isolated", async () => {
    mocks.store.data.antiAiTelemetryConsent = true
    const { unmount } = render(<ControlledSection />)

    const sw = screen.getByRole("switch", { name: "匿名产品遥测" })
    expect(sw.tagName).toBe("BUTTON")
    expect(sw).toHaveAttribute("aria-checked", "false")
    const label = screen.getByText("匿名产品遥测").closest("label") as HTMLLabelElement
    expect(label).not.toBeNull()
    expect(label.htmlFor).toBe(sw.id)
    expect(label.control).toBe(sw)

    fireEvent.click(sw)
    await waitFor(() => {
      expect(sw).toHaveAttribute("aria-checked", "true")
      expect(mocks.store.set).toHaveBeenCalledWith(ANALYTICS_ENABLED_KEY, true)
    })
    expect(mocks.store.data.antiAiTelemetryConsent).toBe(true)

    // Re-mounting restores persisted enabled state from store and allows clicking label to toggle back off.
    unmount()
    render(<ControlledSection />)
    const restoredSw = await screen.findByRole("switch", { name: "匿名产品遥测" })
    await waitFor(() => expect(restoredSw).toHaveAttribute("aria-checked", "true"))

    const restoredLabel = screen.getByText("匿名产品遥测")
    fireEvent.click(restoredLabel)
    await waitFor(() => {
      expect(restoredSw).toHaveAttribute("aria-checked", "false")
      expect(mocks.store.set).toHaveBeenCalledWith(ANALYTICS_ENABLED_KEY, false)
    })
  })

  it("reverts switch state and displays alert when persisting telemetry toggle fails", async () => {
    mocks.store.set.mockRejectedValueOnce(new Error("disk read-only"))
    render(<ControlledSection />)

    const sw = screen.getByRole("switch", { name: "匿名产品遥测" })
    expect(sw).toHaveAttribute("aria-checked", "false")

    fireEvent.click(sw)
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("disk read-only")
    })
    expect(sw).toHaveAttribute("aria-checked", "false")
  })

  it("ignores late initial load result after user interaction or unmount", async () => {
    let resolveGet: ((value: unknown) => void) | undefined
    mocks.store.get.mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveGet = res
        }),
    )
    const { unmount } = render(<ControlledSection />)
    await waitFor(() => expect(resolveGet).toBeDefined())

    const sw = screen.getByRole("switch", { name: "匿名产品遥测" })
    fireEvent.click(sw)
    await waitFor(() => expect(sw).toHaveAttribute("aria-checked", "true"))

    resolveGet?.(false)
    await Promise.resolve()
    expect(sw).toHaveAttribute("aria-checked", "true")

    // Unmount before pending load resolves also safely skips state updates.
    let resolveLate: ((value: unknown) => void) | undefined
    mocks.store.get.mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveLate = res
        }),
    )
    unmount()
    const second = render(<ControlledSection />)
    await waitFor(() => expect(resolveLate).toBeDefined())
    second.unmount()
    resolveLate?.(true)
    await Promise.resolve()
  })

  it("ignores stale toggle failure after rapid subsequent toggle or unmount", async () => {
    mocks.store.data.analytics_device_uuid = "device-rapid-toggle"
    let rejectFirstSet: ((err: Error) => void) | undefined
    mocks.store.set
      .mockImplementationOnce(
        () =>
          new Promise<void>((_res, rej) => {
            rejectFirstSet = rej
          }),
      )
      .mockImplementation(async (key: string, value: unknown) => {
        mocks.store.data[key] = value
      })

    const { unmount } = render(<ControlledSection />)
    const sw = screen.getByRole("switch", { name: "匿名产品遥测" })
    expect(sw).toHaveAttribute("aria-checked", "false")

    // Click 1 (false -> true, hangs and later rejects)
    fireEvent.click(sw)
    await waitFor(() => expect(rejectFirstSet).toBeDefined())
    expect(sw).toHaveAttribute("aria-checked", "true")

    // Click 2 (true -> false) -> Click 3 (false -> true) queued behind pending Click 1
    fireEvent.click(sw)
    expect(sw).toHaveAttribute("aria-checked", "false")
    fireEvent.click(sw)
    expect(sw).toHaveAttribute("aria-checked", "true")

    // Stale Click 1 failure must NOT roll state back to false or show an error alert;
    // subsequent queued clicks still proceed to persist true.
    rejectFirstSet?.(new Error("stale toggle failure"))
    await waitFor(() => expect(mocks.store.set).toHaveBeenCalledTimes(3))
    expect(mocks.store.data[ANALYTICS_ENABLED_KEY]).toBe(true)
    expect(sw).toHaveAttribute("aria-checked", "true")
    expect(screen.queryByRole("alert")).toBeNull()

    const orphans = Array.from(document.querySelectorAll("label")).filter(
      (l) => !(l as HTMLLabelElement).control,
    )
    expect(orphans).toHaveLength(0)

    // Unmounting before a pending toggle rejects also skips state updates cleanly.
    let rejectUnmountedSet: ((err: Error) => void) | undefined
    mocks.store.set.mockImplementationOnce(
      () =>
        new Promise<void>((_res, rej) => {
          rejectUnmountedSet = rej
        }),
    )
    unmount()
    const second = render(<ControlledSection />)
    const secondSw = screen.getByRole("switch", { name: "匿名产品遥测" })
    fireEvent.click(secondSw)
    await waitFor(() => expect(rejectUnmountedSet).toBeDefined())
    second.unmount()
    rejectUnmountedSet?.(new Error("failure after unmount"))
    await Promise.resolve()
    await Promise.resolve()
  })
})
