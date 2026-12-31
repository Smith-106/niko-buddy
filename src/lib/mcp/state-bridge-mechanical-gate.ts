// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * state-bridge-mechanical-gate.ts — `gate-check-mechanical` 参数解析与执行处理器
 * （从 `state-bridge-handlers.ts` 拆分，零行为变更）。
 */

import { readDraftChapterNumber } from "@/lib/novel/chapter"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import type { MechanicalGateDetailLevel, MechanicalGateInput } from "./mechanical-gate"
import type { DraftLister } from "./state-bridge-meta-handlers"
import {
  requireProjectPath,
  resolveMechanicalGateWorkflowHint,
  selectChapter,
} from "./state-bridge-ops"
import {
  DRAFT_ID_PATTERN,
  MAX_MECHANICAL_GATE_TEXT_CHARS,
  type StateBridgeDeps,
  type StateRequestPayload,
  type StateResponse,
} from "./state-bridge-types"

/** 优先走 O(1) `deps.readDraft`，测试仅注入 `listDrafts` 时无损回退全量列表查找。 */
export async function readDraftById(
  projectPath: string,
  draftId: string,
  deps: StateBridgeDeps,
  fallbackListDrafts: DraftLister,
): Promise<ChapterDraft | null> {
  if (deps.readDraft) {
    return deps.readDraft(projectPath, draftId)
  }
  const drafts = await (deps.listDrafts ?? fallbackListDrafts)(projectPath)
  return drafts.find((d) => d.id === draftId) ?? null
}

async function resolveMechanicalGateTarget(input: {
  projectPath: string
  params: Record<string, unknown>
  explicitChapterNumber: number | undefined
  hasDraftId: boolean
  hasChapter: boolean
  deps: StateBridgeDeps
  fallbackListDrafts: DraftLister
}): Promise<
  | { ok: true; text: string; chapterNumber: number | undefined; target: Record<string, unknown> }
  | { ok: false; error: string }
> {
  const { projectPath, params, explicitChapterNumber, hasDraftId, hasChapter, deps, fallbackListDrafts } = input
  if (hasDraftId) {
    if (typeof params.draftId !== "string" || !DRAFT_ID_PATTERN.test(params.draftId.trim())) {
      return { ok: false, error: `gate-check-mechanical 的 draftId 非法：${String(params.draftId)}` }
    }
    const draftId = params.draftId.trim()
    const matched = await readDraftById(projectPath, draftId, deps, fallbackListDrafts)
    if (!matched) return { ok: false, error: `找不到草稿：${draftId}` }
    const text = matched.content
    if (text.length > MAX_MECHANICAL_GATE_TEXT_CHARS) {
      return { ok: false, error: `待检文本长度超过上限（${text.length} > ${MAX_MECHANICAL_GATE_TEXT_CHARS}）` }
    }
    return {
      ok: true,
      text,
      chapterNumber: explicitChapterNumber ?? readDraftChapterNumber(matched.chapterName),
      target: { kind: "draft", draftId: matched.id, chapterName: matched.chapterName },
    }
  }

  if (hasChapter) {
    let selector: string
    if (typeof params.chapter === "string") {
      selector = params.chapter
    } else if (typeof params.chapter === "number" && Number.isInteger(params.chapter) && params.chapter >= 1) {
      selector = String(params.chapter)
    } else {
      return { ok: false, error: "gate-check-mechanical 的 chapter 必须是章节序号或文件名" }
    }
    const chapters = await deps.listChapters(projectPath)
    if (chapters.length === 0) {
      return { ok: false, error: `项目下没有章节文件：${projectPath}/wiki/chapters` }
    }
    const selected = selectChapter(chapters, selector)
    const text = await deps.readFileText(selected.path)
    if (text.length > MAX_MECHANICAL_GATE_TEXT_CHARS) {
      return { ok: false, error: `待检文本长度超过上限（${text.length} > ${MAX_MECHANICAL_GATE_TEXT_CHARS}）` }
    }
    return {
      ok: true,
      text,
      chapterNumber: explicitChapterNumber ?? selected.number,
      target: { kind: "chapter", index: selected.index, number: selected.number, name: selected.name, path: selected.path },
    }
  }

  if (typeof params.text !== "string" || params.text.trim().length === 0) {
    return { ok: false, error: "gate-check-mechanical 的 text 必须是非空字符串" }
  }
  if (params.text.length > MAX_MECHANICAL_GATE_TEXT_CHARS) {
    return { ok: false, error: `待检文本长度超过上限（${params.text.length} > ${MAX_MECHANICAL_GATE_TEXT_CHARS}）` }
  }
  return { ok: true, text: params.text, chapterNumber: explicitChapterNumber, target: { kind: "text", chars: params.text.length } }
}

const VALID_MECH_PLATFORMS = new Set(["tomato", "qidian", "general"])

function parseOptionalStringList(
  raw: unknown,
  field: string,
  maxItems: number,
  maxChars: number,
): { ok: true; value?: string[] } | { ok: false; error: string } {
  if (raw == null) return { ok: true }
  if (!Array.isArray(raw) || raw.length > maxItems) {
    return { ok: false, error: `gate-check-mechanical 的 ${field} 必须是长度 <= ${maxItems} 的字符串数组` }
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim() || item.trim().length > maxChars) {
      return { ok: false, error: `gate-check-mechanical 的 ${field} 元素须为 1..=${maxChars} 字符的非空字符串` }
    }
    const clean = item.trim()
    if (!seen.has(clean)) { seen.add(clean); out.push(clean) }
  }
  return { ok: true, value: out }
}

function parseMechanicalGateScalarOpts(
  params: Record<string, unknown>,
  extra: Partial<MechanicalGateInput>,
): string | null {
  if (params.platform != null) {
    if (typeof params.platform !== "string" || !VALID_MECH_PLATFORMS.has(params.platform)) {
      return "gate-check-mechanical 的 platform 只接受 tomato | qidian | general"
    }
    extra.platform = params.platform as MechanicalGateInput["platform"]
  }
  if (params.includeSeamCheck != null) {
    if (typeof params.includeSeamCheck !== "boolean") return "gate-check-mechanical 的 includeSeamCheck 必须是布尔值"
    extra.includeSeamCheck = params.includeSeamCheck
  }
  if (params.targetChars != null) {
    const n = params.targetChars
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 100_000) {
      return "gate-check-mechanical 的 targetChars 必须是 1..=100000 的整数"
    }
    extra.targetChars = n
  }
  if (params.maxIssues != null) {
    const n = params.maxIssues
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 200) {
      return "gate-check-mechanical 的 maxIssues 必须是 1..=200 的整数"
    }
    extra.maxIssues = n
  }
  return null
}

function parseMechanicalGateExtraOptions(
  params: Record<string, unknown>,
): { ok: true; extra: Partial<MechanicalGateInput> } | { ok: false; error: string } {
  const extra: Partial<MechanicalGateInput> = {}
  const scalarErr = parseMechanicalGateScalarOpts(params, extra)
  if (scalarErr) return { ok: false, error: scalarErr }
  if (params.previousChapterContent != null) {
    const prev = params.previousChapterContent
    if (typeof prev !== "string" || !prev.trim() || prev.length > MAX_MECHANICAL_GATE_TEXT_CHARS) {
      return { ok: false, error: `gate-check-mechanical 的 previousChapterContent 须为 1..=${MAX_MECHANICAL_GATE_TEXT_CHARS} 字符的非空字符串` }
    }
    extra.previousChapterContent = prev
  }
  const redlines = parseOptionalStringList(params.customRedlines, "customRedlines", 200, 128)
  if (!redlines.ok) return redlines
  if (redlines.value !== undefined) extra.customRedlines = redlines.value
  const names = parseOptionalStringList(params.characterNames, "characterNames", 100, 80)
  if (!names.ok) return names
  if (names.value !== undefined) extra.characterNames = names.value
  return { ok: true, extra }
}

function parseMechanicalGateCoreParams(
  params: Record<string, unknown>,
): { ok: true; detailLevel: MechanicalGateDetailLevel; explicitChapterNumber?: number; genre?: string } | { ok: false; error: string } {
  let detailLevel: MechanicalGateDetailLevel = "full"
  if (params.detailLevel != null) {
    if (params.detailLevel !== "compact" && params.detailLevel !== "full") return { ok: false, error: "gate-check-mechanical 的 detailLevel 只接受 compact | full" }
    detailLevel = params.detailLevel
  }
  let explicitChapterNumber: number | undefined
  if (params.chapterNumber != null) {
    if (typeof params.chapterNumber !== "number" || !Number.isInteger(params.chapterNumber) || params.chapterNumber < 1) return { ok: false, error: "gate-check-mechanical 的 chapterNumber 必须是 >= 1 的整数" }
    explicitChapterNumber = params.chapterNumber
  }
  let genre: string | undefined
  if (params.genre != null) {
    if (typeof params.genre !== "string") return { ok: false, error: "gate-check-mechanical 的 genre 必须是字符串" }
    genre = params.genre.trim() || undefined
  }
  return { ok: true, detailLevel, explicitChapterNumber, genre }
}

export async function handleMechanicalGateOp(
  payload: StateRequestPayload,
  deps: StateBridgeDeps,
  fallbackListDrafts: DraftLister,
): Promise<StateResponse> {
  const projectPath = requireProjectPath(deps)
  const params = payload.params ?? {}
  const hasDraftId = params.draftId != null
  const hasChapter = params.chapter != null
  const hasText = params.text != null
  const targetCount = Number(hasDraftId) + Number(hasChapter) + Number(hasText)
  if (targetCount === 0) return { ok: false, error: "gate-check-mechanical 需要 draftId / chapter / text 三者之一" }
  if (targetCount > 1) return { ok: false, error: "gate-check-mechanical 的 draftId / chapter / text 只能提供其一（严格 1-of-3）" }
  const core = parseMechanicalGateCoreParams(params)
  if (!core.ok) return { ok: false, error: core.error }
  const extraOpts = parseMechanicalGateExtraOptions(params)
  if (!extraOpts.ok) return { ok: false, error: extraOpts.error }
  const resolved = await resolveMechanicalGateTarget({ projectPath, params, explicitChapterNumber: core.explicitChapterNumber, hasDraftId, hasChapter, deps, fallbackListDrafts })
  if (!resolved.ok) return { ok: false, error: resolved.error }
  const gateRunner = deps.runMechanicalGate ?? (async (input: MechanicalGateInput) => {
    const { runMechanicalGateForMcp } = await import("./mechanical-gate")
    return runMechanicalGateForMcp(input, { readFileText: deps.readFileText })
  })
  const report = await gateRunner({ projectPath, text: resolved.text, chapterNumber: resolved.chapterNumber, genre: core.genre, detailLevel: core.detailLevel, ...extraOpts.extra })
  return { ok: true, value: { ...report, target: resolved.target, workflowHint: resolveMechanicalGateWorkflowHint(report, core.detailLevel) } }
}
