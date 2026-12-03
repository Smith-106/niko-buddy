/**
 * author-fingerprint.ts — v2.6.4 V-07: 原笔指纹基线（抽取纯函数）
 *
 * 蓝图 `docs/p0/blueprint-v264-20260826.md` V-07：
 *   作者写作指纹抽取（纯函数）+ 基线落库（不引入门逻辑）。
 *   用途：判官池漂移检测的「原笔」参照——作者风格基线 vs 判官评分锚点。
 *
 * 执行纪律:
 *   - ADR-19 零 LLM / 零 IO（抽取纯函数；落库由调用方）
 *   - Draft-first
 */

// ============================================================================
// 类型定义
// ============================================================================

/** 原笔指纹（抽取结果）。 */
export interface AuthorFingerprint {
  /** 平均句长（字符）。 */
  meanSentenceLength: number
  /** MOD-03 additive：平均句长标准别名。 */
  avgSentenceLen?: number
  /** 句长标准差（句式多样性代理）。 */
  sentenceLengthStd: number
  /** 标点密度（每千字符标点数）。 */
  punctuationDensity: number
  /** 对话占比（引号内字符比例）。 */
  dialogueRatio: number
  /** MOD-03 additive：口语词与句末语气助词密度（每千字符）。 */
  colloquialPerK?: number
  /** 段落平均长度（字符）。 */
  meanParagraphLength: number
  /** 样本量（句子数）。 */
  sampleSize: number
}

export interface FingerprintDriftThresholds {
  /** 总体归一化漂移告警阈值（默认 0.3，对应 7 团队共识）。 */
  overallWarn?: number
  /** 总体归一化漂移严重阈值（默认 0.6）。 */
  overallError?: number
  /** 平均句长相对偏移阈值（默认 0.35）。 */
  avgSentenceLenRatio?: number
  /** 对话占比绝对偏移阈值（默认 0.15）。 */
  dialogueRatioAbs?: number
  /** 口语密度绝对偏移阈值（每千字，默认 12）。 */
  colloquialPerKAbs?: number
  /** 标点密度相对偏移阈值（默认 0.35）。 */
  punctuationDensityRatio?: number
}

export const DEFAULT_FINGERPRINT_DRIFT_THRESHOLDS: Required<FingerprintDriftThresholds> = {
  overallWarn: 0.3,
  overallError: 0.6,
  avgSentenceLenRatio: 0.35,
  dialogueRatioAbs: 0.15,
  colloquialPerKAbs: 12,
  punctuationDensityRatio: 0.35,
}

export interface DriftedMetricDetail {
  metric: "avgSentenceLen" | "dialogueRatio" | "colloquialPerK" | "punctuationDensity" | "overall"
  baseline: number
  candidate: number
  delta: number
  threshold: number
  severity: "warning" | "critical"
  message: string
}

export interface FingerprintDriftGateResult {
  passed: boolean
  severity: "none" | "warning" | "critical"
  overallDrift: number
  driftedMetrics: DriftedMetricDetail[]
  summary: string
}

const DIALOGUE_PAIR_RE = /(?:“[^”]*”|"[^"]*"|「[^」]*」|『[^』]*』)/g
const COLLOQUIAL_MARKER_RE = /(?:嘛|呢|吧|呀|呗|嘿|呵|哼|呸|喂|哎|唉|咋|啥|俺|咱|甭|干嘛|咋回事|行不行|成不成|得了吧|怎么着|没准|少来|行了|得了)/g
const SENTENCE_PARTICLE_END_RE = /(?:嘛|呢|啊|吧|呀|呗|哦|嗯)[。！？…\s"”」』]*$/

// ============================================================================
// 抽取（纯函数）
// ============================================================================

/** 按中文标点切句（。！？；……）——纯函数。 */
export function splitSentences(text: string): string[] {
  return text
    .split(/[。！？；…]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

/** 抽取原笔指纹。 */
export function extractAuthorFingerprint(text: string): AuthorFingerprint {
  const sentences = splitSentences(text)
  const n = sentences.length
  if (n === 0) {
    return {
      meanSentenceLength: 0,
      avgSentenceLen: 0,
      sentenceLengthStd: 0,
      punctuationDensity: 0,
      dialogueRatio: 0,
      colloquialPerK: 0,
      meanParagraphLength: 0,
      sampleSize: 0,
    }
  }
  const lengths = sentences.map((s) => s.length)
  const meanSentenceLength = lengths.reduce((a, b) => a + b, 0) / n
  const variance = lengths.reduce((a, l) => a + (l - meanSentenceLength) ** 2, 0) / n
  const sentenceLengthStd = Math.sqrt(variance)

  const charLen = Math.max(text.length, 1)
  const punctuationCount = (text.match(/[，。！？；：、""''“”‘’「」『』（）—…]/g) ?? []).length
  const punctuationDensity = (punctuationCount / charLen) * 1000

  const dialogueChars = (text.match(DIALOGUE_PAIR_RE) ?? []).reduce((a, m) => a + m.length, 0)
  const dialogueRatio = dialogueChars / charLen

  const colloquialTokens = (text.match(COLLOQUIAL_MARKER_RE) ?? []).length
  const sentenceParticles = sentences.filter((s) => SENTENCE_PARTICLE_END_RE.test(s)).length
  const colloquialPerK = ((colloquialTokens + sentenceParticles) / charLen) * 1000

  const paragraphs = text.split(/\n+/).filter((p) => p.trim().length > 0)
  const meanParagraphLength = paragraphs.length > 0
    ? paragraphs.reduce((a, p) => a + p.length, 0) / paragraphs.length
    : 0

  return {
    meanSentenceLength,
    avgSentenceLen: meanSentenceLength,
    sentenceLengthStd,
    punctuationDensity,
    dialogueRatio,
    colloquialPerK,
    meanParagraphLength,
    sampleSize: n,
  }
}

/**
 * 指纹漂移检测（纯函数）：当前指纹 vs 基线指纹的归一化偏差。
 * 返回 0-1+ 偏差（>0.3 触发重标定告警——7 团队共识阈值）。
 */
export function fingerprintDrift(current: AuthorFingerprint, baseline: AuthorFingerprint): number {
  if (baseline.sampleSize === 0) return 0
  const dims: Array<[number, number]> = [
    [current.meanSentenceLength, baseline.meanSentenceLength],
    [current.sentenceLengthStd, baseline.sentenceLengthStd],
    [current.punctuationDensity, baseline.punctuationDensity],
    [current.dialogueRatio, baseline.dialogueRatio],
    [current.meanParagraphLength, baseline.meanParagraphLength],
  ]
  const deviations = dims.map(([c, b]) => (b === 0 ? 0 : Math.abs(c - b) / Math.max(b, 1e-9)))
  return deviations.reduce((a, d) => a + d, 0) / deviations.length
}

/**
 * MOD-03 结构化机械漂移阈值裁决：对比基线与候选指纹，返回 passed / severity / driftedMetrics。
 */
export function evaluateFingerprintDriftGate(
  baseline: AuthorFingerprint,
  candidate: AuthorFingerprint | string,
  thresholds: FingerprintDriftThresholds = {},
): FingerprintDriftGateResult {
  const candFp = typeof candidate === "string" ? extractAuthorFingerprint(candidate) : candidate
  if (baseline.sampleSize === 0 || candFp.sampleSize === 0) {
    return {
      passed: true,
      severity: "none",
      overallDrift: 0,
      driftedMetrics: [],
      summary: "样本量不足，跳过指纹漂移门控",
    }
  }

  const cfg = { ...DEFAULT_FINGERPRINT_DRIFT_THRESHOLDS, ...thresholds }
  const overallDrift = fingerprintDrift(candFp, baseline)
  const driftedMetrics: DriftedMetricDetail[] = []

  const baseAvgLen = baseline.avgSentenceLen ?? baseline.meanSentenceLength
  const candAvgLen = candFp.avgSentenceLen ?? candFp.meanSentenceLength
  const lenRatio = baseAvgLen > 0 ? Math.abs(candAvgLen - baseAvgLen) / baseAvgLen : 0
  if (lenRatio > cfg.avgSentenceLenRatio) {
    driftedMetrics.push({
      metric: "avgSentenceLen",
      baseline: baseAvgLen,
      candidate: candAvgLen,
      delta: candAvgLen - baseAvgLen,
      threshold: cfg.avgSentenceLenRatio,
      severity: lenRatio > cfg.avgSentenceLenRatio * 1.6 ? "critical" : "warning",
      message: `平均句长偏移 ${(lenRatio * 100).toFixed(1)}% > ${(cfg.avgSentenceLenRatio * 100).toFixed(0)}%`,
    })
  }

  const dlgDelta = Math.abs(candFp.dialogueRatio - baseline.dialogueRatio)
  if (dlgDelta > cfg.dialogueRatioAbs) {
    driftedMetrics.push({
      metric: "dialogueRatio",
      baseline: baseline.dialogueRatio,
      candidate: candFp.dialogueRatio,
      delta: candFp.dialogueRatio - baseline.dialogueRatio,
      threshold: cfg.dialogueRatioAbs,
      severity: dlgDelta > cfg.dialogueRatioAbs * 1.6 ? "critical" : "warning",
      message: `对话占比绝对偏移 ${dlgDelta.toFixed(3)} > ${cfg.dialogueRatioAbs}`,
    })
  }

  const baseColloq = baseline.colloquialPerK ?? 0
  const candColloq = candFp.colloquialPerK ?? 0
  const colloqDelta = Math.abs(candColloq - baseColloq)
  if (colloqDelta > cfg.colloquialPerKAbs) {
    driftedMetrics.push({
      metric: "colloquialPerK",
      baseline: baseColloq,
      candidate: candColloq,
      delta: candColloq - baseColloq,
      threshold: cfg.colloquialPerKAbs,
      severity: colloqDelta > cfg.colloquialPerKAbs * 1.6 ? "critical" : "warning",
      message: `口语密度偏移 ${colloqDelta.toFixed(2)}/千字 > ${cfg.colloquialPerKAbs}/千字`,
    })
  }

  const punctRatio = baseline.punctuationDensity > 0
    ? Math.abs(candFp.punctuationDensity - baseline.punctuationDensity) / baseline.punctuationDensity
    : 0
  if (punctRatio > cfg.punctuationDensityRatio) {
    driftedMetrics.push({
      metric: "punctuationDensity",
      baseline: baseline.punctuationDensity,
      candidate: candFp.punctuationDensity,
      delta: candFp.punctuationDensity - baseline.punctuationDensity,
      threshold: cfg.punctuationDensityRatio,
      severity: punctRatio > cfg.punctuationDensityRatio * 1.6 ? "critical" : "warning",
      message: `标点密度偏移 ${(punctRatio * 100).toFixed(1)}% > ${(cfg.punctuationDensityRatio * 100).toFixed(0)}%`,
    })
  }

  if (overallDrift > cfg.overallWarn) {
    driftedMetrics.push({
      metric: "overall",
      baseline: 0,
      candidate: overallDrift,
      delta: overallDrift,
      threshold: cfg.overallWarn,
      severity: overallDrift > cfg.overallError ? "critical" : "warning",
      message: `综合声纹漂移 ${overallDrift.toFixed(3)} > ${cfg.overallWarn}`,
    })
  }

  const hasCritical =
    overallDrift > cfg.overallError ||
    driftedMetrics.filter((d) => d.severity === "critical").length >= 1 ||
    driftedMetrics.length >= 3
  const severity: FingerprintDriftGateResult["severity"] =
    driftedMetrics.length === 0 ? "none" : hasCritical ? "critical" : "warning"
  const passed = driftedMetrics.length === 0
  const summary = passed
    ? `声纹漂移门控通过 (overall=${overallDrift.toFixed(3)})`
    : `声纹漂移门控告警 [${severity}]：${driftedMetrics.map((d) => d.message).join("；")}`

  return { passed, severity, overallDrift, driftedMetrics, summary }
}
