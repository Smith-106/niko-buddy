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

type QualityGenreBucket = "urban" | "scifi" | "mystery" | "fantasy"

const DIALOGUE_SEGMENT_RE = /[“「『"][^”」』"\n]{1,300}[”」』"]/g
const EMOTION_IMPACT_RE = /(?:发抖|颤抖|哽咽|攥紧|咬牙|瞳孔|屏息|嘶哑|窒息|眼眶|发冷|发烫|失声)/g

// 跨题材通用感官/场景/具象世界观基线词表：平衡覆盖都市现实、科幻、悬疑刑侦与玄幻仙侠历史
const BASE_SENSORY_TERMS =
  "铁锈|冷光|微光|暗影|腥气|焦味|潮湿|刺骨|温热|粗糙|冰凉|低鸣|闷响|沙沙|呼啸|涩味|苦味|血腥|烟灰|余温|青石"
  + "|荧光灯|消毒水|咖啡香|空调风|尾气|雨点|霓虹|蜂鸣|键盘声|震动|潮热|刺眼|喧嚣"
  + "|臭氧|电弧|金属味|蓝光|失重|嗡鸣|静电|冷雾|脉冲"
  + "|福尔马林|霉味|惨白|昏暗|滴答|死寂|阴冷|喘息|鞋跟声"

const BASE_SCENE_ANCHOR_TERMS =
  "推开门|屋内|窗外|阶梯|走廊|长街|祠堂|茶馆|案前|炉火|檐下|城门|夜色|晨光|暮色|灯光"
  + "|电梯|会议室|地铁|写字楼|病房|咖啡馆|便利店|路口|诊室|法院|站台|办公室|客厅|楼道|停车场|出租车"
  + "|舱壁|气闸|星港|轨道|实验室|控制室|舰桥|观测站|隔离舱|主控台|空间站"
  + "|审讯室|现场|走廊尽头|地下室|档案室|停尸间|天台|暗巷|警戒线"

const BASE_WORLDBUILDING_CONCRETE_TERMS =
  "令牌|法阵|符箓|宗门|官印|银票|铁剑|青铜|灵石|丹炉|密诏|契约|城墙|暗桩|账册|星图"
  + "|工牌|合同|监控|股权|热搜|警徽|证物|服务器|账单|报表|终端|病历|传票|公章|起诉书|门禁卡"
  + "|跃迁|星舰|算力|协议|神经接口|能源核心|基因|芯片|全息|辐射|义体|防火墙|反应堆|护盾"
  + "|尸检|笔录|不在场证明|案卷|指纹|卷宗|法医|物证|监控录像|线人|匿名信|凶器|血迹"

// 题材专项补充词表：传入 genre 时与通用基线合并生效，不剥离跨题材通用锚点
const GENRE_EXTRA_LEXICONS: Readonly<
  Record<QualityGenreBucket, { readonly sensory: string; readonly scene: string; readonly worldbuilding: string }>
> = {
  urban: {
    sensory: "冰咖啡|油烟|香水味|刹车声|地铁风|屏幕反光|玻璃冷气|白炽灯",
    scene: "候机厅|茶水间|落地窗|工位|大厅|酒店大堂|急诊室|律所|证券大厅",
    worldbuilding: "竞标书|转账记录|通话记录|营收|审计报告|社保|KPI|持股协议|估值|基金|病案号",
  },
  scifi: {
    sensory: "冷白光|高频啸叫|冷却液|液氮|金属寒意|低重力|合成音|能量波纹",
    scene: "停机坪|休眠舱|穿梭机|反应堆室|医疗舱|舰尾|穹顶|发射台|气密门",
    worldbuilding: "曲率|纳米|量子|克隆|引力井|殖民地|轨道炮|星门|仿生人|密钥|意识上传|生态穹顶",
  },
  mystery: {
    sensory: "血锈|潮霉|寒风|警笛|脚步声|喘息声|快门声|纸张摩擦|干涸",
    scene: "储藏室|后门|阁楼|证物室|法医室|看守所|码头仓库|废弃厂房|监控室",
    worldbuilding: "DNA|弹道|通缉令|目击证词|报案记录|痕检|凶案|脚印|搜查令|检验报告|失踪案",
  },
  fantasy: {
    sensory: "灵气|檀香|药香|剑鸣|金铁声|霜气|烛火|松烟|雷鸣",
    scene: "大殿|演武场|药庐|山门|禁地|议事厅|校场|御书房|驿站",
    worldbuilding: "玉简|飞剑|护山大阵|功法|筑基|圣旨|虎符|驿马|丹药|宗谱|诏书|龙脉",
  },
}

const SENSORY_WORD_RE = new RegExp(`(?:${BASE_SENSORY_TERMS})`, "g")
const SCENE_ANCHOR_RE = new RegExp(`(?:${BASE_SCENE_ANCHOR_TERMS})`, "g")
const WORLDBUILDING_CONCRETE_RE = new RegExp(`(?:${BASE_WORLDBUILDING_CONCRETE_TERMS})`, "g")

const GENRE_REGEX_CACHE = new Map<
  QualityGenreBucket,
  { readonly sensory: RegExp; readonly scene: RegExp; readonly worldbuilding: RegExp }
>()

function normalizeQualityGenreBucket(genre?: string): QualityGenreBucket | undefined {
  const normalized = (genre ?? "").trim().toLowerCase()
  if (!normalized) return undefined
  if (/(?:科幻|赛博|星际|机甲|末世|废土|scifi|sci-fi|cyberpunk|space)/.test(normalized)) {
    return "scifi"
  }
  if (/(?:悬疑|推理|刑侦|犯罪|谍战|惊悚|破案|mystery|crime|detective|thriller)/.test(normalized)) {
    return "mystery"
  }
  if (/(?:都市|现代|现实|商战|职场|校园|医疗|律政|言情|urban|modern|contemporary|realistic|romance)/.test(normalized)) {
    return "urban"
  }
  if (/(?:玄幻|仙侠|修真|武侠|奇幻|历史|古言|架空|宫斗|权谋|xianxia|wuxia|fantasy|historical)/.test(normalized)) {
    return "fantasy"
  }
  return undefined
}

function resolveQualityLexiconRegexes(genre?: string): {
  readonly sensory: RegExp
  readonly scene: RegExp
  readonly worldbuilding: RegExp
} {
  const bucket = normalizeQualityGenreBucket(genre)
  if (!bucket) {
    return {
      sensory: SENSORY_WORD_RE,
      scene: SCENE_ANCHOR_RE,
      worldbuilding: WORLDBUILDING_CONCRETE_RE,
    }
  }
  const cached = GENRE_REGEX_CACHE.get(bucket)
  if (cached) return cached
  const extra = GENRE_EXTRA_LEXICONS[bucket]
  const compiled = {
    sensory: new RegExp(`(?:${BASE_SENSORY_TERMS}|${extra.sensory})`, "g"),
    scene: new RegExp(`(?:${BASE_SCENE_ANCHOR_TERMS}|${extra.scene})`, "g"),
    worldbuilding: new RegExp(`(?:${BASE_WORLDBUILDING_CONCRETE_TERMS}|${extra.worldbuilding})`, "g"),
  }
  GENRE_REGEX_CACHE.set(bucket, compiled)
  return compiled
}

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
 * 未传入 features 时所有规则均返回 []，保持空态零副作用；
 * 可选传入 genre 激活对应题材扩展词表（同时保留全题材通用基线锚点）。
 */
export function buildQualityFeatureRules(
  features?: SharedTextFeatures,
  genre?: string,
): RuleDefinition[] {
  const lexicons = resolveQualityLexiconRegexes(genre)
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
        const hits = countMatches(f.normalizedText, lexicons.sensory)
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
        const anchors = countMatches(f.normalizedText, lexicons.scene)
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
        const concrete = countMatches(f.normalizedText, lexicons.worldbuilding)
        return `[特征诊断:世界观沉浸] 具象器物与制度锚点 ${concrete} 处`
      },
      features,
    ),
  ]
}
