// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 主控总管家 38+ 专项视图穷举覆盖注册表与 `ui_navigate` 工具（Wave 0 + Wave 3 守卫）。
 *
 * 编译期守卫：`STEWARD_VIEW_CAPABILITY_MAP` 使用 `Record<AppActiveView, StewardViewCapability>`，
 * 未来 App 新增任何 `AppActiveView` 若未在总管注册表中登记其主控操作能力，TypeScript 将直接报错，
 * 从机制上消灭「新增页面却无法被主控接管」的孤岛问题。
 */

import type { Tool } from "@/lib/agent/types"
import type { AppActiveView } from "@/types/app-config"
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
 * 全应用 `AppActiveView` 穷举总管能力映射表（覆盖全部 40 个 NAV_ITEMS + search + settings + 兼容子视图）。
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
    bookshelf: {
      view: "bookshelf",
      label: "书架",
      domain: "ops",
      primaryTool: "maintenance_ops_studio",
      actions: ["inspect_bookshelf", "project_create", "project_open", "project_switch"],
      navigable: true,
      summary: "多书项目管理、受信任根目录新建、打开与切换（强制人工确认）",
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
    storySimulation: {
      view: "storySimulation",
      label: "故事模拟",
      domain: "creative",
      primaryTool: "research_creative_studio",
      actions: [
        "list_simulations",
        "get_simulation_detail",
        "upsert_simulation_framework",
        "start_simulation_job",
        "delete_simulation_framework",
      ],
      navigable: true,
      summary: "分支剧情沙盘推演、模拟结果检视与采纳草稿",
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
    genreLibrary: {
      view: "genreLibrary",
      label: "题材库",
      domain: "world",
      primaryTool: "world_studio",
      actions: ["list_genres_and_modes", "set_project_genre"],
      navigable: true,
      summary: "网文题材目录、流派工艺预设与项目题材绑定",
    },
    storyModeLibrary: {
      view: "storyModeLibrary",
      label: "故事模式",
      domain: "world",
      primaryTool: "world_studio",
      actions: ["list_genres_and_modes"],
      navigable: true,
      summary: "导演叙事模式、节奏模板与结构方法库",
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
    sceneBeats: {
      view: "sceneBeats",
      label: "场景细纲",
      domain: "planning",
      primaryTool: "planning_studio",
      actions: ["list_scene_beats", "upsert_scene_beat", "delete_scene_beat"],
      navigable: true,
      summary: "逐章场景节拍、冲突转折与 POV 编排",
    },
    mainControl: {
      view: "mainControl",
      label: "主控",
      domain: "navigation",
      primaryTool: "ui_navigate",
      actions: ["get_current_view", "list_views", "open_view"],
      navigable: true,
      summary: "全局总管家调度中心、多轮托管与轨迹回放",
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
    revisionImpact: {
      view: "revisionImpact",
      label: "改稿影响",
      domain: "review",
      primaryTool: "review_impact_studio",
      actions: ["analyze_revision_impact"],
      navigable: true,
      summary: "改稿对后续章节、伏笔、角色状态与正典事实的波及分析",
    },
    followUpCenter: {
      view: "followUpCenter",
      label: "跟进中心",
      domain: "review",
      primaryTool: "review_impact_studio",
      actions: ["inspect_follow_up_queue", "workflow_next"],
      navigable: true,
      summary: "门控阻塞队列、返修待办与闭环修复追踪",
    },
    lint: {
      view: "lint",
      label: "记忆中心",
      domain: "review",
      primaryTool: "review_impact_studio",
      actions: ["inspect_memory_lint", "start_snapshot_scan_job", "audit_longform_health"],
      navigable: true,
      summary: "章节快照覆盖率、一致性漂移巡检与只读记忆诊断",
    },
    antiAiRules: {
      view: "antiAiRules",
      label: "反 AI 味",
      domain: "review",
      primaryTool: "review_impact_studio",
      actions: ["list_anti_ai_rules", "update_anti_ai_rule", "delete_anti_ai_rule", "gate_check_mechanical"],
      navigable: true,
      summary: "机械反 AI 味规则、词表/句式阈值与技能配置管理",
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
    statusDashboard: {
      view: "statusDashboard",
      label: "状态总览",
      domain: "ops",
      primaryTool: "maintenance_ops_studio",
      actions: ["inspect_status_dashboard", "audit_longform_health"],
      navigable: true,
      summary: "全书章节、实体、伏笔债务与正典健康度仪表盘",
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
    storylineStudio: {
      view: "storylineStudio",
      label: "故事线",
      domain: "planning",
      primaryTool: "planning_studio",
      actions: ["list_storylines", "upsert_storyline", "delete_storyline", "subplot_upsert"],
      navigable: true,
      summary: "主线/支线进度、交叉点与未闭环剧情线管理",
    },
    storyChronicle: {
      view: "storyChronicle",
      label: "故事年表",
      domain: "planning",
      primaryTool: "planning_studio",
      actions: ["list_chronicle_events", "upsert_chronicle_event", "delete_chronicle_event"],
      navigable: true,
      summary: "时间线大事记、历史节点与章节纪年对齐",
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
    worldLibrary: {
      view: "worldLibrary",
      label: "世界与设定",
      domain: "world",
      primaryTool: "world_studio",
      actions: ["inspect_world", "upsert_world_section", "director_upsert_world"],
      navigable: true,
      summary: "世界观八大分层设定、世界宪法与跨层条目管理",
    },
    knowledgeLibrary: {
      view: "knowledgeLibrary",
      label: "资产库",
      domain: "world",
      primaryTool: "world_studio",
      actions: ["list_knowledge_assets", "migrate_relationship_library"],
      navigable: true,
      summary: "跨章复用的灵感、设定卡、模板与资料资产库",
    },

    // ── 创作工具与调研 ──────────────────────────────────────────────────────────
    creativeHub: {
      view: "creativeHub",
      label: "创作中枢",
      domain: "creative",
      primaryTool: "research_creative_studio",
      actions: ["inspect_creative_hub"],
      navigable: true,
      summary: "创作卡点诊断、下一步灵感动作与工具快捷编排",
    },
    titleStudio: {
      view: "titleStudio",
      label: "标题工坊",
      domain: "creative",
      primaryTool: "research_creative_studio",
      actions: ["generate_titles"],
      navigable: true,
      summary: "章节标题与书名候选构思、卖点钩子提炼",
    },
    antigravityAcp: {
      view: "antigravityAcp",
      label: "AI 写作助手 (ACP)",
      domain: "ops",
      primaryTool: "maintenance_ops_studio",
      actions: ["inspect_acp_status", "delegate_antigravity_subagent", "ui_navigate:open_view"],
      navigable: true,
      summary: "官方 Antigravity ACP 交互面板与受控子智能体委派",
    },
    styleEngine: {
      view: "styleEngine",
      label: "文风学习",
      domain: "creative",
      primaryTool: "research_creative_studio",
      actions: ["inspect_style_engine", "update_style_config", "delete_style_preset"],
      navigable: true,
      summary: "文风标点/缩进配置、范例库与写作风格参数管理",
    },
    skillLibrary: {
      view: "skillLibrary",
      label: "技能库",
      domain: "creative",
      primaryTool: "research_creative_studio",
      actions: ["list_user_skills", "upsert_user_skill", "delete_user_skill", "skills_list", "skills_get"],
      navigable: true,
      summary: "自定义写作技能与提示词模板的增删改查和启用绑定",
    },
    marketRadar: {
      view: "marketRadar",
      label: "市场雷达",
      domain: "creative",
      primaryTool: "research_creative_studio",
      actions: ["inspect_market_radar", "upsert_market_radar", "delete_market_radar_signal"],
      navigable: true,
      summary: "榜单风向、卖点标签与读者市场调研记录",
    },

    // ── 维护、备份、路由与配置 ──────────────────────────────────────────────────
    backupExport: {
      view: "backupExport",
      label: "备份与恢复",
      domain: "ops",
      primaryTool: "maintenance_ops_studio",
      actions: ["list_backups", "create_backup", "restore_backup"],
      navigable: true,
      summary: "项目备份创建、历史查看与需确认恢复（硬红线）",
    },
    exportCenter: {
      view: "exportCenter",
      label: "导出中心",
      domain: "ops",
      primaryTool: "maintenance_ops_studio",
      actions: ["inspect_export_readiness", "export_book"],
      navigable: true,
      summary: "全书 DOCX/TXT/MD/EPUB 导出前置检查与沙箱导出",
    },
    diagnosticsCenter: {
      view: "diagnosticsCenter",
      label: "诊断中心",
      domain: "ops",
      primaryTool: "maintenance_ops_studio",
      actions: ["run_diagnostics"],
      navigable: true,
      summary: "运行时健康巡检与脱敏诊断快照生成",
    },
    dataManager: {
      view: "dataManager",
      label: "数据管理",
      domain: "ops",
      primaryTool: "maintenance_ops_studio",
      actions: ["inspect_storage_stats", "clean_orphan_cache", "restore_trash_domain"],
      navigable: true,
      summary: "项目目录体积、缓存文件统计、确认式清理与回收站恢复",
    },
    modelRoutes: {
      view: "modelRoutes",
      label: "模型路由",
      domain: "ops",
      primaryTool: "maintenance_ops_studio",
      actions: ["inspect_model_routes", "update_model_route"],
      navigable: true,
      summary: "各写作/审稿/总结角色模型路由只读检视与确认式切换（密钥严格脱敏）",
    },
    workflowEditor: {
      view: "workflowEditor",
      label: "运行模板",
      domain: "ops",
      primaryTool: "maintenance_ops_studio",
      actions: ["inspect_workflow_config", "update_workflow_config"],
      navigable: true,
      summary: "深章流水线开关、场景拆解与审稿润色流程配置",
    },
    mcpManager: {
      view: "mcpManager",
      label: "MCP 管理",
      domain: "ops",
      primaryTool: "maintenance_ops_studio",
      actions: ["inspect_mcp_servers", "toggle_mcp_server"],
      navigable: true,
      summary: "MCP 服务状态只读审计与确认式启停（Bearer/凭据严格脱敏）",
    },
    help: {
      view: "help",
      label: "帮助",
      domain: "ops",
      primaryTool: "maintenance_ops_studio",
      actions: ["list_steward_capabilities", "ui_navigate:open_view"],
      navigable: true,
      summary: "总管家能力目录、快捷键与功能说明导航",
    },

    // ── 搜索、全局设置与兼容子视图 ──────────────────────────────────────────────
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
      summary: "全局模型路由、写作参数与工作流设置（密钥永不回传）",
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
    writingSkillLibrary: {
      view: "writingSkillLibrary",
      label: "写作技能库",
      domain: "creative",
      primaryTool: "research_creative_studio",
      actions: ["list_user_skills", "upsert_user_skill", "skills_list"],
      navigable: true,
      summary: "写作阶段自定义技能目录（兼容路由）",
    },
    skillFavorites: {
      view: "skillFavorites",
      label: "常用技能收藏",
      domain: "creative",
      primaryTool: "research_creative_studio",
      actions: ["list_user_skills", "skills_list"],
      navigable: true,
      summary: "收藏技能快速检索（兼容路由）",
    },
    moduleHeatmap: {
      view: "moduleHeatmap",
      label: "模块热力图",
      domain: "ops",
      primaryTool: "maintenance_ops_studio",
      actions: ["run_diagnostics", "ui_navigate:open_view"],
      navigable: true,
      summary: "主控与引擎模块调用热力观测视图",
    },
    pipelineMotion: {
      view: "pipelineMotion",
      label: "管线动态",
      domain: "navigation",
      primaryTool: "ui_navigate",
      actions: ["open_view"],
      navigable: true,
      summary: "实时写作与审稿管线拓扑动态视图",
    },
    liveExecution: {
      view: "liveExecution",
      label: "AI 实况",
      domain: "navigation",
      primaryTool: "ui_navigate",
      actions: ["open_view"],
      navigable: true,
      summary: "实时模型执行追踪视图（已并入主控页签）",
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

type UiNavigateStore = ReturnType<NonNullable<UiNavigateToolDeps["getState"]>>

function executeUiNavigateOpenView(
  store: UiNavigateStore,
  params: Record<string, unknown>,
): string {
  const targetView = typeof params.view === "string" ? params.view.trim() : ""
  if (!targetView || !isValidStewardView(targetView)) {
    return `错误：未知视图「${targetView || "(空)"}」。请先调用 ui_navigate(action="list_views") 获取合法视图 ID。`
  }
  const rawCategory =
    typeof params.settingsCategory === "string" ? params.settingsCategory.trim() : ""
  const category = rawCategory && isValidSettingsCategory(rawCategory) ? rawCategory : null
  if (rawCategory && !category) {
    return `错误：未知设置分区「${rawCategory}」。`
  }
  store.setActiveView(targetView)
  if (targetView === "settings" && category) {
    store.setActiveSettingsCategory?.(category)
  }
  const cap = STEWARD_VIEW_CAPABILITY_MAP[targetView]
  return formatMainControlMcpOutput({
    ok: true,
    navigatedTo: targetView,
    ...(targetView === "settings" && category ? { settingsCategory: category } : {}),
    label: cap.label,
    primaryTool: cap.primaryTool,
    summary: cap.summary,
  })
}

/** 创建 `ui_navigate` 工具：支持在全部 38+ 专项视图之间安全跳转、定位文件与列举能力地图。 */
export function createUiNavigateTool(
  projectPath: string,
  deps?: UiNavigateToolDeps,
): Tool {
  const readStore = () => deps?.getState?.() ?? getWikiStorePort().getState()

  return {
    name: "ui_navigate",
    description:
      "应用视图总控导航工具（自动免确认）：用于在全部 38+ 专项页面之间切换视图（open_view）、查询当前所在视图（get_current_view）、列出所有可接管视图及对应总管工具（list_views）、或定位打开项目内的指定文档（open_file）。",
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
          const current = store.activeView ?? "mainControl"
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
          const rawFile = typeof params.filePath === "string" ? params.filePath.trim() : ""
          if (!rawFile) {
            return "错误：open_file 需要非空的 filePath 参数。"
          }
          const root = normalizeLexicalPath(store.project?.path || projectPath)
          if (!root) {
            return "错误：当前未打开有效项目目录，无法定位文件。"
          }
          const resolved = rawFile.startsWith("/") || /^[A-Za-z]:[\\/]/.test(rawFile)
            ? normalizeLexicalPath(rawFile)
            : normalizeLexicalPath(`${root}/${normalizePath(rawFile)}`)
          if (!resolved || (!isPathInside(resolved, root) && resolved !== root)) {
            return "错误：filePath 超出当前项目目录边界，已拒绝打开。"
          }
          store.setSelectedFile(resolved)
          if (typeof params.view === "string" && isValidStewardView(params.view.trim())) {
            store.setActiveView(params.view.trim() as AppActiveView)
          } else {
            store.setActiveView("wiki")
          }
          return formatMainControlMcpOutput({
            ok: true,
            selectedFile: resolved,
            activeView:
              typeof params.view === "string" && isValidStewardView(params.view.trim())
                ? params.view.trim()
                : "wiki",
          })
        }

        return `错误：ui_navigate 不支持的 action「${action || "(空)"}」`
      } catch (err) {
        return `错误：ui_navigate 执行失败 - ${toErrorMessage(err)}`
      }
    },
  }
}
