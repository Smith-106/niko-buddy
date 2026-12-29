// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { readFile } from "@/commands/fs"
import { searchWiki } from "@/lib/search"
import { joinPath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import type {
  CharacterAura,
  CharacterAuraBinding,
  BuildCharacterAuraContextOptions,
} from "./character-aura-types"
import { BUILT_IN_CHARACTER_AURAS } from "./character-aura-builtin"
import { loadCharacterAuraStore } from "./character-aura-store"
import {
  toPinyin,
  toSimplified,
  normalizeCharacterText,
  compressMarkdownForAuraContext,
} from "./character-aura-utils"
import { CHARACTER_AURA_RESEARCH_FILES } from "./character-aura-types"
import { listBindableNovelCharacters } from "./bindable-characters"

function scoreNameMatch(
  characterName: string,
  normalizedName: string,
  matchingText: string,
  normalizedTask: string,
  simplifiedTask: string,
  tokens: ReadonlySet<string>,
): number {
  if (characterName.length === 0) return 0
  if (
    matchingText.includes(characterName)
    || tokens.has(characterName)
    || (normalizedName.length > 0 && normalizedTask.includes(normalizedName))
  ) {
    return 60
  }
  const simplifiedName = normalizedName.length > 0 ? toSimplified(normalizedName) : ""
  return simplifiedName.length > 0 && simplifiedTask.includes(simplifiedName) ? 50 : 0
}

function scoreAliasMatch(
  aliases: readonly string[],
  normalizedAliases: readonly string[],
  matchingText: string,
  normalizedTask: string,
  simplifiedTask: string,
  tokens: ReadonlySet<string>,
): number {
  let best = 0
  for (const alias of aliases) {
    if (matchingText.includes(alias) || tokens.has(alias)) {
      best = Math.max(best, alias.trim().length >= 2 ? 40 : 30)
    }
  }
  for (const normalizedAlias of normalizedAliases) {
    if (normalizedTask.includes(normalizedAlias)) {
      best = Math.max(best, normalizedAlias.length >= 2 ? 40 : 30)
    }
  }
  if (best > 0) return best
  for (const normalizedAlias of normalizedAliases) {
    const simplifiedAlias = toSimplified(normalizedAlias)
    if (simplifiedAlias.length > 0 && simplifiedTask.includes(simplifiedAlias)) {
      best = Math.max(best, simplifiedAlias.length >= 2 ? 35 : 30)
    }
  }
  return best
}

function scorePinyinMatch(
  normalizedName: string,
  normalizedAliases: readonly string[],
  pinyinTask: string,
): number {
  const pinyinName = normalizedName.length > 0 ? toPinyin(normalizedName) : ""
  if (pinyinName.length > 0 && pinyinTask.includes(pinyinName)) return 20
  const hasPinyinAlias = normalizedAliases.some((a) => {
    const pa = toPinyin(a)
    return pa.length > 0 && pinyinTask.includes(pa)
  })
  return hasPinyinAlias ? 10 : 0
}

function scoreAuraBindingMatch(
  binding: CharacterAuraBinding,
  matchingText: string,
  normalizedTask: string,
  pinyinTask: string,
  simplifiedTask: string,
  tokens: ReadonlySet<string>,
): number {
  const normalizedName = normalizeCharacterText(binding.characterName)
  const nameScore = scoreNameMatch(
    binding.characterName,
    normalizedName,
    matchingText,
    normalizedTask,
    simplifiedTask,
    tokens,
  )
  if (nameScore > 0) return nameScore

  const aliases = (binding.aliases ?? []).filter((alias) => alias.trim().length > 0)
  const normalizedAliases = aliases.map((alias) => normalizeCharacterText(alias)).filter((n) => n.length > 0)
  const aliasScore = scoreAliasMatch(aliases, normalizedAliases, matchingText, normalizedTask, simplifiedTask, tokens)
  if (aliasScore > 0) return aliasScore

  const pinyinScore = scorePinyinMatch(normalizedName, normalizedAliases, pinyinTask)
  if (pinyinScore > 0) return pinyinScore

  return binding.characterName.length === 0 ? 1 : 0
}

export async function buildCharacterAuraContext(
  projectPath: string,
  task: string,
  options: BuildCharacterAuraContextOptions = {},
): Promise<string> {
  const store = await loadCharacterAuraStore(projectPath)
  if (store.bindings.length === 0) return ""
  const allAuras = [...BUILT_IN_CHARACTER_AURAS, ...store.customAuras]
  const matchingText = [task, options.matchingText ?? ""].filter(Boolean).join("\n")
  const normalizedTask = normalizeCharacterText(matchingText)
  const pinyinTask = toPinyin(normalizedTask)
  const simplifiedTask = toSimplified(normalizedTask)
  const tokens = new Set(matchingText.split(/[\s，。、『』《》：:；;,.!?！？\-]+/).filter(Boolean))
  const matched = store.bindings
    .map((binding, index) => ({
      binding,
      index,
      score: scoreAuraBindingMatch(binding, matchingText, normalizedTask, pinyinTask, simplifiedTask, tokens),
    }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((item) => item.binding)
  const effectiveMatched = matched.length > 0 || !options.fallbackAuraId
    ? matched
    : store.bindings.filter((binding) => binding.auraId === options.fallbackAuraId)
  if (effectiveMatched.length === 0) return ""
  if (options.previewMode === "writing") {
    return buildCharacterAuraWritingPreview(task, effectiveMatched, allAuras)
  }
  const MAX_ACTIVE_AURAS = 3
  const MAX_AURA_CONTEXT_CHARS = 4400
  const GUARDRAIL_LINE = "- 角色灵魂必须服从大纲、人物小传、角色认知和正史规则，不得覆盖或改写硬性设定。"
  const selectedBindings = effectiveMatched.slice(0, MAX_ACTIVE_AURAS)
  const charCount = selectedBindings.length
  const summaryBudget = charCount <= 1
    ? { maxSkillChars: 700, maxResearchChars: 220 }
    : charCount === 2
      ? { maxSkillChars: 450, maxResearchChars: 150 }
      : { maxSkillChars: 300, maxResearchChars: 100 }

  const sections: string[] = []
  for (const binding of selectedBindings) {
    const aura = allAuras.find((item) => item.id === binding.auraId)
    if (!aura) continue
    const expressionText = aura.expressionDna ?? aura.corpus
    const styleText = aura.styleDescription?.trim() ?? ""
    const lines: string[] = [
      `- ${binding.characterName}：${aura.name}`,
      `  - 人物分类：${aura.category ?? "自定义灵魂"}`,
    ]
    if (styleText && styleText !== expressionText.trim()) {
      lines.push(`  - 灵魂摘要：${aura.styleDescription}`)
    }
    lines.push(
      `  - 怎么说话 / 表达特征：${expressionText}`,
      `  - 怎么想 / 心智模型：${aura.mentalModel ?? aura.styleDescription}`,
      `  - 怎么判断 / 决策启发式：${aura.decisionHeuristics ?? aura.behaviorRules}`,
      `  - 什么不做 / 价值观反模式：${aura.valueAntiPatterns ?? aura.notes}`,
      `  - 知道局限 / 诚实边界：${aura.honestyBoundaries ?? aura.boundaries}`,
      ...(await buildCompressedSkillSummary(aura, projectPath, summaryBudget)),
    )
    sections.push(lines.join("\n"))
  }
  if (sections.length === 0) return ""
  const omittedCount = effectiveMatched.length - selectedBindings.length
  const omissionLine = omittedCount > 0
    ? `- 其余 ${omittedCount} 位匹配角色灵魂已按本章上限（最多 ${MAX_ACTIVE_AURAS} 位）省略。`
    : ""
  const footer = [omissionLine, GUARDRAIL_LINE].filter(Boolean).join("\n")
  const maxBodyChars = Math.max(400, MAX_AURA_CONTEXT_CHARS - footer.length - 1)
  let body = sections.join("\n")
  if (body.length > maxBodyChars) {
    body = `${body.slice(0, maxBodyChars - 1)}…`
  }
  return `${body}\n${footer}`
}

async function buildCompressedSkillSummary(
  aura: CharacterAura,
  projectPath?: string,
  budget: { maxSkillChars: number; maxResearchChars: number } = { maxSkillChars: 700, maxResearchChars: 220 },
): Promise<string[]> {
  if (!aura.skillFolder) return []
  const lines: string[] = []
  let skillReadFailed = false
  let researchReadFailed = false
  try {
    const skill = await loadCharacterAuraSkillDocument(aura, projectPath)
    const summary = compressMarkdownForAuraContext(skill, budget.maxSkillChars)
    if (summary) lines.push(`  - 灵魂文档压缩摘要：${summary}`)
  } catch {
    skillReadFailed = true
  }
  const researchSummaries: string[] = []
  for (const file of CHARACTER_AURA_RESEARCH_FILES) {
    try {
      const document = await loadCharacterAuraResearchDocument(aura, file.fileName, projectPath)
      const summary = compressMarkdownForAuraContext(document, budget.maxResearchChars)
      if (summary) researchSummaries.push(`${file.label}：${summary}`)
    } catch {
      researchReadFailed = true
    }
  }
  if (researchSummaries.length > 0) lines.push(`  - 研究文件压缩摘要：${researchSummaries.join("；")}`)
  if (skillReadFailed || researchReadFailed) lines.push("  - 灵魂文档读取失败，已降级使用结构化灵魂字段。")
  return lines
}

export async function loadCharacterAuraSkillDocument(aura: CharacterAura, projectPath?: string): Promise<string> {
  if (!aura.skillFolder) return ""
  return readSkillFileWithFallback(joinPath(aura.skillFolder, "SKILL.md"), projectPath)
}

export async function loadCharacterAuraResearchDocument(
  aura: CharacterAura,
  fileName: typeof CHARACTER_AURA_RESEARCH_FILES[number]["fileName"],
  projectPath?: string,
): Promise<string> {
  if (!aura.skillFolder) return ""
  return readSkillFileWithFallback(joinPath(aura.skillFolder, "references", "research", fileName), projectPath)
}

import { isTauri } from "@/lib/platform"
function isAbsoluteSkillPath(filePath: string): boolean {
  return filePath.startsWith("/") || filePath.startsWith("\\") || /^[a-zA-Z]:[\\/]/.test(filePath)
}

async function readSkillFileWithFallback(filePath: string, projectPath?: string): Promise<string> {
  const isRelative = !isAbsoluteSkillPath(filePath)
  let normalizedProjectRoot = ""
  if (isRelative && projectPath) {
    const { normalizePath } = await import("./character-aura-utils")
    normalizedProjectRoot = normalizePath(projectPath)
    try {
      return await readFile(joinPath(normalizedProjectRoot, filePath))
    } catch {
      // 项目目录下未命中时，继续尝试直接路径与打包资源目录
    }
  }
  try {
    return await readFile(filePath)
  } catch (error) {
    const roots: string[] = []
    
    // 项目目录（相对路径前面已优先尝试，此处避免重复探测）
    if (projectPath && !normalizedProjectRoot) {
      const { normalizePath } = await import("./character-aura-utils")
      roots.push(normalizePath(projectPath))
    }
    
    // Tauri 环境：尝试获取可执行文件目录和资源目录
    if (isTauri()) {
      try {
        const { getExecutableDir, getResourceDir } = await import("@/commands/fs")
        try {
          const exeDir = await getExecutableDir()
          roots.push(exeDir)
          // 便携版：skills 直接在 exe 旁边
          // 安装版：skills 在 exe 目录下的 _up_ 子目录中
          roots.push(joinPath(exeDir, "_up_"))
          // 也尝试 exe 的上一级目录
          const parentDir = exeDir.replace(/[\\/][^\\/]+[\\/]?$/, "")
          if (parentDir && parentDir !== exeDir) roots.push(parentDir)
        } catch {
          logger.warn("character-aura-context", "silent-degrade: 降级返回空值（吞错已标记）", { line: 157 })
        }
        try {
          const resDir = await getResourceDir()
          roots.push(resDir)
          // Tauri NSIS 安装版把 ../skills 放到 _up_/skills
          roots.push(joinPath(resDir, "_up_"))
        } catch {
          logger.warn("character-aura-context", "silent-degrade: 降级返回空值（吞错已标记）", { line: 163 })
        }
      } catch {
        /* v8 ignore next -- 台账 character-aura-context.ts L169：外层 catch 只接动态 import("@/commands/fs") 的失败；其内两个子 try（L148/L158）已各自吞掉调用错误，模块导入本身在本仓恒可用 */
        logger.warn("character-aura-context", "silent-degrade: 降级返回空值（吞错已标记）", { line: 164 })
      }

      try {
        const { resourceDir } = await import("@tauri-apps/api/path")
        try {
          const resDir = await resourceDir()
          roots.push(resDir)
          roots.push(joinPath(resDir, "_up_"))
        } catch {
          logger.warn("character-aura-context", "silent-degrade: 降级返回空值（吞错已标记）", { line: 172 })
        }
      } catch {
        logger.warn("character-aura-context", "silent-degrade: 降级返回空值（吞错已标记）", { line: 173 })
      }
    }
    
    // 去重
    const uniqueRoots = [...new Set(roots.filter(Boolean))]
    
    for (const root of uniqueRoots) {
      try {
        const fullPath = joinPath(root, filePath)
        return await readFile(fullPath)
      } catch {
        logger.warn("character-aura-context", "silent-degrade: 降级返回空值（吞错已标记）", { line: 185 })
      }
    }
    
    throw error
  }
}

function buildCharacterAuraWritingPreview(
  task: string,
  bindings: CharacterAuraBinding[],
  allAuras: CharacterAura[],
): string {
  const normalizedTask = task.trim()
  const sections = bindings
    .map((binding) => {
      const aura = allAuras.find((item) => item.id === binding.auraId)
      if (!aura) return ""
      const expression = summarizeAuraPreviewField(aura.expressionDna ?? aura.styleDescription)
      const mental = summarizeAuraPreviewField(aura.mentalModel ?? aura.corpus)
      const decision = summarizeAuraPreviewField(aura.decisionHeuristics ?? aura.behaviorRules)
      const avoid = summarizeAuraPreviewField(aura.valueAntiPatterns ?? aura.notes)
      return [
        `【本次写作会怎样塑造「${binding.characterName}」】`,
        `这段内容只借用这类灵魂的气质、语气、判断方式和表达倾向来塑造「${binding.characterName}」，不会把灵魂原型的人生经历、时代背景、历史使命或成就直接写进正文。`,
        `任务场景：${normalizedTask}`,
        "",
        "【会体现哪些风格影响】",
        `- 表达方式：${expression}`,
        `- 思考方式：${mental}`,
        `- 决策方式：${decision}`,
        `- 写作时要避免：${avoid}`,
        "",
        "【示例写法】",
        buildCharacterAuraPreviewExcerpt(binding.characterName, normalizedTask, aura),
      ].join("\n")
    })
    .filter(Boolean)
  return sections.join("\n\n")
}

function summarizeAuraPreviewField(value: string | undefined): string {
  const normalized = (value ?? "").replace(/\s+/g, " ").trim()
  if (!normalized) return "保持当前任务需要的角色状态，不额外偏离剧情目标。"
  const sentence = normalized.split(/[。！？!?]/).map((part) => part.trim()).find(Boolean) ?? normalized
  return sentence
}

function buildCharacterAuraPreviewExcerpt(characterName: string, task: string, aura: CharacterAura): string {
  const expression = summarizeAuraPreviewField(aura.expressionDna ?? aura.styleDescription)
  const decision = summarizeAuraPreviewField(aura.decisionHeuristics ?? aura.behaviorRules)
  return `这段剧情里，${characterName}会先贴住当前场景和关系变化来行动，不额外补写灵魂原型的个人经历或历史包袱。围绕「${task}」这个任务，落笔时会更强调${expression}；真正做决定时，会更明显体现出${decision}，让角色呈现出稳定一致的气质和表达倾向。`
}

export async function hasCharacterProfile(projectPath: string, characterName: string): Promise<boolean> {
  const knownCharacters = await listBindableNovelCharacters(projectPath)
  const normalizedTarget = normalizeCharacterText(characterName)
  if (knownCharacters.some((name) => normalizeCharacterText(name) === normalizedTarget)) return true
  const results = await searchWiki(projectPath, `${characterName} 人物小传 人物设定`)
  for (const result of results) {
    const text = [result.title, result.snippet].join("\n")
    if (/人物小传|人物设定/.test(text) && text.includes(characterName)) return true
    try {
      const content = await readFile(result.path)
      if (/人物小传|人物设定/.test(content) && content.includes(characterName)) return true
    } catch (err) {
      logger.warn("Character Aura", "readFile failed for research file", { error: toErrorMessage(err) })
    }
  }
  return false
}
