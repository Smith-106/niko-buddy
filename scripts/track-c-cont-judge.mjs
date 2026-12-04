#!/usr/bin/env node
/**
 * track-c-cont-judge.mjs — Track C-Cont Step 4：异源多判官盲评（禁生成同族自评）CLI
 *
 * 严格约束：
 *   - 静态导入仅限 `node:*` 与 `./track-c-cont-lib.mjs`（严禁静态导入任何 `.ts` 文件）；
 *   - 强制校验 `--judges-config` 至少包含 2 个（推荐 3 个）异源模型家族，
 *     且严格拒绝任何 `judge.family === generatorFamily`（大小写无关 trim 规范化，fail-closed exit 1）；
 *   - 省略 `--secret-mapping` / `--telemetry` 时默认按 `--judging-dir` 相对路径解析为：
 *     `resolve(judgingDir, "..", "secret-mapping.json")` 与
 *     `resolve(judgingDir, "..", "..", "arms", "arm-telemetry.jsonl")`；
 *   - 保留 `judge-{N}-pairs.json` / `pair-index.json` 共享交接契约字段，产出
 *     `judge-{N}-scores.json`、`judge-{N}-preferences.json` 与 `scorer-ballots.json`。
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import {
  buildSecretItemLookup,
  evaluateMultiScorerDataset,
  isDirectCliRun,
  parseUint32,
  readJsonSmartStrict,
  readJsonlSmart,
  resolveTelemetryP0FailedIds,
  round3,
  writeCliError,
} from "./track-c-cont-lib.mjs"

const DEFAULT_SEED = 20261204
const SIX_DIMS = ["thrill", "arc_consistency", "hook_strength", "salient_detail", "rhythm", "immersion"]

export function usage() {
  return `track-c-cont-judge.mjs — Step 4: Heterogeneous multi-judge blind evaluation (zero self-judging)

Usage:
  node scripts/track-c-cont-judge.mjs --judging-dir <dir> --judges-config <json> --generator-family <family> [options]

Options:
  --judging-dir <dir>        Directory containing judge-{N}-{pool,pairs}.json
  --judges-config <json>     JSON config listing heterogeneous judges (>=2 unique families)
  --generator-family <name>  Generator model family (any matching judge.family is rejected exit 1)
  --out-dir <dir>            Output directory for judge-{N}-{scores,preferences}.json & scorer-ballots.json (default: --judging-dir)
  --secret-mapping <json>    Optional secret-mapping.json (default: resolve(judgingDir, "..", "secret-mapping.json"))
  --telemetry <jsonl>        Optional arm-telemetry.jsonl (default: resolve(judgingDir, "..", "..", "arms", "arm-telemetry.jsonl"))
  --pair-index <json>        Optional pair-index.json (default: resolve(judgingDir, "..", "pair-index.json"))
  --fixture-ballots <json>   Optional deterministic offline judge ballots fixture JSON
  --seed <uint32>            Deterministic seed (default: ${DEFAULT_SEED})
  --help, -h                 Show this help message and exit 0`
}

export function parseCliArgs(argv) {
  const args = {
    judgingDir: null,
    judgesConfig: null,
    generatorFamily: null,
    outDir: null,
    secretMapping: null,
    telemetry: null,
    pairIndex: null,
    fixtureBallots: null,
    seed: DEFAULT_SEED,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === "--help" || token === "-h") {
      args.help = true
    } else if (token === "--judging-dir") {
      const next = argv[++i]
      if (!next) throw new Error("--judging-dir requires a directory path")
      args.judgingDir = resolve(process.cwd(), next)
    } else if (token === "--judges-config") {
      const next = argv[++i]
      if (!next) throw new Error("--judges-config requires a JSON path")
      args.judgesConfig = resolve(process.cwd(), next)
    } else if (token === "--generator-family") {
      const next = argv[++i]
      if (!next) throw new Error("--generator-family requires a model family string")
      args.generatorFamily = next
    } else if (token === "--out-dir") {
      const next = argv[++i]
      if (!next) throw new Error("--out-dir requires a directory path")
      args.outDir = resolve(process.cwd(), next)
    } else if (token === "--secret-mapping") {
      const next = argv[++i]
      if (!next) throw new Error("--secret-mapping requires a JSON path")
      args.secretMapping = resolve(process.cwd(), next)
    } else if (token === "--telemetry") {
      const next = argv[++i]
      if (!next) throw new Error("--telemetry requires a JSONL path")
      args.telemetry = resolve(process.cwd(), next)
    } else if (token === "--pair-index") {
      const next = argv[++i]
      if (!next) throw new Error("--pair-index requires a JSON path")
      args.pairIndex = resolve(process.cwd(), next)
    } else if (token === "--fixture-ballots") {
      const next = argv[++i]
      if (!next) throw new Error("--fixture-ballots requires a JSON path")
      args.fixtureBallots = resolve(process.cwd(), next)
    } else if (token === "--seed") {
      args.seed = parseUint32(argv[++i], "--seed")
    } else {
      throw new Error(`unknown argument: ${token}`)
    }
  }
  if (!args.outDir && args.judgingDir) {
    args.outDir = args.judgingDir
  }
  return args
}

function normalizeFamily(value) {
  return String(value ?? "").trim().toLowerCase()
}

export function validateHeterogeneousJudges(rawConfig, generatorFamily) {
  const genFam = normalizeFamily(generatorFamily)
  if (!genFam) {
    throw new Error("--generator-family 必填（用于拦截同族模型自评）")
  }
  const list = Array.isArray(rawConfig) ? rawConfig : rawConfig?.judges
  if (!Array.isArray(list) || list.length < 2) {
    throw new Error("Fail-closed: --judges-config 必须包含至少 2 个判官配置")
  }

  const normalized = []
  const uniqueFamilies = new Set()
  for (let i = 0; i < list.length; i += 1) {
    const j = list[i]
    if (!j || typeof j !== "object") {
      throw new Error(`Fail-closed: --judges-config[${i}] 非对象`)
    }
    const judgeId = String(j.judgeId ?? j.id ?? `J${i + 1}`).trim()
    const fam = normalizeFamily(j.family)
    if (!fam) {
      throw new Error(`Fail-closed: 判官 ${judgeId} 缺少必填字段 family`)
    }
    if (fam === genFam) {
      throw new Error(
        `Fail-closed: 禁止同族自评 — 判官 ${judgeId} 的模型家族 "${j.family}" 与 --generator-family "${generatorFamily}" 相同`,
      )
    }
    uniqueFamilies.add(fam)
    normalized.push({
      ...j,
      judgeId,
      family: String(j.family).trim(),
      normalizedFamily: fam,
      model: String(j.model ?? j.family).trim(),
    })
  }

  if (uniqueFamilies.size < 2) {
    throw new Error(
      `Fail-closed: 异源模型家族数不足 2 个（当前仅有 [${[...uniqueFamilies].join(", ")}]）`,
    )
  }
  return normalized
}

function discoverJudgeFiles(judgingDir) {
  if (!existsSync(judgingDir)) {
    throw new Error(`--judging-dir 目录不存在: ${judgingDir}`)
  }
  const files = readdirSync(judgingDir)
  const poolMap = new Map()
  const pairMap = new Map()
  for (const f of files) {
    const pm = f.match(/^judge-(\d+)-pool\.json$/)
    if (pm) poolMap.set(Number(pm[1]), f)
    const prm = f.match(/^judge-(\d+)-pairs\.json$/)
    if (prm) pairMap.set(Number(prm[1]), f)
  }
  const nums = [...new Set([...poolMap.keys(), ...pairMap.keys()])].sort((a, b) => a - b)
  if (nums.length === 0) {
    throw new Error(`--judging-dir 中未找到 judge-{N}-pool.json / judge-{N}-pairs.json: ${judgingDir}`)
  }
  const entries = []
  for (const num of nums) {
    const poolFile = poolMap.get(num)
    const pairsFile = pairMap.get(num)
    if (!poolFile || !pairsFile) {
      throw new Error(`judge-${num} 缺少 pool 或 pairs 文件`)
    }
    entries.push({ num, judgeId: `J${num}`, poolFile, pairsFile })
  }
  return entries
}

function loadTelemetryP0Set(telemetryPath, secretMappingPath, explicitTelemetry, explicitMapping) {
  let secretItems = []
  if (explicitMapping) {
    const doc = readJsonSmartStrict(secretMappingPath, "--secret-mapping")
    secretItems = Array.isArray(doc) ? doc : doc?.items ?? []
  } else if (existsSync(secretMappingPath)) {
    const doc = readJsonSmartStrict(secretMappingPath, "secret-mapping.json")
    secretItems = Array.isArray(doc) ? doc : doc?.items ?? []
  }

  const { idToSecret } = buildSecretItemLookup(secretItems)

  let telemetryRows = []
  if (explicitTelemetry) {
    telemetryRows = readJsonlSmart(telemetryPath, "--telemetry")
  } else if (existsSync(telemetryPath)) {
    telemetryRows = readJsonlSmart(telemetryPath, "arm-telemetry.jsonl")
  }

  const p0FailedBlindIds = resolveTelemetryP0FailedIds(secretItems, telemetryRows)
  return { idToSecret, p0FailedBlindIds }
}

function assertFiniteScore(val, context) {
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new Error(`Fail-closed: ${context} 含非有限或缺失分数 (${String(val)})`)
  }
  return round3(val)
}

function normalizeSixDimScores(rawEntry, context) {
  const src = rawEntry?.scores && typeof rawEntry.scores === "object" ? rawEntry.scores : rawEntry
  if (!src || typeof src !== "object") {
    throw new Error(`Fail-closed: ${context} scores 缺失`)
  }
  const out = {}
  const fallbacks = {
    rhythm: src.rhythm ?? src.pacing,
    hook_strength: src.hook_strength ?? src.hook,
    arc_consistency: src.arc_consistency ?? src.character,
  }
  for (const dim of SIX_DIMS) {
    const val = src[dim] ?? fallbacks[dim]
    out[dim] = assertFiniteScore(val, `${context}.${dim}`)
  }
  out.overall = assertFiniteScore(src.overall, `${context}.overall`)
  if (Object.prototype.hasOwnProperty.call(src, "conflict") && src.conflict !== undefined) {
    out.conflict = assertFiniteScore(src.conflict, `${context}.conflict`)
  }
  if (Object.prototype.hasOwnProperty.call(src, "continuity") && src.continuity !== undefined) {
    out.continuity = assertFiniteScore(src.continuity, `${context}.continuity`)
  }
  return out
}

function pickJudgeFixtureSection(rawFixture, judgeCfg, judgeNum) {
  if (!rawFixture || typeof rawFixture !== "object") return null
  if (Array.isArray(rawFixture)) {
    return rawFixture.find((r) => r?.judgeId === judgeCfg.judgeId || r?.judgeId === `J${judgeNum}`) ?? null
  }
  const container = rawFixture.judges ?? rawFixture
  if (Array.isArray(container)) {
    return container.find((r) => r?.judgeId === judgeCfg.judgeId || r?.judgeId === `J${judgeNum}`) ?? container[judgeNum - 1] ?? null
  }
  return (
    container[judgeCfg.judgeId] ??
    container[`J${judgeNum}`] ??
    container[`judge-${judgeNum}`] ??
    container[judgeCfg.family] ??
    null
  )
}

function resolveFixtureScoreForItem(section, item, idToSecret) {
  const scoresSrc = section?.scores
  if (Array.isArray(scoresSrc)) {
    const found = scoresSrc.find((r) => r?.id === item.id || r?.chapterId === item.id)
    if (found) return found
  } else if (scoresSrc && typeof scoresSrc === "object") {
    if (scoresSrc[item.id]) return scoresSrc[item.id]
  }

  const secret = idToSecret.get(item.id)
  if (secret) {
    const pad3 = String(secret.chapterIndex).padStart(3, "0")
    const caseArmKeys = [
      `${secret.bookId}:ch${secret.chapterIndex}:${secret.arm}`,
      `${secret.bookId}-ch${pad3}:${secret.arm}`,
      `${secret.bookId}-ch${pad3}-${secret.arm}`,
      secret.arm,
    ]
    const armSources = [section?.byCaseArm, section?.byArm, section?.armScores, scoresSrc]
    for (const src of armSources) {
      if (!src || typeof src !== "object" || Array.isArray(src)) continue
      for (const k of caseArmKeys) {
        if (src[k]) return src[k]
      }
      if (src[`${secret.bookId}-ch${pad3}`]?.[secret.arm]) {
        return src[`${secret.bookId}-ch${pad3}`][secret.arm]
      }
    }
  }
  return null
}

function resolveFixturePreferenceForSlot(section, slot, scoreById, idToSecret) {
  const prefSrc = section?.preferences
  let matched = null
  if (Array.isArray(prefSrc)) {
    matched =
      prefSrc.find((r) => r?.slotId === slot.slotId) ??
      prefSrc.find((r) => r?.pairKey === slot.pairKey && r?.direction === slot.direction) ??
      prefSrc.find((r) => r?.textA_id === slot.textA_id && r?.textB_id === slot.textB_id) ??
      null
  } else if (prefSrc && typeof prefSrc === "object") {
    if (Object.prototype.hasOwnProperty.call(prefSrc, slot.slotId)) {
      matched = prefSrc[slot.slotId]
    } else if (Object.prototype.hasOwnProperty.call(prefSrc, `${slot.textA_id}_vs_${slot.textB_id}`)) {
      matched = prefSrc[`${slot.textA_id}_vs_${slot.textB_id}`]
    }
  }

  if (matched !== null && matched !== undefined) {
    if (typeof matched === "string") return { preference: matched, reason: undefined }
    if (typeof matched === "object") return { preference: matched.preference, reason: matched.reason }
  }

  if (section?.armPreferences && typeof section.armPreferences === "object") {
    const secA = idToSecret.get(slot.textA_id)
    const secB = idToSecret.get(slot.textB_id)
    if (secA && secB) {
      const winnerArm = section.armPreferences[slot.comparison]
      if (winnerArm === secA.arm) return { preference: "A", reason: "fixture_arm_preference" }
      if (winnerArm === secB.arm) return { preference: "B", reason: "fixture_arm_preference" }
      if (winnerArm === "tie") return { preference: "tie", reason: "fixture_arm_preference" }
    }
  }

  if (section?.derivePreferencesFromScores === true) {
    const scoreA = scoreById.get(slot.textA_id)?.scores?.overall
    const scoreB = scoreById.get(slot.textB_id)?.scores?.overall
    if (typeof scoreA === "number" && typeof scoreB === "number") {
      if (scoreA > scoreB) return { preference: "A", reason: "derived_from_scores" }
      if (scoreB > scoreA) return { preference: "B", reason: "derived_from_scores" }
      return { preference: "tie", reason: "derived_from_scores" }
    }
  }

  return null
}

async function callLiveJudgeJson(judgeCfg, messages) {
  const endpoint = judgeCfg.endpoint ?? judgeCfg.baseUrl ?? process.env.TRACK_C_CONT_JUDGE_ENDPOINT ?? process.env.OPENAI_BASE_URL
  const apiKeyEnv = judgeCfg.apiKeyEnv ?? "OPENAI_API_KEY"
  const apiKey = judgeCfg.apiKey ?? process.env[apiKeyEnv]
  if (!endpoint || !apiKey) {
    throw new Error(
      `未提供 --fixture-ballots 且判官 ${judgeCfg.judgeId} (${judgeCfg.family}) 缺少 endpoint / ${apiKeyEnv}`,
    )
  }
  const resp = await fetch(`${endpoint.replace(/\/+$/, "")}/chat/completions`, {
    method: "POST",
    signal: AbortSignal.timeout(120_000),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: judgeCfg.model,
      temperature: typeof judgeCfg.temperature === "number" ? judgeCfg.temperature : 0.2,
      response_format: { type: "json_object" },
      messages,
    }),
  })
  if (!resp.ok) {
    const errBody = (await resp.text()).slice(0, 500)
    throw new Error(`判官 ${judgeCfg.judgeId} HTTP ${resp.status}: ${errBody}`)
  }
  const payload = await resp.json()
  const rawContent = payload?.choices?.[0]?.message?.content
  if (typeof rawContent !== "string") {
    throw new Error(`判官 ${judgeCfg.judgeId} 响应缺少 content`)
  }
  return JSON.parse(rawContent)
}

export async function runJudge(options) {
  if (!options.judgingDir) throw new Error("--judging-dir <dir> 必填")
  if (!options.judgesConfig) throw new Error("--judges-config <json> 必填")
  if (!options.generatorFamily) throw new Error("--generator-family <family> 必填")

  const outDir = options.outDir ?? options.judgingDir
  const rawJudgesCfg = readJsonSmartStrict(options.judgesConfig, "--judges-config")
  const judgesCfg = validateHeterogeneousJudges(rawJudgesCfg, options.generatorFamily)
  const judgeFiles = discoverJudgeFiles(options.judgingDir)
  if (judgesCfg.length < judgeFiles.length) {
    throw new Error(
      `Fail-closed: --judges-config 判官数 (${judgesCfg.length}) 少于 --judging-dir 判官池数 (${judgeFiles.length})`,
    )
  }

  const secretMappingPath = options.secretMapping ?? resolve(options.judgingDir, "..", "secret-mapping.json")
  const telemetryPath = options.telemetry ?? resolve(options.judgingDir, "..", "..", "arms", "arm-telemetry.jsonl")
  const pairIndexPath = options.pairIndex ?? resolve(options.judgingDir, "..", "pair-index.json")

  const { idToSecret, p0FailedBlindIds } = loadTelemetryP0Set(
    telemetryPath,
    secretMappingPath,
    Boolean(options.telemetry),
    Boolean(options.secretMapping),
  )

  const pairByKey = new Map()
  if (options.pairIndex || existsSync(pairIndexPath)) {
    const pairDoc = readJsonSmartStrict(pairIndexPath, "pair-index.json")
    const pairs = Array.isArray(pairDoc) ? pairDoc : pairDoc?.pairs ?? []
    for (const p of pairs) {
      if (p?.pairKey) pairByKey.set(p.pairKey, p)
    }
  }

  const fixtureDoc = options.fixtureBallots
    ? readJsonSmartStrict(options.fixtureBallots, "--fixture-ballots")
    : null

  mkdirSync(outDir, { recursive: true })
  const allScorerBallots = []
  const judgeSummaries = []

  for (let i = 0; i < judgeFiles.length; i += 1) {
    const jf = judgeFiles[i]
    const judgeCfg = judgesCfg[i]
    const poolDoc = readJsonSmartStrict(join(options.judgingDir, jf.poolFile), jf.poolFile)
    const pairsDoc = readJsonSmartStrict(join(options.judgingDir, jf.pairsFile), jf.pairsFile)
    const poolItems = Array.isArray(poolDoc) ? poolDoc : poolDoc?.items ?? []
    const pairSlots = Array.isArray(pairsDoc) ? pairsDoc : pairsDoc?.pairs ?? []
    if (!Array.isArray(poolItems) || poolItems.length === 0) {
      throw new Error(`Fail-closed: ${jf.poolFile} items 为空`)
    }
    if (!Array.isArray(pairSlots) || pairSlots.length === 0) {
      throw new Error(`Fail-closed: ${jf.pairsFile} pairs 为空`)
    }

    const poolTextById = new Map()
    for (const item of poolItems) poolTextById.set(item.id, item.text)

    const fixtureSection = fixtureDoc ? pickJudgeFixtureSection(fixtureDoc, judgeCfg, jf.num) : null
    if (fixtureDoc && !fixtureSection) {
      throw new Error(`--fixture-ballots 缺少判官 ${jf.judgeId} 配置`)
    }

    const judgeScoresOut = []
    const scoreById = new Map()

    for (const item of poolItems) {
      let rawEntry
      if (fixtureSection) {
        rawEntry = resolveFixtureScoreForItem(fixtureSection, item, idToSecret)
        if (!rawEntry) {
          throw new Error(`--fixture-ballots 缺少 ${jf.judgeId} 对样本 ${item.id} 的评分`)
        }
      } else {
        rawEntry = await callLiveJudgeJson(judgeCfg, [
          {
            role: "system",
            content:
              "You are an impartial literary fiction evaluator. Score the blind chapter excerpt on 0-10 across thrill, arc_consistency, hook_strength, salient_detail, rhythm, immersion, overall, and flag p0ConsistencyFailed (boolean). Return JSON only.",
          },
          { role: "user", content: `Blind Sample ID: ${item.id}\n\n${item.text}` },
        ])
      }

      const normalizedScores = normalizeSixDimScores(rawEntry, `${jf.judgeId} ${item.id}`)
      const p0Flag = Boolean(rawEntry?.p0ConsistencyFailed === true || p0FailedBlindIds.has(item.id))
      const reason = typeof rawEntry?.reason === "string" ? rawEntry.reason : undefined
      const record = {
        id: item.id,
        p0ConsistencyFailed: p0Flag,
        scores: normalizedScores,
        ...(reason ? { reason } : {}),
      }
      judgeScoresOut.push(record)
      scoreById.set(item.id, record)

      const ballotScores = {
        overall: normalizedScores.overall,
        thrill: normalizedScores.thrill,
        pacing: normalizedScores.rhythm,
        hook: normalizedScores.hook_strength,
        character: normalizedScores.arc_consistency,
      }
      if (typeof normalizedScores.conflict === "number") ballotScores.conflict = normalizedScores.conflict
      if (typeof normalizedScores.continuity === "number") ballotScores.continuity = normalizedScores.continuity

      allScorerBallots.push({
        chapterId: item.id,
        scorerId: `${jf.judgeId}-${judgeCfg.model}`,
        p0ConsistencyFailed: p0Flag,
        scores: ballotScores,
        ...(reason ? { notes: reason } : {}),
      })
    }

    const judgePrefsOut = []
    for (const slot of pairSlots) {
      if (!slot?.slotId || !slot?.pairKey || (slot.direction !== "forward" && slot.direction !== "swapped")) {
        throw new Error(
          `Fail-closed: ${jf.pairsFile} 槽位缺少 slotId/pairKey/direction (${JSON.stringify(slot)})`,
        )
      }
      const indexPair = pairByKey.get(slot.pairKey)
      if (indexPair) {
        const expectedA = slot.direction === "forward" ? indexPair.labelA : indexPair.labelB
        const expectedB = slot.direction === "forward" ? indexPair.labelB : indexPair.labelA
        if (slot.textA_id !== expectedA || slot.textB_id !== expectedB) {
          throw new Error(
            `Fail-closed: ${jf.judgeId} ${slot.slotId} (${slot.direction}) textA_id/textB_id 与 pair-index.json 不一致`,
          )
        }
        if (slot.comparison && indexPair.comparison && slot.comparison !== indexPair.comparison) {
          throw new Error(
            `Fail-closed: ${jf.judgeId} ${slot.slotId} comparison (${slot.comparison}) 与 pair-index.json (${indexPair.comparison}) 不一致`,
          )
        }
      }

      let prefResult
      if (fixtureSection) {
        prefResult = resolveFixturePreferenceForSlot(fixtureSection, slot, scoreById, idToSecret)
        if (!prefResult) {
          throw new Error(`--fixture-ballots 缺少 ${jf.judgeId} 对槽位 ${slot.slotId} 的偏好`)
        }
      } else {
        const textA = poolTextById.get(slot.textA_id) ?? ""
        const textB = poolTextById.get(slot.textB_id) ?? ""
        prefResult = await callLiveJudgeJson(judgeCfg, [
          {
            role: "system",
            content:
              'Compare Candidate A vs Candidate B strictly on literary quality and consistency. Return JSON { "preference": "A" | "B" | "tie", "reason": "..." }.',
          },
          {
            role: "user",
            content: `Slot: ${slot.slotId}\n\n=== Candidate A (${slot.textA_id}) ===\n${textA}\n\n=== Candidate B (${slot.textB_id}) ===\n${textB}`,
          },
        ])
      }

      const preference = prefResult?.preference
      if (preference !== "A" && preference !== "B" && preference !== "tie") {
        throw new Error(
          `Fail-closed: ${jf.judgeId} ${slot.slotId} preference 非法 (${String(preference)})，必须为 A/B/tie`,
        )
      }

      judgePrefsOut.push({
        ...(slot.index !== undefined ? { index: slot.index } : {}),
        slotId: slot.slotId,
        pairKey: slot.pairKey,
        ...(slot.comparison ? { comparison: slot.comparison } : {}),
        direction: slot.direction,
        textA_id: slot.textA_id,
        textB_id: slot.textB_id,
        preference,
        ...(typeof prefResult?.reason === "string" ? { reason: prefResult.reason } : {}),
      })
    }

    writeFileSync(
      join(outDir, `judge-${jf.num}-scores.json`),
      JSON.stringify(
        {
          judgeId: jf.judgeId,
          model: judgeCfg.model,
          family: judgeCfg.family,
          scores: judgeScoresOut,
        },
        null,
        2,
      ) + "\n",
      "utf8",
    )

    writeFileSync(
      join(outDir, `judge-${jf.num}-preferences.json`),
      JSON.stringify(
        {
          judgeId: jf.judgeId,
          model: judgeCfg.model,
          family: judgeCfg.family,
          preferences: judgePrefsOut,
        },
        null,
        2,
      ) + "\n",
      "utf8",
    )

    judgeSummaries.push({
      judgeId: jf.judgeId,
      family: judgeCfg.family,
      model: judgeCfg.model,
      scored: judgeScoresOut.length,
      preferences: judgePrefsOut.length,
    })
  }

  const multiScorerReport = evaluateMultiScorerDataset({ ballots: allScorerBallots })
  const scorerBallotsPath = join(outDir, "scorer-ballots.json")
  writeFileSync(
    scorerBallotsPath,
    JSON.stringify(
      {
        meta: {
          generatedAt: new Date().toISOString(),
          seed: (options.seed ?? DEFAULT_SEED) >>> 0,
          generatorFamily: options.generatorFamily,
          judgeCount: judgeSummaries.length,
          judgeFamilies: [...new Set(judgeSummaries.map((j) => j.family))],
          secretMappingPath,
          telemetryPath,
        },
        productHardGate: false,
        gatePriority: multiScorerReport.gatePriority,
        ballots: allScorerBallots,
      },
      null,
      2,
    ) + "\n",
    "utf8",
  )

  return {
    outDir,
    scorerBallotsPath,
    judges: judgeSummaries,
    p0VetoedChapters: multiScorerReport.p0VetoedChapters,
    overallMedian: multiScorerReport.corpusSummary.overallMedian,
  }
}

async function main() {
  let args
  try {
    args = parseCliArgs(process.argv.slice(2))
  } catch (err) {
    writeCliError("track-c-cont-judge", err, usage())
    process.exit(1)
  }
  if (args.help) {
    process.stdout.write(`${usage()}\n`)
    process.exit(0)
  }
  try {
    const res = await runJudge(args)
    process.stdout.write(
      `[track-c-cont-judge] judges=${res.judges.length} families=${res.judges.map((j) => j.family).join(",")} p0Vetoed=${res.p0VetoedChapters.length} overallMedian=${res.overallMedian} out=${res.outDir}\n`,
    )
  } catch (err) {
    writeCliError("track-c-cont-judge", err)
    process.exit(1)
  }
}

if (isDirectCliRun(import.meta.url)) {
  await main()
}
