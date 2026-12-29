// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * planning-write-tools.ts — 6 项零 LLM 规划/治理写工具门面（TASK-002）。
 *
 * 严格依赖与安全边界：
 * 1. 所有 novel 域符号均经 `@/lib/novel` 顶层 barrel 导入（零深导入）；
 * 2. 严格零 LLM 调用（`llmCalls: 0`），绝不触碰正式章节（`wiki/chapters/*` / `QM/chapters/*`）、
 *    正式记忆（`canon` / `snapshots`）或采纳接口（`acceptChapterDraft`）；
 * 3. `director.commit_phase` 必须调用真实的 `collectProjectSnapshot` + `tryAdvanceDirector` +
 *    `assertIrreversible` + `saveDirectorPersisted`，严禁绕过任何阶段门或回退 `done` 阶段；
 * 4. 全部 6 个工具均要求 `SessionScope::Project`，在 `WriterSub` / `Architect` / `FullLegacy` 可见，
 *    在只读 `Reviewer` Profile 中严格隐藏。
 */

import { EMPTY_BOOK_RULES, REQUIRED_WORLD_LAYERS, bookRulesToPromptFragment, loadBookRules, loadSubplotBoard, loadWorldBlueprint, mergeWorldBlueprintPatch, normalizeBookRules, saveBookRules, saveSubplotBoard, saveWorldBlueprint, validateWorldBlueprint, worldBlueprintToPromptFragment, deriveWorldBlueprint, type BookRules, type Subplot, type SubplotBoardStore, type WorldBlueprint, type WorldBlueprintSeed, type WorldLayer, type WorldValidation } from "@/lib/novel/canon"
import { assertLeaseWritable, withProjectLock } from "@/lib/novel/control-plane"
import { assertIrreversible, collectProjectSnapshot, isPipelineCompleted, loadDirectorPersisted, loadStoryCompass, retryDirector, saveDirectorPersisted, saveStoryCompass, tryAdvanceDirector, updateCompass, type DirectorIdeaInput, type DirectorPersistedFile, type DirectorPhase, type DirectorSnapshot, type StoryCompass } from "@/lib/novel/director"
import { getActiveForeshadowings, loadForeshadowingTracker, markAbandoned, saveForeshadowingTracker, type Foreshadowing, type ForeshadowingStore } from "@/lib/novel/memory"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { applyWaveABookRulesPatch } from "./planning-write-book-rules-wave-a"
import { applyWaveCBookRulesPatch } from "./planning-write-book-rules-wave-c"
import {
  COMMIT_PHASE_KEYS,
  COMPASS_UPDATE_KEYS,
  CROSS_REF_KEYS,
  ERA_CONSTRAINTS_KEYS,
  FORESHADOWING_UPSERT_KEYS,
  GENRE_LOCK_KEYS,
  IDEA_KEYS,
  MAX_CHAPTER_NUMBER,
  MAX_VOLUME_NUMBER,
  PLANNING_DIRECTOR_PHASES,
  PROTAGONIST_KEYS,
  SUBPLOT_UPSERT_KEYS,
  UPSERT_BOOK_RULES_KEYS,
  UPSERT_WORLD_KEYS,
  mergeUniqueStrings,
  parseCompassUpdateParams,
  parseDirectorCommitPhaseParams,
  parseDirectorUpsertWorldParams,
  parseForeshadowingUpsertParams,
  parseRulesUpsertBookRulesParams,
  parseSubplotUpsertParams,
  validateAsciiId,
  type ParsedCompassUpdateParams,
  type ParsedDirectorCommitPhaseParams,
  type ParsedDirectorUpsertWorldParams,
  type ParsedForeshadowingUpsertParams,
  type ParsedRulesUpsertBookRulesParams,
  type ParsedSubplotUpsertParams,
  type PlanningWriteParseOptions,
} from "./planning-write-parsers"

export {
  runBulkSeedPlanningGraph,
  runChapterBatchImportVerified,
} from "./bulk-import-tools"
export {
  COMMIT_PHASE_KEYS,
  COMPASS_UPDATE_KEYS,
  CROSS_REF_KEYS,
  ERA_CONSTRAINTS_KEYS,
  FORESHADOWING_UPSERT_KEYS,
  GENRE_LOCK_KEYS,
  IDEA_KEYS,
  MAX_CHAPTER_NUMBER,
  MAX_VOLUME_NUMBER,
  PLANNING_DIRECTOR_PHASES,
  PROTAGONIST_KEYS,
  SUBPLOT_UPSERT_KEYS,
  UPSERT_BOOK_RULES_KEYS,
  UPSERT_WORLD_KEYS,
  parseCompassUpdateParams,
  parseDirectorCommitPhaseParams,
  parseDirectorUpsertWorldParams,
  parseForeshadowingUpsertParams,
  parseRulesUpsertBookRulesParams,
  parseSubplotUpsertParams,
  validateAsciiId,
  type ParsedCompassUpdateParams,
  type ParsedDirectorCommitPhaseParams,
  type ParsedDirectorUpsertWorldParams,
  type ParsedForeshadowingUpsertParams,
  type ParsedRulesUpsertBookRulesParams,
  type ParsedSubplotUpsertParams,
  type PlanningWriteParseOptions,
}

const PLANNING_WRITE_META = {
  llmCalls: 0 as const,
  draftFirst: true as const,
  formalChaptersMutated: false as const,
}

// ──────────────────────────────────────────────────────────────────────────
// 项目根路径与并发锁原语（纯参数解析与白名单校验已拆至 planning-write-parsers.ts）
// ──────────────────────────────────────────────────────────────────────────

function projectRoot(projectPath: string): string {
  return normalizePath(projectPath).replace(/\/+$/, "")
}

function assertProjectPath(projectPath: string, toolName: string): string {
  const root = projectRoot(projectPath)
  if (!root) throw new Error(`${toolName} 需要已打开的项目`)
  return root
}

// 基础校验原语已拆至 ./planning-write-parsers

interface PlanningLeaseArgs {
  holder?: string
  etag?: string
}

function extractAndStripLeaseParams(
  params: Record<string, unknown>,
  toolName: string,
): { cleanParams: Record<string, unknown>; leaseArgs: PlanningLeaseArgs } {
  const leaseArgs: PlanningLeaseArgs = {}
  const hasHolder = Object.prototype.hasOwnProperty.call(params, "leaseHolder")
  const hasEtag = Object.prototype.hasOwnProperty.call(params, "leaseEtag")
  if (!hasHolder && !hasEtag) {
    return { cleanParams: params, leaseArgs }
  }
  if (hasHolder && params.leaseHolder !== undefined && params.leaseHolder !== null) {
    if (typeof params.leaseHolder !== "string" || params.leaseHolder.trim() === "") {
      throw new Error(`${toolName}: leaseHolder 必须是非空字符串`)
    }
    leaseArgs.holder = params.leaseHolder.trim()
  }
  if (hasEtag && params.leaseEtag !== undefined && params.leaseEtag !== null) {
    if (typeof params.leaseEtag !== "string" || params.leaseEtag.trim() === "") {
      throw new Error(`${toolName}: leaseEtag 必须是非空字符串`)
    }
    leaseArgs.etag = params.leaseEtag.trim()
  }
  const cleanParams: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(params)) {
    if (k === "leaseHolder" || k === "leaseEtag") continue
    cleanParams[k] = v
  }
  return { cleanParams, leaseArgs }
}

async function runLockedPlanning<T>(
  root: string,
  leaseArgs: PlanningLeaseArgs,
  deps:
    | {
        withLock?: <R>(projectPath: string, fn: () => Promise<R>) => Promise<R>
        assertLease?: typeof assertLeaseWritable
      }
    | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  return runLocked(root, deps?.withLock, async () => {
    const check = await (deps?.assertLease ?? assertLeaseWritable)(root, {
      resource: "planning",
      ...(leaseArgs.holder ? { holder: leaseArgs.holder } : {}),
      ...(leaseArgs.etag ? { etag: leaseArgs.etag } : {}),
    })
    if (!check.ok) {
      throw new Error(
        `LEASE_CONFLICT: 规划资源 ${check.resource} 已被 ${check.activeLease.holder} 持有（expiresAt=${check.activeLease.expiresAt}），请先获取或释放租约`,
      )
    }
    return fn()
  })
}

async function runLocked<T>(
  root: string,
  lockRunner: (<R>(projectPath: string, fn: () => Promise<R>) => Promise<R>) | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (lockRunner) return lockRunner(root, fn)
  return withProjectLock(root, fn)
}

// ============================================================================
// 1. director.upsert_world
// ============================================================================

export interface DirectorUpsertWorldDeps {
  loadWorldBlueprint?: (projectPath: string) => Promise<WorldBlueprint | null>
  saveWorldBlueprint?: (projectPath: string, bp: WorldBlueprint) => Promise<void>
  deriveWorldBlueprint?: (
    projectPath: string,
    worldType?: string,
    seed?: WorldBlueprintSeed,
  ) => Promise<WorldBlueprint>
  loadDirectorPersisted?: (projectPath: string) => Promise<DirectorPersistedFile>
  withLock?: <T>(projectPath: string, fn: () => Promise<T>) => Promise<T>
  assertLease?: typeof assertLeaseWritable
}

export interface DirectorUpsertWorldResult {
  projectPath: string
  path: string
  worldType: string
  version: string
  mode: "merge" | "replace"
  blueprint: WorldBlueprint
  validation: WorldValidation
  missingRequiredLayers: WorldLayer[]
  promptFragmentChars: number
  meta: typeof PLANNING_WRITE_META
}

// parseDirectorUpsertWorldParams 已拆至 ./planning-write-parsers 并由顶部具名 re-export

export async function runDirectorUpsertWorld(
  projectPath: string,
  params: Record<string, unknown>,
  deps?: DirectorUpsertWorldDeps,
): Promise<DirectorUpsertWorldResult> {
  const toolName = "director.upsert_world"
  const root = assertProjectPath(projectPath, toolName)
  const { cleanParams, leaseArgs } = extractAndStripLeaseParams(params, toolName)
  const {
    worldType,
    mode,
    layers,
    crossRefs,
    deriveFromEntities,
    fillMissingRequired,
  } = parseDirectorUpsertWorldParams(cleanParams, { toolName })

  const loadBp = deps?.loadWorldBlueprint ?? loadWorldBlueprint
  const saveBp = deps?.saveWorldBlueprint ?? saveWorldBlueprint
  const deriveBp = deps?.deriveWorldBlueprint ?? deriveWorldBlueprint
  const loadDirector = deps?.loadDirectorPersisted ?? loadDirectorPersisted

  return runLockedPlanning(root, leaseArgs, deps, async () => {
    const needsDirector = deriveFromEntities || fillMissingRequired
    // 锁内并行读取既有蓝图与导演立意（loadDirector 自带降级，保持 loadBp 错误优先级不变）
    const [existing, persistedDirector] = await Promise.all([
      loadBp(root),
      needsDirector
        ? loadDirector(root).catch((err) => {
            logger.warn("mcp:planning-write", "loadDirectorPersisted fallback to null", {
              error: toErrorMessage(err),
            })
            return null
          })
        : Promise.resolve(null),
    ])
    const effectiveWorldType = worldType ?? existing?.worldType ?? "fantasy"
    const idea = persistedDirector?.ideaInput

    const base = deriveFromEntities
      ? await deriveBp(root, effectiveWorldType, {
          existing,
          idea,
          fillMissingRequired: false,
        })
      : existing

    const blueprint = mergeWorldBlueprintPatch(base, {
      worldType: effectiveWorldType,
      mode,
      layers,
      crossRefs,
      fillMissingRequired,
      idea,
    })

    await saveBp(root, blueprint)
    const validation = validateWorldBlueprint(blueprint)
    const missingRequiredLayers = REQUIRED_WORLD_LAYERS.filter(
      (layer) => (blueprint.layers[layer] ?? []).length === 0,
    )

    return {
      projectPath: root,
      path: `${root}/.novel/world-blueprint.json`,
      worldType: blueprint.worldType,
      version: blueprint.version,
      mode,
      blueprint,
      validation,
      missingRequiredLayers,
      promptFragmentChars: worldBlueprintToPromptFragment(blueprint).length,
      meta: PLANNING_WRITE_META,
    }
  })
}

// ============================================================================
// 2. director.commit_phase
// ============================================================================

export interface DirectorCommitPhaseDeps {
  loadDirectorPersisted?: (projectPath: string) => Promise<DirectorPersistedFile>
  saveDirectorPersisted?: (projectPath: string, file: DirectorPersistedFile) => Promise<void>
  collectProjectSnapshot?: (
    projectPath: string,
    idea: DirectorIdeaInput,
  ) => Promise<DirectorSnapshot>
  loadWorldBlueprint?: (projectPath: string) => Promise<WorldBlueprint | null>
  withLock?: <T>(projectPath: string, fn: () => Promise<T>) => Promise<T>
  assertLease?: typeof assertLeaseWritable
}

export interface DirectorCommitPhaseResult {
  projectPath: string
  path: string
  previousPhase: DirectorPhase
  currentPhase: DirectorPhase
  advanced: boolean
  completed: boolean
  alreadyCompleted: boolean
  persisted: boolean
  blockedReason: string | null
  gap: string | null
  state: DirectorPersistedFile["state"]
  ideaInput: DirectorIdeaInput
  snapshot: DirectorSnapshot
  meta: typeof PLANNING_WRITE_META
}

export async function runDirectorCommitPhase(
  projectPath: string,
  params: Record<string, unknown>,
  deps?: DirectorCommitPhaseDeps,
): Promise<DirectorCommitPhaseResult> {
  const toolName = "director.commit_phase"
  const root = assertProjectPath(projectPath, toolName)
  const { cleanParams, leaseArgs } = extractAndStripLeaseParams(params, toolName)
  const {
    ideaPatch,
    expectedPhase,
    retryIfFailed,
    persistOnBlocked,
  } = parseDirectorCommitPhaseParams(cleanParams, { toolName })

  const loadPersisted = deps?.loadDirectorPersisted ?? loadDirectorPersisted
  const savePersisted = deps?.saveDirectorPersisted ?? saveDirectorPersisted
  const collectSnap = deps?.collectProjectSnapshot ?? collectProjectSnapshot
  const loadBp = deps?.loadWorldBlueprint ?? loadWorldBlueprint

  return runLockedPlanning(root, leaseArgs, deps, async () => {
    const persisted = await loadPersisted(root)
    const previousPhase = persisted.state.currentPhase

    if (expectedPhase !== undefined && previousPhase !== expectedPhase) {
      throw new Error(
        `${toolName}: expectedPhase 不匹配（期望 ${expectedPhase}，当前阶段为 ${previousPhase}）`,
      )
    }

    const mergedIdea: DirectorIdeaInput = {
      title: ideaPatch?.title ?? persisted.ideaInput.title,
      genre: ideaPatch?.genre ?? persisted.ideaInput.genre,
      coreConflict: ideaPatch?.coreConflict ?? persisted.ideaInput.coreConflict,
    }
    const ideaChanged =
      mergedIdea.title !== persisted.ideaInput.title
      || mergedIdea.genre !== persisted.ideaInput.genre
      || mergedIdea.coreConflict !== persisted.ideaInput.coreConflict

    // 锁内并行采集项目快照与世界蓝图（loadBp 自带降级，保持 collectSnap 错误优先级不变）
    const [snapshot, blueprint] = await Promise.all([
      collectSnap(root, mergedIdea),
      loadBp(root).catch((err) => {
        logger.warn("mcp:planning-write", "loadWorldBlueprint fallback to null", {
          error: toErrorMessage(err),
        })
        return null
      }),
    ])

    if (isPipelineCompleted(persisted.state)) {
      if (ideaChanged) {
        await savePersisted(root, {
          fileVersion: 1,
          state: persisted.state,
          ideaInput: mergedIdea,
        })
      }
      return {
        projectPath: root,
        path: `${root}/.novel/director-pipeline.json`,
        previousPhase,
        currentPhase: persisted.state.currentPhase,
        advanced: false,
        completed: true,
        alreadyCompleted: true,
        persisted: ideaChanged,
        blockedReason: null,
        gap: null,
        state: persisted.state,
        ideaInput: mergedIdea,
        snapshot,
        meta: PLANNING_WRITE_META,
      }
    }

    const baseState =
      retryIfFailed && persisted.state.statuses[previousPhase] === "failed"
        ? retryDirector(persisted.state)
        : persisted.state

    // 必须走真实确定性门控链，严禁绕过阶段门或回退已完成阶段
    const outcome = tryAdvanceDirector(baseState, snapshot, blueprint)
    assertIrreversible(persisted.state, outcome.state)

    const shouldPersistState = outcome.advanced || persistOnBlocked
    const finalState = shouldPersistState ? outcome.state : persisted.state
    const didPersist = shouldPersistState || ideaChanged

    if (didPersist) {
      await savePersisted(root, {
        fileVersion: 1,
        state: finalState,
        ideaInput: mergedIdea,
      })
    }

    return {
      projectPath: root,
      path: `${root}/.novel/director-pipeline.json`,
      previousPhase,
      currentPhase: finalState.currentPhase,
      advanced: outcome.advanced,
      completed: outcome.completed,
      alreadyCompleted: false,
      persisted: didPersist,
      blockedReason: outcome.blockedReason ?? null,
      gap: outcome.gap ?? null,
      state: finalState,
      ideaInput: mergedIdea,
      snapshot,
      meta: PLANNING_WRITE_META,
    }
  })
}

// ============================================================================
// 3. rules.upsert_book_rules
// ============================================================================

export interface RulesUpsertBookRulesDeps {
  loadBookRules?: (projectPath: string) => Promise<BookRules | null>
  saveBookRules?: (projectPath: string, rules: BookRules) => Promise<void>
  withLock?: <T>(projectPath: string, fn: () => Promise<T>) => Promise<T>
  assertLease?: typeof assertLeaseWritable
}

export interface RulesUpsertBookRulesResult {
  projectPath: string
  path: string
  mode: "merge" | "replace"
  rules: BookRules
  promptFragment: string
  meta: typeof PLANNING_WRITE_META
}

// parseRulesUpsertBookRulesParams 已拆至 ./planning-write-parsers 并由顶部具名 re-export

function mergeListField(
  incoming: string[] | undefined,
  existing: string[] | undefined,
  mode: "merge" | "replace",
): string[] {
  if (incoming === undefined) return [...(existing ?? [])]
  return mode === "merge" && existing ? mergeUniqueStrings(existing, incoming) : incoming
}

function mergeBookRulesProtagonist(
  patch: { name: string; personalityLock?: string[]; behavioralConstraints?: string[] } | undefined,
  base: BookRules["protagonist"] | undefined,
  mode: "merge" | "replace",
): BookRules["protagonist"] | undefined {
  if (patch) {
    const prev = mode === "merge" ? base : undefined
    return {
      name: patch.name,
      personalityLock: mergeListField(patch.personalityLock, prev?.personalityLock, mode),
      behavioralConstraints: mergeListField(patch.behavioralConstraints, prev?.behavioralConstraints, mode),
    }
  }
  if (mode === "merge" && base) {
    return {
      name: base.name,
      personalityLock: [...base.personalityLock],
      behavioralConstraints: [...base.behavioralConstraints],
    }
  }
  return undefined
}

function mergeBookRulesEraConstraints(
  patch:
    | {
        enabled: boolean
        anachronismTerms?: string[]
        period?: string
        region?: string
        severity?: "error" | "warn"
        exemptContexts?: string[]
      }
    | undefined,
  base: BookRules["eraConstraints"] | undefined,
  mode: "merge" | "replace",
): BookRules["eraConstraints"] | undefined {
  if (patch) {
    const prev = mode === "merge" ? base : undefined
    const period = patch.period ?? (mode === "merge" ? prev?.period : undefined)
    const region = patch.region ?? (mode === "merge" ? prev?.region : undefined)
    const severity = patch.severity ?? (mode === "merge" ? prev?.severity : undefined)
    const exemptContexts =
      patch.exemptContexts !== undefined
        ? mergeListField(patch.exemptContexts, prev?.exemptContexts, mode)
        : mode === "merge" && prev?.exemptContexts?.length
          ? [...prev.exemptContexts]
          : undefined
    return {
      enabled: patch.enabled,
      anachronismTerms: mergeListField(patch.anachronismTerms, prev?.anachronismTerms, mode),
      ...(period ? { period } : {}),
      ...(region ? { region } : {}),
      ...(severity ? { severity } : {}),
      ...(exemptContexts && exemptContexts.length > 0 ? { exemptContexts } : {}),
    }
  }
  if (mode === "merge" && base) {
    return {
      enabled: base.enabled,
      anachronismTerms: [...base.anachronismTerms],
      ...(base.period ? { period: base.period } : {}),
      ...(base.region ? { region: base.region } : {}),
      ...(base.severity ? { severity: base.severity } : {}),
      ...(base.exemptContexts?.length ? { exemptContexts: [...base.exemptContexts] } : {}),
    }
  }
  return undefined
}

export async function runRulesUpsertBookRules(
  projectPath: string,
  params: Record<string, unknown>,
  deps?: RulesUpsertBookRulesDeps,
): Promise<RulesUpsertBookRulesResult> {
  const toolName = "rules.upsert_book_rules"
  const root = assertProjectPath(projectPath, toolName)
  const { cleanParams, leaseArgs } = extractAndStripLeaseParams(params, toolName)
  const {
    mode,
    version,
    prohibitions,
    allowedDeviations,
    protagonistPatch,
    genreLockPatch,
    eraConstraintsPatch,
    fanficMode,
    waveAPatch,
    waveCPatch,
  } = parseRulesUpsertBookRulesParams(cleanParams, { toolName })

  const loadRules = deps?.loadBookRules ?? loadBookRules
  const saveRules = deps?.saveBookRules ?? saveBookRules

  return runLockedPlanning(root, leaseArgs, deps, async () => {
    const existing = mode === "merge" ? await loadRules(root) : null
    const base: BookRules = existing ?? { ...EMPTY_BOOK_RULES }

    const merged: BookRules = {
      version: version ?? base.version ?? "1.0",
      prohibitions: mergeListField(prohibitions, base.prohibitions, mode),
      allowedDeviations: mergeListField(allowedDeviations, base.allowedDeviations, mode),
    }

    const nextProtagonist = mergeBookRulesProtagonist(protagonistPatch, base.protagonist, mode)
    if (nextProtagonist) merged.protagonist = nextProtagonist

    if (genreLockPatch) {
      const prev = mode === "merge" ? base.genreLock : undefined
      merged.genreLock = {
        primary: genreLockPatch.primary,
        forbidden: mergeListField(genreLockPatch.forbidden, prev?.forbidden, mode),
      }
    } else if (mode === "merge" && base.genreLock) {
      merged.genreLock = {
        primary: base.genreLock.primary,
        forbidden: [...base.genreLock.forbidden],
      }
    }

    const nextEra = mergeBookRulesEraConstraints(eraConstraintsPatch, base.eraConstraints, mode)
    if (nextEra) merged.eraConstraints = nextEra

    const effectiveFanfic = fanficMode ?? (mode === "merge" ? base.fanficMode : undefined)
    if (effectiveFanfic) {
      merged.fanficMode = effectiveFanfic
    }
    if (mode === "merge") {
      if (base.canonLockNames?.length) merged.canonLockNames = [...base.canonLockNames]
      if (base.auDeviations?.length) merged.auDeviations = [...base.auDeviations]
      if (base.oocMarkers?.length) merged.oocMarkers = [...base.oocMarkers]
      if (base.pairing !== undefined) {
        merged.pairing = base.pairing ? [base.pairing[0], base.pairing[1]] : null
      }
    }

    applyWaveABookRulesPatch(merged, base, waveAPatch, mode)
    applyWaveCBookRulesPatch(merged, base, waveCPatch, mode)

    const normalized = normalizeBookRules(merged) ?? { ...EMPTY_BOOK_RULES }
    await saveRules(root, normalized)

    return {
      projectPath: root,
      path: `${root}/.novel/book-rules.json`,
      mode,
      rules: normalized,
      promptFragment: bookRulesToPromptFragment(normalized),
      meta: PLANNING_WRITE_META,
    }
  })
}

// ============================================================================
// 4. compass.update
// ============================================================================

export interface CompassUpdateDeps {
  loadStoryCompass?: (projectPath: string) => Promise<StoryCompass>
  saveStoryCompass?: (projectPath: string, compass: StoryCompass) => Promise<void>
  now?: () => string
  withLock?: <T>(projectPath: string, fn: () => Promise<T>) => Promise<T>
  assertLease?: typeof assertLeaseWritable
}

export interface CompassUpdateResult {
  projectPath: string
  path: string
  compass: StoryCompass
  openThreadCount: number
  addedThreads: string[]
  removedThreads: string[]
  meta: typeof PLANNING_WRITE_META
}

export async function runCompassUpdate(
  projectPath: string,
  params: Record<string, unknown>,
  deps?: CompassUpdateDeps,
): Promise<CompassUpdateResult> {
  const toolName = "compass.update"
  const root = assertProjectPath(projectPath, toolName)
  const { cleanParams, leaseArgs } = extractAndStripLeaseParams(params, toolName)
  const { patch } = parseCompassUpdateParams(cleanParams, { toolName })

  const loadCompass = deps?.loadStoryCompass ?? loadStoryCompass
  const saveCompass = deps?.saveStoryCompass ?? saveStoryCompass
  const nowFn = deps?.now ?? (() => new Date().toISOString())

  return runLockedPlanning(root, leaseArgs, deps, async () => {
    const before = await loadCompass(root)
    const beforeSet = new Set(before.openThreads)
    const after = updateCompass(before, patch, { now: nowFn() })
    await saveCompass(root, after)

    const afterSet = new Set(after.openThreads)
    const addedThreads = after.openThreads.filter((t) => !beforeSet.has(t))
    const removedThreads = before.openThreads.filter((t) => !afterSet.has(t))

    return {
      projectPath: root,
      path: `${root}/.novel/story-compass.json`,
      compass: after,
      openThreadCount: after.openThreads.length,
      addedThreads,
      removedThreads,
      meta: PLANNING_WRITE_META,
    }
  })
}

// ============================================================================
// 5. foreshadowing.upsert
// ============================================================================

export interface ForeshadowingUpsertDeps {
  loadForeshadowingTracker?: (projectPath: string) => Promise<ForeshadowingStore>
  saveForeshadowingTracker?: (projectPath: string, store: ForeshadowingStore) => Promise<void>
  now?: () => string
  withLock?: <T>(projectPath: string, fn: () => Promise<T>) => Promise<T>
  assertLease?: typeof assertLeaseWritable
}

export interface ForeshadowingUpsertResult {
  projectPath: string
  path: string
  action: "created" | "updated"
  item: Foreshadowing
  totalCount: number
  activeCount: number
  meta: typeof PLANNING_WRITE_META
}

async function generateStableAsciiId(
  prefix: string,
  label: string,
  existingIds: ReadonlySet<string>,
): Promise<string> {
  const digest = (await computeCheckpointDigest(`${prefix}:${label}`)).slice(0, 12)
  let candidate = `${prefix}_${digest}`
  let suffix = 2
  while (existingIds.has(candidate)) {
    candidate = `${prefix}_${digest}_${suffix}`
    suffix += 1
  }
  return candidate
}

function resolveUpsertedForeshadowSource(existing: Foreshadowing): "manual" | "mcp" {
  return existing.source === "manual" ? "manual" : "mcp"
}

function buildSchedulePatch(
  parsed: ReturnType<typeof parseForeshadowingUpsertParams>,
  existing?: Foreshadowing,
): Partial<Foreshadowing> {
  const horizon = parsed.horizon ?? existing?.horizon
  const targetVolume = parsed.targetVolume ?? existing?.targetVolume
  const targetPayoffRange = parsed.targetPayoffRange ?? existing?.targetPayoffRange
  const nextTouchChapter = parsed.nextTouchChapter ?? existing?.nextTouchChapter
  return {
    ...(horizon !== undefined ? { horizon } : {}),
    ...(targetVolume !== undefined ? { targetVolume } : {}),
    ...(targetPayoffRange !== undefined ? { targetPayoffRange } : {}),
    ...(nextTouchChapter !== undefined ? { nextTouchChapter } : {}),
  }
}

function mergeUpdatedForeshadowing(
  base: Foreshadowing,
  parsed: ReturnType<typeof parseForeshadowingUpsertParams>,
): Foreshadowing {
  const existing =
    parsed.status === "abandoned" && base.status !== "abandoned" ? markAbandoned(base) : base
  const nextResolvedChapter = parsed.resolvedChapter ?? existing.resolvedChapter
  return {
    ...existing,
    name: parsed.name ?? existing.name,
    description: parsed.description ?? existing.description,
    status: parsed.status ?? existing.status,
    plantedChapter: parsed.plantedChapter ?? existing.plantedChapter,
    advancedChapters: parsed.advancedChapters ?? [...existing.advancedChapters],
    ...(nextResolvedChapter !== undefined ? { resolvedChapter: nextResolvedChapter } : {}),
    ...buildSchedulePatch(parsed, existing),
    relatedCharacters: parsed.relatedCharacters ?? [...existing.relatedCharacters],
    relatedEvents: parsed.relatedEvents ?? [...existing.relatedEvents],
    notes: parsed.notes ?? existing.notes,
    source: resolveUpsertedForeshadowSource(existing),
  }
}

function createNewForeshadowing(
  assignedId: string,
  name: string,
  parsed: ReturnType<typeof parseForeshadowingUpsertParams>,
): Foreshadowing {
  return {
    id: assignedId,
    name,
    description: parsed.description ?? "",
    status: parsed.status ?? "planted",
    plantedChapter: parsed.plantedChapter ?? 1,
    advancedChapters: parsed.advancedChapters ?? [],
    ...(parsed.resolvedChapter !== undefined ? { resolvedChapter: parsed.resolvedChapter } : {}),
    ...buildSchedulePatch(parsed),
    relatedCharacters: parsed.relatedCharacters ?? [],
    relatedEvents: parsed.relatedEvents ?? [],
    notes: parsed.notes ?? "",
    source: "mcp",
  }
}

// parseForeshadowingUpsertParams 已拆至 ./planning-write-parsers 并由顶部具名 re-export

export async function runForeshadowingUpsert(
  projectPath: string,
  params: Record<string, unknown>,
  deps?: ForeshadowingUpsertDeps,
): Promise<ForeshadowingUpsertResult> {
  const toolName = "foreshadowing.upsert"
  const root = assertProjectPath(projectPath, toolName)
  const { cleanParams, leaseArgs } = extractAndStripLeaseParams(params, toolName)
  const parsed = parseForeshadowingUpsertParams(cleanParams, { toolName })

  const loadTracker = deps?.loadForeshadowingTracker ?? loadForeshadowingTracker
  const saveTracker = deps?.saveForeshadowingTracker ?? saveForeshadowingTracker
  const nowFn = deps?.now ?? (() => new Date().toISOString())

  return runLockedPlanning(root, leaseArgs, deps, async () => {
    const store = await loadTracker(root)
    const items = [...store.items]
    const existingIndex =
      parsed.id !== undefined
        ? items.findIndex((entry) => entry.id === parsed.id)
        : items.findIndex((entry) => entry.name.trim() === parsed.name)

    let action: "created" | "updated"
    let upserted: Foreshadowing

    if (existingIndex >= 0) {
      action = "updated"
      upserted = mergeUpdatedForeshadowing(items[existingIndex], parsed)
      items[existingIndex] = upserted
    } else {
      if (parsed.name === undefined) {
        throw new Error(`${toolName}: 新建伏笔（id=${parsed.id} 不存在）时必须提供 \`name\``)
      }
      if (parsed.status === "abandoned") {
        throw new Error(`${toolName}: 新建伏笔不允许直接设为 abandoned（请先创建 planted/advanced）`)
      }
      action = "created"
      const existingIds = new Set(items.map((entry) => entry.id))
      const assignedId = parsed.id ?? (await generateStableAsciiId("fs", parsed.name, existingIds))
      upserted = createNewForeshadowing(assignedId, parsed.name, parsed)
      items.push(upserted)
    }

    const nextStore: ForeshadowingStore = {
      items,
      lastUpdated: nowFn(),
    }
    await saveTracker(root, nextStore)

    return {
      projectPath: root,
      path: `${root}/.novel/foreshadowing-tracker.json`,
      action,
      item: upserted,
      totalCount: nextStore.items.length,
      activeCount: getActiveForeshadowings(nextStore).length,
      meta: PLANNING_WRITE_META,
    }
  })
}

// ============================================================================
// 6. subplot.upsert
// ============================================================================

export interface SubplotUpsertDeps {
  loadSubplotBoard?: (projectPath: string) => Promise<SubplotBoardStore>
  saveSubplotBoard?: (projectPath: string, store: SubplotBoardStore) => Promise<void>
  now?: () => string
  withLock?: <T>(projectPath: string, fn: () => Promise<T>) => Promise<T>
  assertLease?: typeof assertLeaseWritable
}

export interface SubplotUpsertResult {
  projectPath: string
  path: string
  action: "created" | "updated"
  item: Subplot
  totalCount: number
  activeCount: number
  meta: typeof PLANNING_WRITE_META
}

export async function runSubplotUpsert(
  projectPath: string,
  params: Record<string, unknown>,
  deps?: SubplotUpsertDeps,
): Promise<SubplotUpsertResult> {
  const toolName = "subplot.upsert"
  const root = assertProjectPath(projectPath, toolName)
  const { cleanParams, leaseArgs } = extractAndStripLeaseParams(params, toolName)
  const {
    id,
    title,
    status,
    startChapter,
    resolvedChapter,
    lastSeenChapter,
    targetResolutionChapter,
    abandoned,
    relatedCharacters,
    summary,
    progressEntry,
    progress,
    notes,
  } = parseSubplotUpsertParams(cleanParams, { toolName })

  const loadBoard = deps?.loadSubplotBoard ?? loadSubplotBoard
  const saveBoard = deps?.saveSubplotBoard ?? saveSubplotBoard
  const nowFn = deps?.now ?? (() => new Date().toISOString())

  return runLockedPlanning(root, leaseArgs, deps, async () => {
    const store = await loadBoard(root)
    const items = [...store.items]
    const existingIndex =
      id !== undefined
        ? items.findIndex((entry) => entry.id === id)
        : items.findIndex((entry) => entry.title.trim() === title)

    let action: "created" | "updated"
    let upserted: Subplot

    if (existingIndex >= 0) {
      action = "updated"
      const existing = items[existingIndex]
      const baseProgress = progress !== undefined ? [...progress] : [...existing.progress]
      if (progressEntry && baseProgress[baseProgress.length - 1] !== progressEntry) {
        baseProgress.push(progressEntry)
      }
      const nextResolved = resolvedChapter !== undefined ? resolvedChapter : existing.resolvedChapter
      const nextLastSeen = lastSeenChapter !== undefined ? lastSeenChapter : existing.lastSeenChapter
      const nextTarget =
        targetResolutionChapter !== undefined
          ? targetResolutionChapter
          : existing.targetResolutionChapter
      const nextAbandoned = abandoned !== undefined ? abandoned : existing.abandoned

      upserted = {
        ...existing,
        title: title ?? existing.title,
        status: status ?? existing.status,
        startChapter: startChapter ?? existing.startChapter,
        ...(nextResolved !== undefined ? { resolvedChapter: nextResolved } : {}),
        ...(nextLastSeen !== undefined ? { lastSeenChapter: nextLastSeen } : {}),
        ...(nextTarget !== undefined ? { targetResolutionChapter: nextTarget } : {}),
        ...(nextAbandoned !== undefined ? { abandoned: nextAbandoned } : {}),
        relatedCharacters: relatedCharacters ?? [...existing.relatedCharacters],
        summary: summary ?? existing.summary,
        progress: baseProgress,
        notes: notes ?? existing.notes,
      }
      items[existingIndex] = upserted
    } else {
      if (title === undefined) {
        throw new Error(`${toolName}: 新建支线（id=${id} 不存在）时必须提供 \`title\``)
      }
      action = "created"
      const existingIds = new Set(items.map((entry) => entry.id))
      const assignedId = id ?? (await generateStableAsciiId("sp", title, existingIds))
      const initialProgress = progress !== undefined ? [...progress] : []
      if (progressEntry && initialProgress[initialProgress.length - 1] !== progressEntry) {
        initialProgress.push(progressEntry)
      }
      upserted = {
        id: assignedId,
        title,
        status: status ?? "active",
        startChapter: startChapter ?? 1,
        ...(resolvedChapter !== undefined ? { resolvedChapter } : {}),
        ...(lastSeenChapter !== undefined ? { lastSeenChapter } : {}),
        ...(targetResolutionChapter !== undefined ? { targetResolutionChapter } : {}),
        ...(abandoned !== undefined ? { abandoned } : {}),
        relatedCharacters: relatedCharacters ?? [],
        summary: summary ?? "",
        progress: initialProgress,
        notes: notes ?? "",
      }
      items.push(upserted)
    }

    const nextStore: SubplotBoardStore = {
      items,
      lastUpdated: nowFn(),
    }
    await saveBoard(root, nextStore)

    return {
      projectPath: root,
      path: `${root}/.novel/subplot-board.json`,
      action,
      item: upserted,
      totalCount: nextStore.items.length,
      activeCount: nextStore.items.filter((s) => s.status !== "resolved" && s.abandoned !== true)
        .length,
      meta: PLANNING_WRITE_META,
    }
  })
}
