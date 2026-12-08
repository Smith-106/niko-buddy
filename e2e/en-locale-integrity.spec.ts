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
 * 2. Core views under English locale contain zero raw i18n keys or unreplaced `{{placeholder}}` tokens.
 * 3. Interactive language switching (`zh` -> `en`) in Settings persists to store and updates live UI + `<html lang>`.
 */

const EN_LOCALE_INIT = `
(() => {
  const store = window.__MOCK_STORE__ || (window.__MOCK_STORE__ = {});
  store.language = "en";
})();
`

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
  "search",
  "graph",
  "trash",
  "reviewCenter",
  "settings",
] as const

interface TextLeaks {
  placeholders: string[]
  rawKeys: string[]
  ariaKeys: string[]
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

function expectCleanText(leaks: TextLeaks, where: string): void {
  expect(leaks.placeholders, `${where}: unreplaced i18n placeholder found`).toEqual([])
  expect(leaks.rawKeys, `${where}: raw i18n key leaked in innerText`).toEqual([])
  expect(leaks.ariaKeys, `${where}: raw i18n key or placeholder leaked in aria-label`).toEqual([])
}

async function readNavLabel(page: Page, view: string): Promise<string> {
  const button = page.locator(`[data-view="${view}"]`).first()
  const text = (await button.innerText().catch(() => "")).trim()
  const aria = (await button.getAttribute("aria-label")) ?? ""
  const title = (await button.getAttribute("title")) ?? ""
  return `${text} ${aria} ${title}`.trim()
}

test.describe("English locale integrity smoke", () => {
  test("initializes persisted en locale on welcome screen without raw keys or placeholders", async ({ page }) => {
    await page.addInitScript(MOCK_INIT)
    await page.addInitScript(EN_LOCALE_INIT)
    await page.goto("/")
    await page.waitForSelector("#root", { state: "attached" })

    await expect(page.locator("html")).toHaveAttribute("lang", "en", { timeout: 10_000 })
    await expect(page.getByRole("button", { name: "Novel Directory" })).toBeVisible({ timeout: 10_000 })
    await expect(page.getByRole("button", { name: "小说目录" })).toHaveCount(0)

    expectCleanText(await scanVisibleText(page), "welcome (en)")
  })

  test("renders English labels cleanly across core views without key or placeholder leaks", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.addInitScript(MOCK_INIT)
    await page.addInitScript(EN_LOCALE_INIT)
    await page.goto("/")
    await page.waitForSelector("#root", { state: "attached" })

    await expect(page.locator("html")).toHaveAttribute("lang", "en", { timeout: 10_000 })
    await page.getByRole("button", { name: "Novel Directory" }).click()
    await page.waitForSelector('[data-view="wiki"]', { timeout: 10_000 })
    await expandNavGroups(page)

    expect(await readNavLabel(page, "workbench")).toMatch(/Workbench/i)
    expect(await readNavLabel(page, "search")).toMatch(/Search/i)
    expect(await readNavLabel(page, "trash")).toMatch(/Trash/i)
    expect(await readNavLabel(page, "settings")).toMatch(/Settings/i)

    for (const view of CORE_VIEWS) {
      await page.locator(`[data-view="${view}"]`).first().click()
      await page.waitForTimeout(250)
      await expect(page.locator("html")).toHaveAttribute("lang", "en")
      expectCleanText(await scanVisibleText(page), `view ${view} (en)`)
    }

    const settingsNav = page.locator("aside nav").last()
    await expect(settingsNav).toBeVisible()
    await settingsNav.getByRole("button", { name: /Interface/i }).click()
    await expect(page.getByText("UI language")).toBeVisible({ timeout: 5_000 })
    await expect(page.locator('button[lang="en"]')).toHaveAttribute("aria-pressed", "true")
    expectCleanText(await scanVisibleText(page), "settings/interface (en)")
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

    await page.locator('[data-view="settings"]').first().click()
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
  })
})
