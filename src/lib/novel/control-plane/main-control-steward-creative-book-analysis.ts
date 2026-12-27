// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * 拆书与风格学习零 LLM 读写处理器（Issue #59）。
 *
 * 供 `research_creative_studio` 与外部 MCP 工具共用：
 * 1. `read_book_analysis_chapters` (Read): 分页读取已切分拆书章节正文与零 LLM 微节奏/24 维统计；
 * 2. `compare_book_analyses` (Read): 2–10 本拆书零 LLM 横向对比矩阵（可选融合脱敏赛道预设）；
 * 3. `import_book_analysis_artifacts` (Project write): 校验并原子导入外部 Agent 精拆产物（style/structure/characters）；
 * 4. `upsert_writing_style_preset` (Project write): 加锁安全写入/更新项目风格库并可选激活。
 */

import { readFile, writeFileAtomic } from "@/commands/fs"
import { joinPath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { loadChapterList, loadMetadata } from "../book-analysis/analysis-engine"
import {
  buildBookBenchmarkMatrix,
  fuseBenchmarkToStylePreset,
  type BenchmarkBookInput,
} from "../book-analysis/benchmark-matrix"
import { stableCharacterId } from "../book-analysis/character-recognition-engine"
import { loadBookAnalysisLibraryState } from "../book-analysis/library-state"
import {
  analyzeChapterMicroRhythmDeterministic,
  structureProfileToMarkdown,
} from "../book-analysis/story-structure-engine"
import {
  deriveDeterministicVoiceStyleGuide,
  styleProfileToMarkdown,
} from "../book-analysis/style-extraction-engine"
import type { BookStructureProfile, BookStyleProfile, ExtractedCharacter } from "../book-analysis/types"
import { evaluateStyleDimensions24 } from "../de-ai/style-dual-mode"
import { withProjectLock } from "../novel-locks"
import {
  loadWritingStyleStore,
  setEnabledWritingStyle,
  upsertWritingStylePreset,
  type WritingStyleProfilePatch,
} from "../skills/writing-style-store"
import { formatMainControlMcpOutput } from "./main-control-mcp-tools-shared"
import { tryStewardBumpDataVersion } from "./main-control-steward-policy"

const LOG_SCOPE = "steward-creative-book-analysis"
const SAFE_BOOK_ID_RE = /^[A-Za-z0-9._-]{1,120}$/
const MAX_CHAPTERS_PER_READ = 20
const MAX_IMPORT_CHARACTERS = 50

function isSafeBookId(id: string): boolean {
  return SAFE_BOOK_ID_RE.test(id) && id !== "." && id !== ".." && !id.includes("..")
}

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function asPositiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) return undefined
  return value
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function stripFrontmatter(raw: string): string {
  return raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim()
}

function normalizeVoiceStyleGuideInput(
  raw: unknown,
  sampleJoined: string,
): BookStyleProfile["voiceStyleGuide"] {
  const rec = asRecord(raw)
  if (rec) {
    const punctuationStyle = typeof rec.punctuationStyle === "string" ? rec.punctuationStyle.trim() : ""
    const paragraphStyle = typeof rec.paragraphStyle === "string" ? rec.paragraphStyle.trim() : ""
    const dialogueTagStyle = typeof rec.dialogueTagStyle === "string" ? rec.dialogueTagStyle.trim() : ""
    if (punctuationStyle || paragraphStyle || dialogueTagStyle) {
      return { punctuationStyle, paragraphStyle, dialogueTagStyle }
    }
  }
  if (typeof raw === "string" && raw.trim()) {
    return { punctuationStyle: raw.trim(), paragraphStyle: "", dialogueTagStyle: "" }
  }
  return sampleJoined ? deriveDeterministicVoiceStyleGuide(sampleJoined) : undefined
}

function normalizeImportedStyleProfile(raw: Record<string, unknown>): BookStyleProfile {
  const str = (k: string, fallback = "") => (typeof raw[k] === "string" ? (raw[k] as string).trim() : fallback)
  const samples = Array.isArray(raw.samples)
    ? raw.samples.filter((s): s is string => typeof s === "string" && s.trim().length > 0).slice(0, 12)
    : []
  const sampleJoined = samples.join("\n\n")
  const dimensions24 =
    raw.dimensions24 && typeof raw.dimensions24 === "object" && "metrics" in raw.dimensions24
      ? (raw.dimensions24 as BookStyleProfile["dimensions24"])
      : sampleJoined
        ? evaluateStyleDimensions24(sampleJoined)
        : undefined
  const voiceStyleGuide = normalizeVoiceStyleGuideInput(raw.voiceStyleGuide, sampleJoined)
  return {
    schemaVersion: 1,
    generatedAt: Date.now(),
    sampledChapterIds: Array.isArray(raw.sampledChapterIds)
      ? raw.sampledChapterIds.filter((s): s is string => typeof s === "string")
      : [],
    narrativeVoice: str("narrativeVoice"),
    sentenceStyle: str("sentenceStyle"),
    dialogueStyle: str("dialogueStyle"),
    narrativeDensity: str("narrativeDensity"),
    descriptionWeight: str("descriptionWeight"),
    emotionRendering: str("emotionRendering"),
    rhetoricDensity: str("rhetoricDensity"),
    transitionStyle: str("transitionStyle"),
    thematicHabits: str("thematicHabits"),
    samples,
    constitution: str("constitution"),
    ...(voiceStyleGuide ? { voiceStyleGuide } : {}),
    ...(dimensions24 ? { dimensions24 } : {}),
    ...(raw.dualModeSamples && typeof raw.dualModeSamples === "object"
      ? { dualModeSamples: raw.dualModeSamples as BookStyleProfile["dualModeSamples"] }
      : {}),
  }
}

function normalizeImportedStructureProfile(raw: Record<string, unknown>): BookStructureProfile | null {
  const beats = Array.isArray(raw.chapterBeats) ? raw.chapterBeats : null
  const goldenThree = asRecord(raw.goldenThree)
  const worldview = asRecord(raw.worldviewGoldfinger)
  if (!beats || !goldenThree || !worldview) return null
  return {
    ...(raw as unknown as BookStructureProfile),
    schemaVersion: 1,
    generatedAt: typeof raw.generatedAt === "number" ? raw.generatedAt : Date.now(),
  }
}

const VALID_CHAR_CATEGORIES: ReadonlySet<string> = new Set(["protagonist", "antagonist", "supporting", "minor"])

function normalizeImportedCharacter(raw: Record<string, unknown>, bookTitle: string): ExtractedCharacter | null {
  const name = asTrimmedString(raw.name)
  if (!name) return null
  const idRaw = asTrimmedString(raw.id)
  const id = idRaw && isSafeBookId(idRaw) ? idRaw : stableCharacterId(name, bookTitle)
  const rawCat = asTrimmedString(raw.category) ?? ""
  const category: ExtractedCharacter["category"] = VALID_CHAR_CATEGORIES.has(rawCat)
    ? (rawCat as ExtractedCharacter["category"])
    : "supporting"
  const strField = (k: string) => (typeof raw[k] === "string" ? (raw[k] as string) : "")
  const sixDim = asRecord(raw.sixDimensionResearch)
  return {
    id,
    name,
    aliases: Array.isArray(raw.aliases) ? raw.aliases.filter((a): a is string => typeof a === "string") : [],
    importance: typeof raw.importance === "number" && Number.isFinite(raw.importance) ? raw.importance : 5,
    category,
    firstAppearance: asPositiveInt(raw.firstAppearance) ?? 1,
    lastAppearance: asPositiveInt(raw.lastAppearance) ?? 1,
    appearanceCount: asPositiveInt(raw.appearanceCount) ?? 1,
    description: strField("description"),
    personality: strField("personality"),
    speechStyle: strField("speechStyle"),
    relationships: Array.isArray(raw.relationships) ? (raw.relationships as ExtractedCharacter["relationships"]) : [],
    keyEvents: Array.isArray(raw.keyEvents) ? (raw.keyEvents as ExtractedCharacter["keyEvents"]) : [],
    ...(sixDim ? { sixDimensionResearch: sixDim as unknown as ExtractedCharacter["sixDimensionResearch"] } : {}),
  }
}

/** 统一分发 4 项拆书扩展零 LLM 动作（降低主分发函数圈复杂度）。 */
export function dispatchBookAnalysisExtensionAction(
  projectPath: string,
  action: string,
  params: Record<string, unknown>,
  bumpDataVersion?: () => void,
): Promise<string> | null {
  switch (action) {
    case "read_book_analysis_chapters":
      return handleReadBookAnalysisChapters(projectPath, params)
    case "compare_book_analyses":
      return handleCompareBookAnalyses(projectPath, params)
    case "import_book_analysis_artifacts":
      return handleImportBookAnalysisArtifacts(projectPath, params, bumpDataVersion)
    case "upsert_writing_style_preset":
      return handleUpsertWritingStylePreset(projectPath, params, bumpDataVersion)
    default:
      return null
  }
}

/** 1. 分页读取已切分拆书章节与零 LLM 统计（read_book_analysis_chapters）。 */
export async function handleReadBookAnalysisChapters(
  projectPath: string,
  params: Record<string, unknown>,
): Promise<string> {
  const bookId = asTrimmedString(params.bookId)
  if (!bookId || !isSafeBookId(bookId)) {
    return "错误：read_book_analysis_chapters 需要合法单层 bookId（禁止路径穿越）。"
  }
  const startChapter = asPositiveInt(params.startChapter) ?? 1
  const requestedEnd = asPositiveInt(params.endChapter) ?? startChapter + 4
  const endChapter = Math.min(requestedEnd, startChapter + MAX_CHAPTERS_PER_READ - 1)
  if (endChapter < startChapter) {
    return "错误：endChapter 不得小于 startChapter。"
  }
  const includeMetrics = params.includeMetrics !== false
  const rawMaxChars = asPositiveInt(params.maxCharsPerChapter) ?? 6000
  const maxCharsPerChapter = Math.max(200, Math.min(24000, rawMaxChars))

  const bookPath = joinPath(projectPath, "book-analysis", bookId)
  const [metadata, allChapters] = await Promise.all([
    loadMetadata(bookPath),
    loadChapterList(bookPath),
  ])
  if (allChapters.length === 0) {
    return `错误：拆书作品「${bookId}」无已切分章节。`
  }

  const slice = allChapters.filter((ch) => ch.order >= startChapter && ch.order <= endChapter)
  const items: Array<Record<string, unknown>> = []
  const metricCorpus: string[] = []

  for (const ch of slice) {
    const raw = await readFile(joinPath(bookPath, "chapters", `${ch.chapterId}.md`)).catch((err) => {
      logger.warn(LOG_SCOPE, "Failed to read split book analysis chapter", {
        bookId,
        chapterId: ch.chapterId,
        error: toErrorMessage(err),
      })
      return null
    })
    if (raw === null) continue
    const body = stripFrontmatter(raw)
    const truncated = body.length > maxCharsPerChapter
    const content = truncated ? body.slice(0, maxCharsPerChapter) : body
    if (includeMetrics && body) metricCorpus.push(body)
    items.push({
      chapterId: ch.chapterId,
      chapterNumber: ch.order,
      title: ch.title,
      charCount: body.replace(/\s+/g, "").length,
      truncated,
      content,
      ...(includeMetrics
        ? { microRhythm: analyzeChapterMicroRhythmDeterministic(ch.order, ch.title, body, ch.chapterId) }
        : {}),
    })
  }

  const aggregateDimensions24 =
    includeMetrics && metricCorpus.length > 0
      ? evaluateStyleDimensions24(metricCorpus.join("\n\n"))
      : null

  return formatMainControlMcpOutput({
    ok: true,
    action: "read_book_analysis_chapters",
    bookId,
    bookTitle: metadata?.title ?? bookId,
    totalChapters: allChapters.length,
    range: { startChapter, endChapter },
    returnedCount: items.length,
    chapters: items,
    ...(aggregateDimensions24 ? { aggregateDimensions24 } : {}),
    meta: { readOnly: true, llmCalls: 0, diskWrites: 0 },
  })
}

/** 2. 多书零 LLM 横向对比矩阵（compare_book_analyses）。 */
export async function handleCompareBookAnalyses(
  projectPath: string,
  params: Record<string, unknown>,
): Promise<string> {
  const rawBookIds = Array.isArray(params.bookIds)
    ? params.bookIds.filter((x): x is string => typeof x === "string" && isSafeBookId(x.trim())).map((x) => x.trim())
    : []
  const uniqueIds = Array.from(new Set(rawBookIds)).slice(0, 10)
  if (uniqueIds.length < 2) {
    return "错误：compare_book_analyses 至少需要提供 2 个合法 bookId。"
  }

  const lib = await loadBookAnalysisLibraryState(projectPath)
  const byId = new Map(lib.books.map((b) => [b.id, b]))
  const inputs: BenchmarkBookInput[] = []
  const missingBookIds: string[] = []

  for (const id of uniqueIds) {
    const found = byId.get(id)
    if (!found) {
      missingBookIds.push(id)
      continue
    }
    inputs.push({
      bookId: found.id,
      title: found.metadata.title,
      styleProfile: found.styleProfile,
      structureProfile: found.structureProfile,
    })
  }
  if (inputs.length < 2) {
    return `错误：拆书库中仅找到 ${inputs.length} 本有效作品，至少需要 2 本进行对比（缺失：${missingBookIds.join(", ")}）。`
  }

  const matrix = buildBookBenchmarkMatrix(inputs)
  const includeFusedPreset = params.includeFusedPreset === true
  const trackLabel = asTrimmedString(params.trackLabel)
  const fusedStyleProfile = includeFusedPreset
    ? fuseBenchmarkToStylePreset(matrix, { trackLabel })
    : undefined

  return formatMainControlMcpOutput({
    ok: true,
    action: "compare_book_analyses",
    missingBookIds,
    matrix,
    ...(fusedStyleProfile ? { fusedStyleProfile } : {}),
    meta: { readOnly: true, llmCalls: 0, diskWrites: 0 },
  })
}

/** 3. 导入外部 Agent 精拆产物（import_book_analysis_artifacts）。 */
export async function handleImportBookAnalysisArtifacts(
  projectPath: string,
  params: Record<string, unknown>,
  bumpDataVersion?: () => void,
): Promise<string> {
  const bookId = asTrimmedString(params.bookId)
  if (!bookId || !isSafeBookId(bookId)) {
    return "错误：import_book_analysis_artifacts 需要合法单层 bookId（禁止路径穿越）。"
  }
  const styleRaw = asRecord(params.styleProfile)
  const structureRaw = asRecord(params.structureProfile)
  const rawChars = Array.isArray(params.characters) ? params.characters.slice(0, MAX_IMPORT_CHARACTERS) : null
  if (!styleRaw && !structureRaw && (!rawChars || rawChars.length === 0)) {
    return "错误：import_book_analysis_artifacts 至少需提供 styleProfile、structureProfile 或 characters 之一。"
  }

  const bookPath = joinPath(projectPath, "book-analysis", bookId)
  const writtenFiles: string[] = []
  let importedCharacterCount = 0

  await withProjectLock(`book-analysis:${projectPath}:${bookId}`, async () => {
    const existingMeta = await loadMetadata(bookPath)
    const bookTitle = asTrimmedString(params.bookTitle) ?? existingMeta?.title ?? bookId
    if (!existingMeta) {
      const meta = {
        bookId,
        title: bookTitle,
        totalChapters: 0,
        totalWords: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      await writeFileAtomic(joinPath(bookPath, "metadata.json"), JSON.stringify(meta, null, 2))
      writtenFiles.push("metadata.json")
    }

    if (styleRaw) {
      const normalizedStyle = normalizeImportedStyleProfile(styleRaw)
      await writeFileAtomic(joinPath(bookPath, "style-profile.json"), JSON.stringify(normalizedStyle, null, 2))
      await writeFileAtomic(joinPath(bookPath, "style.md"), styleProfileToMarkdown(normalizedStyle, bookTitle))
      writtenFiles.push("style-profile.json", "style.md")
    }

    if (structureRaw) {
      const normalizedStructure = normalizeImportedStructureProfile(structureRaw)
      if (!normalizedStructure) {
        throw new Error("structureProfile 缺少必填字段（chapterBeats / goldenThree / worldviewGoldfinger）")
      }
      await writeFileAtomic(joinPath(bookPath, "structure-profile.json"), JSON.stringify(normalizedStructure, null, 2))
      await writeFileAtomic(joinPath(bookPath, "structure.md"), structureProfileToMarkdown(normalizedStructure, bookTitle))
      writtenFiles.push("structure-profile.json", "structure.md")
    }

    if (rawChars && rawChars.length > 0) {
      for (const item of rawChars) {
        const rec = asRecord(item)
        if (!rec) continue
        const normalizedChar = normalizeImportedCharacter(rec, bookTitle)
        if (!normalizedChar) continue
        await writeFileAtomic(
          joinPath(bookPath, "characters", `${normalizedChar.id}.json`),
          JSON.stringify(normalizedChar, null, 2),
        )
        importedCharacterCount += 1
      }
      if (importedCharacterCount > 0) {
        writtenFiles.push(`characters/*.json (${importedCharacterCount})`)
      }
    }
  })

  tryStewardBumpDataVersion(LOG_SCOPE, bumpDataVersion)
  return formatMainControlMcpOutput({
    ok: true,
    action: "import_book_analysis_artifacts",
    bookId,
    writtenFiles,
    importedCharacterCount,
    meta: { llmCalls: 0 },
  })
}

/** 4. 加锁写入/更新项目风格库预设并可选激活（upsert_writing_style_preset）。 */
export async function handleUpsertWritingStylePreset(
  projectPath: string,
  params: Record<string, unknown>,
  bumpDataVersion?: () => void,
): Promise<string> {
  const name = asTrimmedString(params.name)
  if (!name) {
    return "错误：upsert_writing_style_preset 必须提供非空 `name`。"
  }
  const profileRec = asRecord(params.profile)
  if (!profileRec) {
    return "错误：upsert_writing_style_preset 必须提供对象 `profile`。"
  }
  const sourceBook = asTrimmedString(params.sourceBook) ?? name
  const enable = params.enable === true

  const normalizedProfile = normalizeImportedStyleProfile(profileRec)
  const patch: WritingStyleProfilePatch = {
    narrativeVoice: normalizedProfile.narrativeVoice,
    sentenceStyle: normalizedProfile.sentenceStyle,
    dialogueStyle: normalizedProfile.dialogueStyle,
    narrativeDensity: normalizedProfile.narrativeDensity,
    descriptionWeight: normalizedProfile.descriptionWeight,
    emotionRendering: normalizedProfile.emotionRendering,
    rhetoricDensity: normalizedProfile.rhetoricDensity,
    transitionStyle: normalizedProfile.transitionStyle,
    thematicHabits: normalizedProfile.thematicHabits,
    samples: normalizedProfile.samples,
    constitution: normalizedProfile.constitution,
    voiceStyleGuide: normalizedProfile.voiceStyleGuide,
    dimensions24: normalizedProfile.dimensions24,
    dualModeSamples: normalizedProfile.dualModeSamples,
  }

  const saved = await upsertWritingStylePreset(projectPath, {
    name,
    sourceBook,
    profile: normalizedProfile,
  })
  const store = enable
    ? await setEnabledWritingStyle(projectPath, saved.id)
    : await loadWritingStyleStore(projectPath)

  tryStewardBumpDataVersion(LOG_SCOPE, bumpDataVersion)
  return formatMainControlMcpOutput({
    ok: true,
    action: "upsert_writing_style_preset",
    presetId: saved.id,
    name: saved.name,
    sourceBook: saved.sourceBook,
    enabled: store.enabledStyleId === saved.id,
    enabledStyleId: store.enabledStyleId,
    hasDimensions24: Boolean(patch.dimensions24),
    hasVoiceStyleGuide: Boolean(patch.voiceStyleGuide),
    totalPresets: store.styles.length,
    meta: { llmCalls: 0 },
  })
}
