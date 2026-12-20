import { WRITER_DEPTH_PROFILES, type WriterDepthProfileId } from "@/lib/writer-depth-profile-catalog"
import { toErrorMessage } from "@/lib/utils"

export const WELCOME_WIZARD_STEP_KEY = "niko-buddy-welcome-wizard-step"
export const WELCOME_WIZARD_DISMISSED_KEY = "niko-buddy-welcome-wizard-dismissed"
export const WELCOME_WIZARD_TONE_KEY = "niko-buddy-welcome-wizard-tone"
export const WELCOME_WIZARD_DEPTH_PROFILE_KEY = "niko-buddy-welcome-wizard-depth-profile"
export const WELCOME_WIZARD_FUNNEL_KEY = "niko-buddy-welcome-wizard-funnel"
const WELCOME_WIZARD_FUNNEL_OPT_IN_KEY = "niko-buddy-welcome-wizard-funnel-opt-in"
const WELCOME_WIZARD_FORCE_EXPAND_KEY = "niko-buddy-welcome-wizard-force-expand"

export const WRITER_GENRE_TONES = [
  "fantasy",
  "mystery",
  "scifi",
  "realistic",
  "general",
] as const

export type WriterGenreTone = (typeof WRITER_GENRE_TONES)[number]

export type OnboardingActivationMilestone =
  | "llmConfiguredAt"
  | "firstProjectCreatedAt"
  | "firstChapterCreatedAt"

export interface OnboardingFunnelMetrics {
  startedAt: string
  visitedSteps: Array<0 | 1 | 2>
  selectedTone: WriterGenreTone
  selectedDepthProfile: WriterDepthProfileId
  completedAt?: string
  /** 在未走完第 3 步前主动跳过隐藏的时间戳（仅存本机，不外传）。 */
  skippedAt?: string
  collapsedCount: number
  /** 跨次重置累计完成次数（仅存本机，不外传）。 */
  completedCount?: number
  /** 跨次重置累计跳过次数（仅存本机，不外传）。 */
  skippedCount?: number
  /** 跨次重置累计重启次数（仅存本机，不外传）。 */
  resetCount?: number
  /** 用户在设置/DoctorPanel 等入口显式重启向导后，下一次进入欢迎屏强制展开（即使存在最近项目）。 */
  forceExpand?: boolean
  /** 首次检测到 LLM 可用或进入模型配置的时间戳（仅存本机，不外传）。 */
  llmConfiguredAt?: string
  /** 首次创建本地项目的时间戳（仅存本机，不外传）。 */
  firstProjectCreatedAt?: string
  /** 首次创建本地章节的时间戳（仅存本机，不外传）。 */
  firstChapterCreatedAt?: string
}

export interface OnboardingCompletionSummary {
  completed: number
  skipped: number
  totalClosed: number
  /** 完成率（0..1）；尚无完成或跳过记录时为 null。 */
  completionRate: number | null
  /** 已访问步骤进度（0..1）。 */
  stepProgress: number
}

/** 查询纯本地引导进度记录是否开启（默认开启纯本机记录，用户可随时 opt-out 且绝不外传）。 */
export function isOnboardingFunnelOptedIn(): boolean {
  if (typeof localStorage === "undefined") return true
  return localStorage.getItem(WELCOME_WIZARD_FUNNEL_OPT_IN_KEY) !== "0"
}

/** 切换纯本地引导进度记录开关；关闭时立即清除本地漏斗快照。 */
export function setOnboardingFunnelOptIn(enabled: boolean): void {
  if (typeof localStorage === "undefined") return
  if (enabled) {
    localStorage.setItem(WELCOME_WIZARD_FUNNEL_OPT_IN_KEY, "1")
  } else {
    localStorage.setItem(WELCOME_WIZARD_FUNNEL_OPT_IN_KEY, "0")
    localStorage.removeItem(WELCOME_WIZARD_FUNNEL_KEY)
  }
}

/** 判断是否存在跨页重启触发的强制展开信号（兼容漏斗 opt-out 状态）。 */
export function readOnboardingForceExpand(): boolean {
  if (typeof localStorage === "undefined") return false
  if (localStorage.getItem(WELCOME_WIZARD_FORCE_EXPAND_KEY) === "1") return true
  return readOnboardingFunnelMetrics()?.forceExpand === true
}

/** 无条件清除跨页重启强制展开信号（兼容漏斗 opt-out 状态）。 */
export function clearOnboardingForceExpand(): void {
  if (typeof localStorage === "undefined") return
  localStorage.removeItem(WELCOME_WIZARD_FORCE_EXPAND_KEY)
  if (!isOnboardingFunnelOptedIn()) return
  const existing = readOnboardingFunnelMetrics()
  if (existing?.forceExpand) {
    const { forceExpand: _fe, ...rest } = existing
    localStorage.setItem(WELCOME_WIZARD_FUNNEL_KEY, JSON.stringify(rest))
  }
}

/** 计算纯本地引导完成率与步骤覆盖率。 */
export function computeOnboardingCompletionRate(
  funnel: OnboardingFunnelMetrics | null,
): OnboardingCompletionSummary {
  if (!funnel) {
    return { completed: 0, skipped: 0, totalClosed: 0, completionRate: null, stepProgress: 0 }
  }
  const completed = funnel.completedCount ?? (funnel.completedAt ? 1 : 0)
  const skipped = funnel.skippedCount ?? (funnel.skippedAt ? 1 : 0)
  const totalClosed = completed + skipped
  const uniqueSteps = new Set(funnel.visitedSteps).size
  return {
    completed,
    skipped,
    totalClosed,
    completionRate: totalClosed > 0 ? Number((completed / totalClosed).toFixed(4)) : null,
    stepProgress: Number((Math.min(3, uniqueSteps) / 3).toFixed(4)),
  }
}

export function readStoredStep(): 0 | 1 | 2 {
  if (typeof localStorage === "undefined") return 0
  const raw = Number(localStorage.getItem(WELCOME_WIZARD_STEP_KEY) ?? "0")
  if (raw === 1 || raw === 2) return raw
  return 0
}

export function readStoredDismissed(): boolean {
  if (typeof localStorage === "undefined") return false
  return localStorage.getItem(WELCOME_WIZARD_DISMISSED_KEY) === "1"
}

export function readStoredTone(): WriterGenreTone {
  if (typeof localStorage === "undefined") return "fantasy"
  const raw = localStorage.getItem(WELCOME_WIZARD_TONE_KEY)
  return WRITER_GENRE_TONES.includes(raw as WriterGenreTone)
    ? (raw as WriterGenreTone)
    : "fantasy"
}

export function readStoredDepthProfile(): WriterDepthProfileId {
  if (typeof localStorage === "undefined") return "balanced_pro"
  const raw = localStorage.getItem(WELCOME_WIZARD_DEPTH_PROFILE_KEY)
  return WRITER_DEPTH_PROFILES.some((p) => p.id === raw)
    ? (raw as WriterDepthProfileId)
    : "balanced_pro"
}

function pickFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function pickString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function parseOnboardingFunnelRecord(parsed: Partial<OnboardingFunnelMetrics>): OnboardingFunnelMetrics {
  const optionalStrings: Array<readonly [keyof OnboardingFunnelMetrics, string | undefined]> = [
    ["completedAt", pickString(parsed.completedAt)],
    ["skippedAt", pickString(parsed.skippedAt)],
    ["llmConfiguredAt", pickString(parsed.llmConfiguredAt)],
    ["firstProjectCreatedAt", pickString(parsed.firstProjectCreatedAt)],
    ["firstChapterCreatedAt", pickString(parsed.firstChapterCreatedAt)],
  ]
  const optionalNumbers: Array<readonly [keyof OnboardingFunnelMetrics, number | undefined]> = [
    ["completedCount", pickFiniteNumber(parsed.completedCount)],
    ["skippedCount", pickFiniteNumber(parsed.skippedCount)],
    ["resetCount", pickFiniteNumber(parsed.resetCount)],
  ]
  const result: OnboardingFunnelMetrics = {
    startedAt: parsed.startedAt as string,
    visitedSteps: (parsed.visitedSteps as unknown[]).filter(
      (s): s is 0 | 1 | 2 => s === 0 || s === 1 || s === 2,
    ),
    selectedTone: WRITER_GENRE_TONES.includes(parsed.selectedTone as WriterGenreTone)
      ? (parsed.selectedTone as WriterGenreTone)
      : "fantasy",
    selectedDepthProfile: WRITER_DEPTH_PROFILES.some((p) => p.id === parsed.selectedDepthProfile)
      ? (parsed.selectedDepthProfile as WriterDepthProfileId)
      : "balanced_pro",
    collapsedCount: pickFiniteNumber(parsed.collapsedCount) ?? 0,
    ...(parsed.forceExpand === true ? { forceExpand: true } : {}),
  }
  const mutable = result as unknown as Record<string, unknown>
  for (const [key, val] of optionalStrings) {
    if (val !== undefined) mutable[key] = val
  }
  for (const [key, val] of optionalNumbers) {
    if (val !== undefined) mutable[key] = val
  }
  return result
}

/** 读取本地隐私保留的新手引导漏斗诊断快照（零外传，仅存于本机 localStorage）。 */
export function readOnboardingFunnelMetrics(): OnboardingFunnelMetrics | null {
  if (typeof localStorage === "undefined") return null
  const raw = localStorage.getItem(WELCOME_WIZARD_FUNNEL_KEY)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<OnboardingFunnelMetrics>
    if (typeof parsed.startedAt !== "string" || !Array.isArray(parsed.visitedSteps)) return null
    return parseOnboardingFunnelRecord(parsed)
  } catch (err) {
    console.warn("[WelcomeWizard] failed to read onboarding funnel snapshot:", toErrorMessage(err))
    return null
  }
}

/** 幂等记录向导曝光起点（仅当尚未初始化漏斗记录且未关闭本地统计时写入 startedAt）。 */
export function ensureOnboardingFunnelStarted(): OnboardingFunnelMetrics | null {
  if (typeof localStorage === "undefined" || !isOnboardingFunnelOptedIn()) return null
  const existing = readOnboardingFunnelMetrics()
  if (existing) return existing
  const initial: OnboardingFunnelMetrics = {
    startedAt: new Date().toISOString(),
    visitedSteps: [readStoredStep()],
    selectedTone: readStoredTone(),
    selectedDepthProfile: readStoredDepthProfile(),
    collapsedCount: 0,
  }
  localStorage.setItem(WELCOME_WIZARD_FUNNEL_KEY, JSON.stringify(initial))
  return initial
}

export function updateOnboardingFunnel(
  updater: (prev: OnboardingFunnelMetrics) => OnboardingFunnelMetrics,
): void {
  if (typeof localStorage === "undefined" || !isOnboardingFunnelOptedIn()) return
  const base: OnboardingFunnelMetrics = readOnboardingFunnelMetrics() ?? {
    startedAt: new Date().toISOString(),
    visitedSteps: [0],
    selectedTone: readStoredTone(),
    selectedDepthProfile: readStoredDepthProfile(),
    collapsedCount: 0,
  }
  const next = updater(base)
  if (next.completedAt && !base.completedAt) {
    next.completedCount = (base.completedCount ?? 0) + 1
  }
  if (next.skippedAt && !base.skippedAt) {
    next.skippedCount = (base.skippedCount ?? 0) + 1
  }
  if (next.forceExpand === false) {
    localStorage.removeItem(WELCOME_WIZARD_FORCE_EXPAND_KEY)
  }
  localStorage.setItem(WELCOME_WIZARD_FUNNEL_KEY, JSON.stringify(next))
}

/** 记录完整走完第 3 步并完成引导（区分于中途跳过，并清除上次跳过态）。 */
export function recordOnboardingCompleted(): void {
  if (typeof localStorage !== "undefined") {
    localStorage.removeItem(WELCOME_WIZARD_FORCE_EXPAND_KEY)
  }
  updateOnboardingFunnel((prev) => {
    const { skippedAt: _skippedAt, ...rest } = prev
    return {
      ...rest,
      visitedSteps: prev.visitedSteps.includes(2) ? prev.visitedSteps : [...prev.visitedSteps, 2],
      completedAt: new Date().toISOString(),
      forceExpand: false,
    }
  })
}

/** 幂等记录纯本地激活里程碑时间戳（首次建项/首章/模型就绪；不外传，尊重 opt-out）。 */
export function recordOnboardingMilestone(milestone: OnboardingActivationMilestone): void {
  if (typeof localStorage === "undefined" || !isOnboardingFunnelOptedIn()) return
  updateOnboardingFunnel((prev) => {
    if (prev[milestone]) return prev
    return {
      ...prev,
      [milestone]: new Date().toISOString(),
    }
  })
}

/** 记录在第 1/2 步提前跳过并隐藏引导（不污染 completedCount）。 */
export function recordOnboardingSkipped(): void {
  if (typeof localStorage !== "undefined") {
    localStorage.removeItem(WELCOME_WIZARD_FORCE_EXPAND_KEY)
  }
  updateOnboardingFunnel((prev) => ({
    ...prev,
    skippedAt: new Date().toISOString(),
    forceExpand: false,
  }))
}

/** 用户手动重启向导：重置当前步骤与折叠态，同时保留跨次完成/跳过与重启计数（零外传）。 */
export function restartOnboardingWizard(): OnboardingFunnelMetrics | null {
  if (typeof localStorage === "undefined") return null
  const prev = readOnboardingFunnelMetrics()
  const completedCount = prev?.completedCount ?? (prev?.completedAt ? 1 : 0)
  const skippedCount = prev?.skippedCount ?? (prev?.skippedAt ? 1 : 0)
  const resetCount = (prev?.resetCount ?? 0) + 1
  localStorage.removeItem(WELCOME_WIZARD_STEP_KEY)
  localStorage.removeItem(WELCOME_WIZARD_DISMISSED_KEY)
  localStorage.setItem(WELCOME_WIZARD_FORCE_EXPAND_KEY, "1")
  if (!isOnboardingFunnelOptedIn()) return null
  const restarted: OnboardingFunnelMetrics = {
    startedAt: new Date().toISOString(),
    visitedSteps: [0],
    selectedTone: prev?.selectedTone ?? readStoredTone(),
    selectedDepthProfile: prev?.selectedDepthProfile ?? readStoredDepthProfile(),
    collapsedCount: 0,
    completedCount,
    skippedCount,
    resetCount,
    forceExpand: true,
    ...(prev?.llmConfiguredAt ? { llmConfiguredAt: prev.llmConfiguredAt } : {}),
    ...(prev?.firstProjectCreatedAt ? { firstProjectCreatedAt: prev.firstProjectCreatedAt } : {}),
    ...(prev?.firstChapterCreatedAt ? { firstChapterCreatedAt: prev.firstChapterCreatedAt } : {}),
  }
  localStorage.setItem(WELCOME_WIZARD_FUNNEL_KEY, JSON.stringify(restarted))
  return restarted
}

/** 清理向导本地持久化偏好（供单测与重置入口使用）。 */
export function resetWelcomeWizardStorage(): void {
  if (typeof localStorage === "undefined") return
  localStorage.removeItem(WELCOME_WIZARD_STEP_KEY)
  localStorage.removeItem(WELCOME_WIZARD_DISMISSED_KEY)
  localStorage.removeItem(WELCOME_WIZARD_TONE_KEY)
  localStorage.removeItem(WELCOME_WIZARD_DEPTH_PROFILE_KEY)
  localStorage.removeItem(WELCOME_WIZARD_FUNNEL_KEY)
  localStorage.removeItem(WELCOME_WIZARD_FUNNEL_OPT_IN_KEY)
  localStorage.removeItem(WELCOME_WIZARD_FORCE_EXPAND_KEY)
}
