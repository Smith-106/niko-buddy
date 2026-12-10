/**
 * canon-dual-write-store.ts — Canon 实体/边 DTO 校验与 `canon_store` 写适配器。
 */

import {
  canonIngestEpisode,
  canonQuery,
  canonSupersedeEdges,
  canonUpsertEntities,
} from "@/commands/canon"
import { normalizePath } from "@/lib/path-utils"
import { isTauri } from "@/lib/platform"
import { logger, toErrorMessage } from "@/lib/utils"
import type { EmbeddingConfig } from "@/types/app-config"
import { enrichCanonEntitiesWithEmbeddings } from "./canon-entity-embedding"
import {
  checkCanonPreWrite,
  DEFAULT_PRE_WRITE_GATE_MODE,
  type PreWriteGateInput,
  type PreWriteGateMode,
} from "./canon-pre-write-gate"
import {
  CANON_EDGE_KINDS,
  normalizeEdgeKind,
  normalizeModality,
  type CanonEdgeFilter,
  type CanonEdgeKind,
  type CanonEpisodeDto,
  type CanonWriteEdgeDto,
  type CanonWriteSupersedeRequestDto,
  type RawCanonEdge,
} from "./canon-wire-types"
import { getWikiStorePort } from "./host-port"
import { sanitizeRawEvidenceSpan } from "./projection-audit"
import { appendFoldConflictLog } from "./promotion-bridge"
import type {
  CanonCanonPayload,
  CanonEdgeSanitizeInput,
  CanonEntitySnapshotInput,
  CanonEntityUpsertInput,
  CanonEpisodeInput,
  CanonSupersedeRequestInput,
  CanonUpsertEntitiesOutcome,
  PreWriteCandidateNewEdge,
  WriteOutcome,
} from "./canon-dual-write-types"

/**
 * 从章节快照抽取标准化 `CanonEntityUpsertInput[]`（去重保序），供 `canon_upsert_entities` 入库与 FTS 建索引。
 */
export function buildCanonEntitiesFromSnapshot(
  snapshot: CanonEntitySnapshotInput,
): CanonEntityUpsertInput[] {
  const chapter = Number.isFinite(snapshot.chapterNumber) && snapshot.chapterNumber >= 0
    ? Math.trunc(snapshot.chapterNumber)
    : 0
  const byId = new Map<string, CanonEntityUpsertInput>()

  const pushEntity = (
    type: string,
    rawName: string,
    extra: { wish?: string[]; significant_details?: string[] } = {},
  ): void => {
    const name = rawName.trim()
    if (!name) return
    const id = `${type}:${name}`
    if (byId.has(id)) return
    byId.set(id, {
      id,
      type,
      canonical_name: name,
      first_seen_chapter: chapter,
      ...(extra.wish && extra.wish.length > 0 ? { wish: extra.wish } : {}),
      ...(extra.significant_details && extra.significant_details.length > 0
        ? { significant_details: extra.significant_details }
        : {}),
    })
  }

  for (const name of snapshot.characters ?? []) {
    const trimmed = name.trim()
    if (!trimmed) continue
    const detail = snapshot.characterDetails?.[trimmed] ?? snapshot.characterDetails?.[name]
    const aliases = snapshot.characterAliases?.[trimmed] ?? snapshot.characterAliases?.[name] ?? []
    const sigDetails = [
      ...aliases.map((a) => a.trim()).filter(Boolean),
      detail?.identity?.trim() ?? "",
      detail?.faction?.trim() ?? "",
      detail?.arcChange?.trim() ?? "",
    ].filter(Boolean)
    const wish = detail?.goals?.trim() ? [detail.goals.trim()] : undefined
    pushEntity("character", trimmed, { wish, significant_details: sigDetails })
  }

  for (const loc of snapshot.locations ?? []) {
    const trimmed = loc.trim()
    if (!trimmed) continue
    const detail = snapshot.locationDetails?.[trimmed] ?? snapshot.locationDetails?.[loc]
    const sigDetails = detail
      ? [detail.region, detail.type, detail.controller, detail.hiddenInfo]
          .map((s) => (typeof s === "string" ? s.trim() : ""))
          .filter(Boolean)
      : []
    pushEntity("location", trimmed, { significant_details: sigDetails })
  }

  for (const org of snapshot.organizations ?? []) {
    const trimmed = org.trim()
    if (!trimmed) continue
    const detail = snapshot.organizationDetails?.[trimmed] ?? snapshot.organizationDetails?.[org]
    const sigDetails = detail
      ? [detail.leader, detail.members, detail.goals, detail.resources]
          .map((s) => (typeof s === "string" ? s.trim() : ""))
          .filter(Boolean)
      : []
    pushEntity("faction", trimmed, { significant_details: sigDetails })
  }

  for (const item of snapshot.items ?? []) {
    const trimmed = item.trim()
    if (!trimmed) continue
    const detail = snapshot.itemDetails?.[trimmed] ?? snapshot.itemDetails?.[item]
    const sigDetails = detail
      ? [detail.holder, detail.previousHolders, detail.abilities]
          .map((s) => (typeof s === "string" ? s.trim() : ""))
          .filter(Boolean)
      : []
    pushEntity("item", trimmed, { significant_details: sigDetails })
  }

  return [...byId.values()]
}

/**
 * 批量 upsert `canon_entities` 并刷新 schema v5 `fts_text`。非致命捕获 IPC 异常。
 */
export async function upsertCanonEntities(
  projectPath: string,
  entities: CanonEntityUpsertInput[],
  options?: { embeddingConfig?: EmbeddingConfig; offlineMode?: boolean },
): Promise<CanonUpsertEntitiesOutcome> {
  if (entities.length === 0) return { ok: true, upserted: 0 }
  try {
    const payload = options?.embeddingConfig?.enabled ? await enrichCanonEntitiesWithEmbeddings(entities, options) : entities
    const res = await canonUpsertEntities(normalizePath(projectPath), payload)
    return {
      ok: true,
      upserted: res.upserted,
      maxRevision: res.max_revision,
    }
  } catch (err) {
    return { ok: false, upserted: 0, error: toErrorMessage(err) }
  }
}

/** 写前 gate 模式读取：显式入参优先，其次读取 NovelConfig.preWriteGateMode；store 异常时 fail-closed 返回 block（DEF-008）。 */
export function resolvePreWriteGateMode(explicitMode?: PreWriteGateMode): PreWriteGateMode {
  if (explicitMode === "block" || explicitMode === "warn") {
    return explicitMode
  }
  try {
    const mode = getWikiStorePort().getState().novelConfig.preWriteGateMode
    return mode === "block" ? "block" : DEFAULT_PRE_WRITE_GATE_MODE
  } catch (err) {
    // DEF-008: store 不可用/异常 → fail-closed 拦截，禁止静默降级为 warn 放行潜在 L1 硬冲突写入
    logger.warn("canon-dual-write-store", "resolvePreWriteGateMode store unavailable, failing closed to block", {
      error: toErrorMessage(err),
    })
    return "block"
  }
}

function isCanonEdgeKind(value: unknown): value is CanonEdgeKind {
  return typeof value === "string" && (CANON_EDGE_KINDS as readonly string[]).includes(value)
}

/**
 * 构造写前门控候选边查询过滤：仅在批内全部新边均声明有效非空 `source_id` /
 * `predicate` / `edge_kind` 时才附加对应过滤键（与 `allDeclareEdgeKind` 对齐），
 * 防止混合批次漏查候选冲突边，并严禁向 Rust `CanonEdgeFilter` 传空数组 `[]`。
 */
function buildPreWriteCandidateFilter(
  newEdges: readonly PreWriteCandidateNewEdge[],
): CanonEdgeFilter {
  const filter: CanonEdgeFilter = { archived: false }
  const allDeclareSourceId =
    newEdges.length > 0 &&
    newEdges.every((e) => typeof e.source_id === "string" && e.source_id.trim().length > 0)
  if (allDeclareSourceId) {
    const entityIds = [...new Set(newEdges.map((e) => e.source_id.trim()))]
    if (entityIds.length > 0) {
      filter.entity_ids = entityIds
    }
  }
  const allDeclarePredicate =
    newEdges.length > 0 &&
    newEdges.every((e) => typeof e.predicate === "string" && e.predicate.trim().length > 0)
  if (allDeclarePredicate) {
    const predicates = [...new Set(newEdges.map((e) => e.predicate.trim()))]
    if (predicates.length > 0) {
      filter.predicates = predicates
    }
  }
  const allDeclareEdgeKind =
    newEdges.length > 0 && newEdges.every((e) => isCanonEdgeKind(e.edge_kind))
  if (allDeclareEdgeKind) {
    const edgeKinds = [...new Set(newEdges.map((e) => e.edge_kind as CanonEdgeKind))]
    if (edgeKinds.length > 0) {
      filter.edge_kinds = edgeKinds
    }
  }
  return filter
}

function requireNonEmptyWriteString(value: unknown, fieldLabel: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Canon write validation failed: missing or blank ${fieldLabel}`)
  }
  return value.trim()
}

/** 清洗并校验待写入 Rust `CanonEdge` 的单条边 DTO（必填非空，非 Option 默认字段省略 null）。 */
export function sanitizeCanonWriteEdge(raw: CanonEdgeSanitizeInput): CanonWriteEdgeDto {
  if (!raw || typeof raw !== "object") {
    throw new Error("Canon write validation failed: edge payload must be an object")
  }
  const rawRecord = raw as Record<string, unknown>
  const out: CanonWriteEdgeDto = {
    id: requireNonEmptyWriteString(raw.id, "edge.id"),
    source_id: requireNonEmptyWriteString(raw.source_id ?? rawRecord.entity_a, "edge.source_id"),
    target_id: requireNonEmptyWriteString(raw.target_id ?? rawRecord.entity_b, "edge.target_id"),
    predicate: requireNonEmptyWriteString(raw.predicate, "edge.predicate"),
    edge_kind: normalizeEdgeKind(raw.edge_kind),
  }

  // Option<T> 字段：仅当显式传入（非 undefined）时透传（允许 null 对应 Rust None）
  if (raw.valid_at !== undefined) out.valid_at = raw.valid_at
  if (raw.invalid_at !== undefined) out.invalid_at = raw.invalid_at
  if (raw.reference_time !== undefined) out.reference_time = raw.reference_time
  if (raw.revealed_at !== undefined) out.revealed_at = raw.revealed_at
  if (raw.confidence !== undefined) out.confidence = raw.confidence
  if (raw.source_chapter !== undefined) out.source_chapter = raw.source_chapter
  if (raw.beat_label !== undefined) out.beat_label = raw.beat_label
  if (raw.beat_hit !== undefined) out.beat_hit = raw.beat_hit
  if (raw.foreshadow_planted_at !== undefined) out.foreshadow_planted_at = raw.foreshadow_planted_at
  if (raw.hook_type !== undefined) out.hook_type = raw.hook_type
  if (raw.payoff_chapter !== undefined) out.payoff_chapter = raw.payoff_chapter
  if (raw.recorded_revision !== undefined) out.recorded_revision = raw.recorded_revision
  if (raw.created_at !== undefined) out.created_at = raw.created_at
  if (raw.expired_at !== undefined) out.expired_at = raw.expired_at
  const span = sanitizeRawEvidenceSpan(raw.evidence_span)
  if (span !== undefined) out.evidence_span = span

  // 非 Option #[serde(default)] 字段：严禁写 null，仅写入合法非空值
  if (Array.isArray(raw.known_by)) {
    out.known_by = raw.known_by.filter((v): v is string => typeof v === "string")
  }
  if (typeof raw.digest === "string") {
    out.digest = raw.digest
  }
  const normalizedModality = normalizeModality(raw.modality)
  if (normalizedModality !== null) {
    out.modality = normalizedModality
  }
  if (typeof raw.archived === "boolean") {
    out.archived = raw.archived
  }

  return out
}

/**
 * 校验并构造 `canon_ingest_episode` 严格写 DTO，
 * 省略 Rust 非 `Option` `#[serde(default)]` 字段上的 `null`/`undefined`。
 */
export function buildCanonEpisodeDto(raw: CanonEpisodeInput): CanonEpisodeDto {
  if (!raw || typeof raw !== "object") {
    throw new Error("Canon write validation failed: episode payload must be an object")
  }
  if (typeof raw.chapter_number !== "number" || !Number.isFinite(raw.chapter_number)) {
    throw new Error("Canon write validation failed: episode.chapter_number must be a finite number")
  }
  const out: CanonEpisodeDto = {
    id: requireNonEmptyWriteString(raw.id, "episode.id"),
    chapter_number: raw.chapter_number,
    entity_id: requireNonEmptyWriteString(raw.entity_id, "episode.entity_id"),
  }

  // Option<T> 字段
  if (raw.reference_time !== undefined) out.reference_time = raw.reference_time
  if (raw.hook_type !== undefined) out.hook_type = raw.hook_type
  if (raw.conflict_caliber !== undefined) out.conflict_caliber = raw.conflict_caliber
  if (raw.craft_meta !== undefined) out.craft_meta = raw.craft_meta
  if (raw.embedding_model !== undefined) out.embedding_model = raw.embedding_model
  if (raw.embedding_version !== undefined) out.embedding_version = raw.embedding_version
  const span = sanitizeRawEvidenceSpan(raw.evidence_span)
  if (span !== undefined) out.evidence_span = span

  // 非 Option #[serde(default)] 字段：仅写入有效非 null 值
  if (typeof raw.narrative_stage === "string") out.narrative_stage = raw.narrative_stage
  if (typeof raw.summary === "string") out.summary = raw.summary
  if (typeof raw.digest === "string") out.digest = raw.digest
  if (Array.isArray(raw.beat_hits)) out.beat_hits = [...raw.beat_hits]
  if (Array.isArray(raw.tension_curve)) {
    out.tension_curve = raw.tension_curve.filter(
      (n): n is number => typeof n === "number" && Number.isFinite(n),
    )
  }
  if (Array.isArray(raw.arc_closure)) out.arc_closure = [...raw.arc_closure]
  if (raw.narrative_mode === "snyder_commercial" || raw.narrative_mode === "longform_padding") {
    out.narrative_mode = raw.narrative_mode
  }
  if (typeof raw.archived === "boolean") out.archived = raw.archived

  return out
}

/**
 * 校验并构造 `canon_supersede_edges` 严格写请求 DTO，
 * 对每条 `new_edges` 执行 `sanitizeCanonWriteEdge` 以消除 `null` 与 `as` 强转。
 */
export function buildCanonSupersedeRequestDto(
  raw: CanonSupersedeRequestInput,
): CanonWriteSupersedeRequestDto {
  if (!raw || typeof raw !== "object") {
    throw new Error("Canon write validation failed: supersede request must be an object")
  }
  if (typeof raw.cap_chapter !== "number" || !Number.isFinite(raw.cap_chapter)) {
    throw new Error("Canon write validation failed: supersede.cap_chapter must be a finite number")
  }
  if (raw.old_edge_ids !== undefined && !Array.isArray(raw.old_edge_ids)) {
    throw new Error("Canon write validation failed: supersede.old_edge_ids must be an array")
  }
  if (raw.new_edges !== undefined && !Array.isArray(raw.new_edges)) {
    throw new Error("Canon write validation failed: supersede.new_edges must be an array")
  }
  const oldEdgeIds = (raw.old_edge_ids ?? []).filter((id): id is string => typeof id === "string")
  const sanitizedEdges = (raw.new_edges ?? []).map((edge) =>
    sanitizeCanonWriteEdge(edge as CanonEdgeSanitizeInput),
  )
  const out: CanonWriteSupersedeRequestDto = {
    old_edge_ids: oldEdgeIds,
    cap_chapter: raw.cap_chapter,
    new_edges: sanitizedEdges,
  }
  if (raw.caused_by !== undefined) {
    out.caused_by = raw.caused_by
  }
  return out
}

/**
 * 查询可能被本次 `world_fact` / 模态 supersede 取代的先序活跃边。
 * 严守 Rust `CanonEdgeFilter` 契约：绝不传空 `[]` 给 `entity_ids` / `predicates` / `edge_kinds`。
 * 离线 / 非 Tauri / `canon.db` 缺失时非致命降级 `[]`。
 * 供 `chapter-ingest.ts` 与 `canon-backfill.ts` 共用，无循环依赖。
 */
export async function resolvePriorEdgesForSupersede(
  projectPath: string,
  candidateEdges: ReadonlyArray<{ source_id: string; predicate: string }>,
): Promise<RawCanonEdge[]> {
  const entityIds = [
    ...new Set(
      candidateEdges
        .map((e) => e.source_id)
        .filter((id) => typeof id === "string" && id.trim().length > 0),
    ),
  ]
  const predicates = [
    ...new Set(
      candidateEdges
        .map((e) => e.predicate)
        .filter((p) => typeof p === "string" && p.trim().length > 0),
    ),
  ]
  if (entityIds.length === 0 || predicates.length === 0) return []
  const filter: CanonEdgeFilter = {
    archived: false,
    edge_kinds: ["world_fact"],
    entity_ids: entityIds,
    predicates,
  }
  try {
    const res = await canonQuery(projectPath, filter)
    return Array.isArray(res?.edges) ? res.edges : []
  } catch (err) {
    const msg = toErrorMessage(err)
    // 非 Tauri 无头/单测宿主下 IPC 运行时本身不存在时允许回退 []；
    // 真实 Tauri 宿主或任意真实 DB/查询失败仍 fail-closed 抛错，避免旧边未封顶而新旧矛盾边并存（DEF-008）。
    if (
      !isTauri() &&
      (msg.includes("window is not defined") ||
        msg.includes("__TAURI_INTERNALS__") ||
        msg.includes("tauri unavailable"))
    ) {
      logger.warn("canon-dual-write-store", "resolvePriorEdgesForSupersede skipped outside Tauri runtime", {
        projectPath,
        error: msg,
      })
      return []
    }
    logger.warn("canon-dual-write-store", "resolvePriorEdgesForSupersede failed, rethrowing to abort unsealed supersede", {
      projectPath,
      entityCount: entityIds.length,
      predicateCount: predicates.length,
      error: msg,
    })
    throw err
  }
}

/**
 * 53 号报告 P1-2 + v2.35: 写前 gate 候选现存边拉取（定向过滤替代全表 `{}` 扫描）。
 * - mode === "block" 时读错 fail-closed 抛错（绝不跳过硬冲突校验）；
 * - mode === "warn" 时降级空数组（观察期不阻断写可用性）。
 */
async function queryCandidateEdgesForPreWrite(
  projectPath: string,
  newEdges: readonly PreWriteCandidateNewEdge[],
  mode: PreWriteGateMode,
): Promise<PreWriteGateInput["existingEdges"]> {
  const filter = buildPreWriteCandidateFilter(newEdges)
  try {
    const res = await canonQuery(projectPath, filter)
    return (res?.edges ?? []).map((e) => ({
      id: e.id,
      sourceId: e.source_id,
      targetId: e.target_id,
      predicate: e.predicate,
      digest: e.digest ?? undefined,
      validAt: e.valid_at ?? null,
      invalidAt: e.invalid_at ?? null,
      modality: e.modality ?? null,
    }))
  } catch (err) {
    if (mode === "block") {
      throw err
    }
    // warn-only 模式拉取失败 → 降级 PASS (观察期不阻断写可用性)
    return []
  }
}

/**
 * 新 canon_store 写适配器（默认 `writeCanon`）：按 payload.kind 分发到 T13 IPC。
 * 内部捕获异常 → `WriteOutcome`（绝不上抛，保证双写编排不被单次写抛错中断）。
 */
export async function canonStoreWriter(
  projectPath: string,
  payload: CanonCanonPayload,
): Promise<WriteOutcome> {
  try {
    if (payload.kind === "episode") {
      const sanitizedEpisode = buildCanonEpisodeDto(payload.episode)
      const res = await canonIngestEpisode(projectPath, sanitizedEpisode)
      return { ok: true, revision: res.max_revision }
    }
    if (payload.kind === "entities") {
      // 复用 upsertCanonEntities，避免与 canonStoreWriter 重复封装 IPC 调用与路径归一化
      const res = await upsertCanonEntities(projectPath, payload.entities, { embeddingConfig: payload.embeddingConfig, offlineMode: payload.offlineMode })
      if (!res.ok) {
        return { ok: false, error: res.error }
      }
      return res.maxRevision !== undefined
        ? { ok: true, revision: res.maxRevision }
        : { ok: true }
    }
    if (payload.kind === "supersede_by_digest") {
      // DEBT-20260621-30b：按 oldDigest 查边，再调 supersede 封顶旧边
      const { oldDigest, capChapter } = payload.request
      const queryRes = await canonQuery(projectPath, { digest: [oldDigest] })
      const oldEdgeIds = (queryRes.edges ?? []).map((e) => e.id)
      if (oldEdgeIds.length === 0) {
        // 无边可封顶：幂等跳过（旧边已被前次 supersede 处理或不存在）
        return { ok: true }
      }
      const res = await canonSupersedeEdges(projectPath, {
        old_edge_ids: oldEdgeIds,
        cap_chapter: capChapter,
        new_edges: [],
        // §B causedBy：按 digest 回填 supersede 的高审计粒度标记
        caused_by: "backfill-by-digest",
      })
      return { ok: true, revision: res.max_revision }
    }
    if (payload.kind === "supersede") {
      // 53 号报告 P1-2 / B8: 写前一致性门控 (lore-weave L1 硬锁模式)。模式经
      // resolvePreWriteGateMode 读 NovelConfig.preWriteGateMode (默认 warn 观察期
      // 零行为变更; 显式 block 时 BLOCK 硬拦)。gate 不 invoke, 不进 pending 队列。
      // warn 语义: BLOCK 降级只记录 gate 标记继续写 (不静默丢写, 审计可追溯)
      let gateHit: "pre_write_warn" | "pre_write_duplicate" | undefined = undefined
      const request = payload.request
      const newEdges: PreWriteCandidateNewEdge[] = request.new_edges ?? []
      const oldEdgeIds = request.old_edge_ids ?? []
      let effectiveRequest: CanonSupersedeRequestInput = payload.request
      if (newEdges.length > 0) {
        const mode = resolvePreWriteGateMode()
        const existingEdges = await queryCandidateEdgesForPreWrite(projectPath, newEdges, mode)
        // 调用前对 old_edge_ids 应用单调虚拟封顶 min(e.invalidAt ?? +∞, cap_chapter)，
        // 避免合法 supersede 被待封顶旧边误判为区间重叠冲突。
        const oldEdgeIdSet = new Set(oldEdgeIds)
        const capChapter =
          typeof request.cap_chapter === "number" && Number.isFinite(request.cap_chapter)
            ? request.cap_chapter
            : undefined
        const effectiveExistingEdges =
          oldEdgeIdSet.size > 0 && capChapter !== undefined
            ? existingEdges.map((e) => {
                if (!oldEdgeIdSet.has(e.id)) return e
                const cappedInvalidAt =
                  e.invalidAt == null ? capChapter : Math.min(e.invalidAt, capChapter)
                return { ...e, invalidAt: cappedInvalidAt }
              })
            : existingEdges
        const gateResult = checkCanonPreWrite(
          {
            newEdges: newEdges.map((e) => ({
              id: e.id,
              sourceId: e.source_id,
              targetId: e.target_id,
              predicate: e.predicate,
              digest: e.digest ?? undefined,
              validAt: e.valid_at ?? null,
              invalidAt: e.invalid_at ?? null,
              modality: e.modality ?? null,
            })),
            existingEdges: effectiveExistingEdges,
          },
          { mode },
        )
        if (gateResult.state === "BLOCK") {
          return {
            ok: false,
            gate: "pre_write_block",
            error: `写前一致性门控拦截（L1 硬冲突）：${gateResult.conflicts
              .filter((c) => c.reason.startsWith("BLOCK"))
              .map((c) => c.reason)
              .join("; ")}`,
          }
        }
        // 批内命中 DUPLICATE 仅剔除重复边，不丢其余合法边与 old_edge_ids
        const duplicateNewEdgeIds = new Set(
          gateResult.conflicts
            .filter((c) => c.code === "duplicate_digest_overlap")
            .map((c) => c.newEdgeId),
        )
        const filteredNewEdges =
          duplicateNewEdgeIds.size > 0
            ? newEdges.filter((e) => !duplicateNewEdgeIds.has(e.id))
            : newEdges
        // warn-only 语义 (53 号设计 P1-2 决策 2): WARN/BLOCK 降级只记录 gate
        // 标记, 继续写 (不静默丢写, 审计可追溯)
        if (gateResult.state === "WARN") {
          gateHit = "pre_write_warn"
          // E-05 (C-9): 写前门 WARN 命中 → 冲突仲裁日志（报告工件非真相文件，
          // 可删重建；实然优先已编码在 warn-only 降级语义中）。
          await appendFoldConflictLog(projectPath, {
            ts: new Date().toISOString(),
            source: "pre-write-gate",
            chapter: String(request.cap_chapter ?? "?"),
            subject: filteredNewEdges.map((e) => e.id).join(",") || newEdges.map((e) => e.id).join(",") || "supersede",
            shouldSide: "canon 写前门 WARN（L1 硬冲突候选）",
            actualSide: "actual-first（warn-only 降级继续写）",
            resolution: "actual-first",
            note: gateResult.conflicts.map((c) => c.reason).join("; "),
          })
        } else if (duplicateNewEdgeIds.size > 0) {
          gateHit = "pre_write_duplicate"
        }
        if (duplicateNewEdgeIds.size > 0) {
          if (filteredNewEdges.length === 0 && oldEdgeIds.length === 0) {
            // 整批全为重复边且无待封顶旧边：幂等跳过写 (审计可追溯)
            return { ok: true, gate: "pre_write_duplicate" }
          }
          effectiveRequest = { ...payload.request, new_edges: filteredNewEdges }
        }
      }
      // 门控通过/降级/剔重后继续写 (gateHit 由本分支携带)
      const sanitizedRequest = buildCanonSupersedeRequestDto(effectiveRequest)
      const res = await canonSupersedeEdges(projectPath, sanitizedRequest)
      return { ok: true, revision: res.max_revision, ...(gateHit ? { gate: gateHit } : {}) }
    }
    // 未知 kind 兜底 (兼容旧调用方直接传 request; TS 收窄后 payload 为 never,
    // 运行时仅当既有调用方以非 discriminated 形状传入时到达；统一经 DTO 构造器校验并剥离 null)
    const fallbackReq = (payload as { request: CanonSupersedeRequestInput }).request
    const normalizedFallback = buildCanonSupersedeRequestDto(fallbackReq)
    const res = await canonSupersedeEdges(projectPath, normalizedFallback)
    return { ok: true, revision: res.max_revision }
  } catch (err) {
    return { ok: false, error: toErrorMessage(err) }
  }
}
