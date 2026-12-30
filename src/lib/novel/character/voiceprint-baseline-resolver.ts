/**
 * voiceprint-baseline-resolver.ts — P0-2a 真实原笔声纹基线解析器。
 *
 * 严格遵循 Draft-first 安全边界：
 *   1. 优先级 1：读取 `contextPack.styleExemplars` 或 `loadStyleExemplars(projectPath)`，
 *      经 `selectDualModeExemplars(exemplars, { pairCount: 2 })` 与
 *      `selectDualModeExemplarAnchors(exemplars)` 选取 1 条口语短节拍 + 最多 2 条叙述长句；
 *   2. 优先级 2：当缺少口语锚点或叙述长句不足 2 条时，仅只读 `${pp}/wiki/chapters/*.md`
 *      已定稿正式章（过滤 `!isDraftChapterFile`、非大纲、`chapter_status` 为 `final`/`accepted`、
 *      且 `chapterNumber < currentChapterNumber`），取最近 `maxAcceptedChapters`（默认 3）章
 *      调用 `extractDualModeSamples(combined, { perModeCount: 2 })` 补齐；严禁回退读取未定稿草稿目录；
 *   3. 优先级 3：无可用基线时非阻断返回 `coldStart: true` 与 `VoiceprintColdStartGap`。
 */

import { listDirectory as defaultListDirectory, readFile as defaultReadFile } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import { extractAuthorFingerprint, type AuthorFingerprint } from "../adversarial/author-fingerprint"
import { isFinalChapter, isOutlinePage, parseChapterNumber } from "../chapter/chapter-meta"
import { extractChapterNumber, flattenMdFiles, isDraftChapterFile } from "../chapter/chapter-utils"
import type { ContextPack } from "../context/context-engine-types"
import { selectDualModeExemplarAnchors } from "../de-ai/style-drift-guard"
import { extractDualModeSamples, selectDualModeExemplars } from "../de-ai/style-dual-mode"
import { loadStyleExemplars, type StyleExemplar } from "../de-ai/style-exemplars-loader"

export type VoiceprintBaselineSource = "style_exemplars" | "accepted_chapters" | "writing_style" | "cold_start"

export interface VoiceprintColdStartGap {
  readonly type: "unavailable"
  readonly ref: "voiceprint_baseline"
  readonly reason: "cold_start_no_accepted_chapters"
}

export interface VoiceprintBaselineResult {
  readonly source: VoiceprintBaselineSource
  readonly baselineText: string
  readonly baselineFingerprint: AuthorFingerprint | null
  readonly colloquialAnchorText: string | null
  readonly narrativeAnchorTexts: readonly string[]
  readonly chapterCount: number
  readonly coldStart: boolean
  readonly coldStartGap?: VoiceprintColdStartGap
}

export interface ResolveVoiceprintBaselineParams {
  readonly projectPath: string
  readonly currentChapterNumber?: number
  readonly contextPack?: ContextPack
  readonly maxAcceptedChapters?: number
  readonly readFile?: (path: string) => Promise<string>
  readonly listDirectory?: (path: string) => Promise<Array<{ name: string; path: string; is_dir: boolean }>>
}

const DEFAULT_MAX_ACCEPTED_CHAPTERS = 3
const EXTRA_DRAFT_PATH_RE = /(?:^|\/)drafts(?:\/|$)|(?:^|\/)draft\.md$|-draft\.md$/i

function isExcludedDraftChapter(normalizedPath: string, fileName: string): boolean {
  return (
    isDraftChapterFile(fileName)
    || EXTRA_DRAFT_PATH_RE.test(normalizedPath)
    || EXTRA_DRAFT_PATH_RE.test(fileName)
  )
}

interface AcceptedWikiChapter {
  readonly chapterNumber: number
  readonly body: string
}

async function loadStyleExemplarsSafely(projectPath: string): Promise<StyleExemplar[]> {
  try {
    return await loadStyleExemplars(projectPath)
  } catch (err) {
    logger.warn("VoiceprintBaselineResolver", `loadStyleExemplars failed (non-fatal): ${toErrorMessage(err)}`)
    return []
  }
}

function isAcceptedFormalChapter(fm: Record<string, unknown> | null): boolean {
  if (!fm) return false
  if (isOutlinePage(fm)) return false
  if (fm.draft === true || fm.draft === "true" || fm.is_draft === true || fm.is_draft === "true") {
    return false
  }
  if (typeof fm.type === "string" && fm.type.trim() !== "" && fm.type !== "chapter") {
    return false
  }
  if (isFinalChapter(fm)) return true
  const rawStatus = fm.chapter_status ?? fm.status
  if (rawStatus === "accepted") return true
  if (fm.chapter_status === undefined && rawStatus === "final") return true
  return false
}

async function listAcceptedChapterFilesFromDir(params: {
  readonly dir: string
  readonly readFile: (path: string) => Promise<string>
  readonly listDirectory: (path: string) => Promise<Array<{ name: string; path: string; is_dir: boolean }>>
}): Promise<Array<{ file: { name: string; path: string }; raw: string }>> {
  let nodes: Array<{ name: string; path: string; is_dir: boolean }>
  try {
    nodes = await params.listDirectory(params.dir)
  } catch (err) {
    if (!isFileNotFoundError(err)) {
      logger.warn("VoiceprintBaselineResolver", `list ${params.dir} failed (non-fatal): ${toErrorMessage(err)}`)
    }
    return []
  }

  const files = flattenMdFiles(nodes).filter(
    (f) => !isExcludedDraftChapter(normalizePath(f.path), f.name),
  )
  if (files.length === 0) return []

  const reads = await Promise.all(
    files.map(async (file) => {
      const normalizedPath = normalizePath(file.path)
      if (
        !normalizedPath.startsWith(`${params.dir}/`)
        || normalizedPath.split("/").some((part) => part === "." || part === "..")
        || isExcludedDraftChapter(normalizedPath, file.name)
      ) {
        return null
      }
      try {
        const raw = await params.readFile(file.path)
        return { file, raw }
      } catch (err) {
        logger.warn("VoiceprintBaselineResolver", `read formal chapter ${file.name} failed (non-fatal): ${toErrorMessage(err)}`)
        return null
      }
    }),
  )
  return reads.filter((item): item is { file: { name: string; path: string }; raw: string } => Boolean(item && item.raw))
}

async function loadAcceptedWikiChapters(params: {
  readonly projectPath: string
  readonly currentChapterNumber?: number
  readonly maxAcceptedChapters: number
  readonly readFile: (path: string) => Promise<string>
  readonly listDirectory: (path: string) => Promise<Array<{ name: string; path: string; is_dir: boolean }>>
}): Promise<AcceptedWikiChapter[]> {
  // #196.4：兼容扫描 QM/chapters 与 wiki/chapters，按章号去重（QM/chapters 优先，绝不扫描草稿目录）
  const candidateDirs = [`${params.projectPath}/QM/chapters`, `${params.projectPath}/wiki/chapters`]
  const dirResults = await Promise.all(
    candidateDirs.map((dir) =>
      listAcceptedChapterFilesFromDir({ dir, readFile: params.readFile, listDirectory: params.listDirectory }),
    ),
  )

  const formalByChapter = new Map<number, string>()
  for (const reads of dirResults) {
    for (const item of reads) {
      const normalized = item.raw.replace(/^\uFEFF/, "")
      const parsed = parseFrontmatter(normalized)
      const fm = parsed.frontmatter as Record<string, unknown> | null
      if (!isAcceptedFormalChapter(fm)) continue

      const fmNum = parseChapterNumber(fm?.chapter_number)
      const chNum = fmNum ?? extractChapterNumber(item.file.name.replace(/\.md$/i, ""))
      if (chNum === null || !Number.isSafeInteger(chNum) || chNum <= 0) continue
      if (params.currentChapterNumber !== undefined && chNum >= params.currentChapterNumber) continue

      const body = parsed.body.trim()
      if (!body) continue
      if (!formalByChapter.has(chNum)) {
        formalByChapter.set(chNum, body)
      }
    }
  }

  const limit = Math.max(1, Math.floor(params.maxAcceptedChapters))
  return [...formalByChapter.entries()]
    .sort((a, b) => a[0] - b[0])
    .slice(-limit)
    .map(([chapterNumber, body]) => ({ chapterNumber, body }))
}

const OBJECT_STR_RE = /^\[object\s+[^\]]+\]$/i

async function loadWritingStyleJsonFallbackSamples(
  projectPath: string,
  readFileFn: (path: string) => Promise<string>,
): Promise<{ colloquial: string[]; narrative: string[]; rawSamples: string[] }> {
  const empty = { colloquial: [], narrative: [], rawSamples: [] }
  let raw: string
  try {
    raw = await readFileFn(`${projectPath}/.niko-buddy/writing-style.json`)
  } catch (err) {
    if (!isFileNotFoundError(err)) {
      logger.warn("VoiceprintBaselineResolver", `read writing-style.json fallback failed (non-fatal): ${toErrorMessage(err)}`)
    }
    return empty
  }
  if (!raw || !raw.trim()) return empty
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown
  } catch (err) {
    logger.warn("VoiceprintBaselineResolver", `parse writing-style.json fallback failed (non-fatal): ${toErrorMessage(err)}`)
    return empty
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return empty
  const rec = parsed as { enabledStyleId?: unknown; styles?: unknown }
  const enabledId = typeof rec.enabledStyleId === "string" ? rec.enabledStyleId.trim() : ""
  if (!enabledId || !Array.isArray(rec.styles)) return empty
  const preset = rec.styles.find(
    (s): s is { id?: unknown; profile?: Record<string, unknown> } =>
      Boolean(s && typeof s === "object" && (s as { id?: unknown }).id === enabledId),
  )
  const profile = preset?.profile
  if (!profile || typeof profile !== "object") return empty

  const validText = (v: unknown): string =>
    typeof v === "string" && v.trim() && !OBJECT_STR_RE.test(v.trim()) ? v.trim() : ""

  const dual = profile.dualModeSamples as
    | { colloquialShortBeat?: Array<{ text?: unknown }>; narrativeLongSentence?: Array<{ text?: unknown }> }
    | undefined
  const colloquial = Array.isArray(dual?.colloquialShortBeat)
    ? dual.colloquialShortBeat.map((item) => validText(item?.text)).filter(Boolean)
    : []
  const narrative = Array.isArray(dual?.narrativeLongSentence)
    ? dual.narrativeLongSentence.map((item) => validText(item?.text)).filter(Boolean)
    : []
  const rawSamples = Array.isArray(profile.samples)
    ? profile.samples.map(validText).filter(Boolean)
    : []
  return { colloquial, narrative, rawSamples }
}

function buildColdStartResult(): VoiceprintBaselineResult {
  return {
    source: "cold_start",
    baselineText: "",
    baselineFingerprint: null,
    colloquialAnchorText: null,
    narrativeAnchorTexts: [],
    chapterCount: 0,
    coldStart: true,
    coldStartGap: {
      type: "unavailable",
      ref: "voiceprint_baseline",
      reason: "cold_start_no_accepted_chapters",
    },
  }
}

async function applyWritingStyleFallbackAnchors(
  pp: string,
  readFileFn: (path: string) => Promise<string>,
  state: { colloquialAnchorText: string | null; narrativeAnchorTexts: string[]; seenTexts: Set<string> },
  pushNarrative: (raw: string | undefined | null) => void,
): Promise<void> {
  const wsFallback = await loadWritingStyleJsonFallbackSamples(pp, readFileFn)
  if (!state.colloquialAnchorText) {
    const col = wsFallback.colloquial.find((text) => !state.seenTexts.has(text))
    if (col) {
      state.colloquialAnchorText = col
      state.seenTexts.add(col)
    }
  }
  for (const narr of wsFallback.narrative) {
    pushNarrative(narr)
  }
  if ((!state.colloquialAnchorText || state.narrativeAnchorTexts.length < 2) && wsFallback.rawSamples.length > 0) {
    const extracted = extractDualModeSamples(wsFallback.rawSamples.join("\n\n"), { perModeCount: 2 })
    if (!state.colloquialAnchorText) {
      const col = extracted.colloquialShortBeat.find((ex) => !state.seenTexts.has(ex.text.trim()))?.text.trim()
      if (col) {
        state.colloquialAnchorText = col
        state.seenTexts.add(col)
      }
    }
    for (const ex of extracted.narrativeLongSentence) {
      pushNarrative(ex.text)
    }
    if (!state.colloquialAnchorText && state.narrativeAnchorTexts.length === 0) {
      pushNarrative(wsFallback.rawSamples[0])
    }
  }
}

async function applyAcceptedChapterAnchors(
  params: {
    readonly projectPath: string
    readonly currentChapterNumber?: number
    readonly maxAcceptedChapters: number
    readonly readFile: (path: string) => Promise<string>
    readonly listDirectory: (path: string) => Promise<Array<{ name: string; path: string; is_dir: boolean }>>
  },
  state: { colloquialAnchorText: string | null; narrativeAnchorTexts: string[]; seenTexts: Set<string> },
  pushNarrative: (raw: string | undefined | null) => void,
): Promise<{ chapterCount: number; hadChapterAnchors: boolean }> {
  const acceptedChapters = await loadAcceptedWikiChapters(params)
  if (acceptedChapters.length === 0) return { chapterCount: 0, hadChapterAnchors: false }

  const combined = acceptedChapters.map((c) => c.body).join("\n\n")
  const extracted = extractDualModeSamples(combined, { perModeCount: 2 })
  let hadChapterAnchors = false

  if (!state.colloquialAnchorText && extracted.colloquialShortBeat.length > 0) {
    const col = extracted.colloquialShortBeat.find((ex) => !state.seenTexts.has(ex.text.trim()))?.text.trim()
    if (col) {
      state.colloquialAnchorText = col
      state.seenTexts.add(col)
      hadChapterAnchors = true
    }
  }
  const beforeNarrCount = state.narrativeAnchorTexts.length
  for (const ex of extracted.narrativeLongSentence) {
    pushNarrative(ex.text)
  }
  if (!state.colloquialAnchorText && state.narrativeAnchorTexts.length === 0) {
    pushNarrative(combined)
  }
  if (state.narrativeAnchorTexts.length > beforeNarrCount) {
    hadChapterAnchors = true
  }
  return { chapterCount: acceptedChapters.length, hadChapterAnchors }
}

/**
 * 解析真实原笔声纹基线（1 条口语短节拍 + 最多 2 条叙述长句）。
 * 严守 Draft-first，绝不回退读取草稿文件或当前/未来章节。
 */
export async function resolveVoiceprintBaseline(
  params: ResolveVoiceprintBaselineParams,
): Promise<VoiceprintBaselineResult> {
  const pp = normalizePath(params.projectPath).replace(/\/+$/, "")
  if (!pp) return buildColdStartResult()

  const rawExemplars: readonly StyleExemplar[] =
    params.contextPack?.styleExemplars && params.contextPack.styleExemplars.length > 0
      ? params.contextPack.styleExemplars
      : await loadStyleExemplarsSafely(pp)

  const validExemplars = rawExemplars.filter(
    (ex) => Boolean(ex && typeof ex.text === "string" && ex.text.trim().length > 0),
  )

  let colloquialAnchorText: string | null = null
  const narrativeAnchorTexts: string[] = []
  const seenTexts = new Set<string>()

  const pushNarrative = (raw: string | undefined | null): void => {
    const trimmed = raw?.trim() ?? ""
    if (!trimmed || narrativeAnchorTexts.length >= 2 || seenTexts.has(trimmed)) return
    seenTexts.add(trimmed)
    narrativeAnchorTexts.push(trimmed)
  }

  if (validExemplars.length > 0) {
    const dualPair = selectDualModeExemplars(validExemplars, { pairCount: 2 })
    const anchors = selectDualModeExemplarAnchors(validExemplars)

    if (dualPair.colloquialShortBeat.length > 0) {
      const col = dualPair.colloquialShortBeat[0]!.text.trim()
      if (col) {
        colloquialAnchorText = col
        seenTexts.add(col)
      }
    } else if (anchors.colloquialAnchor && dualPair.narrativeLongSentence.length === 0) {
      const col = anchors.colloquialAnchor.text.trim()
      if (col) {
        colloquialAnchorText = col
        seenTexts.add(col)
      }
    }

    const anchorNarr = anchors.narrativeAnchor?.text.trim()
    if (
      anchorNarr
      && anchorNarr !== colloquialAnchorText
      && (dualPair.narrativeLongSentence.some((ex) => ex.text.trim() === anchorNarr)
        || dualPair.narrativeLongSentence.length === 0)
    ) {
      pushNarrative(anchorNarr)
    }
    for (const ex of dualPair.narrativeLongSentence) {
      pushNarrative(ex.text)
    }
  }

  const hadExemplarAnchors = colloquialAnchorText !== null || narrativeAnchorTexts.length > 0
  let chapterCount = 0
  let hadChapterAnchors = false
  const readFileFn = params.readFile ?? defaultReadFile
  const anchorState = { colloquialAnchorText, narrativeAnchorTexts, seenTexts }

  if (!anchorState.colloquialAnchorText || narrativeAnchorTexts.length < 2) {
    const chapterRes = await applyAcceptedChapterAnchors(
      {
        projectPath: pp,
        currentChapterNumber: params.currentChapterNumber,
        maxAcceptedChapters: params.maxAcceptedChapters ?? DEFAULT_MAX_ACCEPTED_CHAPTERS,
        readFile: readFileFn,
        listDirectory: params.listDirectory ?? defaultListDirectory,
      },
      anchorState,
      pushNarrative,
    )
    chapterCount = chapterRes.chapterCount
    hadChapterAnchors = chapterRes.hadChapterAnchors
  }

  // #196.4：优先级 2.5 — 仍缺口语/叙述基线时，只读回退 .niko-buddy/writing-style.json 已启用预设样本
  if (!anchorState.colloquialAnchorText || narrativeAnchorTexts.length < 2) {
    await applyWritingStyleFallbackAnchors(pp, readFileFn, anchorState, pushNarrative)
  }
  colloquialAnchorText = anchorState.colloquialAnchorText

  const baselineParts = [colloquialAnchorText, ...narrativeAnchorTexts].filter(
    (part): part is string => Boolean(part && part.trim().length > 0),
  )
  if (baselineParts.length === 0) {
    return buildColdStartResult()
  }

  const baselineText = baselineParts.join("\n\n")
  const source: VoiceprintBaselineSource = hadExemplarAnchors
    ? "style_exemplars"
    : hadChapterAnchors
      ? "accepted_chapters"
      : "writing_style"
  return {
    source,
    baselineText,
    baselineFingerprint: extractAuthorFingerprint(baselineText),
    colloquialAnchorText,
    narrativeAnchorTexts,
    chapterCount,
    coldStart: false,
  }
}
