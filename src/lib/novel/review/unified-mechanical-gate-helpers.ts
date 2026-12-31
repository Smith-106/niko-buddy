// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * unified-mechanical-gate-helpers.ts — 统一机械门控的默认只读守卫实现、配置加载与配方解析辅助（由 unified-mechanical-gate.ts 内部复用）。
 */

import { listDirectory } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import {
  INVARIANTS_FILE,
  collectPriorInvariantHistory,
  evaluateDeclarativeInvariants,
  normalizeDeclarativeInvariantsConfig,
  type PriorChapterText,
} from "../canon/declarative-invariants"
import {
  evaluateSecrecyLocks as evaluateSecrecyLocksCore,
  isLockActiveAtChapter as isSecrecyLockActiveAtChapter,
  normalizeSecrecyLocksStore as normalizeSecrecyLocksStoreCore,
  SECRECY_LOCKS_FILE as SECRECY_LOCKS_FILE_PATH,
  type SecrecyLockRule as SecrecyLockRuleCore,
} from "../canon/secrecy-locks"
import { extractChapterNumber, flattenMdFiles, isDraftChapterFile } from "../chapter/chapter-utils"
import type { CharacterStateStore } from "../character/character-state"
import { sliceCharacterStateStoreAsOf } from "../character/character-state-slice"
import {
  COMPLIANCE_PLATFORMS,
  checkComplianceAndOriginality,
  type CompliancePlatform,
} from "../de-ai/compliance-originality-guard"
import { extractDeAiChapterBody } from "../de-ai/de-ai-adapter"
import type { ResourceLedgerStore } from "../memory/resource-ledger"
import { evaluateSpatiotemporalContinuity } from "../planning/spatiotemporal-guard"
import {
  WORLD_TOPOLOGY_FILE,
  parseWorldTopologyRaw,
} from "../planning/world-topology"
import { resolveGenreProfile, type GenreProfile } from "../genre-profile"
import {
  resolveEffectivePipelineRecipe,
  type PipelineRecipeV1,
  type ResolvedPipelineRecipe,
} from "../control-plane/pipeline-recipe"
import {
  normalizeWorkflowConfig,
  type WorkflowConfig,
} from "../control-plane/workflow-config-store"
import type { NovelReviewResult } from "./review-adapter"
import {
  mapZeroFrameSeamToReviewResults,
  verifyZeroFrameSeam,
  type ZeroFrameSeamReport,
} from "./zero-frame-seam-verifier"

const WORKFLOW_CONFIG_FILE = ".novel/workflow-config.json"

const CHAPTER_SUBDIRS = ["QM/chapters", "wiki/chapters", "chapters"] as const

const NON_MISSING_FILE_ERROR_RE =
  /\b(EACCES|EPERM|EBUSY|EMFILE|ENFILE|EIO|EISDIR|ENOSPC|EROFS|INVALID_UTF8)\b|permission denied|access is denied|corrupt|invalid json|malformed json|json parse|failed to parse|unexpected token|unexpected end of json|syntaxerror/i

export function isStrictMissingFileError(err: unknown): boolean {
  if (err instanceof SyntaxError) return false
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? String((err as { code?: unknown }).code ?? "")
      : ""
  if (code && /^(EACCES|EPERM|EBUSY|EMFILE|ENFILE|EIO|EISDIR|ENOSPC|EROFS)$/i.test(code)) return false
  if (NON_MISSING_FILE_ERROR_RE.test(toErrorMessage(err))) return false
  return isFileNotFoundError(err) || /\bNotFound\b/.test(toErrorMessage(err))
}

async function listFormalChaptersFallback(
  projectPath: string,
): Promise<Array<{ name: string; path: string }>> {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  const results = await Promise.all(
    CHAPTER_SUBDIRS.map(async (subdir) => {
      try {
        return flattenMdFiles(await listDirectory(`${root}/${subdir}`))
      } catch (err) {
        if (!isStrictMissingFileError(err)) {
          logger.warn("unified-mechanical-gate", "listFormalChaptersFallback skipped dir", {
            dir: `${root}/${subdir}`,
            error: toErrorMessage(err),
          })
        }
        return []
      }
    }),
  )
  const seen = new Set<string>()
  const merged: Array<{ name: string; path: string }> = []
  for (const list of results) {
    for (const item of list) {
      const key = normalizePath(item.path)
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(item)
    }
  }
  return merged
}

function isResourceLedgerShape(raw: unknown): raw is ResourceLedgerStore {
  return Boolean(raw && typeof raw === "object" && !Array.isArray(raw) && Array.isArray((raw as ResourceLedgerStore).entries))
}

async function loadOptionalResourceLedger(
  projectPath: string,
  readFileText: (path: string) => Promise<string>,
): Promise<ResourceLedgerStore | undefined> {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  for (const [path, extract] of [
    [`${root}/.novel/ledgers-store.json`, (p: unknown) => (p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>).resourceLedger : undefined)],
    [`${root}/.novel/resource-ledger.json`, (p: unknown) => p],
  ] as const) {
    try {
      const raw = await readFileText(path)
      if (!raw?.trim()) continue
      const candidate = extract(JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown)
      if (isResourceLedgerShape(candidate)) return candidate
    } catch (err) {
      if (!isStrictMissingFileError(err)) {
        logger.warn("unified-mechanical-gate", "optional resource ledger skipped", { path, error: toErrorMessage(err) })
      }
    }
  }
  return undefined
}

async function readOptionalGuardConfig<T>(
  filePath: string,
  label: string,
  readFileText: (path: string) => Promise<string>,
  parse: (raw: string) => { value?: T; loadError?: string },
): Promise<{ value?: T; loadError?: string }> {
  let raw: string
  try {
    raw = await readFileText(filePath)
  } catch (err) {
    if (isStrictMissingFileError(err)) return {}
    const detail = toErrorMessage(err)
    logger.warn("unified-mechanical-gate", `failed to read ${label}`, { filePath, error: detail })
    return { loadError: detail }
  }
  try {
    return parse(raw)
  } catch (err) {
    const detail = toErrorMessage(err)
    logger.warn("unified-mechanical-gate", `failed to parse ${label}`, { filePath, error: detail })
    return { loadError: detail }
  }
}

function parseOptionalJsonObject<T>(
  raw: string,
  relPath: string,
  normalize: (parsed: unknown) => T,
): { value?: T; loadError?: string } {
  if (!raw?.trim()) return {}
  const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { loadError: `${relPath} 根节点必须为 JSON 对象` }
  }
  return { value: normalize(parsed) }
}

async function loadPriorChaptersForInvariants(
  projectPath: string,
  chapterNumber: number,
  readFileText: (path: string) => Promise<string>,
  listChapters?: (projectPath: string) => Promise<Array<{ name: string; path: string }>>,
): Promise<PriorChapterText[]> {
  const files = await (listChapters ?? listFormalChaptersFallback)(projectPath).catch((err) => {
    logger.warn("unified-mechanical-gate", "listChapters failed for declarative invariants history", {
      error: toErrorMessage(err),
    })
    return []
  })
  const priorChapters: PriorChapterText[] = []
  for (const file of files) {
    if (isDraftChapterFile(file.name)) continue
    const num = extractChapterNumber(file.name)
    if (num === null || num < 1 || num >= chapterNumber) continue
    try {
      const text = await readFileText(file.path)
      const extracted = extractDeAiChapterBody(text)
      priorChapters.push({ chapterNumber: num, text: extracted.trim() ? extracted : text })
    } catch (err) {
      logger.warn("unified-mechanical-gate", "prior chapter read skipped for invariants", {
        chapterNumber: num,
        error: toErrorMessage(err),
      })
    }
  }
  priorChapters.sort((a, b) => a.chapterNumber - b.chapterNumber)
  return priorChapters
}

export async function defaultEvaluateDeclarativeInvariantsGuard(
  projectPath: string,
  body: string,
  chapterNumber: number | undefined,
  readFileText: (path: string) => Promise<string>,
  listChapters?: (projectPath: string) => Promise<Array<{ name: string; path: string }>>,
): Promise<{ reviewResults: NovelReviewResult[]; loadError?: string }> {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  const loaded = await readOptionalGuardConfig(
    `${root}/${INVARIANTS_FILE}`,
    "declarative invariants",
    readFileText,
    (raw) => parseOptionalJsonObject(raw, INVARIANTS_FILE, normalizeDeclarativeInvariantsConfig),
  )
  if (loaded.loadError) return { reviewResults: [], loadError: loaded.loadError }
  const config = loaded.value
  if (!config) return { reviewResults: [] }

  let priorMetricValues: Record<string, number> | undefined
  let priorTriggerChapters: Record<string, number> | undefined
  const needsHistory =
    chapterNumber !== undefined
    && chapterNumber > 1
    && (config.monotonicBoundRules.some((r) => Boolean(r.monotonic)) || config.cooldownRules.length > 0)
  if (needsHistory) {
    const priorChapters = await loadPriorChaptersForInvariants(projectPath, chapterNumber, readFileText, listChapters)
    const history = collectPriorInvariantHistory(priorChapters, config, chapterNumber)
    priorMetricValues = history.priorMetricValues
    priorTriggerChapters = history.priorTriggerChapters
  }
  const needsLedger = config.loadoutSlotRules?.some((r) => r.enforceCarriedState !== false) ?? false
  const resourceLedger = needsLedger ? await loadOptionalResourceLedger(projectPath, readFileText) : undefined
  const report = evaluateDeclarativeInvariants({
    ...(chapterNumber !== undefined ? { chapterNumber } : {}),
    text: body,
    config,
    ...(priorMetricValues ? { priorMetricValues } : {}),
    ...(priorTriggerChapters ? { priorTriggerChapters } : {}),
    ...(resourceLedger ? { resourceLedger } : {}),
  })
  return {
    reviewResults: report.findings.map((f) => ({
      severity: f.severity === "P0" ? "error" : "warning",
      type: "consistency_mechanical",
      message: `[不变量 ${f.ruleId}] ${f.message}`,
      evidence: f.evidence ?? f.ruleId,
      relatedMemory: INVARIANTS_FILE,
      suggestion: f.severity === "P0"
        ? "违反项目声明式硬不变量（守恒/单调/冷却/章节区间禁词/装配槽位/资金池隔离/多币种汇率），请修正正文或显式记录变更"
        : "触发声明式不变量提示，请核对章节设定与数值一致性",
    })),
  }
}

export async function defaultEvaluateSecrecyLocksGuard(
  projectPath: string,
  body: string,
  chapterNumber: number | undefined,
  readFileText: (path: string) => Promise<string>,
): Promise<{ reviewResults: NovelReviewResult[]; activeLocks: SecrecyLockRuleCore[]; loadError?: string }> {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  const loaded = await readOptionalGuardConfig(
    `${root}/${SECRECY_LOCKS_FILE_PATH}`,
    "secrecy locks",
    readFileText,
    (raw) => parseOptionalJsonObject(raw, SECRECY_LOCKS_FILE_PATH, normalizeSecrecyLocksStoreCore),
  )
  if (loaded.loadError) return { reviewResults: [], activeLocks: [], loadError: loaded.loadError }
  const store = loaded.value
  if (!store || store.locks.length === 0 || chapterNumber === undefined) {
    return { reviewResults: [], activeLocks: [] }
  }
  const activeLocks = store.locks.filter((lock) => isSecrecyLockActiveAtChapter(lock, chapterNumber))
  const report = evaluateSecrecyLocksCore({ chapterNumber, text: body, store })
  return {
    activeLocks,
    reviewResults: report.findings.map((f) => ({
      severity: f.severity === "P0" ? "error" : "warning",
      type: "consistency_mechanical",
      message: `[保密锁 ${f.secretId}] ${f.message}`,
      evidence: `scene=${f.sceneIndex}, line=${f.lineNumber}, witness=${f.witness}, lexeme=${f.matchedLexeme}`,
      relatedMemory: SECRECY_LOCKS_FILE_PATH,
      suggestion: f.severity === "P0"
        ? "疑似向禁知见证人泄露未解锁秘密，请调整场景对话/视角或先满足解锁条件（需审校复核确认）"
        : "触发信息差保密锁提示，请核对角色视角与已知信息边界",
    })),
  }
}

async function resolvePreviousCharacterLocations(
  chapterNumber: number,
  characterStatesPromise?: Promise<CharacterStateStore | null>,
): Promise<Record<string, string>> {
  const previousCharacterLocations: Record<string, string> = {}
  if (chapterNumber <= 1 || !characterStatesPromise) return previousCharacterLocations
  const store = await characterStatesPromise.catch((err) => {
    if (!isStrictMissingFileError(err)) {
      logger.warn("unified-mechanical-gate", "characterStatesPromise failed for spatiotemporal guard", {
        error: toErrorMessage(err),
      })
    }
    return null
  })
  if (!store || !Array.isArray(store.characters)) return previousCharacterLocations
  const sliced = sliceCharacterStateStoreAsOf(store, chapterNumber - 1).store
  for (const ch of sliced.characters) {
    if (ch.characterName.trim() && ch.currentLocation.trim()) {
      previousCharacterLocations[ch.characterName.trim()] = ch.currentLocation.trim()
    }
  }
  return previousCharacterLocations
}

function mapSpatiotemporalIssues(
  issues: ReturnType<typeof evaluateSpatiotemporalContinuity>["issues"],
): { p0ReviewResults: NovelReviewResult[]; p1ReviewResults: NovelReviewResult[] } {
  const p0ReviewResults: NovelReviewResult[] = []
  const p1ReviewResults: NovelReviewResult[] = []
  for (const issue of issues) {
    const mapped: NovelReviewResult = {
      severity: issue.severity === "p0" ? "error" : issue.severity === "p1" ? "warning" : "info",
      type: "consistency_mechanical",
      message: `[时空连续性 ${issue.code}] ${issue.message}`,
      evidence: `line=${issue.line ?? 0}, character=${issue.character ?? ""}, from=${issue.from ?? ""}, to=${issue.to ?? ""}`,
      relatedMemory: WORLD_TOPOLOGY_FILE,
      suggestion: issue.severity === "p0"
        ? "存在时空/地理可达性或伤势恢复硬冲突，请修正行程耗时、时间锚点或角色伤势恢复周期"
        : "触发时空连续性提示，请核对章节时间推移与地理/伤势衔接",
    }
    if (issue.severity === "p0") p0ReviewResults.push(mapped)
    else p1ReviewResults.push(mapped)
  }
  return { p0ReviewResults, p1ReviewResults }
}

async function readPreviousFormalChapterRaw(
  projectPath: string,
  prevChapter: number,
  readFileText: (path: string) => Promise<string>,
  listChapters: ((projectPath: string) => Promise<Array<{ name: string; path: string }>>) | undefined,
  logContext: string,
): Promise<string | undefined> {
  try {
    const files = await (listChapters ?? listFormalChaptersFallback)(projectPath)
    const prevFile = files.find((f) => !isDraftChapterFile(f.name) && extractChapterNumber(f.name) === prevChapter)
    if (!prevFile) return undefined
    return await readFileText(prevFile.path)
  } catch (err) {
    if (!isStrictMissingFileError(err)) {
      logger.warn("unified-mechanical-gate", logContext, {
        chapterNumber: prevChapter,
        error: toErrorMessage(err),
      })
    }
    return undefined
  }
}

export async function defaultEvaluateSpatiotemporalGuard(
  projectPath: string,
  body: string,
  chapterNumber: number | undefined,
  readFileText: (path: string) => Promise<string>,
  options?: {
    listChapters?: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
    characterStatesPromise?: Promise<CharacterStateStore | null>
    previousChapterContent?: string
  },
): Promise<{ p0ReviewResults: NovelReviewResult[]; p1ReviewResults: NovelReviewResult[]; loadError?: string }> {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  const loaded = await readOptionalGuardConfig(
    `${root}/${WORLD_TOPOLOGY_FILE}`,
    "world topology",
    readFileText,
    (raw) => ({ value: parseWorldTopologyRaw(raw) }),
  )
  if (loaded.loadError) return { p0ReviewResults: [], p1ReviewResults: [], loadError: loaded.loadError }
  const topology = loaded.value
  if (!topology || chapterNumber === undefined || (topology.locations.length === 0 && topology.injuryDebuffs.length === 0)) {
    return { p0ReviewResults: [], p1ReviewResults: [] }
  }
  const previousCharacterLocations = await resolvePreviousCharacterLocations(
    chapterNumber,
    options?.characterStatesPromise,
  )
  let previousTimestampHours: number | undefined
  if (chapterNumber > 1) {
    const prevChapter = chapterNumber - 1
    const prevText = options?.previousChapterContent?.trim()
      ? options.previousChapterContent
      : await readPreviousFormalChapterRaw(
          projectPath,
          prevChapter,
          readFileText,
          options?.listChapters,
          "previous chapter read skipped for spatiotemporal baseline",
        )
    if (prevText?.trim()) {
      const prevReport = evaluateSpatiotemporalContinuity({
        chapterNumber: prevChapter,
        content: prevText,
        topology,
        ...(Object.keys(previousCharacterLocations).length > 0 ? { previousCharacterLocations } : {}),
      })
      Object.assign(previousCharacterLocations, prevReport.inferredTimeline.finalCharacterLocations)
      if (prevReport.inferredTimeline.anchors.length > 0) {
        previousTimestampHours = prevReport.inferredTimeline.endHours
      }
    }
  }
  const report = evaluateSpatiotemporalContinuity({
    chapterNumber,
    content: body,
    topology,
    ...(Object.keys(previousCharacterLocations).length > 0 ? { previousCharacterLocations } : {}),
    ...(previousTimestampHours !== undefined ? { previousTimestampHours } : {}),
  })
  return mapSpatiotemporalIssues(report.issues)
}

export async function defaultEvaluateZeroFrameSeamGuard(
  projectPath: string,
  body: string,
  chapterNumber: number | undefined,
  readFileText: (path: string) => Promise<string>,
  options?: {
    previousChapterContent?: string
    includeSeamCheck?: boolean
    knownCharacters?: readonly string[]
    activeSecrecyLocks?: readonly SecrecyLockRuleCore[]
    listChapters?: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
  },
): Promise<{
  report?: ZeroFrameSeamReport
  p0ReviewResults: NovelReviewResult[]
  p1ReviewResults: NovelReviewResult[]
}> {
  if (options?.includeSeamCheck === false) return { p0ReviewResults: [], p1ReviewResults: [] }
  let prevText = options?.previousChapterContent?.trim() ? options.previousChapterContent : undefined
  if (!prevText && chapterNumber !== undefined && chapterNumber > 1) {
    const raw = await readPreviousFormalChapterRaw(
      projectPath,
      chapterNumber - 1,
      readFileText,
      options?.listChapters,
      "previous chapter read skipped for zero-frame seam",
    )
    if (raw !== undefined) {
      const extracted = extractDeAiChapterBody(raw)
      prevText = extracted.trim() ? extracted : raw
    }
  }
  if (!prevText?.trim()) return { p0ReviewResults: [], p1ReviewResults: [] }
  const report = verifyZeroFrameSeam({
    previousChapterText: prevText,
    currentChapterText: body,
    ...(chapterNumber !== undefined && chapterNumber > 1 ? { previousChapterNumber: chapterNumber - 1 } : {}),
    ...(chapterNumber !== undefined ? { currentChapterNumber: chapterNumber } : {}),
    ...(options?.knownCharacters ? { knownCharacters: options.knownCharacters } : {}),
    ...(options?.activeSecrecyLocks ? { activeSecrecyLocks: options.activeSecrecyLocks } : {}),
  })
  const { p0ReviewResults, p1ReviewResults } = mapZeroFrameSeamToReviewResults(report)
  return { report, p0ReviewResults, p1ReviewResults }
}

export function evaluateComplianceGuard(
  body: string,
  genre: string | undefined,
  platform: CompliancePlatform | undefined,
  customRedlines: readonly string[] | undefined,
): { p0ReviewResults: NovelReviewResult[]; p1ReviewResults: NovelReviewResult[] } {
  const validPlatform = platform && (COMPLIANCE_PLATFORMS as readonly string[]).includes(platform) ? platform : undefined
  const report = checkComplianceAndOriginality(body, {
    ...(genre ? { genre } : {}),
    ...(validPlatform ? { platform: validPlatform } : {}),
    ...(customRedlines && customRedlines.length > 0 ? { customRedlines: [...customRedlines] } : {}),
  })
  const p0ReviewResults: NovelReviewResult[] = []
  const p1ReviewResults: NovelReviewResult[] = []
  for (const hit of report.complianceHits) {
    if (hit.tier === "hard_redline") {
      p0ReviewResults.push({
        severity: "error",
        type: "compliance_redline",
        message: `[合规红线 ${hit.ruleId}] ${hit.reason}`,
        evidence: `line=${hit.lineNumber}, matched=${hit.matchedText}`,
        relatedMemory: "",
        suggestion: hit.substitutes[0] ?? "删除或架空改写触发平台绝对红线的表述",
      })
    } else {
      p1ReviewResults.push({
        severity: hit.severity === "p2" ? "info" : "warning",
        type: "compliance_warning",
        message: `[合规预警 ${hit.ruleId}] ${hit.reason}`,
        evidence: `line=${hit.lineNumber}, matched=${hit.matchedText}`,
        relatedMemory: "",
        suggestion: hit.substitutes.length > 0
          ? `建议雅化替换为：${hit.substitutes.slice(0, 3).join(" / ")}`
          : "请复核语境并雅化措辞以降低平台机审风险",
      })
    }
  }
  for (const cliche of report.clicheHits) {
    p1ReviewResults.push({
      severity: "info",
      type: "originality_cliche",
      message: `[原创度提示 ${cliche.skeletonId}] 疑似命中高频套路骨架「${cliche.name}」`,
      evidence: `line=${cliche.lineNumber}, matched=${cliche.matchedText}`,
      relatedMemory: "",
      suggestion: cliche.rewriteAngle,
    })
  }
  return { p0ReviewResults, p1ReviewResults }
}

export async function loadOptionalWorkflowConfigReadOnly(
  projectPath: string,
  readFileText: (path: string) => Promise<string>,
): Promise<WorkflowConfig | undefined> {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  const filePath = `${root}/${WORKFLOW_CONFIG_FILE}`
  try {
    const raw = await readFileText(filePath)
    if (!raw.trim()) return undefined
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown
    return normalizeWorkflowConfig(parsed)
  } catch (err) {
    if (!isStrictMissingFileError(err)) {
      logger.warn("unified-mechanical-gate", "optional workflow-config skipped", {
        filePath,
        error: toErrorMessage(err),
      })
    }
    return undefined
  }
}

export function resolveRecipeAndGenre(
  input: {
    recipe?: PipelineRecipeV1
    workflowConfig?: WorkflowConfig | null
    volumeId?: string | number
    genre?: string
  },
  diskWorkflowConfig: WorkflowConfig | undefined,
): {
  resolvedRecipe?: ResolvedPipelineRecipe
  genreProfile?: GenreProfile
  resolvedGenre?: string
} {
  let resolvedRecipe: ResolvedPipelineRecipe | undefined
  try {
    resolvedRecipe = resolveEffectivePipelineRecipe(
      input.recipe ?? input.workflowConfig ?? diskWorkflowConfig,
      input.volumeId,
    )
  } catch (err) {
    logger.warn("unified-mechanical-gate", "resolveEffectivePipelineRecipe degraded", {
      error: toErrorMessage(err),
    })
  }
  const explicitGenre = input.genre?.trim() || undefined
  const genreProfile =
    resolvedRecipe?.genreProfile
    ?? (explicitGenre ? resolveGenreProfile(explicitGenre) : undefined)
  const resolvedGenre =
    explicitGenre
    ?? genreProfile?.deAiGenre
    ?? genreProfile?.outlineCode
    ?? genreProfile?.id
  return {
    ...(resolvedRecipe ? { resolvedRecipe } : {}),
    ...(genreProfile ? { genreProfile } : {}),
    ...(resolvedGenre ? { resolvedGenre } : {}),
  }
}
