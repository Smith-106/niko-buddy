/**
 * MCP 写入动作：章节草稿（P2）+ 正式路径解析（P3）。
 *
 * ## 分工
 *
 * - **章节**：`chapter.write` 写草稿（复用既有 `writeDraft`，落 `.qm-drafts/`，
 *   由 `chapter-draft-dock` 呈现并可 accept）；`chapter.write_direct` 直写正式正文。
 * - **记忆**：`memory.write` 直写正式记忆。
 * - **本文件只负责"草稿怎么写"与"正式文件落在哪"**；直写本身由 Rust 侧统一执行
 *   （快照 → 写 → 审计 → 可回滚），因为只有那一层能保证三者成对出现。
 *
 * ## 为什么直写不违反 Draft-first
 *
 * 硬边界原文是「AI 输出先进草稿，accept 后才回填正式正文与正式记忆」。P3 按批准
 * 方案把它修订为「外部直写必须**留痕且可回滚**」：Draft-first 从强制拦截降级为
 * **默认模式**，直写需要用户逐会话授予 `full` 权限，代价是每次直写都留快照与审计。
 * 也就是说这里不再有"没有确认入口就无处安放"的问题——直写本身就是被批准的那条路。
 *
 * 参考：`src-tauri/src/canon/write_authority.rs` 的 C-002 修订与
 * `src-tauri/src/mcp_server/writes.rs` 的快照实现。
 */

import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import {
  externalDraftTargetKey,
  formalChapterPathForDraft,
  listChapterDrafts,
  readDraftChapterNumber,
  writeDraft,
} from "@/lib/novel/chapter"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import {
  assessChapterWriteConcurrency,
  normalizeOptionalExpectedSha256,
  type SameChapterConcurrencyWarning,
} from "./draft-concurrency-helpers"
import {
  DRAFTS_DIR,
  HARD_FUSE_LIMIT,
  assertLeaseWritable,
  getExternalDraftRevisionCount,
  loadNovelSessionStatus,
  loadRemasterCampaign,
  syncExternalDraftToSessionStatus,
  withProjectLock,
  type ChapterDraft,
  type DraftGateStatus,
} from "@/lib/novel/control-plane"
import { resolveChapterFuseEvaluation } from "./draft-fuse-helpers"

export interface ChapterDraftResult {
  draftId: string
  chapterName: string
  /** 草稿文件路径（相对项目根）。 */
  path: string
  chars: number
  bodySha256: string
  concurrencyWarning?: SameChapterConcurrencyWarning | null
  /** 落盘位置说明，让调用方明白这不是正式章节。 */
  note: string
}

function requireText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${field} 需要非空字符串`)
  }
  return value
}

/** 章节名不得带路径分隔符——否则草稿文件会落到草稿目录之外。 */
function sanitizeName(name: string): string {
  return name.trim().replace(/[\\/:*?"<>|]/g, "_")
}

const NON_MISSING_STATUS_ERROR_RE =
  /\b(EACCES|EPERM|EBUSY|EMFILE|ENFILE|EIO|EISDIR|ENOSPC|EROFS|INVALID_UTF8)\b|permission denied|access is denied|corrupt|invalid json|malformed json|json parse|failed to parse|unexpected token|unexpected end of json|syntaxerror/i

function isStrictMissingStatusError(err: unknown): boolean {
  if (err instanceof SyntaxError) return false
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? String((err as { code?: unknown }).code ?? "")
      : ""
  if (code && /^(EACCES|EPERM|EBUSY|EMFILE|ENFILE|EIO|EISDIR|ENOSPC|EROFS)$/i.test(code)) {
    return false
  }
  if (NON_MISSING_STATUS_ERROR_RE.test(toErrorMessage(err))) return false
  return isFileNotFoundError(err)
}

async function loadStatusStrictForFuseCheck(projectPath: string) {
  try {
    const status = await loadNovelSessionStatus(projectPath)
    if (
      status !== null
      && typeof status === "object"
      && "corrupt" in (status as unknown as Record<string, unknown>)
      && Boolean((status as unknown as Record<string, unknown>).corrupt)
    ) {
      throw new Error(
        `HARD_FUSE_STATUS_UNREADABLE: chapter.write 检测到损坏的 .novel/status.json，拒绝归零修订计数绕过 HARD_FUSE_LIMIT (${HARD_FUSE_LIMIT})`,
      )
    }
    return status
  } catch (err) {
    if (isStrictMissingStatusError(err)) {
      return null
    }
    const detail = toErrorMessage(err)
    logger.error("mcp:draft-actions", "loadNovelSessionStatus failed before HARD_FUSE_LIMIT check (fail-closed)", {
      error: detail,
    })
    throw new Error(
      `HARD_FUSE_STATUS_UNREADABLE: chapter.write 读取 .novel/status.json 失败，拒绝归零修订计数绕过 HARD_FUSE_LIMIT (${HARD_FUSE_LIMIT}): ${detail}`,
    )
  }
}

export interface WriteChapterDraftOptions {
  /** 仅限内部 `draft.rollback_if_regressed` 恢复基线草稿使用：不计入新修订轮次、不因已达 HARD_FUSE_LIMIT 拒写，绝不暴露给外部 `chapter.write` 参数。 */
  allowRollbackAtFuse?: boolean
  parentDraftId?: string
}

/**
 * 写一章草稿。复用 `writeDraft`，不自己拼 frontmatter。
 */
async function listDraftsSafeForConcurrency(projectPath: string): Promise<ChapterDraft[]> {
  if (typeof listChapterDrafts !== "function") return []
  try {
    const res = await listChapterDrafts(projectPath)
    return Array.isArray(res) ? res : []
  } catch (err) {
    logger.warn("mcp:draft-actions", "listChapterDrafts concurrency check fallback", {
      error: toErrorMessage(err),
    })
    return []
  }
}

function normalizeOptionalLeaseField(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`chapter.write: ${field} 必须是非空字符串`)
  }
  return value.trim()
}

function normalizeOptionalCampaignId(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string") {
    throw new Error("chapter.write: campaignId 必须是 1..128 位单行非空字符串")
  }
  const trimmed = value.trim()
  if (trimmed.length < 1 || trimmed.length > 128 || /[\r\n]/.test(trimmed)) {
    throw new Error("chapter.write: campaignId 必须是 1..128 位单行非空字符串")
  }
  return trimmed
}

async function assertChapterWriteLeaseIfNeeded(
  projectPath: string,
  chapterName: string,
  allowRollbackAtFuse: boolean,
  leaseHolder?: string,
  leaseEtag?: string,
): Promise<void> {
  if (allowRollbackAtFuse) return
  const chapterNum = readDraftChapterNumber(chapterName)
  if (chapterNum === undefined) return
  const leaseCheck = await assertLeaseWritable(projectPath, {
    resource: `chapter:${chapterNum}`,
    ...(leaseHolder ? { holder: leaseHolder } : {}),
    ...(leaseEtag ? { etag: leaseEtag } : {}),
  })
  if (!leaseCheck.ok) {
    throw new Error(
      `LEASE_CONFLICT: 章节资源 ${leaseCheck.resource} 已被 ${leaseCheck.activeLease.holder} 持有（expiresAt=${leaseCheck.activeLease.expiresAt}），请先获取或释放租约`,
    )
  }
}

function buildFuseStatusForNewCycleCheck(
  existingStatus: Awaited<ReturnType<typeof loadStatusStrictForFuseCheck>>,
  targetKey: string,
  hasPriorRevisionRecord: boolean,
): Awaited<ReturnType<typeof loadStatusStrictForFuseCheck>> {
  if (hasPriorRevisionRecord || !existingStatus) return existingStatus
  return {
    ...existingStatus,
    ...(existingStatus.external_draft_review_history
      ? {
          external_draft_review_history: Object.fromEntries(
            Object.entries(existingStatus.external_draft_review_history).filter(([k]) => k !== targetKey),
          ),
        }
      : {}),
    ...(existingStatus.external_draft_fuse_extensions
      ? {
          external_draft_fuse_extensions: Object.fromEntries(
            Object.entries(existingStatus.external_draft_fuse_extensions).filter(([k]) => k !== targetKey),
          ),
        }
      : {}),
  }
}

async function assertChapterFuseNotTripped(params: {
  projectPath: string
  chapterName: string
  targetKey: string
  existingStatus: Awaited<ReturnType<typeof loadStatusStrictForFuseCheck>>
  persistedCount: number
  hasPriorRevisionRecord: boolean
  campaignId?: string
}): Promise<void> {
  // #207-3：若无当前周期 revision 记录（新章首稿或旧章重制首稿），屏蔽历史残留的评审历史与放行额度。
  const fuseStatusForCheck = buildFuseStatusForNewCycleCheck(
    params.existingStatus,
    params.targetKey,
    params.hasPriorRevisionRecord,
  )
  const fuseEval = await resolveChapterFuseEvaluation({
    projectPath: params.projectPath,
    targetKey: params.targetKey,
    currentRound: params.persistedCount,
    status: fuseStatusForCheck,
    ...(params.campaignId
      ? {
          campaignId: params.campaignId,
          loadCampaignQuota: async (pp, cid) => (await loadRemasterCampaign(pp, cid))?.quotaPerChapter ?? null,
        }
      : {}),
  })
  if (fuseEval.tripped) {
    throw new Error(
      `HARD_FUSE_LIMIT_EXCEEDED: 章节「${params.chapterName}」（${params.targetKey}）${fuseEval.reason}（${params.persistedCount}/${fuseEval.effectiveLimit}），禁止通过 chapter.write 重置熔断，必须暂停自动修订并交由人工仲裁`,
    )
  }
}

function buildWriteDraftMetaOptions(params: {
  sourceConversationId: string
  trustedAdoptionGate?: DraftGateStatus
  allowRollbackAtFuse: boolean
  partial?: unknown
  parentDraftId?: string
  nextRevisionRound: number
}): Parameters<typeof writeDraft>[3] {
  return {
    sourceConversationId: params.sourceConversationId,
    ...(params.trustedAdoptionGate && !params.allowRollbackAtFuse && { adoptionGate: params.trustedAdoptionGate }),
    ...(params.partial === true ? { partial: true } : {}),
    ...(params.parentDraftId ? { parentDraftId: params.parentDraftId } : {}),
    ...(params.nextRevisionRound >= 1 ? { revisionRound: params.nextRevisionRound } : {}),
  }
}

export async function writeChapterDraft(
  projectPath: string,
  params: {
    chapterName?: unknown
    content?: unknown
    partial?: unknown
    expectedSha256?: unknown
    leaseHolder?: unknown
    leaseEtag?: unknown
    campaignId?: unknown
  },
  trustedAdoptionGate?: DraftGateStatus,
  options?: WriteChapterDraftOptions,
): Promise<ChapterDraftResult> {
  const chapterName = sanitizeName(requireText(params.chapterName, "chapterName"))
  const content = requireText(params.content, "content")
  const allowRollbackAtFuse = options?.allowRollbackAtFuse === true
  const expectedSha256 = normalizeOptionalExpectedSha256(params.expectedSha256, "chapter.write")
  const leaseHolder = normalizeOptionalLeaseField(params.leaseHolder, "leaseHolder")
  const leaseEtag = normalizeOptionalLeaseField(params.leaseEtag, "leaseEtag")
  const campaignId = normalizeOptionalCampaignId(params.campaignId)

  // 章节级持久硬熔断检查（HARD_FUSE_LIMIT = 5）：仅 ENOENT 视作 0 轮，读异常/损坏 fail-closed 拒写（DEF-W2-014）。
  // 同一 targetKey 加项目级 FIFO 互斥锁，避免多 Subagent 并发写同章绕过 HARD_FUSE_LIMIT；
  // 不同章节保持并行，由 `.novel/status.json` CAS 重试环原子合流。
  const targetKey = externalDraftTargetKey(projectPath, chapterName)
  return withProjectLock(`draft-target:${normalizePath(projectPath)}:${targetKey}`, async () => {
    await assertChapterWriteLeaseIfNeeded(
      projectPath,
      chapterName,
      allowRollbackAtFuse,
      leaseHolder,
      leaseEtag,
    )
    const existingStatus = await loadStatusStrictForFuseCheck(projectPath)
    const persistedCount = getExternalDraftRevisionCount(existingStatus, targetKey)
    const hasPriorRevisionRecord = Boolean(
      existingStatus?.external_draft_revisions
      && Object.prototype.hasOwnProperty.call(existingStatus.external_draft_revisions, targetKey),
    )
    if (!allowRollbackAtFuse) {
      await assertChapterFuseNotTripped({
        projectPath,
        chapterName,
        targetKey,
        existingStatus,
        persistedCount,
        hasPriorRevisionRecord,
        ...(campaignId ? { campaignId } : {}),
      })
    }

    const nextRevisionRound = allowRollbackAtFuse
      ? persistedCount
      : hasPriorRevisionRecord
        ? persistedCount + 1
        : 0
    const sourceConversationId = allowRollbackAtFuse
      ? "mcp:monotonic-rollback"
      : trustedAdoptionGate
        ? "mcp:deep-chapter"
        : "mcp:chapter.write"

    const existingDrafts = await listDraftsSafeForConcurrency(projectPath)
    const concurrency = await assessChapterWriteConcurrency({
      projectPath,
      targetKey,
      drafts: existingDrafts,
      expectedSha256,
    })
    if (concurrency.conflictError && !allowRollbackAtFuse) {
      throw new Error(concurrency.conflictError)
    }

    const draft: ChapterDraft = await writeDraft(
      projectPath,
      chapterName,
      content,
      buildWriteDraftMetaOptions({
        sourceConversationId,
        trustedAdoptionGate,
        allowRollbackAtFuse,
        partial: params.partial,
        parentDraftId: options?.parentDraftId,
        nextRevisionRound,
      }),
    )

    // 路径必须与写入器同一个常量：手拼字符串会和真实落点漂移（`.qm-drafts` vs
    // `.novel/drafts`），调用方拿到一个不存在的路径却以为写成功了。
    const draftPath = `${normalizePath(projectPath)}/${DRAFTS_DIR}/${draft.id}.md`

    // 桥接至 `.novel/status.json` 唯一真源（绝不覆盖运行中 Chat `.novel/drafts/` 会话）；
    // 同步失败时 fail-closed 报错，严禁返回未计数的孤儿 draftId 绕过 5 轮熔断（DEF-W2-014）。
    try {
      await syncExternalDraftToSessionStatus({
        projectPath,
        draftId: draft.id,
        draftPath,
        chapterName: draft.chapterName,
        chapterNumber: readDraftChapterNumber(draft.chapterName),
        targetKey,
        revisionRound: nextRevisionRound,
        sourceConversationId,
      })
    } catch (syncError) {
      const detail = toErrorMessage(syncError)
      logger.error(
        "mcp:draft-actions",
        `chapter.write status.json sync failed (fail-closed, draft ${draft.id}): ${detail}`,
      )
      throw new Error(
        `HARD_FUSE_STATUS_SYNC_FAILED: 草稿 ${draft.id} 已写入但同步修订计数至 .novel/status.json 失败，拒绝返回成功 draftId 以防绕过 HARD_FUSE_LIMIT (${HARD_FUSE_LIMIT}): ${detail}`,
      )
    }

    const bodySha256 = await computeCheckpointDigest(content)
    const warningSuffix = concurrency.warning ? `（并发预警：${concurrency.warning.message}）` : ""
    return {
      draftId: draft.id,
      chapterName: draft.chapterName,
      path: draftPath,
      chars: content.length,
      bodySha256,
      ...(concurrency.warning ? { concurrencyWarning: concurrency.warning } : {}),
      note: `已写入草稿区，尚未进入正式章节。需在应用内确认后才会回填正式正文。${warningSuffix}`,
    }
  })
}

/**
 * 解析「章节名 / 记忆名」对应的正式文件虚拟路径。
 *
 * 只解析、不写入。两件事必须分开：路径知识只有一份（在前端），写入纪律只有一份
 * （在 Rust 的 `direct_write`）。把两者塞进一处，就会有一边悄悄漂移——P2 已经踩过
 * 一次（手拼 `.novel/drafts/` 而实际落 `.qm-drafts/`，调用方拿到不存在的路径）。
 *
 * 返回的是**虚拟路径**（`wiki/...`），由 Rust 的 `resolve_project_storage_path`
 * 映射成物理路径（`QM/...`）。前端不在这里做映射，Rust 不在这里做命名。
 */
export function resolveFormalPath(
  projectPath: string,
  params: { kind?: unknown; name?: unknown },
): { kind: string; path: string } {
  const kind = requireText(params.kind, "kind")
  const name = requireText(params.name, "name")

  if (kind === "chapter") {
    // 复用既有的正式章路径规则（与草稿 accept 同一条），不另写一份命名逻辑。
    return {
      kind,
      path: formalChapterPathForDraft(projectPath, sanitizeName(name), null),
    }
  }
  if (kind === "memory") {
    return {
      kind,
      path: `${normalizePath(projectPath)}/wiki/memory/${sanitizeName(name)}.md`,
    }
  }
  throw new Error(`formal-path: kind 只接受 chapter | memory，收到 ${kind}`)
}
