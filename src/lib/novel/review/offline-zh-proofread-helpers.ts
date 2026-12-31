// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * offline-zh-proofread-helpers.ts — 离线中文校对引擎的静态词表与纯辅助规则（由 offline-zh-proofread.ts 内部复用）。
 */

export interface EraForbiddenWordEntry {
  readonly term: string
  readonly suggestion?: string
  readonly reason: string
}

interface DeDiDeRule {
  readonly code: string
  readonly regex: RegExp
  readonly targetChar: "的" | "得" | "地"
  readonly suggestion: "的" | "得" | "地"
  readonly reason: string
}

export const GUFENG_FORBIDDEN_WORDS: readonly EraForbiddenWordEntry[] = [
  { term: "手机", reason: "古风语境违和现代电子设备，建议改为传书、信鸽或玉简" },
  { term: "电脑", reason: "古风语境违和现代电子设备" },
  { term: "微信", reason: "古风语境违和现代通讯软件" },
  { term: "Wi-Fi", reason: "古风语境违和现代网络术语" },
  { term: "空调", reason: "古风语境违和现代电器，可改为冰鉴或炭盆" },
  { term: "电梯", reason: "古风语境违和现代设施" },
  { term: "沙发", reason: "古风语境违和现代家具，可改为软榻或圈椅" },
  { term: "汽车", reason: "古风语境违和现代交通工具，可改为马车" },
  { term: "火车", reason: "古风语境违和现代交通工具" },
  { term: "飞机", reason: "古风语境违和现代交通工具" },
  { term: "咖啡", reason: "古风语境违和现代饮品，可改为茶汤" },
  { term: "巧克力", reason: "古风语境违和现代食物" },
  { term: "分钟", suggestion: "片刻", reason: "古风时间计量违和，建议改为「片刻」或「半炷香」" },
  { term: "秒钟", suggestion: "瞬息", reason: "古风时间计量违和，建议改为「瞬息」或「刹那」" },
  { term: "小时", suggestion: "半个时辰", reason: "古风时间计量违和，建议改为「半个时辰」或「一炷香」" },
  { term: "公里", suggestion: "里", reason: "古风距离计量违和，建议改为「里」" },
  { term: "逻辑", suggestion: "道理", reason: "现代抽象术语，古风语境建议改为「道理」或「条理」" },
  { term: "概率", suggestion: "胜算", reason: "现代数学术语，古风语境建议改为「胜算」或「几成把握」" },
  { term: "百分比", reason: "现代数学表达，古风语境建议改为「几成」" },
  { term: "肾上腺素", reason: "现代生理学术语，古风语境建议改为「气血翻涌」" },
  { term: "多巴胺", reason: "现代神经科学术语" },
  { term: "DNA", reason: "现代生物学术语，古风语境建议改为「血脉」" },
  { term: "基因", suggestion: "血脉", reason: "现代生物学术语，古风语境建议改为「血脉」" },
  { term: "性价比", reason: "现代商业/网络用语，古风语境违和" },
  { term: "情绪价值", reason: "当代网络流行语，古风语境违和" },
  { term: "内卷", reason: "当代网络流行语，古风语境违和" },
  { term: "躺平", reason: "当代网络流行语，古风语境违和" },
  { term: "吐槽", reason: "当代网络流行语，古风语境建议改为「腹诽」或「讥讽」" },
  { term: "打卡", reason: "当代职场/网络用语，古风语境违和" },
  { term: "麦克风", reason: "现代电子设备，古风语境违和" },
  { term: "OK", reason: "现代英文口语，古风语境违和" },
]

export const XIANXIA_FORBIDDEN_WORDS: readonly EraForbiddenWordEntry[] = [
  { term: "手机", reason: "仙侠语境违和现代设备，建议改为「传讯玉简」" },
  { term: "电脑", reason: "仙侠语境违和现代设备" },
  { term: "微信", reason: "仙侠语境违和现代通讯软件" },
  { term: "Wi-Fi", reason: "仙侠语境违和现代网络术语" },
  { term: "空调", reason: "仙侠语境违和现代电器，可改为聚灵阵或寒玉床" },
  { term: "电梯", reason: "仙侠语境违和现代设施" },
  { term: "沙发", reason: "仙侠语境违和现代家具" },
  { term: "汽车", reason: "仙侠语境违和现代交通工具" },
  { term: "飞机", reason: "仙侠语境违和现代交通工具" },
  { term: "咖啡", reason: "仙侠语境违和现代饮品，可改为灵茶" },
  { term: "分钟", suggestion: "片刻", reason: "仙侠时间计量违和，建议改为「片刻」或「一盏茶」" },
  { term: "秒钟", suggestion: "瞬息", reason: "仙侠时间计量违和，建议改为「瞬息」或「弹指间」" },
  { term: "小时", suggestion: "半个时辰", reason: "仙侠时间计量违和，建议改为「半个时辰」" },
  { term: "公里", suggestion: "里", reason: "仙侠距离计量违和，建议改为「里」" },
  { term: "肾上腺素", reason: "现代生理学术语，仙侠语境建议改为「血气翻腾」" },
  { term: "多巴胺", reason: "现代神经科学术语" },
  { term: "DNA", reason: "现代生物学术语，仙侠语境建议改为「血脉本源」" },
  { term: "基因", suggestion: "血脉", reason: "现代生物学术语，仙侠语境建议改为「血脉」" },
  { term: "性价比", reason: "当代商业用语，仙侠语境违和" },
  { term: "情绪价值", reason: "当代网络流行语，仙侠语境违和" },
  { term: "内卷", reason: "当代网络流行语，仙侠语境违和" },
  { term: "躺平", reason: "当代网络流行语，仙侠语境违和" },
  { term: "吐槽", reason: "当代网络流行语，仙侠语境违和" },
  { term: "打卡", reason: "当代职场/网络用语，仙侠语境违和" },
  { term: "OK", reason: "现代英文口语，仙侠语境违和" },
]

export const MINGUO_FORBIDDEN_WORDS: readonly EraForbiddenWordEntry[] = [
  { term: "手机", reason: "民国时期尚未普及移动电话，可改为手摇电话或电报" },
  { term: "微信", reason: "民国语境违和当代社交软件" },
  { term: "电脑", reason: "民国语境违和当代计算机" },
  { term: "互联网", reason: "民国语境违和当代网络" },
  { term: "Wi-Fi", reason: "民国语境违和当代无线网络" },
  { term: "空调", reason: "民国语境违和现代空调，可改为电风扇或暖气片" },
  { term: "高铁", reason: "民国语境违和现代高速铁路，建议改为蒸汽火车" },
  { term: "二维码", reason: "民国语境违和当代扫码技术" },
  { term: "直播", reason: "民国语境违和当代网络直播" },
  { term: "网红", reason: "民国语境违和当代网络流行词" },
  { term: "外卖", reason: "民国语境违和当代用语，可改为堂食或伙计送菜" },
  { term: "快递", reason: "民国语境违和当代用语，可改为快马驿递或邮局挂号" },
  { term: "芯片", reason: "民国语境违和现代半导体技术" },
  { term: "算法", reason: "民国语境违和现代计算机术语" },
  { term: "人工智能", reason: "民国语境违和当代科技术语" },
  { term: "AI", reason: "民国语境违和当代英文缩写" },
  { term: "APP", reason: "民国语境违和当代英文缩写" },
  { term: "DNA", reason: "民国语境违和现代遗传学术语" },
  { term: "内卷", reason: "当代网络流行语，民国语境违和" },
  { term: "躺平", reason: "当代网络流行语，民国语境违和" },
  { term: "情绪价值", reason: "当代网络流行语，民国语境违和" },
  { term: "性价比", reason: "当代商业用语，民国语境违和" },
  { term: "吐槽", reason: "当代网络流行语，民国语境违和" },
  { term: "打卡", reason: "当代网络流行语，民国语境违和" },
]

export const DE_DI_DE_RULES: readonly DeDiDeRule[] = [
  {
    code: "DE_SHOULD_BE_DE_COMPLEMENT",
    regex:
      /([说笑哭跑走跳打看听写干做气急累疼痛吓惊忙慌乱晕抖颤])(的)(很|厉害|不行|要命|要死|发抖|发颤|直哆嗦|飞快|太快|太慢|清楚|明白|起劲|开心|高兴|难看|满头大汗|喘不过气|合不拢嘴)/g,
    targetChar: "的",
    suggestion: "得",
    reason: "动词或形容词后接程度/状态补语，建议使用「得」",
  },
  {
    code: "DE_SHOULD_BE_DE_COMPLEMENT",
    regex:
      /([亮黑红白快慢早晚多少好坏高低远近大小重轻冷热饿渴])(的)(很|厉害|不行|要命|要死)/g,
    targetChar: "的",
    suggestion: "得",
    reason: "形容词后接程度补语，建议使用「得」",
  },
  {
    code: "DI_SHOULD_BE_DE_COMPLEMENT",
    regex:
      /([说笑哭跑走跳打看听写干做气急累疼痛吓惊忙慌乱晕抖颤])(地)(很|厉害|不行|要命|要死|发抖|发颤|直哆嗦|飞快|太快|太慢|清楚|明白|起劲|开心|高兴|难看)/g,
    targetChar: "地",
    suggestion: "得",
    reason: "状态/程度补语前误用「地」，建议使用「得」",
  },
  {
    code: "DI_SHOULD_BE_DE_COMPLEMENT",
    regex:
      /([亮黑红白快慢早晚多少好坏高低远近大小重轻冷热饿渴])(地)(很|厉害|不行|要命|要死)/g,
    targetChar: "地",
    suggestion: "得",
    reason: "状态/程度补语前误用「地」，建议使用「得」",
  },
  {
    code: "DE_SHOULD_BE_DI_ADVERBIAL",
    regex:
      /(慢慢|轻轻|缓缓|静静|默默|悄悄|狠狠|紧紧|深深|牢牢|稳稳|急急|匆匆|呆呆|死死|直直|冷冷|淡淡|微微|暗暗|细细|小心翼翼|不紧不慢|不知不觉|目不转睛|大步流星)(的)(说|笑|看|盯|望|走|跑|点|摇|握|抓|推|拉|拔|挥|斩|刺|拍|敲|问|答|叹|站|坐|退|进|冲|飞|落|转|抬|低|闭|睁|咬|吸|吐|收|放|拿|举|指|扫|瞥|瞪|凝视|点头|摇头|转身|开口|说道|笑道|问道|叹道|喝道|冷哼|后退|前行|靠近|离开|挥手|起身)/g,
    targetChar: "的",
    suggestion: "地",
    reason: "叠词/成语状语修饰动词，建议使用「地」",
  },
  {
    code: "DE_COMPLEMENT_SHOULD_BE_DE_ATTRIBUTIVE",
    regex:
      /(我|你|他|她|它|我们|你们|他们|自己)(得)(声音|眼神|脸色|身影|目光|背影|笑容|名字|记忆|情绪|气息|语气|表情|神色|房间|衣袖|肩膀|眉头)/g,
    targetChar: "得",
    suggestion: "的",
    reason: "定语修饰名词短语，建议使用「的」",
  },
]

export const ALLOWED_ONOMATOPOEIA_TRIPLE = new Set([
  "哈",
  "嘿",
  "呵",
  "呜",
  "哇",
  "咚",
  "砰",
  "哒",
  "嗡",
  "啦",
  "啧",
  "咯",
  "咔",
  "哗",
  "呼",
  "嘶",
  "吱",
  "呜",
  "嘻",
  "啊",
  "哦",
  "嗯",
])

const GUOGUO_VALID_SUFFIX_RE = /^(?:瘾|招|手|眼|场|日子|嘴瘾|眼瘾|干瘾|目|关|话|风|脑子|心)/
const JIANGJIANG_TYPO_NEXT_RE = /^(?:$|[\s，。！？；：、”」』"）)]|[其之他她它这那])/
const LIAO_ALLOWED_PREV2_RE = /^(?:草草|小时|一目|心知|分明)$/

const FUNCTION_DOUBLE_AFTER_PATTERNS: Readonly<Record<string, RegExp>> = {
  的: /^确确/,
  地: /^道道/,
  和: /^(?:气气|美美|睦睦|顺顺)/,
  从: /^容容/,
  在: /^(?:皆是|处处)/,
  着: /^(?:实实|领先|逼人|紧逼)/,
  // 合法动宾叠词「过过瘾 / 过过招 / 过过手 / 过过眼 / 过过日子」
  过: GUOGUO_VALID_SUFFIX_RE,
}

function isAllowedLiaoDouble(text: string, pos: number, prev: string, next: string): boolean {
  if (prev === "不" && next === "之") return true
  return pos >= 2 && LIAO_ALLOWED_PREV2_RE.test(text.slice(pos - 2, pos))
}

export function isAllowedFunctionDouble(text: string, pos: number, ch: string): boolean {
  const after2 = text.slice(pos + 2, pos + 5)
  const afterPattern = FUNCTION_DOUBLE_AFTER_PATTERNS[ch]
  if (afterPattern) return afterPattern.test(after2)
  // 合法口语/古风副词「将将」（如「将将突破」「将将好」「将将躲过」）
  if (ch === "将") return !JIANGJIANG_TYPO_NEXT_RE.test(after2)
  const prev = pos > 0 ? text[pos - 1] : ""
  const next = pos + 2 < text.length ? text[pos + 2] : ""
  if (ch === "了") return isAllowedLiaoDouble(text, pos, prev, next)
  if (ch === "是") return prev === "是" || next === "是"
  return false
}

export const COMMON_IGNORE_BIGRAMS = new Set([
  "因为", "所以", "什么", "自己", "我们", "你们", "他们", "她们", "一个", "不是",
  "没有", "已经", "可以", "还是", "这样", "那样", "时候", "知道", "觉得", "看着",
  "说道", "突然", "怎么", "这里", "那里", "开始", "现在", "之后", "之前", "出来",
  "进去", "起来", "下去", "过来", "过去", "一样", "一直", "一点", "一切", "所有",
  "大家", "应该", "必须", "可能", "虽然", "但是", "如果", "或者", "而且", "不过",
  "只是", "也是", "就是", "都是", "那是", "这是", "他的", "她的", "我的", "你的",
  "心里", "心中", "眼前", "面前", "身后", "身旁", "手中", "手里", "脸上", "眼中",
  "诚实", "陈旧", "尘世", "辰时", "沉思", "神魔", "沉默", "其实", "事实", "势力",
  "失落", "方式", "道理", "自然", "清明", "高明", "严密", "安静", "周全", "方正",
  "陆离", "明月", "余生", "苏醒", "谢意", "时间", "事情", "世界", "地方", "生活",
  "人生", "心情", "神色", "声音", "身影", "脚步", "气息", "灵气", "剑气", "杀气",
  "真气", "内力", "功力", "实力", "修为", "境界", "突破", "长老", "掌门", "弟子",
  "师兄", "师姐", "师弟", "师妹", "众人", "旁人", "大人", "公子", "小姐", "夫人",
  "将军", "姑娘", "少年", "青年", "老人", "女子", "男子", "如今", "此刻", "此时",
  "方才", "刚才", "片刻", "半晌", "顿时", "忽然", "随即", "旋即", "于是", "因此",
  "然而", "若是", "哪怕", "就算", "仍然", "依然", "居然", "竟然", "果然", "显然",
  "原本", "本来", "仿佛", "似乎", "好像", "一定", "必定", "肯定", "或许", "也许",
  "大概", "恐怕", "只怕", "难免", "究竟", "到底", "终于", "终究", "小心", "轻轻",
  "慢慢", "缓缓", "静静", "默默", "悄悄", "微微", "淡淡", "冷冷", "深深", "紧紧",
  "狠狠", "长老们", "弟子们", "众人皆",
])

/** 3 字专名编辑距离=1 匹配时，若唯一差异字位于首/末位且属常见虚词/代词/高频动词，则是自然语法衔接而非专名误写（如「苏婉说」「长老们」）。 */
export const BOUNDARY_SYNTAX_DIFF_CHARS = new Set(
  Array.from(
    "的得地了着过在是有不被把将向对从往到和与跟给为比让叫使却也都就才再又更很太最极越不没无未非别莫而但可且因若如虽则乃之其所者们我你他她它这那哪每各说笑道问喊叫看望听走跑站坐立转回推拉拿握举抬低伸收放冲飞落进出来去拍敲打斩刺挥拔冷微轻慢快急忙顿忽突便即就已正仍刚",
  ),
)

/** 3 字专名常见同类衍生后缀（如「青云宗」vs「青云峰/青云剑/青云殿」、「长老堂」vs「长老院/长老会」），互不为错字。 */
export const DERIVATIVE_ENTITY_SUFFIX_CHARS = new Set(
  Array.from("宗派门教帮会盟堂殿阁楼院府城村镇山峰岭谷洞海江湖河溪剑刀枪戟印符令诀经录阵丹药丸"),
)
