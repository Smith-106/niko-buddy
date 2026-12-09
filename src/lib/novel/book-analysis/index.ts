// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * novel/book-analysis 领域公开子入口（AUD-P01：从 character barrel 剥离，避免冷启动拉入拆书子系统）。
 */

export { splitNovelIntoChapters, splitNovelTextToChapters } from "./analysis-engine"
export type { SplitChaptersResult, SplitNovelTextChapter } from "./analysis-engine"
export { importBookAnalysisSkillsAsAuras } from "./aura-adapter"
export type { ImportedBookAnalysisAura } from "./aura-adapter"
export { loadBookLibrary } from "./library-store"
export type {
  BookLibrary,
  BookLibraryEntry,
  AnalysisDepth,
  BookAnalysisConfig,
  BookAnalysisMetadata,
  BookAnalysisProgress,
  BookAnalysisResult,
  BookAnalysisStage,
  BookAnalysisTask,
  BookStyleProfile,
  CharacterSkill,
  ExtractedCharacter,
  PersonalityProfile,
  RecognizedCharacter,
  SixDimensionProgressItem,
  SixDimensionStatus,
} from "./types"
export { deleteOrphanAurasForBook } from "./aura-cleanup"
export { persistCharacterToDisk } from "./character-disk-store"
export { extractCharactersFromChapters, extractSingleCharacter } from "./character-extraction-engine"
export type { CharacterExtractionInput } from "./character-extraction-engine"
export { llmRecognizeCharacters } from "./character-llm-recognizer"
export { loadBookAnalysisLibraryState, toBookAnalysisResult } from "./library-state"
export type { BookAnalysisAuraBindingSummary, BookAnalysisLibraryBook, BookAnalysisLibraryState } from "./library-state"
export { saveRecognizedCharacters } from "./recognized-character-store"
export { loadBookAnalysisResult } from "./result-loader"
export { extractSingleProfile } from "./simple-extraction-engine"
export type { SingleProfileInput } from "./simple-extraction-engine"
export { generateSkillsForCharacters } from "./skill-generator"
export { analyzeWritingStyle } from "./style-extraction-engine"
export type { AnalyzeWritingStyleOptions } from "./style-extraction-engine"
export { loadDepthPreference, saveDepthPreference } from "./depth-preference"
export { STYLE_DIMENSIONS } from "./style-prompts"
export { attachTaskPersistence, loadTaskSummaries } from "./task-persistence"
export { fingerprintText } from "./content-fingerprint"
