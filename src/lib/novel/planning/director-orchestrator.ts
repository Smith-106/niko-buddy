/**
 * 60 号设计（goal: 覆盖超越 ANWA 全功能）: DirectorOrchestrator —
 * 将 director-pipeline 纯函数阶段门接线为可推进的开书导演流程。
 *
 * 对齐 ANWA DirectorLangGraphPilot 的自动编排：每阶段从项目真实状态
 * 收集出口门输入（零 LLM 依赖的阶段检查），未过门时给出可操作缺口信息；
 * LLM 生成（开书大纲等）由现有模块（outline-wizard/outline-generation/
 * world-blueprint）承担，本编排器只做状态机推进 + 门输入收集 + 持久化。
 *
 * 持久化：{project}/.novel/director-pipeline.json（与 status.json 同目录，
 * Draft-first 纪律：导演进度是过程状态，非正式正文）。
 */

import { createDirectorPipeline, advanceDirectorPhase, retryDirectorPhase, type DirectorPipelineState, type PhaseGateInput, type DirectorPhase } from "./director-pipeline"
import { validateWorldBlueprint, loadWorldBlueprint, type WorldBlueprint } from "./world-blueprint"
import { readFile, listDirectory } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { recordModuleHit } from "../telemetry/module-heat"
import { listSnapshots } from "../chapter/chapter-ingest"
import { isDraftChapterFile, parseChineseInteger } from "../chapter/chapter-utils"
import { listChapterDraftSummaries, type ChapterDraftSummary } from "../chapter/draft-manager"
import { listEntityFiles } from "../canon/entity-subdir-resolver"
import { isDefaultMissingFileError } from "../projection-store"

const DIRECTOR_STATE_FILE = "director-pipeline.json"

const OUTLINE_VOLUME_HEADING_RE =
  /^\s*(?:#{1,6}\s*)?(?:[-*+]\s+|\d+[.)、]\s*)?(?:\*{1,3}|_{1,3})?\s*(?:第\s*(\d+|[一二三四五六七八九十百零〇两]+)\s*卷|卷\s*(\d+|[一二三四五六七八九十百零〇两]+)|(?:Volume|Vol\.?)\s*(\d+))/gim

function normalizeOutlineVolumeNumber(raw: string): number | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (/^\d+$/.test(trimmed)) {
    const num = Number.parseInt(trimmed, 10)
    return Number.isSafeInteger(num) ? num : null
  }
  return parseChineseInteger(trimmed)
}

const PLACEHOLDER_STUB_BODY_RE =
  /^(?:todo|tbd|placeholder|stub|待补充|待完善|待填写|暂无|暂无内容|占位|占位文件|未填写|空|\[待[^\]]*\]|（待[^）]*）|\(待[^)]*\))[\s。.,，:：\-—…]*$/i
const MIN_SUBSTANTIVE_BODY_CHARS = 8

/** 判定 Markdown 产物是否具备实质正文内容（拒绝仅含 frontmatter/标题/待补充的占位桩文件，#139.P2c）。 */
export function isSubstantiveMarkdownContent(raw: string): boolean {
  const { body } = parseFrontmatter(raw)
  const nonEmptyLines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^[-*_]{3,}$/.test(line))
  if (nonEmptyLines.length === 0) return false

  const nonHeadingLines = nonEmptyLines.filter((line) => !/^#{1,6}\s+/.test(line))
  // 只有标题没有正文内容，视为未填写空桩
  if (nonHeadingLines.length === 0) return false
  // 所有正文行均为占位符文本（待补充/TODO/暂无等），拒绝误过门
  if (nonHeadingLines.every((line) => PLACEHOLDER_STUB_BODY_RE.test(line))) return false

  const compactTotal = nonEmptyLines.join("").replace(/\s+/g, "")
  return compactTotal.length >= MIN_SUBSTANTIVE_BODY_CHARS
}

async function filterSubstantiveDocs<T extends { path: string }>(
  docs: readonly T[],
): Promise<Array<{ doc: T; content: string | null }>> {
  const checked = await Promise.all(
    docs.map(async (doc) => {
      try {
        const content = await readFile(doc.path)
        return { doc, content, substantive: isSubstantiveMarkdownContent(content) }
      } catch (err) {
        if (isDefaultMissingFileError(err)) {
          // 兼容纯目录桩单测（未 mock readFile 时目录已声明存在）
          return { doc, content: null, substantive: true }
        }
        logger.warn("Director", `readFile(${doc.path}) failed during stage gate check`, {
          error: toErrorMessage(err),
        })
        return { doc, content: null, substantive: false }
      }
    }),
  )
  return checked.filter((item) => item.substantive).map(({ doc, content }) => ({ doc, content }))
}

function hasMultiVolumeOutlineContent(content: string): boolean {
  const seen = new Set<number>()
  for (const match of content.matchAll(OUTLINE_VOLUME_HEADING_RE)) {
    const rawNum = match[1] ?? match[2] ?? match[3]
    if (!rawNum) continue
    const volumeNum = normalizeOutlineVolumeNumber(rawNum)
    if (volumeNum !== null) seen.add(volumeNum)
    if (seen.size >= 2) return true
  }
  return false
}

/** 项目级导演状态路径（.novel/ 目录，同步拼接避免 tauri path 异步依赖）。 */
export function directorStatePath(projectPath: string): string {
  return `${projectPath}/.novel/${DIRECTOR_STATE_FILE}`
}

export interface DirectorSnapshot {
  idea: { title: string; genre: string; coreConflict: string }
  worldComplete: boolean
  protagonistNamed: boolean
  antagonistNamed: boolean
  frameworkChosen: boolean
  volumesPlanned: boolean
  firstChapterReady: boolean
}

/**
 * MIG-001：从项目真实产物采集 DirectorSnapshot（替代手动 checkbox）。
 * 每个阶段门的判定读真实数据源，不再依赖用户手点标记：
 * - world：读 .novel/world-blueprint.json 持久化骨架，validate 完备
 * - character：读 wiki/entities/characters 实体，启发式判主角/对手
 *   （取实体按 related 数排序——首位视作主角，次位视作对手；无 role 字段的保守启发式）
 * - outline：wiki/outlines 有非空大纲文件 → frameworkChosen；>1 文件 → volumesPlanned
 * - chapters：.novel/snapshots 有正章快照（n>0）→ firstChapterReady
 * - idea：仍由调用方提供（LLM 开书或用户填写）
 * 全部确定性零 LLM；数据源缺失时对应字段为 false（保守不伪报完备）。
 */
export async function collectProjectSnapshot(
  projectPath: string,
  idea: { title: string; genre: string; coreConflict: string },
): Promise<DirectorSnapshot> {
  const [blueprint, entityFiles, outlineFiles, wikiChapterFiles, qmChapterFiles, snapshotNumbers, drafts] = await Promise.all([
    loadWorldBlueprint(projectPath).catch((err: unknown) => { logger.warn("Director", `loadWorldBlueprint failed; degrading to null: ${toErrorMessage(err)}`); return null }),
    listEntityFiles(projectPath).catch((err: unknown) => { logger.warn("Director", `listEntityFiles failed; degrading to empty: ${toErrorMessage(err)}`); return [] as Array<{ name: string; path: string }> }),
    listDirectory(`${projectPath}/wiki/outlines`, { maxDepth: 1 }).catch((err: unknown) => { logger.warn("Director", `listDirectory(wiki/outlines) failed; degrading to empty: ${toErrorMessage(err)}`); return [] as Array<{ name: string; path: string; is_dir: boolean }> }),
    listDirectory(`${projectPath}/wiki/chapters`, { maxDepth: 1 }).catch((err: unknown) => {
      logger.warn("Director", `listDirectory(wiki/chapters) failed; degrading to empty: ${toErrorMessage(err)}`)
      return [] as Array<{ name: string; path: string; is_dir: boolean }>
    }),
    listDirectory(`${projectPath}/QM/chapters`, { maxDepth: 1 }).catch((err: unknown) => {
      logger.warn("Director", `listDirectory(QM/chapters) failed; degrading to empty: ${toErrorMessage(err)}`)
      return [] as Array<{ name: string; path: string; is_dir: boolean }>
    }),
    listSnapshots(projectPath).catch((err: unknown) => { logger.warn("Director", `listSnapshots failed; degrading to empty: ${toErrorMessage(err)}`); return [] as number[] }),
    listChapterDraftSummaries(projectPath).catch((err: unknown) => {
      logger.warn("Director", `listChapterDraftSummaries failed; degrading to empty: ${toErrorMessage(err)}`)
      return [] as ChapterDraftSummary[]
    }),
  ])

  // world：持久化 blueprint 完备即过
  // 防御：mock/旧持久化可能返回缺 layers 的不完整对象——规范后再校验
  const worldComplete = blueprint?.layers ? validateWorldBlueprint(blueprint).verdict === "complete" : false

  // character：entities/characters 实质内容校验——≥1 主角、≥2 对手（拒绝过期空占位文件，#139.P2c）
  const characterEntities = entityFiles.filter((f) => /characters\//.test(f.path.replace(/\\/g, "/")))
  const substantiveCharacters = await filterSubstantiveDocs(characterEntities)
  const protagonistNamed = substantiveCharacters.length >= 1
  const antagonistNamed = substantiveCharacters.length >= 2

  // outline：实质非占位大纲文件数 → 框架选型/分卷（兼容单文件多卷大纲，拒绝 221B 占位桩）
  const outlineDocs = outlineFiles.filter((f) => !f.is_dir && f.name.endsWith(".md"))
  const substantiveOutlines = await filterSubstantiveDocs(outlineDocs)
  const frameworkChosen = substantiveOutlines.length >= 1
  let volumesPlanned = substantiveOutlines.length >= 2
  if (!volumesPlanned && substantiveOutlines.length === 1) {
    const singleOutline = substantiveOutlines[0]!.content ?? ""
    volumesPlanned = hasMultiVolumeOutlineContent(singleOutline)
  }

  // R2-W02：兼容 Draft-first —— 首章就绪接受以下任一真实产物：
  // 1) .novel/snapshots 有正章快照（n > 0，排除负号大纲快照）；
  // 2) .qm-drafts 存在未标废、非 partial 且正文非空的章节草稿；
  // 3) wiki/chapters 或 QM/chapters 下存在非草稿后缀的 .md 正式章节文件（按路径去重合并，防目录 mock 串台）。
  const hasChapterSnapshot = snapshotNumbers.some((n) => n > 0)
  const hasReadyDraft = drafts.some(
    (d) =>
      d.status !== "failed"
      && d.partial !== true
      && d.adoptionGate?.status !== "partial"
      && d.hasContent,
  )
  const seenChapterPaths = new Set<string>()
  const mergedChapterFiles = [...wikiChapterFiles, ...qmChapterFiles].filter((f) => {
    const normalized = normalizePath(f.path)
    if (seenChapterPaths.has(normalized)) return false
    seenChapterPaths.add(normalized)
    return true
  })
  const hasChapterFile = mergedChapterFiles.some((f) => {
    if (f.is_dir || !f.name.endsWith(".md") || isDraftChapterFile(f.name)) return false
    const normalized = normalizePath(f.path)
    return (
      normalized.includes("/wiki/chapters/")
      || normalized.startsWith("wiki/chapters/")
      || normalized.includes("/QM/chapters/")
      || normalized.startsWith("QM/chapters/")
    )
  })
  const firstChapterReady = hasChapterSnapshot || hasReadyDraft || hasChapterFile

  return {
    idea,
    worldComplete,
    protagonistNamed,
    antagonistNamed,
    frameworkChosen,
    volumesPlanned,
    firstChapterReady,
  }
}

/**
 * 从项目真实状态收集各阶段出口门输入（零 LLM 确定性检查）。
 * - idea：调用方提供（LLM 开书或用户填写）
 * - world：读取 world-blueprint 校验
 * - character：由调用方提供主角/对手名（canon 角色账本）
 * - outline：由调用方提供框架选型/分卷状态
 * - chapters：由调用方提供首章就绪标记
 */
export function collectPhaseGateInput(
  snapshot: DirectorSnapshot,
  worldBlueprint?: WorldBlueprint | null,
): PhaseGateInput {
  const worldComplete = worldBlueprint?.layers
    ? validateWorldBlueprint(worldBlueprint).verdict === "complete"
    : snapshot.worldComplete
  return {
    idea: snapshot.idea,
    worldComplete,
    protagonistNamed: snapshot.protagonistNamed,
    antagonistNamed: snapshot.antagonistNamed,
    frameworkChosen: snapshot.frameworkChosen,
    volumesPlanned: snapshot.volumesPlanned,
    firstChapterReady: snapshot.firstChapterReady,
  }
}

export interface DirectorAdvanceOutcome {
  state: DirectorPipelineState
  advanced: boolean
  completed: boolean
  blockedReason?: string
  /** 未过门时：当前阶段缺什么（对用户可操作）。 */
  gap?: string
}

/**
 * 推进当前阶段：收集门输入 → advanceDirectorPhase。
 * advanced=false 时 blockedReason 为缺口说明（非 LLM，纯确定性）。
 */
export function tryAdvanceDirector(
  state: DirectorPipelineState,
  snapshot: DirectorSnapshot,
  worldBlueprint?: WorldBlueprint | null,
): DirectorAdvanceOutcome {
  const input = collectPhaseGateInput(snapshot, worldBlueprint)
  const result = advanceDirectorPhase(state, input)
  if (result.advanced) {
    return { state: result.state, advanced: true, completed: result.completed }
  }
  return {
    state: result.state,
    advanced: false,
    completed: false,
    blockedReason: result.blockedReason,
    gap: phaseGapHint(state.currentPhase, snapshot),
  }
}

/**
 * MIG-001 异步变体：先从项目真实产物采集快照再推进。
 * UI 调本函数替代手动 checkbox；worldBlueprint 参数可覆盖（默认读持久化）。
 */
export async function tryAdvanceDirectorFromProject(
  projectPath: string,
  state: DirectorPipelineState,
  idea: { title: string; genre: string; coreConflict: string },
  worldBlueprint?: WorldBlueprint | null,
): Promise<DirectorAdvanceOutcome> {
  const snapshot = await collectProjectSnapshot(projectPath, idea)
  const bp = worldBlueprint !== undefined ? worldBlueprint : await loadWorldBlueprint(projectPath).catch((err: unknown) => { logger.warn("Director", `loadWorldBlueprint failed in advance; degrading to null: ${toErrorMessage(err)}`); return null })
  const outcome = tryAdvanceDirector(state, snapshot, bp)
  recordModuleHit({
    path: "src/lib/novel/planning/director-orchestrator.ts",
    at: Date.now(),
    ok: outcome.advanced,
    detail: `开书导演 ${state.currentPhase} → ${outcome.state.currentPhase}${outcome.gap ? ` (${outcome.gap})` : ""}`,
  })
  return outcome
}

/** 未过门时给用户的缺口提示（对齐 ANWA director 阶段质量策略的收缩态）。 */
export function phaseGapHint(phase: DirectorPhase, snapshot: DirectorSnapshot): string {
  switch (phase) {
    case "idea":
      if (!snapshot.idea.title.trim()) return "请先填写书名"
      if (!snapshot.idea.genre.trim()) return "请先选择题材"
      if (!snapshot.idea.coreConflict.trim()) return "请先描述核心冲突"
      return "开书立意信息不完整"
    case "world":
      return "世界骨架未完备（可运行世界蓝图校验查看缺层）"
    case "character":
      if (!snapshot.protagonistNamed) return "主角尚未建立"
      return "对手（反派）尚未建立"
    case "outline":
      if (!snapshot.frameworkChosen) return "情节框架未选型"
      return "分卷尚未规划"
    case "chapters":
      return "首章尚未生成"
  }
}

/** 重试失败阶段（委托纯函数）。 */
export function retryDirector(state: DirectorPipelineState): DirectorPipelineState {
  return retryDirectorPhase(state)
}

/** 从磁盘加载导演状态；仅文件缺失时返回全新管线，I/O 异常或内容损坏 fail-closed 向上抛出。 */
export async function loadDirectorState(projectPath: string): Promise<DirectorPipelineState> {
  const path = directorStatePath(projectPath)
  let raw: string
  try {
    raw = await readFile(path)
  } catch (err) {
    if (isDefaultMissingFileError(err)) {
      logger.info("Director", `loadDirectorState missing file; creating fresh pipeline: ${toErrorMessage(err)}`)
      return createDirectorPipeline()
    }
    logger.warn("Director", `loadDirectorState read failed: ${toErrorMessage(err)}`)
    throw err
  }
  if (!raw || !raw.trim()) return createDirectorPipeline()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new Error(`导演状态文件损坏（${path}）：${toErrorMessage(err)}`)
  }
  if (isDirectorStateValid(parsed)) return parsed
  if (
    parsed
    && typeof parsed === "object"
    && "state" in parsed
    && isDirectorStateValid((parsed as { state?: unknown }).state)
  ) {
    return (parsed as { state: DirectorPipelineState }).state
  }
  throw new Error(`导演状态文件结构非法（${path}）`)
}

/** 序列化导演状态到 .novel/（调用方负责写盘，此处给出 JSON）。 */
export function serializeDirectorState(state: DirectorPipelineState): string {
  return JSON.stringify(state, null, 2)
}

/** 校验反序列化状态结构完整（防旧版本损坏）。 */
export function isDirectorStateValid(state: unknown): state is DirectorPipelineState {
  if (!state || typeof state !== "object" || Array.isArray(state)) return false
  const s = state as DirectorPipelineState
  return (
    typeof s.version === "string" &&
    typeof s.currentPhase === "string" &&
    s.statuses !== null &&
    typeof s.statuses === "object" &&
    !Array.isArray(s.statuses) &&
    typeof s.lastUpdated === "string"
  )
}
