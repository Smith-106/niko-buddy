// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 主控总管家 Wave 2 · 创作工具、调研、推演与拆文域总管（`research_creative_studio`）。
 *
 * 接管视图：
 * - `bookAnalysis`（拆文库：参考书分析清单、详情检视、文风提取 / 拆文切章后台任务）
 * - `storySimulation`（故事模拟：沙盘框架列表/编辑/推演后台任务与结果报告检视）
 * - `titleStudio`（标题工坊：基于章节正文 LLM 生成候选标题 + 资产库标题种子）
 * - `creativeHub`（创作中枢：全书创意健康态与下一步建议动作聚合）
 * - `styleEngine`（文风学习：排版标点配置 + 文风预设增改与启用）
 * - `skillLibrary` / `writingSkillLibrary` / `skillFavorites`（自定义写作技能增删改查与启停）
 * - `marketRadar`（市场雷达：本地市场信号导入/检索/上下文注入开关与确认式替换/清空）
 *
 * 硬边界：
 * - 删除技能/预设/框架/市场信号，以及 `marketRadar` 的 `mode: "replace"` / `clear: true`，
 *   一律强制走 `hard_confirm`；
 * - 绝不直写正式章节正文。
 */

import { readFile } from "@/commands/fs"
import type { Tool } from "@/lib/agent/types"
import { DEFAULT_NOVEL_CONFIG } from "@/lib/novel-config-defaults"
import { isPathInside, normalizeLexicalPath, normalizePath } from "@/lib/path-utils"
import { toErrorMessage } from "@/lib/utils"
import type { LlmConfig, MainControlAutonomyMode, NovelConfig } from "@/types/app-config"
import { loadAssetLibraryArtifact } from "../memory/asset-library-store"
import { loadBookAnalysisLibraryState } from "../book-analysis/library-state"
import { analyzeWritingStyle } from "../book-analysis/style-extraction-engine"
import { generateChapterTitle } from "../chapter/chapter-title-generator"
import { findChapterFileByNumber } from "../chapter/chapter-utils"
import {
  loadDismantlingLibrary,
  saveDismantlingLibrary,
  splitDismantlingTextIntoChapters,
  type DismantlingProject,
} from "../character/dismantling"
import { listChapterDrafts } from "../chapter/draft-manager"
import { inspectExportableChapters } from "../export-kit/export"
import { getOptionalWikiState } from "../host-port"
import { startStewardJob } from "./main-control-job-hub"
import { formatMainControlMcpOutput } from "./main-control-mcp-tools-shared"
import { dispatchBookAnalysisExtensionAction } from "./main-control-steward-creative-book-analysis"
import {
  resolveStewardActionPermission,
  stewardCatchFallback,
  tryStewardBumpDataVersion,
  type StewardRiskTier,
} from "./main-control-steward-policy"
import {
  clearMarketRadarSignals,
  getMarketRadarHealth,
  importLocalMarketSignals,
  loadMarketRadarStore,
  removeMarketRadarSignal,
  setMarketRadarUseInContext,
  type LocalMarketFormat,
} from "../planning/market-radar-store"
import { persistNovelConfigPatch } from "../novel-config-persist"
import { withProjectLock } from "../novel-locks"
import { DEFAULT_SIMULATION_LOOKAHEAD_THRESHOLD, evaluateSimulationLookahead } from "./simulation-lookahead-helpers"
import { buildAgents } from "../story-simulation/agent-profile-builder"
import {
  deleteFramework,
  loadFrameworks,
  loadSimulationResults,
  saveFramework,
  saveSimulationResult,
} from "../story-simulation/framework-store"
import { runSimulation } from "../story-simulation/simulation-engine"
import { generateSimulationReport } from "../story-simulation/simulation-report-agent"
import { extractStoryContent } from "../story-simulation/story-extractor"
import type { SimulationMode, StoryFramework, StoryNode } from "../story-simulation/types"
import {
  createBlankWritingSkill,
  deleteWritingSkill,
  loadUserSkillConfig,
  resolveEnabledWritingSkills,
  saveUserSkillConfig,
  setWritingSkillEnabled,
  updateWritingSkill,
  type UserSkillConfig,
} from "../skills/user-skill-store"
import {
  createWritingStylePreset,
  deleteWritingStylePreset,
  inspectWritingStyleCorruption,
  loadWritingStyleStore,
  setEnabledWritingStyle,
  updateWritingStylePreset,
  upsertWritingStylePreset,
  type WritingStyleProfilePatch,
  type WritingStyleStore,
} from "../skills/writing-style-store"

export const RESEARCH_CREATIVE_STUDIO_ACTION_TIERS: Readonly<Record<string, StewardRiskTier>> =
  Object.freeze({
    list_book_analyses: "read",
    inspect_book_analysis: "read",
    read_book_analysis_chapters: "read",
    compare_book_analyses: "read",
    import_book_analysis_artifacts: "routine_write",
    upsert_writing_style_preset: "routine_write",
    start_book_analysis_job: "routine_write",
    list_simulations: "read",
    get_simulation_detail: "read",
    upsert_simulation_framework: "routine_write",
    start_simulation_job: "routine_write",
    delete_simulation_framework: "hard_confirm",
    generate_titles: "read",
    inspect_creative_hub: "read",
    inspect_style_engine: "read",
    update_style_config: "routine_write",
    delete_style_preset: "hard_confirm",
    list_user_skills: "read",
    upsert_user_skill: "routine_write",
    delete_user_skill: "hard_confirm",
    inspect_market_radar: "read",
    upsert_market_radar: "routine_write",
    delete_market_radar_signal: "hard_confirm",
  })

export interface ResearchCreativeStudioOptions {
  autonomyMode?: MainControlAutonomyMode
  llmConfig?: LlmConfig
  novelConfig?: NovelConfig
  bumpDataVersion?: () => void
  persistConfigPatch?: typeof persistNovelConfigPatch
  /** 可选只读技能加载器注入（供 MCP 零写盘只读查询复用，避免触发惰性迁移写盘）。 */
  loadUserSkillConfig?: (projectPath: string) => Promise<UserSkillConfig>
}

const LOG_SCOPE = "steward-creative"
const EMPTY_DISMANTLING_LIB = { version: 1 as const, projects: [] as DismantlingProject[] }

function asString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  return undefined
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

const SAFE_SINGLE_SEGMENT_ID_RE = /^[A-Za-z0-9._-]{1,120}$/

function isSafeSingleSegmentId(id: string): boolean {
  return SAFE_SINGLE_SEGMENT_ID_RE.test(id) && id !== "." && id !== ".." && !id.includes("..")
}

function resolveRuntimeLlmConfig(options?: ResearchCreativeStudioOptions): LlmConfig | null {
  if (options?.llmConfig) return options.llmConfig
  return getOptionalWikiState()?.llmConfig ?? null
}

function resolveRuntimeNovelConfig(options?: ResearchCreativeStudioOptions): NovelConfig | undefined {
  if (options?.novelConfig) return options.novelConfig
  return getOptionalWikiState()?.novelConfig
}

async function persistNovelConfigUpdate(
  projectPath: string,
  patch: Partial<NovelConfig>,
  options?: ResearchCreativeStudioOptions,
): Promise<NovelConfig> {
  const wikiState = getOptionalWikiState()
  const persistFn = options?.persistConfigPatch ?? persistNovelConfigPatch
  const prev = options?.novelConfig ?? wikiState?.novelConfig ?? DEFAULT_NOVEL_CONFIG
  const { next } = await persistFn({
    patch,
    prev,
    projectId: wikiState?.project?.id,
    projectPath: wikiState?.project?.path ?? projectPath,
    apply: wikiState?.setNovelConfig ?? (() => {}),
  })
  return next
}

const VALID_SIM_MODES: readonly SimulationMode[] = [
  "event-driven",
  "free-emergence",
  "decision-tree",
  "hybrid",
]

function normalizeSimulationMode(raw: unknown): SimulationMode {
  if (typeof raw === "string" && (VALID_SIM_MODES as readonly string[]).includes(raw)) {
    return raw as SimulationMode
  }
  return "hybrid"
}

function sanitizeStoryNodes(raw: unknown): StoryNode[] {
  if (!Array.isArray(raw)) return []
  const phases = new Set(["起", "承", "转", "合"])
  return raw
    .map((item, idx): StoryNode | null => {
      const rec = asRecord(item)
      if (!rec) return null
      const title = asString(rec.title)
      if (!title) return null
      const phaseRaw = asString(rec.phase) ?? "起"
      const phase = (phases.has(phaseRaw) ? phaseRaw : "起") as StoryNode["phase"]
      const involvedCharacters = Array.isArray(rec.involvedCharacters)
        ? rec.involvedCharacters.filter((c): c is string => typeof c === "string" && c.trim().length > 0)
        : []
      return {
        index: asNumber(rec.index) ?? idx + 1,
        phase,
        title,
        coreConflict: typeof rec.coreConflict === "string" ? rec.coreConflict : "",
        involvedCharacters,
        goal: typeof rec.goal === "string" ? rec.goal : "",
        causeFromPrev: typeof rec.causeFromPrev === "string" ? rec.causeFromPrev : "",
        expectedOutcome: typeof rec.expectedOutcome === "string" ? rec.expectedOutcome : "",
      }
    })
    .filter((n): n is StoryNode => n !== null)
}

async function handleListBookAnalyses(pp: string): Promise<string> {
  const [analysisState, dismantlingLib] = await Promise.all([
    stewardCatchFallback(LOG_SCOPE, "读取拆文参考书库", loadBookAnalysisLibraryState(pp), null),
    stewardCatchFallback(LOG_SCOPE, "读取拆文切章库", loadDismantlingLibrary(pp), EMPTY_DISMANTLING_LIB),
  ])
  return formatMainControlMcpOutput({
    ok: true,
    action: "list_book_analyses",
    analyzedBooks: (analysisState?.books ?? []).map((b) => ({
      id: b.id,
      title: b.metadata.title,
      author: b.metadata.author ?? null,
      chapterCount: b.metadata.totalChapters,
      characterCount: b.characters.length,
      hasStyleProfile: Boolean(b.styleProfile),
      updatedAt: b.metadata.updatedAt,
    })),
    dismantlingProjects: dismantlingLib.projects.map((p) => ({
      id: p.id,
      title: p.title,
      chapterCount: p.chapters.length,
      analysisCount: p.analyses.length,
      useInChat: p.useInChat,
      updatedAt: p.updatedAt,
    })),
  })
}

async function handleInspectBookAnalysis(pp: string, params: Record<string, unknown>): Promise<string> {
  const bookId = asString(params.bookId)
  if (!bookId) return "错误：inspect_book_analysis 必须提供 bookId。"
  const [analysisState, dismantlingLib] = await Promise.all([
    stewardCatchFallback(LOG_SCOPE, "读取拆文参考书库", loadBookAnalysisLibraryState(pp), null),
    stewardCatchFallback(LOG_SCOPE, "读取拆文切章库", loadDismantlingLibrary(pp), EMPTY_DISMANTLING_LIB),
  ])
  const analyzed = analysisState?.books.find((b) => b.id === bookId)
  if (analyzed) {
    return formatMainControlMcpOutput({
      ok: true,
      action: "inspect_book_analysis",
      kind: "book_analysis",
      book: {
        id: analyzed.id,
        title: analyzed.metadata.title,
        author: analyzed.metadata.author ?? null,
        chapterCount: analyzed.metadata.totalChapters,
        characters: analyzed.characters.slice(0, 20),
        styleProfile: analyzed.styleProfile ?? null,
        boundAurasCount: analyzed.boundAurasCount,
        bindings: analysisState?.bindings.slice(0, 20) ?? [],
      },
    })
  }
  const dismantling = dismantlingLib.projects.find((p) => p.id === bookId)
  if (dismantling) {
    return formatMainControlMcpOutput({
      ok: true,
      action: "inspect_book_analysis",
      kind: "dismantling",
      project: {
        id: dismantling.id,
        title: dismantling.title,
        chapterCount: dismantling.chapters.length,
        chapters: dismantling.chapters.slice(0, 20).map((c) => ({
          id: c.id,
          chapterNumber: c.chapterNumber,
          title: c.title,
          status: c.status,
          length: c.content.length,
        })),
        analyses: dismantling.analyses.slice(0, 10),
        structureMemory: dismantling.structureMemory,
        useInChat: dismantling.useInChat,
      },
    })
  }
  return `错误：未找到拆文作品 ${bookId}。`
}

async function handleStartBookAnalysisJob(
  pp: string,
  params: Record<string, unknown>,
  options: ResearchCreativeStudioOptions,
): Promise<string> {
  const bookId = asString(params.bookId)
  const rawText = typeof params.rawText === "string" ? params.rawText.trim() : ""
  const title = asString(params.title) ?? "未命名拆文作品"

  if (rawText) {
    const chapters = splitDismantlingTextIntoChapters(rawText)
    if (chapters.length === 0) return "错误：未能从 rawText 解析出有效章节内容。"
    const savedProject = await withProjectLock(`dismantling:${pp}`, async () => {
      const lib = await loadDismantlingLibrary(pp)
      const now = Date.now()
      const project: DismantlingProject = {
        id: bookId ?? `dismantling-${now}`,
        title,
        createdAt: now,
        updatedAt: now,
        chapters,
        analyses: [],
        structureMemory: [],
        useInChat: false,
      }
      const nextProjects = [project, ...lib.projects.filter((p) => p.id !== project.id)]
      await saveDismantlingLibrary(pp, { version: 1, projects: nextProjects })
      return project
    })
    tryStewardBumpDataVersion(LOG_SCOPE, options.bumpDataVersion)
    return formatMainControlMcpOutput({
      ok: true,
      action: "start_book_analysis_job",
      mode: "dismantling_import",
      projectId: savedProject.id,
      title: savedProject.title,
      chapterCount: savedProject.chapters.length,
    })
  }

  if (!bookId) {
    return "错误：start_book_analysis_job 需提供 rawText（导入拆文）或已有 bookId（启动文风提取任务）。"
  }
  if (!isSafeSingleSegmentId(bookId)) {
    return "错误：安全拦截——bookId 仅允许单层安全标识（字母/数字/._-，禁止路径穿越）。"
  }
  const llmConfig = resolveRuntimeLlmConfig(options)
  if (!llmConfig) return "错误：未检测到可用模型配置（llmConfig），无法启动拆书文风分析任务。"
  const analysisRoot = normalizeLexicalPath(`${normalizePath(pp).replace(/\/+$/, "")}/book-analysis`)
  const bookPath = normalizeLexicalPath(`${analysisRoot}/${bookId}`)
  if (!analysisRoot || !bookPath || !isPathInside(bookPath, analysisRoot)) {
    return "错误：安全拦截——拆书目标路径超出 book-analysis 目录边界。"
  }
  const job = startStewardJob({
    kind: "book_analysis",
    title: `拆文库文风提取（${bookId}）`,
    projectPath: pp,
    targetView: "bookAnalysis",
    progressTotal: 100,
    progressLabel: "正在读取拆书样本并提取文风宪法…",
    run: async ({ signal, updateProgress }) => {
      updateProgress({ progressCurrent: 10, progressTotal: 100, progressLabel: "正在读取拆书样本并提取文风宪法…" })
      const profile = await analyzeWritingStyle(bookPath, llmConfig, {
        signal,
        onProgress: (msg) => updateProgress({ progressCurrent: 50, progressTotal: 100, progressLabel: msg }),
      })
      const preset = await upsertWritingStylePreset(pp, {
        name: `${title || bookId} 文风`,
        sourceBook: bookId,
        profile,
      })
      tryStewardBumpDataVersion(LOG_SCOPE, options.bumpDataVersion)
      updateProgress({ progressCurrent: 100, progressTotal: 100, progressLabel: "文风提取完成并已入库" })
      return {
        summary: `已提取《${bookId}》文风预设「${preset.name}」`,
        result: { bookId, stylePresetId: preset.id, stylePresetName: preset.name },
      }
    },
  })
  return formatMainControlMcpOutput({ ok: true, action: "start_book_analysis_job", started: true, job })
}

async function handleListSimulations(pp: string): Promise<string> {
  const frameworks = await loadFrameworks(pp)
  const summaries = await Promise.all(
    frameworks.map(async (fw) => {
      const results = await stewardCatchFallback(
        LOG_SCOPE,
        `读取推演框架 ${fw.id} 结果`,
        loadSimulationResults(pp, fw.id),
        [],
      )
      return {
        id: fw.id,
        title: fw.title,
        shortTitle: fw.shortTitle ?? null,
        simulationMode: fw.simulationMode,
        nodeCount: fw.nodes.length,
        sourceChapters: fw.sourceChapters,
        resultCount: results.length,
        latestResultId: results[0]?.id ?? null,
        createdAt: fw.createdAt,
      }
    }),
  )
  return formatMainControlMcpOutput({
    ok: true,
    action: "list_simulations",
    total: summaries.length,
    frameworks: summaries,
  })
}

async function handleStartSimulationJob(
  pp: string,
  params: Record<string, unknown>,
  options: ResearchCreativeStudioOptions,
): Promise<string> {
  const frameworkId = asString(params.frameworkId)
  if (!frameworkId) return "错误：start_simulation_job 必须提供 frameworkId。"
  if (!isSafeSingleSegmentId(frameworkId)) {
    return "错误：安全拦截——frameworkId 仅允许单层安全标识（字母/数字/._-，禁止路径穿越）。"
  }
  const framework = (await loadFrameworks(pp)).find((f) => f.id === frameworkId)
  if (!framework) return `错误：未找到故事模拟框架 ${frameworkId}。`
  const llmConfig = resolveRuntimeLlmConfig(options)
  if (!llmConfig) return "错误：未检测到可用模型配置（llmConfig），无法启动故事推演任务。"
  const mode = normalizeSimulationMode(params.simulationMode ?? framework.simulationMode)
  const job = startStewardJob({
    kind: "story_simulation",
    title: `故事模拟推演：${framework.title}`,
    projectPath: pp,
    targetView: "storySimulation",
    progressTotal: 100,
    progressLabel: "正在提取项目角色、大纲与记忆上下文…",
    run: async ({ signal, updateProgress }) => {
      updateProgress({ progressCurrent: 10, progressTotal: 100, progressLabel: "正在提取项目角色、大纲与记忆上下文…" })
      const extraction = await extractStoryContent(pp, {
        sourceChapters: Math.max(1, framework.sourceChapters || 10),
        llmConfig,
        onProgress: (p, label) =>
          updateProgress({
            progressCurrent: Math.min(35, Math.round(p * 0.35)),
            progressTotal: 100,
            progressLabel: label,
          }),
      })
      if (signal.aborted) throw new Error("用户取消推演")
      const agents = buildAgents(extraction, framework)
      updateProgress({ progressCurrent: 40, progressTotal: 100, progressLabel: "正在运行多智能体剧情沙盘推演…" })
      const events = await runSimulation(
        { agents, framework, mode, wordBudget: framework.targetWords || 3000, llmConfig },
        extraction,
        {
          onEvent: () => updateProgress({ progressCurrent: 65, progressTotal: 100, progressLabel: "推演事件生成中…" }),
          onProgress: (p, label) =>
            updateProgress({
              progressCurrent: Math.min(78, 40 + Math.round(p * 0.38)),
              progressTotal: 100,
              progressLabel: label,
            }),
          onComplete: () => {},
          onError: () => {},
        },
        signal,
      )
      if (signal.aborted) throw new Error("用户取消推演")
      updateProgress({ progressCurrent: 80, progressTotal: 100, progressLabel: "正在生成分支推荐与一致性报告…" })
      const report = await generateSimulationReport({ events, framework, mode, llmConfig, signal })
      const resultId = await saveSimulationResult(pp, framework.id, report)
      tryStewardBumpDataVersion(LOG_SCOPE, options.bumpDataVersion)
      updateProgress({ progressCurrent: 100, progressTotal: 100, progressLabel: "故事推演完成" })
      return {
        summary: `故事推演完成：共 ${events.length} 条事件、${report.branches.length} 条候选分支`,
        result: {
          frameworkId: framework.id,
          resultId,
          eventCount: events.length,
          branchCount: report.branches.length,
          recommendation: report.recommendation.slice(0, 300),
        },
      }
    },
  })
  return formatMainControlMcpOutput({ ok: true, action: "start_simulation_job", started: true, job })
}

async function handleGenerateTitles(
  pp: string,
  params: Record<string, unknown>,
  options: ResearchCreativeStudioOptions,
): Promise<string> {
  const chapterNumber = asNumber(params.chapterNumber) ?? 1
  const count = Math.min(5, Math.max(1, Math.floor(asNumber(params.count) ?? 3)))
  let content = typeof params.content === "string" ? params.content.trim() : ""
  if (!content && asNumber(params.chapterNumber) !== undefined) {
    const foundPath = await findChapterFileByNumber(pp, chapterNumber)
    if (foundPath) content = (await readFile(foundPath)).trim()
  }
  const titleSeedArtifact = await stewardCatchFallback(
    LOG_SCOPE,
    "读取标题种子资产库",
    loadAssetLibraryArtifact(pp, "title_seed"),
    null,
  )
  const seedTitles = (titleSeedArtifact?.entries ?? [])
    .slice(0, 10)
    .flatMap((entry) => {
      const rec = entry as unknown as Record<string, unknown>
      const items: string[] = []
      if (typeof rec.pattern === "string" && rec.pattern.trim()) items.push(rec.pattern.trim())
      if (Array.isArray(rec.examples)) {
        for (const ex of rec.examples.slice(0, 2)) {
          if (typeof ex === "string" && ex.trim()) items.push(ex.trim())
        }
      }
      return items
    })
    .slice(0, 15)

  const llmConfig = resolveRuntimeLlmConfig(options)
  const generatedTitles: string[] = []
  if (content && llmConfig) {
    for (let i = 0; i < count; i += 1) {
      const candidate = await generateChapterTitle(content, chapterNumber, llmConfig)
      if (candidate && !generatedTitles.includes(candidate)) generatedTitles.push(candidate)
    }
  }
  if (generatedTitles.length === 0 && seedTitles.length === 0) {
    return "错误：未提供可用于拟题的章节内容（或缺少 llmConfig），且资产库暂无标题种子。"
  }
  return formatMainControlMcpOutput({
    ok: true,
    action: "generate_titles",
    chapterNumber,
    generatedTitles,
    assetSeedTitles: seedTitles,
  })
}

async function handleInspectCreativeHub(
  pp: string,
  options?: ResearchCreativeStudioOptions,
): Promise<string> {
  const emptyStyleStore: WritingStyleStore = { version: 1, enabledStyleId: null, styles: [] }
  const loadSkills = options?.loadUserSkillConfig ?? loadUserSkillConfig
  const [chapterStats, drafts, styleStore, radarStore, frameworks, bookState, skillConfig] =
    await Promise.all([
      stewardCatchFallback(LOG_SCOPE, "检查可导出章节", inspectExportableChapters(pp), null),
      stewardCatchFallback(LOG_SCOPE, "列出章节草稿", listChapterDrafts(pp), []),
      stewardCatchFallback(LOG_SCOPE, "读取文风库", loadWritingStyleStore(pp), emptyStyleStore),
      stewardCatchFallback(LOG_SCOPE, "读取市场雷达", loadMarketRadarStore(pp), null),
      stewardCatchFallback(LOG_SCOPE, "读取故事推演框架", loadFrameworks(pp), []),
      stewardCatchFallback(LOG_SCOPE, "读取拆文库状态", loadBookAnalysisLibraryState(pp), null),
      stewardCatchFallback(LOG_SCOPE, "读取自定义写作技能", loadSkills(pp), null),
    ])
  const chapterCount = chapterStats?.finalCount ?? 0
  const enabledStyle = styleStore.styles.find((s) => s.id === styleStore.enabledStyleId) ?? null
  const radarHealth = radarStore ? getMarketRadarHealth(radarStore) : null
  const activeDraftCount = drafts.filter((d) => d.status !== "saved" && d.status !== "failed").length
  const recommendations: string[] = []
  if (activeDraftCount > 0) {
    recommendations.push(`当前有 ${activeDraftCount} 份待核对草稿，建议在章节库/审查中心先完成审阅采纳。`)
  }
  if (!enabledStyle && styleStore.styles.length > 0) {
    recommendations.push("项目已有文风预设但尚未启用，可通过 styleEngine 启用目标文风。")
  }
  if (chapterCount === 0) {
    recommendations.push("尚未生成正式章节，可先用开书导演或大纲工具建立第 1 章细纲。")
  }
  return formatMainControlMcpOutput({
    ok: true,
    action: "inspect_creative_hub",
    chapterCount,
    pendingDraftCount: activeDraftCount,
    stylePresetCount: styleStore.styles.length,
    enabledStyleName: enabledStyle?.name ?? null,
    marketSignalCount: radarStore?.signals.length ?? 0,
    marketRadarHealth: radarHealth,
    simulationFrameworkCount: frameworks.length,
    analyzedBookCount: bookState?.books.length ?? 0,
    enabledSkillCount: skillConfig ? resolveEnabledWritingSkills(skillConfig).length : 0,
    recommendations,
  })
}

async function handleUpdateStyleConfig(
  pp: string,
  params: Record<string, unknown>,
  options: ResearchCreativeStudioOptions,
): Promise<string> {
  const changes: Record<string, unknown> = {}
  const typographyPatch: Partial<NovelConfig> = {}
  const dialoguePunctuationStyle = asString(params.dialoguePunctuationStyle)
  const paragraphIndentStr = asString(params.paragraphIndent)
  const paragraphIndentBool = asBoolean(params.paragraphIndent)
  const quoteConvention = asString(params.quoteConvention)

  if (dialoguePunctuationStyle) typographyPatch.dialoguePunctuationStyle = dialoguePunctuationStyle
  if (paragraphIndentStr) {
    typographyPatch.paragraphIndent = paragraphIndentStr
  } else if (paragraphIndentBool !== undefined) {
    typographyPatch.paragraphIndent = paragraphIndentBool ? "fullwidth" : "none"
  }
  if (quoteConvention) typographyPatch.quoteConvention = quoteConvention
  if (Object.keys(typographyPatch).length > 0) {
    await persistNovelConfigUpdate(pp, typographyPatch, options)
    changes.typography = typographyPatch
  }

  const stylePresetId = asString(params.stylePresetId)
  const styleName = asString(params.styleName)
  const sourceBook = asString(params.sourceBook)
  const profilePatch = asRecord(params.profilePatch) as WritingStyleProfilePatch | undefined
  if (stylePresetId) {
    const updated = await updateWritingStylePreset(pp, stylePresetId, {
      ...(styleName ? { name: styleName } : {}),
      ...(sourceBook !== undefined ? { sourceBook } : {}),
      ...(profilePatch ? { profile: profilePatch } : {}),
    })
    changes.updatedPresetId = updated.id
  } else if (styleName) {
    const created = await createWritingStylePreset(pp, {
      name: styleName,
      ...(sourceBook ? { sourceBook } : {}),
      ...(profilePatch ? { profile: profilePatch } : {}),
    })
    changes.createdPresetId = created.id
  }
  if (typeof params.enableStyleId === "string") {
    const store = await setEnabledWritingStyle(pp, params.enableStyleId.trim() || null)
    changes.enabledStyleId = store.enabledStyleId
  }
  if (Object.keys(changes).length === 0) {
    return "错误：update_style_config 未收到任何可更新的排版参数或文风预设字段。"
  }
  tryStewardBumpDataVersion(LOG_SCOPE, options.bumpDataVersion)
  return formatMainControlMcpOutput({ ok: true, action: "update_style_config", updated: true, changes })
}

async function handleUpsertUserSkill(
  pp: string,
  params: Record<string, unknown>,
  options: ResearchCreativeStudioOptions,
): Promise<string> {
  const skillId = asString(params.skillId)
  const name = asString(params.title) ?? asString(params.styleName) ?? asString(params.name)
  const description = typeof params.description === "string" ? params.description : undefined
  const content = typeof params.content === "string" ? params.content : undefined
  const enabled = asBoolean(params.enabled)

  const result = await withProjectLock(`user-skills:${pp}`, async () => {
    const current = await loadUserSkillConfig(pp)
    let next = current
    let resolvedId = skillId ?? ""
    if (!resolvedId) {
      const withBlank = createBlankWritingSkill(current)
      resolvedId = withBlank.skills[withBlank.skills.length - 1].id
      next = updateWritingSkill(withBlank, resolvedId, {
        ...(name ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(content !== undefined ? { content } : {}),
      })
    } else if (name !== undefined || description !== undefined || content !== undefined) {
      next = updateWritingSkill(current, resolvedId, {
        ...(name ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(content !== undefined ? { content } : {}),
      })
    }
    if (enabled !== undefined && resolvedId) {
      next = setWritingSkillEnabled(next, resolvedId, enabled)
    }
    await saveUserSkillConfig(pp, next)
    return { skillId: resolvedId, total: next.skills.length }
  })
  tryStewardBumpDataVersion(LOG_SCOPE, options.bumpDataVersion)
  return formatMainControlMcpOutput({ ok: true, action: "upsert_user_skill", ...result })
}

async function handleUpsertMarketRadar(
  pp: string,
  params: Record<string, unknown>,
  options: ResearchCreativeStudioOptions,
): Promise<string> {
  if (params.clear === true) {
    const store = await clearMarketRadarSignals(pp)
    tryStewardBumpDataVersion(LOG_SCOPE, options.bumpDataVersion)
    return formatMainControlMcpOutput({
      ok: true,
      action: "upsert_market_radar",
      cleared: true,
      signalCount: store.signals.length,
    })
  }
  const rawText = typeof params.rawText === "string" ? params.rawText.trim() : ""
  const useInContext = asBoolean(params.useInContext)
  let latestStore = await loadMarketRadarStore(pp)
  if (rawText) {
    const formatRaw = asString(params.format)
    const format: LocalMarketFormat =
      formatRaw === "json" || formatRaw === "csv" || formatRaw === "markdown" || formatRaw === "tsv"
        ? formatRaw
        : "markdown"
    const mode = params.mode === "replace" ? "replace" : "merge"
    latestStore = await importLocalMarketSignals(pp, rawText, format, { mode })
  }
  if (useInContext !== undefined) {
    latestStore = await setMarketRadarUseInContext(pp, useInContext)
  }
  if (!rawText && useInContext === undefined) {
    return "错误：upsert_market_radar 需提供 rawText、useInContext 或 clear=true。"
  }
  tryStewardBumpDataVersion(LOG_SCOPE, options.bumpDataVersion)
  return formatMainControlMcpOutput({
    ok: true,
    action: "upsert_market_radar",
    useInContext: latestStore.useInContext,
    signalCount: latestStore.signals.length,
  })
}

async function handleGetSimulationDetail(pp: string, params: Record<string, unknown>): Promise<string> {
  const frameworkId = asString(params.frameworkId)
  if (!frameworkId) return "错误：get_simulation_detail 必须提供 frameworkId。"
  if (!isSafeSingleSegmentId(frameworkId)) {
    return "错误：安全拦截——frameworkId 仅允许单层安全标识（字母/数字/._-，禁止路径穿越）。"
  }
  const framework = (await loadFrameworks(pp)).find((f) => f.id === frameworkId)
  if (!framework) return `错误：未找到故事模拟框架 ${frameworkId}。`
  const results = await loadSimulationResults(pp, frameworkId)
  return formatMainControlMcpOutput({
    ok: true,
    action: "get_simulation_detail",
    framework,
    resultCount: results.length,
    latestResult: results[0]
      ? {
          id: results[0].id,
          status: results[0].status,
          report: results[0].report,
          timelineEventCount: results[0].timelineEvents?.length ?? 0,
        }
      : null,
  })
}

function sanitizeOptionalStringList(raw: unknown, maxItems = 30, maxChars = 300): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== "string") continue
    const trimmed = item.trim().slice(0, maxChars)
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= maxItems) break
  }
  return out
}

function resolveWaveCSimulationHints(
  params: Record<string, unknown>,
  existing: StoryFramework | undefined,
): { minefields?: string[]; rhythmHints?: string[] } {
  const minefields =
    params.minefields !== undefined
      ? sanitizeOptionalStringList(params.minefields)
      : existing?.minefields
  const rhythmHints =
    params.rhythmHints !== undefined
      ? sanitizeOptionalStringList(params.rhythmHints)
      : existing?.rhythmHints
  return {
    ...(minefields && minefields.length > 0 ? { minefields } : {}),
    ...(rhythmHints && rhythmHints.length > 0 ? { rhythmHints } : {}),
  }
}

async function handleUpsertSimulationFramework(
  pp: string,
  params: Record<string, unknown>,
  options: ResearchCreativeStudioOptions,
): Promise<string> {
  const title = asString(params.title)
  if (!title) return "错误：upsert_simulation_framework 必须提供 title。"
  const frameworkId = asString(params.frameworkId) ?? `fw-${Date.now()}`
  if (!isSafeSingleSegmentId(frameworkId)) {
    return "错误：安全拦截——frameworkId 仅允许单层安全标识（字母/数字/._-，禁止路径穿越）。"
  }
  const existingFrameworks = await loadFrameworks(pp)
  const existing = existingFrameworks.find((f) => f.id === frameworkId)
  const nodes = sanitizeStoryNodes(params.nodes)
  const shortTitle = asString(params.shortTitle) ?? existing?.shortTitle
  const userIdea = asString(params.userIdea) ?? existing?.userIdea
  const framework: StoryFramework = {
    id: frameworkId,
    title,
    ...(shortTitle !== undefined ? { shortTitle } : {}),
    premise: asString(params.premise) ?? existing?.premise ?? title,
    targetWords: asNumber(params.targetWords) ?? existing?.targetWords ?? 3000,
    simulationMode: normalizeSimulationMode(params.simulationMode ?? existing?.simulationMode),
    ...(userIdea !== undefined ? { userIdea } : {}),
    sourceChapters: asNumber(params.sourceChapters) ?? existing?.sourceChapters ?? 10,
    nodes: nodes.length > 0 ? nodes : (existing?.nodes ?? []),
    ...resolveWaveCSimulationHints(params, existing),
    createdAt: existing?.createdAt ?? new Date().toISOString(),
  }
  await saveFramework(pp, framework)
  const formalStats = await stewardCatchFallback(
    LOG_SCOPE,
    "检查可导出章节（造卡超前检测）",
    inspectExportableChapters(pp),
    {
      finalCount: 0,
      draftCount: 0,
      minChapter: null,
      maxChapter: null,
      totalWords: 0,
      finalChapters: [] as ReadonlyArray<{ chapterNumber: number; title: string; path: string }>,
    },
  )
  const latestFormalChapter = formalStats.finalChapters.reduce(
    (max, ch) => (ch.chapterNumber > max ? ch.chapterNumber : max),
    0,
  )
  const mergedFrameworks = [...existingFrameworks.filter((f) => f.id !== framework.id), framework]
  const lookahead = evaluateSimulationLookahead({
    frameworks: mergedFrameworks,
    latestFormalChapter,
    threshold: DEFAULT_SIMULATION_LOOKAHEAD_THRESHOLD,
  })
  tryStewardBumpDataVersion(LOG_SCOPE, options.bumpDataVersion)
  return formatMainControlMcpOutput({
    ok: true,
    action: "upsert_simulation_framework",
    saved: true,
    frameworkId: framework.id,
    nodeCount: framework.nodes.length,
    lookaheadSaturated: lookahead.lookaheadSaturated,
    lookaheadLeadChapters: lookahead.leadChapters,
    lookaheadThreshold: lookahead.threshold,
    maxSimulationCardChapter: lookahead.maxSimulationCardChapter,
    latestFormalChapter: lookahead.latestFormalChapter,
    ...(lookahead.warning ? { lookaheadWarning: lookahead.warning } : {}),
  })
}

async function handleInspectStyleEngine(pp: string, options: ResearchCreativeStudioOptions): Promise<string> {
  const [styleStore, corruption] = await Promise.all([
    loadWritingStyleStore(pp),
    typeof inspectWritingStyleCorruption === "function"
      ? stewardCatchFallback(LOG_SCOPE, "检查文风存储样本完整性", inspectWritingStyleCorruption(pp), null)
      : Promise.resolve(null),
  ])
  const novelConfig = resolveRuntimeNovelConfig(options)
  return formatMainControlMcpOutput({
    ok: true,
    action: "inspect_style_engine",
    enabledStyleId: styleStore.enabledStyleId,
    styles: styleStore.styles.map((s) => ({
      id: s.id,
      name: s.name,
      sourceBook: s.sourceBook,
      constitutionPreview: s.profile.constitution.slice(0, 180),
      sampleCount: s.profile.samples.length,
      updatedAt: s.updatedAt,
    })),
    ...(corruption ? { styleCorruption: corruption } : {}),
    typography: {
      dialoguePunctuationStyle: novelConfig?.dialoguePunctuationStyle ?? null,
      paragraphIndent: novelConfig?.paragraphIndent ?? null,
      quoteConvention: novelConfig?.quoteConvention ?? null,
    },
  })
}

async function handleListUserSkills(pp: string): Promise<string> {
  const config = await loadUserSkillConfig(pp)
  const disabled = new Set(config.disabledSkillIds)
  return formatMainControlMcpOutput({
    ok: true,
    action: "list_user_skills",
    total: config.skills.length,
    enabledCount: resolveEnabledWritingSkills(config).length,
    skills: config.skills.map((s) => ({
      id: s.id,
      name: s.name,
      source: s.source,
      enabled: !disabled.has(s.id),
      description: s.description,
      stages: s.stages,
      priority: s.priority,
    })),
  })
}

async function handleInspectMarketRadar(pp: string): Promise<string> {
  const store = await loadMarketRadarStore(pp)
  return formatMainControlMcpOutput({
    ok: true,
    action: "inspect_market_radar",
    useInContext: store.useInContext,
    updatedAt: store.updatedAt,
    signalCount: store.signals.length,
    health: getMarketRadarHealth(store),
    signals: store.signals.slice(0, 30).map((s) => ({
      signalId: s.signalId,
      topic: s.topic,
      heat: s.heat,
      sourceRef: s.sourceRef,
      origin: s.origin,
      capturedAt: s.capturedAt ?? null,
    })),
  })
}

async function handleDeleteSimulationFramework(
  pp: string,
  params: Record<string, unknown>,
  options: ResearchCreativeStudioOptions,
): Promise<string> {
  const frameworkId = asString(params.frameworkId)
  if (!frameworkId) return "错误：delete_simulation_framework 必须提供 frameworkId。"
  if (!isSafeSingleSegmentId(frameworkId)) {
    return "错误：安全拦截——frameworkId 仅允许单层安全标识（字母/数字/._-，禁止路径穿越）。"
  }
  await deleteFramework(pp, frameworkId)
  tryStewardBumpDataVersion(LOG_SCOPE, options.bumpDataVersion)
  return formatMainControlMcpOutput({ ok: true, action: "delete_simulation_framework", deletedFrameworkId: frameworkId })
}

async function handleDeleteStylePreset(
  pp: string,
  params: Record<string, unknown>,
  options: ResearchCreativeStudioOptions,
): Promise<string> {
  const stylePresetId = asString(params.stylePresetId)
  if (!stylePresetId) return "错误：delete_style_preset 必须提供 stylePresetId。"
  const next = await deleteWritingStylePreset(pp, stylePresetId)
  tryStewardBumpDataVersion(LOG_SCOPE, options.bumpDataVersion)
  return formatMainControlMcpOutput({
    ok: true,
    action: "delete_style_preset",
    deletedStylePresetId: stylePresetId,
    remainingCount: next.styles.length,
    enabledStyleId: next.enabledStyleId,
  })
}

async function handleDeleteUserSkill(
  pp: string,
  params: Record<string, unknown>,
  options: ResearchCreativeStudioOptions,
): Promise<string> {
  const skillId = asString(params.skillId)
  if (!skillId) return "错误：delete_user_skill 必须提供 skillId。"
  const remaining = await withProjectLock(`user-skills:${pp}`, async () => {
    const current = await loadUserSkillConfig(pp)
    const next = deleteWritingSkill(current, skillId)
    await saveUserSkillConfig(pp, next)
    return next.skills.length
  })
  tryStewardBumpDataVersion(LOG_SCOPE, options.bumpDataVersion)
  return formatMainControlMcpOutput({ ok: true, action: "delete_user_skill", deletedSkillId: skillId, remainingCount: remaining })
}

async function handleDeleteMarketRadarSignal(
  pp: string,
  params: Record<string, unknown>,
  options: ResearchCreativeStudioOptions,
): Promise<string> {
  const signalId = asString(params.signalId)
  if (!signalId) return "错误：delete_market_radar_signal 必须提供 signalId。"
  const next = await removeMarketRadarSignal(pp, signalId)
  tryStewardBumpDataVersion(LOG_SCOPE, options.bumpDataVersion)
  return formatMainControlMcpOutput({
    ok: true,
    action: "delete_market_radar_signal",
    deletedSignalId: signalId,
    remainingCount: next.signals.length,
  })
}

type ResearchCreativeHandler = (
  pp: string,
  params: Record<string, unknown>,
  options: ResearchCreativeStudioOptions,
) => Promise<string>

const RESEARCH_CREATIVE_HANDLERS: Readonly<Record<string, ResearchCreativeHandler>> = {
  list_book_analyses: (pp) => handleListBookAnalyses(pp),
  inspect_book_analysis: (pp, params) => handleInspectBookAnalysis(pp, params),
  start_book_analysis_job: handleStartBookAnalysisJob,
  list_simulations: (pp) => handleListSimulations(pp),
  get_simulation_detail: (pp, params) => handleGetSimulationDetail(pp, params),
  upsert_simulation_framework: handleUpsertSimulationFramework,
  start_simulation_job: handleStartSimulationJob,
  delete_simulation_framework: handleDeleteSimulationFramework,
  generate_titles: handleGenerateTitles,
  inspect_creative_hub: (pp, _params, options) => handleInspectCreativeHub(pp, options),
  inspect_style_engine: (pp, _params, options) => handleInspectStyleEngine(pp, options),
  update_style_config: handleUpdateStyleConfig,
  delete_style_preset: handleDeleteStylePreset,
  list_user_skills: (pp) => handleListUserSkills(pp),
  upsert_user_skill: handleUpsertUserSkill,
  delete_user_skill: handleDeleteUserSkill,
  inspect_market_radar: (pp) => handleInspectMarketRadar(pp),
  upsert_market_radar: handleUpsertMarketRadar,
  delete_market_radar_signal: handleDeleteMarketRadarSignal,
}

async function dispatchResearchCreativeAction(
  pp: string,
  action: string,
  params: Record<string, unknown>,
  options: ResearchCreativeStudioOptions,
): Promise<string> {
  const bookAnalysisExt = dispatchBookAnalysisExtensionAction(pp, action, params, options.bumpDataVersion)
  if (bookAnalysisExt) return bookAnalysisExt
  const handler = RESEARCH_CREATIVE_HANDLERS[action]
  if (handler) return handler(pp, params, options)
  return `错误：research_creative_studio 不支持的 action「${action || "(空)"}」。`
}

export function createResearchCreativeStudioTool(
  projectPath: string,
  options: ResearchCreativeStudioOptions = {},
): Tool {
  const autonomyMode: MainControlAutonomyMode = options.autonomyMode ?? "standard"

  const resolveToolPermission = (params: Record<string, unknown>): "auto" | "confirm" => {
    const action = asString(params.action) ?? ""
    const mode = asString(params.mode)?.toLowerCase() ?? ""
    if (action === "upsert_market_radar" && (params.clear === true || mode === "replace")) {
      return "confirm"
    }
    return resolveStewardActionPermission(RESEARCH_CREATIVE_STUDIO_ACTION_TIERS, params, autonomyMode)
  }

  return {
    name: "research_creative_studio",
    category: "action",
    permission: "confirm",
    resolvePermission: resolveToolPermission,
    description:
      "拆文库、故事模拟、标题工坊、创作中枢、文风学习、自定义技能库与市场雷达总管。覆盖 bookAnalysis / storySimulation / titleStudio / creativeHub / styleEngine / skillLibrary / marketRadar。",
    parameters: {
      action: {
        type: "string",
        enum: Object.keys(RESEARCH_CREATIVE_STUDIO_ACTION_TIERS),
        description: "要执行的创意调研操作",
        required: true,
      },
      bookId: { type: "string", description: "拆文参考书或拆文项目 ID" },
      title: { type: "string", description: "拆文作品/推演框架/技能名称" },
      rawText: { type: "string", description: "拆文切章或市场雷达导入原文" },
      frameworkId: { type: "string", description: "故事模拟框架 ID" },
      shortTitle: { type: "string", description: "故事模拟简短标题（不超过 10 字）" },
      userIdea: { type: "string", description: "故事模拟原始创意想法" },
      premise: { type: "string", description: "故事模拟核心前提" },
      simulationMode: {
        type: "string",
        enum: ["event-driven", "free-emergence", "decision-tree", "hybrid"],
        description: "故事模拟模式",
      },
      sourceChapters: { type: "integer", description: "故事模拟参考近期章数（默认 10）" },
      targetWords: { type: "integer", description: "目标字数" },
      nodes: { type: "array", description: "故事模拟节点列表（起承转合）" },
      chapterNumber: { type: "integer", description: "标题工坊目标章号" },
      content: { type: "string", description: "标题工坊参考文本或技能正文" },
      count: { type: "integer", description: "生成候选标题数量（1-5，默认 3）" },
      stylePresetId: { type: "string", description: "文风预设 ID（更新/启用/删除）" },
      enableStyleId: { type: "string", description: "设为当前启用的文风预设 ID（传空串停用）" },
      styleName: { type: "string", description: "文风预设名称" },
      sourceBook: { type: "string", description: "文风来源书名" },
      profilePatch: { type: "object", description: "文风宪法与声音指南补丁" },
      dialoguePunctuationStyle: { type: "string", description: "对话标点样式" },
      paragraphIndent: { type: "string", description: "段落首行缩进样式（如 fullwidth / none）" },
      quoteConvention: { type: "string", description: "引号规范" },
      skillId: { type: "string", description: "自定义写作技能 ID" },
      description: { type: "string", description: "技能描述" },
      enabled: { type: "boolean", description: "技能启用状态" },
      signalId: { type: "string", description: "市场雷达信号 ID" },
      format: {
        type: "string",
        enum: ["json", "markdown", "csv", "tsv"],
        description: "市场雷达导入格式（默认 markdown）",
      },
      mode: {
        type: "string",
        enum: ["merge", "replace"],
        description: "市场雷达导入模式（replace 强制人工确认）",
      },
      clear: { type: "boolean", description: "清空市场雷达全部信号（强制人工确认）" },
      useInContext: { type: "boolean", description: "市场雷达是否注入写作上下文" },
    },
    generatePreview: async (params) => {
      const action = typeof params.action === "string" ? params.action : "unknown"
      const target =
        asString(params.bookId) ??
        asString(params.frameworkId) ??
        asString(params.skillId) ??
        asString(params.stylePresetId) ??
        asString(params.signalId) ??
        asString(params.title) ??
        ""
      const perm = resolveToolPermission(params)
      return `【创意调研总管 · ${perm === "confirm" ? "需确认" : "自动执行"}】research_creative_studio.${action}${target ? ` (${target})` : ""}`
    },
    execute: async (params) => {
      const action = asString(params.action) ?? ""
      const pp = projectPath.trim()
      if (!pp) return "错误：缺少项目路径（projectPath）。"
      try {
        return await dispatchResearchCreativeAction(pp, action, params, options)
      } catch (err) {
        return `错误：research_creative_studio(${action}) 执行失败 - ${toErrorMessage(err)}`
      }
    },
  }
}
