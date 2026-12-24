// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-3.0-only

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import {
  grantCloudAiConsent,
  hasCloudAiConsent,
  revokeCloudAiConsent,
} from "@/lib/privacy-consent"
import { PrivacyPolicySection } from "./privacy-policy-section"
import { setupDomGlobals } from "@/test-helpers/component-test-utils"
import zhLocale from "@/i18n/zh.json"
import enLocale from "@/i18n/en.json"

setupDomGlobals()

function lookupLocale(tree: Record<string, unknown>, key: string): string | undefined {
  let cursor: unknown = tree
  for (const part of key.split(".")) {
    if (!cursor || typeof cursor !== "object") return undefined
    cursor = (cursor as Record<string, unknown>)[part]
  }
  return typeof cursor === "string" ? cursor : undefined
}

const mocks = vi.hoisted(() => ({
  language: "zh-CN",
  offlineMode: false,
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      const bundle = mocks.language.toLowerCase().startsWith("en")
        ? (enLocale as Record<string, unknown>)
        : (zhLocale as Record<string, unknown>)
      const resolved = lookupLocale(bundle, key)
      const template =
        resolved ?? (typeof opts?.defaultValue === "string" ? opts.defaultValue : key)
      return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
        String(opts?.[name] ?? ""),
      )
    },
    i18n: { language: mocks.language },
  }),
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: (selector: (s: { offlineMode: boolean }) => unknown) =>
      selector({ offlineMode: mocks.offlineMode }),
  }
})

describe("PrivacyPolicySection", () => {
  beforeEach(() => {
    mocks.language = "zh-CN"
    mocks.offlineMode = false
    localStorage.clear()
    revokeCloudAiConsent()
  })

  afterEach(() => {
    revokeCloudAiConsent()
    localStorage.clear()
    cleanup()
  })

  it("renders summary, toggles full policy in zh and en, and reflects Air-Gap state", () => {
    const { rerender } = render(<PrivacyPolicySection />)

    expect(screen.getByTestId("privacy-policy-section")).toBeInTheDocument()
    expect(screen.queryByTestId("privacy-policy-full-text")).toBeNull()

    const toggleBtn = screen.getByTestId("privacy-policy-toggle")
    expect(toggleBtn).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(toggleBtn)
    expect(toggleBtn).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByTestId("privacy-policy-full-text").textContent).toMatch(
      /1\. (本地优先存储边界|Local-First Storage Boundary)/,
    )

    // Switch locale to English
    mocks.language = "en-US"
    rerender(<PrivacyPolicySection />)
    expect(screen.getByTestId("privacy-policy-full-text")).toHaveTextContent(
      "1. Local-First Storage Boundary",
    )

    // Switch back to zh-CN before verifying Chinese Air-Gap badges
    mocks.language = "zh-CN"
    rerender(<PrivacyPolicySection />)

    // Collapse policy
    fireEvent.click(toggleBtn)
    expect(screen.queryByTestId("privacy-policy-full-text")).toBeNull()

    // Air-Gap inactive vs active
    expect(screen.getByTestId("privacy-air-gap-status")).toHaveAttribute(
      "data-air-gap-active",
      "false",
    )
    expect(screen.getByTestId("privacy-air-gap-badge")).toHaveTextContent("未开启")

    mocks.offlineMode = true
    rerender(<PrivacyPolicySection />)
    expect(screen.getByTestId("privacy-air-gap-status")).toHaveAttribute(
      "data-air-gap-active",
      "true",
    )
    expect(screen.getByTestId("privacy-air-gap-badge")).toHaveTextContent("物理断网已生效")
  })

  it("grants and revokes cloud AI consent and updates live when consent changes externally", () => {
    render(<PrivacyPolicySection />)

    expect(screen.getByTestId("privacy-consent-badge")).toHaveTextContent("尚未授权")
    expect(screen.queryByTestId("privacy-consent-revoke")).toBeNull()

    fireEvent.click(screen.getByTestId("privacy-consent-grant"))
    expect(hasCloudAiConsent()).toBe(true)
    expect(screen.getByTestId("privacy-consent-badge")).toHaveTextContent("已授权")
    expect(screen.getByTestId("privacy-consent-granted-at")).toBeInTheDocument()
    expect(screen.getByTestId("privacy-policy-full-text")).toBeInTheDocument()

    // External update with endpoint host triggers live update
    act(() => {
      grantCloudAiConsent("api.openai.com")
    })
    expect(screen.getByTestId("privacy-consent-last-host")).toHaveTextContent("api.openai.com")

    // Revoke returns to pending state
    fireEvent.click(screen.getByTestId("privacy-consent-revoke"))
    expect(hasCloudAiConsent()).toBe(false)
    expect(screen.getByTestId("privacy-consent-badge")).toHaveTextContent("尚未授权")
    expect(screen.getByTestId("privacy-consent-grant")).toBeInTheDocument()
  })
})
