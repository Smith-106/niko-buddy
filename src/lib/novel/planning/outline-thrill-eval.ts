/**
 * Quality Foundation v1 / FR-S1: pure outline thril checkpoint evaluator.
 * Extracted from `outline-thrill-checkpoints.ts` so runtime evaluation logic
 * has a clean production consumer edge and bounded cyclomatic complexity.
 */

export type ThrillCheckpointId =
  | "crisis_info_early"
  | "pressure_release"
  | "protagonist_agency"
  | "chapter_end_hook"
  | "fix1_no_conflict"

export type ThrillCheckStatus = "pass" | "fail" | "unknown"

export interface ThrillCheckResult {
  id: ThrillCheckpointId
  status: ThrillCheckStatus
  label: string
  evidence?: string
  /** FIX-1 failures must not be cleared by thril soft-ack alone. */
  hardLiteraryConstraint?: boolean
}

export interface EvaluateThrillOptions {
  /** When outline is empty, all non-FIX1 checks → unknown */
  allowUnknown?: boolean
}

export const THRILL_CHECKPOINT_ORDER: ThrillCheckpointId[] = [
  "crisis_info_early",
  "pressure_release",
  "protagonist_agency",
  "chapter_end_hook",
  "fix1_no_conflict",
]

export const THRILL_CHECKPOINT_LABELS: Record<ThrillCheckpointId, string> = {
  crisis_info_early: "危机信息是否在前 40% 有可感压力（非纯说明）？",
  pressure_release: "压抑→释放是否至少一条可指认链条？",
  protagonist_agency: "主角能动选择是否推动局面（非纯旁观）？",
  chapter_end_hook: "章末钩是否给出下一阶段具体期待（不提前揭 Offer/机制名）？",
  fix1_no_conflict: "是否提前剧透了应延后揭晓的信息（关键机制、最终结局、真相）？",
}

/** Patterns that suggest early mechanism/Offer spoilers (FIX-1 conflict). */
const FIX1_SPOILER_RE =
  /最终存活|唯一存活|真相是|Offer\s*是|机制名|提前揭|全员真相|凶手就是|答案是：/i

const CRISIS_HINT_RE =
  /危机|压力|威胁|倒计时|追杀|绝境|崩盘|崩坏|冲突|对峙|死局|困局|紧逼|逼近/

const PRESSURE_RELEASE_RE =
  /压抑|释放|反转|破局|转机|喘息|反击|翻盘|高潮|爆发|顿挫/

const AGENCY_HINT_RE =
  /决定|选择|主动|出手|反抗|反击|计划|布局|推动|拒绝|答应|赴|前往|设局/

const HOOK_HINT_RE =
  /下章|下一|未完|悬念|钩子|预示|留下|却见|突然|门外|来电|信封|倒计时|未揭/

const SENTENCE_SPLIT_RE = /[。；\n]+/

/** 按句切分（保留足够上下文给共现判定）。 */
function splitSentences(text: string): string[] {
  return text.split(SENTENCE_SPLIT_RE).map((s) => s.trim()).filter((s) => s.length > 0)
}

/** 单句内压力→释放共现（自然叙述路径）。 */
function sentenceHasPressureChain(sentence: string): boolean {
  return PRESSURE_RELEASE_RE.test(sentence)
    && /(被|遭|由|逼|压|绝境|追杀|威胁|债务|催收|倒计时|代价|只好|不得不|却|反而|结果|当场|最终)/.test(sentence)
}

/** 单句内主角能动共现（自然叙述路径）：能动词 + 动作对象/结果。 */
function sentenceHasAgencyChain(sentence: string): boolean {
  return AGENCY_HINT_RE.test(sentence)
    && /(局|条款|合同|对方|局面|谈判|反击|漏洞|计划|代价|推动|当面|当众|提前|录音|证据)/.test(sentence)
}

/** 单句内章末钩共现（自然叙述路径）：钩子词 + 下一阶段指向。 */
function sentenceHasHookChain(sentence: string): boolean {
  return HOOK_HINT_RE.test(sentence)
    && /(下|下一阶段|接下来|将要|仍未|尚未|而|却|面对|审核|表格|一栏|倒计时)/.test(sentence)
}

const SUBSTANCE_RE = /[一-龥A-Za-z0-9「」“”]{2,}/
const EMPTY_SHELL_RE = /^(有|存在|出现|发生|具备|包含|涉及)?\s*(压力|释放|压抑|能动|钩子|悬念|冲突|反转)[。，、；;\s]*$/

/** 从「标签：xxx」中取出 xxx，判断是否为实质内容（非空壳）。 */
function labelHasSubstance(text: string, labelRe: RegExp): boolean {
  const re = new RegExp(labelRe.source + "([^。；\n]{0,200})", "s")
  const m = text.match(re)
  if (!m) return false
  const body = (m[2] ?? "").trim()
  if (body.length < 12) return false
  if (EMPTY_SHELL_RE.test(body)) return false
  const concrete = body.match(/[一-龥]{2,}/g) ?? []
  return concrete.length >= 3 && SUBSTANCE_RE.test(body)
}

const LABEL_PRESSURE_RE = /(压抑铺垫|压抑|施压|压力铺垫|压迫)\s*[：:]/s
const LABEL_RELEASE_RE = /(压力释放|释放|反击|翻盘|破局|转机|反转)\s*[：:]/s
const LABEL_AGENCY_RE = /(主角能动性|能动性|主动选择|主角选择)\s*[：:]/s
const LABEL_HOOK_RE = /(章末钩|章末钩子|章尾钩子|结尾钩子)\s*[：:]/s

/** 可指认的压抑→释放链条。 */
function hasIdentifiablePressureChain(text: string): boolean {
  if (labelHasSubstance(text, LABEL_PRESSURE_RE) || labelHasSubstance(text, LABEL_RELEASE_RE)) return true
  const sentences = splitSentences(text)
  if (sentences.some(sentenceHasPressureChain)) return true
  const hasPressureCue = /(逼|压|绝境|威胁|债务|催收|倒计时|被|遭|翻倍|翻三倍|到期|排异|锁)/.test(text)
  const hasReleaseCue = /(拆穿|反将|改口|反击|破局|翻盘|转机|释放|喘息|争取|救下|当场)/.test(text)
  const hasConcreteScene = sentences.some((s) =>
    /(中介|公司|客服|催收|风控|对手|沈鸢|柯叔|周砚|林小满|陈默|白曦)/.test(s)
    && /(翻|到期|排异|锁|羞辱|回收|代价|只够|改口|降价|拆穿|反将|救下|争取)/.test(s))
  return hasPressureCue && hasReleaseCue && hasConcreteScene
}

/** 可指认的能动选择。 */
function hasIdentifiableAgency(text: string): boolean {
  if (labelHasSubstance(text, LABEL_AGENCY_RE)) return true
  const sentences = splitSentences(text)
  if (sentences.some(sentenceHasAgencyChain)) return true
  const hasAgencyCue = AGENCY_HINT_RE.test(text)
  const hasMeans = /(设局|条款|合同|录音|证据|见证|谈判|反将|拆穿|提前|主动|布局|拒绝|当场)/.test(text)
  if (hasAgencyCue && hasMeans) return true
  const CONCRETE_ACTION_RE = /(拆穿|反将|设局|录音|取证|谈判|争取|拒付|拖延|伪造|识破|救下|反诉|申请|拆机|炼成|解锁|利用|钻|撬|逼问|当众)/
  const CONCRETE_OUTCOME_RE = /(改口|降价|争取到|成功|救下|解锁|炼成|识破|让对方|反被|只好|当场|获得|拿到|打开|推迟|暂缓|反将一军)/
  return CONCRETE_ACTION_RE.test(text) && CONCRETE_OUTCOME_RE.test(text)
}

/** 可指认的章末钩：显式标签，或任一句内钩子词 + 下一阶段指向共现。 */
function hasIdentifiableHook(text: string): boolean {
  if (labelHasSubstance(text, LABEL_HOOK_RE)) return true
  return splitSentences(text).some(sentenceHasHookChain)
}

function resolveStructuralStatus(passed: boolean, longEnough: boolean, allowUnknown: boolean): ThrillCheckStatus {
  if (passed) return "pass"
  if (longEnough || !allowUnknown) return "fail"
  return "unknown"
}

function selectCueEvidence(
  hasChain: boolean,
  hasBareKeyword: boolean,
  passText: string,
  bareText: string,
  missingText: string,
): string {
  if (hasChain) return passText
  return hasBareKeyword ? bareText : missingText
}

/**
 * Heuristic evaluate outline (or scene brief) text against 5 thril checkpoints.
 * Pure — no I/O. Status unknown when signal weak; fail only on clear FIX-1 spoilers
 * or total absence of structural cues when text is long enough to expect them.
 */
export function evaluateOutlineThrillCheckpoints(
  outlineText: string,
  options: EvaluateThrillOptions = {},
): ThrillCheckResult[] {
  const text = (outlineText ?? "").trim()
  const allowUnknown = options.allowUnknown !== false

  if (!text) {
    return THRILL_CHECKPOINT_ORDER.map((id) => ({
      id,
      status: id === "fix1_no_conflict" ? "pass" : "unknown",
      label: THRILL_CHECKPOINT_LABELS[id],
      evidence: id === "fix1_no_conflict" ? "empty outline — no spoiler text" : "empty outline",
      hardLiteraryConstraint: id === "fix1_no_conflict" ? true : undefined,
    }))
  }

  const earlySlice = text.slice(0, Math.max(80, Math.floor(text.length * 0.4)))
  const lateSlice = text.slice(Math.floor(text.length * 0.55))

  const crisisEarly = CRISIS_HINT_RE.test(earlySlice)
  const pressure = PRESSURE_RELEASE_RE.test(text)
  const agency = AGENCY_HINT_RE.test(text)
  const hook = HOOK_HINT_RE.test(lateSlice) || HOOK_HINT_RE.test(text.slice(-200))
  const fix1Conflict = FIX1_SPOILER_RE.test(text)

  const pressureChain = hasIdentifiablePressureChain(text)
  const agencyChain = hasIdentifiableAgency(text)
  const hookChain = hasIdentifiableHook(text)
  const longEnough = text.length >= 80

  return [
    {
      id: "crisis_info_early",
      status: resolveStructuralStatus(crisisEarly, longEnough, allowUnknown),
      label: THRILL_CHECKPOINT_LABELS.crisis_info_early,
      evidence: crisisEarly ? "early-slice crisis cue" : "no crisis/pressure cue in first ~40%",
    },
    {
      id: "pressure_release",
      status: resolveStructuralStatus(pressureChain, longEnough, allowUnknown),
      label: THRILL_CHECKPOINT_LABELS.pressure_release,
      evidence: selectCueEvidence(
        pressureChain,
        pressure,
        "identifiable pressure→release chain (谁施压/付什么代价/在哪释放)",
        "bare keyword without identifiable chain (谁施压/付什么代价/在哪释放)",
        "no pressure→release cue",
      ),
    },
    {
      id: "protagonist_agency",
      status: resolveStructuralStatus(agencyChain, longEnough, allowUnknown),
      label: THRILL_CHECKPOINT_LABELS.protagonist_agency,
      evidence: selectCueEvidence(
        agencyChain,
        agency,
        "identifiable agency (可指认的能动选择)",
        "bare agency keyword without identifiable choice",
        "no protagonist agency cue",
      ),
    },
    {
      id: "chapter_end_hook",
      status: resolveStructuralStatus(hookChain, longEnough, allowUnknown),
      label: THRILL_CHECKPOINT_LABELS.chapter_end_hook,
      evidence: selectCueEvidence(
        hookChain,
        hook,
        "identifiable chapter-end hook (下一阶段具体期待)",
        "bare hook keyword without identifiable next-stage expectation",
        "no chapter-end hook cue",
      ),
    },
    {
      id: "fix1_no_conflict",
      status: fix1Conflict ? "fail" : "pass",
      label: THRILL_CHECKPOINT_LABELS.fix1_no_conflict,
      evidence: fix1Conflict ? "possible early reveal / FIX-1 conflict phrasing" : "no FIX-1 spoiler pattern",
      hardLiteraryConstraint: true,
    },
  ]
}
