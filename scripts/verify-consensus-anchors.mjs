// verify-consensus-anchors.mjs — 共识撤销锚点机器校验（DeepSeek 轮3 撤销条件 a-e + 映射表在仓）。
// 用法：node scripts/verify-consensus-anchors.mjs（仓库根执行，exit 0 = 全 PASS）。
// 只读文件断言，不改任何产物；输出 PASS/FAIL逐项 + 汇总（ASCII only，防 PS 乱码）。
import { readFileSync, existsSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const read = (rel) => readFileSync(join(ROOT, rel), "utf8")

/**
 * 词法级剥离 TS/JS 注释，保留字符串/模板字面量中的内容，防止注释掉的代码伪过锚点校验（#203.9）。
 */
function stripTsCommentsLexically(source) {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, source)
  let out = ""
  let token = scanner.scan()
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      const text = scanner.getTokenText()
      out += text.replace(/[^\n]/g, " ")
    } else {
      out += scanner.getTokenText()
    }
    token = scanner.scan()
  }
  return out
}

const CHECKS = [
  { id: "A1-kind-first", file: "src/lib/novel/pipeline/run-event-ledger.ts", pattern: /if \(event\.kind !== "gate-run"/, note: "readGateRunPayload kind 首查，stage 系结构隔离" },
  { id: "A2-arm-conjunction", file: "src/lib/novel/planning/director-modes.ts", pattern: /reason: `gate_not_evaluated/, note: "arm 缺事件 fail-closed" },
  { id: "A2b-arm-allpass", file: "src/lib/novel/planning/director-modes.ts", pattern: /all_required_gates_pass/, note: "arm 仅全 pass 合取" },
  { id: "A3-appliesTo-required", file: "src/lib/novel/skills/prompt-artifacts.ts", pattern: /appliesTo: z\.string\(\)\.min\(1\)/, note: "appliesTo 必填无 default" },
  { id: "A4-single-writer", file: "src/lib/novel/governance/auto-arm-status.ts", pattern: /patch\.draft_status === "ready" && current === "pending"/, note: "唯一自动化写入者精确匹配仅产 ready" },
  { id: "A5-containment-spec", file: "src/lib/novel/governance/dashboard-evidence.spec.ts", pattern: /事件收容矩阵回归/, note: "收容回归测试存在" },
  { id: "A6-matrix-comment", file: "src/lib/novel/pipeline/run-event-ledger.ts", pattern: /事件种类收容矩阵/, allowComment: true, note: "收容矩阵契约注释固化" },
  { id: "A7-mapping-table", file: "docs/consensus/coverage-mapping.md", pattern: /^\| 16 \|/m, allowComment: true, note: "16 模块映射表在仓" },
]

let failed = 0
for (const check of CHECKS) {
  const path = join(ROOT, check.file)
  if (!existsSync(path)) {
    console.log(`FAIL ${check.id} (${check.file} 缺失)`)
    failed += 1
    continue
  }
  const raw = read(check.file)
  const targetText =
    !check.allowComment && /\.[cm]?[jt]sx?$/.test(check.file) ? stripTsCommentsLexically(raw) : raw
  if (check.pattern.test(targetText)) {
    console.log(`PASS ${check.id} — ${check.note}`)
  } else {
    console.log(`FAIL ${check.id} (${check.file} 未命中模式)`)
    failed += 1
  }
}
console.log(failed === 0 ? `ALL PASS (${CHECKS.length}/${CHECKS.length})` : `FAILURES: ${failed}/${CHECKS.length}`)
process.exit(failed === 0 ? 0 : 1)
