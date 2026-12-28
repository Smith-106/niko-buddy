// @vitest-environment jsdom
// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT
//
// Spec for src/components/layout/nav-items.ts — 批5入口收敛：
// 首刷默认只展开「码字」组；用户动过分组后存储优先不再回退。

import { afterEach, describe, expect, it, vi } from "vitest"
import {
  DEFAULT_COLLAPSED_GROUPS,
  NAV_COLLAPSED_GROUPS_KEY,
  NAV_EXPERIENCE_MODE_EVENT,
  NAV_EXPERIENCE_MODE_KEY,
  NAV_ITEMS,
  WRITER_CORE_VIEWS,
  initialCollapsedGroups,
  isNavPrimaryTier,
  isWriterCoreView,
  readCollapsedGroups,
  readNavExperienceMode,
  writeNavExperienceMode,
  type NavView,
} from "./nav-items"

afterEach(() => {
  localStorage.clear()
})

describe("readCollapsedGroups", () => {
  it("有书且无偏好时只展开写作和审改", () => {
    expect(readCollapsedGroups()).toEqual(DEFAULT_COLLAPSED_GROUPS)
    expect(initialCollapsedGroups(false)).toEqual(["si", "shen", "tools", "maint"])
    expect(DEFAULT_COLLAPSED_GROUPS).not.toContain("review")
    expect(DEFAULT_COLLAPSED_GROUPS).not.toContain("ma")
  })

  it("没有书且无偏好时展开开书组", () => {
    expect(initialCollapsedGroups(true)).toEqual(["shen", "tools", "maint"])
  })

  it("用户存过偏好（含全展开）后不再回退默认", () => {
    localStorage.setItem(NAV_COLLAPSED_GROUPS_KEY, JSON.stringify([]))
    expect(readCollapsedGroups()).toEqual([])
    localStorage.setItem(NAV_COLLAPSED_GROUPS_KEY, JSON.stringify(["ma"]))
    expect(readCollapsedGroups()).toEqual(["ma"])
  })

  it("脏数据回退空数组不崩", () => {
    localStorage.setItem(NAV_COLLAPSED_GROUPS_KEY, "not-json")
    expect(readCollapsedGroups()).toEqual([])
  })
})

describe("nav 六组（Epic #100 Tier 2.3 收敛 13 项导航）", () => {
  it("六组均存在且每组至少一个常驻入口", () => {
    const groups = new Set(NAV_ITEMS.map((i) => i.group))
    expect([...groups].sort()).toEqual(["ma", "maint", "review", "shen", "si", "tools"])
    for (const g of groups) {
      expect(NAV_ITEMS.some((i) => i.group === g && isNavPrimaryTier(i)), g).toBe(true)
    }
  })
})

describe("nav tier 分层", () => {
  it("13 项核心侧栏入口全为 primary，覆盖六大工作流分组", () => {
    expect(NAV_ITEMS).toHaveLength(13)
    const primary = NAV_ITEMS.filter(isNavPrimaryTier)
    const secondary = NAV_ITEMS.filter((i) => !isNavPrimaryTier(i))
    expect(primary).toHaveLength(13)
    expect(secondary).toHaveLength(0)

    const acpEntry = NAV_ITEMS.find((i) => i.view === "antigravityAcp")
    expect(acpEntry?.group).toBe("tools")
    expect(acpEntry?.tier).toBe("primary")

    const canonEntry = NAV_ITEMS.find((i) => i.view === "canonEditor")
    expect(canonEntry?.group).toBe("shen")
    expect(canonEntry?.tier).toBe("primary")

    expect(NAV_ITEMS.filter((i) => i.group === "maint")).toHaveLength(1)
  })

  it("核心视图均为 primary", () => {
    const byView = new Map<NavView, string>(NAV_ITEMS.map((i) => [i.view, i.tier ?? "primary"]))
    const primaryViews: NavView[] = [
      "wiki",
      "reviewCenter",
      "antigravityAcp",
      "workbench",
      "sources",
      "graph",
      "soul",
      "director",
      "bookAnalysis",
      "foreshadowingMap",
      "stateLedger",
      "canonEditor",
      "backupExport",
    ]
    for (const v of primaryViews) {
      expect(byView.get(v)).toBe("primary")
    }
  })

  it("缺省 tier 按 primary 处理（向后兼容）", () => {
    expect(isNavPrimaryTier({})).toBe(true)
    expect(isNavPrimaryTier({ tier: "primary" })).toBe(true)
    expect(isNavPrimaryTier({ tier: "secondary" })).toBe(false)
  })
})

describe("readCollapsedGroups 非法存储", () => {
  it("localStorage 里是非数组 JSON → 返回空数组（不抛）", () => {
    localStorage.setItem(NAV_COLLAPSED_GROUPS_KEY, JSON.stringify({ not: "array" }))
    expect(readCollapsedGroups()).toEqual([])
  })
})

describe("作家模式 / 高级模式（S3-PR1）", () => {
  it("WRITER_CORE_VIEWS 精确露出 6 项核心创作入口，readNavExperienceMode 默认返回 writer", () => {
    expect(WRITER_CORE_VIEWS).toHaveLength(6)
    expect(isWriterCoreView("wiki")).toBe(true)
    expect(isWriterCoreView("workbench")).toBe(false)
    expect(readNavExperienceMode()).toBe("writer")
    localStorage.setItem(NAV_EXPERIENCE_MODE_KEY, "advanced")
    expect(readNavExperienceMode()).toBe("advanced")
    localStorage.setItem(NAV_EXPERIENCE_MODE_KEY, "weird")
    expect(readNavExperienceMode()).toBe("writer")
  })

  it("writeNavExperienceMode 持久化写入并派发同步事件", () => {
    const observed: string[] = []
    const onChange = (event: Event) => {
      observed.push(String((event as CustomEvent).detail))
    }
    window.addEventListener(NAV_EXPERIENCE_MODE_EVENT, onChange)
    try {
      expect(writeNavExperienceMode("advanced")).toBe("advanced")
      expect(localStorage.getItem(NAV_EXPERIENCE_MODE_KEY)).toBe("advanced")
      expect(writeNavExperienceMode("writer")).toBe("writer")
      expect(localStorage.getItem(NAV_EXPERIENCE_MODE_KEY)).toBe("writer")
      expect(observed).toEqual(["advanced", "writer"])
    } finally {
      window.removeEventListener(NAV_EXPERIENCE_MODE_EVENT, onChange)
    }
  })

  it("localStorage / dispatchEvent 异常时降级回退 writer 且不抛错", () => {
    const getSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage blocked")
    })
    const setSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded")
    })
    const dispatchSpy = vi.spyOn(window, "dispatchEvent").mockImplementation(() => {
      throw new Error("dispatch blocked")
    })
    try {
      expect(readNavExperienceMode()).toBe("writer")
      expect(writeNavExperienceMode("advanced")).toBe("advanced")
    } finally {
      getSpy.mockRestore()
      setSpy.mockRestore()
      dispatchSpy.mockRestore()
    }
  })
})
