// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * main-control-steward-registry.spec — 38+ 专项视图穷举覆盖回归守卫与 ui_navigate 单测。
 *
 * 守卫目标：
 * 1. `NAV_ITEMS`（40 项）+ `SEARCH_NAV_ITEM` + `"settings"` 100% 在 `STEWARD_VIEW_CAPABILITY_MAP` 登记；
 * 2. 每个登记视图的 `primaryTool` 均能在主控工具注册表（基础 22 项 + 总管家 7 项 + 可选闭环/检索工具）中找到；
 * 3. `ui_navigate` 支持 `get_current_view` / `list_views` / `open_view` / `open_file`，严防路径越界。
 */

import { describe, expect, it, vi } from "vitest"
import { NAV_ITEMS, SEARCH_NAV_ITEM } from "@/components/layout/nav-items"
import type { AppActiveView } from "@/types/app-config"
import { MAIN_CONTROL_TOOLS } from "./main-control"
import {
  ALL_STEWARD_COVERED_VIEWS,
  STEWARD_VIEW_CAPABILITY_MAP,
  createUiNavigateTool,
  isValidStewardView,
} from "./main-control-steward-registry"
import { MAIN_CONTROL_STEWARD_TOOL_NAMES } from "./main-control-steward-tools"

const KNOWN_MAIN_CONTROL_PRIMARY_TOOLS = new Set<string>([
  ...MAIN_CONTROL_TOOLS,
  ...MAIN_CONTROL_STEWARD_TOOL_NAMES,
  "director_commit_phase",
  "search_novel_content",
  "delegate_antigravity_subagent",
])

describe("main-control-steward-registry 38+ 视图穷举回归守卫", () => {
  it("全部 NAV_ITEMS（40 项）+ search + settings 均在 STEWARD_VIEW_CAPABILITY_MAP 登记且元数据完整", () => {
    const requiredViews: AppActiveView[] = [
      ...NAV_ITEMS.map((item) => item.view),
      SEARCH_NAV_ITEM.view,
      "settings",
    ]
    const uniqueRequired = Array.from(new Set(requiredViews))
    expect(uniqueRequired.length).toBeGreaterThanOrEqual(38)

    for (const view of uniqueRequired) {
      expect(isValidStewardView(view), `视图 ${view} 必须在总管注册表中登记`).toBe(true)
      const cap = STEWARD_VIEW_CAPABILITY_MAP[view]
      expect(cap.view).toBe(view)
      expect(cap.label.trim().length).toBeGreaterThan(0)
      expect(cap.summary.trim().length).toBeGreaterThan(0)
      expect(cap.actions.length).toBeGreaterThan(0)
      expect(
        KNOWN_MAIN_CONTROL_PRIMARY_TOOLS.has(cap.primaryTool),
        `视图 ${view} 的 primaryTool=${cap.primaryTool} 必须是合法主控/总管家工具`,
      ).toBe(true)
    }
    expect(ALL_STEWARD_COVERED_VIEWS.length).toBeGreaterThanOrEqual(uniqueRequired.length)
  })

  it("ui_navigate：支持查看当前视图、按域列举视图、跳转视图与项目内文件打开，拒绝非法视图与越界路径", async () => {
    let activeView: AppActiveView = "mainControl"
    let activeSettingsCategory: import("@/types/app-config").SettingsCategoryId | null = null
    let selectedFile: string | null = null
    const setActiveView = vi.fn((next: AppActiveView) => {
      activeView = next
    })
    const setActiveSettingsCategory = vi.fn(
      (next: import("@/types/app-config").SettingsCategoryId | null) => {
        activeSettingsCategory = next
      },
    )
    const setSelectedFile = vi.fn((next: string | null) => {
      selectedFile = next
    })
    const tool = createUiNavigateTool("C:/books/demo", {
      getState: () => ({
        project: { id: "p1", name: "demo", path: "C:/books/demo" },
        activeView,
        activeSettingsCategory,
        selectedFile,
        setActiveView,
        setActiveSettingsCategory,
        setSelectedFile,
        bumpDataVersion: vi.fn(),
      }),
    })

    expect(tool.permission).toBe("auto")

    const currentRaw = await tool.execute({ action: "get_current_view" })
    expect((JSON.parse(currentRaw) as { activeView?: string }).activeView).toBe("mainControl")

    const reviewViewsRaw = await tool.execute({ action: "list_views", domain: "review" })
    expect(reviewViewsRaw).toContain("reviewCenter")
    expect(reviewViewsRaw).toContain("antiAiRules")

    const navRaw = await tool.execute({ action: "open_view", view: "sceneBeats" })
    expect((JSON.parse(navRaw) as { navigatedTo?: string }).navigatedTo).toBe("sceneBeats")
    expect(setActiveView).toHaveBeenCalledWith("sceneBeats")

    const settingsNavRaw = await tool.execute({
      action: "open_view",
      view: "settings",
      settingsCategory: "external-control",
    })
    expect(JSON.parse(settingsNavRaw)).toMatchObject({
      ok: true,
      navigatedTo: "settings",
      settingsCategory: "external-control",
    })
    expect(setActiveView).toHaveBeenCalledWith("settings")
    expect(setActiveSettingsCategory).toHaveBeenCalledWith("external-control")

    const invalidCatRaw = await tool.execute({
      action: "open_view",
      view: "settings",
      settingsCategory: "nonexistent-tab",
    })
    expect(invalidCatRaw).toContain("未知设置分区")

    const invalidViewRaw = await tool.execute({ action: "open_view", view: "nonexistentView" })
    expect(invalidViewRaw).toContain("错误")

    const openFileRaw = await tool.execute({
      action: "open_file",
      filePath: "wiki/chapters/ch01.md",
      view: "wiki",
    })
    expect((JSON.parse(openFileRaw) as { ok?: boolean }).ok).toBe(true)
    expect(setSelectedFile).toHaveBeenCalledWith("C:/books/demo/wiki/chapters/ch01.md")

    const escapeRaw = await tool.execute({
      action: "open_file",
      filePath: "../../etc/passwd",
    })
    expect(escapeRaw).toContain("超出当前项目目录边界")
    expect(setSelectedFile).toHaveBeenCalledTimes(1)
  })
})
