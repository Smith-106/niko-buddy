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
  BookStructureProfile,
  ChapterMicroRhythm,
  DesensitizedStructureTemplate,
  GoldenThreeAnalysis,
  PayoffType,
  StoryHookType,
  WorldviewGoldfingerMechanism,
  CharacterSkill,
  ExtractedCharacter,
  PersonalityProfile,
  RecognizedCharacter,
  SixDimensionProgressItem,
  SixDimensionStatus,
} from "./types"
export { deleteOrphanAurasForBook } from "./aura-cleanup"
export { persistCharacterToDisk } from "./character-disk-store"
export { extractCharactersFromChapters, extractBalancedCharacterCorpus, extractSingleCharacter } from "./character-extraction-engine"
export type { CharacterExtractionInput } from "./character-extraction-engine"
export {
  llmRecognizeCharacters,
  buildLongformCandidateSummary,
  extractChapterSnippet,
  MAX_RECOGNITION_CHAPTERS,
} from "./character-llm-recognizer"
export { loadBookAnalysisLibraryState, toBookAnalysisResult } from "./library-state"
export type { BookAnalysisAuraBindingSummary, BookAnalysisLibraryBook, BookAnalysisLibraryState } from "./library-state"
export { saveRecognizedCharacters } from "./recognized-character-store"
export { loadBookAnalysisResult } from "./result-loader"
export { extractSingleProfile } from "./simple-extraction-engine"
export type { SingleProfileInput } from "./simple-extraction-engine"
export { generateSkillsForCharacters } from "./skill-generator"
export { analyzeWritingStyle, deriveDeterministicVoiceStyleGuide, styleProfileToMarkdown } from "./style-extraction-engine"
export type { AnalyzeWritingStyleOptions } from "./style-extraction-engine"
export {
  analyzeBookStructure,
  analyzeChapterMicroRhythmDeterministic,
  analyzeGoldenThreeDeterministic,
  buildStructureTemplatePromptBlock,
  loadStructureProfile,
  structureProfileToMarkdown,
} from "./story-structure-engine"
export type { AnalyzeBookStructureOptions } from "./story-structure-engine"
export {
  PAYOFF_TYPE_LABELS,
  STORY_HOOK_LABELS,
  buildDesensitizedStructureTemplate,
  sanitizeTextRemovingSourceTerms,
} from "./story-structure-prompts"
export {
  buildBookBenchmarkMatrix,
  evaluateProjectStyleSelfCalibration,
  fuseBenchmarkToStylePreset,
} from "./benchmark-matrix"
export type {
  BenchmarkBookInput,
  BenchmarkBookStructureRow,
  BenchmarkDimensionEnvelope,
  BenchmarkStructureSummary,
  BookBenchmarkMatrix,
  ProjectStyleCalibrationReport,
  StyleCalibrationDriftItem,
} from "./benchmark-matrix"
export { loadDepthPreference, saveDepthPreference } from "./depth-preference"
export { STYLE_DIMENSIONS } from "./style-prompts"
export { attachTaskPersistence, loadTaskSummaries } from "./task-persistence"
export { fingerprintText } from "./content-fingerprint"
export { derivePipelineRecipeFromBookAnalysis } from "./recipe-deriver"
export { applyDerivedRecipe, diffWorkflowConfigRecipe, loadLatestRecipeSnapshot, rollbackDerivedRecipe } from "./recipe-applier-bridge"
export type { RecipeDiffItem } from "./recipe-applier-bridge"
