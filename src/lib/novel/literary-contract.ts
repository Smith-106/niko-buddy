/**
 * literary-contract.ts — G4 大纲与章节 Brief 文学冲突/钩子契约纯函数层（零 IO、零 LLM）。
 *
 * 将「核心冲突（压迫源+主角动作+代价）」「章尾钩子」「爽点节拍」「兑现点」
 * 结构化并做机械校验（缺失 / 过短 / 空壳套话 / FIX-1 提前剧透拦截），
 * 供 OutlineModel schema、parseOutlineMarkdownToModel 与 generateTaskBrief 复用。
 */

export const LITERARY_CONTRACT_HEADER = "【文学冲突与钩子契约】"
export const LITERARY_CONTRACT_FOOTER =
  "须在正文冲突推进与章尾留钩中自然兑现，严禁空壳概括或破坏 P0 连续性。"

export interface ChapterLiteraryContract {
  /** 本章核心冲突：须明确压迫源、主角能动选择与代价。 */
  conflict: string
  /** 章尾钩子：须落在具体事件变化、危险逼近或抉择悬念上。 */
  hook: string
  /** 可选爽点节拍：压迫→反制→收获/扬眉吐气的具体落点。 */
  thrillBeat?: string
  /** 可选兑现点：本集/本卷埋线或情绪期待的阶段性回收点。 */
  payoff?: string
}

export interface LiteraryContractCarrier {
  readonly literaryContract?: ChapterLiteraryContract
}

export type LiteraryContractIssueField = "conflict" | "hook" | "thrillBeat" | "payoff" | "contract"
export type LiteraryContractIssueCode = "missing" | "too_short" | "generic_placeholder" | "spoiler_leak"

export interface LiteraryContractValidationIssue {
  field: LiteraryContractIssueField
  code: LiteraryContractIssueCode
  message: string
}

export interface LiteraryContractValidationResult {
  valid: boolean
  issues: LiteraryContractValidationIssue[]
  normalized: ChapterLiteraryContract
}

const MIN_REQUIRED_FIELD_CHARS = 6
const MIN_OPTIONAL_FIELD_CHARS = 4

const GENERIC_PLACEHOLDER_RE =
  /^(?:(?:存在|会有|制造|留下|发生|写一?段|补一?个)?(?:冲突|矛盾|危机|反转|悬念|钩子|爽点|高潮|期待|推进|兑现)(?:与反转|升级|未知)?|有冲突|有反转|制造悬念|留下钩子|待定|待补充|待完善|待定中|暂定|未知|无|暂无|none|tbd|todo|placeholder|n\/a)[。！!?.…\s]*$/iu

const SPOILER_LEAK_RE =
  /(?:真相是|最终存活|唯一存活|幕后黑手(?:是|为)|结局揭晓\s*offer|提前揭露\s*offer|offer\s*真相|Offer\s*是|机制名|凶手就是|答案是[:：]|全员真相)/iu

function cleanContractText(value: unknown): string {
  if (typeof value !== "string") return ""
  return value.replace(/\s+/gu, " ").trim()
}

function compactCharLength(value: string): number {
  return value.replace(/[\s，。！？、；：,.!?;:]/gu, "").length
}

/**
 * 规整结构化/半结构化文学契约输入（支持 camelCase 与 snake_case）。
 * 四项皆空时返回 undefined，确保无契约章节零额外字段。
 */
export function normalizeLiteraryContractInput(raw: unknown): ChapterLiteraryContract | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const conflict = cleanContractText(record.conflict)
  const hook = cleanContractText(record.hook)
  const thrillBeat = cleanContractText(record.thrillBeat ?? record.thrill_beat)
  const payoff = cleanContractText(record.payoff)
  if (!conflict && !hook && !thrillBeat && !payoff) return undefined
  return {
    conflict,
    hook,
    ...(thrillBeat ? { thrillBeat } : {}),
    ...(payoff ? { payoff } : {}),
  }
}

function checkFieldValue(
  issues: LiteraryContractValidationIssue[],
  field: LiteraryContractIssueField,
  label: string,
  value: string,
  required: boolean,
  minCharsOverride?: number,
): void {
  if (!value) {
    if (required) {
      issues.push({
        field,
        code: "missing",
        message: `${label}不能为空`,
      })
    }
    return
  }

  if (GENERIC_PLACEHOLDER_RE.test(value)) {
    issues.push({
      field,
      code: "generic_placeholder",
      message: `${label}不能使用空壳占位套话（如“有冲突/有反转/待定”），需写明具体实体与变化`,
    })
    return
  }

  if (SPOILER_LEAK_RE.test(value)) {
    issues.push({
      field,
      code: "spoiler_leak",
      message: `${label}触发 FIX-1 剧透拦截：禁止在章节契约中提前揭露终局/Offer/幕后黑手真相`,
    })
    return
  }

  const minChars = minCharsOverride ?? (required ? MIN_REQUIRED_FIELD_CHARS : MIN_OPTIONAL_FIELD_CHARS)
  if (compactCharLength(value) < minChars) {
    issues.push({
      field,
      code: "too_short",
      message: `${label}有效信息少于 ${minChars} 字，不足以指导正文生成`,
    })
  }
}

/**
 * 机械校验章节文学契约：
 * - `conflict` 与 `hook` 必填且有效字数 >= 6；
 * - 拦截空壳占位套话（generic_placeholder）；
 * - 拦截 FIX-1 终局/Offer 提前剧透（spoiler_leak）。
 */
export function validateLiteraryContract(
  contract: Partial<ChapterLiteraryContract> | null | undefined,
): LiteraryContractValidationResult {
  if (!contract || typeof contract !== "object" || Array.isArray(contract)) {
    return {
      valid: false,
      issues: [
        {
          field: "contract",
          code: "missing",
          message: "文学契约对象缺失",
        },
      ],
      normalized: { conflict: "", hook: "" },
    }
  }

  const conflict = cleanContractText(contract.conflict)
  const hook = cleanContractText(contract.hook)
  const thrillBeat = cleanContractText(contract.thrillBeat)
  const payoff = cleanContractText(contract.payoff)

  const issues: LiteraryContractValidationIssue[] = []
  checkFieldValue(issues, "conflict", "核心冲突", conflict, true)
  checkFieldValue(issues, "hook", "章尾钩子", hook, true)
  checkFieldValue(issues, "thrillBeat", "爽点节拍", thrillBeat, false)
  checkFieldValue(issues, "payoff", "兑现点", payoff, false)

  return {
    valid: issues.length === 0,
    issues,
    normalized: {
      conflict,
      hook,
      ...(thrillBeat ? { thrillBeat } : {}),
      ...(payoff ? { payoff } : {}),
    },
  }
}

/**
 * 大纲模型落盘侧校验（供 `validateOutlineModel` 复用）：
 * - 拒绝四项皆空对象；
 * - 允许局部 Markdown 解析形成的单侧非空字段（例如只写核心冲突），
 *   但对全部非空字段严格执行空壳套话、FIX-1 剧透与有效长度拦截。
 */
export function validateOutlineLiteraryContract(
  contract: unknown,
): LiteraryContractValidationIssue[] {
  if (!contract || typeof contract !== "object" || Array.isArray(contract)) {
    return [{ field: "contract", code: "missing", message: "文学契约对象缺失" }]
  }
  const record = contract as Record<string, unknown>
  const conflict = cleanContractText(record.conflict)
  const hook = cleanContractText(record.hook)
  const thrillBeat = cleanContractText(record.thrillBeat)
  const payoff = cleanContractText(record.payoff)

  if (!conflict && !hook && !thrillBeat && !payoff) {
    return [{ field: "contract", code: "missing", message: "文学契约四项不能全为空白" }]
  }

  const issues: LiteraryContractValidationIssue[] = []
  checkFieldValue(issues, "conflict", "核心冲突", conflict, false, MIN_REQUIRED_FIELD_CHARS)
  checkFieldValue(issues, "hook", "章尾钩子", hook, false, MIN_REQUIRED_FIELD_CHARS)
  checkFieldValue(issues, "thrillBeat", "爽点节拍", thrillBeat, false, MIN_OPTIONAL_FIELD_CHARS)
  checkFieldValue(issues, "payoff", "兑现点", payoff, false, MIN_OPTIONAL_FIELD_CHARS)
  return issues
}

/** 从大纲章节节点读取并规整可选文学契约，缺失返回 undefined。 */
export function extractLiteraryContractFromOutlineChapter(
  chapter: LiteraryContractCarrier | null | undefined,
): ChapterLiteraryContract | undefined {
  if (!chapter) return undefined
  return normalizeLiteraryContractInput(chapter.literaryContract)
}

/** 渲染注入任务书（Stage 2 -> Stage 3/5）的结构化文学契约提示块。 */
export function buildLiteraryContractPromptBlock(contract: ChapterLiteraryContract): string {
  const normalized = normalizeLiteraryContractInput(contract) ?? {
    conflict: cleanContractText(contract.conflict),
    hook: cleanContractText(contract.hook),
  }
  const lines = [
    LITERARY_CONTRACT_HEADER,
    `核心冲突：${normalized.conflict}`,
    `章尾钩子：${normalized.hook}`,
  ]
  if (normalized.thrillBeat) lines.push(`爽点节拍：${normalized.thrillBeat}`)
  if (normalized.payoff) lines.push(`兑现点：${normalized.payoff}`)
  lines.push(LITERARY_CONTRACT_FOOTER)
  return lines.join("\n")
}

export function taskBriefHasLiteraryContract(taskBrief: string): boolean {
  return (taskBrief ?? "").includes(LITERARY_CONTRACT_HEADER)
}

/**
 * 幂等将已校验文学契约追加到任务书末尾；若已包含契约头则原样返回。
 */
export function appendLiteraryContractToTaskBrief(
  taskBrief: string,
  contract: ChapterLiteraryContract,
): string {
  const raw = taskBrief ?? ""
  if (taskBriefHasLiteraryContract(raw)) return raw
  const block = buildLiteraryContractPromptBlock(contract)
  const base = raw.trimEnd()
  return base ? `${base}\n\n${block}` : block
}

/** 从任务书正文中反解文学契约块（供 Stage 5 / 5.7 零磁盘 IO 复用）。 */
export function parseLiteraryContractFromTaskBrief(
  taskBrief: string,
): ChapterLiteraryContract | undefined {
  const raw = taskBrief ?? ""
  const idx = raw.indexOf(LITERARY_CONTRACT_HEADER)
  if (idx < 0) return undefined
  const lines = raw.slice(idx).split(/\r?\n/u).slice(1)
  const fields: Record<string, string> = {}
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || line === LITERARY_CONTRACT_FOOTER) break
    if (line.startsWith("核心冲突：")) fields.conflict = line.slice("核心冲突：".length)
    else if (line.startsWith("章尾钩子：")) fields.hook = line.slice("章尾钩子：".length)
    else if (line.startsWith("爽点节拍：")) fields.thrillBeat = line.slice("爽点节拍：".length)
    else if (line.startsWith("兑现点：")) fields.payoff = line.slice("兑现点：".length)
    else break
  }
  return normalizeLiteraryContractInput(fields)
}
