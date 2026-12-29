/**
 * R-inkos-8 (24→25 审计落地): BookRules — 书籍治理约束模型.
 *
 * 架构需求参考（独立洁净室设计实现，未复制上游源码）：reference/inkos packages/core/src/models/book-rules.ts
 * （protagonist.personalityLock/behavioralConstraints、genreLock、
 * prohibitions、eraConstraints、fanficMode、allowedDeviations 等）。
 * 25 号审计三模型盲区扫描第一名（hy3 value 9：Niko Buddy 零命中）。
 *
 * 定位：书籍级统一约束（题材锁/人设锁/禁止项/时代约束/允许偏差白名单），
 * 供写作前预检（plot-forecast 同层）与审稿门控引用。确定性纯函数：
 * prohibitions/genreLock.forbidden 为词面级检测（确定性），人设锁等语义
 * 维度仅做结构治理（存在性/非空），不伪造语义判断。
 * 不构成第二真源（A23）：BookRules 是治理约束声明，权威事实仍在
 * Truth Files/.novel 体系。
 */

export interface ProtagonistRule {
  name: string
  /** 人设性格锁（语义约束声明；供 prompt 注入，不做词面检测）。 */
  personalityLock: string[]
  /** 行为硬约束（语义约束声明）。 */
  behavioralConstraints: string[]
}

export interface GenreLock {
  primary: string
  /** 题材禁止元素（词面级确定性检测）。 */
  forbidden: string[]
}

export interface EraConstraints {
  enabled: boolean
  /** 时代限定词（词面级检测：禁出现晚于时代的元素词）。 */
  anachronismTerms: string[]
  period?: string
  region?: string
  /** 时代违禁词执罚级别：默认 "warn"（向后兼容）；设为 "error" 时触发 P0 阻断。 */
  severity?: "error" | "warn"
  /** 上下文窗口豁免短语（命中点 ±24 字内出现任一短语时放行，防全局穿透）。 */
  exemptContexts?: string[]
}

export interface BookRules extends WaveABookRulesFields, WaveCBookRulesFields {
  version: string
  protagonist?: ProtagonistRule
  genreLock?: GenreLock
  eraConstraints?: EraConstraints
  /** 全书禁止项（词面级确定性检测）。 */
  prohibitions: string[]
  /** 允许偏差白名单：命中禁止项但属于显式豁免的短语。 */
  allowedDeviations: string[]
  fanficMode?: "canon" | "au" | "ooc" | "cp"
  /** v1.1 可选同人策略扩展（向后兼容 v1.0，缺省按默认策略处理）。 */
  canonLockNames?: string[]
  auDeviations?: string[]
  oocMarkers?: string[]
  pairing?: [string, string] | null
  /** W2-4 可选分阶段创作红线（按章节区间生效，向后兼容 v1.0/v1.1）。 */
  stagedProhibitions?: StagedProhibitionRule[]
}

// ── 64 号实施（63 号共识 §6 P0-3）：同人四模式语义 ──

/** 同人四模式（与 BookRules.fanficMode 同构）。 */
export type FanficMode = "canon" | "au" | "ooc" | "cp"

/**
 * 同人写作策略（从 BookRules 派生，供 validateFanficChapter 与 prompt 注入）。
 * - canon：禁止把 canonLockNames 写成新身份（正典名册锁）；
 * - au：auDeviations 声明式并入 allowedDeviations（设定分叉白名单）；
 * - ooc：撞 personalityLock 必须显式 oocMarkers 标记；
 * - cp：pairing 双方必须都出现在文本（缺一方 → warn）。
 */
export interface FanficPolicy {
  mode: FanficMode
  canonLockNames: string[]
  auDeviations: string[]
  oocMarkers: string[]
  pairing: [string, string] | null
}

const DEFAULT_OOC_MARKERS = ["(OOC)", "（OOC）", "【OOC】", "(ooc)", "[OOC]"]

export function fanficPolicyFromRules(rules: BookRules): FanficPolicy {
  const canonLockNames = Array.isArray(rules.canonLockNames)
    ? rules.canonLockNames.map((s) => s.trim()).filter(Boolean)
    : []
  const auDeviations = Array.isArray(rules.auDeviations)
    ? rules.auDeviations.map((s) => s.trim()).filter(Boolean)
    : []
  const customOoc = Array.isArray(rules.oocMarkers)
    ? rules.oocMarkers.map((s) => s.trim()).filter(Boolean)
    : []
  const pairing: [string, string] | null =
    Array.isArray(rules.pairing)
    && rules.pairing.length === 2
    && typeof rules.pairing[0] === "string"
    && typeof rules.pairing[1] === "string"
    && rules.pairing[0].trim().length > 0
    && rules.pairing[1].trim().length > 0
      ? [rules.pairing[0].trim(), rules.pairing[1].trim()]
      : null
  return {
    mode: rules.fanficMode ?? "canon",
    canonLockNames,
    auDeviations,
    oocMarkers: customOoc.length > 0 ? customOoc : [...DEFAULT_OOC_MARKERS],
    pairing,
  }
}

const PERSONALITY_NEGATION_RE = /(?:不再|不是|从未|并非|并不|毫不|绝不|丝毫不|完全不|再也不|拒绝|摒弃|抛弃|失去|毫无|全无|违背|打破|不再像)/
const PERSONALITY_OOC_SUFFIX_RE = /(?:不住|不了|不成|失控|崩坏|反常|一反常态)/
const PROTAGONIST_EXPLICIT_OOC_RE = /(?:一反常态|性格大变|性情大变|完全不像(?:往常|平日|平时)|反常地|彻底崩坏)/

/** 句内局部窗口（±40 字）检测性格锁是否遭到否定改写或 OOC 偏离，避免跨千字全文共现误杀。 */
function hasLocalPersonalityContradiction(
  text: string,
  lock: string,
  includeOocCues: boolean,
): boolean {
  const cleanLock = lock.trim()
  if (!cleanLock) return false
  for (const sentence of text.split(/[。！？!?\r\n]+/)) {
    let from = 0
    while (from <= sentence.length) {
      const at = sentence.indexOf(cleanLock, from)
      if (at === -1) break
      const win = sentence.slice(Math.max(0, at - 40), Math.min(sentence.length, at + cleanLock.length + 40))
      if (PERSONALITY_NEGATION_RE.test(win)) return true
      if (includeOocCues && PERSONALITY_OOC_SUFFIX_RE.test(win)) return true
      from = at + cleanLock.length
    }
  }
  return false
}

/** 检测主角是否在同一句内出现显式 OOC 偏离表述（用于未直接点出性格锁词本身时的 OOC 兜底检测）。 */
function hasLocalProtagonistExplicitOoc(text: string, protagonistName: string): boolean {
  const name = protagonistName.trim()
  if (!name) return false
  for (const sentence of text.split(/[。！？!?\r\n]+/)) {
    if (sentence.includes(name) && PROTAGONIST_EXPLICIT_OOC_RE.test(sentence)) {
      return true
    }
  }
  return false
}

/**
 * 同人章节校验（四模式确定性规则；内部先跑词面校验，再叠加模式规则）。
 * fanfic_canon_lock：canon 模式下在性格锁所在同句局部窗口内出现否定改写。
 * fanfic_ooc_unmarked：ooc 模式下出现性格锁偏离/否定或主角显式 OOC 且全文无标记。
 * fanfic_cp_missing_pair：cp 模式下配对缺一方（warn 不 violate）。
 */
export function validateFanficChapter(
  rules: BookRules,
  text: string,
  appearingNames: string[],
  chapterNumber?: number,
): BookRulesValidation {
  const policy = fanficPolicyFromRules(rules)
  const findings: RuleFinding[] = []

  if (policy.mode === "canon" && rules.protagonist) {
    for (const lock of rules.protagonist.personalityLock) {
      if (hasLocalPersonalityContradiction(text, lock, false)) {
        findings.push({
          code: "fanfic_canon_lock",
          term: lock,
          severity: "error",
          message: `canon 模式：正典人设锁「${lock}」被否定改写`,
        })
      }
    }
  }

  if (policy.mode === "ooc" && rules.protagonist) {
    const hasMarker = policy.oocMarkers.some((m) => text.includes(m))
    if (!hasMarker) {
      let flagged = false
      for (const lock of rules.protagonist.personalityLock) {
        if (hasLocalPersonalityContradiction(text, lock, true)) {
          findings.push({
            code: "fanfic_ooc_unmarked",
            term: lock,
            severity: "error",
            message: `ooc 模式：性格锁「${lock}」出现偏离但无 OOC 标记`,
          })
          flagged = true
          break
        }
      }
      if (
        !flagged
        && rules.protagonist.personalityLock.length > 0
        && hasLocalProtagonistExplicitOoc(text, rules.protagonist.name)
      ) {
        const primaryLock = rules.protagonist.personalityLock[0]
        findings.push({
          code: "fanfic_ooc_unmarked",
          term: primaryLock,
          severity: "error",
          message: `ooc 模式：主角出现显式 OOC 偏离但无 OOC 标记`,
        })
      }
    }
  }

  if (policy.mode === "cp") {
    // 未配置配对时不判定（由 fanfic-canon-import 或 BookRules v1.1 pairing 提供）
    if (policy.pairing) {
      const [a, b] = policy.pairing
      const hasA = appearingNames.some((n) => n.includes(a) || a.includes(n))
      const hasB = appearingNames.some((n) => n.includes(b) || b.includes(n))
      if (!hasA || !hasB) {
        findings.push({
          code: "fanfic_cp_missing_pair",
          term: `${a}/${b}`,
          severity: "warn",
          message: `cp 模式：本组未同时出现 ${a} 与 ${b}`,
        })
      }
    }
  }

  const base = validateAgainstBookRules(bookRulesWithAuDeviations(rules), text, chapterNumber)
  return {
    findings: [...base.findings, ...findings],
    verdict: findings.some((f) => f.severity === "error") || base.verdict === "violate"
      ? "violate"
      : "comply",
  }
}

export const EMPTY_BOOK_RULES: BookRules = {
  version: "1.0",
  prohibitions: [],
  allowedDeviations: [],
}

export interface RuleFinding {
  code:
    | "prohibition_hit"
    | "genre_forbidden_hit"
    | "era_anachronism_hit"
    | "fanfic_canon_lock"
    | "fanfic_ooc_unmarked"
    | "fanfic_cp_missing_pair"
    | "purge_term_hit"
    | "spoiler_guard_hit"
    | "ascii_digits_forbidden_hit"
    | "em_dash_forbidden_hit"
    | "ellipsis_forbidden_hit"
  /** 命中的约束词。 */
  term: string
  severity: "error" | "warn"
  message: string
}

export interface BookRulesValidation {
  findings: RuleFinding[]
  /** error 存在 → violate（需修改或显式豁免）；否则 comply。 */
  verdict: "comply" | "violate"
}

/**
 * 64 号实施（P0-3）：AU 模式自动白名单并入——auDeviations 并入
 * allowedDeviations 后再跑词面检测（人设锁仍生效）。纯函数不修改入参。
 */
export function bookRulesWithAuDeviations(rules: BookRules): BookRules {
  if (rules.fanficMode !== "au") return rules
  const policy = fanficPolicyFromRules(rules)
  const merged = new Set([...rules.allowedDeviations, ...policy.auDeviations])
  return { ...rules, allowedDeviations: [...merged] }
}

function countOccurrences(text: string, term: string): number {
  if (term === "") return 0
  let count = 0
  let from = 0
  for (;;) {
    const at = text.indexOf(term, from)
    if (at === -1) break
    count++
    from = at + term.length
  }
  return count
}

const EXPLICIT_DEVIATION_PREFIX_RE = /^(?:允许|豁免|放行|例外|保留)(?:出现|使用)?[：:\s]*/

/** 判断 text 中位于 at 处的 hitTerm 命中是否落在某条 allowedDeviation 完整跨度内，或匹配显式豁免声明（如「允许系统面板」）。 */
function isOccurrenceCoveredByDeviation(
  text: string,
  at: number,
  hitTerm: string,
  allowedDeviations: readonly string[],
): boolean {
  for (const raw of allowedDeviations) {
    const d = raw.trim()
    if (!d) continue
    if (hitTerm.includes(d)) return true
    if (EXPLICIT_DEVIATION_PREFIX_RE.test(d)) {
      const target = d.replace(EXPLICIT_DEVIATION_PREFIX_RE, "").trim()
      if (target && target === hitTerm) return true
    }
    if (!d.includes(hitTerm)) continue
    let offset = d.indexOf(hitTerm)
    while (offset !== -1) {
      const start = at - offset
      if (start >= 0 && text.startsWith(d, start)) return true
      offset = d.indexOf(hitTerm, offset + 1)
    }
  }
  return false
}

/** 位置级白名单检查：仅当 text 中每一次 hitTerm 命中均被 allowedDeviations 覆盖时才豁免，防止局部白名单全局穿透。 */
function isDeviationAllowed(
  text: string,
  hitTerm: string,
  allowedDeviations: readonly string[],
): boolean {
  if (!hitTerm || allowedDeviations.length === 0) return false
  let from = 0
  let seen = false
  while (from <= text.length) {
    const at = text.indexOf(hitTerm, from)
    if (at === -1) break
    seen = true
    if (!isOccurrenceCoveredByDeviation(text, at, hitTerm, allowedDeviations)) {
      return false
    }
    from = at + hitTerm.length
  }
  return seen
}

/**
 * Issue #75：传统古汉语成语与前现代固定表达白名单（绝非现代穿越元素）。
 *
 * 仅作用于 `eraConstraints.anachronismTerms`（`era_anachronism_hit`）的误判防护：
 * 1) 若项目书规误将此类古白话成语填入 `anachronismTerms`，不将其误报为 P0「疑似穿越元素」；
 * 2) 若短穿越词（≤2 字，如「利」「云」「电」）仅落在这类成语内部（如「连本带利」「声震云霄」「电光火石」），
 *    不产生子串误杀。
 * 注：若作者确需全书禁用某熟语作为文风约束，仍可通过 `prohibitions` 生效，不受本白名单影响。
 */
const CLASSICAL_IDIOM_NON_ANACHRONISM_TERMS: ReadonlySet<string> = new Set([
  "连本带利",
  "声震云霄",
  "响彻云霄",
  "直冲云霄",
  "天理难容",
  "自寻死路",
  "不寒而栗",
  "魂飞魄散",
  "灰飞烟灭",
  "化为齑粉",
  "心头一凛",
  "目光如炬",
  "声如洪钟",
  "声震寰宇",
  "威震四海",
  "雷霆万钧",
  "风驰电掣",
  "电光火石",
  "电光石火",
  "雷鸣电闪",
  "电闪雷鸣",
  "翻云覆雨",
  "风起云涌",
  "青云直上",
  "风云变幻",
  "云开雾散",
  "一本万利",
  "坐收渔利",
  "利欲熏心",
  "无往不利",
  "利刃出鞘",
  "闪电",
  "雷电",
  "雷电交加",
])

const SINGLE_CJK_CHAR_RE = /^[\u4e00-\u9fff]$/

/** 判定词条是否属于传统古汉语成语/前现代自然词汇（非现代穿越元素）。 */
function isClassicalIdiomNonAnachronism(term: string): boolean {
  return CLASSICAL_IDIOM_NON_ANACHRONISM_TERMS.has(term.trim())
}

/** 判定短词（≤2 字）在 `start` 处的命中是否仅位于传统古汉语成语内部（防子串误杀）。 */
function isEmbeddedInClassicalIdiom(text: string, start: number, term: string): boolean {
  if (term.length === 0 || term.length > 2) return false
  for (const idiom of CLASSICAL_IDIOM_NON_ANACHRONISM_TERMS) {
    if (idiom.length <= term.length) continue
    let idx = idiom.indexOf(term)
    while (idx !== -1) {
      const idiomStart = start - idx
      if (idiomStart >= 0 && text.startsWith(idiom, idiomStart)) {
        return true
      }
      idx = idiom.indexOf(term, idx + 1)
    }
  }
  return false
}

function isExemptByContextWindow(
  text: string,
  at: number,
  termLength: number,
  exemptContexts: readonly string[] | undefined,
  radius: number,
): boolean {
  if (!exemptContexts || exemptContexts.length === 0) return false
  const win = text.slice(Math.max(0, at - radius), Math.min(text.length, at + termLength + radius))
  return exemptContexts.some((phrase) => {
    const clean = phrase.trim()
    return clean.length > 0 && win.includes(clean)
  })
}

/** 时代穿越词豁免检测：逐次命中校验古汉语成语、±radius 上下文豁免短语及位置级 allowedDeviations。 */
function hasNonExemptAnachronismOccurrence(
  text: string,
  term: string,
  exemptContexts?: readonly string[],
  allowedDeviations: readonly string[] = [],
  radius = 24,
): boolean {
  if (term === "") return false
  let from = 0
  while (from <= text.length) {
    const at = text.indexOf(term, from)
    if (at === -1) return false
    const covered =
      isEmbeddedInClassicalIdiom(text, at, term)
      || isExemptByContextWindow(text, at, term.length, exemptContexts, radius)
      || isOccurrenceCoveredByDeviation(text, at, term, allowedDeviations)
    if (covered) {
      from = at + term.length
      continue
    }
    return true
  }
  return false
}

/**
 * 结构校验 + 词面级约束检测。确定性：相同输入必产生相同输出。
 * findings 顺序：prohibitions（输入序）→ genreLock.forbidden（输入序）→
 * eraConstraints.anachronismTerms（输入序）；白名单豁免项不产出 finding。
 */
export function validateAgainstBookRules(
  rules: BookRules,
  text: string,
  chapterNumber?: number,
): BookRulesValidation {
  const findings: RuleFinding[] = []

  for (const p of rules.prohibitions) {
    if (countOccurrences(text, p) > 0 && !isDeviationAllowed(text, p, rules.allowedDeviations)) {
      findings.push({
        code: "prohibition_hit",
        term: p,
        severity: "error",
        message: `命中全书禁止项「${p}」`,
      })
    }
  }

  if (rules.genreLock) {
    for (const f of rules.genreLock.forbidden) {
      if (countOccurrences(text, f) > 0 && !isDeviationAllowed(text, f, rules.allowedDeviations)) {
        findings.push({
          code: "genre_forbidden_hit",
          term: f,
          severity: "error",
          message: `命中题材锁（${rules.genreLock.primary}）禁止元素「${f}」`,
        })
      }
    }
  }

  if (rules.eraConstraints?.enabled) {
    const baseEraSeverity = rules.eraConstraints.severity === "error" ? "error" : "warn"
    for (const t of rules.eraConstraints.anachronismTerms) {
      if (isClassicalIdiomNonAnachronism(t)) continue
      if (
        hasNonExemptAnachronismOccurrence(
          text,
          t,
          rules.eraConstraints.exemptContexts,
          rules.allowedDeviations,
        )
      ) {
        const isAmbiguousSingleCjk = SINGLE_CJK_CHAR_RE.test(t.trim())
        const eraSeverity = isAmbiguousSingleCjk ? "warn" : baseEraSeverity
        const suffix = isAmbiguousSingleCjk ? "（单字模糊命中，已降级为复核警告）" : ""
        findings.push({
          code: "era_anachronism_hit",
          term: t,
          severity: eraSeverity,
          message: `时代约束（${rules.eraConstraints.period ?? "未标注"}）：疑似穿越元素「${t}」${suffix}`,
        })
      }
    }
  }

  findings.push(...validateWaveCBookRulesChapter(rules, text, chapterNumber))

  return {
    findings,
    verdict: findings.some((f) => f.severity === "error") ? "violate" : "comply",
  }
}

/** 渲染治理规则为写作 prompt 片段（空规则返回 ""；传入 targetChapter 时按章节筛选分阶段红线）。 */
export function bookRulesToPromptFragment(rules: BookRules, targetChapter?: number): string {
  const lines: string[] = []
  if (rules.prohibitions.length > 0) {
    lines.push(`全书禁止项（违反即返稿）：${rules.prohibitions.join("、")}`)
  }
  if (rules.genreLock) {
    lines.push(
      `题材锁：${rules.genreLock.primary}${rules.genreLock.forbidden.length > 0 ? `；禁止元素：${rules.genreLock.forbidden.join("、")}` : ""}`,
    )
  }
  if (rules.protagonist) {
    const p = rules.protagonist
    if (p.personalityLock.length > 0) lines.push(`${p.name} 性格锁：${p.personalityLock.join("、")}`)
    if (p.behavioralConstraints.length > 0) lines.push(`${p.name} 行为约束：${p.behavioralConstraints.join("、")}`)
  }
  if (rules.eraConstraints?.enabled) {
    lines.push(
      `时代约束：${rules.eraConstraints.period ?? ""}${rules.eraConstraints.region ? `（${rules.eraConstraints.region}）` : ""}；禁出现：${rules.eraConstraints.anachronismTerms.join("、")}`,
    )
  }
  if (rules.fanficMode) {
    const policy = fanficPolicyFromRules(rules)
    lines.push(`同人模式：${rules.fanficMode}`)
    if (rules.fanficMode === "canon") {
      lines.push(`正典名册锁：${policy.canonLockNames.length > 0 ? policy.canonLockNames.join("、") : "全部既有角色"}——禁止改写成新身份`)
    } else if (rules.fanficMode === "au") {
      const deviations = policy.auDeviations
      lines.push(`AU 设定分叉（自动豁免）：${deviations.length > 0 ? deviations.join("、") : "需声明的分叉以【AU】标注"}`)
    } else if (rules.fanficMode === "ooc") {
      lines.push(`OOC 必须显式标注：${policy.oocMarkers.join(" 或 ")}`)
    } else if (rules.fanficMode === "cp") {
      lines.push(policy.pairing ? `CP 配对：${policy.pairing.join(" × ")}` : `CP 配对双方须同时出现（群像章不强制）`)
    }
  }
  if (rules.allowedDeviations.length > 0) {
    lines.push(`允许偏差白名单：${rules.allowedDeviations.join("、")}`)
  }
  lines.push(...stagedProhibitionsToPromptLines(rules.stagedProhibitions, targetChapter))
  lines.push(...waveABookRulesToPromptLines(rules))
  lines.push(...waveCBookRulesToPromptLines(rules, targetChapter))
  if (lines.length === 0) return ""
  return ["## 书籍治理规则（必须遵守）", ...lines.map((l) => `- ${l}`)].join("\n")
}

// ── 持久化（.novel/book-rules.json 原子 store，单一真源）──────────────
// 对齐 mechanical-gate.ts 与 state-bridge.ts 的既有读盘路径，
// 提供单一规范化函数与原子读写接口，零 LLM、Draft-first 治理层。
import { readFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { loadCharacterStates } from "../character/character-state"
import { createAtomicJsonStore, isDefaultMissingFileError } from "../projection-store"
import type { NovelReviewResult } from "../review/review-adapter"
import {
  attachNormalizedStagedProhibitions,
  stagedProhibitionsToPromptLines,
  validateStagedProhibitionsSchema,
  type StagedProhibitionRule,
} from "./book-rules-staged"
import {
  WAVE_A_BOOK_RULES_KEYS,
  WAVE_A_PUNCTUATION_POLICY_KEYS,
  attachNormalizedWaveABookRules,
  validateWaveABookRulesSchema,
  waveABookRulesToPromptLines,
  type WaveABookRulesFields,
} from "./book-rules-wave-a"
import {
  WAVE_C_BOOK_RULES_KEYS,
  WAVE_C_PARAGRAPH_RHYTHM_POLICY_KEYS,
  attachNormalizedWaveCBookRules,
  validateWaveCBookRulesChapter,
  validateWaveCBookRulesSchema,
  waveCBookRulesToPromptLines,
  type WaveCBookRulesFields,
} from "./book-rules-wave-c"

export const BOOK_RULES_FILE = ".novel/book-rules.json"
export const BOOK_RULES_SCHEMA_VERSION = "1.1"

export function bookRulesPath(projectPath: string): string {
  return `${normalizePath(projectPath).replace(/\/+$/, "")}/${BOOK_RULES_FILE}`
}

const bookRulesStore = createAtomicJsonStore<BookRules | null>("book-rules.json", () => null)

function normalizeStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== "string") continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

/** 将 JSON 反序列化的 book-rules 对象做防御性规范化；非对象返回 null。 */
export function normalizeBookRules(raw: unknown): BookRules | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>

  const rules: BookRules = {
    version: typeof obj.version === "string" && obj.version.trim() ? obj.version.trim() : "1.0",
    prohibitions: normalizeStringList(obj.prohibitions),
    allowedDeviations: normalizeStringList(obj.allowedDeviations),
  }

  if (obj.protagonist && typeof obj.protagonist === "object" && !Array.isArray(obj.protagonist)) {
    const p = obj.protagonist as Record<string, unknown>
    if (typeof p.name === "string" && p.name.trim()) {
      rules.protagonist = {
        name: p.name.trim(),
        personalityLock: normalizeStringList(p.personalityLock),
        behavioralConstraints: normalizeStringList(p.behavioralConstraints),
      }
    }
  }

  if (obj.genreLock && typeof obj.genreLock === "object" && !Array.isArray(obj.genreLock)) {
    const g = obj.genreLock as Record<string, unknown>
    if (typeof g.primary === "string" && g.primary.trim()) {
      rules.genreLock = {
        primary: g.primary.trim(),
        forbidden: normalizeStringList(g.forbidden),
      }
    }
  }

  if (obj.eraConstraints && typeof obj.eraConstraints === "object" && !Array.isArray(obj.eraConstraints)) {
    const e = obj.eraConstraints as Record<string, unknown>
    const period = typeof e.period === "string" ? e.period.trim() : ""
    const region = typeof e.region === "string" ? e.region.trim() : ""
    const severity = e.severity === "error" || e.severity === "warn" ? e.severity : undefined
    const exemptContexts = normalizeStringList(e.exemptContexts)
    rules.eraConstraints = {
      enabled: Boolean(e.enabled),
      anachronismTerms: normalizeStringList(e.anachronismTerms),
      ...(period ? { period } : {}),
      ...(region ? { region } : {}),
      ...(severity ? { severity } : {}),
      ...(exemptContexts.length > 0 ? { exemptContexts } : {}),
    }
  }

  if (
    obj.fanficMode === "canon" ||
    obj.fanficMode === "au" ||
    obj.fanficMode === "ooc" ||
    obj.fanficMode === "cp"
  ) {
    rules.fanficMode = obj.fanficMode
  }

  const canonLockNames = normalizeStringList(obj.canonLockNames)
  if (canonLockNames.length > 0) rules.canonLockNames = canonLockNames
  const auDeviations = normalizeStringList(obj.auDeviations)
  if (auDeviations.length > 0) rules.auDeviations = auDeviations
  const oocMarkers = normalizeStringList(obj.oocMarkers)
  if (oocMarkers.length > 0) rules.oocMarkers = oocMarkers
  if (
    Array.isArray(obj.pairing) &&
    obj.pairing.length === 2 &&
    typeof obj.pairing[0] === "string" &&
    typeof obj.pairing[1] === "string" &&
    obj.pairing[0].trim() &&
    obj.pairing[1].trim()
  ) {
    rules.pairing = [obj.pairing[0].trim(), obj.pairing[1].trim()]
  }

  return attachNormalizedWaveCBookRules(
    attachNormalizedWaveABookRules(
      attachNormalizedStagedProhibitions(rules, obj.stagedProhibitions),
      obj,
    ),
    obj,
  )
}

export interface BookRulesMechanicalPreflightResult {
  loaded: boolean
  rules: BookRules
  validation: BookRulesValidation
  reviewResults: NovelReviewResult[]
}

export interface RunBookRulesMechanicalPreflightOptions {
  chapterText?: string
  chapterNumber?: number
  characterNames?: readonly string[]
  readFileText?: (path: string) => Promise<string>
}

/** 书籍治理规则 Schema 校验异常（携带拼写纠偏建议）。 */
export class BookRulesSchemaError extends Error {
  readonly issues: readonly BookRulesFieldIssue[]

  constructor(issues: readonly BookRulesFieldIssue[]) {
    const summary = issues.map((issue) => issue.message).join("; ")
    super(`Invalid .novel/book-rules.json schema: ${summary}`)
    this.name = "BookRulesSchemaError"
    this.issues = issues
  }
}

export interface BookRulesReadOnlyResult {
  loaded: boolean
  rules: BookRules
  schemaErrors?: BookRulesFieldIssue[]
  /** DEF-006: 仅在 failOnCorrupt 模式下区分“文件缺失”与“读取失败/JSON 损坏”。 */
  loadError?: string
}

/** 只读加载并校验 `.novel/book-rules.json` 结构（缺失/损坏优雅降级；开启 strictSchema/failOnCorrupt 时保留故障信号）。 */
export async function loadBookRulesReadOnly(
  projectPath: string,
  readFileText: (path: string) => Promise<string> = readFile,
  options: { strictSchema?: boolean; failOnCorrupt?: boolean } = {},
): Promise<BookRulesReadOnlyResult> {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  if (!root) return { loaded: false, rules: EMPTY_BOOK_RULES }
  const rulesPath = `${root}/${BOOK_RULES_FILE}`
  let raw: string
  try {
    raw = await readFileText(rulesPath)
  } catch (err) {
    if (options.failOnCorrupt && !isDefaultMissingFileError(err)) {
      const detail = err instanceof Error ? err.message : String(err)
      return { loaded: false, rules: EMPTY_BOOK_RULES, loadError: `读取书籍规则失败：${detail}` }
    }
    return { loaded: false, rules: EMPTY_BOOK_RULES }
  }
  if (typeof raw !== "string" || !raw.trim()) {
    return { loaded: false, rules: EMPTY_BOOK_RULES }
  }
  let jsonValue: unknown
  try {
    jsonValue = JSON.parse(raw)
  } catch (err) {
    if (options.failOnCorrupt) {
      const detail = err instanceof Error ? err.message : String(err)
      return { loaded: false, rules: EMPTY_BOOK_RULES, loadError: `书籍规则 JSON 损坏：${detail}` }
    }
    return { loaded: false, rules: EMPTY_BOOK_RULES }
  }
  const schema = validateBookRulesSchema(jsonValue)
  if (!schema.valid && options.strictSchema) {
    throw new BookRulesSchemaError(schema.errors)
  }
  const parsed = normalizeBookRules(jsonValue)
  if (parsed) {
    return schema.valid
      ? { loaded: true, rules: parsed }
      : { loaded: true, rules: parsed, schemaErrors: schema.errors }
  }
  if (options.failOnCorrupt) {
    return { loaded: false, rules: EMPTY_BOOK_RULES, loadError: "书籍规则 JSON 根节点必须为对象" }
  }
  return { loaded: false, rules: EMPTY_BOOK_RULES }
}

/** 基于已加载的书籍治理规则执行纯确定性 P0 检查并映射为审稿结果。 */
export function evaluateBookRulesMechanicalPreflight(
  rules: BookRules,
  chapterText: string,
  characterNames?: readonly string[],
  loaded = true,
  schemaErrors?: readonly BookRulesFieldIssue[],
  chapterNumber?: number,
): BookRulesMechanicalPreflightResult {
  const validation = rules.fanficMode
    ? validateFanficChapter(rules, chapterText, [...(characterNames ?? [])], chapterNumber)
    : validateAgainstBookRules(rules, chapterText, chapterNumber)

  const reviewResults: NovelReviewResult[] = validation.findings.map((finding) => ({
    severity: finding.severity === "error" ? "error" : "warning",
    type: "consistency_mechanical",
    message: finding.message,
    evidence: `${finding.code}: ${finding.term}`,
    relatedMemory: BOOK_RULES_FILE,
    suggestion:
      finding.severity === "error"
        ? `违反书籍治理约束「${finding.term}」，请修改正文或在 book-rules.json 中显式加入 allowedDeviations`
        : `疑似违反时代/同人约束「${finding.term}」，请核对设定一致性`,
  }))

  if (schemaErrors && schemaErrors.length > 0) {
    for (const issue of schemaErrors) {
      reviewResults.push({
        severity: "error",
        type: "consistency_mechanical",
        message: issue.message,
        evidence: `book_rules_schema_error: ${issue.path}`,
        relatedMemory: BOOK_RULES_FILE,
        suggestion: issue.suggestion
          ? `请检查 .novel/book-rules.json 字段拼写（是否想写 "${issue.suggestion}"？）`
          : `请修正 .novel/book-rules.json 未知或非法字段「${issue.path}」`,
      })
    }
  }

  return { loaded, rules, validation, reviewResults }
}

/**
 * 共享 BookRules P0 机械预检：只读加载 `.novel/book-rules.json`，必要时补齐同人角色名单，
 * 返回与 `mechanical-gate` 一致的 `consistency_mechanical` 审稿结果。
 */
export async function runBookRulesMechanicalPreflight(
  projectPath: string,
  options: RunBookRulesMechanicalPreflightOptions = {},
): Promise<BookRulesMechanicalPreflightResult> {
  const bookRulesLoad = await loadBookRulesReadOnly(projectPath, options.readFileText, {
    failOnCorrupt: true,
  })
  if (bookRulesLoad.loadError) {
    const failClosed = evaluateBookRulesMechanicalPreflight(
      EMPTY_BOOK_RULES,
      "",
      options.characterNames,
      false,
    )
    failClosed.reviewResults.push({
      severity: "error",
      type: "consistency_mechanical",
      message: `${bookRulesLoad.loadError}（已按 Fail-Closed 阻断，请先修复 ${BOOK_RULES_FILE}）`,
      evidence: `book_rules_load_error: ${bookRulesLoad.loadError}`,
      relatedMemory: BOOK_RULES_FILE,
      suggestion: `请检查并修复 ${BOOK_RULES_FILE} 的读取权限或 JSON 格式后再重试`,
    })
    return failClosed
  }
  if (!bookRulesLoad.loaded) {
    return evaluateBookRulesMechanicalPreflight(EMPTY_BOOK_RULES, "", options.characterNames, false)
  }

  let resolvedCharacterNames = options.characterNames
  let fanficCharacterLoadError: string | null = null
  if (bookRulesLoad.rules.fanficMode && resolvedCharacterNames === undefined) {
    try {
      const charStore = await loadCharacterStates(projectPath)
      resolvedCharacterNames = (charStore.characters ?? [])
        .map((c) => c.characterName)
        .filter((name) => name.trim().length > 0)
    } catch (err) {
      resolvedCharacterNames = []
      if (!isDefaultMissingFileError(err)) {
        fanficCharacterLoadError = err instanceof Error ? err.message : String(err)
      }
    }
  }

  const preflight = evaluateBookRulesMechanicalPreflight(
    bookRulesLoad.rules,
    options.chapterText ?? "",
    resolvedCharacterNames,
    true,
    bookRulesLoad.schemaErrors,
    options.chapterNumber,
  )
  if (fanficCharacterLoadError) {
    preflight.reviewResults.push({
      severity: "error",
      type: "consistency_mechanical",
      message: `同人模式加载角色状态库失败：${fanficCharacterLoadError}（已按 Fail-Closed 阻断）`,
      evidence: `fanfic_character_states_load_error: ${fanficCharacterLoadError}`,
      relatedMemory: ".novel/character-states.json",
      suggestion: "请先修复 .novel/character-states.json 后再执行同人角色一致性预检",
    })
  }
  return preflight
}

/** 持久化书籍治理规则（.novel/book-rules.json 原子写）。 */
export async function saveBookRules(projectPath: string, rules: BookRules): Promise<void> {
  const normalized = normalizeBookRules(rules) ?? { ...EMPTY_BOOK_RULES }
  await bookRulesStore.save(projectPath, normalized)
}

/** 读取持久化书籍治理规则；未写过返回 null，JSON 损坏/I/O 错误向上抛出，发现未知/错拼/非法字段时默认抛 BookRulesSchemaError。 */
export async function loadBookRules(
  projectPath: string,
  options: { strictSchema?: boolean } = {},
): Promise<BookRules | null> {
  const raw = await bookRulesStore.load(projectPath)
  if (raw === null) return null
  if (options.strictSchema ?? true) {
    const schema = validateBookRulesSchema(raw)
    if (!schema.valid) {
      throw new BookRulesSchemaError(schema.errors)
    }
  }
  return normalizeBookRules(raw)
}

// ── Schema / 未知字段检验（MOD-15 parse-time 拼写纠偏提示）──────────────────

interface BookRulesSchemaNode {
  readonly fields: readonly string[]
  readonly children?: Readonly<Record<string, BookRulesSchemaNode>>
}

const BOOK_RULES_SCHEMA_TREE: BookRulesSchemaNode = {
  fields: [
    "version",
    "prohibitions",
    "allowedDeviations",
    "protagonist",
    "genreLock",
    "eraConstraints",
    "fanficMode",
    "canonLockNames",
    "auDeviations",
    "oocMarkers",
    "pairing",
    "stagedProhibitions",
    ...WAVE_A_BOOK_RULES_KEYS,
    ...WAVE_C_BOOK_RULES_KEYS,
  ],
  children: {
    protagonist: {
      fields: ["name", "personalityLock", "behavioralConstraints"],
    },
    genreLock: {
      fields: ["primary", "forbidden"],
    },
    eraConstraints: {
      fields: ["enabled", "anachronismTerms", "period", "region", "severity", "exemptContexts"],
    },
    punctuationPolicy: {
      fields: [...WAVE_A_PUNCTUATION_POLICY_KEYS],
    },
    paragraphRhythmPolicy: {
      fields: [...WAVE_C_PARAGRAPH_RHYTHM_POLICY_KEYS],
    },
  },
}

export interface BookRulesFieldIssue {
  path: string
  key: string
  suggestion?: string
  message: string
}

export interface BookRulesSchemaValidation {
  valid: boolean
  errors: BookRulesFieldIssue[]
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** 计算两字符串间的 Levenshtein 编辑距离。 */
export function levenshteinDistance(a: string, b: string): number {
  const m = a.length
  const n = b.length
  if (m === 0) return n
  if (n === 0) return m
  let prev = Array.from({ length: n + 1 }, (_, j) => j)
  for (let i = 1; i <= m; i += 1) {
    const curr = [i]
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost)
    }
    prev = curr
  }
  return prev[n]!
}

function suggestBookRulesField(key: string, candidates: readonly string[]): string | undefined {
  const lowerKey = key.toLowerCase()
  let bestField: string | undefined
  let bestDist = Number.POSITIVE_INFINITY
  for (const cand of candidates) {
    const dist = levenshteinDistance(lowerKey, cand.toLowerCase())
    if (dist < bestDist) {
      bestDist = dist
      bestField = cand
    }
  }
  if (!bestField) return undefined
  const maxDist = Math.min(4, Math.max(2, Math.floor(Math.max(key.length, bestField.length) / 3)))
  return bestDist <= maxDist ? bestField : undefined
}

function walkUnknownBookRulesFields(
  obj: Record<string, unknown>,
  schema: BookRulesSchemaNode,
  prefix: string,
  out: BookRulesFieldIssue[],
): void {
  const allowed = new Set(schema.fields)
  for (const key of Object.keys(obj)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (!allowed.has(key)) {
      const suggestion = suggestBookRulesField(key, schema.fields)
      out.push({
        path,
        key,
        ...(suggestion ? { suggestion } : {}),
        message: suggestion
          ? `Unknown book-rules field "${path}"; did you mean "${suggestion}"?`
          : `Unknown book-rules field "${path}".`,
      })
      continue
    }
    const childSchema = schema.children?.[key]
    const childVal = obj[key]
    if (childSchema && isPlainRecord(childVal)) {
      walkUnknownBookRulesFields(childVal, childSchema, path, out)
    }
  }
}

/** 递归收集 `book-rules.json` 对象中的未知字段并附带拼写建议。 */
export function collectUnknownBookRulesFields(raw: unknown): BookRulesFieldIssue[] {
  if (!isPlainRecord(raw)) return []
  const issues: BookRulesFieldIssue[] = []
  walkUnknownBookRulesFields(raw, BOOK_RULES_SCHEMA_TREE, "", issues)
  return issues
}

/** 解析期校验 `book-rules.json` 原始对象（递归未知字段检测 + 拼写纠偏 + 关键字段形态校验）。 */
export function validateBookRulesSchema(raw: unknown): BookRulesSchemaValidation {
  if (!isPlainRecord(raw)) {
    return {
      valid: false,
      errors: [{ path: "$", key: "$", message: "book-rules.json root must be a plain JSON object." }],
    }
  }
  const errors = collectUnknownBookRulesFields(raw)
  for (const nestedKey of ["protagonist", "genreLock", "eraConstraints"] as const) {
    const val = raw[nestedKey]
    if (val !== undefined && !isPlainRecord(val)) {
      errors.push({
        path: nestedKey,
        key: nestedKey,
        message: `Field "${nestedKey}" must be a plain object.`,
      })
    }
  }
  if (
    raw.fanficMode !== undefined
    && raw.fanficMode !== "canon"
    && raw.fanficMode !== "au"
    && raw.fanficMode !== "ooc"
    && raw.fanficMode !== "cp"
  ) {
    errors.push({
      path: "fanficMode",
      key: "fanficMode",
      message: `Invalid "fanficMode": expected one of canon | au | ooc | cp.`,
    })
  }
  if (isPlainRecord(raw.eraConstraints)) {
    const sev = raw.eraConstraints.severity
    if (sev !== undefined && sev !== "error" && sev !== "warn") {
      errors.push({
        path: "eraConstraints.severity",
        key: "severity",
        message: `Invalid "eraConstraints.severity": expected "error" | "warn".`,
      })
    }
    const exempt = raw.eraConstraints.exemptContexts
    if (exempt !== undefined && (!Array.isArray(exempt) || !exempt.every((item) => typeof item === "string"))) {
      errors.push({
        path: "eraConstraints.exemptContexts",
        key: "exemptContexts",
        message: `Field "eraConstraints.exemptContexts" must be an array of strings.`,
      })
    }
  }
  errors.push(...validateStagedProhibitionsSchema(raw.stagedProhibitions))
  errors.push(...validateWaveABookRulesSchema(raw))
  errors.push(...validateWaveCBookRulesSchema(raw))
  return { valid: errors.length === 0, errors }
}
