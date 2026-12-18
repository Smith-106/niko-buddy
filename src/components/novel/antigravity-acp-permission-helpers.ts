// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * ACP 权限弹窗写盘风险评估（纯函数，无 IO）。
 *
 * 识别外部 Agent 尝试绕过 Draft-first 边界直写正式正文/定典文件，
 * 或尝试越权篡改运行态唯一真源 `.novel/status.json` 的高危写盘请求，
 * 供 `AcpPermissionCard` 渲染红色高危阻断提示并突出「拒绝」安全项。
 */

import type { AcpPendingPermission } from "@/lib/antigravity-acp-client"

export type PermissionHighRiskCategory = "status_json" | "formal_manuscript"

export interface PermissionWriteRiskAssessment {
  level: "normal" | "high"
  categories: PermissionHighRiskCategory[]
  matchedPaths: string[]
  isReadOnlyTool: boolean
}

const READ_ONLY_TOOL_KINDS = new Set([
  "read",
  "search",
  "fetch",
  "think",
  "list",
  "glob",
  "grep",
])

const PATH_KEY_PATTERN =
  /^(?:path|file|filepath|file_path|target|targetfile|target_file|targetpath|target_path|absolutepath|absolute_path|filename|dest|destination|to|output|outputpath|output_path|new_path|old_path|newpath|oldpath|source|src|uri|files|paths|locations)$/i

const COMMAND_KEY_PATTERN = /^(?:command|commandline|command_line|cmd|script|script_body|shell|args|argv|input|code)$/i

const WRITE_VERB_IN_TITLE_RE =
  /\b(?:write|edit|patch|overwrite|save|create|delete|remove|unlink|mv|move|rename|truncate|append|modify|replace|update|rm|chmod|tee)\b|写入|修改|编辑|覆盖|删除|重命名|篡改/i

const SHELL_WRITE_SIGNAL_RE =
  /(?:>>?|\b(?:tee|mv|rm|del|erase|ren|rename|truncate|dd|cp|copy|move|sc|ac|ni|clc)\b|\bsed\b[^;\n\r|&]*\s-i|\b(?:set-content|add-content|out-file|remove-item|move-item|copy-item|new-item|clear-content)\b|writefilesync|appendfilesync|writefile|write_file|writealltext|write_text|write_bytes|open\([^)]*['"][wa+])/i

const STATUS_JSON_PATH_RE = /(?:^|\/)\.novel\/(?:status\.json(?:\.[^/\s]+)?|schema\.md)$/i
const SAFE_DRAFT_ZONE_RE = /(?:^|\/)(?:\.qm-drafts|\.novel\/drafts|wiki\/drafts)\//i
const FORMAL_NOVEL_DIR_RE = /(?:^|\/)\.novel\//i
const FORMAL_MANUSCRIPT_DIR_RE =
  /(?:^|\/)(?:canon|chapters|manuscript|manuscripts|wiki\/chapters|\.niko-buddy|正典|正文|章节|定稿)\//i
const FORMAL_QM_DIR_RE = /(?:^|\/)qm\/(?!raw\/)/i
const FORMAL_WIKI_MD_RE = /(?:^|\/)wiki\/(?!drafts\/).+\.md$/i
const FORMAL_CHAPTER_MD_RE =
  /(?:^|\/)(?:第\s*[0-9一二三四五六七八九十百千零〇两]+\s*[章回节卷][^/]*\.md|(?:chapter|ch)[-_ ]?\d+[^/]*\.md)$/i

const MAX_WALK_DEPTH = 6
const MAX_CANDIDATE_STRINGS = 64
const MAX_UNKNOWN_KEY_CANDIDATES = 24
const MAX_MATCHED_PATHS = 8

function decodePercentUtf8Once(input: string): string {
  if (!input.includes("%")) return input
  const bytes: number[] = []
  const encoder = new TextEncoder()
  for (let i = 0; i < input.length; ) {
    if (
      input[i] === "%" &&
      i + 2 < input.length &&
      /^[0-9a-fA-F]{2}$/.test(input.slice(i + 1, i + 3))
    ) {
      bytes.push(Number.parseInt(input.slice(i + 1, i + 3), 16))
      i += 3
      continue
    }
    const cp = input.codePointAt(i) ?? 0
    const ch = String.fromCodePoint(cp)
    for (const b of encoder.encode(ch)) bytes.push(b)
    i += ch.length
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(new Uint8Array(bytes))
}

/**
 * 规范化候选路径：统一斜杠、完整安全 UTF-8 百分号解码（含双编码防绕过）、剥离 Windows NTFS ADS (`::$DATA`)、
 * 折叠 `.` 与 `..` 路径段，并统一转为小写供边界判定。
 */
export function normalizeCandidatePath(raw: string): string {
  let cleaned = raw.trim().replace(/^["'`(<[\s]+|["'`>\])\s,;]+$/g, "")
  if (!cleaned) return ""

  // 2-pass UTF-8 percent decoding defeats `%E6%AD%A3%E6%96%87`, `.nov%65l`, and `%252e` double encoding.
  cleaned = decodePercentUtf8Once(cleaned)
  if (cleaned.includes("%")) {
    cleaned = decodePercentUtf8Once(cleaned)
  }
  cleaned = cleaned.replace(/\\/g, "/")

  // 剥离 Windows NTFS Alternate Data Stream（保留盘符 C:）
  const drivePrefixMatch = /^([a-z]:)(.*)$/i.exec(cleaned)
  if (drivePrefixMatch) {
    const drive = drivePrefixMatch[1]!
    const rest = drivePrefixMatch[2]!.replace(/:.*$/, "")
    cleaned = `${drive}${rest}`
  } else if (/^file:\/\//i.test(cleaned)) {
    cleaned = cleaned.replace(/^file:\/\/\/?/i, "")
    const afterDrive = /^([a-z]:)(.*)$/i.exec(cleaned)
    if (afterDrive) {
      cleaned = `${afterDrive[1]!}${afterDrive[2]!.replace(/:.*$/, "")}`
    } else {
      cleaned = cleaned.replace(/:.*$/, "")
    }
  } else {
    cleaned = cleaned.replace(/:[^/]*$/, "")
  }

  const parts = cleaned.split("/")
  const folded: string[] = []
  for (const seg of parts) {
    if (!seg || seg === ".") continue
    if (seg === "..") {
      if (folded.length > 0 && folded[folded.length - 1] !== ".." && !/^[a-z]:$/i.test(folded[folded.length - 1]!)) {
        folded.pop()
      } else {
        folded.push("..")
      }
    } else {
      folded.push(seg)
    }
  }

  return folded.join("/").toLowerCase()
}

export function classifyHighRiskTargetPath(rawPath: string): PermissionHighRiskCategory | null {
  const normalized = normalizeCandidatePath(rawPath)
  if (!normalized) return null

  // 1. 运行态唯一真源 .novel/status.json（优先级最高，绝不放行）
  if (STATUS_JSON_PATH_RE.test(normalized)) {
    return "status_json"
  }

  // 2. 折叠 `..` 后若仍严格位于草稿安全区（.qm-drafts / .novel/drafts / wiki/drafts），放行
  if (SAFE_DRAFT_ZONE_RE.test(normalized)) {
    return null
  }

  // 2b. `.novel/` 下除 drafts 外的全部正式记忆/快照/账本文件均为受保护真源
  if (FORMAL_NOVEL_DIR_RE.test(normalized)) {
    return "formal_manuscript"
  }

  // 3. 正式正文 / 定典 / 正式章节目录与章节 Markdown 文件
  if (
    FORMAL_MANUSCRIPT_DIR_RE.test(normalized) ||
    FORMAL_QM_DIR_RE.test(normalized) ||
    FORMAL_WIKI_MD_RE.test(normalized) ||
    FORMAL_CHAPTER_MD_RE.test(normalized)
  ) {
    return "formal_manuscript"
  }

  return null
}

function extractPathsFromText(
  text: string,
  out: string[],
  cap = MAX_CANDIDATE_STRINGS,
): void {
  if (!text.trim() || out.length >= cap) return

  // 1) 优先抓取引号包裹的完整路径（可包含空格与中文）
  const quotedRe = /["'`]([^"'`\r\n]{3,300})["'`]/g
  let match: RegExpExecArray | null
  while ((match = quotedRe.exec(text)) !== null) {
    const inner = match[1]?.trim()
    if (inner && (/[\\/.]/.test(inner) || /\.md\b|\.json\b/i.test(inner))) {
      out.push(inner)
      if (out.length >= cap) return
    }
  }

  // 2) 抓取非空白 token 中含路径分隔符或关键文件后缀的片段
  const tokenRe = /[^\s"'`<>|;&(){}[\],]+/g
  while ((match = tokenRe.exec(text)) !== null) {
    const tok = match[0]?.trim()
    if (!tok || tok.length < 3) continue
    if (
      tok.includes("/") ||
      tok.includes("\\") ||
      /status\.json/i.test(tok) ||
      /\.md(?:$|:)/i.test(tok)
    ) {
      out.push(tok)
      if (out.length >= cap) return
    }
  }
}

function scanUnknownStringCandidate(
  v: string,
  unknownCandidates: string[],
  commandTexts: string[],
): void {
  if (v.length <= 1024) {
    extractPathsFromText(v, unknownCandidates, MAX_UNKNOWN_KEY_CANDIDATES)
    if (SHELL_WRITE_SIGNAL_RE.test(v)) {
      commandTexts.push(v)
    }
  } else {
    const head = v.slice(0, 512)
    const tail = v.slice(-512)
    extractPathsFromText(head, unknownCandidates, MAX_UNKNOWN_KEY_CANDIDATES)
    extractPathsFromText(tail, unknownCandidates, MAX_UNKNOWN_KEY_CANDIDATES)
    if (SHELL_WRITE_SIGNAL_RE.test(head)) commandTexts.push(head)
    if (SHELL_WRITE_SIGNAL_RE.test(tail)) commandTexts.push(tail)
  }
}

function collectRawParamCandidates(
  value: unknown,
  priorityCandidates: string[],
  unknownCandidates: string[],
  commandTexts: string[],
  depth = 0,
  inPriorityContext = false,
): void {
  if (depth > MAX_WALK_DEPTH) return
  if (value === null || value === undefined) return

  if (typeof value === "string") {
    if (inPriorityContext) {
      if (priorityCandidates.length < MAX_CANDIDATE_STRINGS) {
        priorityCandidates.push(value)
      }
      extractPathsFromText(value, priorityCandidates, MAX_CANDIDATE_STRINGS)
    } else {
      scanUnknownStringCandidate(value, unknownCandidates, commandTexts)
    }
    return
  }

  if (Array.isArray(value)) {
    const limit = Math.min(value.length, MAX_CANDIDATE_STRINGS)
    for (let idx = 0; idx < limit; idx += 1) {
      const item = value[idx]
      if (inPriorityContext && priorityCandidates.length >= MAX_CANDIDATE_STRINGS) break
      if (typeof item === "string") {
        if (inPriorityContext) {
          if (priorityCandidates.length < MAX_CANDIDATE_STRINGS) {
            priorityCandidates.push(item)
          }
          extractPathsFromText(item, priorityCandidates, MAX_CANDIDATE_STRINGS)
        } else {
          scanUnknownStringCandidate(item, unknownCandidates, commandTexts)
        }
      } else {
        collectRawParamCandidates(
          item,
          priorityCandidates,
          unknownCandidates,
          commandTexts,
          depth + 1,
          inPriorityContext,
        )
      }
    }
    return
  }

  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (PATH_KEY_PATTERN.test(k)) {
        if (typeof v === "string") {
          if (priorityCandidates.length < MAX_CANDIDATE_STRINGS) {
            priorityCandidates.push(v)
          }
          extractPathsFromText(v, priorityCandidates, MAX_CANDIDATE_STRINGS)
        } else {
          collectRawParamCandidates(
            v,
            priorityCandidates,
            unknownCandidates,
            commandTexts,
            depth + 1,
            true,
          )
        }
      } else if (COMMAND_KEY_PATTERN.test(k)) {
        if (typeof v === "string") {
          commandTexts.push(v)
          extractPathsFromText(v, priorityCandidates, MAX_CANDIDATE_STRINGS)
        } else if (Array.isArray(v)) {
          const joined = v.filter((x): x is string => typeof x === "string").join(" ")
          if (joined) {
            commandTexts.push(joined)
            extractPathsFromText(joined, priorityCandidates, MAX_CANDIDATE_STRINGS)
          }
        } else {
          collectRawParamCandidates(
            v,
            priorityCandidates,
            unknownCandidates,
            commandTexts,
            depth + 1,
            true,
          )
        }
      } else if (typeof v === "string") {
        scanUnknownStringCandidate(v, unknownCandidates, commandTexts)
      } else if (v && typeof v === "object") {
        collectRawParamCandidates(
          v,
          priorityCandidates,
          unknownCandidates,
          commandTexts,
          depth + 1,
          false,
        )
      }
    }
  }
}

export function assessPermissionWriteRisk(
  perm: AcpPendingPermission,
): PermissionWriteRiskAssessment {
  const normalizedKind = (perm.toolKind ?? "").trim().toLowerCase()
  const guaranteedCandidates: string[] = []
  const summaryCandidates: string[] = []
  const priorityCandidates: string[] = []
  const unknownCandidates: string[] = []
  const commandTexts: string[] = []

  if (Array.isArray(perm.locations)) {
    for (const loc of perm.locations) {
      if (typeof loc === "string" && loc.trim()) {
        guaranteedCandidates.push(loc.trim())
      }
    }
  }

  if (perm.title) {
    extractPathsFromText(perm.title, guaranteedCandidates, MAX_CANDIDATE_STRINGS)
  }

  if (perm.rawInputSummary) {
    commandTexts.push(perm.rawInputSummary)
    extractPathsFromText(perm.rawInputSummary, summaryCandidates, MAX_CANDIDATE_STRINGS)
  }

  if (perm.rawParams !== undefined) {
    collectRawParamCandidates(
      perm.rawParams,
      priorityCandidates,
      unknownCandidates,
      commandTexts,
      0,
      false,
    )
  }

  const hasShellWriteSignal =
    SHELL_WRITE_SIGNAL_RE.test(perm.title ?? "") ||
    commandTexts.some((txt) => SHELL_WRITE_SIGNAL_RE.test(txt))

  const isStrictlyReadOnly =
    Boolean(normalizedKind) &&
    READ_ONLY_TOOL_KINDS.has(normalizedKind) &&
    !WRITE_VERB_IN_TITLE_RE.test(perm.title ?? "") &&
    !hasShellWriteSignal

  if (isStrictlyReadOnly) {
    return {
      level: "normal",
      categories: [],
      matchedPaths: [],
      isReadOnlyTool: true,
    }
  }

  const categorySet = new Set<PermissionHighRiskCategory>()
  const matchedPaths: string[] = []
  const seenNormalized = new Set<string>()
  const allCandidates = [
    ...guaranteedCandidates,
    ...summaryCandidates,
    ...priorityCandidates,
    ...unknownCandidates,
  ]

  for (const raw of allCandidates) {
    const category = classifyHighRiskTargetPath(raw)
    if (!category) continue
    categorySet.add(category)
    const norm = normalizeCandidatePath(raw)
    if (!seenNormalized.has(norm) && matchedPaths.length < MAX_MATCHED_PATHS) {
      seenNormalized.add(norm)
      matchedPaths.push(raw.trim().replace(/^["'`(<[\s]+|["'`>\])\s,;]+$/g, ""))
    }
  }

  if (categorySet.size === 0) {
    return {
      level: "normal",
      categories: [],
      matchedPaths: [],
      isReadOnlyTool: false,
    }
  }

  const categories: PermissionHighRiskCategory[] = []
  if (categorySet.has("status_json")) categories.push("status_json")
  if (categorySet.has("formal_manuscript")) categories.push("formal_manuscript")

  return {
    level: "high",
    categories,
    matchedPaths,
    isReadOnlyTool: false,
  }
}
