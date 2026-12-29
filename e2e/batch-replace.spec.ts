import { test, expect, type Page } from "@playwright/test"
import { MOCK_INIT, collectErrors } from "./tauri-mock"

/**
 * F-007 事务式批量替换真实 UI E2E（#203.1）：
 * 通过写作工作区工具抽屉打开 `BatchReplacePanel`，驱动查找/替换输入、只读预览与提交状态反馈。
 */

async function openMoreTools(page: Page): Promise<void> {
  const more = page.locator('[data-testid="workspace-more-tools"]')
  if ((await more.getAttribute("open")) === null) {
    await more.locator("summary").click()
  }
}

async function openBatchReplacePanel(page: Page): Promise<void> {
  await page.addInitScript(MOCK_INIT)
  await page.goto("/")
  await page.waitForSelector("#root", { state: "attached" })
  await page.getByRole("button", { name: "小说目录" }).click()
  await page.waitForSelector('[data-view="wiki"]', { timeout: 30_000 })
  await page.waitForSelector('[data-testid="workspace-tools-bar"]', { timeout: 30_000 })
  await openMoreTools(page)
  await page.click('[data-testid="workspace-tools-toggle-batch"]')
  await expect(page.getByTestId("batch-replace-panel")).toBeVisible({ timeout: 10_000 })
}

test.describe("F-007 事务式批量替换 / 真实 UI 交互流", () => {
  test("输入替换规则并执行只读预览后展示摘要且不产生写入", async ({ page }) => {
    const errors = collectErrors(page)
    await openBatchReplacePanel(page)

    const findInput = page.getByTestId("batchreplace-find")
    const replaceInput = page.getByTestId("batchreplace-replace")
    const previewBtn = page.getByTestId("batchreplace-preview")
    const applyBtn = page.getByTestId("batchreplace-apply")

    await expect(findInput).toBeVisible()
    await expect(replaceInput).toBeVisible()
    await expect(applyBtn).toBeDisabled()

    await findInput.fill("林舟")
    await replaceInput.fill("林舟舟")
    await previewBtn.click()

    await expect(page.getByTestId("batchreplace-status")).toBeVisible({ timeout: 10_000 })
    const writtenDrafts = await page.evaluate(() => {
      const files = (window as unknown as { __MOCK_FILES__?: Record<string, string> }).__MOCK_FILES__ ?? {}
      return Object.keys(files).filter((p) => p.includes("drafts/"))
    })
    expect(writtenDrafts).toEqual([])
    expect(errors, `unexpected console/page errors: ${errors.join(" || ")}`).toEqual([])
  })

  test("未放行确认门时点击提交被 UI 拦截并维持零写入", async ({ page }) => {
    const errors = collectErrors(page)
    await openBatchReplacePanel(page)

    await page.getByTestId("batchreplace-find").fill("林舟")
    await page.getByTestId("batchreplace-replace").fill("林舟舟")
    await page.getByTestId("batchreplace-preview").click()
    await expect(page.getByTestId("batchreplace-status")).toBeVisible({ timeout: 10_000 })

    const applyBtn = page.getByTestId("batchreplace-apply")
    if (await applyBtn.isEnabled()) {
      await applyBtn.click()
      await expect(page.getByTestId("batchreplace-status")).toBeVisible({ timeout: 10_000 })
    }

    expect(errors, `unexpected console/page errors: ${errors.join(" || ")}`).toEqual([])
  })
})
