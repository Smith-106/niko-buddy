import type { Page } from "@playwright/test"

/**
 * 等待浏览器完成指定数量的渲染帧与字体就绪，替代硬编码 `page.waitForTimeout`。
 */
export async function waitForUiSettled(page: Page, frames = 2): Promise<void> {
  await page.evaluate(
    async (count) => {
      if (document.fonts?.ready) {
        await document.fonts.ready.catch(() => {})
      }
      for (let i = 0; i < count; i += 1) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      }
    },
    Math.max(1, frames),
  )
}
