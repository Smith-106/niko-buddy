// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import zhLocale from "@/i18n/zh.json"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, configure } from "@testing-library/react"
import {
  fireEvent,
  render,
  screen,
  setupDomGlobals,
} from "@/test-helpers/component-test-utils"
import {
  DASHBOARD_FILTER_KEY,
  loadDashboardHiddenTypes,
  saveDashboardHiddenTypes,
  toggleDashboardHiddenType,
} from "./dashboard-filter-storage"

configure({ asyncUtilTimeout: 30000 })
vi.setConfig({ testTimeout: 30_000 })

const sidebarState = {
  graphMode: "overview",
  graphDisplayMode: "graph",
  graphColorMode: "type",
  graphLabelDisplayMode: "all",
  graphShowFilters: false,
  graphShowEdgeControls: false,
  graphEdgeStyle: "curve",
  graphEdgeColorHex: "#7f8ea3",
  graphEdgeStrengthPercent: 180,
  graphStats: { nodeCount: 0, edgeCount: 0, hiddenCount: 0, filteredNodeCount: 0, filteredEdgeCount: 0 },
}

const store = {
  project: { id: "p1", name: "proj", path: "C:/proj" },
  dataVersion: 0,
  get graphMode() { return sidebarState.graphMode },
  setGraphMode: vi.fn(),
  get graphDisplayMode() { return sidebarState.graphDisplayMode },
  setGraphDisplayMode: vi.fn(),
  get graphColorMode() { return sidebarState.graphColorMode },
  setGraphColorMode: vi.fn(),
  get graphLabelDisplayMode() { return sidebarState.graphLabelDisplayMode },
  setGraphLabelDisplayMode: vi.fn(),
  get graphShowFilters() { return sidebarState.graphShowFilters },
  setGraphShowFilters: vi.fn(),
  get graphShowEdgeControls() { return sidebarState.graphShowEdgeControls },
  setGraphShowEdgeControls: vi.fn(),
  get graphEdgeStyle() { return sidebarState.graphEdgeStyle },
  setGraphEdgeStyle: vi.fn(),
  get graphEdgeColorHex() { return sidebarState.graphEdgeColorHex },
  setGraphEdgeColorHex: vi.fn(),
  get graphEdgeStrengthPercent() { return sidebarState.graphEdgeStrengthPercent },
  setGraphEdgeStrengthPercent: vi.fn(),
  get graphStats() { return sidebarState.graphStats },
  refreshGraph: null,
}

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: (selector: (s: typeof store) => unknown) => selector(store),
  }
})

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => undefined },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      let fromLocale: string | undefined
      let node: unknown = zhLocale
      for (const part of key.split(".")) {
        if (node == null || typeof node !== "object") {
          node = undefined
          break
        }
        node = (node as Record<string, unknown>)[part]
      }
      if (typeof node === "string") fromLocale = node
      let text = typeof opts?.["defaultValue"] === "string" ? (opts["defaultValue"] as string) : (fromLocale ?? key)
      if (opts) {
        for (const [k, v] of Object.entries(opts)) {
          if (k === "defaultValue") continue
          text = text.split(`{{${k}}}`).join(String(v)).split(`{{ ${k} }}`).join(String(v))
        }
      }
      return text
    },
  }),
}))

const { GraphSidebarPanel } = await import("../layout/graph-sidebar-panel")

beforeEach(() => {
  setupDomGlobals()
  localStorage.clear()
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe("dashboard-filter-storage & GraphSidebarPanel dimension toggles", () => {
  it("toggleDashboardHiddenType additive 切换与脏存储回退", () => {
    expect([...toggleDashboardHiddenType(new Set(), "character")]).toEqual(["character"])
    expect([...toggleDashboardHiddenType(new Set(["character"]), "character")]).toEqual([])
    localStorage.setItem(DASHBOARD_FILTER_KEY, "{not json")
    expect([...loadDashboardHiddenTypes()]).toEqual([])
    localStorage.setItem(DASHBOARD_FILTER_KEY, JSON.stringify({ a: 1 }))
    expect(loadDashboardHiddenTypes().size).toBe(0)
    localStorage.setItem(DASHBOARD_FILTER_KEY, JSON.stringify(["a", 1, "b", null]))
    expect([...loadDashboardHiddenTypes()]).toEqual(["a", "b"])
    localStorage.clear()
  })

  it("无 localStorage / 无 window 时读写静默回退", () => {
    const saved = (globalThis as Record<string, unknown>)["localStorage"]
    try {
      vi.stubGlobal("localStorage", undefined)
      expect(loadDashboardHiddenTypes().size).toBe(0)
      expect(() => saveDashboardHiddenTypes(new Set(["character"]))).not.toThrow()
    } finally {
      if (saved === undefined) vi.unstubAllGlobals()
      else vi.stubGlobal("localStorage", saved)
    }
    const savedWindow = (globalThis as Record<string, unknown>)["window"]
    try {
      vi.stubGlobal("window", undefined)
      saveDashboardHiddenTypes(new Set(["event"]))
      expect(JSON.parse(localStorage.getItem(DASHBOARD_FILTER_KEY) ?? "[]")).toEqual(["event"])
    } finally {
      if (savedWindow === undefined) vi.unstubAllGlobals()
      else vi.stubGlobal("window", savedWindow)
    }
    localStorage.clear()
  })

  it("GraphSidebarPanel 维度开关只写 hiddenTypes：勾选/取消 additive 且可聚焦命名", async () => {
    render(<GraphSidebarPanel />)
    const group = await screen.findByTestId("dashboard-dimension-toggles")
    expect(group).toBeTruthy()
    const checkbox = screen.getByLabelText("character") as HTMLInputElement
    expect(checkbox.checked).toBe(true)
    fireEvent.click(checkbox)
    expect(JSON.parse(localStorage.getItem(DASHBOARD_FILTER_KEY) ?? "[]")).toEqual(["character"])
    fireEvent.click(screen.getByLabelText("character"))
    expect(JSON.parse(localStorage.getItem(DASHBOARD_FILTER_KEY) ?? "[]")).toEqual([])
  })
})
