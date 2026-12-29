/**
 * 作品文风预设的项目级启用态 + 生成注入（feature/book-style-extraction）
 *
 * 镜像 character-aura 的 store 范式：存盘在 <projectPath>/.niko-buddy/writing-style.json。
 * 启用某个文风后，buildWritingStyleContext() 把"风格宪法 + 代表样本"拼成注入文本，
 * 由 context-engine 的 readWritingStyle 接入 contextPack.writingStyle，
 * 经 contextPackToPrompt 流向普通对话与深度生成各阶段（含缓存前缀）。
 *
 * 红线：只注入蒸馏后的宪法 + 少量短样本，绝不注入整本原文。
 */
import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import type { BookStyleProfile } from "../book-analysis/types"
import type { DualModeExemplarPair, StyleDimensions24Report } from "../de-ai/style-dual-mode"
import type { StyleExemplar } from "../de-ai/style-exemplars-loader"
import { withProjectLock } from "../novel-locks"

export interface WritingStylePreset {
  id: string
  name: string
  sourceBook: string
  profile: BookStyleProfile
  createdAt: number
  updatedAt: number
}

export interface WritingStyleStore {
  version: 1
  enabledStyleId: string | null
  styles: WritingStylePreset[]
}

export interface WritingStyleVoiceGuide {
  punctuationStyle: string
  paragraphStyle: string
  dialogueTagStyle: string
}

export interface WritingStyleProfilePatch extends Partial<Omit<BookStyleProfile, "voiceStyleGuide">> {
  voiceStyleGuide?: Partial<WritingStyleVoiceGuide>
}

export interface CreateWritingStylePresetInput {
  name: string
  sourceBook?: string
  profile?: WritingStyleProfilePatch
}

export interface UpdateWritingStylePresetPatch {
  name?: string
  sourceBook?: string
  profile?: WritingStyleProfilePatch
}

export interface BuildWritingStyleContextOptions {
  includeSamples?: boolean
  constitutionCharLimit?: number
  samplesCharLimit?: number
}

const DEFAULT_CONSTITUTION_LIMIT = 1200
const DEFAULT_SAMPLES_LIMIT = 2500
const OBJECT_TO_STRING_RE = /^\[object\s+[^\]]+\]$/i

export interface WritingStyleCorruptedPresetDetail {
  presetId: string
  presetName: string
  objectStringCount: number
  nonStringCount: number
  blankStringCount: number
  totalCorruptedSamples: number
}

export interface WritingStyleCorruptionReport {
  exists: boolean
  corrupted: boolean
  parseError: string | null
  corruptedSampleCount: number
  affectedPresets: WritingStyleCorruptedPresetDetail[]
  repairHint?: string
}

function storePath(projectPath: string): string {
  return `${normalizePath(projectPath)}/.niko-buddy/writing-style.json`
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function isValidPersistedStyleSample(item: unknown): item is string {
  if (typeof item !== "string") return false
  const trimmed = item.trim()
  return trimmed.length > 0 && !OBJECT_TO_STRING_RE.test(trimmed)
}

/**
 * Issue #94：校验并规范化写入 `profile.samples` 的单条文风样本。
 * 接受非空字符串或包含非空 `.text` 字符串字段的对象；拒绝空串、`"[object Object]"` 或非法对象，
 * 抛出带 `INVALID_PARAMS` 前缀的结构化错误，禁止静默 `String(sample)` 污染持久化文件。
 */
export function normalizeStyleSampleForWrite(sample: unknown, index?: number): string {
  const pos = index !== undefined ? `samples[${index}]` : "sample"
  let rawText: string | null = null
  if (typeof sample === "string") {
    rawText = sample
  } else if (isPlainRecord(sample) && typeof sample.text === "string") {
    rawText = sample.text
  }
  if (rawText === null) {
    throw new Error(
      `INVALID_PARAMS: 文风样本 ${pos} 必须是非空字符串或包含非空 text 字段的对象，已拒绝写入`,
    )
  }
  const trimmed = rawText.trim()
  if (!trimmed) {
    throw new Error(`INVALID_PARAMS: 文风样本 ${pos} 不能为空白字符串，已拒绝写入`)
  }
  if (OBJECT_TO_STRING_RE.test(trimmed)) {
    throw new Error(
      `INVALID_PARAMS: 文风样本 ${pos} 检测到 "${trimmed}" 序列化污染，请传入纯文本字符串或 { text } 对象`,
    )
  }
  return trimmed
}

function sanitizeSamplesForUpsert(samples: readonly unknown[]): string[] {
  const out: string[] = []
  for (let i = 0; i < samples.length; i += 1) {
    const item = samples[i]
    if (typeof item === "string" && item.trim().length === 0) continue
    out.push(normalizeStyleSampleForWrite(item, i))
  }
  return out
}

function readNonEmptyPresetField(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback
}

function inspectSingleStylePresetCorruption(item: unknown): WritingStyleCorruptedPresetDetail | null {
  if (!isPlainRecord(item)) return null
  const profile = isPlainRecord(item.profile) ? item.profile : null
  const rawSamples = profile && Array.isArray(profile.samples) ? profile.samples : []
  let objectStringCount = 0
  let nonStringCount = 0
  let blankStringCount = 0
  for (const sample of rawSamples) {
    if (typeof sample !== "string") {
      nonStringCount += 1
    } else if (sample.trim().length === 0) {
      blankStringCount += 1
    } else if (OBJECT_TO_STRING_RE.test(sample.trim())) {
      objectStringCount += 1
    }
  }
  const total = objectStringCount + nonStringCount + blankStringCount
  if (total === 0) return null
  const presetId = readNonEmptyPresetField(item.id, "<unknown>")
  const presetName = readNonEmptyPresetField(item.name, presetId)
  return {
    presetId,
    presetName,
    objectStringCount,
    nonStringCount,
    blankStringCount,
    totalCorruptedSamples: total,
  }
}

/**
 * Issue #94：在 `loadWritingStyleStore` 清洗前直接只读检查原始 `writing-style.json`，
 * 识别 `"[object Object]"`、非字符串元素、空白字符串或 JSON 解析损坏。
 */
export async function inspectWritingStyleCorruption(
  projectPath: string,
): Promise<WritingStyleCorruptionReport> {
  const trimmedProjectPath = projectPath.trim()
  if (!trimmedProjectPath) {
    return {
      exists: false,
      corrupted: false,
      parseError: null,
      corruptedSampleCount: 0,
      affectedPresets: [],
    }
  }
  let raw: string
  try {
    raw = await readFile(storePath(trimmedProjectPath))
  } catch (err) {
    if (isFileNotFoundError(err)) {
      return {
        exists: false,
        corrupted: false,
        parseError: null,
        corruptedSampleCount: 0,
        affectedPresets: [],
      }
    }
    return {
      exists: true,
      corrupted: true,
      parseError: toErrorMessage(err),
      corruptedSampleCount: 0,
      affectedPresets: [],
      repairHint: "请检查 .niko-buddy/writing-style.json 文件读写权限或内容完整性。",
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown
  } catch (err) {
    return {
      exists: true,
      corrupted: true,
      parseError: toErrorMessage(err),
      corruptedSampleCount: 0,
      affectedPresets: [],
      repairHint: "writing-style.json JSON 语法损坏，请修复或重新导入文风预设。",
    }
  }

  if (!isPlainRecord(parsed) || !Array.isArray(parsed.styles)) {
    return {
      exists: true,
      corrupted: true,
      parseError: "styles 字段缺失或非数组",
      corruptedSampleCount: 0,
      affectedPresets: [],
      repairHint: "writing-style.json 根结构异常，请修复 styles 数组。",
    }
  }

  const affectedPresets: WritingStyleCorruptedPresetDetail[] = []
  let corruptedSampleCount = 0

  for (const item of parsed.styles) {
    const detail = inspectSingleStylePresetCorruption(item)
    if (detail) {
      corruptedSampleCount += detail.totalCorruptedSamples
      affectedPresets.push(detail)
    }
  }

  const corrupted = corruptedSampleCount > 0
  return {
    exists: true,
    corrupted,
    parseError: null,
    corruptedSampleCount,
    affectedPresets,
    ...(corrupted
      ? {
          repairHint:
            "检测到 writing-style.json 含 [object Object]/非法/空白样段污染；请通过 update_style_config 或重新提取纯文本样本覆盖修复。",
        }
      : {}),
  }
}

function sanitizeDimensions24(raw: unknown): StyleDimensions24Report | undefined {
  if (!isPlainRecord(raw)) return undefined
  if (raw.dimensionCount !== 24 || !isPlainRecord(raw.metrics) || !Array.isArray(raw.dimensions)) {
    return undefined
  }
  return raw as unknown as StyleDimensions24Report
}

function sanitizeDualModeSamples(raw: unknown): DualModeExemplarPair | undefined {
  if (!isPlainRecord(raw)) return undefined
  if (!Array.isArray(raw.colloquialShortBeat) || !Array.isArray(raw.narrativeLongSentence)) {
    return undefined
  }
  return {
    colloquialShortBeat: raw.colloquialShortBeat as DualModeExemplarPair["colloquialShortBeat"],
    narrativeLongSentence: raw.narrativeLongSentence as DualModeExemplarPair["narrativeLongSentence"],
    paired: Array.isArray(raw.paired) ? (raw.paired as DualModeExemplarPair["paired"]) : [],
    hasCompletePair: Boolean(raw.hasCompletePair),
  }
}

function sanitizeBookStyleProfile(raw: unknown): BookStyleProfile {
  const rec = isPlainRecord(raw) ? raw : {}
  const base = createDefaultProfile(
    typeof rec.generatedAt === "number" && Number.isFinite(rec.generatedAt) ? rec.generatedAt : 0,
  )
  const sanitized: BookStyleProfile = {
    ...base,
    sampledChapterIds: Array.isArray(rec.sampledChapterIds)
      ? rec.sampledChapterIds.filter((item): item is string => typeof item === "string")
      : [],
    samples: Array.isArray(rec.samples)
      ? rec.samples.filter(isValidPersistedStyleSample)
      : [],
  }
  for (const field of PROFILE_TEXT_FIELDS) {
    const value = rec[field]
    sanitized[field] = typeof value === "string" ? value : ""
  }
  if (isPlainRecord(rec.voiceStyleGuide)) {
    sanitized.voiceStyleGuide = {
      punctuationStyle: typeof rec.voiceStyleGuide.punctuationStyle === "string" ? rec.voiceStyleGuide.punctuationStyle : "",
      paragraphStyle: typeof rec.voiceStyleGuide.paragraphStyle === "string" ? rec.voiceStyleGuide.paragraphStyle : "",
      dialogueTagStyle: typeof rec.voiceStyleGuide.dialogueTagStyle === "string" ? rec.voiceStyleGuide.dialogueTagStyle : "",
    }
  }
  const dimensions24 = sanitizeDimensions24(rec.dimensions24)
  if (dimensions24) sanitized.dimensions24 = dimensions24
  const dualModeSamples = sanitizeDualModeSamples(rec.dualModeSamples)
  if (dualModeSamples) sanitized.dualModeSamples = dualModeSamples
  return sanitized
}

function sanitizeWritingStylePreset(raw: unknown): WritingStylePreset | null {
  if (!isPlainRecord(raw)) return null
  const id = typeof raw.id === "string" ? raw.id.trim() : ""
  if (!id) return null
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name : id
  const sourceBook = typeof raw.sourceBook === "string" ? raw.sourceBook : ""
  const createdAt = typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt) ? raw.createdAt : 0
  const updatedAt = typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0
  return {
    id,
    name,
    sourceBook,
    profile: sanitizeBookStyleProfile(raw.profile),
    createdAt,
    updatedAt,
  }
}

function requireWritingStyleProjectPath(projectPath: string, action: string): string {
  const trimmed = projectPath.trim()
  if (!trimmed) {
    throw new Error(`缺少项目路径，无法${action}`)
  }
  return trimmed
}

async function loadWritingStyleStoreForWrite(trimmedProjectPath: string): Promise<WritingStyleStore> {
  let raw: string
  try {
    raw = await readFile(storePath(trimmedProjectPath))
  } catch (err) {
    if (isFileNotFoundError(err)) {
      return { version: 1, enabledStyleId: null, styles: [] }
    }
    throw err
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown
  } catch (err) {
    throw new Error(`文风预设存储 JSON 损坏，拒绝覆写：${toErrorMessage(err)}`)
  }
  if (!isPlainRecord(parsed)) {
    throw new Error("文风预设存储根节点无效，拒绝覆写")
  }
  if (parsed.styles !== undefined && !Array.isArray(parsed.styles)) {
    throw new Error("文风预设存储 styles 字段无效，拒绝覆写")
  }
  const styles = Array.isArray(parsed.styles)
    ? parsed.styles
        .map(sanitizeWritingStylePreset)
        .filter((item): item is WritingStylePreset => item !== null)
    : []
  return {
    version: 1,
    enabledStyleId: typeof parsed.enabledStyleId === "string" ? parsed.enabledStyleId : null,
    styles,
  }
}

export async function loadWritingStyleStore(projectPath: string): Promise<WritingStyleStore> {
  const trimmedProjectPath = projectPath.trim()
  if (!trimmedProjectPath) {
    return { version: 1, enabledStyleId: null, styles: [] }
  }
  let raw: string
  try {
    raw = await readFile(storePath(trimmedProjectPath))
  } catch (err) {
    if (isFileNotFoundError(err)) {
      return { version: 1, enabledStyleId: null, styles: [] }
    }
    logger.warn("writing-style-store", "failed to read writing style store (fail-closed)", {
      error: toErrorMessage(err),
    })
    throw err
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown
  } catch (err) {
    const detail = toErrorMessage(err)
    logger.warn("writing-style-store", "corrupt writing style store JSON (fail-closed)", {
      error: detail,
    })
    throw new Error(`文风预设存储 JSON 损坏：${detail}`)
  }
  if (!isPlainRecord(parsed)) {
    return { version: 1, enabledStyleId: null, styles: [] }
  }
  const styles = Array.isArray(parsed.styles)
    ? parsed.styles
        .map(sanitizeWritingStylePreset)
        .filter((item): item is WritingStylePreset => item !== null)
    : []
  return {
    version: 1,
    enabledStyleId: typeof parsed.enabledStyleId === "string" ? parsed.enabledStyleId : null,
    styles,
  }
}

export async function saveWritingStyleStore(projectPath: string, store: WritingStyleStore): Promise<void> {
  const trimmedProjectPath = requireWritingStyleProjectPath(projectPath, "保存文风预设")
  await createDirectory(`${normalizePath(trimmedProjectPath)}/.niko-buddy`)
  await writeFileAtomic(storePath(trimmedProjectPath), JSON.stringify(store, null, 2))
}

const PROFILE_TEXT_FIELDS = [
  "narrativeDensity",
  "descriptionWeight",
  "emotionRendering",
  "sentenceStyle",
  "rhetoricDensity",
  "transitionStyle",
  "narrativeVoice",
  "dialogueStyle",
  "thematicHabits",
  "constitution",
] as const

function nextPresetId(now: number): string {
  return `style-${now}-${crypto.randomUUID().slice(0, 8)}`
}

function createDefaultProfile(now: number): BookStyleProfile {
  return {
    schemaVersion: 1,
    generatedAt: now,
    sampledChapterIds: [],
    narrativeDensity: "",
    descriptionWeight: "",
    emotionRendering: "",
    sentenceStyle: "",
    rhetoricDensity: "",
    transitionStyle: "",
    narrativeVoice: "",
    dialogueStyle: "",
    thematicHabits: "",
    constitution: "",
    samples: [],
  }
}

function mergeVoiceStyleGuide(
  base: BookStyleProfile["voiceStyleGuide"],
  patch: Partial<WritingStyleVoiceGuide> | undefined,
): BookStyleProfile["voiceStyleGuide"] {
  if (!patch) {
    return base ? { ...base } : undefined
  }
  return {
    punctuationStyle: patch.punctuationStyle ?? base?.punctuationStyle ?? "",
    paragraphStyle: patch.paragraphStyle ?? base?.paragraphStyle ?? "",
    dialogueTagStyle: patch.dialogueTagStyle ?? base?.dialogueTagStyle ?? "",
  }
}

function mergeBookStyleProfile(base: BookStyleProfile, patch: WritingStyleProfilePatch = {}): BookStyleProfile {
  const merged: BookStyleProfile = {
    ...base,
    schemaVersion: 1,
    generatedAt: typeof patch.generatedAt === "number" ? patch.generatedAt : base.generatedAt,
    sampledChapterIds: Array.isArray(patch.sampledChapterIds)
      ? [...patch.sampledChapterIds]
      : [...base.sampledChapterIds],
    samples: Array.isArray(patch.samples)
      ? patch.samples.map((sample, idx) => normalizeStyleSampleForWrite(sample, idx))
      : [...base.samples],
  }
  for (const field of PROFILE_TEXT_FIELDS) {
    const value = patch[field]
    if (typeof value === "string") {
      merged[field] = value
    }
  }
  const voiceStyleGuide = mergeVoiceStyleGuide(base.voiceStyleGuide, patch.voiceStyleGuide)
  if (voiceStyleGuide) {
    merged.voiceStyleGuide = voiceStyleGuide
  } else {
    delete merged.voiceStyleGuide
  }
  const nextDimensions24 = patch.dimensions24 !== undefined ? sanitizeDimensions24(patch.dimensions24) : base.dimensions24
  if (nextDimensions24) {
    merged.dimensions24 = nextDimensions24
  } else {
    delete merged.dimensions24
  }
  const nextDualMode = patch.dualModeSamples !== undefined ? sanitizeDualModeSamples(patch.dualModeSamples) : base.dualModeSamples
  if (nextDualMode) {
    merged.dualModeSamples = nextDualMode
  } else {
    delete merged.dualModeSamples
  }
  return merged
}

/**
 * 写入/更新一个文风预设（按 sourceBook 去重：同一本书只保留一份，重复提取则覆盖）。
 * 不改变当前启用项。返回该预设 id。
 */
export async function upsertWritingStylePreset(
  projectPath: string,
  input: { name: string; sourceBook: string; profile: BookStyleProfile },
): Promise<WritingStylePreset> {
  const trimmedProjectPath = requireWritingStyleProjectPath(projectPath, "更新文风预设")
  return withProjectLock(`writing-style:${trimmedProjectPath}`, async () => {
    const store = await loadWritingStyleStoreForWrite(trimmedProjectPath)
    const now = Date.now()
    const sanitizedProfile: BookStyleProfile = {
      ...input.profile,
      samples: Array.isArray(input.profile.samples)
        ? sanitizeSamplesForUpsert(input.profile.samples)
        : [],
    }
    const normalizedSourceBook = input.sourceBook.trim()
    const existingIndex = normalizedSourceBook
      ? store.styles.findIndex((s) => s.sourceBook.trim() === normalizedSourceBook)
      : -1
    let preset: WritingStylePreset
    if (existingIndex >= 0) {
      preset = {
        ...store.styles[existingIndex],
        name: input.name,
        sourceBook: normalizedSourceBook,
        profile: sanitizedProfile,
        updatedAt: now,
      }
      store.styles[existingIndex] = preset
    } else {
      preset = {
        id: nextPresetId(now),
        name: input.name,
        sourceBook: normalizedSourceBook,
        profile: sanitizedProfile,
        createdAt: now,
        updatedAt: now,
      }
      store.styles.push(preset)
    }
    await saveWritingStyleStore(trimmedProjectPath, store)
    return preset
  })
}

/**
 * 新增一个独立 id 的文风预设（绝不按 sourceBook 覆盖已有预设，且绝不触碰拆文源）。
 */
export async function createWritingStylePreset(
  projectPath: string,
  input: CreateWritingStylePresetInput,
): Promise<WritingStylePreset> {
  const trimmedProjectPath = requireWritingStyleProjectPath(projectPath, "新增文风预设")
  const name = input.name.trim()
  if (!name) {
    throw new Error("风格预设名称不能为空")
  }
  return withProjectLock(`writing-style:${trimmedProjectPath}`, async () => {
    const store = await loadWritingStyleStoreForWrite(trimmedProjectPath)
    const now = Date.now()
    const preset: WritingStylePreset = {
      id: nextPresetId(now),
      name,
      sourceBook: typeof input.sourceBook === "string" ? input.sourceBook.trim() : "",
      profile: mergeBookStyleProfile(createDefaultProfile(now), input.profile),
      createdAt: now,
      updatedAt: now,
    }
    store.styles.push(preset)
    await saveWritingStyleStore(trimmedProjectPath, store)
    return preset
  })
}

/**
 * 更新指定 id 的文风预设（深合并 profile 与 voiceStyleGuide；目标不存在时抛错）。
 */
export async function updateWritingStylePreset(
  projectPath: string,
  id: string,
  patch: UpdateWritingStylePresetPatch,
): Promise<WritingStylePreset> {
  const trimmedProjectPath = requireWritingStyleProjectPath(projectPath, "更新文风预设")
  return withProjectLock(`writing-style:${trimmedProjectPath}`, async () => {
    const store = await loadWritingStyleStoreForWrite(trimmedProjectPath)
    const index = store.styles.findIndex((s) => s.id === id)
    if (index < 0) {
      throw new Error(`未找到风格预设：${id}`)
    }
    const current = store.styles[index]
    let nextName = current.name
    if (patch.name !== undefined) {
      nextName = patch.name.trim()
      if (!nextName) {
        throw new Error("风格预设名称不能为空")
      }
    }
    const updated: WritingStylePreset = {
      ...current,
      name: nextName,
      sourceBook: patch.sourceBook !== undefined ? patch.sourceBook.trim() : current.sourceBook,
      profile: mergeBookStyleProfile(current.profile, patch.profile),
      updatedAt: Date.now(),
    }
    store.styles[index] = updated
    await saveWritingStyleStore(trimmedProjectPath, store)
    return updated
  })
}

/**
 * 复制指定 id 的文风预设（深拷贝 samples 与 voiceStyleGuide；目标不存在时抛错）。
 */
export async function duplicateWritingStylePreset(
  projectPath: string,
  id: string,
  nextName?: string,
): Promise<WritingStylePreset> {
  const trimmedProjectPath = requireWritingStyleProjectPath(projectPath, "复制文风预设")
  return withProjectLock(`writing-style:${trimmedProjectPath}`, async () => {
    const store = await loadWritingStyleStoreForWrite(trimmedProjectPath)
    const source = store.styles.find((s) => s.id === id)
    if (!source) {
      throw new Error(`未找到风格预设：${id}`)
    }
    const now = Date.now()
    const resolvedName = nextName?.trim() || `${source.name} (副本)`
    const copy: WritingStylePreset = {
      id: nextPresetId(now),
      name: resolvedName,
      sourceBook: source.sourceBook,
      profile: mergeBookStyleProfile(source.profile),
      createdAt: now,
      updatedAt: now,
    }
    store.styles.push(copy)
    await saveWritingStyleStore(trimmedProjectPath, store)
    return copy
  })
}

/**
 * 删除指定 id 的文风预设（若删掉当前 enabledStyleId 则复位为 null）。
 */
export async function deleteWritingStylePreset(
  projectPath: string,
  id: string,
): Promise<WritingStyleStore> {
  const trimmedProjectPath = requireWritingStyleProjectPath(projectPath, "删除文风预设")
  return withProjectLock(`writing-style:${trimmedProjectPath}`, async () => {
    const store = await loadWritingStyleStoreForWrite(trimmedProjectPath)
    const remaining = store.styles.filter((s) => s.id !== id)
    const nextEnabledId = store.enabledStyleId === id ? null : store.enabledStyleId
    if (remaining.length === store.styles.length && nextEnabledId === store.enabledStyleId) {
      return store
    }
    const next: WritingStyleStore = {
      ...store,
      enabledStyleId: nextEnabledId,
      styles: remaining,
    }
    await saveWritingStyleStore(trimmedProjectPath, next)
    return next
  })
}

export async function setEnabledWritingStyle(projectPath: string, styleId: string | null): Promise<WritingStyleStore> {
  const trimmedProjectPath = requireWritingStyleProjectPath(projectPath, "切换启用文风预设")
  return withProjectLock(`writing-style:${trimmedProjectPath}`, async () => {
    const store = await loadWritingStyleStoreForWrite(trimmedProjectPath)
    const next: WritingStyleStore = {
      ...store,
      enabledStyleId: styleId && store.styles.some((s) => s.id === styleId) ? styleId : null,
    }
    await saveWritingStyleStore(trimmedProjectPath, next)
    return next
  })
}

export async function getEnabledWritingStyle(projectPath: string): Promise<WritingStylePreset | null> {
  const store = await loadWritingStyleStore(projectPath)
  if (!store.enabledStyleId) return null
  return store.styles.find((s) => s.id === store.enabledStyleId) ?? null
}

function clip(value: string, limit: number): string {
  const trimmed = value.trim()
  if (trimmed.length <= limit) return trimmed
  return `${trimmed.slice(0, limit)}…`
}

/**
 * 把当前启用的文风预设拼成注入文本（无启用项返回 ""）。
 * 内含硬约束：只学文风、不借样本中的人物/地名/设定/情节。
 */
export async function buildWritingStyleContext(
  projectPath: string,
  options: BuildWritingStyleContextOptions = {},
): Promise<string> {
  const preset = await getEnabledWritingStyle(projectPath)
  if (!preset) return ""
  const {
    includeSamples = true,
    constitutionCharLimit = DEFAULT_CONSTITUTION_LIMIT,
    samplesCharLimit = DEFAULT_SAMPLES_LIMIT,
  } = options

  const lines: string[] = [
    `目标文风来源：《${preset.sourceBook.trim() || preset.name}》。`,
    "只模仿这种叙事密度、描写克制度、句式与节奏。严禁借用下方参考片段中的人物、地名、设定、情节——它们只是文风样例，不是剧情素材。",
    "",
    "风格硬约束：",
    clip(preset.profile.constitution, constitutionCharLimit),
  ]

  if (includeSamples && preset.profile.samples.length > 0) {
    const sampleLines: string[] = []
    let used = 0
    for (const sample of preset.profile.samples) {
      const text = sample.trim()
      if (!text) continue
      if (used + text.length > samplesCharLimit) continue
      used += text.length
      sampleLines.push(`- ${text}`)
    }
    if (sampleLines.length > 0) {
      lines.push("", "文风参考片段（只学写法，不要照抄内容）：", ...sampleLines)
    }
  }

  return lines.join("\n")
}

/**
 * 读取当前启用预设的 voiceStyleGuide 并渲染为指南文本；无启用项或三项均空返回 ""。
 */
export async function buildWritingStyleVoiceGuide(projectPath: string): Promise<string> {
  const preset = await getEnabledWritingStyle(projectPath)
  const guide = preset?.profile.voiceStyleGuide
  if (!preset || !guide) return ""
  const entries: Array<[string, string]> = [
    ["标点与引号规范", (guide.punctuationStyle ?? "").trim()],
    ["段落与排版风格", (guide.paragraphStyle ?? "").trim()],
    ["对话标签风格", (guide.dialogueTagStyle ?? "").trim()],
  ]
  const lines = entries
    .filter(([, value]) => Boolean(value))
    .map(([label, value]) => `- ${label}：${value}`)
  if (lines.length === 0) return ""
  const label = preset.sourceBook.trim() || preset.name
  return [`当前启用文风《${label}》声线规范：`, ...lines].join("\n")
}

const DUAL_MODE_ISOLATION_TAG = "[拆书文风参考·只学句法节拍禁抄人名设定]"

function collectDualModePresetExemplars(preset: WritingStylePreset): StyleExemplar[] {
  const dual = preset.profile.dualModeSamples
  if (!dual) return []
  const seen = new Set<string>()
  const out: StyleExemplar[] = []
  const combined = [...(dual.colloquialShortBeat ?? []), ...(dual.narrativeLongSentence ?? [])]
  for (const item of combined) {
    if (!item || typeof item.text !== "string" || !item.text.trim()) continue
    if (seen.has(item.exemplarId)) continue
    seen.add(item.exemplarId)
    const baseNote = item.note?.trim() ?? ""
    const note = baseNote.includes(DUAL_MODE_ISOLATION_TAG)
      ? baseNote
      : baseNote
        ? `${DUAL_MODE_ISOLATION_TAG} ${baseNote}`
        : DUAL_MODE_ISOLATION_TAG
    out.push({
      exemplarId: item.exemplarId,
      chapterId: item.chapterId || "book-analysis",
      text: item.text,
      markType: item.markType,
      createdAt: item.createdAt || new Date(0).toISOString(),
      note,
    })
  }
  return out
}

function collectFallbackSampleExemplars(preset: WritingStylePreset): StyleExemplar[] {
  const rawSamples = Array.isArray(preset.profile.samples) ? preset.profile.samples : []
  const stampMs = preset.updatedAt || preset.createdAt || 0
  const presetStamp = new Date(stampMs).toISOString()
  const out: StyleExemplar[] = []
  for (let i = 0; i < rawSamples.length; i += 1) {
    const sampleText = typeof rawSamples[i] === "string" ? rawSamples[i]!.trim() : ""
    if (!sampleText) continue
    out.push({
      exemplarId: `writing-style:${preset.id}:sample:${i + 1}`,
      chapterId: "writing-style-preset",
      text: sampleText,
      markType: "style",
      createdAt: presetStamp,
      note: `${DUAL_MODE_ISOLATION_TAG} 启用风格预设「${preset.name}」样段 #${i + 1}`,
    })
  }
  return out
}

/**
 * 读取当前启用文风预设携带的 `dualModeSamples`（或当未拆出双态样段时回退至 `profile.samples`）
 * 并转为可挂载的 `StyleExemplar[]`（Issues #55 / #79）。
 * 当项目未手工标记足够 style-exemplars 时作为安全回落，附带防抄袭隔离标签。
 */
export async function resolveEnabledStyleDualModeExemplars(
  projectPath: string,
): Promise<StyleExemplar[]> {
  try {
    const preset = await getEnabledWritingStyle(projectPath)
    if (!preset) return []
    const dualExemplars = collectDualModePresetExemplars(preset)
    if (dualExemplars.length > 0) return dualExemplars
    return collectFallbackSampleExemplars(preset)
  } catch (err) {
    logger.warn("writing-style-store", "resolveEnabledStyleDualModeExemplars fallback empty", {
      projectPath,
      error: toErrorMessage(err),
    })
    return []
  }
}
