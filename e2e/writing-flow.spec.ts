// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { test, expect, type Page } from "@playwright/test"
import { expandNavGroups, openSidebarView } from "./nav"
import { MOCK_INIT, collectErrors } from "./tauri-mock"
import { waitForUiSettled } from "./wait-helpers"

// 写作全流程与作者黄金闭环 E2E 检验
// 覆盖：① 欢迎页新建/打开项目；② 章节编写与自动保存落盘；③ 草稿与三门控复核状态呈现；
//       ④ AI 写作对话与深度模式切换；⑤ 备份导出与导出中心成书导出动作触发；⑥ 全程零控制台错误与未捕获异常。

async function openMockProject(page: Page) {
  await page.getByRole("button", { name: "小说目录" }).click()
  // 打开已有项目落 wiki（hydrate fromCreate=false 默认）；30s 配额给 CI runner 慢启动留余量
  await page.waitForSelector('[data-view="wiki"]', { timeout: 30_000 })
  await expandNavGroups(page)
}

/** 展开 AI 会话：点击章节 → 预览面板章节头工具栏 → AI会话 按钮 */
async function expandChat(page: Page) {
  await openMockProject(page)
  const chapterNode = page.locator('[title*="chapter-001.md"]').first()
  await expect(chapterNode).toBeVisible({ timeout: 30_000 })
  await chapterNode.click()
  await expect(page.getByText("夜色沉静", { exact: false }).first()).toBeVisible({ timeout: 30_000 })
  const chatBtn = page.getByRole("button", { name: "AI会话" })
  const moreBtn = page.getByRole("button", { name: "更多功能" })
  await expect(chatBtn.or(moreBtn)).toBeVisible({ timeout: 30_000 })
  if (await chatBtn.isVisible()) {
    await chatBtn.click()
  } else {
    await moreBtn.click()
    await page.getByRole("group", { name: "更多功能" }).getByRole("button", { name: "打开会话栏" }).click()
  }
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(MOCK_INIT)
  await page.goto("/")
  await page.waitForSelector("#root", { state: "attached" })
})

test("作者黄金闭环：项目打开 → 章节编写自动保存 → 草稿/三门控复核态 → 导出中心成书导出", async ({ page }) => {
  test.setTimeout(90_000)
  const errors = collectErrors(page)

  // 1. 欢迎页打开项目 → 打开第一章正文
  await openMockProject(page)
  const chapterNode = page.locator('[title*="chapter-001.md"]').first()
  await expect(chapterNode).toBeVisible({ timeout: 30_000 })
  await chapterNode.click()
  await expect(page.getByText("夜色沉静", { exact: false }).first()).toBeVisible({ timeout: 30_000 })

  // 2. 在章节写作器中编写新段落并验证自动保存落盘（write_file / write_file_atomic）
  const editorTextarea = page.locator("main textarea").first()
  await expect(editorTextarea).toBeVisible({ timeout: 15_000 })
  const originalText = await editorTextarea.inputValue()
  const appendedLine = "黄金闭环新增段落：窗外落雪无声，桌上油灯微晃。"
  await editorTextarea.fill(`${originalText}\n\n${appendedLine}`)
  await expect
    .poll(
      async () =>
        page.evaluate(() => {
          const writes = (window as unknown as { __MOCK_WRITES__?: Array<{ path: string }> }).__MOCK_WRITES__ ?? []
          const files = (window as unknown as { __MOCK_FILES__?: Record<string, string> }).__MOCK_FILES__ ?? {}
          const wroteChapter = writes.some((w) => w.path.includes("chapter-001.md"))
          const savedContent = Object.entries(files).find(([k]) => k.includes("chapter-001.md"))?.[1] ?? ""
          return wroteChapter && savedContent.includes("黄金闭环新增段落")
        }),
      { timeout: 10_000, message: "chapter edit should autosave to chapter-001.md via mock FS" },
    )
    .toBe(true)

  // 3. 验证章节页草稿入口与三门控状态呈现（一致性 P0 / 抗 AI P1 / 质量 P2），并巡检审查中心与主控草稿页签
  const mainArea = page.locator("main")
  await expect(mainArea.getByText(/一致性\(P0\)/).first()).toBeVisible({ timeout: 10_000 })
  await expect(mainArea.getByText(/抗AI\(P1\)/).first()).toBeVisible({ timeout: 10_000 })
  await expect(mainArea.getByText(/质量\(P2\)/).first()).toBeVisible({ timeout: 10_000 })
  await expect(mainArea.getByRole("button", { name: /本章草稿|生成本章草稿/ }).first()).toBeVisible({ timeout: 10_000 })

  await openSidebarView(page, "reviewCenter")
  await expect
    .poll(
      async () =>
        page.evaluate(() => ((document.querySelector("main") ?? document.querySelector("#root"))?.innerText ?? "").trim().length),
      { timeout: 10_000, message: "reviewCenter should render review & gate status" },
    )
    .toBeGreaterThanOrEqual(20)
  await waitForUiSettled(page)

  await openSidebarView(page, "mainControl")
  const draftsTab = page.getByTestId("main-control-tab-drafts")
  if (await draftsTab.isVisible().catch(() => false)) {
    await draftsTab.click()
    await expect(draftsTab).toHaveAttribute("aria-selected", "true")
    await waitForUiSettled(page)
  }

  // 4. 切换至导出中心 → 校验章节数 → 触发 DOCX 成书导出并验证成功反馈记录
  await openSidebarView(page, "exportCenter")
  await expect(page.getByTestId("export-center-view")).toBeVisible({ timeout: 15_000 })
  await expect(page.getByTestId("export-center-count")).toHaveText("1", { timeout: 15_000 })
  const docxBtn = page.getByTestId("export-docx-button")
  await expect(docxBtn).toBeEnabled({ timeout: 10_000 })
  await docxBtn.click()

  // mock file_exists 对非 .json 文件默认返回 true，若出现覆盖确认条则确认执行
  const confirmOverwriteBtn = page.getByTestId("export-overwrite-confirm-button")
  if (await confirmOverwriteBtn.isVisible({ timeout: 2_000 }).catch(() => false)) {
    await confirmOverwriteBtn.click()
  }

  await expect(page.getByTestId("export-record-success").first()).toBeVisible({ timeout: 15_000 })
  await waitForUiSettled(page)

  expect(errors, `console/page errors: ${errors.join(" | ")}`).toEqual([])
})

test("备份导出：backupExport 视图 → 导出备份包 → 成功反馈", async ({ page }) => {
  const errors = collectErrors(page)

  await openMockProject(page)
  await openSidebarView(page, "backupExport")

  // 导出备份包按钮（mock fs_pick_save + export_backup）
  const exportBtn = page.getByRole("button", { name: /导出备份包/ })
  await expect(exportBtn).toBeVisible({ timeout: 10_000 })
  await exportBtn.click()
  await expect(page.getByText("导出成功").first()).toBeVisible({ timeout: 15_000 })

  expect(errors, `console/page errors: ${errors.join(" | ")}`).toEqual([])
})

test("新建小说项目：对话框填写 → 创建 → 进入主界面", async ({ page }) => {
  const errors = collectErrors(page)

  await page.getByRole("button", { name: "新建小说", exact: true }).click()
  const dialog = page.getByRole("dialog")
  await expect(dialog).toBeVisible({ timeout: 5_000 })
  await dialog.getByPlaceholder("我的长篇小说").fill("测试小说")
  await dialog.getByRole("textbox", { name: "小说目录" }).fill("C:/mock/proj")
  await dialog.getByRole("button", { name: "创建", exact: true }).click()
  await page.waitForSelector('[data-view="wiki"]', { timeout: 10_000 })

  expect(errors, `console/page errors: ${errors.join(" | ")}`).toEqual([])
})

test("写作对话：打开章节 → 展开 AI 会话 → 发送指令 → 回复渲染", async ({ page }) => {
  const errors = collectErrors(page)

  await expandChat(page)

  const input = page.getByPlaceholder(/输入写作需求|输入消息/)
  await expect(input).toBeVisible({ timeout: 30_000 })
  await input.fill("写第一章")
  await input.press("Enter")

  await expect(page.getByText("第一章 初见").first()).toBeVisible({ timeout: 20_000 })
  await waitForUiSettled(page, 3)

  expect(errors, `console/page errors: ${errors.join(" | ")}`).toEqual([])
})

test("深度模式开关：开启/关闭切换", async ({ page }) => {
  const errors = collectErrors(page)

  await expandChat(page)

  const enableDeep = page.getByRole("button", { name: /^(开启深度模式|Enable Deep mode)$/ })
  const disableDeep = page.getByRole("button", { name: /^(关闭深度模式|Disable Deep mode)$/ })
  await expect(enableDeep.or(disableDeep).first()).toBeVisible({ timeout: 30_000 })
  await enableDeep.first().click()
  await expect(disableDeep.first()).toBeVisible({ timeout: 10_000 })
  await disableDeep.first().click()
  await expect(enableDeep.first()).toBeVisible({ timeout: 10_000 })

  expect(errors, `console/page errors: ${errors.join(" | ")}`).toEqual([])
})
