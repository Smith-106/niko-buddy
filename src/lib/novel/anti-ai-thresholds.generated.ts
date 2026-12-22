// 由 scripts/anti-ai-calibrate.js 自动生成（T20 标定产物，勿手改）
// 来源: docs/p2/anti-ai-thresholds.json（A-12.3 四元组可回溯）
// corpus: human 1035 + ai 400 | hash e7eae8eea114 | commit 4eb45b67 | 2026-12-22
// 离线组合标定因子 = nGramOverlap + punctuationFingerprint + selfRepetition（3 因子，与生产 ANTI_AI_COMBINED_FACTORS 100% 同源）
// 降级诊断因子: sentenceEntropy / paragraphLengthDist（真实语料无稳定区分度）

export const ANTI_AI_THRESHOLDS = {
  "nGramOverlap": {
    "min": 0.48
  },
  "sentenceEntropy": {
    "direction": "low",
    "bound": 0.7
  },
  "punctuationFingerprint": {
    "min": 0.7
  },
  "paragraphLengthDist": {
    "shortThreshold": 0.2,
    "longThreshold": 0.2
  },
  "selfRepetition": {
    "min": 0.25
  }
}

export const ANTI_AI_BLOCK_THRESHOLDS = {
  "nGramOverlap": {
    "min": 0.6
  },
  "sentenceEntropy": {
    "direction": "low",
    "bound": 0.7
  },
  "punctuationFingerprint": {
    "min": 0.7
  },
  "paragraphLengthDist": {
    "shortThreshold": 0.2,
    "longThreshold": 0.2
  },
  "selfRepetition": {
    "min": 0.28
  }
}

export const ANTI_AI_CALIBRATED_INDEX_THRESHOLDS = {
  "nGramOverlapWarn": {
    "min": 0.28,
    "ratioMin": 1.5
  },
  "nGramOverlapBlock": {
    "min": 0.32,
    "ratioMin": 1.8
  },
  "punctuationFingerprintBlock": {
    "min": 0.7,
    "ratioMin": 1.2
  },
  "selfRepetitionBlock": {
    "min": 0.28,
    "extremeMin": 0.55
  }
}

export const ANTI_AI_COMBINED_FACTORS = ["nGramOverlap", "punctuationFingerprint", "selfRepetition"]

export const ANTI_AI_CALIBRATION_META = {
  corpusHash: "e7eae8eea114",
  gitCommit: "4eb45b67",
  date: "2026-12-22",
  human: 1035,
  ai: 400,
}
