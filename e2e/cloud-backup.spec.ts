import { test, expect, type Page } from "@playwright/test"
import { expandNavGroups } from "./nav"
import { MOCK_INIT, collectErrors } from "./tauri-mock"

/**
 * F-004 云端备份真实 UI E2E（#203.1）：
 * 导航至 `backupExport` 视图并真实驱动 `CloudBackupPanel` 的目标、凭据状态、调度周期与设备标识交互。
 */

async function openCloudBackupView(page: Page): Promise<void> {
  await page.addInitScript(MOCK_INIT)
  await page.goto("/")
  await page.waitForSelector("#root", { state: "attached" })
  await page.getByRole("button", { name: "小说目录" }).click()
  await page.waitForSelector('[data-view="wiki"]', { timeout: 30_000 })
  await expandNavGroups(page)
  await page.click('[data-view="backupExport"]')
  await expect(page.getByTestId("backup-export-view")).toBeVisible({ timeout: 15_000 })
  await expect(page.getByTestId("cloud-backup-panel")).toBeVisible({ timeout: 15_000 })
}

test.describe("F-004 云端备份 / 真实 UI 交互流", () => {
  test("渲染状态轨、目标配置、凭据面板与批次区域并响应调度控件操作", async ({ page }) => {
    const errors = collectErrors(page)
    await openCloudBackupView(page)

    await expect(page.getByTestId("cloud-backup-status-rail")).toBeVisible()
    await expect(page.getByTestId("cloud-backup-target")).toBeVisible()
    await expect(page.getByTestId("cloud-backup-credentials")).toBeVisible()
    await expect(page.getByTestId("cloud-backup-schedule")).toBeVisible()
    await expect(page.getByTestId("cloud-backup-batches")).toBeVisible()

    const intervalControl = page.getByTestId("cloud-backup-schedule-interval")
    if (await intervalControl.isVisible()) {
      const tagName = await intervalControl.evaluate((el) => el.tagName.toLowerCase())
      if (tagName === "select") {
        const optionValues = await intervalControl.locator("option").evaluateAll((opts) =>
          opts.map((o) => (o as HTMLOptionElement).value).filter(Boolean),
        )
        if (optionValues.length > 0) {
          await intervalControl.selectOption(optionValues[0])
        }
      } else {
        await intervalControl.fill("30")
      }
    }

    const deviceInput = page.locator("#backup-device-id")
    await expect(deviceInput).toBeVisible()
    await deviceInput.fill("writer-node-01")
    await expect(deviceInput).toHaveValue("writer-node-01")

    expect(errors, `unexpected console/page errors: ${errors.join(" || ")}`).toEqual([])
  })
})
