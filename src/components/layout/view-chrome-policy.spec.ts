// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  BOOK_OPTIMIZATION_SIDEBAR_BREAKPOINT,
  VIEW_CHROME_POLICY,
  getViewChromePolicy,
  shouldAutoCollapseForBookOptimization,
} from "./view-chrome-policy"

describe("VIEW_CHROME_POLICY — 16 核心视图防三栏挤压策略", () => {
  it("穷举覆盖全部 16 个 AppActiveView（tree=2, delegated=7, collapsed=7）", () => {
    const entries = Object.entries(VIEW_CHROME_POLICY)
    expect(entries).toHaveLength(16)

    const counts = { tree: 0, delegated: 0, collapsed: 0 }
    for (const [, policy] of entries) {
      counts[policy.sidebarMode] += 1
    }
    expect(counts).toEqual({ tree: 2, delegated: 7, collapsed: 7 })
  })

  it("canonEditor / workbench / settings 默认 collapsed 回收 220px", () => {
    expect(getViewChromePolicy("canonEditor").sidebarMode).toBe("collapsed")
    expect(getViewChromePolicy("workbench").sidebarMode).toBe("collapsed")
    expect(getViewChromePolicy("settings").sidebarMode).toBe("collapsed")
  })

  it("未知视图标识回落 collapsed + utility 策略", () => {
    expect(getViewChromePolicy("nonexistentLegacyView")).toEqual({
      sidebarMode: "collapsed",
      chromeProfile: "utility",
    })
  })

  it("reviewCenter 进入 book-optimization 且视口 <1360px 自动折叠外侧栏", () => {
    expect(
      shouldAutoCollapseForBookOptimization("reviewCenter", "book-optimization", BOOK_OPTIMIZATION_SIDEBAR_BREAKPOINT - 1),
    ).toBe(true)
    expect(
      shouldAutoCollapseForBookOptimization("reviewCenter", "book-optimization", BOOK_OPTIMIZATION_SIDEBAR_BREAKPOINT),
    ).toBe(false)
    expect(
      shouldAutoCollapseForBookOptimization("reviewCenter", "consistency", 1280),
    ).toBe(false)
  })
})
