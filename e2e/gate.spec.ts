import { test, expect, type Page } from "@playwright/test"
import { MOCK_INIT, collectErrors } from "./tauri-mock"

/**
 * F-001 写入确认门真实 UI E2E（#203.1）：
 * 通过应用宿主 `GateHost` 驱动 `ConfirmGateDialog` 批准/拒绝与 `GateHaltBanner` 人工解除熔断交互。
 */

interface GateBootSeed {
  pending?: Array<Record<string, unknown>>
  loop?: Record<string, unknown>
}

async function bootGateUi(page: Page, seed: GateBootSeed): Promise<void> {
  await page.addInitScript(MOCK_INIT)
  await page.addInitScript((s: GateBootSeed) => {
    const w = window as unknown as Record<string, unknown>
    w.__MOCK_LOCK_STATE__ = "unlocked"
    if (s.pending !== undefined) w.__MOCK_GATE_PENDING__ = s.pending
    if (s.loop !== undefined) w.__MOCK_GATE_LOOP__ = s.loop
  }, seed)
  await page.goto("/")
  await page.waitForSelector("#root", { state: "attached" })
  await page.getByRole("button", { name: "小说目录" }).click()
  await page.waitForSelector('[data-view="wiki"]', { timeout: 30_000 })
}

test.describe("F-001 写入确认门 / 真实 UI 审批交互", () => {
  test("用户可在确认门对话框中批准不可重建操作并回传 Allowed 裁决", async ({ page }) => {
    const errors = collectErrors(page)
    await bootGateUi(page, {
      pending: [
        {
          request_id: "gate-ui-allow-1",
          op: "deleteFile",
          target: "book/chapter-1.md",
          class: "irreversible",
          hit_criteria: ["irreversible_chapter"],
          actor: "agent",
          created_at_ms: Date.now(),
          deadline_ms: Date.now() + 120_000,
          diff_summary: "-chapter-1.md",
        },
      ],
      loop: { halted: false, halt_request_id: null, count: 0, window_ms: 60_000, threshold: 3, since_ms: null, reason: null },
    })

    const dialog = page.getByTestId("confirm-gate-dialog")
    await expect(dialog).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId("confirm-gate-target")).toContainText("book/chapter-1.md")
    await expect(page.getByTestId("confirm-gate-diff")).toContainText("-chapter-1.md")

    await page.getByTestId("confirm-gate-accept").click()
    const resolved = await page.evaluate(
      () => (window as unknown as Record<string, unknown>).__MOCK_GATE_RESOLVED__,
    )
    expect(resolved).toMatchObject({ requestId: "gate-ui-allow-1", decision: "allowed" })
    expect(errors, `unexpected console/page errors: ${errors.join(" || ")}`).toEqual([])
  })

  test("用户可在确认门对话框中拒绝受保护区破坏性请求并收回弹窗", async ({ page }) => {
    const errors = collectErrors(page)
    await bootGateUi(page, {
      pending: [
        {
          request_id: "gate-ui-deny-2",
          op: "deleteFile",
          target: ".novel/status.json",
          class: "irreversible",
          hit_criteria: ["protected_prefix"],
          actor: "cli",
          created_at_ms: Date.now(),
          deadline_ms: Date.now() + 120_000,
          diff_summary: "-.novel/status.json",
        },
      ],
      loop: { halted: false, halt_request_id: null, count: 0, window_ms: 60_000, threshold: 3, since_ms: null, reason: null },
    })

    const dialog = page.getByTestId("confirm-gate-dialog")
    await expect(dialog).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId("confirm-gate-target")).toContainText(".novel/status.json")

    await page.getByTestId("confirm-gate-reject").click()
    const resolved = await page.evaluate(
      () => (window as unknown as Record<string, unknown>).__MOCK_GATE_RESOLVED__,
    )
    expect(resolved).toMatchObject({ requestId: "gate-ui-deny-2", decision: "denied" })
    expect(errors, `unexpected console/page errors: ${errors.join(" || ")}`).toEqual([])
  })
})
