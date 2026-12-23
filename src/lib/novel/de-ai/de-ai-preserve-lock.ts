/**
 * de-ai-preserve-lock.ts — P1-2 preserve-lock: 改写前锁定关键内容 (零 LLM)
 *
 * 共识 (V3-ds/hy3 P0, V3-glm P1): untell preserve.py 思路 — LLM 改写/去 AI 味时
 * 引用、数字、URL、角色名、对话模板、时间词、专有名词最容易漂移。
 * 本模块在改写前提取这些片段 → 占位符替换 → 改写 → 字节级还原,
 * 保证改写只动「表达方式」不动「关键事实」。
 *
 * 与 Consistency(P0) 直接相关: 防止去 AI 味过程改坏剧情事实/时间线/角色名。
 * A19 机械层 (零 LLM): 提取/替换/还原全部确定性正则, 不调模型。
 *
 * 用法 (调度器接线):
 *   const lock = lockProtectedSpans(text)
 *   改写输入 lock.maskedText
 *   还原 lock.restore(rewritten)
 */

/** 保护片段类型 */
export type ProtectedSpanKind =
  | "url"
  | "number"
  | "quote"
  | "characterName"
  | "dialogueTemplate"
  | "timePhrase"
  | "properNoun"

/** 单个保护片段 */
export interface ProtectedSpan {
  kind: ProtectedSpanKind
  /** 原文精确值 */
  original: string
  /** 占位符 token (改写用) */
  token: string
  /** 原文非重叠锁定命中次数 */
  expectedCount?: number
}

/** lockProtectedSpans 可选参数 */
export interface LockProtectedSpansOptions {
  /** 额外专有名词列表（按长度降序参与 properNoun 加锁） */
  extraProperNouns?: readonly string[]
}

/** 锁定结果 */
export interface PreserveLock {
  /** 替换后的遮蔽文本 (改写输入) */
  maskedText: string
  /** 保护片段列表 */
  spans: ProtectedSpan[]
  /** 还原: 将改写输出中的占位符替换回原文 */
  restore: (rewritten: string) => string
  /** 还原后校验: 关键片段是否全部仍在 */
  verify: (rewritten: string) => { restored: boolean; missing: string[] }
}

/** 角色状态最小结构化切片（零 @/ 依赖，供 Stage 5/6 共享过滤在世/已故专名） */
export interface ProperNounCharacterLike {
  readonly characterName?: string
  readonly isAlive?: boolean
  readonly deathChapter?: number
  readonly status?: string
}

const DECEASED_CHARACTER_STATUS_RE = /^(?:已故|死亡|阵亡|殒命|逝世)$/u

/**
 * 将角色状态按当前章是否仍在世分为活跃专名与已故排除专名，避免删除已故角色引发 P0 误回滚。
 */
export function partitionProperNounCharacters(
  characters: readonly ProperNounCharacterLike[] | undefined | null,
  chapterNumber?: number,
): { activeNames: string[]; deceasedNames: string[] } {
  const activeNames: string[] = []
  const deceasedNames: string[] = []
  if (!Array.isArray(characters)) {
    return { activeNames, deceasedNames }
  }
  for (const c of characters) {
    const name = (c?.characterName ?? "").trim()
    if (!name) continue
    const isActive =
      c?.isAlive !== false
      && (c?.deathChapter === undefined || chapterNumber === undefined || c.deathChapter >= chapterNumber)
      && !DECEASED_CHARACTER_STATUS_RE.test((c?.status ?? "").trim())
    if (isActive) {
      activeNames.push(name)
    } else {
      deceasedNames.push(name)
    }
  }
  return { activeNames, deceasedNames }
}

/** 内置常见示例/测试角色名兜底表（动态章节专名由调用方通过 extraProperNouns 注入） */
const PRESERVE_CHARACTER_NAMES = [
  "白砚", "王迦", "陈烬", "李昭然", "苏未晞", "陆织锦", "周棠", "白鹭",
] as const

/** 占位符前缀 */
const TOKEN_PREFIX = "⟦LOCK" // 用少见 Unicode 防撞

/** 生成占位符 token */
function makeToken(index: number): string {
  return `${TOKEN_PREFIX}${index}⟧`
}

/** 正则: URL */
const URL_RE = /https?:\/\/[^\s，。]+|www\.[^\s，。]+/g

/** 正则: 数字 (含小数点/百分号/年月日) */
const NUMBER_RE = /\d+(?:年|月|日|号)|[\d０-９]+(?:年|月|日|号)|\d+(?:\.\d+)?%?|\d+/g

/** 单段成对引号最大锁定长度（W0-5：自旧正则 80 字放宽至 800 字，根治长对白漏锁） */
const MAX_PAIRED_QUOTE_LENGTH = 800
const MIN_PAIRED_QUOTE_INNER_LENGTH = 2

const QUOTE_OPEN_TO_CLOSE: Readonly<Record<string, string>> = {
  "“": "”",
  "「": "」",
  "『": "』",
  "‘": "’",
  '"': '"',
}

const QUOTE_CLOSERS = new Set(["”", "」", "』", "’"])

/**
 * 成对开闭引号栈扫描器（支持 `“…”`、`「…」`、`『…』`、`‘…’` 及双引号 `"..."` 嵌套配对，
 * 单段上限 800 字，按换行重置防未闭合引号跨段吞噬）。
 */
function collectPairedQuotes(text: string): { value: string; at: number }[] {
  const out: { value: string; at: number }[] = []
  const stack: Array<{ expectedCloser: string; startIdx: number }> = []
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === "\n" || ch === "\r") {
      stack.length = 0
      continue
    }
    const top = stack[stack.length - 1]
    if (top && ch === top.expectedCloser) {
      stack.pop()
      if (stack.length === 0) {
        const len = i - top.startIdx + 1
        const innerLen = len - 2
        if (innerLen >= MIN_PAIRED_QUOTE_INNER_LENGTH && len <= MAX_PAIRED_QUOTE_LENGTH) {
          out.push({ value: text.slice(top.startIdx, i + 1), at: top.startIdx })
        }
      }
      continue
    }
    if (ch in QUOTE_OPEN_TO_CLOSE) {
      stack.push({ expectedCloser: QUOTE_OPEN_TO_CLOSE[ch], startIdx: i })
      continue
    }
    // 忽略孤立闭合引号
    if (QUOTE_CLOSERS.has(ch)) continue
  }
  return out
}

/** 时间词 (中文叙事常用) */
const TIME_PHRASES = [
  "三更时分", "五更天", "黄昏时分", "拂晓", "子时", "丑时", "寅时", "卯时",
  "午时", "巳时", "当天夜里", "次日清晨", "半月之后", "三年之后",
] as const
const DIALOGUE_LABEL_RE = /(?:他说|她说|道|说道|答道|问道|低声道|喃喃道|沉声道|笑道)[：:]/g


/** 收集全部匹配 (避免 exec 迭代 + text 变化的索引错位) */
function collectMatches(text: string, re: RegExp): { value: string; at: number }[] {
  const out: { value: string; at: number }[] = []
  const r = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g")
  let m: RegExpExecArray | null
  let guard = 0
  while ((m = r.exec(text)) !== null && guard++ < 5000) {
    out.push({ value: m[0], at: m.index })
  }
  return out
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let idx = haystack.indexOf(needle)
  while (idx !== -1) {
    count++
    idx = haystack.indexOf(needle, idx + needle.length)
  }
  return count
}

/**
 * 锁定保护片段: 提取 → 占位符替换 (从后往前替换, 索引稳定)。
 * 相同原文复用同一占位符 token，并在 verify 阶段校对频次守恒与残余占位符。
 * 返回 maskedText + spans + restore/verify。
 */
export function lockProtectedSpans(
  rawText: string,
  options?: LockProtectedSpansOptions,
): PreserveLock {
  const spans: ProtectedSpan[] = []
  const collected: { kind: ProtectedSpanKind; value: string; at: number }[] = []

  // 收集全部候选 (基于原始文本)
  // 1. URL
  for (const c of collectMatches(rawText, URL_RE)) collected.push({ kind: "url", value: c.value, at: c.at })
  // 2. 数字/年份
  for (const c of collectMatches(rawText, NUMBER_RE)) collected.push({ kind: "number", value: c.value, at: c.at })
  // 3. 引号引用 (成对开闭引号栈扫描，支持嵌套与长对白至 800 字)
  for (const c of collectPairedQuotes(rawText)) collected.push({ kind: "quote", value: c.value, at: c.at })
  // 4. 角色名 (长名优先)
  const names = [...PRESERVE_CHARACTER_NAMES].sort((a, b) => b.length - a.length)
  for (const name of names) {
    for (const c of collectMatches(rawText, new RegExp(escapeRegExp(name), "g"))) {
      collected.push({ kind: "characterName", value: c.value, at: c.at })
    }
  }
  // 5. 时间词 (长优先)
  const times = [...TIME_PHRASES].sort((a, b) => b.length - a.length)
  for (const tp of times) {
    for (const c of collectMatches(rawText, new RegExp(escapeRegExp(tp), "g"))) {
      collected.push({ kind: "timePhrase", value: c.value, at: c.at })
    }
  }
  // 6. 对白标签
  for (const c of collectMatches(rawText, DIALOGUE_LABEL_RE)) collected.push({ kind: "dialogueTemplate", value: c.value, at: c.at })
  // 7. 外部传入专有名词 (去重、trim、过滤空串、转义元字符并按长度降序收集)
  const extraNouns = [
    ...new Set(
      (options?.extraProperNouns ?? [])
        .map((noun) => noun.trim())
        .filter((noun) => noun.length > 0),
    ),
  ].sort((a, b) => b.length - a.length)
  for (const noun of extraNouns) {
    for (const c of collectMatches(rawText, new RegExp(escapeRegExp(noun), "g"))) {
      collected.push({ kind: "properNoun", value: c.value, at: c.at })
    }
  }

  // 排序: 位置降序 → 从后往前替换, 索引不漂移；同起点时更长候选优先
  collected.sort((a, b) => b.at - a.at || b.value.length - a.value.length)

  // 重叠剪枝: 后替换的 (位置靠前) 若与已屏蔽原文区间重叠则跳过；
  // 同原文多次非重叠出现复用同一 token 并累计 expectedCount
  let text = rawText
  const shielded: { from: number; to: number }[] = []
  const tokenByValue = new Map<string, string>()
  const expectedCountByOriginal = new Map<string, number>()
  const spanByOriginal = new Map<string, ProtectedSpan>()
  for (const c of collected) {
    const to = c.at + c.value.length
    if (shielded.some((s) => c.at < s.to && to > s.from)) continue
    const existingToken = tokenByValue.get(c.value)
    let token: string
    if (existingToken !== undefined) {
      token = existingToken
      const nextCount = (expectedCountByOriginal.get(c.value) ?? 1) + 1
      expectedCountByOriginal.set(c.value, nextCount)
      const existingSpan = spanByOriginal.get(c.value)
      if (existingSpan) existingSpan.expectedCount = nextCount
    } else {
      token = makeToken(spans.length)
      tokenByValue.set(c.value, token)
      expectedCountByOriginal.set(c.value, 1)
      const span: ProtectedSpan = {
        kind: c.kind,
        original: c.value,
        token,
        expectedCount: 1,
      }
      spanByOriginal.set(c.value, span)
      spans.push(span)
    }
    text = text.slice(0, c.at) + token + text.slice(to)
    shielded.push({ from: c.at, to })
  }

  // 还原: 直接遍历 spans 独立替换 (token 编号与收集顺序一一对应)
  const restore = (rewritten: string): string => {
    let out = rewritten
    for (const s of spans) {
      out = out.split(s.token).join(s.original)
    }
    return out
  }

  const verify = (rewritten: string): { restored: boolean; missing: string[] } => {
    const missing: string[] = []
    for (const s of spans) {
      const expectedCount = expectedCountByOriginal.get(s.original) ?? 1
      if (countOccurrences(rewritten, s.original) < expectedCount) {
        missing.push(s.original)
      }
    }
    const residualTokens = rewritten.match(/⟦LOCK\d+⟧/g) ?? []
    for (const residual of new Set(residualTokens)) {
      missing.push(residual)
    }
    return { restored: missing.length === 0, missing }
  }

  return { maskedText: text, spans, restore, verify }
}

/** 生成 preserve 指令 (注入 LLM 改写 prompt) */
export function buildPreserveDirective(spans: ProtectedSpan[]): string {
  if (spans.length === 0) {
    return "## 保留要求: 不增删剧情事实、人物关系、时间线; 只改写作方式。"
  }
  const kinds = new Set(spans.map((s) => s.kind))
  const kindName: Record<ProtectedSpanKind, string> = {
    url: "链接",
    number: "数字/日期",
    quote: "引用",
    characterName: "角色名",
    dialogueTemplate: "对白引语",
    timePhrase: "时间表达",
    properNoun: "专有名词",
  }
  const list = [...kinds].map((k) => kindName[k]).join("、")
  return `## 保留要求 (preserve-lock)\n改写时必须原样保留以下内容类型: ${list}。\n占位符形式为 ${TOKEN_PREFIX}n⟧ 的片段是受保护内容, 必须原样保留占位符, 不得改写、删除、重排。\n输出仅返回改写后的正文, 不要解释。`
}

/** 文本化保护报告 (供审计) */
export function preserveLockToText(lock: PreserveLock): string {
  if (lock.spans.length === 0) return ""
  const byKind = new Map<ProtectedSpanKind, number>()
  for (const s of lock.spans) {
    byKind.set(s.kind, (byKind.get(s.kind) ?? 0) + 1)
  }
  const parts = [...byKind.entries()].map(([k, n]) => `${k}:${n}`)
  return `preserve-lock: ${lock.spans.length} spans (${parts.join(" ")})`
}
