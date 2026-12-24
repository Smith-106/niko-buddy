// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-3.0-only

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import {
  CloudAiConsentDeclinedError,
  ensureCloudAiConsentForUrl,
  getCloudAiConsentRecord,
  hasCloudAiConsent,
  revokeCloudAiConsent,
} from "@/lib/privacy-consent"
import { CloudAiConsentDialog } from "./cloud-ai-consent-dialog"
import { setupDomGlobals } from "@/test-helpers/component-test-utils"

setupDomGlobals()

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
  }),
}))

describe("CloudAiConsentDialog", () => {
  beforeEach(() => {
    localStorage.clear()
    revokeCloudAiConsent()
  })

  afterEach(() => {
    revokeCloudAiConsent()
    localStorage.clear()
    cleanup()
  })

  it("opens on first cloud AI request, renders sanitized host and A11y attrs, and persists consent on accept", async () => {
    render(<CloudAiConsentDialog />)
    expect(screen.queryByTestId("cloud-ai-consent-dialog")).toBeNull()

    let pending!: Promise<void>
    act(() => {
      pending = ensureCloudAiConsentForUrl(
        "https://api.openai.com/v1/chat/completions?api_key=sk-secret-do-not-show",
      )
    })

    const dialog = await screen.findByTestId("cloud-ai-consent-dialog")
    expect(dialog).toBeInTheDocument()
    expect(dialog).toHaveAttribute("role", "dialog")
    expect(dialog).toHaveAttribute("aria-labelledby")
    expect(dialog).toHaveAttribute("aria-describedby")
    expect(screen.getByTestId("cloud-ai-consent-host")).toHaveTextContent("api.openai.com")
    expect(dialog.textContent).not.toContain("sk-secret-do-not-show")

    fireEvent.click(screen.getByTestId("cloud-ai-consent-accept"))
    await expect(pending).resolves.toBeUndefined()

    expect(screen.queryByTestId("cloud-ai-consent-dialog")).toBeNull()
    expect(hasCloudAiConsent()).toBe(true)
    expect(getCloudAiConsentRecord()?.lastEndpointHost).toBe("api.openai.com")
  })

  it("rejects with CloudAiConsentDeclinedError and does not persist consent when user declines", async () => {
    render(<CloudAiConsentDialog />)

    let pending!: Promise<void>
    act(() => {
      pending = ensureCloudAiConsentForUrl("https://api.anthropic.com/v1/messages")
    })

    await screen.findByTestId("cloud-ai-consent-dialog")
    expect(screen.getByTestId("cloud-ai-consent-host")).toHaveTextContent("api.anthropic.com")

    fireEvent.click(screen.getByTestId("cloud-ai-consent-decline"))
    await expect(pending).rejects.toBeInstanceOf(CloudAiConsentDeclinedError)
    expect(hasCloudAiConsent()).toBe(false)
    expect(screen.queryByTestId("cloud-ai-consent-dialog")).toBeNull()
  })

  it("fails closed without hanging if dialog unmounts while a prompt is pending", async () => {
    const { unmount } = render(<CloudAiConsentDialog />)

    let pending!: Promise<void>
    act(() => {
      pending = ensureCloudAiConsentForUrl("https://api.deepseek.com/v1/chat/completions")
    })

    await screen.findByTestId("cloud-ai-consent-dialog")
    unmount()

    await expect(pending).rejects.toBeInstanceOf(CloudAiConsentDeclinedError)
    expect(hasCloudAiConsent()).toBe(false)
  })
})
