/**
 * quality-feature-diagnostics.ts — 37 维 Quality 零 LLM 特征诊断规则集（纯函数）
 *
 * 消费 T24 SharedTextFeatures（单次扫描共享预计算），产出 P2 Quality 门 info 级
 * 机械诊断（永不阻断，绝不覆盖 P0 Consistency / P1 Anti-AI），与 quality-six-dim-pack
 * 中的六维投影规则共同完成 Quality 12/12 维全代码级接线：
 *   - structural_balance（结构平衡：six-dim.structure-stats，保持既有 ruleId 兼容）
 *   - dialogue_quality（对话质量：引号占比与对话轮次密度）
 *   - description_vividness（描写生动度：五感词密度）
 *   - emotional_impact（情感共鸣：情绪标点与冲突张力词密度）
 *   - narrative_innovation（叙事创新：3-gram 词汇新颖度与句长多样性）
 *   - consistency_of_voice（文风一致性：首尾半章句长均值稳定性）
 *   - scene_craft（场景营造：空间/动作锚点与段落呼吸感）
 *   - tension_curve（张力曲线：段落长度峰谷比与波动幅度）
 *   - worldbuilding_immersion（世界观沉浸：具象器物/环境细节密度）
 *
 * ADR-19 边界：纯算术与正则统计，零 IO / 零 LLM / 零 UI 依赖。
 *
 * @license MIT © Niko Buddy
 */

import type { AuditDimensionId } from "../review/audit-taxonomy"
import type { RawRuleFinding, RuleDefinition } from "../governance/rule-stack"
import type { SharedTextFeatures } from "./shared-text-features"

export type QualityFeatureDimensionId = Extract<
  AuditDimensionId,
  | "structural_balance"
  | "dialogue_quality"
  | "description_vividness"
  | "emotional_impact"
  | "narrative_innovation"
  | "consistency_of_voice"
  | "scene_craft"
  | "tension_curve"
  | "worldbuilding_immersion"
>

const DIALOGUE_SEGMENT_RE = /[“「『"][^”」』"\n]{1,300}[”」』"]/g
const SENSORY_WORD_RE = /(?:铁锈|冷光|微光|暗影|腥气|焦味|潮湿|刺骨|温热|粗糙|冰凉|低鸣|闷响|沙沙|呼啸|涩味|苦味|血腥|烟灰|余温|青石)/g
const EMOTION_IMPACT_RE = /(?:发抖|颤抖|哽咽|攥紧|咬牙|瞳孔|屏息|嘶哑|窒息|眼眶|发冷|发烫|失声)/g
const SCENE_ANCHOR_RE = /(?:推开门|屋内|窗外|阶梯|走廊|长街|祠堂|茶馆|案前|炉火|檐下|城门|夜色|晨光|暮色|灯光)/g
const WORLDBUILDING_CONCRETE_RE = /(?:令牌|法阵|符箓|宗门|官印|银票|铁剑|青铜|灵石|丹炉|密诏|契约|城墙|暗桩|账册|星图)/g

function countMatches(text: string, re: RegExp): number {
  const fresh = new RegExp(re.source, re.flags)
  const hits = text.match(fresh)
  return hits ? hits.length : 0
}

function measureDialogueStats(text: string): { turns: number; ratio: number } {
  const matches = text.match(new RegExp(DIALOGUE_SEGMENT_RE.source, "g")) ?? []
  const dialogueChars = matches.reduce((sum, seg) => sum + seg.length, 0)
  const ratio = text.length > 0 ? dialogueChars / text.length : 0
  return { turns: matches.length, ratio }
}

function measureVoiceDrift(sentenceLengths: readonly number[]): number {
  if (sentenceLengths.length < 4) return 0
  const mid = Math.floor(sentenceLengths.length / 2)
  const firstHalf = sentenceLengths.slice(0, mid)
  const secondHalf = sentenceLengths.slice(mid)
  const avgA = firstHalf.reduce((s, n) => s + n, 0) / firstHalf.length
  const avgB = secondHalf.reduce((s, n) => s + n, 0) / secondHalf.length
  const denom = Math.max(1, (avgA + avgB) / 2)
  return Math.abs(avgA - avgB) / denom
}

function measureTensionPeakValley(paragraphLengths: readonly number[]): { ratio: number; peaks: number } {
  if (paragraphLengths.length < 2) return { ratio: 1, peaks: 0 }
  const minLen = Math.max(1, Math.min(...paragraphLengths))
  const maxLen = Math.max(...paragraphLengths)
  let peaks = 0
  for (let i = 1; i < paragraphLengths.length - 1; i += 1) {
    if (paragraphLengths[i]! > paragraphLengths[i - 1]! && paragraphLengths[i]! > paragraphLengths[i + 1]!) {
      peaks += 1
    }
  }
  return { ratio: maxLen / minLen, peaks }
}

function makeInfoRule(
  id: string,
  dimensionId: QualityFeatureDimensionId,
  buildMessage: (features: SharedTextFeatures) => string,
  features?: SharedTextFeatures,
): RuleDefinition {
  return {
    id,
    gate: "quality",
    dimensionId,
    run: (): readonly RawRuleFinding[] => {
      if (!features) return []
      return [{
        dimensionId,
        severity: "info",
        message: buildMessage(features),
      }]
    },
  }
}

/**
 * 构建 9 条零 LLM Quality 特征诊断规则（全部 P2 info，永不阻断）。
 * 未传入 features 时所有规则均返回 []，保持空态零副作用。
 */
export function buildQualityFeatureRules(features?: SharedTextFeatures): RuleDefinition[] {
  return [
    makeInfoRule(
      "six-dim.structure-stats",
      "structural_balance",
      (f) =>
        `[共享特征预计算] 句 ${f.sentenceLengths.length} 句 (CV ${f.sentenceLengthCV.toFixed(3)}), 段 ${f.paragraphLengths.length} 段 (CV ${f.paragraphLengthCV.toFixed(3)}), 3-gram ${f.trigramUnique}/${f.trigramTotal} 唯一`,
      features,
    ),
    makeInfoRule(
      "quality-feature.dialogue-quality",
      "dialogue_quality",
      (f) => {
        const { turns, ratio } = measureDialogueStats(f.normalizedText)
        return `[特征诊断:对话] 对话轮次 ${turns} 处，对话字符占比 ${(ratio * 100).toFixed(1)}%`
      },
      features,
    ),
    makeInfoRule(
      "quality-feature.description-vividness",
      "description_vividness",
      (f) => {
        const hits = countMatches(f.normalizedText, SENSORY_WORD_RE)
        const perK = f.rawLength > 0 ? (hits / f.rawLength) * 1000 : 0
        return `[特征诊断:感官描写] 五感锚点 ${hits} 处 (${perK.toFixed(1)}/千字)`
      },
      features,
    ),
    makeInfoRule(
      "quality-feature.emotional-impact",
      "emotional_impact",
      (f) => {
        const bodyHits = countMatches(f.normalizedText, EMOTION_IMPACT_RE)
        const exclaim = (f.punctuationCounts["！"] ?? 0) + (f.punctuationCounts["？"] ?? 0)
        return `[特征诊断:情感张力] 生理情绪锚点 ${bodyHits} 处，强情绪标点 ${exclaim} 处`
      },
      features,
    ),
    makeInfoRule(
      "quality-feature.narrative-innovation",
      "narrative_innovation",
      (f) => {
        const novelty = f.trigramTotal > 0 ? f.trigramUnique / f.trigramTotal : 0
        return `[特征诊断:叙事新颖度] 3-gram 词汇新颖率 ${(novelty * 100).toFixed(1)}%，句长 CV ${f.sentenceLengthCV.toFixed(3)}`
      },
      features,
    ),
    makeInfoRule(
      "quality-feature.consistency-of-voice",
      "consistency_of_voice",
      (f) => {
        const drift = measureVoiceDrift(f.sentenceLengths)
        return `[特征诊断:文风稳定度] 前后半章句长漂移 ${(drift * 100).toFixed(1)}%`
      },
      features,
    ),
    makeInfoRule(
      "quality-feature.scene-craft",
      "scene_craft",
      (f) => {
        const anchors = countMatches(f.normalizedText, SCENE_ANCHOR_RE)
        return `[特征诊断:场景营造] 空间与动作锚点 ${anchors} 处，段落数 ${f.paragraphLengths.length}`
      },
      features,
    ),
    makeInfoRule(
      "quality-feature.tension-curve",
      "tension_curve",
      (f) => {
        const { ratio, peaks } = measureTensionPeakValley(f.paragraphLengths)
        return `[特征诊断:张力曲线] 段落长短峰谷比 ${ratio.toFixed(2)}，局部波峰 ${peaks} 处`
      },
      features,
    ),
    makeInfoRule(
      "quality-feature.worldbuilding-immersion",
      "worldbuilding_immersion",
      (f) => {
        const concrete = countMatches(f.normalizedText, WORLDBUILDING_CONCRETE_RE)
        return `[特征诊断:世界观沉浸] 具象器物与制度锚点 ${concrete} 处`
      },
      features,
    ),
  ]
}
