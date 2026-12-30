import i18n from "i18next"
import { initReactI18next } from "react-i18next"
import zh from "./zh.json"

type LocaleBundle = Record<string, unknown>
export type LocaleHotModule = LocaleBundle | { default?: LocaleBundle }

export function toHtmlLang(lng: string | undefined): string {
  const normalized = (lng ?? "").trim()
  if (!normalized) return "zh-CN"
  if (/^zh\b/i.test(normalized)) return "zh-CN"
  if (/^en\b/i.test(normalized)) return "en"
  return normalized
}

export function getActiveLocale(lng?: string): string {
  const resolved = lng ?? i18n.resolvedLanguage ?? i18n.language
  const normalized = (resolved ?? "").trim()
  if (!normalized || /^zh\b/i.test(normalized)) return "zh-CN"
  if (/^en\b/i.test(normalized)) return "en-US"
  return normalized
}

export function syncDocumentLang(lng: string | undefined): void {
  if (typeof document === "undefined" || !document.documentElement) return
  document.documentElement.lang = toHtmlLang(lng)
}

function resolveBundleLang(lng: string | undefined): "zh" | "en" | null {
  const normalized = (lng ?? "").trim()
  if (!normalized) return null
  if (/^en\b/i.test(normalized)) return "en"
  if (/^zh\b/i.test(normalized)) return "zh"
  return null
}

function unwrapLocaleBundle(mod: LocaleHotModule | null | undefined): LocaleBundle | null {
  if (!mod || typeof mod !== "object" || Array.isArray(mod)) return null
  const candidate = "default" in mod ? mod.default : mod
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null
  return candidate as LocaleBundle
}

function replaceResourceBundle(lang: "zh" | "en", bundle: LocaleBundle): void {
  if (i18n.hasResourceBundle(lang, "translation")) {
    i18n.removeResourceBundle(lang, "translation")
  }
  i18n.addResourceBundle(lang, "translation", bundle, false, true)
}

let enLoadPromise: Promise<void> | null = null
let enBundleRevision = 0

/**
 * 按需动态加载非默认语言包（`zh` 随主包同步内联，`en` 首次切换时懒加载）。
 * 并发调用复用同一 Promise；失败时清空缓存以便重试并向外抛错。
 */
export async function ensureLanguageLoaded(lng: string | undefined): Promise<void> {
  const target = resolveBundleLang(lng)
  if (target !== "en") return
  if (i18n.hasResourceBundle("en", "translation")) return
  if (!enLoadPromise) {
    const loadRevision = enBundleRevision
    enLoadPromise = import("./en.json")
      .then((mod) => {
        if (enBundleRevision !== loadRevision) return
        const bundle = unwrapLocaleBundle(mod as LocaleHotModule)
        if (bundle) {
          replaceResourceBundle("en", bundle)
        }
      })
      .finally(() => {
        if (enBundleRevision === loadRevision) {
          enLoadPromise = null
        }
      })
  }
  await enLoadPromise
}

/**
 * 开发态 HMR 语言包热替换：先移除旧包再写入新包，确保被删除的顶层与嵌套键彻底清除；
 * 对 `en` 同步推进 revision 并刷新懒加载缓存，随后触发 `languageChanged` 驱动 React 重绘。
 */
export function applyLocaleHotUpdate(
  lang: "zh" | "en",
  mod: LocaleHotModule | null | undefined,
): boolean {
  const bundle = unwrapLocaleBundle(mod)
  if (!bundle) return false
  if (lang === "en") {
    enBundleRevision += 1
    enLoadPromise = null
  }
  replaceResourceBundle(lang, bundle)
  i18n.emit("languageChanged", i18n.resolvedLanguage ?? i18n.language)
  return true
}

void i18n.use(initReactI18next).init({
  resources: {
    zh: { translation: zh },
  },
  lng: "zh",
  fallbackLng: "zh",
  interpolation: { escapeValue: false },
})

// 包装 changeLanguage，确保所有切语入口（设置、启动恢复、单测）均先按需加载对应语言包。
const rawChangeLanguage = i18n.changeLanguage.bind(i18n)
i18n.changeLanguage = (async (
  lng?: string,
  callback?: Parameters<typeof rawChangeLanguage>[1],
) => {
  if (lng) {
    await ensureLanguageLoaded(lng)
  }
  return rawChangeLanguage(lng, callback)
}) as typeof i18n.changeLanguage

syncDocumentLang(i18n.resolvedLanguage ?? i18n.language)
i18n.on("languageChanged", (lng) => {
  syncDocumentLang(lng)
})

if (import.meta.hot) {
  import.meta.hot.accept("./zh.json", (mod) => {
    applyLocaleHotUpdate("zh", mod as LocaleHotModule | undefined)
  })
  import.meta.hot.accept("./en.json", (mod) => {
    applyLocaleHotUpdate("en", mod as LocaleHotModule | undefined)
  })
}

export default i18n
