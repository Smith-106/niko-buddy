#!/usr/bin/env node
/**
 * check-stream-chat-facade.mjs — 受控流式调用门面一致性守卫（R5-A03）
 *
 * 规则（仅扫描非测试 `src/` TS/TSX 源码）：
 *   1. 除 `src/lib/llm-client.ts`、`src/lib/llm-stream.ts`、显式 4 个不切换允许清单
 *      （需附 `// stream-chat-allow-raw: <原因>` 注释）与 10 个既有条件 failover
 *      模块外，任何非测试源码禁止直接调用 `streamChat(` 或值导入 `streamChat`。
 *   2. 允许清单模块必须保留 `// stream-chat-allow-raw: <原因>` 非空注释。
 *   3. 既有条件 failover 模块必须成对引用 `streamChatWithFailover` 与
 *      `claudeCliFailoverEnabled`，且禁止无条件直连 `streamChat(`。
 *
 * 用法：
 *   node scripts/check-stream-chat-facade.mjs [--json]
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { isUxGuardTargetFile, stripJsSource } from "./check-ux-guards.mjs"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const EXCLUDED_DIRS = new Set(["node_modules", ".git", "target", "dist"])
const toPosixRel = (rootDir, absPath) => relative(rootDir, absPath).split("\\").join("/")

export const STREAM_CHAT_FACADE_EXEMPT_FILES = new Set([
  "src/lib/llm-client.ts",
  "src/lib/llm-stream.ts",
])

export const STREAM_CHAT_RAW_ALLOWLIST = new Set([
  "src/lib/claude-cli-transport.ts",
  "src/lib/novel/tools/novel-model-test.ts",
  "src/lib/settings-model-test.ts",
  "src/lib/vision-caption.ts",
])

export const STREAM_CHAT_PAIRED_FAILOVER_FILES = new Set([
  "src/components/chat/chat-panel-continue-unfinished.ts",
  "src/components/chat/chat-panel-edit-mode.ts",
  "src/components/chat/chat-panel-stream-send.ts",
  "src/components/layout/use-preview-de-ai.ts",
  "src/components/novel/hooks/use-character-extraction.ts",
  "src/lib/novel/control-plane/autonomous-incubator.ts",
  "src/lib/novel/chapter/deep-chapter-generation.ts",
  "src/lib/novel/review/dimension-review-adapter.ts",
  "src/lib/novel/planning/outline-multi-agent-adapter.ts",
  "src/lib/novel/review/review-stage-runner.ts",
])

const ALLOW_RAW_COMMENT_RE = /\/\/\s*stream-chat-allow-raw:\s*\S+/
const BARE_STREAM_CHAT_CALL_RE = /(?<!\.)\bstreamChat\s*\(/
const STATIC_IMPORT_RE =
  /(?:^|\n)[ \t]*import[ \t]+(?!type\b)(\{[^}]*\}|\*[ \t]+as[ \t]+[A-Za-z_$][\w$]*|[A-Za-z_$][\w$]*(?:[ \t]*,[ \t]*(?:\{[^}]*\}|\*[ \t]+as[ \t]+[A-Za-z_$][\w$]*))?)[ \t]+from[ \t]+["']([^"']*llm-client[^"']*)["']/g
const DYNAMIC_DESTRUCTURE_RE =
  /(?:const|let|var)[ \t]+\{([^}]*)\}[ \t]*=[ \t]*await[ \t]+import[ \t]*\(\s*["']([^"']*llm-client[^"']*)["']\s*\)/g
const DYNAMIC_MEMBER_CALL_RE =
  /await[ \t]+import[ \t]*\(\s*["'][^"']*llm-client[^"']*["']\s*\)\s*\)?[ \t]*\.[ \t]*streamChat\b/

function hasForbiddenStreamChatImport(codeNoComments) {
  if (!codeNoComments.includes("llm-client")) return false
  if (DYNAMIC_MEMBER_CALL_RE.test(codeNoComments)) return true

  STATIC_IMPORT_RE.lastIndex = 0
  let m
  while ((m = STATIC_IMPORT_RE.exec(codeNoComments)) !== null) {
    const clause = m[1]
    const nsMatch = clause.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/)
    if (nsMatch) {
      const alias = nsMatch[1]
      if (new RegExp(`\\b${alias}\\s*\\.\\s*streamChat\\b`).test(codeNoComments)) {
        return true
      }
    }
    const brace = clause.match(/\{([^}]*)\}/)
    if (!brace) continue
    const specs = brace[1]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
    for (const spec of specs) {
      if (/^type\s+/.test(spec)) continue
      const importedName = spec.split(/\s+as\s+/)[0].trim()
      if (importedName === "streamChat") return true
    }
  }

  DYNAMIC_DESTRUCTURE_RE.lastIndex = 0
  while ((m = DYNAMIC_DESTRUCTURE_RE.exec(codeNoComments)) !== null) {
    const specs = m[1]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
    for (const spec of specs) {
      const importedName = spec.split(/[:=]/)[0].trim()
      if (importedName === "streamChat") return true
    }
  }
  return false
}

function isImmediateFailoverFallback(strippedLines, lineNumberOneBased) {
  const startIdx = Math.max(0, lineNumberOneBased - 7)
  const windowText = strippedLines.slice(startIdx, lineNumberOneBased).join("\n")
  return /\bclaudeCliFailoverEnabled\b/.test(windowText) && /\bstreamChatWithFailover\b/.test(windowText)
}

function findLineNumbers(strippedCode, regex) {
  const lines = strippedCode.split("\n")
  const hits = []
  for (let i = 0; i < lines.length; i += 1) {
    if (regex.test(lines[i])) hits.push(i + 1)
  }
  return hits
}

export function validateStreamChatFacade({ srcEntries = [] }) {
  const details = []
  let scannedFiles = 0

  for (const entry of [...srcEntries].sort((a, b) => a.relPath.localeCompare(b.relPath))) {
    if (!isUxGuardTargetFile(entry.relPath)) continue
    scannedFiles += 1
    if (STREAM_CHAT_FACADE_EXEMPT_FILES.has(entry.relPath)) continue

    const codeStripped = stripJsSource(entry.content, { stripStrings: true })

    if (STREAM_CHAT_RAW_ALLOWLIST.has(entry.relPath)) {
      if (!ALLOW_RAW_COMMENT_RE.test(entry.content)) {
        details.push(
          `允许裸调用清单文件 ${entry.relPath} 缺少 \`// stream-chat-allow-raw: <原因>\` 说明注释`,
        )
      }
      continue
    }

    if (STREAM_CHAT_PAIRED_FAILOVER_FILES.has(entry.relPath)) {
      if (!/\bstreamChatWithFailover\b/.test(codeStripped) || !/\bclaudeCliFailoverEnabled\b/.test(codeStripped)) {
        details.push(
          `条件 failover 模块 ${entry.relPath} 必须同时引用 streamChatWithFailover 与 claudeCliFailoverEnabled`,
        )
      }
      const strippedLines = codeStripped.split("\n")
      const bareLines = findLineNumbers(codeStripped, BARE_STREAM_CHAT_CALL_RE)
      for (const ln of bareLines) {
        if (!isImmediateFailoverFallback(strippedLines, ln)) {
          details.push(
            `条件 failover 模块禁止直接调用裸 streamChat( (${entry.relPath}:${ln})`,
          )
        }
      }
      continue
    }

    const callLines = findLineNumbers(codeStripped, BARE_STREAM_CHAT_CALL_RE)
    for (const ln of callLines) {
      details.push(
        `禁止非托管调用裸 streamChat( (${entry.relPath}:${ln})：请改用 @/lib/llm-stream 的 streamChatManaged / createManagedStreamChat`,
      )
    }

    const codeNoComments = stripJsSource(entry.content, { stripStrings: false })
    if (hasForbiddenStreamChatImport(codeNoComments)) {
      details.push(
        `禁止非允许模块值导入 streamChat (${entry.relPath})：请改用 @/lib/llm-stream 的 streamChatManaged`,
      )
    }
  }

  return {
    ok: details.length === 0,
    summary: {
      scannedFiles,
      allowlistCount: STREAM_CHAT_RAW_ALLOWLIST.size,
      pairedFailoverCount: STREAM_CHAT_PAIRED_FAILOVER_FILES.size,
      violations: details.length,
    },
    details,
  }
}

function walkTsFiles(dir, rootDir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir)) {
    if (EXCLUDED_DIRS.has(entry)) continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) walkTsFiles(full, rootDir, out)
    else {
      const relPath = toPosixRel(rootDir, full)
      if (isUxGuardTargetFile(relPath)) {
        out.push({ relPath, content: readFileSync(full, "utf8") })
      }
    }
  }
  return out
}

export function runStreamChatFacadeCheck(rootDir = ROOT) {
  const srcEntries = walkTsFiles(join(rootDir, "src"), rootDir)
  return validateStreamChatFacade({ srcEntries })
}

function main(argv = process.argv.slice(2)) {
  const jsonOut = argv.includes("--json")
  const report = runStreamChatFacadeCheck(ROOT)
  if (jsonOut) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else if (report.ok) {
    process.stdout.write(
      `PASS ai/stream-chat-facade (scanned=${report.summary.scannedFiles}, allowlist=${report.summary.allowlistCount}, paired=${report.summary.pairedFailoverCount})\n`,
    )
  } else {
    process.stdout.write("FAIL ai/stream-chat-facade\n")
    for (const line of report.details) process.stdout.write(`  - ${line}\n`)
  }
  return report.ok ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(main())
}
