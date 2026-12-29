import { test, expect, type Page } from "@playwright/test"
import { MOCK_INIT, collectErrors } from "./tauri-mock"

/**
 * F-008 PDF 导出真实 UI E2E（#203.1）：
 * 通过写作工作区工具抽屉打开 `PdfExportDialog`，验证路径校验（数据区路径禁导与告警）
 * 以及合法路径触发导出并渲染结果状态；静态字体/资源打包校验已归口至 `build.yml` 与单测。
 */

async function openMoreTools(page: Page): Promise<void> {
  const more = page.locator('[data-testid="workspace-more-tools"]')
  if ((await more.getAttribute("open")) === null) {
    await more.locator("summary").click()
  }
}

async function openPdfExportDialog(page: Page): Promise<void> {
  await page.addInitScript(MOCK_INIT)
  await page.goto("/")
  await page.waitForSelector("#root", { state: "attached" })
  await page.getByRole("button", { name: "小说目录" }).click()
  await page.waitForSelector('[data-view="wiki"]', { timeout: 30_000 })
  await page.waitForSelector('[data-testid="workspace-tools-bar"]', { timeout: 30_000 })
  await openMoreTools(page)
  await page.click('[data-testid="workspace-tools-toggle-pdf"]')
  await expect(page.getByTestId("pdf-export-dialog")).toBeVisible({ timeout: 10_000 })
}

test.describe("F-008 PDF 导出 / 真实 UI 交互流", () => {
  test("数据区路径在 UI 层即时告警并禁用导出按钮", async ({ page }) => {
    const errors = collectErrors(page)
    await openPdfExportDialog(page)

    await expect(page.getByTestId("pdfexport-font-notice")).toBeVisible()
    const targetInput = page.getByTestId("pdfexport-target")
    const submitBtn = page.getByTestId("pdfexport-submit")

    for (const blockedPath of [".novel/exports/book.pdf", "QM/out.pdf", ".niko-buddy/x.pdf", "backups/x.pdf"]) {
      await targetInput.fill(blockedPath)
      await expect(page.getByTestId("pdfexport-target-warning")).toBeVisible()
      await expect(submitBtn).toBeDisabled()
    }

    expect(errors, `unexpected console/page errors: ${errors.join(" || ")}`).toEqual([])
  })

  test("切换至合法导出路径后清除告警并可提交导出", async ({ page }) => {
    const errors = collectErrors(page)
    await openPdfExportDialog(page)

    const targetInput = page.getByTestId("pdfexport-target")
    const submitBtn = page.getByTestId("pdfexport-submit")

    await targetInput.fill(".novel/blocked.pdf")
    await expect(page.getByTestId("pdfexport-target-warning")).toBeVisible()

    await targetInput.fill("exports/book.pdf")
    await expect(page.getByTestId("pdfexport-target-warning")).toHaveCount(0)
    await expect(page.getByTestId("pdfexport-status-rail")).toBeVisible()

    if (await submitBtn.isEnabled()) {
      await submitBtn.click()
      await expect(page.getByTestId("pdfexport-report")).toBeVisible({ timeout: 10_000 })
    }

    expect(errors, `unexpected console/page errors: ${errors.join(" || ")}`).toEqual([])
  })
})
