// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * steward-bridge.ts — ACP 总管家 7 大域能力下沉至本地 MCP 的零 LLM / 受控桥接门面。
 *
 * 设计与安全硬约束：
 * 1. 100% 复用既有 `createMainControlStewardTools` 锚点逻辑，绝不在 `src/lib/novel/` 之外平行复制业务主链；
 * 2. 依赖边界严格遵循 ESLint `boundaries/dependencies`：仅经 `@/lib/novel/control-plane`、`@/lib/novel/de-ai`、
 *    `@/lib/novel/host-port` 与同目录 `./skills-read-tools` 导入；
 * 3. 读写 op 物理分离，所有 `hard_confirm` 破坏性操作（`delete_*`、`upsert_canon_fact`、`mode: "replace"`、
 *    整章 `beats` 覆写、整份 `calendar` 替换、`update_anti_ai_rule(operation="delete")`、`restore_*`、
 *    `clean_orphan_cache`、`update_model_route`、`toggle_mcp_server`）与内部 API LLM 作业全部 fail-closed 拦截；
 * 4. `review.list_anti_ai_rules` 走纯只读 `loadDeAiSkillConfigReadOnly`（0 写盘，避免触发懒迁移写盘）；
 * 5. `ops.diagnostics` 经 `redactSecretFields` 双重脱敏；
 * 6. `ui.navigate` 执行成功后派发轻量 `niko-buddy:steward-navigate` 事件，供 ACP 面板无缝联动回执展示；
 * 7. 所有导出名严禁使用写前缀（满足 `state-bridge.spec.ts` 导出卫生约束）。
 */

import type { Tool } from "@/lib/agent/types"
import {
  ALL_STEWARD_COVERED_VIEWS,
  STEWARD_VIEW_CAPABILITY_MAP,
  createMainControlStewardTools,
  isValidSettingsCategory,
  isValidStewardView,
  redactSecretFields,
  type MainControlStewardToolName,
} from "@/lib/novel/control-plane"
import {
  WEB_NOVEL_GENRES,
  getAllDeAiSkills,
  resolveAvailableDeAiSkills,
} from "@/lib/novel/de-ai"
import { isArchivedOutlinePath } from "@/lib/novel/context"
import { getOptionalWikiState } from "@/lib/novel/host-port"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  loadDeAiSkillConfigReadOnly,
  loadWritingSkillConfigReadOnly,
} from "./skills-read-tools"

export const STEWARD_NAVIGATE_EVENT = "niko-buddy:steward-navigate"

export const STEWARD_STATE_OPS = [
  "steward-planning-read",
  "steward-planning-write",
  "steward-world-read",
  "steward-world-write",
  "steward-character-read",
  "steward-character-write",
  "steward-review-read",
  "steward-review-write",
  "steward-creative-read",
  "steward-creative-write",
  "steward-ops-read",
  "steward-ops-write",
  "steward-ui-navigate",
] as const

export type StewardStateOp = (typeof STEWARD_STATE_OPS)[number]

const STEWARD_STATE_OP_SET: ReadonlySet<string> = new Set(STEWARD_STATE_OPS)

export function isStewardStateOp(op: string): op is StewardStateOp {
  return STEWARD_STATE_OP_SET.has(op)
}

export interface StewardNavigateReceipt {
  action: "open_view" | "open_file"
  view?: string
  settingsCategory?: string
  filePath?: string
  timestamp: number
}

export type StewardToolsOptions = Parameters<typeof createMainControlStewardTools>[1]

export interface StewardBridgeDeps {
  createStewardTools?: (
    projectPath: string,
    options?: StewardToolsOptions,
  ) => Tool[]
  readDeAiConfigReadOnly?: typeof loadDeAiSkillConfigReadOnly
  readWritingSkillConfigReadOnly?: typeof loadWritingSkillConfigReadOnly
  emitNavigateReceipt?: (receipt: StewardNavigateReceipt) => void
}

interface AllowedActionMapping {
  toolName: MainControlStewardToolName
  allowedActions: ReadonlySet<string>
}

const OP_ACTION_ALLOWLIST: Readonly<Record<StewardStateOp, AllowedActionMapping>> = {
  "steward-planning-read": {
    toolName: "planning_studio",
    allowedActions: new Set([
      "list_scene_beats",
      "list_storylines",
      "list_chronicle_events",
      "inspect_state_ledger",
    ]),
  },
  "steward-planning-write": {
    toolName: "planning_studio",
    allowedActions: new Set([
      "upsert_scene_beat",
      "upsert_storyline",
      "upsert_chronicle_event",
      "upsert_character_state",
      "upsert_emotional_arc",
      "upsert_resource_ledger",
    ]),
  },
  "steward-world-read": {
    toolName: "world_studio",
    allowedActions: new Set([
      "inspect_world",
      "list_knowledge_assets",
      "list_sources",
      "read_source_file",
      "list_genres_and_modes",
    ]),
  },
  "steward-world-write": {
    toolName: "world_studio",
    allowedActions: new Set([
      "upsert_world_section",
      "set_project_genre",
    ]),
  },
  "steward-character-read": {
    toolName: "character_soul_studio",
    allowedActions: new Set([
      "list_auras",
      "get_aura",
      "inspect_character_states",
    ]),
  },
  "steward-character-write": {
    toolName: "character_soul_studio",
    allowedActions: new Set([
      "upsert_custom_aura",
      "bind_character_aura",
      "unbind_character_aura",
    ]),
  },
  "steward-review-read": {
    toolName: "review_impact_studio",
    allowedActions: new Set([
      "analyze_revision_impact",
      "inspect_follow_up_queue",
      "inspect_memory_lint",
      "list_anti_ai_rules",
    ]),
  },
  "steward-review-write": {
    toolName: "review_impact_studio",
    allowedActions: new Set([
      "update_anti_ai_rule",
    ]),
  },
  "steward-creative-read": {
    toolName: "research_creative_studio",
    allowedActions: new Set([
      "list_book_analyses",
      "inspect_book_analysis",
      "read_book_analysis_chapters",
      "compare_book_analyses",
      "list_simulations",
      "get_simulation_detail",
      "inspect_creative_hub",
      "inspect_style_engine",
      "inspect_market_radar",
    ]),
  },
  "steward-creative-write": {
    toolName: "research_creative_studio",
    allowedActions: new Set([
      "upsert_simulation_framework",
      "update_style_config",
      "import_book_analysis_artifacts",
      "upsert_writing_style_preset",
    ]),
  },
  "steward-ops-read": {
    toolName: "maintenance_ops_studio",
    allowedActions: new Set([
      "inspect_workbench_overview",
      "inspect_status_dashboard",
      "inspect_export_readiness",
      "run_diagnostics",
      "list_backups",
      "list_views",
    ]),
  },
  "steward-ops-write": {
    toolName: "maintenance_ops_studio",
    allowedActions: new Set([
      "export_book",
      "create_backup",
    ]),
  },
  "steward-ui-navigate": {
    toolName: "ui_navigate",
    allowedActions: new Set([
      "open_view",
      "open_file",
    ]),
  },
}

const ALLOWED_ANTI_AI_WRITE_OPERATIONS: ReadonlySet<string> = new Set([
  "create",
  "update",
  "toggle",
  "set_default",
  "reset_builtin",
])

const ALLOWED_SOURCE_PREFIXES = [
  "sources/",
  "wiki/entities/",
  "wiki/outlines/",
  "QM/entities/",
  "QM/outlines/",
] as const
const ALLOWED_EXPORT_MODES: ReadonlySet<string> = new Set(["all", "range"])

function normalizeSafeRelativePath(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null
  const normalized = trimmed.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "")
  if (
    !normalized ||
    normalized.startsWith("/") ||
    normalized.endsWith("/") ||
    normalized.includes(":")
  ) {
    return null
  }
  const segments = normalized.split("/")
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return null
  }
  return normalized
}

function sanitizeExportBookParams(cleaned: Record<string, unknown>): void {
  if (cleaned.mode !== undefined) {
    const rawMode = typeof cleaned.mode === "string" ? cleaned.mode.trim().toLowerCase() : ""
    const normalizedMode = rawMode === "full" ? "all" : rawMode
    if (!ALLOWED_EXPORT_MODES.has(normalizedMode)) {
      throw new Error(`ops.export_book 拒绝不支持的导出模式「${rawMode || "(空)"}」（仅支持 all/range）`)
    }
    cleaned.mode = normalizedMode
  }
  if (cleaned.exportPath !== undefined) {
    const safeExportPath = normalizeSafeRelativePath(cleaned.exportPath)
    if (!safeExportPath || !safeExportPath.startsWith("exports/") || safeExportPath.length <= "exports/".length) {
      throw new Error(
        "ops.export_book 的 exportPath 必须位于项目 exports/ 沙箱目录内（例如 exports/book.md）",
      )
    }
    cleaned.exportPath = safeExportPath
  }
}

function sanitizeBackupCreateParams(cleaned: Record<string, unknown>): void {
  if (cleaned.reason === undefined) return
  if (typeof cleaned.reason !== "string") {
    throw new Error("ops.create_backup 的 reason 必须是字符串")
  }
  const trimmed = cleaned.reason.trim()
  if (/[\x00-\x1f\x7f]/.test(trimmed) || trimmed.length > 200) {
    throw new Error("ops.create_backup 的 reason 不得包含控制字符且长度须不超过 200 字符")
  }
  cleaned.reason = trimmed || "mcp-manual-backup"
}

function sanitizeSourceAndExportParams(
  op: StewardStateOp,
  action: string,
  cleaned: Record<string, unknown>,
): { maxChars?: number } {
  // 硬红线 6：world.read_source 统一将 relativePath 映射至 filePath 并严格限制于资料白名单目录
  if (op === "steward-world-read" && action === "read_source_file") {
    const safePath = normalizeSafeRelativePath(cleaned.relativePath ?? cleaned.filePath)
    if (
      !safePath ||
      !ALLOWED_SOURCE_PREFIXES.some(
        (prefix) => safePath.startsWith(prefix) && safePath.length > prefix.length,
      )
    ) {
      throw new Error(
        "world.read_source 路径非法（仅允许读取 sources/、wiki/entities/ 或 wiki/outlines/ 内的安全相对文件路径）",
      )
    }
    delete cleaned.relativePath
    cleaned.filePath = safePath
    const rawMaxChars = cleaned.maxChars
    delete cleaned.maxChars
    if (rawMaxChars !== undefined) {
      if (
        typeof rawMaxChars !== "number" ||
        !Number.isInteger(rawMaxChars) ||
        rawMaxChars < 200 ||
        rawMaxChars > 7500
      ) {
        throw new Error("world.read_source 的 maxChars 必须为 200–7500 之间的整数")
      }
      return { maxChars: rawMaxChars }
    }
  }

  // 硬红线 7：ops.export_book 归一化 mode="full"->"all" 并严格校验 exportPath 留在 exports/ 沙箱内
  if (op === "steward-ops-write" && action === "export_book") {
    sanitizeExportBookParams(cleaned)
  }

  // Issue #87：ops.create_backup 校验备注 reason 长度与安全字符（绝不允许控制字符）
  if (op === "steward-ops-write" && action === "create_backup") {
    sanitizeBackupCreateParams(cleaned)
  }

  return {}
}

function applyPostOutputFilters(
  op: StewardStateOp,
  action: string,
  parsed: unknown,
  rawParams: Record<string, unknown>,
  maxChars?: number,
): unknown {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return parsed
  }
  const rec = parsed as Record<string, unknown>

  if (op === "steward-world-read" && action === "read_source_file" && maxChars !== undefined) {
    if (typeof rec.content === "string" && rec.content.length > maxChars) {
      return {
        ...rec,
        content: rec.content.slice(0, maxChars),
        truncated: true,
      }
    }
  }

  if (op === "steward-creative-read" && action === "inspect_market_radar" && Array.isArray(rec.signals)) {
    const query = typeof rawParams.query === "string" ? rawParams.query.trim().toLowerCase() : ""
    const genre = typeof rawParams.genre === "string" ? rawParams.genre.trim().toLowerCase() : ""
    const limit =
      typeof rawParams.limit === "number" && Number.isInteger(rawParams.limit) && rawParams.limit > 0
        ? rawParams.limit
        : undefined
    if (query || genre || limit !== undefined) {
      const totalSignalCount =
        typeof rec.signalCount === "number" ? rec.signalCount : rec.signals.length
      let filtered = rec.signals.filter((item) => {
        const haystack =
          item && typeof item === "object"
            ? Object.values(item as Record<string, unknown>)
                .filter((v) => typeof v === "string")
                .join(" ")
                .toLowerCase()
            : String(item ?? "").toLowerCase()
        if (query && !haystack.includes(query)) return false
        if (genre && !haystack.includes(genre)) return false
        return true
      })
      if (limit !== undefined) {
        filtered = filtered.slice(0, limit)
      }
      return {
        ...rec,
        totalSignalCount,
        signalCount: filtered.length,
        signals: filtered,
      }
    }
  }

  return parsed
}

function requireNonEmptyAction(params: Record<string, unknown>, op: StewardStateOp): string {
  const action = typeof params.action === "string" ? params.action.trim() : ""
  if (!action) {
    throw new Error(`${op} 缺少必填字符串参数 action`)
  }
  const spec = OP_ACTION_ALLOWLIST[op]
  if (!spec.allowedActions.has(action)) {
    throw new Error(
      `${op} 拒绝未授权或高危动作「${action}」（删除/恢复/替换/内部 LLM 作业不得经外部 MCP 触发）`,
    )
  }
  return action
}

function sanitizeAndValidateParams(
  op: StewardStateOp,
  action: string,
  rawParams: Record<string, unknown>,
): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(rawParams)) {
    if (v !== undefined && v !== null) {
      cleaned[k] = v
    }
  }
  cleaned.action = action

  // 硬红线 1：planning.upsert_scene_beat 禁止传入整章 beats 数组覆写/清空（主控中属 hard_confirm）
  if (op === "steward-planning-write" && action === "upsert_scene_beat") {
    if ("beats" in cleaned) {
      throw new Error(
        "planning.upsert_scene_beat 仅支持单条细纲增量增改；整章 beats 覆写或清空属高危确认动作，请在应用 UI 中操作",
      )
    }
  }

  // 硬红线 2：planning.upsert_chronicle 禁止传入整份 calendar 替换（主控中属 hard_confirm）
  if (op === "steward-planning-write" && action === "upsert_chronicle_event") {
    if ("calendar" in cleaned) {
      throw new Error(
        "planning.upsert_chronicle 仅支持增量写入单条年表事件；替换整份历法配置属高危确认动作，请在应用 UI 中操作",
      )
    }
  }

  // 硬红线 3：world.upsert_section 禁止 mode="replace" 覆写整层世界设定
  if (op === "steward-world-write" && action === "upsert_world_section") {
    const mode = typeof cleaned.mode === "string" ? cleaned.mode.trim().toLowerCase() : "merge"
    if (mode !== "merge") {
      throw new Error(
        "world.upsert_section 仅支持安全增量合并（mode='merge'）；整层替换（mode='replace'）属高危确认动作，已被 MCP 拒绝",
      )
    }
    cleaned.mode = "merge"
  }

  // 硬红线 4：review.update_anti_ai_rule 严禁 operation="delete"
  if (op === "steward-review-write" && action === "update_anti_ai_rule") {
    const operation = typeof cleaned.operation === "string" ? cleaned.operation.trim() : "update"
    if (!ALLOWED_ANTI_AI_WRITE_OPERATIONS.has(operation)) {
      throw new Error(
        `review.update_anti_ai_rule 拒绝不支持或高危的 operation「${operation}」（删除规则须在应用 UI 人工确认）`,
      )
    }
    cleaned.operation = operation
  }

  // 硬红线 5：ui.navigate 校验合法视图名或非空路径
  if (op === "steward-ui-navigate") {
    validateStewardNavigateParams(action, cleaned)
  }

  // 硬红线 6（Wave B）：creative.upsert_simulation 拦截非法 frameworkId（路径穿越/分隔符）
  if (op === "steward-creative-write") {
    validateStewardCreativeWriteParams(action, cleaned)
  }

  // 注意：creative.upsert_style_engine 显式保留 enableStyleId === ""（语义为停用当前文风并置 null）。
  return cleaned
}

function validateSimulationHintArray(cleaned: Record<string, unknown>, field: "minefields" | "rhythmHints"): void {
  const raw = cleaned[field]
  if (raw === undefined) return
  if (!Array.isArray(raw) || raw.length > 30) {
    throw new Error(`creative.upsert_simulation 的 ${field} 必须是最多 30 项的字符串数组`)
  }
  const out: string[] = []
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i]
    if (typeof item !== "string" || !item.trim() || item.trim().length > 300) {
      throw new Error(`creative.upsert_simulation 的 ${field}[${i}] 必须是 1..300 字符的非空字符串`)
    }
    out.push(item.trim())
  }
  cleaned[field] = out
}

function validateStewardCreativeWriteParams(
  action: string,
  cleaned: Record<string, unknown>,
): void {
  if (action === "import_book_analysis_artifacts") {
    const bid = typeof cleaned.bookId === "string" ? cleaned.bookId.trim() : ""
    if (!bid || bid.includes("/") || bid.includes("\\") || bid.includes("..")) {
      throw new Error(
        "creative.import_book_analysis_artifacts 的 bookId 仅允许单层安全标识（禁止路径分隔符与 `..`）",
      )
    }
    cleaned.bookId = bid
    return
  }
  if (action !== "upsert_simulation_framework") {
    return
  }
  if (cleaned.frameworkId !== undefined) {
    const fw = typeof cleaned.frameworkId === "string" ? cleaned.frameworkId.trim() : ""
    if (!fw || fw.includes("/") || fw.includes("\\") || fw.includes("..")) {
      throw new Error(
        "creative.upsert_simulation 的 frameworkId 仅允许单层安全标识（禁止路径分隔符与 `..`）",
      )
    }
    cleaned.frameworkId = fw
  }
  validateSimulationHintArray(cleaned, "minefields")
  validateSimulationHintArray(cleaned, "rhythmHints")
}

function validateStewardNavigateParams(
  action: string,
  cleaned: Record<string, unknown>,
): void {
  if (action === "open_view") {
    const view = typeof cleaned.view === "string" ? cleaned.view.trim() : ""
    if (!view || !isValidStewardView(view)) {
      throw new Error(
        `ui.navigate(open_view) 收到未知或受限视图「${view || "(空)"}」；请先调用 ui.list_views 查询合法视图`,
      )
    }
    cleaned.view = view
    if (cleaned.settingsCategory !== undefined) {
      const rawCategory =
        typeof cleaned.settingsCategory === "string" ? cleaned.settingsCategory.trim() : ""
      if (!rawCategory) {
        delete cleaned.settingsCategory
      } else if (!isValidSettingsCategory(rawCategory)) {
        throw new Error(`ui.navigate(open_view) 收到未知设置分区「${rawCategory}」`)
      } else {
        cleaned.settingsCategory = rawCategory
      }
    }
  } else if (action === "open_file") {
    const safeFilePath = normalizeSafeRelativePath(cleaned.filePath)
    if (!safeFilePath) {
      throw new Error(
        "ui.navigate(open_file) 路径非法（仅允许项目内相对路径，禁止绝对路径、盘符、控制字符或 `..` 遍历）",
      )
    }
    cleaned.filePath = safeFilePath
  }
}

function parseStewardToolOutput(rawOutput: string, op: StewardStateOp, action: string): unknown {
  const trimmed = rawOutput.trim()
  if (!trimmed) {
    throw new Error(`${op}(${action}) 返回空响应`)
  }
  if (trimmed.startsWith("错误：") || trimmed.startsWith("Error:")) {
    throw new Error(trimmed)
  }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>
      if (rec.ok === false) {
        const reason =
          typeof rec.error === "string" && rec.error.trim()
            ? rec.error.trim()
            : typeof rec.message === "string" && rec.message.trim()
              ? rec.message.trim()
              : `${op}(${action}) 执行失败`
        throw new Error(reason)
      }
    }
    return parsed
  } catch (err) {
    if (err instanceof SyntaxError) {
      return { ok: true, action, message: trimmed }
    }
    throw err
  }
}

function defaultEmitNavigateReceipt(receipt: StewardNavigateReceipt): void {
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") {
    return
  }
  try {
    window.dispatchEvent(new CustomEvent<StewardNavigateReceipt>(STEWARD_NAVIGATE_EVENT, { detail: receipt }))
  } catch (err) {
    logger.warn("mcp:steward-bridge", "dispatch steward navigate event failed", {
      error: toErrorMessage(err),
    })
  }
}

async function runListAntiAiRulesReadOnly(
  projectPath: string,
  deps?: StewardBridgeDeps,
): Promise<Record<string, unknown>> {
  const loader = deps?.readDeAiConfigReadOnly ?? loadDeAiSkillConfigReadOnly
  const loaded = await loader(projectPath)
  const allSkills = getAllDeAiSkills(loaded.config)
  const available = resolveAvailableDeAiSkills(loaded.config)
  return {
    ok: true,
    action: "list_anti_ai_rules",
    source: loaded.source,
    corrupt: loaded.corrupt,
    defaultSkillId: loaded.config.defaultSkillId,
    disabledSkillIds: loaded.config.disabledSkillIds,
    availableCount: available.length,
    skills: allSkills.map((s) => ({
      id: s.id,
      name: s.name,
      source: s.source,
      enabled: !loaded.config.disabledSkillIds.includes(s.id),
      description: s.description,
      contentLength: s.content.length,
    })),
    builtInGenreBaselines: [...WEB_NOVEL_GENRES],
    meta: { readOnly: true, llmCalls: 0, diskWrites: 0 },
  }
}

function runListViewsReadOnly(params: Record<string, unknown>): Record<string, unknown> {
  const wikiState = getOptionalWikiState()
  const rawView = wikiState?.activeView
  const currentView = rawView && isValidStewardView(rawView) ? rawView : null
  const domainFilter = typeof params.domain === "string" ? params.domain.trim() : ""
  const entries = ALL_STEWARD_COVERED_VIEWS.map((view) => ({
    ...STEWARD_VIEW_CAPABILITY_MAP[view],
  }))
  const views = domainFilter ? entries.filter((entry) => entry.domain === domainFilter) : entries
  return {
    ok: true,
    action: "list_views",
    currentView,
    selectedFile: wikiState?.selectedFile ?? null,
    total: views.length,
    views,
    meta: { readOnly: true, llmCalls: 0, diskWrites: 0 },
  }
}

/**
 * 统一执行 ACP 总管家 MCP 桥接请求。
 *
 * 严格零内部 LLM 调用：构造总管工具时不注入 `llmConfig`，且白名单排除了所有 LLM 作业与 `hard_confirm` 破坏性动作。
 */
export async function runStewardBridgeRequest(
  op: StewardStateOp,
  projectPath: string,
  rawParams: Record<string, unknown> = {},
  deps?: StewardBridgeDeps,
): Promise<unknown> {
  const root = projectPath.trim()
  if (!root) {
    throw new Error("未打开项目：请先在应用中打开一个项目")
  }
  const action = requireNonEmptyAction(rawParams, op)
  const cleaned = sanitizeAndValidateParams(op, action, rawParams)
  const { maxChars } = sanitizeSourceAndExportParams(op, action, cleaned)

  // 只读特化 1：review.list_anti_ai_rules 严格零写盘（绝不调用带懒迁移写盘的 loadDeAiSkillConfig）
  if (op === "steward-review-read" && action === "list_anti_ai_rules") {
    return runListAntiAiRulesReadOnly(root, deps)
  }

  // 只读特化 2：ui.list_views 零导航副作用，返回当前视图 + 全部安全可导航视图目录
  if (op === "steward-ops-read" && action === "list_views") {
    return runListViewsReadOnly(cleaned)
  }

  const factory = deps?.createStewardTools ?? createMainControlStewardTools
  const readWritingSkills = deps?.readWritingSkillConfigReadOnly ?? loadWritingSkillConfigReadOnly
  // 零内部 API LLM 与只读零写盘硬隔离：
  // - 明确不传入 llmConfig，且关闭 projectLifecycle/antigravitySubagent 委派工具；
  // - 向 creative 域注入只读技能加载器，避免 creative.inspect_hub 触发惰性迁移写盘。
  const tools = factory(root, {
    autonomyMode: "high_autonomy",
    enableProjectLifecycleTools: false,
    enableAntigravitySubagentTool: false,
    deps: {
      creative: {
        loadUserSkillConfig: async (pp: string) => (await readWritingSkills(pp)).config,
      },
    },
  })
  const expectedToolName = OP_ACTION_ALLOWLIST[op].toolName
  const targetTool = tools.find((tool) => tool.name === expectedToolName)
  if (!targetTool) {
    throw new Error(`内部总管工具 ${expectedToolName} 未就绪`)
  }

  const rawOutput = await targetTool.execute(cleaned)
function annotateOutlineSourcesInStewardResult(
  op: StewardStateOp,
  action: string,
  parsed: unknown,
): unknown {
  if (op !== "steward-world-read" || action !== "list_sources") return parsed
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return parsed
  const rec = parsed as Record<string, unknown>
  const rawBuckets = rec.buckets
  if (!rawBuckets || typeof rawBuckets !== "object" || Array.isArray(rawBuckets)) return parsed
  const outlines = (rawBuckets as Record<string, unknown>)["wiki/outlines"]
  if (!Array.isArray(outlines)) return parsed
  const primaryOutlineFiles: string[] = []
  const archivedOutlineFiles: string[] = []
  for (const item of outlines) {
    if (typeof item !== "string") continue
    if (isArchivedOutlinePath(item)) archivedOutlineFiles.push(item)
    else primaryOutlineFiles.push(item)
  }
  return {
    ...rec,
    primaryOutlineFiles,
    archivedOutlineFiles,
    archivedOutlineCount: archivedOutlineFiles.length,
  }
}

  const parsed = annotateOutlineSourcesInStewardResult(
    op,
    action,
    applyPostOutputFilters(
      op,
      action,
      parseStewardToolOutput(rawOutput, op, action),
      rawParams,
      maxChars,
    ),
  )

  if (op === "steward-ops-read" && action === "run_diagnostics") {
    return redactSecretFields(parsed)
  }

  if (op === "steward-ui-navigate") {
    const emit = deps?.emitNavigateReceipt ?? defaultEmitNavigateReceipt
    emit({
      action: action as "open_view" | "open_file",
      ...(typeof cleaned.view === "string" ? { view: cleaned.view } : {}),
      ...(typeof cleaned.settingsCategory === "string"
        ? { settingsCategory: cleaned.settingsCategory }
        : {}),
      ...(typeof cleaned.filePath === "string" ? { filePath: cleaned.filePath } : {}),
      timestamp: Date.now(),
    })
  }

  return parsed
}
