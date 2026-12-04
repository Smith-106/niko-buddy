#!/usr/bin/env node
/**
 * track-c-cont-build-dataset.mjs — Track C-Cont Step 1：多书数据集构建与真值封存 CLI
 *
 * 严格约束：
 *   - 静态导入仅限 `node:*` 与 `./track-c-cont-lib.mjs`（严禁静态导入任何 `.ts` 文件）；
 *   - 仅扫描已定稿（`chapter_status`/`status` 为 `final` 或 `accepted`）的 `wiki/chapters/*.md`，
 *     严禁读取 `draft.md` / 草稿 / 大纲及 `>= targetChapter` 未来章；
 *   - `blind-inputs.jsonl` 严禁出现 `heldOutSuffix` / `totalChars` / `splitRatio`，退出前强制执行 `assertBlindInputsLeakFree`。
 */
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import {
  DEFAULT_BLIND_SPLIT_RATIO,
  DEFAULT_MIN_CHAPTER_CHARS,
  assertBlindInputsLeakFree,
  buildBlindContinuationHoldouts,
  computeCheckpointDigest,
  computeCheckpointDigestOf,
  computeSentenceLengthCV,
  isDirectCliRun,
  parseSimpleFrontmatter,
  parseUint32,
  readTextSmart,
  toBlindPredictorPrompt,
  writeCliError,
} from "./track-c-cont-lib.mjs"

const DEFAULT_SEED = 20261204
const DRAFT_SUFFIXES = ["-去ai味稿.md", ".draft.md", "-draft.md", ".tmp"]
const FORBIDDEN_BLIND_OUTPUT_KEYS = ["heldOutSuffix", "totalChars", "splitRatio", "fullChapterSha256"]

export function usage() {
  return `track-c-cont-build-dataset.mjs — Step 1: Build anti-leak Track C-Cont dataset

Usage:
  node scripts/track-c-cont-build-dataset.mjs --books <dir1,dir2,...> --out-dir <dir> [options]

Options:
  --books <dirs>              Comma-separated (or repeatable) book project directories
  --chapters <spec>           Chapter filter: e.g. 1:5 or 2,3,4 (optional; defaults to all accepted chapters)
  --target-chapter <N>        Exclude chapters >= N (future-chapter temporal guard)
  --split-ratio <float>       Prefix/suffix split ratio in [0.2, 0.8] (default: ${DEFAULT_BLIND_SPLIT_RATIO})
  --min-chapter-chars <int>   Minimum chapter body chars (default: ${DEFAULT_MIN_CHAPTER_CHARS})
  --seed <uint32>             Deterministic PRNG seed (default: ${DEFAULT_SEED})
  --out-dir <dir>             Output directory for blind-inputs.jsonl, sealed-ground-truth.jsonl, dataset-manifest.json
  --help, -h                  Show this help message and exit 0`
}

export function parseChaptersSpec(raw) {
  const spec = String(raw ?? "").trim()
  if (!spec) throw new Error("--chapters requires a non-empty range or list (e.g. 1:5 or 2,3,4)")
  const selected = new Set()
  for (const part of spec.split(",").map((p) => p.trim()).filter(Boolean)) {
    const rangeMatch = part.match(/^(\d+):(\d+)$/)
    if (rangeMatch) {
      const start = Number.parseInt(rangeMatch[1], 10)
      const end = Number.parseInt(rangeMatch[2], 10)
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
        throw new Error(`--chapters range invalid: ${part}`)
      }
      for (let c = start; c <= end; c += 1) selected.add(c)
      continue
    }
    if (/^\d+$/.test(part)) {
      const n = Number.parseInt(part, 10)
      if (!Number.isSafeInteger(n) || n < 1) throw new Error(`--chapters number invalid: ${part}`)
      selected.add(n)
      continue
    }
    throw new Error(`--chapters token invalid: "${part}" (expected 1:5 or 2,3,4)`)
  }
  if (selected.size === 0) throw new Error("--chapters matched zero chapter numbers")
  return selected
}

export function parseCliArgs(argv) {
  const args = {
    books: [],
    chapters: null,
    targetChapter: null,
    splitRatio: DEFAULT_BLIND_SPLIT_RATIO,
    minChapterChars: DEFAULT_MIN_CHAPTER_CHARS,
    seed: DEFAULT_SEED,
    outDir: null,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === "--help" || token === "-h") {
      args.help = true
    } else if (token === "--books" || token === "--book") {
      const next = argv[++i]
      if (!next) throw new Error(`${token} requires a directory or comma-separated list`)
      for (const item of next.split(",").map((s) => s.trim()).filter(Boolean)) {
        args.books.push(resolve(process.cwd(), item))
      }
    } else if (token === "--chapters") {
      const next = argv[++i]
      if (!next) throw new Error("--chapters requires a range or comma-separated list")
      args.chapters = parseChaptersSpec(next)
    } else if (token === "--target-chapter") {
      const raw = argv[++i]
      if (!/^\d+$/.test(String(raw ?? "").trim())) {
        throw new Error(`--target-chapter requires a positive integer, got: ${String(raw)}`)
      }
      const n = Number.parseInt(raw, 10)
      if (!Number.isSafeInteger(n) || n < 1) throw new Error(`--target-chapter invalid: ${raw}`)
      args.targetChapter = n
    } else if (token === "--split-ratio") {
      const raw = argv[++i]
      const ratio = Number(raw)
      if (!Number.isFinite(ratio) || ratio < 0.2 || ratio > 0.8) {
        throw new Error(`--split-ratio must be a finite number in [0.2, 0.8], got: ${String(raw)}`)
      }
      args.splitRatio = ratio
    } else if (token === "--min-chapter-chars") {
      const raw = argv[++i]
      if (!/^\d+$/.test(String(raw ?? "").trim())) {
        throw new Error(`--min-chapter-chars requires an integer, got: ${String(raw)}`)
      }
      args.minChapterChars = Math.max(8, Number.parseInt(raw, 10))
    } else if (token === "--seed") {
      args.seed = parseUint32(argv[++i], "--seed")
    } else if (token === "--out-dir") {
      const next = argv[++i]
      if (!next) throw new Error("--out-dir requires a path")
      args.outDir = resolve(process.cwd(), next)
    } else {
      throw new Error(`unknown argument: ${token}`)
    }
  }
  return args
}

function toSafeBookId(dirPath, index, usedIds) {
  const baseSlug = basename(dirPath)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
  const base = baseSlug || `book-${index + 1}`
  let candidate = base
  let suffix = 2
  while (usedIds.has(candidate)) {
    candidate = `${base}-${suffix}`
    suffix += 1
  }
  usedIds.add(candidate)
  return candidate
}

function isDisallowedChapterFilename(filename) {
  const lower = filename.toLowerCase()
  if (!lower.endsWith(".md")) return true
  if (lower === "draft.md") return true
  if (DRAFT_SUFFIXES.some((sfx) => lower.endsWith(sfx))) return true
  if (lower.includes("outline") || lower.includes("大纲")) return true
  return false
}

function isAcceptedChapterFrontmatter(fm) {
  if (!fm || typeof fm !== "object") return false
  if (fm.type === "outline" || (typeof fm.outline_type === "string" && fm.outline_type.trim() !== "")) {
    return false
  }
  if (fm.draft === true || fm.draft === "true" || fm.is_draft === true || fm.is_draft === "true") {
    return false
  }
  if (typeof fm.type === "string" && fm.type.trim() !== "" && fm.type.trim() !== "chapter") {
    return false
  }
  const statusRaw = String(fm.chapter_status ?? fm.status ?? "").trim().toLowerCase()
  return statusRaw === "final" || statusRaw === "accepted"
}

function extractChapterNumberFromMetaOrName(fm, filename) {
  const rawMeta = fm?.chapter_number ?? fm?.chapterNumber
  if (typeof rawMeta === "number" && Number.isSafeInteger(rawMeta) && rawMeta >= 1) return rawMeta
  if (typeof rawMeta === "string" && /^\d+$/.test(rawMeta.trim())) {
    const parsed = Number.parseInt(rawMeta.trim(), 10)
    if (Number.isSafeInteger(parsed) && parsed >= 1) return parsed
  }
  const stem = filename.replace(/\.md$/i, "")
  const cnMatch = stem.match(/第\s*(\d+)\s*[章节回]/)
  if (cnMatch?.[1]) return Number.parseInt(cnMatch[1], 10)
  const chMatch = stem.match(/(?:^|[-_])ch(?:apter)?[-_]?0*(\d+)/i)
  if (chMatch?.[1]) return Number.parseInt(chMatch[1], 10)
  const numMatch = stem.match(/(\d+)/)
  if (numMatch?.[1]) return Number.parseInt(numMatch[1], 10)
  return null
}

function extractTitle(fm, body, chapterNumber) {
  if (typeof fm?.title === "string" && fm.title.trim().length > 0) {
    return fm.title.trim()
  }
  const headingMatch = body.match(/^\s*#\s+(.+?)\r?$/m)
  if (headingMatch?.[1]?.trim()) return headingMatch[1].trim()
  return `第${chapterNumber}章`
}

function collectWikiChapterFiles(dirPath) {
  if (!existsSync(dirPath)) return []
  const files = []
  const walk = (currentDir) => {
    const entries = readdirSync(currentDir).sort((a, b) => a.localeCompare(b))
    for (const entry of entries) {
      const fullPath = join(currentDir, entry)
      const st = statSync(fullPath)
      if (st.isDirectory()) {
        if (entry.toLowerCase() === "drafts" || entry.toLowerCase() === ".novel") continue
        walk(fullPath)
      } else if (entry.toLowerCase().endsWith(".md")) {
        files.push({ name: entry, path: fullPath })
      }
    }
  }
  walk(dirPath)
  return files
}

function splitChaptersWithHoldouts(chapters, splitRatio, minChapterChars) {
  const holdouts = []
  for (let i = 0; i < chapters.length; i += 10) {
    const chunk = chapters.slice(i, i + 10)
    const res = buildBlindContinuationHoldouts(chunk, {
      chapterCap: chunk.length,
      splitRatio,
      minChapterChars,
    })
    holdouts.push(...res.holdouts)
  }
  return holdouts
}

export async function buildDataset(options) {
  if (!options.books || options.books.length === 0) {
    throw new Error("--books <dir1,dir2,...> 必填")
  }
  if (!options.outDir) {
    throw new Error("--out-dir <dir> 必填")
  }

  const seed = (options.seed ?? DEFAULT_SEED) >>> 0

  const usedBookIds = new Set()
  const bookSummaries = []
  const blindInputs = []
  const sealedHoldouts = []

  for (let bIdx = 0; bIdx < options.books.length; bIdx += 1) {
    const bookDir = options.books[bIdx]
    if (!existsSync(bookDir)) {
      throw new Error(`--books 目录不存在: ${bookDir}`)
    }
    const bookId = toSafeBookId(bookDir, bIdx, usedBookIds)
    const wikiChaptersDir = join(bookDir, "wiki", "chapters")
    const candidates = collectWikiChapterFiles(wikiChaptersDir)
    const skippedFiles = []
    const chapterByNumber = new Map()

    for (const file of candidates) {
      if (isDisallowedChapterFilename(file.name)) {
        skippedFiles.push({ file: file.name, reason: "disallowed_draft_or_outline_filename" })
        continue
      }
      const { text } = readTextSmart(file.path)
      const parsed = parseSimpleFrontmatter(text)
      if (!isAcceptedChapterFrontmatter(parsed.frontmatter)) {
        skippedFiles.push({ file: file.name, reason: "not_accepted_or_outline_or_draft" })
        continue
      }
      const chapterNumber = extractChapterNumberFromMetaOrName(parsed.frontmatter, file.name)
      if (chapterNumber === null || !Number.isSafeInteger(chapterNumber) || chapterNumber < 1) {
        skippedFiles.push({ file: file.name, reason: "invalid_chapter_number" })
        continue
      }
      if (options.targetChapter !== null && chapterNumber >= options.targetChapter) {
        skippedFiles.push({ file: file.name, reason: `future_chapter_ge_${options.targetChapter}` })
        continue
      }
      if (options.chapters && !options.chapters.has(chapterNumber)) {
        skippedFiles.push({ file: file.name, reason: "filtered_by_chapters_flag" })
        continue
      }
      const body = parsed.body.trim()
      if (body.length < options.minChapterChars) {
        skippedFiles.push({ file: file.name, reason: "below_min_chapter_chars" })
        continue
      }
      if (chapterByNumber.has(chapterNumber)) {
        skippedFiles.push({ file: file.name, reason: `duplicate_chapter_${chapterNumber}` })
        continue
      }
      chapterByNumber.set(chapterNumber, {
        chapterNumber,
        title: extractTitle(parsed.frontmatter, body, chapterNumber),
        content: body,
      })
    }

    const acceptedChapters = [...chapterByNumber.values()].sort((a, b) => a.chapterNumber - b.chapterNumber)
    const holdouts = splitChaptersWithHoldouts(
      acceptedChapters,
      options.splitRatio,
      options.minChapterChars,
    )

    const bodyByChapter = new Map(acceptedChapters.map((c) => [c.chapterNumber, c.content]))
    for (const holdout of holdouts) {
      const prompt = toBlindPredictorPrompt(holdout)
      const pad3 = String(holdout.chapterNumber).padStart(3, "0")
      const caseId = `${bookId}-ch${pad3}`
      const fullBody = bodyByChapter.get(holdout.chapterNumber) ?? `${holdout.prefixExcerpt}${holdout.heldOutSuffix}`
      const fullChapterSha256 = await computeCheckpointDigest(fullBody)

      const blindRow = {
        caseId,
        bookId,
        chapterNumber: prompt.chapterNumber,
        ...(prompt.title ? { title: prompt.title } : {}),
        prefixExcerpt: prompt.prefixExcerpt,
        targetCharsBand: prompt.targetCharsBand,
        targetLengthHintChars: prompt.targetLengthHintChars,
      }
      for (const forbidden of FORBIDDEN_BLIND_OUTPUT_KEYS) {
        if (forbidden in blindRow) {
          throw new Error(`内部防泄漏校验失败: blindRow 包含禁止字段 "${forbidden}"`)
        }
      }

      blindInputs.push(blindRow)
      sealedHoldouts.push({
        caseId,
        bookId,
        chapterNumber: holdout.chapterNumber,
        ...(holdout.title ? { title: holdout.title } : {}),
        prefixExcerpt: holdout.prefixExcerpt,
        heldOutSuffix: holdout.heldOutSuffix,
        splitRatio: holdout.splitRatio,
        totalChars: holdout.totalChars,
        targetCharsBand: holdout.targetCharsBand,
        sentenceLengthCV: computeSentenceLengthCV(holdout.heldOutSuffix),
        fullChapterSha256,
      })
    }

    bookSummaries.push({
      bookId,
      sourceDir: bookDir,
      acceptedChapters: holdouts.map((h) => h.chapterNumber),
      skippedFiles,
    })
  }

  if (blindInputs.length === 0) {
    throw new Error("未采集到任何符合条件的已定稿章节（仅扫描已 accept 的 wiki/chapters/*.md）")
  }

  assertBlindInputsLeakFree(blindInputs, sealedHoldouts)

  const blindDigest = await computeCheckpointDigestOf(blindInputs)
  const sealedDigest = await computeCheckpointDigestOf(sealedHoldouts)
  const datasetDigest = await computeCheckpointDigestOf({
    blindDigest,
    sealedDigest,
    seed,
    splitRatio: options.splitRatio,
  })

  mkdirSync(options.outDir, { recursive: true })
  const blindPath = join(options.outDir, "blind-inputs.jsonl")
  const sealedPath = join(options.outDir, "sealed-ground-truth.jsonl")
  const manifestPath = join(options.outDir, "dataset-manifest.json")

  writeFileSync(blindPath, blindInputs.map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8")
  writeFileSync(sealedPath, sealedHoldouts.map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8")

  const manifest = {
    schema: "track-c-cont-dataset/1.0",
    generatedAt: new Date().toISOString(),
    seed,
    splitRatio: options.splitRatio,
    targetChapter: options.targetChapter,
    caseCount: blindInputs.length,
    caseIds: blindInputs.map((b) => b.caseId),
    books: bookSummaries,
    blindDigest,
    sealedDigest,
    datasetDigest,
    leakCheckPassed: true,
  }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8")

  return {
    outDir: options.outDir,
    blindPath,
    sealedPath,
    manifestPath,
    caseCount: blindInputs.length,
    datasetDigest,
    books: bookSummaries,
  }
}

async function main() {
  let args
  try {
    args = parseCliArgs(process.argv.slice(2))
  } catch (err) {
    writeCliError("track-c-cont-build-dataset", err, usage())
    process.exit(1)
  }
  if (args.help) {
    process.stdout.write(`${usage()}\n`)
    process.exit(0)
  }
  try {
    const res = await buildDataset(args)
    process.stdout.write(
      `[track-c-cont-build-dataset] cases=${res.caseCount} books=${res.books.length} digest=${res.datasetDigest.slice(0, 12)} out=${res.outDir}\n`,
    )
  } catch (err) {
    writeCliError("track-c-cont-build-dataset", err)
    process.exit(1)
  }
}

if (isDirectCliRun(import.meta.url)) {
  await main()
}
