import { test, expect } from "@playwright/test"
import { MOCK_INIT, collectErrors } from "./tauri-mock"
import { waitForUiSettled } from "./wait-helpers"

async function openMockProjectDefaultWriterMode(page: import("@playwright/test").Page) {
  await page.getByRole("button", { name: "小说目录" }).click()
  await page.waitForSelector('[data-view="wiki"]', { timeout: 30000 })
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(MOCK_INIT)
  await page.goto("/")
  await page.waitForSelector("#root", { state: "attached" })
})

test("P1-1 新建项目默认 balanced_pro（6/6=100%），切换诡秘悬疑自动联动 deep_craft 并成功建项", async ({ page }) => {
  const errors = collectErrors(page)

  await page.getByRole("button", { name: "新建小说", exact: true }).click()
  const dialog = page.getByRole("dialog")
  await expect(dialog).toBeVisible({ timeout: 5000 })

  const depthPicker = dialog.getByTestId("create-project-depth-profile-picker")
  await expect(depthPicker).toBeVisible({ timeout: 5000 })
  await expect(dialog.getByTestId("depth-profile-option-balanced_pro")).toHaveAttribute("aria-pressed", "true")
  await expect(dialog.getByTestId("create-project-depth-readiness-badge")).toContainText("6/6")
  await expect(dialog.getByTestId("create-project-depth-readiness-badge")).toContainText("100%")

  await dialog.getByTestId("writing-preset-option-cuttlefish-mystery").click()
  await expect(dialog.getByTestId("depth-profile-option-deep_craft")).toHaveAttribute("aria-pressed", "true")
  await expect(dialog.getByTestId("depth-profile-recommended-deep_craft")).toBeVisible()
  await expect(dialog.getByTestId("create-project-depth-readiness-badge")).toContainText("100%")

  await dialog.getByPlaceholder("我的长篇小说").fill("诡秘连载测试")
  await dialog.getByRole("textbox", { name: "小说目录" }).fill("C:/mock/proj-depth")
  await dialog.getByRole("button", { name: "创建", exact: true }).click()
  await page.waitForSelector('[data-view="wiki"]', { timeout: 10000 })
  await waitForUiSettled(page, 2)

  expect(errors, `console/page errors: ${errors.join(" | ")}`).toEqual([])
})

test("P1-1 默认作家导航 <= 2 步直达工作台与全部 6 大创作工作室", async ({ page }) => {
  const errors = collectErrors(page)

  await openMockProjectDefaultWriterMode(page)

  // Step 1: 展开「创作工作室（6）」折叠抽屉（不切高级模式）
  const drawerToggle = page.getByTestId("writer-studios-drawer-toggle")
  await expect(drawerToggle).toBeVisible({ timeout: 10000 })
  await drawerToggle.click()
  await expect(drawerToggle).toHaveAttribute("aria-expanded", "true")

  const expectedStudios = [
    "workbench",
    "sceneBeats",
    "foreshadowingMap",
    "storylineStudio",
    "storyChronicle",
    "stateLedger",
    "revisionImpact",
  ]
  for (const viewId of expectedStudios) {
    await expect(page.locator(`[data-view="${viewId}"][data-writer-studio="true"]`)).toBeVisible({
      timeout: 5000,
    })
  }

  // Step 2: 一次点击直达伏笔图谱工作室与场景节拍工作室
  await page.locator('[data-view="foreshadowingMap"][data-writer-studio="true"]').click()
  await expect(page.locator('[data-view="foreshadowingMap"][aria-current="page"]')).toBeVisible({ timeout: 10000 })
  await waitForUiSettled(page, 2)

  await page.locator('[data-view="sceneBeats"][data-writer-studio="true"]').click()
  await expect(page.locator('[data-view="sceneBeats"][aria-current="page"]')).toBeVisible({ timeout: 10000 })
  await waitForUiSettled(page, 2)

  expect(errors, `console/page errors: ${errors.join(" | ")}`).toEqual([])
})

test("P1-3 审查中心技法抽屉 L9 只读校准报告：加载离线样本与非法 JSON 报错", async ({ page }) => {
  const errors = collectErrors(page)

  await openMockProjectDefaultWriterMode(page)
  await page.locator('[data-view="reviewCenter"]').click()
  await expect(page.getByTestId("review-center-summary-craft")).toBeVisible({ timeout: 15000 })
  await page.getByTestId("review-center-summary-craft").click()

  const l9Tab = page.locator('[data-craft-tab="l9-calibration"]')
  await expect(l9Tab).toBeVisible({ timeout: 10000 })
  await l9Tab.click()

  await expect(page.getByTestId("l9-calibration-report-panel")).toBeVisible({ timeout: 10000 })
  await page.getByTestId("l9-load-demo-btn").click()
  await expect(page.getByTestId("l9-demo-banner")).toBeVisible()
  await expect(page.getByTestId("l9-verdict-badge")).toHaveText("PASS")
  await expect(page.getByTestId("l9-pairwise-ranking")).toBeVisible()

  // 输入非法 JSON，应呈现可读错误且不触发未捕获异常
  await page.getByTestId("l9-json-input").fill("{invalid-json")
  await expect(page.getByTestId("l9-report-summary")).toHaveCount(0)
  await expect(page.getByTestId("l9-calibration-report-panel").getByRole("alert")).toBeVisible()

  expect(errors, `console/page errors: ${errors.join(" | ")}`).toEqual([])
})

test("P2-3 写作编辑器 `/` Slash Command 菜单触发、Esc 关闭与局部模板插入", async ({ page }) => {
  const errors = collectErrors(page)

  await openMockProjectDefaultWriterMode(page)
  const chapterNode = page.locator('[title*="chapter-001.md"]').first()
  await expect(chapterNode).toBeVisible({ timeout: 30000 })
  await chapterNode.click()

  const textarea = page.locator("main textarea").first()
  await expect(textarea).toBeVisible({ timeout: 20000 })
  await textarea.click()
  await textarea.press("Control+End")
  await textarea.type("\n/")

  const slashMenu = page.getByTestId("slash-command-menu")
  await expect(slashMenu).toBeVisible({ timeout: 5000 })

  // Esc 关闭浮层菜单
  await textarea.press("Escape")
  await expect(slashMenu).toBeHidden({ timeout: 5000 })

  // 再次输入 `/foreshadow` 过滤并点击插入伏笔锚点
  await textarea.type("foreshadow")
  await expect(slashMenu).toBeVisible({ timeout: 5000 })
  await page.getByTestId("slash-command-item-foreshadow").click()
  await expect(slashMenu).toBeHidden({ timeout: 5000 })
  await expect(textarea).toHaveValue(/<!-- 伏笔： -->/)

  expect(errors, `console/page errors: ${errors.join(" | ")}`).toEqual([])
})
