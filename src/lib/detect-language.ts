// SPDX-License-Identifier: GPL-3.0-only
/**
 * Language detection based on Unicode script ranges and Latin-script
 * diacritic / keyword heuristics.  Covers 20+ major writing systems.
 */

const SCRIPT_CODEPOINT_RANGES: ReadonlyArray<readonly [number, number, string]> = [
  // CJK Unified Ideographs — shared by Chinese and Japanese Kanji
  [0x4e00, 0x9fff, "Chinese"],
  [0x3400, 0x4dbf, "Chinese"],
  [0x20000, 0x2a6df, "Chinese"],
  [0xf900, 0xfaff, "Chinese"],
  // Japanese Hiragana / Katakana
  [0x3040, 0x309f, "Japanese"],
  [0x30a0, 0x30ff, "Japanese"],
  [0x31f0, 0x31ff, "Japanese"],
  [0xff65, 0xff9f, "Japanese"],
  // Korean Hangul
  [0xac00, 0xd7af, "Korean"],
  [0x1100, 0x11ff, "Korean"],
  [0x3130, 0x318f, "Korean"],
  // Arabic script
  [0x0600, 0x06ff, "Arabic"],
  [0x0750, 0x077f, "Arabic"],
  [0x08a0, 0x08ff, "Arabic"],
  [0xfb50, 0xfdff, "Arabic"],
  [0xfe70, 0xfeff, "Arabic"],
  // Hebrew
  [0x0590, 0x05ff, "Hebrew"],
  [0xfb1d, 0xfb4f, "Hebrew"],
  // Indic & Southeast Asian
  [0x0e00, 0x0e7f, "Thai"],
  [0x0900, 0x097f, "Hindi"],
  [0x0980, 0x09ff, "Bengali"],
  [0x0b80, 0x0bff, "Tamil"],
  [0x0c00, 0x0c7f, "Telugu"],
  [0x0c80, 0x0cff, "Kannada"],
  [0x0d00, 0x0d7f, "Malayalam"],
  [0x0a80, 0x0aff, "Gujarati"],
  [0x0a00, 0x0a7f, "Punjabi"],
  [0x1000, 0x109f, "Burmese"],
  [0x1780, 0x17ff, "Khmer"],
  [0x0e80, 0x0eff, "Lao"],
  // Georgian, Armenian, Ethiopic, Tibetan, Sinhala
  [0x10a0, 0x10ff, "Georgian"],
  [0x2d00, 0x2d2f, "Georgian"],
  [0x0530, 0x058f, "Armenian"],
  [0x1200, 0x137f, "Amharic"],
  [0x0f00, 0x0fff, "Tibetan"],
  [0x0d80, 0x0dff, "Sinhala"],
  // Cyrillic — default to Russian
  [0x0400, 0x04ff, "Russian"],
  [0x0500, 0x052f, "Russian"],
  // Greek
  [0x0370, 0x03ff, "Greek"],
  [0x1f00, 0x1fff, "Greek"],
]

/**
 * Map a single Unicode code-point to its script family.
 * Returns `null` when the code-point does not fall inside any tracked range.
 */
function classifyScript(cp: number): string | null {
  for (const [min, max, script] of SCRIPT_CODEPOINT_RANGES) {
    if (cp >= min && cp <= max) return script
  }
  return null
}

/**
 * Disambiguate Arabic-script text between Arabic and Persian by scoring
 * language-specific characters and high-frequency words.
 */
function resolveArabicScript(text: string): "Arabic" | "Persian" {
  let persian = 0
  let arabic = 0

  for (const ch of text) {
    switch (ch) {
      case "پ": case "چ": case "ژ": case "گ":
        persian += 3; break
      case "ک": case "ی":
        persian += 1; break
      case "ك": case "ي": case "ة": case "ى":
      case "إ": case "أ": case "ؤ": case "ئ":
        arabic += 1; break
    }
  }

  const normalised = ` ${text.replace(/[^\p{L}\p{N}]+/gu, " ")} `
  const persianVocab = ["این", "است", "که", "برای", "های", "را", "در", "به", "از", "می", "یک"]
  const arabicVocab = ["ال", "في", "من", "على", "هذا", "هذه", "إلى", "التي", "الذي", "كان"]

  for (const w of persianVocab) if (normalised.includes(` ${w} `)) persian += 2
  for (const w of arabicVocab) if (normalised.includes(` ${w} `)) arabic += 2

  return persian >= 3 && persian > arabic ? "Persian" : "Arabic"
}

/**
 * Identify Latin-script languages via diacritics and high-frequency
 * word patterns.  Returns `null` when no signal is strong enough.
 */
function resolveLatinScript(text: string): string | null {
  const lc = text.toLowerCase()

  // Vietnamese — exclusive tone / horn marks
  if (/[ảạắằẳẵặấầẩẫậđẻẽẹếềểễệỉĩịỏọốồổỗộơớờởỡợủũụưứừửữựỷỹỵ]/.test(lc)) return "Vietnamese"

  // Turkish — ğ, ı, ş combined with Turkish vocabulary
  if (/[ğış]/.test(lc) && /\b(bir|ve|için|ile|bu|da|de|değil|ama)\b/.test(lc)) return "Turkish"

  // Polish
  if (/[ąćęłńóśźż]/.test(lc)) return "Polish"

  // Czech / Slovak
  if (/[ěšžřďťňů]/.test(lc)) return "Czech"

  // Romanian
  if (/[ăâîșț]/.test(lc) && /\b(și|este|sau|care|pentru)\b/.test(lc)) return "Romanian"

  // Hungarian — double-acute vowels
  if (/[őű]/.test(lc)) return "Hungarian"

  // German
  if (/[äöüß]/.test(lc) && /\b(und|der|die|das|ist)\b/.test(lc)) return "German"

  // French
  if (/[àâçéèêëïîôùûüÿœæ]/.test(lc) && /\b(le|la|les|est|une|des)\b/.test(lc)) return "French"

  // Portuguese — must precede Spanish (stricter char set)
  if (/[ãõç]/.test(lc) && /\b(o|a|os|as|de|do|da|é|em|um|uma|não|que)\b/.test(lc)) return "Portuguese"

  // Spanish — narrow word set to avoid Portuguese overlap
  if (/[áéíóúñ¿¡]/.test(lc) || (/\b(el|la|los|las|de|del|es|en|por|que|un|una)\b/.test(lc) && (/\b(el|los|las|del|por)\b/.test(lc) || /[ñ¿¡]/.test(lc)))) return "Spanish"

  // Italian
  if (/\b(il|della|gli|che|è)\b/.test(lc)) return "Italian"

  // Dutch
  if (/\b(het|een|van|dat)\b/.test(lc)) return "Dutch"

  // Swedish
  if (/[åäö]/.test(lc) && /\b(och|att|det|en|ett|är|för|med)\b/.test(lc)) return "Swedish"

  // Norwegian
  if (/[åæø]/.test(lc) && /\b(og|er|det|en|et|for|med|på)\b/.test(lc)) return "Norwegian"

  // Danish
  if (/[åæø]/.test(lc) && /\b(og|er|det|en|et|til|med|af)\b/.test(lc)) return "Danish"

  // Finnish
  if (/[äö]/.test(lc) && /\b(ja|on|ei|se|että|tai|kun|niin)\b/.test(lc)) return "Finnish"

  // Indonesian / Malay
  if (/\b(yang|dari|untuk|dengan|adalah)\b/.test(lc)) return "Indonesian"

  // Swahili
  if (/\b(na|ya|wa|ni|kwa|katika|hii|hiyo)\b/.test(lc)) return "Swahili"

  return null
}

/**
 * Detect the dominant language of a text string.
 *
 * The algorithm works in three stages:
 * 1. Count characters per Unicode script range.
 * 2. If a non-Latin script dominates, return it (with Japanese/Chinese
 *    disambiguation and Arabic/Persian sub-resolution).
 * 3. For Latin-script text, apply diacritic and keyword heuristics.
 *
 * Falls back to `"English"` when no stronger signal is found.
 */
export function detectLanguage(text: string): string {
  const tallies: Record<string, number> = {}

  for (const ch of text) {
    const cp = ch.codePointAt(0)
    if (!cp || cp < 0x80) continue
    const script = classifyScript(cp)
    if (script) tallies[script] = (tallies[script] ?? 0) + 1
  }

  // Japanese uses Hiragana/Katakana alongside Kanji — pure CJK without
  // kana is classified as Chinese.
  if ((tallies.Japanese ?? 0) > 0 && (tallies.Chinese ?? 0) > 0) return "Japanese"

  let topScript = ""
  let topCount = 0
  for (const [script, count] of Object.entries(tallies)) {
    if (count > topCount) { topScript = script; topCount = count }
  }

  if (topScript === "Arabic" && topCount >= 2) return resolveArabicScript(text)
  if (topScript && topCount >= 2) return topScript

  const latin = resolveLatinScript(text)
  if (latin) return latin

  return "English"
}
