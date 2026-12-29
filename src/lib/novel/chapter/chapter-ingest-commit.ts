/**
 * chapter-ingest (A) 波拆分第 2 步：快照提交段。
 *
 * 承载 `ingestChapter` 的**提交点**（commit-then-project 的 commit 部分）：
 *   实体链接/校验 → 快照落盘 → 章节摄取产物 → facts-store
 *   接线 → canon 影子双写钩子。
 *
 * 设计约束（只搬不改）：
 *   - 两个非致命 `try/catch`（校验失败、facts-store 写入）的
 *     **吞错边界与日志文案零变化**。它们的存在是既有契约：任何一环失败都不得
 *     阻断提交点，否则「章已摄取但快照未落盘」的中间态会变成不可恢复。
 *   - 提交顺序不可调换：`saveSnapshot` 先于 `saveChapterIngestOutput`，两者都
 *     先于 facts-store 与 canon 双写。
 *
 * `runCanonDualWriteHook` 由调用方注入（它定义在母模块，直接 import 会造成
 * 运行时循环依赖），签名与母模块导出一致。
 */
import { readFile, writeFileAtomic } from "@/commands/fs"
import { logger, toErrorMessage } from "@/lib/utils"
import { computeCheckpointDigest } from "../pipeline/checkpoint-digest"
import { clearTemporalFactsCache } from "../context/context-engine"
import {
  linkSnapshotEntities,
  validateCanonConflicts,
  validateEntityReferences,
} from "./chapter-ingest-entity-validation"
import { parseCanonFactTriple, parseFactsSubject } from "./chapter-ingest-utils"
import type { FactRecord, FactsFileShape } from "../canon/facts-store"
import type { PromotionIndexMode, PromotionRecord, PromotionStore } from "../memory/promotion-bridge"
import { runTruthAuthorityCheck } from "../kernel/truth-authority-adapter"
import {
  archiveSnapshotJson,
  isMissingFile,
  readSnapshotForReplacement,
  saveChapterIngestOutput,
  saveSnapshot,
  withSnapshotWriteLock,
} from "./chapter-ingest-snapshot-io"
import { materializeNextCurrentSnapshot } from "./chapter-ingest-history"
import { withProjectLock } from "../novel-locks"
import type { EmbeddingConfig } from "@/types/app-config"
import type { CanonDualWriteDeps, ShadowWriteReport } from "../canon/canon-dual-write"
import type { ChapterSnapshot } from "./chapter-ingest"

/**
 * 本次 ingest 实际读到章节源（仅局部/内部传递；`originalContent` 绝不进入
 * 对外 receipt 或日志）。`readPath` 是 ingestChapter 自己的 chapterPath 实参，
 * 即 resolveIngestTarget 传给它 readFile 的同一个字符串。
 */
export interface IngestSourceRead extends IngestSourceBinding {
  originalContent: string
  /** 仅内部传递给双写偏移定位（绝不进入 sourceBinding 或对外 receipt）。 */
  body?: string
}

/** 可发布的无正文源引用（receipt / sourceBinding 的唯一形态）。 */
export interface IngestSourceBinding {
  readPath: string
  chapterNumber: number
  /** 完整 parsed.body 原始字符串的 SHA-256（无 trim/slice/规范化）。 */
  bodySha256: string
  /** 完整章节文件 content 原始字符串的 SHA-256。 */
  contentSha256: string
}

/**
 * 本次实际 Canon 双写 outcome（原 report/跳过/失败原样透传）。
 * `skipped` 只表示未发生 canon 写；`completed` 携带既有 ShadowWriteReport。
 */
export type CanonDualWriteOutcome =
  | { status: "skipped"; reason: "no_deps" | "not_eligible" | "no_facts" }
  | { status: "completed"; report: ShadowWriteReport }
  | { status: "failed"; reason: string }

/**
 * 提取提交点的瞬时 receipt：绑定本次读到的源、saver 实际序列化的 normalized
 * snapshot 身份/JSON SHA 与同一调用的 Canon outcome。不含正文文本。
 */
export interface IngestCommitReceipt {
  readPath: string
  chapterNumber: number
  bodySha256: string
  contentSha256: string
  /** saver 写盘对象的 snapshotId（取自 ensureSnapshotIdentity）。 */
  snapshotIdAtExtractionCommit: string | null
  /** snapshot 自身 revision（≠ 正文 revision，≠ Canon IPC max_revision）。 */
  snapshotRevisionAtExtractionCommit: number | null
  /** 与 saver 实际 JSON 写入同样序列化的 normalized snapshot 的 SHA-256。 */
  snapshotJsonSha256AtExtractionCommit: string
  canonOutcome: CanonDualWriteOutcome
}

/**
 * 提交点的 discriminated 结果：成功只有 `committed`，拒绝三分支只携带无正文的
 * `sourceReadRef`（未捕获源时为 null），绝不携带 snapshot/Canon 字段。
 */
export type CommitIngestSnapshotResult =
  | {
      status: "committed"
      /** saver 实际返回并序列化落盘的 normalized snapshot（identity 已就位）。 */
      snapshot: ChapterSnapshot
      canonOutcome: CanonDualWriteOutcome
      /** 本次提交实际绑定的源；legacy 无 sourceRead 调用为 null（不等于已绑定）。 */
      sourceBinding: IngestSourceBinding | null
      /** 成功 receipt；legacy 无 sourceRead 调用为 null。 */
      receipt: IngestCommitReceipt | null
      /** facts.json 读写失败标志（仅 committed 携带；拒绝分支无此字段）。 */
      factsStoreFailed: boolean
      /** Issue #93：本次同步在 facts.json 中闭合/取代的旧事实条数（可选，默认省略或 0）。 */
      factsSupersededCount?: number
    }
  | { status: "source_changed"; sourceReadRef: IngestSourceBinding | null }
  | { status: "source_unavailable"; sourceReadRef: IngestSourceBinding | null; reason: string }
  | { status: "cancelled"; sourceReadRef: IngestSourceBinding | null }

export interface CommitIngestSnapshotParams {
  /** 显式单章再摄取的唯一正式源复核（写锁内最早执行；undefined = 跳过）。 */
  verifySourceIdentity?: () => Promise<void>
  /** saveSnapshot+saveChapterIngestOutput 失败的持久化记账（调用方实现重试策略；undefined = 不记）。 */
  /** 显式再摄取在写入当前快照前先持久化待完成状态。 */
  onPersistenceStart?: () => Promise<void>
  onPersistenceFailure?: (error: string) => Promise<void>
  pp: string
  snapshot: ChapterSnapshot
  /** 章节 frontmatter（canon 双写资格判定与标题提取）。 */
  fm: Record<string, unknown>
  /** canon 双写依赖（缺省 = 空操作）。 */
  canonDualWriteDeps?: CanonDualWriteDeps
  /**
   * canon 影子双写钩子。由母模块注入以避免 `chapter-ingest` ↔ 本模块的
   * 运行时循环依赖；语义与母模块导出的 `runCanonDualWriteHook` 完全一致。
   */
  runCanonDualWriteHook: (
    deps: CanonDualWriteDeps | undefined,
    projectPath: string,
    fm: Record<string, unknown>,
    snapshot: ChapterSnapshot,
    now: number,
    chapterText?: string,
    hookOptions?: { embeddingConfig?: EmbeddingConfig },
  ) => Promise<CanonDualWriteOutcome>
  /**
   * 本次实际读取的章节源（生产 ingest 必须传入）。缺省 = 既有 leaf 直调兼容
   * 路径：不去读第二遍源、sourceBinding/receipt 为 null。
   */
  sourceRead?: IngestSourceRead
  /** 同一 AbortSignal（提交前取消检查用；缺省 = 无取消语义）。 */
  signal?: AbortSignal
  /** 可选：仅当 enabled 为 true 时透传给双写实体向量化。 */
  embeddingConfig?: EmbeddingConfig
}

/** 内部源观察值 → 可发布的无正文引用。 */
function toSourceBinding(sourceRead: IngestSourceRead): IngestSourceBinding {
  return {
    readPath: sourceRead.readPath,
    chapterNumber: sourceRead.chapterNumber,
    bodySha256: sourceRead.bodySha256,
    contentSha256: sourceRead.contentSha256,
  }
}

function invokeCanonDualWriteHook(params: CommitIngestSnapshotParams, committedSnapshot: ChapterSnapshot) {
  const chapterText = params.sourceRead ? (params.sourceRead.body ?? params.sourceRead.originalContent) : undefined
  const tailArgs: [chapterText?: string, hookOptions?: { embeddingConfig?: EmbeddingConfig }] =
    params.embeddingConfig !== undefined
      ? [chapterText, { embeddingConfig: params.embeddingConfig }]
      : params.sourceRead ? [chapterText] : []
  return params.runCanonDualWriteHook(params.canonDualWriteDeps, params.pp, params.fm, committedSnapshot, Date.now(), ...tailArgs)
}

async function runCommitSnapshotValidation(
  pp: string,
  snapshot: ChapterSnapshot,
  chapterContent?: string,
): Promise<void> {
  try {
    const linkWarnings = await linkSnapshotEntities(pp, snapshot)
    const entityWarnings = await validateEntityReferences(pp, snapshot)
    const canonWarnings = chapterContent !== undefined
      ? await validateCanonConflicts(pp, snapshot, { chapterContent })
      : await validateCanonConflicts(pp, snapshot)
    // 48号报告 §六-① truth-authority 生产接线（孤儿激活）:
    // validateCanonConflicts 后、runCanonDualWriteHook 前插入纯机械冲突检测。
    // 冲突转 NovelReviewResult[] 追加到 validationWarnings（可见不阻断 Track A 门控）。
    // 纯函数零 IO/LLM，失败不阻断主 ingest（与外层 try/catch 安全网一致）。
    const truthAuthorityWarnings = runTruthAuthorityCheck(snapshot)
    snapshot.validationWarnings = [...linkWarnings, ...entityWarnings, ...canonWarnings, ...truthAuthorityWarnings]
    snapshot.entityIsNew = snapshot.entityIsNew || {}
  } catch (err) {
    const detail = toErrorMessage(err)
    logger.warn("Chapter Ingest", "Validation failed", { error: detail })
    // DEF-034: 校验阶段抛错时严禁把 validationWarnings 清空为 [] 落盘伪造“零冲突”，显式落盘 validation_failed 告警。
    snapshot.validationWarnings = [
      {
        type: "validation_failed",
        message: `章节实体/正史校验异常（未完成冲突核验）：${detail}`,
      },
    ]
    snapshot.entityIsNew = {}
  }
}

export interface ParsedFactEntry {
  subject: string
  predicate: string
  object: string
  structured: boolean
}

const LEADING_LIST_MARKER_RE = /^\s*(?:[-*•·—–]+|\d+[.、)）]|（\d+）|\(\d+\))\s*/
const OUTER_WRAPPER_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["《", "》"],
  ["「", "」"],
  ["『", "』"],
  ["【", "】"],
  ["[", "]"],
  ["（", "）"],
  ["(", ")"],
  ["\"", "\""],
  ["“", "”"],
  ["'", "'"],
  ["‘", "’"],
]
const TRAILING_PUNCT_RE = /[，,。；;！？!?、：:\s]+$/
const TRAILING_PARTICLE_RE = /(?:的|在|于|与|和|将|把|被|向|对|从|给|让|使|已|正|曾|仍|并|而|且|却|又|也|都|才|就)+$/

const COGNITIVE_SUBJECT_VERB_RE = /(?:得知|听说|怀疑|担心|发现|以为|料到|听闻)/
const LEADING_ADVERBIAL_CLAUSE_RE =
  /^(?:在|当|经|经过|由于|因为|随着|随后|此后|次日|当晚|如今|目前|截至|第\d+章)/
const UNSTRUCTURED_UPDATE_CUE_RE =
  /(?:改为|变为|调整为|升至|降至|增至|跌至|涨至|突破|不再|取消|终止|作废|解除|改由|转为|清零|归零|还清|结清|仅剩|剩余|提高至|下调至)/
const NUMERIC_OR_RATIO_RE = /(?:\d+|[一二三四五六七八九十百千万亿两半成折%％]+)/
const CONTRACT_TOPIC_KEYWORDS: readonly string[] = [
  "分红",
  "分成",
  "抽成",
  "供货",
  "采买",
  "采购",
  "租赁",
  "对赌",
  "代理",
  "经销",
  "合作",
  "独家",
  "借款",
  "赊账",
  "承包",
  "股权",
  "股份",
  "分账",
  "灵药",
  "丹药",
  "灵石",
  "药材",
  "矿脉",
  "商路",
  "关税",
  "地租",
]

const ENRICHED_PREDICATE_RULES: ReadonlyArray<{
  pattern: RegExp
  predicate: string
  objectPrefix?: string
  keepVerbInObject?: boolean
  rejectCognitiveSubject?: boolean
}> = [
  {
    pattern: /^(.+?)(?:离开|逃离|撤离)(.+)$/,
    predicate: "位置",
    objectPrefix: "已离开:",
  },
  {
    pattern: /^(.+?)(?:抵达|到达|来到|回到|前往|进入|退守|驻扎于|驻扎在|藏身于|藏身在|关押于|关押在|被囚于|被困于|身在|落在|迁至|移居)(.+)$/,
    predicate: "位置",
  },
  {
    pattern: /^(.+?)(?:突破至|突破到|晋升为|晋升至|晋入|踏入|迈入|跌落至|跌回|停留在|修为达到|境界达到)(.+)$/,
    predicate: "修为",
  },
  {
    pattern: /^(.+?)(?:退股|放弃分红|取消分红|终止分红)(.*)$/,
    predicate: "分红份额",
    objectPrefix: "已退出:",
    keepVerbInObject: true,
  },
  {
    pattern:
      /^(.+?)(?:分红比例调整为|分红比例定为|分红比例改为|分红比例升至|分红比例降至|分红调整为|分红定为|分红改为|分红升至|分红降至|分红变为|分红提高至|分红提高到|分红下调至|分红提升至|分红为|分成比例调整为|分成比例定为|分成比例改为|分成调整为|分成改为|分成定为|分成为|抽成比例调整为|抽成调整为|抽成定为|抽成改为|抽成降至|抽成升至|抽成为|占股比例增至|占股比例降至|占股比例达到|占股增至|占股降至|占股达到|占股达|占股变为|占股为|占股|持股比例增至|持股比例降至|持股比例达到|持股增至|持股降至|持股达到|持股为|持股|控股比例达到|控股比例为)(.+)$/,
    predicate: "分红份额",
  },
  {
    pattern: /^(.+?)(?:撕毁|作废|解除|终止|废除|违背|违约|毁约|撤销)(?:了)?(.+)$/,
    predicate: "契约",
    objectPrefix: "已解除:",
  },
  {
    pattern: /^(.+?)(?:改签|重签|续签|修订|变更)(?:了)?(.+)$/,
    predicate: "契约",
    objectPrefix: "已变更:",
  },
  {
    pattern: /^(.+?)(?:签署|签订|签下|立下|订立|缔结|达成|确立|约定)(?:了)?(.+)$/,
    predicate: "契约",
  },
  {
    pattern: /^(.+?)(?:还清|结清|清偿)(.*)$/,
    predicate: "营收账目",
    keepVerbInObject: true,
  },
  {
    pattern:
      /^(.+?)(?:(?:月|日|季|年|单月|首月|本季|全年|累计)?(?:营收|收入|流水|利润|纯利|净利|盈利|收益|营业额|销售额|成交额|产值|估值|市值|业绩|亏损|赤字|账面盈余|账面资金|资金储备|现金流|欠款|债务|负债)(?:达到|达|增至|升至|涨至|突破至|突破到|突破|攀升至|跃升至|跌至|降至|缩水至|变为|调整为|定为|改为|为|仅剩|剩余|清零|归零)?|(?:创收|入账|获利|净赚|分红入账|结算分红))(.+)$/,
    predicate: "营收账目",
  },
  {
    pattern:
      /^(.+?)(?:(?:定价|售价|价格|报价|单价|标价|进价|批发价|零售价)(?:调整为|定为|改为|调至|涨至|升至|降至|跌至|提至|变为|为)|涨价至|降价至|提价至|跌价至)(.+)$/,
    predicate: "定价",
  },
  {
    pattern:
      /^(.+?)(失去控制权|丧失控制权|交出控制权|转让经营权|出让股权|撤资|清盘|倒闭|停业|被查封|查封)(.*)$/,
    predicate: "经营权属",
    keepVerbInObject: true,
  },
  {
    pattern:
      /^(.+?)(?:收购|并购|接管|接手|控股|掌控|掌管|承包|租下|买下|盘下|拿下|独揽|垄断|代理|经销)(?:了)?(.+)$/,
    predicate: "经营权属",
  },
  {
    pattern: /^(.+?)(?:获得|得到|拿到|拾得|夺得|收服|炼成|炼制出|装备|佩戴)(.+)$/,
    predicate: "持有",
  },
  {
    pattern: /^(.+?)(?:交出|遗失|赠予|毁掉)(.+)$/,
    predicate: "持有",
    objectPrefix: "已失去:",
  },
  {
    pattern: /^(.+?)(?:学会|领悟|习得|掌握)(.+)$/,
    predicate: "能力",
  },
  {
    pattern: /^(.+?)(身亡|阵亡|战死|陨落|死亡|重伤|昏迷|中毒|苏醒|痊愈|复活|失踪|被俘|获救)(.*)$/,
    predicate: "生命状态",
    keepVerbInObject: true,
    rejectCognitiveSubject: true,
  },
  {
    pattern: /^(.+?)(?:叛出|脱离)(.+)$/,
    predicate: "身份",
    objectPrefix: "已脱离:",
  },
  {
    pattern: /^(.+?)(?:就任|升任|贬为|降为|封为|拜入|加入)(.+)$/,
    predicate: "身份",
  },
  {
    pattern: /^(.+?)(?:背叛)(.+)$/,
    predicate: "关系",
    objectPrefix: "已背叛:",
  },
  {
    pattern: /^(.+?)(?:结盟于|结盟|效忠于|归顺)(.+)$/,
    predicate: "关系",
  },
]

function hasSharedContractTopic(priorObject: string, incomingObject: string): boolean {
  const cleanPrior = priorObject.replace(/^(?:已解除:|已变更:)/, "")
  const cleanIncoming = incomingObject.replace(/^(?:已解除:|已变更:)/, "")
  if (!cleanPrior || !cleanIncoming) return false
  for (const kw of CONTRACT_TOPIC_KEYWORDS) {
    if (cleanPrior.includes(kw) && cleanIncoming.includes(kw)) {
      return true
    }
  }
  return false
}

function matchesContractTarget(priorObject: string, target: string): boolean {
  if (priorObject === target) return true
  if (target.length >= 2 && (priorObject.includes(target) || target.includes(priorObject))) return true
  return hasSharedContractTopic(priorObject, target)
}

function shouldSupersedeContractFact(priorObject: string, incomingObject: string): boolean {
  if (incomingObject.startsWith("已解除:")) {
    return matchesContractTarget(priorObject, incomingObject.slice("已解除:".length).trim())
  }
  if (incomingObject.startsWith("已变更:")) {
    return matchesContractTarget(priorObject, incomingObject.slice("已变更:".length).trim())
  }
  return hasSharedContractTopic(priorObject, incomingObject)
}

function shouldSupersedeOwnershipFact(priorObject: string, incomingObject: string): boolean {
  const closingMatch = incomingObject.match(
    /^(?:失去控制权|丧失控制权|交出控制权|转让经营权|出让股权|撤资|清盘|倒闭|停业|被查封|查封)(.*)$/,
  )
  if (!closingMatch) return false
  const target = (closingMatch[1] ?? "").trim()
  return target.length === 0 || priorObject === target || priorObject.includes(target) || target.includes(priorObject)
}

function shouldSupersedeActiveFact(
  predicate: string,
  priorObject: string,
  incomingObject: string,
): boolean {
  if (priorObject === incomingObject) return false
  if (predicate === "位置") {
    return incomingObject.startsWith("已离开:") ? priorObject === incomingObject.slice("已离开:".length) : true
  }
  if (predicate === "身份") {
    return incomingObject.startsWith("已脱离:") ? priorObject === incomingObject.slice("已脱离:".length) : true
  }
  if (predicate === "持有") {
    return incomingObject.startsWith("已失去:") && priorObject === incomingObject.slice("已失去:".length)
  }
  if (predicate === "关系") {
    return incomingObject.startsWith("已背叛:") && priorObject === incomingObject.slice("已背叛:".length)
  }
  if (predicate === "能力") {
    // 能力为天然多值谓词，不自动覆盖既有不同能力
    return false
  }
  if (predicate === "契约") {
    return shouldSupersedeContractFact(priorObject, incomingObject)
  }
  if (predicate === "经营权属") {
    return shouldSupersedeOwnershipFact(priorObject, incomingObject)
  }
  // 其余结构化单值属性谓词（如 修为/生命状态/官职/境界/分红份额/营收账目/定价 等）跨章取值变更时闭合旧值
  return true
}

function stripLeadingSubjectFromState(text: string, subject: string): string {
  let out = text.replace(LEADING_LIST_MARKER_RE, "").trim()
  if (subject && out.startsWith(subject)) {
    out = out.slice(subject.length).replace(/^[：:，,\s]+/, "").trim()
  }
  return out
}

function commonLeadingCjkPrefixLength(a: string, b: string): number {
  const maxLen = Math.min(a.length, b.length)
  let len = 0
  while (len < maxLen && a[len] === b[len]) {
    if (!/[\u4e00-\u9fff]/.test(a[len]!)) break
    len += 1
  }
  return len
}

/**
 * Issue #148：对未命中结构化三元组但同主语、同指标前缀的非结构化 `状态` 事实做保守跨章取代判定，
 * 避免长句商战/账目事实永远 `supersededFactsCount=0`，同时绝不误伤无关多属性（如“持剑”与“新伤”）。
 */
function shouldSupersedeUnstructuredStateFact(
  subject: string,
  priorObject: string,
  incomingObject: string,
): boolean {
  if (!subject || subject === "未知主体") return false
  if (priorObject === incomingObject) return false
  const priorBody = stripLeadingSubjectFromState(priorObject, subject)
  const incomingBody = stripLeadingSubjectFromState(incomingObject, subject)
  if (!priorBody || !incomingBody || priorBody === incomingBody) return false
  const sharedLen = commonLeadingCjkPrefixLength(priorBody, incomingBody)
  if (sharedLen < 2) return false
  const priorRest = priorBody.slice(sharedLen).trim()
  const incomingRest = incomingBody.slice(sharedLen).trim()
  if (!priorRest || !incomingRest || priorRest === incomingRest) return false
  if (UNSTRUCTURED_UPDATE_CUE_RE.test(incomingBody)) return true
  if (NUMERIC_OR_RATIO_RE.test(priorRest) && NUMERIC_OR_RATIO_RE.test(incomingRest)) return true
  return false
}

const PREDICATE_SYNONYM_MAP: Readonly<Record<string, string>> = {
  位于: "位置",
  身处: "位置",
  居住于: "位置",
  拥有: "持有",
  失去: "持有",
  担任: "身份",
  成为: "身份",
  已成为: "身份",
  属于: "归属",
}

function stripOuterWrappers(text: string): string {
  let out = text.trim()
  let changed = true
  while (changed && out.length >= 2) {
    changed = false
    for (const [open, close] of OUTER_WRAPPER_PAIRS) {
      if (out.startsWith(open) && out.endsWith(close) && out.length > open.length + close.length) {
        out = out.slice(open.length, out.length - close.length).trim()
        changed = true
      }
    }
  }
  return out
}

/**
 * 清洗被截断或携带列表前缀/残缺虚词的事实主语（Issue #93 / #114）。
 * 优先按子句边界截取完整名词短语，避免在中文词语中间硬截 20 字。
 */
export function sanitizeFactSubject(rawSubject: string, rawFact?: string): string {
  const cleanCandidate = (input: string): string => {
    let s = input.replace(/\r?\n/g, " ").replace(LEADING_LIST_MARKER_RE, "").trim()
    s = stripOuterWrappers(s)
    // 若包含子句分隔符（常见于旧版前 20 字硬截残留），仅保留首个非空主语片段
    const clauseParts = s.split(/[，,。；;！？!?]/).map((p) => p.trim()).filter(Boolean)
    if (clauseParts.length > 1) {
      s = clauseParts[0]!
    }
    s = s.replace(TRAILING_PUNCT_RE, "").trim()
    if (s.length > 2) {
      const trimmedParticle = s.replace(TRAILING_PARTICLE_RE, "").trim()
      if (trimmedParticle.length >= 2) {
        s = trimmedParticle
      }
    }
    s = stripOuterWrappers(s).replace(TRAILING_PUNCT_RE, "").trim()
    if (s.length > 24) {
      const spaceIdx = s.lastIndexOf(" ", 24)
      s = (spaceIdx >= 4 ? s.slice(0, spaceIdx) : s.slice(0, 24)).trim()
    }
    return s
  }

  const primary = cleanCandidate(rawSubject)
  if (primary) return primary
  if (rawFact) {
    const fallback = cleanCandidate(parseFactsSubject(rawFact))
    if (fallback) return fallback
  }
  return "未知主体"
}

function normalizeFactPredicate(rawPredicate: string): string {
  const trimmed = rawPredicate.trim()
  return PREDICATE_SYNONYM_MAP[trimmed] ?? trimmed
}

function extractRuleSubjectCandidate(rawPrefix: string, trimmed: string): string {
  const parts = rawPrefix
    .split(/[，,；;]/)
    .map((p) => p.trim())
    .filter(Boolean)
  if (parts.length > 1 && LEADING_ADVERBIAL_CLAUSE_RE.test(parts[0]!)) {
    const tail = sanitizeFactSubject(parts[parts.length - 1]!, trimmed)
    if (tail && tail !== "未知主体") return tail
  }
  return sanitizeFactSubject(rawPrefix, trimmed)
}

function matchEnrichedPredicateRule(
  trimmed: string,
  rule: (typeof ENRICHED_PREDICATE_RULES)[number],
): ParsedFactEntry | null {
  const m = trimmed.match(rule.pattern)
  if (!m) return null
  const subjectCandidate = extractRuleSubjectCandidate(m[1] ?? "", trimmed)
  if (!subjectCandidate || subjectCandidate === "未知主体" || subjectCandidate.length > 16) {
    return null
  }
  if (rule.rejectCognitiveSubject && COGNITIVE_SUBJECT_VERB_RE.test(subjectCandidate)) {
    return null
  }
  const rawObj = rule.keepVerbInObject
    ? `${m[2] ?? ""}${m[3] ?? ""}`.replace(TRAILING_PUNCT_RE, "").trim()
    : (m[2] ?? "").replace(TRAILING_PUNCT_RE, "").trim()
  const objectValue = rule.objectPrefix ? `${rule.objectPrefix}${rawObj}` : rawObj
  if (!objectValue) return null
  return {
    subject: subjectCandidate,
    predicate: rule.predicate,
    object: objectValue,
    structured: true,
  }
}

const GENERIC_TRIPLE_PREDICATES = new Set([
  "world_fact",
  "为",
  "是",
  "改为",
  "变为",
  "调整为",
  "定为",
  "达到",
  "达",
  "成为",
  "已成为",
])

/**
 * 增强版事实三元组抽取（Issue #93 / #114 / #148）：
 * 先走 `parseCanonFactTriple`；对未命中或仅命中泛化系词（如“为/是/改为/变为”）的中文叙述句，
 * 优先走 `ENRICHED_PREDICATE_RULES` 补充位置/修为/商战分红/契约/营收/定价/经营权属/持有/能力/生命状态/身份/关系等确定性谓词抽取，
 * 并清洗主语，避免绝大多数历史与新增事实退化为 `predicate="状态", structured=false` 或错切主语。
 */
export function extractEnrichedFactEntry(rawFact: string, chapterId = "unknown"): ParsedFactEntry {
  const trimmed = rawFact.replace(LEADING_LIST_MARKER_RE, "").trim()
  const triple = parseCanonFactTriple(trimmed, chapterId)
  const buildTripleEntry = (): ParsedFactEntry | null => {
    if (triple.predicate === "world_fact") return null
    const cleanSubject = sanitizeFactSubject(triple.sourceId, trimmed)
    const normalizedPredicate = normalizeFactPredicate(triple.predicate)
    const rawTarget = triple.targetId.trim()
    const cleanObject =
      triple.predicate === "失去" && !rawTarget.startsWith("已失去:") ? `已失去:${rawTarget}` : rawTarget
    if (!cleanSubject || !normalizedPredicate || !cleanObject) return null
    return {
      subject: cleanSubject,
      predicate: normalizedPredicate,
      object: cleanObject,
      structured: true,
    }
  }

  if (!GENERIC_TRIPLE_PREDICATES.has(triple.predicate)) {
    const specific = buildTripleEntry()
    if (specific) return specific
  }

  // 兼容“主体：商战/契约叙述句”冒号前缀形态，先保留主语再匹配规则
  const colonPrefixMatch = trimmed.match(/^([^：:，,。；;]{1,16})[：:](.+)$/)
  if (colonPrefixMatch) {
    const colonSubject = sanitizeFactSubject(colonPrefixMatch[1] ?? "", trimmed)
    const colonRest = (colonPrefixMatch[2] ?? "").trim()
    if (colonSubject && colonSubject !== "未知主体" && colonRest) {
      const synthetic = `${colonSubject}${colonRest}`
      for (const rule of ENRICHED_PREDICATE_RULES) {
        const matched = matchEnrichedPredicateRule(synthetic, rule)
        if (matched) {
          return { ...matched, subject: colonSubject }
        }
      }
    }
  }

  for (const rule of ENRICHED_PREDICATE_RULES) {
    const matched = matchEnrichedPredicateRule(trimmed, rule)
    if (matched) return matched
  }

  const fallbackTriple = buildTripleEntry()
  if (fallbackTriple) return fallbackTriple

  return {
    subject: sanitizeFactSubject(parseFactsSubject(trimmed), trimmed),
    predicate: "状态",
    object: trimmed || rawFact,
    structured: false,
  }
}

function parseIngestFactEntry(rawFact: string, chapterId: string): ParsedFactEntry {
  return extractEnrichedFactEntry(rawFact, chapterId)
}

function matchesPriorActiveFactForSupersede(
  fact: FactRecord,
  incoming: ParsedFactEntry,
  chapterNumber: number,
  chapterId: string,
): boolean {
  if (fact.expired_at !== undefined || fact.invalid_at !== undefined) return false
  if (fact.valid_at >= chapterNumber) return false
  const priorSubject = sanitizeFactSubject(fact.subject, fact.object)
  const priorPredicate = normalizeFactPredicate(fact.predicate)
  if (!incoming.structured) {
    if (priorSubject === incoming.subject && priorPredicate === "状态") {
      return shouldSupersedeUnstructuredStateFact(incoming.subject, fact.object, incoming.object)
    }
    return false
  }
  if (priorSubject === incoming.subject && priorPredicate === incoming.predicate) {
    return shouldSupersedeActiveFact(incoming.predicate, fact.object, incoming.object)
  }
  // 兼容存量 legacy 行（predicate === "状态"，object 为原始整句）：反解析三元组以闭合旧状态
  if (fact.predicate === "状态") {
    const legacyParsed = extractEnrichedFactEntry(fact.object, chapterId)
    if (
      legacyParsed.structured &&
      legacyParsed.subject === incoming.subject &&
      legacyParsed.predicate === incoming.predicate
    ) {
      return shouldSupersedeActiveFact(incoming.predicate, legacyParsed.object, incoming.object)
    }
  }
  return false
}

function applyChapterFactsToStore(
  factsState: FactsFileShape,
  chapterNumber: number,
  chapterId: string,
  canonFacts: readonly string[],
  ops: {
    addFact: typeof import("../canon/facts-store").addFact
    supersedeFacts: typeof import("../canon/facts-store").supersedeFacts
  },
): { next: FactsFileShape; factIds: Set<string>; superseded: number } {
  const source = "chapter-ingest newCanonFacts"
  let next = factsState
  const factIds = new Set<string>()
  let superseded = 0

  for (const rawFact of canonFacts) {
    const parsed = parseIngestFactEntry(rawFact, chapterId)
    const legacySubject = parseFactsSubject(rawFact)
    const existing = next.facts.find(
      (f) =>
        f.source === source &&
        f.valid_at === chapterNumber &&
        ((f.subject === parsed.subject && f.predicate === parsed.predicate && f.object === parsed.object) ||
          (f.subject === legacySubject && f.predicate === "状态" && f.object === rawFact)),
    )
    if (existing) {
      factIds.add(existing.id)
      continue
    }
    if (next.next_id >= Number.MAX_SAFE_INTEGER || next.facts.some((f) => f.id === `fact-${next.next_id}`)) {
      throw new Error("Invalid facts.json store; refusing to overwrite.")
    }
    const priorConflictIds = next.facts
      .filter((f) => matchesPriorActiveFactForSupersede(f, parsed, chapterNumber, chapterId))
      .map((f) => f.id)
    if (priorConflictIds.length > 0) {
      next = ops.supersedeFacts(
        next,
        priorConflictIds,
        { subject: parsed.subject, predicate: parsed.predicate, object: parsed.object, valid_at: chapterNumber, source },
        chapterNumber,
      )
      superseded += priorConflictIds.length
    } else {
      next = ops.addFact(next, {
        subject: parsed.subject,
        predicate: parsed.predicate,
        object: parsed.object,
        valid_at: chapterNumber,
        source,
      })
    }
    factIds.add(next.facts[next.facts.length - 1]!.id)
  }

  return { next, factIds, superseded }
}

async function syncSnapshotToFactsStore(
  pp: string,
  committedSnapshot: ChapterSnapshot,
): Promise<{ failed: boolean; superseded: number }> {
  // 54 号设计 ③: facts-store 接线 (graphiti Fact 契约吸收)。
  // Issue #93: 结构化三元组事实跨章冲突时调用 supersedeFacts 闭合旧事实（invalid_at + supersededBy）。
  try {
    const { emptyFactsFile, loadFactsFile, saveFactsFile, addFact, supersedeFacts, recordEpisode } =
      await import("../canon/facts-store")
    const factsPath = `${pp}/.novel/facts.json`
    const canonFacts = committedSnapshot.newCanonFacts ?? []
    let supersededTotal = 0
    await withProjectLock(`facts:${pp}`, async () => {
      let raw: string | undefined
      try {
        raw = await readFile(factsPath)
      } catch (err) {
        if (!(await isMissingFile(factsPath, err))) {
          throw err
        }
        // ISS-20260709-025 PAT-IM2: 记诊断（首次建表为预期路径，warn 弱提示），控制流不变。
        logger.warn("Chapter Ingest", "facts file missing, rebuild empty (non-fatal)", { error: toErrorMessage(err) })
      }
      const factsState = raw === undefined ? emptyFactsFile() : loadFactsFile(raw, { strict: true })
      if (canonFacts.length > 0) {
        const applied = applyChapterFactsToStore(
          factsState,
          committedSnapshot.chapterNumber,
          committedSnapshot.chapterId,
          canonFacts,
          { addFact, supersedeFacts },
        )
        supersededTotal = applied.superseded
        const previousIds = new Set(factsState.episodes.find((e) => e.chapter === committedSnapshot.chapterNumber)?.fact_ids)
        if (applied.next !== factsState || [...applied.factIds].some((id) => !previousIds.has(id))) {
          const added = applied.next.facts.length - factsState.facts.length
          const finalState = recordEpisode(applied.next, committedSnapshot.chapterNumber, [...applied.factIds])
          await writeFileAtomic(factsPath, saveFactsFile(finalState))
          clearTemporalFactsCache(pp)
          logger.info(
            "Chapter Ingest",
            `facts-store ADD ${added} facts, SUPERSEDE ${supersededTotal} facts (chapter ${committedSnapshot.chapterNumber})`,
          )
        }
      }
    })
    return { failed: false, superseded: supersededTotal }
  } catch (err) {
    logger.warn("Chapter Ingest", "facts-store write skipped", {
      error: toErrorMessage(err),
    })
    return { failed: true, superseded: 0 }
  }
}

/**
 * 提交一章的摄取结果。归档/快照/产物写入失败向上抛出；校验与
 * facts-store 仍非致命（降级为 warn + factsStoreFailed 标志）。
 *
 * 源守卫（仅 sourceRead 存在时）：实体校验结束后、saveSnapshot 之前对**同一**
 * readPath 读一次完整内容，与本次提取实际使用的 originalContent 严格相等才提交。
 * 该检查在 validation 的非致命 catch 之外——changed/unavailable/cancelled 都是
 * 本次提交的明确拒绝，不会降级成警告后继续落盘。
 */
export async function commitIngestSnapshot(params: CommitIngestSnapshotParams): Promise<CommitIngestSnapshotResult> {
  const { pp, snapshot, fm, sourceRead, signal, verifySourceIdentity, onPersistenceStart, onPersistenceFailure } = params
  const sourceReadRef = sourceRead ? toSourceBinding(sourceRead) : null
  const chapterContent = sourceRead ? (sourceRead.body ?? sourceRead.originalContent) : undefined
  await runCommitSnapshotValidation(pp, snapshot, chapterContent)

  // 提交前源守卫：锁内同路径完整内容严格比对 + 同一 AbortSignal 检查。
  // 仅覆盖本次章节提取提交；不含之后 syncSnapshotToMemory、跨进程 CAS 或 ABA。
  const checkSource = async (): Promise<Exclude<CommitIngestSnapshotResult, { status: "committed" }> | null> => {
    if (!sourceRead) return null
    let currentContent: string
    try {
      currentContent = await readFile(sourceRead.readPath, { exactUtf8: true })
    } catch (err) {
      logger.warn("Chapter Ingest", "Pre-commit source read failed (rejecting this commit)", {
        path: sourceRead.readPath,
        error: toErrorMessage(err),
      })
      return { status: "source_unavailable", sourceReadRef, reason: toErrorMessage(err) }
    }
    if (currentContent !== sourceRead.originalContent) {
      logger.warn("Chapter Ingest", "Chapter source changed before commit (rejecting this commit)", {
        path: sourceRead.readPath,
      })
      return { status: "source_changed", sourceReadRef }
    }
    if (signal?.aborted) {
      return { status: "cancelled", sourceReadRef }
    }
    return null
  }

  // 章级写锁临界区：严格读当前 → 源守卫 → 归档旧当前（全字段 + isHistorical）→
  // 源守卫二次 → 物化下一 revision → saveSnapshot → 摄取产物。锁内任一失败
  // 直接传播（归档失败 = 旧 current 原样保留，不写新快照）。
  const persisted = await withSnapshotWriteLock(pp, snapshot.chapterNumber, async () => {
    await verifySourceIdentity?.()
    const current = await readSnapshotForReplacement(pp, snapshot.chapterNumber)
    const rejected = await checkSource()
    if (rejected) return rejected
    if (current) {
      await archiveSnapshotJson(pp, snapshot.chapterNumber, JSON.stringify({ ...JSON.parse(current.raw), isHistorical: true }, null, 2))
      const afterArchive = await checkSource()
      if (afterArchive) return afterArchive
    }
    // revision/identity 只信盘上既有 current，绝不接受 LLM 提取对象上的身份字段。
    const candidate = sourceRead
      ? { ...snapshot, sourceType: "chapter" as const, sourceSequence: snapshot.chapterNumber, revision: undefined, snapshotId: undefined, supersedes: undefined, isHistorical: false, memorySyncedAt: undefined }
      : snapshot
    if (onPersistenceStart) {
      await onPersistenceStart()
      const rejectedAfterReservation = await checkSource()
      if (rejectedAfterReservation) {
        await onPersistenceFailure?.(rejectedAfterReservation.status)
        return rejectedAfterReservation
      }
    }
    let committed: ChapterSnapshot
    try {
      committed = await saveSnapshot(pp, current ? materializeNextCurrentSnapshot(candidate, current.snapshot) : candidate)
      await saveChapterIngestOutput(pp, committed, buildIngestOutputOptions(fm.title, sourceRead))
    } catch (error) {
      await onPersistenceFailure?.(toErrorMessage(error))
      throw error
    }
    return { status: "saved" as const, snapshot: committed }
  })
  if (persisted.status !== "saved") return persisted
  // saver 返回**它实际序列化落盘**的 normalized snapshot；提交点内部的 output/
  // Canon/receipt 共用这一个值（snapshot JSON 可能含 extraction 时不存在的新身份）。
  const committedSnapshot = persisted.snapshot

  const factsSync = await syncSnapshotToFactsStore(pp, committedSnapshot)
  const factsStoreFailed = factsSync.failed

  // T16 / F-14: canon 影子双写钩子（仅 final/accepted 章触发，deps 缺省空操作）。
  // reject 先于双写断言：draft 章提前 return（not_final）不触达此处。
  const canonOutcome = await invokeCanonDualWriteHook(params, committedSnapshot)

  const sourceBinding = sourceRead ? toSourceBinding(sourceRead) : null
  const receipt: IngestCommitReceipt | null = sourceRead && sourceBinding
    ? {
        ...sourceBinding,
        snapshotIdAtExtractionCommit: committedSnapshot.snapshotId ?? null,
        snapshotRevisionAtExtractionCommit: committedSnapshot.revision ?? null,
        snapshotJsonSha256AtExtractionCommit: await computeCheckpointDigest(
          JSON.stringify(committedSnapshot, null, 2),
        ),
        canonOutcome,
      }
    : null

  return {
    status: "committed",
    snapshot: committedSnapshot,
    canonOutcome,
    sourceBinding,
    receipt,
    factsStoreFailed,
    ...(factsSync.superseded > 0 ? { factsSupersededCount: factsSync.superseded } : {}),
  }
}

/** 构造 saveChapterIngestOutput 选项（保留原始章节正文供物理属性提取，满足函数体积棘轮）。 */
function buildIngestOutputOptions(
  title: unknown,
  sourceRead?: IngestSourceRead | null,
): { title?: string; draftText?: string } {
  const draftText = sourceRead ? (sourceRead.body ?? sourceRead.originalContent) : undefined
  return {
    title: typeof title === "string" ? title : undefined,
    ...(draftText !== undefined ? { draftText } : {}),
  }
}

// ============================================================================
// Issue #93 / #114：存量 facts.json 清洗与跨章 supersede 回填 + promotions.json indexMode 回填
// ============================================================================

export interface SanitizeLegacyFactsResult {
  next: FactsFileShape
  changed: boolean
  subjectsCleaned: number
  predicatesEnriched: number
  supersededCount: number
}

/**
 * 幂等清洗存量 `facts.json`：
 * 1. 清洗被截断/带脏前缀的 `subject`；
 * 2. 对 `predicate === "状态"` 的存量整句做确定性三元组升级；
 * 3. 按 `valid_at` 升序对同 `(subject, predicate)` 且取值变更的活跃历史事实闭合 `invalid_at` + `supersededBy`。
 */
export function sanitizeAndSupersedeLegacyFacts(factsState: FactsFileShape): SanitizeLegacyFactsResult {
  let subjectsCleaned = 0
  let predicatesEnriched = 0
  let supersededCount = 0
  let changed = false

  const normalizedFacts: FactRecord[] = factsState.facts.map((fact) => {
    let nextSubject = sanitizeFactSubject(fact.subject, fact.object)
    let nextPredicate = normalizeFactPredicate(fact.predicate)
    let nextObject = fact.object

    if (fact.predicate === "状态") {
      const enriched = extractEnrichedFactEntry(fact.object, `ch-${fact.valid_at}`)
      if (enriched.structured) {
        nextSubject = enriched.subject
        nextPredicate = enriched.predicate
        nextObject = enriched.object
        predicatesEnriched += 1
      }
    }

    if (nextSubject !== fact.subject) {
      subjectsCleaned += 1
    }
    if (nextSubject !== fact.subject || nextPredicate !== fact.predicate || nextObject !== fact.object) {
      changed = true
      return { ...fact, subject: nextSubject, predicate: nextPredicate, object: nextObject }
    }
    return { ...fact }
  })

  // 按 valid_at 升序（同章保原序）建立同 (subject, predicate) 跨章 supersede 链（含保守非结构化状态取代）
  const orderedIndices = normalizedFacts
    .map((fact, index) => ({ fact, index }))
    .filter(({ fact }) => fact.expired_at === undefined)
    .sort((a, b) => a.fact.valid_at - b.fact.valid_at || a.index - b.index)

  const activeByKey = new Map<string, number[]>()
  for (const { index } of orderedIndices) {
    const curr = normalizedFacts[index]!
    const key = `${curr.subject}\u0000${curr.predicate}`
    const priorIndices = activeByKey.get(key) ?? []
    const toClose: number[] = []
    const stillActive: number[] = []

    for (const priorIdx of priorIndices) {
      const prior = normalizedFacts[priorIdx]!
      if (prior.invalid_at !== undefined) continue
      const conflicts =
        curr.predicate === "状态"
          ? shouldSupersedeUnstructuredStateFact(curr.subject, prior.object, curr.object)
          : shouldSupersedeActiveFact(curr.predicate, prior.object, curr.object)
      if (prior.valid_at < curr.valid_at && conflicts) {
        toClose.push(priorIdx)
      } else {
        stillActive.push(priorIdx)
      }
    }

    if (toClose.length > 0) {
      const closedIds: string[] = []
      for (const priorIdx of toClose) {
        const prior = normalizedFacts[priorIdx]!
        normalizedFacts[priorIdx] = {
          ...prior,
          invalid_at: curr.valid_at,
          supersededBy: curr.id,
        }
        closedIds.push(prior.id)
        supersededCount += 1
        changed = true
      }
      const mergedSupersedes = [...new Set([...(curr.supersedes ?? []), ...closedIds])]
      normalizedFacts[index] = { ...curr, supersedes: mergedSupersedes }
    }

    if (curr.invalid_at === undefined) {
      stillActive.push(index)
    }
    activeByKey.set(key, stillActive)
  }

  if (!changed) {
    return { next: factsState, changed: false, subjectsCleaned: 0, predicatesEnriched: 0, supersededCount: 0 }
  }
  return {
    next: { ...factsState, facts: normalizedFacts },
    changed: true,
    subjectsCleaned,
    predicatesEnriched,
    supersededCount,
  }
}

export interface BackfillLegacyPromotionsResult {
  next: PromotionStore
  changed: boolean
  backfilledCount: number
}

/**
 * 幂等回填存量 `promotions.json` 缺失的 `indexMode` 与 `indexModeReason`（纯函数，零 IO）。
 */
export function backfillLegacyPromotionIndexModes(
  store: PromotionStore,
  options?: { defaultIndexMode?: PromotionIndexMode; reason?: string },
): BackfillLegacyPromotionsResult {
  const defaultIndexMode: PromotionIndexMode = options?.defaultIndexMode ?? "fts_only"
  const reason = options?.reason ?? "legacy_backfill_missing_index_mode"
  const nextRecords: Record<string, PromotionRecord> = {}
  let backfilledCount = 0

  for (const [key, rec] of Object.entries(store.records ?? {})) {
    if (!rec || typeof rec !== "object") continue
    if (rec.indexMode) {
      nextRecords[key] = rec
      continue
    }
    backfilledCount += 1
    nextRecords[key] = {
      ...rec,
      indexMode: defaultIndexMode,
      ...(rec.indexModeReason ? {} : { indexModeReason: reason }),
    }
  }

  if (backfilledCount === 0) {
    return { next: store, changed: false, backfilledCount: 0 }
  }
  return {
    next: { ...store, records: nextRecords },
    changed: true,
    backfilledCount,
  }
}

export interface LegacyFactsAndPromotionsBackfillResult {
  dryRun: boolean
  factsUpdated: boolean
  factsWouldUpdate: boolean
  subjectsCleaned: number
  predicatesEnriched: number
  supersededCount: number
  promotionsBackfilledCount: number
  promotionsPersisted: boolean
  promotionsPendingWrite: boolean
  promotionsNextStore?: PromotionStore
}

/**
 * 幂等迁移/回填入口（Issue #93 / #114 / #148）：
 * - 在 `facts:<pp>` 项目锁内原地清洗并闭合 `.novel/facts.json`（遵守单写者白名单；`dryRun: true` 时严禁落盘）；
 * - 只读扫描 `.novel/promotions.json` 计算缺失 `indexMode` 的回填结果；严禁绕过
 *   `promotion-bridge.ts` 单写者白名单直接写盘，如需持久化由调用方注入 `writePromotionsStore` 回调（`dryRun: true` 时跳过回调）。
 */
export async function backfillLegacyFactsAndPromotions(
  projectPath: string,
  options?: {
    dryRun?: boolean
    defaultIndexMode?: PromotionIndexMode
    indexModeReason?: string
    writePromotionsStore?: (projectPath: string, nextStore: PromotionStore) => Promise<void>
  },
): Promise<LegacyFactsAndPromotionsBackfillResult> {
  const pp = projectPath.replace(/\\/g, "/").replace(/\/+$/, "")
  const dryRun = options?.dryRun === true
  const { loadFactsFile, saveFactsFile } = await import("../canon/facts-store")
  const factsPath = `${pp}/.novel/facts.json`

  let factsUpdated = false
  let factsWouldUpdate = false
  let subjectsCleaned = 0
  let predicatesEnriched = 0
  let supersededCount = 0

  await withProjectLock(`facts:${pp}`, async () => {
    let raw: string | undefined
    try {
      raw = await readFile(factsPath)
    } catch (err) {
      if (!(await isMissingFile(factsPath, err))) throw err
    }
    if (raw === undefined) return
    const loaded = loadFactsFile(raw, { strict: true })
    const sanitized = sanitizeAndSupersedeLegacyFacts(loaded)
    subjectsCleaned = sanitized.subjectsCleaned
    predicatesEnriched = sanitized.predicatesEnriched
    supersededCount = sanitized.supersededCount
    factsWouldUpdate = sanitized.changed
    if (sanitized.changed && !dryRun) {
      await writeFileAtomic(factsPath, saveFactsFile(sanitized.next))
      clearTemporalFactsCache(pp)
      factsUpdated = true
    }
  })

  const promotionsPath = `${pp}/.novel/promotions.json`
  let promotionsBackfilledCount = 0
  let promotionsPersisted = false
  let promotionsPendingWrite = false
  let promotionsNextStore: PromotionStore | undefined

  let rawPromotions: string | undefined
  try {
    rawPromotions = await readFile(promotionsPath)
  } catch (err) {
    if (!(await isMissingFile(promotionsPath, err))) throw err
  }
  if (rawPromotions !== undefined && rawPromotions.trim().length > 0) {
    const parsed = JSON.parse(rawPromotions) as Partial<PromotionStore>
    if (parsed && typeof parsed === "object" && parsed.records && typeof parsed.records === "object") {
      const filled = backfillLegacyPromotionIndexModes(parsed as PromotionStore, {
        defaultIndexMode: options?.defaultIndexMode,
        reason: options?.indexModeReason,
      })
      promotionsBackfilledCount = filled.backfilledCount
      if (filled.changed) {
        promotionsNextStore = filled.next
        if (!dryRun && options?.writePromotionsStore) {
          await options.writePromotionsStore(pp, filled.next)
          promotionsPersisted = true
        } else {
          promotionsPendingWrite = true
        }
      }
    }
  }

  return {
    dryRun,
    factsUpdated,
    factsWouldUpdate,
    subjectsCleaned,
    predicatesEnriched,
    supersededCount,
    promotionsBackfilledCount,
    promotionsPersisted,
    promotionsPendingWrite,
    ...(promotionsNextStore ? { promotionsNextStore } : {}),
  }
}
