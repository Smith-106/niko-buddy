// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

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

export function evaluateScopeA11yInBrowser(mode: "settings-main" | "view-content"): ScopeA11yAuditReport {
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

  const navRail = mode === "view-content"
    ? (document.querySelector('[data-view="wiki"]')?.closest("div")?.parentElement ?? null)
    : null
  const scope = mode === "settings-main"
    ? (Array.from(document.querySelectorAll("aside")).at(-1)?.nextElementSibling ?? document.body)
    : (document.querySelector("#root") ?? document.body)

  const selector = "button, a[href], [role=button], [role=switch], input, select, textarea"

  const controls = Array.from(scope.querySelectorAll<HTMLElement>(selector)).filter((el) => {
    if (navRail && navRail.contains(el)) return false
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
