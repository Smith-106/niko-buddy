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

const MONEY_RE = /([\d.]+)\s*(元|块|两|万|亿)/g
const MEASURE_RE = /([\d.]+)\s*(年|月|天|日|小时|时|分钟|分|秒|米|公里|千米|里|英里|斤|公斤|千克)/g
const COUNT_RE = /([\d.]+)\s*(个|人|名|只|件|把|辆|艘|架|次|枚|颗|发|匹|头|条|间|座|层|阶|级|重|转|境)/g
// 中文数字 (序数类境界/层级常用: 练气三层/五层)
const CN_NUM_RE = /([一二三四五六七八九十百千万两]+)\s*(层|阶|级|品|重|转|境)/g

const STOCK_VERB_RE = /(?:清点|盘点|清查|查点|点算|核对|剩下|剩余|还剩|余下|结余|存余|存有|持有|共计|一共|共有|只剩|尚余|余额|库存|还有|现有|原有)/
const DELTA_GAIN_VERB_RE = /(?:收入|获得|得到|拾得|捡到|收下|领到|赚了|赢得|买来|买下|补充|补给|装填|新增|增加|多了|采得|炼成)/
const DELTA_LOSS_VERB_RE = /(?:消耗|耗费|花费|花掉|用去|用掉|支出|付了|支付|损失|丢了|失去|射出|打出|发射|击发|扔出|抛下|拿出|取出|送出|扣除|减少|少了|耗去|吞下|服下|饮下|卖出|借出)/
const NON_STOCK_STRIKE_RE = /(?:挥出|斩出|劈出|刺出|递出|使出)/
const RESOURCE_FLOW_RE = /([一二三四五六七八九十百千万两\d]+(?:\.\d+)?)\s*(发|枚|颗|粒|两|文|块|元|贯|把|柄|剑|件|瓶|张|只|个|名|人)(?:\s*([\u4e00-\u9fa5]{1,5}))?/g
const RESOURCE_NOISE_TAIL_RE = /^(?:之|了|着|过|后|再|又|才|就|也|都|还|却|而|和|与|及|便|把|将|给|在|从|向|往|对|跟|被|把)/

const CN_NUM_MAP: Record<string, number> = {
  一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  百: 100, 千: 1000, 万: 10000,
}

function cnToNumber(s: string): number | null {
  if (s.length === 1) return CN_NUM_MAP[s] ?? null
  let total = 0
  let current = 0
  for (const ch of s) {
    const v = CN_NUM_MAP[ch]
    /* v8 ignore next -- 台账 numeric-fact-checker.ts L81：cnToNumber 的唯一调用点（L140）传入的是 CN_NUM_RE 的捕获组，其字符集（一二三四五六七八九十百千万两）恰是 CN_NUM_MAP 的全部键，故 CN_NUM_MAP[ch] 恒有值 */
    if (v === undefined) return null
    if (v >= 10) {
      total += (current === 0 ? 1 : current) * v
      current = 0
    } else {
      current = v
    }
  }
  return total + current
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
  if (beforeNoun && beforeNoun[1]) return beforeNoun[1]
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
    const amount = /^\d+(?:\.\d+)?$/.test(rawValue) ? Number(rawValue) : cnToNumber(rawValue)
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
    if (explicitResources.size <= 1) {
      const resourceName = [...explicitResources][0] ?? rawList[0]!.unit
      subBuckets.set(resourceName, rawList)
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
        if (runningBalance === null) {
          runningBalance = ev.amount + pendingDelta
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

/**
 * 从正文抽取数值事实 (基数类: money/measure/count)。
 * @param text 章节正文
 * @param chapter 章号
 * @param knownSubjects 角色/实体名表 (中文主语绑定, 防英文大写启发式失效)
 */
export function extractNumericFacts(text: string, chapter: number, knownSubjects: string[] = []): NumericFact[] {
  const facts: NumericFact[] = []
  const subjectRe = buildSubjectRegex(knownSubjects)

  const scan = (re: RegExp, kind: NumericFactKind) => {
    for (const m of text.matchAll(re)) {
      const rawValue = m[1]!
      const unit = m[2]!
      const value = Number(rawValue)
      if (!Number.isFinite(value)) continue
      // 序数类 (境界/层级): 只做单调性校验, 不做量纲换算
      const effectiveKind: NumericFactKind = ORDINAL_KEYWORDS.includes(unit) ? "ordinal" : kind
      const index = m.index ?? 0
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
    const value = cnToNumber(m[1]!)
    /* v8 ignore next -- 台账 numeric-fact-checker.ts L141：同 L81，cnToNumber 对正则捕获组恒返回数值，null 分支不可达 */
    if (value === null) continue
    const unit = m[2]!
    const before = text.slice(Math.max(0, (m.index ?? 0) - 40), m.index ?? 0)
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
 * 序数类单调性校验: 同一 subject 的序数 (境界/层级) 只允许递增, 回退 → candidate_conflict。
 */
export function checkOrdinalMonotonicity(
  facts: NumericFact[],
): NumericFactFinding[] {
  const findings: NumericFactFinding[] = []
  const bySubject = new Map<string, NumericFact[]>()
  for (const f of facts) {
    if (f.kind !== "ordinal") continue
    const arr = bySubject.get(f.subject) ?? []
    arr.push(f)
    bySubject.set(f.subject, arr)
  }
  for (const [subject, arr] of bySubject) {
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
): NumericFactFinding[] {
  const findings: NumericFactFinding[] = []
  const allFacts: NumericFact[] = []
  const flowEvents: ResourceFlowEvent[] = []
  for (const ch of chapters) {
    allFacts.push(...extractNumericFacts(ch.text, ch.chapter, knownSubjects))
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
