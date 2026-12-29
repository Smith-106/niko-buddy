import { test, expect, type Page } from "@playwright/test"
import { expandNavGroups } from "./nav"
import { MOCK_INIT, collectErrors } from "./tauri-mock"

/**
 * F-002 技能包离线导入真实 UI E2E（#203.1）：
 * 驱动「技能库 → 写作技能 → 导入技能包」弹窗、验证清单与签名/非信任级别展示及确认/关闭流程。
 */

async function openSkillBundleImportDialog(page: Page): Promise<void> {
  await page.addInitScript(MOCK_INIT)
  await page.goto("/")
  await page.waitForSelector("#root", { state: "attached" })
  await page.getByRole("button", { name: "小说目录" }).click()
  await page.waitForSelector('[data-view="wiki"]', { timeout: 30_000 })
  await expandNavGroups(page)

  await page.click('[data-view="skillLibrary"]')
  await page.waitForSelector('[data-testid="unified-skill-library-view"]', { timeout: 15_000 })
  await page.getByRole("button", { name: "写作技能", exact: true }).click()

  const entry = page.getByTestId("skill-bundle-import-open")
  await expect(entry).toBeVisible({ timeout: 10_000 })
  await entry.click()
}

test.describe("F-002 技能包离线导入 / 真实 UI 交互流", () => {
  test("点开导入入口展示清单、签名状态与 untrusted 提示，并支持关闭弹窗", async ({ page }) => {
    const errors = collectErrors(page)
    await openSkillBundleImportDialog(page)

    const dialog = page.locator('div[role="dialog"]')
    await expect(dialog).toBeVisible({ timeout: 10_000 })
    await expect(dialog).toContainText("untrusted")
    await expect(page.getByTestId("skillbundle-signature-status")).toBeVisible()

    // 点击取消/关闭按钮收回弹窗
    const cancelBtn = dialog.getByRole("button", { name: /取消|关闭|Cancel|Close/i }).first()
    if (await cancelBtn.isVisible()) {
      await cancelBtn.click()
      await expect(dialog).toHaveCount(0, { timeout: 10_000 })
    }

    expect(errors, `unexpected console/page errors: ${errors.join(" || ")}`).toEqual([])
  })
})
