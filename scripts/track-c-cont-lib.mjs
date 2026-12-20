/**
 * track-c-cont-lib.mjs — Track C-Cont Node 24 零别名共享 CLI 工具库
 *
 * 模块加载约束（CRIT-03）：
 *   1. 静态导入严格限于 `node:*`，避免 Node 24 ESM 静态提升越过 registerHooks；
 *   2. 顶层首先注册无扩展名 `.ts`/`.tsx`/`/index.ts`/`/index.tsx` 解析器（仅以
 *      `typeof globalThis.__vitest_worker__ === "undefined"` 与全局 Symbol 守卫，
 *      以确保 Vitest 派生子进程在原生 Node 24 下也可正常加载扩展名省略的相对 TS 导入）；
 *   3. 随后通过顶层动态 `await import(...)` 加载 6 个零别名依赖的 `.ts` 模块并重导出。
 */
import { existsSync, readFileSync } from "node:fs"
import { registerHooks } from "node:module"
import { basename, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const TRACK_C_CONT_TS_HOOKS_SYMBOL = Symbol.for("qmai.trackCContTsHooksRegistered")

/**
 * 注册 Node 24 无扩展名 `.ts`/`.tsx` 解析钩子（受 Vitest worker 与全局 Symbol 幂等保护）。
 */
export function ensureTsHooksRegistered() {
  if (
    typeof globalThis.__vitest_worker__ === "undefined" &&
    !globalThis[TRACK_C_CONT_TS_HOOKS_SYMBOL]
  ) {
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (!specifier.startsWith(".")) return nextResolve(specifier, context)
        try {
          return nextResolve(specifier, context)
        } catch {
          const base = fileURLToPath(new URL(specifier, context.parentURL))
          const candidates = [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]
          for (const candidate of candidates) {
            if (existsSync(candidate)) {
              return nextResolve(pathToFileURL(candidate).href, context)
            }
          }
          throw new Error(`cannot resolve ${specifier} from ${context.parentURL}`)
        }
      },
    })
    globalThis[TRACK_C_CONT_TS_HOOKS_SYMBOL] = true
  }
}

ensureTsHooksRegistered()

const continuationTraining = await import("../src/lib/novel/pipeline/continuation-training.ts")
const mechanicalSlopCore = await import("../src/lib/novel/de-ai/mechanical-slop-core.ts")
const documentQualityGate = await import("../src/lib/novel/review/document-quality-gate.ts")
const binocularsContrast = await import("../eval-harness/novel-eval/binoculars-contrast.ts")
const multiScorer = await import("../eval-harness/novel-eval/multi-scorer.ts")
const checkpointDigest = await import("../src/lib/novel/pipeline/checkpoint-digest.ts")

export {
  continuationTraining,
  mechanicalSlopCore,
  documentQualityGate,
  binocularsContrast,
  multiScorer,
  checkpointDigest,
}

export const {
  DEFAULT_BLIND_TRAINING_CHAPTER_CAP,
  DEFAULT_BLIND_SPLIT_RATIO,
  DEFAULT_MIN_CHAPTER_CHARS,
  TrainingRuleSafetyError,
  quantizeTargetCharsBand,
  toBlindPredictorPrompt,
  assertBlindInputsLeakFree,
  buildBlindContinuationHoldouts,
  buildBlindContinuationPrompts,
  computeContinuationDiffMetrics,
} = continuationTraining

export const {
  slopScore,
  classifySlop,
  splitSentences,
  coefficientOfVariation,
  countOccurrences,
  isNearMatchAlteration,
  verifyProperNounInvariance,
} = mechanicalSlopCore

export const {
  runDocumentQualityGate,
  detectStage6MetaCommentaryLeak,
  detectGarbledTextFault,
} = documentQualityGate

export const {
  computeBinocularsContrastMetric,
  evaluateOfflineAiDetectionFpr,
} = binocularsContrast

export const {
  EVAL_DIMENSIONS,
  DEFAULT_MULTI_SCORER_CONFIG,
  computeMedian,
  computeTrimmedMean,
  computeSpearmanRankCorrelation,
  computeMae,
  evaluateMultiScorerDataset,
} = multiScorer

export const {
  stableStringify,
  computeCheckpointDigest,
  computeCheckpointDigestOf,
  hmacSha256Hex,
  verifyHmacSha256Hex,
} = checkpointDigest

const DECODE_ORDERS = ["utf-8", "gbk"]

export function round3(value) {
  return Math.round(value * 1000) / 1000
}

export function formatErrorMessage(err) {
  return err instanceof Error ? err.message : String(err)
}

export function writeCliError(tag, err, usageText) {
  const suffix = usageText ? `\n${usageText}` : ""
  process.stderr.write(`[${tag}] ERROR: ${formatErrorMessage(err)}${suffix}\n`)
}

export function isDirectCliRun(metaUrl) {
  if (!process.argv[1]) return false
  const entry = resolve(process.argv[1])
  const self = fileURLToPath(metaUrl)
  return entry === self || (process.platform === "win32" && entry.toLowerCase() === self.toLowerCase())
}

/**
 * 为 secret-mapping 条目建立多键索引（兼容 bookId:chN:arm、zero-padded、caseId 与文件名干）。
 */
export function buildSecretItemLookup(secretItems) {
  const idToSecret = new Map()
  const keyToId = new Map()
  for (const item of secretItems ?? []) {
    if (!item || typeof item.id !== "string" || !item.id) continue
    idToSecret.set(item.id, item)
    keyToId.set(item.id, item.id)
    const ch = item.chapterNumber ?? item.chapterIndex
    if (item.bookId && ch !== undefined && ch !== null && item.arm) {
      const chStr = String(ch)
      const pad3 = chStr.padStart(3, "0")
      keyToId.set(`${item.bookId}:ch${chStr}:${item.arm}`, item.id)
      keyToId.set(`${item.bookId}-ch${pad3}-${item.arm}`, item.id)
      keyToId.set(`${item.bookId}-ch${chStr}-${item.arm}`, item.id)
      keyToId.set(`${item.bookId}-ch${pad3}:${item.arm}`, item.id)
    }
    if (item.caseId && item.arm) {
      keyToId.set(`${item.caseId}-${item.arm}`, item.id)
      keyToId.set(`${item.caseId}:${item.arm}`, item.id)
    }
    if (typeof item.filename === "string" && item.filename.trim()) {
      keyToId.set(basename(item.filename.trim()).replace(/\.md$/i, ""), item.id)
    }
  }
  return { idToSecret, keyToId }
}

/**
 * 将 arm-telemetry.jsonl 中 `p0ConsistencyFailed === true` 的行解析回盲测 ID 集合。
 */
export function resolveTelemetryP0FailedIds(secretItems, telemetryRows) {
  const { keyToId } = buildSecretItemLookup(secretItems)
  const p0FailedIds = new Set()
  for (const row of telemetryRows ?? []) {
    if (row?.p0ConsistencyFailed !== true) continue
    const ch = row.chapterNumber ?? row.chapterIndex
    const hasCh = ch !== undefined && ch !== null
    const chStr = hasCh ? String(ch) : ""
    const pad3 = hasCh ? chStr.padStart(3, "0") : ""
    const fileStem =
      typeof row.outputFile === "string" && row.outputFile.trim()
        ? basename(row.outputFile.trim()).replace(/\.md$/i, "")
        : null
    const candidates = [
      typeof row.id === "string" ? row.id : null,
      row.bookId && hasCh && row.arm ? `${row.bookId}:ch${chStr}:${row.arm}` : null,
      row.bookId && hasCh && row.arm ? `${row.bookId}-ch${pad3}-${row.arm}` : null,
      row.bookId && hasCh && row.arm ? `${row.bookId}-ch${chStr}-${row.arm}` : null,
      row.bookId && hasCh && row.arm ? `${row.bookId}-ch${pad3}:${row.arm}` : null,
      row.caseId && row.arm ? `${row.caseId}-${row.arm}` : null,
      row.caseId && row.arm ? `${row.caseId}:${row.arm}` : null,
      fileStem,
    ]
    for (const candidate of candidates) {
      if (!candidate) continue
      const matched = keyToId.get(candidate)
      if (matched) {
        p0FailedIds.add(matched)
        break
      }
    }
  }
  return p0FailedIds
}

/** 读取并解码纯文本文件（UTF-8 严格优先，GBK 回退，剥离前导 BOM）。 */
export function readTextSmart(filePath) {
  const raw = readFileSync(filePath)
  for (const enc of DECODE_ORDERS) {
    try {
      const decoder = enc === "utf-8" ? new TextDecoder("utf-8", { fatal: true }) : new TextDecoder(enc)
      const text = decoder.decode(raw).replace(/^\uFEFF/, "")
      return { text, encoding: enc }
    } catch {
      // try next encoding
    }
  }
  return { text: raw.toString("utf8").replace(/^\uFEFF/, ""), encoding: "utf-8" }
}

/** 读取并解码 JSON（UTF-8 优先，GBK 回退）。返回 `{ obj, encoding } | null`。 */
export function readJsonSmart(filePath) {
  const raw = readFileSync(filePath)
  for (const enc of DECODE_ORDERS) {
    try {
      const decoder = enc === "utf-8" ? new TextDecoder("utf-8", { fatal: true }) : new TextDecoder(enc)
      const text = decoder.decode(raw).replace(/^\uFEFF/, "")
      return { obj: JSON.parse(text), encoding: enc }
    } catch {
      // try next encoding
    }
  }
  return null
}

/** 严格读取必填 JSON（缺失或语法错误抛出带标签异常）。 */
export function readJsonSmartStrict(filePath, label) {
  if (!existsSync(filePath)) {
    throw new Error(`${label} 文件不存在: ${filePath}`)
  }
  const decoded = readJsonSmart(filePath)
  if (!decoded) {
    throw new Error(`${label} JSON 解析失败（UTF-8/GBK 均无效）: ${filePath}`)
  }
  return decoded.obj
}

/** 读取 JSONL 文件（UTF-8 优先，GBK 回退）。 */
export function readJsonlSmart(filePath, label) {
  if (!existsSync(filePath)) {
    throw new Error(`${label} 文件不存在: ${filePath}`)
  }
  const { text } = readTextSmart(filePath)
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  return lines.map((line, idx) => {
    try {
      return JSON.parse(line)
    } catch (err) {
      throw new Error(
        `${label} 第 ${idx + 1} 行 JSONL 解析失败: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  })
}

/** 确定性 uint32 PRNG (Mulberry32)。 */
export function mulberry32(seed) {
  let a = seed >>> 0
  return function nextRandom() {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function shuffleWithRng(items, rng) {
  const arr = [...items]
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1))
    ;[arr[i], arr[j]] = [arr[j], arr[i]]
  }
  return arr
}

export function parseUint32(raw, flagName) {
  if (!/^\d+$/.test(String(raw ?? "").trim())) {
    throw new Error(`${flagName} requires an unsigned integer, got: ${String(raw)}`)
  }
  const num = Number(raw)
  if (!Number.isSafeInteger(num) || num < 0 || num > 0xffffffff) {
    throw new Error(`${flagName} out of uint32 range: ${String(raw)}`)
  }
  return num >>> 0
}

/** 计算文本句长变异系数 (CV = stddev / mean)。 */
export function computeSentenceLengthCV(text) {
  return round3(coefficientOfVariation(splitSentences(String(text ?? ""))))
}

function parseYamlScalar(rawVal) {
  const trimmed = rawVal.trim()
  if (trimmed === "true") return true
  if (trimmed === "false") return false
  if (trimmed === "null" || trimmed === "~") return null
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed)
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1)
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim()
    if (!inner) return []
    return inner.split(",").map((part) => parseYamlScalar(part))
  }
  return trimmed
}

/** 零外部依赖轻量 YAML frontmatter 解析器（兼容 UTF-8 BOM 与 CRLF）。 */
export function parseSimpleFrontmatter(raw) {
  const normalized = String(raw ?? "").replace(/^\uFEFF/, "")
  const match = normalized.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/)
  if (!match) {
    return { frontmatter: null, body: normalized }
  }
  const fm = {}
  for (const line of match[1].split(/\r?\n/)) {
    const kv = line.match(/^\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/)
    if (!kv) continue
    fm[kv[1]] = parseYamlScalar(kv[2])
  }
  return {
    frontmatter: fm,
    body: normalized.slice(match[0].length),
  }
}

const COMMON_CHINESE_SURNAMES = new Set(
  "赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜戚谢邹喻柏水窦章云苏潘葛奚范彭郎鲁韦昌马苗凤花方俞任袁柳酆鲍史唐费廉岑薛雷贺倪汤滕殷罗毕郝邬安常乐于时傅皮卞齐康伍余元卜顾孟平黄和穆萧尹姚邵湛汪祁毛禹狄米贝明臧计伏成戴谈宋茅庞熊纪舒屈项祝董梁杜阮蓝闵席季麻强贾路娄危江童颜郭梅盛林刁钟徐邱骆高夏蔡田樊胡凌霍虞万支柯昝管卢莫经房裘缪干解应宗丁宣邓郁单杭洪包诸左石崔吉钮龚程嵇邢滑裴陆荣翁荀羊於惠甄曲家封芮羿储靳汲邴糜松井段富巫乌焦巴弓牧隗山谷车侯宓蓬全郗班仰秋仲伊宫宁仇栾暴甘钭厉戎祖武符刘景詹束龙叶幸司韶郜黎蓟薄印宿白怀蒲邰从鄂索咸籍赖卓蔺屠蒙池乔阴郁胥能苍双闻莘党翟谭贡劳逄姬申扶堵冉宰郦雍却璩桑桂濮牛寿通边扈燕冀郏浦尚农温别庄晏柴瞿阎充慕连茹习宦艾鱼容向古易慎戈廖庾终暨居衡步都耿满弘匡国文寇广禄阙东欧殳沃利蔚越夔隆师巩厍聂晁勾敖融冷訾辛阚那简饶空曾毋沙乜养鞠须丰巢关蒯相查后荆红游竺权逯盖益桓公".split(""),
)

const NON_NAME_TWO_CHAR_PREFIXES = new Set([
  "时间", "时候", "时代", "时分", "地方", "方面", "方向", "方法", "方式", "现在", "目前",
  "已经", "一直", "一切", "一起", "一样", "一边", "一些", "一阵", "一声", "一道", "一眼",
  "没有", "可能", "应该", "必须", "知道", "明白", "觉得", "认为", "发现", "看见", "听见",
  "森林", "林子", "林木", "林间", "山林", "陈旧", "陈设", "高大", "高处", "高山", "万里",
  "万一", "长久", "长期", "长街", "金色", "金属", "金融", "白色", "白光", "白纸", "白天",
  "黄色", "黄昏", "红色", "红光", "黑色", "黑夜", "黑暗", "蓝天", "青色", "清晨", "清楚",
  "周身", "周围", "四周", "周末", "左右", "前后", "上下", "东西", "南北", "心中", "心里",
  "手上", "手里", "目光", "眼神", "声音", "空气", "身影", "脚步", "脸色", "眉头", "嘴角",
  "这个", "那个", "这些", "那些", "这样", "那样", "这里", "那里", "自己", "他们", "她们",
  "我们", "你们", "人们", "大家", "有人", "无人", "所有人", "任何人", "于是", "如果",
  "因为", "所以", "虽然", "但是", "然而", "不过", "只是", "就是", "还是", "或者", "并且",
  "而且", "不仅", "甚至", "其实", "显然", "似乎", "仿佛", "原本", "本来", "终于", "突然",
  "忽然", "立刻", "马上", "渐渐", "慢慢", "悄悄", "轻轻", "微微", "缓缓", "默默", "急忙",
  "今天", "明天", "昨天", "今晚", "明早", "当年", "当初", "如今", "以后", "以前", "之后",
  "之前", "随后", "接着", "同时", "此刻", "此时", "片刻", "瞬间", "半晌", "良久", "许久",
  "何况", "何故", "何必", "何故", "何处", "如何", "何尝", "马车", "马蹄", "石头", "石板",
  "水声", "风声", "雨声", "木门", "铁门", "窗户", "桌子", "椅子", "屋子", "房间", "院子",
])

const ACTION_OR_SPEECH_FOLLOW_RE = /^(?:说|道|问|笑|看|走|推|拉|握|抬|低声|转身|点头|摇头|皱眉|沉默|盯|望|站|坐|咬|冷笑|开口|停|想|记得|取|拿)/
const NON_NAME_TRAILING_PARTICLES = new Set(
  "的了着过在是有不也就才又再还很太真更最只把被将给从向对和与或而但却因为所以如若虽然其这那哪什么谁怎几多少一二三四五六七八九十百千万个次件条本张只头位名口句声步天年月日光点分秒里外上下前后左右中内间边旁处端心手眼脚身脸说问道笑看走推拉握抬盯望站坐咬停想".split(""),
)
const NAME_INTRO_PREFIX_RE = /(?:父亲|母亲|师父|朋友|名叫|叫作|叫|找到|找|问|对|向|给)$/

/**
 * 零 LLM 确定性中文/小说专名抽取（用于 Step 2 机械专名不变性预检）。
 * 优先合并外部传入的 `extraNouns`，再从原文提取高频人名、称谓与《书名/器物名》/地名。
 */
export function extractProperNounsFromText(text, extraNouns = []) {
  const clean = String(text ?? "").replace(/^\uFEFF/, "")
  const counts = new Map()
  const addCandidate = (raw, weight = 1) => {
    const token = String(raw ?? "").trim()
    if (token.length < 2 || token.length > 12) return
    if (NON_NAME_TWO_CHAR_PREFIXES.has(token)) return
    counts.set(token, (counts.get(token) ?? 0) + weight)
  }

  for (const extra of extraNouns) {
    const trimmed = String(extra ?? "").trim()
    if (trimmed.length >= 2) counts.set(trimmed, (counts.get(trimmed) ?? 0) + 10)
  }

  for (const match of clean.matchAll(/《([\u4e00-\u9fffA-Za-z0-9·]{2,12})》/g)) {
    addCandidate(match[1], 3)
  }

  for (const match of clean.matchAll(/([老小阿][\u4e00-\u9fff])(?=[^\u4e00-\u9fff]|$)/g)) {
    const cand = match[1]
    if (COMMON_CHINESE_SURNAMES.has(cand[1])) addCandidate(cand, 2)
  }

  for (let i = 0; i < clean.length - 1; i += 1) {
    const ch = clean[i]
    if (!COMMON_CHINESE_SURNAMES.has(ch)) continue
    const ch1 = clean[i + 1]
    if (!/[\u4e00-\u9fff]/.test(ch1) || NON_NAME_TRAILING_PARTICLES.has(ch1)) continue
    const ch2 = clean[i + 2] ?? ""
    const prefixCtx = clean.slice(Math.max(0, i - 4), i)
    if (/[\u4e00-\u9fff]/.test(ch2) && !NON_NAME_TRAILING_PARTICLES.has(ch2)) {
      const tri = clean.slice(i, i + 3)
      const afterTri = clean.slice(i + 3, i + 6)
      const triBoost = ACTION_OR_SPEECH_FOLLOW_RE.test(afterTri) || NAME_INTRO_PREFIX_RE.test(prefixCtx) ? 2 : 1
      if (countOccurrences(clean, tri) >= 2 || NAME_INTRO_PREFIX_RE.test(prefixCtx)) {
        addCandidate(tri, triBoost)
      }
    }
    const bi = clean.slice(i, i + 2)
    const afterBi = clean.slice(i + 2, i + 5)
    const biBoost = ACTION_OR_SPEECH_FOLLOW_RE.test(afterBi) || NAME_INTRO_PREFIX_RE.test(prefixCtx) ? 2 : 1
    if (!NON_NAME_TWO_CHAR_PREFIXES.has(bi)) {
      addCandidate(bi, biBoost)
    }
  }

  for (const match of clean.matchAll(/([\u4e00-\u9fff]{2,5}(?:村|镇|城|宗|派|阁|殿|峰|谷|钥匙|铁匣))/g)) {
    addCandidate(match[1], 1)
  }

  const out = []
  for (const [token, score] of counts.entries()) {
    const occ = countOccurrences(clean, token)
    if (extraNouns.includes(token) || (occ >= 2 && score >= 2) || score >= 4) {
      out.push(token)
    }
  }
  return [...new Set(out)].sort((a, b) => b.length - a.length || a.localeCompare(b))
}

/**
 * 评估 Step 2 臂输出的专名不变性 P0 门控（兼容“续写后缀”与“全章重写”两类输出）：
 * - 对全章重写（与 prefixExcerpt 高度重叠），任一 dropped/altered 均判 P0 违例；
 * - 对续写后缀，聚焦近形篡改 (`altered`，并剔除同文本内其他合法已知专名造成的交叉误报)。
 */
export function evaluateProperNounP0({ prefixExcerpt, armOutput, knownProperNouns }) {
  const baseCheck = verifyProperNounInvariance(prefixExcerpt, armOutput, knownProperNouns)
  const trimmedPrefix = String(prefixExcerpt ?? "").trim()
  const trimmedOut = String(armOutput ?? "").trim()

  let overlapCount = 0
  let totalChunks = 0
  for (let i = 0; i + 20 <= trimmedPrefix.length; i += 40) {
    totalChunks += 1
    if (trimmedOut.includes(trimmedPrefix.slice(i, i + 20))) overlapCount += 1
  }
  const isFullRewrite =
    totalChunks > 0 && trimmedOut.length >= trimmedPrefix.length * 0.7 && overlapCount / totalChunks >= 0.35

  const filteredAltered = baseCheck.altered.filter((noun) => {
    let maskedAfter = trimmedOut
    for (const other of knownProperNouns) {
      if (other !== noun && other.length >= 2) {
        maskedAfter = maskedAfter.split(other).join(" ")
      }
    }
    return isNearMatchAlteration(noun, maskedAfter)
  })

  const failed = isFullRewrite
    ? baseCheck.dropped.length > 0 || filteredAltered.length > 0
    : filteredAltered.length > 0

  return {
    failed,
    isFullRewrite,
    dropped: baseCheck.dropped,
    altered: filteredAltered,
    preserved: baseCheck.preserved,
  }
}
