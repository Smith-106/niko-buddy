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
 *
 * 硬边界：
 * - 删除技能/预设/框架一律强制走 `hard_confirm`；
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
import { persistNovelConfigPatch } from "../novel-config-persist"
import { withProjectLock } from "../novel-locks"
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
    generate_titles: "read",
    inspect_creative_hub: "read",
    inspect_style_engine: "read",
    update_style_config: "routine_write",
    delete_style_preset: "hard_confirm",
    list_user_skills: "read",
    upsert_user_skill: "routine_write",
    delete_user_skill: "hard_confirm",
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
  const [chapterStats, drafts, styleStore, bookState, skillConfig] =
    await Promise.all([
      stewardCatchFallback(LOG_SCOPE, "检查可导出章节", inspectExportableChapters(pp), null),
      stewardCatchFallback(LOG_SCOPE, "列出章节草稿", listChapterDrafts(pp), []),
      stewardCatchFallback(LOG_SCOPE, "读取文风库", loadWritingStyleStore(pp), emptyStyleStore),
      stewardCatchFallback(LOG_SCOPE, "读取拆文库状态", loadBookAnalysisLibraryState(pp), null),
      stewardCatchFallback(LOG_SCOPE, "读取自定义写作技能", loadSkills(pp), null),
    ])
  const chapterCount = chapterStats?.finalCount ?? 0
  const enabledStyle = styleStore.styles.find((s) => s.id === styleStore.enabledStyleId) ?? null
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
    simulationFrameworkCount: 0,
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

function resolveCreatedBlankSkillId(current: UserSkillConfig, withBlank: UserSkillConfig): string {
  const existingIds = new Set(current.skills.map((s) => s.id))
  const candidateId = withBlank.selectedSkillId ?? withBlank.skills[0]?.id
  if (candidateId && !existingIds.has(candidateId)) {
    const matched = withBlank.skills.find((s) => s.id === candidateId)
    if (matched) return matched.id
  }
  const newlyAdded = withBlank.skills.find((s) => !existingIds.has(s.id))
  if (newlyAdded) return newlyAdded.id
  const fallback =
    (candidateId ? withBlank.skills.find((s) => s.id === candidateId) : undefined)
    ?? withBlank.skills[0]
  if (!fallback) {
    throw new Error("创建空白写作技能失败：未返回新技能。")
  }
  return fallback.id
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
      resolvedId = resolveCreatedBlankSkillId(current, withBlank)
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

async function handleInspectStyleEngine(pp: string, options: ResearchCreativeStudioOptions): Promise<string> {
  const emptyStyleStore: WritingStyleStore = { version: 1, enabledStyleId: null, styles: [] }
  const [styleStore, corruption] = await Promise.all([
    stewardCatchFallback(LOG_SCOPE, "读取文风库", loadWritingStyleStore(pp), emptyStyleStore),
    typeof inspectWritingStyleCorruption === "function"
      ? stewardCatchFallback(LOG_SCOPE, "检查文风存储样本完整性", inspectWritingStyleCorruption(pp), null)
      : Promise.resolve(null),
  ])
  const novelConfig = resolveRuntimeNovelConfig(options)
  const dialoguePunctuationStyle =
    novelConfig?.dialoguePunctuationStyle ?? novelConfig?.typography?.dialoguePunctuationStyle ?? null
  const paragraphIndent =
    novelConfig?.paragraphIndent ?? novelConfig?.typography?.paragraphIndent ?? null
  const quoteConvention =
    novelConfig?.quoteConvention ?? novelConfig?.typography?.quoteConvention ?? null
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
      dialoguePunctuationStyle,
      paragraphIndent,
      quoteConvention,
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

type ResearchCreativeHandler = (
  pp: string,
  params: Record<string, unknown>,
  options: ResearchCreativeStudioOptions,
) => Promise<string>

const RESEARCH_CREATIVE_HANDLERS: Readonly<Record<string, ResearchCreativeHandler>> = {
  list_book_analyses: (pp) => handleListBookAnalyses(pp),
  inspect_book_analysis: (pp, params) => handleInspectBookAnalysis(pp, params),
  start_book_analysis_job: handleStartBookAnalysisJob,
  generate_titles: handleGenerateTitles,
  inspect_creative_hub: (pp, _params, options) => handleInspectCreativeHub(pp, options),
  inspect_style_engine: (pp, _params, options) => handleInspectStyleEngine(pp, options),
  update_style_config: handleUpdateStyleConfig,
  delete_style_preset: handleDeleteStylePreset,
  list_user_skills: (pp) => handleListUserSkills(pp),
  upsert_user_skill: handleUpsertUserSkill,
  delete_user_skill: handleDeleteUserSkill,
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
    return resolveStewardActionPermission(RESEARCH_CREATIVE_STUDIO_ACTION_TIERS, params, autonomyMode)
  }

  return {
    name: "research_creative_studio",
    category: "action",
    permission: "confirm",
    resolvePermission: resolveToolPermission,
    description:
      "拆文库、标题工坊、创作中枢、文风学习与自定义技能库总管。覆盖 bookAnalysis / titleStudio / creativeHub / styleEngine / skillLibrary。",
    parameters: {
      action: {
        type: "string",
        enum: Object.keys(RESEARCH_CREATIVE_STUDIO_ACTION_TIERS),
        description: "要执行的创意调研操作",
        required: true,
      },
      bookId: { type: "string", description: "拆文参考书或拆文项目 ID" },
      title: { type: "string", description: "拆文作品/技能名称" },
      rawText: { type: "string", description: "拆文切章或市场雷达导入原文" },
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
    },
    generatePreview: async (params) => {
      const action = typeof params.action === "string" ? params.action : "unknown"
      const target =
        asString(params.bookId) ??
        asString(params.skillId) ??
        asString(params.stylePresetId) ??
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
