// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { expect, type Page } from "@playwright/test"

/**
 * 全部 43 个侧栏可达视图（与 `NAV_ITEMS` 40 项 + `search` / `trash` / `settings` 3 项逐一对应），
 * 按导航分组切分，便于 E2E 走查与 WCAG 2.1 AA 审计分片并行执行、控制单用例耗时。
 */
export const SIDEBAR_VIEW_BATCHES = [
  {
    id: "si-ma",
    label: "开书与写作组（10 视图）",
    views: [
      "workbench",
      "bookshelf",
      "director",
      "storySimulation",
      "bookAnalysis",
      "genreLibrary",
      "storyModeLibrary",
      "wiki",
      "sceneBeats",
      "mainControl",
    ],
  },
  {
    id: "review",
    label: "审改组（5 视图）",
    views: [
      "reviewCenter",
      "revisionImpact",
      "followUpCenter",
      "lint",
      "antiAiRules",
    ],
  },
  {
    id: "shen",
    label: "设定资料组（11 视图）",
    views: [
      "sources",
      "graph",
      "statusDashboard",
      "foreshadowingMap",
      "storylineStudio",
      "storyChronicle",
      "stateLedger",
      "soul",
      "canonEditor",
      "worldLibrary",
      "knowledgeLibrary",
    ],
  },
  {
    id: "tools",
    label: "创作工具组（6 视图）",
    views: [
      "creativeHub",
      "titleStudio",
      "antigravityAcp",
      "styleEngine",
      "skillLibrary",
      "marketRadar",
    ],
  },
  {
    id: "maint-util",
    label: "维护与系统入口（11 视图）",
    views: [
      "backupExport",
      "exportCenter",
      "diagnosticsCenter",
      "dataManager",
      "modelRoutes",
      "workflowEditor",
      "mcpManager",
      "help",
      "search",
      "trash",
      "settings",
    ],
  },
] as const

/** 全部 43 个侧栏可达视图平铺列表。 */
export const ALL_SIDEBAR_VIEWS: readonly string[] = SIDEBAR_VIEW_BATCHES.flatMap((b) => [...b.views])

/** 全部 5 个页内 Tab / 工作台触发的嵌入式视图（43 + 5 = 全站 48/48 视图覆盖）。 */
export const EMBEDDED_VIEWS = [
  "writingSkillLibrary",
  "skillFavorites",
  "liveExecution",
  "moduleHeatmap",
  "pipelineMotion",
] as const

export type EmbeddedViewId = (typeof EMBEDDED_VIEWS)[number]

/**
 * 展开全部导航分组与组内「更多 (N)」。
 *
 * 有书时首刷只展开「写作」「审改」，其余分组的 data-view 按钮要等分组展开后才进 DOM；
 * 批次三导航改六组后，secondary tier 视图还额外藏在每组的「更多 (N)」开关（data-testid=nav-more-<group>）之后，
 * 所以需先切到进阶模式，再将两层全部展开。
 */
export async function expandNavGroups(page: Page): Promise<void> {
  const modeToggle = page.locator('[data-testid="nav-mode-toggle"][aria-pressed="false"]')
  if (await modeToggle.count()) {
    await modeToggle.first().click()
  }
  // 6 个分组 + 每组的「更多」最多 12 次点击，24 次留充足余量。
  for (let guard = 0; guard < 24; guard++) {
    const collapsedGroup = page.locator('[data-nav-group] > button[aria-expanded="false"]').first()
    if (await collapsedGroup.count()) {
      await collapsedGroup.click()
      continue
    }
    const collapsedMore = page.locator('[data-testid^="nav-more-"][aria-expanded="false"]').first()
    if (await collapsedMore.count()) {
      await collapsedMore.click()
      continue
    }
    return
  }
}

/** 导航到指定侧栏视图并等待选中态生效。 */
export async function openSidebarView(page: Page, view: string): Promise<void> {
  const btn = page.locator(`[data-view="${view}"]`).first()
  await btn.scrollIntoViewIfNeeded()
  await expect(btn).toBeVisible({ timeout: 10_000 })
  await btn.click()
  await expect(page.locator(`[data-view="${view}"].qm-selected`)).toBeVisible({ timeout: 10_000 })
}

/** 导航到 5 个页内 Tab / 工作台入口触发的嵌入式视图。 */
export async function openEmbeddedView(page: Page, view: EmbeddedViewId): Promise<void> {
  if (view === "writingSkillLibrary" || view === "skillFavorites") {
    await openSidebarView(page, "skillLibrary")
    const tabPattern =
      view === "writingSkillLibrary" ? /写作技能|Writing/i : /收藏|Favorites/i
    const tabBtn = page.locator("main button[aria-pressed]").filter({ hasText: tabPattern }).first()
    await expect(tabBtn).toBeVisible({ timeout: 10_000 })
    await tabBtn.click()
    await expect(tabBtn).toHaveAttribute("aria-pressed", "true")
    return
  }

  if (view === "liveExecution") {
    await openSidebarView(page, "mainControl")
    const liveTab = page.getByTestId("main-control-tab-live")
    await expect(liveTab).toBeVisible({ timeout: 10_000 })
    await liveTab.click()
    await expect(liveTab).toHaveAttribute("aria-selected", "true")
    return
  }

  // moduleHeatmap / pipelineMotion：从工作台「全部模块 → 开发者与诊断视图」卡片进入
  await openSidebarView(page, "workbench")
  const allModules = page.getByTestId("workbench-all-modules")
  await expect(allModules).toBeVisible({ timeout: 10_000 })
  if ((await allModules.getAttribute("open")) === null) {
    await allModules.locator(":scope > summary").click()
  }
  const devViews = page.getByTestId("workbench-dev-views")
  await expect(devViews).toBeVisible({ timeout: 10_000 })
  if ((await devViews.getAttribute("open")) === null) {
    await devViews.locator(":scope > summary").click()
  }
  const card = page.locator(`[data-workbench-card="${view}"]`).first()
  await card.scrollIntoViewIfNeeded()
  await expect(card).toBeVisible({ timeout: 10_000 })
  await card.click()
}

/** 校验未关闭的使用引导浮层与左侧设置按钮矩形不相交（避免回归遮挡）。 */
export async function assertUsageGuideClearOfSettings(page: Page): Promise<void> {
  const prompt = page.locator('[data-testid="usage-guide-prompt"]')
  if (!(await prompt.isVisible().catch(() => false))) return
  const [promptBox, settingsBox] = await Promise.all([
    prompt.boundingBox(),
    page.locator('[data-view="settings"]').boundingBox(),
  ])
  if (!promptBox || !settingsBox) return
  const disjoint =
    promptBox.x + promptBox.width <= settingsBox.x ||
    settingsBox.x + settingsBox.width <= promptBox.x ||
    promptBox.y + promptBox.height <= settingsBox.y ||
    settingsBox.y + settingsBox.height <= promptBox.y
  if (!disjoint) {
    throw new Error(
      `usage-guide-prompt ${JSON.stringify(promptBox)} intersects [data-view="settings"] ${JSON.stringify(settingsBox)}`,
    )
  }
}
