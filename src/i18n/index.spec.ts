// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest"
import i18n, { syncDocumentLang, toHtmlLang } from "./index"

describe("i18n document lang sync", () => {
  afterEach(async () => {
    await i18n.changeLanguage("zh")
    document.documentElement.lang = "zh-CN"
  })

  it("normalizes locale tags to canonical HTML lang attributes", () => {
    expect(toHtmlLang("zh")).toBe("zh-CN")
    expect(toHtmlLang("zh-CN")).toBe("zh-CN")
    expect(toHtmlLang("zh-TW")).toBe("zh-CN")
    expect(toHtmlLang("en")).toBe("en")
    expect(toHtmlLang("en-US")).toBe("en")
    expect(toHtmlLang("ja")).toBe("ja")
    expect(toHtmlLang("")).toBe("zh-CN")
    expect(toHtmlLang(undefined)).toBe("zh-CN")
  })

  it("initializes document.documentElement.lang to zh-CN and syncs on changeLanguage", async () => {
    syncDocumentLang(i18n.resolvedLanguage ?? i18n.language)
    expect(document.documentElement.lang).toBe("zh-CN")

    await i18n.changeLanguage("en")
    expect(document.documentElement.lang).toBe("en")

    await i18n.changeLanguage("zh")
    expect(document.documentElement.lang).toBe("zh-CN")
  })
})
