/**
 * MCP 长任务登记表（方案 `d23eb1df` P2）。
 *
 * ## 为什么必须有它
 *
 * 深章管线跑一章要几分钟。MCP 是请求-响应协议，状态桥默认 15s 超时——同步等
 * 必然超时，超时后前端还在跑、调用方以为失败，是最糟的一种不一致。所以
 * `pipeline.run_chapter` **只负责起任务并立刻返回 taskId**，结果靠
 * `pipeline.status` 轮询。
 *
 * ## 为什么放在前端
 *
 * 深章管线的唯一实现在 `src/lib/novel/chapter/deep-chapter-generation.ts`（TypeScript）。
 * 在 Rust 侧重写一份就是第二套真源——两套管线迟早给出不同结果，而"哪个才是本章
 * 的门控结论"将无从判断。这里只做登记与转发，一行生成逻辑都不复制。
 *
 * ## 硬边界
 *
 * 任务可以把成品正文落到 `.qm-drafts` 草稿（经 `writeDraft`），并由快照的
 * `artifactPath` 指向该草稿文件；正式正文与正式记忆仍只能由用户 accept 写入
 * （Draft-first）。快照本身仍不含正文——正文只能经草稿读取/章节读取工具取。
 */

import type { DeepChapterDecisionGates } from "@/lib/novel/chapter"
import type { DraftGateStatus } from "@/lib/novel/control-plane"
import { writeChapterDraft } from "./draft-actions"
import { getWikiStorePort, type NovelWikiStatePort } from "@/lib/novel/host-port"
import { logger, toErrorMessage } from "@/lib/utils"

// 缓存懒加载子模块 Promise，避免同 tick 并发启动多任务时重复触发动态 import 解析（并兼容 Vitest 模块缓存）
let pipelineModulePromise: Promise<typeof import("@/lib/novel/pipeline")> | null = null
let chapterModulePromise: Promise<typeof import("@/lib/novel/chapter")> | null = null
let directorModulePromise: Promise<typeof import("@/lib/novel/director")> | null = null
let projectRefreshModulePromise: Promise<typeof import("@/lib/project-refresh")> | null = null

function loadPipelineModule() {
  if (!pipelineModulePromise) {
    pipelineModulePromise = import("@/lib/novel/pipeline").catch((err) => {
      pipelineModulePromise = null
      throw err
    })
  }
  return pipelineModulePromise
}

function loadChapterModule() {
  if (!chapterModulePromise) {
    chapterModulePromise = import("@/lib/novel/chapter").catch((err) => {
      chapterModulePromise = null
      throw err
    })
  }
  return chapterModulePromise
}

function loadDirectorModule() {
  if (!directorModulePromise) {
    directorModulePromise = import("@/lib/novel/director").catch((err) => {
      directorModulePromise = null
      throw err
    })
  }
  return directorModulePromise
}

function loadProjectRefreshModule() {
  if (!projectRefreshModulePromise) {
    projectRefreshModulePromise = import("@/lib/project-refresh").catch((err) => {
      projectRefreshModulePromise = null
      throw err
    })
  }
  return projectRefreshModulePromise
}

export type PipelineTaskStatus = "running" | "done" | "failed"

/**
 * 任务种类。
 *
 * 三种任务共用一张登记表与同一个 `pipeline.status` 轮询入口：对调用方来说
 * 「等一个长任务」只有一种形状，不该因为它跑的是章节、导演阶段还是大纲而换 API。
 */
export type PipelineTaskKind = "chapter" | "director" | "outline"

/**
 * 对外快照。**不含正文**——正文经草稿/章节读取工具取，避免两套内容出口。
 * 成品正文先落 `.qm-drafts` 草稿（`artifactPath` 指向该草稿文件），正式层仍只由
 * 用户 accept 写入。
 */
export interface PipelineTaskSnapshot {
  taskId: string
  /** 任务种类（additive：老调用方不看这个字段也能工作）。 */
  kind?: PipelineTaskKind
  /** 任务创建时绑定的项目路径（用于 `pipeline-status` 跨项目隔离校验）。 */
  projectPath?: string
  status: PipelineTaskStatus
  /** 当前阶段。来自管线自己的 checkpoint stage，不另造阶段名。 */
  stage: string
  startedAt: number
  finishedAt?: number
  /** 失败原因（已转成可读文本）。 */
  error?: string
  /** 管线给出的门控结论；未完成时缺省。 */
  gates?: DeepChapterDecisionGates
  manualReviewRequired?: boolean
  /** 是否被传输超时截断（必须走续写路径，不能当完成品）。 */
  partial?: boolean
  adoptionGate?: DraftGateStatus
  partialReason?: string | null
  lastStage?: string
  durationMs?: number
  /** 正文字符数，仅用于让调用方判断产出规模。 */
  contentChars?: number
  /** 任务自述的产出位置（大纲路径、导演阶段号等）。不含正文。 */
  artifactPath?: string
  /** 本次推进到的导演阶段（`director.advance` 用）。 */
  phase?: string
  /** 该阶段是否真的推进了（门未过时为 false）。 */
  advanced?: boolean
  /** 本次任务实际推进了几个阶段。 */
  advancedCount?: number
}

interface PipelineTaskRecord {
  /** 任务所属项目路径（用于 `pipeline-status` 跨项目隔离校验）。 */
  projectPath?: string
  snapshot: PipelineTaskSnapshot
}

/**
 * 统一的「起长任务」登记入口。
 *
 * 三类任务共用它，装任务记录 → 跑 runner → 回写终态/失败。参数校验留给各自的
 * starter（校验失败不该留下一个注定失败的任务）。
 */
function registerTask(
  kind: PipelineTaskKind,
  stage: string,
  runner: (record: PipelineTaskRecord) => Promise<Partial<PipelineTaskSnapshot>>,
  projectPath?: string,
): { taskId: string; stage: string } {
  const taskId = nextTaskId()
  const startedAt = Date.now()
  const resolvedProjectPath =
    (typeof projectPath === "string" && projectPath.trim())
    || (getWikiStorePort().getState().project?.path ?? "").trim()
    || undefined
  const record: PipelineTaskRecord = {
    ...(resolvedProjectPath ? { projectPath: resolvedProjectPath } : {}),
    snapshot: {
      taskId,
      kind,
      ...(resolvedProjectPath ? { projectPath: resolvedProjectPath } : {}),
      status: "running",
      stage,
      startedAt,
    },
  }
  tasks.set(taskId, record)
  pruneIfNeeded()

  // 故意不 await：这是"起任务"而不是"跑任务"。任何同步等待都会撞上状态桥超时。
  void (async () => runner(record))()
    .then((patch) => {
      record.snapshot = {
        ...record.snapshot,
        ...patch,
        status: "done",
        lastStage: record.snapshot.stage,
        stage: "done",
        finishedAt: Date.now(),
      }
    })
    .catch((err: unknown) => {
      logger.warn("mcp:pipeline-tasks", `pipeline task ${taskId} (${kind}) failed at ${record.snapshot.stage}`, {
        error: toErrorMessage(err),
      })
      record.snapshot = {
        ...record.snapshot,
        status: "failed",
        lastStage: record.snapshot.stage,
        stage: "failed",
        finishedAt: Date.now(),
        error: err instanceof PipelineTaskError
          ? err.message
          : toErrorMessage(err) === "已停止生成"
            ? "已停止生成"
            : `任务在 ${record.snapshot.stage} 阶段失败，请在应用内查看详情。`,
      }
    })

  return { taskId, stage }
}

/**
 * 任务上限。超了丢最旧的**已完成**任务（运行中的永不丢——丢了就没法轮询）。
 * 定上限是为了让一个健忘的调用方不能把内存撑爆。
 */
const MAX_TASKS = 32

function hasRunningTaskCapacity(count = 1): boolean {
  return [...tasks.values()].filter(task => task.snapshot.status === "running").length + count <= MAX_TASKS
}
const TASK_CAPACITY_ERROR = "在途管线任务已达上限，请等已有任务完成"

/** 任务自产的安全错误文案；上游错误可能带正文/供应商细节，统一替换成安全描述。 */
class PipelineTaskError extends Error {}

const tasks = new Map<string, PipelineTaskRecord>()

let seq = 0

function nextTaskId(): string {
  seq += 1
  return `ptask_${Date.now().toString(36)}_${seq.toString(36)}`
}

function pruneIfNeeded(): void {
  if (tasks.size <= MAX_TASKS) return
  for (const [id, rec] of tasks) {
    if (tasks.size <= MAX_TASKS) break
    if (rec.snapshot.status !== "running") tasks.delete(id)
  }
}

export interface StartPipelineTaskParams {
  userRequest?: unknown
  chapterNumber?: unknown
  workflowMode?: unknown
}

interface NormalizedChapterParams {
  userRequest: string
  chapterNumber?: number
  workflowMode?: "fast" | "standard" | "strict"
}

/**
 * 参数校验（不碰任何状态）。
 *
 * 抽出来是为了批量路径能「先全量校验、再统一起任务」：半个批次启动、半个批次
 * 报错是最难收拾的状态。
 */
function normalizeChapterParams(
  params: StartPipelineTaskParams,
): { ok: true; value: NormalizedChapterParams } | { ok: false; error: string } {
  const userRequest = typeof params.userRequest === "string" ? params.userRequest.trim() : ""
  if (!userRequest) {
    return { ok: false, error: "pipeline.run_chapter 需要非空字符串参数 userRequest" }
  }

  let chapterNumber: number | undefined
  if (params.chapterNumber !== undefined && params.chapterNumber !== null) {
    const raw = params.chapterNumber
    const n = typeof raw === "number" || typeof raw === "string" ? Number(raw) : NaN
    if (!Number.isSafeInteger(n) || n <= 0) {
      return { ok: false, error: `chapterNumber 必须是安全正整数，收到 ${JSON.stringify(raw)}` }
    }
    chapterNumber = n
  }

  let workflowMode: "fast" | "standard" | "strict" | undefined
  if (params.workflowMode !== undefined && params.workflowMode !== null) {
    const mode = params.workflowMode
    if (mode !== "fast" && mode !== "standard" && mode !== "strict") {
      return { ok: false, error: `workflowMode 只接受 fast / standard / strict，收到 ${JSON.stringify(mode)}` }
    }
    // 历史事实：深章管线（`DeepChapterGenerationInput`）没有「档位」参数，档位映射到它
    // 已经在读的两个加厚阶段（DEBT-20261108-01 已接线）：fast 关掉共识与门控后打磨，
    // strict 打开；任何档位都不跳一致性门控。详见 `applyWorkflowModeDepth`。
    workflowMode = mode
  }

  return { ok: true, value: { userRequest, chapterNumber, workflowMode } }
}

/** 生成所需的两份配置（与 chat-panel / campaign-runner 同一来源）。 */
function requireGenerationContext():
  | { ok: true; projectPath: string; llmConfig: NonNullable<NovelWikiStatePort["llmConfig"]>; novelConfig: NovelWikiStatePort["novelConfig"] }
  | { ok: false; error: string } {
  const state = getWikiStorePort().getState()
  const projectPath = state.project?.path
  if (!projectPath) {
    return { ok: false, error: "没有打开的项目，无法生成章节" }
  }
  const llmConfig = state.llmConfig
  if (!llmConfig?.apiKey) {
    // 不打印 apiKey，也不判断它的内容——只判断"有没有"。
    return { ok: false, error: "尚未配置模型（缺少 apiKey），无法生成章节。请在应用设置里配置后再试。" }
  }
  return { ok: true, projectPath, llmConfig, novelConfig: state.novelConfig }
}

/**
 * 起一个深章生成任务，立刻返回 taskId。
 *
 * 参数校验在**起任务之前**完成：非法参数不应该留下一个注定失败的任务，
 * 那会让调用方以为"任务起来了，只是失败了"。
 */
export function startPipelineTask(
  params: StartPipelineTaskParams,
): { ok: true; taskId: string; stage: string } | { ok: false; error: string } {
  const normalized = normalizeChapterParams(params)
  if (!normalized.ok) return normalized
  const { userRequest, chapterNumber, workflowMode } = normalized.value
  const context = requireGenerationContext()
  if (!context.ok) return context
  const { projectPath, llmConfig, novelConfig } = context

  if (!hasRunningTaskCapacity()) return { ok: false, error: TASK_CAPACITY_ERROR }
  const { taskId, stage } = registerTask("chapter", "queued", async (record) => {
    const [
      { loadWorkflowConfig, resolveEffectiveWorkflowNovelConfig },
      { decideDraftAdoptionGate, runDeepChapterGeneration },
    ] = await Promise.all([
      loadPipelineModule(),
      loadChapterModule(),
    ])
    const workflowConfig = await loadWorkflowConfig(projectPath).catch((err) => {
      logger.warn("mcp:pipeline-tasks", "loadWorkflowConfig fallback to null", {
        error: toErrorMessage(err),
      })
      return null
    })
    // DEBT-20261108-01 + W4-03：先应用项目级 .novel/workflow-config.json 覆写，
    // 再尊重显式 workflowMode（两者均缺省/standard 时原引用直通，P0 Consistency 不可关闭）。
    const depthConfig = resolveEffectiveWorkflowNovelConfig(novelConfig, workflowConfig, workflowMode)
    const result = await runDeepChapterGeneration(
      {
        projectPath,
        userRequest,
        chapterNumber,
        llmConfig,
        novelConfig: depthConfig,
        reviewCircuitBreaker: {},
      },
      {
        onCheckpoint: (checkpoint) => {
          record.snapshot.stage = String(checkpoint?.stage ?? record.snapshot.stage)
        },
      },
    )
    const base = {
      gates: result.decisionGates,
      manualReviewRequired: result.manualReviewRequired,
      partial: result.partial,
      partialReason: result.partial === true ? "incomplete_output" : null,
      contentChars: result.finalContent.length,
    }
    // 先落老字段：草稿写失败时它们仍留在 failed 快照里（调用方据此判断产出规模与门控）。
    record.snapshot = { ...record.snapshot, ...base }
    // 落盘闸门只有「有没有可采纳正文」一条：partial 部分稿同样算有正文，同样落一次草稿；
    // partial 的真实性由快照 partial + gates + manualReviewRequired 表达（需人工复核），
    // 并透传进草稿 frontmatter，否则采纳决策点看不到「这是截断稿」。
    if (result.finalContent.trim() === "") {
      throw new PipelineTaskError("深章产出为空，未写草稿")
    }
    record.snapshot.stage = "writing_draft"
    const adoptionGate = decideDraftAdoptionGate(result.decisionGates, {
      reviewed: Number.isSafeInteger(chapterNumber) && result.finalConsistencyReviewed === true,
      manualReviewRequired: result.manualReviewRequired,
      partial: result.partial,
    })
    const draft = await writeChapterDraft(projectPath, {
      chapterName: draftChapterName(chapterNumber, userRequest),
      content: result.finalContent,
      partial: result.partial === true,
    }, adoptionGate)
    return { ...base, adoptionGate, artifactPath: draft.path }
  }, projectPath)

  return { ok: true, taskId, stage }
}

/**
 * 草稿章名：有章号就按章号命名，否则取用户需求前 40 字。
 *
 * 只决定「草稿叫什么」，不做路径与非法字符处理——那是写入器自己的纪律（单一真源）。
 */
function draftChapterName(chapterNumber: number | undefined, userRequest: string): string {
  return chapterNumber ? `第${chapterNumber}章` : userRequest.slice(0, 40)
}

/** 一次批量最多起多少章（与 `chapter.batch` 工具的上限一致）。 */
export const MAX_BATCH_CHAPTERS = 10

/**
 * 一次起多章深章生成。
 *
 * 两阶段：先全量参数校验 + 生成上下文（项目/模型）校验，再逐个起任务。任何一项
 * 不过就整批不启动——半批启动、半批报错是最难收拾的状态。
 */
export function startPipelineBatch(
  params: { requests?: unknown },
):
  | { ok: true; tasks: { taskId: string; chapterNumber: number | null }[]; started: number }
  | { ok: false; error: string } {
  const requests = Array.isArray(params.requests) ? params.requests : []
  if (requests.length === 0) {
    return { ok: false, error: "pipeline-start-batch 需要非空数组 params.requests" }
  }
  if (requests.length > MAX_BATCH_CHAPTERS) {
    return { ok: false, error: `一次最多 ${MAX_BATCH_CHAPTERS} 章，收到 ${requests.length}` }
  }

  const normalized: NormalizedChapterParams[] = []
  for (let index = 0; index < requests.length; index += 1) {
    const item = requests[index]
    const candidate = (typeof item === "object" && item !== null ? item : {}) as StartPipelineTaskParams
    const checked = normalizeChapterParams(candidate)
    if (!checked.ok) {
      return { ok: false, error: `requests[${index}]: ${checked.error}` }
    }
    normalized.push(checked.value)
  }

  const context = requireGenerationContext()
  if (!context.ok) return context

  if (!hasRunningTaskCapacity(normalized.length)) return { ok: false, error: TASK_CAPACITY_ERROR }
  const tasks: { taskId: string; chapterNumber: number | null }[] = []
  for (const item of normalized) {
    const started = startPipelineTask(item)
    if (!started.ok) {
      // 到这一步只剩上下文类错误，它对整批是一样的：如实报出已启动几个。
      return { ok: false, error: `${started.error}（已启动 ${tasks.length} 个，其余未启动）` }
    }
    tasks.push({ taskId: started.taskId, chapterNumber: item.chapterNumber ?? null })
  }
  return { ok: true, tasks, started: tasks.length }
}

/**
 * 起一个导演阶段推进任务（一阶段或连续多阶段）。
 *
 * 生成与门判全部复用 `advanceDirectorAutomatically` / `saveDirectorPersisted`——
 * 与导演面板同一个函数，因此阶段产物、门输入与不可逆断言在两条路径上完全一致。
 * 面板能做的「等门未过」在这里表现为任务失败（error 里是原因），不会偷偷绕过门。
 */
export function startDirectorAdvanceTask(
  params: DirectorAdvanceTaskParams,
): { ok: true; taskId: string; stage: string } | { ok: false; error: string } {
  let maxPhases = 1
  if (params.maxPhases !== undefined && params.maxPhases !== null) {
    const n = typeof params.maxPhases === "number" ? params.maxPhases : Number(params.maxPhases)
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > 4) {
      return { ok: false, error: `maxPhases 必须是 1-4 的整数，收到 ${JSON.stringify(params.maxPhases)}` }
    }
    maxPhases = n
  }

  const brief =
    typeof params.brief === "string" && params.brief.trim() !== "" ? params.brief.trim() : undefined
  let targetVolumes: number | undefined
  if (params.targetVolumes !== undefined && params.targetVolumes !== null) {
    const n = typeof params.targetVolumes === "number" ? params.targetVolumes : Number(params.targetVolumes)
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > 30) {
      return { ok: false, error: `targetVolumes 必须是 1-30 的整数，收到 ${JSON.stringify(params.targetVolumes)}` }
    }
    targetVolumes = n
  }

  const state = getWikiStorePort().getState()
  const projectPath = state.project?.path
  if (!projectPath) {
    return { ok: false, error: "没有打开的项目，无法推进导演管线" }
  }
  const llmConfig = state.llmConfig
  if (!llmConfig?.apiKey) {
    return { ok: false, error: "尚未配置模型（缺少 apiKey），无法推进导演管线。" }
  }

  if (!hasRunningTaskCapacity()) return { ok: false, error: TASK_CAPACITY_ERROR }
  const { taskId, stage } = registerTask("director", "loading", async (record) => {
    const [
      { buildStageJournalRuntime },
      { advanceDirectorToStall, loadDirectorPersisted, saveDirectorPersisted },
    ] = await Promise.all([
      loadPipelineModule(),
      loadDirectorModule(),
    ])
    const persisted = await loadDirectorPersisted(projectPath)
    const journal = buildStageJournalRuntime(projectPath, true)
    const { state, steps } = await advanceDirectorToStall(
      projectPath,
      persisted.ideaInput,
      {
        llmConfig,
        journal,
        ...(brief ? { brief } : {}),
        ...(targetVolumes ? { targetVolumes } : {}),
      },
      { state: persisted.state, maxSteps: maxPhases },
    )
    // 先落盘再判结果：失败也要把最后一个好阶段存下，否则面板与外部看到的状态不一致。
    await saveDirectorPersisted(projectPath, { ...persisted, state })
    const advancedCount = steps.filter((step) => step.advanced).length
    const last = steps[steps.length - 1]
    const progress = { phase: state.currentPhase, advanced: advancedCount > 0, advancedCount }
    if (last && !last.completed && !last.advanced) {
      record.snapshot = { ...record.snapshot, ...progress }
      throw new PipelineTaskError("阶段门未通过，请在应用内查看原因。")
    }
    return progress
  }, projectPath)

  return { ok: true, taskId, stage }
}

/**
 * 起一个大纲生成任务。
 *
 * 复用设置页大纲生成器的同一个 `generateOutlineFile`（多智能体时走
 * `generateOutlineFileMultiAgent`）：大纲是规划产物，落 `wiki/outlines`。
 */
export function startOutlineGenerationTask(
  params: OutlineGenerationTaskParams,
): { ok: true; taskId: string; stage: string } | { ok: false; error: string } {
  const prompt = typeof params.prompt === "string" ? params.prompt.trim() : ""
  if (!prompt) {
    return { ok: false, error: "outline.generate 需要非空字符串参数 prompt" }
  }

  const state = getWikiStorePort().getState()
  const projectPath = state.project?.path
  if (!projectPath) {
    return { ok: false, error: "没有打开的项目，无法生成大纲" }
  }
  const llmConfig = state.llmConfig
  if (!llmConfig?.apiKey) {
    return { ok: false, error: "尚未配置模型（缺少 apiKey），无法生成大纲。" }
  }

  if (!hasRunningTaskCapacity()) return { ok: false, error: TASK_CAPACITY_ERROR }
  const { taskId, stage } = registerTask("outline", "generating", async () => {
    const [
      { generateOutlineFile, generateOutlineFileMultiAgent },
      { refreshProjectState },
    ] = await Promise.all([
      loadDirectorModule(),
      loadProjectRefreshModule(),
    ])
    const generated = params.multiAgent
      ? await generateOutlineFileMultiAgent(projectPath, llmConfig, prompt, new AbortController().signal)
      : await generateOutlineFile(projectPath, llmConfig, prompt, new AbortController().signal)
    await refreshProjectState(projectPath)
    return { artifactPath: generated.outlinePath, contentChars: generated.content.length }
  }, projectPath)

  return { ok: true, taskId, stage }
}

export interface DirectorAdvanceTaskParams {
  maxPhases?: unknown
  brief?: unknown
  targetVolumes?: unknown
}

export interface OutlineGenerationTaskParams {
  prompt?: unknown
  multiAgent?: unknown
}

/** 查任务快照。未知 id 返回 `null`（调用方据此报"未知 taskId"，不猜）。 */
export function getPipelineTask(taskId: string): PipelineTaskSnapshot | null {
  const record = tasks.get(taskId)
  if (!record) return null
  const { snapshot, projectPath } = record
  return {
    ...snapshot,
    ...(projectPath && !snapshot.projectPath ? { projectPath } : {}),
    durationMs: Math.max(0, (snapshot.finishedAt ?? Date.now()) - snapshot.startedAt),
  }
}

/** 清空登记表（测试用）。 */
export function resetPipelineTasks(): void {
  tasks.clear()
  seq = 0
}
