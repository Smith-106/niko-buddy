// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * author-global-assets.ts — 跨书作者级个人资产中枢（Issue #214.5，激活既有 `USER_ASSET_ROOT`）。
 *
 * 严格遵循既有域契约与安全边界（C-007 / DA-01 / DA-04）：
 * 1. 复用 `user-asset-domain.ts` 的 `USER_ASSET_ROOT`、可执行扩展名拒绝、项目路径隔离校验与 `.novel/user-asset-refs.json` 引用模型；
 * 2. 资产本体仅落用户级全局资产域（`${globalBaseDir}/${USER_ASSET_ROOT}/...`），严禁落入项目 `.novel/`、`QM/` 或 `canon/`；
 * 3. `linkGlobalAssetToProject()` 严守 DA-01：项目内 `.novel/user-asset-refs.json` 仅存只读引用元数据，绝不向项目复制本体或冗余副本；
 * 4. `loadMergedAuthorGlobalAssetsReadOnly()` 零写盘，供 `rules.get` 自动合并跨书反 AI 词库 / 权威词典 / 共享世界观母库，
 *    且项目级配置始终覆盖全局冲突项。
 */

import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { withProjectLock } from "../novel-locks"
import { computeCheckpointDigest, stableStringify } from "../pipeline/checkpoint-digest"
import {
  assertReferenceOnlyAssets,
  findExecutableAssets,
  hasExecutableExtension,
  isProjectLocalAssetPath,
  loadUserAssetRefs,
  saveUserAssetRefs,
  upsertUserAssetRef,
  USER_ASSET_REF_SCHEMA_VERSION,
  USER_ASSET_ROOT,
  type UserAssetRef,
  type UserAssetRefFile,
  type UserAssetTrustLevel,
} from "./user-asset-domain"
import type { CanonicalTermCategory } from "../planning/canonical-terms"

const AUTHOR_GLOBAL_ASSETS_SUBDIR = "author-assets"
const AUTHOR_GLOBAL_ASSET_SCHEMA_VERSION = 1

export type AuthorGlobalAssetCategory =
  | "anti_ai_lexicon"
  | "authority_dictionary"
  | "shared_world_bible"

export interface AntiAiLexiconPayload {
  slopWords: string[]
  avoidPatterns: string[]
  preferredSubstitutions?: Record<string, string>
}

export interface AuthorAuthorityTermEntry {
  id: string
  category: CanonicalTermCategory
  canonical: string
  forbiddenVariants: string[]
  verbatimPhrase?: string
  exemptContexts?: string[]
  note?: string
}

export interface AuthorityDictionaryPayload {
  terms: AuthorAuthorityTermEntry[]
}

export interface SharedWorldBibleEntry {
  id: string
  key: string
  category: string
  title: string
  content: string
  tags?: string[]
}

export interface SharedWorldBiblePayload {
  entries: SharedWorldBibleEntry[]
}

export type AuthorGlobalAssetPayload =
  | { category: "anti_ai_lexicon"; data: AntiAiLexiconPayload }
  | { category: "authority_dictionary"; data: AuthorityDictionaryPayload }
  | { category: "shared_world_bible"; data: SharedWorldBiblePayload }

export interface AuthorGlobalAssetDocument {
  schemaVersion: 1
  assetId: string
  category: AuthorGlobalAssetCategory
  name: string
  originProject?: string
  updatedAt: string
  payload: AntiAiLexiconPayload | AuthorityDictionaryPayload | SharedWorldBiblePayload
}

export interface AuthorGlobalAssetsIoDeps {
  readFile?: (path: string) => Promise<string>
  writeFileAtomic?: (path: string, contents: string) => Promise<void>
  createDirectory?: (path: string) => Promise<void>
  loadRefs?: (projectPath: string) => Promise<UserAssetRefFile>
  saveRefs?: (projectPath: string, file: UserAssetRefFile) => Promise<void>
  sha256?: (input: string) => Promise<string>
  now?: () => string
}

export interface PromoteProjectAssetInput {
  projectPath: string
  /** 用户级全局根目录（须位于项目 `.novel/`、`QM/`、`canon/` 之外）。 */
  globalBaseDir: string
  assetId: string
  name: string
  asset: AuthorGlobalAssetPayload
  /** 可选附带来源文件名清单，用于执行 C-007 可执行扩展名硬否决校验。 */
  sourceFileNames?: readonly string[]
  trustLevel?: UserAssetTrustLevel
  origin?: string
  /** 提升后是否自动在当前项目登记只读引用（默认 true）。 */
  alsoLinkToProject?: boolean
}

export interface PromoteProjectAssetResult {
  assetId: string
  category: AuthorGlobalAssetCategory
  assetPath: string
  absolutePath: string
  contentHash: string
  linked: boolean
  ref?: UserAssetRef
}

export interface LinkGlobalAssetInput {
  projectPath: string
  globalBaseDir: string
  /** 用户资产域内相对路径（形如 `.niko-buddy/user-assets/author-assets/...`）。 */
  assetPath: string
  trustLevel?: UserAssetTrustLevel
  origin?: string
}

export interface LinkGlobalAssetResult {
  ref: UserAssetRef
  totalRefs: number
}

export interface ProjectLocalAssetOverrides {
  antiAiLexicon?: Partial<AntiAiLexiconPayload>
  authorityDictionary?: readonly AuthorAuthorityTermEntry[]
  sharedWorldBible?: readonly SharedWorldBibleEntry[]
}

export interface AuthorGlobalAssetWarning {
  assetId: string
  assetPath: string
  code:
    | "unsafe_path"
    | "executable_extension"
    | "missing_global_asset"
    | "corrupt_global_asset"
    | "integrity_mismatch"
  message: string
}

export interface MergedAuthorAssetsView {
  readOnly: true
  loadedAssetIds: string[]
  antiAiLexicon: {
    slopWords: string[]
    avoidPatterns: string[]
    preferredSubstitutions: Record<string, string>
  }
  authorityDictionary: AuthorAuthorityTermEntry[]
  sharedWorldBible: SharedWorldBibleEntry[]
  overriddenKeys: {
    antiAiSubstitutions: string[]
    authorityTerms: string[]
    worldBibleKeys: string[]
  }
  warnings: AuthorGlobalAssetWarning[]
}

interface ResolvedGlobalAssetIoDeps {
  readFile: (path: string) => Promise<string>
  writeFileAtomic: (path: string, contents: string) => Promise<void>
  createDirectory: (path: string) => Promise<void>
  loadRefs: (projectPath: string) => Promise<UserAssetRefFile>
  saveRefs: (projectPath: string, file: UserAssetRefFile) => Promise<void>
  sha256: (input: string) => Promise<string>
  now: () => string
}

const VALID_ASSET_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/
const VALID_CANONICAL_CATEGORIES: ReadonlySet<string> = new Set([
  "proper_noun",
  "official_title",
  "law_decree",
  "martial_skill",
  "oath_contract",
])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function resolveIoDeps(deps?: AuthorGlobalAssetsIoDeps): ResolvedGlobalAssetIoDeps {
  return {
    readFile: deps?.readFile ?? readFile,
    writeFileAtomic: deps?.writeFileAtomic ?? writeFileAtomic,
    createDirectory: deps?.createDirectory ?? createDirectory,
    loadRefs: deps?.loadRefs ?? loadUserAssetRefs,
    saveRefs: deps?.saveRefs ?? saveUserAssetRefs,
    sha256: deps?.sha256 ?? computeCheckpointDigest,
    now: deps?.now ?? (() => new Date().toISOString()),
  }
}

function hasPathTraversal(rawPath: string): boolean {
  const segments = rawPath.replace(/\\/g, "/").split("/")
  return segments.some((seg) => seg === ".." || seg === ".")
}

function assertValidGlobalBaseDir(globalBaseDir: string, projectPath: string): string {
  const cleanGlobal = normalizePath(globalBaseDir.trim()).replace(/\/+$/, "")
  const cleanProject = normalizePath(projectPath.trim()).replace(/\/+$/, "")
  if (!cleanGlobal) {
    throw new Error("[author-global-assets] globalBaseDir 不能为空")
  }
  if (hasPathTraversal(cleanGlobal)) {
    throw new Error(`[author-global-assets] globalBaseDir 禁止包含相对路径跳转：${globalBaseDir}`)
  }
  if (isProjectLocalAssetPath(cleanGlobal)) {
    throw new Error(`[author-global-assets] globalBaseDir 禁止指向项目内部库根：${globalBaseDir}`)
  }
  if (
    cleanProject
    && (cleanGlobal === cleanProject || cleanGlobal.startsWith(`${cleanProject}/`))
  ) {
    throw new Error("[author-global-assets] DA-01 禁止将全局资产域落盘在当前项目目录内部")
  }
  return cleanGlobal
}

function assertSafeAssetId(assetId: string): string {
  const trimmed = assetId.trim()
  if (!VALID_ASSET_ID_RE.test(trimmed)) {
    throw new Error(
      `[author-global-assets] 非法 assetId（仅允许字母/数字/._-，长度 1–80）：${assetId}`,
    )
  }
  if (hasExecutableExtension(trimmed) || trimmed.includes("..")) {
    throw new Error(`[author-global-assets] C-007 拒绝可执行或非法 assetId：${assetId}`)
  }
  return trimmed
}

function normalizeRelativeAssetPath(assetPath: string): string {
  const normalized = normalizePath(assetPath).replace(/^\/+/, "").replace(/\/+$/, "")
  if (!normalized || hasPathTraversal(normalized)) {
    throw new Error(`[author-global-assets] 非法资产路径：${assetPath}`)
  }
  if (isProjectLocalAssetPath(normalized)) {
    throw new Error(`[author-global-assets] DA-01 拒绝项目内路径作为全局资产本体：${assetPath}`)
  }
  if (hasExecutableExtension(normalized)) {
    throw new Error(`[author-global-assets] C-007 拒绝可执行扩展名资产：${assetPath}`)
  }
  if (!normalized.startsWith(`${USER_ASSET_ROOT}/`)) {
    throw new Error(
      `[author-global-assets] 全局资产路径必须位于 ${USER_ASSET_ROOT}/ 域内：${assetPath}`,
    )
  }
  return normalized
}

function buildAuthorAssetRelativePath(
  category: AuthorGlobalAssetCategory,
  assetId: string,
): string {
  return `${USER_ASSET_ROOT}/${AUTHOR_GLOBAL_ASSETS_SUBDIR}/${category}/${assetId}.json`
}

function uniqueNonEmptyStrings(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== "string") continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function normalizeStringMap(raw: unknown): Record<string, string> {
  if (!isPlainRecord(raw)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim()
    if (key && typeof v === "string" && v.trim()) {
      out[key] = v.trim()
    }
  }
  return out
}

function normalizeCanonicalCategory(raw: unknown): CanonicalTermCategory {
  if (typeof raw === "string" && VALID_CANONICAL_CATEGORIES.has(raw)) {
    if (raw === "proper_noun") return "proper_noun"
    if (raw === "official_title") return "official_title"
    if (raw === "law_decree") return "law_decree"
    if (raw === "martial_skill") return "martial_skill"
    return "oath_contract"
  }
  return "proper_noun"
}

function normalizeAntiAiLexicon(raw: unknown): AntiAiLexiconPayload {
  if (!isPlainRecord(raw)) {
    return { slopWords: [], avoidPatterns: [] }
  }
  const preferredSubstitutions = normalizeStringMap(raw.preferredSubstitutions)
  return {
    slopWords: uniqueNonEmptyStrings(raw.slopWords),
    avoidPatterns: uniqueNonEmptyStrings(raw.avoidPatterns),
    ...(Object.keys(preferredSubstitutions).length > 0 ? { preferredSubstitutions } : {}),
  }
}

function normalizeAuthorityTerm(raw: unknown, idx: number): AuthorAuthorityTermEntry | null {
  if (!isPlainRecord(raw)) return null
  const canonical = typeof raw.canonical === "string" ? raw.canonical.trim() : ""
  if (!canonical) return null
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : `term-${idx + 1}`
  const forbiddenVariants = uniqueNonEmptyStrings(raw.forbiddenVariants)
  const exemptContexts = uniqueNonEmptyStrings(raw.exemptContexts)
  return {
    id,
    category: normalizeCanonicalCategory(raw.category),
    canonical,
    forbiddenVariants,
    ...(typeof raw.verbatimPhrase === "string" && raw.verbatimPhrase.trim()
      ? { verbatimPhrase: raw.verbatimPhrase.trim() }
      : {}),
    ...(exemptContexts.length > 0 ? { exemptContexts } : {}),
    ...(typeof raw.note === "string" && raw.note.trim() ? { note: raw.note.trim() } : {}),
  }
}

function normalizeAuthorityDictionary(raw: unknown): AuthorityDictionaryPayload {
  if (!isPlainRecord(raw) || !Array.isArray(raw.terms)) {
    return { terms: [] }
  }
  const terms: AuthorAuthorityTermEntry[] = []
  for (let i = 0; i < raw.terms.length; i += 1) {
    const normalized = normalizeAuthorityTerm(raw.terms[i], i)
    if (normalized) terms.push(normalized)
  }
  return { terms }
}

function normalizeWorldBibleEntry(raw: unknown, idx: number): SharedWorldBibleEntry | null {
  if (!isPlainRecord(raw)) return null
  const key = typeof raw.key === "string" ? raw.key.trim() : ""
  const title = typeof raw.title === "string" ? raw.title.trim() : ""
  const content = typeof raw.content === "string" ? raw.content.trim() : ""
  if (!key || !title || !content) return null
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : `world-${idx + 1}`
  const category = typeof raw.category === "string" && raw.category.trim() ? raw.category.trim() : "general"
  const tags = uniqueNonEmptyStrings(raw.tags)
  return {
    id,
    key,
    category,
    title,
    content,
    ...(tags.length > 0 ? { tags } : {}),
  }
}

function normalizeWorldBible(raw: unknown): SharedWorldBiblePayload {
  if (!isPlainRecord(raw) || !Array.isArray(raw.entries)) {
    return { entries: [] }
  }
  const entries: SharedWorldBibleEntry[] = []
  for (let i = 0; i < raw.entries.length; i += 1) {
    const normalized = normalizeWorldBibleEntry(raw.entries[i], i)
    if (normalized) entries.push(normalized)
  }
  return { entries }
}

function isAuthorCategory(value: unknown): value is AuthorGlobalAssetCategory {
  return (
    value === "anti_ai_lexicon"
    || value === "authority_dictionary"
    || value === "shared_world_bible"
  )
}

function parseGlobalAssetDocument(rawText: string): AuthorGlobalAssetDocument | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (err) {
    logger.warn("author-global-assets", "failed to parse global asset JSON", {
      error: toErrorMessage(err),
    })
    return null
  }
  if (!isPlainRecord(parsed)) return null
  if (
    typeof parsed.assetId !== "string"
    || !parsed.assetId.trim()
    || !isAuthorCategory(parsed.category)
    || typeof parsed.name !== "string"
    || !parsed.name.trim()
  ) {
    return null
  }
  const category = parsed.category
  const payload =
    category === "anti_ai_lexicon"
      ? normalizeAntiAiLexicon(parsed.payload)
      : category === "authority_dictionary"
        ? normalizeAuthorityDictionary(parsed.payload)
        : normalizeWorldBible(parsed.payload)

  return {
    schemaVersion: AUTHOR_GLOBAL_ASSET_SCHEMA_VERSION,
    assetId: parsed.assetId.trim(),
    category,
    name: parsed.name.trim(),
    ...(typeof parsed.originProject === "string" && parsed.originProject.trim()
      ? { originProject: parsed.originProject.trim() }
      : {}),
    updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
    payload,
  }
}

function buildNormalizedPayload(asset: AuthorGlobalAssetPayload): AuthorGlobalAssetDocument["payload"] {
  if (asset.category === "anti_ai_lexicon") {
    return normalizeAntiAiLexicon(asset.data)
  }
  if (asset.category === "authority_dictionary") {
    return normalizeAuthorityDictionary(asset.data)
  }
  return normalizeWorldBible(asset.data)
}

/**
 * 将项目内反 AI 词库、权威词典包或共享世界观母库安全归档至全局资产域（`USER_ASSET_ROOT`），
 * 并可选在 `.novel/user-asset-refs.json` 中建立只读引用（严守 C-007 与 DA-01）。
 */
export async function promoteProjectAssetToGlobal(
  input: PromoteProjectAssetInput,
  deps?: AuthorGlobalAssetsIoDeps,
): Promise<PromoteProjectAssetResult> {
  const io = resolveIoDeps(deps)
  const cleanGlobalBase = assertValidGlobalBaseDir(input.globalBaseDir, input.projectPath)
  const safeAssetId = assertSafeAssetId(input.assetId)
  const name = input.name.trim()
  if (!name) {
    throw new Error("[author-global-assets] 资产名称 name 不能为空")
  }
  if (input.sourceFileNames && input.sourceFileNames.length > 0) {
    const blocked = findExecutableAssets(input.sourceFileNames)
    if (blocked.length > 0) {
      throw new Error(
        `[author-global-assets] C-007 拒绝含可执行扩展名的来源文件：${blocked.join(", ")}`,
      )
    }
  }

  const assetPath = buildAuthorAssetRelativePath(input.asset.category, safeAssetId)
  const absolutePath = `${cleanGlobalBase}/${assetPath}`
  const parentDir = absolutePath.slice(0, absolutePath.lastIndexOf("/"))
  const doc: AuthorGlobalAssetDocument = {
    schemaVersion: AUTHOR_GLOBAL_ASSET_SCHEMA_VERSION,
    assetId: safeAssetId,
    category: input.asset.category,
    name,
    originProject: normalizePath(input.projectPath),
    updatedAt: io.now(),
    payload: buildNormalizedPayload(input.asset),
  }
  const canonicalJson = `${JSON.stringify(doc, null, 2)}\n`
  const contentHash = await io.sha256(stableStringify(doc))

  await withProjectLock(`user-assets-global:${cleanGlobalBase}`, async () => {
    await io.createDirectory(parentDir)
    await io.writeFileAtomic(absolutePath, canonicalJson)
  })

  const shouldLink = input.alsoLinkToProject ?? true
  if (!shouldLink) {
    return {
      assetId: safeAssetId,
      category: input.asset.category,
      assetPath,
      absolutePath,
      contentHash,
      linked: false,
    }
  }

  const linkedResult = await linkGlobalAssetToProject(
    {
      projectPath: input.projectPath,
      globalBaseDir: cleanGlobalBase,
      assetPath,
      trustLevel: input.trustLevel ?? "reviewed",
      origin: input.origin ?? `promoted:${normalizePath(input.projectPath)}`,
    },
    io,
  )

  return {
    assetId: safeAssetId,
    category: input.asset.category,
    assetPath,
    absolutePath,
    contentHash,
    linked: true,
    ref: linkedResult.ref,
  }
}

/**
 * 将全局资产域内的已归档资产链接到指定项目：
 * 严守 DA-01 —— 仅向 `.novel/user-asset-refs.json` 写入只读引用元数据，绝不向项目复制本体或二进制副本。
 */
export async function linkGlobalAssetToProject(
  input: LinkGlobalAssetInput,
  deps?: AuthorGlobalAssetsIoDeps,
): Promise<LinkGlobalAssetResult> {
  const io = resolveIoDeps(deps)
  const cleanGlobalBase = assertValidGlobalBaseDir(input.globalBaseDir, input.projectPath)
  const normalizedAssetPath = normalizeRelativeAssetPath(input.assetPath)
  const absolutePath = `${cleanGlobalBase}/${normalizedAssetPath}`

  const rawText = await io.readFile(absolutePath)
  const doc = parseGlobalAssetDocument(rawText)
  if (!doc) {
    throw new Error(`[author-global-assets] 全局资产文件内容非法或无法解析：${normalizedAssetPath}`)
  }
  const contentHash = await io.sha256(stableStringify(doc))
  const ref: UserAssetRef = {
    id: `${doc.category}:${doc.assetId}`,
    kind: "other",
    assetPath: normalizedAssetPath,
    contentHash,
    trustLevel: input.trustLevel ?? "untrusted",
    referencedAt: io.now(),
    ...(input.origin?.trim() ? { origin: input.origin.trim() } : {}),
  }

  return withProjectLock(`user-asset-refs:${input.projectPath}`, async () => {
    const existing = await io.loadRefs(input.projectPath)
    const nextAssets = upsertUserAssetRef(existing.assets, ref)
    assertReferenceOnlyAssets(nextAssets)
    await io.saveRefs(input.projectPath, {
      schemaVersion: USER_ASSET_REF_SCHEMA_VERSION,
      assets: nextAssets,
    })
    return {
      ref,
      totalRefs: nextAssets.length,
    }
  })
}

interface MergedAssetsAccumulator {
  slopSet: Set<string>
  avoidSet: Set<string>
  mergedSubs: Record<string, string>
  authorityByCanonical: Map<string, AuthorAuthorityTermEntry>
  worldBibleByKey: Map<string, SharedWorldBibleEntry>
  loadedAssetIds: string[]
  overriddenAntiAiSubs: string[]
  overriddenAuthorityTerms: string[]
  overriddenWorldBibleKeys: string[]
  warnings: AuthorGlobalAssetWarning[]
}

function createMergedAssetsAccumulator(): MergedAssetsAccumulator {
  return {
    slopSet: new Set<string>(),
    avoidSet: new Set<string>(),
    mergedSubs: {},
    authorityByCanonical: new Map<string, AuthorAuthorityTermEntry>(),
    worldBibleByKey: new Map<string, SharedWorldBibleEntry>(),
    loadedAssetIds: [],
    overriddenAntiAiSubs: [],
    overriddenAuthorityTerms: [],
    overriddenWorldBibleKeys: [],
    warnings: [],
  }
}

function isAntiAiPayload(
  category: AuthorGlobalAssetCategory,
  payload: AuthorGlobalAssetDocument["payload"],
): payload is AntiAiLexiconPayload {
  return category === "anti_ai_lexicon" && "slopWords" in payload
}

function isAuthorityPayload(
  category: AuthorGlobalAssetCategory,
  payload: AuthorGlobalAssetDocument["payload"],
): payload is AuthorityDictionaryPayload {
  return category === "authority_dictionary" && "terms" in payload
}

function isWorldBiblePayload(
  category: AuthorGlobalAssetCategory,
  payload: AuthorGlobalAssetDocument["payload"],
): payload is SharedWorldBiblePayload {
  return category === "shared_world_bible" && "entries" in payload
}

function validateRefPathForLoad(
  ref: UserAssetRef,
  warnings: AuthorGlobalAssetWarning[],
): string | null {
  const cleanPath = normalizePath(ref.assetPath).replace(/^\/+/, "").replace(/\/+$/, "")
  if (hasExecutableExtension(cleanPath)) {
    warnings.push({
      assetId: ref.id,
      assetPath: ref.assetPath,
      code: "executable_extension",
      message: `C-007 跳过可执行扩展名引用：${ref.assetPath}`,
    })
    return null
  }
  if (
    hasPathTraversal(cleanPath)
    || isProjectLocalAssetPath(cleanPath)
    || !cleanPath.startsWith(`${USER_ASSET_ROOT}/`)
  ) {
    warnings.push({
      assetId: ref.id,
      assetPath: ref.assetPath,
      code: "unsafe_path",
      message: `DA-01 跳过越界或项目内路径引用：${ref.assetPath}`,
    })
    return null
  }
  return cleanPath
}

async function readAndVerifyGlobalAssetDoc(
  ref: UserAssetRef,
  cleanGlobalBase: string,
  cleanPath: string,
  io: ResolvedGlobalAssetIoDeps,
  warnings: AuthorGlobalAssetWarning[],
): Promise<AuthorGlobalAssetDocument | null> {
  let rawText: string
  try {
    rawText = await io.readFile(`${cleanGlobalBase}/${cleanPath}`)
  } catch (err) {
    warnings.push({
      assetId: ref.id,
      assetPath: ref.assetPath,
      code: "missing_global_asset",
      message: `无法读取全局资产：${toErrorMessage(err)}`,
    })
    return null
  }

  const doc = parseGlobalAssetDocument(rawText)
  if (!doc) {
    warnings.push({
      assetId: ref.id,
      assetPath: ref.assetPath,
      code: "corrupt_global_asset",
      message: `全局资产 JSON 结构非法：${ref.assetPath}`,
    })
    return null
  }

  const actualHash = await io.sha256(stableStringify(doc))
  if (actualHash !== ref.contentHash) {
    warnings.push({
      assetId: ref.id,
      assetPath: ref.assetPath,
      code: "integrity_mismatch",
      message: `全局资产哈希校验不一致（期望 ${ref.contentHash.slice(0, 12)}，实际 ${actualHash.slice(0, 12)}）`,
    })
    return null
  }

  return doc
}

function mergeGlobalAntiAiLexicon(
  payload: AntiAiLexiconPayload,
  acc: MergedAssetsAccumulator,
): void {
  for (const word of payload.slopWords) acc.slopSet.add(word)
  for (const pattern of payload.avoidPatterns) acc.avoidSet.add(pattern)
  if (!payload.preferredSubstitutions) return
  for (const [k, v] of Object.entries(payload.preferredSubstitutions)) {
    acc.mergedSubs[k] = v
  }
}

function mergeGlobalAssetPayload(
  doc: AuthorGlobalAssetDocument,
  acc: MergedAssetsAccumulator,
): void {
  if (isAntiAiPayload(doc.category, doc.payload)) {
    mergeGlobalAntiAiLexicon(doc.payload, acc)
    return
  }
  if (isAuthorityPayload(doc.category, doc.payload)) {
    for (const term of doc.payload.terms) {
      acc.authorityByCanonical.set(term.canonical.trim(), term)
    }
    return
  }
  if (isWorldBiblePayload(doc.category, doc.payload)) {
    for (const entry of doc.payload.entries) {
      acc.worldBibleByKey.set(entry.key.trim(), entry)
    }
  }
}

function applyLocalAntiAiOverrides(
  localLexicon: Partial<AntiAiLexiconPayload> | undefined,
  acc: MergedAssetsAccumulator,
): void {
  if (!localLexicon) return
  for (const word of uniqueNonEmptyStrings(localLexicon.slopWords)) {
    acc.slopSet.add(word)
  }
  for (const pattern of uniqueNonEmptyStrings(localLexicon.avoidPatterns)) {
    acc.avoidSet.add(pattern)
  }
  if (!localLexicon.preferredSubstitutions) return
  for (const [k, v] of Object.entries(localLexicon.preferredSubstitutions)) {
    const key = k.trim()
    const val = v.trim()
    if (!key || !val) continue
    if (key in acc.mergedSubs && acc.mergedSubs[key] !== val) {
      acc.overriddenAntiAiSubs.push(key)
    }
    acc.mergedSubs[key] = val
  }
}

function applyLocalAuthorityOverrides(
  terms: readonly AuthorAuthorityTermEntry[] | undefined,
  acc: MergedAssetsAccumulator,
): void {
  if (!terms) return
  for (const term of terms) {
    const key = term.canonical.trim()
    if (!key) continue
    if (acc.authorityByCanonical.has(key)) {
      acc.overriddenAuthorityTerms.push(key)
    }
    acc.authorityByCanonical.set(key, term)
  }
}

function applyLocalWorldBibleOverrides(
  entries: readonly SharedWorldBibleEntry[] | undefined,
  acc: MergedAssetsAccumulator,
): void {
  if (!entries) return
  for (const entry of entries) {
    const key = entry.key.trim()
    if (!key) continue
    if (acc.worldBibleByKey.has(key)) {
      acc.overriddenWorldBibleKeys.push(key)
    }
    acc.worldBibleByKey.set(key, entry)
  }
}

/**
 * 零写盘只读合并项目引用的跨书作者级全局资产与项目级覆盖配置（供 `rules.get` 自动消费）。
 * 冲突裁决：项目级条目始终优先覆盖全局同名/同键条目。
 */
export async function loadMergedAuthorGlobalAssetsReadOnly(
  input: {
    projectPath: string
    globalBaseDir: string
    projectLocal?: ProjectLocalAssetOverrides
  },
  deps?: AuthorGlobalAssetsIoDeps,
): Promise<MergedAuthorAssetsView> {
  const io = resolveIoDeps(deps)
  const cleanGlobalBase = assertValidGlobalBaseDir(input.globalBaseDir, input.projectPath)
  const refsFile = await io.loadRefs(input.projectPath)
  const acc = createMergedAssetsAccumulator()

  const sortedRefs = [...refsFile.assets].sort((a, b) => a.id.localeCompare(b.id))
  for (const ref of sortedRefs) {
    const cleanPath = validateRefPathForLoad(ref, acc.warnings)
    if (!cleanPath) continue
    const doc = await readAndVerifyGlobalAssetDoc(ref, cleanGlobalBase, cleanPath, io, acc.warnings)
    if (!doc) continue
    acc.loadedAssetIds.push(ref.id)
    mergeGlobalAssetPayload(doc, acc)
  }

  applyLocalAntiAiOverrides(input.projectLocal?.antiAiLexicon, acc)
  applyLocalAuthorityOverrides(input.projectLocal?.authorityDictionary, acc)
  applyLocalWorldBibleOverrides(input.projectLocal?.sharedWorldBible, acc)

  return {
    readOnly: true,
    loadedAssetIds: acc.loadedAssetIds,
    antiAiLexicon: {
      slopWords: Array.from(acc.slopSet),
      avoidPatterns: Array.from(acc.avoidSet),
      preferredSubstitutions: acc.mergedSubs,
    },
    authorityDictionary: Array.from(acc.authorityByCanonical.values()),
    sharedWorldBible: Array.from(acc.worldBibleByKey.values()),
    overriddenKeys: {
      antiAiSubstitutions: acc.overriddenAntiAiSubs,
      authorityTerms: acc.overriddenAuthorityTerms,
      worldBibleKeys: acc.overriddenWorldBibleKeys,
    },
    warnings: acc.warnings,
  }
}
