// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * Phase 4D 人类主编终审批注与平台合规原创度护栏 MCP 桥接处理器（Issue #119）。
 *
 * 边界纪律：
 * - 严格经 `@/lib/novel/review`、`@/lib/novel/de-ai`、`@/lib/novel/chapter`、`@/lib/novel/pipeline` 领域 barrel 导入；
 * - 零 LLM、确定性输出、`expectedSha256` 锚定。
 */

import { readFile } from "@/commands/fs"
import {
  findChapterFileByNumber,
  listChapterDrafts,
  readChapterDraftById,
  readDraftChapterNumber,
} from "@/lib/novel/chapter"
import {
  checkComplianceAndOriginality,
  type CompliancePlatform,
} from "@/lib/novel/de-ai"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import {
  analyzeTtsReadability,
  compileEditorialPatchPlan,
  listEditorialAnnotations,
  type EditorialAnnotationFilter,
} from "@/lib/novel/review"
import { DRAFT_ID_PATTERN } from "./state-bridge-types"

const VALID_STATUSES = new Set(["open", "compiled", "resolved"])
const VALID_SEVERITIES = new Set(["p0", "p1", "p2"])
const VALID_PLATFORMS = new Set<CompliancePlatform>(["tomato", "qidian", "general"])

function assertProjectPath(projectPath: string, toolName: string): string {
  const trimmed = projectPath.trim()
  if (!trimmed) {
    throw new Error(`${toolName}: projectPath 不能为空`)
  }
  return trimmed
}

function optionalPositiveInt(payload: Record<string, unknown>, key: string, toolName: string): number | undefined {
  const val = payload[key]
  if (val === undefined || val === null) return undefined
  if (typeof val !== "number" || !Number.isInteger(val) || val < 1) {
    throw new Error(`${toolName}: ${key} 必须是 >= 1 的整数`)
  }
  return val
}

function optionalString(payload: Record<string, unknown>, key: string, toolName: string): string | undefined {
  const val = payload[key]
  if (val === undefined || val === null) return undefined
  if (typeof val !== "string") {
    throw new Error(`${toolName}: ${key} 必须是字符串`)
  }
  const trimmed = val.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function optionalStringArray(payload: Record<string, unknown>, key: string, toolName: string): string[] | undefined {
  const val = payload[key]
  if (val === undefined || val === null) return undefined
  if (!Array.isArray(val)) {
    throw new Error(`${toolName}: ${key} 必须是字符串数组`)
  }
  const items: string[] = []
  for (let i = 0; i < val.length; i += 1) {
    const raw = val[i]
    if (typeof raw !== "string" || !raw.trim()) {
      throw new Error(`${toolName}: ${key}[${i}] 必须是非空字符串`)
    }
    items.push(raw.trim())
  }
  return items
}

async function resolveTargetChapterProse(
  projectPath: string,
  payload: Record<string, unknown>,
  toolName: string,
): Promise<{ content: string; chapterNumber?: number; draftId?: string }> {
  const explicitChapter = optionalPositiveInt(payload, "chapterNumber", toolName)
  const rawInline = typeof payload.draftContent === "string"
    ? payload.draftContent
    : typeof payload.text === "string"
      ? payload.text
      : typeof payload.content === "string"
        ? payload.content
        : undefined
  if (rawInline !== undefined && rawInline.trim().length > 0) {
    return { content: rawInline, ...(explicitChapter !== undefined ? { chapterNumber: explicitChapter } : {}) }
  }

  const draftId = optionalString(payload, "draftId", toolName)
  if (draftId !== undefined) {
    if (!DRAFT_ID_PATTERN.test(draftId)) {
      throw new Error(`${toolName}: 非法 draftId：${draftId}`)
    }
    const draft = await readChapterDraftById(projectPath, draftId)
    if (!draft) {
      throw new Error(`${toolName}: 找不到草稿 ${draftId}`)
    }
    const inferredChapter = explicitChapter ?? readDraftChapterNumber(draft.chapterName)
    return {
      content: draft.content,
      draftId: draft.id,
      ...(inferredChapter !== undefined ? { chapterNumber: inferredChapter } : {}),
    }
  }

  if (explicitChapter === undefined) {
    throw new Error(`${toolName}: 必须提供 draftContent/text、draftId 或 chapterNumber 之一`)
  }

  const drafts = await listChapterDrafts(projectPath)
  const activeForChapter = drafts
    .filter((d) => d.status === "draft" && readDraftChapterNumber(d.chapterName) === explicitChapter)
    .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
  if (activeForChapter.length > 0) {
    const latest = activeForChapter[0]!
    return { content: latest.content, chapterNumber: explicitChapter, draftId: latest.id }
  }

  const formalPath = await findChapterFileByNumber(projectPath, explicitChapter)
  if (!formalPath) {
    throw new Error(`${toolName}: 找不到第 ${explicitChapter} 章的草稿或正式章节`)
  }
  const formalContent = await readFile(formalPath)
  return { content: formalContent, chapterNumber: explicitChapter }
}

export async function handleEditorialListAnnotations(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const toolName = "editorial.list_annotations"
  const root = assertProjectPath(projectPath, toolName)
  const chapterNumber = optionalPositiveInt(payload, "chapterNumber", toolName)
  const status = optionalString(payload, "status", toolName)
  const severity = optionalString(payload, "severity", toolName)

  if (status !== undefined && !VALID_STATUSES.has(status)) {
    throw new Error(`${toolName}: 无效 status：${status}`)
  }
  if (severity !== undefined && !VALID_SEVERITIES.has(severity)) {
    throw new Error(`${toolName}: 无效 severity：${severity}`)
  }

  const filter: EditorialAnnotationFilter = {
    ...(chapterNumber !== undefined ? { chapterNumber } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(severity !== undefined ? { severity } : {}),
  }
  const annotations = await listEditorialAnnotations(root, filter)
  return {
    ok: true,
    projectPath: root,
    total: annotations.length,
    filter,
    annotations,
    zeroLlm: true,
  }
}

export async function handleEditorialCompilePatchPlan(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const toolName = "editorial.compile_patch_plan"
  const root = assertProjectPath(projectPath, toolName)
  const target = await resolveTargetChapterProse(root, payload, toolName)
  if (target.chapterNumber === undefined) {
    throw new Error(`${toolName}: 无法推断 chapterNumber，请显式传入 chapterNumber`)
  }

  const annotationIds = optionalStringArray(payload, "annotationIds", toolName)
  const includeUnreplacedAsGuidance =
    typeof payload.includeUnreplacedAsGuidance === "boolean"
      ? payload.includeUnreplacedAsGuidance
      : undefined
  const includeTtsCheck = payload.includeTtsCheck === true

  const draftSha256 = (await computeCheckpointDigest(target.content)).toLowerCase()
  const plan = await compileEditorialPatchPlan(root, {
    chapterNumber: target.chapterNumber,
    draftContent: target.content,
    draftSha256,
    ...(annotationIds !== undefined ? { annotationIds } : {}),
    ...(includeUnreplacedAsGuidance !== undefined ? { includeUnreplacedAsGuidance } : {}),
  })

  return {
    ok: true,
    projectPath: root,
    ...(target.draftId !== undefined ? { draftId: target.draftId } : {}),
    ...plan,
    ...(includeTtsCheck ? { ttsReadability: analyzeTtsReadability(target.content) } : {}),
    zeroLlm: true,
  }
}

export async function handleGateCheckComplianceAndOriginality(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const toolName = "gate.check_compliance_and_originality"
  const root = assertProjectPath(projectPath, toolName)
  const target = await resolveTargetChapterProse(root, payload, toolName)

  const genre = optionalString(payload, "genre", toolName)
  const rawPlatform = optionalString(payload, "platform", toolName)
  if (rawPlatform !== undefined && !VALID_PLATFORMS.has(rawPlatform as CompliancePlatform)) {
    throw new Error(`${toolName}: 无效 platform：${rawPlatform}`)
  }
  const platform = rawPlatform as CompliancePlatform | undefined
  const customRedlines = optionalStringArray(payload, "customRedlines", toolName)
  const strictMode = typeof payload.strictMode === "boolean" ? payload.strictMode : undefined

  const report = checkComplianceAndOriginality(target.content, {
    ...(genre !== undefined ? { genre } : {}),
    ...(platform !== undefined ? { platform } : {}),
    ...(customRedlines !== undefined ? { customRedlines } : {}),
    ...(strictMode !== undefined ? { strictMode } : {}),
  })

  return {
    ok: true,
    projectPath: root,
    ...(target.chapterNumber !== undefined ? { chapterNumber: target.chapterNumber } : {}),
    ...(target.draftId !== undefined ? { draftId: target.draftId } : {}),
    ...report,
    zeroLlm: true,
  }
}
