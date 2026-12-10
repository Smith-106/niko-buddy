// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest"
import i18n, { ensureLanguageLoaded, syncDocumentLang, toHtmlLang } from "./index"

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

  it("bundles zh synchronously and lazy-loads en on demand via ensureLanguageLoaded / changeLanguage", async () => {
    expect(i18n.hasResourceBundle("zh", "translation")).toBe(true)
    await ensureLanguageLoaded("zh")
    await ensureLanguageLoaded(undefined)

    await i18n.changeLanguage("en")
    expect(i18n.hasResourceBundle("en", "translation")).toBe(true)
    expect(i18n.t("app.newProject")).toBe("New Project")

    await i18n.changeLanguage("zh")
    expect(i18n.t("app.newProject")).not.toBe("New Project")
    expect(i18n.t("app.newProject")).not.toBe("app.newProject")
  })
})
