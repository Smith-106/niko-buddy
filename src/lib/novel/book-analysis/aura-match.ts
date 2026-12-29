import type { CharacterAura } from "@/lib/novel/character/character-aura"

const BOOK_ANALYSIS_AURA_CATEGORIES = new Set(["拆书角色"])

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function matchesExactBookTitle(text: string | undefined, bookTitle: string): boolean {
  if (!text) return false
  const trimmed = text.trim()
  if (trimmed === bookTitle) return true
  return new RegExp(`《\\s*${escapeRegExp(bookTitle)}\\s*》`).test(text)
}

export function bookAnalysisAuraKey(bookTitle: string, characterName: string): string {
  return `${bookTitle.trim()}\u0000${characterName.trim()}`
}

export function isSameBookAnalysisCharacterAura(
  aura: CharacterAura,
  bookTitle: string,
  characterName: string,
): boolean {
  const normalizedTitle = bookTitle.trim()
  if (!normalizedTitle) return false
  if (aura.builtIn) return false
  if (!BOOK_ANALYSIS_AURA_CATEGORIES.has(aura.category ?? "")) return false
  if (aura.name !== characterName) return false

  return [
    aura.sourceNote,
    aura.corpus,
    aura.notes,
    aura.generationPrompt,
  ].some((text) => matchesExactBookTitle(text, normalizedTitle))
}
