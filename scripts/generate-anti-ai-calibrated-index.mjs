#!/usr/bin/env node
/**
 * generate-anti-ai-calibrated-index.mjs — P1-C 不可逆反 AI 校准统计索引生成器
 *
 * 从 hub 根语料树（../../docs/p0/corpus）的 manifest.json 中仅读取 `status === "indexed"`
 * 的授权批次（当前：1035 human + 400 ai），使用与 AntiAiCandidatePool 完全一致的分词与
 * 标点统计逻辑（scripts/lib/anti-ai-factors.mjs），生成零原文、物理不可逆、确定性排序
 * 的紧凑统计索引 JSON（< 150 KB）。
 *
 * 安全红线（fail-closed）：
 *   1. 严格经 corpus-guard.mjs 校验所有目标批次为 status === "indexed"；
 *   2. 显式拒绝任何 blocked / quarantined / pending 或含 "unlicensed" 的批次、目录与文件名；
 *   3. 严禁写入任何原文句子、样本文本或长度 > 3 的片段（所有 n-gram 键严格为 2~3 字中文）；
 *   4. 截断丢弃所有低频尾项（AI 频次 < 3 / 人写频次 < 5，零孤例），保证不可逆且体积紧凑；
 *   5. 零时间戳、确定性字典序输出，确保重复生成逐字节一致。
 *
 * 用法（在 QMAI/ 目录执行）：
 *   node scripts/generate-anti-ai-calibrated-index.mjs          # 生成统计索引 JSON
 *   node scripts/generate-anti-ai-calibrated-index.mjs --check  # 一致性与合规校验
 */
import { createHash } from "node:crypto"
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { CONSUMABLE_STATUS, assertBatchesIndexed } from "./lib/corpus-guard.mjs"
import { PUNCTUATION_CHARS, extractTextNGrams } from "./lib/anti-ai-factors.mjs"

const __dirname = dirname(fileURLToPath(import.meta.url))

export const SCHEMA_VERSION = 1
export const ARTIFACT_KIND = "anti-ai-calibrated-statistical-index"
export const MAX_ARTIFACT_BYTES = 150 * 1024
export const MAX_NGRAM_KEY_LENGTH = 3
export const FORBIDDEN_PATH_RE = /unlicensed/i
export const FORBIDDEN_FIELD_NAMES = new Set([
  "text",
  "content",
  "sample",
  "samples",
  "excerpt",
  "excerpts",
  "passage",
  "passages",
  "sentence",
  "sentences",
  "body",
])

/** 不可逆截断策略：剔除所有低频与孤例，控制产物 < 150 KB 且保留核心判别统计量 */
export const TRUNCATION_POLICY = {
  maxKeyLength: MAX_NGRAM_KEY_LENGTH,
  minFreq: {
    ai2: 3,
    ai3: 3,
    human2: 5,
    human3: 5,
  },
  maxEntries: {
    ai2: 5000,
    ai3: 2000,
    human2: 2800,
    human3: 1000,
  },
}

const CJK_2GRAM_RE = /^[\u4e00-\u9fff]{2}$/
const CJK_3GRAM_RE = /^[\u4e00-\u9fff]{3}$/
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/

function lexCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function getPaths() {
  const corpusRoot = resolve(
    process.env.ANTI_AI_CORPUS_ROOT ?? resolve(__dirname, "../../docs/p0/corpus"),
  )
  const outputPath = resolve(
    process.env.ANTI_AI_CALIBRATED_INDEX_OUTPUT ??
      resolve(__dirname, "../src/lib/novel/anti-ai-calibrated-index.generated.json"),
  )
  return { corpusRoot, outputPath }
}

/**
 * 校验并筛选 manifest.json 中的 indexed 批次（显式拒绝任何 unlicensed 批次）。
 */
function selectIndexedBatches(corpusRoot) {
  const manifestPath = resolve(corpusRoot, "manifest.json")
  if (!existsSync(manifestPath)) {
    throw new Error(`[calibrated-index] RED LINE: manifest missing: ${manifestPath}`)
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
  const allBatches = Array.isArray(manifest?.batches) ? manifest.batches : []
  const indexed = []

  for (const batch of allBatches) {
    const id = typeof batch?.id === "string" ? batch.id : ""
    const status = batch?.status
    const licenseChannel = String(batch?.license_channel ?? "")
    if (status !== CONSUMABLE_STATUS) {
      // 非 indexed（含 blocked / quarantined / pending）一律跳过，绝不触碰磁盘
      continue
    }
    if (!id || FORBIDDEN_PATH_RE.test(id) || FORBIDDEN_PATH_RE.test(licenseChannel)) {
      throw new Error(
        `[calibrated-index] RED LINE: forbidden unlicensed batch marked indexed: id=${id} license=${licenseChannel}`,
      )
    }
    indexed.push({
      id,
      layers: Array.isArray(batch.layers)
        ? batch.layers.filter((l) => l === "human" || l === "ai")
        : ["human", "ai"],
    })
  }

  indexed.sort((a, b) => lexCompare(a.id, b.id))
  if (indexed.length === 0) {
    throw new Error("[calibrated-index] RED LINE: no status === 'indexed' batches found in manifest")
  }

  // fail-closed 合取断言：二次确认全部选入批次均为 indexed
  assertBatchesIndexed(
    corpusRoot,
    indexed.map((b) => b.id),
  )
  return indexed
}

/**
 * 按确定性顺序枚举指定 layer 下所有授权批次的 .txt 文件（不留存原文，仅流式聚合）。
 */
function collectLayerFiles(corpusRoot, indexedBatches, layer) {
  const entries = []
  for (const batch of indexedBatches) {
    if (!batch.layers.includes(layer)) continue
    if (FORBIDDEN_PATH_RE.test(batch.id)) {
      throw new Error(`[calibrated-index] RED LINE: forbidden batch id: ${batch.id}`)
    }
    const dir = join(corpusRoot, layer, batch.id)
    if (!existsSync(dir)) continue
    if (FORBIDDEN_PATH_RE.test(dir)) {
      throw new Error(`[calibrated-index] RED LINE: forbidden directory path: ${dir}`)
    }
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".txt"))
      .sort(lexCompare)
    for (const file of files) {
      if (FORBIDDEN_PATH_RE.test(file)) {
        throw new Error(`[calibrated-index] RED LINE: forbidden file name: ${file}`)
      }
      entries.push({
        relKey: `${layer}/${batch.id}/${file}`,
        fullPath: join(dir, file),
      })
    }
  }
  entries.sort((a, b) => lexCompare(a.relKey, b.relKey))
  return entries
}

function aggregateLayer(files, digestHash) {
  const gram2 = new Map()
  const gram3 = new Map()
  let gram2Total = 0
  let gram3Total = 0
  const punctCounts = Object.create(null)
  let punctTotal = 0

  for (const entry of files) {
    const rawBuf = readFileSync(entry.fullPath)
    digestHash.update(entry.relKey)
    digestHash.update("\0")
    digestHash.update(rawBuf)
    digestHash.update("\0")

    const text = new TextDecoder("utf-8").decode(rawBuf)
    for (const ch of text) {
      if (PUNCTUATION_CHARS.includes(ch)) {
        punctCounts[ch] = (punctCounts[ch] || 0) + 1
        punctTotal += 1
      }
    }
    const ngrams = extractTextNGrams(text)
    for (const ng of ngrams) {
      if (CJK_2GRAM_RE.test(ng)) {
        gram2.set(ng, (gram2.get(ng) || 0) + 1)
        gram2Total += 1
      } else if (CJK_3GRAM_RE.test(ng)) {
        gram3.set(ng, (gram3.get(ng) || 0) + 1)
        gram3Total += 1
      }
    }
  }

  // 标点按 PUNCTUATION_CHARS 固定序输出，保证确定性
  const sortedPunctCounts = {}
  const sortedPunctFingerprint = {}
  for (const ch of PUNCTUATION_CHARS) {
    const count = punctCounts[ch]
    if (count > 0) {
      sortedPunctCounts[ch] = count
      sortedPunctFingerprint[ch] = Number((count / punctTotal).toFixed(8))
    }
  }

  return {
    docCount: files.length,
    gram2,
    gram3,
    gram2Total,
    gram3Total,
    gramTotal: gram2Total + gram3Total,
    punctCounts: sortedPunctCounts,
    punctFingerprint: sortedPunctFingerprint,
    punctTotal,
  }
}

/**
 * 不可逆截断并按字典序确定性输出高频 n-gram 频次表。
 */
function truncateAndSortNGrams(freqMap, minFreq, maxEntries, expectedLen) {
  const selected = []
  for (const [key, count] of freqMap.entries()) {
    if (key.length !== expectedLen || key.length > MAX_NGRAM_KEY_LENGTH) continue
    if (count >= minFreq) selected.push([key, count])
  }
  // 先按频次降序（同频按字典序升序）截取 Top-K
  selected.sort((a, b) => b[1] - a[1] || lexCompare(a[0], b[0]))
  const top = selected.slice(0, maxEntries)
  // 再按 key 字典序升序落盘，保证 JSON 键顺序完全确定
  top.sort((a, b) => lexCompare(a[0], b[0]))
  const out = {}
  for (const [key, count] of top) {
    out[key] = count
  }
  return out
}

export function buildCalibratedIndex(corpusRoot) {
  const indexedBatches = selectIndexedBatches(corpusRoot)
  const batchIds = indexedBatches.map((b) => b.id)
  const humanFiles = collectLayerFiles(corpusRoot, indexedBatches, "human")
  const aiFiles = collectLayerFiles(corpusRoot, indexedBatches, "ai")

  if (humanFiles.length === 0 || aiFiles.length === 0) {
    throw new Error(
      `[calibrated-index] RED LINE: incomplete corpus layers (human=${humanFiles.length}, ai=${aiFiles.length})`,
    )
  }

  const digestHash = createHash("sha256")
  digestHash.update(`schema=${SCHEMA_VERSION}\n`)
  digestHash.update(`batches=${batchIds.join(",")}\n`)

  const human = aggregateLayer(humanFiles, digestHash)
  const ai = aggregateLayer(aiFiles, digestHash)

  const artifact = {
    schemaVersion: SCHEMA_VERSION,
    kind: ARTIFACT_KIND,
    irreversible: true,
    corpusDigest: `sha256:${digestHash.digest("hex")}`,
    indexedBatches: batchIds,
    counts: {
      human: human.docCount,
      ai: ai.docCount,
    },
    truncation: TRUNCATION_POLICY,
    totals: {
      ai2GramTotal: ai.gram2Total,
      ai3GramTotal: ai.gram3Total,
      aiNGramTotal: ai.gramTotal,
      human2GramTotal: human.gram2Total,
      human3GramTotal: human.gram3Total,
      humanNGramTotal: human.gramTotal,
      aiPunctTotal: ai.punctTotal,
      humanPunctTotal: human.punctTotal,
    },
    punctuation: {
      ai: {
        total: ai.punctTotal,
        counts: ai.punctCounts,
        fingerprint: ai.punctFingerprint,
      },
      human: {
        total: human.punctTotal,
        counts: human.punctCounts,
        fingerprint: human.punctFingerprint,
      },
    },
    ngrams: {
      ai2: truncateAndSortNGrams(
        ai.gram2,
        TRUNCATION_POLICY.minFreq.ai2,
        TRUNCATION_POLICY.maxEntries.ai2,
        2,
      ),
      ai3: truncateAndSortNGrams(
        ai.gram3,
        TRUNCATION_POLICY.minFreq.ai3,
        TRUNCATION_POLICY.maxEntries.ai3,
        3,
      ),
      human2: truncateAndSortNGrams(
        human.gram2,
        TRUNCATION_POLICY.minFreq.human2,
        TRUNCATION_POLICY.maxEntries.human2,
        2,
      ),
      human3: truncateAndSortNGrams(
        human.gram3,
        TRUNCATION_POLICY.minFreq.human3,
        TRUNCATION_POLICY.maxEntries.human3,
        3,
      ),
    },
  }

  const rawJson = `${JSON.stringify(artifact)}\n`
  const validation = validateCalibratedIndexArtifact(artifact, rawJson)
  if (!validation.ok) {
    throw new Error(
      `[calibrated-index] RED LINE: generated artifact failed validation: ${validation.problems.join(" | ")}`,
    )
  }
  return { artifact, rawJson }
}

/**
 * 递归检查整个对象树是否存在违禁原文属性名。
 */
function findForbiddenFieldPaths(node, prefix = "", out = []) {
  if (node === null || typeof node !== "object") return out
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      findForbiddenFieldPaths(node[i], `${prefix}[${i}]`, out)
    }
    return out
  }
  for (const [k, v] of Object.entries(node)) {
    const path = prefix ? `${prefix}.${k}` : k
    if (FORBIDDEN_FIELD_NAMES.has(k.toLowerCase())) {
      out.push(path)
    }
    if (v !== null && typeof v === "object") {
      findForbiddenFieldPaths(v, path, out)
    }
  }
  return out
}

function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function isPosInt(v) {
  return typeof v === "number" && Number.isInteger(v) && v > 0
}

/**
 * 静态契约与零原文/零未授权合规校验（可在无本地语料树的 CI 环境独立运行）。
 */
export function validateCalibratedIndexArtifact(data, rawJson = "") {
  const problems = []
  if (!isPlainObject(data)) {
    return { ok: false, problems: ["root must be a JSON object"] }
  }

  const serialized = typeof rawJson === "string" && rawJson.length > 0 ? rawJson : JSON.stringify(data)
  if (FORBIDDEN_PATH_RE.test(serialized)) {
    problems.push('serialized artifact contains forbidden "unlicensed" substring')
  }
  const byteSize = Buffer.byteLength(serialized, "utf8")
  if (byteSize > MAX_ARTIFACT_BYTES) {
    problems.push(`artifact size ${byteSize} bytes exceeds limit ${MAX_ARTIFACT_BYTES} bytes`)
  }

  const forbiddenFields = findForbiddenFieldPaths(data)
  if (forbiddenFields.length > 0) {
    problems.push(`forbidden raw-text fields found: ${forbiddenFields.slice(0, 5).join(", ")}`)
  }

  if (data.schemaVersion !== SCHEMA_VERSION) {
    problems.push(`schemaVersion=${JSON.stringify(data.schemaVersion)} expected ${SCHEMA_VERSION}`)
  }
  if (data.kind !== ARTIFACT_KIND) {
    problems.push(`kind=${JSON.stringify(data.kind)} expected ${ARTIFACT_KIND}`)
  }
  if (data.irreversible !== true) {
    problems.push("irreversible must be true")
  }
  if (typeof data.corpusDigest !== "string" || !SHA256_DIGEST_RE.test(data.corpusDigest)) {
    problems.push("corpusDigest missing or not sha256:<64-hex>")
  }

  if (!Array.isArray(data.indexedBatches) || data.indexedBatches.length === 0) {
    problems.push("indexedBatches must be a non-empty array")
  } else {
    for (let i = 0; i < data.indexedBatches.length; i++) {
      const id = data.indexedBatches[i]
      if (typeof id !== "string" || !id.startsWith("batch-")) {
        problems.push(`indexedBatches[${i}] invalid: ${JSON.stringify(id)}`)
      } else if (FORBIDDEN_PATH_RE.test(id)) {
        problems.push(`indexedBatches[${i}] forbidden unlicensed batch: ${id}`)
      }
      if (i > 0 && lexCompare(data.indexedBatches[i - 1], id) >= 0) {
        problems.push("indexedBatches must be strictly sorted and unique")
        break
      }
    }
  }

  if (!isPlainObject(data.counts) || !isPosInt(data.counts.human) || !isPosInt(data.counts.ai)) {
    problems.push("counts.human and counts.ai must be positive integers")
  }

  if (!isPlainObject(data.totals)) {
    problems.push("totals object missing")
  } else {
    const requiredTotals = [
      "ai2GramTotal",
      "ai3GramTotal",
      "aiNGramTotal",
      "human2GramTotal",
      "human3GramTotal",
      "humanNGramTotal",
      "aiPunctTotal",
      "humanPunctTotal",
    ]
    for (const k of requiredTotals) {
      if (!isPosInt(data.totals[k])) problems.push(`totals.${k} must be a positive integer`)
    }
    if (
      isPosInt(data.totals.ai2GramTotal) &&
      isPosInt(data.totals.ai3GramTotal) &&
      data.totals.ai2GramTotal + data.totals.ai3GramTotal !== data.totals.aiNGramTotal
    ) {
      problems.push("totals.aiNGramTotal must equal ai2GramTotal + ai3GramTotal")
    }
    if (
      isPosInt(data.totals.human2GramTotal) &&
      isPosInt(data.totals.human3GramTotal) &&
      data.totals.human2GramTotal + data.totals.human3GramTotal !== data.totals.humanNGramTotal
    ) {
      problems.push("totals.humanNGramTotal must equal human2GramTotal + human3GramTotal")
    }
  }

  if (!isPlainObject(data.punctuation)) {
    problems.push("punctuation object missing")
  } else {
    for (const layer of ["ai", "human"]) {
      const p = data.punctuation[layer]
      if (!isPlainObject(p) || !isPosInt(p.total) || !isPlainObject(p.counts) || !isPlainObject(p.fingerprint)) {
        problems.push(`punctuation.${layer} invalid structure`)
        continue
      }
      const countKeys = Object.keys(p.counts)
      if (countKeys.length === 0) problems.push(`punctuation.${layer}.counts empty`)
      for (const ch of countKeys) {
        if (ch.length !== 1 || !PUNCTUATION_CHARS.includes(ch)) {
          problems.push(`punctuation.${layer}.counts invalid key length/char`)
          break
        }
        if (!isPosInt(p.counts[ch])) {
          problems.push(`punctuation.${layer}.counts value must be positive integer`)
          break
        }
        const ratio = p.fingerprint[ch]
        if (typeof ratio !== "number" || !(ratio > 0 && ratio <= 1)) {
          problems.push(`punctuation.${layer}.fingerprint ratio out of (0,1]`)
          break
        }
      }
    }
  }

  if (!isPlainObject(data.ngrams)) {
    problems.push("ngrams object missing")
  } else {
    const specs = [
      ["ai2", 2, CJK_2GRAM_RE],
      ["ai3", 3, CJK_3GRAM_RE],
      ["human2", 2, CJK_2GRAM_RE],
      ["human3", 3, CJK_3GRAM_RE],
    ]
    for (const [tableName, expectedLen, re] of specs) {
      const table = data.ngrams[tableName]
      if (!isPlainObject(table)) {
        problems.push(`ngrams.${tableName} missing or not an object`)
        continue
      }
      const keys = Object.keys(table)
      if (keys.length === 0) {
        problems.push(`ngrams.${tableName} is empty`)
        continue
      }
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]
        if (k.length !== expectedLen || k.length > MAX_NGRAM_KEY_LENGTH || !re.test(k)) {
          problems.push(`ngrams.${tableName} invalid key length/charset at index ${i} (len=${k.length})`)
          break
        }
        const c = table[k]
        if (!isPosInt(c) || c < 2) {
          problems.push(`ngrams.${tableName} count must be integer >= 2 (no hapax legomena)`)
          break
        }
        if (i > 0 && lexCompare(keys[i - 1], k) >= 0) {
          problems.push(`ngrams.${tableName} keys must be sorted deterministically`)
          break
        }
      }
    }
  }

  return { ok: problems.length === 0, problems, byteSize }
}

function generate() {
  const { corpusRoot, outputPath } = getPaths()
  if (!existsSync(corpusRoot)) {
    console.log(`[calibrated-index] corpus tree missing: ${corpusRoot}`)
    console.log("[calibrated-index] standalone CI environment: keep committed artifact and skip generation")
    return 0
  }
  const { artifact, rawJson } = buildCalibratedIndex(corpusRoot)
  writeFileSync(outputPath, rawJson, "utf8")
  const bytes = Buffer.byteLength(rawJson, "utf8")
  const kb = (bytes / 1024).toFixed(1)
  console.log(
    `[calibrated-index] generated ${outputPath} (${kb}KB, ${bytes} bytes | human=${artifact.counts.human}, ai=${artifact.counts.ai}, batches=${artifact.indexedBatches.length}, digest=${artifact.corpusDigest.slice(0, 19)})`,
  )
  return 0
}

function check() {
  const { corpusRoot, outputPath } = getPaths()
  if (!existsSync(outputPath)) {
    console.error(`[calibrated-index] --check FAIL: artifact missing at ${outputPath}`)
    return 1
  }
  const existingRaw = readFileSync(outputPath, "utf8")
  let existingParsed
  try {
    existingParsed = JSON.parse(existingRaw)
  } catch (err) {
    console.error(
      `[calibrated-index] --check FAIL: invalid JSON (${err instanceof Error ? err.message : String(err)})`,
    )
    return 1
  }
  const staticCheck = validateCalibratedIndexArtifact(existingParsed, existingRaw)
  if (!staticCheck.ok) {
    console.error(`[calibrated-index] --check FAIL: ${staticCheck.problems.join(" | ")}`)
    return 1
  }

  if (!existsSync(corpusRoot)) {
    console.log(
      `[calibrated-index] --check PASS (standalone CI, no corpus tree): schemaVersion=${existingParsed.schemaVersion} human=${existingParsed.counts.human} ai=${existingParsed.counts.ai} bytes=${staticCheck.byteSize}`,
    )
    return 0
  }

  const { artifact, rawJson } = buildCalibratedIndex(corpusRoot)
  if (existingRaw !== rawJson) {
    console.error(
      "[calibrated-index] --check FAIL: byte drift detected; rerun node scripts/generate-anti-ai-calibrated-index.mjs",
    )
    return 1
  }
  console.log(
    `[calibrated-index] --check PASS: byte-identical (${staticCheck.byteSize} bytes | human=${artifact.counts.human}, ai=${artifact.counts.ai}, batches=${artifact.indexedBatches.length}, digest=${artifact.corpusDigest.slice(0, 19)})`,
  )
  return 0
}

export function main(argv = process.argv.slice(2)) {
  if (argv.includes("--check")) return check()
  return generate()
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(main())
}
