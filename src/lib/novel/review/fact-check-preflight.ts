/**
 * fact-check-preflight.ts — G4 前置事实核查机械 preflight 与共享章读盘器。
 *
 * 纪律（Consistency P0 > Anti-AI P1 > Quality P2）：
 * - 在 Stage 4 / Stage 5.5 / Stage 7.6 语义审查（reviewChapter / 6-dim）启动之前，
 *   先执行确定性数值事实核查（ordinal regression → P0 error；cardinal drift → warning）
 *   与章节快照对比核查（blocking → P0 error；high → warning）。
 * - 命中 P0 error 时由 runFullReviewWithSixDim 立即短路 LLM 审查并送入 Stage 5 返修闭环；
 *   目录/文件不存在（ENOENT）静默跳过不阻断首章或无快照项目，真实 I/O 异常或 JSON 损坏则 fail-closed 上报 P0 error。
 */

import { listDirectory, readFile } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import { isDefaultMissingFileError } from "../projection-store"
import { listSnapshots, loadSnapshot, type ChapterSnapshot } from "../chapter/chapter-ingest"
import { parseChapterNumber } from "../chapter/chapter-meta"
import { extractChapterNumber, flattenMdFiles, isDraftChapterFile } from "../chapter/chapter-utils"
import { loadCharacterStates } from "../character/character-state"
import { runFactCheck, type FactCheckResult } from "../memory/fact-snapshot"
import { runNumericFactCheck, type NumericFactFinding } from "../canon/numeric-fact-checker"
import { loadWorldBlueprint } from "../planning/world-blueprint"
import type { NovelReviewResult } from "./review-adapter"

export interface LoadedProjectChapter {
  chapter: number
  text: string
}

export interface FactCheckPreflightResult {
  reviewResults: NovelReviewResult[]
  blockingCount: number
  warningCount: number
  checkedChapterCount: number
  checkedSnapshotCount: number
}

export interface FactCheckPreflightOptions {
  chapterText: string
  knownSubjects?: string[]
  draftSnapshot?: ChapterSnapshot
}

const ORDINAL_REGRESSION_MARKER = "序数类只允许递增"

/**
 * 共享章读盘器：优先读取 `wiki/chapters/` 下已按章号排序的正式章节（过滤草稿后缀）；
 * 若不存在或无可读正式章，则回退读取 `.novel/chapters/{n}/draft.md`。
 * 任何读盘异常记录 warn 并降级为已有结果 / []。
 */
export async function loadProjectChaptersForFactCheck(
  projectPath: string,
  options?: { failLoud?: boolean },
): Promise<LoadedProjectChapter[]> {
  if (!projectPath.trim()) return []
  const failLoud = options?.failLoud === true
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  const chapters: LoadedProjectChapter[] = []

  const wikiChaptersDir = `${root}/wiki/chapters`
  const wikiNodes = await listDirectory(wikiChaptersDir).catch((err: unknown) => {
    if (failLoud && !isExpectedMissingError(err)) throw err
    logger.warn("FactCheckPreflight", `list wiki/chapters failed (non-fatal): ${toErrorMessage(err)}`)
    return []
  })
  const formalFiles = flattenMdFiles(wikiNodes).filter((f) => !isDraftChapterFile(f.name))
  const formalByChapter = new Map<number, string>()
  for (const file of formalFiles) {
    const raw = await readFile(file.path).catch((err: unknown) => {
      if (failLoud && !isExpectedMissingError(err)) throw err
      logger.warn("FactCheckPreflight", `read formal chapter ${file.name} failed (non-fatal): ${toErrorMessage(err)}`)
      return ""
    })
    if (!raw) continue
    const parsed = parseFrontmatter(raw)
    const fmNum = parseChapterNumber(parsed.frontmatter?.chapter_number)
    const chNum = fmNum ?? extractChapterNumber(file.name.replace(/\.md$/i, ""))
    const body = parsed.body.trim()
    if (chNum !== null && Number.isSafeInteger(chNum) && chNum > 0 && body) {
      formalByChapter.set(chNum, body)
    }
  }
  for (const [chapter, text] of [...formalByChapter.entries()].sort((a, b) => a[0] - b[0])) {
    chapters.push({ chapter, text })
  }

  if (chapters.length === 0) {
    const chaptersDir = `${root}/.novel/chapters`
    const dirs = await listDirectory(chaptersDir).catch((err: unknown) => {
      if (failLoud && !isExpectedMissingError(err)) throw err
      logger.warn("FactCheckPreflight", `list chapters dir failed (non-fatal): ${toErrorMessage(err)}`)
      return []
    })
    const chapterDirs = dirs
      .filter((d) => d.is_dir && /^\d+$/.test(d.name))
      .map((d) => ({ chapter: Number(d.name), dir: d.name }))
      .sort((a, b) => a.chapter - b.chapter)
    for (const { chapter, dir } of chapterDirs) {
      const text = await readFile(`${chaptersDir}/${dir}/draft.md`).catch((err: unknown) => {
        if (failLoud && !isExpectedMissingError(err)) throw err
        logger.warn("FactCheckPreflight", `read chapter ${chapter} failed (non-fatal): ${toErrorMessage(err)}`)
        return ""
      })
      if (text) chapters.push({ chapter, text })
    }
  }

  return chapters
}

/**
 * 将 `runNumericFactCheck` 结果转为审查门控 findings：
 * - 序数类单调性回退（境界/层级倒退）升格为 P0 `severity: "error"`，强制阻断进入返修；
 * - 基数类数值飘移保留 `severity: "warning"`（避免合理财物/人数增减误杀）；
 * - 若传入 `targetChapter`，仅保留归属当前章（`f.chapter === targetChapter`）的发现。
 */
export function numericFindingsToReviewResults(
  findings: readonly NumericFactFinding[],
  targetChapter?: number,
): NovelReviewResult[] {
  const out: NovelReviewResult[] = []
  for (const f of findings) {
    const isOrdinalRegression = f.message.includes(ORDINAL_REGRESSION_MARKER)
    const blamesTargetForLaterRegression =
      targetChapter !== undefined &&
      isOrdinalRegression &&
      f.chapter > targetChapter &&
      f.evidence.includes(`ch${targetChapter}=`)
    if (targetChapter !== undefined && f.chapter !== targetChapter && !blamesTargetForLaterRegression) continue
    const isForbidAbility = f.ref.startsWith("power:") && f.evidence.includes("; forbid=")
    out.push({
      severity: isOrdinalRegression ? "error" : "warning",
      type: "consistency_mechanical",
      message: f.message,
      evidence: f.evidence,
      relatedMemory: isForbidAbility ? ".novel/world-blueprint.json" : "numeric-fact-checker",
      suggestion: isOrdinalRegression
        ? "修正序数/境界/层级回退或显式交代跌境原因后再推进后续章节"
        : isForbidAbility
          ? "修正越阶使用的能力表述，或先推进角色境界 / 在世界观力量体系中调整禁词与豁免语境"
          : "核对跨章金额/度量/数量是否发生合理变化，避免笔误导致前后矛盾",
      continuityMeta: {
        subtype: isOrdinalRegression
          ? "fact_check_ordinal_regression"
          : isForbidAbility
            ? "fact_check_power_forbid_ability"
            : "fact_check_numeric_drift",
        ref: f.ref,
        chapter: f.chapter,
      },
    })
  }
  return out
}

/**
 * 将章节快照 `runFactCheck` 矛盾转为审查门控 findings：
 * - `blocking` → P0 `severity: "error"`；
 * - `high` → `severity: "warning"`；
 * - `medium` / `low` → `severity: "info"`；
 * - 若传入 `targetChapter`，仅保留涉及当前章（`chapters` 包含 `targetChapter`）的发现。
 */
export function snapshotFactCheckToReviewResults(
  results: readonly FactCheckResult[],
  targetChapter?: number,
): NovelReviewResult[] {
  const out: NovelReviewResult[] = []
  for (const r of results) {
    if (
      targetChapter !== undefined
      && r.chapters[0] !== targetChapter
      && r.chapters[1] !== targetChapter
    ) {
      continue
    }
    const severity: NovelReviewResult["severity"] =
      r.severity === "blocking" ? "error" : r.severity === "high" ? "warning" : "info"
    out.push({
      severity,
      type: "consistency_mechanical",
      message: r.message,
      evidence: `${r.evidenceA} vs ${r.evidenceB}`,
      relatedMemory: ".novel/snapshots",
      suggestion: r.suggestion || "修正当前章正文中的位置/道具/时间线/势力事实矛盾",
      continuityMeta: {
        subtype: `fact_check_${r.type}`,
        ref: `snapshot:${r.type}:ch${r.chapters[0]}-${r.chapters[1]}`,
        chapter: targetChapter ?? r.chapters[1],
      },
    })
  }
  return out
}

async function resolveKnownSubjects(
  projectPath: string,
  explicit?: string[],
  options?: { failLoud?: boolean },
): Promise<string[]> {
  if (explicit !== undefined) return explicit
  try {
    const store = await loadCharacterStates(projectPath)
    return (store.characters ?? [])
      .map((c) => c.characterName.trim())
      .filter((name) => name.length > 0)
  } catch (err: unknown) {
    if (options?.failLoud === true && !isExpectedMissingError(err)) throw err
    logger.warn("FactCheckPreflight", `load character states failed (non-fatal): ${toErrorMessage(err)}`)
    return []
  }
}

/**
 * 前置事实核查主入口（在 Stage 4 / Stage 5.5 / Stage 7.6 语义审查前执行）。
 * 对 ENOENT / 空正文 / 无历史章一律静默返回空集（fail-open），绝不阻断常规写入。
 */
function isExpectedMissingError(err: unknown): boolean {
  if (isFileNotFoundError(err) || isDefaultMissingFileError(err)) return true
  // 纯 Node 单测无 Tauri/DOM 环境且未 mock fs 命令时，invoke 抛 window is not defined / __TAURI_INTERNALS__
  return /\bwindow is not defined\b|\b__TAURI_INTERNALS__\b/i.test(toErrorMessage(err))
}

function makeFactCheckPreflightError(stage: string, err: unknown): NovelReviewResult {
  const detail = toErrorMessage(err)
  return {
    severity: "error",
    type: "consistency_mechanical",
    message: `前置事实核查（${stage}）失败（已按 Fail-Closed 阻断）：${detail}`,
    evidence: `fact_check_preflight_failed:${stage}`,
    relatedMemory: ".novel/snapshots",
    suggestion: "请检查历史章节或 .novel/snapshots 完整性与可读性后重新执行事实核查。",
  }
}

async function runNumericFactCheckPhase(
  projectPath: string,
  validTargetChapter: number | undefined,
  options: FactCheckPreflightOptions,
): Promise<{ reviewResults: NovelReviewResult[]; checkedChapterCount: number }> {
  const [loadedChapters, blueprint] = await Promise.all([
    loadProjectChaptersForFactCheck(projectPath, { failLoud: true }),
    loadWorldBlueprint(projectPath).catch((err: unknown) => {
      if (isExpectedMissingError(err)) return null
      logger.warn("FactCheckPreflight", `loadWorldBlueprint failed: ${toErrorMessage(err)}`)
      throw err
    }),
  ])
  const priorChapters = validTargetChapter !== undefined
    ? loadedChapters.filter((c) => c.chapter < validTargetChapter)
    : loadedChapters
  const laterChapters = validTargetChapter !== undefined
    ? loadedChapters.filter((c) => c.chapter > validTargetChapter)
    : []
  const hasPowerSystems = (blueprint?.powerSystems?.length ?? 0) > 0
  if (priorChapters.length === 0 && laterChapters.length === 0 && !hasPowerSystems) {
    return { reviewResults: [], checkedChapterCount: 0 }
  }
  const targetCh =
    validTargetChapter ?? (priorChapters.length > 0 ? priorChapters[priorChapters.length - 1]!.chapter + 1 : 1)
  const knownSubjects = await resolveKnownSubjects(projectPath, options.knownSubjects, { failLoud: true })
  const candidates = [...priorChapters, { chapter: targetCh, text: options.chapterText }, ...laterChapters]
  const numericFindings = runNumericFactCheck(
    candidates,
    knownSubjects,
    hasPowerSystems ? { powerSystems: blueprint!.powerSystems } : undefined,
  )
  return {
    reviewResults: numericFindingsToReviewResults(numericFindings, targetCh),
    checkedChapterCount: candidates.length,
  }
}

export async function runFactCheckMechanicalPreflight(
  projectPath: string,
  chapterNumber: number | undefined,
  options: FactCheckPreflightOptions,
): Promise<FactCheckPreflightResult> {
  const empty: FactCheckPreflightResult = {
    reviewResults: [],
    blockingCount: 0,
    warningCount: 0,
    checkedChapterCount: 0,
    checkedSnapshotCount: 0,
  }
  if (!projectPath.trim() || !options.chapterText.trim()) return empty

  const validTargetChapter =
    chapterNumber !== undefined && Number.isSafeInteger(chapterNumber) && chapterNumber > 0
      ? chapterNumber
      : undefined

  const reviewResults: NovelReviewResult[] = []
  let checkedChapterCount = 0
  let checkedSnapshotCount = 0

  // (1) 正文跨章数值事实与力量体系前置检查
  try {
    const numericPhase = await runNumericFactCheckPhase(projectPath, validTargetChapter, options)
    checkedChapterCount = numericPhase.checkedChapterCount
    reviewResults.push(...numericPhase.reviewResults)
  } catch (err) {
    logger.warn("FactCheckPreflight", `Numeric preflight failed (fail-closed): ${toErrorMessage(err)}`)
    if (!isExpectedMissingError(err)) {
      reviewResults.push(makeFactCheckPreflightError("numeric", err))
    }
  }

  // (2) 快照规则事实一致性前置检查（若存在 targetChapter 快照或调用方传入 draftSnapshot）
  try {
    const snapNumbers = await Promise.resolve()
      .then(() => listSnapshots(projectPath, { failLoud: true }))
      .catch((err: unknown) => {
        if (isExpectedMissingError(err)) {
          return [] as number[]
        }
        throw err
      })
    const targetSnapNum = validTargetChapter ?? options.draftSnapshot?.chapterNumber
    // 仅纳入正章号快照（outline-001.snapshot.json 解析为 -1，不可与正文第 1 章交叉比对导致误杀）；
    // 与数值核查对称：同时纳入前序（< targetSnapNum）与后序（> targetSnapNum）已提交快照，检测插写/返修引发的后序矛盾。
    const filteredNumbers = (targetSnapNum !== undefined
      ? snapNumbers.filter((n) => n > 0 && (n !== targetSnapNum || !options.draftSnapshot))
      : snapNumbers.filter((n) => n > 0))
    const loadedSnaps = (await Promise.all(filteredNumbers.map((n) => loadSnapshot(projectPath, n, { failLoud: true }))))
      .filter((s): s is ChapterSnapshot => s !== null && s.chapterNumber > 0)
    const targetSnap = options.draftSnapshot
      ? (targetSnapNum !== undefined
          ? { ...options.draftSnapshot, chapterNumber: targetSnapNum }
          : options.draftSnapshot)
      : loadedSnaps.find((s) => targetSnapNum !== undefined && s.chapterNumber === targetSnapNum)
    const combinedSnaps = options.draftSnapshot
      ? [...loadedSnaps.filter((s) => s.chapterNumber !== targetSnap?.chapterNumber), ...(targetSnap ? [targetSnap] : [])]
      : loadedSnaps

    if (combinedSnaps.length >= 2 && targetSnap) {
      checkedSnapshotCount = combinedSnaps.length
      const report = await runFactCheck(combinedSnaps, { projectPath })
      reviewResults.push(...snapshotFactCheckToReviewResults(report.results, targetSnap.chapterNumber))
    }
  } catch (err) {
    logger.warn("FactCheckPreflight", `Snapshot fact preflight failed (fail-closed): ${toErrorMessage(err)}`)
    if (!isExpectedMissingError(err)) {
      reviewResults.push(makeFactCheckPreflightError("snapshot", err))
    }
  }

  const blockingCount = reviewResults.filter((r) => r.severity === "error").length
  const warningCount = reviewResults.filter((r) => r.severity === "warning").length
  return {
    reviewResults,
    blockingCount,
    warningCount,
    checkedChapterCount,
    checkedSnapshotCount,
  }
}
