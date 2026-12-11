// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import i18n, { applyLocaleHotUpdate, ensureLanguageLoaded } from "./index"

function cloneBundle(lang: "zh" | "en"): Record<string, unknown> | null {
  if (!i18n.hasResourceBundle(lang, "translation")) return null
  const raw = i18n.getResourceBundle(lang, "translation") as Record<string, unknown>
  return structuredClone(raw)
}

describe("i18n dev HMR hot replacement (REV2-028)", () => {
  let originalZh: Record<string, unknown> | null = null
  let originalEn: Record<string, unknown> | null = null

  beforeEach(() => {
    originalZh = cloneBundle("zh")
    originalEn = cloneBundle("en")
  })

  afterEach(async () => {
    if (originalZh) {
      i18n.removeResourceBundle("zh", "translation")
      i18n.addResourceBundle("zh", "translation", originalZh, false, true)
    }
    if (originalEn) {
      i18n.removeResourceBundle("en", "translation")
      i18n.addResourceBundle("en", "translation", originalEn, false, true)
    } else if (i18n.hasResourceBundle("en", "translation")) {
      i18n.removeResourceBundle("en", "translation")
    }
    await i18n.changeLanguage("zh")
  })

  it("replaces zh resource bundle cleanly, prunes deleted top-level and nested keys, and emits languageChanged", () => {
    const onChanged = vi.fn()
    i18n.on("languageChanged", onChanged)
    try {
      expect(i18n.getResource("zh", "translation", "app.newProject")).toBeTypeOf("string")
      expect(i18n.getResource("zh", "translation", "common.loading")).toBeTypeOf("string")

      const applied = applyLocaleHotUpdate("zh", {
        default: {
          app: { title: "热更新标题" },
          freshTop: "新增顶层键",
        },
      })

      expect(applied).toBe(true)
      expect(i18n.t("app.title")).toBe("热更新标题")
      expect(i18n.t("freshTop")).toBe("新增顶层键")
      // 被删除的嵌套键与顶层键必须彻底清除，而非被 deep-merge 残留
      expect(i18n.getResource("zh", "translation", "app.newProject")).toBeUndefined()
      expect(i18n.getResource("zh", "translation", "common")).toBeUndefined()
      expect(i18n.exists("app.newProject", { lng: "zh" })).toBe(false)
      expect(onChanged).toHaveBeenCalledWith("zh")
    } finally {
      i18n.off("languageChanged", onChanged)
    }
  })

  it("replaces loaded en resource bundle cleanly, prunes deleted keys, and preserves zh isolation", async () => {
    await i18n.changeLanguage("en")
    expect(i18n.hasResourceBundle("en", "translation")).toBe(true)
    expect(i18n.t("app.newProject")).toBe("New Project")

    const onChanged = vi.fn()
    i18n.on("languageChanged", onChanged)
    try {
      const applied = applyLocaleHotUpdate("en", {
        app: { title: "Hot Reloaded Title" },
        freshEn: "Added Key",
      })

      expect(applied).toBe(true)
      expect(i18n.t("app.title")).toBe("Hot Reloaded Title")
      expect(i18n.t("freshEn")).toBe("Added Key")
      expect(i18n.getResource("en", "translation", "app.newProject")).toBeUndefined()
      expect(i18n.getResource("en", "translation", "common")).toBeUndefined()
      expect(i18n.exists("app.newProject", { lng: "en", fallbackLng: false })).toBe(false)
      expect(onChanged).toHaveBeenCalledWith("en")
      // 更新 en 不影响 zh 语言包
      expect(i18n.getResource("zh", "translation", "app.newProject")).toBeTypeOf("string")
    } finally {
      i18n.off("languageChanged", onChanged)
    }
  })

  it("refreshes en bundle and lazy-load cache even when en hot update arrives before switching to en", async () => {
    if (i18n.hasResourceBundle("en", "translation")) {
      i18n.removeResourceBundle("en", "translation")
    }
    await i18n.changeLanguage("zh")
    expect(i18n.hasResourceBundle("en", "translation")).toBe(false)

    const applied = applyLocaleHotUpdate("en", {
      default: {
        hotOnly: { greeting: "Fresh EN Before Switch" },
      },
    })
    expect(applied).toBe(true)

    await ensureLanguageLoaded("en")
    await i18n.changeLanguage("en")
    expect(i18n.t("hotOnly.greeting")).toBe("Fresh EN Before Switch")
    // 不应被旧懒加载缓存覆写回旧包中的键
    expect(i18n.getResource("en", "translation", "app.newProject")).toBeUndefined()
  })

  it("ignores null, undefined, or non-object HMR payloads without mutating resources or emitting events", () => {
    const onChanged = vi.fn()
    i18n.on("languageChanged", onChanged)
    try {
      expect(applyLocaleHotUpdate("zh", undefined)).toBe(false)
      expect(applyLocaleHotUpdate("en", null)).toBe(false)
      expect(applyLocaleHotUpdate("zh", { default: undefined })).toBe(false)
      expect(onChanged).not.toHaveBeenCalled()
      expect(i18n.getResource("zh", "translation", "app.newProject")).toBeTypeOf("string")
    } finally {
      i18n.off("languageChanged", onChanged)
    }
  })
})
