// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import AxeBuilder from "@axe-core/playwright"
import { expect, type Page } from "@playwright/test"
import { waitForUiSettled } from "./wait-helpers"

export interface AxeAuditOptions {
  include?: string[]
  exclude?: string[]
  disableRules?: string[]
  /** 是否将 moderate 级 WCAG 2.1 AA 违规纳入阻断门禁（默认 true，收紧无障碍质量基线）。 */
  includeModerate?: boolean
}

export interface ModerateAxeSummary {
  totalRules: number
  totalNodes: number
  byRule: Record<string, number>
}

const moderateAxeStats: ModerateAxeSummary = {
  totalRules: 0,
  totalNodes: 0,
  byRule: {},
}

export function getModerateAxeSummary(): ModerateAxeSummary {
  return {
    totalRules: moderateAxeStats.totalRules,
    totalNodes: moderateAxeStats.totalNodes,
    byRule: { ...moderateAxeStats.byRule },
  }
}

export function resetModerateAxeSummary(): void {
  moderateAxeStats.totalRules = 0
  moderateAxeStats.totalNodes = 0
  moderateAxeStats.byRule = {}
}

export async function collectSeriousAxeViolations(
  page: Page,
  label = "page",
  options: AxeAuditOptions = {},
): Promise<string[]> {
  let builder = new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
  for (const sel of options.include ?? []) builder = builder.include(sel)
  for (const sel of options.exclude ?? []) builder = builder.exclude(sel)
  if (options.disableRules && options.disableRules.length > 0) {
    builder = builder.disableRules(options.disableRules)
  }
  const results = await builder.analyze()
  const failOnModerate = options.includeModerate !== false
  const serious = results.violations.filter(
    (v) =>
      v.impact === "critical" ||
      v.impact === "serious" ||
      (failOnModerate && v.impact === "moderate"),
  )
  const moderate = results.violations.filter((v) => v.impact === "moderate")
  if (moderate.length > 0) {
    let nodeCount = 0
    for (const v of moderate) {
      const count = v.nodes.length
      nodeCount += count
      moderateAxeStats.byRule[v.id] = (moderateAxeStats.byRule[v.id] ?? 0) + count
    }
    moderateAxeStats.totalRules += moderate.length
    moderateAxeStats.totalNodes += nodeCount
    const summary = moderate.map((v) => `${v.id}(${v.nodes.length})`).join(", ")
    console.warn(`[axe moderate] ${label}: ${moderate.length} rule(s), ${nodeCount} node(s) — ${summary}`)
  }
  return serious.map(
    (v) =>
      `${label} [${v.impact ?? "unknown"}] ${v.id} (${v.help}): ${v.nodes
        .slice(0, 3)
        .map((n) => `${n.target.join(" ")} — ${n.failureSummary ?? ""}`)
        .join(" ; ")}`,
  )
}

export async function assertNoSeriousAxeViolations(
  page: Page,
  label = "page",
  options: AxeAuditOptions = {},
): Promise<void> {
  const details = await collectSeriousAxeViolations(page, label, options)
  expect(details, `[axe WCAG 2.1 AA] ${label}:\n${details.join("\n")}`).toEqual([])
}

export type AuditTheme = "light" | "dark" | "deep-blue" | "eye-care" | "paper-ink"

export const ALL_AUDIT_THEMES: readonly AuditTheme[] = [
  "light",
  "dark",
  "deep-blue",
  "eye-care",
  "paper-ink",
] as const

export async function setAuditTheme(page: Page, theme: AuditTheme): Promise<void> {
  await page.evaluate((targetTheme) => {
    const html = document.documentElement
    html.classList.remove("dark", "deep-blue", "eye-care", "paper-ink")
    if (targetTheme !== "light") html.classList.add(targetTheme)
    window.dispatchEvent(new CustomEvent("qmai:sync-theme", { detail: targetTheme }))
  }, theme)
  await expect
    .poll(
      () =>
        page.evaluate(
          (targetTheme) =>
            targetTheme === "light"
              ? !document.documentElement.classList.contains("dark") &&
                !document.documentElement.classList.contains("deep-blue") &&
                !document.documentElement.classList.contains("eye-care") &&
                !document.documentElement.classList.contains("paper-ink")
              : document.documentElement.classList.contains(targetTheme),
          theme,
        ),
      { timeout: 5_000 },
    )
    .toBe(true)
  await waitForUiSettled(page)
}

export async function collectSeriousAxeAcrossThemes(
  page: Page,
  label: string,
  themes: readonly AuditTheme[] = ALL_AUDIT_THEMES,
  options: AxeAuditOptions = {},
): Promise<string[]> {
  const violations: string[] = []
  for (const theme of themes) {
    await setAuditTheme(page, theme)
    const themeViolations = await collectSeriousAxeViolations(page, `${label} (${theme})`, options)
    violations.push(...themeViolations)
  }
  await setAuditTheme(page, "light")
  return violations
}

export async function assertNoSeriousAxeAcrossThemes(
  page: Page,
  label: string,
  themes: readonly AuditTheme[] = ALL_AUDIT_THEMES,
  options: AxeAuditOptions = {},
): Promise<void> {
  const details = await collectSeriousAxeAcrossThemes(page, label, themes, options)
  expect(details, `[axe WCAG 2.1 AA] ${label}:\n${details.join("\n")}`).toEqual([])
}

export async function collectSeriousAxeInLightAndDark(
  page: Page,
  label: string,
  options: AxeAuditOptions = {},
): Promise<string[]> {
  return collectSeriousAxeAcrossThemes(page, label, ["light", "dark"], options)
}

export async function assertNoSeriousAxeInLightAndDark(
  page: Page,
  label: string,
  options: AxeAuditOptions = {},
): Promise<void> {
  const details = await collectSeriousAxeInLightAndDark(page, label, options)
  expect(details, `[axe WCAG 2.1 AA] ${label}:\n${details.join("\n")}`).toEqual([])
}

/** Self-contained DOM accessibility / touch-target evaluator for Playwright `page.evaluate`. */
export interface ScopeA11yAuditReport {
  controls: number
  small: string[]
  unnamed: string[]
  iconOnlyWithoutLabel: string[]
  switchNoRole: string[]
  labels: number
  orphanLabels: string[]
  ariaExpanded: number
  saveBar: boolean
}

export function evaluateScopeA11yInBrowser(
  mode: "settings-main" | "view-content" | "lock-overlay",
): ScopeA11yAuditReport {
  const describeEl = (el: Element): string => {
    const html = el as HTMLElement
    const tag = html.tagName.toLowerCase()
    const id = html.id ? `#${html.id}` : ""
    const testId = html.getAttribute("data-testid")
    const aria = html.getAttribute("aria-label")
    const title = html.getAttribute("title")
    const text = (html.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 24)
    const r = html.getBoundingClientRect()
    const tagHint = testId ? `[data-testid=${testId}]` : aria ? `[aria="${aria.slice(0, 20)}"]` : title ? `[title="${title.slice(0, 20)}"]` : text ? `"${text}"` : ""
    return `${tag}${id}${tagHint}(${Math.round(r.width)}x${Math.round(r.height)})`
  }

  const getAccessibleName = (el: HTMLElement): string => {
    const aria = el.getAttribute("aria-label")?.trim()
    if (aria) return aria
    const labelledBy = el.getAttribute("aria-labelledby")
    if (labelledBy) {
      const joined = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
        .filter(Boolean)
        .join(" ")
      if (joined) return joined
    }
    const labels = (el as HTMLInputElement).labels
    if (labels && labels.length > 0) {
      const joined = Array.from(labels)
        .map((l) => l.textContent?.trim() ?? "")
        .filter(Boolean)
        .join(" ")
      if (joined) return joined
    }
    const text = (el.innerText || el.textContent || "").trim()
    if (text) return text
    const title = el.getAttribute("title")?.trim()
    if (title) return title
    const imgAlt = el.querySelector("img[alt]")?.getAttribute("alt")?.trim()
    if (imgAlt) return imgAlt
    return el.querySelector("svg title")?.textContent?.trim() ?? ""
  }

  const getEffectiveTargetRect = (el: HTMLElement): { width: number; height: number } => {
    const r = el.getBoundingClientRect()
    let maxW = r.width
    let maxH = r.height
    const labels = (el as HTMLInputElement).labels
    if (labels && labels.length > 0) {
      for (const lbl of Array.from(labels)) {
        const lr = lbl.getBoundingClientRect()
        if (lr.width > 0 && lr.height > 0) {
          maxW = Math.max(maxW, lr.width)
          maxH = Math.max(maxH, lr.height)
        }
      }
    }
    const enclosingLabel = el.closest("label")
    if (enclosingLabel) {
      const lr = enclosingLabel.getBoundingClientRect()
      if (lr.width > 0 && lr.height > 0) {
        maxW = Math.max(maxW, lr.width)
        maxH = Math.max(maxH, lr.height)
      }
    }
    return { width: maxW, height: maxH }
  }

  const scope = mode === "lock-overlay"
    ? (document.querySelector('[data-testid="app-lock-overlay"]') ?? document.body)
    : mode === "settings-main"
      ? (Array.from(document.querySelectorAll("aside")).at(-1)?.nextElementSibling ?? document.body)
      : (document.querySelector("#root") ?? document.body)

  const selector = "button, a[href], [role=button], [role=switch], input, select, textarea"

  const controls = Array.from(scope.querySelectorAll<HTMLElement>(selector)).filter((el) => {
    if (el.classList.contains("sr-only") && document.activeElement !== el) return false
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0 && el.offsetParent !== null
  })

  const small = controls
    .filter((el) => {
      const eff = getEffectiveTargetRect(el)
      return eff.width < 24 || eff.height < 24
    })
    .map(describeEl)
  const unnamed = controls.filter((el) => !getAccessibleName(el)).map(describeEl)
  const iconOnlyWithoutLabel = controls
    .filter((el) => !(el.innerText || el.textContent || "").trim() && !getAccessibleName(el))
    .map(describeEl)
  const switchNoRole = controls
    .filter((el) => el.tagName === "BUTTON" && /rounded-full/.test(el.className) && /\bw-(8|9|10|11)\b/.test(el.className) && el.getAttribute("role") !== "switch")
    .map(describeEl)

  const labels = Array.from(scope.querySelectorAll("label")).filter((el) => {
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0 && el.offsetParent !== null
  })
  const orphanLabels = labels
    .filter((l) => {
      if ((l as HTMLLabelElement).control !== null) return false
      const htmlFor = l.getAttribute("for")
      if (htmlFor && document.getElementById(htmlFor)) return false
      if (l.id && document.querySelector(`[aria-labelledby~="${CSS.escape(l.id)}"]`)) return false
      return true
    })
    .map(describeEl)

  return {
    controls: controls.length,
    small,
    unnamed,
    iconOnlyWithoutLabel,
    switchNoRole,
    labels: labels.length,
    orphanLabels,
    ariaExpanded: scope.querySelectorAll("[aria-expanded]").length,
    saveBar: Boolean(document.querySelector('[data-testid="settings-save-domain"]')),
  }
}
