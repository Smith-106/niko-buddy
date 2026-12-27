/**
 * 拆书 6 维度分析 - 6 个专业中文提示词
 *
 * 每个维度对应一个 prompt 函数，输入：角色、语料、外部资料
 * 输出：纯 markdown 内容（无 frontmatter）
 *
 * 设计要点：
 *  1. 严格只描述一个维度
 *  2. 显式要求"只输出 markdown"
 *  3. 显式包含"角色名+别名"避免 LLM 误识别
 *  4. 截断语料避免 token 爆炸
 */

import type { ExtractedCharacter, NameAliasMap, SixDimensionKey } from "./types"

export type { SixDimensionKey }

const CORPUS_LIMIT_PER_DIM = 12000

/**
 * 早/中/晚三段均衡截断（Issue #57）：超长语料时保留前 40% + 中 30% + 后 30%，
 * 防止人物中后期成长弧光与关键转折在截断时被全部丢弃。
 */
function truncate(s: string, limit: number): string {
  if (!s) return ""
  if (s.length <= limit) return s
  const headLen = Math.floor(limit * 0.4)
  const midLen = Math.floor(limit * 0.3)
  const tailLen = Math.max(200, limit - headLen - midLen)
  const midStart = Math.max(headLen, Math.floor((s.length - midLen) / 2))
  return [
    s.slice(0, headLen),
    "\n\n…(语料过长已截断，已保留早/中/晚三段上下文)…\n\n",
    s.slice(midStart, midStart + midLen),
    "\n\n…(中后段衔接)…\n\n",
    s.slice(-tailLen),
  ].join("")
}

function aliasList(aliasMap: NameAliasMap | undefined, fallback: string[]): string {
  if (aliasMap) {
    const all = [aliasMap.canonical, ...aliasMap.aliases]
    return Array.from(new Set(all)).join("、")
  }
  return [fallback[0] || "", ...fallback.slice(1)].filter(Boolean).join("、")
}

export interface PromptInput {
  character: ExtractedCharacter
  corpus: string
  externalMaterial?: string  // 来自 web-search（可选补充，原文优先）
  bookTitle: string
  bookAuthor?: string
}

/** 01 人设定位与核心反差 */
export function buildPublicMaterialPrompt(input: PromptInput): string {
  const { character, corpus, bookTitle, bookAuthor } = input
  const names = aliasList(character.aliasMap, [character.name, ...character.aliases])
  return `请基于提供的原文章节语料，以商业网文人物创作视角，提取并整理角色【${character.name}】的人设定位、核心反差、身份背景与核心筹码，确保所有结论有原文依据且不编造。

【重要：名称归一】
本角色在作品中所有称谓：${names}
提取时所有指代【${character.name}】的地方均视为同一角色，请勿误识别为不同角色。

【作品信息】
- 作品：${bookTitle}
- 作者：${bookAuthor || "未知"}

【原文章节语料（早/中/晚均衡抽样）】
${truncate(corpus, CORPUS_LIMIT_PER_DIM)}

【输出要求】
1. 严格只输出 markdown 文本
2. 不要输出 frontmatter（YAML）
3. 必须包含以下小节：
   ## 人物定位（标签反差、在故事结构中的功能定位）
   ## 基础设定（出身、身份、外貌与辨识锚点）
   ## 核心筹码与能力边界（智谋 / 权势 / 资源 / 专业能力；仅当作品为战斗向时补充战力或技能）
   ## 阵营 / 立场与利益绑定
4. 如果某些信息在原文中找不到，写"原文未直接给出"，不要编造
`
}

/** 02 对话声线与台词习惯 */
export function buildSpeechStylePrompt(input: PromptInput): string {
  const { character, corpus } = input
  return `分析角色【${character.name}】在对话场景中的声线辨识度、沟通策略与潜台词习惯，提取具有代表性的对话片段并说明其如何塑造人物立体感。

【原文章节语料（早/中/晚均衡抽样）】
${truncate(corpus, CORPUS_LIMIT_PER_DIM)}

【输出要求】
1. 严格只输出 markdown 文本
2. 不要输出 frontmatter
3. 必须包含：
   ## 语气 / 腔调与情绪温度
   ## 常用词汇 / 口头禅 / 称谓习惯
   ## 句式偏好（长短句比例、是否反问/留白/嘲讽/命令式等）
   ## 典型对话片段（至少 3 段，原文照抄 + 场景与潜台词拆解）
   ## 通过对话展现的性格张力与博弈方式
`
}

/** 03 微动作与表达 DNA */
export function buildExpressionDnaPrompt(input: PromptInput): string {
  const { character, corpus } = input
  return `识别角色【${character.name}】在日常、冲突、伪装与情绪失控时的微动作、肢体语言与表情特征，建立「外在表现 ↔ 真实心理」的表达 DNA 映射。

【原文章节语料（早/中/晚均衡抽样）】
${truncate(corpus, CORPUS_LIMIT_PER_DIM)}

【输出要求】
1. 严格只输出 markdown 文本
2. 不要输出 frontmatter
3. 必须包含：
   ## 标志性肢体语言 / 微表情
   ## 高压与松弛状态下的习惯动作
   ## 情绪克制与爆发时的外化特征
   ## 微动作 / 表情 ↔ 真实心理与动机的对应关系表（用 markdown 表格）
`
}

/** 04 关系张力与他者视角（原文优先，联网资料仅作可选补充） */
export function buildExternalViewsPrompt(input: PromptInput): string {
  const { character, corpus, externalMaterial } = input
  const webSection = externalMaterial
    ? `【可选补充：外部公开资料（与原文冲突时一律以原文为准）】
${externalMaterial}

`
    : `【可选补充：外部公开资料】
（本次未获取到外部资料，请完全以原文中「其他角色评价」「对手忌惮」「旁白侧写」作为唯一真源）

`

  return `以原文章节为核心依据，归纳其他角色、对手、盟友及叙述者对角色【${character.name}】的评价与关系张力，区分客观事实与他者主观偏见，标注评价来源与场景。

${webSection}【原文章节语料（早/中/晚均衡抽样）】
${truncate(corpus, CORPUS_LIMIT_PER_DIM)}

【输出要求】
1. 严格只输出 markdown 文本
2. 不要输出 frontmatter
3. 必须包含：
   ## 其他角色评价与关系张力（至少 3 段对话 / 侧写摘录，注明评价者与场景）
   ## 叙述者旁白侧写
   ## 客观事实画像（基于文本行为与结果）
   ## 主观偏见与信息差（他者对【${character.name}】的误判、忌惮或期待）
   ## 外部综合印象（他者视角下的角色魅力与压迫感总结）
4. 如果信息完全缺失，写"原文未提供足够的他者评价信息"
`
}

/** 05 核心欲望、恐惧与关键决策模式 */
export function buildDecisionLogPrompt(input: PromptInput): string {
  const { character, corpus } = input
  return `梳理角色【${character.name}】的核心欲望、深层恐惧与行为底线，拆解其在关键两难事件中的决策逻辑与代价权衡。

【原文章节语料（早/中/晚均衡抽样）】
${truncate(corpus, CORPUS_LIMIT_PER_DIM)}

【输出要求】
1. 严格只输出 markdown 文本
2. 不要输出 frontmatter
3. 必须包含：
   ## 核心欲望、恐惧与不可逾越的底线
   ## 决策风格（理性权衡 / 冲动破局 / 被动应对 / 主动做局）
   ## 关键决策案例（至少 3 个，每个包含：处境与两难 → 备选方案 → 最终抉择与代价 → 后果与性格印证）
   ## 失误、软肋与认知反思
`
}

/** 06 成长弧光与名场面时间线 */
export function buildTimelinePrompt(input: PromptInput): string {
  const { character, corpus } = input
  return `按时间顺序整理角色【${character.name}】的命运轨迹、心理成长弧光与代表性名场面，突出其处境变化与内在蜕变。

【原文章节语料（早/中/晚均衡抽样）】
${truncate(corpus, CORPUS_LIMIT_PER_DIM)}

【输出要求】
1. 严格只输出 markdown 文本
2. 不要输出 frontmatter
3. 必须包含：
   ## 早期（登场底色与初始困境）
   ## 中期（冲突升级与观念碰撞）
   ## 后期（蜕变巅峰 / 关系转折 / 命运收束）
   ## 人物弧光与名场面时间线（用 markdown 时间线列表，格式：- [章节] 节点 — 事件与心态变化）
   ## 关键转折点与高光复用启示
`
}

export const PROMPT_BUILDERS: Record<SixDimensionKey, (i: PromptInput) => string> = {
  publicMaterial: buildPublicMaterialPrompt,
  speechStyle: buildSpeechStylePrompt,
  expressionDna: buildExpressionDnaPrompt,
  externalViews: buildExternalViewsPrompt,
  decisionLog: buildDecisionLogPrompt,
  timeline: buildTimelinePrompt,
}

export const DIMENSION_LABELS: Record<SixDimensionKey, string> = {
  publicMaterial: "01 公开资料",
  speechStyle: "02 对话方式",
  expressionDna: "03 表达特征",
  externalViews: "04 外部评价",
  decisionLog: "05 决策记录",
  timeline: "06 时间线",
}

export const ALL_DIMENSIONS: SixDimensionKey[] = [
  "publicMaterial",
  "speechStyle",
  "expressionDna",
  "externalViews",
  "decisionLog",
  "timeline",
]
