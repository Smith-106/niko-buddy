// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  BOOK_OPTIMIZATION_SIDEBAR_BREAKPOINT,
  VIEW_CHROME_POLICY,
  getViewChromePolicy,
  shouldAutoCollapseForBookOptimization,
} from "./view-chrome-policy"

describe("VIEW_CHROME_POLICY — 42 视图防三栏挤压策略", () => {
  it("穷举覆盖全部 42 个 AppActiveView（tree=2, delegated=11, collapsed=29）", () => {
    const entries = Object.entries(VIEW_CHROME_POLICY)
    expect(entries).toHaveLength(42)

    const counts = { tree: 0, delegated: 0, collapsed: 0 }
    for (const [, policy] of entries) {
      counts[policy.sidebarMode] += 1
    }
    expect(counts).toEqual({ tree: 2, delegated: 11, collapsed: 29 })
  })

  it("worldLibrary / workbench / settings 默认 collapsed 回收 220px", () => {
    expect(getViewChromePolicy("worldLibrary").sidebarMode).toBe("collapsed")
    expect(getViewChromePolicy("workbench").sidebarMode).toBe("collapsed")
    expect(getViewChromePolicy("settings").sidebarMode).toBe("collapsed")
  })

  it("lint 在小说模式下为 delegated，非小说模式回退 tree", () => {
    expect(getViewChromePolicy("lint", true).sidebarMode).toBe("delegated")
    expect(getViewChromePolicy("lint", false).sidebarMode).toBe("tree")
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
