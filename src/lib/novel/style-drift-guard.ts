/**
 * style-drift-guard.ts — MOD-03 下游双态文风样本精选与章节漂移检测守卫。
 *
 * 复用 `style-exemplars-loader` 与 `author-fingerprint` 既有公开 API：
 *   1. `selectDualModeExemplarAnchors`：从 `StyleExemplar[]` 自动精选「口语短节拍 + 叙述长句」
 *      双态对照样本，产出稳定锚点与可挂载的 prompt 块（无样本时优雅降级为空）；
 *   2. `checkChapterStyleDrift`：结合 `extractAuthorFingerprint` / `fingerprintDrift` 与
 *      `avgSentenceLen` / `dialogueRatio` / `colloquialPerK` 阈值告警。
 *
 * 约束：纯函数为主（零 LLM、零写副作用），`loadAndSelectDualModeExemplars` 只读降级。
 */
import {
  loadStyleExemplars,
  pickTopKExemplars,
  type StyleExemplar,
} from "./style-exemplars-loader"
import {
  extractAuthorFingerprint,
  fingerprintDrift,
  type AuthorFingerprint,
} from "./adversarial/author-fingerprint"
import { normalizeSourceText } from "./normalize-source-text"

export type StyleExemplarMode = "colloquial_short" | "narrative_long"

export interface DualModeExemplarSelection {
  /** 重排并附带双态锚点标注后的样本列表（无样本时为空数组）。 */
  exemplars: StyleExemplar[]
  /** 口语短节拍代表样本（无则 null）。 */
  colloquialAnchor: StyleExemplar | null
  /** 叙述长句代表样本（无则 null）。 */
  narrativeAnchor: StyleExemplar | null
  /** 稳定双态文风对照区块文本（无样本时为 ""）。 */
  anchorBlockText: string
}

export interface StyleDriftThresholds {
  maxFingerprintDrift: number
  maxAvgSentenceLenDeltaRatio: number
  maxDialogueRatioDelta: number
  maxColloquialPerKDelta: number
}

export const DEFAULT_STYLE_DRIFT_THRESHOLDS: Readonly<StyleDriftThresholds> = {
  maxFingerprintDrift: 0.3,
  maxAvgSentenceLenDeltaRatio: 0.35,
  maxDialogueRatioDelta: 0.2,
  maxColloquialPerKDelta: 8.0,
}

export interface StyleDriftMetrics {
  avgSentenceLen: number
  dialogueRatio: number
  colloquialPerK: number
  fingerprint: AuthorFingerprint
}

export interface StyleDriftAlert {
  metric: "fingerprint" | "avgSentenceLen" | "dialogueRatio" | "colloquialPerK"
  baseline: number
  candidate: number
  delta: number
  threshold: number
  message: string
}

export interface ChapterStyleDriftReport {
  drifted: boolean
  fingerprintDriftScore: number
  baseline: StyleDriftMetrics
  candidate: StyleDriftMetrics
  alerts: StyleDriftAlert[]
  summary: string
}

const COLLOQUIAL_MARKERS = [
  "吧",
  "啊",
  "呢",
  "嘛",
  "哎",
  "呗",
  "咱",
  "咋",
  "啥",
  "干嘛",
  "算了",
  "行了",
  "得了",
  "得了吧",
  "别介",
  "不是吧",
] as const

const DUAL_MODE_HEADER = "## 双态文风对照样本"

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

function countColloquialPerK(rawText: string): number {
  const { text } = normalizeSourceText(rawText)
  const chars = text.replace(/\s+/g, "").length
  if (chars === 0) return 0
  let hits = 0
  for (const marker of COLLOQUIAL_MARKERS) {
    let idx = text.indexOf(marker)
    while (idx !== -1) {
      hits += 1
      idx = text.indexOf(marker, idx + marker.length)
    }
  }
  return (hits / Math.max(chars, 1)) * 1000
}

function scoreColloquialShort(ex: StyleExemplar, fp: AuthorFingerprint, colloquialPerK: number): number {
  const shortLenBonus =
    fp.meanSentenceLength > 0 && fp.meanSentenceLength <= 22
      ? (24 - fp.meanSentenceLength) / 24
      : 0
  const markBonus = ex.markType === "voice" || ex.markType === "pacing" ? 0.6 : 0
  return fp.dialogueRatio * 3 + shortLenBonus + markBonus + Math.min(colloquialPerK / 20, 1.5)
}

function scoreNarrativeLong(ex: StyleExemplar, fp: AuthorFingerprint): number {
  const longLenScore = Math.min(fp.meanSentenceLength / 28, 1.5)
  const markBonus = ex.markType === "style" || ex.markType === "thrill" || ex.markType === "pull" ? 0.5 : 0
  return (1 - fp.dialogueRatio) * 2 + longLenScore + markBonus
}

function withAnchorNote(ex: StyleExemplar, tag: string): StyleExemplar {
  const existingNote = ex.note?.trim() ?? ""
  if (existingNote.includes(tag)) return { ...ex }
  return {
    ...ex,
    note: existingNote ? `${tag} ${existingNote}` : tag,
  }
}

function formatDualModeAnchorLine(label: string, ex: StyleExemplar): string {
  const compact = ex.text.trim().replace(/\s+/g, " ")
  const snippet = compact.length > 180 ? `${compact.slice(0, 180)}...` : compact
  return `- [${label}] ${snippet}`
}

/**
 * 基于 `StyleExemplar[]` 自动精选「口语短节拍 + 叙述长句」双态对照样本，
 * 附加稳定锚点标签并生成可注入上下文的对比区块（无样本时优雅降级为空）。
 */
export function selectDualModeExemplarAnchors(
  exemplars: readonly StyleExemplar[],
): DualModeExemplarSelection {
  const valid = exemplars.filter((ex) => Boolean(ex && typeof ex.text === "string" && ex.text.trim()))
  if (valid.length === 0) {
    return {
      exemplars: [],
      colloquialAnchor: null,
      narrativeAnchor: null,
      anchorBlockText: "",
    }
  }

  const scored = valid.map((ex, index) => {
    const fp = extractAuthorFingerprint(ex.text)
    const colloquialPerK = countColloquialPerK(ex.text)
    return {
      index,
      ex,
      colloquialScore: scoreColloquialShort(ex, fp, colloquialPerK),
      narrativeScore: scoreNarrativeLong(ex, fp),
    }
  })

  if (scored.length === 1) {
    const only = scored[0]!
    const preferColloquial = only.colloquialScore >= only.narrativeScore
    const tag = preferColloquial ? "[双态锚点·口语短节拍]" : "[双态锚点·叙述长句]"
    const annotated = withAnchorNote(only.ex, tag)
    const label = preferColloquial ? "口语短节拍" : "叙述长句"
    return {
      exemplars: [annotated],
      colloquialAnchor: preferColloquial ? annotated : null,
      narrativeAnchor: preferColloquial ? null : annotated,
      anchorBlockText: [DUAL_MODE_HEADER, formatDualModeAnchorLine(label, annotated)].join("\n"),
    }
  }

  const bestColloquial = [...scored].sort((a, b) => b.colloquialScore - a.colloquialScore || a.index - b.index)[0]!
  const remainingForNarrative = scored.filter((item) => item.index !== bestColloquial.index)
  const bestNarrative = [...remainingForNarrative].sort(
    (a, b) => b.narrativeScore - a.narrativeScore || a.index - b.index,
  )[0]!

  const colloquialAnchor = withAnchorNote(bestColloquial.ex, "[双态锚点·口语短节拍]")
  const narrativeAnchor = withAnchorNote(bestNarrative.ex, "[双态锚点·叙述长句]")
  const rest = scored
    .filter((item) => item.index !== bestColloquial.index && item.index !== bestNarrative.index)
    .map((item) => ({ ...item.ex }))

  const anchorBlockText = [
    DUAL_MODE_HEADER,
    formatDualModeAnchorLine("口语短节拍", colloquialAnchor),
    formatDualModeAnchorLine("叙述长句", narrativeAnchor),
  ].join("\n")

  return {
    exemplars: [colloquialAnchor, narrativeAnchor, ...rest],
    colloquialAnchor,
    narrativeAnchor,
    anchorBlockText,
  }
}

/**
 * 安全挂载双态文风样本区块至 ContextPack 的 `styleExemplars` 与 `writingStyle`。
 * 无样本时保持 `styleExemplars = []` 且不改动 `writingStyle`（优雅降级）。
 */
export function mountDualModeExemplarsToContext(
  pack: { styleExemplars?: StyleExemplar[]; writingStyle: string },
  exemplars: readonly StyleExemplar[],
): DualModeExemplarSelection {
  const selection = selectDualModeExemplarAnchors(exemplars)
  pack.styleExemplars = selection.exemplars
  if (selection.anchorBlockText && !pack.writingStyle.includes(DUAL_MODE_HEADER)) {
    pack.writingStyle = pack.writingStyle.trim()
      ? `${pack.writingStyle.trim()}\n\n${selection.anchorBlockText}`
      : selection.anchorBlockText
  }
  return selection
}

/**
 * 组合 `loadStyleExemplars` + `pickTopKExemplars` + `selectDualModeExemplarAnchors`。
 * 读取失败或空库优雅降级为空。
 */
export async function loadAndSelectDualModeExemplars(
  projectPath: string,
  topK?: number,
): Promise<DualModeExemplarSelection> {
  try {
    const all = await loadStyleExemplars(projectPath)
    const picked = pickTopKExemplars(all, topK)
    return selectDualModeExemplarAnchors(picked)
  } catch {
    return selectDualModeExemplarAnchors([])
  }
}

/** 提取单章文风定量指标。 */
export function measureTextStyleMetrics(text: string): StyleDriftMetrics {
  const fp = extractAuthorFingerprint(text)
  return {
    avgSentenceLen: round3(fp.meanSentenceLength),
    dialogueRatio: round3(fp.dialogueRatio),
    colloquialPerK: round3(countColloquialPerK(text)),
    fingerprint: fp,
  }
}

/**
 * 章节机械文风漂移校验：结合 `extractAuthorFingerprint` + `avgSentenceLen` /
 * `dialogueRatio` / `colloquialPerK` 产出分项告警与综合判漂结果。
 */
export function checkChapterStyleDrift(
  baselineText: string,
  candidateText: string,
  thresholds?: Partial<StyleDriftThresholds>,
): ChapterStyleDriftReport {
  const limits: StyleDriftThresholds = {
    ...DEFAULT_STYLE_DRIFT_THRESHOLDS,
    ...thresholds,
  }
  const baseline = measureTextStyleMetrics(baselineText)
  const candidate = measureTextStyleMetrics(candidateText)

  if (baseline.fingerprint.sampleSize === 0 || candidate.fingerprint.sampleSize === 0) {
    return {
      drifted: false,
      fingerprintDriftScore: 0,
      baseline,
      candidate,
      alerts: [],
      summary: "基线或候选文本句数为 0，跳过文风漂移告警。",
    }
  }

  const fpDrift = round3(fingerprintDrift(candidate.fingerprint, baseline.fingerprint))
  const alerts: StyleDriftAlert[] = []

  if (fpDrift > limits.maxFingerprintDrift) {
    alerts.push({
      metric: "fingerprint",
      baseline: 0,
      candidate: fpDrift,
      delta: fpDrift,
      threshold: limits.maxFingerprintDrift,
      message: `原笔指纹整体漂移 ${fpDrift.toFixed(3)} 超过阈值 ${limits.maxFingerprintDrift}`,
    })
  }

  const lenRatioDelta =
    baseline.avgSentenceLen > 0
      ? Math.abs(candidate.avgSentenceLen - baseline.avgSentenceLen) / baseline.avgSentenceLen
      : 0
  if (lenRatioDelta > limits.maxAvgSentenceLenDeltaRatio) {
    alerts.push({
      metric: "avgSentenceLen",
      baseline: baseline.avgSentenceLen,
      candidate: candidate.avgSentenceLen,
      delta: round3(lenRatioDelta),
      threshold: limits.maxAvgSentenceLenDeltaRatio,
      message: `平均句长由 ${baseline.avgSentenceLen.toFixed(1)} 变为 ${candidate.avgSentenceLen.toFixed(1)}（偏差 ${(lenRatioDelta * 100).toFixed(1)}%）`,
    })
  }

  const dialogueDelta = round3(Math.abs(candidate.dialogueRatio - baseline.dialogueRatio))
  if (dialogueDelta > limits.maxDialogueRatioDelta) {
    alerts.push({
      metric: "dialogueRatio",
      baseline: baseline.dialogueRatio,
      candidate: candidate.dialogueRatio,
      delta: dialogueDelta,
      threshold: limits.maxDialogueRatioDelta,
      message: `对白占比偏移 ${(dialogueDelta * 100).toFixed(1)}%（基线 ${(baseline.dialogueRatio * 100).toFixed(1)}% → 候选 ${(candidate.dialogueRatio * 100).toFixed(1)}%）`,
    })
  }

  const colloquialDelta = round3(Math.abs(candidate.colloquialPerK - baseline.colloquialPerK))
  if (colloquialDelta > limits.maxColloquialPerKDelta) {
    alerts.push({
      metric: "colloquialPerK",
      baseline: baseline.colloquialPerK,
      candidate: candidate.colloquialPerK,
      delta: colloquialDelta,
      threshold: limits.maxColloquialPerKDelta,
      message: `口语标记密度变化 ${colloquialDelta.toFixed(1)}/千字（基线 ${baseline.colloquialPerK.toFixed(1)} → 候选 ${candidate.colloquialPerK.toFixed(1)}）`,
    })
  }

  const drifted = alerts.length > 0
  const summary = drifted
    ? `检测到 ${alerts.length} 项文风漂移告警：${alerts.map((a) => a.message).join("；")}`
    : `文风稳定（指纹漂移 ${fpDrift.toFixed(3)}，均在阈值内）。`

  return {
    drifted,
    fingerprintDriftScore: fpDrift,
    baseline,
    candidate,
    alerts,
    summary,
  }
}
