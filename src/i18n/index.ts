import i18n from "i18next"
import { initReactI18next } from "react-i18next"
import zh from "./zh.json"

export function toHtmlLang(lng: string | undefined): string {
  const normalized = (lng ?? "").trim()
  if (!normalized) return "zh-CN"
  if (/^zh\b/i.test(normalized)) return "zh-CN"
  if (/^en\b/i.test(normalized)) return "en"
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

let enLoadPromise: Promise<void> | null = null

/**
 * 按需动态加载非默认语言包（`zh` 随主包同步内联，`en` 首次切换时懒加载）。
 * 并发调用复用同一 Promise；失败时清空缓存以便重试并向外抛错。
 */
export async function ensureLanguageLoaded(lng: string | undefined): Promise<void> {
  const target = resolveBundleLang(lng)
  if (target !== "en") return
  if (i18n.hasResourceBundle("en", "translation")) return
  if (!enLoadPromise) {
    enLoadPromise = import("./en.json")
      .then((mod) => {
        const bundle = (mod as { default?: Record<string, unknown> }).default ?? mod
        i18n.addResourceBundle("en", "translation", bundle, true, true)
      })
      .catch((err) => {
        enLoadPromise = null
        throw err
      })
  }
  await enLoadPromise
}

i18n.use(initReactI18next).init({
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
    if (!mod) return
    const bundle = (mod as { default?: Record<string, unknown> }).default ?? mod
    i18n.addResourceBundle("zh", "translation", bundle, true, true)
    i18n.emit("languageChanged", i18n.resolvedLanguage ?? i18n.language)
  })
}

export default i18n
