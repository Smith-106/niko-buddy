/**
 * 审计三口诀只读预检与 `.novel/audit-findings.jsonl` 链式哈希写入。
 * 从 `review-adapter.ts` 拆出，保持对外符号由 `./review-adapter` 显式 re-export。
 */
import { z } from "zod"
import { fileExists, readFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import { loadCognitionState } from "../character/character-cognition"
import { toConsistencyReviewResult, type ContinuityFinding } from "./deterministic-continuity-engine"
import { computeJsonlEntryHash, readLatestArchiveEntryHash, writeJsonlWithRotation, type JsonlRotationOptions } from "../jsonl-rotation"
import { withProjectLock } from "../novel-locks"
import { loadParticleLedger } from "../memory/particle-ledger"
import { auditChapter, extractAuditInputsFromText, type AuditChapterOptions } from "../memory/process-library"
import { loadResourceLedger } from "../memory/resource-ledger"
import type { NovelReviewResult } from "./review-adapter"

// ============================================================================
// E-04 (run-execute-1, 双库架构蓝图 EPIC-04): 审计三口诀只读闭环
// ============================================================================

/**
 * E-04 (C-7): checkConsistency — 史诗命名锚点的薄纯函数兑现。
 * BLOCK iff 存在 severity=critical && subtype=consistency_mechanical 的 finding。
 * 纯函数: 可测、无 IO、幂等重算 (可逆性: 无持久 BLOCK 状态)。
 * 阻断机制复用既有链路: critical → toConsistencyReviewResult (severity:'error')
 * → collectBlockingIssues (deep-chapter-generation) 阻断 approve。
 */
export function checkConsistency(
  findings: readonly ContinuityFinding[],
): { decision: "PASS" | "BLOCK"; critical: ContinuityFinding[] } {
  const critical = findings.filter(
    (f) => f.severity === "critical" && f.subtype === "consistency_mechanical",
  )
  return { decision: critical.length > 0 ? "BLOCK" : "PASS", critical }
}

/**
 * E-04 (C-6): findings 只读 JSONL 薄包装 sink — 审计组件 (L1 检测器 + L2
 * auditChapter) 零写句柄的唯一例外层 (编排层)。落 `.novel/audit-findings.jsonl`。
 * 行 schema: {type, severity, chapter, evidence} MUST + ref/message/subtype 受控补充
 * (ref 是 ADR-34 override/dismiss 匹配键)。severity 落盘前 zod 断言 ∈ 三级。
 * 幂等: 同 (type,severity,chapter,ref,evidence) 行已存在则跳过 (重跑审计不重复追加)。
 * 失败降级: sink 是观测层报告工件, 写失败仅 log warn 不阻断审计门 (守 Decision 7.3
 * 观测层失败不回滚正文; 门判定基于内存 findings, 与落盘解耦)。
 */
const AUDIT_FINDINGS_LINE_SCHEMA = z.object({
  type: z.string().min(1),
  severity: z.enum(["critical", "warning", "info"]),
  chapter: z.number().int().positive(),
  evidence: z.string().optional(),
  ref: z.string().optional(),
  message: z.string().optional(),
  subtype: z.string().optional(),
  // ISO 3.6.3 non-repudiation + 3.6.4 accountability：链式哈希+时间戳+操作者
  timestamp: z.string().optional(),
  actor: z.string().optional(),
  prevHash: z.string().optional(),
  entryHash: z.string().optional(),
})

export async function appendAuditFindings(
  projectPath: string,
  findings: readonly ContinuityFinding[],
  rotationOptions?: JsonlRotationOptions,
): Promise<void> {
  if (findings.length === 0) return
  try {
    const pp = normalizePath(projectPath).replace(/\/+$/, "")
    await withProjectLock(`audit-findings:${pp}`, async () => {
      const dir = `${pp}/.novel`
      const filePath = `${dir}/audit-findings.jsonl`
      // 读现有链尾 prevHash（链式审计：每条 entryHash = SHA256(prevHash|content)）
      // 幂等去重窗口覆盖当前活跃尾部切片（已归档的历史切片不重复加载以维持有界读取）
      let prevHash = "GENESIS"
      let existing = new Set<string>()
      const existingBusinessKeys = new Set<string>()
      let exists = false
      try {
        exists = await fileExists(filePath)
      } catch (existsErr) {
        if (!isFileNotFoundError(existsErr)) {
          throw existsErr
        }
      }
      if (exists) {
        let content = ""
        try {
          content = await readFile(filePath)
        } catch (readErr) {
          if (!isFileNotFoundError(readErr)) {
            throw readErr
          }
        }
        const lines = content.split("\n").filter((l) => l.trim().length > 0)
        existing = new Set(lines)
        for (const l of lines) {
          try {
            const p = JSON.parse(l) as Record<string, unknown>
            // 幂等判定用业务字段（type/severity/chapter/evidence/ref/message/subtype）
            // —— timestamp/actor/prevHash/entryHash 不参与（审计链字段非业务重复判定）。
            existingBusinessKeys.add(JSON.stringify({ t: p.type, s: p.severity, c: p.chapter, e: p.evidence, r: p.ref, m: p.message, st: p.subtype }))
          } catch (parseErr) {
            logger.warn("continuity-engine", `skip malformed audit-findings line for dedup: ${toErrorMessage(parseErr)}`)
          }
        }
        const last = lines[lines.length - 1]
        if (last) {
          let parsed: unknown
          try {
            parsed = JSON.parse(last)
          } catch (parseErr) {
            throw new Error(
              `audit-findings.jsonl 末行损坏，无法校验 prevHash，中止追加以避免破坏审计链：${toErrorMessage(parseErr)}`,
            )
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("audit-findings.jsonl 末行非 JSON 对象，无法校验 prevHash，中止追加")
          }
          const entryHash = (parsed as { entryHash?: unknown }).entryHash
          if (typeof entryHash === "string" && entryHash.trim().length > 0) {
            prevHash = entryHash
          } else {
            throw new Error("audit-findings.jsonl 末行缺少有效 entryHash，无法校验 prevHash，中止追加")
          }
        }
      }
      if (prevHash === "GENESIS") {
        prevHash = await readLatestArchiveEntryHash(`${dir}/archive`, "audit-findings")
      }
      const actor = "review-adapter" // 操作者标识（accountability）
      const lines: string[] = []
      for (const f of findings) {
        const base = {
          type: f.type,
          severity: f.severity,
          chapter: f.chapter,
          evidence: f.evidence,
          ref: f.ref,
          message: f.message,
          subtype: f.subtype,
          timestamp: new Date().toISOString(),
          actor,
          prevHash,
        }
        const businessKey = JSON.stringify({ t: f.type, s: f.severity, c: f.chapter, e: f.evidence, r: f.ref, m: f.message, st: f.subtype })
        if (existingBusinessKeys.has(businessKey)) continue // 幂等：业务字段重复跳过
        const entryHash = await computeJsonlEntryHash(JSON.stringify(base), prevHash)
        const line = JSON.stringify(AUDIT_FINDINGS_LINE_SCHEMA.parse({ ...base, entryHash }))
        lines.push(line)
        existingBusinessKeys.add(businessKey)
        prevHash = entryHash // 链式推进
      }
      const fresh = lines
      if (fresh.length === 0) return
      await writeJsonlWithRotation({ filePath, archiveDir: `${dir}/archive`, stem: "audit-findings", lines: [...existing, ...fresh], ...rotationOptions })
    })
  } catch (err) {
    logger.warn("continuity-engine", `audit findings sink degraded: ${toErrorMessage(err)}`)
  }
}

/**
 * E-04 (C-8): 审计三口诀预检 — 审查侧主接线。
 * 1) 有正文 → extractAuditInputsFromText 确定性提取在场实体 (角色/物品/粒子);
 * 2) auditChapter 三口诀装配 (证据分级: 符号命中 → critical, 未命中/无输入 → info);
 * 3) appendAuditFindings 落只读 JSONL (幂等);
 * 4) checkConsistency → BLOCK → toConsistencyReviewResult (critical → severity:'error')
 *    → 经既有短路 (reviewChapter) + collectBlockingIssues 阻断 approve。
 * 审计异常 → 显式「审计未完成」warning (可见不阻断, 守 IC-02 不静默降级;
 * 定稿确认点层面不放行定稿 — C-10)。
 */
export interface AuditTriadPreflightOptions {
  /** 本章正文 (证据分级 + 在场实体提取). */
  chapterText?: string
  /** 已加载 store 注入 (守 S-20260718-ito3 不重复 reload). */
  sources?: AuditChapterOptions["sources"]
  /** 只读模式：跳过 `.novel/audit-findings.jsonl` 磁盘追加写（MCP 只读门控用）。 */
  readOnly?: boolean
  /** 是否返回全部转换后的发现（含 warning/info）；默认 false 仅在 BLOCK 时返回 critical。 */
  includeNonBlocking?: boolean
}

export async function runAuditTriadPreflight(
  projectPath: string,
  chapterNumber: number,
  options?: AuditTriadPreflightOptions,
): Promise<NovelReviewResult[]> {
  if (chapterNumber === undefined || chapterNumber < 1) return []
  try {
    const auditOptions: AuditChapterOptions = {
      chapterText: options?.chapterText,
      sources: options?.sources,
    }
    let presentCharacters: string[] = []
    let presentItems: string[] = []
    let presentParticles: Record<string, string[]> | undefined
    if (options?.chapterText) {
      const [cognition, resources, particles] = options?.sources
        ? [
            options.sources.cognition ?? (await loadCognitionState(projectPath)),
            options.sources.resources ?? (await loadResourceLedger(projectPath)),
            options.sources.particles ?? (await loadParticleLedger(projectPath)),
          ]
        : await Promise.all([
            loadCognitionState(projectPath),
            loadResourceLedger(projectPath),
            loadParticleLedger(projectPath),
          ])
      const extracted = extractAuditInputsFromText(options.chapterText, { cognition, resources, particles })
      presentCharacters = extracted.presentCharacters
      presentItems = extracted.presentItems
      presentParticles = extracted.presentParticles
    }
    const report = await auditChapter(
      projectPath,
      chapterNumber,
      presentCharacters,
      presentItems,
      presentParticles,
      auditOptions,
    )
    if (!options?.readOnly) {
      await appendAuditFindings(projectPath, report.findings)
    }
    if (options?.includeNonBlocking) {
      return toConsistencyReviewResult(report.findings)
    }
    const gate = checkConsistency(report.findings)
    if (gate.decision === "BLOCK") {
      return toConsistencyReviewResult(gate.critical)
    }
    return []
  } catch (err) {
    logger.warn(
      "continuity-engine",
      `audit triad degraded: ${toErrorMessage(err)}`,
    )
    return [{
      severity: "warning",
      type: "consistency_mechanical",
      message: "过程库审计执行异常, 审计未完成 (不阻断审查, 定稿前需人工确认)",
      evidence: "audit_error",
      relatedMemory: "",
      suggestion: "检查真相文件完整性后重新审查",
    }]
  }
}
