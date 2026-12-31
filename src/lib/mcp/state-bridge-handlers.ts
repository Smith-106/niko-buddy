/**
 * `state-bridge` 请求分组路由与领域处理器（从 `state-bridge.ts` 拆分，无状态导出）。
 */

import { listChapterDrafts, readDraftChapterNumber, recordDraftAdoptionGate } from "@/lib/novel/chapter"
import type { DraftStatus, NovelSessionStatus } from "@/lib/novel/control-plane"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import { logger, toErrorMessage } from "@/lib/utils"

import { handleKnowledgeWebOp } from "./knowledge-web-tools"
import { handleMechanicalGateOp, readDraftById } from "./state-bridge-mechanical-gate"
import {
  dispatchWithBridgeTelemetry,
  enforceBridgeWriteLeaseIfNeeded,
  resolveBridgeTelemetryStage,
} from "./state-bridge-telemetry"
import { handleMetaAndL9Op, type DraftLister } from "./state-bridge-meta-handlers"
import {
  SECRET_REF_CATEGORIES,
  SETTINGS_BY_KEY,
  SETTINGS_CATALOG,
  isBridgeAllowedKey,
} from "./settings-catalog"
import { SettingsValidationError, validateValue } from "./settings-writers"
import {
  compareChapterName,
  defaultActivateProject,
  executeOutlineWrite,
  getInspectJobsEpoch,
  inspectJobs,
  MAX_INSPECT_JOBS,
  nextInspectJobId,
  pruneInspectJobsIfNeeded,
  requireProjectPath,
  resolveChapter,
  runDirectorCheckReadOnly,
  sliceLines,
  summarizeDraftMetadata,
} from "./state-bridge-ops"
import {
  DEFAULT_CHAPTER_LIMIT,
  DRAFT_ID_PATTERN,
  MAX_CHAPTER_LIMIT,
  areProjectPathsEqual,
  type StateBridgeDeps,
  type StateOp,
  type StateRequestPayload,
  type StateResponse,
} from "./state-bridge-types"

const VALID_DRAFT_LIST_STATUSES = new Set<DraftStatus>(["draft", "confirming", "saving", "saved", "failed"])

function parseDraftListParams(params: Record<string, unknown>):
  | {
      ok: true
      value: {
        status?: DraftStatus
        chapterNumber?: number
        limit?: number
        offset: number
        includeBody: boolean
      }
    }
  | { ok: false; error: string } {
  let status: DraftStatus | undefined
  if (params.status !== undefined) {
    if (typeof params.status !== "string" || !VALID_DRAFT_LIST_STATUSES.has(params.status as DraftStatus)) {
      return { ok: false, error: "draft-list 的 status 只接受 draft | confirming | saving | saved | failed" }
    }
    status = params.status as DraftStatus
  }
  let chapterNumber: number | undefined
  if (params.chapterNumber !== undefined) {
    if (typeof params.chapterNumber !== "number" || !Number.isInteger(params.chapterNumber) || params.chapterNumber < 1) {
      return { ok: false, error: "draft-list 的 chapterNumber 必须是 >= 1 的整数" }
    }
    chapterNumber = params.chapterNumber
  }
  let limit: number | undefined
  if (params.limit !== undefined) {
    if (typeof params.limit !== "number" || !Number.isInteger(params.limit) || params.limit < 1 || params.limit > 200) {
      return { ok: false, error: "draft-list 的 limit 必须是 1..=200 的整数" }
    }
    limit = params.limit
  }
  let offset = 0
  if (params.offset !== undefined) {
    if (typeof params.offset !== "number" || !Number.isInteger(params.offset) || params.offset < 0) {
      return { ok: false, error: "draft-list 的 offset 必须是 >= 0 的整数" }
    }
    offset = params.offset
  }
  let includeBody = false
  if (params.includeBody !== undefined) {
    if (typeof params.includeBody !== "boolean") {
      return { ok: false, error: "draft-list 的 includeBody 必须是布尔值" }
    }
    includeBody = params.includeBody
  }
  return { ok: true, value: { status, chapterNumber, limit, offset, includeBody } }
}

async function handleDraftListOp(
  payload: StateRequestPayload,
  deps: StateBridgeDeps,
  fallbackListDrafts: DraftLister,
): Promise<StateResponse> {
  const projectPath = requireProjectPath(deps)
  const parsed = parseDraftListParams(payload.params ?? {})
  if (!parsed.ok) return { ok: false, error: parsed.error }
  const { status, chapterNumber, limit, offset, includeBody } = parsed.value
  // 生产环境 handleStateRequest 传入 deps.listDrafts === fallbackListDrafts；单测注入独立 deps.listDrafts 或 fallbackListDrafts 时走传入函数
  const useFastList = deps.listDrafts !== undefined && deps.listDrafts === fallbackListDrafts
  let total = 0
  let hasMore = false
  let pageDrafts: Awaited<ReturnType<DraftLister>>
  if (useFastList) {
    pageDrafts = await listChapterDrafts(projectPath, undefined, {
      status,
      chapterNumber,
      limit,
      offset,
      includeBody,
      onMeta: (meta) => {
        total = meta.total
        hasMore = meta.hasMore
      },
    })
  } else {
    const listFn = deps.listDrafts ?? fallbackListDrafts
    const allDrafts = await listFn(projectPath)
    const filtered = allDrafts
      .filter((d) => {
        if (status !== undefined && d.status !== status) return false
        if (chapterNumber !== undefined && readDraftChapterNumber(d.chapterName) !== chapterNumber) {
          return false
        }
        return true
      })
      .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
    total = filtered.length
    pageDrafts = limit !== undefined ? filtered.slice(offset, offset + limit) : filtered.slice(offset)
    hasMore = offset + pageDrafts.length < total
  }
  const hasPagination = offset > 0 || limit !== undefined
  return {
    ok: true,
    value: {
      projectPath,
      total,
      includeBody,
      ...(hasPagination ? { offset, ...(limit !== undefined ? { limit } : {}), hasMore } : {}),
      drafts: pageDrafts.map((draft) => ({
        ...summarizeDraftMetadata(projectPath, draft),
        ...(includeBody ? { content: draft.content } : {}),
      })),
    },
  }
}

async function handleSettingsOp(
  payload: StateRequestPayload,
  deps: StateBridgeDeps,
): Promise<StateResponse> {
  switch (payload.op) {
    case "schema":
      return { ok: true, value: SETTINGS_CATALOG }

    case "list": {
      const entries = SETTINGS_CATALOG.map((entry) => ({
        key: entry.key,
        storage: entry.storage,
        scope: entry.scope,
        value: deps.readSetting(entry.key),
      }))
      return { ok: true, value: entries }
    }

    case "set": {
      const key = payload.key
      if (!key) return { ok: false, error: "op=set 需要 key" }
      // 凭据类永不经桥写入（C-009）：给出说清原因的错误而非笼统「键未登记」。
      if (SECRET_REF_CATEGORIES.some((c) => c.key === key)) {
        return {
          ok: false,
          error: `凭据类设置不允许外部写入（C-009）：${key}。请在应用界面内修改。`,
        }
      }
      if (key === "verifiedAutoAcceptEnabled" || key === "novelConfig.verifiedAutoAcceptEnabled") {
        return {
          ok: false,
          error: "verifiedAutoAcceptEnabled 仅限应用 UI 勾选开启，严禁经外部 MCP 远程修改。",
        }
      }
      const entry = SETTINGS_BY_KEY.get(key)
      if (!entry) return { ok: false, error: `键未登记，拒绝访问: ${key}` }
      if (entry.scope !== "write") return { ok: false, error: `${key} 是只读键，不允许写入` }
      if (payload.value === undefined) return { ok: false, error: "op=set 需要 value" }
      try {
        validateValue(entry, payload.value)
      } catch (e) {
        if (e instanceof SettingsValidationError) return { ok: false, error: e.message }
        throw e
      }
      const before = deps.readSetting(key)
      const after = await deps.writeSetting(key, payload.value)
      return { ok: true, value: { key, storage: entry.storage, before, after } }
    }

    case "get": {
      const key = payload.key
      if (!key) return { ok: false, error: "op=get 需要 key" }
      if (!isBridgeAllowedKey(key)) return { ok: false, error: `键未登记，拒绝访问: ${key}` }
      const entry = SETTINGS_BY_KEY.get(key)
      if (!entry) return { ok: false, error: `键未登记，拒绝访问: ${key}` }
      return {
        ok: true,
        value: {
          key: entry.key,
          storage: entry.storage,
          scope: entry.scope,
          value: deps.readSetting(entry.key),
        },
      }
    }

    default:
      return { ok: false, error: `不支持的 op: ${String(payload.op)}` }
  }
}

async function handleProjectActivateOp(
  payload: StateRequestPayload,
  deps: StateBridgeDeps,
): Promise<StateResponse> {
  const params = payload.params ?? {}
  const rawPath =
    typeof payload.path === "string"
      ? payload.path
      : typeof params.path === "string"
        ? params.path
        : ""
  const trimmedPath = rawPath.trim()
  if (!trimmedPath) return { ok: false, error: "op=project-activate 需要非空 path" }
  if (
    trimmedPath.includes("\0")
    || /[\r\n]/.test(trimmedPath)
    || trimmedPath.split(/[\\/]/).includes("..")
  ) {
    return {
      ok: false,
      error: `op=project-activate 拒绝非法路径（禁止控制字符或 .. 越权）: ${trimmedPath}`,
    }
  }
  const rawMode = params.mode ?? "open"
  if (rawMode !== "create" && rawMode !== "open" && rawMode !== "switch") {
    return {
      ok: false,
      error: `op=project-activate 不支持的 mode: ${String(rawMode)}（仅允许 create/open/switch）`,
    }
  }
  let name: string | undefined
  if (params.name !== undefined) {
    if (typeof params.name !== "string" || params.name.trim() === "") {
      return { ok: false, error: "op=project-activate 的 params.name 若提供则必须为非空字符串" }
    }
    name = params.name.trim()
  }
  const runner = deps.activateProject ?? ((arg) => defaultActivateProject(arg))
  const value = await runner({
    path: trimmedPath,
    ...(name !== undefined ? { name } : {}),
    mode: rawMode,
  })
  return { ok: true, value }
}

async function handleProjectAndChapterOp(
  payload: StateRequestPayload,
  deps: StateBridgeDeps,
): Promise<StateResponse> {
  switch (payload.op) {
    case "project": {
      const projectPath = requireProjectPath(deps)
      return { ok: true, value: { projectPath } }
    }

    case "project-activate":
      return handleProjectActivateOp(payload, deps)

    case "project-state": {
      const projectPath = requireProjectPath(deps)
      const status = await deps.loadStatus(projectPath)
      return { ok: true, value: { projectPath, status } }
    }

    case "chapter-list": {
      const projectPath = requireProjectPath(deps)
      const chapters = await deps.listChapters(projectPath)
      const sorted = [...chapters].sort((a, b) => compareChapterName(a.name, b.name))
      return {
        ok: true,
        value: {
          projectPath,
          total: sorted.length,
          chapters: sorted.map((c, i) => ({ index: i + 1, name: c.name, path: c.path })),
        },
      }
    }

    case "chapter-read": {
      const projectPath = requireProjectPath(deps)
      const selector = payload.path
      if (!selector) return { ok: false, error: "chapter-read 需要章节序号或文件名（path）" }
      const chapters = await deps.listChapters(projectPath)
      if (chapters.length === 0) {
        return { ok: false, error: `项目下没有章节文件：${projectPath}/wiki/chapters` }
      }
      const chapter = resolveChapter(chapters, selector)
      const content = await deps.readFileText(chapter.path)
      const offset = Math.max(0, payload.offset ?? 0)
      const rawLimit = payload.limit ?? DEFAULT_CHAPTER_LIMIT
      const limit = Math.max(1, Math.min(MAX_CHAPTER_LIMIT, rawLimit))
      const sliced = sliceLines(content, offset, limit)
      return {
        ok: true,
        value: {
          projectPath,
          name: chapter.name,
          path: chapter.path,
          offset,
          limit,
          totalLines: sliced.totalLines,
          truncated: sliced.truncated,
          content: sliced.text,
        },
      }
    }

    default:
      return { ok: false, error: `不支持的 op: ${String(payload.op)}` }
  }
}

async function handlePipelineAndDirectorOp(
  payload: StateRequestPayload,
  deps: StateBridgeDeps,
): Promise<StateResponse> {
  switch (payload.op) {
    case "pipeline-start":
    case "pipeline-start-batch":
    case "director-advance":
    case "outline-generate": {
      const params = payload.params ?? {}
      const started = (
        payload.op === "pipeline-start"
          ? deps.startPipeline(params)
          : payload.op === "pipeline-start-batch"
            ? deps.startPipelineBatch(params)
            : payload.op === "director-advance"
              ? deps.startDirectorAdvance(params)
              : deps.startOutlineGeneration(params)
      ) as { ok: true } | { ok: false; error: string }
      if (!started.ok) return { ok: false, error: started.error }
      return { ok: true, value: started }
    }

    case "character-upsert": {
      const projectPath = requireProjectPath(deps)
      const written = await deps.upsertCharacter(projectPath, payload.params ?? {})
      deps.onDraftWritten?.()
      return { ok: true, value: written }
    }

    case "pipeline-status": {
      const taskId = typeof payload.params?.taskId === "string" ? payload.params.taskId : ""
      if (!taskId) return { ok: false, error: "op=pipeline-status 需要 params.taskId" }
      const snapshot = deps.readPipeline(taskId)
      if (!snapshot) {
        return { ok: false, error: `未知 taskId: ${taskId}（任务不存在或已被清理）` }
      }
      const taskProjectPath =
        typeof snapshot === "object"
        && snapshot !== null
        && typeof (snapshot as { projectPath?: unknown }).projectPath === "string"
          ? (snapshot as { projectPath: string }).projectPath.trim()
          : ""
      if (taskProjectPath) {
        const expectedProjectPath =
          typeof payload.expectedProjectPath === "string" ? payload.expectedProjectPath.trim() : ""
        const activeProjectPath = (deps.readProjectPath() ?? "").trim()
        if (
          !activeProjectPath
          || !areProjectPathsEqual(taskProjectPath, activeProjectPath)
          || (expectedProjectPath && !areProjectPathsEqual(taskProjectPath, expectedProjectPath))
        ) {
          return {
            ok: false,
            error: `任务 ${taskId} 属于其他项目，拒绝跨项目查询`,
          }
        }
      }
      return { ok: true, value: snapshot }
    }

    case "director-check": {
      if (payload.params !== undefined) {
        if (payload.params === null || typeof payload.params !== "object" || Array.isArray(payload.params)) {
          return { ok: false, error: "op=director-check 不接受非对象 params" }
        }
        const keys = Object.keys(payload.params)
        if (keys.length > 0) {
          return { ok: false, error: `op=director-check 不接受参数（收到未知键：${keys.join(", ")}）` }
        }
      }
      const projectPath = requireProjectPath(deps)
      return { ok: true, value: await runDirectorCheckReadOnly(projectPath, deps.directorCheckDeps) }
    }

    case "outline-write": {
      const projectPath = requireProjectPath(deps)
      return { ok: true, value: await executeOutlineWrite(projectPath, payload.params ?? {}, deps) }
    }

    default:
      return { ok: false, error: `不支持的 op: ${String(payload.op)}` }
  }
}

async function handleDraftOp(
  payload: StateRequestPayload,
  deps: StateBridgeDeps,
  fallbackListDrafts: DraftLister,
): Promise<StateResponse> {
  switch (payload.op) {
    case "draft-write": {
      const projectPath = requireProjectPath(deps)
      const result = await deps.writeChapterDraft(projectPath, payload.params ?? {})
      deps.onDraftWritten?.()
      if (result && typeof result === "object" && !Array.isArray(result)) {
        const record = result as Record<string, unknown>
        const existingHint =
          typeof record.workflowHint === "string" && record.workflowHint.trim().length > 0
            ? record.workflowHint
            : null
        const draftId =
          typeof record.draftId === "string" && record.draftId.trim().length > 0
            ? record.draftId.trim()
            : null
        const workflowHint =
          existingHint
          ?? (draftId
            ? `草稿 ${draftId} 已写入待审区（非正式章节）。下一步请调用 gate.check(action: "mechanical", draftId="${draftId}", detailLevel="compact") 完成零 LLM 机械预检；需经用户在应用内审阅采纳才会回填正式正文与记忆。`
            : '草稿已写入待审区（非正式章节）。下一步请调用 gate.check(action: "mechanical", detailLevel="compact") 完成零 LLM 机械预检；需经用户在应用内审阅采纳才会回填正式正文与记忆。')
        return { ok: true, value: { ...record, workflowHint } }
      }
      return { ok: true, value: result }
    }

    case "draft-list":
      return handleDraftListOp(payload, deps, fallbackListDrafts)

    case "draft-read": {
      const projectPath = requireProjectPath(deps)
      const params = payload.params ?? {}
      const rawDraftId =
        typeof params.draftId === "string"
          ? params.draftId
          : typeof payload.path === "string"
            ? payload.path
            : ""
      const draftId = rawDraftId.trim()
      if (!draftId) return { ok: false, error: "draft-read 需要 params.draftId" }
      if (!DRAFT_ID_PATTERN.test(draftId)) {
        return { ok: false, error: `非法 draftId（仅允许 1-128 位字母、数字、下划线或连字符）：${draftId}` }
      }
      const rawOffset = params.offset ?? payload.offset ?? 0
      if (typeof rawOffset !== "number" || !Number.isFinite(rawOffset)) {
        return { ok: false, error: "draft-read 的 offset 必须是有限数字" }
      }
      const rawLimit = params.limit ?? payload.limit ?? DEFAULT_CHAPTER_LIMIT
      if (typeof rawLimit !== "number" || !Number.isFinite(rawLimit)) {
        return { ok: false, error: "draft-read 的 limit 必须是有限数字" }
      }
      const offset = Math.max(0, Math.floor(rawOffset))
      const limit = Math.max(1, Math.min(MAX_CHAPTER_LIMIT, Math.floor(rawLimit)))

      const matched = await readDraftById(projectPath, draftId, deps, fallbackListDrafts)
      if (!matched) return { ok: false, error: `找不到草稿：${draftId}` }

      const sliced = sliceLines(matched.content, offset, limit)
      const bodySha256 = await computeCheckpointDigest(matched.content)
      return {
        ok: true,
        value: {
          projectPath,
          ...summarizeDraftMetadata(projectPath, matched),
          bodySha256,
          offset,
          limit,
          totalLines: sliced.totalLines,
          truncated: sliced.truncated,
          content: sliced.text,
        },
      }
    }

    default:
      return { ok: false, error: `不支持的 op: ${String(payload.op)}` }
  }
}

async function handleInspectionOp(
  payload: StateRequestPayload,
  deps: StateBridgeDeps,
  fallbackListDrafts: DraftLister,
): Promise<StateResponse> {
  switch (payload.op) {
    case "context-prepare-poll": {
      const opName = payload.op
      const jobLabel = "context-prepare"
      const jobId = typeof payload.params?.jobId === "string" ? payload.params.jobId : ""
      if (!jobId) return { ok: false, error: `op=${opName} 需要 params.jobId` }
      const entry = inspectJobs.get(jobId)
      if (!entry) {
        return { ok: false, error: `未知 ${jobLabel} 任务：${jobId}（任务不存在、已被清理或前端已重载）` }
      }
      if (entry.kind !== "prepare") {
        return { ok: false, error: `任务类型不匹配：${jobId} 不是 ${jobLabel} 任务` }
      }
      const activeProjectPath = deps.readProjectPath() ?? ""
      if (entry.projectPath !== undefined && !areProjectPathsEqual(activeProjectPath, entry.projectPath)) {
        return { ok: false, error: `任务所属项目已切换，拒绝跨项目读取 ${jobLabel} 任务：${jobId}` }
      }
      if (entry.status === "running") return { ok: true, value: { status: "running", jobId } }
      if (entry.status === "done") return { ok: true, value: { status: "done", jobId, value: entry.value } }
      return { ok: true, value: { status: "failed", jobId, error: entry.error } }
    }

    case "context-prepare-start": {
      const projectPath = requireProjectPath(deps)
      const params = payload.params ?? {}
      const { normalizePrepareWriteContextParams, runPrepareWriteContext } = await import("./context-inspection-prepare")
      normalizePrepareWriteContextParams(params)
      if ([...inspectJobs.values()].filter((job) => job.status === "running").length >= MAX_INSPECT_JOBS) {
        return { ok: false, error: "在途 context.prepare_write 任务已达上限，请稍后重试" }
      }
      const jobId = nextInspectJobId("prepare")
      const startedAt = Date.now()
      const epoch = getInspectJobsEpoch()
      inspectJobs.set(jobId, { kind: "prepare", status: "running", startedAt, projectPath })
      pruneInspectJobsIfNeeded()
      const prepareFn =
        deps.prepareWriteContext
        ?? ((pp: string, p: Record<string, unknown>) =>
          runPrepareWriteContext(pp, p, {
            readProjectPath: deps.readProjectPath,
            listChapters: deps.listChapters,
            listDrafts: deps.listDrafts ?? fallbackListDrafts,
            ...(deps.readDraft ? { readDraft: deps.readDraft } : {}),
          }))
      void (async () => prepareFn(projectPath, params))()
        .then((value) => {
          if (getInspectJobsEpoch() !== epoch) return
          inspectJobs.set(jobId, {
            kind: "prepare",
            status: "done",
            startedAt,
            finishedAt: Date.now(),
            value,
            projectPath,
          })
        })
        .catch((err: unknown) => {
          const message = toErrorMessage(err)
          logger.warn("mcp:state-bridge", `context-prepare job ${jobId} failed`, { error: message })
          if (getInspectJobsEpoch() !== epoch) return
          inspectJobs.set(jobId, {
            kind: "prepare",
            status: "failed",
            startedAt,
            finishedAt: Date.now(),
            error: message,
            projectPath,
          })
        })
      return { ok: true, value: { status: "running", jobId } }
    }

    default:
      return { ok: false, error: `不支持的 op: ${String(payload.op)}` }
  }
}

async function handleAtomicReadOp(
  payload: StateRequestPayload,
  deps: StateBridgeDeps,
  fallbackListDrafts: DraftLister,
): Promise<StateResponse> {
  const projectPath = requireProjectPath(deps)
  const params = payload.params ?? {}
  switch (payload.op) {
    case "rules-get": {
      const { collectRulesSnapshotReadOnly, parseRulesSections } = await import("./state-bridge-rules")
      const sections = parseRulesSections(params.sections)
      if (params.compact !== undefined && typeof params.compact !== "boolean") {
        return { ok: false, error: "rules-get 的 params.compact 必须是 boolean" }
      }
      const compact = params.compact === true
      const value = deps.readRulesSnapshot
        ? (compact
            ? await deps.readRulesSnapshot(projectPath, sections, { compact: true })
            : await deps.readRulesSnapshot(projectPath, sections))
        : await collectRulesSnapshotReadOnly(projectPath, sections, deps.readFileText, { compact })
      return { ok: true, value }
    }
    case "formal-path": {
      const kind = payload.params?.kind
      if (kind !== "chapter" && kind !== "memory") {
        return { ok: false, error: "op=formal-path 需要 params.kind = chapter | memory" }
      }
      return { ok: true, value: deps.resolveFormalPath(projectPath, payload.params ?? {}) }
    }
    case "foreshadowing-list":
      return { ok: true, value: await (deps.foreshadowingList ?? (async (pp, p) => (await import("./atomic-read-tools")).runForeshadowingList(pp, p)))(projectPath, params) }
    case "character-read":
      return { ok: true, value: await (deps.characterRead ?? (async (pp, p) => (await import("./atomic-read-tools")).runCharacterRead(pp, p, { readFileText: deps.readFileText })))(projectPath, params) }
    case "outline-read":
      return { ok: true, value: await (deps.outlineRead ?? (async (pp, p) => (await import("./atomic-read-tools")).runOutlineRead(pp, p, { readFileText: deps.readFileText })))(projectPath, params) }
    case "style-exemplars":
      return { ok: true, value: await (deps.styleExemplars ?? (async (pp, p) => (await import("./atomic-read-tools")).runStyleExemplars(pp, p)))(projectPath, params) }
    case "chapter-search":
      return {
        ok: true,
        value: await (
          deps.chapterSearch
          ?? (async (pp, p) => (await import("./atomic-read-tools")).runChapterSearch(pp, p, {
            listChapters: deps.listChapters,
            listDrafts: deps.listDrafts ?? fallbackListDrafts,
            readFileText: deps.readFileText,
          }))
        )(projectPath, params),
      }
    case "draft-diff":
      return {
        ok: true,
        value: await (
          deps.draftDiff
          ?? (async (pp, p) => (await import("./phase3-read-tools")).runDraftDiff(pp, p, {
            listDrafts: deps.listDrafts ?? fallbackListDrafts,
            ...(deps.readDraft ? { readDraft: deps.readDraft } : {}),
            listChapters: deps.listChapters,
            readFileText: deps.readFileText,
          }))
        )(projectPath, params),
      }
    case "audit-longform-health":
      return {
        ok: true,
        value: await (
          deps.auditLongformHealth
          ?? (async (pp, p) => (await import("./phase3-read-tools")).runAuditLongformHealth(pp, p, {
            loadStatus: async (path) => (await deps.loadStatus(path)) as NovelSessionStatus | null,
            listDrafts: deps.listDrafts ?? fallbackListDrafts,
            listChapters: deps.listChapters,
          }))
        )(projectPath, params),
      }
    case "skills-list":
      return {
        ok: true,
        value: await (
          deps.skillsList
          ?? (async (pp, p) => (await import("./skills-read-tools")).runSkillsList(pp, p, { readFileText: deps.readFileText }))
        )(projectPath, params),
      }
    case "skills-get":
      return {
        ok: true,
        value: await (
          deps.skillsGet
          ?? (async (pp, p) => (await import("./skills-read-tools")).runSkillsGet(pp, p, { readFileText: deps.readFileText }))
        )(projectPath, params),
      }
    case "deduction-list":
      return {
        ok: true,
        value: await (
          deps.deductionList
          ?? (async (pp, p) => (await import("./deduction-read-tools")).listSimulations(pp, p, {
            readFileText: deps.readFileText,
            listDirectory: deps.listDirectory,
          }))
        )(projectPath, params),
      }
    case "deduction-read":
      return {
        ok: true,
        value: await (
          deps.deductionRead
          ?? (async (pp, p) => (await import("./deduction-read-tools")).readSimulation(pp, p, {
            readFileText: deps.readFileText,
            listDirectory: deps.listDirectory,
          }))
        )(projectPath, params),
      }
    default:
      return { ok: false, error: `不支持的 op: ${String(payload.op)}` }
  }
}

async function handleWorkflowAndDraftOp(
  payload: StateRequestPayload,
  deps: StateBridgeDeps,
  fallbackListDrafts: DraftLister,
): Promise<StateResponse> {
  const projectPath = requireProjectPath(deps)
  const params = payload.params ?? {}
  switch (payload.op) {
    case "workflow-next": {
      const runner =
        deps.workflowNext
        ?? (async (pp: string, p: Record<string, unknown>) =>
          (await import("./workflow-draft-tools")).runWorkflowNext(pp, p, {
            loadStatus: async (path) => (await deps.loadStatus(path)) as NovelSessionStatus | null,
            listChapters: deps.listChapters,
            listDrafts: deps.listDrafts ?? fallbackListDrafts,
            ...(deps.directorCheckDeps?.hasPersistedDirectorState
              ? { hasPersistedDirectorState: deps.directorCheckDeps.hasPersistedDirectorState }
              : {}),
            ...(deps.directorCheckDeps?.loadDirectorPersisted
              ? { loadDirectorPersisted: deps.directorCheckDeps.loadDirectorPersisted }
              : {}),
            ...(deps.directorCheckDeps?.loadWorldBlueprint
              ? { loadWorldBlueprint: deps.directorCheckDeps.loadWorldBlueprint }
              : {}),
            ...(deps.directorCheckDeps?.collectProjectSnapshot
              ? { collectProjectSnapshot: deps.directorCheckDeps.collectProjectSnapshot }
              : {}),
          }))
      return { ok: true, value: await runner(projectPath, params) }
    }
    case "draft-patch": {
      const runner =
        deps.draftPatch
        ?? (async (pp: string, p: Record<string, unknown>) =>
          (await import("./workflow-draft-tools")).runDraftPatch(pp, p, {
            listDrafts: deps.listDrafts ?? fallbackListDrafts,
            ...(deps.readDraft ? { readDraft: deps.readDraft } : {}),
          }))
      const value = await runner(projectPath, params)
      deps.onDraftWritten?.()
      return { ok: true, value }
    }
    case "draft-record-review": {
      const callerProfile =
        typeof params._trustedCallerProfile === "string" ? params._trustedCallerProfile : undefined
      const cleanParams: Record<string, unknown> = { ...params }
      delete cleanParams._trustedCallerProfile
      const runner =
        deps.draftRecordReview
        ?? (async (pp: string, p: Record<string, unknown>) =>
          (await import("./workflow-draft-tools")).runDraftRecordReview(pp, p, {
            listDrafts: deps.listDrafts ?? fallbackListDrafts,
            ...(deps.readDraft ? { readDraft: deps.readDraft } : {}),
            ...(callerProfile !== undefined ? { callerProfile } : {}),
            recordAdoptionGate: recordDraftAdoptionGate,
          }))
      const value = await runner(projectPath, cleanParams)
      deps.onDraftWritten?.()
      return { ok: true, value }
    }
    default:
      return { ok: false, error: `不支持的 op: ${String(payload.op)}` }
  }
}

async function runProjectWriteOp(
  deps: StateBridgeDeps,
  params: Record<string, unknown>,
  runner: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>,
): Promise<StateResponse> {
  const projectPath = requireProjectPath(deps)
  const value = await runner(projectPath, params)
  deps.onDraftWritten?.()
  return { ok: true, value }
}

async function handlePlanningWriteOp(
  payload: StateRequestPayload,
  deps: StateBridgeDeps,
): Promise<StateResponse> {
  const params = payload.params ?? {}
  switch (payload.op) {
    case "director-upsert-world":
      return runProjectWriteOp(deps, params, deps.directorUpsertWorld ?? (async (pp, p) => (await import("./planning-write-tools")).runDirectorUpsertWorld(pp, p)))
    case "director-commit-phase":
      return runProjectWriteOp(
        deps,
        params,
        deps.directorCommitPhase ?? (async (pp, p) => {
          const dc = deps.directorCheckDeps
          return (await import("./planning-write-tools")).runDirectorCommitPhase(pp, p, {
            ...(dc?.loadDirectorPersisted ? { loadDirectorPersisted: dc.loadDirectorPersisted } : {}),
            ...(dc?.loadWorldBlueprint ? { loadWorldBlueprint: dc.loadWorldBlueprint } : {}),
            ...(dc?.collectProjectSnapshot ? { collectProjectSnapshot: dc.collectProjectSnapshot } : {}),
          })
        }),
      )
    case "rules-upsert-book-rules":
      return runProjectWriteOp(deps, params, deps.rulesUpsertBookRules ?? (async (pp, p) => (await import("./planning-write-tools")).runRulesUpsertBookRules(pp, p)))
    case "compass-update":
      return runProjectWriteOp(deps, params, deps.compassUpdate ?? (async (pp, p) => (await import("./planning-write-tools")).runCompassUpdate(pp, p)))
    case "foreshadowing-upsert":
      return runProjectWriteOp(deps, params, deps.foreshadowingUpsert ?? (async (pp, p) => (await import("./planning-write-tools")).runForeshadowingUpsert(pp, p)))
    case "subplot-upsert":
      return runProjectWriteOp(deps, params, deps.subplotUpsert ?? (async (pp, p) => (await import("./planning-write-tools")).runSubplotUpsert(pp, p)))
    case "workflow-settle-arc":
      return runProjectWriteOp(deps, params, deps.workflowSettleArc ?? (async (pp, p) => (await import("./workflow-draft-tools")).runWorkflowSettleArc(pp, p)))
    default:
      return { ok: false, error: `不支持的 op: ${String(payload.op)}` }
  }
}

const STEWARD_WRITE_OPS: ReadonlySet<StateOp> = new Set([
  "steward-planning-write",
  "steward-world-write",
  "steward-character-write",
  "steward-review-write",
  "steward-creative-write",
  "steward-ops-write",
])

async function handleStewardOp(
  payload: StateRequestPayload,
  deps: StateBridgeDeps,
): Promise<StateResponse> {
  const projectPath = requireProjectPath(deps)
  const params = payload.params ?? {}
  const value = deps.runStewardOp
    ? await deps.runStewardOp(payload.op, projectPath, params)
    : await (await import("./steward-bridge")).runStewardBridgeRequest(
        payload.op as import("./steward-bridge").StewardStateOp,
        projectPath,
        params,
      )
  if (STEWARD_WRITE_OPS.has(payload.op)) {
    deps.onDraftWritten?.()
  }
  return { ok: true, value }
}

async function handleReferencePackOp(
  payload: StateRequestPayload,
  deps: StateBridgeDeps,
): Promise<StateResponse> {
  const projectPath = requireProjectPath(deps)
  const params = payload.params ?? {}
  const { createMainControlReferenceTools } = await import("@/lib/novel/control-plane")
  const toolName =
    payload.op === "reference-pack-inspect" ? "inspect_reference_pack" : "search_reference_pack"
  const tool = createMainControlReferenceTools(projectPath).find((t) => t.name === toolName)
  if (!tool) {
    return { ok: false, error: `内部参考包工具 ${toolName} 未就绪` }
  }
  const raw = await tool.execute(params)
  if (raw.startsWith("错误：")) {
    return { ok: false, error: raw }
  }
  try {
    return { ok: true, value: JSON.parse(raw) }
  } catch (err) {
    logger.warn("mcp:state-bridge", "reference pack output is non-JSON; returning raw text", {
      error: toErrorMessage(err),
    })
    return { ok: true, value: { text: raw } }
  }
}

async function handleOpsJobStatusOp(
  payload: StateRequestPayload,
  deps: StateBridgeDeps,
): Promise<StateResponse> {
  const projectPath = requireProjectPath(deps)
  const params = payload.params ?? {}
  if (params.jobId !== undefined && (typeof params.jobId !== "string" || params.jobId.trim() === "")) {
    return { ok: false, error: "ops.job_status: jobId 必须是非空字符串" }
  }
  if (params.resume !== undefined && typeof params.resume !== "boolean") {
    return { ok: false, error: "ops.job_status: resume 必须是布尔值" }
  }
  const jobId = typeof params.jobId === "string" ? params.jobId.trim() : undefined
  const resume = params.resume === true
  const { getDraftAcceptJobStatus } = await import("./draft-accept-jobs")
  try {
    const value = await getDraftAcceptJobStatus(projectPath, jobId, resume, {
      readFile: deps.readFileText,
    })
    return { ok: true, value }
  } catch (err) {
    const msg = toErrorMessage(err)
    logger.warn("mcp:state-bridge", "ops.job_status failed", {
      jobId,
      resume,
      error: msg,
    })
    return { ok: false, error: msg }
  }
}

type StateOpDispatcher = (
  payload: StateRequestPayload,
  deps: StateBridgeDeps,
  fallbackListDrafts: DraftLister,
) => Promise<StateResponse>

const STATE_OP_DISPATCH_TABLE: Record<string, StateOpDispatcher> = {
  schema: (p, d) => handleSettingsOp(p, d),
  list: (p, d) => handleSettingsOp(p, d),
  set: (p, d) => handleSettingsOp(p, d),
  get: (p, d) => handleSettingsOp(p, d),
  project: (p, d) => handleProjectAndChapterOp(p, d),
  "project-activate": (p, d) => handleProjectAndChapterOp(p, d),
  "project-state": (p, d) => handleProjectAndChapterOp(p, d),
  "chapter-list": (p, d) => handleProjectAndChapterOp(p, d),
  "chapter-read": (p, d) => handleProjectAndChapterOp(p, d),
  "pipeline-start": (p, d) => handlePipelineAndDirectorOp(p, d),
  "pipeline-start-batch": (p, d) => handlePipelineAndDirectorOp(p, d),
  "director-advance": (p, d) => handlePipelineAndDirectorOp(p, d),
  "outline-generate": (p, d) => handlePipelineAndDirectorOp(p, d),
  "character-upsert": (p, d) => handlePipelineAndDirectorOp(p, d),
  "pipeline-status": (p, d) => handlePipelineAndDirectorOp(p, d),
  "director-check": (p, d) => handlePipelineAndDirectorOp(p, d),
  "outline-write": (p, d) => handlePipelineAndDirectorOp(p, d),
  "draft-write": (p, d, f) => handleDraftOp(p, d, f),
  "draft-list": (p, d, f) => handleDraftOp(p, d, f),
  "draft-read": (p, d, f) => handleDraftOp(p, d, f),
  "gate-check-mechanical": (p, d, f) => handleMechanicalGateOp(p, d, f),
  "context-prepare-start": (p, d, f) => handleInspectionOp(p, d, f),
  "context-prepare-poll": (p, d, f) => handleInspectionOp(p, d, f),
  "workflow-next": (p, d, f) => handleWorkflowAndDraftOp(p, d, f),
  "draft-patch": (p, d, f) => handleWorkflowAndDraftOp(p, d, f),
  "draft-record-review": (p, d, f) => handleWorkflowAndDraftOp(p, d, f),
  "rules-get": (p, d, f) => handleAtomicReadOp(p, d, f),
  "formal-path": (p, d, f) => handleAtomicReadOp(p, d, f),
  "foreshadowing-list": (p, d, f) => handleAtomicReadOp(p, d, f),
  "character-read": (p, d, f) => handleAtomicReadOp(p, d, f),
  "outline-read": (p, d, f) => handleAtomicReadOp(p, d, f),
  "style-exemplars": (p, d, f) => handleAtomicReadOp(p, d, f),
  "chapter-search": (p, d, f) => handleAtomicReadOp(p, d, f),
  "draft-diff": (p, d, f) => handleAtomicReadOp(p, d, f),
  "audit-longform-health": (p, d, f) => handleAtomicReadOp(p, d, f),
  "skills-list": (p, d, f) => handleAtomicReadOp(p, d, f),
  "skills-get": (p, d, f) => handleAtomicReadOp(p, d, f),
  "deduction-list": (p, d, f) => handleAtomicReadOp(p, d, f),
  "deduction-read": (p, d, f) => handleAtomicReadOp(p, d, f),
  "director-upsert-world": (p, d) => handlePlanningWriteOp(p, d),
  "director-commit-phase": (p, d) => handlePlanningWriteOp(p, d),
  "rules-upsert-book-rules": (p, d) => handlePlanningWriteOp(p, d),
  "compass-update": (p, d) => handlePlanningWriteOp(p, d),
  "foreshadowing-upsert": (p, d) => handlePlanningWriteOp(p, d),
  "subplot-upsert": (p, d) => handlePlanningWriteOp(p, d),
  "workflow-settle-arc": (p, d) => handlePlanningWriteOp(p, d),
  "steward-planning-read": (p, d) => handleStewardOp(p, d),
  "steward-planning-write": (p, d) => handleStewardOp(p, d),
  "steward-world-read": (p, d) => handleStewardOp(p, d),
  "steward-world-write": (p, d) => handleStewardOp(p, d),
  "steward-character-read": (p, d) => handleStewardOp(p, d),
  "steward-character-write": (p, d) => handleStewardOp(p, d),
  "steward-review-read": (p, d) => handleStewardOp(p, d),
  "steward-review-write": (p, d) => handleStewardOp(p, d),
  "steward-creative-read": (p, d) => handleStewardOp(p, d),
  "steward-creative-write": (p, d) => handleStewardOp(p, d),
  "steward-ops-read": (p, d) => handleStewardOp(p, d),
  "steward-ops-write": (p, d) => handleStewardOp(p, d),
  "steward-ui-navigate": (p, d) => handleStewardOp(p, d),
  "reference-pack-inspect": (p, d) => handleReferencePackOp(p, d),
  "reference-pack-search": (p, d) => handleReferencePackOp(p, d),
  "workflow-prepare-chapter-bundle": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "review-audit-bundle": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "review-l9-diagnose": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "draft-rollback-if-regressed": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "snapshot-stage-candidate": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "snapshot-prune-orphans": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "snapshot-backfill-legacy-facts": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "draft-accept": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "draft-archive": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "snapshot-commit": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "entity-upsert": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "entity-merge-aliases": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "projection-rebuild-community-summary": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "projection-retry-failed": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "proposals-list": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "proposals-resolve": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "audit-list-chase-debts": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "audit-resolve-chase-debt": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "bulk-seed-planning-graph": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "chapter-batch-import-verified": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "knowledge-search": (p, d) => handleKnowledgeWebOp(p, d),
  "knowledge-list": (p, d) => handleKnowledgeWebOp(p, d),
  "knowledge-read": (p, d) => handleKnowledgeWebOp(p, d),
  "web-search": (p, d) => handleKnowledgeWebOp(p, d),
  "web-read-page": (p, d) => handleKnowledgeWebOp(p, d),
  rules_upsert_invariants: (p, d, f) => handleMetaAndL9Op(p, d, f),
  gate_check_secrecy_locks: (p, d, f) => handleMetaAndL9Op(p, d, f),
  review_macro_fatigue_scan: (p, d, f) => handleMetaAndL9Op(p, d, f),
  planning_upsert_pacing_blueprint: (p, d, f) => handleMetaAndL9Op(p, d, f),
  audit_pacing_cadence: (p, d, f) => handleMetaAndL9Op(p, d, f),
  chapter_commit_bundle: (p, d, f) => handleMetaAndL9Op(p, d, f),
  batch_prepare_volume_pack: (p, d, f) => handleMetaAndL9Op(p, d, f),
  review_compare_revisions: (p, d, f) => handleMetaAndL9Op(p, d, f),
  foreshadowing_upcoming_calendar: (p, d, f) => handleMetaAndL9Op(p, d, f),
  review_audit_character_voices: (p, d, f) => handleMetaAndL9Op(p, d, f),
  planning_suggest_callbacks: (p, d, f) => handleMetaAndL9Op(p, d, f),
  "audit.outline_drift": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "planning.reanchor_outline": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "world.upsert_topology": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "gate.check_spatiotemporal": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "canon.detect_contradictions": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "canon.auto_supersede_preview": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "canon.auto_supersede_plan": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "ops.acquire_lease": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "ops.renew_lease": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "ops.release_lease": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "ops.list_leases": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "ops.pipeline_telemetry": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "ops.job_status": (p, d) => handleOpsJobStatusOp(p, d),
  "audit.setup_payoff_sufficiency": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "planning.link_causal_chain": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "audit.commercial_conversion": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "review.scene_info_delta": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "editorial.list_annotations": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "editorial.compile_patch_plan": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "editorial.batch_unit_status": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "editorial.batch_unit_action": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "gate.check_compliance_and_originality": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "audit-ledger-hygiene": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "snapshot-validate": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "snapshot-repair-ledger-hygiene": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "workflow.remaster_campaign": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "audit.remaster_queue": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "snapshot.rename_titles_preview": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "snapshot.rename_titles_apply": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "audit.review_ledger_heatmap": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "rules.get_canonical_terms": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "rules.upsert_canonical_terms": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "gate.check_social_address": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "gate.check_zh_proofread": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "review.cast_balance": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "canon.world_replay_diff": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "ops.production_cockpit": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "ops.refactor_plan": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "audit.platform_attribution": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "planning.import_platform_metrics": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "audit.scale_inflation": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "review.retcon_plan": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "review.retcon_plan_create": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "audit.resolve_retcon_ticket": (p, d, f) => handleMetaAndL9Op(p, d, f),
  "rules.manage_global_assets": (p, d, f) => handleMetaAndL9Op(p, d, f),
}

export async function dispatchStateRequest(
  payload: StateRequestPayload,
  deps: StateBridgeDeps,
  fallbackListDrafts: DraftLister,
): Promise<StateResponse> {
  const dispatcher = STATE_OP_DISPATCH_TABLE[payload.op]
  if (!dispatcher) {
    return { ok: false, error: `不支持的 op: ${String(payload.op)}` }
  }
  const run = async (): Promise<StateResponse> => {
    await enforceBridgeWriteLeaseIfNeeded(payload, deps)
    return dispatcher(payload, deps, fallbackListDrafts)
  }
  const telemetryStage = resolveBridgeTelemetryStage(payload.op)
  if (!telemetryStage || !deps.recordPipelineTelemetry) {
    return run()
  }
  return dispatchWithBridgeTelemetry(payload, deps, fallbackListDrafts, telemetryStage, run)
}
