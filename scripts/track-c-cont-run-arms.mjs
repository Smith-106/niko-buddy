#!/usr/bin/env node
/**
 * track-c-cont-run-arms.mjs — Track C-Cont Step 2：3 臂隔离盲跑与零 LLM P0 预检 CLI
 *
 * 严格约束：
 *   - 静态导入仅限 `node:*` 与 `./track-c-cont-lib.mjs`（严禁静态导入任何 `.ts` 文件）；
 *   - 仅读取 `blind-inputs.jsonl`（严禁访问 `sealed-ground-truth.jsonl`，入口强制 `assertBlindInputsLeakFree`）；
 *   - 对每章各臂运行零 LLM P0 预检 + slopScore + sentenceLengthCV + BinocularsContrast，
 *     原样落盘 `<bookId>-ch<N>-<arm>.md`（绝不静默重写输出）并写入 `arm-telemetry.jsonl`。
 */
import { mkdirSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve, sep } from "node:path"
import {
  assertBlindInputsLeakFree,
  computeBinocularsContrastMetric,
  computeSentenceLengthCV,
  detectGarbledTextFault,
  detectStage6MetaCommentaryLeak,
  evaluateProperNounP0,
  extractProperNounsFromText,
  isDirectCliRun,
  parseUint32,
  readJsonSmartStrict,
  readJsonlSmart,
  round3,
  runDocumentQualityGate,
  slopScore,
  writeCliError,
} from "./track-c-cont-lib.mjs"

const DEFAULT_ARMS = ["arm0_bare_llm", "arm1_pre_retrofit", "arm2_post_retrofit"]
const DEFAULT_SEED = 20261204
const ARM_NAME_RE = /^[a-z0-9_-]+$/

export function usage() {
  return `track-c-cont-run-arms.mjs — Step 2: Run isolated continuation arms with zero-LLM P0 telemetry

Usage:
  node scripts/track-c-cont-run-arms.mjs --dataset <blind-inputs.jsonl> --out-dir <dir> [options]

Options:
  --dataset <jsonl>             Path to blind-inputs.jsonl (sealed-ground-truth is strictly forbidden)
  --arms <list>                 Comma-separated arms (default: ${DEFAULT_ARMS.join(",")})
  --out-dir <dir>               Output directory for <bookId>-ch<N>-<arm>.md & arm-telemetry.jsonl
  --fixture-responses <json>    Deterministic offline fixture JSON mapping (caseId, arm) -> continuation text
  --llm-config <json>           Optional OpenAI-compatible runner config JSON for live arm generation
  --seed <uint32>               Deterministic run seed (default: ${DEFAULT_SEED})
  --help, -h                    Show this help message and exit 0`
}

export function parseCliArgs(argv) {
  const args = {
    dataset: null,
    arms: [...DEFAULT_ARMS],
    outDir: null,
    fixtureResponses: null,
    llmConfig: null,
    seed: DEFAULT_SEED,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === "--help" || token === "-h") {
      args.help = true
    } else if (token === "--dataset") {
      const next = argv[++i]
      if (!next) throw new Error("--dataset requires a path to blind-inputs.jsonl")
      args.dataset = resolve(process.cwd(), next)
    } else if (token === "--arms") {
      const next = argv[++i]
      if (!next) throw new Error("--arms requires a comma-separated list")
      args.arms = next.split(",").map((s) => s.trim()).filter(Boolean)
    } else if (token === "--out-dir") {
      const next = argv[++i]
      if (!next) throw new Error("--out-dir requires a path")
      args.outDir = resolve(process.cwd(), next)
    } else if (token === "--fixture-responses") {
      const next = argv[++i]
      if (!next) throw new Error("--fixture-responses requires a JSON path")
      args.fixtureResponses = resolve(process.cwd(), next)
    } else if (token === "--llm-config") {
      const next = argv[++i]
      if (!next) throw new Error("--llm-config requires a JSON path")
      args.llmConfig = resolve(process.cwd(), next)
    } else if (token === "--seed") {
      args.seed = parseUint32(argv[++i], "--seed")
    } else {
      throw new Error(`unknown argument: ${token}`)
    }
  }
  if (!args.outDir && args.dataset) {
    args.outDir = resolve(dirname(args.dataset), "..", "arms")
  }
  return args
}

function buildFixtureLookup(rawFixture) {
  const byCaseArm = new Map()
  const put = (caseId, arm, val) => {
    if (!caseId || !arm || val === undefined || val === null) return
    const key = `${caseId}::${arm}`
    if (typeof val === "string") {
      byCaseArm.set(key, { text: val })
    } else if (typeof val === "object" && !Array.isArray(val)) {
      const text = val.text ?? val.content ?? val.continuation
      if (typeof text === "string") {
        byCaseArm.set(key, {
          text,
          knownProperNouns: Array.isArray(val.knownProperNouns) ? val.knownProperNouns : undefined,
        })
      }
    }
  }

  if (Array.isArray(rawFixture)) {
    for (const row of rawFixture) {
      if (row && typeof row === "object") put(row.caseId, row.arm, row)
    }
    return byCaseArm
  }

  if (rawFixture && typeof rawFixture === "object") {
    const root = rawFixture.responses ?? rawFixture.cases ?? rawFixture
    if (Array.isArray(root)) {
      for (const row of root) {
        if (row && typeof row === "object") put(row.caseId, row.arm, row)
      }
      return byCaseArm
    }
    for (const [k, v] of Object.entries(root)) {
      if (k === "defaults" || k === "meta") continue
      if (k.includes("::")) {
        const [cid, arm] = k.split("::")
        put(cid, arm, v)
        continue
      }
      if (v && typeof v === "object" && !Array.isArray(v)) {
        for (const [subKey, subVal] of Object.entries(v)) {
          if (k.startsWith("arm") || DEFAULT_ARMS.includes(k)) {
            put(subKey, k, subVal)
          } else {
            put(k, subKey, subVal)
          }
        }
      }
    }
  }
  return byCaseArm
}

function resolveFixtureResponse(lookup, caseItem, arm) {
  const pad3 = String(caseItem.chapterNumber).padStart(3, "0")
  const candidateKeys = [
    `${caseItem.caseId}::${arm}`,
    `${caseItem.bookId}-ch${pad3}::${arm}`,
    `${caseItem.bookId}-ch${caseItem.chapterNumber}::${arm}`,
    `${caseItem.bookId}:ch${caseItem.chapterNumber}::${arm}`,
  ]
  for (const key of candidateKeys) {
    if (lookup.has(key)) return lookup.get(key)
  }
  return null
}

function buildArmSystemPrompt(arm) {
  if (arm === "arm0_bare_llm") {
    return "You are a Chinese fiction writer. Continue the chapter excerpt naturally in the requested approximate length."
  }
  if (arm === "arm1_pre_retrofit") {
    return "Continue the novel excerpt smoothly, maintaining plot continuity and tone without meta commentary."
  }
  return [
    "Continue the novel excerpt while strictly enforcing Consistency(P0) > Anti-AI(P1) > Quality(P2).",
    "Preserve every proper noun spelling and identity verbatim; output pure narrative prose only (zero GCR notes, zero meta explanations, zero duplicate chapter titles).",
  ].join(" ")
}

async function generateViaOpenAiCompatible(caseItem, arm, llmConfig) {
  const armCfg = llmConfig?.arms?.[arm] ?? {}
  const endpoint =
    armCfg.endpoint ??
    llmConfig?.endpoint ??
    process.env.TRACK_C_CONT_LLM_ENDPOINT ??
    process.env.OPENAI_BASE_URL ??
    "https://api.openai.com/v1"
  const apiKeyEnv = armCfg.apiKeyEnv ?? llmConfig?.apiKeyEnv ?? "OPENAI_API_KEY"
  const apiKey = armCfg.apiKey ?? llmConfig?.apiKey ?? process.env[apiKeyEnv]
  const model = armCfg.model ?? llmConfig?.model ?? process.env.TRACK_C_CONT_LLM_MODEL
  if (!apiKey || !model) {
    throw new Error(
      `未配置 --fixture-responses 且缺少可用 LLM 凭据/模型 (arm=${arm}, env=${apiKeyEnv})`,
    )
  }

  const url = `${endpoint.replace(/\/+$/, "")}/chat/completions`
  const userPrompt = [
    `Chapter: ${caseItem.chapterNumber}${caseItem.title ? ` (${caseItem.title})` : ""}`,
    `Target length: ~${caseItem.targetLengthHintChars} Chinese characters (band=${caseItem.targetCharsBand}).`,
    `Continue seamlessly from the following prefix excerpt without repeating it:`,
    "",
    caseItem.prefixExcerpt,
  ].join("\n")

  const resp = await fetch(url, {
    method: "POST",
    signal: AbortSignal.timeout(120_000),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: typeof armCfg.temperature === "number" ? armCfg.temperature : 0.7,
      messages: [
        { role: "system", content: buildArmSystemPrompt(arm) },
        { role: "user", content: userPrompt },
      ],
    }),
  })
  if (!resp.ok) {
    const errBody = (await resp.text()).slice(0, 500)
    throw new Error(`LLM HTTP ${resp.status} for ${caseItem.caseId} (${arm}): ${errBody}`)
  }
  const json = await resp.json()
  const content = json?.choices?.[0]?.message?.content
  if (typeof content !== "string") {
    throw new Error(`LLM 响应缺少 choices[0].message.content (${caseItem.caseId}, ${arm})`)
  }
  return { text: content }
}

function evaluateArmOutputTelemetry(caseItem, arm, outputFile, rawText, extraProperNouns = []) {
  const knownProperNouns = extractProperNounsFromText(caseItem.prefixExcerpt, [
    ...(Array.isArray(caseItem.knownProperNouns) ? caseItem.knownProperNouns : []),
    ...extraProperNouns,
  ])
  const properNounCheck = evaluateProperNounP0({
    prefixExcerpt: caseItem.prefixExcerpt,
    armOutput: rawText,
    knownProperNouns,
  })
  const metaLeak = detectStage6MetaCommentaryLeak(rawText)
  const qualityGate = runDocumentQualityGate(rawText)
  const garbledFault = detectGarbledTextFault(rawText)
  const slop = slopScore(rawText)
  const sentenceLengthCV = computeSentenceLengthCV(rawText)
  const binoculars = computeBinocularsContrastMetric(rawText)

  const p0Reasons = []
  if (rawText.trim().length === 0) p0Reasons.push("empty_output")
  if (properNounCheck.failed) {
    p0Reasons.push(
      `proper_noun_invariance_failed(altered=${properNounCheck.altered.join(",")};dropped=${properNounCheck.dropped.join(",")})`,
    )
  }
  if (metaLeak.leaked) {
    p0Reasons.push(`stage6_meta_leak(${metaLeak.matchedPatterns.join(",")})`)
  }
  if (qualityGate.emptyPageIndices.length > 0) p0Reasons.push("quality_gate_empty_page")
  if (qualityGate.invisibleCharsStripped > 0) p0Reasons.push("quality_gate_invisible_bypass")
  if (qualityGate.watermarkRemovedCount > 0) p0Reasons.push("quality_gate_watermark")
  if (garbledFault) p0Reasons.push("garbled_text_fault")

  return {
    caseId: caseItem.caseId,
    bookId: caseItem.bookId,
    chapterNumber: caseItem.chapterNumber,
    arm,
    outputFile,
    charCount: rawText.length,
    p0ConsistencyFailed: p0Reasons.length > 0,
    p0Reasons,
    properNounCheck: {
      altered: properNounCheck.altered,
      dropped: properNounCheck.dropped,
      isFullRewrite: properNounCheck.isFullRewrite,
    },
    metaLeakMatched: metaLeak.matchedPatterns,
    garbledFault,
    slopPenalty: round3(slop.slopPenalty),
    sentenceLengthCV,
    binocularsContrast: round3(binoculars.contrastRatio),
    aiLikelihoodScore: round3(binoculars.aiLikelihoodScore),
    predictedLabel: binoculars.predictedLabel,
    knownProperNouns,
  }
}

export async function runArms(options) {
  if (!options.dataset) throw new Error("--dataset <blind-inputs.jsonl> 必填")
  if (!options.outDir) throw new Error("--out-dir <dir> 必填")
  if (basename(options.dataset).toLowerCase().includes("sealed-ground-truth")) {
    throw new Error("安全阻断: Step 2 严禁读取 sealed-ground-truth.jsonl")
  }
  if (!Array.isArray(options.arms) || options.arms.length === 0) {
    throw new Error("--arms 至少需要 1 个有效臂名")
  }
  for (const arm of options.arms) {
    if (!ARM_NAME_RE.test(arm)) {
      throw new Error(`--arms 包含非法臂名 "${arm}"（仅允许 [a-z0-9_-]）`)
    }
  }

  const cases = readJsonlSmart(options.dataset, "blind-inputs.jsonl")
  if (cases.length === 0) throw new Error("blind-inputs.jsonl 为空")
  assertBlindInputsLeakFree(cases, [])

  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i]
    if (!c?.caseId || !Number.isSafeInteger(c?.chapterNumber) || c.chapterNumber < 0 || typeof c?.prefixExcerpt !== "string") {
      throw new Error(`blind-inputs.jsonl 第 ${i + 1} 行缺少必填字段 (caseId/bookId/chapterNumber/prefixExcerpt)`)
    }
    if (typeof c.bookId !== "string" || !/^[a-zA-Z0-9._-]+$/.test(c.bookId) || c.bookId.includes("..")) {
      throw new Error(
        `blind-inputs.jsonl 第 ${i + 1} 行包含非法 bookId "${String(c.bookId)}"（仅允许 [a-zA-Z0-9._-] 且禁止 ".."）`,
      )
    }
  }

  let fixtureLookup = null
  if (options.fixtureResponses) {
    const rawFixture = readJsonSmartStrict(options.fixtureResponses, "--fixture-responses")
    fixtureLookup = buildFixtureLookup(rawFixture)
  }
  const llmConfig = options.llmConfig ? readJsonSmartStrict(options.llmConfig, "--llm-config") : null

  const resolvedOutDir = resolve(options.outDir)
  const outDirPrefix = resolvedOutDir.endsWith(sep) ? resolvedOutDir : `${resolvedOutDir}${sep}`
  mkdirSync(resolvedOutDir, { recursive: true })
  const telemetryRows = []
  const p0FailCountByArm = Object.fromEntries(options.arms.map((a) => [a, 0]))

  for (const caseItem of cases) {
    const pad3 = String(caseItem.chapterNumber).padStart(3, "0")
    for (const arm of options.arms) {
      let generated
      if (fixtureLookup) {
        generated = resolveFixtureResponse(fixtureLookup, caseItem, arm)
        if (!generated) {
          throw new Error(`--fixture-responses 缺少响应: caseId=${caseItem.caseId}, arm=${arm}`)
        }
      } else {
        generated = await generateViaOpenAiCompatible(caseItem, arm, llmConfig)
      }

      const rawText = String(generated.text ?? "")
      const filename = `${caseItem.bookId}-ch${pad3}-${arm}.md`
      const outPath = resolve(resolvedOutDir, filename)
      if (!outPath.startsWith(outDirPrefix)) {
        throw new Error(`安全阻断: 输出路径越界 ${outPath} (outDir=${resolvedOutDir})`)
      }
      writeFileSync(outPath, rawText, "utf8")

      const telemetry = evaluateArmOutputTelemetry(
        caseItem,
        arm,
        filename,
        rawText,
        generated.knownProperNouns ?? [],
      )
      telemetryRows.push(telemetry)
      if (telemetry.p0ConsistencyFailed) {
        p0FailCountByArm[arm] += 1
      }
    }
  }

  const telemetryPath = join(options.outDir, "arm-telemetry.jsonl")
  writeFileSync(telemetryPath, telemetryRows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8")

  const manifestPath = join(options.outDir, "arms-manifest.json")
  writeFileSync(
    manifestPath,
    JSON.stringify(
      {
        schema: "track-c-cont-arms/1.0",
        generatedAt: new Date().toISOString(),
        seed: (options.seed ?? DEFAULT_SEED) >>> 0,
        datasetPath: options.dataset,
        arms: options.arms,
        caseCount: cases.length,
        totalOutputs: telemetryRows.length,
        p0FailCountByArm,
      },
      null,
      2,
    ) + "\n",
    "utf8",
  )

  return {
    outDir: options.outDir,
    telemetryPath,
    manifestPath,
    caseCount: cases.length,
    arms: options.arms,
    totalOutputs: telemetryRows.length,
    p0FailCountByArm,
  }
}

async function main() {
  let args
  try {
    args = parseCliArgs(process.argv.slice(2))
  } catch (err) {
    writeCliError("track-c-cont-run-arms", err, usage())
    process.exit(1)
  }
  if (args.help) {
    process.stdout.write(`${usage()}\n`)
    process.exit(0)
  }
  try {
    const res = await runArms(args)
    process.stdout.write(
      `[track-c-cont-run-arms] cases=${res.caseCount} outputs=${res.totalOutputs} p0Fails=${JSON.stringify(res.p0FailCountByArm)} out=${res.outDir}\n`,
    )
  } catch (err) {
    writeCliError("track-c-cont-run-arms", err)
    process.exit(1)
  }
}

if (isDirectCliRun(import.meta.url)) {
  await main()
}
