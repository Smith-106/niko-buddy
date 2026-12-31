/**
 * `state-bridge` 只读规则快照聚合器（从 `state-bridge.ts` 拆分，供 `rules-get` 使用）。
 */

import { isTauri } from "@tauri-apps/api/core"
import {
  EMPTY_BOOK_RULES,
  bookRulesToPromptFragment,
  normalizeBookRules,
  type BookRules,
} from "@/lib/novel/canon"
import {
  buildTwoLayerWritingGovernance,
  type TwoLayerWritingGovernance,
} from "@/lib/novel/planning"
import { resolveChapterLengthSpec } from "@/lib/novel/chapter"
import {
  CHINESE_NOVEL_DE_AI_RULES,
  DE_AI_CATEGORIES,
  DE_AI_SEVERITIES,
  DE_AI_STRUCTURED_RULES,
  HUMANIZER_CAVITY_GUARD,
  SLOP_CLASSIFY_BLOCK_THRESHOLD,
  SLOP_CLASSIFY_WARN_THRESHOLD,
  getGenreBaseline,
  resolveEffectiveDeAiSkill,
} from "@/lib/novel/de-ai"
import { createEmptyStoryCompass, type StoryCompass } from "@/lib/novel/director"
import {
  DOMAIN_STORE_CONTAINER_FILES,
  getActiveForeshadowings,
  loadMergedAuthorGlobalAssetsReadOnly,
  type ForeshadowingStore,
  type MergedAuthorAssetsView,
} from "@/lib/novel/memory"
import { resolveEnabledWritingSkills, type WritingStylePreset, type WritingStyleStore } from "@/lib/novel/skills"
import {
  createDefaultStore,
  getAvoidWords,
  getDefaultUserMemoryPath,
  type UserMemoryStore,
} from "@/lib/user-memory"
import { DEFAULT_NOVEL_CONFIG } from "@/lib/novel-config-defaults"
import { getNovelHostPorts, isNovelHostPortsRegistered } from "@/lib/novel/host-port"
import type { NovelConfig } from "@/stores/wiki-store"
import { logger, toErrorMessage } from "@/lib/utils"

import { loadDeAiSkillConfigReadOnly, loadWritingSkillConfigReadOnly } from "./skills-read-tools"
import {
  RULES_PUBLIC_NOVEL_CONFIG_KEYS,
  RULES_SECTIONS,
  RULES_SECTION_SET,
  projectRoot,
  type RulesSection,
} from "./state-bridge-types"

export function parseRulesSections(raw: unknown): RulesSection[] {
  if (raw === undefined) return [...RULES_SECTIONS]
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`rules-get 的 params.sections 必须是非空数组（合法值：${RULES_SECTIONS.join(", ")}）`)
  }
  const out: RulesSection[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== "string" || !RULES_SECTION_SET.has(item)) {
      throw new Error(`rules-get 不支持的 section：${String(item)}（合法值：${RULES_SECTIONS.join(", ")}）`)
    }
    if (!seen.has(item)) {
      seen.add(item)
      out.push(item as RulesSection)
    }
  }
  return out
}

function projectPublicNovelConfig(novelConfig: NovelConfig): Record<string, string | number | boolean> {
  const source = novelConfig as unknown as Record<string, unknown>
  const nestedFallback: Record<string, unknown> = {
    dialoguePunctuationStyle: novelConfig.typography?.dialoguePunctuationStyle,
    paragraphIndent: novelConfig.typography?.paragraphIndent,
    quoteConvention: novelConfig.typography?.quoteConvention,
    hardInjectEnabled: novelConfig.retrieval?.hardInjectEnabled,
    trustFilterEnabled: novelConfig.retrieval?.trustFilterEnabled,
    dualKbRoutingEnabled: novelConfig.retrieval?.dualKbRoutingEnabled,
  }
  const out: Record<string, string | number | boolean> = {}
  for (const key of RULES_PUBLIC_NOVEL_CONFIG_KEYS) {
    const val = source[key] !== undefined ? source[key] : nestedFallback[key]
    if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
      out[key] = val
    }
  }
  return out
}

async function readEnabledWritingSkillsReadOnly(
  projectPath: string,
  readFileText: (path: string) => Promise<string>,
  options?: { compact?: boolean },
): Promise<Array<{
  id: string
  name: string
  description: string
  kind: string[]
  stages: string[]
  modes: string[]
  content?: string
  contentChars?: number
}>> {
  const compact = options?.compact === true
  const { config } = await loadWritingSkillConfigReadOnly(projectPath, readFileText)
  return resolveEnabledWritingSkills(config).map((skill) =>
    compact
      ? {
          id: skill.id,
          name: skill.name,
          description: skill.description,
          kind: [...skill.kind],
          stages: [...skill.stages],
          modes: [...skill.modes],
          contentChars: skill.content.length,
        }
      : {
          id: skill.id,
          name: skill.name,
          description: skill.description,
          kind: [...skill.kind],
          stages: [...skill.stages],
          modes: [...skill.modes],
          content: skill.content,
        },
  )
}

async function readUserMemoryStoreReadOnly(
  projectPath: string,
  readFileText: (path: string) => Promise<string>,
): Promise<UserMemoryStore> {
  try {
    const raw = await readFileText(getDefaultUserMemoryPath(projectRoot(projectPath)))
    const parsed = JSON.parse(raw) as Partial<UserMemoryStore>
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.preferences)) {
      return createDefaultStore()
    }
    return {
      version: typeof parsed.version === "string" && parsed.version ? parsed.version : "user-memory/1.0",
      preferences: parsed.preferences,
      deAiWeights: parsed.deAiWeights ?? { categoryBoosts: {}, severityThreshold: "medium", genreOverrides: {} },
      reviewCalibration: parsed.reviewCalibration ?? { dimensionWeights: {}, severityDeductions: {} },
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
    }
  } catch (err) {
    logger.warn("mcp:state-bridge-rules", "readUserMemoryStoreReadOnly fallback to default", {
      error: toErrorMessage(err),
    })
    return createDefaultStore()
  }
}

const CHAPTER_LENGTH_POLICY = {
  mode: "recommended_reference" as const,
  enforceUpperCap: false,
  underMinSeverity: "warning" as const,
  overDraftMaxSeverity: "info" as const,
  guidance:
    "targetChars/draftMaxChars 仅为推荐参考字数而非硬性上限，严禁为凑/压字数删改有效剧情；仅低于 minChars 时提醒明显过短未写完。",
} as const

async function collectWritingStyleSection(input: {
  root: string
  projectPath: string
  readFileText: (path: string) => Promise<string>
  publicNovelConfig: Record<string, string | number | boolean>
  genre: string | null
  chapterLengthSpec: ReturnType<typeof resolveChapterLengthSpec>
  compact: boolean
}): Promise<Record<string, unknown>> {
  const { root, projectPath, readFileText, publicNovelConfig, genre, chapterLengthSpec, compact } = input
  const typography = {
    dialoguePunctuationStyle: publicNovelConfig.dialoguePunctuationStyle || null,
    paragraphIndent: publicNovelConfig.paragraphIndent || null,
    quoteConvention: publicNovelConfig.quoteConvention || null,
  }
  const genreBaseline = genre ? (getGenreBaseline(genre) ?? null) : null
  if (compact) {
    const enabledWritingSkills = await readEnabledWritingSkillsReadOnly(projectPath, readFileText, { compact })
    return {
      omittedAsProvidedByPrepareWrite: ["soulDoc", "enabledPreset"],
      genre,
      genreBaseline,
      chapterLengthSpec,
      chapterLengthPolicy: CHAPTER_LENGTH_POLICY,
      typography,
      enabledWritingSkills,
    }
  }

  const [enabledWritingSkills, soulDoc, enabledPreset] = await Promise.all([
    readEnabledWritingSkillsReadOnly(projectPath, readFileText, { compact }),
    readFileText(`${root}/soul.md`).catch((err) => {
      logger.warn("mcp:state-bridge-rules", "soul.md unreadable, fallback to empty", {
        error: toErrorMessage(err),
      })
      return ""
    }),
    readFileText(`${root}/.niko-buddy/writing-style.json`)
      .then((rawStyle): WritingStylePreset | null => {
        const parsedStyle = JSON.parse(rawStyle) as Partial<WritingStyleStore>
        const enabledId = typeof parsedStyle.enabledStyleId === "string" ? parsedStyle.enabledStyleId : null
        const styles = Array.isArray(parsedStyle.styles) ? parsedStyle.styles : []
        return enabledId ? (styles.find((s) => s.id === enabledId) ?? null) : null
      })
      .catch((err): WritingStylePreset | null => {
        logger.warn("mcp:state-bridge-rules", "writing-style.json unreadable, fallback to null", {
          error: toErrorMessage(err),
        })
        return null
      }),
  ])
  return {
    soulDoc,
    enabledPreset,
    genre,
    genreBaseline,
    chapterLengthSpec,
    chapterLengthPolicy: CHAPTER_LENGTH_POLICY,
    typography,
    enabledWritingSkills,
  }
}

async function collectAntiAiSection(
  projectPath: string,
  readFileText: (path: string) => Promise<string>,
  compact: boolean,
): Promise<Record<string, unknown>> {
  const [deAiLoad, userMemoryStore] = await Promise.all([
    loadDeAiSkillConfigReadOnly(projectPath, readFileText),
    readUserMemoryStoreReadOnly(projectPath, readFileText),
  ])
  const effectiveSkill = resolveEffectiveDeAiSkill(deAiLoad.config)
  const antiAiPayload: Record<string, unknown> = {
    effectiveSkill: effectiveSkill
      ? {
          id: effectiveSkill.id,
          name: effectiveSkill.name,
          description: effectiveSkill.description,
          source: effectiveSkill.source,
          content: effectiveSkill.content,
        }
      : null,
    defaultSkillId: deAiLoad.config.defaultSkillId,
    configSource: deAiLoad.source,
    configCorrupt: deAiLoad.corrupt,
    thresholds: {
      slopWarn: SLOP_CLASSIFY_WARN_THRESHOLD,
      slopBlock: SLOP_CLASSIFY_BLOCK_THRESHOLD,
    },
    categories: [...DE_AI_CATEGORIES],
    severities: [...DE_AI_SEVERITIES],
    structuredRuleCount: DE_AI_STRUCTURED_RULES.length,
    cavityGuard: HUMANIZER_CAVITY_GUARD,
    chineseNovelRules: CHINESE_NOVEL_DE_AI_RULES,
    avoidWords: getAvoidWords(userMemoryStore),
  }
  if (!compact) {
    antiAiPayload.structuredRules = DE_AI_STRUCTURED_RULES
  }
  return antiAiPayload
}

async function collectBookRulesSection(
  root: string,
  readFileText: (path: string) => Promise<string>,
): Promise<Record<string, unknown>> {
  let loaded = false
  let rules: BookRules = EMPTY_BOOK_RULES
  try {
    const raw = await readFileText(`${root}/.novel/book-rules.json`)
    const parsed = normalizeBookRules(JSON.parse(raw))
    if (parsed) {
      loaded = true
      rules = parsed
    }
  } catch (err) {
    logger.warn("mcp:state-bridge-rules", "book-rules.json unreadable, fallback to empty", {
      error: toErrorMessage(err),
    })
    loaded = false
    rules = EMPTY_BOOK_RULES
  }
  return {
    loaded,
    rules,
    promptFragment: bookRulesToPromptFragment(rules),
  }
}

async function readActiveForeshadowingsDomainFirst(
  root: string,
  readFileText: (path: string) => Promise<string>,
): Promise<Array<{ id: string; name: string; status: string; plantedChapter: number }>> {
  const toSummary = (raw: Partial<ForeshadowingStore> | null | undefined) => {
    if (!raw || !Array.isArray(raw.items)) return null
    const fsStore: ForeshadowingStore = {
      items: raw.items,
      lastUpdated: typeof raw.lastUpdated === "string" ? raw.lastUpdated : "",
    }
    return getActiveForeshadowings(fsStore).map((item) => ({
      id: item.id,
      name: item.name,
      status: item.status,
      plantedChapter: item.plantedChapter,
    }))
  }

  // #161.3：严格只读走注入的 readFileText——优先读合并域容器 .novel/plot-store.json#foreshadowing，缺失时回退旧单文件。
  try {
    const rawContainer = await readFileText(`${root}/.novel/${DOMAIN_STORE_CONTAINER_FILES.plot}`)
    if (rawContainer && rawContainer.trim()) {
      const parsed = JSON.parse(rawContainer.replace(/^\uFEFF/, "")) as Record<string, unknown>
      const slice = parsed && typeof parsed === "object" ? (parsed.foreshadowing as Partial<ForeshadowingStore> | undefined) : undefined
      const summary = toSummary(slice)
      if (summary) return summary
    }
  } catch (err) {
    logger.warn("mcp:state-bridge-rules", "plot-store.json unreadable, falling back to legacy foreshadowing-tracker", {
      error: toErrorMessage(err),
    })
  }

  try {
    const rawFs = await readFileText(`${root}/.novel/foreshadowing-tracker.json`)
    if (rawFs && rawFs.trim()) {
      const parsedFs = JSON.parse(rawFs.replace(/^\uFEFF/, "")) as Partial<ForeshadowingStore>
      const summary = toSummary(parsedFs)
      if (summary) return summary
    }
  } catch (err) {
    logger.warn("mcp:state-bridge-rules", "foreshadowing-tracker.json unreadable, returning empty", {
      error: toErrorMessage(err),
    })
  }

  return []
}

async function collectPlanningSection(
  root: string,
  readFileText: (path: string) => Promise<string>,
  novelMode: boolean,
  chapterLengthSpec: ReturnType<typeof resolveChapterLengthSpec>,
): Promise<Record<string, unknown>> {
  const [storyCompass, activeForeshadowings] = await Promise.all([
    readFileText(`${root}/.novel/story-compass.json`)
      .then((rawCompass): StoryCompass => {
        const parsedCompass = JSON.parse(rawCompass) as Partial<StoryCompass>
        if (parsedCompass && typeof parsedCompass === "object") {
          return {
            endingDirection: typeof parsedCompass.endingDirection === "string" ? parsedCompass.endingDirection : "",
            openThreads: Array.isArray(parsedCompass.openThreads)
              ? parsedCompass.openThreads.filter((t): t is string => typeof t === "string")
              : [],
            estimatedScale: typeof parsedCompass.estimatedScale === "string" ? parsedCompass.estimatedScale : "",
            finalVolumeDeclared: Boolean(parsedCompass.finalVolumeDeclared),
            ...(typeof parsedCompass.finalVolumeNumber === "number"
              ? { finalVolumeNumber: parsedCompass.finalVolumeNumber }
              : {}),
            lastUpdated: typeof parsedCompass.lastUpdated === "string" ? parsedCompass.lastUpdated : "",
          }
        }
        return createEmptyStoryCompass("")
      })
      .catch((err): StoryCompass => {
        logger.warn("mcp:state-bridge-rules", "story-compass.json unreadable, fallback to empty", {
          error: toErrorMessage(err),
        })
        return createEmptyStoryCompass("")
      }),
    readActiveForeshadowingsDomainFirst(root, readFileText),
  ])

  return {
    novelMode: Boolean(novelMode),
    chapterLengthSpec,
    chapterLengthPolicy: CHAPTER_LENGTH_POLICY,
    storyCompass,
    activeForeshadowings,
  }
}

function assembleTwoLayerGovernance(input: {
  writingStyle?: Record<string, unknown>
  antiAi?: Record<string, unknown>
  bookRules?: Record<string, unknown>
  genre: string | null
  compact: boolean
}): TwoLayerWritingGovernance {
  const preset = input.writingStyle?.enabledPreset as { id?: unknown; name?: unknown } | null | undefined
  const enabledSkills = Array.isArray(input.writingStyle?.enabledWritingSkills)
    ? (input.writingStyle.enabledWritingSkills as Array<{ id?: unknown }>)
        .map((s) => (typeof s?.id === "string" ? s.id : ""))
        .filter(Boolean)
    : []
  const effectiveSkill = input.antiAi?.effectiveSkill as { id?: unknown } | null | undefined
  const thresholds = input.antiAi?.thresholds as { slopWarn: number; slopBlock: number } | undefined
  return buildTwoLayerWritingGovernance({
    bookRules: {
      loaded: input.bookRules?.loaded === true,
      rules: (input.bookRules?.rules as BookRules | undefined) ?? EMPTY_BOOK_RULES,
      promptFragment: typeof input.bookRules?.promptFragment === "string" ? input.bookRules.promptFragment : "",
    },
    deAiGates: {
      loaded: input.antiAi !== undefined,
      configSource: typeof input.antiAi?.configSource === "string" ? input.antiAi.configSource : undefined,
      effectiveSkillId: typeof effectiveSkill?.id === "string" ? effectiveSkill.id : null,
      defaultSkillId: typeof input.antiAi?.defaultSkillId === "string" ? input.antiAi.defaultSkillId : null,
      avoidWords: Array.isArray(input.antiAi?.avoidWords) ? (input.antiAi.avoidWords as string[]) : [],
      structuredRuleCount: typeof input.antiAi?.structuredRuleCount === "number" ? input.antiAi.structuredRuleCount : undefined,
      thresholds,
    },
    writingStyle: {
      loaded: Boolean(preset && typeof preset.id === "string"),
      genre: input.genre,
      enabledPresetId: typeof preset?.id === "string" ? preset.id : null,
      enabledPresetName: typeof preset?.name === "string" ? preset.name : null,
      omittedInCompact: input.compact && input.writingStyle !== undefined,
    },
    writingSkills: {
      loaded: input.writingStyle !== undefined,
      enabledSkillIds: enabledSkills,
    },
  })
}

const USER_ASSET_REF_REL_PATH = ".novel/user-asset-refs.json"

type GlobalAssetRefsFile = Awaited<
  ReturnType<NonNullable<NonNullable<Parameters<typeof loadMergedAuthorGlobalAssetsReadOnly>[1]>["loadRefs"]>>
>

async function resolveOptionalGlobalAssetsBaseDir(explicit?: string): Promise<string | null> {
  if (typeof explicit === "string" && explicit.trim()) return explicit.trim()
  if (typeof process !== "undefined" && process.env) {
    const envDir = process.env.NIKO_BUDDY_GLOBAL_ASSETS_DIR || process.env.USERPROFILE || process.env.HOME
    if (envDir && envDir.trim()) return envDir.trim()
  }
  if (isTauri()) {
    try {
      const { appDataDir } = await import("@tauri-apps/api/path")
      const resolved = await appDataDir()
      if (resolved && resolved.trim()) return resolved.trim()
    } catch (err) {
      logger.warn("mcp:state-bridge-rules", "appDataDir unavailable for globalAssets read-only merge", {
        error: toErrorMessage(err),
      })
    }
  }
  return null
}

function isPlainRecordValue(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function parseUserAssetRefsForRules(raw: string): GlobalAssetRefsFile | null {
  const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""))
  if (!isPlainRecordValue(parsed)) return null
  const assetsRaw = parsed.assets
  if (!Array.isArray(assetsRaw) || assetsRaw.length === 0) return null
  const assets: GlobalAssetRefsFile["assets"] = []
  for (const item of assetsRaw) {
    if (!isPlainRecordValue(item)) continue
    if (
      typeof item.id === "string" && item.id.trim()
      && typeof item.assetPath === "string" && item.assetPath.trim()
      && typeof item.contentHash === "string" && item.contentHash.trim()
      && typeof item.referencedAt === "string"
    ) {
      const kind = item.kind === "skill_bundle" || item.kind === "external_sample" ? item.kind : "other"
      const trustLevel = item.trustLevel === "reviewed" ? "reviewed" : "untrusted"
      assets.push({
        id: item.id.trim(),
        kind,
        assetPath: item.assetPath.trim(),
        contentHash: item.contentHash.trim(),
        trustLevel,
        referencedAt: item.referencedAt,
        ...(typeof item.origin === "string" && item.origin.trim() ? { origin: item.origin.trim() } : {}),
      })
    }
  }
  return assets.length > 0 ? { schemaVersion: 1, assets } : null
}

async function collectGlobalAssetsReadOnly(
  projectPath: string,
  root: string,
  readFileText: (path: string) => Promise<string>,
  options?: { compact?: boolean; globalBaseDir?: string },
): Promise<MergedAuthorAssetsView | Record<string, unknown> | null> {
  let refsFile: GlobalAssetRefsFile | null = null
  try {
    const rawRefs = await readFileText(`${root}/${USER_ASSET_REF_REL_PATH}`)
    if (rawRefs && rawRefs.trim()) {
      refsFile = parseUserAssetRefsForRules(rawRefs)
    }
  } catch (err) {
    logger.warn("mcp:state-bridge-rules", "user-asset-refs.json unreadable, skipping globalAssets merge", {
      error: toErrorMessage(err),
    })
    return null
  }
  if (!refsFile || refsFile.assets.length === 0) return null

  const globalBaseDir = await resolveOptionalGlobalAssetsBaseDir(options?.globalBaseDir)
  if (!globalBaseDir) return null

  try {
    const merged = await loadMergedAuthorGlobalAssetsReadOnly(
      { projectPath, globalBaseDir },
      {
        readFile: readFileText,
        loadRefs: async () => refsFile,
      },
    )
    const hasContent =
      merged.loadedAssetIds.length > 0
      || merged.warnings.length > 0
      || merged.antiAiLexicon.slopWords.length > 0
      || merged.antiAiLexicon.avoidPatterns.length > 0
      || merged.authorityDictionary.length > 0
      || merged.sharedWorldBible.length > 0
    if (!hasContent) return null
    if (options?.compact === true) {
      return {
        readOnly: true,
        loadedAssetIds: merged.loadedAssetIds,
        counts: {
          slopWords: merged.antiAiLexicon.slopWords.length,
          avoidPatterns: merged.antiAiLexicon.avoidPatterns.length,
          authorityTerms: merged.authorityDictionary.length,
          worldBibleEntries: merged.sharedWorldBible.length,
        },
        warnings: merged.warnings,
      }
    }
    return merged
  } catch (err) {
    logger.warn("mcp:state-bridge-rules", "loadMergedAuthorGlobalAssetsReadOnly failed, skipping globalAssets", {
      error: toErrorMessage(err),
    })
    return null
  }
}

export async function collectRulesSnapshotReadOnly(
  projectPath: string,
  sections: readonly RulesSection[],
  readFileText: (path: string) => Promise<string>,
  options?: { compact?: boolean; globalBaseDir?: string },
): Promise<Record<string, unknown>> {
  const compact = options?.compact === true
  const root = projectRoot(projectPath)
  const state = isNovelHostPortsRegistered() ? getNovelHostPorts().wikiStore?.getState() : undefined
  // 严格标量白名单：严禁 spread novelConfig / llmConfig / providerConfigs / 任何凭据字段。
  const publicNovelConfig = projectPublicNovelConfig(state?.novelConfig ?? DEFAULT_NOVEL_CONFIG)
  const genre = typeof publicNovelConfig.genre === "string" && publicNovelConfig.genre.trim()
    ? publicNovelConfig.genre.trim()
    : null
  const chapterLengthSpec = resolveChapterLengthSpec(
    typeof publicNovelConfig.chapterTargetChars === "number" ? publicNovelConfig.chapterTargetChars : undefined,
  )

  const out: Record<string, unknown> = {
    projectPath,
    sections: [...sections],
    publicNovelConfig,
  }

  const wanted = new Set<RulesSection>(sections)
  if (compact) {
    out.compact = true
    out.omittedAsProvidedByPrepareWrite = wanted.has("writingStyle")
      ? ["soulDoc", "enabledPreset"]
      : []
  }

  const [writingStyle, antiAi, bookRules, planning, globalAssets] = await Promise.all([
    wanted.has("writingStyle")
      ? collectWritingStyleSection({
          root,
          projectPath,
          readFileText,
          publicNovelConfig,
          genre,
          chapterLengthSpec,
          compact,
        })
      : Promise.resolve(undefined),
    wanted.has("antiAi")
      ? collectAntiAiSection(projectPath, readFileText, compact)
      : Promise.resolve(undefined),
    wanted.has("bookRules")
      ? collectBookRulesSection(root, readFileText)
      : Promise.resolve(undefined),
    wanted.has("planning")
      ? collectPlanningSection(root, readFileText, state?.novelMode ?? false, chapterLengthSpec)
      : Promise.resolve(undefined),
    collectGlobalAssetsReadOnly(projectPath, root, readFileText, options),
  ])

  if (writingStyle !== undefined) out.writingStyle = writingStyle
  if (antiAi !== undefined) out.antiAi = antiAi
  if (bookRules !== undefined) out.bookRules = bookRules
  if (planning !== undefined) out.planning = planning
  if (globalAssets !== null) out.globalAssets = globalAssets
  out.twoLayerGovernance = assembleTwoLayerGovernance({
    writingStyle,
    antiAi,
    bookRules,
    genre,
    compact,
  })

  return out
}
