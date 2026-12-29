/**
 * `state-bridge` 章节选择、草稿元数据、大纲写入与内部只读辅助（从 `state-bridge.ts` 拆分）。
 *
 * 注意：`state-bridge.ts` 对外保持 P0 零写前缀导出契约，本模块内部写入辅助函数绝不可由 `state-bridge.ts` 重导出。
 */

import { createDirectory, writeFileAtomic } from "@/commands/fs"
import { loadWorldBlueprint, validateWorldBlueprint } from "@/lib/novel/canon"
import { draftNeedsGateReview, getDraftGateStatus, isExplicitManualSource, readDraftChapterNumber } from "@/lib/novel/chapter"
import { DRAFTS_DIR, type ChapterDraft } from "@/lib/novel/control-plane"
import {
  DIRECTOR_PHASES,
  collectPhaseGateInput,
  collectProjectSnapshot,
  hasPersistedDirectorState,
  loadDirectorPersisted,
  parseOutlineMarkdownToModel,
  phaseGapHint,
  saveOutlineModel,
  tryAdvanceDirector,
  upsertCharacterEntity,
  validateOutlineModel,
} from "@/lib/novel/director"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import { activateProjectLifecycle } from "@/lib/project-activation"
import { registerProjectResetCallback } from "@/lib/project-reset-registry"
import { logger, toErrorMessage } from "@/lib/utils"

import { sameInspectedChapter, type InspectedChapter } from "./context-inspection"
import {
  buildMechanicalGateWorkflowHint,
  type MechanicalGateAnyReport,
  type MechanicalGateDetailLevel,
  type MechanicalGateSummary,
} from "./mechanical-gate"
import {
  CONTROL_CHAR_RE,
  FORBIDDEN_FILENAME_CHAR_RE,
  MAX_OUTLINE_FILENAME_CHARS,
  MAX_OUTLINE_WRITE_CHARS,
  OUTLINE_WRITE_PARAM_KEYS,
  WINDOWS_RESERVED_BASENAME_RE,
  projectRoot,
  type StateBridgeDeps,
  type StateRequestPayload,
} from "./state-bridge-types"

export async function upsertCharacterEntityFromParams(
  projectPath: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  const read = (field: string): string => {
    const raw = params[field]
    if (typeof raw !== "string" || raw.trim() === "") {
      throw new Error(`character.upsert 需要非空字符串参数 ${field}`)
    }
    return raw.trim()
  }
  const role = read("role")
  if (role !== "protagonist" && role !== "antagonist" && role !== "supporting") {
    throw new Error(`character.upsert 的 role 只接受 protagonist / antagonist / supporting，收到 ${role}`)
  }
  const summary = typeof params.summary === "string" && params.summary.trim() ? params.summary.trim() : undefined
  const aliases = Array.isArray(params.aliases)
    ? params.aliases.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim())
    : undefined
  const relationships = Array.isArray(params.relationships)
    ? params.relationships
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item))
        .map((item) => {
          const target = typeof item.target === "string" ? item.target.trim() : ""
          const relation = typeof item.relation === "string" ? item.relation.trim() : ""
          if (!target || !relation) {
            throw new Error("character.upsert 的 relationships 每项需要非空 target 与 relation")
          }
          const note = typeof item.note === "string" && item.note.trim() ? item.note.trim() : undefined
          return { target, relation, ...(note ? { note } : {}) }
        })
    : undefined
  const entry = {
    name: read("name"),
    role,
    desire: read("desire"),
    flaw: read("flaw"),
    ...(summary ? { summary } : {}),
    ...(aliases && aliases.length > 0 ? { aliases } : {}),
    ...(relationships && relationships.length > 0 ? { relationships } : {}),
  }
  const path = await upsertCharacterEntity(projectPath, entry)
  return {
    name: entry.name,
    role: entry.role,
    path,
    ...(relationships && relationships.length > 0 ? { relationshipCount: relationships.length } : {}),
  }
}

/** 读取单个 localStorage 键的原始值（不存在返回 null）。 */
export function readLocalStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key)
  } catch {
    throw new Error(`localStorage 不可读（键 ${key}）`)
  }
}

/** 取当前项目路径；未打开项目时抛出明确错误（不返回空字符串让上层自己猜）。 */
export function requireProjectPath(deps: StateBridgeDeps): string {
  const path = deps.readProjectPath()
  if (!path || path.trim() === "") {
    throw new Error("未打开项目：请先在应用中打开一个项目")
  }
  return path
}

export async function defaultActivateProject(params: {
  path: string
  name?: string
  mode: "create" | "open" | "switch"
}): Promise<{ projectPath: string; projectId: string; name: string; mode: "create" | "open" | "switch" }> {
  return activateProjectLifecycle({
    path: params.path,
    name: params.name,
    mode: params.mode,
    emptyPathError: "op=project-activate 需要非空项目路径",
    ownershipConflictVerb: "覆盖激活",
  })
}

function chapterOrderKey(name: string): number {
  const match = /(\d+)/.exec(name)
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER
}

const CHAPTER_NAME_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })

/** 章节名排序：先按文件名里的章号，同号再按名称。 */
export function compareChapterName(a: string, b: string): number {
  const diff = chapterOrderKey(a) - chapterOrderKey(b)
  if (diff !== 0) return diff
  return CHAPTER_NAME_COLLATOR.compare(a, b)
}

function normalizeChapterSelector(selector: string): string {
  const trimmed = selector.trim()
  if (trimmed === "") {
    throw new Error("chapter.read 需要章节序号或文件名")
  }
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..") || trimmed.includes("\0")) {
    throw new Error(`非法章节选择器（禁止路径分隔符或上级目录引用）：${trimmed}`)
  }
  return trimmed
}

/** 在已按 `compareChapterName` 排好序的章节列表中解析选择器（避免二次排序）。 */
function resolveChapterFromSorted(
  sorted: readonly { name: string; path: string }[],
  selector: string,
): { name: string; path: string } {
  const trimmed = normalizeChapterSelector(selector)
  if (/^\d+$/.test(trimmed)) {
    const index = Number(trimmed)
    if (index < 1 || index > sorted.length) {
      throw new Error(`章节序号越界：${index}（当前共 ${sorted.length} 章）`)
    }
    return sorted[index - 1]
  }
  const byName = sorted.find((c) => c.name === trimmed || c.path.endsWith(`/${trimmed}`))
  if (!byName) {
    throw new Error(`找不到章节文件：${trimmed}`)
  }
  return byName
}

/** 把章节标识解析成文件。 */
export function resolveChapter(
  chapters: { name: string; path: string }[],
  selector: string,
): { name: string; path: string } {
  const trimmed = normalizeChapterSelector(selector)
  const sorted = [...chapters].sort((a, b) => compareChapterName(a.name, b.name))
  return resolveChapterFromSorted(sorted, trimmed)
}

/**
 * 把章节标识解析成**精确条目**（`context-inspect` 用）。
 */
export function selectChapter(
  chapters: { name: string; path: string }[],
  selector: string,
): InspectedChapter {
  const trimmed = normalizeChapterSelector(selector)
  const sorted = [...chapters].sort((a, b) => compareChapterName(a.name, b.name))
  const entry = resolveChapterFromSorted(sorted, trimmed)
  const index = sorted.findIndex((c) => c.path === entry.path && c.name === entry.name)
  const ordinal = index >= 0 ? index + 1 : 1
  const number = chapterOrderKey(entry.name)
  return {
    index: ordinal,
    number: Number.isFinite(number) && number !== Number.MAX_SAFE_INTEGER ? number : ordinal,
    name: entry.name,
    path: entry.path,
  }
}

/** 按行切片，返回内容与是否被截断。 */
export function sliceLines(
  content: string,
  offset: number,
  limit: number,
): { text: string; totalLines: number; truncated: boolean } {
  const lines = content.split(/\r?\n/)
  const start = Math.max(0, Math.min(offset, lines.length))
  const end = Math.min(lines.length, start + limit)
  return {
    text: lines.slice(start, end).join("\n"),
    totalLines: lines.length,
    truncated: end < lines.length,
  }
}

/** 构造草稿元信息摘要（`draft-list` / `draft-read` 专用，严禁携带正文 `content`）。 */
export function summarizeDraftMetadata(projectPath: string, draft: ChapterDraft) {
  const isPartial = draft.partial === true || draft.adoptionGate?.status === "partial"
  const isUngatedManual = draft.adoptionGate === undefined && isExplicitManualSource(draft.sourceConversationId)
  const effectiveGate =
    isPartial
      ? { status: "partial" as const }
      : draft.adoptionGate ?? (isUngatedManual ? undefined : { status: "unassessed" as const })
  const adoptionGated = effectiveGate !== undefined || isPartial
  const effectiveDraft =
    effectiveGate === draft.adoptionGate
      ? draft
      : { ...draft, adoptionGate: effectiveGate }
  const gateStatus = getDraftGateStatus(effectiveDraft)
  return {
    draftId: draft.id,
    chapterName: draft.chapterName,
    chapterNumber: readDraftChapterNumber(draft.chapterName) ?? null,
    status: draft.status,
    createdAt: draft.createdAt,
    chars: draft.content.length,
    partial: draft.partial === true,
    adoptionGated,
    gateStatus,
    needsGateReview: draftNeedsGateReview(effectiveDraft),
    sourceConversationId: draft.sourceConversationId ?? null,
    sourceMessageId: draft.sourceMessageId ?? null,
    parentDraftId: draft.parentDraftId ?? null,
    revisionRound: draft.revisionRound ?? 0,
    path: `${projectRoot(projectPath)}/${DRAFTS_DIR}/${draft.id}.md`,
  }
}

export const MAX_INSPECT_JOBS = 16

export type InspectJobKind = "inspect" | "prepare"

export type InspectJobEntry =
  | { kind: InspectJobKind; status: "running"; startedAt: number; projectPath?: string }
  | { kind: InspectJobKind; status: "done"; startedAt: number; finishedAt: number; value: unknown; projectPath?: string }
  | { kind: InspectJobKind; status: "failed"; startedAt: number; finishedAt: number; error: string; projectPath?: string }

export const inspectJobs = new Map<string, InspectJobEntry>()
let inspectJobSeq = 0
let inspectJobsEpoch = 0

export function getInspectJobsEpoch(): number {
  return inspectJobsEpoch
}

export function clearInspectJobs(): void {
  inspectJobsEpoch += 1
  inspectJobs.clear()
}

registerProjectResetCallback("mcp:state-bridge-inspect-jobs", () => {
  clearInspectJobs()
})

export function nextInspectJobId(kind: InspectJobKind): string {
  inspectJobSeq += 1
  const prefix = kind === "prepare" ? "cprepare" : "cinspect"
  return `${prefix}_${Date.now().toString(36)}_${inspectJobSeq.toString(36)}`
}

export function pruneInspectJobsIfNeeded(): void {
  if (inspectJobs.size <= MAX_INSPECT_JOBS) return
  const finished = [...inspectJobs.entries()]
    .filter((entry): entry is [string, Extract<InspectJobEntry, { status: "done" | "failed" }>] => entry[1].status !== "running")
    .sort((a, b) => a[1].finishedAt - b[1].finishedAt)
  for (const [id] of finished) {
    if (inspectJobs.size <= MAX_INSPECT_JOBS) break
    inspectJobs.delete(id)
  }
}

/** 私有只读聚合：`director-check`（零 LLM、零磁盘写）。 */
export async function runDirectorCheckReadOnly(
  projectPath: string,
  overrides?: StateBridgeDeps["directorCheckDeps"],
): Promise<Record<string, unknown>> {
  const hasPersistedFn = overrides?.hasPersistedDirectorState ?? hasPersistedDirectorState
  const loadPersistedFn = overrides?.loadDirectorPersisted ?? loadDirectorPersisted
  const loadWorldFn = overrides?.loadWorldBlueprint ?? loadWorldBlueprint
  const collectSnapshotFn = overrides?.collectProjectSnapshot ?? collectProjectSnapshot

  const [hasPersistedState, persisted, worldBlueprint] = await Promise.all([
    hasPersistedFn(projectPath),
    loadPersistedFn(projectPath),
    loadWorldFn(projectPath).catch((err) => {
      logger.warn("mcp:state-bridge", "loadWorldBlueprint fallback to null", {
        error: toErrorMessage(err),
      })
      return null
    }),
  ])

  const snapshot = await collectSnapshotFn(projectPath, persisted.ideaInput)
  const phaseGateInput = collectPhaseGateInput(snapshot, worldBlueprint)
  const probe = tryAdvanceDirector(persisted.state, snapshot, worldBlueprint)
  const gapHint = probe.advanced
    ? null
    : (probe.gap ?? phaseGapHint(persisted.state.currentPhase, snapshot))
  const completed = DIRECTOR_PHASES.every((phase) => persisted.state.statuses[phase] === "done")
  const worldValidation = worldBlueprint?.layers ? validateWorldBlueprint(worldBlueprint) : null

  return {
    projectPath,
    hasPersistedState,
    persistedState: persisted.state,
    ideaInput: persisted.ideaInput,
    currentPhase: persisted.state.currentPhase,
    completed,
    snapshot,
    phaseGateInput,
    worldBlueprintPresent: worldBlueprint !== null,
    worldValidation,
    probe: {
      canAdvance: probe.advanced,
      wouldAdvanceTo: probe.advanced && !probe.completed ? probe.state.currentPhase : null,
      wouldComplete: probe.completed,
      blockedReason: probe.blockedReason ?? null,
      gapHint,
    },
    meta: {
      readOnly: true,
      llmCalls: 0,
      diskWrites: 0,
    },
  }
}

function validateOutlineFilename(raw: unknown): string {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error("outline-write 需要非空字符串参数 filename")
  }
  if (raw !== raw.trim()) {
    throw new Error("outline-write 的 filename 不允许包含首尾空白字符")
  }
  if (raw.length > MAX_OUTLINE_FILENAME_CHARS) {
    throw new Error(`outline-write 的 filename 超过 ${MAX_OUTLINE_FILENAME_CHARS} 字符上限`)
  }
  if (
    raw.includes("..")
    || FORBIDDEN_FILENAME_CHAR_RE.test(raw)
    || CONTROL_CHAR_RE.test(raw)
  ) {
    throw new Error(`outline-write 的 filename 非法（禁止路径分隔符、..、冒号或控制字符）：${raw}`)
  }
  if (!raw.toLowerCase().endsWith(".md")) {
    throw new Error(`outline-write 的 filename 必须以 .md 结尾：${raw}`)
  }
  if (raw.startsWith(".")) {
    throw new Error(`outline-write 的 filename 不允许以点号开头：${raw}`)
  }
  const stem = raw.slice(0, -3)
  if (!stem || stem.endsWith(".")) {
    throw new Error(`outline-write 的 filename 缺少有效文件名主体：${raw}`)
  }
  const firstSegment = (stem.split(".")[0] ?? "").trimEnd()
  if (WINDOWS_RESERVED_BASENAME_RE.test(firstSegment)) {
    throw new Error(`outline-write 的 filename 命中 Windows 保留设备名：${raw}`)
  }
  return raw
}

function validateOutlineWriteParams(params: Record<string, unknown>): {
  filename: string
  content: string
  syncModel: boolean
} {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw new Error("outline-write 的 params 必须是对象")
  }
  for (const key of Object.keys(params)) {
    if (!OUTLINE_WRITE_PARAM_KEYS.has(key)) {
      throw new Error(`outline-write 的参数未知：${key}`)
    }
  }
  const filename = validateOutlineFilename(params.filename)
  if (typeof params.content !== "string" || params.content.trim().length === 0) {
    throw new Error("outline-write 的 content 必须是非空字符串")
  }
  if (params.content.length > MAX_OUTLINE_WRITE_CHARS) {
    throw new Error(`outline-write 的 content 超过 ${MAX_OUTLINE_WRITE_CHARS} 字符上限`)
  }
  if (params.syncModel !== undefined && typeof params.syncModel !== "boolean") {
    throw new Error("outline-write 的 syncModel 必须是 boolean")
  }
  for (const leaseKey of ["leaseHolder", "leaseEtag"] as const) {
    const val = params[leaseKey]
    if (val !== undefined && val !== null && typeof val !== "string") {
      throw new Error(`outline-write 的 ${leaseKey} 必须是 string`)
    }
  }
  return { filename, content: params.content, syncModel: params.syncModel !== false }
}

interface OutlineModelSyncOutcome {
  modelSynced: boolean
  modelPath: string | null
  modelSyncSkippedReason: string | null
  parseSummary: {
    confidence: string
    confidenceScore: number
    chapterCount: number
    volumeCount: number
    warnings: string[]
    validationOk: boolean
    validationIssues: string[]
  } | null
}

async function syncOutlineModelIfEnabled(
  projectPath: string,
  content: string,
  syncModel: boolean,
  saveModel: (projectPath: string, model: ReturnType<typeof parseOutlineMarkdownToModel>["model"]) => Promise<{ path: string }>,
): Promise<OutlineModelSyncOutcome> {
  if (!syncModel) {
    return {
      modelSynced: false,
      modelPath: null,
      modelSyncSkippedReason: "disabled_by_caller",
      parseSummary: null,
    }
  }
  const parsed = parseOutlineMarkdownToModel(content, { updatedAt: new Date().toISOString() })
  const validation = validateOutlineModel(parsed.model)
  const parseSummary = {
    confidence: parsed.confidence,
    confidenceScore: parsed.confidenceScore,
    chapterCount: parsed.signals.chapterCount,
    volumeCount: parsed.model.volumes.length,
    warnings: parsed.warnings,
    validationOk: validation.ok,
    validationIssues: validation.issues,
  }
  if (validation.ok && validation.issues.length === 0 && parsed.signals.chapterCount > 0) {
    const saved = await saveModel(projectPath, parsed.model)
    return { modelSynced: true, modelPath: saved.path, modelSyncSkippedReason: null, parseSummary }
  }
  return {
    modelSynced: false,
    modelPath: null,
    modelSyncSkippedReason: parsed.signals.chapterCount <= 0 ? "no_chapters_parsed" : "validation_failed",
    parseSummary,
  }
}

export async function executeOutlineWrite(
  projectPath: string,
  params: Record<string, unknown>,
  deps: StateBridgeDeps,
): Promise<Record<string, unknown>> {
  const { filename, content, syncModel } = validateOutlineWriteParams(params)
  const root = projectRoot(projectPath)
  const outlinesDir = `${root}/wiki/outlines`
  const targetPath = `${outlinesDir}/${filename}`

  const ensureDir = deps.outlineWriteDeps?.createDirectory ?? createDirectory
  const writeAtomic = deps.outlineWriteDeps?.writeFileAtomic ?? writeFileAtomic
  const saveModel = deps.outlineWriteDeps?.saveOutlineModel ?? saveOutlineModel

  await ensureDir(outlinesDir)
  await writeAtomic(targetPath, content)

  let syncOutcome: OutlineModelSyncOutcome
  try {
    syncOutcome = await syncOutlineModelIfEnabled(projectPath, content, syncModel, saveModel)
  } finally {
    deps.onDraftWritten?.()
  }

  return {
    projectPath,
    filename,
    path: targetPath,
    chars: content.length,
    contentSha256: await computeCheckpointDigest(content),
    ...syncOutcome,
  }
}

export async function prepareContextInspect(
  payload: StateRequestPayload,
  deps: StateBridgeDeps,
): Promise<{
  projectPath: string
  chapter: InspectedChapter
  params: Record<string, unknown>
  recheckChapter: () => Promise<void>
}> {
  const projectPath = requireProjectPath(deps)
  const params = payload.params ?? {}
  const selector = typeof params.chapter === "string" ? params.chapter : ""
  if (selector.trim() === "") {
    throw new Error("context-inspect 需要 params.chapter（章节序号或文件名）")
  }
  const chapters = await deps.listChapters(projectPath)
  if (chapters.length === 0) {
    throw new Error(`项目下没有章节文件：${projectPath}/wiki/chapters`)
  }
  const chapter = selectChapter(chapters, selector)
  const recheckChapter = async (): Promise<void> => {
    if (deps.readProjectPath() !== projectPath) {
      throw new Error("context-inspect 拒绝：项目在回读期间发生变化，请重跑")
    }
    const after = await deps.listChapters(projectPath)
    if (deps.readProjectPath() !== projectPath) {
      throw new Error("context-inspect 拒绝：项目在回读期间发生变化，请重跑")
    }
    let recheck: InspectedChapter
    try {
      recheck = selectChapter(after, selector)
    } catch {
      throw new Error("context-inspect 拒绝：章节在回读期间发生变化，请重跑")
    }
    if (!sameInspectedChapter(recheck, chapter)) {
      throw new Error(
        `context-inspect 拒绝：章节在回读期间发生变化（${chapter.name}, index=${chapter.index}, number=${chapter.number} → ${recheck.name}, index=${recheck.index}, number=${recheck.number}），请重跑`,
      )
    }
  }
  return { projectPath, chapter, params, recheckChapter }
}

/** 为 `gate-check-mechanical` 兜底生成精简 `workflowHint`（真实门面已自带时原样保留）。 */
export function resolveMechanicalGateWorkflowHint(
  report: MechanicalGateAnyReport,
  detailLevel: MechanicalGateDetailLevel,
): string {
  if (typeof report.workflowHint === "string" && report.workflowHint.trim().length > 0) {
    return report.workflowHint
  }
  const maybeSummary = (report as { summary?: MechanicalGateSummary }).summary
  if (maybeSummary) {
    return buildMechanicalGateWorkflowHint(maybeSummary, { detailLevel })
  }
  const maybeGates = (report as {
    gates?: {
      consistency?: { errorCount?: number; warningCount?: number }
      anti_ai?: { errorCount?: number; warningCount?: number }
    }
  }).gates
  const verdict = report.verdict
  const blockingGate = report.blockingGate
  const fallbackSummary: MechanicalGateSummary = {
    verdict,
    blockingGate,
    p0ErrorCount: maybeGates?.consistency?.errorCount ?? (blockingGate === "consistency" ? 1 : 0),
    p0WarningCount: maybeGates?.consistency?.warningCount ?? 0,
    p1ErrorCount: maybeGates?.anti_ai?.errorCount ?? (blockingGate === "anti_ai" ? 1 : 0),
    p1WarningCount: maybeGates?.anti_ai?.warningCount ?? 0,
    p2Status: "pending",
    nextAction:
      blockingGate === "consistency"
        ? "fix_p0_consistency_then_recheck"
        : blockingGate === "anti_ai"
          ? "fix_p1_anti_ai_then_recheck"
          : verdict === "warning"
            ? "review_warnings_then_semantic_review"
            : "proceed_to_p2_semantic_review",
  }
  return buildMechanicalGateWorkflowHint(fallbackSummary, { detailLevel })
}
