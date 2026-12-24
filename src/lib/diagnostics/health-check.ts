/**
 * J15 诊断中心 — 统一健康聚合层。
 *
 * 定位：**读已有真源映射健康态，不建第七套状态语义**（硬门禁2）。
 * 每个健康项复用对应子状态机（LLM 六态 / Run 生命周期 / 导出五态 /
 * 索引投影 / 锁三态），只做聚合+映射，不重写判定逻辑。
 *
 * 硬门禁映射：
 * - 门禁1（健康来自真实状态源）：每项 evidenceSource 标明真源路径/命令。
 * - 门禁2（不建重复状态模型）：collectHealthReport 只组装子系统已有状态。
 * - 门禁3（每个异常说明用户影响+恢复动作）：HealthItem 七字段强制。
 * - 门禁4（检测失败显示 unknown 非 healthy）：任何 detect 抛错→unknown。
 * - 门禁5（sourceMissing/outputMissing 可定位）：历史健康项逐条带状态。
 * - 门禁7（用户可重检测看更新）：recheck=重跑 collect（纯读）。
 * - 门禁9（恢复幂等）：recover 仅调幂等安全操作（重建索引/重读/重连）。
 * - 门禁15（索引失败不毁历史真源）：索引项独立，不牵连历史项。
 * - 门禁16（不把可重建索引当用户数据危险恢复）：索引重建=安全自动级。
 *
 * 分级（恢复矩阵）：
 *   auto     — 安全自动：重检测/重建索引/重连/刷新状态/清临时文件
 *   confirm  — 需确认：重启Buddy/中止残留进程/移除缓存/重置设置/重认证
 *   forbidden— 禁止自动：删项目/覆盖正文/清空历史/改正式版/删凭据/不可逆迁移
 */

import { fileExists } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { loadNovelSessionStatus } from "@/lib/novel/control-plane"
// B2（守门四件套接线 · golden-baseline）：黄金基线门控顺序/结构约束 + truth-file
// 可读投影幂等门，均在此处接入 diagnostics（检查项 id 见 version/run 健康项）。
import { structuralFingerprint } from "@/lib/quality/golden-baseline"
import { getWikiFtsStatsNative, loadFtsIndex, rebuildWikiFtsIndex } from "@/lib/novel/context"
import { loadExportHistoryView } from "@/lib/export/export-history-view"
import { assessLlmHealth, type LlmHealthStatus } from "@/lib/llm-health"
import { isTauri } from "@/lib/platform"
import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"
import { toErrorMessage } from "@/lib/utils"

// ── 健康状态机（J15 顶层聚合态） ─────────────────────────────────────────────
export type HealthStatus =
  | "healthy"
  | "degraded"
  | "attention_required"
  | "unavailable"
  | "unknown"

/** 恢复动作级别（权限矩阵）。 */
export type RecoveryLevel = "auto" | "confirm" | "forbidden"

export interface RecoveryAction {
  /** 动作标识。 */
  id: string
  /** 用户可读动作名。 */
  label: string
  /** 可选 i18n 键（UI 优先使用）。 */
  labelKey?: string
  level: RecoveryLevel
  /** 幂等（重复执行不产生额外副作用/重复对象）。 */
  idempotent: boolean
  /** 是否可回滚（仅描述性，forbidden 级无回滚）。 */
  reversible: boolean
  /** 执行体（forbidden 级为 null，不提供执行）。 */
  run: (() => Promise<{ ok: boolean; detail: string }>) | null
}

/** 统一健康项（门禁3：七字段齐全）。 */
export interface HealthItem {
  /** 稳定组件 id。 */
  id: string
  status: HealthStatus
  /** 检测对象（用户可读）。 */
  objectName: string
  /** 可选 i18n 键（UI 优先使用）。 */
  objectNameKey?: string
  /** 证据来源（真源路径/命令名）。 */
  evidenceSource: string
  /** 最后检测时间 ISO。 */
  checkedAt: string
  /** 用户影响（白话）。 */
  userImpact: string
  /** 可选 i18n 键与插值参数（UI 优先使用）。 */
  userImpactKey?: string
  userImpactParams?: Record<string, string | number>
  /** 建议操作。 */
  suggestedAction: string
  /** 可选 i18n 键（UI 优先使用）。 */
  suggestedActionKey?: string
  /** 是否可自动恢复。 */
  autoRecoverable: boolean
  /** 技术详情（折叠展示）。 */
  technicalDetail?: string
  /** 关联错误码（门禁13：可关联 Run/资产/组件）。 */
  errorCode?: string
  /** 关联恢复动作（分级）。 */
  recoveries: RecoveryAction[]
}

export interface HealthReport {
  checkedAt: string
  projectPath: string
  /** 汇总态：最差项决定 overall（attention_required>degraded>unknown>unavailable>healthy）。 */
  overall: HealthStatus
  items: HealthItem[]
}

const SEVERITY_ORDER: HealthStatus[] = [
  "attention_required",
  "unavailable",
  "degraded",
  "unknown",
  "healthy",
]

function worst(statuses: HealthStatus[]): HealthStatus {
  return SEVERITY_ORDER.find((s) => statuses.includes(s))!
}

function nowIso(): string {
  return new Date().toISOString()
}

// ── 各健康项检测器（读真源，不建重复模型） ───────────────────────────────────

/** LLM 配置健康：复用 J05 六态 assessLlmHealth，不新建第七态。 */
function llmHealthItem(
  cfg: Parameters<typeof assessLlmHealth>[0],
): HealthItem {
  const h = assessLlmHealth(cfg)
  const map: Record<LlmHealthStatus, HealthStatus> = {
    usable: "healthy",
    unconfigured: "degraded",
    incomplete: "degraded",
    checking: "unknown",
    auth_failed: "attention_required",
    model_unavailable: "attention_required",
  }
  const status = map[h.status]
  const HC = "components.novelFinal.runtimeLabels.healthCheck"
  const llmImpactKey: Record<HealthStatus, string> = {
    healthy: `${HC}.llm.impactHealthy`,
    degraded: `${HC}.llm.impactDegraded`,
    attention_required: `${HC}.llm.impactAttention`,
    unavailable: `${HC}.llm.impactUnknown`,
    unknown: `${HC}.llm.impactUnknown`,
  }
  return {
    id: "llm",
    status,
    objectName: "模型服务",
    objectNameKey: `${HC}.llm.objectName`,
    evidenceSource: "wiki-store.llmConfig + credential_vault + assessLlmHealth",
    checkedAt: nowIso(),
    userImpact:
      status === "healthy"
        ? "AI 写作可用"
        : status === "degraded"
          ? "AI 写作不可用，本地编辑不受影响"
          : status === "attention_required"
            ? "AI 写作失败：需要重新认证或更换模型"
            : "模型服务检测中/无法确定",
    userImpactKey: llmImpactKey[status],
    suggestedAction: h.nextStep ?? "无需操作",
    suggestedActionKey: h.nextStepKey ?? `${HC}.noAction`,
    autoRecoverable: status === "degraded" || status === "attention_required",
    technicalDetail: `llm.status=${h.status}; canWrite=${h.canWrite}`,
    errorCode:
      h.status === "auth_failed"
        ? "LLM_AUTH_FAILED"
        : h.status === "model_unavailable"
          ? "LLM_MODEL_UNAVAILABLE"
          : undefined,
    recoveries: [
      {
        id: "recheck-llm",
        label: "重新检测模型服务",
        labelKey: `${HC}.llm.recoverRecheck`,
        level: "auto",
        idempotent: true,
        reversible: true,
        run: null, // 由调用方触发 settings-model-test.testSettingsLlmModel（联网，按需）
      },
      {
        id: "reauth-llm",
        label: "重新认证 / 更新密钥",
        labelKey: `${HC}.llm.recoverReauth`,
        level: "confirm",
        idempotent: false,
        reversible: true,
        run: null, // UI 引导到设置页
      },
    ],
  }
}

/** Run/会话健康：复用 status.json 生命周期（J10/J13）。 */
async function runHealthItem(projectPath: string): Promise<HealthItem> {
  const pp = normalizePath(projectPath)
  const ev = `${pp}/.novel/status.json`
  try {
    const status = await loadNovelSessionStatus(pp)
    if (!status) {
      return {
        id: "run",
        status: "healthy",
        objectName: "写作会话 (Run)",
        objectNameKey: "components.novelFinal.runtimeLabels.healthCheck.run.objectName",
        evidenceSource: ev,
        checkedAt: nowIso(),
        userImpact: "当前无进行中的写作会话",
        userImpactKey: "components.novelFinal.runtimeLabels.healthCheck.run.impactIdle",
        suggestedAction: "无需操作",
        suggestedActionKey: "components.novelFinal.runtimeLabels.healthCheck.noAction",
        autoRecoverable: false,
        recoveries: [],
      }
    }
    const s = status.status
    const map: Record<string, HealthStatus> = {
      running: "healthy",
      completed: "healthy",
      interrupted: "attention_required",
      paused: "degraded",
      blocked: "degraded",
    }
    const hs = map[s] ?? "unknown"
    const runImpactKey =
      s === "interrupted"
        ? "components.novelFinal.runtimeLabels.healthCheck.run.impactInterrupted"
        : s === "paused" || s === "blocked"
          ? "components.novelFinal.runtimeLabels.healthCheck.run.impactPausedOrBlocked"
          : "components.novelFinal.runtimeLabels.healthCheck.run.impactHealthy"
    return {
      id: "run",
      status: hs,
      objectName: "写作会话 (Run)",
      objectNameKey: "components.novelFinal.runtimeLabels.healthCheck.run.objectName",
      evidenceSource: ev,
      checkedAt: nowIso(),
      userImpact:
        s === "interrupted"
          ? "上次写作会话被中断，可能需要恢复"
          : s === "paused" || s === "blocked"
            ? "写作会话已暂停/阻塞"
            : "写作会话状态正常",
      userImpactKey: runImpactKey,
      suggestedAction:
        s === "interrupted" ? "打开项目恢复会话（自动降级已生效）" : "无需操作",
      suggestedActionKey:
        s === "interrupted"
          ? "components.novelFinal.runtimeLabels.healthCheck.run.suggestInterrupted"
          : "components.novelFinal.runtimeLabels.healthCheck.noAction",
      autoRecoverable: s === "interrupted",
      technicalDetail: `status=${s}; session_id=${status.session_id ?? ""}`,
      errorCode: s === "interrupted" ? "RUN_INTERRUPTED" : undefined,
      recoveries:
        s === "interrupted"
          ? [
              {
                id: "resume-run",
                label: "恢复被中断的会话",
                labelKey: "components.novelFinal.runtimeLabels.healthCheck.run.recoverResume",
                level: "auto",
                idempotent: true,
                reversible: true,
                run: null, // markSessionInterrupted 已生效;恢复=打开项目
              },
            ]
          : [],
    }
  } catch (e) {
    const msg = toErrorMessage(e)
    console.warn("[health-check] Failed to read .novel/status.json:", msg)
    return {
      id: "run",
      status: "unknown",
      objectName: "写作会话 (Run)",
      objectNameKey: "components.novelFinal.runtimeLabels.healthCheck.run.objectName",
      evidenceSource: ev,
      checkedAt: nowIso(),
      userImpact: "无法读取写作会话状态",
      userImpactKey: "components.novelFinal.runtimeLabels.healthCheck.run.impactUnreadable",
      suggestedAction: "检查项目 .novel/status.json 是否损坏",
      suggestedActionKey: "components.novelFinal.runtimeLabels.healthCheck.run.suggestCheckStatus",
      autoRecoverable: false,
      technicalDetail: msg,
      errorCode: "RUN_STATUS_UNREADABLE",
      recoveries: [
        {
          id: "restore-status-from-snapshot",
          label: "前往快照时间机或备份恢复 status.json",
          labelKey: "components.novelFinal.runtimeLabels.healthCheck.run.recoverFromSnapshot",
          level: "confirm",
          idempotent: true,
          reversible: true,
          run: null,
        },
      ],
    }
  }
}

/** 历史/资产健康：复用 J14 五态派生（不重新判断）。 */
async function historyHealthItem(projectPath: string): Promise<HealthItem> {
  const pp = normalizePath(projectPath)
  const ev = `${pp}/.novel/export-history.json`
  try {
    const view = await loadExportHistoryView(pp)
    const counts = { available: 0, source_missing: 0, output_missing: 0, partially_available: 0, invalid: 0 }
    for (const v of view) counts[v.status] += 1
    const degraded = counts.source_missing + counts.output_missing + counts.partially_available
    const status: HealthStatus =
      counts.invalid > 0
        ? "attention_required"
        : degraded > 0
          ? "degraded"
          : "healthy"
    return {
      id: "history",
      status,
      objectName: "导出历史与源资产",
      objectNameKey: "components.novelFinal.runtimeLabels.healthCheck.history.objectName",
      evidenceSource: ev,
      checkedAt: nowIso(),
      userImpact:
        status === "healthy"
          ? `${counts.available} 条导出记录完整可溯`
          : `${degraded} 条记录源/产物缺失,${counts.invalid} 条记录损坏`,
      userImpactKey:
        status === "healthy"
          ? "components.novelFinal.runtimeLabels.healthCheck.history.impactHealthy"
          : "components.novelFinal.runtimeLabels.healthCheck.history.impactIssues",
      userImpactParams:
        status === "healthy"
          ? { available: counts.available }
          : { degraded, invalid: counts.invalid },
      suggestedAction:
        status === "healthy" ? "无需操作" : "查看导出历史定位缺失源/产物",
      suggestedActionKey:
        status === "healthy"
          ? "components.novelFinal.runtimeLabels.healthCheck.noAction"
          : "components.novelFinal.runtimeLabels.healthCheck.history.suggestCheckHistory",
      autoRecoverable: false, // 源缺失不自动修——需用户决策
      technicalDetail: `available=${counts.available} source_missing=${counts.source_missing} output_missing=${counts.output_missing} invalid=${counts.invalid}`,
      errorCode: counts.invalid > 0 ? "HISTORY_INVALID_RECORD" : degraded > 0 ? "HISTORY_MISSING_SOURCE_OR_OUTPUT" : undefined,
      recoveries: [],
    }
  } catch (e) {
    return {
      id: "history",
      status: "unknown",
      objectName: "导出历史与源资产",
      objectNameKey: "components.novelFinal.runtimeLabels.healthCheck.history.objectName",
      evidenceSource: ev,
      checkedAt: nowIso(),
      userImpact: "无法读取导出历史",
      userImpactKey: "components.novelFinal.runtimeLabels.healthCheck.history.impactUnreadable",
      suggestedAction: "检查 .novel/export-history.json 是否损坏",
      suggestedActionKey: "components.novelFinal.runtimeLabels.healthCheck.history.suggestCheckFile",
      autoRecoverable: false,
      technicalDetail: toErrorMessage(e),
      errorCode: "HISTORY_UNREADABLE",
      recoveries: [],
    }
  }
}

/** 搜索索引健康：可重建投影（独立于历史真源，门禁15/16）。 */
async function indexHealthItem(projectPath: string): Promise<HealthItem> {
  const pp = normalizePath(projectPath)
  const ev = `${pp}/.niko-buddy/fts-index.json`
  try {
    const idx = await loadFtsIndex(pp)
    const nativeStats = idx ? null : await getWikiFtsStatsNative(pp).catch(() => null)
    const ftsReady = Boolean(idx || nativeStats?.ready)
    const status: HealthStatus = ftsReady ? "healthy" : "degraded"
    return {
      id: "search_index",
      status,
      objectName: "搜索索引 (FTS)",
      objectNameKey: "components.novelFinal.runtimeLabels.healthCheck.searchIndex.objectName",
      evidenceSource: idx ? ev : (nativeStats?.ready && nativeStats.dbPath ? nativeStats.dbPath : ev),
      checkedAt: nowIso(),
      userImpact:
        status === "healthy"
          ? "搜索索引可用"
          : "搜索索引缺失/损坏——将回退全量扫描，搜索变慢但可用",
      userImpactKey:
        status === "healthy"
          ? "components.novelFinal.runtimeLabels.healthCheck.searchIndex.impactHealthy"
          : "components.novelFinal.runtimeLabels.healthCheck.searchIndex.impactDegraded",
      suggestedAction:
        status === "healthy" ? "无需操作" : "重建搜索索引（可安全自动重建）",
      suggestedActionKey:
        status === "healthy"
          ? "components.novelFinal.runtimeLabels.healthCheck.noAction"
          : "components.novelFinal.runtimeLabels.healthCheck.searchIndex.suggestRebuildAuto",
      autoRecoverable: true, // 可重建投影=安全自动恢复
      technicalDetail: idx
        ? `docs=${Object.keys(idx.docs).length} builtAt=${idx.builtAt}`
        : nativeStats?.ready
          ? `nativeSqlite=wiki-fts.sqlite docs=${nativeStats.docCount} wikiDir=${nativeStats.wikiDir}`
          : "index missing/corrupt (loadFtsIndex→null)",
      errorCode: ftsReady ? undefined : "INDEX_STALE_OR_MISSING",
      recoveries: [
        {
          id: "rebuild-fts",
          label: "重建搜索索引",
          labelKey: "components.novelFinal.runtimeLabels.healthCheck.searchIndex.recoverRebuild",
          level: "auto",
          idempotent: true, // rebuild 幂等(同语料同输出)
          reversible: true, // 可重建投影,重建无风险
          run: async () => {
            const r = await rebuildWikiFtsIndex(pp)
            return {
              ok: r.errors.length === 0,
              detail: `重建完成 indexed=${r.indexed} errors=${r.errors.length}`,
            }
          },
        },
      ],
    }
  } catch (e) {
    return {
      id: "search_index",
      status: "unknown",
      objectName: "搜索索引 (FTS)",
      objectNameKey: "components.novelFinal.runtimeLabels.healthCheck.searchIndex.objectName",
      evidenceSource: ev,
      checkedAt: nowIso(),
      userImpact: "无法检测搜索索引状态",
      userImpactKey: "components.novelFinal.runtimeLabels.healthCheck.searchIndex.impactUnknown",
      suggestedAction: "重建搜索索引",
      suggestedActionKey: "components.novelFinal.runtimeLabels.healthCheck.searchIndex.suggestRebuild",
      autoRecoverable: true,
      technicalDetail: toErrorMessage(e),
      errorCode: "INDEX_CHECK_FAILED",
      recoveries: [
        {
          id: "rebuild-fts",
          label: "重建搜索索引",
          labelKey: "components.novelFinal.runtimeLabels.healthCheck.searchIndex.recoverRebuild",
          level: "auto",
          idempotent: true,
          reversible: true,
          run: async () => {
            const r = await rebuildWikiFtsIndex(pp)
            return { ok: r.errors.length === 0, detail: `indexed=${r.indexed}` }
          },
        },
      ],
    }
  }
}

/** 项目/文件系统健康：结构标记文件存在性。 */
async function projectFsHealthItem(projectPath: string): Promise<HealthItem> {
  const pp = normalizePath(projectPath)
  const ev = `${pp}/.niko-buddy/project.json + schema.md + QM/ + .novel/`
  try {
    const markers = [
      `${pp}/.niko-buddy/project.json`,
      `${pp}/schema.md`,
      `${pp}/QM`,
      `${pp}/.novel`,
    ]
    const missing: string[] = []
    for (const m of markers) {
      if (!(await fileExists(m))) missing.push(m)
    }
    const status: HealthStatus = missing.length === 0 ? "healthy" : "attention_required"
    return {
      id: "project_fs",
      status,
      objectName: "项目文件结构",
      objectNameKey: "components.novelFinal.runtimeLabels.healthCheck.projectFs.objectName",
      evidenceSource: ev,
      checkedAt: nowIso(),
      userImpact:
        status === "healthy"
          ? "项目结构完整"
          : `项目结构缺失 ${missing.length} 项标记`,
      userImpactKey:
        status === "healthy"
          ? "components.novelFinal.runtimeLabels.healthCheck.projectFs.impactHealthy"
          : "components.novelFinal.runtimeLabels.healthCheck.projectFs.impactIncomplete",
      userImpactParams: status === "healthy" ? undefined : { count: missing.length },
      suggestedAction:
        status === "healthy" ? "无需操作" : "检查项目目录是否被移动/删除",
      suggestedActionKey:
        status === "healthy"
          ? "components.novelFinal.runtimeLabels.healthCheck.noAction"
          : "components.novelFinal.runtimeLabels.healthCheck.projectFs.suggestCheckDir",
      autoRecoverable: false,
      technicalDetail:
        missing.length === 0 ? "all markers present" : `missing: ${missing.join(", ")}`,
      errorCode: missing.length === 0 ? undefined : "PROJECT_STRUCTURE_INCOMPLETE",
      recoveries: [],
    }
  } catch (e) {
    return {
      id: "project_fs",
      status: "unavailable",
      objectName: "项目文件结构",
      objectNameKey: "components.novelFinal.runtimeLabels.healthCheck.projectFs.objectName",
      evidenceSource: ev,
      checkedAt: nowIso(),
      userImpact: "项目目录不可访问",
      userImpactKey: "components.novelFinal.runtimeLabels.healthCheck.projectFs.impactUnavailable",
      suggestedAction: "确认项目路径存在且可读",
      suggestedActionKey: "components.novelFinal.runtimeLabels.healthCheck.projectFs.suggestCheckReadable",
      autoRecoverable: false,
      technicalDetail: toErrorMessage(e),
      errorCode: "PROJECT_UNREACHABLE",
      recoveries: [],
    }
  }
}

/** 版本/协议健康：应用版本 + status.json schema_version。
 * B2（守门四件套接线 · golden-baseline）：附加门控顺序/结构约束指纹项——
 * 实际门控顺序必须与 GATE_PRIORITY（Consistency > Anti-AI > Quality）一致，
 * 并不与 golden-baseline.spec 的 manifest 口径冲突。本函数为 health 面的
 * 轻量声明式锚点（只比对顺序指纹，不跑 drift 全量探针）。
 */
function buildVersionCopy(healthy: boolean, appVersion: string): Pick<
  HealthItem,
  "userImpact" | "userImpactKey" | "userImpactParams" | "suggestedAction" | "suggestedActionKey"
> {
  if (healthy) {
    return {
      userImpact: `应用版本 ${appVersion}，数据协议兼容`,
      userImpactKey: "components.novelFinal.runtimeLabels.healthCheck.version.impactHealthy",
      userImpactParams: { version: appVersion },
      suggestedAction: "无需操作",
      suggestedActionKey: "components.novelFinal.runtimeLabels.healthCheck.noAction",
    }
  }
  return {
    userImpact: "数据协议版本与应用不匹配，可能影响读写",
    userImpactKey: "components.novelFinal.runtimeLabels.healthCheck.version.impactMismatch",
    suggestedAction: "查看版本兼容说明",
    suggestedActionKey: "components.novelFinal.runtimeLabels.healthCheck.version.suggestCheckCompat",
  }
}

async function versionHealthItem(projectPath: string): Promise<HealthItem> {
  const pp = normalizePath(projectPath)
  const ev = "package.json __APP_VERSION__ + .novel/status.json schema_version"
  try {
    const appVersion = typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "unknown"
    let schemaOk = true
    let schemaDetail = "no status.json"
    try {
      const status = await loadNovelSessionStatus(pp)
      if (status) {
        const sv = (status as { schema_version?: unknown }).schema_version
        schemaOk = sv === "1" || sv === 1 || sv === undefined
        schemaDetail = `schema_version=${String(sv)}`
      }
    } catch {
      schemaOk = false
      schemaDetail = "status.json unreadable"
    }
    const status: HealthStatus = schemaOk ? "healthy" : "attention_required"
    // B2（守门四件套接线 · golden-baseline/structuralFingerprint）：
    // 门控顺序必须是 Consistency(P0) > Anti-AI(P1) > Quality(P2)。
    // structuralFingerprint() 为纯函数指纹（JSON），此处只读验证存在性与一致性，
    // 不引入 IO；若指纹口径漂移（函数签名改变），typecheck 会先失败。
    const fingerprint = structuralFingerprint()
    const gatesOrderOk =
      fingerprint.includes("Consistency(P0)") &&
      fingerprint.indexOf("Consistency(P0)") < fingerprint.indexOf("Anti-AI(P1)") &&
      fingerprint.indexOf("Anti-AI(P1)") < fingerprint.indexOf("Quality(P2)")
    const finalStatus: HealthStatus = !schemaOk
      ? "attention_required"
      : !gatesOrderOk
        ? "degraded"
        : "healthy"
    return {
      id: "version",
      status: finalStatus,
      objectName: "应用版本与数据协议",
      objectNameKey: "components.novelFinal.runtimeLabels.healthCheck.version.objectName",
      evidenceSource: ev,
      checkedAt: nowIso(),
      ...buildVersionCopy(status === "healthy", appVersion),
      autoRecoverable: false,
      technicalDetail: `appVersion=${appVersion}; ${schemaDetail}; goldenFingerprint=${fingerprint.length > 0 ? "present" : "missing"}` + (gatesOrderOk ? "" : "; GATE_PRIORITY order drift"),
      errorCode: schemaOk ? (gatesOrderOk ? undefined : "GATE_PRIORITY_DRIFT") : "SCHEMA_VERSION_MISMATCH",
      recoveries: [],
    }
  } catch (e) {
    return {
      id: "version",
      status: "unknown",
      objectName: "应用版本与数据协议",
      objectNameKey: "components.novelFinal.runtimeLabels.healthCheck.version.objectName",
      evidenceSource: ev,
      checkedAt: nowIso(),
      userImpact: "无法检测版本/协议状态",
      userImpactKey: "components.novelFinal.runtimeLabels.healthCheck.version.impactUnknown",
      suggestedAction: "重新检测",
      suggestedActionKey: "components.novelFinal.runtimeLabels.healthCheck.version.suggestRecheck",
      autoRecoverable: false,
      technicalDetail: toErrorMessage(e),
      errorCode: "VERSION_CHECK_FAILED",
      recoveries: [],
    }
  }
}

/** Buddy/运行时健康：invoke 存活 + status_watcher（桌面单进程）。 */
async function runtimeHealthItem(projectPath: string): Promise<HealthItem> {
  const ev = "Tauri invoke + status_watcher + app_lock"
  try {
    // 轻量探活：读一个已知会返回的命令（lockState 或 fileExists）。
    // 桌面应用 Buddy=主进程;invoke 通即进程存活。
    const probeOk = isTauri()
      ? await fileExists(normalizePath(projectPath)).then(() => true).catch(() => false)
      : true // web 模式无 Buddy 进程概念
    const status: HealthStatus = probeOk ? "healthy" : "unavailable"
    return {
      id: "runtime",
      status,
      objectName: "运行时 / Buddy 进程",
      objectNameKey: "components.novelFinal.runtimeLabels.healthCheck.runtime.objectName",
      evidenceSource: ev,
      checkedAt: nowIso(),
      userImpact:
        status === "healthy" ? "应用进程与 IPC 正常" : "应用进程/IPC 不可达",
      userImpactKey:
        status === "healthy"
          ? "components.novelFinal.runtimeLabels.healthCheck.runtime.impactHealthy"
          : "components.novelFinal.runtimeLabels.healthCheck.runtime.impactUnavailable",
      suggestedAction:
        status === "healthy" ? "无需操作" : "重启应用",
      suggestedActionKey:
        status === "healthy"
          ? "components.novelFinal.runtimeLabels.healthCheck.noAction"
          : "components.novelFinal.runtimeLabels.healthCheck.runtime.suggestRestart",
      autoRecoverable: false,
      technicalDetail: `isTauri=${isTauri()}; probeOk=${probeOk}`,
      errorCode: probeOk ? undefined : "RUNTIME_UNREACHABLE",
      recoveries:
        probeOk
          ? []
          : [
              {
                id: "restart-buddy",
                label: "重启应用",
                labelKey: "components.novelFinal.runtimeLabels.healthCheck.runtime.recoverRestart",
                level: "confirm",
                idempotent: true,
                reversible: false,
                run: null, // 进程重启属用户/OS 操作
              },
            ],
    }
  } catch (e) {
    return {
      id: "runtime",
      status: "unavailable",
      objectName: "运行时 / Buddy 进程",
      objectNameKey: "components.novelFinal.runtimeLabels.healthCheck.runtime.objectName",
      evidenceSource: ev,
      checkedAt: nowIso(),
      userImpact: "应用进程/IPC 不可达",
      userImpactKey: "components.novelFinal.runtimeLabels.healthCheck.runtime.impactUnavailable",
      suggestedAction: "重启应用",
      suggestedActionKey: "components.novelFinal.runtimeLabels.healthCheck.runtime.suggestRestart",
      autoRecoverable: false,
      technicalDetail: toErrorMessage(e),
      errorCode: "RUNTIME_PROBE_FAILED",
      recoveries: [
        {
          id: "restart-buddy",
          label: "重启应用",
          labelKey: "components.novelFinal.runtimeLabels.healthCheck.runtime.recoverRestart",
          level: "confirm",
          idempotent: true,
          reversible: false,
          run: null,
        },
      ],
    }
  }
}

/** 设定库健康：探测原生 Canon LanceDB / SQLite 持久化修订号。 */
async function canonStoreHealthItem(projectPath: string): Promise<HealthItem> {
  const pp = normalizePath(projectPath)
  const HC = "components.novelFinal.runtimeLabels.healthCheck"
  const ev = "canon_get_revision (LanceDB / SQLite Canon)"
  if (!isTauri()) {
    return {
      id: "canon_store",
      status: "healthy",
      objectName: "设定库 (Canon LanceDB)",
      objectNameKey: `${HC}.canonStore.objectName`,
      evidenceSource: ev,
      checkedAt: nowIso(),
      userImpact: "Web 预览模式跳过原生设定库探测",
      userImpactKey: `${HC}.canonStore.impactWebMode`,
      suggestedAction: "无需操作",
      suggestedActionKey: `${HC}.noAction`,
      autoRecoverable: false,
      technicalDetail: "isTauri=false; native probe skipped",
      recoveries: [],
    }
  }
  try {
    const res = await invokeTyped("canon_get_revision", { projectId: pp })
    const maxRev =
      typeof res?.max_revision === "number" && Number.isFinite(res.max_revision)
        ? res.max_revision
        : 0
    return {
      id: "canon_store",
      status: "healthy",
      objectName: "设定库 (Canon LanceDB)",
      objectNameKey: `${HC}.canonStore.objectName`,
      evidenceSource: ev,
      checkedAt: nowIso(),
      userImpact: "设定库读写正常",
      userImpactKey: `${HC}.canonStore.impactHealthy`,
      suggestedAction: "无需操作",
      suggestedActionKey: `${HC}.noAction`,
      autoRecoverable: false,
      technicalDetail: `maxRevision=${maxRev}`,
      recoveries: [],
    }
  } catch (e) {
    const msg = toErrorMessage(e)
    console.warn("[health-check] Canon store probe failed:", msg)
    return {
      id: "canon_store",
      status: "degraded",
      objectName: "设定库 (Canon LanceDB)",
      objectNameKey: `${HC}.canonStore.objectName`,
      evidenceSource: ev,
      checkedAt: nowIso(),
      userImpact: "设定库暂不可用，事实检索可能降级",
      userImpactKey: `${HC}.canonStore.impactDegraded`,
      suggestedAction: "尝试重新检测或从备份恢复设定库",
      suggestedActionKey: `${HC}.canonStore.suggestRecheckOrRestore`,
      autoRecoverable: false,
      technicalDetail: msg,
      errorCode: "CANON_STORE_UNAVAILABLE",
      recoveries: [
        {
          id: "recheck-canon-store",
          label: "重新检测设定库",
          labelKey: `${HC}.canonStore.recoverRecheck`,
          level: "auto",
          idempotent: true,
          reversible: true,
          run: async () => {
            try {
              const probe = await invokeTyped("canon_get_revision", { projectId: pp })
              const rev =
                typeof probe?.max_revision === "number" && Number.isFinite(probe.max_revision)
                  ? probe.max_revision
                  : 0
              return { ok: true, detail: `maxRevision=${rev}` }
            } catch (retryErr) {
              const retryMsg = toErrorMessage(retryErr)
              console.warn("[health-check] Canon store recheck failed:", retryMsg)
              return { ok: false, detail: retryMsg }
            }
          },
        },
      ],
    }
  }
}

// ── 聚合入口 ────────────────────────────────────────────────────────────────

/**
 * 收集统一健康报告。纯读——只组装各子系统已有状态，不建重复状态模型。
 * @param llmCfg 调用方注入的 LLM 配置（避免健康层直接依赖 store 水合时序）。
 */
export async function collectHealthReport(input: {
  projectPath: string
  llmCfg?: Parameters<typeof assessLlmHealth>[0]
}): Promise<HealthReport> {
  const pp = normalizePath(input.projectPath)
  const items = await Promise.all([
    Promise.resolve(llmHealthItem(input.llmCfg)),
    runHealthItem(pp),
    historyHealthItem(pp),
    indexHealthItem(pp),
    projectFsHealthItem(pp),
    versionHealthItem(pp),
    runtimeHealthItem(pp),
    canonStoreHealthItem(pp),
  ])
  return {
    checkedAt: nowIso(),
    projectPath: pp,
    overall: worst(items.map((i) => i.status)),
    items,
  }
}
