// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * runtime-determinism-guards.ts — 运行时确定性护栏模块（Issue #220-3）。
 *
 * 100% 零 LLM、零磁盘写纯函数，提供 4 类长篇防退化护栏：
 * 1. 模糊段落节奏 / 章尾钩子结构克隆检测（容错余弦/Jaccard + 章尾 2 段 + 句级 n-gram）
 * 2. 连续 RPG 属性面板 / 清单倾倒检测（默认连续 >= 6 行键值堆叠）
 * 3. 可配置提示词 / 大纲元指令泄漏检测（默认覆盖常见作者/大纲指令词，支持扩展与豁免）
 * 4. 体裁时代违和词预设包（modern_business_ecom / modern_tech_slang / modern_institution + 白名单豁免）
 */

import {
  computeFuzzyStructuralProfile,
  computeFuzzyStructuralSimilarity,
  type FuzzyStructuralSimilarity,
} from "../planning/narrative-echo-detector"
import type { NovelReviewResult } from "./review-adapter"

// ── 1. 模糊段落节奏 / 章尾钩子结构克隆检测 ───────────────────────────────

export interface RecentChapterTextRef {
  chapterNumber: number
  text: string
}

export interface StructuralCloneOptions {
  /** 触发 warning 的综合相似度阈值（默认 0.78）。 */
  warnThreshold?: number
  /** 触发 error/阻断的综合相似度阈值（默认 0.90）。 */
  blockThreshold?: number
  /** 最少非空段落数，过短草稿跳过克隆判定（默认 4）。 */
  minParagraphs?: number
  /** 最多回溯最近多少章（默认 5）。 */
  windowSize?: number
}

export interface StructuralCloneFinding {
  matchedChapter: number
  severity: "error" | "warning"
  similarity: FuzzyStructuralSimilarity
  message: string
  evidence: string
}

export interface StructuralCloneReport {
  passed: boolean
  findings: StructuralCloneFinding[]
  highestScore: number
}

function detectStructuralClone(
  currentText: string,
  recentChapters: readonly RecentChapterTextRef[],
  options?: StructuralCloneOptions,
): StructuralCloneReport {
  const warnThreshold = options?.warnThreshold ?? 0.78
  const blockThreshold = options?.blockThreshold ?? 0.9
  const minParagraphs = options?.minParagraphs ?? 4
  const windowSize = options?.windowSize ?? 5

  const currentProfile = computeFuzzyStructuralProfile(currentText)
  if (currentProfile.paragraphCount < minParagraphs || recentChapters.length === 0) {
    return { passed: true, findings: [], highestScore: 0 }
  }

  const candidates = [...recentChapters]
    .sort((a, b) => b.chapterNumber - a.chapterNumber)
    .slice(0, Math.max(1, windowSize))

  const findings: StructuralCloneFinding[] = []
  let highestScore = 0

  for (const prev of candidates) {
    const prevProfile = computeFuzzyStructuralProfile(prev.text)
    if (prevProfile.paragraphCount < minParagraphs) continue
    const sim = computeFuzzyStructuralSimilarity(currentProfile, prevProfile)
    if (sim.score > highestScore) highestScore = sim.score
    if (sim.score < warnThreshold) continue

    const isBlock = sim.score >= blockThreshold && sim.endingHookSimilarity >= 0.75
    const severity: "error" | "warning" = isBlock ? "error" : "warning"
    findings.push({
      matchedChapter: prev.chapterNumber,
      severity,
      similarity: sim,
      message: `结构防套模克隆${isBlock ? "阻断" : "警告"}：本章与第 ${prev.chapterNumber} 章综合结构相似度 ${(sim.score * 100).toFixed(1)}%（段长余弦 ${(sim.bucketCosine * 100).toFixed(0)}% / Jaccard ${(sim.bucketJaccard * 100).toFixed(0)}% / 章尾钩子 ${(sim.endingHookSimilarity * 100).toFixed(0)}%）`,
      evidence: `matchedChapter=${prev.chapterNumber}, score=${sim.score}, bucketCosine=${sim.bucketCosine}, bucketJaccard=${sim.bucketJaccard}, endingHook=${sim.endingHookSimilarity}, ngram=${sim.ngramOverlapScore}`,
    })
  }

  return {
    passed: !findings.some((f) => f.severity === "error"),
    findings,
    highestScore,
  }
}

// ── 2. 连续 RPG 属性面板 / 清单倾倒检测 ───────────────────────────────────

export interface AttributePanelDumpOptions {
  /** 连续面板/键值行数触发阈值（默认 6）。 */
  minConsecutiveLines?: number
  /** 命中严重度（默认 "error"）。 */
  severity?: "error" | "warning"
}

export interface AttributePanelDumpFinding {
  startLine: number
  endLine: number
  lineCount: number
  severity: "error" | "warning"
  excerpt: string
  message: string
  evidence: string
}

const PANEL_KV_LINE_RE =
  /^\s*(?:[-*•·▪▫]\s*)?(?:【[^】]{1,12}】|\[[^\]]{1,16}\])?\s*[\u4e00-\u9fffA-Za-z0-9_]{1,10}\s*[：:]\s*\S+/u
const PANEL_BRACKET_KV_RE = /^\s*(?:\[[^\]：:]{1,14}\s*[：:]\s*[^\]]+\]|【[^】]{1,14}】\s*\S+)/u
const PANEL_DIALOGUE_QUOTE_RE = /[“”「」『』"]/

function isAttributePanelLine(rawLine: string): boolean {
  const line = rawLine.trim()
  if (!line || line.length > 68) return false
  if (PANEL_DIALOGUE_QUOTE_RE.test(line)) return false
  return PANEL_KV_LINE_RE.test(line) || PANEL_BRACKET_KV_RE.test(line)
}

function detectAttributePanelDump(
  text: string,
  options?: AttributePanelDumpOptions,
): AttributePanelDumpFinding[] {
  const minLines = Math.max(2, Math.floor(options?.minConsecutiveLines ?? 6))
  const severity: "error" | "warning" = options?.severity ?? "error"
  const rawLines = text.split(/\r?\n/)
  const findings: AttributePanelDumpFinding[] = []

  let runStart = -1
  let runEnd = -1
  let runLines: string[] = []

  const flushRun = () => {
    if (runLines.length >= minLines) {
      const excerpt = runLines.slice(0, 3).join(" / ").slice(0, 120)
      findings.push({
        startLine: runStart,
        endLine: runEnd,
        lineCount: runLines.length,
        severity,
        excerpt,
        message: `检测到连续 ${runLines.length} 行属性面板/清单倾倒（第 ${runStart}-${runEnd} 行，阈值 >= ${minLines} 行）`,
        evidence: `lines=${runStart}-${runEnd}, count=${runLines.length}, sample="${excerpt}"`,
      })
    }
    runStart = -1
    runEnd = -1
    runLines = []
  }

  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i]!.trim()
    if (!trimmed) {
      continue
    }
    if (isAttributePanelLine(trimmed)) {
      if (runStart === -1) runStart = i + 1
      runEnd = i + 1
      runLines.push(trimmed)
    } else {
      flushRun()
    }
  }
  flushRun()
  return findings
}

// ── 3. 可配置提示词 / 大纲元指令泄漏检测 ──────────────────────────────────

const DEFAULT_META_INSTRUCTION_TERMS: readonly string[] = [
  "零开口",
  "零掀盖",
  "本章任务",
  "卡点设计",
  "情绪曲线",
  "爽点节拍",
  "伏笔回收点",
  "【大纲】",
  "[大纲]",
  "【本章目标】",
  "【章末钩子】",
  "【爽点】",
  "【节奏提示】",
  "【写作指令】",
  "【待补充】",
  "细纲要求",
  "钩子设计",
  "POV视角：",
  "字数要求：",
  "TODO",
  "FIXME",
  "TBD",
] as const

export interface MetaInstructionLeakOptions {
  /** 追加自定义元指令词（如从书规扩展）。 */
  extraTerms?: readonly string[]
  /** 豁免白名单词表（如现代网文作者题材确需出现某个词）。 */
  exemptTerms?: readonly string[]
  /** 是否覆盖默认词表（默认 false，追加合并）。 */
  replaceDefaults?: boolean
  severity?: "error" | "warning"
}

export interface MetaInstructionLeakFinding {
  term: string
  lineNumber: number
  severity: "error" | "warning"
  excerpt: string
  message: string
  evidence: string
}

const ASCII_WORD_RE = /^[A-Za-z0-9_]+$/

function lineContainsTermSafely(line: string, term: string): boolean {
  if (!term) return false
  if (ASCII_WORD_RE.test(term)) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const re = new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, "i")
    return re.test(line)
  }
  return line.includes(term)
}

function detectMetaInstructionLeak(
  text: string,
  options?: MetaInstructionLeakOptions,
): MetaInstructionLeakFinding[] {
  const baseTerms = options?.replaceDefaults ? [] : [...DEFAULT_META_INSTRUCTION_TERMS]
  const exemptSet = new Set(
    (options?.exemptTerms ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean),
  )
  const terms = [...new Set([...baseTerms, ...(options?.extraTerms ?? [])].map((t) => t.trim()).filter(Boolean))]
    .filter((t) => !exemptSet.has(t.toLowerCase()))

  if (terms.length === 0 || !text) return []
  const severity: "error" | "warning" = options?.severity ?? "error"
  const lines = text.split(/\r?\n/)
  const findings: MetaInstructionLeakFinding[] = []
  const seen = new Set<string>()

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    if (!line.trim()) continue
    for (const term of terms) {
      if (!lineContainsTermSafely(line, term)) continue
      const key = `${i + 1}\0${term}`
      if (seen.has(key)) continue
      seen.add(key)
      const excerpt = line.trim().slice(0, 80)
      findings.push({
        term,
        lineNumber: i + 1,
        severity,
        excerpt,
        message: `检测到提示词/大纲元指令泄漏「${term}」（第 ${i + 1} 行）`,
        evidence: `line=${i + 1}, term=${term}, excerpt="${excerpt}"`,
      })
    }
  }
  return findings
}

// ── 4. 体裁时代违和词预设包（与 eraConstraints 互补） ────────────────────

export type EraAnachronismPresetId =
  | "modern_business_ecom"
  | "modern_tech_slang"
  | "modern_institution"

export interface EraAnachronismPresetPack {
  readonly id: EraAnachronismPresetId
  readonly label: string
  readonly description: string
  readonly terms: readonly string[]
}

const ERA_ANACHRONISM_PRESET_PACKS: Readonly<Record<EraAnachronismPresetId, EraAnachronismPresetPack>> = {
  modern_business_ecom: {
    id: "modern_business_ecom",
    label: "现代电商/职场黑话禁用包",
    description: "仙侠、古风、历史等前现代题材禁用 KPI/ROI/复盘/抓手/赋能/私域流量/闭环/SKU/GMV 等现代商业职场词",
    terms: [
      "KPI",
      "ROI",
      "GMV",
      "SKU",
      "SOP",
      "OKR",
      "复盘",
      "抓手",
      "赋能",
      "私域流量",
      "公域流量",
      "转化率",
      "链路",
      "闭环",
      "颗粒度",
      "拉齐",
      "生态位",
      "下沉市场",
      "护城河",
      "留存率",
      "变现",
      "内卷",
      "中台",
      "心智占领",
      "痛点",
      "打法",
      "获客",
    ],
  },
  modern_tech_slang: {
    id: "modern_tech_slang",
    label: "现代科技/网络热词禁用包",
    description: "前现代题材禁用算法/大数据/WiFi/扫码/热搜/氪金/BUG/CPU 等当代数码与网络黑话",
    terms: [
      "算法",
      "大数据",
      "云计算",
      "区块链",
      "人工智能",
      "芯片",
      "服务器",
      "宽带",
      "WiFi",
      "蓝牙",
      "二维码",
      "扫码",
      "刷屏",
      "点赞",
      "热搜",
      "网红",
      "流量密码",
      "氪金",
      "外挂",
      "BUG",
      "NPC",
      "CPU",
      "GPU",
      "APP",
      "PPT",
      "PDF",
      "Excel",
    ],
  },
  modern_institution: {
    id: "modern_institution",
    label: "现代制度/金融/交通词禁用包",
    description: "前现代题材禁用董事会/IPO/医保/身份证/营业执照/高铁/快递等现代社会制度与基础设施词",
    terms: [
      "董事会",
      "股东大会",
      "IPO",
      "风投",
      "股权",
      "法务",
      "审计",
      "报销",
      "医保",
      "社保",
      "公积金",
      "身份证",
      "营业执照",
      "反垄断",
      "供应链",
      "快递",
      "外卖",
      "地铁",
      "高铁",
      "航班",
    ],
  },
}

const PREMODERN_GENRE_RE =
  /仙侠|修仙|玄幻|奇幻|武侠|古风|古言|历史|古代|架空|宫斗|宅斗|朝堂|权谋|古典|洪荒|封神|xianxia|xuanhuan|wuxia|gufeng|historical|ancient/i
const MODERN_GENRE_RE = /都市|现代|科幻|职场|商战|赛博|末世|星际|悬疑刑侦|modern|urban|scifi|cyberpunk/i

/** 根据题材自动解析应加载的体裁时代违和词预设包列表。 */
function resolveEraPresetIdsForGenre(genre?: string): EraAnachronismPresetId[] {
  const g = genre?.trim() ?? ""
  if (!g) return []
  if (MODERN_GENRE_RE.test(g) && !PREMODERN_GENRE_RE.test(g)) return []
  if (PREMODERN_GENRE_RE.test(g)) {
    return ["modern_business_ecom", "modern_tech_slang", "modern_institution"]
  }
  return []
}

/** 汇总预设包违和词并剔除白名单豁免项。 */
function resolveEraAnachronismTerms(options?: {
  genre?: string
  presetIds?: readonly EraAnachronismPresetId[]
  whitelist?: readonly string[]
}): Array<{ term: string; presetId: EraAnachronismPresetId }> {
  const ids = options?.presetIds && options.presetIds.length > 0
    ? [...new Set(options.presetIds)]
    : resolveEraPresetIdsForGenre(options?.genre)
  const whiteSet = new Set(
    (options?.whitelist ?? []).map((w) => w.trim().toLowerCase()).filter(Boolean),
  )
  const out: Array<{ term: string; presetId: EraAnachronismPresetId }> = []
  const seen = new Set<string>()
  for (const id of ids) {
    const pack = ERA_ANACHRONISM_PRESET_PACKS[id]
    if (!pack) continue
    for (const term of pack.terms) {
      const key = term.toLowerCase()
      if (whiteSet.has(key) || seen.has(key)) continue
      seen.add(key)
      out.push({ term, presetId: id })
    }
  }
  return out
}

export interface EraPresetAnachronismOptions {
  genre?: string
  presetIds?: readonly EraAnachronismPresetId[]
  whitelist?: readonly string[]
  exemptContexts?: readonly string[]
  severity?: "error" | "warning"
}

export interface EraPresetAnachronismFinding {
  term: string
  presetId: EraAnachronismPresetId
  lineNumber: number
  severity: "error" | "warning"
  excerpt: string
  message: string
  evidence: string
}

function detectEraPresetAnachronisms(
  text: string,
  options?: EraPresetAnachronismOptions,
): EraPresetAnachronismFinding[] {
  const terms = resolveEraAnachronismTerms({
    genre: options?.genre,
    presetIds: options?.presetIds,
    whitelist: options?.whitelist,
  })
  if (terms.length === 0 || !text) return []

  const severity: "error" | "warning" = options?.severity ?? "warning"
  const exemptContexts = (options?.exemptContexts ?? []).map((s) => s.trim()).filter(Boolean)
  const lines = text.split(/\r?\n/)
  const findings: EraPresetAnachronismFinding[] = []
  const reportedTerms = new Set<string>()

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    if (!line.trim()) continue
    if (exemptContexts.length > 0 && exemptContexts.some((ctx) => line.includes(ctx))) continue
    for (const { term, presetId } of terms) {
      const key = term.toLowerCase()
      if (reportedTerms.has(key)) continue
      if (!lineContainsTermSafely(line, term)) continue
      reportedTerms.add(key)
      const excerpt = line.trim().slice(0, 80)
      findings.push({
        term,
        presetId,
        lineNumber: i + 1,
        severity,
        excerpt,
        message: `时代违和词预设包（${presetId}）命中现代违和词「${term}」（第 ${i + 1} 行）`,
        evidence: `line=${i + 1}, preset=${presetId}, term=${term}`,
      })
    }
  }
  return findings
}

// ── 5. 统一运行器与机械门控映射 ───────────────────────────────────────────

export interface RuntimeDeterminismGuardInput {
  text: string
  genre?: string
  recentChapters?: readonly RecentChapterTextRef[]
  cloneOptions?: StructuralCloneOptions
  panelDumpOptions?: AttributePanelDumpOptions
  metaLeakOptions?: MetaInstructionLeakOptions
  eraPresetOptions?: EraPresetAnachronismOptions
}

export interface RuntimeDeterminismGuardReport {
  passed: boolean
  activeEraPresetIds: EraAnachronismPresetId[]
  cloneReport: StructuralCloneReport
  panelDumps: AttributePanelDumpFinding[]
  metaLeaks: MetaInstructionLeakFinding[]
  eraPresetHits: EraPresetAnachronismFinding[]
}

export function evaluateRuntimeDeterminismGuards(
  input: RuntimeDeterminismGuardInput,
): RuntimeDeterminismGuardReport {
  const cloneReport = detectStructuralClone(
    input.text,
    input.recentChapters ?? [],
    input.cloneOptions,
  )
  const panelDumps = detectAttributePanelDump(input.text, input.panelDumpOptions)
  const metaLeaks = detectMetaInstructionLeak(input.text, input.metaLeakOptions)
  const eraOpts: EraPresetAnachronismOptions = {
    genre: input.genre,
    ...input.eraPresetOptions,
  }
  const activeEraPresetIds =
    eraOpts.presetIds && eraOpts.presetIds.length > 0
      ? [...eraOpts.presetIds]
      : resolveEraPresetIdsForGenre(eraOpts.genre)
  const eraPresetHits = detectEraPresetAnachronisms(input.text, eraOpts)

  const hasError =
    !cloneReport.passed
    || panelDumps.some((f) => f.severity === "error")
    || metaLeaks.some((f) => f.severity === "error")
    || eraPresetHits.some((f) => f.severity === "error")

  return {
    passed: !hasError,
    activeEraPresetIds,
    cloneReport,
    panelDumps,
    metaLeaks,
    eraPresetHits,
  }
}

/** 将运行时确定性护栏结果映射为 P0（元指令泄漏 / 时代违和阻断）/ P1（结构克隆 / 属性面板倾倒 / 时代违和警告）。 */
export function mapRuntimeDeterminismToReviewResults(
  report: RuntimeDeterminismGuardReport,
): { p0ReviewResults: NovelReviewResult[]; p1ReviewResults: NovelReviewResult[] } {
  const p0ReviewResults: NovelReviewResult[] = []
  const p1ReviewResults: NovelReviewResult[] = []

  for (const leak of report.metaLeaks) {
    p0ReviewResults.push({
      severity: leak.severity,
      type: "consistency_mechanical",
      message: `[元指令泄漏] ${leak.message}`,
      evidence: leak.evidence,
      relatedMemory: ".novel/book-rules.json",
      suggestion: "立即删除正文中混入的提示词/大纲元指令词，确保读者视角纯正文输出",
    })
  }

  for (const era of report.eraPresetHits) {
    const mapped: NovelReviewResult = {
      severity: era.severity,
      type: "consistency_mechanical",
      message: `[时代预设包 ${era.presetId}] ${era.message}`,
      evidence: era.evidence,
      relatedMemory: ".novel/book-rules.json",
      suggestion: "请替换为符合当前题材时代的表述；若剧情确需保留，请加入 book-rules.json 的 allowedDeviations",
    }
    if (era.severity === "error") p0ReviewResults.push(mapped)
    else p1ReviewResults.push(mapped)
  }

  for (const dump of report.panelDumps) {
    p1ReviewResults.push({
      severity: dump.severity,
      type: "anti_ai",
      message: `[属性面板倾倒] ${dump.message}`,
      evidence: dump.evidence,
      relatedMemory: "",
      suggestion: "将连续堆叠的键值属性面板拆散融入叙事动作与感官描写，避免系统清单式倾倒",
    })
  }

  for (const clone of report.cloneReport.findings) {
    p1ReviewResults.push({
      severity: clone.severity,
      type: "anti_ai",
      message: clone.message,
      evidence: clone.evidence,
      relatedMemory: "",
      suggestion: "调整本章段落节奏与章尾最后两段钩子结构，避免与近期章节模板化克隆",
    })
  }

  return { p0ReviewResults, p1ReviewResults }
}
