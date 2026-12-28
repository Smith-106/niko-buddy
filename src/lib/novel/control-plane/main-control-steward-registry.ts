// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 主控总管家 16 个核心视图穷举覆盖注册表与 `ui_navigate` 工具（Wave 0 + Wave 3 守卫，兼容旧视图别名重定向）。
 *
 * 编译期守卫：`STEWARD_VIEW_CAPABILITY_MAP` 使用 `Record<AppActiveView, StewardViewCapability>`，
 * 未来 App 新增任何 `AppActiveView` 若未在总管注册表中登记其主控操作能力，TypeScript 将直接报错，
 * 从机制上消灭「新增页面却无法被主控接管」的孤岛问题。
 */

import type { Tool } from "@/lib/agent/types"
import type { AppActiveView } from "@/types/app-config"
import { resolveCanonicalView, type CanonicalViewResolution, type SkillLibrarySubTab } from "@/lib/canonical-view"
import { isPathInside, normalizeLexicalPath, normalizePath } from "@/lib/path-utils"
import { toErrorMessage } from "@/lib/utils"
import { getWikiStorePort } from "../host-port"
import { formatMainControlMcpOutput } from "./main-control-mcp-tools-shared"

export type StewardDomainId =
  | "writing"
  | "planning"
  | "world"
  | "character"
  | "review"
  | "creative"
  | "ops"
  | "navigation"

export interface StewardViewCapability {
  view: AppActiveView
  label: string
  domain: StewardDomainId
  primaryTool: string
  actions: readonly string[]
  navigable: boolean
  summary: string
}

/**
 * 全应用 `AppActiveView` 穷举总管能力映射表（Epic #100 Tier 2.3 收编后的 16 个核心顶层视图）。
 */
export const STEWARD_VIEW_CAPABILITY_MAP: Readonly<Record<AppActiveView, StewardViewCapability>> =
  Object.freeze({
    // ── 开书与核心写作 ──────────────────────────────────────────────────────────
    workbench: {
      view: "workbench",
      label: "工作台",
      domain: "ops",
      primaryTool: "maintenance_ops_studio",
      actions: ["inspect_workbench_overview", "ui_navigate:open_view"],
      navigable: true,
      summary: "全书进度、字数节奏与下一步入口总览",
    },
    director: {
      view: "director",
      label: "开书导演",
      domain: "planning",
      primaryTool: "director_commit_phase",
      actions: ["director_upsert_world", "director_commit_phase", "compass_update", "rules_upsert_book_rules"],
      navigable: true,
      summary: "分阶段开书筹备、世界蓝图、罗盘与书规提交",
    },
    bookAnalysis: {
      view: "bookAnalysis",
      label: "拆文库",
      domain: "creative",
      primaryTool: "research_creative_studio",
      actions: [
        "list_book_analyses",
        "inspect_book_analysis",
        "read_book_analysis_chapters",
        "compare_book_analyses",
        "import_book_analysis_artifacts",
        "upsert_writing_style_preset",
        "start_book_analysis_job",
      ],
      navigable: true,
      summary: "参考书拆解、角色/文风提取与拆解记忆管理",
    },
    wiki: {
      view: "wiki",
      label: "章节库",
      domain: "writing",
      primaryTool: "write_chapter",
      actions: ["list_chapters", "read_chapter", "write_chapter", "run_chapter_workflow"],
      navigable: true,
      summary: "正文阅读、深章流水线起草与草稿区管理（严格 Draft-first）",
    },

    // ── 审改与质量门控 ──────────────────────────────────────────────────────────
    reviewCenter: {
      view: "reviewCenter",
      label: "审查中心",
      domain: "review",
      primaryTool: "review_impact_studio",
      actions: [
        "book_optimization_preflight",
        "list_book_optimization_drafts",
        "start_book_optimization_job",
        "get_job_status",
        "cancel_job",
        "score_chapter",
        "revise_chapter",
        "draft_record_review",
      ],
      navigable: true,
      summary: "单章六维审查、整书阈值返修抛光（Draft-first）与审稿记录",
    },

    // ── 设定资料与长篇台账 ──────────────────────────────────────────────────────
    sources: {
      view: "sources",
      label: "资料源",
      domain: "world",
      primaryTool: "world_studio",
      actions: ["list_sources", "read_source_file"],
      navigable: true,
      summary: "参考资料、大纲设定原稿与导入源文件浏览",
    },
    graph: {
      view: "graph",
      label: "小说图谱",
      domain: "world",
      primaryTool: "world_studio",
      actions: ["inspect_canon_graph", "canon_query"],
      navigable: true,
      summary: "人物/组织/地点/事件知识图谱与关系网络查询",
    },
    foreshadowingMap: {
      view: "foreshadowingMap",
      label: "伏笔看板",
      domain: "planning",
      primaryTool: "planning_studio",
      actions: ["foreshadowing_list", "foreshadowing_upsert", "inspect_foreshadowing_board"],
      navigable: true,
      summary: "伏笔埋设/推进/回收全生命周期追踪与债务告警",
    },
    stateLedger: {
      view: "stateLedger",
      label: "状态与物品",
      domain: "planning",
      primaryTool: "planning_studio",
      actions: ["inspect_state_ledger", "upsert_character_state"],
      navigable: true,
      summary: "角色境界、伤势、物品持有与认知状态台账",
    },
    soul: {
      view: "soul",
      label: "灵魂",
      domain: "character",
      primaryTool: "character_soul_studio",
      actions: [
        "list_auras",
        "get_aura",
        "upsert_custom_aura",
        "delete_custom_aura",
        "bind_character_aura",
        "unbind_character_aura",
        "inspect_character_states",
      ],
      navigable: true,
      summary: "角色灵魂人设光环、声音腔调与角色绑定治理",
    },
    canonEditor: {
      view: "canonEditor",
      label: "设定校正",
      domain: "world",
      primaryTool: "world_studio",
      actions: ["inspect_canon_graph", "upsert_canon_fact"],
      navigable: true,
      summary: "正典事实核对、设定条目编辑与冲突校正",
    },

    // ── 创作助手、备份导出与系统设置 ────────────────────────────────────────────
    antigravityAcp: {
      view: "antigravityAcp",
      label: "AI 写作助手 (ACP)",
      domain: "ops",
      primaryTool: "maintenance_ops_studio",
      actions: ["inspect_acp_status", "delegate_antigravity_subagent", "ui_navigate:open_view"],
      navigable: true,
      summary: "官方 Antigravity ACP 交互面板与受控子智能体委派",
    },
    backupExport: {
      view: "backupExport",
      label: "备份与导出",
      domain: "ops",
      primaryTool: "maintenance_ops_studio",
      actions: ["list_backups", "create_backup", "restore_backup", "inspect_export_readiness", "export_book"],
      navigable: true,
      summary: "项目备份创建、历史恢复（硬红线）与全格式书稿导出",
    },
    search: {
      view: "search",
      label: "剧情搜索",
      domain: "writing",
      primaryTool: "search_chapters",
      actions: ["search_chapters", "canon_query", "ui_navigate:open_view"],
      navigable: true,
      summary: "全书正文、记忆与正典语义/关键词混合检索",
    },
    settings: {
      view: "settings",
      label: "模型与写作设置",
      domain: "ops",
      primaryTool: "maintenance_ops_studio",
      actions: ["inspect_model_routes", "inspect_workflow_config", "update_workflow_config"],
      navigable: true,
      summary: "全局模型路由、技能库、写作参数与工作流设置（密钥永不回传）",
    },
    trash: {
      view: "trash",
      label: "回收站",
      domain: "ops",
      primaryTool: "maintenance_ops_studio",
      actions: ["inspect_storage_stats", "restore_trash_domain", "ui_navigate:open_view"],
      navigable: true,
      summary: "已软删除数据域检视、确认式恢复与页面导航",
    },
  })

export const ALL_STEWARD_COVERED_VIEWS: readonly AppActiveView[] = Object.freeze(
  Object.keys(STEWARD_VIEW_CAPABILITY_MAP) as AppActiveView[],
)

export function isValidStewardView(view: string): view is AppActiveView {
  return Object.prototype.hasOwnProperty.call(STEWARD_VIEW_CAPABILITY_MAP, view)
}

export interface UiNavigateToolDeps {
  getState?: () => {
    project: { path: string; name?: string } | null
    activeView?: AppActiveView
    activeSettingsCategory?: import("@/types/app-config").SettingsCategoryId | null
    selectedFile: string | null
    setActiveView: (view: AppActiveView) => void
    setActiveSettingsCategory?: (
      category: import("@/types/app-config").SettingsCategoryId | null,
    ) => void
    setSkillLibraryTab?: (tab: SkillLibrarySubTab) => void
    setSelectedFile: (path: string | null) => void
    bumpDataVersion: () => void
  }
}

const VALID_SETTINGS_CATEGORIES: ReadonlySet<string> = new Set([
  "llm",
  "rerank",
  "embedding",
  "network",
  "interface",
  "novel",
  "usage-guide",
  "maintenance",
  "data-management",
  "feedback",
  "contact-support",
  "changelog",
  "skill-library",
  "mcp",
  "external-control",
  "multimodal",
  "web-search",
  "output",
])

export function isValidSettingsCategory(
  category: string,
): category is import("@/types/app-config").SettingsCategoryId {
  return VALID_SETTINGS_CATEGORIES.has(category)
}

/** 解析主控导航目标视图（支持 16 个规范视图与 31 个旧视图别名重定向，未知视图 fail-closed 返回 null）。 */
export function resolveStewardNavigateTarget(rawView: string): CanonicalViewResolution | null {
  return resolveCanonicalView(rawView)
}

type UiNavigateStore = ReturnType<NonNullable<UiNavigateToolDeps["getState"]>>

function applyResolvedViewToStore(
  store: UiNavigateStore,
  resolved: CanonicalViewResolution | null,
  fallbackView: AppActiveView,
  explicitCategory?: import("@/types/app-config").SettingsCategoryId | null,
): {
  view: AppActiveView
  effectiveCategory: import("@/types/app-config").SettingsCategoryId | null
  skillLibraryTab: SkillLibrarySubTab | null
} {
  const view = resolved?.view ?? fallbackView
  const effectiveCategory =
    view === "settings" ? (explicitCategory ?? resolved?.settingsCategory ?? null) : null
  const skillLibraryTab = view === "settings" ? (resolved?.skillLibraryTab ?? null) : null
  store.setActiveView(view)
  if (effectiveCategory) {
    store.setActiveSettingsCategory?.(effectiveCategory)
  }
  if (skillLibraryTab) {
    store.setSkillLibraryTab?.(skillLibraryTab)
  }
  return { view, effectiveCategory, skillLibraryTab }
}

function executeUiNavigateOpenView(
  store: UiNavigateStore,
  params: Record<string, unknown>,
): string {
  const targetView = typeof params.view === "string" ? params.view.trim() : ""
  const resolved = targetView ? resolveCanonicalView(targetView) : null
  if (!resolved) {
    return `错误：未知视图「${targetView || "(空)"}」。请先调用 ui_navigate(action="list_views") 获取合法视图 ID。`
  }
  const rawCategory =
    typeof params.settingsCategory === "string" ? params.settingsCategory.trim() : ""
  const explicitCategory =
    rawCategory && isValidSettingsCategory(rawCategory) ? rawCategory : null
  if (rawCategory && !explicitCategory) {
    return `错误：未知设置分区「${rawCategory}」。`
  }
  const applied = applyResolvedViewToStore(store, resolved, resolved.view, explicitCategory)
  const cap = STEWARD_VIEW_CAPABILITY_MAP[applied.view]
  return formatMainControlMcpOutput({
    ok: true,
    navigatedTo: applied.view,
    ...(resolved.redirectedFrom ? { redirectedFrom: resolved.redirectedFrom } : {}),
    ...(applied.effectiveCategory ? { settingsCategory: applied.effectiveCategory } : {}),
    ...(applied.skillLibraryTab ? { skillLibraryTab: applied.skillLibraryTab } : {}),
    label: cap.label,
    primaryTool: cap.primaryTool,
    summary: cap.summary,
  })
}

function executeUiNavigateOpenFile(
  store: UiNavigateStore,
  projectPath: string,
  params: Record<string, unknown>,
): string {
  const rawFile = typeof params.filePath === "string" ? params.filePath.trim() : ""
  if (!rawFile) {
    return "错误：open_file 需要非空的 filePath 参数。"
  }
  const root = normalizeLexicalPath(store.project?.path || projectPath)
  if (!root) {
    return "错误：当前未打开有效项目目录，无法定位文件。"
  }
  const resolved =
    rawFile.startsWith("/") || /^[A-Za-z]:[\\/]/.test(rawFile)
      ? normalizeLexicalPath(rawFile)
      : normalizeLexicalPath(`${root}/${normalizePath(rawFile)}`)
  if (!resolved || (!isPathInside(resolved, root) && resolved !== root)) {
    return "错误：filePath 超出当前项目目录边界，已拒绝打开。"
  }
  store.setSelectedFile(resolved)
  const viewResolution =
    typeof params.view === "string" ? resolveCanonicalView(params.view.trim()) : null
  const applied = applyResolvedViewToStore(store, viewResolution, "wiki")
  return formatMainControlMcpOutput({
    ok: true,
    selectedFile: resolved,
    activeView: applied.view,
    ...(viewResolution?.redirectedFrom ? { redirectedFrom: viewResolution.redirectedFrom } : {}),
  })
}

/** 创建 `ui_navigate` 工具：支持在全部 16 个核心视图（含旧别名平滑重定向）之间安全跳转、定位文件与列举能力地图。 */
export function createUiNavigateTool(
  projectPath: string,
  deps?: UiNavigateToolDeps,
): Tool {
  const readStore = () => deps?.getState?.() ?? getWikiStorePort().getState()

  return {
    name: "ui_navigate",
    description:
      "应用视图总控导航工具（自动免确认）：用于在全部 16 个核心页面（兼容旧视图别名自动重定向）之间切换视图（open_view）、查询当前所在视图（get_current_view）、列出所有可接管视图及对应总管工具（list_views）、或定位打开项目内的指定文档（open_file）。",
    category: "action",
    permission: "auto",
    deferLoading: true,
    searchHints: ["视图切换", "页面导航", "定位文件", "navigate", "ui", "view", "open"],
    parameters: {
      action: {
        type: "string",
        description: "导航操作类型",
        enum: ["open_view", "get_current_view", "list_views", "open_file"],
        required: true,
      },
      view: {
        type: "string",
        description: "目标视图 ID（open_view 时必填，例如 sceneBeats / worldLibrary / reviewCenter / backupExport）",
      },
      filePath: {
        type: "string",
        description: "目标文件绝对路径或相对项目路径（open_file 时必填，须位于当前项目目录内）",
      },
      domain: {
        type: "string",
        description: "可选领域筛选（list_views 时生效：writing / planning / world / character / review / creative / ops / navigation）",
      },
      settingsCategory: {
        type: "string",
        description:
          "可选设置分区 ID（当 action=open_view 且 view=settings 时生效，例如 external-control / llm / interface / novel / mcp）",
      },
    },
    execute: async (params) => {
      try {
        const action = typeof params.action === "string" ? params.action.trim() : ""
        const store = readStore()

        if (action === "get_current_view") {
          const current = store.activeView ?? "antigravityAcp"
          const capability = isValidStewardView(current)
            ? STEWARD_VIEW_CAPABILITY_MAP[current]
            : undefined
          return formatMainControlMcpOutput({
            ok: true,
            activeView: current,
            selectedFile: store.selectedFile,
            projectPath: store.project?.path ?? projectPath,
            capability,
          })
        }

        if (action === "list_views") {
          const domainFilter = typeof params.domain === "string" ? params.domain.trim() : ""
          const entries = ALL_STEWARD_COVERED_VIEWS.map((v) => STEWARD_VIEW_CAPABILITY_MAP[v]).filter(
            (entry) => !domainFilter || entry.domain === domainFilter,
          )
          return formatMainControlMcpOutput({
            ok: true,
            totalViews: entries.length,
            views: entries.map((e) => ({
              view: e.view,
              label: e.label,
              domain: e.domain,
              primaryTool: e.primaryTool,
              actions: e.actions,
            })),
          })
        }

        if (action === "open_view") {
          return executeUiNavigateOpenView(store, params)
        }

        if (action === "open_file") {
          return executeUiNavigateOpenFile(store, projectPath, params)
        }

        return `错误：ui_navigate 不支持的 action「${action || "(空)"}」`
      } catch (err) {
        return `错误：ui_navigate 执行失败 - ${toErrorMessage(err)}`
      }
    },
  }
}
