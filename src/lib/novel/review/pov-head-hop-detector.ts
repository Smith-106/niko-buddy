// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * pov-head-hop-detector.ts — 场景级第三人称有限视角 POV 防「头跳（Head-Hopping）」确定性检测器（Issue #199.4 下半 MVP）。
 *
 * 严格边界：
 *   1. 纯确定性词面规则扫描：零 LLM、零写盘、零网络请求、零随机数、零时钟依赖；
 *   2. 独立内联轻量场景切分正则，严禁静态或动态导入 `src/lib/novel/canon/**`、`secrecy-locks.ts` 或 `cast-pov-balance.ts`；
 *   3. 严格只读 P1/P2 建议告警（不覆盖 P0 Consistency、不阻塞保存、不自动改写正文），固定附带「词面规则扫描，需人工复核」标识；
 *   4. 严格排除中文/英文直接引语内台词，防止将角色口述对话误报为心理越界。
 */

export const POV_HEAD_HOP_SCAN_NOTICE = "词面规则扫描，需人工复核" as const

export type PovHeadHopSeverity = "P1" | "P2"

export type PovHeadHopConfidence = "high" | "medium" | "low"

export type PovResolutionSource = "explicit" | "scene_override" | "inferred" | "unresolved"

export type PovHeadHopReasonCode =
  | "non_pov_explicit_mental_verb"
  | "non_pov_inferred_mental_verb"
  | "non_pov_pronoun_mental_verb"

export interface PovMentalVerbRule {
  readonly verb: string
  readonly tier: "strong" | "moderate"
}

export interface PovHeadHopGatePolicy {
  readonly priority: "P1"
  readonly allowedSeverities: readonly ["P1", "P2"]
  readonly overridesConsistencyP0: false
  readonly blocksSave: false
  readonly mutatesText: false
  readonly readOnly: true
  readonly deterministic: true
  readonly zeroLlm: true
  readonly manualReviewRequired: true
  readonly scanNotice: typeof POV_HEAD_HOP_SCAN_NOTICE
}

export interface PovSceneLine {
  readonly lineNumber: number
  readonly text: string
}

export interface PovSceneBlock {
  readonly sceneIndex: number
  readonly startLine: number
  readonly endLine: number
  readonly text: string
  readonly lines: readonly PovSceneLine[]
  readonly delimiter?: string
}

export interface PovHeadHopFinding {
  readonly id: string
  readonly sceneIndex: number
  readonly lineNumber: number
  readonly severity: PovHeadHopSeverity
  readonly confidence: PovHeadHopConfidence
  readonly confidenceScore: number
  readonly activePovCharacter: string
  readonly intrudingCharacter: string
  readonly matchedMentalVerb: string
  readonly excerpt: string
  readonly reasonCode: PovHeadHopReasonCode
  readonly requiresManualReview: true
  readonly scanNotice: typeof POV_HEAD_HOP_SCAN_NOTICE
}

export interface PovSceneSummary {
  readonly sceneIndex: number
  readonly startLine: number
  readonly endLine: number
  readonly povCharacter: string | null
  readonly povSource: PovResolutionSource
  readonly findingCount: number
  readonly candidateCharacters: readonly string[]
}

export interface DetectPovHeadHopOptions {
  /** 全局/首场景显式指定的第三人称有限视角视点角色。 */
  readonly povCharacter?: string
  /** 针对指定 1-based 场景号覆写视点角色（例如 `{ 1: "林青", 2: "苏婉" }`）。 */
  readonly scenePovOverrides?: Readonly<Record<number, string>>
  /** 可选已知人物名单，提升主语识别精度。 */
  readonly knownCharacters?: readonly string[]
  /** 角色别名映射：主名 -> 别名列表（同一视点角色的别名不视为头跳）。 */
  readonly characterAliases?: Readonly<Record<string, readonly string[]>>
  /** 场景切分后是否重置视点并按新场景首段重推断（默认 true）。 */
  readonly resetPovOnSceneBreak?: boolean
  /** 额外追加的自定义心理动词。 */
  readonly extraMentalVerbs?: readonly string[]
}

export interface PovHeadHopReport {
  readonly gatePolicy: PovHeadHopGatePolicy
  readonly scanNotice: typeof POV_HEAD_HOP_SCAN_NOTICE
  readonly sceneCount: number
  readonly totalFindings: number
  readonly p1Count: number
  readonly p2Count: number
  readonly scenes: readonly PovSceneSummary[]
  readonly findings: readonly PovHeadHopFinding[]
  readonly detectedCharacters: readonly string[]
}

const GATE_POLICY: PovHeadHopGatePolicy = {
  priority: "P1",
  allowedSeverities: ["P1", "P2"],
  overridesConsistencyP0: false,
  blocksSave: false,
  mutatesText: false,
  readOnly: true,
  deterministic: true,
  zeroLlm: true,
  manualReviewRequired: true,
  scanNotice: POV_HEAD_HOP_SCAN_NOTICE,
}

/** 独立内联轻量场景分隔符正则（*** / ＊＊＊ / --- / === / —— / ~~~ / ••• / * * * / Markdown 标题）。 */
const INLINE_SCENE_DIVIDER_RE =
  /^\s*(?:[*＊]{3,}|-{3,}|={3,}|—{2,}|~{3,}|[·•]{3,}|(?:[*＊]\s+){2,}[*＊]|#{1,6}\s+\S.*)\s*$/

/** Frontmatter 键值行特征，用于仅跳过合法 YAML 头而避免误吞正文分隔符。 */
const FRONTMATTER_KEY_LINE_RE = /^[A-Za-z0-9_-]+\s*:/

/** 第三人称越界心理动词词表（按词长降序优先匹配更具体表达）。 */
export const POV_MENTAL_VERB_CATALOG: readonly PovMentalVerbRule[] = [
  { verb: "闪过一个念头", tier: "strong" },
  { verb: "暗自松了口气", tier: "strong" },
  { verb: "暗自松口气", tier: "strong" },
  { verb: "心中暗想", tier: "strong" },
  { verb: "心中暗道", tier: "strong" },
  { verb: "心中暗惊", tier: "strong" },
  { verb: "心中盘算", tier: "strong" },
  { verb: "心中冷笑", tier: "strong" },
  { verb: "心中大喜", tier: "strong" },
  { verb: "心中一凛", tier: "strong" },
  { verb: "心中一惊", tier: "strong" },
  { verb: "心中一沉", tier: "strong" },
  { verb: "心头一凛", tier: "strong" },
  { verb: "心头一紧", tier: "strong" },
  { verb: "心头一震", tier: "strong" },
  { verb: "心头一沉", tier: "strong" },
  { verb: "心头暗喜", tier: "strong" },
  { verb: "心里盘算", tier: "strong" },
  { verb: "心里暗喜", tier: "strong" },
  { verb: "心里发虚", tier: "strong" },
  { verb: "心里咯噔", tier: "strong" },
  { verb: "心里一沉", tier: "strong" },
  { verb: "心里一紧", tier: "strong" },
  { verb: "心里想", tier: "strong" },
  { verb: "心底暗惊", tier: "strong" },
  { verb: "心底涌起", tier: "strong" },
  { verb: "暗自庆幸", tier: "strong" },
  { verb: "暗自盘算", tier: "strong" },
  { verb: "暗自冷笑", tier: "strong" },
  { verb: "暗自嘀咕", tier: "strong" },
  { verb: "暗自思量", tier: "strong" },
  { verb: "思绪翻涌", tier: "strong" },
  { verb: "念头一转", tier: "strong" },
  { verb: "心想", tier: "strong" },
  { verb: "暗自", tier: "strong" },
  { verb: "心下", tier: "strong" },
  { verb: "暗道", tier: "strong" },
  { verb: "暗忖", tier: "strong" },
  { verb: "思忖", tier: "strong" },
  { verb: "腹诽", tier: "strong" },
  { verb: "窃喜", tier: "strong" },
  { verb: "庆幸", tier: "strong" },
  { verb: "心中明白", tier: "moderate" },
  { verb: "心中清楚", tier: "moderate" },
  { verb: "猛然醒悟", tier: "moderate" },
  { verb: "忽然明白", tier: "moderate" },
  { verb: "意识到", tier: "moderate" },
  { verb: "盘算着", tier: "moderate" },
  { verb: "思量着", tier: "moderate" },
  { verb: "琢磨着", tier: "moderate" },
  { verb: "笃定", tier: "moderate" },
]

/** 视点角色从外部推测他人内心时的合法缓冲标记（出现于心理动词紧前时放行）。 */
const EXTERNAL_INFERENCE_MARKERS: readonly string[] = [
  "似乎",
  "仿佛",
  "好像",
  "像是",
  "宛如",
  "看样子",
  "看起来",
  "瞧上去",
  "想必",
  "估计",
  "料想",
  "大概",
  "许是",
  "怕是",
  "恐怕",
  "定然",
  "肯定在",
  "一定在",
  "或许在",
]

/** 若同一句前半已包含视点角色的认知引导词，后续对他人心理的猜测属于视点内心。 */
const POV_COGNITION_LEAD_MARKERS: readonly string[] = [
  "心想",
  "觉得",
  "猜",
  "料定",
  "以为",
  "怀疑",
  "看穿",
  "看出",
  "明白",
  "知道",
  "暗道",
  "暗忖",
  "思忖",
]

/** 常见中文单字姓氏（用于无已知人物表时的启发式姓名识别）。 */
const COMMON_SURNAMES = new Set(
  Array.from(
    "赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜戚谢邹喻柏水窦章云苏潘葛奚范彭郎鲁韦昌马苗凤花方俞任袁柳酆鲍史唐费廉岑薛雷贺倪汤滕殷罗毕郝邬安常乐于时傅皮卞齐康伍余元卜顾孟平黄和穆萧尹姚邵湛汪祁毛禹狄米贝明臧计伏成戴谈宋茅庞熊纪舒屈项祝董梁杜阮蓝闵席季麻强贾路娄危江童颜郭梅盛林刁钟徐邱骆高夏蔡田樊胡凌霍虞万支柯昝管卢莫经房裘缪干解应宗丁宣贲邓郁单杭洪包诸左石崔吉钮龚程嵇邢滑裴陆荣翁荀羊於惠甄曲家封芮羿储靳汲邴糜松井段富巫乌焦巴弓牧隗山谷车侯宓蓬全郗班仰秋仲伊宫宁仇栾暴甘钭厉戎祖武符刘景詹束龙叶幸司韶郜黎蓟薄印宿白怀蒲邰从鄂索咸籍赖卓蔺屠蒙池乔阴郁胥能苍双闻莘党翟谭贡劳逄姬申扶堵冉宰郦雍却璩桑桂濮牛寿通边扈燕冀郏浦尚农温别庄晏柴瞿阎充慕连茹习宦艾鱼容向古易慎戈廖庾终暨居衡步都耿满弘匡国文寇广禄阙东欧殳沃利蔚越夔隆师巩厍聂晁勾敖融冷訾辛阚那简饶空曾毋沙乜养鞠须丰巢关蒯相查后荆红游竺权逯盖益桓公楚萧叶陆顾沈苏林秦傅",
  ),
)

const COMPOUND_SURNAMES: readonly string[] = [
  "欧阳",
  "慕容",
  "司马",
  "上官",
  "诸葛",
  "端木",
  "皇甫",
  "南宫",
  "轩辕",
  "独孤",
  "公孙",
  "百里",
  "令狐",
  "长孙",
  "东方",
  "西门",
]

const ROLE_TITLE_SUFFIXES: readonly string[] = [
  "师兄",
  "师姐",
  "师弟",
  "师妹",
  "长老",
  "掌门",
  "大人",
  "将军",
  "公子",
  "小姐",
  "夫人",
  "道长",
  "前辈",
  "院长",
  "医生",
  "队长",
  "老板",
  "先生",
  "女士",
  "老师",
  "叔",
  "姨",
  "哥",
  "姐",
]

const NON_NAME_TOKENS = new Set(
  [
    "自己 众人 大家 旁人 有人 无人 没人 此时 此刻 这时 那时 忽然 突然 随即 旋即 顿时 不禁 不由",
    "虽然 但是 然而 不过 可是 于是 因此 所以 如果 若是 倘若 就算 哪怕 已经 还是 仍然 居然 竟然",
    "果然 显然 原本 本来 其实 甚至 而且 并且 同时 随后 接着 然后 最后 方才 刚才 如今 眼下 当下",
    "心中 心里 心头 心底 脑海 目光 眼神 脸色 神色 嘴角 眉头 手指 脚步 身影 声音 空气 窗外 屋里",
    "院中 桌上 手里 袖中 耳畔 眼前 身后 身旁 面前 身前 旁边 对面 四周 周围 门外 屋内 场上 台下",
    "台上 对方 来人 那人 此人 一时 一刻 一声 片刻 半晌 良久 回头 低头 抬头 转身 伸手 抬手 闭目",
    "微怔 一怔 一愣 一阵 一道 一名 一个 一位 两人 二人 三人 几人 谁知 哪知 不知 明知 深知 只觉",
    "顿觉 暗叫 冷笑 轻笑 微笑 苦笑 沉默 静默 夜风 风声 雨声 灯光 月光 阳光 天色 时间 念头 思绪",
    "情绪 视线 心下 暗自 暗道 庆幸 林间 林中 山上 山下 城中 城外 江面 水面 石阶 屋檐 走廊 书房 院门",
  ]
    .join(" ")
    .split(" "),
)

const FUNCTION_CHAR_SET = new Set(
  Array.from(
    "的了着过在是有被把将向对从往到和与跟给为比让叫使却也都就才再又更很太最极越不没无未非别莫勿而但可且因若如虽则乃之其所者已正仍刚忽突顿既便只还反倒竟果似仿像这那哪某每各",
  ),
)

/** 在无已知人物表时，若 3 字启发式候选的末字属于高频动词/副词/身体部位起始字，优先截为 2 字姓名，防止将「苏婉微低着头」误并成「苏婉微」。 */
const HEURISTIC_NAME_TRAILING_ACTION_CHARS = new Set(
  Array.from(
    "微轻冷淡猛骤急忙暗默静低抬转回走站坐看望听笑哭怒叹问道说喊叫推拉握抓拿放起落进出来去闻见觉感面目神手脚头身口嘴眼眉心步端举伸闭睁皱",
  ),
)

const HEURISTIC_NAME_CANDIDATE_RE = /[\u4e00-\u9fff]{2,4}/g

interface CharacterMatcher {
  readonly canonicalNames: readonly string[]
  readonly aliasToCanonical: ReadonlyMap<string, string>
  readonly sortedTerms: readonly string[]
}

interface VerbMatch {
  readonly rule: PovMentalVerbRule
  readonly index: number
}

interface SubjectMatch {
  readonly name: string
  readonly viaPronoun: boolean
  readonly known: boolean
}

function normalizeNewlines(raw: string): string {
  return raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")
}

function findFrontmatterEndLine(rawLines: readonly string[]): number {
  if (rawLines.length < 3 || rawLines[0]?.trim() !== "---") return 0
  let hasKeyLine = false
  for (let i = 1; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i]?.trim() ?? ""
    if (trimmed === "---") {
      return hasKeyLine ? i + 1 : 0
    }
    if (trimmed.length > 0 && FRONTMATTER_KEY_LINE_RE.test(trimmed)) {
      hasKeyLine = true
    }
  }
  return 0
}

function flushSceneBuffer(
  scenes: PovSceneBlock[],
  buffer: PovSceneLine[],
  delimiter: string | undefined,
): void {
  if (buffer.length === 0) return
  const startLine = buffer[0]!.lineNumber
  const endLine = buffer[buffer.length - 1]!.lineNumber
  scenes.push({
    sceneIndex: scenes.length + 1,
    startLine,
    endLine,
    text: buffer.map((item) => item.text).join("\n"),
    lines: [...buffer],
    ...(delimiter ? { delimiter } : {}),
  })
  buffer.length = 0
}

/**
 * 独立轻量场景切分器：按显式场景分隔符（`---` / `***` / `===` / 标题）或连续 >= 2 空行切分场景，
 * 保留精确 1-based 原文行号。绝不依赖 `canon/secrecy-locks.ts`。
 */
export function splitScenesForPovCheck(rawText: string): readonly PovSceneBlock[] {
  const normalized = normalizeNewlines(rawText)
  if (!normalized.trim()) return []

  const rawLines = normalized.split("\n")
  const startIndex = findFrontmatterEndLine(rawLines)
  const scenes: PovSceneBlock[] = []
  const buffer: PovSceneLine[] = []
  let consecutiveBlanks = 0
  let pendingDelimiter: string | undefined

  for (let i = startIndex; i < rawLines.length; i += 1) {
    const text = rawLines[i] ?? ""
    const trimmed = text.trim()

    if (!trimmed) {
      consecutiveBlanks += 1
      if (consecutiveBlanks >= 2 && buffer.length > 0) {
        flushSceneBuffer(scenes, buffer, pendingDelimiter)
        pendingDelimiter = "blank-lines"
      }
      continue
    }

    if (INLINE_SCENE_DIVIDER_RE.test(trimmed)) {
      flushSceneBuffer(scenes, buffer, pendingDelimiter)
      pendingDelimiter = trimmed
      consecutiveBlanks = 0
      continue
    }

    consecutiveBlanks = 0
    buffer.push({ lineNumber: i + 1, text })
  }

  flushSceneBuffer(scenes, buffer, pendingDelimiter)
  return scenes
}

function getClosingQuote(openChar: string): string | null {
  if (openChar === "“") return "”"
  if (openChar === "「") return "」"
  if (openChar === "『") return "』"
  if (openChar === '"') return '"'
  return null
}

/**
 * 剥离单行内的中文/英文直接引语内容（替换为空格以维持句段分隔），
 * 防止把人物嘴里说出的台词误判为第三人称心理越界。
 */
function stripDirectDialogueFromLine(line: string): string {
  const out: string[] = []
  let i = 0
  while (i < line.length) {
    const ch = line[i] ?? ""
    const closer = getClosingQuote(ch)
    if (!closer) {
      out.push(ch)
      i += 1
      continue
    }
    const closeIdx = line.indexOf(closer, i + 1)
    if (closeIdx >= 0) {
      out.push(" ")
      i = closeIdx + 1
      continue
    }
    // 兼容中文多段引语（仅在行首位置出现未闭合开引号时剥离至行尾）
    const prefix = line.slice(0, i).trim()
    if (prefix.length === 0) {
      out.push(" ")
      break
    }
    out.push(ch)
    i += 1
  }
  return out.join("")
}

function buildCharacterMatcher(options: DetectPovHeadHopOptions): CharacterMatcher {
  const aliasToCanonical = new Map<string, string>()
  const canonicalSet = new Set<string>()

  const register = (canonicalRaw: string, aliasRaw?: string): void => {
    const canonical = canonicalRaw.trim()
    if (!canonical) return
    canonicalSet.add(canonical)
    aliasToCanonical.set(canonical, canonical)
    const alias = aliasRaw?.trim()
    if (alias && alias.length > 0) {
      aliasToCanonical.set(alias, canonical)
    }
  }

  if (options.povCharacter) register(options.povCharacter)
  if (options.scenePovOverrides) {
    for (const name of Object.values(options.scenePovOverrides)) {
      register(name)
    }
  }
  if (options.knownCharacters) {
    for (const name of options.knownCharacters) {
      register(name)
    }
  }
  if (options.characterAliases) {
    for (const [canonical, aliases] of Object.entries(options.characterAliases)) {
      register(canonical)
      for (const alias of aliases) {
        register(canonical, alias)
      }
    }
  }

  const sortedTerms = Array.from(aliasToCanonical.keys()).sort((a, b) => b.length - a.length)
  return {
    canonicalNames: Array.from(canonicalSet),
    aliasToCanonical,
    sortedTerms,
  }
}

function buildMentalVerbCatalog(extraVerbs?: readonly string[]): readonly PovMentalVerbRule[] {
  if (!extraVerbs || extraVerbs.length === 0) return POV_MENTAL_VERB_CATALOG
  const seen = new Set(POV_MENTAL_VERB_CATALOG.map((item) => item.verb))
  const combined: PovMentalVerbRule[] = [...POV_MENTAL_VERB_CATALOG]
  for (const raw of extraVerbs) {
    const verb = raw.trim()
    if (verb && !seen.has(verb)) {
      seen.add(verb)
      combined.push({ verb, tier: "strong" })
    }
  }
  return combined.sort((a, b) => b.verb.length - a.verb.length)
}

function isValidHeuristicName(token: string): boolean {
  if (token.length < 2 || token.length > 4) return false
  if (NON_NAME_TOKENS.has(token)) return false

  for (const ch of token) {
    if (FUNCTION_CHAR_SET.has(ch)) return false
  }

  for (const suffix of ROLE_TITLE_SUFFIXES) {
    if (token.length > suffix.length && token.endsWith(suffix)) {
      return true
    }
  }

  if (token.length >= 3) {
    for (const compound of COMPOUND_SURNAMES) {
      if (token.startsWith(compound) && token.length <= 4) {
        return true
      }
    }
  }

  if (token.length <= 3) {
    const first = token[0] ?? ""
    if (first === "阿" || first === "小" || first === "老") return true
    if (COMMON_SURNAMES.has(first)) return true
  }

  return false
}

function findKnownCharacterMatches(
  text: string,
  matcher: CharacterMatcher,
): Array<{ readonly name: string; readonly index: number; readonly end: number }> {
  const hits: Array<{ readonly name: string; readonly index: number; readonly end: number }> = []
  for (const term of matcher.sortedTerms) {
    let from = 0
    while (from < text.length) {
      const idx = text.indexOf(term, from)
      if (idx < 0) break
      const end = idx + term.length
      const overlaps = hits.some((h) => idx < h.end && end > h.index)
      if (!overlaps) {
        const canonical = matcher.aliasToCanonical.get(term) ?? term
        hits.push({ name: canonical, index: idx, end })
      }
      from = end
    }
  }
  return hits.sort((a, b) => a.index - b.index)
}

function isLikelyCompoundOrTitle(token: string): boolean {
  for (const suffix of ROLE_TITLE_SUFFIXES) {
    if (token.length > suffix.length && token.endsWith(suffix)) return true
  }
  for (const compound of COMPOUND_SURNAMES) {
    if (token.startsWith(compound) && token.length >= 3 && token.length <= 4) return true
  }
  return false
}

function trimHeuristicCandidate(rawToken: string): string | null {
  if (isValidHeuristicName(rawToken)) {
    if (
      rawToken.length === 3 &&
      !isLikelyCompoundOrTitle(rawToken) &&
      HEURISTIC_NAME_TRAILING_ACTION_CHARS.has(rawToken[2] ?? "")
    ) {
      const prefix2 = rawToken.slice(0, 2)
      if (isValidHeuristicName(prefix2)) return prefix2
    }
    return rawToken
  }
  // 常见 2-3 字人名紧跟单字/双字动词（如「林青推开」->「林青」、「苏婉笑」->「苏婉」）
  if (rawToken.length >= 3) {
    const prefix3 = rawToken.slice(0, 3)
    if (isValidHeuristicName(prefix3)) {
      if (
        !isLikelyCompoundOrTitle(prefix3) &&
        HEURISTIC_NAME_TRAILING_ACTION_CHARS.has(prefix3[2] ?? "")
      ) {
        const prefix2 = rawToken.slice(0, 2)
        if (isValidHeuristicName(prefix2)) return prefix2
      }
      return prefix3
    }
  }
  if (rawToken.length >= 2) {
    const prefix2 = rawToken.slice(0, 2)
    if (isValidHeuristicName(prefix2)) return prefix2
  }
  return null
}

function findHeuristicCharacterMatches(
  text: string,
): Array<{ readonly name: string; readonly index: number; readonly end: number }> {
  const hits: Array<{ readonly name: string; readonly index: number; readonly end: number }> = []
  HEURISTIC_NAME_CANDIDATE_RE.lastIndex = 0
  let match: RegExpExecArray | null = HEURISTIC_NAME_CANDIDATE_RE.exec(text)
  while (match !== null) {
    const candidate = trimHeuristicCandidate(match[0])
    if (candidate) {
      hits.push({
        name: candidate,
        index: match.index,
        end: match.index + candidate.length,
      })
    }
    match = HEURISTIC_NAME_CANDIDATE_RE.exec(text)
  }
  return hits
}

function extractCharactersInText(
  text: string,
  matcher: CharacterMatcher,
): Array<{ readonly name: string; readonly index: number; readonly end: number; readonly known: boolean }> {
  const knownHits = findKnownCharacterMatches(text, matcher).map((h) => ({ ...h, known: true }))
  const heuristicHits = findHeuristicCharacterMatches(text)
    .filter((h) => !knownHits.some((k) => h.index < k.end && h.end > k.index))
    .map((h) => ({ ...h, known: false }))
  return [...knownHits, ...heuristicHits].sort((a, b) => a.index - b.index)
}

function findBestMentalVerbMatch(
  clause: string,
  catalog: readonly PovMentalVerbRule[],
): VerbMatch | null {
  let best: VerbMatch | null = null
  for (const rule of catalog) {
    const idx = clause.indexOf(rule.verb)
    if (idx < 0) continue
    if (!best) {
      best = { rule, index: idx }
      continue
    }
    const isHigherTier = rule.tier === "strong" && best.rule.tier !== "strong"
    const isSameTierLonger =
      rule.tier === best.rule.tier &&
      (rule.verb.length > best.rule.verb.length ||
        (rule.verb.length === best.rule.verb.length && idx < best.index))
    if (isHigherTier || isSameTierLonger) {
      best = { rule, index: idx }
    }
  }
  return best
}

function hasExternalInferenceMarker(prefixBeforeVerb: string): boolean {
  const windowText = prefixBeforeVerb.slice(Math.max(0, prefixBeforeVerb.length - 12))
  return EXTERNAL_INFERENCE_MARKERS.some((marker) => windowText.includes(marker))
}

function isInsidePovCognitionClause(
  sentenceBeforeVerb: string,
  povCharacter: string,
  matcher: CharacterMatcher,
): boolean {
  const povIdx = findKnownCharacterMatches(sentenceBeforeVerb, matcher).find(
    (h) => h.name === povCharacter,
  )?.index
  const fallbackIdx = povIdx ?? sentenceBeforeVerb.indexOf(povCharacter)
  if (fallbackIdx < 0) return false

  const afterPov = sentenceBeforeVerb.slice(fallbackIdx + povCharacter.length)
  return POV_COGNITION_LEAD_MARKERS.some((marker) => afterPov.includes(marker))
}

function splitSentences(strippedLine: string): readonly string[] {
  return strippedLine
    .split(/[。！？!?；;]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

function resolveClauseSubject(
  sentenceBeforeVerb: string,
  clauseBeforeVerb: string,
  matcher: CharacterMatcher,
  recentNamedSubject: string | null,
): SubjectMatch | null {
  const clauseChars = extractCharactersInText(clauseBeforeVerb, matcher)
  if (clauseChars.length > 0) {
    const last = clauseChars[clauseChars.length - 1]!
    return { name: last.name, viaPronoun: false, known: last.known }
  }

  const sentenceChars = extractCharactersInText(sentenceBeforeVerb, matcher)
  if (sentenceChars.length > 0) {
    const last = sentenceChars[sentenceChars.length - 1]!
    return { name: last.name, viaPronoun: false, known: last.known }
  }

  if (/[他她]/.test(clauseBeforeVerb) && recentNamedSubject) {
    const known = matcher.canonicalNames.includes(recentNamedSubject)
    return { name: recentNamedSubject, viaPronoun: true, known }
  }

  return null
}

function inferScenePovFromOpening(
  scene: PovSceneBlock,
  matcher: CharacterMatcher,
  catalog: readonly PovMentalVerbRule[],
): string | null {
  const probeLines = scene.lines.slice(0, 2)

  for (const line of probeLines) {
    const stripped = stripDirectDialogueFromLine(line.text)
    if (!stripped.trim()) continue

    const verbMatch = findBestMentalVerbMatch(stripped, catalog)
    if (verbMatch) {
      const prefix = stripped.slice(0, verbMatch.index)
      const chars = extractCharactersInText(prefix, matcher)
      if (chars.length > 0) {
        return chars[chars.length - 1]!.name
      }
    }

    // 若首行已明确出现开篇叙述角色（即使无心理动词），立即锁定为场景首段视点，避免次行头跳角色反抢视点
    const chars = extractCharactersInText(stripped, matcher)
    if (chars.length > 0) {
      return chars[0]!.name
    }
  }

  return null
}

function resolveScenePov(
  scene: PovSceneBlock,
  options: DetectPovHeadHopOptions,
  matcher: CharacterMatcher,
  catalog: readonly PovMentalVerbRule[],
): { readonly povCharacter: string | null; readonly povSource: PovResolutionSource } {
  const overrideRaw = options.scenePovOverrides?.[scene.sceneIndex]?.trim()
  if (overrideRaw) {
    const canonical = matcher.aliasToCanonical.get(overrideRaw) ?? overrideRaw
    return { povCharacter: canonical, povSource: "scene_override" }
  }

  const resetOnBreak = options.resetPovOnSceneBreak ?? true
  const globalRaw = options.povCharacter?.trim()
  if (globalRaw && (scene.sceneIndex === 1 || !resetOnBreak)) {
    const canonical = matcher.aliasToCanonical.get(globalRaw) ?? globalRaw
    return { povCharacter: canonical, povSource: "explicit" }
  }

  const inferred = inferScenePovFromOpening(scene, matcher, catalog)
  if (inferred) {
    return { povCharacter: inferred, povSource: "inferred" }
  }

  return { povCharacter: null, povSource: "unresolved" }
}

function buildExcerpt(rawLine: string, matchedVerb: string): string {
  const trimmed = rawLine.trim()
  if (trimmed.length <= 72) return trimmed
  const verbIdx = trimmed.indexOf(matchedVerb)
  if (verbIdx < 0) return `${trimmed.slice(0, 69)}...`
  const start = Math.max(0, verbIdx - 24)
  const end = Math.min(trimmed.length, verbIdx + matchedVerb.length + 32)
  const prefix = start > 0 ? "..." : ""
  const suffix = end < trimmed.length ? "..." : ""
  return `${prefix}${trimmed.slice(start, end)}${suffix}`
}

function classifyFindingScore(
  povSource: PovResolutionSource,
  verbTier: PovMentalVerbRule["tier"],
  subject: SubjectMatch,
): {
  readonly severity: PovHeadHopSeverity
  readonly confidence: PovHeadHopConfidence
  readonly confidenceScore: number
  readonly reasonCode: PovHeadHopReasonCode
} {
  if (subject.viaPronoun) {
    return {
      severity: "P2",
      confidence: "low",
      confidenceScore: 0.58,
      reasonCode: "non_pov_pronoun_mental_verb",
    }
  }

  if (verbTier === "moderate") {
    return {
      severity: "P2",
      confidence: "medium",
      confidenceScore: subject.known ? 0.68 : 0.62,
      reasonCode:
        povSource === "inferred"
          ? "non_pov_inferred_mental_verb"
          : "non_pov_explicit_mental_verb",
    }
  }

  if (povSource === "explicit" || povSource === "scene_override") {
    return {
      severity: "P1",
      confidence: "high",
      confidenceScore: subject.known ? 0.92 : 0.86,
      reasonCode: "non_pov_explicit_mental_verb",
    }
  }

  return {
    severity: "P1",
    confidence: "medium",
    confidenceScore: subject.known ? 0.8 : 0.74,
    reasonCode: "non_pov_inferred_mental_verb",
  }
}

function scanSceneForHeadHops(
  scene: PovSceneBlock,
  povCharacter: string | null,
  povSource: PovResolutionSource,
  matcher: CharacterMatcher,
  catalog: readonly PovMentalVerbRule[],
): { readonly findings: PovHeadHopFinding[]; readonly candidates: readonly string[] } {
  const findings: PovHeadHopFinding[] = []
  const sceneCandidates = new Set<string>()
  if (povCharacter) sceneCandidates.add(povCharacter)

  let recentNamedSubject: string | null = povCharacter

  for (const line of scene.lines) {
    const strippedLine = stripDirectDialogueFromLine(line.text)
    if (!strippedLine.trim()) continue

    const sentences = splitSentences(strippedLine)
    for (const sentence of sentences) {
      const sentenceChars = extractCharactersInText(sentence, matcher)
      for (const hit of sentenceChars) {
        sceneCandidates.add(hit.name)
      }

      const verbMatch = findBestMentalVerbMatch(sentence, catalog)
      if (!verbMatch || !povCharacter) {
        if (sentenceChars.length > 0) {
          recentNamedSubject = sentenceChars[sentenceChars.length - 1]!.name
        }
        continue
      }

      const sentenceBeforeVerb = sentence.slice(0, verbMatch.index)
      const commaParts = sentenceBeforeVerb.split(/[，,、]+/)
      const clauseBeforeVerb = commaParts[commaParts.length - 1] ?? sentenceBeforeVerb

      if (hasExternalInferenceMarker(clauseBeforeVerb)) {
        continue
      }

      const subject = resolveClauseSubject(
        sentenceBeforeVerb,
        clauseBeforeVerb,
        matcher,
        recentNamedSubject,
      )

      if (sentenceChars.length > 0) {
        recentNamedSubject = sentenceChars[sentenceChars.length - 1]!.name
      }

      if (!subject || subject.name === povCharacter) continue
      if (isInsidePovCognitionClause(sentenceBeforeVerb, povCharacter, matcher)) continue

      const scored = classifyFindingScore(povSource, verbMatch.rule.tier, subject)
      findings.push({
        id: `pov-hop-s${scene.sceneIndex}-l${line.lineNumber}-${findings.length + 1}`,
        sceneIndex: scene.sceneIndex,
        lineNumber: line.lineNumber,
        severity: scored.severity,
        confidence: scored.confidence,
        confidenceScore: scored.confidenceScore,
        activePovCharacter: povCharacter,
        intrudingCharacter: subject.name,
        matchedMentalVerb: verbMatch.rule.verb,
        excerpt: buildExcerpt(line.text, verbMatch.rule.verb),
        reasonCode: scored.reasonCode,
        requiresManualReview: true,
        scanNotice: POV_HEAD_HOP_SCAN_NOTICE,
      })
    }
  }

  return { findings, candidates: Array.from(sceneCandidates) }
}

/**
 * 场景级第三人称有限视角 POV 防「头跳（Head-Hopping）」确定性扫描入口。
 *
 * 100% 确定性词面规则，严格只读，输出 P1/P2 建议（不覆盖 P0 Consistency、不阻塞保存、不自动改写正文）。
 */
export function detectPovHeadHopping(
  text: string,
  options: DetectPovHeadHopOptions = {},
): PovHeadHopReport {
  const scenes = splitScenesForPovCheck(text)
  const matcher = buildCharacterMatcher(options)
  const catalog = buildMentalVerbCatalog(options.extraMentalVerbs)

  const sceneSummaries: PovSceneSummary[] = []
  const allFindings: PovHeadHopFinding[] = []
  const detectedSet = new Set<string>(matcher.canonicalNames)

  for (const scene of scenes) {
    const resolved = resolveScenePov(scene, options, matcher, catalog)
    const { findings, candidates } = scanSceneForHeadHops(
      scene,
      resolved.povCharacter,
      resolved.povSource,
      matcher,
      catalog,
    )
    for (const candidate of candidates) {
      detectedSet.add(candidate)
    }
    allFindings.push(...findings)
    sceneSummaries.push({
      sceneIndex: scene.sceneIndex,
      startLine: scene.startLine,
      endLine: scene.endLine,
      povCharacter: resolved.povCharacter,
      povSource: resolved.povSource,
      findingCount: findings.length,
      candidateCharacters: candidates,
    })
  }

  let p1Count = 0
  let p2Count = 0
  for (const finding of allFindings) {
    if (finding.severity === "P1") p1Count += 1
    else p2Count += 1
  }

  return {
    gatePolicy: GATE_POLICY,
    scanNotice: POV_HEAD_HOP_SCAN_NOTICE,
    sceneCount: scenes.length,
    totalFindings: allFindings.length,
    p1Count,
    p2Count,
    scenes: sceneSummaries,
    findings: allFindings,
    detectedCharacters: Array.from(detectedSet),
  }
}
