// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * novel/skills 领域公开子入口（显式具名导出，禁止通配符重导出）。
 */

export { DEFAULT_TIERED_SECTION_CHAR_BUDGETS, RUNTIME_SKILL_UNTRUSTED_SYSTEM_NOTICE, computeEffectiveContextTokenBudget, computeRuntimeSkillBudgetTokens, mapRuntimeStageToTaskKey, partitionResolvedRuntimeSkills, resolveRuntimeSkillsForStage } from "./runtime-skill-resolver"
export type { ExplicitSkillRef, PartitionedRuntimeSkills, ResolveRuntimeSkillsInput, ResolveRuntimeSkillsResult, RuntimeSkillStage } from "./runtime-skill-resolver"
export { BUILT_IN_CRAFT_PRESETS, CUSTOM_CRAFT_PRESETS_FILE, NOVEL_CONFIG_RELATIVE_FILE, PRESET_JOURNAL_FILE, applyCraftPresetToProject, computeMissingPresetSkills, findCraftPresetById, loadCraftPresetJournal, loadCustomCraftPresets, mergeFencedPresetHint, parseCustomCraftPresetsJson, rollbackLastCraftPreset, saveCustomCraftPresets, stripFencedPresetHint } from "./craft-preset-applier"
export type { ApplyCraftPresetOptions, ApplyCraftPresetResult, CraftPresetDefinition, CraftPresetJournalEntry, CraftPresetJournalFile, RollbackCraftPresetResult } from "./craft-preset-applier"
export { OUT_OF_BOX_WRITING_PRESETS, applyOutOfBoxWritingPresetBestEffort, resolveDefaultWritingPresetId } from "./writing-presets"
export type { ApplyOutOfBoxWritingPresetResult, CuratedWritingPresetId, OutOfBoxWritingPresetId, OutOfBoxWritingPresetOption, WritingPresetWizardTone } from "./writing-presets"
export { WRITER_CORE_CAPABILITY_KEYS, WRITER_DEPTH_PROFILES, applyWriterDepthProfileBestEffort, assessWriterCapabilityReadiness, buildWriterDepthProfilePatch, detectActiveWriterDepthProfile, getWriterDepthProfile, resolveRecommendedDepthProfileId } from "./writer-depth-profiles"
export type { ApplyWriterDepthProfileDeps, ApplyWriterDepthProfileResult, WriterCapabilityKey, WriterCapabilityReadiness, WriterDepthProfileDefinition, WriterDepthProfileId } from "./writer-depth-profiles"
export { ASSET_LIBRARY_DIRNAME, AssetLibraryStoreError, assetLibraryFilePath, loadAllAssetLibrarySnapshots, loadAssetLibrarySnapshot, saveAssetLibraryArtifact, loadAssetLibraryArtifact } from "../memory/asset-library-store"
export type { AssetLibrarySnapshot, AssetLibraryStoreDeps } from "../memory/asset-library-store"
export { PROMPTS } from "./prompt-templates"
export { buildDeAiSnapshot, buildWritingSnapshot, loadFavorites, saveFavorites } from "./skill-favorite"
export type { FavoriteSkillConfig, FavoriteSkillEntry, FavoriteSkillLibrary, FavoriteSkillSnapshot, FavoriteSkillSource } from "./skill-favorite"
export { DEFAULT_SKILL_PRIORITY, SKILL_KIND_LABELS, SKILL_MODE_LABELS, SKILL_STAGE_LABELS, normalizeUserSkill } from "./skill-library"
export type { SkillCategory, SkillKind, SkillMode, SkillStage, UserSkill } from "./skill-library"
export { SKILL_ROUTE_CATEGORY_IDS, filterSkillsForSkillRoute, filterSkillsForSkillRoutes, inferSkillRoute, resolveRouteCategoryDisplayName } from "./skill-route"
export type { SkillRoute } from "./skill-route"
export { collectExplicitSkills, getOutlineSkillNames, getWritingSkillNames, resolveAvailableSkillsByNames, resolveSkillReference, uniqueSkillsById } from "./skill-route-registry"
export { ALL_OPTIONAL_WRITING_SKILLS, DEFAULT_BUILTIN_WRITING_SKILLS, OPTIONAL_GENRE_SKILL_PACKS, getBuiltinSkillIds, getOptionalSkillPackSkills, loadOptionalSkillPackSkills, resolveBuiltinSkillTagDisplayLabel, resolveBuiltinWritingSkillDisplayName } from "./skill-seed"
export type { OptionalSkillPackDefinition, OptionalSkillPackId } from "./skill-seed"
export { PROJECT_ROOT_TOKEN, USER_ASSET_ROOT_TOKEN, USER_SKILL_CONFIG_FILE, WRITING_SKILL_KIND_OPTIONS, WRITING_SKILL_MODE_OPTIONS, WRITING_SKILL_STAGE_OPTIONS, cloneSkillAsEditable, createBlankWritingSkill, createSkillCategory, deleteSkillCategory, deleteWritingSkill, ensureBuiltinSkills, exportSkillToJson, exportSkillToMarkdown, importSkillFromJson, importSkillFromMarkdown, importSkillMarkdownIntoConfig, importWritingSkill, installOptionalSkillPack, installOptionalSkillPackAsync, loadAllLinkedSkillsContent, loadLinkedSkillContent, loadUserSkillConfig, moveSkillToCategory, normalizeUserSkillConfig, pruneUnusedOptionalBuiltinSkills, renameSkillCategory, reorderSkillCategories, resolveEnabledWritingSkills, saveUserSkillConfig, setWritingSkillEnabled, touchSkillUsage, updateWritingSkill, upsertWritingSkills } from "./user-skill-store"
export type { LoadLinkedSkillOptions, UserSkillConfig } from "./user-skill-store"
export { USER_ASSET_REF_FILE, USER_ASSET_REF_SCHEMA_VERSION, USER_ASSET_ROOT, assertReferenceOnlyAssets, findExecutableAssets, hasExecutableExtension as hasUserAssetExecutableExtension, hasUserAssetRef, isProjectLocalAssetPath, loadUserAssetRefs, normalizeUserAssetRef, saveUserAssetRefs, upsertUserAssetRef, userAssetRefsPath } from "../memory/user-asset-domain"
export type { UserAssetKind, UserAssetRef, UserAssetRefFile, UserAssetTrustLevel } from "../memory/user-asset-domain"
export { buildWritingStyleContext, buildWritingStyleVoiceGuide, createWritingStylePreset, deleteWritingStylePreset, duplicateWritingStylePreset, getEnabledWritingStyle, inspectWritingStyleCorruption, loadWritingStyleStore, normalizeStyleSampleForWrite, saveWritingStyleStore, setEnabledWritingStyle, updateWritingStylePreset, upsertWritingStylePreset } from "./writing-style-store"
export type { BuildWritingStyleContextOptions, CreateWritingStylePresetInput, UpdateWritingStylePresetPatch, WritingStyleCorruptedPresetDetail, WritingStyleCorruptionReport, WritingStylePreset, WritingStyleProfilePatch, WritingStyleStore, WritingStyleVoiceGuide } from "./writing-style-store"
export { SKILL_BUNDLE_ALLOWED_EXTENSIONS, SKILL_BUNDLE_EXECUTABLE_EXTENSIONS, SKILL_BUNDLE_MAX_BYTES, SKILL_BUNDLE_MAX_ENTRIES, SKILL_BUNDLE_SCHEMA, SKILL_BUNDLE_SCHEMA_VERSION, SKILL_BUNDLE_TRUST_REVIEWED, SKILL_BUNDLE_TRUST_UNTRUSTED, addTrustedSkillPublisher, canExportDeclarativeSkillMd, exportDeclarativeSkillMd, exportSkillBundle, hasExecutableExtension, importSkillBundle, isAllowedBundleEntry, listInstalledSkillBundles, listTrustedSkillPublishers, revokeTrustedSkillPublisher, setSkillBundleReviewStatus, summarizeImportGate, validateBundleEntryName, validateManifestShape, verifySkillBundle } from "./skill-bundle-client"
export type { BundleEntryVerdict, BundleFileRef, DeclarativeSkillMdExportGate, DeclarativeSkillMdExportGateInput, SkillBundleAllowlist, SkillBundleDeclarativeExportResult, SkillBundleExportResult, SkillBundleImportResult, SkillBundleInstalledEntry, SkillBundleManifest, SkillBundleReviewResult, SkillBundleTrustLevel, SkillBundleVerifyResult, TrustedPublisherKey } from "./skill-bundle-client"
export { PROMPT_ARTIFACT_SCHEMA, PromptArtifactRegistryError, artifactToEventRefs, bindGateRunLineage, checkPromptLineageCoverage, comparePromptVersions, computePromptTemplateHash, createPromptArtifactRegistry, lineageOfGateRunEvent, missingTestRefs, registerPromptArtifact, resolvePromptArtifact } from "./prompt-artifacts"
export type { GatePromptLineage, PromptArtifact, PromptArtifactInput, PromptArtifactRegistry, PromptLineageCoverage } from "./prompt-artifacts"
export { ASSET_LIBRARY_SCHEMA_VERSION, LIBRARY_IDS, GENRE_BASE_ENTRY_SCHEMA, PACING_PATTERN_ENTRY_SCHEMA, TITLE_SEED_ENTRY_SCHEMA, WORLD_SAMPLE_ENTRY_SCHEMA, CHARACTER_ARCHETYPE_ENTRY_SCHEMA, RELATIONSHIP_EDGE_ENTRY_SCHEMA, RELATIONSHIP_KINDS, AssetLibraryError, assertArtifactImmutable, buildLibraryArtifact, computeLibraryHash, probeLibraryHealth, stableStringify, verifyLibraryConservation } from "../memory/asset-library"
export type { CharacterArchetypeEntry, ConservationReport, GenreBaseEntry, LibraryArtifact, LibraryEntry, LibraryHealthReport, LibraryId, PacingPatternEntry, RelationshipEdgeEntry, RelationshipKind, TitleSeedEntry, WorldSampleEntry } from "../memory/asset-library"
export type { NovelSkillHook, NovelSkillStage } from "./novel-skill-hooks"
export { PROMPT_OVERRIDES_VERSION, PROMPT_OVERRIDE_DESCRIPTORS, PROMPT_OVERRIDE_IDS, applyPromptOverride, createEmptyPromptOverridesStore, getPromptOverrideDescriptor, isPromptOverrideId, listPromptOverrideDescriptors, loadPromptOverridesStore, normalizePromptOverridesStore, renderPromptWithVariables, resetPromptOverride, resolvePromptOverrideTemplate, savePromptOverride } from "./prompt-overrides-store"
export type { PromptOverrideDescriptor, PromptOverrideEntry, PromptOverrideId, PromptOverrideRuntimeStatus, PromptOverrideScene, PromptOverrideVariableMeta, PromptOverrideWriteOptions, PromptOverridesStore, PromptTemplateVariables } from "./prompt-overrides-store"
