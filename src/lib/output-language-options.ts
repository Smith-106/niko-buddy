/**
 * Shared list of selectable output-language values for any UI that
 * needs to ask the user "what language should the AI generate in?".
 *
 * Currently consumed by:
 *   - Settings → Output: post-create change of the preference
 *   - Create-Project dialog: required choice at project creation
 *     time so a fresh project never starts in the implicit
 *     "auto-detect from whatever text we see first" mode
 *
 * `value` strings are the exact tokens the rest of the codebase
 * compares against (`OutputLanguage` type in stores/wiki-store.ts);
 * keep them in sync. Labels mix the native script + the English
 * name so a user who can't read the native form still recognizes
 * the language.
 */
export interface OutputLanguageOption {
  readonly value: string
  readonly label: string
  readonly lang?: string
}

export const OUTPUT_LANGUAGE_OPTIONS: readonly OutputLanguageOption[] = [
  { value: "auto", label: "Auto (detect from input/source)" },
  { value: "English", label: "English", lang: "en" },
  { value: "Chinese", label: "简体中文 (Simplified Chinese)", lang: "zh-Hans" },
  { value: "Traditional Chinese", label: "繁體中文 (Traditional Chinese)", lang: "zh-Hant" },
  { value: "Japanese", label: "日本語 (Japanese)", lang: "ja" },
  { value: "Korean", label: "한국어 (Korean)", lang: "ko" },
  { value: "Vietnamese", label: "Tiếng Việt (Vietnamese)", lang: "vi" },
  { value: "French", label: "Français (French)", lang: "fr" },
  { value: "German", label: "Deutsch (German)", lang: "de" },
  { value: "Spanish", label: "Español (Spanish)", lang: "es" },
  { value: "Portuguese", label: "Português (Portuguese)", lang: "pt" },
  { value: "Italian", label: "Italiano (Italian)", lang: "it" },
  { value: "Russian", label: "Русский (Russian)", lang: "ru" },
  { value: "Arabic", label: "العربية (Arabic)", lang: "ar" },
  { value: "Persian", label: "فارسی (Persian / Farsi)", lang: "fa" },
  { value: "Hindi", label: "हिन्दी (Hindi)", lang: "hi" },
  { value: "Turkish", label: "Türkçe (Turkish)", lang: "tr" },
  { value: "Dutch", label: "Nederlands (Dutch)", lang: "nl" },
  { value: "Polish", label: "Polski (Polish)", lang: "pl" },
  { value: "Swedish", label: "Svenska (Swedish)", lang: "sv" },
  { value: "Indonesian", label: "Bahasa Indonesia (Indonesian)", lang: "id" },
  { value: "Thai", label: "ไทย (Thai)", lang: "th" },
  { value: "Ukrainian", label: "Українська (Ukrainian)", lang: "uk" },
] as const
