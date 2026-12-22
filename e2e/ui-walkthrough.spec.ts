// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { test, expect } from "@playwright/test"
import {
  ALL_SIDEBAR_VIEWS,
  EMBEDDED_VIEWS,
  SIDEBAR_VIEW_BATCHES,
  expandNavGroups,
  openEmbeddedView,
  openSidebarView,
} from "./nav"
import { MOCK_INIT, collectErrors } from "./tauri-mock"
import { waitForUiSettled } from "./wait-helpers"

// 全站 48/48 activeView（43 个侧栏可达视图 + 5 个页内 Tab / 工作台嵌入式视图）UI 实操巡检
// 断言：① 全部 48 个视图均可导航到达；② 主内容区渲染出可见文本；③ 全程零 console error / pageerror。

test.beforeEach(async ({ page }) => {
  await page.addInitScript(MOCK_INIT)
  await page.goto("/")
  await page.waitForSelector("#root", { state: "attached" })
  // 启动页 → 打开项目（mock open_project）→ 主界面（sidebar 出现）
  await page.getByRole("button", { name: "小说目录" }).click()
  await page.waitForSelector('[data-view="wiki"]', { timeout: 15_000 })
  await expandNavGroups(page)
})

test("清单守恒：覆盖全部 43 个侧栏视图 + 5 个嵌入式视图（共 48/48）", async () => {
  expect(new Set(ALL_SIDEBAR_VIEWS).size).toBe(43)
  expect(new Set(EMBEDDED_VIEWS).size).toBe(5)
  expect(new Set([...ALL_SIDEBAR_VIEWS, ...EMBEDDED_VIEWS]).size).toBe(48)
})

for (const batch of SIDEBAR_VIEW_BATCHES) {
  test(`侧栏导航分片 [${batch.id}] ${batch.label} — 渲染 + 无 console error`, async ({ page }) => {
    test.setTimeout(120_000)
    const errors = collectErrors(page)

    for (const view of batch.views) {
      await openSidebarView(page, view)
      await expect
        .poll(
          async () =>
            page.evaluate(() => {
              const main = document.querySelector("main") ?? document.querySelector("#root")
              return (main?.innerText ?? "").trim().length
            }),
          { timeout: 10_000, message: `sidebar view "${view}" should render visible content` },
        )
        .toBeGreaterThanOrEqual(10)
      await waitForUiSettled(page)
    }

    expect(errors, `console/page errors (${batch.id}): ${errors.join(" | ")}`).toEqual([])
  })
}

test("5 个页内 Tab 与工作台嵌入式视图（writingSkillLibrary/skillFavorites/liveExecution/moduleHeatmap/pipelineMotion）可达 + 无 console error", async ({
  page,
}) => {
  test.setTimeout(120_000)
  const errors = collectErrors(page)

  // 1. skillLibrary 内三个页签往返切换（覆盖 writingSkillLibrary + skillFavorites）
  await openEmbeddedView(page, "writingSkillLibrary")
  await waitForUiSettled(page)
  await openEmbeddedView(page, "skillFavorites")
  await waitForUiSettled(page)
  const deAiTab = page.locator("main button[aria-pressed]").filter({ hasText: /去AI味技能/ }).first()
  await expect(deAiTab).toBeVisible()
  await deAiTab.click()
  await expect(deAiTab).toHaveAttribute("aria-pressed", "true")

  // 2. mainControl 页内「AI 实况」页签（liveExecution）
  await openEmbeddedView(page, "liveExecution")
  await expect
    .poll(
      async () =>
        page.evaluate(() => ((document.querySelector("main") ?? document.querySelector("#root"))?.innerText ?? "").trim().length),
      { timeout: 10_000, message: "embedded view liveExecution should render visible content" },
    )
    .toBeGreaterThanOrEqual(20)
  await waitForUiSettled(page)

  // 3. 工作台开发者入口：moduleHeatmap + pipelineMotion
  for (const devView of ["moduleHeatmap", "pipelineMotion"] as const) {
    await openEmbeddedView(page, devView)
    await expect
      .poll(
        async () =>
          page.evaluate(() => ((document.querySelector("main") ?? document.querySelector("#root"))?.innerText ?? "").trim().length),
        { timeout: 10_000, message: `embedded view "${devView}" should render visible content` },
      )
      .toBeGreaterThanOrEqual(20)
    await waitForUiSettled(page)
  }

  expect(errors, `console/page errors (embedded): ${errors.join(" | ")}`).toEqual([])
})
