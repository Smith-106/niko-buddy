import { test, expect, type Page } from "@playwright/test"
import { MOCK_INIT, collectErrors } from "./tauri-mock"

/**
 * F-005 远程 MCP 传输真实 UI E2E（#203.1）：
 * 驱动「设置 → MCP 工具」中 `McpTransportSettings` 的模式切换、显式 HTTP opt-in 护栏、
 * 保存/连接/请求/断开按钮交互及单服务覆写持久化回显。
 */

async function openMcpSettings(page: Page): Promise<void> {
  await page.addInitScript(MOCK_INIT)
  await page.goto("/")
  await page.waitForSelector("#root", { state: "attached" })
  await page.getByRole("button", { name: "小说目录" }).click()
  await page.waitForSelector('[data-view="wiki"]', { timeout: 30_000 })
  await page.click('[data-view="settings"]')
  await page.getByRole("button", { name: "MCP 工具", exact: true }).click()
  await page.waitForSelector('[data-testid="mcp-remote-transport-section"]', { timeout: 15_000 })
}

test.describe("F-005 远程 MCP 传输 / 真实 UI 交互与壳层可达性", () => {
  test("默认 stdio、切至 http 需显式 opt-in 且四动作按钮文案独立可交互", async ({ page }) => {
    const errors = collectErrors(page)
    await openMcpSettings(page)

    await expect(page.getByTestId("mcp-transport-settings")).toBeVisible()
    const modeSelect = page.getByTestId("mcp-transport-mode")
    await expect(modeSelect).toHaveValue("stdio")

    const labels = await Promise.all(
      ["save", "connect", "request", "close"].map(async (name) => {
        const btn = page.getByTestId(`mcp-transport-${name}`)
        await expect(btn).toBeVisible()
        return (await btn.textContent())?.trim() ?? ""
      }),
    )
    expect(new Set(labels).size).toBe(4)
    for (const label of labels) {
      expect(label.length).toBeGreaterThan(0)
      expect(label).not.toMatch(/^[a-z][\w.]*\.[a-zA-Z]/)
    }

    // 切换至 http 但未勾选 opt-in：告警可见且保存按钮禁用
    await modeSelect.selectOption("http")
    await expect(page.getByTestId("mcp-transport-optin-required")).toBeVisible()
    await expect(page.getByTestId("mcp-transport-save")).toBeDisabled()

    // 勾选显式 opt-in 后保存、连接、发起受审请求并关闭
    await page.getByTestId("mcp-transport-optin").check()
    await expect(page.getByTestId("mcp-transport-save")).toBeEnabled()
    await page.getByTestId("mcp-transport-save").click()
    await expect(page.getByTestId("mcp-transport-status")).toBeVisible({ timeout: 10_000 })

    await page.getByTestId("mcp-transport-connect").click()
    await expect(page.getByTestId("mcp-transport-connection")).toBeVisible()
    await page.getByTestId("mcp-transport-request").click()
    await expect(page.getByTestId("mcp-transport-status")).toBeVisible()
    await page.getByTestId("mcp-transport-close").click()

    expect(errors, `unexpected console/page errors: ${errors.join(" || ")}`).toEqual([])
  })
})

test.describe("R5-A12 单服务传输覆写 E2E", () => {
  test("设置 → MCP 工具区块支持保存单服务覆写、重载回显、编辑与清除", async ({ page }) => {
    const errors = collectErrors(page)
    await openMcpSettings(page)

    await expect(page.getByTestId("mcp-server-overrides")).toBeVisible()
    await expect(page.getByTestId("mcp-override-empty")).toBeVisible()

    await page.getByTestId("mcp-override-server-id").fill("edge-sse")
    await page.getByTestId("mcp-override-transport").selectOption("sse")
    await page.getByTestId("mcp-override-endpoint").fill("https://edge.example.com/sse")
    await page.getByTestId("mcp-override-allow-loopback").check()
    await page.getByTestId("mcp-override-allow-http").check()
    await page.getByTestId("mcp-override-save").click()

    await expect(page.getByTestId("mcp-override-row-edge-sse")).toBeVisible()
    await expect(page.getByTestId("mcp-override-row-edge-sse")).toContainText("https://edge.example.com/sse")

    // 切离再切回设置页，验证重新挂载通过 mcp_transport_get_mode 持久化回显
    await page.click('[data-view="wiki"]')
    await expect(page.locator('[data-view="wiki"].qm-selected')).toBeVisible()
    await page.click('[data-view="settings"]')
    await page.getByRole("button", { name: "MCP 工具", exact: true }).click()
    await expect(page.getByTestId("mcp-override-row-edge-sse")).toBeVisible()

    await page.getByTestId("mcp-override-edit-edge-sse").click()
    await expect(page.getByTestId("mcp-override-server-id")).toHaveValue("edge-sse")
    await expect(page.getByTestId("mcp-override-transport")).toHaveValue("sse")

    await page.getByTestId("mcp-override-clear-edge-sse").click()
    await expect(page.getByTestId("mcp-override-row-edge-sse")).toHaveCount(0)
    await expect(page.getByTestId("mcp-override-empty")).toBeVisible()

    expect(errors, `unexpected console/page errors: ${errors.join(" || ")}`).toEqual([])
  })
})
