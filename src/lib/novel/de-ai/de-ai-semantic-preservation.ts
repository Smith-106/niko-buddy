// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * de-ai-semantic-preservation.ts — W0-5 反 AI 改写确定性语义保真 Diff 守卫（零 LLM）。
 *
 * 基于 `fast-diff` 对 `(original, revised)` 执行句级对齐与 6 类中文语义保真检查：
 *  1. `negation_flipped`      （p0_block）：否定极性翻转，豁免「并非 A，而是 B」等语义等价重写；
 *  2. `condition_altered`     （p1_warn） ：条件/转折/因果逻辑词反转或丢失；
 *  3. `limit_or_unit_changed` （p1_warn） ：数量边界词反转或同数字量词单位变更；
 *  4. `actor_role_swapped`    （p0_block）：同句已登记角色施受主客位互换（兼容主/被动语态等价转换）；
 *  5. `figures_swapped`       （p1_warn） ：阿拉伯/中文数字跨句互换；
 *  6. `attribution_changed`   （p0_block）：对话归属说话人被替换。
 */

import fastDiff from "fast-diff"

export type SemanticViolationKind =
  | "negation_flipped"
  | "condition_altered"
  | "limit_or_unit_changed"
  | "actor_role_swapped"
  | "figures_swapped"
  | "attribution_changed"

export type SemanticViolationSeverity = "p0_block" | "p1_warn"

export interface PreservationViolation {
  readonly kind: SemanticViolationKind
  readonly severity: SemanticViolationSeverity
  readonly originalSegment: string
  readonly revisedSegment: string
  readonly detail: string
}

export interface SemanticPreservationOptions {
  readonly characterNames?: readonly string[]
}

export interface SemanticPreservationResult {
  readonly passed: boolean
  readonly hasP0Block: boolean
  readonly violations: readonly PreservationViolation[]
}

interface AlignedPair {
  readonly orig: string
  readonly rev: string
}

function splitSentences(text: string): string[] {
  const result: string[] = []
  let start = 0
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === "。" || ch === "！" || ch === "？" || ch === "；" || ch === "\n") {
      let end = i + 1
      while (end < text.length && /[”’"'」』）)]/.test(text[end])) {
        end += 1
      }
      const seg = text.slice(start, end).trim()
      if (seg) result.push(seg)
      start = end
      i = end - 1
    }
  }
  const tail = text.slice(start).trim()
  if (tail) result.push(tail)
  return result
}

function extractContentChars(text: string): Set<string> {
  const set = new Set<string>()
  for (const ch of text) {
    if (/[\u4e00-\u9fffA-Za-z0-9]/.test(ch)) set.add(ch)
  }
  return set
}

function computeContentSimilarity(a: string, b: string): { shared: number; jaccard: number } {
  const setA = extractContentChars(a)
  const setB = extractContentChars(b)
  let shared = 0
  for (const ch of setA) {
    if (setB.has(ch)) shared += 1
  }
  const union = setA.size + setB.size - shared
  return { shared, jaccard: union > 0 ? shared / union : 0 }
}

function isSameSentenceRewrite(a: string, b: string): boolean {
  const { shared, jaccard } = computeContentSimilarity(a, b)
  return shared >= 3 && jaccard >= 0.25
}

function pairSmallWindowSentences(origSlice: readonly string[], revSlice: readonly string[]): AlignedPair[] {
  const pairs: AlignedPair[] = []
  if (origSlice.length === revSlice.length) {
    for (let i = 0; i < origSlice.length; i += 1) {
      if (origSlice[i] !== revSlice[i] && isSameSentenceRewrite(origSlice[i], revSlice[i])) {
        pairs.push({ orig: origSlice[i], rev: revSlice[i] })
      }
    }
    return pairs
  }
  if (origSlice.length > 4 || revSlice.length > 4) return pairs
  const usedRev = new Set<number>()
  for (const orig of origSlice) {
    let bestIdx = -1
    let bestScore = 0
    for (let j = 0; j < revSlice.length; j += 1) {
      if (usedRev.has(j)) continue
      const sim = computeContentSimilarity(orig, revSlice[j])
      if (sim.shared >= 3 && sim.jaccard >= 0.25 && sim.jaccard > bestScore) {
        bestScore = sim.jaccard
        bestIdx = j
      }
    }
    if (bestIdx >= 0) {
      usedRev.add(bestIdx)
      pairs.push({ orig, rev: revSlice[bestIdx] })
    }
  }
  return pairs
}

function alignChangedSentencePairs(original: string, revised: string): AlignedPair[] {
  if (original === revised) return []
  const origSents = splitSentences(original)
  const revSents = splitSentences(revised)
  if (origSents.length === 0 || revSents.length === 0) return []
  if (origSents.length === revSents.length) {
    return pairSmallWindowSentences(origSents, revSents)
  }

  // 句数不等时先剥离完全相同的句级前后缀，再按精确锚点分块对齐，杜绝把整段扩写/删句与单句错配
  let prefix = 0
  while (prefix < origSents.length && prefix < revSents.length && origSents[prefix] === revSents[prefix]) {
    prefix += 1
  }
  let origEnd = origSents.length
  let revEnd = revSents.length
  while (origEnd > prefix && revEnd > prefix && origSents[origEnd - 1] === revSents[revEnd - 1]) {
    origEnd -= 1
    revEnd -= 1
  }
  const origMid = origSents.slice(prefix, origEnd)
  const revMid = revSents.slice(prefix, revEnd)
  if (origMid.length === 0 || revMid.length === 0) return []

  const revIndexByText = new Map<string, number[]>()
  for (let j = 0; j < revMid.length; j += 1) {
    const list = revIndexByText.get(revMid[j])
    if (list) list.push(j)
    else revIndexByText.set(revMid[j], [j])
  }

  const pairs: AlignedPair[] = []
  let oCursor = 0
  let rCursor = 0
  for (let i = 0; i < origMid.length; i += 1) {
    const positions = revIndexByText.get(origMid[i])
    const matchJ = positions?.find((pos) => pos >= rCursor)
    if (matchJ !== undefined) {
      pairs.push(...pairSmallWindowSentences(origMid.slice(oCursor, i), revMid.slice(rCursor, matchJ)))
      oCursor = i + 1
      rCursor = matchJ + 1
    }
  }
  pairs.push(...pairSmallWindowSentences(origMid.slice(oCursor), revMid.slice(rCursor)))
  return pairs
}

const SAFE_NEGATION_COMPOUNDS_RE =
  /毫无疑问|毫无疑义|毋庸置疑|无庸置疑|无可置疑|不容置疑|不言而喻|不言自明|不言而明|不可否认|无可否认|不难看出|不难发现|不难想象|不难理解|不得不说|无一例外|不可思议|不可小觑|不容忽视|不容小觑|不可或缺|不可避免|无可厚非|不得不|不能不|无不|并非没有|不是没有|不过|不仅|不但|不管|无论|不论|不禁|不知不觉|不由自主|不由得|不免|不料|不错|不必说|不计其数|不胜枚举|不以为然|不动声色|毫不在意|无所谓|无妨|无关紧要|不安|不满|不甘|不舍|不适|不幸|不妙|不解|不屑|不忍|不快|不平|不宁|不祥|不断|不停|不绝|不休|不迭|不凡|不俗|不屈|不懈|不善|不菲|不济|不羁|不朽|不逊|不肖|不轨|不齿|不时|不日|不久|不觉|不意|不啻|不外乎|不慌不忙|不知所措|不约而同|不置可否|不可收拾|不可开交|不胫而走|不期而遇|不谋而合|无声|无形|无尽|无边|无穷|无端|无奈|无力|无助|无神|无措|无聊|无语|无言|无意|无心|无辜|无恙|无暇|无瑕|无双|无比|无奇|无愧|无碍|无敌|无畏|无虞|无忧|无虑|无价|无私|无常|无名|无涯|无垠|无际|无非|无独有偶|无影无踪|无精打采|无微不至|无可奈何|无动于衷|无济于事|无所适从|无所畏惧|无孔不入|未婚妻|未婚夫|未成年|未尝|未央|未几|未遂|未审|未定|未知|未完|未果|未来|未必|未免|非常|非但|非同|非凡|是非|非议|非难|非分|非礼|沉没|淹没|没落|埋没|没收|出没|吞没|覆没|隐没|泯没|微不可察|深不可测|密不透风|目不转睛|一言不发|一尘不染|纹丝不动/g

const CONTRASTIVE_NOT_BUT_RE = /(?:并非|不是)[^，。；！？]{1,24}[，,]\s*(?:而是|却)/
const CONTRASTIVE_IS_NOT_RE = /是[^，。；！？]{1,24}[，,]\s*(?:而非|而不是|并非)/

const DOUBLE_NEG_EQUIV_RE = /不得不|不能不|非[^，。；]{1,12}不可/
const OBLIGATION_POS_RE = /只得|只能|必须|只好|只好硬着头皮/

const STRONG_NEGATION_RE =
  /绝不|决不|从未|并未|毫无|并无|并非|绝非|没有|不曾|不再|不得|不可|不能|不要|不敢|不肯|不愿|不会|不是|未曾|未能|尚未|没|未|非|无|不/g

function countEffectiveNegations(sentence: string): number {
  const cleaned = sentence.replace(SAFE_NEGATION_COMPOUNDS_RE, "")
  const matches = cleaned.match(STRONG_NEGATION_RE)
  return matches ? matches.length : 0
}

function isSafeNegationRewrite(orig: string, rev: string): boolean {
  const origContrast = CONTRASTIVE_NOT_BUT_RE.test(orig) || CONTRASTIVE_IS_NOT_RE.test(orig)
  const revContrast = CONTRASTIVE_NOT_BUT_RE.test(rev) || CONTRASTIVE_IS_NOT_RE.test(rev)
  if (origContrast && revContrast) return true
  if (DOUBLE_NEG_EQUIV_RE.test(orig) && OBLIGATION_POS_RE.test(rev)) return true
  if (OBLIGATION_POS_RE.test(orig) && DOUBLE_NEG_EQUIV_RE.test(rev)) return true
  return false
}

/**
 * 过滤掉「整段背景分句被纯粹删除或新增，且保留分句原封不动」的情形：
 * 例如「老周已不在人世，林远与陈默推门。」→「林远与陈默推门。」属于删除整条背景分句，
 * 而非对同一谓词的否定极性翻转。
 */
function isPureIndependentClauseDeletionOrInsertion(orig: string, rev: string): boolean {
  const diffs = fastDiff(orig, rev)
  let hasDelete = false
  let hasInsert = false
  let nonEqualChunks = 0
  let singleDelta = ""
  for (const [op, chunk] of diffs) {
    if (op === fastDiff.DELETE) {
      hasDelete = true
      nonEqualChunks += 1
      singleDelta = chunk
    } else if (op === fastDiff.INSERT) {
      hasInsert = true
      nonEqualChunks += 1
      singleDelta = chunk
    }
  }
  if (hasDelete && hasInsert) return false
  if (nonEqualChunks !== 1) return false
  return /[，,、；;]$/.test(singleDelta.trim()) || /^[，,、；;]/.test(singleDelta.trim())
}

function checkNegationFlipped(pair: AlignedPair): PreservationViolation | null {
  if (isSafeNegationRewrite(pair.orig, pair.rev)) return null
  if (isPureIndependentClauseDeletionOrInsertion(pair.orig, pair.rev)) return null
  const origCount = countEffectiveNegations(pair.orig)
  const revCount = countEffectiveNegations(pair.rev)
  if (origCount % 2 !== revCount % 2) {
    return {
      kind: "negation_flipped",
      severity: "p0_block",
      originalSegment: pair.orig,
      revisedSegment: pair.rev,
      detail: `否定极性发生翻转（原文否定词 ${origCount} 处 -> 改写后 ${revCount} 处）`,
    }
  }
  return null
}

function checkConditionAltered(pair: AlignedPair): PreservationViolation | null {
  const hasSufficient = (s: string) => /只要/.test(s)
  const hasNecessary = (s: string) => /只有|唯有|除非/.test(s)
  const hasElse = (s: string) => /否则|不然/.test(s)
  const hasHypo = (s: string) => /如果|假如|倘若|若是|要是/.test(s)

  if (hasSufficient(pair.orig) && hasNecessary(pair.rev) && !hasSufficient(pair.rev)) {
    return {
      kind: "condition_altered",
      severity: "p1_warn",
      originalSegment: pair.orig,
      revisedSegment: pair.rev,
      detail: "充分条件（只要）被篡改为必要条件（只有/除非）",
    }
  }
  if (hasNecessary(pair.orig) && hasSufficient(pair.rev) && !hasNecessary(pair.rev)) {
    return {
      kind: "condition_altered",
      severity: "p1_warn",
      originalSegment: pair.orig,
      revisedSegment: pair.rev,
      detail: "必要条件（只有/除非）被篡改为充分条件（只要）",
    }
  }
  if ((hasNecessary(pair.orig) && !hasNecessary(pair.rev)) || (hasElse(pair.orig) && !hasElse(pair.rev))) {
    return {
      kind: "condition_altered",
      severity: "p1_warn",
      originalSegment: pair.orig,
      revisedSegment: pair.rev,
      detail: "条件/反面后果限定词（除非/只有/否则）在改写中丢失",
    }
  }
  if (hasHypo(pair.orig) && !hasHypo(pair.rev) && !hasNecessary(pair.rev) && !hasSufficient(pair.rev)) {
    return {
      kind: "condition_altered",
      severity: "p1_warn",
      originalSegment: pair.orig,
      revisedSegment: pair.rev,
      detail: "假设条件句（如果/假如/若是）被改写为无条件陈述",
    }
  }
  return null
}

type BoundKind = "lower" | "upper" | "exact"

function detectBoundKinds(text: string): Set<BoundKind> {
  const set = new Set<BoundKind>()
  if (/至少|最少|以上|超过|多于|高于|不止/.test(text)) set.add("lower")
  if (/至多|最多|以下|不足|少于|低于|以内|不超过/.test(text)) set.add("upper")
  if (/仅仅|仅剩|仅存|仅有|恰好|正好|仅(?=[一二两三四五六七八九十百千万\d])/.test(text)) set.add("exact")
  return set
}

const NUM_UNIT_RE =
  /(\d+(?:\.\d+)?|[零一二两三四五六七八九十百千万]+)(两|斤|丈|尺|寸|里|步|年|月|日|天|时辰|刻|次|遍|剑|招|枚|颗|张|件|名|位|人|成|倍|%|米|公里|小时|分钟|秒)/g

function extractNumberUnits(text: string): Array<{ num: string; unit: string }> {
  const out: Array<{ num: string; unit: string }> = []
  let m: RegExpExecArray | null
  const re = new RegExp(NUM_UNIT_RE.source, "g")
  while ((m = re.exec(text)) !== null) {
    out.push({ num: m[1], unit: m[2] })
  }
  return out
}

function checkLimitOrUnitChanged(pair: AlignedPair): PreservationViolation | null {
  const origBounds = detectBoundKinds(pair.orig)
  const revBounds = detectBoundKinds(pair.rev)
  if (origBounds.size > 0) {
    for (const kind of origBounds) {
      if (!revBounds.has(kind)) {
        return {
          kind: "limit_or_unit_changed",
          severity: "p1_warn",
          originalSegment: pair.orig,
          revisedSegment: pair.rev,
          detail: `数量边界限定词（${kind}）被修改或丢失`,
        }
      }
    }
  }
  const origUnits = extractNumberUnits(pair.orig)
  const revUnits = extractNumberUnits(pair.rev)
  for (const ou of origUnits) {
    const sameNum = revUnits.filter((ru) => ru.num === ou.num)
    if (sameNum.length > 0 && !sameNum.some((ru) => ru.unit === ou.unit)) {
      return {
        kind: "limit_or_unit_changed",
        severity: "p1_warn",
        originalSegment: pair.orig,
        revisedSegment: pair.rev,
        detail: `同数字量词单位发生变更（${ou.num}${ou.unit} -> ${sameNum[0].num}${sameNum[0].unit}）`,
      }
    }
  }
  return null
}

const DIRECTED_ACTIVE_MARKERS =
  /(?:把|将|对|向|给|朝|刺中|刺穿|刺向|刺伤|刺死|杀|斩|击中|击倒|击伤|击退|打中|打伤|打倒|劈中|射中|踢中|救了|救下|递给|交给|送给|赠给|推开|拉住|抓住|按住|拦住|挡住|背叛|陷害|护住|逼退|追上|告诉|质问|斥责)/
const PASSIVE_MARKER = /被/

function extractActorRolePair(
  sentence: string,
  names: readonly string[],
): { agent: string; patient: string } | null {
  const hits: Array<{ name: string; index: number }> = []
  for (const name of names) {
    const idx = sentence.indexOf(name)
    if (idx >= 0) hits.push({ name, index: idx })
  }
  if (hits.length < 2) return null
  hits.sort((a, b) => a.index - b.index)
  const first = hits[0]
  const second = hits.find((h) => h.name !== first.name && h.index >= first.index + first.name.length)
  if (!second) return null

  const between = sentence.slice(first.index + first.name.length, second.index)
  if (PASSIVE_MARKER.test(between)) {
    // 被动语态：「受事 被 施事 动作」
    return { agent: second.name, patient: first.name }
  }
  const afterSecond = sentence.slice(second.index + second.name.length)
  if (DIRECTED_ACTIVE_MARKERS.test(between) || (/把|将/.test(between) && afterSecond.length > 0)) {
    return { agent: first.name, patient: second.name }
  }
  return null
}

function checkActorRoleSwapped(
  pair: AlignedPair,
  characterNames: readonly string[],
): PreservationViolation | null {
  if (characterNames.length < 2) return null
  const origRole = extractActorRolePair(pair.orig, characterNames)
  const revRole = extractActorRolePair(pair.rev, characterNames)
  if (!origRole || !revRole) return null
  if (origRole.agent === revRole.patient && origRole.patient === revRole.agent) {
    return {
      kind: "actor_role_swapped",
      severity: "p0_block",
      originalSegment: pair.orig,
      revisedSegment: pair.rev,
      detail: `角色施受主客位互换（原文：${origRole.agent} -> ${origRole.patient}；改写后：${revRole.agent} -> ${revRole.patient}）`,
    }
  }
  return null
}

const DIALOGUE_QUOTE_TEST_RE = /[“「『"]/
// 排除“知道/官道/道理/剑道/修道/街道/通道/味道/难道/步道/霸道/魔道/正道”等非对话复合词误触裸“道”
const NON_SPEECH_DAO_PREFIX_CHARS =
  "知官剑修街通味难步霸魔正山大小天地人鬼公厚老贫轨管渠报劲力航河水甬栈古暗密驿要邪外旁血茶花书医武丹阵符魂神仙妖佛儒商世家门宗同绕改借让挡开过上下中内外前后左右远近长短窄宽弯直横斜岔一二两三四五六七八九十百千万几数每各此彼何哪那这其之的"
const SPEAKER_VERB_RE = new RegExp(
  `(?:(?:低声|沉声|轻声|冷声|冷冷|缓缓|急声|喃喃|淡淡|冷笑|苦笑|微笑|轻笑|大笑|大喝|怒喝|暴喝|厉喝|沉吟|叹息|哽咽|咬牙|摇头|点头|开口|反问|追问|轻叹|长叹|低叹|喝|喊|叫|笑|叹|问|答|说|骂|怒|哼|斥|劝|催|应|回|接|补|续)道(?![理具袍观心侣行长士法术统德义路途])[：:]?|(?:低声|沉声|轻声|冷声|冷冷|缓缓|急声|喃喃)?(?:说道|问道|答道|喊道|叫道|喝道|叹道|说|问|答|喊|叫|喝|低语|冷笑|苦笑|微笑)(?:着)?[：:]|(?<![${NON_SPEECH_DAO_PREFIX_CHARS}])道[：:])`,
)

function extractDialogueSpeaker(sentence: string, characterNames: readonly string[]): string | null {
  if (!DIALOGUE_QUOTE_TEST_RE.test(sentence)) return null
  const outsideQuotes = sentence.replace(/[“][^”]*[”]|[「][^」]*[」]|[『][^』]*[』]|"[^"]*"/g, " ")
  for (const name of characterNames) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const re = new RegExp(`${escaped}[^。！？\\n]{0,12}${SPEAKER_VERB_RE.source}`)
    if (re.test(outsideQuotes)) return name
  }
  return null
}

function checkAttributionChanged(
  pair: AlignedPair,
  characterNames: readonly string[],
): PreservationViolation | null {
  if (characterNames.length < 2) return null
  const origSpeaker = extractDialogueSpeaker(pair.orig, characterNames)
  const revSpeaker = extractDialogueSpeaker(pair.rev, characterNames)
  if (origSpeaker && revSpeaker && origSpeaker !== revSpeaker) {
    return {
      kind: "attribution_changed",
      severity: "p0_block",
      originalSegment: pair.orig,
      revisedSegment: pair.rev,
      detail: `对话归属说话人被替换（原文：${origSpeaker} -> 改写后：${revSpeaker}）`,
    }
  }
  return null
}

const CN_DIGITS: Readonly<Record<string, number>> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
}
const CN_UNITS: Readonly<Record<string, number>> = { 十: 10, 百: 100, 千: 1000, 万: 10000 }

function parseChineseNumeral(raw: string): number | null {
  if (/^\d+(?:\.\d+)?$/.test(raw)) return Number(raw)
  let total = 0
  let section = 0
  let number = 0
  let matched = false
  for (const ch of raw) {
    if (ch in CN_DIGITS) {
      number = CN_DIGITS[ch]
      matched = true
    } else if (ch in CN_UNITS) {
      const unit = CN_UNITS[ch]
      matched = true
      if (unit === 10000) {
        section = (section + number) * unit
        total += section
        section = 0
        number = 0
      } else {
        section += (number === 0 && unit === 10 ? 1 : number) * unit
        number = 0
      }
    }
  }
  return matched ? total + section + number : null
}

function extractNormalizedFigures(text: string): number[] {
  const out: number[] = []
  const re = /\d+(?:\.\d+)?|[一二两三四五六七八九十百千万]+/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const val = parseChineseNumeral(m[0])
    if (val !== null && Number.isFinite(val)) out.push(val)
  }
  return out
}

function checkFiguresSwappedAcrossPairs(pairs: readonly AlignedPair[]): PreservationViolation[] {
  if (pairs.length < 2) return []
  const diffs = pairs.map((pair) => {
    const origNums = extractNormalizedFigures(pair.orig)
    const revNums = extractNormalizedFigures(pair.rev)
    const lost = origNums.filter((n) => !revNums.includes(n))
    const gained = revNums.filter((n) => !origNums.includes(n))
    return { pair, lost, gained }
  })
  const violations: PreservationViolation[] = []
  for (let i = 0; i < diffs.length; i += 1) {
    const a = diffs[i]
    if (a.lost.length === 0 || a.gained.length === 0) continue
    for (let j = i + 1; j < diffs.length; j += 1) {
      const b = diffs[j]
      const swappedX = a.lost.find((x) => b.gained.includes(x))
      const swappedY = a.gained.find((y) => b.lost.includes(y))
      if (swappedX !== undefined && swappedY !== undefined && swappedX !== swappedY) {
        violations.push({
          kind: "figures_swapped",
          severity: "p1_warn",
          originalSegment: `${a.pair.orig} / ${b.pair.orig}`,
          revisedSegment: `${a.pair.rev} / ${b.pair.rev}`,
          detail: `数字跨句互换（${swappedX} <-> ${swappedY}）`,
        })
      }
    }
  }
  return violations
}

/**
 * 确定性检查反 AI 改写前后的语义保真度（零 LLM）。
 * 命中 `p0_block`（极性翻转 / 施受互换 / 归属替换）时 `hasP0Block = true`，供 Stage 6 P0 门控硬阻断回滚。
 */
export function checkSemanticPreservation(
  original: string,
  revised: string,
  options?: SemanticPreservationOptions,
): SemanticPreservationResult {
  const pairs = alignChangedSentencePairs(original, revised)
  if (pairs.length === 0) {
    return { passed: true, hasP0Block: false, violations: [] }
  }
  const characterNames = [
    ...new Set(
      (options?.characterNames ?? [])
        .map((n) => n.trim())
        .filter((n) => n.length >= 2),
    ),
  ].sort((a, b) => b.length - a.length)

  const violations: PreservationViolation[] = []
  for (const pair of pairs) {
    const neg = checkNegationFlipped(pair)
    if (neg) violations.push(neg)
    const cond = checkConditionAltered(pair)
    if (cond) violations.push(cond)
    const limit = checkLimitOrUnitChanged(pair)
    if (limit) violations.push(limit)
    const actor = checkActorRoleSwapped(pair, characterNames)
    if (actor) violations.push(actor)
    const attr = checkAttributionChanged(pair, characterNames)
    if (attr) violations.push(attr)
  }
  violations.push(...checkFiguresSwappedAcrossPairs(pairs))

  const hasP0Block = violations.some((v) => v.severity === "p0_block")
  return {
    passed: violations.length === 0,
    hasP0Block,
    violations,
  }
}
