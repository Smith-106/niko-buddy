// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 设置页 UX 走查：逐分类截图 + 可访问性度量与硬断言。
 * 截图落到 `test-results/settings-ux-walk/<label>/`。
 *   UI_AUDIT_LABEL=after npx playwright test e2e/settings-ux-walk.spec.ts
 */
import { test, expect } from "@playwright/test"
import { assertUsageGuideClearOfSettings, expandNavGroups } from "./nav"
import {
  assertNoSeriousAxeAcrossThemes,
  evaluateScopeA11yInBrowser,
  getModerateAxeSummary,
  resetModerateAxeSummary,
} from "./a11y-audit"
import { MOCK_INIT, collectErrors } from "./tauri-mock"
import { waitForUiSettled } from "./wait-helpers"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const LABEL = process.env.UI_AUDIT_LABEL ?? "before"
const SHOT_DIR = path.resolve(HERE, "..", "test-results", "settings-ux-walk", LABEL)

test("设置页逐分类度量 + 截图", async ({ page }, testInfo) => {
  test.setTimeout(180_000)
  resetModerateAxeSummary()
  fs.mkdirSync(SHOT_DIR, { recursive: true })
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.addInitScript(MOCK_INIT)
  const errors = collectErrors(page)
  await page.goto("/")
  await page.waitForSelector("#root", { state: "attached" })
  await page.getByRole("button", { name: "小说目录" }).click()
  await page.waitForSelector('[data-view="wiki"]', { timeout: 15_000 })
  await expandNavGroups(page)
  await assertUsageGuideClearOfSettings(page)
  await page.locator('[data-view="settings"]').click()
  const nav = page.locator("aside nav:has([data-settings-category])")
  await expect(nav).toBeVisible({ timeout: 15_000 })
  const count = await nav.locator("button").count()
  const rows: string[] = []
  const allSwitchNoRole: string[] = []
  const allSmall: string[] = []
  const allUnnamed: string[] = []
  const allIconOnly: string[] = []
  const allOrphanLabels: string[] = []
  for (let i = 0; i < count; i++) {
    const btn = nav.locator("button").nth(i)
    const name = ((await btn.textContent()) ?? "").trim()
    await btn.click()
    await waitForUiSettled(page, 3)
    const m = await page.evaluate(evaluateScopeA11yInBrowser, "settings-main" as const)
    allSwitchNoRole.push(...m.switchNoRole.map((d) => `${name}: ${d}`))
    allSmall.push(...m.small.map((d) => `${name}: ${d}`))
    allUnnamed.push(...m.unnamed.map((d) => `${name}: ${d}`))
    allIconOnly.push(...m.iconOnlyWithoutLabel.map((d) => `${name}: ${d}`))
    allOrphanLabels.push(...m.orphanLabels.map((d) => `${name}: ${d}`))
    const file = String(i).padStart(2, "0") + ".png"
    await page.screenshot({ path: path.join(SHOT_DIR, file), fullPage: false })
    await assertNoSeriousAxeAcrossThemes(page, `settings:${name}`)
    rows.push(`${file}\t${name}\t${JSON.stringify(m)}`)
  }
  expect(rows.length).toBeGreaterThan(0)
  fs.writeFileSync(path.join(SHOT_DIR, "metrics.tsv"), rows.join("\n") + "\n")
  console.log("[SETTINGS-UX]\n" + rows.join("\n"))
  const moderateSummary = getModerateAxeSummary()
  console.log(
    `[axe moderate summary] settings-ux-walk: rules=${moderateSummary.totalRules} nodes=${moderateSummary.totalNodes} byRule=${JSON.stringify(moderateSummary.byRule)}`,
  )
  await testInfo.attach("moderate-axe-summary", {
    body: JSON.stringify(moderateSummary, null, 2),
    contentType: "application/json",
  })
  expect(errors, `console/page errors: ${errors.join(" | ")}`).toEqual([])
  expect(allSwitchNoRole, "toggles missing role=\"switch\"").toEqual([])
  expect(allSmall, "small touch targets (<24x24)").toEqual([])
  expect(allUnnamed, "unnamed interactive controls").toEqual([])
  expect(allIconOnly, "icon-only controls without accessible name").toEqual([])
  expect(allOrphanLabels, "orphan <label> elements").toEqual([])

  // D8.1: Verify settings usage-guide always-visible onboarding reset sets forceExpand
  const usageGuideBtn = nav.locator('button[data-settings-category="usage-guide"]')
  if ((await usageGuideBtn.count()) > 0) {
    await usageGuideBtn.click()
    await expect(page.getByTestId("usage-guide-onboarding")).toBeVisible()
    await expect(page.getByTestId("usage-guide-onboarding-optin")).toHaveAttribute("role", "switch")
    await page.getByTestId("usage-guide-onboarding-reset").click()
    const forceExpand = await page.evaluate(() => localStorage.getItem("niko-buddy-welcome-wizard-force-expand"))
    expect(forceExpand).toBe("1")
  }
})
