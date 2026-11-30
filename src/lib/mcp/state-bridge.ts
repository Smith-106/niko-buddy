/**
 * Rust ⇄ WebView 状态桥（方案 d23eb1df P0 只读 / P1 增加单键写入）。
 *
 * ## 为什么需要桥
 *
 * 两类事实只存在于 WebView：设置键在 `localStorage`，项目状态/章节正文走
 * `@/commands/fs` 与 `loadNovelSessionStatus`。MCP 服务端在 Rust 侧，所以必须有
 * 一次跨进程的请求/响应往返。
 *
 * **为什么不把这些逻辑搬到 Rust**：`status.json` 的读取链路（锁、降级、字段兼容）
 * 已经在 `novel-session-status.ts` 里写好了；章节文件读取走前端 fs 命令。在 Rust
 * 另写一份 JSON 解析与目录扫描就是第二套真源，迟早和既有链路不一致。
 *
 * ## 协议
 *
 * ```
 * Rust  --emit("mcp:state-request", {id, op, key?, path?, offset?, limit?})-->  WebView
 * Rust  <--invoke("mcp_state_respond", {id, ok, value, error})--  WebView
 * ```
 *
 * 用 `invoke` 回传而不是再 emit 一个事件：命令是有返回值的类型化调用，
 * 前端能感知 Rust 是否还在等，且不依赖事件监听器的注册顺序。
 *
 * ## 三类硬约束
 *
 * 1. **键白名单**。`get`/`list`/`set` 只放行 `settings-catalog.ts` 登记过的键。
 *    不做前缀匹配——前缀匹配会让桥变成「任意 localStorage 读写通道」。
 * 2. **异常必须回 error**。前端任何一步抛错都要回 `ok:false` + 错误信息，
 *    绝不静默丢弃——静默会让 Rust 侧只能靠超时兜底，把真实原因丢掉。
 * 3. **写入只对 `scope: "write"` 的键开放**，且必须经 `settings-writers.ts`
 *    注册的写入器（复用应用自己的 setter，保证界面即时刷新）。
 *    P0 的只读态可由服务端 scope 关掉整个 `settings.set` 工具恢复。
 *
 * 注意 `project` / `project-state` / `chapter-*` 是**不同形状**的请求（不是键值对），
 * 它们不参与键白名单；白名单语义只约束 `get`/`list`。
 *
 * P2 的四个 op 分两类，都只是**转发**：
 * - `pipeline-start` / `pipeline-status`：长任务登记（`pipeline-tasks.ts`）。前者立刻
 *   返回 taskId 不等待——深章管线跑几分钟，同步等必然撞上 15s 超时。
 * - `draft-write`：写章节草稿（`draft-actions.ts`）。正式正文与
 *   正式记忆一律不在此落盘，Draft-first 边界不因调用方是外部 Agent 而放松。
 */

import { invoke } from "@tauri-apps/api/core"
import { listen, type UnlistenFn } from "@tauri-apps/api/event"

import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import {
  CHINESE_NOVEL_DE_AI_RULES,
  DE_AI_CATEGORIES,
  DE_AI_SEVERITIES,
  DE_AI_STRUCTURED_RULES,
  DIRECTOR_PHASES,
  DRAFTS_DIR,
  EMPTY_BOOK_RULES,
  HUMANIZER_CAVITY_GUARD,
  SLOP_CLASSIFY_BLOCK_THRESHOLD,
  SLOP_CLASSIFY_WARN_THRESHOLD,
  bookRulesToPromptFragment,
  collectPhaseGateInput,
  collectProjectSnapshot,
  computeCheckpointDigest,
  createEmptyStoryCompass,
  draftNeedsGateReview,
  getActiveForeshadowings,
  getDraftGateStatus,
  getGenreBaseline,
  hasPersistedDirectorState,
  isExplicitManualSource,
  listChapterDrafts,
  listScopeFiles,
  loadDirectorPersisted,
  loadNovelSessionStatus,
  loadWorldBlueprint,
  normalizeBookRules,
  parseOutlineMarkdownToModel,
  phaseGapHint,
  readDraftChapterNumber,
  recordDraftAdoptionGate,
  resolveChapterLengthSpec,
  resolveEffectiveDeAiSkill,
  resolveEnabledWritingSkills,
  saveOutlineModel,
  tryAdvanceDirector,
  upsertCharacterEntity,
  validateOutlineModel,
  validateWorldBlueprint,
  type BookRules,
  type ChapterDraft,
  type DirectorPersistedFile,
  type DirectorSnapshot,
  type ForeshadowingStore,
  type NovelSessionStatus,
  type OutlineModel,
  type StoryCompass,
  type WorldBlueprint,
  type WritingStylePreset,
  type WritingStyleStore,
} from "@/lib/novel"
import {
  createDefaultStore,
  getAvoidWords,
  getDefaultUserMemoryPath,
  type UserMemoryStore,
} from "@/lib/user-memory"
import { useWikiStore, type NovelConfig } from "@/stores/wiki-store"

import {
  SECRET_REF_CATEGORIES,
  SETTINGS_BY_KEY,
  SETTINGS_CATALOG,
  isBridgeAllowedKey,
} from "./settings-catalog"
import { SettingsValidationError, getWriter, validateValue } from "./settings-writers"
import { resolveFormalPath, writeChapterDraft } from "./draft-actions"
import { getPipelineTask, startDirectorAdvanceTask, startOutlineGenerationTask, startPipelineBatch, startPipelineTask } from "./pipeline-tasks"
import {
  inspectContext,
  normalizePrepareWriteContextParams,
  runPrepareWriteContext,
  sameInspectedChapter,
  type ContextInspectionRequest,
  type InspectedChapter,
} from "./context-inspection"
import {
  buildMechanicalGateWorkflowHint,
  runMechanicalGateForMcp,
  type MechanicalGateAnyReport,
  type MechanicalGateDetailLevel,
  type MechanicalGateInput,
  type MechanicalGateSummary,
} from "./mechanical-gate"
import {
  runChapterSearch,
  runCharacterRead,
  runForeshadowingList,
  runOutlineRead,
  runStyleExemplars,
} from "./atomic-read-tools"
import {
  runDraftPatch,
  runDraftRecordReview,
  runWorkflowNext,
  runWorkflowSettleArc,
} from "./workflow-draft-tools"
import {
  runAuditLongformHealth,
  runDraftDiff,
} from "./phase3-read-tools"
import {
  runCompassUpdate,
  runDirectorCommitPhase,
  runDirectorUpsertWorld,
  runForeshadowingUpsert,
  runRulesUpsertBookRules,
  runSubplotUpsert,
} from "./planning-write-tools"
import {
  loadDeAiSkillConfigReadOnly,
  loadWritingSkillConfigReadOnly,
  runSkillsGet,
  runSkillsList,
} from "./skills-read-tools"
import {
  listSimulations,
  readSimulation,
  type DeductionReadDeps,
} from "./deduction-read-tools"

/** Rust → WebView 的请求事件名（与 Rust 侧 `state_bridge::REQUEST_EVENT` 必须一致）。 */
export const STATE_REQUEST_EVENT = "mcp:state-request"

/** 桥支持的操作。P0 只读 / P1 增单键写入 / P2 增项目动作 / P4 增一窗口全流程编排。 */
export type StateOp =
  | "get"
  | "list"
  | "schema"
  | "set"
  | "project"
  | "project-activate"
  | "project-state"
  | "chapter-list"
  | "chapter-read"
  | "pipeline-start"
  | "pipeline-start-batch"
  | "pipeline-status"
  | "director-advance"
  | "outline-generate"
  | "character-upsert"
  | "draft-write"
  | "draft-list"
  | "draft-read"
  | "rules-get"
  | "gate-check-mechanical"
  | "formal-path"
  | "context-inspect"
  | "context-inspect-start"
  | "context-inspect-poll"
  | "context-prepare-start"
  | "context-prepare-poll"
  | "director-check"
  | "outline-write"
  | "workflow-next"
  | "draft-patch"
  | "draft-record-review"
  | "foreshadowing-list"
  | "character-read"
  | "outline-read"
  | "style-exemplars"
  | "chapter-search"
  | "draft-diff"
  | "audit-longform-health"
  | "director-upsert-world"
  | "director-commit-phase"
  | "rules-upsert-book-rules"
  | "compass-update"
  | "foreshadowing-upsert"
  | "subplot-upsert"
  | "skills-list"
  | "skills-get"
  | "deduction-list"
  | "deduction-read"
  | "workflow-settle-arc"

export interface StateRequestPayload {
  id: string
  op: StateOp
  /** `get` 用。 */
  key?: string
  /** `chapter-read` 用：章节序号（1 起）或文件名。 */
  path?: string
  /** `chapter-read` 用：起始行（0 起）。 */
  offset?: number
  /** `chapter-read` 用：最多返回行数。 */
  limit?: number
  /** `set` 用：待写入的值（已由 Rust 侧透传的 JSON）。 */
  value?: unknown
  /** 项目动作用：原样透传的参数对象（各 op 自行校验，桥不解释）。 */
  params?: Record<string, unknown>
}

export interface StateResponse {
  ok: boolean
  value?: unknown
  error?: string
}

/** `chapter.read` 与 `draft.read` 的默认返回行数上限：单章动辄上万字，不设限会撑爆 MCP 响应。 */
export const DEFAULT_CHAPTER_LIMIT = 200
/** `chapter.read` 与 `draft.read` 的硬上限：客户端可以要更多，但不能无限。 */
export const MAX_CHAPTER_LIMIT = 2000
/** `gate.check_mechanical` 待检正文硬上限（字符数）。 */
export const MAX_MECHANICAL_GATE_TEXT_CHARS = 100_000
/** `outline-write` 大纲内容硬上限（字符数）。 */
export const MAX_OUTLINE_WRITE_CHARS = 200_000

const DRAFT_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/
const MAX_OUTLINE_FILENAME_CHARS = 128
const WINDOWS_RESERVED_BASENAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const FORBIDDEN_FILENAME_CHAR_RE = /[\\/:*?"<>|]/
const OUTLINE_WRITE_PARAM_KEYS = new Set(["filename", "content", "syncModel"])

export const RULES_SECTIONS = ["writingStyle", "antiAi", "bookRules", "planning"] as const
export type RulesSection = (typeof RULES_SECTIONS)[number]
const RULES_SECTION_SET: ReadonlySet<string> = new Set(RULES_SECTIONS)

/** `rules.get` 的 `novelConfig` 公开标量白名单（严禁 spread `novelConfig` / `llmConfig` / `providerConfigs` / 凭据）。 */
const RULES_PUBLIC_NOVEL_CONFIG_KEYS = [
  "genre",
  "chapterTargetChars",
  "contextTokenBudget",
  "recentSummaryWindow",
  "searchTopK",
  "dialoguePunctuationStyle",
  "paragraphIndent",
  "quoteConvention",
  "preWriteGateMode",
  "deepChapterReview",
  "literaryPolishAfterGate",
  "autoPlanningEnabled",
  "autoGenerateChapterTitle",
  "hardInjectEnabled",
  "outlineThrillSoftGateEnabled",
  "stateDeltaLightCheckEnabled",
  "stateDeltaBlocksTrackA",
  "trustFilterEnabled",
  "dualKbRoutingEnabled",
] as const

/**
 * 桥的依赖注入点。
 *
 * 抽出来是为了让 `handleStateRequest` 可以在没有 Tauri、没有真实项目目录的情况下
 * 被单测——否则这个模块只能靠端到端测，边界条件（未打开项目、章节越界、文件读失败）
 * 全都测不到。
 */
export interface StateBridgeDeps {
  readProjectPath: () => string
  loadStatus: (projectPath: string) => Promise<unknown>
  listChapters: (projectPath: string) => Promise<{ name: string; path: string }[]>
  readFileText: (path: string) => Promise<string>
  /** 读一个设置项的当前值（可写键走 store，其余走原始存储）。 */
  readSetting: (key: string) => unknown
  /** 写入一个设置项，返回落盘后的实际值（可能与传入不同，如钳制）。 */
  writeSetting: (key: string, value: unknown) => Promise<unknown>
  /** 起一个深章生成长任务，立刻返回 taskId。 */
  startPipeline: (params: Record<string, unknown>) => unknown
  /** 一次起多个深章任务（批量）；校验失败时不启动任何一个。 */
  startPipelineBatch: (params: Record<string, unknown>) => unknown
  /** 起一个导演阶段推进任务，立刻返回 taskId。 */
  startDirectorAdvance: (params: Record<string, unknown>) => unknown
  /** 起一个大纲生成任务，立刻返回 taskId。 */
  startOutlineGeneration: (params: Record<string, unknown>) => unknown
  /** 建/改一个角色实体（`wiki/entities/characters/*.md`）。 */
  upsertCharacter: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  /** 查长任务快照；未知 id 返回 `null`。 */
  readPipeline: (taskId: string) => unknown
  /** 写章节草稿（Draft-first）。 */
  writeChapterDraft: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  /** 草稿写入成功后的 UI 刷新回调（默认 `useWikiStore.getState().bumpDataVersion()`）。 */
  onDraftWritten?: () => void
  /** 只读列出项目草稿（默认 `listChapterDrafts`）。 */
  listDrafts?: (projectPath: string) => Promise<ChapterDraft[]>
  /** 读取公开只读规则快照（未注入时默认走纯 `deps.readFileText` 零写盘聚合）。 */
  readRulesSnapshot?: (
    projectPath: string,
    sections: readonly RulesSection[],
    options?: { compact?: boolean },
  ) => Promise<unknown>
  /** 运行零 LLM 机械门控（未注入时默认调用 `runMechanicalGateForMcp`）。 */
  runMechanicalGate?: (input: MechanicalGateInput) => Promise<MechanicalGateAnyReport>
  /**
   * 把「章节名 / 记忆名」解析成正式文件的**虚拟路径**。
   *
   * 只解析路径，不写文件：P3 的直写由 Rust 侧统一做（快照 → 写 → 审计），但
   * 「正式章节落在哪」这个知识只能有一份，它在前端（`formalChapterPathForDraft`
   * 与 `wiki/memory`）。Rust 再把它映射成物理路径，映射规则也只有一份。
   */
  resolveFormalPath: (projectPath: string, params: Record<string, unknown>) => unknown
  /**
   * 只读上下文回读（`context.inspect`）：生效配置 + 选定章来源/窗口/哈希，
   * 默认 0 次 pack 构建。项目/章节解析留在本模块（复用既有 `chapter-list`
   * 语义），构建与配置投影在 `context-inspection.ts`。
   */
  inspectContext: (request: ContextInspectionRequest) => Promise<unknown>
  /** 零 LLM 只读写作上下文准备（`context-prepare-start/poll`；未注入时默认走 `runPrepareWriteContext`）。 */
  prepareWriteContext?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  /** 零 LLM 只读导演状态检查依赖（`director-check`；未注入时默认走 `@/lib/novel` 只读 loader）。 */
  directorCheckDeps?: {
    hasPersistedDirectorState?: (projectPath: string) => Promise<boolean>
    loadDirectorPersisted?: (projectPath: string) => Promise<DirectorPersistedFile>
    loadWorldBlueprint?: (projectPath: string) => Promise<WorldBlueprint | null>
    collectProjectSnapshot?: (
      projectPath: string,
      idea: { title: string; genre: string; coreConflict: string },
    ) => Promise<DirectorSnapshot>
  }
  /** `outline-write` 文件与大纲模型侧车写入依赖（未注入时默认走 `@/commands/fs` 与 `saveOutlineModel`）。 */
  outlineWriteDeps?: {
    createDirectory?: (path: string) => Promise<void>
    writeFileAtomic?: (path: string, contents: string) => Promise<void>
    saveOutlineModel?: (projectPath: string, model: OutlineModel) => Promise<{ path: string }>
  }
  /** Phase 2 确定性工作流路由与草稿精准修订 / 原子只读工具依赖注入点（缺省走默认实现）。 */
  workflowNext?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  draftPatch?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  draftRecordReview?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  foreshadowingList?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  characterRead?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  outlineRead?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  styleExemplars?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  chapterSearch?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  /** Phase 3 零 LLM 只读工具依赖注入点（缺省走默认实现）。 */
  draftDiff?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  auditLongformHealth?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  /** TASK-002 零 LLM 规划/治理写工具依赖注入点（缺省走默认实现）。 */
  directorUpsertWorld?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  directorCommitPhase?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  rulesUpsertBookRules?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  compassUpdate?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  foreshadowingUpsert?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  subplotUpsert?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  /** Wave 2 零 LLM 只读技能工具依赖注入点（缺省走默认实现）。 */
  skillsList?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  skillsGet?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  /** Wave 3 零 LLM 沙箱化推演只读工具依赖注入点（缺省走默认实现）。 */
  listDirectory?: DeductionReadDeps["listDirectory"]
  deductionList?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  deductionRead?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  /** Wave 3 零 LLM 弧末/卷末结算写工具依赖注入点（缺省走默认实现）。 */
  workflowSettleArc?: (projectPath: string, params: Record<string, unknown>) => Promise<unknown>
  /** Stage 1 项目创建/打开/切换后激活前端工作台状态（缺省走默认实现）。 */
  activateProject?: (params: {
    path: string
    name?: string
    mode: "create" | "open" | "switch"
  }) => Promise<unknown>
}

const defaultDeps: StateBridgeDeps = {
  readProjectPath: () => useWikiStore.getState().project?.path ?? "",
  loadStatus: (projectPath) => loadNovelSessionStatus(projectPath),
  listChapters: (projectPath) => listScopeFiles(projectPath, "chapters"),
  readFileText: (path) => readFile(path),
  readSetting: (key) => {
    const writer = getWriter(key)
    if (writer) return writer.read()
    const entry = SETTINGS_BY_KEY.get(key)
    return entry?.storage === "localStorage" ? readLocalStorage(key) : null
  },
  startPipeline: (params) => startPipelineTask(params),
  startPipelineBatch: (params) => startPipelineBatch(params),
  startDirectorAdvance: (params) => startDirectorAdvanceTask(params),
  startOutlineGeneration: (params) => startOutlineGenerationTask(params),
  upsertCharacter: (projectPath, params) => upsertCharacterEntityFromParams(projectPath, params),
  readPipeline: (taskId) => getPipelineTask(taskId),
  writeChapterDraft: (projectPath, params) => writeChapterDraft(projectPath, params),
  onDraftWritten: () => useWikiStore.getState().bumpDataVersion(),
  listDrafts: (projectPath) => listChapterDrafts(projectPath),
  resolveFormalPath: (projectPath, params) => resolveFormalPath(projectPath, params),
  inspectContext: (request) => inspectContext(request),
  writeSetting: (key, value) => {
    const writer = getWriter(key)
    if (!writer) {
      // catalog 标了 write 却没有写入器就是登记错误（settings-writers 加载时已自检）。
      throw new Error(`${key} 没有注册写入器，拒绝写入`)
    }
    return writer.write(value)
  },
}

/**
 * 建/改一个角色实体。
 *
 * 落盘格式由 `upsertCharacterEntity` 单点持有（导演 `character` 阶段走同一个函数），
 * 这里只做参数校验与字段提取。
 */
async function upsertCharacterEntityFromParams(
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
  const entry = { name: read("name"), role, desire: read("desire"), flaw: read("flaw") }
  const path = await upsertCharacterEntity(projectPath, entry)
  return { name: entry.name, role: entry.role, path }
}

/** 读取单个 localStorage 键的原始值（不存在返回 null）。 */
function readLocalStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key)
  } catch {
    // 隐私模式 / 存储被禁用时会抛。如实报错，不伪装成 null（"未设置"与"读不到"不同）。
    throw new Error(`localStorage 不可读（键 ${key}）`)
  }
}

/** 取当前项目路径；未打开项目时抛出明确错误（不返回空字符串让上层自己猜）。 */
function requireProjectPath(deps: StateBridgeDeps): string {
  const path = deps.readProjectPath()
  if (!path || path.trim() === "") {
    throw new Error("未打开项目：请先在应用中打开一个项目")
  }
  return path
}

async function defaultActivateProject(params: {
  path: string
  name?: string
  mode: "create" | "open" | "switch"
}): Promise<{ projectPath: string; projectId: string; name: string; mode: "create" | "open" | "switch" }> {
  const targetPath = normalizePath(params.path)
  if (!targetPath) {
    throw new Error("op=project-activate 需要非空项目路径")
  }

  const currentProject = useWikiStore.getState().project
  if (currentProject && normalizePath(currentProject.path) !== targetPath) {
    await import("@/lib/scheduled-import")
      .then(({ stopScheduledImport }) => stopScheduledImport())
      .catch(() => {})
    await import("@/lib/project-store")
      .then(({ saveScheduledImportConfig }) =>
        saveScheduledImportConfig(
          currentProject.path,
          useWikiStore.getState().scheduledImportConfig,
        ),
      )
      .catch(() => {})
    await import("@/lib/project-owner")
      .then(({ releaseProjectOwnership }) => releaseProjectOwnership(currentProject.path))
      .catch(() => {})
  }

  const { claimProjectOwnership } = await import("@/lib/project-owner")
  const claim = await claimProjectOwnership(targetPath)
  if (!claim.ok && claim.conflict && claim.occupant) {
    throw new Error(
      `项目正被「${claim.occupant.app}」占用（${new Date(claim.occupant.startedAt).toLocaleTimeString()} 起），已拒绝覆盖激活`,
    )
  }

  const { ensureProjectId, upsertProjectInfo } = await import("@/lib/project-identity")
  const { hydrateProjectOnOpen } = await import("@/lib/composition-root")
  const projectId = await ensureProjectId(targetPath)
  const fallbackName = targetPath.split("/").filter(Boolean).pop() ?? "Novel"
  const projectName = params.name && params.name.trim() !== "" ? params.name.trim() : fallbackName
  const project = { id: projectId, name: projectName, path: targetPath }
  await upsertProjectInfo(project.id, project.path, project.name).catch(() => {})
  await hydrateProjectOnOpen(project, params.mode === "create" ? { fromCreate: true } : undefined)

  return {
    projectPath: project.path,
    projectId: project.id,
    name: project.name,
    mode: params.mode,
  }
}

/**
 * 从文件名提取章号：`chapter-001.md` → 1，`第170章-新灵气契约.md` → 170。
 *
 * 真实项目（172 章）混用两套命名：既有一百多个 `chapter-NNN.md`，又有
 * `第170章-*.md`。单纯调 `localeCompare` 不够——实测 WebView2 的默认 locale
 * 把「第170章」排在 `chapter-001.md` **前面**（数字序和普通序都一样），
 * 于是 `chapter.read(1)` 读到的不是第 1 章。按文件名里的数字排才对得上
 * 界面上「第1章…第2章…」的顺序。
 */
function chapterOrderKey(name: string): number {
  const match = /(\d+)/.exec(name)
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER
}

/** 章节名排序：先按文件名里的章号，同号再按名称。 */
function compareChapterName(a: string, b: string): number {
  const diff = chapterOrderKey(a) - chapterOrderKey(b)
  if (diff !== 0) return diff
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" })
}

/**
 * 把章节标识解析成文件。
 *
 * 支持两种写法：1 起的序号（`chapter.read(3)`）与文件名（`chapter-003.md`）。
 * 序号按文件名排序后取第 n 个——排序是必须的，目录枚举顺序不保证稳定。
 */
function resolveChapter(
  chapters: { name: string; path: string }[],
  selector: string,
): { name: string; path: string } {
  const trimmed = selector.trim()
  if (trimmed === "") {
    throw new Error("chapter.read 需要章节序号或文件名")
  }
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..") || trimmed.includes("\0")) {
    throw new Error(`非法章节选择器（禁止路径分隔符或上级目录引用）：${trimmed}`)
  }
  const sorted = [...chapters].sort((a, b) => compareChapterName(a.name, b.name))
  if (/^\d+$/.test(trimmed)) {
    const index = Number(trimmed)
    if (index < 1 || index > sorted.length) {
      throw new Error(
        `章节序号越界：${index}（当前共 ${sorted.length} 章）`,
      )
    }
    return sorted[index - 1]
  }
  const byName = sorted.find((c) => c.name === trimmed || c.path.endsWith(`/${trimmed}`))
  if (!byName) {
    throw new Error(`找不到章节文件：${trimmed}`)
  }
  return byName
}

/**
 * 把章节标识解析成**精确条目**（`context-inspect` 用）。
 *
 * 复用 [`resolveChapter`] 的既有语义（1 起序号 / 文件名），只是额外带上序号与
 * 章号：`context.inspect` 需要它们作为检索章节号与默认 task，且绝不允许调用方
 * 传任意文件路径。条目形状由 `context-inspection.ts` 持有（`InspectedChapter`），
 * 这里只负责生产它，不另建一份形状。
 */
export function selectChapter(
  chapters: { name: string; path: string }[],
  selector: string,
): InspectedChapter {
  const sorted = [...chapters].sort((a, b) => compareChapterName(a.name, b.name))
  const entry = resolveChapter(sorted, selector)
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
function sliceLines(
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

function projectRoot(projectPath: string): string {
  return normalizePath(projectPath).replace(/\/+$/, "")
}

/** 构造草稿元信息摘要（`draft-list` / `draft-read` 专用，严禁携带正文 `content`）。 */
function summarizeDraftMetadata(projectPath: string, draft: ChapterDraft) {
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

function parseRulesSections(raw: unknown): RulesSection[] {
  if (raw === undefined) return [...RULES_SECTIONS]
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`rules-get 的 params.sections 必须是非空数组（合法值：${RULES_SECTIONS.join(", ")}）`)
  }
  const out: RulesSection[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== "string" || !RULES_SECTION_SET.has(item)) {
      throw new Error(`rules-get 不支持的 section：${String(item)}（合法值：${RULES_SECTIONS.join(", ")}）`)
    }
    if (!seen.has(item)) {
      seen.add(item)
      out.push(item as RulesSection)
    }
  }
  return out
}

function projectPublicNovelConfig(novelConfig: NovelConfig): Record<string, string | number | boolean> {
  const source = novelConfig as unknown as Record<string, unknown>
  const out: Record<string, string | number | boolean> = {}
  for (const key of RULES_PUBLIC_NOVEL_CONFIG_KEYS) {
    const val = source[key]
    if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
      out[key] = val
    }
  }
  return out
}

// normalizeBookRules 已统一收敛至 @/lib/novel（book-rules.ts 单一真源）。

/**
 * 纯只读读取项目去 AI 味技能配置：
 * 按 `.niko-buddy/de-ai-skills.json` → `de-ai-skills.json` → `de-ai-skill.txt` → 内置默认顺序解析，
 * 绝不调用 `loadDeAiSkillConfig`（避免触发惰性迁移磁盘写入）。
 */
async function readDeAiSkillConfigReadOnly(
  projectPath: string,
  readFileText: (path: string) => Promise<string>,
) {
  return loadDeAiSkillConfigReadOnly(projectPath, readFileText)
}

/** 纯只读读取项目写作技能配置（经 `loadWritingSkillConfigReadOnly` 合并全部内置写作技能，绝不触发惰性迁移写盘）。 */
async function readEnabledWritingSkillsReadOnly(
  projectPath: string,
  readFileText: (path: string) => Promise<string>,
  options?: { compact?: boolean },
): Promise<Array<{
  id: string
  name: string
  description: string
  kind: string[]
  stages: string[]
  modes: string[]
  content?: string
  contentChars?: number
}>> {
  const compact = options?.compact === true
  const { config } = await loadWritingSkillConfigReadOnly(projectPath, readFileText)
  return resolveEnabledWritingSkills(config).map((skill) =>
    compact
      ? {
          id: skill.id,
          name: skill.name,
          description: skill.description,
          kind: [...skill.kind],
          stages: [...skill.stages],
          modes: [...skill.modes],
          contentChars: skill.content.length,
        }
      : {
          id: skill.id,
          name: skill.name,
          description: skill.description,
          kind: [...skill.kind],
          stages: [...skill.stages],
          modes: [...skill.modes],
          content: skill.content,
        },
  )
}

async function readUserMemoryStoreReadOnly(
  projectPath: string,
  readFileText: (path: string) => Promise<string>,
): Promise<UserMemoryStore> {
  try {
    const raw = await readFileText(getDefaultUserMemoryPath(projectRoot(projectPath)))
    const parsed = JSON.parse(raw) as Partial<UserMemoryStore>
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.preferences)) {
      return createDefaultStore()
    }
    return {
      version: typeof parsed.version === "string" && parsed.version ? parsed.version : "user-memory/1.0",
      preferences: parsed.preferences,
      deAiWeights: parsed.deAiWeights ?? { categoryBoosts: {}, severityThreshold: "medium", genreOverrides: {} },
      reviewCalibration: parsed.reviewCalibration ?? { dimensionWeights: {}, severityDeductions: {} },
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
    }
  } catch {
    return createDefaultStore()
  }
}

async function collectRulesSnapshotReadOnly(
  projectPath: string,
  sections: readonly RulesSection[],
  readFileText: (path: string) => Promise<string>,
  options?: { compact?: boolean },
): Promise<Record<string, unknown>> {
  const compact = options?.compact === true
  const root = projectRoot(projectPath)
  const state = useWikiStore.getState()
  // 严格标量白名单：严禁 spread novelConfig / llmConfig / providerConfigs / 任何凭据字段。
  const publicNovelConfig = projectPublicNovelConfig(state.novelConfig)
  const genre = typeof publicNovelConfig.genre === "string" && publicNovelConfig.genre.trim()
    ? publicNovelConfig.genre.trim()
    : null
  const chapterLengthSpec = resolveChapterLengthSpec(
    typeof publicNovelConfig.chapterTargetChars === "number" ? publicNovelConfig.chapterTargetChars : undefined,
  )

  const out: Record<string, unknown> = {
    projectPath,
    sections: [...sections],
    publicNovelConfig,
  }

  const wanted = new Set<RulesSection>(sections)
  if (compact) {
    out.compact = true
    out.omittedAsProvidedByPrepareWrite = wanted.has("writingStyle")
      ? ["soulDoc", "enabledPreset"]
      : []
  }

  if (wanted.has("writingStyle")) {
    const enabledWritingSkills = await readEnabledWritingSkillsReadOnly(projectPath, readFileText, { compact })
    if (compact) {
      out.writingStyle = {
        omittedAsProvidedByPrepareWrite: ["soulDoc", "enabledPreset"],
        genre,
        genreBaseline: genre ? (getGenreBaseline(genre) ?? null) : null,
        chapterLengthSpec,
        typography: {
          dialoguePunctuationStyle: publicNovelConfig.dialoguePunctuationStyle ?? null,
          paragraphIndent: publicNovelConfig.paragraphIndent ?? null,
          quoteConvention: publicNovelConfig.quoteConvention ?? null,
        },
        enabledWritingSkills,
      }
    } else {
      let soulDoc = ""
      try {
        soulDoc = await readFileText(`${root}/soul.md`)
      } catch {
        soulDoc = ""
      }
      let enabledPreset: WritingStylePreset | null = null
      try {
        const rawStyle = await readFileText(`${root}/.niko-buddy/writing-style.json`)
        const parsedStyle = JSON.parse(rawStyle) as Partial<WritingStyleStore>
        const enabledId = typeof parsedStyle.enabledStyleId === "string" ? parsedStyle.enabledStyleId : null
        const styles = Array.isArray(parsedStyle.styles) ? parsedStyle.styles : []
        enabledPreset = enabledId ? (styles.find((s) => s.id === enabledId) ?? null) : null
      } catch {
        enabledPreset = null
      }
      out.writingStyle = {
        soulDoc,
        enabledPreset,
        genre,
        genreBaseline: genre ? (getGenreBaseline(genre) ?? null) : null,
        chapterLengthSpec,
        typography: {
          dialoguePunctuationStyle: publicNovelConfig.dialoguePunctuationStyle ?? null,
          paragraphIndent: publicNovelConfig.paragraphIndent ?? null,
          quoteConvention: publicNovelConfig.quoteConvention ?? null,
        },
        enabledWritingSkills,
      }
    }
  }

  if (wanted.has("antiAi")) {
    const [deAiLoad, userMemoryStore] = await Promise.all([
      readDeAiSkillConfigReadOnly(projectPath, readFileText),
      readUserMemoryStoreReadOnly(projectPath, readFileText),
    ])
    const effectiveSkill = resolveEffectiveDeAiSkill(deAiLoad.config)
    const antiAiPayload: Record<string, unknown> = {
      effectiveSkill: effectiveSkill
        ? {
            id: effectiveSkill.id,
            name: effectiveSkill.name,
            description: effectiveSkill.description,
            source: effectiveSkill.source,
            content: effectiveSkill.content,
          }
        : null,
      defaultSkillId: deAiLoad.config.defaultSkillId,
      configSource: deAiLoad.source,
      configCorrupt: deAiLoad.corrupt,
      thresholds: {
        slopWarn: SLOP_CLASSIFY_WARN_THRESHOLD,
        slopBlock: SLOP_CLASSIFY_BLOCK_THRESHOLD,
      },
      categories: [...DE_AI_CATEGORIES],
      severities: [...DE_AI_SEVERITIES],
      structuredRuleCount: DE_AI_STRUCTURED_RULES.length,
      cavityGuard: HUMANIZER_CAVITY_GUARD,
      chineseNovelRules: CHINESE_NOVEL_DE_AI_RULES,
      avoidWords: getAvoidWords(userMemoryStore),
    }
    if (!compact) {
      antiAiPayload.structuredRules = DE_AI_STRUCTURED_RULES
    }
    out.antiAi = antiAiPayload
  }

  if (wanted.has("bookRules")) {
    let loaded = false
    let rules: BookRules = EMPTY_BOOK_RULES
    try {
      const raw = await readFileText(`${root}/.novel/book-rules.json`)
      const parsed = normalizeBookRules(JSON.parse(raw))
      if (parsed) {
        loaded = true
        rules = parsed
      }
    } catch {
      loaded = false
      rules = EMPTY_BOOK_RULES
    }
    out.bookRules = {
      loaded,
      rules,
      promptFragment: bookRulesToPromptFragment(rules),
    }
  }

  if (wanted.has("planning")) {
    let storyCompass: StoryCompass = createEmptyStoryCompass("")
    try {
      const rawCompass = await readFileText(`${root}/.novel/story-compass.json`)
      const parsedCompass = JSON.parse(rawCompass) as Partial<StoryCompass>
      if (parsedCompass && typeof parsedCompass === "object") {
        storyCompass = {
          endingDirection: typeof parsedCompass.endingDirection === "string" ? parsedCompass.endingDirection : "",
          openThreads: Array.isArray(parsedCompass.openThreads)
            ? parsedCompass.openThreads.filter((t): t is string => typeof t === "string")
            : [],
          estimatedScale: typeof parsedCompass.estimatedScale === "string" ? parsedCompass.estimatedScale : "",
          finalVolumeDeclared: Boolean(parsedCompass.finalVolumeDeclared),
          ...(typeof parsedCompass.finalVolumeNumber === "number"
            ? { finalVolumeNumber: parsedCompass.finalVolumeNumber }
            : {}),
          lastUpdated: typeof parsedCompass.lastUpdated === "string" ? parsedCompass.lastUpdated : "",
        }
      }
    } catch {
      storyCompass = createEmptyStoryCompass("")
    }

    let activeForeshadowings: Array<{ id: string; name: string; status: string; plantedChapter: number }> = []
    try {
      const rawFs = await readFileText(`${root}/.novel/foreshadowing-tracker.json`)
      const parsedFs = JSON.parse(rawFs) as Partial<ForeshadowingStore>
      if (parsedFs && Array.isArray(parsedFs.items)) {
        const fsStore: ForeshadowingStore = {
          items: parsedFs.items,
          lastUpdated: typeof parsedFs.lastUpdated === "string" ? parsedFs.lastUpdated : "",
        }
        activeForeshadowings = getActiveForeshadowings(fsStore).map((item) => ({
          id: item.id,
          name: item.name,
          status: item.status,
          plantedChapter: item.plantedChapter,
        }))
      }
    } catch {
      activeForeshadowings = []
    }

    out.planning = {
      novelMode: Boolean(state.novelMode),
      chapterLengthSpec,
      storyCompass,
      activeForeshadowings,
    }
  }

  return out
}

const MAX_INSPECT_JOBS = 16

type InspectJobKind = "inspect" | "prepare"

type InspectJobEntry =
  | { kind: InspectJobKind; status: "running"; startedAt: number }
  | { kind: InspectJobKind; status: "done"; startedAt: number; finishedAt: number; value: unknown }
  | { kind: InspectJobKind; status: "failed"; startedAt: number; finishedAt: number; error: string }

const inspectJobs = new Map<string, InspectJobEntry>()
let inspectJobSeq = 0

function nextInspectJobId(kind: InspectJobKind): string {
  inspectJobSeq += 1
  const prefix = kind === "prepare" ? "cprepare" : "cinspect"
  return `${prefix}_${Date.now().toString(36)}_${inspectJobSeq.toString(36)}`
}

function pruneInspectJobsIfNeeded(): void {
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
async function runDirectorCheckReadOnly(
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
    loadWorldFn(projectPath).catch(() => null),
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

/** 校验 `outline-write` 文件名：单段安全 `.md` 基名（<=128，禁路径分隔符/控制字符/Windows 保留名）。 */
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

/**
 * 私有辅助函数（严禁导出，遵守 state-bridge P0 零写导出门禁）：
 * 写 `<projectPath>/wiki/outlines/<filename>`，并按需在解析与校验全部通过且章节数 > 0 时同步 `.novel/outline-model.json`。
 */
async function executeOutlineWrite(
  projectPath: string,
  params: Record<string, unknown>,
  deps: StateBridgeDeps,
): Promise<Record<string, unknown>> {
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
  const syncModel = params.syncModel !== false

  const root = projectRoot(projectPath)
  const outlinesDir = `${root}/wiki/outlines`
  const targetPath = `${outlinesDir}/${filename}`

  const ensureDir = deps.outlineWriteDeps?.createDirectory ?? createDirectory
  const writeAtomic = deps.outlineWriteDeps?.writeFileAtomic ?? writeFileAtomic
  const saveModel = deps.outlineWriteDeps?.saveOutlineModel ?? saveOutlineModel

  // Guardrail G-B3: 写入前必须确保 `<projectPath>/wiki/outlines` 目录存在。
  await ensureDir(outlinesDir)
  await writeAtomic(targetPath, params.content)

  let modelSynced = false
  let modelPath: string | null = null
  let modelSyncSkippedReason: string | null = null
  let parseSummary: {
    confidence: string
    confidenceScore: number
    chapterCount: number
    volumeCount: number
    warnings: string[]
    validationOk: boolean
    validationIssues: string[]
  } | null = null

  try {
    if (!syncModel) {
      modelSyncSkippedReason = "disabled_by_caller"
    } else {
      const parsed = parseOutlineMarkdownToModel(params.content, { updatedAt: new Date().toISOString() })
      const validation = validateOutlineModel(parsed.model)
      parseSummary = {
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
        modelSynced = true
        modelPath = saved.path
      } else if (parsed.signals.chapterCount <= 0) {
        modelSyncSkippedReason = "no_chapters_parsed"
      } else {
        modelSyncSkippedReason = "validation_failed"
      }
    }
  } finally {
    // 大纲正文已原子落盘，即使后续侧车模型同步抛错也必须触发 UI 刷新回调。
    deps.onDraftWritten?.()
  }

  return {
    projectPath,
    filename,
    path: targetPath,
    chars: params.content.length,
    contentSha256: await computeCheckpointDigest(params.content),
    modelSynced,
    modelPath,
    modelSyncSkippedReason,
    parseSummary,
  }
}

async function prepareContextInspect(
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
  // 构建可能持续数秒：期间项目被切换或章节集合变化（插入/删除/改名）
  // 都会让「这份回读」指向另一个目标，必须显式拒绝而不是返回混合快照。
  //
  // 该复查必须作为**内部异步回调**交给门面，而不是在 `inspectContext`
  // 返回之后再做：它内部还要读一次章节目录，那个 await 若留在外面，就会
  // 越过门面的正文 / 完整配置终检，那段窗口里的漂移会被漏报成稳定成功。
  // 分工不变：桥独占目录读取与章身份（listChapters / selectChapter /
  // 四元组比对），门面独占正文与完整配置终检。
  const recheckChapter = async (): Promise<void> => {
    if (deps.readProjectPath() !== projectPath) {
      throw new Error("context-inspect 拒绝：项目在回读期间发生变化，请重跑")
    }
    const after = await deps.listChapters(projectPath)
    // 最后的目录读取也会 await；该期间切换项目仍须拒绝。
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
function resolveMechanicalGateWorkflowHint(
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

/**
 * 处理一条桥请求。除 `handleStateRequest` 的同步分支外全部只读。
 *
 * @throws 不会抛出——所有异常都转成 `{ok:false, error}`。
 */
export async function handleStateRequest(
  payload: StateRequestPayload,
  deps: StateBridgeDeps = defaultDeps,
): Promise<StateResponse> {
  try {
    if (!payload || typeof payload.id !== "string" || payload.id.length === 0) {
      return { ok: false, error: "请求缺少 id" }
    }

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
        if (!key) {
          return { ok: false, error: "op=set 需要 key" }
        }
        // 凭据类永不经桥写入（C-009）。它们本来就不在 catalog 里，这里单独拦一道
        // 是为了给出**说清原因**的错误，而不是笼统的「键未登记」。
        if (SECRET_REF_CATEGORIES.some((c) => c.key === key)) {
          return {
            ok: false,
            error: `凭据类设置不允许外部写入（C-009）：${key}。请在应用界面内修改。`,
          }
        }
        const entry = SETTINGS_BY_KEY.get(key)
        if (!entry) {
          return { ok: false, error: `键未登记，拒绝访问: ${key}` }
        }
        if (entry.scope !== "write") {
          return { ok: false, error: `${key} 是只读键，不允许写入` }
        }
        if (payload.value === undefined) {
          return { ok: false, error: "op=set 需要 value" }
        }
        try {
          validateValue(entry, payload.value)
        } catch (e) {
          // 校验失败是**调用方错误**，不是内部异常：原样把原因回上去。
          if (e instanceof SettingsValidationError) {
            return { ok: false, error: e.message }
          }
          throw e
        }
        const before = deps.readSetting(key)
        const after = await deps.writeSetting(key, payload.value)
        return { ok: true, value: { key, storage: entry.storage, before, after } }
      }

      case "get": {
        const key = payload.key
        if (!key) {
          return { ok: false, error: "op=get 需要 key" }
        }
        if (!isBridgeAllowedKey(key)) {
          return { ok: false, error: `键未登记，拒绝访问: ${key}` }
        }
        const entry = SETTINGS_BY_KEY.get(key)
        if (!entry) {
          // 理论上不可达（isBridgeAllowedKey 已查过），保留以便白名单实现变更时不静默。
          return { ok: false, error: `键未登记，拒绝访问: ${key}` }
        }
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

      case "project": {
        const projectPath = requireProjectPath(deps)
        return { ok: true, value: { projectPath } }
      }

      case "project-activate": {
        const params = payload.params ?? {}
        const rawPath =
          typeof payload.path === "string"
            ? payload.path
            : typeof params.path === "string"
              ? params.path
              : ""
        const trimmedPath = rawPath.trim()
        if (!trimmedPath) {
          return { ok: false, error: "op=project-activate 需要非空 path" }
        }
        if (
          trimmedPath.includes("\0") ||
          /[\r\n]/.test(trimmedPath) ||
          trimmedPath.split(/[\\/]/).includes("..")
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
        const runner =
          deps.activateProject ?? ((arg) => defaultActivateProject(arg))
        const value = await runner({
          path: trimmedPath,
          ...(name !== undefined ? { name } : {}),
          mode: rawMode,
        })
        return { ok: true, value }
      }

      case "project-state": {
        const projectPath = requireProjectPath(deps)
        // status.json 尚未生成时 `loadNovelSessionStatus` 返回 null（既有降级语义）。
        // 这是「项目已打开但还没开始写作」，与「未打开项目」是两件事，不能混报错。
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
        if (!selector) {
          return { ok: false, error: "chapter-read 需要章节序号或文件名（path）" }
        }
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

      case "pipeline-start": {
        // 不 requireProjectPath：起任务前要给出的错误比"未打开项目"更具体
        // （缺 userRequest / 缺模型配置），让 startPipeline 自己判。
        const params = payload.params ?? {}
        const started = deps.startPipeline(params) as
          | { ok: true; taskId: string; stage: string }
          | { ok: false; error: string }
        if (!started.ok) return { ok: false, error: started.error }
        return { ok: true, value: started }
      }

      case "pipeline-start-batch": {
        // 与单章同一条校验链：任何一章的配置/参数不过，整批都不启动。
        const params = payload.params ?? {}
        const started = deps.startPipelineBatch(params) as
          | { ok: true; tasks: unknown[]; started: number }
          | { ok: false; error: string }
        if (!started.ok) return { ok: false, error: started.error }
        return { ok: true, value: started }
      }

      case "director-advance": {
        const params = payload.params ?? {}
        const started = deps.startDirectorAdvance(params) as
          | { ok: true; taskId: string; stage: string }
          | { ok: false; error: string }
        if (!started.ok) return { ok: false, error: started.error }
        return { ok: true, value: started }
      }

      case "outline-generate": {
        const params = payload.params ?? {}
        const started = deps.startOutlineGeneration(params) as
          | { ok: true; taskId: string; stage: string }
          | { ok: false; error: string }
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
        return { ok: true, value: snapshot }
      }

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
              ? `草稿 ${draftId} 已写入待审区（非正式章节）。下一步请调用 gate.check_mechanical（draftId="${draftId}", detailLevel="compact"）完成零 LLM 机械预检；需经用户在应用内审阅采纳才会回填正式正文与记忆。`
              : '草稿已写入待审区（非正式章节）。下一步请调用 gate.check_mechanical（detailLevel="compact"）完成零 LLM 机械预检；需经用户在应用内审阅采纳才会回填正式正文与记忆。')
          return { ok: true, value: { ...record, workflowHint } }
        }
        return { ok: true, value: result }
      }

      case "draft-list": {
        const projectPath = requireProjectPath(deps)
        const listFn = deps.listDrafts ?? defaultDeps.listDrafts!
        const drafts = await listFn(projectPath)
        const sorted = [...drafts].sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
        return {
          ok: true,
          value: {
            projectPath,
            total: sorted.length,
            drafts: sorted.map((draft) => summarizeDraftMetadata(projectPath, draft)),
          },
        }
      }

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
        if (!draftId) {
          return { ok: false, error: "draft-read 需要 params.draftId" }
        }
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

        // 严格只从已枚举草稿列表中匹配 id，杜绝任意路径拼接读取
        const listFn = deps.listDrafts ?? defaultDeps.listDrafts!
        const drafts = await listFn(projectPath)
        const matched = drafts.find((d) => d.id === draftId)
        if (!matched) {
          return { ok: false, error: `找不到草稿：${draftId}` }
        }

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

      case "rules-get": {
        const projectPath = requireProjectPath(deps)
        const params = payload.params ?? {}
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

      case "gate-check-mechanical": {
        const projectPath = requireProjectPath(deps)
        const params = payload.params ?? {}
        const hasDraftId = params.draftId !== undefined && params.draftId !== null
        const hasChapter = params.chapter !== undefined && params.chapter !== null
        const hasText = params.text !== undefined && params.text !== null
        const targetCount = (hasDraftId ? 1 : 0) + (hasChapter ? 1 : 0) + (hasText ? 1 : 0)
        if (targetCount === 0) {
          return { ok: false, error: "gate-check-mechanical 需要 draftId / chapter / text 三者之一" }
        }
        if (targetCount > 1) {
          return { ok: false, error: "gate-check-mechanical 的 draftId / chapter / text 只能提供其一（严格 1-of-3）" }
        }

        let detailLevel: MechanicalGateDetailLevel = "full"
        if (params.detailLevel !== undefined && params.detailLevel !== null) {
          if (params.detailLevel !== "compact" && params.detailLevel !== "full") {
            return { ok: false, error: "gate-check-mechanical 的 detailLevel 只接受 compact | full" }
          }
          detailLevel = params.detailLevel
        }

        let explicitChapterNumber: number | undefined
        if (params.chapterNumber !== undefined && params.chapterNumber !== null) {
          if (
            typeof params.chapterNumber !== "number"
            || !Number.isInteger(params.chapterNumber)
            || params.chapterNumber < 1
          ) {
            return { ok: false, error: "gate-check-mechanical 的 chapterNumber 必须是 >= 1 的整数" }
          }
          explicitChapterNumber = params.chapterNumber
        }

        let genre: string | undefined
        if (params.genre !== undefined && params.genre !== null) {
          if (typeof params.genre !== "string") {
            return { ok: false, error: "gate-check-mechanical 的 genre 必须是字符串" }
          }
          genre = params.genre.trim() || undefined
        }

        let resolvedText = ""
        let resolvedChapterNumber = explicitChapterNumber
        let target: Record<string, unknown>

        if (hasDraftId) {
          if (typeof params.draftId !== "string" || !DRAFT_ID_PATTERN.test(params.draftId.trim())) {
            return { ok: false, error: `gate-check-mechanical 的 draftId 非法：${String(params.draftId)}` }
          }
          const draftId = params.draftId.trim()
          const listFn = deps.listDrafts ?? defaultDeps.listDrafts!
          const drafts = await listFn(projectPath)
          const matched = drafts.find((d) => d.id === draftId)
          if (!matched) {
            return { ok: false, error: `找不到草稿：${draftId}` }
          }
          resolvedText = matched.content
          if (resolvedText.length > MAX_MECHANICAL_GATE_TEXT_CHARS) {
            return {
              ok: false,
              error: `待检文本长度超过上限（${resolvedText.length} > ${MAX_MECHANICAL_GATE_TEXT_CHARS}）`,
            }
          }
          resolvedChapterNumber = explicitChapterNumber ?? readDraftChapterNumber(matched.chapterName)
          target = { kind: "draft", draftId: matched.id, chapterName: matched.chapterName }
        } else if (hasChapter) {
          let selector: string
          if (typeof params.chapter === "string") {
            selector = params.chapter
          } else if (typeof params.chapter === "number" && Number.isInteger(params.chapter) && params.chapter >= 1) {
            selector = String(params.chapter)
          } else {
            return { ok: false, error: "gate-check-mechanical 的 chapter 必须是章节序号或文件名" }
          }
          const chapters = await deps.listChapters(projectPath)
          if (chapters.length === 0) {
            return { ok: false, error: `项目下没有章节文件：${projectPath}/wiki/chapters` }
          }
          const selected = selectChapter(chapters, selector)
          resolvedText = await deps.readFileText(selected.path)
          if (resolvedText.length > MAX_MECHANICAL_GATE_TEXT_CHARS) {
            return {
              ok: false,
              error: `待检文本长度超过上限（${resolvedText.length} > ${MAX_MECHANICAL_GATE_TEXT_CHARS}）`,
            }
          }
          resolvedChapterNumber = explicitChapterNumber ?? selected.number
          target = { kind: "chapter", index: selected.index, number: selected.number, name: selected.name, path: selected.path }
        } else {
          if (typeof params.text !== "string" || params.text.trim().length === 0) {
            return { ok: false, error: "gate-check-mechanical 的 text 必须是非空字符串" }
          }
          if (params.text.length > MAX_MECHANICAL_GATE_TEXT_CHARS) {
            return {
              ok: false,
              error: `待检文本长度超过上限（${params.text.length} > ${MAX_MECHANICAL_GATE_TEXT_CHARS}）`,
            }
          }
          resolvedText = params.text
          target = { kind: "text", chars: resolvedText.length }
        }

        const gateRunner =
          deps.runMechanicalGate
          ?? ((input: MechanicalGateInput) => runMechanicalGateForMcp(input, { readFileText: deps.readFileText }))
        const report = await gateRunner({
          projectPath,
          text: resolvedText,
          chapterNumber: resolvedChapterNumber,
          genre,
          detailLevel,
        })
        const workflowHint = resolveMechanicalGateWorkflowHint(report, detailLevel)
        return { ok: true, value: { ...report, target, workflowHint } }
      }

      case "formal-path": {
        const projectPath = requireProjectPath(deps)
        const kind = payload.params?.kind
        if (kind !== "chapter" && kind !== "memory") {
          return { ok: false, error: "op=formal-path 需要 params.kind = chapter | memory" }
        }
        return { ok: true, value: deps.resolveFormalPath(projectPath, payload.params ?? {}) }
      }

      case "context-inspect": {
        // 章节解析走既有 `chapter-list` 语义：只接受 1 起序号或精确文件名，
        // 不开放任意路径读取。参数（task/dimension/分页/开关）由
        // `context-inspection.ts` 自行校验，桥不解释。
        const prepared = await prepareContextInspect(payload, deps)
        // 拿到 value 之后不再追加目录 await：终检顺序统一由门面持有。
        const value = await deps.inspectContext(prepared)
        return { ok: true, value }
      }

      case "context-inspect-start": {
        // 慢链路（真实检索网络 / 大项目首次构建）可能超过状态桥 15s 兜底；
        // 先同步校验项目与章身份，再登记异步任务立即返回 jobId 供 Rust 轮询。
        const prepared = await prepareContextInspect(payload, deps)
        if ([...inspectJobs.values()].filter(job => job.status === "running").length >= MAX_INSPECT_JOBS) {
          return { ok: false, error: "在途 context.inspect 任务已达上限，请稍后重试" }
        }
        const jobId = nextInspectJobId("inspect")
        const startedAt = Date.now()
        inspectJobs.set(jobId, { kind: "inspect", status: "running", startedAt })
        pruneInspectJobsIfNeeded()
        void (async () => deps.inspectContext(prepared))()
          .then((value) => {
            inspectJobs.set(jobId, { kind: "inspect", status: "done", startedAt, finishedAt: Date.now(), value })
          })
          .catch((err: unknown) => {
            const error = err instanceof Error ? err.message : String(err)
            inspectJobs.set(jobId, { kind: "inspect", status: "failed", startedAt, finishedAt: Date.now(), error })
          })
        return { ok: true, value: { status: "running", jobId } }
      }

      case "context-inspect-poll": {
        const jobId = typeof payload.params?.jobId === "string" ? payload.params.jobId : ""
        if (!jobId) {
          return { ok: false, error: "op=context-inspect-poll 需要 params.jobId" }
        }
        const entry = inspectJobs.get(jobId)
        if (!entry) {
          return { ok: false, error: `未知 context-inspect 任务：${jobId}（任务不存在、已被清理或前端已重载）` }
        }
        if (entry.kind !== "inspect") {
          return { ok: false, error: `任务类型不匹配：${jobId} 不是 context-inspect 任务` }
        }
        if (entry.status === "running") {
          return { ok: true, value: { status: "running", jobId } }
        }
        if (entry.status === "done") {
          return { ok: true, value: { status: "done", jobId, value: entry.value } }
        }
        return { ok: true, value: { status: "failed", jobId, error: entry.error } }
      }

      case "context-prepare-start": {
        const projectPath = requireProjectPath(deps)
        const params = payload.params ?? {}
        normalizePrepareWriteContextParams(params)
        if ([...inspectJobs.values()].filter(job => job.status === "running").length >= MAX_INSPECT_JOBS) {
          return { ok: false, error: "在途 context.prepare_write 任务已达上限，请稍后重试" }
        }
        const jobId = nextInspectJobId("prepare")
        const startedAt = Date.now()
        inspectJobs.set(jobId, { kind: "prepare", status: "running", startedAt })
        pruneInspectJobsIfNeeded()
        const prepareFn =
          deps.prepareWriteContext
          ?? ((pp: string, p: Record<string, unknown>) =>
            runPrepareWriteContext(pp, p, {
              readProjectPath: deps.readProjectPath,
              listChapters: deps.listChapters,
              listDrafts: deps.listDrafts ?? defaultDeps.listDrafts!,
            }))
        void (async () => prepareFn(projectPath, params))()
          .then((value) => {
            inspectJobs.set(jobId, { kind: "prepare", status: "done", startedAt, finishedAt: Date.now(), value })
          })
          .catch((err: unknown) => {
            const error = err instanceof Error ? err.message : String(err)
            inspectJobs.set(jobId, { kind: "prepare", status: "failed", startedAt, finishedAt: Date.now(), error })
          })
        return { ok: true, value: { status: "running", jobId } }
      }

      case "context-prepare-poll": {
        const jobId = typeof payload.params?.jobId === "string" ? payload.params.jobId : ""
        if (!jobId) {
          return { ok: false, error: "op=context-prepare-poll 需要 params.jobId" }
        }
        const entry = inspectJobs.get(jobId)
        if (!entry) {
          return { ok: false, error: `未知 context-prepare 任务：${jobId}（任务不存在、已被清理或前端已重载）` }
        }
        if (entry.kind !== "prepare") {
          return { ok: false, error: `任务类型不匹配：${jobId} 不是 context-prepare 任务` }
        }
        if (entry.status === "running") {
          return { ok: true, value: { status: "running", jobId } }
        }
        if (entry.status === "done") {
          return { ok: true, value: { status: "done", jobId, value: entry.value } }
        }
        return { ok: true, value: { status: "failed", jobId, error: entry.error } }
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
        const value = await runDirectorCheckReadOnly(projectPath, deps.directorCheckDeps)
        return { ok: true, value }
      }

      case "outline-write": {
        const projectPath = requireProjectPath(deps)
        const value = await executeOutlineWrite(projectPath, payload.params ?? {}, deps)
        return { ok: true, value }
      }

      case "workflow-next": {
        const projectPath = requireProjectPath(deps)
        const params = payload.params ?? {}
        const runner =
          deps.workflowNext
          ?? ((pp: string, p: Record<string, unknown>) =>
            runWorkflowNext(pp, p, {
              loadStatus: async (path) => (await deps.loadStatus(path)) as NovelSessionStatus | null,
              listChapters: deps.listChapters,
              listDrafts: deps.listDrafts ?? defaultDeps.listDrafts!,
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
        const value = await runner(projectPath, params)
        return { ok: true, value }
      }

      case "draft-patch": {
        const projectPath = requireProjectPath(deps)
        const params = payload.params ?? {}
        const runner =
          deps.draftPatch
          ?? ((pp: string, p: Record<string, unknown>) =>
            runDraftPatch(pp, p, {
              listDrafts: deps.listDrafts ?? defaultDeps.listDrafts!,
            }))
        const value = await runner(projectPath, params)
        deps.onDraftWritten?.()
        return { ok: true, value }
      }

      case "draft-record-review": {
        const projectPath = requireProjectPath(deps)
        const rawParams = payload.params ?? {}
        const callerProfile =
          typeof rawParams._trustedCallerProfile === "string"
            ? rawParams._trustedCallerProfile
            : undefined
        const cleanParams: Record<string, unknown> = { ...rawParams }
        delete cleanParams._trustedCallerProfile
        const runner =
          deps.draftRecordReview
          ?? ((pp: string, p: Record<string, unknown>) =>
            runDraftRecordReview(pp, p, {
              listDrafts: deps.listDrafts ?? defaultDeps.listDrafts!,
              ...(callerProfile !== undefined ? { callerProfile } : {}),
              recordAdoptionGate: recordDraftAdoptionGate,
            }))
        const value = await runner(projectPath, cleanParams)
        deps.onDraftWritten?.()
        return { ok: true, value }
      }

      case "foreshadowing-list": {
        const projectPath = requireProjectPath(deps)
        const params = payload.params ?? {}
        const runner =
          deps.foreshadowingList
          ?? ((pp: string, p: Record<string, unknown>) => runForeshadowingList(pp, p))
        const value = await runner(projectPath, params)
        return { ok: true, value }
      }

      case "character-read": {
        const projectPath = requireProjectPath(deps)
        const params = payload.params ?? {}
        const runner =
          deps.characterRead
          ?? ((pp: string, p: Record<string, unknown>) =>
            runCharacterRead(pp, p, {
              readFileText: deps.readFileText,
            }))
        const value = await runner(projectPath, params)
        return { ok: true, value }
      }

      case "outline-read": {
        const projectPath = requireProjectPath(deps)
        const params = payload.params ?? {}
        const runner =
          deps.outlineRead
          ?? ((pp: string, p: Record<string, unknown>) =>
            runOutlineRead(pp, p, {
              readFileText: deps.readFileText,
            }))
        const value = await runner(projectPath, params)
        return { ok: true, value }
      }

      case "style-exemplars": {
        const projectPath = requireProjectPath(deps)
        const params = payload.params ?? {}
        const runner =
          deps.styleExemplars
          ?? ((pp: string, p: Record<string, unknown>) => runStyleExemplars(pp, p))
        const value = await runner(projectPath, params)
        return { ok: true, value }
      }

      case "chapter-search": {
        const projectPath = requireProjectPath(deps)
        const params = payload.params ?? {}
        const runner =
          deps.chapterSearch
          ?? ((pp: string, p: Record<string, unknown>) =>
            runChapterSearch(pp, p, {
              listChapters: deps.listChapters,
              listDrafts: deps.listDrafts ?? defaultDeps.listDrafts!,
              readFileText: deps.readFileText,
            }))
        const value = await runner(projectPath, params)
        return { ok: true, value }
      }

      case "draft-diff": {
        const projectPath = requireProjectPath(deps)
        const params = payload.params ?? {}
        const runner =
          deps.draftDiff
          ?? ((pp: string, p: Record<string, unknown>) =>
            runDraftDiff(pp, p, {
              listDrafts: deps.listDrafts ?? defaultDeps.listDrafts!,
              listChapters: deps.listChapters,
              readFileText: deps.readFileText,
            }))
        const value = await runner(projectPath, params)
        return { ok: true, value }
      }

      case "audit-longform-health": {
        const projectPath = requireProjectPath(deps)
        const params = payload.params ?? {}
        const runner =
          deps.auditLongformHealth
          ?? ((pp: string, p: Record<string, unknown>) =>
            runAuditLongformHealth(pp, p, {
              loadStatus: async (path) => (await deps.loadStatus(path)) as NovelSessionStatus | null,
              listDrafts: deps.listDrafts ?? defaultDeps.listDrafts!,
              listChapters: deps.listChapters,
            }))
        const value = await runner(projectPath, params)
        return { ok: true, value }
      }

      case "skills-list": {
        const projectPath = requireProjectPath(deps)
        const params = payload.params ?? {}
        const runner =
          deps.skillsList
          ?? ((pp: string, p: Record<string, unknown>) =>
            runSkillsList(pp, p, {
              readFileText: deps.readFileText,
            }))
        const value = await runner(projectPath, params)
        return { ok: true, value }
      }

      case "skills-get": {
        const projectPath = requireProjectPath(deps)
        const params = payload.params ?? {}
        const runner =
          deps.skillsGet
          ?? ((pp: string, p: Record<string, unknown>) =>
            runSkillsGet(pp, p, {
              readFileText: deps.readFileText,
            }))
        const value = await runner(projectPath, params)
        return { ok: true, value }
      }

      case "deduction-list": {
        const projectPath = requireProjectPath(deps)
        const params = payload.params ?? {}
        const runner =
          deps.deductionList
          ?? ((pp: string, p: Record<string, unknown>) =>
            listSimulations(pp, p, {
              readFileText: deps.readFileText,
              listDirectory: deps.listDirectory,
            }))
        const value = await runner(projectPath, params)
        return { ok: true, value }
      }

      case "deduction-read": {
        const projectPath = requireProjectPath(deps)
        const params = payload.params ?? {}
        const runner =
          deps.deductionRead
          ?? ((pp: string, p: Record<string, unknown>) =>
            readSimulation(pp, p, {
              readFileText: deps.readFileText,
              listDirectory: deps.listDirectory,
            }))
        const value = await runner(projectPath, params)
        return { ok: true, value }
      }

      case "director-upsert-world": {
        const projectPath = requireProjectPath(deps)
        const params = payload.params ?? {}
        const runner =
          deps.directorUpsertWorld
          ?? ((pp: string, p: Record<string, unknown>) => runDirectorUpsertWorld(pp, p))
        const value = await runner(projectPath, params)
        deps.onDraftWritten?.()
        return { ok: true, value }
      }

      case "director-commit-phase": {
        const projectPath = requireProjectPath(deps)
        const params = payload.params ?? {}
        const runner =
          deps.directorCommitPhase
          ?? ((pp: string, p: Record<string, unknown>) =>
            runDirectorCommitPhase(pp, p, {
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
        const value = await runner(projectPath, params)
        deps.onDraftWritten?.()
        return { ok: true, value }
      }

      case "rules-upsert-book-rules": {
        const projectPath = requireProjectPath(deps)
        const params = payload.params ?? {}
        const runner =
          deps.rulesUpsertBookRules
          ?? ((pp: string, p: Record<string, unknown>) => runRulesUpsertBookRules(pp, p))
        const value = await runner(projectPath, params)
        deps.onDraftWritten?.()
        return { ok: true, value }
      }

      case "compass-update": {
        const projectPath = requireProjectPath(deps)
        const params = payload.params ?? {}
        const runner =
          deps.compassUpdate
          ?? ((pp: string, p: Record<string, unknown>) => runCompassUpdate(pp, p))
        const value = await runner(projectPath, params)
        deps.onDraftWritten?.()
        return { ok: true, value }
      }

      case "foreshadowing-upsert": {
        const projectPath = requireProjectPath(deps)
        const params = payload.params ?? {}
        const runner =
          deps.foreshadowingUpsert
          ?? ((pp: string, p: Record<string, unknown>) => runForeshadowingUpsert(pp, p))
        const value = await runner(projectPath, params)
        deps.onDraftWritten?.()
        return { ok: true, value }
      }

      case "subplot-upsert": {
        const projectPath = requireProjectPath(deps)
        const params = payload.params ?? {}
        const runner =
          deps.subplotUpsert
          ?? ((pp: string, p: Record<string, unknown>) => runSubplotUpsert(pp, p))
        const value = await runner(projectPath, params)
        deps.onDraftWritten?.()
        return { ok: true, value }
      }

      case "workflow-settle-arc": {
        const projectPath = requireProjectPath(deps)
        const params = payload.params ?? {}
        const runner =
          deps.workflowSettleArc
          ?? ((pp: string, p: Record<string, unknown>) => runWorkflowSettleArc(pp, p))
        const value = await runner(projectPath, params)
        deps.onDraftWritten?.()
        return { ok: true, value }
      }

      default:
        return { ok: false, error: `不支持的 op: ${String(payload.op)}` }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, error: message }
  }
}

/**
 * 安装状态桥监听器。应用启动时调用一次，返回卸载函数。
 *
 * 返回的 `UnlistenFn` 必须被调用（组件/模块卸载时），否则监听器泄漏：
 * 热重载会累积多个监听器，同一条请求被处理多次、回多个响应。
 */
export async function installStateBridge(): Promise<UnlistenFn> {
  return listen<StateRequestPayload>(STATE_REQUEST_EVENT, async (event) => {
    const payload = event.payload
    const response = await handleStateRequest(payload)
    try {
      // 命令名写成字面量，不抽常量：`ipc-surface-contract.spec.ts` 的注册面/调用面
      // 对账只认调用点的字面量，抽成常量会让 `mcp_state_respond` 看起来"注册了
      // 但没人调用"（纯攻击面），并把这个文件变成对账盲区。与 Rust 侧
      // `mcp_server::mcp_state_respond` 必须一致。
      await invoke("mcp_state_respond", {
        id: payload?.id ?? "",
        ok: response.ok,
        value: response.value ?? null,
        error: response.error ?? null,
      })
    } catch (error) {
      // 回传失败无处可报（Rust 侧会超时）。至少在控制台留下痕迹，
      // 否则这类故障会表现为"偶发 5s 超时"而无任何线索。
      console.error("[mcp-state-bridge] 回传响应失败", error)
    }
  })
}
