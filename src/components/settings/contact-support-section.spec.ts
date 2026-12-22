// SPDX-License-Identifier: GPL-3.0-only

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

const settingsViewSource = readFileSync(resolve(__dirname, "settings-view.tsx"), "utf8")
const sectionSourcePath = resolve(__dirname, "sections", "contact-support-section.tsx")

describe("settings contact support section", () => {
  it("registers the support & license category in the settings sidebar", () => {
    expect(settingsViewSource).toContain('"contact-support"')
    expect(settingsViewSource).toContain("settings.categories.contactSupport")
    expect(settingsViewSource).toContain("<ContactSupportSection")
  })

  it("removes all QR placeholders and provides community links plus GPL-3.0-only legal notices", () => {
    const sectionSource = readFileSync(sectionSourcePath, "utf8")

    expect(sectionSource).not.toContain("QrPlaceholder")
    expect(sectionSource).not.toContain("wechatPay")
    expect(sectionSource).not.toContain("alipayPay")
    expect(sectionSource).toContain("openExternalUrl")
    expect(sectionSource).toContain("https://github.com/Smith-106/niko-buddy")
    expect(sectionSource).toContain("https://smith-106.github.io/niko-buddy/")
    expect(sectionSource).toContain("GPL-3.0-only")
    expect(sectionSource).toContain("UPSTREAM-PROVENANCE-GPL3.md")
    expect(sectionSource).toContain("settings.sections.contactSupport.community.title")
    expect(sectionSource).toContain("settings.sections.contactSupport.legal.title")
  })
})
