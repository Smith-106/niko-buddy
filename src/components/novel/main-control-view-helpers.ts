import type { AgentActivityKind } from "@/lib/agent/types"
import type { DeepChapterDecisionGateKey, DeepChapterGateVerdict, DeepChapterGenerationResult } from "@/lib/novel/chapter"
import type { ConfirmedPlanSource, DraftGateStatus, MainControlStep, MainControlTraceSnapshot, TraceSnapshotIssue, TraceSnapshotLoad } from "@/lib/novel/control-plane"

/**
 * 回放态（TASK-014 / F10 + F11 + NF-05；RV-06 加第四态）：轨迹快照读回端的唯一真源。
 *
 * 为什么是多态而不是「null / 对象」二态：空态文案必须能区分
 * 「磁盘上没有快照」与「快照存在、但那一次运行没有阶段事件」。二态下这两种情况渲染
 * 同一句话，读回失败（或字段被丢）就会伪装成「真的没事件」——正是本次要修的假空态。
 * RV-06 再把「读坏了」从「没有」里拆出来：corrupt 不是 missing，前者要说原因。
 *
 * - idle：还没读完（首次挂载），或本次运行已接管、旧快照不再参与展示
 * - missing：磁盘上没有快照（文件不存在）
 * - corrupt：快照存在但读不出来（读失败 / JSON 损坏 / 版本不认识 / entries 非数组）
 * - ready：快照存在，字段原样保留（entries / savedAt + 曾被丢弃的 6 项）
 */
export type TraceReplay =
  | { status: "idle" }
  | { status: "missing" }
  | { status: "corrupt"; reason: TraceSnapshotIssue }
  | { status: "ready"; snapshot: MainControlTraceSnapshot }

/** 本次运行「带了一份已保存计划」的事实（RVF-08）：章号 + 来源 + 保存时间。 */
export type PlanBlueprintNotice = {
  chapter: number
  source: ConfirmedPlanSource
  /** 旧计划文件没有 savedAt 时为空串（未知，不伪造时间）。 */
  savedAt: string
}

/** 存在仍待人工确认或执行中的步骤时，整控结果与快照均不可提前置 ok=true。 */
export function hasPendingControlSteps(steps: MainControlStep[]): boolean {
  return steps.some((step) => step.status === "approval_required" || step.status === "running")
}

/** 读回原因码 → 文案键（固定映射，不用模板字面量拼 key）。 */
export const TRACE_SNAPSHOT_ISSUE_KEYS: Record<TraceSnapshotIssue, string> = {
  not_found: "mainControl.traceIssueNotFound",
  read_failed: "mainControl.traceIssueReadFailed",
  invalid_json: "mainControl.traceIssueInvalidJson",
  unknown_version: "mainControl.traceIssueUnknownVersion",
  invalid_entries: "mainControl.traceIssueInvalidEntries",
}

/**
 * RVF-01/RVF-08：计划标识的文案键——**按来源分两套口径**，穷举映射（不用三元拼 key）。
 *
 * `model` 是「模型自拟、未经用户确认」，文案绝不说「已确认」；只有落盘记录真的是
 * `source: "user"`（当前无生产写入点）才配说「用户已确认」。
 */
export const PLAN_BLUEPRINT_NOTICE_KEYS: Record<ConfirmedPlanSource, string> = {
  model: "mainControl.planBlueprintLoadedModel",
  user: "mainControl.planBlueprintLoadedUser",
}

/**
 * 计划保存时间 → 展示文本。
 *
 * 旧计划文件（没有 frontmatter）没有 savedAt：说「未知」而不是拿当前时间顶上——
 * 时间戳一旦编造，用户就无法用「这份计划什么时候写的」判断它是否还配得上正文。
 */
export function formatPlanSavedAt(savedAt: string, unknownText: string): string {
  const value = savedAt.trim()
  if (!value) return unknownText
  const at = new Date(value)
  if (Number.isNaN(at.getTime())) return unknownText
  return at.toLocaleString("zh-CN", { hour12: false })
}

/**
 * 读回结果归一化（RV-06 的兼容口）。
 *
 * 判别式 `{ status, reason?, snapshot? }` 是新契约；但历史调用点/测试注入仍可能直接给
 * 裸快照或 null（旧签名 `MainControlTraceSnapshot | null`）。两者都接受，且绝不把
 * 「坏了」说成「没有」：裸快照只意味着「有」，null 只意味着「没有」。
 */
export function normalizeTraceReplay(loaded: unknown): TraceReplay {
  if (loaded === null || loaded === undefined) return { status: "missing" }
  if (typeof loaded === "object" && "status" in loaded) {
    const result = loaded as TraceSnapshotLoad
    if (result.status === "ready" && result.snapshot) {
      return { status: "ready", snapshot: result.snapshot }
    }
    if (result.status === "corrupt") return { status: "corrupt", reason: result.reason ?? "read_failed" }
    return { status: "missing" }
  }
  return { status: "ready", snapshot: loaded as MainControlTraceSnapshot }
}

/** 阶段事件的展示形态：本次运行（AgentActivityEvent）与快照投影（MainControlTraceActivity）合一。 */
export interface DisplayActivity {
  key: string
  kind: AgentActivityKind
  title: string
  content: string
}

export function upsertStep(prev: MainControlStep[], next: MainControlStep): MainControlStep[] {
  const index = prev.findIndex((step) => step.callId === next.callId)
  if (index < 0) return [...prev, next]
  const copy = [...prev]
  copy[index] = { ...copy[index], ...next }
  return copy
}

/**
 * 「第N章」严格解析（只认带「第…章/节/回」的写法）。
 *
 * 不复用 `extractChapterNumber`：它兜底取文本里任意数字，会把「目标 3000 字」
 * 解析成第 3000 章。章号进生成链是硬输入，宁可认不出（undefined）也不能认错。
 */
export function parseChapterNumber(text: string | null | undefined): number | undefined {
  if (!text) return undefined
  const match = text.match(/第\s*(\d+)\s*[章节回]/)
  if (!match?.[1]) return undefined
  const value = Number.parseInt(match[1], 10)
  return Number.isFinite(value) && value > 0 ? value : undefined
}

/**
 * 深章门控总体结论 → 文案键。
 *
 * 复用门控重跑块同一组 verdict 措辞（不另造第二套「通过/警告/…」说法）；
 * 结论本身来自 `buildDecisionGates`（门控单一真源），这里只搬运展示。
 */
export const DEEP_GATE_VERDICT_KEYS: Record<DeepChapterGateVerdict, string> = {
  pass: "mainControl.draftGatePass",
  warning: "mainControl.draftGateWarning",
  fail: "mainControl.draftGateFail",
  manual_review: "mainControl.draftGateManual",
  pending: "mainControl.draftGatePending",
}

export const DEEP_GATE_ORDER: readonly DeepChapterDecisionGateKey[] = ["consistency", "anti_ai", "quality"]

export const DEEP_GATE_LABEL_KEYS: Record<DeepChapterDecisionGateKey, string> = {
  consistency: "mainControl.draftGateConsistency",
  anti_ai: "mainControl.draftGateAntiAi",
  quality: "mainControl.draftGateQuality",
}

/**
 * 按真实门控结论推导 `.qm-drafts/` 落盘门禁态（与 decideDraftAdoptionGate 同源，严禁伪造 passed）。
 */
export function resolveRealDeepAdoptionGate(output: DeepChapterGenerationResult): DraftGateStatus {
  if (output.partial) return "partial"
  const gates = output.decisionGates
  if (output.manualReviewRequired || gates.overall === "manual_review") return "manual_review"
  const nonBlockingQualityUpgrade =
    gates.consistency.status === "passed" &&
    gates.anti_ai.status === "passed" &&
    gates.quality.status === "failed" &&
    !gates.quality.findings.some((item) => item.severity === "error")
  const hasBlockingQualityError =
    gates.quality.status === "failed" &&
    gates.quality.findings.some((item) => item.severity === "error")
  if (
    gates.consistency.status === "failed" ||
    gates.anti_ai.status === "failed" ||
    hasBlockingQualityError ||
    (gates.overall === "fail" && !nonBlockingQualityUpgrade)
  ) {
    return "blocked"
  }
  if (
    output.finalConsistencyReviewed === true &&
    gates.consistency.status === "passed" &&
    (gates.consistency.verdict === "pass" || gates.consistency.verdict === "warning") &&
    (gates.overall === "pass" || gates.overall === "warning" || nonBlockingQualityUpgrade)
  ) {
    return "passed"
  }
  return "unassessed"
}

/**
 * 阶段事件类别 → 文案键（固定映射表）。
 * 不用模板字面量拼 key（避免把 kind 插进 key 里）：未命中的 kind 会渲染出原始 key，
 * 且 i18n 前缀校验无法覆盖。
 */
export const ACTIVITY_KIND_LABEL_KEYS: Partial<Record<AgentActivityKind, string>> = {
  stage_started: "mainControl.activityKindStageStarted",
  stage_output: "mainControl.activityKindStageOutput",
  analysis: "mainControl.activityKindAnalysis",
  extract_result: "mainControl.activityKindExtractResult",
  error: "mainControl.activityKindError",
}

/**
 * 纯内存防重入集：防止自动存草稿异步落盘期间用户并发点击手动保存导致双写 `.qm-drafts/`。
 */
export const inFlightDeepAutoSaveOutputs = new WeakSet<DeepChapterGenerationResult>()

