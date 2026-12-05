import i18n from "i18next"
import { initReactI18next } from "react-i18next"
import en from "./en.json"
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

i18n.use(initReactI18next).init({
  resources: {
    en: { translation: en },
    zh: { translation: zh },
  },
  lng: "zh",
  fallbackLng: "en",
  interpolation: { escapeValue: false },
})

syncDocumentLang(i18n.resolvedLanguage ?? i18n.language)
i18n.on("languageChanged", (lng) => {
  syncDocumentLang(lng)
})

export default i18n
