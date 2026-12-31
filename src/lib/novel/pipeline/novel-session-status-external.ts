/**
 * Tier-4 slice: `.qm-drafts/` 外部草稿与 `.novel/status.json` 唯一真源桥接、
 * 项目级迁移开关与弧末结算状态迁移逻辑。
 *
 * 通过注入的 `updateSessionStatus` 在 `novel-session-status` 会话锁 closure 内
 * 完成读-改-写，本模块自身不直接调用 `writeFile*`（保持单一写者 Allowlist）。
 */
import { normalizePath } from "@/lib/path-utils"
import { DRAFTS_DIR as QM_DRAFTS_DIR } from "../lifecycle-types"
import type { NovelSessionStatus } from "../novel-session-status"
import { accrueAllChaseDebtInterest, createChaseDebtFromHook } from "./novel-session-status-chase-debt"
import type {
  ArcSettlementRecord,
  CanonMigrationMode,
  ExternalDraftReviewRoundEntry,
  ExternalDraftStatusEntry,
  MarkExternalDraftAcceptedInput,
  NovelSessionStatusMutator,
  RecordArcSettlementInput,
  SyncExternalDraftStatusInput,
} from "./novel-session-status-types"
import { computeNextStatusFields as buildLifecycleStatus } from "./novel-session-status-validation"
import {
  cloneDecisionGates,
  createBaseStatus,
  mergeEvidenceRefs,
  stageToActiveStepIndex,
  taskIdForConversation,
} from "../kernel/novel-status-construction"

export type ExternalStatusUpdater = (
  projectPath: string,
  mutator: NovelSessionStatusMutator,
) => Promise<NovelSessionStatus | null>

export interface ExternalStatusDeps {
  createSessionId: (now?: Date) => string
  draftArtifactPath: (projectPath: string, draftId: string) => string
}

/**
 * 判断 `.novel/status.json` 主槽当前是否被「正在运行的应用内 Chat 深章会话」占用。
 * 仅当 `status === "running"`、草稿路径位于 `.novel/drafts/` 且草稿态为 `pending`/`ready` 时返回 true；
 * `.qm-drafts/` 外部草稿或已完成/已采纳/空闲的 Chat 会话均返回 false，可安全重绑主槽。
 */
export function isActiveChatDeepChapterSession(status: NovelSessionStatus | null): boolean {
  if (!status) return false
  if (status.status !== "running") return false
  const draftPath = normalizePath(status.draft?.file_path ?? "")
  if (!/(?:^|\/)\.novel\/drafts\//.test(draftPath)) return false
  return status.draft.draft_status === "pending" || status.draft.draft_status === "ready"
}

/** 读取指定章节目标键的持久外部修订轮次（缺省或非法值回退 0）。 */
export function getExternalDraftRevisionCount(
  status: NovelSessionStatus | null,
  targetKey: string,
): number {
  const raw = status?.external_draft_revisions?.[targetKey]
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : 0
}

/** 读取指定章节目标键的人工放行追加精磨轮次（缺省或非法值回退 0）。 */
export function getExternalDraftFuseExtension(
  status: NovelSessionStatus | null,
  targetKey: string,
): number {
  const raw = status?.external_draft_fuse_extensions?.[targetKey]
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : 0
}

/** 读取指定章节目标键的近期审稿轨迹（最多 20 条，按轮次升序）。 */
export function getExternalDraftReviewHistory(
  status: NovelSessionStatus | null,
  targetKey: string,
): ExternalDraftReviewRoundEntry[] {
  const raw = status?.external_draft_review_history?.[targetKey]
  if (!Array.isArray(raw)) return []
  return raw
    .filter(
      (item): item is ExternalDraftReviewRoundEntry =>
        Boolean(item)
        && typeof item.round === "number"
        && Number.isInteger(item.round)
        && item.round >= 0
        && typeof item.p0Passed === "boolean"
        && typeof item.updatedAt === "string",
    )
    .sort((a, b) => a.round - b.round)
}

/** 原子追加指定章节的人工放行精磨轮次（默认 +5）。 */
export async function grantExternalDraftFuseExtensionWithUpdater(
  projectPath: string,
  targetKey: string,
  deltaRounds: number,
  updateSessionStatus: ExternalStatusUpdater,
  deps: ExternalStatusDeps,
  nowIso?: string,
): Promise<NovelSessionStatus | null> {
  const safeDelta = Math.max(1, Math.min(20, Math.floor(deltaRounds)))
  const now = nowIso ?? new Date().toISOString()
  return updateSessionStatus(projectPath, (existing) => {
    const prevExt = getExternalDraftFuseExtension(existing, targetKey)
    const nextMap = {
      ...(existing?.external_draft_fuse_extensions ?? {}),
      [targetKey]: prevExt + safeDelta,
    }
    if (existing === null) {
      const sessionId = deps.createSessionId(new Date(now))
      const base = createBaseStatus(
        {
          projectPath,
          conversationId: "ui:fuse-extension",
          userRequest: `放行精磨 +${safeDelta} 轮 (${targetKey})`,
        },
        sessionId,
        now,
        deps.draftArtifactPath(projectPath, sessionId),
      )
      return {
        ...base,
        status: "paused",
        external_draft_fuse_extensions: nextMap,
      }
    }
    const nextBuilt = buildLifecycleStatus(existing, {
      updated_at: now,
      status: existing.status,
      external_draft_fuse_extensions: nextMap,
    })
    return { ...existing, ...nextBuilt }
  })
}

/**
 * Issue #77：长篇运行期 `.novel/status.json` 滚动留存上限。
 * 所有活跃待审/就绪草稿（非 accepted）与刚刚转正的当前章均永久保留；
 * 仅对历史已转正章节的 `external_draft_states` 与 `external_draft_review_history` 做滚动裁剪，
 * 避免 200+ 章长篇导致 `status.json` 线性膨胀拖慢每次原子落盘。
 */
const MAX_RETAINED_ACCEPTED_EXTERNAL_STATES = 15
const MAX_RETAINED_ACCEPTED_REVIEW_HISTORIES = 15
const MAX_RETAINED_EVIDENCE_REFS = 60

export interface ReconcileArchivedDraftsStatusInput {
  projectPath: string
  archivedDraftIds?: readonly string[]
  /** `.qm-drafts/` 当前所有仍处于活跃态（未归档/未转正）的草稿 ID；传入后会同步清理幽灵 pending 条目。 */
  activeDraftIds?: readonly string[]
  nowIso?: string
}

function pruneEvidenceRefs(refs: readonly string[] | undefined): string[] | undefined {
  if (!refs || refs.length <= MAX_RETAINED_EVIDENCE_REFS) return refs ? [...refs] : refs
  return refs.slice(-MAX_RETAINED_EVIDENCE_REFS)
}

function pruneAcceptedExternalDraftStates(
  states: Record<string, ExternalDraftStatusEntry> | undefined,
  protectedDraftId?: string,
): Record<string, ExternalDraftStatusEntry> | undefined {
  if (!states) return states
  const entries = Object.entries(states)
  const acceptedEntries = entries.filter(
    ([id, entry]) => entry.draft_status === "accepted" && id !== protectedDraftId,
  )
  if (acceptedEntries.length <= MAX_RETAINED_ACCEPTED_EXTERNAL_STATES) return states
  const keepBudget = protectedDraftId
    ? Math.max(0, MAX_RETAINED_ACCEPTED_EXTERNAL_STATES - 1)
    : MAX_RETAINED_ACCEPTED_EXTERNAL_STATES
  acceptedEntries.sort((a, b) => {
    const tsA = a[1].accepted_at ?? a[1].updated_at ?? ""
    const tsB = b[1].accepted_at ?? b[1].updated_at ?? ""
    return tsB.localeCompare(tsA)
  })
  const keptAcceptedIds = new Set(acceptedEntries.slice(0, keepBudget).map(([id]) => id))
  const next: Record<string, ExternalDraftStatusEntry> = {}
  for (const [id, entry] of entries) {
    if (entry.draft_status !== "accepted" || id === protectedDraftId || keptAcceptedIds.has(id)) {
      next[id] = entry
    }
  }
  return next
}

function pruneAcceptedReviewHistoryMap(
  history: Record<string, ExternalDraftReviewRoundEntry[]> | undefined,
  externalStates: Record<string, ExternalDraftStatusEntry> | undefined,
  protectedTargetKey?: string,
): Record<string, ExternalDraftReviewRoundEntry[]> | undefined {
  if (!history) return history
  const activeTargetKeys = new Set<string>()
  if (protectedTargetKey) activeTargetKeys.add(protectedTargetKey)
  for (const entry of Object.values(externalStates ?? {})) {
    if (entry.draft_status !== "accepted" && entry.target_key) {
      activeTargetKeys.add(entry.target_key)
    }
  }
  const historicalKeys: Array<{ key: string; latestTs: string }> = []
  for (const [key, rounds] of Object.entries(history)) {
    if (activeTargetKeys.has(key)) continue
    const latestTs =
      Array.isArray(rounds) && rounds.length > 0
        ? rounds.reduce((max, r) => (r.updatedAt > max ? r.updatedAt : max), "")
        : ""
    historicalKeys.push({ key, latestTs })
  }
  if (historicalKeys.length <= MAX_RETAINED_ACCEPTED_REVIEW_HISTORIES) return history
  historicalKeys.sort((a, b) => b.latestTs.localeCompare(a.latestTs))
  const keepBudget = protectedTargetKey
    ? Math.max(0, MAX_RETAINED_ACCEPTED_REVIEW_HISTORIES - 1)
    : MAX_RETAINED_ACCEPTED_REVIEW_HISTORIES
  const keptHistoryKeys = new Set(historicalKeys.slice(0, keepBudget).map((x) => x.key))
  const next: Record<string, ExternalDraftReviewRoundEntry[]> = {}
  for (const [key, rounds] of Object.entries(history)) {
    if (activeTargetKeys.has(key) || keptHistoryKeys.has(key)) {
      next[key] = rounds
    }
  }
  return next
}

function resolveUpdatedExternalEntryForAccept(
  prevEntry: ExternalDraftStatusEntry | undefined,
  input: MarkExternalDraftAcceptedInput,
  fallbackDraftPath: string,
  normalizedFormalPath: string,
  chapterNumber: number | undefined,
  targetKey: string | undefined,
  now: string,
): ExternalDraftStatusEntry {
  if (prevEntry) {
    return {
      ...prevEntry,
      draft_status: "accepted",
      updated_at: now,
      accepted_at: now,
      formal_chapter_path: normalizedFormalPath,
      ...(chapterNumber !== undefined ? { chapter_number: chapterNumber } : {}),
      ...(input.chapterName ? { chapter_name: input.chapterName } : {}),
    }
  }
  return {
    draft_id: input.draftId!,
    file_path: fallbackDraftPath,
    ...(input.chapterName ? { chapter_name: input.chapterName } : {}),
    ...(chapterNumber !== undefined ? { chapter_number: chapterNumber } : {}),
    ...(targetKey ? { target_key: targetKey } : {}),
    draft_status: "accepted",
    decision_gates: cloneDecisionGates(),
    updated_at: now,
    accepted_at: now,
    formal_chapter_path: normalizedFormalPath,
  }
}

function computeChaseDebtOnAccept(
  status: NovelSessionStatus,
  now: string,
  chapterNumber: number | undefined,
  finalChapterContent: string | undefined,
): NonNullable<NovelSessionStatus["chase_debt"]> {
  const withLedger: NovelSessionStatus = status.chase_debt
    ? status
    : {
        ...status,
        chase_debt: { debts: [], debt_events: [], updated_at: now },
      }
  if (chapterNumber === undefined) return withLedger.chase_debt!
  const endingHook = (finalChapterContent ?? "").slice(-200)
  const updated = accrueAllChaseDebtInterest(
    createChaseDebtFromHook(withLedger, chapterNumber, endingHook),
    chapterNumber,
  )
  return updated.chase_debt!
}

interface ExternalDraftRevisionUpdate {
  nextRevisions: NovelSessionStatus["external_draft_revisions"]
  nextReviewHistory: NovelSessionStatus["external_draft_review_history"]
  nextFuseExtensions: NovelSessionStatus["external_draft_fuse_extensions"]
  effectiveRound: number | undefined
}

function omitRecordKey<T>(
  record: Record<string, T> | undefined,
  key: string,
): Record<string, T> | undefined {
  if (!record || !Object.prototype.hasOwnProperty.call(record, key)) return record
  const cloned = { ...record }
  delete cloned[key]
  return cloned
}

function computeExternalDraftRevisionUpdate(
  existing: NovelSessionStatus | null,
  input: SyncExternalDraftStatusInput,
): ExternalDraftRevisionUpdate {
  const prevRevisions = existing?.external_draft_revisions ?? {}
  let nextRevisions = existing?.external_draft_revisions
  let nextReviewHistory = existing?.external_draft_review_history
  let nextFuseExtensions = existing?.external_draft_fuse_extensions
  let effectiveRound = input.revisionRound

  if (input.targetKey) {
    const prevCount = getExternalDraftRevisionCount(existing, input.targetKey)
    const hasPrevKey = Object.prototype.hasOwnProperty.call(prevRevisions, input.targetKey)
    const nextCount =
      input.revisionRound !== undefined
        ? Math.max(prevCount, input.revisionRound)
        : hasPrevKey
          ? prevCount + 1
          : 0
    effectiveRound = nextCount
    nextRevisions = { ...prevRevisions, [input.targetKey]: nextCount }
    // #207-3：开启新章节或旧章重制新周期（无活跃 revision 计数）时，清扫遗留的旧评审历史与旧放行额度，防止跨周期误熔断。
    if (!hasPrevKey) {
      nextReviewHistory = omitRecordKey(nextReviewHistory, input.targetKey)
      nextFuseExtensions = omitRecordKey(nextFuseExtensions, input.targetKey)
    }
  }
  return { nextRevisions, nextReviewHistory, nextFuseExtensions, effectiveRound }
}

function buildInitialExternalDraftStatus(
  input: SyncExternalDraftStatusInput,
  deps: ExternalStatusDeps,
  conversationId: string,
  normalizedDraftPath: string,
  now: string,
  nextRevisions: NovelSessionStatus["external_draft_revisions"],
  nextExternalStates: Record<string, ExternalDraftStatusEntry>,
): NovelSessionStatus {
  const sessionId = deps.createSessionId(new Date(now))
  const base = createBaseStatus(
    {
      projectPath: input.projectPath,
      conversationId,
      userRequest: `外部草稿 ${input.chapterName}`,
      chapterNumber: input.chapterNumber,
    },
    sessionId,
    now,
    normalizedDraftPath,
  )
  return {
    ...base,
    status: "running",
    active_step_index: stageToActiveStepIndex("after_draft"),
    current_task: {
      ...base.current_task,
      chapter_number: input.chapterNumber,
      checkpoint_stage: "after_draft",
      status: "running",
    },
    draft: {
      draft_id: input.draftId,
      file_path: normalizedDraftPath,
      draft_status: "pending",
      checkpoint_stage: "after_draft",
      updated_at: now,
    },
    decision_gates: cloneDecisionGates(),
    evidence_refs: mergeEvidenceRefs(normalizedDraftPath),
    ...(nextRevisions ? { external_draft_revisions: nextRevisions } : {}),
    external_draft_states: nextExternalStates,
  }
}

function buildExternalDraftRevisionPatch(
  existing: NovelSessionStatus,
  rev: ExternalDraftRevisionUpdate,
): Partial<Pick<NovelSessionStatus, "external_draft_revisions" | "external_draft_review_history" | "external_draft_fuse_extensions">> {
  return {
    ...(rev.nextRevisions ? { external_draft_revisions: rev.nextRevisions } : {}),
    ...(rev.nextReviewHistory !== existing.external_draft_review_history
      ? { external_draft_review_history: rev.nextReviewHistory }
      : {}),
    ...(rev.nextFuseExtensions !== existing.external_draft_fuse_extensions
      ? { external_draft_fuse_extensions: rev.nextFuseExtensions }
      : {}),
  }
}

function buildExistingExternalDraftStatus(
  existing: NovelSessionStatus,
  input: SyncExternalDraftStatusInput,
  conversationId: string,
  normalizedDraftPath: string,
  now: string,
  rev: ExternalDraftRevisionUpdate,
  nextExternalStates: Record<string, ExternalDraftStatusEntry>,
): NovelSessionStatus {
  const revisionPatch = buildExternalDraftRevisionPatch(existing, rev)
  if (isActiveChatDeepChapterSession(existing)) {
    const nextBuilt = buildLifecycleStatus(existing, {
      updated_at: now,
      status: existing.status,
      ...revisionPatch,
      external_draft_states: nextExternalStates,
    })
    return { ...existing, ...nextBuilt }
  }

  const nextBuilt = buildLifecycleStatus(existing, {
    updated_at: now,
    status: "running",
    active_step_index: stageToActiveStepIndex("after_draft"),
    current_task: {
      task_id: taskIdForConversation(conversationId),
      conversation_id: conversationId,
      user_request: `外部草稿 ${input.chapterName}`,
      chapter_number: input.chapterNumber,
      checkpoint_stage: "after_draft",
      status: "running",
      last_error: undefined,
    },
    draft: {
      draft_id: input.draftId,
      file_path: normalizedDraftPath,
      draft_status: "pending",
      checkpoint_stage: "after_draft",
      updated_at: now,
      accepted_at: undefined,
      rejected_at: undefined,
      formal_chapter_path: undefined,
    },
    decision_gates: cloneDecisionGates(),
    resume_checkpoint: undefined,
    evidence_refs: mergeEvidenceRefs(...existing.evidence_refs, normalizedDraftPath),
    ...revisionPatch,
    external_draft_states: nextExternalStates,
  })
  const merged: NovelSessionStatus = { ...existing, ...nextBuilt }
  delete merged.draft_auto_arm
  return merged
}

/**
 * 将 `.qm-drafts/` 外部草稿写入/修订同步至 `.novel/status.json` 唯一真源。
 */
export async function syncExternalDraftToSessionStatusWithUpdater(
  input: SyncExternalDraftStatusInput,
  updateSessionStatus: ExternalStatusUpdater,
  deps: ExternalStatusDeps,
): Promise<NovelSessionStatus | null> {
  const now = input.nowIso ?? new Date().toISOString()
  const normalizedDraftPath = normalizePath(input.draftPath)
  const conversationId = input.sourceConversationId || "mcp:chapter.write"

  return updateSessionStatus(input.projectPath, (existing) => {
    const rev = computeExternalDraftRevisionUpdate(existing, input)
    const entry: ExternalDraftStatusEntry = {
      draft_id: input.draftId,
      file_path: normalizedDraftPath,
      chapter_name: input.chapterName,
      ...(input.chapterNumber !== undefined ? { chapter_number: input.chapterNumber } : {}),
      ...(input.targetKey ? { target_key: input.targetKey } : {}),
      draft_status: "pending",
      decision_gates: cloneDecisionGates(),
      ...(rev.effectiveRound !== undefined ? { revision_round: rev.effectiveRound } : {}),
      updated_at: now,
    }
    const nextExternalStates = pruneAcceptedExternalDraftStates(
      {
        ...(existing?.external_draft_states ?? {}),
        [input.draftId]: entry,
      },
      input.draftId,
    ) ?? { [input.draftId]: entry }

    if (existing === null) {
      return buildInitialExternalDraftStatus(
        input,
        deps,
        conversationId,
        normalizedDraftPath,
        now,
        rev.nextRevisions,
        nextExternalStates,
      )
    }
    return buildExistingExternalDraftStatus(
      existing,
      input,
      conversationId,
      normalizedDraftPath,
      now,
      rev,
      nextExternalStates,
    )
  })
}

function resolveExternalAcceptSideFields(
  existing: NovelSessionStatus | null,
  input: MarkExternalDraftAcceptedInput,
  fallbackDraftPath: string,
  normalizedFormalPath: string,
  chapterNumber: number | undefined,
  targetKey: string | undefined,
  now: string,
): Partial<
  Pick<
    NovelSessionStatus,
    | "external_draft_revisions"
    | "external_draft_states"
    | "external_draft_review_history"
    | "external_draft_fuse_extensions"
    | "pending_rewrites"
  >
> {
  let nextRevisions = existing?.external_draft_revisions
  if (targetKey && nextRevisions && Object.prototype.hasOwnProperty.call(nextRevisions, targetKey)) {
    const cloned = { ...nextRevisions }
    delete cloned[targetKey]
    nextRevisions = cloned
  }
  // #207-3：章节采纳转正时清空该章旧的人工放行额度与评审历史，避免后续重制该章时第 1 轮被旧历史误判熔断。
  let nextFuseExtensions = existing?.external_draft_fuse_extensions
  if (targetKey && nextFuseExtensions && Object.prototype.hasOwnProperty.call(nextFuseExtensions, targetKey)) {
    const cloned = { ...nextFuseExtensions }
    delete cloned[targetKey]
    nextFuseExtensions = cloned
  }
  let cleanedReviewHistory = existing?.external_draft_review_history
  if (targetKey && cleanedReviewHistory && Object.prototype.hasOwnProperty.call(cleanedReviewHistory, targetKey)) {
    const cloned = { ...cleanedReviewHistory }
    delete cloned[targetKey]
    cleanedReviewHistory = cloned
  }
  let nextPendingRewrites = existing?.pending_rewrites
  if (chapterNumber !== undefined && Array.isArray(nextPendingRewrites) && nextPendingRewrites.includes(chapterNumber)) {
    nextPendingRewrites = nextPendingRewrites.filter((n) => n !== chapterNumber)
  }
  const rawExternalStates = input.draftId
    ? {
        ...(existing?.external_draft_states ?? {}),
        [input.draftId]: resolveUpdatedExternalEntryForAccept(
          existing?.external_draft_states?.[input.draftId],
          input,
          fallbackDraftPath,
          normalizedFormalPath,
          chapterNumber,
          targetKey,
          now,
        ),
      }
    : existing?.external_draft_states
  const nextExternalStates = pruneAcceptedExternalDraftStates(rawExternalStates, input.draftId)
  const nextReviewHistory = pruneAcceptedReviewHistoryMap(
    cleanedReviewHistory,
    nextExternalStates,
  )
  return {
    ...(nextRevisions !== undefined ? { external_draft_revisions: nextRevisions } : {}),
    ...(nextExternalStates !== undefined ? { external_draft_states: nextExternalStates } : {}),
    ...(nextReviewHistory !== undefined ? { external_draft_review_history: nextReviewHistory } : {}),
    ...(nextFuseExtensions !== undefined ? { external_draft_fuse_extensions: nextFuseExtensions } : {}),
    ...(nextPendingRewrites !== undefined ? { pending_rewrites: nextPendingRewrites } : {}),
  }
}

/**
 * 外部草稿（`.qm-drafts/`）经人工确认采纳落盘后，同步 `.novel/status.json` 唯一真源。
 */
export async function markExternalDraftAcceptedInStatusWithUpdater(
  input: MarkExternalDraftAcceptedInput,
  updateSessionStatus: ExternalStatusUpdater,
  deps: ExternalStatusDeps,
): Promise<NovelSessionStatus | null> {
  const now = input.nowIso ?? new Date().toISOString()
  const normalizedFormalPath = normalizePath(input.formalChapterPath)
  const root = normalizePath(input.projectPath).replace(/\/+$/, "")
  const chapterNumber =
    typeof input.chapterNumber === "number" && Number.isInteger(input.chapterNumber) && input.chapterNumber >= 1
      ? input.chapterNumber
      : undefined
  const targetKey = input.targetKey ?? (chapterNumber !== undefined ? `chapter:${chapterNumber}` : undefined)
  const fallbackDraftPath = input.draftId
    ? `${root}/${QM_DRAFTS_DIR}/${input.draftId}.md`
    : normalizedFormalPath

  return updateSessionStatus(input.projectPath, (existing) => {
    const sideFields = resolveExternalAcceptSideFields(
      existing,
      input,
      fallbackDraftPath,
      normalizedFormalPath,
      chapterNumber,
      targetKey,
      now,
    )

    if (existing === null) {
      const sessionId = deps.createSessionId(new Date(now))
      const base = createBaseStatus(
        {
          projectPath: input.projectPath,
          conversationId: "mcp:draft.accept",
          userRequest: `采纳外部草稿 ${input.chapterName ?? input.draftId ?? ""}`.trim(),
          chapterNumber,
        },
        sessionId,
        now,
        fallbackDraftPath,
      )
      const initialized: NovelSessionStatus = {
        ...base,
        status: "completed",
        active_step_index: stageToActiveStepIndex("completed"),
        current_task: {
          ...base.current_task,
          chapter_number: chapterNumber,
          checkpoint_stage: "completed",
          status: "completed",
        },
        draft: {
          draft_id: input.draftId ?? (chapterNumber !== undefined ? `chapter-${chapterNumber}` : "external-draft"),
          file_path: fallbackDraftPath,
          draft_status: "accepted",
          checkpoint_stage: "after_review",
          updated_at: now,
          accepted_at: now,
          formal_chapter_path: normalizedFormalPath,
        },
        decision_gates: cloneDecisionGates(),
        evidence_refs: mergeEvidenceRefs(fallbackDraftPath, normalizedFormalPath),
        ...sideFields,
      }
      return {
        ...initialized,
        chase_debt: computeChaseDebtOnAccept(initialized, now, chapterNumber, input.finalChapterContent),
      }
    }

    const activeChat = isActiveChatDeepChapterSession(existing)
    if (activeChat && (!input.draftId || existing.draft.draft_id !== input.draftId)) {
      const nextBuilt = buildLifecycleStatus(existing, {
        updated_at: now,
        status: existing.status,
        evidence_refs: mergeEvidenceRefs(...existing.evidence_refs, normalizedFormalPath),
        ...sideFields,
      })
      const next: NovelSessionStatus = { ...existing, ...nextBuilt }
      return {
        ...next,
        chase_debt: computeChaseDebtOnAccept(next, now, chapterNumber, input.finalChapterContent),
      }
    }

    const nextBuilt = buildLifecycleStatus(existing, {
      updated_at: now,
      status: "completed",
      active_step_index: stageToActiveStepIndex("completed"),
      current_task: {
        chapter_number: chapterNumber ?? existing.current_task.chapter_number,
        checkpoint_stage: "completed",
        status: "completed",
        last_error: undefined,
      },
      draft: {
        draft_id: input.draftId ?? existing.draft.draft_id,
        file_path:
          input.draftId && existing.draft.draft_id !== input.draftId
            ? fallbackDraftPath
            : existing.draft.file_path,
        draft_status: "accepted",
        updated_at: now,
        accepted_at: now,
        rejected_at: undefined,
        formal_chapter_path: normalizedFormalPath,
      },
      evidence_refs: pruneEvidenceRefs(mergeEvidenceRefs(...existing.evidence_refs, normalizedFormalPath)) ?? [],
      ...sideFields,
    })
    const next: NovelSessionStatus = { ...existing, ...nextBuilt }
    return {
      ...next,
      chase_debt: computeChaseDebtOnAccept(next, now, chapterNumber, input.finalChapterContent),
    }
  })
}

function filterExternalDraftStatesForReconcile(
  prevStates: Record<string, ExternalDraftStatusEntry>,
  archivedSet: ReadonlySet<string>,
  activeSet: ReadonlySet<string> | null,
): { prunedStates: Record<string, ExternalDraftStatusEntry>; changed: boolean } {
  const filtered: Record<string, ExternalDraftStatusEntry> = {}
  let changed = false
  for (const [id, entry] of Object.entries(prevStates)) {
    const isArchived = archivedSet.has(id)
    const isGhostPending = activeSet !== null && entry.draft_status !== "accepted" && !activeSet.has(id)
    if (isArchived || isGhostPending) {
      changed = true
      continue
    }
    filtered[id] = entry
  }
  const prunedStates = pruneAcceptedExternalDraftStates(filtered) ?? {}
  if (Object.keys(prunedStates).length !== Object.keys(prevStates).length) {
    changed = true
  }
  return { prunedStates, changed }
}

/**
 * 对账 `.novel/status.json` 中的已归档草稿与外部评审历史。
 * Issue #215-4：当 `input.activeDraftIds` 为 `undefined`（如 `listDrafts` 瞬态降级）时，
 * `activeSet` 必须保持为 `null`，仅按显式 `archivedDraftIds` 对账，绝不触发 `isGhostPending` 误删全书活跃草稿。
 */
export function reconcileArchivedDraftsInStatusWithUpdater(
  input: ReconcileArchivedDraftsStatusInput,
  updateSessionStatus: ExternalStatusUpdater,
): Promise<NovelSessionStatus | null> {
  const archivedSet = new Set(
    (input.archivedDraftIds ?? []).map((id) => id.trim()).filter(Boolean),
  )
  const activeSet =
    Array.isArray(input.activeDraftIds)
      ? new Set(input.activeDraftIds.map((id) => id.trim()).filter(Boolean))
      : null
  const now = input.nowIso ?? new Date().toISOString()

  return updateSessionStatus(input.projectPath, (existing) => {
    if (!existing) return null
    const prevStates = existing.external_draft_states
    const trimmedEvidence = pruneEvidenceRefs(existing.evidence_refs)
    const evidenceChanged = Boolean(trimmedEvidence && trimmedEvidence.length !== existing.evidence_refs.length)
    if (!prevStates || Object.keys(prevStates).length === 0) {
      if (!evidenceChanged) return null
      const nextBuilt = buildLifecycleStatus(existing, {
        updated_at: now,
        status: existing.status,
        evidence_refs: trimmedEvidence,
      })
      return { ...existing, ...nextBuilt }
    }

    const { prunedStates, changed: statesChanged } = filterExternalDraftStatesForReconcile(
      prevStates,
      archivedSet,
      activeSet,
    )
    const prunedHistory = pruneAcceptedReviewHistoryMap(
      existing.external_draft_review_history,
      prunedStates,
    )
    const historyChanged =
      Object.keys(prunedHistory ?? {}).length !== Object.keys(existing.external_draft_review_history ?? {}).length
    if (!statesChanged && !historyChanged && !evidenceChanged) return null

    const nextBuilt = buildLifecycleStatus(existing, {
      updated_at: now,
      status: existing.status,
      external_draft_states: prunedStates,
      ...(prunedHistory !== undefined ? { external_draft_review_history: prunedHistory } : {}),
      ...(trimmedEvidence !== undefined ? { evidence_refs: trimmedEvidence } : {}),
    })
    return { ...existing, ...nextBuilt }
  })
}

/**
 * 原子切换 `.novel/status.json` 中的项目级 `canon_migration` 模式（T09/TASK-006）。
 */
export async function setCanonMigrationModeWithUpdater(
  projectPath: string,
  mode: CanonMigrationMode,
  updateSessionStatus: ExternalStatusUpdater,
  deps: ExternalStatusDeps,
  options?: { onlyIfUnset?: boolean; createIfMissing?: boolean; now?: string },
): Promise<NovelSessionStatus | null> {
  const now = options?.now ?? new Date().toISOString()
  return updateSessionStatus(projectPath, (existing) => {
    if (existing === null) {
      if (options?.createIfMissing !== true) return null
      const parsedDate = new Date(now)
      const sessionId = deps.createSessionId(Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate)
      const conversationId = "system:canon-migration"
      const draftPath = deps.draftArtifactPath(projectPath, conversationId)
      const base = createBaseStatus(
        {
          projectPath,
          conversationId,
          userRequest: `canon migration -> ${mode}`,
        },
        sessionId,
        now,
        draftPath,
      )
      return buildLifecycleStatus(base, {
        updated_at: now,
        status: "completed",
        active_step_index: stageToActiveStepIndex("completed"),
        current_task: {
          checkpoint_stage: "completed",
          status: "completed",
        },
        canon_migration: mode,
      })
    }
    if (options?.onlyIfUnset && existing.canon_migration !== undefined) {
      return null
    }
    if (existing.canon_migration === mode) {
      return null
    }
    const nextBuilt = buildLifecycleStatus(existing, {
      updated_at: now,
      status: existing.status,
      canon_migration: mode,
    })
    return {
      ...existing,
      ...nextBuilt,
    }
  })
}

/**
 * 原子记录 `.novel/status.json` 中的弧末/卷末结算完成状态与完本标记（TASK-003）。
 */
export async function recordArcSettlementWithUpdater(
  input: RecordArcSettlementInput,
  updateSessionStatus: ExternalStatusUpdater,
  deps: ExternalStatusDeps,
): Promise<NovelSessionStatus | null> {
  const now = input.now ?? new Date().toISOString()
  const hasFlagUpdate =
    input.arcReview !== undefined
    || input.arcSummary !== undefined
    || input.volumeSummary !== undefined
  return updateSessionStatus(input.projectPath, (existing) => {
    const prevEntry = existing?.arc_settlement_completed?.[input.settlementKey]
    const nextEntry: ArcSettlementRecord | undefined = hasFlagUpdate
      ? {
          ...(prevEntry ?? {}),
          ...(input.arcReview !== undefined ? { arc_review: input.arcReview } : {}),
          ...(input.arcSummary !== undefined ? { arc_summary: input.arcSummary } : {}),
          ...(input.volumeSummary !== undefined ? { volume_summary: input.volumeSummary } : {}),
          updated_at: now,
        }
      : prevEntry
    const nextSettlementMap =
      hasFlagUpdate && nextEntry
        ? {
            ...(existing?.arc_settlement_completed ?? {}),
            [input.settlementKey]: nextEntry,
          }
        : existing?.arc_settlement_completed

    if (existing === null) {
      const parsedDate = new Date(now)
      const sessionId = deps.createSessionId(Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate)
      const conversationId = "mcp:workflow.settle_arc"
      const draftPath = deps.draftArtifactPath(input.projectPath, conversationId)
      const base = createBaseStatus(
        {
          projectPath: input.projectPath,
          conversationId,
          userRequest: `arc settlement -> ${input.settlementKey}`,
        },
        sessionId,
        now,
        draftPath,
      )
      return buildLifecycleStatus(base, {
        updated_at: now,
        status: "completed",
        active_step_index: stageToActiveStepIndex("completed"),
        current_task: {
          checkpoint_stage: "completed",
          status: "completed",
        },
        ...(nextSettlementMap !== undefined ? { arc_settlement_completed: nextSettlementMap } : {}),
        ...(input.bookCompleted !== undefined ? { book_completed: input.bookCompleted } : {}),
      })
    }

    const nextBuilt = buildLifecycleStatus(existing, {
      updated_at: now,
      status: existing.status,
      ...(nextSettlementMap !== undefined ? { arc_settlement_completed: nextSettlementMap } : {}),
      ...(input.bookCompleted !== undefined ? { book_completed: input.bookCompleted } : {}),
    })
    return {
      ...existing,
      ...nextBuilt,
    }
  })
}
