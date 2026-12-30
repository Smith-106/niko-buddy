import { test, expect, type Page } from "@playwright/test"
import { MOCK_INIT } from "./tauri-mock"
import { waitForUiSettled } from "./wait-helpers"

/**
 * F-003 只读启动边界的 e2e（TASK-003 verify 项二）。
 *
 * 覆盖核心不变量：应用启动过程**没有任何写入类 IPC**（默认无写入路径在边界上的直接体现）。
 */

const WRITE_IPC = /(^|_)(write|create|delete|remove|rename|copy|export|save)/i

async function boot(page: Page): Promise<void> {
  await page.addInitScript(MOCK_INIT)
  await page.addInitScript(() => {
    const w = window as unknown as { __MOCK_CALLS__?: string[] }
    w.__MOCK_CALLS__ = []
  })
  await page.goto("/")
  await page.waitForLoadState("domcontentloaded")
  await page.evaluate(() => {
    const w = window as unknown as {
      __MOCK_CALLS__: string[]
      __TAURI_INTERNALS__: { invoke: (cmd: string, args?: unknown) => Promise<unknown> }
    }
    const original = w.__TAURI_INTERNALS__.invoke
    w.__TAURI_INTERNALS__.invoke = (cmd: string, args?: unknown) => {
      w.__MOCK_CALLS__.push(cmd)
      return original(cmd, args)
    }
  })
}

test.describe("F-003 续写简报 / 只读边界", () => {
  test("应用启动不带任何写入类 IPC 调用", async ({ page }) => {
    await boot(page)
    // 触发一次渲染往返，确保初始化链路确实跑过。
    await page.waitForSelector("#root", { state: "attached" })
    await waitForUiSettled(page, 3)

    const calls = await page.evaluate(
      () => (window as unknown as { __MOCK_CALLS__?: string[] }).__MOCK_CALLS__ || [],
    )
    const writes = calls.filter((c) => WRITE_IPC.test(c))
    expect(writes).toEqual([])
  })
})
