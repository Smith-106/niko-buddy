/**
 * anti-ai-factors.mjs — 反AI四因子检测器共享库（PAT-G2 孪生逻辑唯一实现）
 *
 * 由 anti-ai-calibrate.js 程序化逐字节抽取（2026-08-22 特征提取轨重构）。
 * 消费方: scripts/anti-ai-calibrate.js + scripts/shadow-factor-profile.mjs
 */

// ============================================================================
// 文本工具函数 (PAT-G2 孪生: anti-ai-candidate-pool.ts)
// ============================================================================

import { readFileSync } from "node:fs"

const FALLBACK_DEFAULT_THRESHOLDS = Object.freeze({
  nGramOverlap: Object.freeze({ min: 0.48, humanRatio: 1.5 }),
  sentenceEntropy: Object.freeze({ countMin: 8, direction: "low", bound: 0.7 }),
  punctuationFingerprint: Object.freeze({ min: 0.7, humanRatio: 1.2 }),
  paragraphLengthDist: Object.freeze({ shortThreshold: 0.2, longThreshold: 0.2 }),
  selfRepetition: Object.freeze({ min: 0.25 }),
})

function loadCalibratedDefaultThresholds() {
  try {
    const raw = readFileSync(new URL("../../docs/p2/anti-ai-thresholds.json", import.meta.url), "utf8")
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === "object" && parsed.thresholds && typeof parsed.thresholds === "object") {
      const merged = {}
      for (const [key, fallback] of Object.entries(FALLBACK_DEFAULT_THRESHOLDS)) {
        const override = parsed.thresholds[key]
        merged[key] = override && typeof override === "object"
          ? { ...fallback, ...override }
          : { ...fallback }
      }
      return merged
    }
  } catch {
    // 离线打包/受限环境下回退到与最新标定值同步的常量默认值
  }
  return FALLBACK_DEFAULT_THRESHOLDS
}

const DEFAULT_THRESHOLDS = loadCalibratedDefaultThresholds()

export function splitSentences(text) {
  if (!text || text.trim().length === 0) return []
  return text.split(/[。！？!?.…]+/).map(s => s.trim()).filter(s => s.length > 0)
}

export function splitParagraphs(text) {
  if (!text || text.trim().length === 0) return []
  return text.split(/\n+/).map(p => p.trim()).filter(p => p.length > 0)
}

export function tokenize(text) {
  return text.split(/[，。！？、；：""''（）\s\n]+/).filter(t => t.length > 0)
}

export function extractWordNGrams(tokens, n) {
  const ngrams = []
  for (let i = 0; i <= tokens.length - n; i++) {
    ngrams.push(tokens.slice(i, i + n).join(""))
  }
  return ngrams
}

/** 提取中文字符 2/3-gram 与英文小写词条（PAT-G2 孪生唯一分词规范）。 */
export function extractTextNGrams(text) {
  if (!text) return []
  const ngrams = []
  const segments = text
    .split(/[，。！？、；：\u201c\u201d\u2018\u2019"'（）《》【】「」『』…—·～\s\n\r,.;:!?()[\]{}-]+/)
    .filter(seg => seg.length > 0)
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

function sumMapValues(index) {
  let total = 0
  for (const count of index.values()) total += count
  return total
}

export function mean(values) {
  if (values.length === 0) return 0
  return values.reduce((a, b) => a + b, 0) / values.length
}

export function stddev(values) {
  if (values.length === 0) return 0
  const m = mean(values)
  const variance = values.reduce((sum, v) => sum + (v - m) ** 2, 0) / values.length
  return Math.sqrt(variance)
}

export function coefficientOfVariation(values) {
  const m = mean(values)
  if (m === 0) return 0
  return stddev(values) / m
}

export function entropy(counts, total) {
  if (total === 0) return 0
  let h = 0
  for (const c of Object.values(counts)) {
    const p = c / total
    if (p > 0) h -= p * Math.log2(p)
  }
  return h
}

export const PUNCTUATION_CHARS = "，。！？、；：\u201c\u201d''…—·～"

export function computePunctuationStats(corpus) {
  const counts = {}
  let total = 0
  for (const sample of corpus) {
    for (const ch of sample.text) {
      if (PUNCTUATION_CHARS.includes(ch)) {
        counts[ch] = (counts[ch] || 0) + 1
        total++
      }
    }
  }
  const fingerprint = {}
  for (const [ch, count] of Object.entries(counts)) {
    fingerprint[ch] = total > 0 ? count / total : 0
  }
  return { counts, total, fingerprint }
}

export function buildCorpusIndexes(humanSamples, aiSamples) {
  const ai3GramIndex = new Map()
  let ai3GramTotal = 0
  for (const sample of aiSamples) {
    const ngrams = extractTextNGrams(sample.text)
    for (const ng of ngrams) {
      ai3GramIndex.set(ng, (ai3GramIndex.get(ng) || 0) + 1)
      ai3GramTotal++
    }
  }

  const human3GramIndex = new Map()
  let human3GramTotal = 0
  for (const sample of humanSamples) {
    const ngrams = extractTextNGrams(sample.text)
    for (const ng of ngrams) {
      human3GramIndex.set(ng, (human3GramIndex.get(ng) || 0) + 1)
      human3GramTotal++
    }
  }

  // 标点指纹（保留原始计数/总计供 O(1) leave-one-out 使用）
  const aiPunct = computePunctuationStats(aiSamples)
  const humanPunct = computePunctuationStats(humanSamples)

  return {
    ai3GramIndex, ai3GramTotal,
    human3GramIndex, human3GramTotal,
    aiPunctFingerprint: aiPunct.fingerprint,
    humanPunctFingerprint: humanPunct.fingerprint,
    aiPunctCounts: aiPunct.counts,
    aiPunctTotal: aiPunct.total,
    humanPunctCounts: humanPunct.counts,
    humanPunctTotal: humanPunct.total,
  }
}

export function computePunctuationFingerprint(corpus) {
  return computePunctuationStats(corpus).fingerprint
}

// ============================================================================
// 四统计因子检测器 (PAT-G2 孪生: anti-ai-candidate-pool.ts)
// 返回原始因子值（非归一化），与 T19 阈值面一致。
// ============================================================================

/**
 * 检测器 1: n-gram 重合度 (nGramOverlap)
 * 返回: [0,1] — 输入文本 AI 3-gram 重合度
 *   同时返回人写参照重合度用于相对判断
 * 阈值 (T19): > 0.4 且 > humanOverlap * 1.5 → warn
 */
export function rawNGramOverlap(text, ai3GramIndex, human3GramIndex, options = {}) {
  const ngrams = extractTextNGrams(text)
  if (ngrams.length === 0) {
    return { aiOverlap: 0, humanOverlap: 0, aiRate: 0, humanRate: 0, ngrams: 0 }
  }
  const excludeSelfLayer = options?.excludeSelfLayer
  const selfCounts = (excludeSelfLayer === "ai" || excludeSelfLayer === "human") ? new Map() : null
  if (selfCounts) {
    for (const ng of ngrams) selfCounts.set(ng, (selfCounts.get(ng) || 0) + 1)
  }
  const baseAiTotal = typeof options?.ai3GramTotal === "number" ? options.ai3GramTotal : sumMapValues(ai3GramIndex)
  const baseHumanTotal = typeof options?.human3GramTotal === "number" ? options.human3GramTotal : sumMapValues(human3GramIndex)
  const effAiTotal = excludeSelfLayer === "ai" ? Math.max(0, baseAiTotal - ngrams.length) : baseAiTotal
  const effHumanTotal = excludeSelfLayer === "human" ? Math.max(0, baseHumanTotal - ngrams.length) : baseHumanTotal

  let aiHits = 0
  let humanHits = 0
  let aiRateSum = 0
  let humanRateSum = 0
  for (const ng of ngrams) {
    const selfCount = selfCounts ? (selfCounts.get(ng) || 0) : 0
    const aiCount = Math.max(0, (ai3GramIndex.get(ng) || 0) - (excludeSelfLayer === "ai" ? selfCount : 0))
    const humanCount = Math.max(0, (human3GramIndex.get(ng) || 0) - (excludeSelfLayer === "human" ? selfCount : 0))
    if (aiCount > 0) aiHits++
    if (humanCount > 0) humanHits++
    if (effAiTotal > 0) aiRateSum += aiCount / effAiTotal
    if (effHumanTotal > 0) humanRateSum += humanCount / effHumanTotal
  }
  return {
    aiOverlap: aiHits / ngrams.length,
    humanOverlap: humanHits / ngrams.length,
    aiRate: aiRateSum / ngrams.length,
    humanRate: humanRateSum / ngrams.length,
    ngrams: ngrams.length,
  }
}

/**
 * 检测器 2: 句式熵 (sentenceEntropy)
 * 返回: Shannon 熵值 (bits) + 归一化熵 (0-1)
 *   normalized = rawEntropy / log2(观测桶数 K) —— 非句数!
 * 阈值 (T19): count>=8 且 normalized < 0.7 → warn
 *
 * 为什么用归一化而非 raw<3.5: 中文句长普遍落在 ≤10 个 5 字符桶,
 * log2(K)≤3.32 恒低于 3.5, raw 线对任意 ≥8 句中文文本必然误报。
 */
export function rawSentenceEntropy(text) {
  const sentences = splitSentences(text)
  if (sentences.length < 8) return { entropy: 0, normalized: 0, count: sentences.length }
  const buckets = {}
  for (const s of sentences) {
    const bucket = Math.floor(s.length / 5) * 5
    const key = `${bucket}-${bucket + 4}`
    buckets[key] = (buckets[key] || 0) + 1
  }
  const ent = entropy(buckets, sentences.length)
  // 归一化: 当前熵 / 最大可能熵 (log2(桶数))
  const maxEnt = Math.log2(Object.keys(buckets).length)
  const normalized = maxEnt > 0 ? ent / maxEnt : 0
  return { entropy: ent, normalized, count: sentences.length, buckets: Object.keys(buckets).length }
}

/**
 * 检测器 3: 标点指纹 (punctuationFingerprint)
 * 返回: 余弦相似度 (与 AI 语料指纹)
 *   同时返回人写参照余弦相似度
 * 阈值 (T19): > 0.85 且 > humanCosine * 1.2 → warn
 */
export function rawPunctuationFingerprint(text, aiPunctFingerprint, humanPunctFingerprint, options = {}) {
  const punctCounts = {}
  let totalPunct = 0
  for (const ch of text) {
    if (PUNCTUATION_CHARS.includes(ch)) {
      punctCounts[ch] = (punctCounts[ch] || 0) + 1
      totalPunct++
    }
  }
  if (totalPunct === 0) return { aiCosine: 0, humanCosine: 0, totalPunct: 0 }

  const excludeSelfLayer = options?.excludeSelfLayer
  const useAiLoo = excludeSelfLayer === "ai" && options?.aiPunctCounts && typeof options?.aiPunctTotal === "number"
  const useHumanLoo = excludeSelfLayer === "human" && options?.humanPunctCounts && typeof options?.humanPunctTotal === "number"
  const effAiPunctTotal = useAiLoo ? Math.max(0, options.aiPunctTotal - totalPunct) : 0
  const effHumanPunctTotal = useHumanLoo ? Math.max(0, options.humanPunctTotal - totalPunct) : 0

  const allPunct = PUNCTUATION_CHARS.split("")
  // AI 余弦
  let aiDot = 0, aiMag = 0, textMag = 0
  for (const ch of allPunct) {
    const aiFreq = useAiLoo
      ? (effAiPunctTotal > 0 ? Math.max(0, (options.aiPunctCounts[ch] ?? 0) - (punctCounts[ch] ?? 0)) / effAiPunctTotal : 0)
      : (aiPunctFingerprint[ch] ?? 0)
    const textFreq = (punctCounts[ch] ?? 0) / totalPunct
    aiDot += aiFreq * textFreq
    aiMag += aiFreq * aiFreq
    textMag += textFreq * textFreq
  }
  const aiCosine = (Math.sqrt(aiMag) > 0 && Math.sqrt(textMag) > 0) ? aiDot / (Math.sqrt(aiMag) * Math.sqrt(textMag)) : 0
  // 人写余弦
  let humanDot = 0, humanMag = 0
  for (const ch of allPunct) {
    const humanFreq = useHumanLoo
      ? (effHumanPunctTotal > 0 ? Math.max(0, (options.humanPunctCounts[ch] ?? 0) - (punctCounts[ch] ?? 0)) / effHumanPunctTotal : 0)
      : (humanPunctFingerprint[ch] ?? 0)
    const textFreq = (punctCounts[ch] ?? 0) / totalPunct
    humanDot += humanFreq * textFreq
    humanMag += humanFreq * humanFreq
  }
  const humanCosine = (Math.sqrt(humanMag) > 0 && Math.sqrt(textMag) > 0) ? humanDot / (Math.sqrt(humanMag) * Math.sqrt(textMag)) : 0

  return { aiCosine, humanCosine, totalPunct }
}

/**
 * 检测器 4: 段落长度分布 (paragraphLengthDist)
 * 返回: 变异系数 CV
 *   同时返回段落数
 * 阈值 (T19): CV < 0.3 → warn
 *
 * 短文本校正:
 *   对于短文本 (< 3 段), 无法计算
 *   对于 3-5 段, CV 自然偏低, 使用校正阈值 0.35
 */
export function rawParagraphLengthDist(text) {
  const paragraphs = splitParagraphs(text)
  if (paragraphs.length < 3) return { cv: 0, count: paragraphs.length }
  const lengths = paragraphs.map(p => p.length)
  const cv = coefficientOfVariation(lengths)
  return { cv, count: paragraphs.length }
}

/**
 * 检测器 5: 文本内自重复率 (selfRepetition, PAT-G2 孪生: kernel/self-repetition.ts)
 * rep_n = 1 - unique_n / total_n (n=2/3/4), 按非空白字符滑窗，零 LLM。
 */
function charNGrams(text, n) {
  const chars = Array.from((text ?? "").replace(/\s+/g, ""))
  if (chars.length < n) return []
  const out = []
  for (let i = 0; i <= chars.length - n; i += 1) {
    out.push(chars.slice(i, i + n).join(""))
  }
  return out
}

function repN(ngrams) {
  if (ngrams.length === 0) return 0
  return 1 - new Set(ngrams).size / ngrams.length
}

export function rawSelfRepetition(text) {
  const rep2 = repN(charNGrams(text, 2))
  const rep3 = repN(charNGrams(text, 3))
  const rep4 = repN(charNGrams(text, 4))
  if (rep2 === 0 && rep3 === 0 && rep4 === 0) {
    return { rep2: 0, rep3: 0, rep4: 0, diversity: 0, logDiversity: 0 }
  }
  const diversity = Math.max(0, (1 - rep2) * (1 - rep3) * (1 - rep4))
  const logDiversity = -Math.log(Math.max(1 - diversity, Math.exp(-20)))
  return { rep2, rep3, rep4, diversity, logDiversity }
}

export function runDetection(text, indexes, thresholds, options = {}) {
  const ngo = rawNGramOverlap(text, indexes.ai3GramIndex, indexes.human3GramIndex, {
    ...options,
    ai3GramTotal: indexes.ai3GramTotal,
    human3GramTotal: indexes.human3GramTotal,
  })
  const se = rawSentenceEntropy(text)
  const pf = rawPunctuationFingerprint(text, indexes.aiPunctFingerprint, indexes.humanPunctFingerprint, {
    ...options,
    aiPunctCounts: indexes.aiPunctCounts,
    aiPunctTotal: indexes.aiPunctTotal,
    humanPunctCounts: indexes.humanPunctCounts,
    humanPunctTotal: indexes.humanPunctTotal,
  })
  const pl = rawParagraphLengthDist(text)
  const sr = rawSelfRepetition(text)

  // T19/T20 阈值判定（T20 起支持外部阈值覆盖；默认值自动同步 docs/p2/anti-ai-thresholds.json
  // 与 src/lib/novel/anti-ai-thresholds.generated.ts，确保零参调用与生产 TS 池 5 因子完全一致）:
  const t = thresholds ?? DEFAULT_THRESHOLDS
  const ngoMin = t.nGramOverlap?.min ?? DEFAULT_THRESHOLDS.nGramOverlap.min
  const ngoRatio = t.nGramOverlap?.humanRatio ?? DEFAULT_THRESHOLDS.nGramOverlap.humanRatio
  const ngoRateExceedsHuman = ngo.humanRate === 0 ? ngo.aiRate > 0 : ngo.aiRate > ngo.humanRate * ngoRatio
  const ngoWarn = ngo.aiOverlap > ngoMin && ngoRateExceedsHuman
  // sentenceEntropy: 归一化熵 < 0.7（P0 裁决 A 锚定，与生产 TS 池一致）
  const seCountMin = t.sentenceEntropy?.countMin ?? DEFAULT_THRESHOLDS.sentenceEntropy.countMin
  const seDir = t.sentenceEntropy?.direction ?? DEFAULT_THRESHOLDS.sentenceEntropy.direction // "low"=熵低触发 | "high"=熵高触发
  const seBound = t.sentenceEntropy?.bound ?? DEFAULT_THRESHOLDS.sentenceEntropy.bound
  const seWarn = se.count >= seCountMin && (seDir === "low" ? se.normalized < seBound : se.normalized > seBound)
  // punctuationFingerprint: > min 且 > humanCosine * humanRatio
  const pfMin = t.punctuationFingerprint?.min ?? DEFAULT_THRESHOLDS.punctuationFingerprint.min
  const pfRatio = t.punctuationFingerprint?.humanRatio ?? DEFAULT_THRESHOLDS.punctuationFingerprint.humanRatio
  const pfWarn = pf.totalPunct > 0 && pf.aiCosine > pfMin && pf.aiCosine > pf.humanCosine * pfRatio
  // paragraphLengthDist: CV < shortThreshold / longThreshold
  const plShort = t.paragraphLengthDist?.shortThreshold ?? DEFAULT_THRESHOLDS.paragraphLengthDist.shortThreshold
  const plLong = t.paragraphLengthDist?.longThreshold ?? DEFAULT_THRESHOLDS.paragraphLengthDist.longThreshold
  const plThreshold = pl.count < 5 ? plShort : plLong
  const plWarn = pl.count >= 3 && pl.cv < plThreshold
  // selfRepetition: rep2 > min（经真实语料网格标定）
  const srMin = t.selfRepetition?.min ?? DEFAULT_THRESHOLDS.selfRepetition.min
  const srWarn = sr.rep2 > srMin

  const warnCount = [ngoWarn, seWarn, pfWarn, plWarn, srWarn].filter(Boolean).length

  return {
    nGramOverlap: ngo, sentenceEntropy: se, punctuationFingerprint: pf, paragraphLengthDist: pl, selfRepetition: sr,
    warns: { nGramOverlap: ngoWarn, sentenceEntropy: seWarn, punctuationFingerprint: pfWarn, paragraphLengthDist: plWarn, selfRepetition: srWarn },
    warnCount,
  }
}
