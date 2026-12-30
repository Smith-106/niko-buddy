// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * genre-profile.ts — 单一 GenreProfile 注册表真源 (#206.3 / #206.4 / #206.5)
 *
 * 收敛原分散于 4 处的体裁口径：
 *   1. planning/genre-codes.ts（9 个大纲英文粗码）
 *   2. de-ai/de-ai-rules.ts（14 个中文网文流派基线）
 *   3. review/audit-taxonomy.ts（5 个审计拼音键 + 激活/修复/升级阈值）
 *   4. skills/craft-preset-applier.ts（12 套流派工艺预设题材匹配）
 *
 * 同时承载：
 *   - structureCues：拆书结构分析体裁词包（商业男频黄金默认 / 推理 / 言情 / 严肃文学）
 *   - deAiExemptions：严肃文学/古风指定修辞词 TIER1→TIER2 降档与每千字密度上限（P1 门永不可关闭）
 *
 * 纯数据 + 纯函数模块：零 IO、零 LLM、零运行时循环依赖。
 */

import type { PayoffType, StoryHookType } from "./book-analysis/types"
import type { AuditDimensionId, GateKey, RepairScope } from "./review/audit-taxonomy"

// ============================================================================
// 共享枚举与类型契约
// ============================================================================

/** 大纲与设置页共用的 9 个英文稳定题材码（与 i18n `novel.outlineGenerator.genres.*` 同源）。 */
export const OUTLINE_GENRE_CODES = [
  "mystery",
  "xianxia",
  "romance",
  "military",
  "scifi",
  "fantasy",
  "historical",
  "urban",
  "general",
] as const

export type OutlineGenreCode = (typeof OUTLINE_GENRE_CODES)[number]

/** De-AI 语义层 14 个中文网文流派名（顺序固定，向后兼容）。 */
export const WEB_NOVEL_GENRES = [
  "玄幻", "仙侠", "都市", "历史", "科幻", "悬疑", "言情", "武侠",
  "女频现言", "无限流", "种田", "职场商战", "异能末世", "轻小说二次元",
] as const

export type WebNovelGenre = (typeof WEB_NOVEL_GENRES)[number]

/** De-AI 流派基线倾向（仅影响低严重度规则，不改变 critical/high 硬规则）。 */
export interface GenreBaseline {
  readonly genre: WebNovelGenre
  /** 节奏倾向: 快节奏 (爽文) / 慢节奏 (言情/悬疑铺陈) */
  readonly pacing: "fast" | "slow"
  /** 对白口语化强度: 强 (都市/武侠) / 中 (玄幻/仙侠) / 弱 (历史) */
  readonly dialogue: "strong" | "medium" | "weak"
  /** 心理描写保留: 言情/历史保留更多内心戏 */
  readonly introspection: "keep" | "trim"
}

export type GenreStructureCuePackId = "commercial_male" | "mystery" | "romance" | "literary"

/** 拆书结构与微节奏体裁词包（零 LLM 纯正则）。 */
export interface GenreStructureCues {
  readonly packId: GenreStructureCuePackId
  readonly conflictCueRe: RegExp
  readonly goldfingerCueRe: RegExp
  readonly payoffPatterns: ReadonlyArray<{ readonly type: PayoffType; readonly re: RegExp }>
  readonly hookPatterns: ReadonlyArray<{ readonly type: StoryHookType; readonly re: RegExp }>
}

/**
 * 体裁级 De-AI 修辞词降档契约（#206.5）：
 * - 仅允许将指定修辞词从 TIER1 强禁用降档为 TIER2 可疑，绝不静默删除或关闭 P1 门；
 * - 降档词合计超过 `maxDensityPerK`（每千字密度上限）时按 TIER1 超限边际权重加罚。
 */
export interface GenreDeAiExemptions {
  readonly downgradeTier1ToTier2: readonly string[]
  readonly maxDensityPerK: number
}

/** 审计注册表体裁配置（与 audit-taxonomy.ts 一致）。 */
export interface GenreAuditConfig {
  readonly auditKey: string
  readonly activation: readonly AuditDimensionId[]
  readonly repairScope?: Readonly<Partial<Record<GateKey, RepairScope>>>
  readonly upgradeThresholds?: Readonly<Partial<Record<AuditDimensionId, number>>>
}

export type GenreProfileId =
  | "xuanhuan"
  | "xianxia"
  | "urban"
  | "historical"
  | "scifi"
  | "mystery"
  | "romance"
  | "wuxia"
  | "modern_romance"
  | "infinite_flow"
  | "farming"
  | "workplace"
  | "apocalypse"
  | "light_novel"
  | "literary"
  | "horror"
  | "short_story"
  | "sports"
  | "fantasy"
  | "military"
  | "general"

export interface GenreProfile {
  readonly id: GenreProfileId
  readonly label: string
  readonly aliases: readonly string[]
  readonly outlineCode?: OutlineGenreCode
  readonly deAiGenre?: WebNovelGenre
  readonly deAiBaseline?: GenreBaseline
  readonly audit?: GenreAuditConfig
  readonly structureCues: GenreStructureCues
  readonly deAiExemptions?: GenreDeAiExemptions
  readonly craftPresetIds: readonly string[]
}

// ============================================================================
// #206.4 拆书结构词包（4 套体裁词包；商业男频与原 story-structure-engine.ts 逐字节一致）
// ============================================================================

/** 商业男频默认词包：与原 story-structure-engine.ts 正则逐字节一致（黄金默认）。 */
export const COMMERCIAL_MALE_STRUCTURE_CUES: GenreStructureCues = {
  packId: "commercial_male",
  conflictCueRe: /(?:退婚|追杀|危机|逼迫|嘲讽|羞辱|围攻|背叛|陷害|欠债|断粮|杀意|冷笑|滚出|休书|死罪|扣押|搜查|告发|打压|夺权|血案|尸|毒)/,
  goldfingerCueRe: /(?:系统|面板|属性|金手指|外挂|签到|模拟器|空间|戒|玉佩|古镜|残魂|重生|穿越|词条|功德|灵泉|推演|觉醒|秘境|异能)/,
  payoffPatterns: [
    { type: "face_slap", re: /(?:打脸|跪下|脸色惨白|哑口无言|后悔|震惊|不可能|目瞪口呆|倒吸一口凉气|哗然|颜面扫地)/ },
    { type: "upgrade", re: /(?:突破|晋升|筑基|炼气|进阶|升级|觉醒|圆满|大成|境界提升|解锁)/ },
    { type: "harvest", re: /(?:收获|暴涨|入账|宝物|灵石|秘籍|丹药|机缘|发财|翻倍|到手)/ },
    { type: "reversal", re: /(?:反转|反杀|局势逆转|绝境翻盘|反客为主|竟是|原来如此|早有准备)/ },
    { type: "mystery_reveal", re: /(?:真相|幕后|密谋|线索|破案|揭穿|暴露|身份曝光)/ },
    { type: "comedy", re: /(?:哄堂大笑|忍俊不禁|吐槽|哭笑不得|尬住|憋笑|社死)/ },
    { type: "angst", re: /(?:绝望|痛哭|死别|重伤垂死|家破人亡|悲恸|寒心)/ },
  ],
  hookPatterns: [
    { type: "crisis_imminent", re: /(?:杀机|围住|破门|脚步声逼近|刀光|血迹|危机|大事不好|不好了|出事了|追兵|警报)/ },
    { type: "info_gap_reveal", re: /(?:竟然是|原来|真相|密信|名单|赫然写着|抬头一看|认出了|身份)/ },
    { type: "faction_pressure", re: /(?:宗主|长老|世家|皇室|大人物|来人了|圣旨|通缉|强敌|大佬|掌门)/ },
    { type: "profit_reversal", re: /(?:赌约|翻倍|拍板|成交|灵石|大奖|全归|悬赏|登顶|第一)/ },
    { type: "emotional_break", re: /(?:眼眶一红|决裂|背叛|告别|誓言|永不|泪水|死死盯住)/ },
    { type: "mystery_seed", re: /(?:是谁|究竟|为何|秘密|影子|暗处|诡异|奇怪|消失|怎么会|[？?])/ },
  ],
}

/** 悬疑 / 推理 / 刑侦词包。 */
export const MYSTERY_STRUCTURE_CUES: GenreStructureCues = {
  packId: "mystery",
  conflictCueRe: /(?:命案|尸检|失踪|不在场证明|密室|嫌疑人|伪证|胁迫|灭口|凶手|血案|尸|毒|陷阱|审讯|指控|搜查|告发|背叛|危机|潜入|追踪)/,
  goldfingerCueRe: /(?:推理|物证|线索|暗格|指纹|法医|笔迹|监控|密信|卷宗|证词|勘查|密码|档案|日记|遗书|录音)/,
  payoffPatterns: [
    { type: "mystery_reveal", re: /(?:真相大白|凶手就是|破案|揭穿|不在场证明被推翻|还原作案|证据确凿|供认不讳|真相|幕后|密谋|线索|暴露|身份曝光)/ },
    { type: "reversal", re: /(?:反转|局势逆转|假证|误导|反客为主|竟是|原来如此|早有准备|真正动机|叙诡)/ },
    { type: "harvest", re: /(?:关键物证|新线索|突破口|锁定嫌疑|找到证据|查清|获知)/ },
    { type: "face_slap", re: /(?:哑口无言|脸色惨白|无从抵赖|当场拆穿|震惊|不可能)/ },
    { type: "upgrade", re: /(?:思路贯通|拼图补全|真相逼近|豁然开朗)/ },
    { type: "comedy", re: /(?:忍俊不禁|吐槽|哭笑不得|打趣)/ },
    { type: "angst", re: /(?:绝望|痛哭|死别|悔恨|悲恸|寒心|愧疚)/ },
  ],
  hookPatterns: [
    { type: "info_gap_reveal", re: /(?:尸检报告|竟然是|原来|真相|密信|名单|赫然写着|认出了|身份|监控拍到|化验结果)/ },
    { type: "crisis_imminent", re: /(?:灭口|杀机|脚步声逼近|血迹|失联|陷阱|破门|危机|警报|埋伏)/ },
    { type: "faction_pressure", re: /(?:局长|高层|幕后黑手|施压|撤案|封口|通缉|强敌)/ },
    { type: "emotional_break", re: /(?:决裂|背叛|信任崩塌|泪水|死死盯住|沉默)/ },
    { type: "profit_reversal", re: /(?:翻案|悬赏|证人倒戈|反诉|胜诉)/ },
    { type: "mystery_seed", re: /(?:凶手是谁|不在场证明|密室如何|究竟|为何|秘密|诡异|奇怪|消失|怎么会|新疑点|[？?])/ },
  ],
}

/** 言情 / 世情 / 女频情感词包。 */
export const ROMANCE_STRUCTURE_CUES: GenreStructureCues = {
  packId: "romance",
  conflictCueRe: /(?:退婚|误会|冷落|逼婚|联姻|羞辱|争执|试探|吃醋|情敌|刁难|陷害|背叛|家族阻挠|和离|退亲|冷战|隐瞒|疏离|流言)/,
  goldfingerCueRe: /(?:重生|穿越|嫡女|嫁妆|掌家|商号|医术|才华|婚约|信物|玉佩|密诏|空间|灵泉|人脉|底牌)/,
  payoffPatterns: [
    { type: "reversal", re: /(?:反转|逆转|戳穿|反击|体面碾压|反客为主|竟是|原来如此|早有准备|追妻)/ },
    { type: "face_slap", re: /(?:打脸|哑口无言|脸色惨白|后悔|颜面扫地|众目睽睽|难堪|羞愧|震惊)/ },
    { type: "harvest", re: /(?:心意相通|定情|相拥|告白|撑腰|护短|掌权|入账|翻倍|到手|信任)/ },
    { type: "angst", re: /(?:心碎|委屈|眼眶发红|痛哭|死别|决绝|寒心|哽咽|绝望|酸涩)/ },
    { type: "mystery_reveal", re: /(?:真相|揭穿|身世|隐情|当年的事|秘密曝光|误会解开)/ },
    { type: "comedy", re: /(?:忍俊不禁|轻笑|打趣|哭笑不得|脸红|嘴硬)/ },
    { type: "upgrade", re: /(?:独当一面|脱胎换骨|彻底清醒|成长|蜕变)/ },
  ],
  hookPatterns: [
    { type: "emotional_break", re: /(?:眼眶一红|决裂|背叛|告别|誓言|泪水|转身离开|和离|分手|放手|心凉|死死盯住)/ },
    { type: "info_gap_reveal", re: /(?:竟然是|原来|真相|密信|信物|旧事|身世|听见了|撞见|认出了)/ },
    { type: "faction_pressure", re: /(?:长辈|家主|世家|皇室|圣旨|太后|主母|逼婚|族老|施压)/ },
    { type: "crisis_imminent", re: /(?:出事了|险境|陷害|毒计|捉奸|危机|搜查|逼近)/ },
    { type: "profit_reversal", re: /(?:赌约|契约|掌家权|翻盘|成交|聘礼)/ },
    { type: "mystery_seed", re: /(?:是谁|究竟|为何|秘密|隐瞒|奇怪|怎么会|[？?])/ },
  ],
}

/** 严肃文学 / 现实主义 / 历史正剧词包。 */
export const LITERARY_STRUCTURE_CUES: GenreStructureCues = {
  packId: "literary",
  conflictCueRe: /(?:分裂|沉默|对峙|变故|离别|流亡|饥荒|战乱|动荡|压迫|羞辱|背叛|失序|坍塌|争执|愧疚|困境|逼迫|危机|清算|告发|流言)/,
  goldfingerCueRe: /(?:旧物|家书|账本|遗嘱|地契|族谱|印信|手稿|旧照|记忆|信念|执念|手艺|世袭)/,
  payoffPatterns: [
    { type: "angst", re: /(?:苍凉|悲恸|绝望|无声落泪|死别|失落|幻灭|怅然|寒心|沉痛)/ },
    { type: "reversal", re: /(?:命运弄人|时移世易|世事无常|峰回路转|反讽|反转|原来如此|竟是)/ },
    { type: "mystery_reveal", re: /(?:往事重提|真相|旧案|尘封|秘密|揭开|隐情|身世)/ },
    { type: "harvest", re: /(?:和解|释怀|顿悟|安顿|落脚|微光|守住|重逢)/ },
    { type: "upgrade", re: /(?:觉醒|蜕变|看清|长成|脱胎换骨)/ },
    { type: "face_slap", re: /(?:无言以对|羞愧|尴尬|哑口无言|颜面尽失)/ },
    { type: "comedy", re: /(?:苦笑|自嘲|荒诞|忍俊不禁|啼笑皆非)/ },
  ],
  hookPatterns: [
    { type: "emotional_break", re: /(?:转身|背影|告别|沉默|眼眶一红|决裂|散场|永别|泪水|余韵)/ },
    { type: "info_gap_reveal", re: /(?:旧信|遗物|真相|竟然是|原来|认出了|名单|赫然写着|身世)/ },
    { type: "mystery_seed", re: /(?:究竟|为何|秘密|影子|远去|去向|未竟|怎么会|[？?])/ },
    { type: "faction_pressure", re: /(?:时代|官府|朝廷|大人物|公文|征召|风声|通缉|世道)/ },
    { type: "crisis_imminent", re: /(?:枪声|火光|变故|危机|逼近|血迹|崩塌|出事了)/ },
    { type: "profit_reversal", re: /(?:契约|赌约|成交|易主|分家)/ },
  ],
}

export const STRUCTURE_CUE_PACKS: Readonly<Record<GenreStructureCuePackId, GenreStructureCues>> = {
  commercial_male: COMMERCIAL_MALE_STRUCTURE_CUES,
  mystery: MYSTERY_STRUCTURE_CUES,
  romance: ROMANCE_STRUCTURE_CUES,
  literary: LITERARY_STRUCTURE_CUES,
}

// ============================================================================
// #206.5 严肃文学 / 古风 De-AI 修辞降档配置（P1 门永不可关闭）
// ============================================================================

const LITERARY_DE_AI_EXEMPTIONS: GenreDeAiExemptions = {
  downgradeTier1ToTier2: ["似乎", "仿佛", "如同", "宛如", "犹如"],
  maxDensityPerK: 3.0,
}

const ANCIENT_STYLE_DE_AI_EXEMPTIONS: GenreDeAiExemptions = {
  downgradeTier1ToTier2: ["仿佛", "如同", "宛如", "犹如"],
  maxDensityPerK: 3.0,
}

// ============================================================================
// 审计激活 Quality 子集常量（供多体裁复用）
// ============================================================================

const AUDIT_QUALITY_MYSTERY: readonly AuditDimensionId[] = [
  "thrill_density", "reading_power", "pacing_tension", "dialogue_quality",
  "description_vividness", "structural_balance", "consistency_of_voice", "scene_craft", "tension_curve",
]

const AUDIT_QUALITY_SHORT: readonly AuditDimensionId[] = [
  "thrill_density", "reading_power", "pacing_tension", "dialogue_quality",
  "emotional_impact", "narrative_innovation", "consistency_of_voice", "scene_craft",
]

const AUDIT_QUALITY_SPORTS: readonly AuditDimensionId[] = [
  "thrill_density", "reading_power", "pacing_tension", "description_vividness",
  "structural_balance", "scene_craft", "tension_curve",
]

// ============================================================================
// 单一 GenreProfile 注册表真源（21 条目：覆盖 9 粗码 + 14 De-AI 流派 + 5 审计键 + 严肃文学）
// ============================================================================

export const GENRE_PROFILES: readonly GenreProfile[] = [
  {
    id: "xuanhuan",
    label: "玄幻",
    aliases: [
      "xuanhuan", "玄幻", "男频玄幻", "男频玄幻修仙", "东方玄幻", "商业男频",
      "commercial_male", "commercial-male", "system", "系统流", "爽文",
      "起点/番茄商业连载", "都市高武", "死亡回归/轮回", "低魔硬核生存", "凡躯逆袭史诗", "极境救赎",
    ],
    deAiGenre: "玄幻",
    deAiBaseline: { genre: "玄幻", pacing: "fast", dialogue: "medium", introspection: "trim" },
    structureCues: COMMERCIAL_MALE_STRUCTURE_CUES,
    craftPresetIds: ["commercial-thrill", "rezero-despair-break"],
  },
  {
    id: "xianxia",
    label: "仙侠",
    aliases: [
      "xianxia", "仙侠", "修仙", "现代讽刺修仙", "赛博仙侠", "系统反套路", "底层社畜逆袭",
      "凡人流修仙", "苟道长生", "散修求生", "宗门经营换地图", "仙侠剑气群像", "暗黑修仙",
      "xianxiaqingyuan", "仙侠奇缘",
    ],
    outlineCode: "xianxia",
    deAiGenre: "仙侠",
    deAiBaseline: { genre: "仙侠", pacing: "fast", dialogue: "medium", introspection: "trim" },
    structureCues: COMMERCIAL_MALE_STRUCTURE_CUES,
    craftPresetIds: ["satirical-xiuxian", "mortal-cultivation", "fenghuo-jianghu-epic"],
  },
  {
    id: "urban",
    label: "都市",
    aliases: ["urban", "dushi", "都市", "都市生活", "都市异能", "都市日常"],
    outlineCode: "urban",
    deAiGenre: "都市",
    deAiBaseline: { genre: "都市", pacing: "fast", dialogue: "strong", introspection: "trim" },
    structureCues: COMMERCIAL_MALE_STRUCTURE_CUES,
    craftPresetIds: ["commercial-thrill"],
  },
  {
    id: "historical",
    label: "历史",
    aliases: [
      "historical", "lishi", "历史", "历史正剧", "古风", "gufeng", "架空权谋历史",
      "庙堂朝争", "大男主成长史诗", "思想交锋群像", "历史边塞风云", "宗师落幕史诗",
    ],
    outlineCode: "historical",
    deAiGenre: "历史",
    deAiBaseline: { genre: "历史", pacing: "slow", dialogue: "weak", introspection: "keep" },
    structureCues: LITERARY_STRUCTURE_CUES,
    deAiExemptions: ANCIENT_STYLE_DE_AI_EXEMPTIONS,
    craftPresetIds: ["maoni-court-epigram", "literary-wuxia-history"],
  },
  {
    id: "scifi",
    label: "科幻",
    aliases: ["scifi", "sci-fi", "kehuan", "科幻", "硬科幻", "星际", "赛博朋克"],
    outlineCode: "scifi",
    deAiGenre: "科幻",
    deAiBaseline: { genre: "科幻", pacing: "fast", dialogue: "medium", introspection: "trim" },
    structureCues: COMMERCIAL_MALE_STRUCTURE_CUES,
    craftPresetIds: ["cuttlefish-mystery"],
  },
  {
    id: "mystery",
    label: "悬疑推理",
    aliases: [
      "mystery", "tuili", "suspense", "detective", "thriller",
      "推理", "悬疑", "悬疑推理", "侦探", "刑侦",
      "硬核体系悬疑", "幕后黑手", "高智商博弈", "都市悬疑动作", "黑暗悬疑",
    ],
    outlineCode: "mystery",
    deAiGenre: "悬疑",
    deAiBaseline: { genre: "悬疑", pacing: "slow", dialogue: "medium", introspection: "keep" },
    audit: {
      auditKey: "tuili",
      activation: AUDIT_QUALITY_MYSTERY,
      repairScope: { consistency: "resettle_only" },
      upgradeThresholds: { timeline_consistency: 1, causal_chain: 1 },
    },
    structureCues: MYSTERY_STRUCTURE_CUES,
    craftPresetIds: ["cuttlefish-mystery", "deathgame-puzzle"],
  },
  {
    id: "romance",
    label: "言情",
    aliases: [
      "romance", "yanqing", "gudaiyanqing", "langmanqingchun", "xuanhuanyanqing", "qihuanyanqing",
      "言情", "古代言情", "古言", "女频古言宅斗", "重生复仇", "豪门世情",
      "双强情感拉扯", "知乎短篇爆款", "浪漫青春",
    ],
    outlineCode: "romance",
    deAiGenre: "言情",
    deAiBaseline: { genre: "言情", pacing: "slow", dialogue: "strong", introspection: "keep" },
    structureCues: ROMANCE_STRUCTURE_CUES,
    craftPresetIds: ["female-emotion-arc"],
  },
  {
    id: "wuxia",
    label: "武侠",
    aliases: ["wuxia", "wuxiaqingyuan", "武侠", "传统武侠", "新派武侠江湖", "武侠情缘"],
    deAiGenre: "武侠",
    deAiBaseline: { genre: "武侠", pacing: "fast", dialogue: "strong", introspection: "trim" },
    structureCues: COMMERCIAL_MALE_STRUCTURE_CUES,
    craftPresetIds: ["fenghuo-jianghu-epic", "literary-wuxia-history"],
  },
  {
    id: "modern_romance",
    label: "女频现言",
    aliases: ["modern_romance", "xiandaiyanqing", "女频现言", "现代言情", "现言"],
    deAiGenre: "女频现言",
    deAiBaseline: { genre: "女频现言", pacing: "slow", dialogue: "strong", introspection: "keep" },
    structureCues: ROMANCE_STRUCTURE_CUES,
    craftPresetIds: ["female-emotion-arc"],
  },
  {
    id: "infinite_flow",
    label: "无限流",
    aliases: ["infinite_flow", "zhutian", "wuxianliu", "无限流", "诸天无限", "死亡游戏", "无限流副本", "时间循环"],
    deAiGenre: "无限流",
    deAiBaseline: { genre: "无限流", pacing: "fast", dialogue: "medium", introspection: "trim" },
    structureCues: COMMERCIAL_MALE_STRUCTURE_CUES,
    craftPresetIds: ["deathgame-puzzle"],
  },
  {
    id: "farming",
    label: "种田",
    aliases: ["farming", "zhongtian", "种田", "经商种田", "日常种田"],
    deAiGenre: "种田",
    deAiBaseline: { genre: "种田", pacing: "slow", dialogue: "weak", introspection: "keep" },
    structureCues: ROMANCE_STRUCTURE_CUES,
    craftPresetIds: [],
  },
  {
    id: "workplace",
    label: "职场商战",
    aliases: ["workplace", "shangzhan", "职场商战", "商战", "职场", "职场轻喜"],
    deAiGenre: "职场商战",
    deAiBaseline: { genre: "职场商战", pacing: "fast", dialogue: "medium", introspection: "trim" },
    structureCues: COMMERCIAL_MALE_STRUCTURE_CUES,
    craftPresetIds: ["subversive-comedy"],
  },
  {
    id: "apocalypse",
    label: "异能末世",
    aliases: ["apocalypse", "moshi", "kehuanmoshihou", "异能末世", "末世", "科幻末世"],
    deAiGenre: "异能末世",
    deAiBaseline: { genre: "异能末世", pacing: "fast", dialogue: "medium", introspection: "trim" },
    structureCues: COMMERCIAL_MALE_STRUCTURE_CUES,
    craftPresetIds: ["rezero-despair-break"],
  },
  {
    id: "light_novel",
    label: "轻小说二次元",
    aliases: [
      "light_novel", "erciyuan", "qingxiaoshuo", "erciyuan_nv", "qingxiaoshuo_nv",
      "gaoxiao", "gaoxiao_nv", "轻小说二次元", "轻小说", "二次元", "搞笑",
      "异世界轻喜剧", "反套路冒险", "沙雕日常群像",
    ],
    deAiGenre: "轻小说二次元",
    deAiBaseline: { genre: "轻小说二次元", pacing: "fast", dialogue: "strong", introspection: "keep" },
    structureCues: COMMERCIAL_MALE_STRUCTURE_CUES,
    craftPresetIds: ["subversive-comedy"],
  },
  {
    id: "literary",
    label: "严肃文学",
    aliases: [
      "literary", "yansu", "xianshi", "xianshishenghuo",
      "严肃文学", "纯文学", "现实文学", "现实", "现实生活", "社会派现实主义", "深度文戏群像",
    ],
    structureCues: LITERARY_STRUCTURE_CUES,
    deAiExemptions: LITERARY_DE_AI_EXEMPTIONS,
    craftPresetIds: ["literary-wuxia-history"],
  },
  {
    id: "horror",
    label: "灵异恐怖",
    aliases: [
      "lingyi", "horror", "supernatural", "灵异", "悬疑灵异", "恐怖", "惊悚",
      "中式民俗恐怖", "规则怪谈", "双世界精神异化",
    ],
    audit: {
      auditKey: "lingyi",
      activation: AUDIT_QUALITY_MYSTERY,
      repairScope: { consistency: "resettle_only" },
    },
    structureCues: MYSTERY_STRUCTURE_CUES,
    craftPresetIds: ["fox-folk-horror"],
  },
  {
    id: "short_story",
    label: "短篇",
    aliases: ["duanpian", "duanpian_nv", "short", "short_story", "短篇", "短篇小说", "短篇精品"],
    audit: {
      auditKey: "duanpian",
      activation: AUDIT_QUALITY_SHORT,
    },
    structureCues: LITERARY_STRUCTURE_CUES,
    craftPresetIds: ["female-emotion-arc"],
  },
  {
    id: "sports",
    label: "体育竞技",
    aliases: ["tiyu", "tiyujingji", "sports", "体育", "体育竞技"],
    audit: {
      auditKey: "tiyu",
      activation: AUDIT_QUALITY_SPORTS,
    },
    structureCues: COMMERCIAL_MALE_STRUCTURE_CUES,
    craftPresetIds: [],
  },
  {
    id: "fantasy",
    label: "奇幻",
    aliases: ["fantasy", "qihuan", "奇幻", "西方奇幻", "克苏鲁", "蒸汽维多利亚"],
    outlineCode: "fantasy",
    structureCues: COMMERCIAL_MALE_STRUCTURE_CUES,
    craftPresetIds: ["cuttlefish-mystery"],
  },
  {
    id: "military",
    label: "军事",
    aliases: ["military", "junshi", "军事", "军旅", "战争"],
    outlineCode: "military",
    structureCues: COMMERCIAL_MALE_STRUCTURE_CUES,
    craftPresetIds: [],
  },
  {
    id: "general",
    label: "通用",
    aliases: ["qita", "general", "other", "其他", "通用"],
    outlineCode: "general",
    audit: {
      auditKey: "qita",
      activation: AUDIT_QUALITY_SHORT,
    },
    structureCues: COMMERCIAL_MALE_STRUCTURE_CUES,
    craftPresetIds: [],
  },
] as const

// ============================================================================
// 索引构建与统一解析入口
// ============================================================================

export const GENRE_PROFILE_BY_ID: ReadonlyMap<GenreProfileId, GenreProfile> = new Map(
  GENRE_PROFILES.map((profile) => [profile.id, profile]),
)

const GENRE_ALIAS_INDEX: ReadonlyMap<string, GenreProfile> = (() => {
  const index = new Map<string, GenreProfile>()
  const register = (key: string | undefined, profile: GenreProfile) => {
    if (!key) return
    const normalized = key.trim().toLowerCase()
    if (!normalized || index.has(normalized)) return
    index.set(normalized, profile)
  }
  for (const profile of GENRE_PROFILES) {
    register(profile.id, profile)
    register(profile.label, profile)
    register(profile.outlineCode, profile)
    register(profile.deAiGenre, profile)
    register(profile.audit?.auditKey, profile)
    for (const alias of profile.aliases) {
      register(alias, profile)
    }
  }
  return index
})()

/**
 * 统一体裁解析：支持英文码、中文流派名、拼音键、工艺预设题材标签及已解析的 GenreProfile 对象。
 * 空白 / undefined / 未注册题材返回 undefined（调用方保持缺省默认语义）。
 */
export function resolveGenreProfile(
  input: string | GenreProfile | undefined,
): GenreProfile | undefined {
  if (!input) return undefined
  if (typeof input !== "string") {
    return GENRE_PROFILE_BY_ID.get(input.id) ?? input
  }
  const normalized = input.trim().toLowerCase()
  if (!normalized) return undefined
  return GENRE_ALIAS_INDEX.get(normalized)
}

/** 按可选 genre/Profile 获取拆书结构词包；缺省或未命中回落商业男频黄金默认。 */
export function getStructureCuesForGenre(
  genre?: string | GenreProfile,
): GenreStructureCues {
  if (!genre) return COMMERCIAL_MALE_STRUCTURE_CUES
  return resolveGenreProfile(genre)?.structureCues ?? COMMERCIAL_MALE_STRUCTURE_CUES
}

/** 按可选 genre/Profile 获取 De-AI 修辞词降档配置；商业男频与未注册题材返回 undefined。 */
export function getDeAiExemptionsForGenre(
  genre?: string | GenreProfile,
): GenreDeAiExemptions | undefined {
  if (!genre) return undefined
  return resolveGenreProfile(genre)?.deAiExemptions
}

// ============================================================================
// 四域派生 helpers（供 genre-codes / de-ai-rules / audit-taxonomy 消费）
// ============================================================================

/** 派生大纲 9 粗码 → De-AI 中文流派名映射表（无语义精确对应保持 undefined）。 */
export function deriveOutlineGenreCodeToWebNovel(): Readonly<Record<string, WebNovelGenre | undefined>> {
  const mapping: Record<string, WebNovelGenre | undefined> = {}
  for (const code of OUTLINE_GENRE_CODES) {
    const profile = GENRE_PROFILES.find((p) => p.outlineCode === code)
    mapping[code] = profile?.deAiGenre
  }
  return mapping
}

/** 按 WEB_NOVEL_GENRES 固定顺序派生 14 流派 De-AI 基线表。 */
export function deriveDeAiGenreBaselines(): readonly GenreBaseline[] {
  const byGenre = new Map<WebNovelGenre, GenreBaseline>()
  for (const profile of GENRE_PROFILES) {
    if (profile.deAiBaseline) {
      byGenre.set(profile.deAiBaseline.genre, profile.deAiBaseline)
    }
  }
  return WEB_NOVEL_GENRES.map((genre) => {
    const baseline = byGenre.get(genre)
    if (!baseline) {
      throw new Error(`Missing De-AI baseline in GENRE_PROFILES for genre: ${genre}`)
    }
    return baseline
  })
}

/** 派生 audit-taxonomy 题材条件化激活表（Quality 维度子集）。 */
export function deriveAuditGenreActivation(): Record<string, AuditDimensionId[]> {
  const result: Record<string, AuditDimensionId[]> = {}
  for (const profile of GENRE_PROFILES) {
    if (profile.audit) {
      result[profile.audit.auditKey] = [...profile.audit.activation]
    }
  }
  return result
}

/** 派生 audit-taxonomy 题材级 repair_scope 覆盖表。 */
export function deriveAuditGenreRepairScope(): Record<string, Partial<Record<GateKey, RepairScope>>> {
  const result: Record<string, Partial<Record<GateKey, RepairScope>>> = {}
  for (const profile of GENRE_PROFILES) {
    if (profile.audit?.repairScope) {
      result[profile.audit.auditKey] = { ...profile.audit.repairScope }
    }
  }
  return result
}

/** 派生 audit-taxonomy 题材级升级阈值表（key 格式 `${auditKey}:${dimensionId}`）。 */
export function deriveAuditGenreUpgradeThresholds(): Record<string, number> {
  const result: Record<string, number> = {}
  for (const profile of GENRE_PROFILES) {
    const thresholds = profile.audit?.upgradeThresholds
    if (!profile.audit || !thresholds) continue
    for (const [dimId, threshold] of Object.entries(thresholds)) {
      if (typeof threshold === "number") {
        result[`${profile.audit.auditKey}:${dimId}`] = threshold
      }
    }
  }
  return result
}
