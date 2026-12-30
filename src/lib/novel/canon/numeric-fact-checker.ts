/**
 * 55 号设计 W2-5 (B-01): 数值事实检查器 (fiction-number-checker 模式借鉴, MIT 只借模式)。
 *
 * 确定性数值一致性 (Consistency 轴), 纯函数零 IO 零 LLM。
 * - 基数类 (money/measure/count): 正则抽取 + 单位归一化 + 按 (subject, kind, unit) 分组,
 *   同组 ≥2 个不同归一化值 → candidate_conflict (warn-only, 不越权断言矛盾)。
 * - 序数类 (境界/层级): 只做单调性校验 (递增不回退), 不做量纲换算 (网文"练气三层"不可换算)。
 * - 中文主语绑定: 复用调用方传入的角色名表 (local-entity-names 同源), 不直搬英文大写启发式。
 *
 * 默认观察期 warn-only (对齐 canon-pre-write-gate DEFAULT_PRE_WRITE_GATE_MODE="warn" 纪律)。
 */

import { parseChineseInteger } from "../chapter/chapter-utils"
import type { WorldPowerRankNode, WorldPowerSystemSpec } from "../planning/world-blueprint"

export type NumericFactKind = "money" | "measure" | "count" | "ordinal"
export type NumericFactRole = "stock" | "delta_gain" | "delta_loss" | "measurement" | "ordinal"

export interface NumericFact {
  chapter: number
  subject: string
  kind: NumericFactKind
  unit: string
  rawValue: string
  normalizedValue: number
  role?: NumericFactRole
  delta?: number
  resourceName?: string
}

export interface NumericFactFinding {
  type: "numeric_drift"
  subtype: "consistency_mechanical"
  severity: "warning"
  ref: string
  message: string
  chapter: number
  evidence: string
  verdict: "consistent" | "candidate_conflict" | "insufficient"
}

export interface ResourceFlowEvent {
  chapter: number
  offset: number
  subject: string
  resource: string
  unit: string
  kind: "stock" | "gain" | "loss"
  amount: number
  delta: number
  rawValue: string
  evidence: string
}

export interface ResourceBalanceDiscrepancy {
  ref: string
  subject: string
  resource: string
  unit: string
  prevChapter: number
  chapter: number
  prevBalance: number
  netDelta: number
  expectedBalance: number
  actualStock: number
  diff: number
  message: string
  evidence: string
}

/** 单位 → 基准单位换算系数 (365.25 天/年, 1609.344 米/英里 等)。 */
const UNIT_MAP: Record<string, number> = {
  年: 365.25,
  月: 30.44,
  天: 1,
  日: 1,
  小时: 1 / 24,
  时: 1 / 24,
  分钟: 1 / 1440,
  分: 1 / 1440,
  秒: 1 / 86400,
  米: 1,
  公里: 1000,
  千米: 1000,
  里: 500,
  英里: 1609.344,
  斤: 500,
  公斤: 1000,
  千克: 1000,
  两: 50,
  元: 1,
  块: 1,
  万: 10000,
  亿: 100000000,
}

/** 序数类关键词 (境界/层级, 只做单调性校验)。 */
const ORDINAL_KEYWORDS = ["层", "阶", "级", "品", "重", "转", "境"]

/**
 * 过滤日常物理量词/涂层/建筑/气象等非角色境界语境，避免写实/悬疑/科幻正文中的
 * "九十七级铁梯"、"三层铁壳船"、"一层薄绿的海藻"、"油纸裹了三层"、"出了一层汗" 等触发修仙序数回退 P0 误报。
 */
const PHYSICAL_AFTER_BY_UNIT: Readonly<Record<string, RegExp>> = {
  级: /^(?:的)?(?:铁梯|楼梯|台阶|石阶|阶梯|石梯|木梯|旋梯|扶梯|云梯|梯|风|大风|海风|狂风|台风|飓风|阵风|浪|巨浪|海浪|地震|震|警报|戒备|响应|预案|公路|路|水|浪头)/,
  层: /^(?:的)?(?:铁壳船|船|楼|阁|房|屋|室|甲板|舱|墙|门|窗|纸|油纸|布|油布|纱|衣|衫|棉|皮|壳|漆|锈|灰|尘|雾|烟|霜|冰|雪|水|油|汗|血|泥|沙|苔|藻|海藻|盐|垢|蜡|膜|影|光|浪|云|褶|皱|茧|玻璃|木板|铁皮|薄|厚|白|黑|红|绿|黄|青|暗|浅|细|粗|湿|干|冷|热|硬|软|旧|新|夹|隔|底|外|内|表|里)/,
  阶: /^(?:的)?(?:石阶|台阶|石梯|楼梯|梯)/,
  重: /^(?:的)?(?:浪|雾|门|锁|影|山|水|衣|纱|帘|帐|院|檐|壳|网|铁|钢)/,
  品: /^(?:的)?(?:茶|酒|药|菜|鱼|肉|香|纸|布|货|物)/,
}
const LAYER_PHYSICAL_BEFORE_VERB_RE =
  /(?:裹|包|缠|蒙|糊|抹|涂|刷|镀|铺|盖|覆|叠|折|垫|衬|积|结|挂|沾|浮|起|出|冒|渗|浸|透|隔|罩|落|凝|泛|披|穿|套|剥|撕|掀|揭|刮|擦|洗|掉|脱|多|厚|薄)了?$/
const LAYER_PHYSICAL_BEFORE_NOUN_RE =
  /(?:油纸|帆布|纱布|毛巾|棉布|油布|铁壳|甲板|海藻|铁皮|木板|窗|门|墙|抽屉|夹层|船|楼|风向|风力|海况|浪高|梯|台阶|石阶)[^，。！？；\n]{0,12}$/
const ORDINAL_REDUPLICATION_AFTER_RE = /^(?:层|阶|级|品|重|转|境)/

/**
 * 裸中文/数字序数（未命中显式 `powerSystems` 阶梯时）必须具备进阶/境界/攀登语义才纳入单调递增校验，
 * 避免写实/悬疑/科幻正文中的气象等级（"风向东北偏北六级"）、台阶序号（"踩稳第一级"）、建筑/涂层层数误报 P0。
 */
const ORDINAL_PROGRESSION_CONTEXT_RE =
  /(?:练气|炼气|筑基|金丹|元婴|化神|合体|大乘|渡劫|结丹|凝气|聚气|引气|淬体|锻体|通脉|气海|灵海|先天|后天|宗师|武徒|武师|武者|斗者|斗师|魂师|灵师|法师|魔导|斗气|修为|境界|境地|品阶|品级|位阶|职阶|段位|星级|序列|功法|心法|内功|真气|灵力|魂力|魔力|剑意|神通|突破|破境|晋升|晋级|进阶|升到|升至|跌落|跌回|退回|降至|倒退|登上|踏入|迈入|跨入|达到|已是|仍是|处于|停留在|卡在|稳固|巅峰|圆满|初期|中期|后期)/

function isNonOrdinalPhysicalContext(
  text: string,
  matchStart: number,
  matchEnd: number,
  unit: string,
): boolean {
  const after = text.slice(matchEnd, matchEnd + 8)
  if (ORDINAL_REDUPLICATION_AFTER_RE.test(after)) return true
  const afterRe = PHYSICAL_AFTER_BY_UNIT[unit]
  if (afterRe && afterRe.test(after)) return true
  const clauseBefore = extractClauseBefore(text, matchStart).trim()
  if (unit === "层") {
    if (LAYER_PHYSICAL_BEFORE_VERB_RE.test(clauseBefore)) return true
  }
  if (LAYER_PHYSICAL_BEFORE_NOUN_RE.test(clauseBefore)) return true
  const localWindow = text.slice(Math.max(0, matchStart - 16), Math.min(text.length, matchEnd + 8))
  if (!ORDINAL_PROGRESSION_CONTEXT_RE.test(localWindow)) return true
  return false
}

const MONEY_RE = /(?<![\d.])((?:\d+(?:\.\d+)?)(?![\d.])(?:[十百千万萬亿億])?)\s*(元|块|两)|(?<![\d.])(\d+(?:\.\d+)?)(?![\d.])\s*(万|亿)(?![元块两发枚颗粒文贯把柄剑件瓶张只个人名])/g
const MEASURE_RE = /([\d.]+)\s*(年|月|天|日|小时|时|分钟|分|秒|米|公里|千米|里|英里|斤|公斤|千克)/g
const COUNT_RE = /(?<![\d.])((?:\d+(?:\.\d+)?)(?![\d.])(?:[十百千万萬亿億])?)\s*(个|人|名|只|件|把|辆|艘|架|次|枚|颗|发|匹|头|条|间|座|层|阶|级|重|转|境)/g
// 中文数字 (序数类境界/层级常用: 练气三层/五层)
const CN_NUM_RE = /([零〇一二三四五六七八九十百千万亿萬億两]+)\s*(层|阶|级|品|重|转|境)/g

const STOCK_VERB_RE = /(?:清点|盘点|清查|查点|点算|核对|剩下|剩余|还剩|余下|结余|存余|存有|持有|共计|一共|共有|只剩|尚余|余额|库存|还有|现有|原有)/
const DELTA_GAIN_VERB_RE = /(?:收入|获得|得到|拾得|捡到|收下|领到|赚了|赢得|买来|买下|补充|补给|装填|新增|增加|多了|采得|炼成)/
const DELTA_LOSS_VERB_RE = /(?:消耗|耗费|花费|花掉|用去|用掉|支出|付了|支付|损失|丢了|失去|射出|打出|发射|击发|扔出|抛下|拿出|取出|送出|扣除|减少|少了|耗去|吞下|服下|饮下|卖出|借出)/
const NON_STOCK_STRIKE_RE = /(?:挥出|斩出|劈出|刺出|递出|使出)/
const RESOURCE_FLOW_RE = /((?:(?<![\d.])\d+(?:\.\d+)?(?![\d.])[十百千万亿萬億]?)|[零〇一二三四五六七八九十百千万亿萬億两]+)\s*(发|枚|颗|粒|两|文|块|元|贯|把|柄|剑|件|瓶|张|只|个|名|人)(?:\s*([\u4e00-\u9fa5]{1,5}))?/g
const RESOURCE_NOISE_TAIL_RE = /^(?:之|了|着|过|后|再|又|才|就|也|都|还|却|而|和|与|及|便|把|将|给|在|从|向|往|对|跟|被|把)/

const ARABIC_CN_MAGNITUDE_FACTOR: Readonly<Record<string, number>> = {
  十: 10,
  百: 100,
  千: 1_000,
  万: 10_000,
  萬: 10_000,
  亿: 100_000_000,
  億: 100_000_000,
}
const MIXED_ARABIC_CN_MAGNITUDE_RE = /^(\d+(?:\.\d+)?)(十|百|千|万|萬|亿|億)$/

/** #160.6：解析纯阿拉伯数字、阿中混合量级（如 `10万` / `3.5万` / `2亿`）与纯中文数字。 */
export function parseNumericAmount(rawValue: string): number | null {
  const trimmed = rawValue.trim()
  if (!trimmed) return null
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed)
    return Number.isFinite(n) ? n : null
  }
  const mixed = trimmed.match(MIXED_ARABIC_CN_MAGNITUDE_RE)
  if (mixed) {
    const base = Number(mixed[1])
    const factor = ARABIC_CN_MAGNITUDE_FACTOR[mixed[2]!]
    if (!Number.isFinite(base) || factor === undefined) return null
    const val = base * factor
    return Number.isFinite(val) ? val : null
  }
  return parseChineseInteger(trimmed)
}

function normalizeUnit(unit: string): string {
  return UNIT_MAP[unit] !== undefined ? unit : unit
}

function toBaseValue(value: number, unit: string): number {
  const factor = UNIT_MAP[unit]
  return factor !== undefined ? value * factor : value
}

function classifyClauseRole(clauseBefore: string, effectiveKind: NumericFactKind): NumericFactRole {
  if (effectiveKind === "ordinal") return "ordinal"
  if (effectiveKind === "measure") return "measurement"
  if (NON_STOCK_STRIKE_RE.test(clauseBefore)) return "delta_loss"
  if (DELTA_LOSS_VERB_RE.test(clauseBefore)) return "delta_loss"
  if (DELTA_GAIN_VERB_RE.test(clauseBefore)) return "delta_gain"
  if (STOCK_VERB_RE.test(clauseBefore)) return "stock"
  return "stock"
}

function buildSubjectRegex(knownSubjects: readonly string[]): RegExp {
  const subjectList = knownSubjects.length > 0 ? knownSubjects : ["主角", "他", "她"]
  return new RegExp(`(${subjectList.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})[^。！？\\n]{0,40}?`)
}

function extractClauseBefore(text: string, index: number): string {
  const windowStart = Math.max(0, index - 24)
  const slice = text.slice(windowStart, index)
  const lastBreak = Math.max(slice.lastIndexOf("，"), slice.lastIndexOf("。"), slice.lastIndexOf("；"), slice.lastIndexOf("\n"))
  return lastBreak >= 0 ? slice.slice(lastBreak + 1) : slice
}

function inferResourceNoun(unit: string, tail: string | undefined, clauseBefore: string): string {
  if (tail && !RESOURCE_NOISE_TAIL_RE.test(tail)) {
    const cleaned = tail.replace(/[的了着过前后里中内外].*$/, "").trim()
    if (cleaned.length >= 1) return cleaned
  }
  const beforeNoun = clauseBefore.match(/(?:清点|盘点|消耗|收入|获得|剩余|还有|花费)([\u4e00-\u9fa5]{1,5})$/)
  if (
    beforeNoun?.[1]
    && !STOCK_VERB_RE.test(beforeNoun[1])
    && !DELTA_GAIN_VERB_RE.test(beforeNoun[1])
    && !DELTA_LOSS_VERB_RE.test(beforeNoun[1])
  ) {
    return beforeNoun[1]
  }
  return unit
}

/**
 * 抽取章节中的盘点锚点 (_STOCK) 与动作增减量 (delta: +N / -N)，用于章节算术硬账对账。
 */
export function extractResourceFlowEvents(
  text: string,
  chapter: number,
  knownSubjects: readonly string[] = [],
): ResourceFlowEvent[] {
  if (!text.trim()) return []
  const subjectRe = buildSubjectRegex(knownSubjects)
  const events: ResourceFlowEvent[] = []
  for (const m of text.matchAll(RESOURCE_FLOW_RE)) {
    const rawValue = m[1]!
    const unit = m[2]!
    const tail = m[3]
    const offset = m.index ?? 0
    const amount = parseNumericAmount(rawValue)
    if (amount === null || !Number.isFinite(amount)) continue
    const clauseBefore = extractClauseBefore(text, offset)
    if (NON_STOCK_STRIKE_RE.test(clauseBefore)) continue

    let kind: "stock" | "gain" | "loss" | null = null
    if (DELTA_LOSS_VERB_RE.test(clauseBefore)) kind = "loss"
    else if (DELTA_GAIN_VERB_RE.test(clauseBefore)) kind = "gain"
    else if (STOCK_VERB_RE.test(clauseBefore)) kind = "stock"
    if (kind === null) continue

    const before40 = text.slice(Math.max(0, offset - 40), offset)
    const subjMatch = before40.match(subjectRe)
    const subject = subjMatch ? subjMatch[1]! : "未知"
    const resource = inferResourceNoun(unit, tail, clauseBefore)
    const delta = kind === "loss" ? -amount : kind === "gain" ? amount : 0

    events.push({
      chapter,
      offset,
      subject,
      resource,
      unit,
      kind,
      amount,
      delta,
      rawValue,
      evidence: `ch${chapter}:${subject}:${kind}=${rawValue}${unit}${resource !== unit ? resource : ""}`,
    })
  }
  return events
}

/**
 * 对跨章 ResourceFlowEvent 序列执行算术对账：前章结余 + 本章净增减 === 本章盘点库存。
 */
export function reconcileResourceFlowEvents(
  events: readonly ResourceFlowEvent[],
): {
  discrepancies: ResourceBalanceDiscrepancy[]
  checkedPairs: number
  balancedPairs: number
  reconciledKeys: Set<string>
} {
  const groups = new Map<string, ResourceFlowEvent[]>()
  for (const ev of events) {
    // 使用 (subject, unit) 作为主分组键（确保 "消耗 1 发" 与 "剩余 119 发子弹" 准确对接）；
    // 若同组出现显式不同品类名（如 "10 枚灵石" vs "5 枚铜钱"），按品类名拆分
    const baseKey = `${ev.subject}|${ev.unit}`
    const arr = groups.get(baseKey) ?? []
    arr.push(ev)
    groups.set(baseKey, arr)
  }

  const discrepancies: ResourceBalanceDiscrepancy[] = []
  const reconciledKeys = new Set<string>()
  let checkedPairs = 0
  let balancedPairs = 0

  for (const [, rawList] of groups) {
    const explicitResources = new Set(rawList.map((e) => e.resource).filter((r) => r !== eUnitOf(rawList)))
    const subBuckets = new Map<string, ResourceFlowEvent[]>()
    // 仅当全部事件均为裸单位（无显式品类名）时复用单一裸单位桶；
    // 只要存在显式品类名（如"常香"与裸"两"并存），各品类与裸单位各自独立分桶防止跨物品错并
    if (explicitResources.size === 0) {
      subBuckets.set(rawList[0]!.unit, rawList)
    } else {
      for (const ev of rawList) {
        const list = subBuckets.get(ev.resource) ?? []
        list.push(ev)
        subBuckets.set(ev.resource, list)
      }
    }

    for (const [resource, list] of subBuckets) {
      const hasActionDelta = list.some((e) => e.kind === "gain" || e.kind === "loss")
      if (!hasActionDelta) continue
      const sorted = [...list].sort((a, b) => a.chapter - b.chapter || a.offset - b.offset)
      let runningBalance: number | null = null
      let prevStockChapter = sorted[0]!.chapter
      let pendingDelta = 0
      reconciledKeys.add(`${sorted[0]!.subject}|count|${sorted[0]!.unit}`)
      reconciledKeys.add(`${sorted[0]!.subject}|money|${sorted[0]!.unit}`)

      for (const ev of sorted) {
        if (ev.kind === "gain" || ev.kind === "loss") {
          pendingDelta += ev.delta
          continue
        }
        // ev.kind === "stock"
        // 首个盘点锚点反映的是盘点时刻的真实结余，不得叠加此前未锚定的动作增减量
        if (runningBalance === null) {
          runningBalance = ev.amount
          prevStockChapter = ev.chapter
          pendingDelta = 0
          continue
        }
        checkedPairs += 1
        const expectedBalance = runningBalance + pendingDelta
        if (Math.abs(expectedBalance - ev.amount) <= 1e-6) {
          balancedPairs += 1
        } else {
          discrepancies.push({
            ref: `numeric:${ev.subject}`,
            subject: ev.subject,
            resource,
            unit: ev.unit,
            prevChapter: prevStockChapter,
            chapter: ev.chapter,
            prevBalance: runningBalance,
            netDelta: pendingDelta,
            expectedBalance,
            actualStock: ev.amount,
            diff: ev.amount - expectedBalance,
            message: `${ev.subject} 的${resource}(${ev.unit})算术不平账: 第 ${prevStockChapter} 章结余 ${runningBalance} + 净增减 ${pendingDelta >= 0 ? `+${pendingDelta}` : pendingDelta} = ${expectedBalance}，但第 ${ev.chapter} 章盘点为 ${ev.amount}。`,
            evidence: `subject=${ev.subject}; resource=${resource}; unit=${ev.unit}; expected=${expectedBalance}; actual=${ev.amount}`,
          })
        }
        runningBalance = ev.amount
        prevStockChapter = ev.chapter
        pendingDelta = 0
      }
    }
  }

  return { discrepancies, checkedPairs, balancedPairs, reconciledKeys }
}

function eUnitOf(list: readonly ResourceFlowEvent[]): string {
  return list[0]?.unit ?? ""
}

export interface NumericFactCheckOptions {
  /** 可选力量/境界阶梯定义（来自 WorldBlueprint.powerSystems）。 */
  powerSystems?: readonly WorldPowerSystemSpec[]
}

function escapeRegexLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function overlapsAnySpan(start: number, end: number, spans?: readonly [number, number][]): boolean {
  if (!spans || spans.length === 0) return false
  return spans.some(([s, e]) => start < e && end > s)
}

const STAGE_LABEL_SUBLEVEL: Readonly<Record<string, number>> = {
  初期: 1,
  前期: 1,
  中期: 2,
  后期: 3,
  巅峰: 4,
  圆满: 4,
  大圆满: 5,
}

const RANK_SUBLEVEL_TAIL_RE =
  /^\s*(?:期|境|阶)?\s*(?:第)?(?:(\d{1,2})|([零〇一二三四五六七八九十百两]+))\s*(层|阶|级|品|重|转|境)|^\s*(?:期|境|阶)?\s*(大圆满|初期|前期|中期|后期|巅峰|圆满)/

function parseTrailingSubLevel(afterText: string): { subLevel: number; consumed: number; label: string } {
  const m = afterText.match(RANK_SUBLEVEL_TAIL_RE)
  if (!m) return { subLevel: 0, consumed: 0, label: "" }
  if (m[4]) {
    return { subLevel: STAGE_LABEL_SUBLEVEL[m[4]] ?? 0, consumed: m[0].length, label: m[0].trim() }
  }
  const num = m[1] ? Number(m[1]) : m[2] ? parseChineseInteger(m[2]) : null
  if (num === null || !Number.isFinite(num) || num < 0) return { subLevel: 0, consumed: 0, label: "" }
  return { subLevel: Math.min(99, Math.trunc(num)), consumed: m[0].length, label: m[0].trim() }
}

function buildPowerSubjectGlobalRegex(knownSubjects: readonly string[]): RegExp {
  const list = [...(knownSubjects.length > 0 ? knownSubjects : ["主角", "他", "她"])]
    .map((s) => s.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
  return new RegExp(`(${list.map(escapeRegexLiteral).join("|")})`, "g")
}

function findNearestSubjectInSentence(
  before: string,
  subjectGlobalRe: RegExp,
  hasKnownSubjects: boolean,
): string {
  const lastEnd = Math.max(
    before.lastIndexOf("。"),
    before.lastIndexOf("！"),
    before.lastIndexOf("？"),
    before.lastIndexOf("!"),
    before.lastIndexOf("?"),
    before.lastIndexOf("\n"),
  )
  const sentence = lastEnd >= 0 ? before.slice(lastEnd + 1) : before
  let nearest = ""
  for (const m of sentence.matchAll(subjectGlobalRe)) {
    nearest = m[1] ?? nearest
  }
  return nearest || (hasKnownSubjects ? "" : "未知")
}

interface PowerRankMention {
  chapter: number
  subject: string
  rank: WorldPowerRankNode
  displayLabel: string
  compositeScore: number
  isExemptRegression: boolean
  index: number
}

function extractPowerMentionsForSystem(
  chapters: readonly { chapter: number; text: string }[],
  knownSubjects: readonly string[],
  system: WorldPowerSystemSpec,
  coveredSpansByChapter: Map<number, Array<[number, number]>>,
): PowerRankMention[] {
  const termEntries: Array<{ term: string; rank: WorldPowerRankNode }> = []
  for (const rank of system.ranks) {
    const names = [rank.name, ...(rank.aliases ?? [])].map((n) => n.trim()).filter(Boolean)
    for (const term of names) termEntries.push({ term, rank })
  }
  if (termEntries.length === 0) return []
  termEntries.sort((a, b) => b.term.length - a.term.length)
  const termToRank = new Map<string, WorldPowerRankNode>()
  for (const item of termEntries) {
    if (!termToRank.has(item.term)) termToRank.set(item.term, item.rank)
  }
  const rankRe = new RegExp(`(${[...termToRank.keys()].map(escapeRegexLiteral).join("|")})`, "g")
  const subjectGlobalRe = buildPowerSubjectGlobalRegex(knownSubjects)
  const exemptPhrases = (system.allowRegressionPhrases ?? []).map((p) => p.trim()).filter(Boolean)
  const mentions: PowerRankMention[] = []

  for (const ch of chapters) {
    const spans = coveredSpansByChapter.get(ch.chapter) ?? []
    for (const m of ch.text.matchAll(rankRe)) {
      const term = m[1]!
      const rank = termToRank.get(term)
      if (!rank) continue
      const start = m.index ?? 0
      const tail = parseTrailingSubLevel(ch.text.slice(start + term.length, start + term.length + 14))
      const end = start + term.length + tail.consumed
      spans.push([start, end])

      const before = ch.text.slice(Math.max(0, start - 40), start)
      const subject = findNearestSubjectInSentence(before, subjectGlobalRe, knownSubjects.length > 0)
      if (!subject) continue

      const major = system.direction === "descending" ? -rank.order : rank.order
      const compositeScore = major * 100 + tail.subLevel
      const ctxWin = ch.text.slice(Math.max(0, start - 32), Math.min(ch.text.length, end + 32))
      const isExemptRegression = exemptPhrases.some((p) => ctxWin.includes(p))
      mentions.push({
        chapter: ch.chapter,
        subject,
        rank,
        displayLabel: `${rank.name}${tail.label}`,
        compositeScore,
        isExemptRegression,
        index: start,
      })
    }
    if (spans.length > 0) coveredSpansByChapter.set(ch.chapter, spans)
  }
  return mentions
}

function checkForbiddenAbilitiesForSubject(
  system: WorldPowerSystemSpec,
  subject: string,
  chapterRankByCh: ReadonlyMap<number, WorldPowerRankNode>,
  chapters: readonly { chapter: number; text: string }[],
  findings: NumericFactFinding[],
): void {
  const rankWithForbids = system.ranks.filter((r) => (r.forbidAbilityTerms?.length ?? 0) > 0)
  if (rankWithForbids.length === 0) return
  const subjEsc = escapeRegexLiteral(subject)
  const subjRe = new RegExp(subjEsc, "g")
  const exemptPhrases = (system.allowRegressionPhrases ?? []).map((p) => p.trim()).filter(Boolean)

  const orderedChapters = [...chapters].sort((a, b) => a.chapter - b.chapter)
  let lastKnownRank: WorldPowerRankNode | undefined
  for (const ch of orderedChapters) {
    const explicitRank = chapterRankByCh.get(ch.chapter)
    if (explicitRank) lastKnownRank = explicitRank
    const currRank = lastKnownRank
    if (!currRank) continue
    const currMajor = system.direction === "descending" ? -currRank.order : currRank.order
    const applicableTerms = new Set<string>()
    for (const r of rankWithForbids) {
      const rMajor = system.direction === "descending" ? -r.order : r.order
      if (currMajor <= rMajor) {
        for (const t of r.forbidAbilityTerms ?? []) {
          const clean = t.trim()
          if (clean) applicableTerms.add(clean)
        }
      }
    }
    if (applicableTerms.size === 0) continue

    const hitTerms = new Set<string>()
    for (const m of ch.text.matchAll(subjRe)) {
      const pos = m.index ?? 0
      const win = ch.text.slice(Math.max(0, pos - 24), Math.min(ch.text.length, pos + subject.length + 36))
      if (exemptPhrases.some((p) => win.includes(p))) continue
      for (const term of applicableTerms) {
        if (!hitTerms.has(term) && win.includes(term)) {
          hitTerms.add(term)
          findings.push({
            type: "numeric_drift",
            subtype: "consistency_mechanical",
            severity: "warning",
            ref: `power:${system.id}:${subject}`,
            message: `${subject} 当前处于【${system.name}·${currRank.name}】，正文出现越阶禁词「${term}」。`,
            chapter: ch.chapter,
            evidence: `system=${system.name}; subject=${subject}; rank=${currRank.name}; forbid=${term}`,
            verdict: "candidate_conflict",
          })
        }
      }
    }
  }
}

/**
 * 力量/境界体系单调性与越阶能力核查（纯函数）：
 * - 按 `system.direction`（升序/降序）+ 小阶计算复合序秩，检出命名境界回退并携带
 *   `"序数类只允许递增"` 标记以交由 preflight 升级 P0 error；
 * - 返回已覆盖字符区间，供 `extractNumericFacts` 跳过对应裸数字序数，消除跨大境 `9→1` 假阳性。
 */
export function checkPowerSystemProgression(
  chapters: readonly { chapter: number; text: string }[],
  knownSubjects: readonly string[],
  powerSystems: readonly WorldPowerSystemSpec[],
): { findings: NumericFactFinding[]; coveredSpansByChapter: Map<number, Array<[number, number]>> } {
  const findings: NumericFactFinding[] = []
  const coveredSpansByChapter = new Map<number, Array<[number, number]>>()

  for (const system of powerSystems) {
    if (!system.ranks || system.ranks.length === 0) continue
    const mentions = extractPowerMentionsForSystem(chapters, knownSubjects, system, coveredSpansByChapter)
    const bySubject = new Map<string, PowerRankMention[]>()
    for (const m of mentions) {
      const list = bySubject.get(m.subject) ?? []
      list.push(m)
      bySubject.set(m.subject, list)
    }

    for (const [subject, list] of bySubject) {
      const sorted = [...list].sort((a, b) => a.chapter - b.chapter || a.index - b.index)
      const chapterRankByCh = new Map<number, WorldPowerRankNode>()
      let prev = sorted[0]!
      chapterRankByCh.set(prev.chapter, prev.rank)

      for (let i = 1; i < sorted.length; i += 1) {
        const curr = sorted[i]!
        chapterRankByCh.set(curr.chapter, curr.rank)
        if (curr.compositeScore < prev.compositeScore && !curr.isExemptRegression) {
          findings.push({
            type: "numeric_drift",
            subtype: "consistency_mechanical",
            severity: "warning",
            ref: `power:${system.id}:${subject}`,
            message: `${subject} 的【${system.name}】境界从第 ${prev.chapter} 章 (${prev.displayLabel}) 回退到第 ${curr.chapter} 章 (${curr.displayLabel})，序数类只允许递增。`,
            chapter: curr.chapter,
            evidence: `system=${system.name}; subject=${subject}; ch${prev.chapter}=${prev.displayLabel}; ch${curr.chapter}=${curr.displayLabel}`,
            verdict: "candidate_conflict",
          })
        } else if (curr.compositeScore >= prev.compositeScore || curr.isExemptRegression) {
          prev = curr
        }
      }

      if (subject !== "未知") {
        checkForbiddenAbilitiesForSubject(system, subject, chapterRankByCh, chapters, findings)
      }
    }
  }

  return { findings, coveredSpansByChapter }
}

/**
 * 从正文抽取数值事实 (基数类: money/measure/count)。
 * @param text 章节正文
 * @param chapter 章号
 * @param knownSubjects 角色/实体名表 (中文主语绑定, 防英文大写启发式失效)
 * @param skipOrdinalSpans 已被力量体系命名阶梯覆盖的区间（跳过裸数字序数，避免跨大境 9→1 误报）
 */
export function extractNumericFacts(
  text: string,
  chapter: number,
  knownSubjects: string[] = [],
  skipOrdinalSpans?: readonly [number, number][],
): NumericFact[] {
  const facts: NumericFact[] = []
  const subjectRe = buildSubjectRegex(knownSubjects)

  const scan = (re: RegExp, kind: NumericFactKind) => {
    for (const m of text.matchAll(re)) {
      const rawValue = (m[1] ?? m[3])!
      const unit = (m[2] ?? m[4])!
      const value = parseNumericAmount(rawValue)
      if (value === null || !Number.isFinite(value)) continue
      // 序数类 (境界/层级): 只做单调性校验, 不做量纲换算
      const effectiveKind: NumericFactKind = ORDINAL_KEYWORDS.includes(unit) ? "ordinal" : kind
      const index = m.index ?? 0
      if (effectiveKind === "ordinal" && overlapsAnySpan(index, index + m[0].length, skipOrdinalSpans)) {
        continue
      }
      if (effectiveKind === "ordinal" && isNonOrdinalPhysicalContext(text, index, index + m[0].length, unit)) {
        continue
      }
      const before = text.slice(Math.max(0, index - 40), index)
      const subjMatch = before.match(subjectRe)
      const subject = subjMatch ? subjMatch[1]! : "未知"
      const role = classifyClauseRole(extractClauseBefore(text, index), effectiveKind)
      facts.push({
        chapter,
        subject,
        kind: effectiveKind,
        unit: normalizeUnit(unit),
        rawValue,
        normalizedValue: toBaseValue(value, unit),
        role,
      })
    }
  }

  scan(MONEY_RE, "money")
  scan(MEASURE_RE, "measure")
  scan(COUNT_RE, "count")
  // 中文数字序数 (境界/层级)
  for (const m of text.matchAll(CN_NUM_RE)) {
    const value = parseChineseInteger(m[1]!)
    if (value === null || !Number.isFinite(value)) continue
    const index = m.index ?? 0
    if (overlapsAnySpan(index, index + m[0].length, skipOrdinalSpans)) {
      continue
    }
    const unit = m[2]!
    if (isNonOrdinalPhysicalContext(text, index, index + m[0].length, unit)) {
      continue
    }
    const before = text.slice(Math.max(0, index - 40), index)
    const subjMatch = before.match(subjectRe)
    const subject = subjMatch ? subjMatch[1]! : "未知"
    facts.push({
      chapter,
      subject,
      kind: "ordinal",
      unit,
      rawValue: m[1]!,
      normalizedValue: value,
      role: "ordinal",
    })
  }
  return facts
}

/**
 * 序数类单调性校验: 同一 (subject, unit) 的序数 (境界/层级) 只允许递增, 回退 → candidate_conflict。
 * 跳过未归属主语 ("未知")，避免不同场景的零散物理描述被误判为同一角色境界倒退。
 */
export function checkOrdinalMonotonicity(
  facts: NumericFact[],
): NumericFactFinding[] {
  const findings: NumericFactFinding[] = []
  const bySubjectAndUnit = new Map<string, NumericFact[]>()
  for (const f of facts) {
    if (f.kind !== "ordinal") continue
    if (!f.subject || f.subject === "未知") continue
    const key = `${f.subject}|${f.unit}`
    const arr = bySubjectAndUnit.get(key) ?? []
    arr.push(f)
    bySubjectAndUnit.set(key, arr)
  }
  for (const [, arr] of bySubjectAndUnit) {
    const subject = arr[0]!.subject
    const sorted = [...arr].sort((a, b) => a.chapter - b.chapter)
    for (let i = 1; i < sorted.length; i += 1) {
      const prev = sorted[i - 1]!
      const curr = sorted[i]!
      if (curr.normalizedValue < prev.normalizedValue) {
        findings.push({
          type: "numeric_drift",
          subtype: "consistency_mechanical",
          severity: "warning",
          ref: `numeric:${subject}`,
          message: `${subject} 的${curr.unit}从第 ${prev.chapter} 章 (${prev.rawValue}) 回退到第 ${curr.chapter} 章 (${curr.rawValue})，序数类只允许递增。`,
          chapter: curr.chapter,
          evidence: `subject=${subject}; ch${prev.chapter}=${prev.rawValue}; ch${curr.chapter}=${curr.rawValue}`,
          verdict: "candidate_conflict",
        })
      }
    }
  }
  return findings
}

/**
 * 主入口: 跨章数值事实矛盾候选分组。
 * 同 (subject, kind, unit) 组出现 ≥2 个不同归一化值 → candidate_conflict (warn-only)。
 */
export function runNumericFactCheck(
  chapters: { chapter: number; text: string }[],
  knownSubjects: string[] = [],
  options?: NumericFactCheckOptions,
): NumericFactFinding[] {
  const findings: NumericFactFinding[] = []
  const allFacts: NumericFact[] = []
  const flowEvents: ResourceFlowEvent[] = []
  let coveredSpansByChapter: Map<number, Array<[number, number]>> | undefined
  if (options?.powerSystems && options.powerSystems.length > 0) {
    const powerReport = checkPowerSystemProgression(chapters, knownSubjects, options.powerSystems)
    findings.push(...powerReport.findings)
    coveredSpansByChapter = powerReport.coveredSpansByChapter
  }
  for (const ch of chapters) {
    allFacts.push(...extractNumericFacts(ch.text, ch.chapter, knownSubjects, coveredSpansByChapter?.get(ch.chapter)))
    flowEvents.push(...extractResourceFlowEvents(ch.text, ch.chapter, knownSubjects))
  }
  // 序数类单调性
  findings.push(...checkOrdinalMonotonicity(allFacts))

  // 动作增减 + 盘点句算术硬账对账（有动作增量参与的组按算术硬账验证，消除"消耗1/剩余119"误报）
  const flowReport = reconcileResourceFlowEvents(flowEvents)
  for (const d of flowReport.discrepancies) {
    findings.push({
      type: "numeric_drift",
      subtype: "consistency_mechanical",
      severity: "warning",
      ref: d.ref,
      message: d.message,
      chapter: d.chapter,
      evidence: d.evidence,
      verdict: "candidate_conflict",
    })
  }

  // 基数类分组矛盾（跳过已走动作增减算术对账的组及纯动作增量条目）
  const byKey = new Map<string, NumericFact[]>()
  for (const f of allFacts) {
    if (f.kind === "ordinal") continue
    if (f.role === "delta_gain" || f.role === "delta_loss") continue
    const key = `${f.subject}|${f.kind}|${f.unit}`
    if (flowReport.reconciledKeys.has(key)) continue
    const arr = byKey.get(key) ?? []
    arr.push(f)
    byKey.set(key, arr)
  }
  for (const [key, arr] of byKey) {
    const values = new Set(arr.map((f) => f.normalizedValue))
    if (values.size < 2) continue
    const [subject, kind, unit] = key.split("|")
    const latest = arr[arr.length - 1]!
    findings.push({
      type: "numeric_drift",
      subtype: "consistency_mechanical",
      severity: "warning",
      ref: `numeric:${subject}`,
      message: `${subject} 的${kind === "money" ? "金额" : kind === "measure" ? "度量" : "数量"} (${unit}) 跨章不一致: ${arr.map((f) => `第${f.chapter}章 ${f.rawValue}${f.unit}`).join(" / ")}。`,
      chapter: latest.chapter,
      evidence: `subject=${subject}; kind=${kind}; unit=${unit}; values=${[...values].join(",")}`,
      verdict: "candidate_conflict",
    })
  }
  return findings
}
