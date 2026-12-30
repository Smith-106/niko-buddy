/**
 * 64 号实施（63 号共识 §6 缺口 20）：Doctor — 整链诊断入口.
 *
 * 定位：集中健康检查——各子系统状态契约的确定性体检（status.json 唯一真源
 * 存在性、canon dual-write 配置、FTS 索引可重建、备份目录、预算账本一致性、
 * 卷弧状态）。判定层零 IO 零 LLM（ADR-19）；IO 收集层（runProjectDoctor）
 * 只读不写，绝不静默修复（只报告，修复由用户/命令显式执行）。
 *
 * 接线：mod.ts 导出（novel 域公共面），供 UI/命令层调用。
 */

import { readFile, listDirectory } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"

export type DoctorSeverity = "ok" | "warn" | "error"
export type DoctorFindingActionKind = "rebuild-fts" | "reconcile-vectors" | "backfill-legacy-facts"

/** Issue #148：facts.json 历史取代率与 promotions.json 索引模式健康度摘要（只读诊断口径）。 */
export interface DoctorLegacyFactsHealth {
  factsTotal: number
  supersededFactsCount: number
  unstructuredFactsCount: number
  enrichableFactsCount?: number
  potentialSupersedeCount?: number
  promotionsMissingIndexModeCount: number
  promotionsFtsOnlyCount: number
  needsBackfill: boolean
}

export interface DoctorCheckDiagnosis {
  severity: DoctorSeverity
  message: string
  messageKey?: string
  messageParams?: Record<string, string | number | undefined>
  actionKind?: DoctorFindingActionKind
  /** #196.13：逐条可定位诊断明细（如 `file:line — message`）。 */
  details?: string[]
}

export interface DoctorCheckInput {
  id: string
  name: string
  nameKey?: string
  /** 机械判定（纯函数，确定性）。 */
  diagnose: (ctx: DoctorContext) => DoctorCheckDiagnosis
}

export interface DoctorContext {
  /** status.json 运行时唯一真源是否存在。 */
  statusJsonExists: boolean
  /** canon dual-write 是否已启用配置。 */
  canonDualWriteEnabled: boolean
  /** FTS 索引是否可加载（缺失 → warn 可重建）。 */
  ftsIndexReady: boolean
  /** 章节备份目录是否有产出。 */
  backupsPresent: boolean
  /** 预算账本任务集合。 */
  budgetTasks: readonly { taskId: string }[]
  /** 预算账本已完成集合。 */
  budgetCompleted: readonly string[]
  /** budget 台账累计（真源 status.json stage_metrics；只读展示口径）。 */
  budgetTotals?: { tokenCost: number; latencyMs: number; entries: number }
  /** 卷弧状态（无卷 → null）。 */
  volumeArc: { volumeNumber: number; segment: string | null; completedInVolume: number } | null
  /** 额外注入的原始状态（诊断项可读）。 */
  extras: Readonly<Record<string, unknown>>
}

export interface DoctorFinding {
  id: string
  name: string
  severity: DoctorSeverity
  message: string
  nameKey?: string
  messageKey?: string
  messageParams?: Record<string, string | number | undefined>
  actionKind?: DoctorFindingActionKind
  /** #196.13：逐条可定位诊断明细（如 OpenKB 断链 `file:line — message`）。 */
  details?: string[]
}

export interface DoctorReport {
  findings: DoctorFinding[]
  /** 全 ok → healthy；有 error → critical；否则 degraded。 */
  verdict: "healthy" | "degraded" | "critical"
}

// ── 内建诊断项（确定性机械规则） ──

const CHECK_STATUS_JSON: DoctorCheckInput = {
  id: "status-json",
  name: "会话状态唯一真源",
  nameKey: "novel.doctor.checks.statusJson.name",
  diagnose: (ctx) =>
    ctx.statusJsonExists
      ? {
          severity: "ok",
          message: ".novel/status.json 存在（运行时唯一真源）",
          messageKey: "novel.doctor.checks.statusJson.ok",
        }
      : {
          severity: "error",
          message: ".novel/status.json 缺失——写作状态契约未初始化",
          messageKey: "novel.doctor.checks.statusJson.missing",
        },
}

const CHECK_CANON_DUAL_WRITE: DoctorCheckInput = {
  id: "canon-dual-write",
  name: "Canon 双写",
  nameKey: "novel.doctor.checks.canonDualWrite.name",
  diagnose: (ctx) =>
    ctx.canonDualWriteEnabled
      ? {
          severity: "ok",
          message: "canon dual-write 已启用（正式层写盘受控）",
          messageKey: "novel.doctor.checks.canonDualWrite.ok",
        }
      : {
          severity: "warn",
          message: "canon dual-write 未启用——正式层写盘无门控",
          messageKey: "novel.doctor.checks.canonDualWrite.disabled",
        },
}

const CHECK_FTS_INDEX: DoctorCheckInput = {
  id: "fts-index",
  name: "FTS 索引",
  nameKey: "novel.doctor.checks.ftsIndex.name",
  diagnose: (ctx) =>
    ctx.ftsIndexReady
      ? {
          severity: "ok",
          message: ".niko-buddy/fts-index.json 可加载",
          messageKey: "novel.doctor.checks.ftsIndex.ok",
        }
      : {
          severity: "warn",
          message: "FTS 索引缺失/过期——运行重建（rebuildWikiFtsIndex）后可恢复",
          messageKey: "novel.doctor.checks.ftsIndex.missing",
          actionKind: "rebuild-fts",
        },
}

const CHECK_BACKUPS: DoctorCheckInput = {
  id: "chapter-backups",
  name: "章节备份",
  nameKey: "novel.doctor.checks.chapterBackups.name",
  diagnose: (ctx) =>
    ctx.backupsPresent
      ? {
          severity: "ok",
          message: ".niko-buddy/chapter-backups 有版本备份产出",
          messageKey: "novel.doctor.checks.chapterBackups.ok",
        }
      : {
          severity: "warn",
          message: "尚无章节备份——首次保存章节后自动产生",
          messageKey: "novel.doctor.checks.chapterBackups.missing",
        },
}

const CHECK_BUDGET_LEDGER: DoctorCheckInput = {
  id: "budget-ledger",
  name: "预算账本一致性",
  nameKey: "novel.doctor.checks.budgetLedger.name",
  diagnose: (ctx) => {
    const allIds = new Set(ctx.budgetTasks.map((t) => t.taskId))
    const orphans = ctx.budgetCompleted.filter((id) => !allIds.has(id))
    if (orphans.length > 0) {
      return {
        severity: "error",
        message: `预算账本不一致：已完成集合含未知任务 ${orphans.join(", ")}`,
        messageKey: "novel.doctor.checks.budgetLedger.orphan",
        messageParams: { orphans: orphans.join(", ") },
      }
    }
    const t = ctx.budgetTotals
    const trail = t && t.entries > 0 ? `；累计 tokenCost=${t.tokenCost} latencyMs=${t.latencyMs}（${t.entries} 条）` : ""
    return {
      severity: "ok",
      message: `预算账本一致（${ctx.budgetCompleted.length}/${ctx.budgetTasks.length} 完成）${trail}`,
      messageKey: t && t.entries > 0
        ? "novel.doctor.checks.budgetLedger.okWithTotals"
        : "novel.doctor.checks.budgetLedger.ok",
      messageParams: t && t.entries > 0
        ? {
            completed: ctx.budgetCompleted.length,
            total: ctx.budgetTasks.length,
            tokenCost: t.tokenCost,
            latencyMs: t.latencyMs,
            entries: t.entries,
          }
        : { completed: ctx.budgetCompleted.length, total: ctx.budgetTasks.length },
    }
  },
}

const CHECK_VOLUME_ARC: DoctorCheckInput = {
  id: "volume-arc",
  name: "卷弧状态",
  nameKey: "novel.doctor.checks.volumeArc.name",
  diagnose: (ctx) => {
    if (!ctx.volumeArc) {
      return {
        severity: "ok",
        message: "尚无分卷（未规划卷弧）",
        messageKey: "novel.doctor.checks.volumeArc.none",
      }
    }
    const seg = ctx.volumeArc.segment ?? "未开始"
    return {
      severity: "ok",
      message: `第${ctx.volumeArc.volumeNumber}卷 [${seg}] ${ctx.volumeArc.completedInVolume} 章`,
      messageKey: ctx.volumeArc.segment
        ? "novel.doctor.checks.volumeArc.active"
        : "novel.doctor.checks.volumeArc.activeUnstarted",
      messageParams: ctx.volumeArc.segment
        ? {
            volume: ctx.volumeArc.volumeNumber,
            segment: ctx.volumeArc.segment,
            completed: ctx.volumeArc.completedInVolume,
          }
        : {
            volume: ctx.volumeArc.volumeNumber,
            completed: ctx.volumeArc.completedInVolume,
          },
    }
  },
}

// ── 64 号实施（形态轴 P0-3/P0-4/P0-5）：新 leaf 挂载诊断 ──

const CHECK_FANFIC_MERGE_PENDING: DoctorCheckInput = {
  id: "fanfic-merge-pending",
  name: "同人正典合并 pending",
  nameKey: "novel.doctor.checks.fanficMergePending.name",
  diagnose: (ctx) => {
    const pending = ctx.extras["fanficMergePending"] as
      | { sourceBookId: string; mode: string } | null | undefined
    if (!pending) {
      return {
        severity: "ok",
        message: "无悬挂的同人合并提案",
        messageKey: "novel.doctor.checks.fanficMergePending.ok",
      }
    }
    return {
      severity: "warn",
      message: `同人合并提案待处理（源书 ${pending.sourceBookId}，模式 ${pending.mode}）——accept 前不写正式 wiki`,
      messageKey: "novel.doctor.checks.fanficMergePending.pending",
      messageParams: { sourceBookId: pending.sourceBookId, mode: pending.mode },
    }
  },
}

const CHECK_TRANSLATION_DRAFTS: DoctorCheckInput = {
  id: "translation-drafts",
  name: "翻译草稿区",
  nameKey: "novel.doctor.checks.translationDrafts.name",
  diagnose: (ctx) => {
    const drafts = (ctx.extras["translationDraftCount"] as number | undefined) ?? 0
    return drafts > 0
      ? {
          severity: "ok",
          message: `.novel/translation-drafts 有 ${drafts} 章草稿（finalized 前不进正式层）`,
          messageKey: "novel.doctor.checks.translationDrafts.present",
          messageParams: { count: drafts },
        }
      : {
          severity: "ok",
          message: "尚无翻译草稿（未启用翻译 runner）",
          messageKey: "novel.doctor.checks.translationDrafts.empty",
        }
  },
}

const CHECK_PLAY_GRAPH: DoctorCheckInput = {
  id: "play-graph",
  name: "互动影游图",
  nameKey: "novel.doctor.checks.playGraph.name",
  diagnose: (ctx) => {
    const errs = (ctx.extras["playGraphErrors"] as number | undefined) ?? 0
    return errs > 0
      ? {
          severity: "error",
          message: `互动影游图存在 ${errs} 个阻断诊断（missing_start/dangling_edge/empty_choice）`,
          messageKey: "novel.doctor.checks.playGraph.errors",
          messageParams: { count: errs },
        }
      : {
          severity: "ok",
          message: "互动影游图校验通过（或未配置 Play）",
          messageKey: "novel.doctor.checks.playGraph.ok",
        }
  },
}

interface DoctorOpenKbLintDetailInput {
  file?: unknown
  path?: unknown
  line?: unknown
  message?: unknown
}

function formatOpenKbLintIssueDetails(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const details: string[] = []
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    const rec = item as DoctorOpenKbLintDetailInput
    const file = typeof rec.file === "string" && rec.file.trim()
      ? rec.file.trim()
      : typeof rec.path === "string" && rec.path.trim()
        ? rec.path.trim()
        : ""
    const message = typeof rec.message === "string" ? rec.message.trim() : ""
    if (!file && !message) continue
    const line = typeof rec.line === "number" && Number.isFinite(rec.line) && rec.line > 0
      ? Math.floor(rec.line)
      : null
    const loc = file ? (line !== null ? `${file}:${line}` : file) : ""
    details.push(loc && message ? `${loc} — ${message}` : loc || message)
  }
  return details
}

const CHECK_OPENKB_LINT: DoctorCheckInput = {
  id: "openkb-lint",
  name: "知识库 Lint",
  nameKey: "novel.doctor.checks.openkbLint.name",
  diagnose: (ctx) => {
    const issues = (ctx.extras["openKbLintIssues"] as number | undefined) ?? 0
    const summary = ctx.extras["openKbLintSummary"] as
      | { errorCount?: number; warnCount?: number; scannedPages?: number }
      | null
      | undefined
    const details = formatOpenKbLintIssueDetails(ctx.extras["openKbLintIssueDetails"])
    if (issues <= 0) {
      return {
        severity: "ok",
        message: "OpenKB 知识库结构健康（无断链或孤立条目）",
        messageKey: "novel.doctor.checks.openkbLint.ok",
      }
    }
    const errors = summary?.errorCount ?? 0
    const warns = summary?.warnCount ?? Math.max(0, issues - errors)
    return {
      severity: errors > 0 ? "error" : "warn",
      message: `OpenKB 知识库发现 ${issues} 处结构问题（错误 ${errors}，警告 ${warns}）`,
      messageKey: "novel.doctor.checks.openkbLint.issues",
      messageParams: { total: issues, errors, warns },
      ...(details.length > 0 ? { details } : {}),
    }
  },
}

const CHECK_LEGACY_FACTS_HEALTH: DoctorCheckInput = {
  id: "legacy-facts-health",
  name: "正史事实取代与索引模式",
  nameKey: "novel.doctor.checks.legacyFactsHealth.name",
  diagnose: (ctx) => {
    const health = ctx.extras["legacyFactsHealth"] as DoctorLegacyFactsHealth | null | undefined
    if (!health) {
      return {
        severity: "ok",
        message: "facts.json 与 Canon 晋升索引模式健康（无需回填）",
        messageKey: "novel.doctor.checks.legacyFactsHealth.ok",
      }
    }
    if (health.needsBackfill) {
      return {
        severity: "warn",
        message: `检测到存量事实/晋升待清洗回填（总事实 ${health.factsTotal}，已取代 ${health.supersededFactsCount}，待补齐索引模式 ${health.promotionsMissingIndexModeCount}）——可执行一键回填修复`,
        messageKey: "novel.doctor.checks.legacyFactsHealth.needsBackfill",
        messageParams: {
          factsTotal: health.factsTotal,
          superseded: health.supersededFactsCount,
          unstructured: health.unstructuredFactsCount,
          missingIndexMode: health.promotionsMissingIndexModeCount,
        },
        actionKind: "backfill-legacy-facts",
      }
    }
    if (health.promotionsFtsOnlyCount > 0) {
      return {
        severity: "warn",
        message: `Canon 晋升记录存在 ${health.promotionsFtsOnlyCount} 条 FTS-only 降级索引记录（请核查向量嵌入配置）`,
        messageKey: "novel.doctor.checks.legacyFactsHealth.ftsOnly",
        messageParams: { ftsOnlyCount: health.promotionsFtsOnlyCount },
      }
    }
    return {
      severity: "ok",
      message: `facts.json 事实取代与索引模式正常（共 ${health.factsTotal} 条，已取代 ${health.supersededFactsCount} 条）`,
      messageKey: "novel.doctor.checks.legacyFactsHealth.ok",
      messageParams: {
        factsTotal: health.factsTotal,
        superseded: health.supersededFactsCount,
      },
    }
  },
}

export const DOCTOR_CHECKS: readonly DoctorCheckInput[] = [
  CHECK_STATUS_JSON,
  CHECK_CANON_DUAL_WRITE,
  CHECK_FTS_INDEX,
  CHECK_BACKUPS,
  CHECK_BUDGET_LEDGER,
  CHECK_VOLUME_ARC,
  CHECK_FANFIC_MERGE_PENDING,
  CHECK_TRANSLATION_DRAFTS,
  CHECK_PLAY_GRAPH,
  CHECK_OPENKB_LINT,
  CHECK_LEGACY_FACTS_HEALTH,
]

/** 运行全部诊断（纯函数：ctx 由调用方注入，确定性同输入同输出）。 */
export function runDoctorDiagnostics(ctx: DoctorContext): DoctorReport {
  const findings = DOCTOR_CHECKS.map((check) => {
    const { severity, message, messageKey, messageParams, actionKind, details } = check.diagnose(ctx)
    return {
      id: check.id,
      name: check.name,
      severity,
      message,
      ...(check.nameKey ? { nameKey: check.nameKey } : {}),
      ...(messageKey ? { messageKey } : {}),
      ...(messageParams ? { messageParams } : {}),
      ...(actionKind ? { actionKind } : {}),
      ...(details && details.length > 0 ? { details } : {}),
    }
  })
  const hasError = findings.some((f) => f.severity === "error")
  const hasWarn = findings.some((f) => f.severity === "warn")
  const verdict: DoctorReport["verdict"] = hasError ? "critical" : hasWarn ? "degraded" : "healthy"
  return { findings, verdict }
}

/** 渲染诊断报告为文本（UI/命令层展示）。 */
export function formatDoctorReport(report: DoctorReport): string {
  const marks = { ok: "[OK]", warn: "[!]", error: "[X]" } as const
  const lines = report.findings.map((f) => `${marks[f.severity]} ${f.name}: ${f.message}`)
  return [`## 整链诊断（${report.verdict}）`, ...lines].join("\n")
}

// ── IO 收集层（只读） ──

/**
 * 收集项目状态并跑诊断（只读不写；缺失/读取失败 → 相应诊断降级而非崩溃）。
 */
export async function runProjectDoctor(
  projectPath: string,
  extras: Record<string, unknown> = {},
): Promise<DoctorReport> {
  const pp = normalizePath(projectPath)

  // 复用调用方（如 collectDoctorExtras）已探测的只读结果，避免重复读盘；缺失时并行探测
  const statusPromise: Promise<boolean> =
    typeof extras.statusJsonExists === "boolean"
      ? Promise.resolve(extras.statusJsonExists)
      : Promise.resolve()
          .then(() => readFile(`${pp}/.novel/status.json`))
          .then((content) => typeof content === "string")
          .catch((err) => {
            if (!isFileNotFoundError(err)) {
              logger.warn("Doctor", "read status.json failed", { error: toErrorMessage(err) })
            }
            return false
          })

  const backupsPromise: Promise<boolean> =
    typeof extras.backupsPresent === "boolean"
      ? Promise.resolve(extras.backupsPresent)
      : Promise.resolve()
          .then(() => listDirectory(`${pp}/.niko-buddy/chapter-backups`))
          .then((tree) => Array.isArray(tree) && tree.some((n) => !n.is_dir))
          .catch((err) => {
            if (!isFileNotFoundError(err)) {
              logger.warn("Doctor", "list chapter-backups failed", { error: toErrorMessage(err) })
            }
            return false
          })

  const [statusJsonExists, backupsPresent] = await Promise.all([statusPromise, backupsPromise])

  const ctx: DoctorContext = {
    statusJsonExists,
    canonDualWriteEnabled: extras.canonDualWriteEnabled === true,
    ftsIndexReady: extras.ftsIndexReady === true,
    backupsPresent,
    budgetTasks: Array.isArray(extras.budgetTasks) ? (extras.budgetTasks as { taskId: string }[]) : [],
    budgetCompleted: Array.isArray(extras.budgetCompleted) ? (extras.budgetCompleted as string[]) : [],
    budgetTotals:
      extras.budgetTotals && typeof extras.budgetTotals === "object"
        ? (extras.budgetTotals as DoctorContext["budgetTotals"])
        : undefined,
    volumeArc: extras.volumeArc && typeof extras.volumeArc === "object"
      ? (extras.volumeArc as DoctorContext["volumeArc"])
      : null,
    extras,
  }
  return runDoctorDiagnostics(ctx)
}
