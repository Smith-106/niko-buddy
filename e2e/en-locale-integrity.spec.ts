import { readFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test, type Page } from "@playwright/test"
import { expandNavGroups } from "./nav"
import { MOCK_INIT } from "./tauri-mock"

/**
 * English locale integrity smoke test.
 *
 * Complements `e2e/ui-text-integrity.spec.ts` (zh-CN) by verifying:
 * 1. Persisted `language: "en"` initializes `document.documentElement.lang = "en"` and English UI copy.
 * 2. All reachable sidebar views under English locale contain zero raw i18n keys or unreplaced `{{placeholder}}` tokens.
 * 3. Confirmed fully-localized English chrome & anchored views contain zero leaked CJK characters (`[\u4e00-\u9fff]`).
 * 4. Interactive language switching (`zh` -> `en`) in Settings persists to store and updates live UI + `<html lang>`.
 */

const EN_LOCALE_INIT = `
(() => {
  const store = window.__MOCK_STORE__ || (window.__MOCK_STORE__ = {});
  store.language = "en";
})();
`

const CJK_RE = /[\u4e00-\u9fff]/
const CJK_SNIPPET_RE = /[^\n]{0,20}[\u4e00-\u9fff]+[^\n]{0,20}/g

/**
 * Dynamic user-content fixture strings seeded by `e2e/tauri-mock.ts` (project name and sample chapter text).
 * Only these exact mock user-content values are stripped before checking CJK chrome leaks.
 */
const MOCK_USER_CONTENT_ALLOWLIST = [
  "测试项目",
  "第一章 初见",
  "夜色沉静，少年推开旧宅的门，尘埃在月光里浮起。这是一段用于 UI 实操检验的正文。",
] as const

/** Native-script language switcher selector (`button[lang^="zh"]` renders "简体中文" by design). */
const NATIVE_SCRIPT_EXCLUDE_SELECTOR = '[lang^="zh"]'

function flatten(node: unknown, prefix = ""): string[] {
  if (typeof node !== "object" || node === null) return prefix ? [prefix] : []
  return Object.entries(node as Record<string, unknown>).flatMap(([key, value]) =>
    flatten(value, prefix ? `${prefix}.${key}` : key),
  )
}

function loadI18nKeys(): string[] {
  const root = process.cwd()
  const keys = ["zh.json", "en.json"].flatMap((name) =>
    flatten(JSON.parse(readFileSync(join(root, "src", "i18n", name), "utf8"))),
  )
  return [...new Set(keys.filter((key) => key.includes(".")))].sort(
    (a, b) => b.length - a.length,
  )
}

const KEY_SOURCE = `(?<![\\w.:-])(?:${loadI18nKeys()
  .map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  .join("|")})(?![\\w.-])`

const CORE_VIEWS = [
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

type CoreView = (typeof CORE_VIEWS)[number]

/**
 * Views confirmed to render zero CJK UI chrome leaks inside `<main>` under `language: "en"`
 * after Suspense hydration (11 of 18 sidebar views, plus welcome screen, `<nav>` rail, and `settings/interface`).
 *
 * Remaining 7 views still checked above for raw i18n keys / unreplaced placeholders, with known
 * pending CJK debt tracked for follow-up i18n waves:
 * - `director`: status chip `"未评估"`
 * - `skillLibrary`: unlocalized tab/empty-state labels (`"技能库"`, `"写作技能"`, ...)
 * - `storySimulation`: mode preset constants (`"事件驱动"`, `"自由涌现"`, ...)
 * - `bookAnalysis`: header copy (`"拆文库"`, `"导入小说"`)
 * - `diagnosticsCenter`: health dashboard headings (`"诊断中心"`, `"重新检测"`, ...)
 * - `reviewCenter`: default dashboard health checks (`"Canon 双写"`, `"章节备份"`, ...)
 * - `settings`: default LLM provider catalog display names (`"智谱 GLM (Zhipu)"`, `"Kimi (Moonshot, 中国)"`, ...)
 */
const STRICT_EN_ZERO_CJK_VIEWS: ReadonlySet<CoreView> = new Set<CoreView>([
  "workbench",
  "wiki",
  "sources",
  "graph",
  "lint",
  "soul",
  "canonEditor",
  "backupExport",
  "dataManager",
  "search",
  "trash",
])

interface TextLeaks {
  placeholders: string[]
  rawKeys: string[]
  ariaKeys: string[]
}

function findCjkLeaks(rawText: string): string[] {
  let sanitized = rawText
  for (const allowed of MOCK_USER_CONTENT_ALLOWLIST) {
    sanitized = sanitized.split(allowed).join(" ")
  }
  if (!CJK_RE.test(sanitized)) return []
  return (sanitized.match(CJK_SNIPPET_RE) ?? []).map((s) => s.trim()).slice(0, 10)
}

async function scanVisibleText(page: Page): Promise<TextLeaks> {
  return page.evaluate(
    ({ keySource }) => {
      const re = new RegExp(keySource, "g")
      const findLeaks = (text: string): string[] => {
        const hits: string[] = [...(text.match(re) ?? [])]
        if (/\{\{|\}\}/.test(text)) hits.push(`[placeholder] ${text.slice(0, 120)}`)
        return hits
      }
      const body = document.body.innerText ?? ""
      const ariaKeys: string[] = []
      for (const node of Array.from(document.querySelectorAll("[aria-label]"))) {
        ariaKeys.push(...findLeaks(node.getAttribute("aria-label") ?? ""))
      }
      const placeholderMatches = body.match(/[^\n]{0,40}(?:\{\{|\}\})[^\n]{0,40}/g) ?? []
      return {
        placeholders: placeholderMatches.slice(0, 5),
        rawKeys: findLeaks(body).filter((hit) => !hit.startsWith("[placeholder]")),
        ariaKeys,
      }
    },
    { keySource: KEY_SOURCE },
  )
}

async function scanCjkChromeLeaks(page: Page, rootSelector = "body"): Promise<{ leaks: string[]; charCount: number }> {
  const collected = await page.evaluate(
    ({ selector, excludeSelector }) => {
      const root = document.querySelector(selector)
      if (!root) return null
      const chunks: string[] = []
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          const parent = node.parentElement
          if (!parent) return NodeFilter.FILTER_REJECT
          if (parent.closest(`script, style, noscript, ${excludeSelector}`)) {
            return NodeFilter.FILTER_REJECT
          }
          const style = getComputedStyle(parent)
          if (style.display === "none" || style.visibility === "hidden") {
            return NodeFilter.FILTER_REJECT
          }
          return NodeFilter.FILTER_ACCEPT
        },
      })
      while (walker.nextNode()) {
        const value = walker.currentNode.nodeValue?.trim()
        if (value) chunks.push(value)
      }
      for (const el of Array.from(root.querySelectorAll("[aria-label], [title]"))) {
        if (el.closest(excludeSelector)) continue
        const aria = el.getAttribute("aria-label")?.trim()
        const title = el.getAttribute("title")?.trim()
        if (aria) chunks.push(aria)
        if (title) chunks.push(title)
      }
      return chunks.join("\n")
    },
    { selector: rootSelector, excludeSelector: NATIVE_SCRIPT_EXCLUDE_SELECTOR },
  )
  expect(collected, `expected selector "${rootSelector}" to exist in DOM`).not.toBeNull()
  const text = collected ?? ""
  return { leaks: findCjkLeaks(text), charCount: text.trim().length }
}

function expectCleanText(leaks: TextLeaks, where: string): void {
  expect(leaks.placeholders, `${where}: unreplaced i18n placeholder found`).toEqual([])
  expect(leaks.rawKeys, `${where}: raw i18n key leaked in innerText`).toEqual([])
  expect(leaks.ariaKeys, `${where}: raw i18n key or placeholder leaked in aria-label`).toEqual([])
}

async function waitForAnimationSettle(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => resolve())
        })
      }),
  )
}

async function navigateToView(page: Page, view: CoreView): Promise<void> {
  const button = page.locator(`[data-view="${view}"]`).first()
  await expect(button, `sidebar button for view "${view}" should be visible`).toBeVisible({ timeout: 10_000 })
  await button.click()
  await expect(button, `sidebar button for view "${view}" should become active`).toHaveAttribute(
    "aria-current",
    "page",
    { timeout: 10_000 },
  )
  await expect
    .poll(
      async () =>
        page.evaluate(() => {
          const main = document.querySelector("main")
          const text = (main?.innerText ?? "").trim()
          return text.length >= 20 && !/^loading(\.{3}|…)?$/i.test(text)
        }),
      { timeout: 10_000, message: `view "${view}" <main> should finish loading visible content` },
    )
    .toBe(true)
  await waitForAnimationSettle(page)
}

async function readNavLabel(page: Page, view: string): Promise<string> {
  const button = page.locator(`[data-view="${view}"]`).first()
  const text = (await button.innerText().catch(() => "")).trim()
  const aria = (await button.getAttribute("aria-label")) ?? ""
  const title = (await button.getAttribute("title")) ?? ""
  return `${text} ${aria} ${title}`.trim()
}

test.describe("English locale integrity smoke", () => {
  test("CJK leak detector flags indirect Chinese dimension leaks and ignores clean EN copy", () => {
    expect(findCjkLeaks("Thrill Density score: 8")).toEqual([])
    expect(findCjkLeaks("测试项目 — Novel Directory")).toEqual([])
    expect(findCjkLeaks("爽感密度 score: 8")).toEqual(["爽感密度 score: 8"])
  })

  test("initializes persisted en locale on welcome screen without raw keys, placeholders, or CJK leaks", async ({ page }) => {
    await page.addInitScript(MOCK_INIT)
    await page.addInitScript(EN_LOCALE_INIT)
    await page.goto("/")
    await page.waitForSelector("#root", { state: "attached" })

    await expect(page.locator("html")).toHaveAttribute("lang", "en", { timeout: 10_000 })
    await expect(page.getByRole("button", { name: "Novel Directory" })).toBeVisible({ timeout: 10_000 })
    await expect(page.getByRole("button", { name: "小说目录" })).toHaveCount(0)

    expectCleanText(await scanVisibleText(page), "welcome (en)")
    const welcomeCjk = await scanCjkChromeLeaks(page)
    expect(welcomeCjk.charCount).toBeGreaterThan(20)
    expect(welcomeCjk.leaks, "welcome (en): leaked CJK character(s)").toEqual([])
  })

  test("renders English labels cleanly across sidebar views without key, placeholder, or CJK leaks", async ({ page }) => {
    test.setTimeout(90_000)
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.addInitScript(MOCK_INIT)
    await page.addInitScript(EN_LOCALE_INIT)
    await page.goto("/")
    await page.waitForSelector("#root", { state: "attached" })

    await expect(page.locator("html")).toHaveAttribute("lang", "en", { timeout: 10_000 })
    await page.getByRole("button", { name: "Novel Directory" }).click()
    await page.waitForSelector('[data-view="wiki"]', { timeout: 10_000 })
    await expandNavGroups(page)
    await waitForAnimationSettle(page)

    expect(await readNavLabel(page, "workbench")).toMatch(/Workbench/i)
    expect(await readNavLabel(page, "search")).toMatch(/Search/i)
    expect(await readNavLabel(page, "trash")).toMatch(/Trash/i)
    expect(await readNavLabel(page, "settings")).toMatch(/Settings/i)
    const navCjk = await scanCjkChromeLeaks(page, "nav")
    expect(navCjk.charCount).toBeGreaterThan(20)
    expect(navCjk.leaks, "primary sidebar nav chrome (en): leaked CJK character(s)").toEqual([])

    const cjkByView: Record<string, string[]> = {}
    for (const view of CORE_VIEWS) {
      await navigateToView(page, view)
      await expect(page.locator("html")).toHaveAttribute("lang", "en")
      expectCleanText(await scanVisibleText(page), `view ${view} (en)`)
      if (STRICT_EN_ZERO_CJK_VIEWS.has(view)) {
        const result = await scanCjkChromeLeaks(page, "main")
        expect(result.charCount, `view ${view} (en): <main> rendered empty`).toBeGreaterThan(20)
        if (result.leaks.length > 0) cjkByView[view] = result.leaks
      }
    }
    expect(cjkByView, `strict EN views leaked CJK in <main>: ${JSON.stringify(cjkByView, null, 2)}`).toEqual({})

    const settingsNav = page.locator("aside nav").last()
    await expect(settingsNav).toBeVisible()
    await settingsNav.getByRole("button", { name: /Interface/i }).click()
    await expect(page.getByText("UI language")).toBeVisible({ timeout: 5_000 })
    await expect(page.locator('button[lang="en"]')).toHaveAttribute("aria-pressed", "true")
    expectCleanText(await scanVisibleText(page), "settings/interface (en)")
    const settingsCjk = await scanCjkChromeLeaks(page, "main")
    expect(settingsCjk.leaks, "settings/interface (en): leaked CJK character(s)").toEqual([])
  })

  test("switches UI language from zh-CN to en via Settings and updates document lang", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.addInitScript(MOCK_INIT)
    await page.goto("/")
    await page.waitForSelector("#root", { state: "attached" })

    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN", { timeout: 10_000 })
    await page.getByRole("button", { name: "小说目录" }).click()
    await page.waitForSelector('[data-view="wiki"]', { timeout: 10_000 })
    await expandNavGroups(page)

    await navigateToView(page, "settings")
    const settingsNav = page.locator("aside nav").last()
    await expect(settingsNav).toBeVisible()
    await settingsNav.getByRole("button", { name: /界面/ }).click()

    const enButton = page.locator('button[lang="en"]')
    await expect(enButton).toBeVisible({ timeout: 5_000 })
    await enButton.click()
    await expect(enButton).toHaveAttribute("aria-pressed", "true")

    await page.getByRole("button", { name: /^保存$/ }).click()

    await expect(page.locator("html")).toHaveAttribute("lang", "en", { timeout: 10_000 })
    await expect(page.getByText("UI language")).toBeVisible({ timeout: 10_000 })
    expect(await readNavLabel(page, "settings")).toMatch(/Settings/i)

    const savedLanguage = await page.evaluate(() => {
      const store = (window as unknown as { __MOCK_STORE__?: Record<string, unknown> }).__MOCK_STORE__
      return store?.language
    })
    expect(savedLanguage).toBe("en")
    expectCleanText(await scanVisibleText(page), "settings switched to en")
    const switchedCjk = await scanCjkChromeLeaks(page, "main")
    expect(switchedCjk.leaks, "settings switched to en: leaked CJK character(s)").toEqual([])
  })
})
