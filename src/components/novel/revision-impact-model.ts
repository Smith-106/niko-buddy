// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * revision-impact-model.ts — 改稿反向影响推演（Ripple Impact）纯函数模型。
 *
 * 零 IO、零 LLM、零硬编码 CJK 界面文案；直接复用 QMAI G4 `analyzeEditImpact` 与
 * `buildBoundedReplanDraft`，并叠加大纲、伏笔、支线与物品流水的跨章波及信号。
 */

import type { RawCanonEdge, Subplot } from "@/lib/novel/canon"
import type { CharacterState } from "@/lib/novel/character"
import type { OutlineModelChapter } from "@/lib/novel/director"
import type { Foreshadowing, ResourceEntry } from "@/lib/novel/memory"
import { analyzeEditImpact, buildBoundedReplanDraft, type BoundedReplanDraft, type DownstreamChapterRef, type EditImpactResult, type EditRiskLevel, type StaleChapterMark } from "@/lib/novel/review"

export type ImpactSimulationMode = "chapter_edit" | "setting_term"
export type RippleImpactTab = "chapters" | "threads" | "canon" | "replan"
export type RippleChapterSignalKind =
  | "prose"
  | "outline"
  | "foreshadowing"
  | "subplot"
  | "resource"

export interface ProjectChapterDoc {
  readonly chapterNumber: number
  readonly title: string
  readonly path: string
  readonly content: string
}

export interface RevisionImpactBundle {
  readonly chapters: readonly ProjectChapterDoc[]
  readonly outlineChapters: readonly OutlineModelChapter[]
  readonly foreshadows: readonly Foreshadowing[]
  readonly subplots: readonly Subplot[]
  readonly characters: readonly CharacterState[]
  readonly resources: readonly ResourceEntry[]
  readonly canonEdges: readonly RawCanonEdge[]
}

export interface RevisionImpactSimulationInput {
  readonly mode: ImpactSimulationMode
  readonly sourceChapterNumber: number
  readonly editedDraftText: string
  readonly customTerms: readonly string[]
  readonly maxReplanChapters: number
}

export interface RippleChapterItem {
  readonly chapterNumber: number
  readonly title: string
  readonly path?: string
  readonly affectedEntities: readonly string[]
  readonly signalKinds: readonly RippleChapterSignalKind[]
  readonly riskLevel: EditRiskLevel
  readonly foreshadowingNames: readonly string[]
  readonly resourceNames: readonly string[]
}

export interface RevisionImpactReport {
  readonly impact: EditImpactResult
  readonly replanDraft: BoundedReplanDraft
  readonly rippleChapters: readonly RippleChapterItem[]
  readonly impactedResources: readonly ResourceEntry[]
  readonly impactedForeshadows: readonly Foreshadowing[]
  readonly impactedSubplots: readonly Subplot[]
  readonly impactedTerms: readonly string[]
  readonly riskLevel: EditRiskLevel
  readonly totalChaptersAfterSource: number
}

export interface ReplanChecklistLabels {
  readonly heading: string
  readonly riskLabel: string
  readonly affectedEntitiesLabel: string
  readonly actionReplan: string
  readonly actionRecheck: string
  readonly draftNotice: string
  readonly chapterPrefix: string
}

const TERM_SPLIT_RE = /[,;\n\r\u3001\uff0c\uff1b]+/

export function parseCustomTerms(raw: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(TERM_SPLIT_RE)) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

function includesTerm(haystack: string, term: string): boolean {
  if (!haystack || !term) return false
  return haystack.toLowerCase().includes(term.toLowerCase())
}

/** 从源章正文提取已登记的实体名候选，供作者一键模拟「删改/更名某设定」。 */
export function extractSuggestedChapterEntities(
  chapterText: string,
  bundle: RevisionImpactBundle,
  limit = 16,
): string[] {
  if (!chapterText.trim()) return []
  const seen = new Set<string>()
  const out: string[] = []
  const pushIfMentioned = (rawName: string) => {
    const name = rawName.trim()
    if (name.length < 2 || out.length >= limit) return
    const key = name.toLowerCase()
    if (seen.has(key)) return
    if (includesTerm(chapterText, name)) {
      seen.add(key)
      out.push(name)
    }
  }
  for (const c of bundle.characters) pushIfMentioned(c.characterName)
  for (const f of bundle.foreshadows) pushIfMentioned(f.name)
  for (const s of bundle.subplots) pushIfMentioned(s.title)
  for (const r of bundle.resources) pushIfMentioned(r.item)
  return out
}

function buildDownstreamChapterRefs(bundle: RevisionImpactBundle): DownstreamChapterRef[] {
  const outlineByNum = new Map(bundle.outlineChapters.map((ch) => [ch.chapter, ch]))
  const chapterNums = new Set<number>()
  for (const ch of bundle.chapters) chapterNums.add(ch.chapterNumber)
  for (const out of bundle.outlineChapters) chapterNums.add(out.chapter)
  const docByNum = new Map(bundle.chapters.map((ch) => [ch.chapterNumber, ch]))

  return [...chapterNums]
    .sort((a, b) => a - b)
    .map((num) => {
      const doc = docByNum.get(num)
      const outline = outlineByNum.get(num)
      const summaryParts = outline
        ? [outline.title, outline.arc, outline.prose.goal, ...outline.prose.scenes, ...outline.constraints]
        : []
      return {
        chapterNumber: num,
        chapterId: doc?.path ?? outline?.id,
        title: doc?.title || outline?.title || `#${num}`,
        summary: summaryParts.filter(Boolean).join("\n"),
        content: doc?.content ?? "",
        entities: outline?.entities ?? [],
      }
    })
}

function collectImpactedTerms(
  impact: EditImpactResult,
  customTerms: readonly string[],
): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const add = (name: string) => {
    const trimmed = name.trim()
    if (!trimmed) return
    const key = trimmed.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    out.push(trimmed)
  }
  for (const c of impact.affectedCharacters) add(c.characterName)
  for (const f of impact.affectedForeshadows) add(f.name)
  for (const s of impact.affectedSubplots) add(s.title)
  for (const e of impact.affectedEdges) {
    add(e.source_id)
    add(e.target_id)
  }
  for (const t of customTerms) add(t)
  return out
}

function findImpactedResources(
  resources: readonly ResourceEntry[],
  terms: readonly string[],
): ResourceEntry[] {
  if (terms.length === 0) return []
  return resources.filter((entry) => {
    const corpus = [
      entry.item,
      entry.currentHolder,
      entry.transferredFrom ?? "",
      ...(entry.transferHistory ?? []).flatMap((tr) => [tr.fromHolder, tr.toHolder, tr.evidence ?? ""]),
    ].join("\n")
    return terms.some((term) => includesTerm(corpus, term))
  })
}

function mergeImpactedForeshadows(
  base: readonly Foreshadowing[],
  all: readonly Foreshadowing[],
  terms: readonly string[],
): Foreshadowing[] {
  const map = new Map<string, Foreshadowing>()
  for (const f of base) map.set(f.id, f)
  for (const f of all) {
    if (map.has(f.id)) continue
    const corpus = `${f.name}\n${f.description}`
    if (terms.some((term) => includesTerm(corpus, term))) {
      map.set(f.id, f)
    }
  }
  return [...map.values()]
}

function mergeImpactedSubplots(
  base: readonly { id: string; title: string }[],
  all: readonly Subplot[],
  terms: readonly string[],
): Subplot[] {
  const map = new Map<string, Subplot>()
  const byId = new Map(all.map((s) => [s.id, s]))
  for (const b of base) {
    const full = byId.get(b.id)
    if (full) map.set(full.id, full)
  }
  for (const s of all) {
    if (map.has(s.id)) continue
    const corpus = [s.title, s.summary, s.notes, ...s.relatedCharacters, ...s.progress].join("\n")
    if (terms.some((term) => includesTerm(corpus, term))) {
      map.set(s.id, s)
    }
  }
  return [...map.values()]
}

function mergeImpactedCanonEdges(
  base: readonly RawCanonEdge[],
  all: readonly RawCanonEdge[],
  terms: readonly string[],
): RawCanonEdge[] {
  if (terms.length === 0) return [...base]
  const map = new Map<string, RawCanonEdge>()
  for (const e of base) map.set(e.id, e)
  for (const e of all) {
    if (map.has(e.id)) continue
    const corpus = `${e.source_id}\n${e.target_id}\n${e.predicate}`
    if (terms.some((term) => includesTerm(corpus, term))) {
      map.set(e.id, e)
    }
  }
  return [...map.values()]
}

function deriveChapterSignals(
  chapterNumber: number,
  bundle: RevisionImpactBundle,
  terms: readonly string[],
  impactedForeshadows: readonly Foreshadowing[],
  impactedSubplots: readonly Subplot[],
  impactedResources: readonly ResourceEntry[],
): {
  entities: string[]
  signalKinds: RippleChapterSignalKind[]
  foreshadowingNames: string[]
  resourceNames: string[]
} {
  const doc = bundle.chapters.find((c) => c.chapterNumber === chapterNumber)
  const outline = bundle.outlineChapters.find((o) => o.chapter === chapterNumber)
  const entitySet = new Set<string>()
  const signals = new Set<RippleChapterSignalKind>()
  const foreshadowingNames: string[] = []
  const resourceNames: string[] = []

  if (doc) {
    const proseCorpus = `${doc.title}\n${doc.content}`
    for (const term of terms) {
      if (includesTerm(proseCorpus, term)) {
        entitySet.add(term)
        signals.add("prose")
      }
    }
  }
  if (outline) {
    const outlineCorpus = [outline.title, outline.arc, outline.prose.goal, ...outline.prose.scenes, ...outline.entities, ...outline.constraints].join("\n")
    for (const term of terms) {
      if (includesTerm(outlineCorpus, term)) {
        entitySet.add(term)
        signals.add("outline")
      }
    }
  }
  for (const f of impactedForeshadows) {
    const touches =
      f.plantedChapter === chapterNumber ||
      f.resolvedChapter === chapterNumber ||
      (f.advancedChapters ?? []).includes(chapterNumber)
    if (touches) {
      signals.add("foreshadowing")
      foreshadowingNames.push(f.name)
      entitySet.add(f.name)
    }
  }
  for (const s of impactedSubplots) {
    const touches =
      s.startChapter === chapterNumber ||
      s.lastSeenChapter === chapterNumber ||
      s.resolvedChapter === chapterNumber ||
      s.targetResolutionChapter === chapterNumber
    if (touches) {
      signals.add("subplot")
      entitySet.add(s.title)
    }
  }
  for (const r of impactedResources) {
    const touches =
      r.acquiredChapter === chapterNumber ||
      (r.transferHistory ?? []).some((tr) => tr.fromChapter === chapterNumber)
    if (touches) {
      signals.add("resource")
      resourceNames.push(r.item)
      entitySet.add(r.item)
    }
  }
  return {
    entities: [...entitySet],
    signalKinds: [...signals],
    foreshadowingNames,
    resourceNames,
  }
}

function resolveChapterRisk(
  baseRisk: EditRiskLevel,
  signalKinds: readonly RippleChapterSignalKind[],
  entityCount: number,
): EditRiskLevel {
  if (baseRisk === "high" || signalKinds.length >= 3 || (signalKinds.includes("foreshadowing") && signalKinds.includes("prose"))) {
    return "high"
  }
  if (signalKinds.length >= 2 || entityCount >= 2 || baseRisk === "medium") {
    return "medium"
  }
  return "low"
}

export function runRevisionImpactSimulation(
  bundle: RevisionImpactBundle,
  input: RevisionImpactSimulationInput,
): RevisionImpactReport {
  const sourceDoc = bundle.chapters.find((c) => c.chapterNumber === input.sourceChapterNumber)
  const downstreamRefs = buildDownstreamChapterRefs(bundle)
  const totalChaptersAfterSource = downstreamRefs.filter(
    (ref) => ref.chapterNumber > input.sourceChapterNumber,
  ).length

  const rawBefore =
    input.mode === "chapter_edit"
      ? sourceDoc?.content ?? ""
      : input.customTerms.join("\n")
  const rawAfter =
    input.mode === "chapter_edit"
      ? input.editedDraftText
      : ""
  const fallbackToTerms =
    input.mode === "chapter_edit" && rawBefore === rawAfter && input.customTerms.length > 0
  const beforeText = fallbackToTerms ? input.customTerms.join("\n") : rawBefore
  const afterText = fallbackToTerms ? "" : rawAfter

  const impact = analyzeEditImpact(
    {
      before: beforeText,
      after: afterText,
      editedChapterNumber: input.sourceChapterNumber,
    },
    {
      canonEdges: bundle.canonEdges,
      foreshadows: bundle.foreshadows,
      subplots: bundle.subplots.map((s) => ({ id: s.id, title: s.title })),
      characters: bundle.characters.map((c) => ({ id: c.characterName, characterName: c.characterName })),
      downstreamChapters: downstreamRefs,
      editedChapterNumber: input.sourceChapterNumber,
      changedTerms: input.customTerms,
    },
  )

  const impactedTerms = collectImpactedTerms(impact, input.customTerms)
  const impactedEdges = mergeImpactedCanonEdges(impact.affectedEdges, bundle.canonEdges, impactedTerms)
  const impactedResources = findImpactedResources(bundle.resources, impactedTerms)
  const impactedForeshadows = mergeImpactedForeshadows(impact.affectedForeshadows, bundle.foreshadows, impactedTerms)
  const impactedSubplots = mergeImpactedSubplots(impact.affectedSubplots, bundle.subplots, impactedTerms)

  const candidateChapters = new Set<number>(impact.staleChapters.map((s) => s.chapterNumber))
  for (const ref of downstreamRefs) {
    if (ref.chapterNumber > input.sourceChapterNumber) candidateChapters.add(ref.chapterNumber)
  }

  const rippleChapters: RippleChapterItem[] = []
  const mergedStaleMarks: StaleChapterMark[] = []

  for (const chNum of [...candidateChapters].sort((a, b) => a - b)) {
    if (chNum <= input.sourceChapterNumber) continue
    const existingMark = impact.staleChapters.find((m) => m.chapterNumber === chNum)
    const derived = deriveChapterSignals(
      chNum,
      bundle,
      impactedTerms,
      impactedForeshadows,
      impactedSubplots,
      impactedResources,
    )
    const entities = [...new Set([...(existingMark?.affectedEntities ?? []), ...derived.entities])]
    if (entities.length === 0 && derived.signalKinds.length === 0) continue

    const doc = bundle.chapters.find((c) => c.chapterNumber === chNum)
    const outline = bundle.outlineChapters.find((o) => o.chapter === chNum)
    const title = doc?.title || outline?.title || `#${chNum}`
    const signalKinds: RippleChapterSignalKind[] =
      derived.signalKinds.length > 0 ? derived.signalKinds : ["prose"]
    const chapterRisk = resolveChapterRisk(impact.riskLevel, signalKinds, entities.length)

    rippleChapters.push({
      chapterNumber: chNum,
      title,
      path: doc?.path,
      affectedEntities: entities,
      signalKinds,
      riskLevel: chapterRisk,
      foreshadowingNames: derived.foreshadowingNames,
      resourceNames: derived.resourceNames,
    })
    mergedStaleMarks.push({
      chapterNumber: chNum,
      ...(doc?.path ? { chapterId: doc.path } : {}),
      title,
      stale: true,
      reason: existingMark?.reason ?? entities.join(", "),
      affectedEntities: entities,
    })
  }

  let effectiveRisk: EditRiskLevel = impact.riskLevel
  if (
    rippleChapters.some((ch) => ch.riskLevel === "high") ||
    impactedEdges.some((e) => e.edge_kind === "world_fact" || e.edge_kind === "arc")
  ) {
    effectiveRisk = "high"
  } else if (
    effectiveRisk === "low" &&
    (rippleChapters.length > 0 ||
      impactedResources.length > 0 ||
      impactedForeshadows.length > 0 ||
      impactedEdges.length > 0)
  ) {
    effectiveRisk = "medium"
  }

  const enrichedImpact: EditImpactResult = {
    ...impact,
    affectedEdges: impactedEdges,
    riskLevel: effectiveRisk,
    staleChapters: mergedStaleMarks,
  }
  const replanDraft = buildBoundedReplanDraft(enrichedImpact, {
    maxChapters: input.maxReplanChapters,
  })

  return {
    impact: enrichedImpact,
    replanDraft,
    rippleChapters,
    impactedResources,
    impactedForeshadows,
    impactedSubplots,
    impactedTerms,
    riskLevel: effectiveRisk,
    totalChaptersAfterSource,
  }
}

export function formatReplanChecklistMarkdown(
  report: RevisionImpactReport,
  sourceChapterNumber: number,
  labels: ReplanChecklistLabels,
): string {
  const lines: string[] = [
    `# ${labels.heading} (Ch.${sourceChapterNumber})`,
    `- ${labels.riskLabel}: ${report.riskLevel.toUpperCase()}`,
    `- ${labels.draftNotice}`,
    "",
  ]
  for (const item of report.replanDraft.items) {
    const actionText = item.action === "replan_outline" ? labels.actionReplan : labels.actionRecheck
    lines.push(
      `- [ ] ${labels.chapterPrefix}${item.chapterNumber}${item.title ? ` ${item.title}` : ""} [${actionText}] — ${labels.affectedEntitiesLabel}: ${item.affectedEntities.join(", ")}`,
    )
  }
  return lines.join("\n")
}
