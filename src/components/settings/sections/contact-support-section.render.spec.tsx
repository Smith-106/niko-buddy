// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-3.0-only
//
// 100% coverage spec for src/components/settings/sections/contact-support-section.tsx
// (complements contact-support-section.spec.ts — the static source-analysis spec)

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, waitFor } from "@testing-library/react"
import { render, screen } from "@/test-helpers/component-test-utils"
import { ContactSupportSection } from "./contact-support-section"

const mocks = vi.hoisted(() => ({
  t: vi.fn((key: string, opts?: Record<string, unknown>) =>
    opts?.version ? `${key}:${String(opts.version)}` : key,
  ),
  openExternalUrl: vi.fn(),
  loggerWarn: vi.fn(),
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: mocks.t }),
}))

vi.mock("@/lib/open-external-url", () => ({
  openExternalUrl: mocks.openExternalUrl,
}))

vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>()
  return {
    ...actual,
    logger: {
      ...actual.logger,
      warn: mocks.loggerWarn,
    },
  }
})

beforeEach(() => {
  mocks.t.mockClear()
  mocks.openExternalUrl.mockReset()
  mocks.openExternalUrl.mockResolvedValue(undefined)
  mocks.loggerWarn.mockClear()
})

afterEach(() => {
  cleanup()
})

describe("ContactSupportSection", () => {
  it("renders community links and opens each official URL via openExternalUrl", () => {
    render(<ContactSupportSection />)

    expect(screen.getByText("settings.sections.contactSupport.title")).toBeInTheDocument()
    expect(screen.getByText("settings.sections.contactSupport.community.title")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("support-link-repository"))
    fireEvent.click(screen.getByTestId("support-link-issues"))
    fireEvent.click(screen.getByTestId("support-link-discussions"))
    fireEvent.click(screen.getByTestId("support-link-docs"))

    expect(mocks.openExternalUrl).toHaveBeenNthCalledWith(
      1,
      "https://github.com/Smith-106/niko-buddy",
    )
    expect(mocks.openExternalUrl).toHaveBeenNthCalledWith(
      2,
      "https://github.com/Smith-106/niko-buddy/issues",
    )
    expect(mocks.openExternalUrl).toHaveBeenNthCalledWith(
      3,
      "https://github.com/Smith-106/niko-buddy/discussions",
    )
    expect(mocks.openExternalUrl).toHaveBeenNthCalledWith(
      4,
      "https://smith-106.github.io/niko-buddy/",
    )
  })

  it("renders GPL-3.0-only Section 5(d) legal notices, version, warranty, and legal links", () => {
    render(<ContactSupportSection />)

    expect(screen.getByTestId("support-legal-notices-card")).toBeInTheDocument()
    expect(screen.getByTestId("support-license-badge")).toHaveTextContent("GPL-3.0-only")
    expect(screen.getByTestId("support-app-version")).toHaveTextContent(
      `settings.sections.contactSupport.legal.appVersionValue:${__APP_VERSION__}`,
    )
    expect(screen.getByTestId("support-warranty-notice")).toBeInTheDocument()
    expect(
      screen.getByText("settings.sections.contactSupport.legal.copyrightPrimary"),
    ).toBeInTheDocument()
    expect(
      screen.getByText("settings.sections.contactSupport.legal.copyrightUpstream"),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("support-open-license"))
    fireEvent.click(screen.getByTestId("support-open-provenance"))

    expect(mocks.openExternalUrl).toHaveBeenNthCalledWith(
      1,
      "https://github.com/Smith-106/niko-buddy/blob/master/LICENSE",
    )
    expect(mocks.openExternalUrl).toHaveBeenNthCalledWith(
      2,
      "https://github.com/Smith-106/niko-buddy/blob/master/docs/legal/UPSTREAM-PROVENANCE-GPL3.md",
    )
  })

  it("toggles the interactive GPL-3.0 license summary panel", () => {
    render(<ContactSupportSection />)

    const toggleBtn = screen.getByTestId("support-toggle-license-summary")
    expect(toggleBtn).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByTestId("support-license-summary")).not.toBeInTheDocument()

    fireEvent.click(toggleBtn)
    expect(toggleBtn).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByTestId("support-license-summary")).toBeInTheDocument()
    expect(
      screen.getByText("settings.sections.contactSupport.legal.summaryFreedom"),
    ).toBeInTheDocument()

    fireEvent.click(toggleBtn)
    expect(toggleBtn).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByTestId("support-license-summary")).not.toBeInTheDocument()
  })

  it("logs a sanitized warning when openExternalUrl rejects", async () => {
    mocks.openExternalUrl.mockRejectedValueOnce(new Error("opener blocked"))
    render(<ContactSupportSection />)

    fireEvent.click(screen.getByTestId("support-link-repository"))

    await waitFor(() => {
      expect(mocks.loggerWarn).toHaveBeenCalledWith(
        "contact-support",
        "failed to open external URL",
        { error: "opener blocked" },
      )
    })
  })
})
