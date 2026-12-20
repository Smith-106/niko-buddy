// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * UI 可用性走查 harness（多专家 UI 审计的实证臂）。
 *
 * 与 ui-walkthrough.spec.ts 的分工：
 * - ui-walkthrough 断言「导航可达 + 无 console error」；
 * - 本 spec 额外采集可用性度量（可点击密度 / 小目标 / 无障碍命名 / 视图正文长度 / 导航层级），
 *   并把逐视图截图落到 `test-results/ui-audit-walk/<label>/`。
 *
 * 环境变量 `UI_AUDIT_LABEL`（默认 "before"）决定截图目录后缀，例如：
 *   UI_AUDIT_LABEL=after npx playwright test e2e/ui-audit-walk.spec.ts
 */
import { test, expect, type Page } from "@playwright/test"
import { assertUsageGuideClearOfSettings, expandNavGroups } from "./nav"
import {
  collectSeriousAxeAcrossThemes,
  evaluateScopeA11yInBrowser,
  getModerateAxeSummary,
  resetModerateAxeSummary,
} from "./a11y-audit"
import { MOCK_INIT, collectErrors } from "./tauri-mock"
import { waitForUiSettled } from "./wait-helpers"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const LABEL = process.env.UI_AUDIT_LABEL ?? "before"
const SHOT_DIR = path.resolve(HERE, "..", "test-results", "ui-audit-walk", LABEL)

const SIDEBAR_VIEWS = [
  "workbench",
  "wiki",
  "director",
  "sources",
  "graph",
  "lint",
  "soul",
  "skillLibrary",
  "storySimulation",
  "bookAnalysis",
  "canonEditor",
  "backupExport",
  "diagnosticsCenter",
  "reviewCenter",
  "dataManager",
  "search",
  "trash",
  "settings",
] as const

interface ViewMetrics {
  view: string
  contentTextLength: number
  clickableCount: number
  smallTargetCount: number
  iconOnlyWithoutLabel: number
  smallTargetDetails: string[]
  unnamedDetails: string[]
  iconOnlyDetails: string[]
  orphanLabelDetails: string[]
  minFontSizePx: number
  maxNestingDepth: number
  headings: string[]
}

/** 内容区 = #root 内除左侧导航栏（[data-view] 的最近公共容器）外的可滚动主区。 */
async function measureView(page: import("@playwright/test").Page, view: string): Promise<ViewMetrics> {
  const a11y = await page.evaluate(evaluateScopeA11yInBrowser, "view-content" as const)
  const layout = await page.evaluate(() => {
    const root = document.querySelector("#root")
    const scope = root ?? document.body
    const fontSizes = Array.from(scope.querySelectorAll<HTMLElement>("*"))
      .map((el) => parseFloat(getComputedStyle(el).fontSize))
      .filter((n) => Number.isFinite(n) && n > 0)
    let maxDepth = 0
    const walk = (el: Element, depth: number) => {
      maxDepth = Math.max(maxDepth, depth)
      for (const child of Array.from(el.children)) walk(child, depth + 1)
    }
    const main = document.querySelector("main") ?? root
    if (main) walk(main, 1)
    const headings = Array.from(scope.querySelectorAll("h1, h2, h3"))
      .map((el) => (el.textContent ?? "").trim())
      .filter((t) => t.length > 0)
      .slice(0, 12)
    const contentText = (document.querySelector("main") ?? scope).textContent ?? ""
    return {
      contentTextLength: contentText.trim().length,
      minFontSizePx: fontSizes.length ? Math.min(...fontSizes) : 0,
      maxNestingDepth: maxDepth,
      headings,
    }
  })
  return {
    view,
    ...layout,
    clickableCount: a11y.controls,
    smallTargetCount: a11y.small.length,
    iconOnlyWithoutLabel: a11y.iconOnlyWithoutLabel.length,
    smallTargetDetails: a11y.small,
    unnamedDetails: a11y.unnamed,
    iconOnlyDetails: a11y.iconOnlyWithoutLabel,
    orphanLabelDetails: a11y.orphanLabels,
  }
}

interface DesktopLayoutMetric {
  id: string
  view: string
  screenshot: string | null
  viewport: string
  fontScale: number
  theme: "paper-ink" | "dark"
  mainWidth: number
  mainHeight: number
  contentWidth: number
  widthRatio: number
  contentHeight: number
  heightRatio: number
  docHorizontalOverflowPx: number
  mainHorizontalOverflowPx: number
  horizontalOverflowPx: number
  maxGridColumns: number
  mainRegionWidthRatio: number | null
}

const FLUID_WIDTH_VIEWS = new Set([
  "revisionImpact",
  "storyChronicle",
  "storylineStudio",
  "assetLibrary",
  "exportCenter",
  "backupExport",
  "reviewCenter",
  "bookshelf",
  "worldLibrary",
  "marketRadar",
])

const MULTI_COLUMN_VIEWS = new Set([
  "revisionImpact",
  "assetLibrary",
  "exportCenter",
  "backupExport",
  "worldLibrary",
])

const DESKTOP_130_VIEWS: ReadonlyArray<{
  view: string
  navView: string
  screenshot: string
}> = [
  { view: "storyChronicle", navView: "storyChronicle", screenshot: "desktop-1440-130-storyChronicle.png" },
  { view: "storylineStudio", navView: "storylineStudio", screenshot: "desktop-1440-130-storylineStudio.png" },
  { view: "assetLibrary", navView: "knowledgeLibrary", screenshot: "desktop-1440-130-assetLibrary.png" },
  { view: "exportCenter", navView: "exportCenter", screenshot: "desktop-1440-130-exportCenter.png" },
  { view: "backupExport", navView: "backupExport", screenshot: "desktop-1440-130-backupExport.png" },
  { view: "settings", navView: "settings", screenshot: "desktop-1440-130-settings.png" },
  { view: "reviewCenter", navView: "reviewCenter", screenshot: "desktop-1440-130-reviewCenter.png" },
  { view: "skillLibrary", navView: "skillLibrary", screenshot: "desktop-1440-130-skillLibrary.png" },
  { view: "bookshelf", navView: "bookshelf", screenshot: "desktop-1440-130-bookshelf.png" },
  { view: "worldLibrary", navView: "worldLibrary", screenshot: "desktop-1440-130-worldLibrary.png" },
  { view: "marketRadar", navView: "marketRadar", screenshot: "desktop-1440-130-marketRadar.png" },
]

async function waitForLayoutSettle(page: Page): Promise<void> {
  await waitForUiSettled(page, 2)
}

async function setDesktopTheme(page: Page, theme: "paper-ink" | "dark"): Promise<void> {
  await page.evaluate((targetTheme) => {
    window.dispatchEvent(new CustomEvent("qmai:sync-theme", { detail: targetTheme }))
  }, theme)
  await expect
    .poll(
      async () => page.evaluate((cls) => document.documentElement.classList.contains(cls), theme),
      { timeout: 5_000, message: `html should have theme class "${theme}"` },
    )
    .toBe(true)
  await waitForLayoutSettle(page)
}

async function setUiFontScaleViaTitleBar(page: Page, targetPercent: 100 | 130): Promise<void> {
  const targetCss = `${targetPercent}%`
  const incBtn = page.locator('button[aria-label="增大字号"]').first()
  const decBtn = page.locator('button[aria-label="减小字号"]').first()
  for (let step = 0; step < 14; step += 1) {
    const current = await page.evaluate(() => parseInt(document.documentElement.style.fontSize || "100", 10) || 100)
    if (current === targetPercent) break
    const btn = current < targetPercent ? incBtn : decBtn
    await expect(btn).toBeVisible({ timeout: 5_000 })
    await btn.click()
  }
  await expect
    .poll(
      async () => page.evaluate(() => document.documentElement.style.fontSize),
      { timeout: 5_000, message: `documentElement fontSize should be ${targetCss}` },
    )
    .toBe(targetCss)
  await waitForLayoutSettle(page)
}

async function openDesktopAuditView(page: Page, navView: string): Promise<void> {
  const btn = page.locator(`[data-view="${navView}"]`).first()
  await btn.scrollIntoViewIfNeeded()
  await expect(btn).toBeVisible({ timeout: 10_000 })
  await btn.click()
  await expect(page.locator(`[data-view="${navView}"].qm-selected`)).toBeVisible({ timeout: 10_000 })
  await expect
    .poll(
      async () =>
        page.evaluate(() => {
          const main = document.querySelector("main")
          const text = (main?.innerText ?? "").trim()
          const loadingCount = main?.querySelectorAll('[data-testid$="-loading"]').length ?? 0
          return text.length >= 20 && loadingCount === 0 && !/^加载中|^loading/i.test(text)
        }),
      { timeout: 10_000, message: `view "${navView}" should finish loading` },
    )
    .toBe(true)
  await waitForLayoutSettle(page)
}

async function measureDesktopLayout(
  page: Page,
  meta: {
    id: string
    view: string
    screenshot: string | null
    viewport: string
    fontScale: number
    theme: "paper-ink" | "dark"
  },
): Promise<DesktopLayoutMetric> {
  const geo = await page.evaluate(() => {
    const main = (document.querySelector("main") ?? document.querySelector("#root") ?? document.body) as HTMLElement
    const mainRect = main.getBoundingClientRect()
    const isVisibleEl = (el: Element): el is HTMLElement => {
      if (!(el instanceof HTMLElement) || el.classList.contains("sr-only")) return false
      const style = getComputedStyle(el)
      if (style.display === "none" || style.visibility === "hidden") return false
      const r = el.getBoundingClientRect()
      return r.width > 0 && r.height > 0
    }
    const visibleChildren = (el: HTMLElement): HTMLElement[] => Array.from(el.children).filter(isVisibleEl)

    let cur: HTMLElement = main
    for (let depth = 0; depth < 6; depth += 1) {
      const kids = visibleChildren(cur)
      if (kids.length === 1) {
        cur = kids[0]
        continue
      }
      const nonHeaders = kids.filter((k) => k.tagName !== "HEADER")
      if (kids.length === 2 && nonHeaders.length === 1) {
        const bodyStyle = getComputedStyle(nonHeaders[0])
        if (bodyStyle.overflowY === "auto" || bodyStyle.overflowY === "scroll") {
          cur = nonHeaders[0]
          continue
        }
      }
      break
    }

    const kids = visibleChildren(cur)
    const contentNodes =
      kids.length > 1 && kids.some((k) => k.tagName === "HEADER")
        ? kids.filter((k) => k.tagName !== "HEADER")
        : kids.length > 0
          ? kids
          : [cur]

    let minLeft = Number.POSITIVE_INFINITY
    let maxRight = Number.NEGATIVE_INFINITY
    let minTop = Number.POSITIVE_INFINITY
    let maxBottom = Number.NEGATIVE_INFINITY
    for (const node of contentNodes) {
      const r = node.getBoundingClientRect()
      minLeft = Math.min(minLeft, r.left)
      maxRight = Math.max(maxRight, r.right)
      minTop = Math.min(minTop, r.top)
      maxBottom = Math.max(maxBottom, r.bottom)
    }

    const mainWidth = Math.round(mainRect.width)
    const mainHeight = Math.round(mainRect.height)
    const contentWidth = Number.isFinite(minLeft) ? Math.round(maxRight - minLeft) : 0
    const contentHeight = Number.isFinite(minTop) ? Math.round(maxBottom - minTop) : 0
    const docHorizontalOverflowPx = Math.max(
      0,
      document.documentElement.scrollWidth - document.documentElement.clientWidth,
    )
    const mainHorizontalOverflowPx = Math.max(0, main.scrollWidth - main.clientWidth)

    let maxGridColumns = 0
    for (const el of Array.from(main.querySelectorAll("*"))) {
      if (!isVisibleEl(el)) continue
      const style = getComputedStyle(el)
      if (style.display !== "grid") continue
      const rect = el.getBoundingClientRect()
      if (rect.width < 300 || rect.height < 40) continue
      const cols = style.gridTemplateColumns
        .trim()
        .split(/\s+/)
        .filter((t) => parseFloat(t) > 0).length
      if (cols > maxGridColumns) maxGridColumns = cols
    }

    const regionEl = main.querySelector('[role="region"]')
    const mainRegionWidthRatio =
      regionEl && isVisibleEl(regionEl)
        ? Number((regionEl.getBoundingClientRect().width / Math.max(1, mainWidth)).toFixed(3))
        : null

    return {
      mainWidth,
      mainHeight,
      contentWidth,
      widthRatio: Number((contentWidth / Math.max(1, mainWidth)).toFixed(3)),
      contentHeight,
      heightRatio: Number((contentHeight / Math.max(1, mainHeight)).toFixed(3)),
      docHorizontalOverflowPx,
      mainHorizontalOverflowPx,
      horizontalOverflowPx: Math.max(docHorizontalOverflowPx, mainHorizontalOverflowPx),
      maxGridColumns,
      mainRegionWidthRatio,
    }
  })
  return { ...meta, ...geo }
}

async function captureDesktopAuditSample(
  page: Page,
  meta: {
    id: string
    view: string
    screenshot: string | null
    viewport: string
    fontScale: number
    theme: "paper-ink" | "dark"
  },
): Promise<DesktopLayoutMetric> {
  const metric = await measureDesktopLayout(page, meta)
  if (meta.screenshot) {
    await page.screenshot({ path: path.join(SHOT_DIR, meta.screenshot), fullPage: false })
  }
  return metric
}

test.describe("UI 审计走查", () => {
  test("写作闭环：未选章空态 + 选中章工具条度量 + 截图", async ({ page }) => {
    test.setTimeout(120_000)
    fs.mkdirSync(SHOT_DIR, { recursive: true })
    await page.addInitScript(MOCK_INIT)
    const errors = collectErrors(page)
    await page.goto("/")
    await page.waitForSelector("#root", { state: "attached" })
    await page.getByRole("button", { name: "小说目录" }).click()
    await page.waitForSelector('[data-view="wiki"]', { timeout: 15_000 })
    await waitForLayoutSettle(page)
    await assertUsageGuideClearOfSettings(page)

    // ① 未选章：编辑部空态
    await page.screenshot({ path: path.join(SHOT_DIR, "writing-empty-state.png") })
    const emptyState = await page.evaluate(() => {
      const main = document.querySelector("main") ?? document.querySelector("#root")!
      const buttons = Array.from(main.querySelectorAll<HTMLElement>("button")).filter(
        (el) => el.getBoundingClientRect().width > 0 && el.offsetParent !== null,
      )
      return { text: (main.textContent ?? "").trim().slice(0, 200), actionableInMain: buttons.length }
    })
    console.log(`[UI-EMPTY] text=${JSON.stringify(emptyState.text)} actionableInMain=${emptyState.actionableInMain}`)

    // ② 选中章：章节编辑器工具条
    const chapterNode = page.locator('[title*="chapter-001.md"]').first()
    await expect(chapterNode).toBeVisible({ timeout: 30_000 })
    await chapterNode.click()
    await expect(page.getByText("夜色沉静", { exact: false }).first()).toBeVisible({ timeout: 30_000 })
    await waitForLayoutSettle(page)
    await page.screenshot({ path: path.join(SHOT_DIR, "writing-with-chapter.png") })
    const toolbar = await page.evaluate(() => {
      const header = document.querySelector("[data-testid='chapter-editor-header']") ??
        Array.from(document.querySelectorAll("div")).find((d) => d.querySelector("input[title]") || d.querySelector("textarea")) ??
        document.querySelector("main")
      const scope = header as HTMLElement | null
      const buttons = scope
        ? Array.from(scope.querySelectorAll<HTMLElement>("button")).filter(
            (el) => el.getBoundingClientRect().width > 0 && el.offsetParent !== null,
          )
        : []
      return {
        toolbarButtonCount: buttons.length,
        toolbarLabels: buttons.map((b) => (b.textContent ?? b.getAttribute("title") ?? "").trim().slice(0, 12)).filter(Boolean),
        tooltipOnly: buttons.filter((b) => !(b.textContent ?? "").trim()).length,
      }
    })
    console.log(
      `[UI-TOOLBAR] count=${toolbar.toolbarButtonCount} tooltipOnly=${toolbar.tooltipOnly} labels=${JSON.stringify(toolbar.toolbarLabels)}`,
    )
    expect(errors, `console/page errors: ${errors.join(" | ")}`).toEqual([])
  })

  test("18 视图逐屏度量 + 截图", async ({ page }, testInfo) => {
    test.setTimeout(360_000)
    resetModerateAxeSummary()
    fs.mkdirSync(SHOT_DIR, { recursive: true })
    await page.addInitScript(MOCK_INIT)
    const errors = collectErrors(page)
    await page.goto("/")
    await page.waitForSelector("#root", { state: "attached" })
    // 首上手屏：先做 5 主题 axe 审计与截图，再进入主工作区（D8.3）
    const welcomeAxeFailures = await collectSeriousAxeAcrossThemes(page, "view:00-welcome")
    await page.screenshot({ path: path.join(SHOT_DIR, "00-welcome.png"), fullPage: false })
    await page.getByRole("button", { name: "小说目录" }).click()
    await page.waitForSelector('[data-view="wiki"]', { timeout: 15_000 })
    await expandNavGroups(page)
    await assertUsageGuideClearOfSettings(page)

    const metrics: ViewMetrics[] = []
    const axeFailures: string[] = [...welcomeAxeFailures]
    for (const view of SIDEBAR_VIEWS) {
      const btn = page.locator(`[data-view="${view}"]`)
      await expect(btn).toBeVisible()
      await btn.click()
      await expect(page.locator(`[data-view="${view}"].qm-selected`)).toBeVisible()
      await expect
        .poll(
          async () =>
            page.evaluate(() => {
              const main = document.querySelector("main") ?? document.querySelector("#root")
              const text = (main?.innerText ?? "").trim()
              const loadingCount = main?.querySelectorAll('[data-testid$="-loading"]').length ?? 0
              return text.length >= 40 && loadingCount === 0 && !/^加载中|^loading/i.test(text)
            }),
          { timeout: 10_000, message: `view "${view}" should finish rendering content` },
        )
        .toBe(true)
      await waitForLayoutSettle(page)
      metrics.push(await measureView(page, view))
      await page.screenshot({ path: path.join(SHOT_DIR, `${view}.png`), fullPage: false })
      axeFailures.push(...(await collectSeriousAxeAcrossThemes(page, `view:${view}`)))
    }

    const outFile = path.join(SHOT_DIR, "metrics.json")
    fs.writeFileSync(outFile, JSON.stringify(metrics, null, 2), "utf8")
    const moderateSummary = getModerateAxeSummary()
    console.log(
      `[axe moderate summary] ui-audit-walk: rules=${moderateSummary.totalRules} nodes=${moderateSummary.totalNodes} byRule=${JSON.stringify(moderateSummary.byRule)}`,
    )
    await testInfo.attach("moderate-axe-summary", {
      body: JSON.stringify(moderateSummary, null, 2),
      contentType: "application/json",
    })
    // 度量摘要（写入 stdout，便于审计报告引用）
    for (const m of metrics) {
      console.log(
        `[UI-METRIC] ${m.view} contentLen=${m.contentTextLength} clickable=${m.clickableCount} ` +
          `smallTargets=${m.smallTargetCount} iconNoLabel=${m.iconOnlyWithoutLabel} minFontPx=${m.minFontSizePx} ` +
          `depth=${m.maxNestingDepth} headings=${JSON.stringify(m.headings.slice(0, 4))}`,
      )
    }
    expect(errors, `console/page errors: ${errors.join(" | ")}`).toEqual([])
    // 每个视图都必须渲染出可见内容（空屏 = 可用性缺陷）
    const empty = metrics.filter((m) => m.contentTextLength < 40)
    expect(empty.map((m) => m.view), "空视图（无可见正文）").toEqual([])
    const smallOffenders = metrics.flatMap((m) => m.smallTargetDetails.map((d) => `${m.view}:${d}`))
    const unnamedOffenders = metrics.flatMap((m) => m.unnamedDetails.map((d) => `${m.view}:${d}`))
    const iconOffenders = metrics.flatMap((m) => m.iconOnlyDetails.map((d) => `${m.view}:${d}`))
    const orphanOffenders = metrics.flatMap((m) => m.orphanLabelDetails.map((d) => `${m.view}:${d}`))
    expect(smallOffenders, "small touch targets (<24x24)").toEqual([])
    expect(unnamedOffenders, "unnamed interactive controls").toEqual([])
    expect(iconOffenders, "icon-only controls without accessible name").toEqual([])
    expect(orphanOffenders, "orphan <label> elements").toEqual([])
    expect(axeFailures, `[axe WCAG 2.1 AA] 18 views:\n${axeFailures.join("\n")}`).toEqual([])
  })

  test("桌面宽屏与 130% 字号缩放布局利用率与溢出校验 + 截图", async ({ page }) => {
    test.setTimeout(180_000)
    fs.mkdirSync(SHOT_DIR, { recursive: true })
    await page.addInitScript(MOCK_INIT)
    const errors = collectErrors(page)
    const desktopMetrics: DesktopLayoutMetric[] = []

    // 1. 1920x1080 欢迎屏（100% 字号，Paper Ink 主题）
    await page.setViewportSize({ width: 1920, height: 1080 })
    await page.goto("/")
    await page.waitForSelector("#root", { state: "attached" })
    await expect(page.getByRole("button", { name: "小说目录" })).toBeVisible({ timeout: 15_000 })
    await setDesktopTheme(page, "paper-ink")
    desktopMetrics.push(
      await captureDesktopAuditSample(page, {
        id: "welcome-1920-100-paper",
        view: "welcome",
        screenshot: "desktop-1920-welcome.png",
        viewport: "1920x1080",
        fontScale: 1,
        theme: "paper-ink",
      }),
    )

    // 进入主工作区并展开全部导航分组
    await page.getByRole("button", { name: "小说目录" }).click()
    await page.waitForSelector('[data-view="wiki"]', { timeout: 15_000 })
    await expandNavGroups(page)
    await assertUsageGuideClearOfSettings(page)

    // 2. 1920x1080 @ 100%（Paper Ink）：revisionImpact
    await setUiFontScaleViaTitleBar(page, 100)
    await openDesktopAuditView(page, "revisionImpact")
    desktopMetrics.push(
      await captureDesktopAuditSample(page, {
        id: "revisionImpact-1920-100-paper",
        view: "revisionImpact",
        screenshot: "desktop-1920-100-revisionImpact-paper.png",
        viewport: "1920x1080",
        fontScale: 1,
        theme: "paper-ink",
      }),
    )

    // 3. 1440x900 @ 100%（Paper Ink 基线测量）：revisionImpact
    await page.setViewportSize({ width: 1440, height: 900 })
    await waitForLayoutSettle(page, 250)
    desktopMetrics.push(
      await captureDesktopAuditSample(page, {
        id: "revisionImpact-1440-100-paper",
        view: "revisionImpact",
        screenshot: null,
        viewport: "1440x900",
        fontScale: 1,
        theme: "paper-ink",
      }),
    )

    // 4. 1440x900 @ 130% 字号缩放：revisionImpact（Paper Ink + Dark）
    await setUiFontScaleViaTitleBar(page, 130)
    desktopMetrics.push(
      await captureDesktopAuditSample(page, {
        id: "revisionImpact-1440-130-paper",
        view: "revisionImpact",
        screenshot: "desktop-1440-130-revisionImpact-paper.png",
        viewport: "1440x900",
        fontScale: 1.3,
        theme: "paper-ink",
      }),
    )
    await setDesktopTheme(page, "dark")
    desktopMetrics.push(
      await captureDesktopAuditSample(page, {
        id: "revisionImpact-1440-130-dark",
        view: "revisionImpact",
        screenshot: "desktop-1440-130-revisionImpact-dark.png",
        viewport: "1440x900",
        fontScale: 1.3,
        theme: "dark",
      }),
    )
    await setDesktopTheme(page, "paper-ink")

    // 5. 1440x900 @ 130% 字号缩放：其余 11 个核心桌面视图（Paper Ink）
    for (const target of DESKTOP_130_VIEWS) {
      await openDesktopAuditView(page, target.navView)
      desktopMetrics.push(
        await captureDesktopAuditSample(page, {
          id: `${target.view}-1440-130-paper`,
          view: target.view,
          screenshot: target.screenshot,
          viewport: "1440x900",
          fontScale: 1.3,
          theme: "paper-ink",
        }),
      )
    }

    const outFile = path.join(SHOT_DIR, "desktop-layout-metrics.json")
    fs.writeFileSync(outFile, JSON.stringify(desktopMetrics, null, 2), "utf8")
    for (const m of desktopMetrics) {
      console.log(
        `[DESKTOP-LAYOUT] ${m.id} (${m.viewport} ${Math.round(m.fontScale * 100)}% ${m.theme}) ` +
          `main=${m.mainWidth}x${m.mainHeight} content=${m.contentWidth}x${m.contentHeight} ` +
          `wRatio=${m.widthRatio} hRatio=${m.heightRatio} overflow=${m.horizontalOverflowPx}px ` +
          `maxGridCols=${m.maxGridColumns} regionRatio=${m.mainRegionWidthRatio ?? "n/a"}`,
      )
    }

    expect(errors, `console/page errors: ${errors.join(" | ")}`).toEqual([])
    const overflowFailures = desktopMetrics
      .filter((m) => m.docHorizontalOverflowPx > 2 || m.mainHorizontalOverflowPx > 2)
      .map((m) => `${m.id}: doc=${m.docHorizontalOverflowPx}px main=${m.mainHorizontalOverflowPx}px`)
    expect(overflowFailures, "horizontal overflow > 2px").toEqual([])

    const narrowFailures = desktopMetrics
      .filter((m) => FLUID_WIDTH_VIEWS.has(m.view) && m.widthRatio < 0.85)
      .map((m) => `${m.id}: widthRatio=${m.widthRatio} (${m.contentWidth}/${m.mainWidth})`)
    expect(narrowFailures, "fluid views widthRatio < 0.85").toEqual([])

    const multiColumnFailures = desktopMetrics
      .filter((m) => MULTI_COLUMN_VIEWS.has(m.view) && m.maxGridColumns < 2)
      .map((m) => `${m.id}: maxGridColumns=${m.maxGridColumns}`)
    expect(multiColumnFailures, "multi-column views maxGridColumns < 2").toEqual([])

    const worldLibraryMetric = desktopMetrics.find((m) => m.id === "worldLibrary-1440-130-paper")
    expect(worldLibraryMetric, "worldLibrary-1440-130-paper sample should exist").toBeDefined()
    const worldLibraryRegionRatio = worldLibraryMetric?.mainRegionWidthRatio ?? null
    expect(
      worldLibraryRegionRatio !== null && worldLibraryRegionRatio >= 0.48,
      `worldLibrary-1440-130-paper mainRegionWidthRatio=${worldLibraryRegionRatio ?? "null"} should be >= 0.48`,
    ).toBe(true)
  })

  test("D8.1 & D8.3：forced-colors 焦点环可见性 + WelcomeWizard 引导全流程与重置", async ({ page }) => {
    test.setTimeout(90_000)
    await page.addInitScript(MOCK_INIT)
    const errors = collectErrors(page)

    await page.goto("/")
    await page.waitForSelector("#root", { state: "attached" })
    await expect(page.getByRole("button", { name: "小说目录" })).toBeVisible({ timeout: 15_000 })

    // 1. D8.3: emulate Windows High Contrast (forced-colors: active) and verify focus-visible outline
    //    beats Tailwind @layer utilities (.outline-none / focus-visible:outline-none) on real <Button>
    await page.emulateMedia({ forcedColors: "active" })
    const openBtn = page.getByRole("button", { name: "小说目录" })
    await openBtn.focus()
    // Trigger keyboard focus-visible via Tab traversal
    await page.keyboard.press("Tab")
    const forcedFocusCheck = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null
      if (!el) return { tag: null, outlineStyle: "none", outlineWidth: "0px" }
      const cs = getComputedStyle(el)
      return {
        tag: el.tagName,
        outlineStyle: cs.outlineStyle,
        outlineWidth: cs.outlineWidth,
        matchesFocusVisible: el.matches(":focus-visible"),
      }
    })
    expect(forcedFocusCheck.matchesFocusVisible, `activeElement=${forcedFocusCheck.tag}`).toBe(true)
    expect(forcedFocusCheck.outlineStyle, `forced-colors outlineStyle=${forcedFocusCheck.outlineStyle}`).not.toBe("none")
    expect(parseFloat(forcedFocusCheck.outlineWidth)).toBeGreaterThanOrEqual(2)
    await page.emulateMedia({ forcedColors: "none" })

    // 2. D8.1: Exercise WelcomeWizard mode switch + skip vs complete + funnel persistence + reset end-to-end
    const expandBtn = page.getByTestId("welcome-wizard-expand")
    if (await expandBtn.isVisible().catch(() => false)) {
      await expandBtn.click()
    }
    await expect(page.getByTestId("welcome-wizard")).toBeVisible()
    await expect(page.getByTestId("welcome-wizard-panel-step-1")).toBeVisible()
    // D8.1 & D8.3: verify expanded WelcomeWizard touch targets (>=24px), accessible names, and ARIA groups
    const wizardA11y = await page.evaluate(evaluateScopeA11yInBrowser, "view-content" as const)
    expect(wizardA11y.small, "WelcomeWizard small touch targets (<24x24)").toEqual([])
    expect(wizardA11y.unnamed, "WelcomeWizard unnamed interactive controls").toEqual([])
    expect(wizardA11y.iconOnlyWithoutLabel, "WelcomeWizard icon-only controls without label").toEqual([])
    // Verify novel <-> wiki dual mode switch
    await page.getByTestId("welcome-wizard-mode-wiki").click()
    await expect(page.getByTestId("welcome-wizard-mode-wiki")).toHaveAttribute("aria-pressed", "true")
    await page.getByTestId("welcome-wizard-mode-novel").click()
    await expect(page.getByTestId("welcome-wizard-mode-novel")).toHaveAttribute("aria-pressed", "true")
    // Skip on Step 1 -> records skippedCount=1, completedCount undefined
    await page.getByTestId("welcome-wizard-skip").click()
    await expect(page.getByTestId("welcome-wizard")).toBeHidden()
    const afterSkip = await page.evaluate(() =>
      JSON.parse(localStorage.getItem("niko-buddy-welcome-wizard-funnel") ?? "null"),
    )
    expect(afterSkip?.skippedCount).toBe(1)
    expect(afterSkip?.completedAt).toBeUndefined()
    // Re-expand, walk Step 1 -> 2 -> 3, and finish -> records completedCount=1
    await page.getByTestId("welcome-wizard-expand").click()
    await expect(page.getByTestId("welcome-wizard")).toBeVisible()
    await page.getByTestId("welcome-wizard-next").click()
    await expect(page.getByTestId("welcome-wizard-panel-step-2")).toBeVisible()
    await page.getByTestId("welcome-wizard-next").click()
    await expect(page.getByTestId("welcome-wizard-panel-step-3")).toBeVisible()
    await page.getByTestId("welcome-wizard-finish").click()
    await expect(page.getByTestId("welcome-wizard")).toBeHidden()
    const afterComplete = await page.evaluate(() =>
      JSON.parse(localStorage.getItem("niko-buddy-welcome-wizard-funnel") ?? "null"),
    )
    expect(afterComplete?.completedCount).toBe(1)
    expect(afterComplete?.skippedCount).toBe(1)
    expect(afterComplete?.visitedSteps).toEqual([0, 1, 2])
    await page.getByTestId("welcome-wizard-expand").click()
    await expect(page.getByTestId("welcome-wizard")).toBeVisible()
    await page.getByTestId("welcome-wizard-reset").click()
    await expect(page.getByTestId("welcome-wizard-panel-step-1")).toBeVisible()

    expect(errors, `console/page errors: ${errors.join(" | ")}`).toEqual([])
  })
})
