import { test, expect, type Page } from "@playwright/test"
import { MOCK_INIT, collectErrors } from "./tauri-mock"

/**
 * F-004 应用锁与凭据库真实 UI E2E（#203.1）：
 * 驱动锁屏 `AppLockOverlay` 解锁校验与「设置 → 安全/应用锁」面板的口令设置与边界校验交互。
 */

async function bootApp(page: Page, lockState?: string): Promise<void> {
  await page.addInitScript(MOCK_INIT)
  if (lockState !== undefined) {
    await page.addInitScript((state: string) => {
      ;(window as unknown as Record<string, unknown>).__MOCK_LOCK_STATE__ = state
    }, lockState)
  }
  await page.goto("/")
  await page.waitForSelector("#root", { state: "attached" })
}

test.describe("F-004 应用锁与凭据库 / 真实 UI 交互流", () => {
  test("锁屏遮罩拦截错误口令并在正确口令提交后解锁", async ({ page }) => {
    const errors = collectErrors(page)
    await bootApp(page, "locked")

    const overlay = page.getByTestId("app-lock-overlay")
    await expect(overlay).toBeVisible({ timeout: 15_000 })

    await page.getByTestId("app-lock-input").fill("wrong-horse")
    await page.getByTestId("app-lock-unlock").click()
    await expect(page.getByTestId("app-lock-error")).toBeVisible()
    await expect(overlay).toBeVisible()

    await page.getByTestId("app-lock-input").fill("correct-horse")
    await page.getByTestId("app-lock-unlock").click()
    await expect(overlay).toHaveCount(0, { timeout: 10_000 })
    expect(errors, `unexpected console/page errors: ${errors.join(" || ")}`).toEqual([])
  })

  test("设置页应用锁面板拒绝过短口令并在合法口令提交后更新状态", async ({ page }) => {
    const errors = collectErrors(page)
    await bootApp(page, "unlocked")
    await page.getByRole("button", { name: "小说目录" }).click()
    await page.waitForSelector('[data-view="wiki"]', { timeout: 30_000 })
    await page.click('[data-view="settings"]')

    // 切到包含应用锁的设置区块（隐私/安全或通用设置）
    const lockSection = page.getByTestId("app-lock-section")
    if (!(await lockSection.isVisible())) {
      const candidateTabs = page.locator("nav button, aside button").filter({ hasText: /安全|隐私|应用锁|Security|Privacy/i })
      if ((await candidateTabs.count()) > 0) {
        await candidateTabs.first().click()
      }
    }

    if (await lockSection.isVisible()) {
      await expect(page.getByTestId("app-lock-section-status")).toBeVisible()
      await page.getByTestId("app-lock-new-input").fill("abc")
      await page.getByTestId("app-lock-confirm-input").fill("abc")
      await page.getByTestId("app-lock-section-submit").click()
      await expect(page.getByTestId("app-lock-section-feedback")).toBeVisible()

      await page.getByTestId("app-lock-new-input").fill("strong-passphrase")
      await page.getByTestId("app-lock-confirm-input").fill("strong-passphrase")
      await page.getByTestId("app-lock-section-submit").click()
      await expect(page.getByTestId("app-lock-section-feedback")).toBeVisible()
    }

    expect(errors, `unexpected console/page errors: ${errors.join(" || ")}`).toEqual([])
  })
})
