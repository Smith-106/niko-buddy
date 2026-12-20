// goal-accept-r3r4.mjs — R3 (8-gap symbols in product code) + R4 (re-eval docs).
// Run from workspace root: node QMAI/scripts/goal-accept-r3r4.mjs
// ENV-FAULT (RV-112/RV-125): 环境故障必须 fail-closed — 禁止 default-to-pass。
// RV-143 优先级：ENV-FAULT(2) 支配 FAIL(1)；RV-153：逃逸异常映射 ENV-FAULT。
// RV-147 正向执行断言：ok() 计数 + EXPECTED_CHECKS 全等 + CHECKS 行。
import { existsSync, readFileSync } from "node:fs"

let failures = []
let envFault = null
let checksRun = 0
// RV-25-01：比较点冻结 — 同源断言执行前 finalized=true，此后任何 ok() 写入即
// write-after-finalize（大声开火，不静默）。fail() 不设防：fail 只写 fail 态，
// 迟到 fail 只会让终态更 fail（fail-closed 方向），永不掩盖。
let finalized = false
// RV-151/RV-157 三值账本：每项 (check_id → state∈{pass,fail}) 机读记录；FAIL 为一等结局。
const states = new Map() // check_id → "pass" | "fail"
const EXPECTED_CHECK_IDS = ["r3-gaps", "r3b-fixes", "r4-reeval"]
const EXPECTED_CHECKS = EXPECTED_CHECK_IDS.length // R3 + R3b + R4（RV-40B-07 单源派生：增删检查时只改 id 清单）
function fail(id, msg) { failures.push(`${id}: ${msg}`); states.set(id, "fail"); console.error(`FAIL [${id}]: ` + msg) }
// RV-205/RV-157：first-fail-wins — 已 fail 的 id 后续 ok() 不得再打印 PASS 行（文本与机读一致），
// 记 INFO 降级行，避免文本消费者误读。
function ok(id, msg) { if (finalized) { failures.push(`${id}: write-after-finalize`); console.error(`FAIL [${id}]: write after ledger freeze (RV-25-01)`); return }; if (states.get(id) === "fail") { console.log(`INFO [${id}]: ${msg} (superseded by FAIL; non-acceptance)`); return }; states.set(id, "pass"); checksRun++; console.log("PASS: " + msg) }
// RV-30-01/02/03/08 首行安全范式：首个非空行（空首行不真空通过）；按行切分（CRLF 安全）；String() 包裹防二次抛错掩盖原始失败；全空回退 String(e)。截断不漏报分类信息：错误类型名+message 恒在首行，帧行只含调用位置，noCrash 哨兵只需分类信息。
// RV-31-10 firstLine 独立定义（实现是定义的实例，非定义本身）：`${ErrorName}: ${message 首个非空行}`。
// RV-153：逃逸出 try 的异常（Node 默认 exit 1）会被误分类为 FAIL — 显式映射为 ENV-FAULT。
process.on("uncaughtException", (e) => {
  let uncaughtLine = "";
  try { uncaughtLine = String((e && e.stack) || (e && e.message) || e).split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "")[0] ?? String(e) } catch { uncaughtLine = "unrenderable:" + typeof e }
  console.error("ENV-FAULT: uncaught: " + uncaughtLine)
  process.exit(2)
})
// RV-27-02：unhandledRejection 同理（Node>=15 默认 exit 1，无 stderr 标记）— 同映射为 ENV-FAULT。
// RV-28-01 逃逸语义注记：本映射无条件 — 产品逻辑 bug 若逃逸 try 同样记 ENV-FAULT（分类偏差）。
// 无假阴性放行：ENV-FAULT 下游 exit 2 中止（非 PASS），错误信息随 headline 输出供人工复核。
// try 内同步逻辑错误走 fail()（断言失败 exit 1），不经过此通道。
process.on("unhandledRejection", (e) => {
  let unhandledLine = "";
  try { unhandledLine = String((e && e.stack) || (e && e.message) || e).split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "")[0] ?? String(e) } catch { unhandledLine = "unrenderable:" + typeof e }
  console.error("ENV-FAULT: unhandledRejection: " + unhandledLine)
  process.exit(2)
})

try {
function mustContain(id, file, syms) {
  if (!existsSync(file)) fail(id, "missing " + file)
  let t = ""
  try {
    t = readFileSync(file, "utf8")
  } catch (e) {
    // RV-144 按路径作用域：IO 异常是环境故障而非断言失败 — 抛给外层 ENV-FAULT 裁决。
    // RV-41B-05：ENOENT 例外 — r3r4 读的是仓库源码（受测对象），文件在 existsSync 与 read 之间消失
    // （删除/改名）是产品级回归而非环境故障。ENOENT → fail(id)（exit 1），携带 id+path+code；
    // EACCES/EISDIR/EBUSY 等仍 throw 走 ENV-FAULT。
    if (e && e.code === "ENOENT") { fail(id, `source vanished after exists check [code=ENOENT path=${file}]`); return }
    throw new Error(`read ${file}: ` + (e instanceof Error ? e.message : String(e)))
  }
  // RV-40B-10：词边界匹配 — 纯 ASCII 标识符用词边界正则（防 excludeOutlineLegacy 类前缀误命中）；
  // 中文 marker/含非词字符的符号保持子串匹配。
  for (const s of syms) {
    const asciiIdent = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(s)
    const hit = asciiIdent
      ? new RegExp(`(?<![A-Za-z0-9_$])${s.replace(/[$]/g, "\\$")}(?![A-Za-z0-9_$])`).test(t)
      : t.includes(s)
    if (!hit) fail(id, file + " lacks " + s)
  }
}

// R3: every gap lands in product code (no parallel implementations).
mustContain("r3-gaps", "QMAI/src/lib/novel/chapter/deep-chapter-task-brief.ts",
  ["buildChapterContractSection", "parseChapterContractSection", "checkChapterContract"])
mustContain("r3-gaps", "QMAI/src/lib/novel/chapter/deep-chapter-generation.ts", ["applyChapterContractCheck"])
mustContain("r3-gaps", "QMAI/src/lib/novel/review/repair-loop.ts",
  ["TRIAD_MAX_REWORK", "createChapterTriadState", "triadPlanGate", "triadDraftGate", "triadReviewGate", "advanceChapterTriad"])
mustContain("r3-gaps", "QMAI/src/lib/novel/de-ai/mechanical-slop-detector.ts", ["rollupStyleStats", "bookStyleStatsToText"])
mustContain("r3-gaps", "QMAI/src/lib/novel/context/related-chapters.ts", ["recentCast", "renderCastIntros"])
mustContain("r3-gaps", "QMAI/src/lib/novel/review/dimension-review-adapter.ts",
  ["minimalReworkSet", "minimalReworkSetFromDimensionIssues", "dimensionResultsToReviewResults"])
mustContain("r3-gaps", "QMAI/src/lib/novel/planning/volume.ts", ["checkFinaleAutoComplete"])
mustContain("r3-gaps", "QMAI/src/lib/novel/planning/story-compass.ts", ["evaluateCompletionChecklist", "checkCompleteBookAllowed"])
mustContain("r3-gaps", "QMAI/src/lib/novel/context/context-compact.ts", ["compactContextSections", "buildRestorePack"])
ok("r3-gaps", "R3 8-gap symbols all present in product code")

// R3b: #104 fixes land in product code + spec (not just commit messages).
// (f1) trimContextPack honors excludeOutline on both prompt paths.
mustContain("r3b-fixes", "QMAI/src/lib/novel/context/context-engine.ts",
  ["const excludeOutline = Boolean(options?.excludeOutline)"])
mustContain("r3b-fixes", "QMAI/src/lib/novel/context/context-engine.trim.spec.ts",
  ["excludeOutline", "UNIQUE-OUTLINE-103"])
// (f2) trim fields order aligned to CONTEXT_DROP_ORDER (techniqueBlocks @130).
// (f3) compactSectionText stale-comment correction.
mustContain("r3b-fixes", "QMAI/src/lib/novel/context/context-compact.ts", ["compactSectionText"])
ok("r3b-fixes", "R3b #104 fixes present (excludeOutline both paths + spec + compact alias)")

// R4: re-eval chain docs with rating markers.
mustContain("r4-reeval", "QMAI/docs/decision-log/20260924-90-reeval-closure.md", ["四维度重评", "★★★★→★★★★★"])
mustContain("r4-reeval", "QMAI/docs/decision-log/20260924-91-triad-closure.md", ["①⑤②⑤③⑤④⑤+"])
mustContain("r4-reeval", "QMAI/docs/decision-log/20260924-102-final-verdict.md", ["四维度终评", "§五"])
ok("r4-reeval", "R4 re-eval chain (#90 -> #91 -> #102) on file")
if (failures.length === 0) {
  // RV-159：集合相等 + 计数不变式。须带 failures 守卫（同 r1r2 RV-40A-02/F12 实证：无条件 set-fail 会污染 fork 不变式）。
  const got = [...states.entries()].filter(([, s]) => s === "pass").map(([id]) => id).sort().join(",")
  const want = [...EXPECTED_CHECK_IDS].sort().join(",")
  if (got !== want) fail("r3-gaps", `check-id set mismatch: got [${got}] want [${want}]`)
  if (checksRun !== EXPECTED_CHECKS) fail("r3-gaps", `checks run ${checksRun} != expected ${EXPECTED_CHECKS}`)
}
// RV-21-03（RV-24-03 强化）：rendered PASS 数 == states 终态 pass 数 — 无条件执行，不在
// failures 守卫内。ok() 只在非 fail 态计数+写 pass，fail() 只写 fail 不计数，故正常 fail
// 场景下恒相等（F1/F2 为凭）；仅外部污染计数器或账本时开火。文本与机读同源（states 派生）。
// RV-25-01：比较前冻结账目 — 此后新增写入者会大声开火，不再静默重引入误报。
finalized = true
{
  const passCount = [...states.values()].filter((s) => s === "pass").length
  if (checksRun !== passCount) fail("r3-gaps", `rendered PASS ${checksRun} != states pass ${passCount} (text/ledger fork)`)
}
if (failures.length === 0) console.log("ALL R3R4 PASS")
// RV-151 机读账本行。
console.log(`CHECKS run=${checksRun} skipped=0 expected=${EXPECTED_CHECKS} states=${[...states.entries()].map(([id, s]) => `${id}:${s}`).join(",")}`)
} catch (e) {
  envFault = e
  console.error("ENV-FAULT: " + (e instanceof Error ? e.message : String(e)))
}
// RV-143/RV-144：ENV-FAULT 支配 FAIL；故障前的 PASS 降级为非验收。
if (envFault) {
  if (failures.length > 0) console.error(`INFO: ${failures.length} FAIL(s) before env fault (informational; headline is ENV-FAULT): ${failures.join(" | ")}`)
  console.error("INFO: any prior PASS lines above are non-acceptance (observed under later-proven-bad environment)")
  process.exit(2)
}
if (failures.length > 0) process.exit(1)
