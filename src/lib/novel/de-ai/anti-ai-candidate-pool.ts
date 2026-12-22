/**
 * anti-ai-candidate-pool.ts — TASK-P2-19 (T19) 反AI 候选池 + 四统计因子检测器
 *
 * 目的:
 *   构建中文人写语料候选池 (synthetic-degraded 种子语料) 并做 mutation testing,
 *   实现四统计因子候选检测器 (n-gram 重合度 / 句式熵 / 标点指纹 / 段落长度分布),
 *   标定前只 warn 不 block。
 *
 * 门控优先级: Consistency(P0) > Anti-AI(P1) > Quality(P2)。
 *   warn 态不阻塞主链, 仅注入审查参考。
 *
 * 语料源 (synthetic-degraded):
 *   docs/p0/corpus/{human,ai,gold}/batch-20260821-001/
 *   66 条 manifest (human 30 + ai 30 + gold 6)。
 *   标定结论标记基于 synthetic-degraded (非真实采集)。
 *
 * 使用方式:
 *   const pool = new AntiAiCandidatePool()
 *   await pool.loadCorpus()              // 加载语料
 *   const report = pool.analyze(text)    // 四因子检测, 返回 warn 信息
 *   const mutation = pool.mutateTest(text) // mutation testing
 *
 * 四个统计因子:
 *   nGramOverlap      — 语料 n-gram 重合度 (AI 候选池句级 3-gram)
 *   sentenceEntropy   — 句长熵 (句式多样性)
 *   punctuationFingerprint — 标点使用模式指纹
 *   paragraphLengthDist    — 段落长度分布 (CV)
 */

import seedsBundle from "../anti-ai-seeds.generated.json"
import calibratedIndexBundle from "../anti-ai-calibrated-index.generated.json"
import { computeSelfRepetition } from "../kernel/self-repetition"
// T20 标定阈值（scripts/anti-ai-calibrate.js 生成产物，A-12.3 可回溯：docs/p2/anti-ai-thresholds.json）
import { ANTI_AI_CALIBRATED_INDEX_THRESHOLDS, ANTI_AI_THRESHOLDS, ANTI_AI_COMBINED_FACTORS } from "../anti-ai-thresholds.generated"

// ============================================================================
// 类型定义
// ============================================================================

/** 单个语料样本 */
export interface CorpusSample {
  file: string
  genre: string
  layer: "human" | "ai" | "gold"
  text: string
  words: number
  source: string
  batchId: string
}

/** 语料库加载结果 */
export interface CorpusLoadResult {
  human: CorpusSample[]
  ai: CorpusSample[]
  gold: CorpusSample[]
  total: number
  source: string
}

/** 四统计因子检测报告 (单项) */
export interface StatisticalFactorReport {
  /** 因子名 */
  factor: string
  /** 检测值 */
  value: number
  /** 阈值 (超过此值触发 warn) */
  threshold: number
  /** 是否触发警告 */
  warn: boolean
  /** 描述 */
  description: string
  /** 值量纲 (sentenceEntropy = "normalized"; 其余因子缺省历史语义) */
  unit?: "bits" | "normalized"
  /** 原始量纲值 (sentenceEntropy: raw bits), 调试对拍用 */
  rawValue?: number
  /** 句长分桶观测桶数 K (sentenceEntropy 调试字段; 归一化分母 = log2(K)) */
  bucketCount?: number
  /** 相对人写参照的归一频次比率 (nGramOverlap 嵌入式校准索引使用) */
  normRatio?: number
  /** 真实语料标定 block 阈值（仅启用嵌入式校准统计索引时填充） */
  blockThreshold?: number
  /** 是否命中真实语料标定单因子 block 档（FPR CI上界 <= 0.4%，供 anti-ai-mech-pack 消费） */
  blockHit?: boolean
}

/** 文本来源声明（调用方上下文，非文本可推导属性；pack 层装饰进报告，analyze 本体恒不设置）。 */
export type AntiAiTextOrigin = "ai_draft" | "user_text" | "unknown"

/** 完整分析报告 */
export interface AntiAiAnalysisReport {
  /** 四因子检测结果 */
  factors: StatisticalFactorReport[]
  /** 是否触发任何警告 */
  hasWarnings: boolean
  /** 警告总数 */
  warningCount: number
  /** 综合建议 */
  summary: string
  /** 标定语料来源 */
  calibrationSource: string
  /** 来源标注（20260823 #34 前置埋点；由 pack 层装饰，analyze 本体不设置；缺省容忍 undefined） */
  readonly origin?: AntiAiTextOrigin
}

/** Mutation testing 结果 */
export interface MutationTestResult {
  /** 原始文本 */
  originalText: string
  /** 变异文本 */
  mutatedText: string
  /** 变异类型 */
  mutationType: string
  /** 原始分析报告 */
  originalReport: AntiAiAnalysisReport
  /** 变异后分析报告 */
  mutatedReport: AntiAiAnalysisReport
  /** 检测器是否区分 (true = good, false = 检测器不敏感) */
  discriminates: boolean
}

/** W2-1: 标定/自检 leave-one-out 选项（排除样本自身贡献） */
export interface AntiAiDetectionOptions {
  excludeSelfLayer?: "ai" | "human"
}

/** P1-C: 不可逆反 AI 校准统计索引只读元数据（零原文、可观测、供运行时与单测校验） */
export interface CalibratedIndexMeta {
  readonly schemaVersion: number
  readonly kind: string
  readonly irreversible: boolean
  readonly corpusDigest: string
  readonly indexedBatches: readonly string[]
  readonly counts: { readonly human: number; readonly ai: number }
  readonly totals: {
    readonly ai2GramTotal: number
    readonly ai3GramTotal: number
    readonly aiNGramTotal: number
    readonly human2GramTotal: number
    readonly human3GramTotal: number
    readonly humanNGramTotal: number
    readonly aiPunctTotal: number
    readonly humanPunctTotal: number
  }
}

interface ParsedCalibratedIndex {
  readonly meta: CalibratedIndexMeta
  readonly aiNGramEntries: ReadonlyArray<readonly [string, number]>
  readonly humanNGramEntries: ReadonlyArray<readonly [string, number]>
  readonly aiPunctCounts: Readonly<Record<string, number>>
  readonly aiPunctuationFingerprint: Readonly<Record<string, number>>
  readonly humanPunctCounts: Readonly<Record<string, number>>
  readonly humanPunctuationFingerprint: Readonly<Record<string, number>>
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0
}

function collectNGramTableEntries(
  table: unknown,
  expectedLen: 2 | 3,
  out: Array<readonly [string, number]>,
): boolean {
  if (!isPlainRecord(table)) return false
  const entries = Object.entries(table)
  if (entries.length === 0) return false
  for (const [key, count] of entries) {
    if (key.length !== expectedLen || key.length > 3 || !isPositiveInt(count)) {
      return false
    }
    out.push([key, count])
  }
  return true
}

function parsePunctuationLayer(layer: unknown): {
  total: number
  counts: Record<string, number>
  fingerprint: Record<string, number>
} | null {
  if (!isPlainRecord(layer) || !isPositiveInt(layer.total)) return null
  if (!isPlainRecord(layer.counts) || !isPlainRecord(layer.fingerprint)) return null
  const counts: Record<string, number> = {}
  const fingerprint: Record<string, number> = {}
  const keys = Object.keys(layer.counts)
  if (keys.length === 0) return null
  for (const ch of keys) {
    const c = layer.counts[ch]
    const f = layer.fingerprint[ch]
    if (ch.length !== 1 || !isPositiveInt(c) || typeof f !== "number" || !(f > 0 && f <= 1)) {
      return null
    }
    counts[ch] = c
    fingerprint[ch] = f
  }
  return { total: layer.total, counts, fingerprint }
}

function parseCalibratedIndex(raw: unknown): ParsedCalibratedIndex | null {
  if (!isPlainRecord(raw)) return null
  if (raw.schemaVersion !== 1 || raw.irreversible !== true) return null
  if (typeof raw.kind !== "string" || typeof raw.corpusDigest !== "string") return null
  if (!Array.isArray(raw.indexedBatches) || raw.indexedBatches.length === 0) return null
  const batches: string[] = []
  for (const item of raw.indexedBatches) {
    if (typeof item !== "string" || item.length === 0 || /unlicensed/i.test(item)) return null
    batches.push(item)
  }
  if (!isPlainRecord(raw.counts) || !isPositiveInt(raw.counts.human) || !isPositiveInt(raw.counts.ai)) {
    return null
  }
  if (!isPlainRecord(raw.totals)) return null
  const t = raw.totals
  if (
    !isPositiveInt(t.ai2GramTotal) ||
    !isPositiveInt(t.ai3GramTotal) ||
    !isPositiveInt(t.aiNGramTotal) ||
    !isPositiveInt(t.human2GramTotal) ||
    !isPositiveInt(t.human3GramTotal) ||
    !isPositiveInt(t.humanNGramTotal) ||
    !isPositiveInt(t.aiPunctTotal) ||
    !isPositiveInt(t.humanPunctTotal)
  ) {
    return null
  }
  if (!isPlainRecord(raw.punctuation) || !isPlainRecord(raw.ngrams)) return null
  const aiPunct = parsePunctuationLayer(raw.punctuation.ai)
  const humanPunct = parsePunctuationLayer(raw.punctuation.human)
  if (!aiPunct || !humanPunct) return null

  const aiEntries: Array<readonly [string, number]> = []
  const humanEntries: Array<readonly [string, number]> = []
  if (
    !collectNGramTableEntries(raw.ngrams.ai2, 2, aiEntries) ||
    !collectNGramTableEntries(raw.ngrams.ai3, 3, aiEntries) ||
    !collectNGramTableEntries(raw.ngrams.human2, 2, humanEntries) ||
    !collectNGramTableEntries(raw.ngrams.human3, 3, humanEntries)
  ) {
    return null
  }

  const meta: CalibratedIndexMeta = Object.freeze({
    schemaVersion: raw.schemaVersion,
    kind: raw.kind,
    irreversible: raw.irreversible,
    corpusDigest: raw.corpusDigest,
    indexedBatches: Object.freeze(batches),
    counts: Object.freeze({ human: raw.counts.human, ai: raw.counts.ai }),
    totals: Object.freeze({
      ai2GramTotal: t.ai2GramTotal,
      ai3GramTotal: t.ai3GramTotal,
      aiNGramTotal: t.aiNGramTotal,
      human2GramTotal: t.human2GramTotal,
      human3GramTotal: t.human3GramTotal,
      humanNGramTotal: t.humanNGramTotal,
      aiPunctTotal: t.aiPunctTotal,
      humanPunctTotal: t.humanPunctTotal,
    }),
  })

  return {
    meta,
    aiNGramEntries: aiEntries,
    humanNGramEntries: humanEntries,
    aiPunctCounts: aiPunct.counts,
    aiPunctuationFingerprint: aiPunct.fingerprint,
    humanPunctCounts: humanPunct.counts,
    humanPunctuationFingerprint: humanPunct.fingerprint,
  }
}

let _cachedCalibratedSource: unknown = undefined
let _cachedCalibratedParsed: ParsedCalibratedIndex | null = null

function getParsedCalibratedIndex(): ParsedCalibratedIndex | null {
  if (_cachedCalibratedSource !== calibratedIndexBundle) {
    _cachedCalibratedSource = calibratedIndexBundle
    _cachedCalibratedParsed = parseCalibratedIndex(calibratedIndexBundle)
  }
  return _cachedCalibratedParsed
}

/** 导出随包内嵌的不可逆校准统计索引只读元数据（不可用或校验失败时返回 null）。 */
export function getEmbeddedCalibratedIndexMeta(): CalibratedIndexMeta | null {
  return getParsedCalibratedIndex()?.meta ?? null
}

// ============================================================================
// 默认路径 (import.meta.url 兼容 renderer 直连)
// ============================================================================

/** 默认构造哨兵：未显式传 corpusRoot → loadCorpus 内嵌种子优先（方案②）。 */
const EMBEDDED_ROOT = "__embedded__"

// ============================================================================
// 文本工具函数
// ============================================================================

/** 按句号/问号/感叹号/省略号分句 */
function splitSentences(text: string): string[] {
  if (!text || text.trim().length === 0) return []
  return text.split(/[。！？!?.…]+/).map((s) => s.trim()).filter((s) => s.length > 0)
}

/** 按换行分段落 */
function splitParagraphs(text: string): string[] {
  if (!text || text.trim().length === 0) return []
  return text.split(/\n+/).map((p) => p.trim()).filter((p) => p.length > 0)
}

/** 提取中文字符 2/3-gram 与英文小写词条（PAT-G2 孪生唯一分词规范） */
function extractTextNGrams(text: string): string[] {
  if (!text) return []
  const ngrams: string[] = []
  const segments = text
    .split(/[，。！？、；：\u201c\u201d\u2018\u2019"'（）《》【】「」『』…—·～\s\n\r,.;:!?()[\]{}-]+/)
    .filter((seg) => seg.length > 0)
  for (const seg of segments) {
    const asciiWords = seg.match(/[a-zA-Z0-9_]+/g)
    if (asciiWords) {
      for (const word of asciiWords) ngrams.push(word.toLowerCase())
    }
    const cjkRuns = seg.match(/[\u4e00-\u9fff]+/g)
    if (cjkRuns) {
      for (const run of cjkRuns) {
        for (let i = 0; i <= run.length - 2; i++) {
          ngrams.push(run.slice(i, i + 2))
        }
        for (let i = 0; i <= run.length - 3; i++) {
          ngrams.push(run.slice(i, i + 3))
        }
      }
    }
  }
  return ngrams
}

/** 计算均值 */
function mean(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length
}

/** 计算标准差 */
function stddev(values: number[]): number {
  const m = mean(values)
  const variance = values.reduce((sum, v) => sum + (v - m) ** 2, 0) / values.length
  return Math.sqrt(variance)
}

/** 计算变异系数 CV = stddev / mean */
function coefficientOfVariation(values: number[]): number {
  const m = mean(values)
  return stddev(values) / m
}

/** 计算熵 (shannon entropy, 以 bits 为单位) */
function entropy(counts: Record<string, number>, total: number): number {
  let h = 0
  for (const c of Object.values(counts)) {
    const p = c / total
    if (p > 0) h -= p * Math.log2(p)
  }
  return h
}

// ============================================================================
// 语料加载
// ============================================================================
// 候选池类
// ============================================================================

export class AntiAiCandidatePool {
  /** 人写语料 */
  humanCorpus: CorpusSample[] = []
  /** AI 生成语料 */
  aiCorpus: CorpusSample[] = []
  /** 黄金标准 (标注数据) */
  goldCorpus: CorpusSample[] = []
  /** 是否已加载 */
  loaded = false
  /** 语料根目录 */
  corpusRoot: string
  /** 批次 ID */
  batchId: string
  /** 语料来源描述 */
  source: string

  /** AI 语料 3-gram 索引 (句级) */
  private ai3GramIndex: Map<string, number> = new Map()
  /** AI 语料 3-gram 总数 */
  private ai3GramTotal = 0
  /** 人写语料 3-gram 索引 */
  private human3GramIndex: Map<string, number> = new Map()
  /** 人写语料 3-gram 总数 */
  private human3GramTotal = 0

  /** AI 语料标点指纹 (均值) 与原始计数 */
  private aiPunctuationFingerprint: Record<string, number> = {}
  private aiPunctCounts: Record<string, number> = {}
  private aiPunctTotal = 0
  /** 人写语料标点指纹 (均值) 与原始计数 */
  private humanPunctuationFingerprint: Record<string, number> = {}
  private humanPunctCounts: Record<string, number> = {}
  private humanPunctTotal = 0
  /** 当前池使用的不可逆校准统计索引只读元数据（FS 扫描或回退态为 null） */
  private _calibratedIndexMeta: CalibratedIndexMeta | null = null

  constructor(corpusRoot?: string, batchIds: string | string[] = "20260821-001", aiBatchIds?: string | string[]) {
    this.corpusRoot = corpusRoot ?? EMBEDDED_ROOT
    this.batchId = Array.isArray(batchIds) ? batchIds.join("+") : batchIds
    this._batchIds = Array.isArray(batchIds) ? batchIds : [batchIds]
    // T20 分层批次：ai 层可独立指定（human 1035 与 ai 139 批次不同）
    this._aiBatchIds = aiBatchIds === undefined
      ? this._batchIds
      : (Array.isArray(aiBatchIds) ? aiBatchIds : [aiBatchIds])
    this.source = "synthetic-degraded"
  }

  /** 多批支持（T20：生产池加载 human 1035 / ai 139 全量） */
  private _batchIds: string[]
  /** ai 层独立批次（T20 分层加载） */
  private _aiBatchIds: string[]

  /**
   * 加载语料并构建索引。
   * 默认（未显式传 corpusRoot）：内嵌 60 条种子 + 不可逆校准统计索引优先（生产打包零 fs）；
   * 种子为空时回退仓库语料树（dev），均不可达则空语料降级。
   * 显式传入 corpusRoot（测试/工具）：维持既有 FS 扫描，行为不变。
   * 注意：FS 扫描路径经动态 import（anti-ai-corpus-fs.ts，Node-only），
   * 浏览器/Tauri-webview 不加载 node:fs 模块（Vite 外部化崩溃防护）。
   */
  async loadCorpus(): Promise<CorpusLoadResult> {
    if (this.corpusRoot !== EMBEDDED_ROOT) return this.loadCorpusFromFs()
    const embedded = this.loadEmbeddedCorpus()
    if (embedded.total > 0) return embedded
    const { resolveDefaultCorpusRoot } = await import("./anti-ai-corpus-fs")
    const root = resolveDefaultCorpusRoot()
    if (root) {
      this.corpusRoot = root
      return this.loadCorpusFromFs()
    }
    return embedded // webview 无种子：空语料降级（因子中性，非致命）
  }

  /** 获取当前池已加载的不可逆校准统计索引只读元数据（FS 扫描或回退态为 null）。 */
  getCalibratedIndexMeta(): CalibratedIndexMeta | null {
    return this._calibratedIndexMeta
  }

  /** 内嵌种子加载（hydrate 为 CorpusSample 形状，与 FS 加载对齐），并叠加 1035/400 不可逆校准统计索引。 */
  private loadEmbeddedCorpus(): CorpusLoadResult {
    const raw = (seedsBundle.samples ?? []) as Array<{
      file: string
      genre: string
      layer: string
      words: number
      text: string
    }>
    const seedBatchIds = Array.isArray(seedsBundle.batchIds) ? seedsBundle.batchIds : []
    const batchId = seedBatchIds[0] ?? "20260821-001"
    const hydrate = (s: (typeof raw)[number]): CorpusSample => ({
      // FS 加载器存 basename，此处对齐（下游消费者按文件名匹配）
      file: s.file.split("/").pop() ?? s.file,
      genre: s.genre,
      layer: s.layer === "ai" ? "ai" : "human",
      text: s.text,
      words: s.words,
      source: "synthetic-degraded",
      batchId,
    })
    this.humanCorpus = raw.filter((s) => s.layer === "human").map(hydrate)
    this.aiCorpus = raw.filter((s) => s.layer === "ai").map(hydrate)
    this.goldCorpus = []
    this._calibratedIndexMeta = null
    if (raw.length > 0) {
      if (!this.applyCalibratedIndex(seedBatchIds)) {
        this.buildIndexes()
      }
      this.loaded = true
    }
    return {
      human: this.humanCorpus,
      ai: this.aiCorpus,
      gold: this.goldCorpus,
      total: this.humanCorpus.length + this.aiCorpus.length + this.goldCorpus.length,
      source: this.source,
    }
  }

  /** 将不可逆校准统计索引灌入池实例（若索引缺失、非法或与种子批次不兼容则返回 false，交由 buildIndexes 回退）。 */
  private applyCalibratedIndex(seedBatchIds: readonly string[]): boolean {
    const parsed = getParsedCalibratedIndex()
    if (!parsed || seedBatchIds.length === 0) return false
    const batchSet = new Set(parsed.meta.indexedBatches)
    for (const rawId of seedBatchIds) {
      const normalized = rawId.startsWith("batch-") ? rawId : `batch-${rawId}`
      if (!batchSet.has(normalized)) return false
    }

    this.ai3GramIndex = new Map(parsed.aiNGramEntries)
    this.ai3GramTotal = parsed.meta.totals.aiNGramTotal
    this.human3GramIndex = new Map(parsed.humanNGramEntries)
    this.human3GramTotal = parsed.meta.totals.humanNGramTotal

    this.aiPunctCounts = { ...parsed.aiPunctCounts }
    this.aiPunctTotal = parsed.meta.totals.aiPunctTotal
    this.aiPunctuationFingerprint = { ...parsed.aiPunctuationFingerprint }
    this.humanPunctCounts = { ...parsed.humanPunctCounts }
    this.humanPunctTotal = parsed.meta.totals.humanPunctTotal
    this.humanPunctuationFingerprint = { ...parsed.humanPunctuationFingerprint }

    this._calibratedIndexMeta = parsed.meta
    this.source = `calibrated-real-corpus-${parsed.meta.counts.human}-${parsed.meta.counts.ai}`
    return true
  }

  /** 既有 FS 扫描路径（显式 corpusRoot：测试与本地工具）。 */
  private async loadCorpusFromFs(): Promise<CorpusLoadResult> {
    this._calibratedIndexMeta = null
    // 浏览器（非 Node）环境：node:fs 不可用——空语料降级（内嵌种子路径不受影响）
    if (typeof process === "undefined" || !process.versions?.node) {
      this.loaded = true
      return { total: 0, human: [], ai: [], gold: [], source: "browser-degraded" }
    }
    const { loadCorpusLayer } = await import("./anti-ai-corpus-fs")
    this.humanCorpus = loadCorpusLayer(this.corpusRoot, "human", this._batchIds)
    this.aiCorpus = loadCorpusLayer(this.corpusRoot, "ai", this._aiBatchIds)
    this.goldCorpus = loadCorpusLayer(this.corpusRoot, "gold", this._batchIds)

    this.buildIndexes()
    this.loaded = true

    return {
      human: this.humanCorpus,
      ai: this.aiCorpus,
      gold: this.goldCorpus,
      total: this.humanCorpus.length + this.aiCorpus.length + this.goldCorpus.length,
      source: this.source,
    }
  }

  /**
   * 构建 n-gram 索引与统计指纹。
   * 在 loadCorpus 后自动调用。
   */
  private buildIndexes(): void {
    // AI 2/3-gram + 英文词索引
    this.ai3GramIndex = new Map()
    this.ai3GramTotal = 0
    for (const sample of this.aiCorpus) {
      const ngrams = extractTextNGrams(sample.text)
      for (const ng of ngrams) {
        this.ai3GramIndex.set(ng, (this.ai3GramIndex.get(ng) || 0) + 1)
        this.ai3GramTotal++
      }
    }

    // 人写 2/3-gram + 英文词索引
    this.human3GramIndex = new Map()
    this.human3GramTotal = 0
    for (const sample of this.humanCorpus) {
      const ngrams = extractTextNGrams(sample.text)
      for (const ng of ngrams) {
        this.human3GramIndex.set(ng, (this.human3GramIndex.get(ng) || 0) + 1)
        this.human3GramTotal++
      }
    }

    // 标点指纹（保留计数与总数支持 O(1) LOO）
    const aiPunctStats = this.computeCorpusPunctuationStats(this.aiCorpus)
    const humanPunctStats = this.computeCorpusPunctuationStats(this.humanCorpus)
    this.aiPunctuationFingerprint = aiPunctStats.fingerprint
    this.aiPunctCounts = aiPunctStats.counts
    this.aiPunctTotal = aiPunctStats.total
    this.humanPunctuationFingerprint = humanPunctStats.fingerprint
    this.humanPunctCounts = humanPunctStats.counts
    this.humanPunctTotal = humanPunctStats.total
  }

  /**
   * 计算语料库标点统计 (原始计数/总标点数/均值频率指纹)。
   * 标点集: , 。！？、；：""''…—·～
   */
  private computeCorpusPunctuationStats(
    corpus: CorpusSample[],
  ): { counts: Record<string, number>; total: number; fingerprint: Record<string, number> } {
    const punctuationChars = "，。！？、；：\u201c\u201d''…—·～"
    const totalCounts: Record<string, number> = {}
    let totalPunct = 0

    for (const sample of corpus) {
      for (const ch of sample.text) {
        if (punctuationChars.includes(ch)) {
          totalCounts[ch] = (totalCounts[ch] || 0) + 1
          totalPunct++
        }
      }
    }

    const fingerprint: Record<string, number> = {}
    for (const [ch, count] of Object.entries(totalCounts)) {
      fingerprint[ch] = totalPunct > 0 ? count / totalPunct : 0
    }
    return { counts: totalCounts, total: totalPunct, fingerprint }
  }

  // ==========================================================================
  // 四统计因子检测器
  // ==========================================================================

  /**
   * 检测器 1: n-gram 重合度 (nGramOverlap)
   *
   * 计算输入文本的句级 3-gram 与 AI 语料 3-gram 索引的重合度。
   * 重合度 = 命中 AI 3-gram 数 / 总 3-gram 数。
   * 阈值: >40% 触发 warn (基于 synthetic-degraded 语料标定)。
   *
   * 标定 (synthetic-degraded): AI 语料 self-3gram 重合度 ~60-80%,
   * 人写语料对 AI 3-gram 重合度 ~15-30%。阈值 40% 为保守中间值。
   */
  private computeNGramOverlapStats(
    ngrams: readonly string[],
    excludeSelfLayer?: "ai" | "human",
  ): { overlap: number; humanOverlap: number; aiRate: number; humanRate: number } {
    const selfCounts = (excludeSelfLayer === "ai" || excludeSelfLayer === "human") ? new Map<string, number>() : null
    if (selfCounts) {
      for (const ng of ngrams) selfCounts.set(ng, (selfCounts.get(ng) || 0) + 1)
    }
    const effAiTotal = excludeSelfLayer === "ai" ? Math.max(0, this.ai3GramTotal - ngrams.length) : this.ai3GramTotal
    const effHumanTotal = excludeSelfLayer === "human" ? Math.max(0, this.human3GramTotal - ngrams.length) : this.human3GramTotal

    let hits = 0
    let humanHits = 0
    let aiRateSum = 0
    let humanRateSum = 0
    for (const ng of ngrams) {
      const selfCount = selfCounts ? (selfCounts.get(ng) || 0) : 0
      const aiCount = Math.max(0, (this.ai3GramIndex.get(ng) || 0) - (excludeSelfLayer === "ai" ? selfCount : 0))
      const humanCount = Math.max(0, (this.human3GramIndex.get(ng) || 0) - (excludeSelfLayer === "human" ? selfCount : 0))
      if (aiCount > 0) hits++
      if (humanCount > 0) humanHits++
      if (effAiTotal > 0) aiRateSum += aiCount / effAiTotal
      if (effHumanTotal > 0) humanRateSum += humanCount / effHumanTotal
    }
    return {
      overlap: hits / ngrams.length,
      humanOverlap: humanHits / ngrams.length,
      aiRate: aiRateSum / ngrams.length,
      humanRate: humanRateSum / ngrams.length,
    }
  }

  detectNGramOverlap(text: string, options?: AntiAiDetectionOptions): StatisticalFactorReport {
    const useCalibrated = this._calibratedIndexMeta !== null
    const ngoMin = useCalibrated
      ? ANTI_AI_CALIBRATED_INDEX_THRESHOLDS.nGramOverlapWarn.min
      : ANTI_AI_THRESHOLDS.nGramOverlap.min
    const ratioMin = useCalibrated
      ? ANTI_AI_CALIBRATED_INDEX_THRESHOLDS.nGramOverlapWarn.ratioMin
      : 1.5
    const ngrams = extractTextNGrams(text)
    if (ngrams.length === 0) {
      return {
        factor: "nGramOverlap",
        value: 0,
        threshold: ngoMin,
        warn: false,
        description: "文本过短, 无法计算 n-gram 重合度",
      }
    }

    const { overlap, humanOverlap, aiRate, humanRate } = this.computeNGramOverlapStats(
      ngrams,
      options?.excludeSelfLayer,
    )
    const normRatio = humanRate > 0 ? aiRate / humanRate : aiRate > 0 ? Number.POSITIVE_INFINITY : 0
    const rateExceedsHuman = humanRate === 0 ? aiRate > 0 : aiRate > humanRate * ratioMin
    const warn = overlap > ngoMin && rateExceedsHuman
    const calBlock = ANTI_AI_CALIBRATED_INDEX_THRESHOLDS.nGramOverlapBlock
    const blockHit = useCalibrated && overlap >= calBlock.min && normRatio >= calBlock.ratioMin
    const ratioLabel = humanRate > 0 ? (aiRate / humanRate).toFixed(2) : aiRate > 0 ? "∞" : "0.00"

    return {
      factor: "nGramOverlap",
      value: overlap,
      threshold: ngoMin,
      warn,
      ...(useCalibrated
        ? { normRatio: Number.isFinite(normRatio) ? normRatio : 999, blockThreshold: calBlock.min, blockHit }
        : {}),
      description: `AI n-gram 重合度 ${(overlap * 100).toFixed(1)}% (人写覆盖 ${(humanOverlap * 100).toFixed(1)}%, 归一比率 ${ratioLabel}x), 阈值 >${(ngoMin * 100).toFixed(0)}% 且频率显著高于人写参照时 warn`,
    }
  }

  /**
   * 检测器 2: 句式熵 (sentenceEntropy)
   *
   * 计算句长分布 Shannon 熵并按观测桶数归一化 (归一化熵 = rawEntropy / log2(桶数))。
   * 归一化消除桶数对原始比特线的支配: 中文句长普遍落在 ≤10 个 5 字符桶,
   * log2(K)≤3.32 恒低于旧 raw<3.5 线 → 旧实现对任意 ≥8 句中文文本必然误报 warn。
   * 阈值: 归一化熵 <0.7 触发 warn; <8 句跳过。
   *
   * 标定: synthetic-degraded 认证链口径 (anti-ai-calibration.md 判据表)。
   * 2026-08-23 三模型共识裁决 A: TS 对齐 .mjs 唯一实现 (修实现缺陷, 非重标定)。
   */
  detectSentenceEntropy(text: string): StatisticalFactorReport {
    const seT = ANTI_AI_THRESHOLDS.sentenceEntropy
    const sentences = splitSentences(text)
    if (sentences.length < 8) {
      return {
        factor: "sentenceEntropy",
        value: 0,
        threshold: seT.bound,
        warn: false,
        unit: "normalized",
        rawValue: 0,
        bucketCount: 0,
        description: "句数过少 (<8), 无法计算有意义的句式熵",
      }
    }

    // 句长分桶 (每 5 字符一桶)
    const buckets: Record<string, number> = {}
    for (const s of sentences) {
      const bucket = Math.floor(s.length / 5) * 5
      const key = `${bucket}-${bucket + 4}`
      buckets[key] = (buckets[key] || 0) + 1
    }

    const ent = entropy(buckets, sentences.length)
    const bucketCount = Object.keys(buckets).length
    const maxEnt = Math.log2(bucketCount)
    const normalized = maxEnt > 0 ? ent / maxEnt : 0

    // 归一化判定线 —— 与 scripts/lib/anti-ai-factors.mjs 唯一实现同语义（T20 标定：direction/bound）
    const warn = seT.direction === "high" ? normalized > seT.bound : normalized < seT.bound

    return {
      factor: "sentenceEntropy",
      value: normalized,
      threshold: seT.bound,
      warn,
      unit: "normalized",
      rawValue: ent,
      bucketCount,
      description: `句长分布归一化熵 ${normalized.toFixed(3)} (<${seT.bound} 触发 warn; 原始熵 ${ent.toFixed(2)} bits / 上限 log2(K=${bucketCount})=${maxEnt.toFixed(2)}, ${sentences.length} 句)`,
    }
  }

  /**
   * 检测器 3: 标点指纹 (punctuationFingerprint)
   *
   * 计算文本标点分布与 AI 语料标点指纹的偏离度 (余弦距离)。
   * 偏离度低 (接近 AI 指纹) → 提示 AI 生成。
   * 阈值: >0.85 余弦相似度触发 warn。
   *
   * 标定 (synthetic-degraded): AI 语料 self-指纹余弦 ~0.95-1.0,
   * 人写语料对 AI 指纹余弦 ~0.4-0.7。阈值 0.85 为保守值。
   */
  private computePunctuationCosine(
    allPunct: readonly string[],
    punctCounts: Record<string, number>,
    totalPunct: number,
    refFingerprint: Record<string, number>,
    refCounts: Record<string, number>,
    useLoo: boolean,
    effTotal: number,
  ): number {
    let dotProduct = 0
    let refMag = 0
    let textMag = 0
    for (const ch of allPunct) {
      const refFreq = useLoo
        ? (effTotal > 0 ? Math.max(0, (refCounts[ch] ?? 0) - (punctCounts[ch] ?? 0)) / effTotal : 0)
        : (refFingerprint[ch] ?? 0)
      const textFreq = (punctCounts[ch] ?? 0) / totalPunct
      dotProduct += refFreq * textFreq
      refMag += refFreq * refFreq
      textMag += textFreq * textFreq
    }
    const refMagSqrt = Math.sqrt(refMag)
    const textMagSqrt = Math.sqrt(textMag)
    return refMagSqrt > 0 && textMagSqrt > 0 ? dotProduct / (refMagSqrt * textMagSqrt) : 0
  }

  detectPunctuationFingerprint(text: string, options?: AntiAiDetectionOptions): StatisticalFactorReport {
    const pfMin = ANTI_AI_THRESHOLDS.punctuationFingerprint.min
    const punctuationChars = "，。！？、；：\u201c\u201d''…—·～"
    const punctCounts: Record<string, number> = {}
    let totalPunct = 0

    for (const ch of text) {
      if (punctuationChars.includes(ch)) {
        punctCounts[ch] = (punctCounts[ch] || 0) + 1
        totalPunct++
      }
    }

    if (totalPunct === 0) {
      return {
        factor: "punctuationFingerprint",
        value: 0,
        threshold: pfMin,
        warn: false,
        description: "无标点, 无法计算指纹",
      }
    }

    const excludeSelfLayer = options?.excludeSelfLayer
    const useAiLoo = excludeSelfLayer === "ai" && this.aiPunctTotal > 0
    const useHumanLoo = excludeSelfLayer === "human" && this.humanPunctTotal > 0
    const effAiTotal = useAiLoo ? Math.max(0, this.aiPunctTotal - totalPunct) : 0
    const effHumanTotal = useHumanLoo ? Math.max(0, this.humanPunctTotal - totalPunct) : 0
    const allPunct = punctuationChars.split("")

    const cosineSimilarity = this.computePunctuationCosine(
      allPunct, punctCounts, totalPunct,
      this.aiPunctuationFingerprint, this.aiPunctCounts, useAiLoo, effAiTotal,
    )
    const humanSimilarity = this.computePunctuationCosine(
      allPunct, punctCounts, totalPunct,
      this.humanPunctuationFingerprint, this.humanPunctCounts, useHumanLoo, effHumanTotal,
    )

    // warn: 接近 AI 指纹且远于人写指纹
    const warn = cosineSimilarity > pfMin && cosineSimilarity > humanSimilarity * 1.2
    const useCalibrated = this._calibratedIndexMeta !== null
    const pfBlockMin = ANTI_AI_CALIBRATED_INDEX_THRESHOLDS.punctuationFingerprintBlock.min
    const blockHit = useCalibrated && warn && cosineSimilarity >= pfBlockMin

    return {
      factor: "punctuationFingerprint",
      value: cosineSimilarity,
      threshold: pfMin,
      warn,
      ...(useCalibrated ? { blockThreshold: pfBlockMin, blockHit } : {}),
      description: `AI 标点指纹余弦相似度 ${cosineSimilarity.toFixed(3)} (人写参照 ${humanSimilarity.toFixed(3)}), 阈值 >${pfMin} 且高于人写参照时 warn`,
    }
  }

  /**
   * 55 号设计 W2-6 (B-03): 文本内自重复率 rep_2/3/4 (第 5 因子)。
   * 2026-09-04 激活 (用户决策): 观察期结束, 给保守阈值 0.35 (warn-only 不硬门控)。
   * 标定依据: self-repetition.spec 高度重复文本 rep2 > 0.5, 正常文本显著低于;
   * 0.35 为保守值 (中文按字 n-gram, 严禁直套英文阈值)。
   */
  detectSelfRepetition(text: string): StatisticalFactorReport {
    const { rep2, rep3, rep4, diversity, logDiversity } = computeSelfRepetition(text)
    const threshold = (ANTI_AI_THRESHOLDS as { selfRepetition?: { min?: number } }).selfRepetition?.min ?? 0.35
    return {
      factor: "selfRepetition",
      value: rep2,
      threshold,
      warn: rep2 > threshold,
      description: `文本内自重复率 rep2=${rep2.toFixed(3)} rep3=${rep3.toFixed(3)} rep4=${rep4.toFixed(3)} diversity=${diversity.toFixed(3)} logDiversity=${logDiversity.toFixed(3)} (标定阈值 >${threshold} warn)`,
    }
  }

  /**
   * 检测器 4: 段落长度分布 (paragraphLengthDist)
   *
   * 计算段落长度的变异系数 (CV) 并对比 AI 语料段落 CV 范围。
   * CV 过低 (均匀段落) → 提示 AI 模板。
   * 阈值: CV < 0.3 触发 warn (基于 synthetic-degraded 语料标定);
   * 短文本校正: 3-5 段时阈值放宽至 0.35。
   *
   * 标定 (synthetic-degraded): AI 语料段落 CV ~0.15-0.35,
   * 人写语料段落 CV ~0.4-0.8。阈值 0.3 为保守值。
   * 2026-08-23 生产等价单元复测: 人写章节级 CV 中位 ~0.64,
   * 0.30 位于人写分布 <P1 深尾, warn 语义为「均匀性异常」而非判别线;
   * 维持 0.30/0.35 不变 (三模型共识裁决, 见 decision-log 2026-08-22-t01b 追记五)。
   */
  detectParagraphLengthDist(text: string): StatisticalFactorReport {
    const plT = ANTI_AI_THRESHOLDS.paragraphLengthDist
    const paragraphs = splitParagraphs(text)
    if (paragraphs.length < 3) {
      return {
        factor: "paragraphLengthDist",
        value: 0,
        threshold: plT.shortThreshold,
        warn: false,
        description: "段落数过少, 无法计算分布",
      }
    }

    const lengths = paragraphs.map((p) => p.length)
    const cv = coefficientOfVariation(lengths)
    const paraMean = mean(lengths)

    // 短文本校正: 3-5 段时阈值放宽 —— 与唯一实现 scripts/lib/anti-ai-factors.mjs 对齐
    // (T20 标定: paragraphLengthDist 降级诊断因子, 阈值 0.2/0.2 来自标定扫描)
    const plThreshold = paragraphs.length < 5 ? plT.shortThreshold : plT.longThreshold
    const warn = cv < plThreshold

    return {
      factor: "paragraphLengthDist",
      value: cv,
      threshold: plThreshold,
      warn,
      description: `段落 CV ${cv.toFixed(3)} (${paragraphs.length} 段, 均值 ${paraMean.toFixed(0)} 字符), 阈值 <${plThreshold} 时 warn (段落过于均匀)`,
    }
  }

  /**
   * 全量四因子检测。
   * 不阻塞主链, 仅返回 warn 信息。
   */
  analyze(text: string, options?: AntiAiDetectionOptions): AntiAiAnalysisReport {
    if (!this.loaded) {
      return {
        factors: [],
        hasWarnings: false,
        warningCount: 0,
        summary: "语料未加载, 跳过检测",
        calibrationSource: this.source,
      }
    }

    const factors: StatisticalFactorReport[] = [
      this.detectNGramOverlap(text, options),
      this.detectSentenceEntropy(text),
      this.detectPunctuationFingerprint(text, options),
      this.detectParagraphLengthDist(text),
      this.detectSelfRepetition(text),
    ]

    const warnings = factors.filter((f) => f.warn && ANTI_AI_COMBINED_FACTORS.includes(f.factor))
    const hasWarnings = warnings.length > 0

    let summary: string
    if (hasWarnings) {
      const warnList = warnings.map((w) => w.factor).join(", ")
      summary = `[warn] ${warnings.length} 个因子触发警告: ${warnList}。建议审查文本, 但不阻塞。标定基于 ${this.source}。`
    } else {
      summary = `[clean] 四因子检测通过。标定基于 ${this.source}。`
    }

    return {
      factors,
      hasWarnings,
      warningCount: warnings.length,
      summary,
      calibrationSource: this.source,
    }
  }

  // ==========================================================================
  // Mutation Testing
  // ==========================================================================

  /**
   * 对人写语料进行 mutation testing: 注入 AI 腔特征,
   * 验证检测器能区分变异前后。
   *
   * mutation 类型:
   *   - addSummaryClause: 添加总结腔 (显然/事实上/毫无疑问)
   *   - addMechanicalTransition: 添加机械转场 (就在这时/与此同时/紧接着)
   *   - addPsychTemplate: 添加心理描写模板 (心中五味杂陈/不禁感到)
   *   - addPunctuationUniform: 统一标点 (句号为主, 去除其他标点)
   *   - addParagraphUniform: 均匀段落长度
   *   - addAI3Gram: 注入 AI 高频 3-gram
   */
  mutateTest(
    text: string,
    mutationType?: string,
  ): MutationTestResult {
    const originalReport = this.analyze(text)
    const type = mutationType ?? "addSummaryClause"

    let mutatedText = text
    switch (type) {
      case "addSummaryClause": {
        // 在句末添加总结腔
        const sentences = splitSentences(mutatedText)
        if (sentences.length > 0) {
          const lastSentence = sentences[sentences.length - 1]
          mutatedText = mutatedText.replace(
            lastSentence,
            `${lastSentence}显然，这一切都表明了一个事实，毫无疑问。`,
          )
        }
        break
      }
      case "addMechanicalTransition": {
        // 在段落前添加机械转场
        const paragraphs = splitParagraphs(mutatedText)
        if (paragraphs.length > 1) {
          mutatedText = paragraphs.map((p, i) => {
            if (i > 0 && i < paragraphs.length - 1) {
              return `与此同时，${p}`
            }
            return p
          }).join("\n\n")
        }
        break
      }
      case "addPsychTemplate": {
        // 在每个段落后添加心理描写模板
        const paragraphs = splitParagraphs(mutatedText)
        mutatedText = paragraphs.map((p) => {
          return `${p}他不禁感到心中五味杂陈，无法言说的情绪涌上心头。`
        }).join("\n\n")
        break
      }
      case "addPunctuationUniform": {
        // 将非句号标点替换为句号 (统一标点)
        mutatedText = mutatedText.replace(/[，！？、；：]/g, "，").replace(/[？]/g, "。")
        break
      }
      case "addParagraphUniform": {
        // 均匀化段落长度 (每段切成等长)
        const chars = mutatedText.split("")
        const avgLen = Math.floor(chars.length / 3)
        if (avgLen > 10) {
          mutatedText = ""
          for (let i = 0; i < chars.length; i += avgLen) {
            mutatedText += chars.slice(i, i + avgLen).join("") + "\n\n"
          }
        }
        break
      }
      case "addAI3Gram": {
        // T20 修正：从 AI 语料抽整段注入（模拟 AI 化改写；短句无 3-gram 无效）
        const aiParagraphs = this.aiCorpus
          .flatMap(s => splitParagraphs(s.text))
          .filter(p => p.length >= 60 && p.length <= 300)
        if (aiParagraphs.length > 0) {
          const picked = aiParagraphs.slice(0, Math.min(2, aiParagraphs.length))
          mutatedText = `${mutatedText}\n\n${picked.join("\n\n")}`
        }
        break
      }
      default:
        break
    }

    const mutatedReport = this.analyze(mutatedText)

    // 检测器是否区分: 变异后 warn 数 > 原始 warn 数
    const discriminates = mutatedReport.warningCount > originalReport.warningCount

    return {
      originalText: text,
      mutatedText,
      mutationType: type,
      originalReport,
      mutatedReport,
      discriminates,
    }
  }

  /**
   * 批量运行 mutation testing 所有人写语料。
   * 返回区分率统计。
   */
  runAllMutationTests(): {
    total: number
    discriminated: number
    rate: number
    results: MutationTestResult[]
  } {
    const mutationTypes = [
      "addSummaryClause",
      "addMechanicalTransition",
      "addPsychTemplate",
      "addPunctuationUniform",
      "addParagraphUniform",
      "addAI3Gram",
    ] as const

    const results: MutationTestResult[] = []

    for (const sample of this.humanCorpus) {
      for (const mType of mutationTypes) {
        const result = this.mutateTest(sample.text, mType)
        results.push(result)
      }
    }

    const discriminated = results.filter((r) => r.discriminates).length

    return {
      total: results.length,
      discriminated,
      rate: results.length > 0 ? discriminated / results.length : 0,
      results,
    }
  }
}

// ============================================================================
// 便捷函数 (无需构造实例即可使用)
// ============================================================================

/**
 * 快速四因子检测 (自动加载语料)。
 * 适合简单调用场景, 首次调用耗时 ~50ms (加载+索引 66 条语料)。
 */
let _defaultPool: AntiAiCandidatePool | null = null

function getDefaultPool(): AntiAiCandidatePool {
  if (!_defaultPool) {
    _defaultPool = new AntiAiCandidatePool()
    void _defaultPool.loadCorpus()
  }
  return _defaultPool
}

/**
 * 快速检测文本的 AI 候选特征。
 * 返回四因子分析报告, 只 warn 不 block。
 */
export function quickAntiAiAnalysis(text: string): AntiAiAnalysisReport {
  return getDefaultPool().analyze(text)
}

/**
 * 获取检测报告文本化版本 (供 LLM 审查参考或日志输出)。
 */
export function analysisReportToText(report: AntiAiAnalysisReport): string {
  if (report.factors.length === 0) {
    return report.summary
  }

  const lines: string[] = []
  lines.push(`反AI 四统计因子检测 (${report.calibrationSource})`)
  lines.push(`状态: ${report.hasWarnings ? "[warn] 有警告" : "[ok] 通过"}`)
  lines.push("")

  for (const factor of report.factors) {
    const icon = factor.warn ? "[warn]" : "[ok]"
    lines.push(`- ${icon} ${factor.factor}: ${factor.value.toFixed(3)} (阈值 ${factor.threshold})`)
    lines.push(`  ${factor.description}`)
  }

  lines.push("")
  lines.push(`综合: ${report.summary}`)

  return lines.join("\n")
}