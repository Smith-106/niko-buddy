/**
 * Character Aura Module - MIT Licensed Implementation
 * 
 * Copyright © 2024 Niko Buddy Team
 * 
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * 
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 * 
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import { createDirectory, getExecutableDir, getResourceDir, readFile, writeFileAtomic } from "@/commands/fs"
import { joinPath, normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { searchWiki } from "@/lib/search"
import { isTauri } from "@/lib/platform"
import { pinyin } from "pinyin-pro"
import { BUILT_IN_CHARACTER_AURAS } from "./character-aura-builtin"
import { toSimplified as toSimplifiedUtil } from "./character-aura-utils"
import { listBindableNovelCharacters } from "./bindable-characters"
import {
  CHARACTER_AURA_RESEARCH_FILES,
  type BuildCharacterAuraContextOptions,
  type CharacterAura,
  type CharacterAuraBinding,
  type CharacterAuraInput,
  type CharacterAuraResearchFileName,
  type CharacterAuraStore,
} from "./character-aura-types"
import {
  storedCustomResearchMarkdown,
  storedCustomSkillMarkdown,
} from "./character-aura-markdown"

export {
  CHARACTER_AURA_RESEARCH_FILES,
  type BuildCharacterAuraContextOptions,
  type CharacterAura,
  type CharacterAuraBinding,
  type CharacterAuraGenerationOptions,
  type CharacterAuraGenerationProgress,
  type CharacterAuraInput,
  type CharacterAuraResearchFileName,
  type CharacterAuraStore,
  type CustomCharacterAuraSkillInput,
  type GeneratedCharacterAuraSkillInput,
} from "./character-aura-types"

/**
 * 把中文文本转为无音调小写拼音，用于拼音模糊匹配
 * 使用 pinyin-pro 库（MIT licensed）
 */
export function toPinyin(text: string): string {
  try {
    return pinyin(text, { toneType: "none", type: "array" }).join("").toLowerCase()
  } catch (err) {
    logger.warn("character-aura", "toPinyin conversion failed, fallback lowercase", { error: toErrorMessage(err) })
    return text.toLowerCase()
  }
}

/**
 * 繁体中文转简体中文
 * 使用本地映射表，基于 GB18030 规范推导的字符映射规则
 * 覆盖约 247 个常见繁体字场景
 */
export function toSimplified(text: string): string {
  return toSimplifiedUtil(text)
}

export const CHARACTER_AURA_BINDING_BLOCK_MESSAGE = "请先在大纲中添加人物小传或人物设定，再绑定角色灵魂"
export const CHARACTER_AURA_INVALID_AURA_MESSAGE = "请选择有效的角色灵魂"

export { BUILT_IN_CHARACTER_AURAS }

const pendingAuraStoreLoads = new Map<string, Promise<CharacterAuraStore>>()

export async function loadCharacterAuraStore(projectPath: string): Promise<CharacterAuraStore> {
  const key = storePath(projectPath)
  let inFlight = pendingAuraStoreLoads.get(key)
  if (!inFlight) {
    inFlight = (async (): Promise<CharacterAuraStore> => {
      try {
        const raw = await readFile(key)
        const parsed = JSON.parse(raw) as Partial<CharacterAuraStore>
        return {
          customAuras: Array.isArray(parsed.customAuras) ? parsed.customAuras : [],
          bindings: Array.isArray(parsed.bindings) ? parsed.bindings : [],
        }
      } catch (err) {
        logger.warn("character-aura", "loadCharacterAuraStore failed, fallback empty", { projectPath, error: toErrorMessage(err) })
        return { customAuras: [], bindings: [] }
      }
    })().finally(() => {
      if (pendingAuraStoreLoads.get(key) === inFlight) {
        pendingAuraStoreLoads.delete(key)
      }
    })
    pendingAuraStoreLoads.set(key, inFlight)
  }
  const store = await inFlight
  return {
    customAuras: [...store.customAuras],
    bindings: [...store.bindings],
  }
}

export async function saveCharacterAuraStore(projectPath: string, store: CharacterAuraStore): Promise<void> {
  pendingAuraStoreLoads.delete(storePath(projectPath))
  await writeFileAtomic(storePath(projectPath), JSON.stringify(store, null, 2))
}

export async function listCharacterAuras(projectPath: string): Promise<CharacterAura[]> {
  const store = await loadCharacterAuraStore(projectPath)
  return [...BUILT_IN_CHARACTER_AURAS, ...store.customAuras]
}

export async function createCustomCharacterAura(projectPath: string, input: CharacterAuraInput): Promise<CharacterAura> {
  const store = await loadCharacterAuraStore(projectPath)
  const now = Date.now()
  const aura: CharacterAura = {
    id: `custom-${now}-${Math.random().toString(36).slice(2, 8)}`,
    builtIn: false,
    ...input,
    createdAt: now,
    updatedAt: now,
  }
  store.customAuras.push(aura)
  await saveCharacterAuraStore(projectPath, store)
  return aura
}

export async function updateCustomCharacterAura(projectPath: string, auraId: string, patch: Partial<CharacterAuraInput>): Promise<CharacterAura> {
  const store = await loadCharacterAuraStore(projectPath)
  const index = store.customAuras.findIndex((aura) => aura.id === auraId)
  if (index < 0) throw new Error("未找到自定义灵魂")
  const updated = { ...store.customAuras[index], ...patch, builtIn: false, updatedAt: Date.now() }
  store.customAuras[index] = updated
  await saveCharacterAuraStore(projectPath, store)
  await syncStoredCustomAuraFiles(updated)
  return updated
}

export async function deleteCustomCharacterAura(projectPath: string, auraId: string): Promise<CharacterAuraStore> {
  const store = await loadCharacterAuraStore(projectPath)
  const nextStore = {
    customAuras: store.customAuras.filter((aura) => aura.id !== auraId),
    bindings: store.bindings.filter((binding) => binding.auraId !== auraId),
  }
  await saveCharacterAuraStore(projectPath, nextStore)
  return nextStore
}

export async function bindCharacterAura(projectPath: string, binding: CharacterAuraBinding): Promise<CharacterAuraStore> {
  const store = await loadCharacterAuraStore(projectPath)
  const allAuras = [...BUILT_IN_CHARACTER_AURAS, ...store.customAuras]
  if (!allAuras.some((aura) => aura.id === binding.auraId)) throw new Error(CHARACTER_AURA_INVALID_AURA_MESSAGE)
  const characterName = binding.characterName.trim()
  const hasProfile = await hasCharacterProfile(projectPath, characterName)
  if (!hasProfile) throw new Error(CHARACTER_AURA_BINDING_BLOCK_MESSAGE)
  const nextBinding = { ...binding, characterName }
  const existingIndex = store.bindings.findIndex((item) => item.characterName === characterName)
  const bindings = existingIndex >= 0
    ? store.bindings.map((item, index) => (index === existingIndex ? nextBinding : item))
    : [...store.bindings, nextBinding]
  const nextStore = { ...store, bindings }
  await saveCharacterAuraStore(projectPath, nextStore)
  return nextStore
}

export async function unbindCharacterAura(
  projectPath: string,
  characterName: string,
  auraId?: string,
): Promise<CharacterAuraStore> {
  const store = await loadCharacterAuraStore(projectPath)
  const normalizedCharacterName = characterName.trim()
  const bindings = store.bindings.filter((binding) => {
    if (binding.characterName !== normalizedCharacterName) return true
    if (auraId && binding.auraId !== auraId) return true
    return false
  })
  const nextStore = { ...store, bindings }
  await saveCharacterAuraStore(projectPath, nextStore)
  return nextStore
}

export async function getCharacterAuraBindings(projectPath: string): Promise<CharacterAuraBinding[]> {
  return (await loadCharacterAuraStore(projectPath)).bindings
}

export async function loadCharacterAuraSkillDocument(aura: CharacterAura, projectPath?: string): Promise<string> {
  if (!aura.skillFolder) return ""
  return readSkillFileWithFallback(joinPath(aura.skillFolder, "SKILL.md"), projectPath)
}

export async function loadCharacterAuraResearchDocument(aura: CharacterAura, fileName: CharacterAuraResearchFileName, projectPath?: string): Promise<string> {
  if (!aura.skillFolder) return ""
  return readSkillFileWithFallback(joinPath(aura.skillFolder, "references", "research", fileName), projectPath)
}

async function buildCompressedSkillSummary(
  aura: CharacterAura,
  projectPath?: string,
  budget: { maxSkillChars: number; maxResearchChars: number } = { maxSkillChars: 700, maxResearchChars: 220 },
): Promise<string[]> {
  if (!aura.skillFolder) return []
  const lines: string[] = []
  const [skillResult, researchResults] = await Promise.all([
    loadCharacterAuraSkillDocument(aura, projectPath)
      .then((skill) => ({ ok: true as const, summary: compressMarkdownForAuraContext(skill, budget.maxSkillChars) }))
      .catch((err) => {
        logger.warn("character-aura", "loadCharacterAuraSkillDocument failed, degrading summary", { auraId: aura.id, error: toErrorMessage(err) })
        return { ok: false as const, summary: "" }
      }),
    Promise.all(
      CHARACTER_AURA_RESEARCH_FILES.map((file) =>
        loadCharacterAuraResearchDocument(aura, file.fileName, projectPath)
          .then((document) => ({
            ok: true as const,
            summary: compressMarkdownForAuraContext(document, budget.maxResearchChars),
            label: file.label,
          }))
          .catch((err) => {
            logger.warn("character-aura", "loadCharacterAuraResearchDocument failed, degrading summary", { auraId: aura.id, fileName: file.fileName, error: toErrorMessage(err) })
            return { ok: false as const, summary: "", label: file.label }
          }),
      ),
    ),
  ])
  if (skillResult.ok && skillResult.summary) {
    lines.push(`  - 灵魂文档压缩摘要：${skillResult.summary}`)
  }
  const researchSummaries: string[] = []
  let researchReadFailed = false
  for (const item of researchResults) {
    if (!item.ok) {
      researchReadFailed = true
    } else if (item.summary) {
      researchSummaries.push(`${item.label}：${item.summary}`)
    }
  }
  if (researchSummaries.length > 0) lines.push(`  - 研究文件压缩摘要：${researchSummaries.join("；")}`)
  if (!skillResult.ok || researchReadFailed) lines.push("  - 灵魂文档读取失败，已降级使用结构化灵魂字段。")
  return lines
}

function compressMarkdownForAuraContext(markdown: string, maxLength: number): string {
  const cleanedLines = markdown
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("---") && !line.startsWith("name:") && !line.startsWith("description:"))
  const structuredLines = cleanedLines.filter((line) => line.startsWith("#") || line.startsWith("-") || line.includes("：") || line.includes(":"))
  const sourceLines = structuredLines.length > 0 ? structuredLines : cleanedLines
  const compact = sourceLines.join(" ").replace(/\s+/g, " ").slice(0, maxLength)
  return compact.length === maxLength ? `${compact}…` : compact
}

/** 把文本转为无音调小写拼音音节数组，保留音节边界避免无分隔符拼接跨音节误匹配。 */
function toPinyinSyllables(text: string): string[] {
  if (!text.trim()) return []
  try {
    const raw = pinyin(text, { toneType: "none", type: "array" })
    const syllables: string[] = []
    let asciiBuf = ""
    const flushAscii = () => {
      if (!asciiBuf) return
      for (const part of asciiBuf.toLowerCase().split(/[^a-z0-9]+/)) {
        if (part) syllables.push(part)
      }
      asciiBuf = ""
    }
    for (const item of raw) {
      const token = String(item ?? "")
      if (/^[a-z0-9]$/i.test(token) || /^[^a-z0-9\u4e00-\u9fff]+$/i.test(token)) {
        asciiBuf += token
      } else {
        flushAscii()
        const clean = token.trim().toLowerCase()
        if (clean) syllables.push(clean)
      }
    }
    flushAscii()
    return syllables
  } catch (err) {
    logger.warn("character-aura", "toPinyinSyllables failed, fallback token split", { error: toErrorMessage(err) })
    return text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  }
}

/** 仅对 >=2 音节姓名/别名执行音节边界匹配，或匹配任务原文中独立出现的拉丁拼音整词。 */
function matchesPinyinBoundary(
  taskSyllables: readonly string[],
  latinTaskTokens: ReadonlySet<string>,
  nameSyllables: readonly string[],
): boolean {
  if (nameSyllables.length < 2) return false
  for (let i = 0; i <= taskSyllables.length - nameSyllables.length; i += 1) {
    let matched = true
    for (let j = 0; j < nameSyllables.length; j += 1) {
      if (taskSyllables[i + j] !== nameSyllables[j]) {
        matched = false
        break
      }
    }
    if (matched) return true
  }
  const joined = nameSyllables.join("")
  return joined.length >= 2 && latinTaskTokens.has(joined)
}

function matchesCharacterCandidate(
  rawTerm: string,
  matchingText: string,
  normalizedTask: string,
  simplifiedTask: string,
  tokens: ReadonlySet<string>,
  taskSyllables: readonly string[],
  latinTaskTokens: ReadonlySet<string>,
): boolean {
  const trimmed = rawTerm.trim()
  if (!trimmed) return false
  if (tokens.has(trimmed)) return true
  const normalized = normalizeCharacterText(trimmed)
  // 单字/过短人名禁止无界子串/简繁/拼音模糊匹配，防止跨角色误命中
  if (normalized.length < 2) return false
  if (matchingText.includes(trimmed) || normalizedTask.includes(normalized)) return true
  const simplified = toSimplified(normalized)
  if (simplified.length >= 2 && simplifiedTask.includes(simplified)) return true
  return matchesPinyinBoundary(taskSyllables, latinTaskTokens, toPinyinSyllables(normalized))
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
  const taskSyllables = toPinyinSyllables(normalizedTask)
  const latinTaskTokens = new Set((matchingText.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(Boolean))
  const simplifiedTask = toSimplified(normalizedTask)
  const tokens = new Set(matchingText.split(/[\s，。、『』「」《》\u201C\u201D"'()（）【】[\]：:；;,.!?！？\-]+/).filter(Boolean))
  const matched = store.bindings.filter((binding) => {
    if (
      matchesCharacterCandidate(
        binding.characterName,
        matchingText,
        normalizedTask,
        simplifiedTask,
        tokens,
        taskSyllables,
        latinTaskTokens,
      )
    ) {
      return true
    }
    const aliases = (binding.aliases ?? []).filter((alias) => alias.trim().length > 0)
    return aliases.some((alias) =>
      matchesCharacterCandidate(
        alias,
        matchingText,
        normalizedTask,
        simplifiedTask,
        tokens,
        taskSyllables,
        latinTaskTokens,
      ),
    )
  })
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

  const sections = (
    await Promise.all(
      selectedBindings.map(async (binding) => {
        const aura = allAuras.find((item) => item.id === binding.auraId)
        if (!aura) return null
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
        return lines.join("\n")
      }),
    )
  ).filter((section): section is string => section !== null)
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

async function hasCharacterProfile(projectPath: string, characterName: string): Promise<boolean> {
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

export { listBindableNovelCharacters } from "./bindable-characters"
export { createCustomCharacterAuraFromGeneratedSkill, createCustomCharacterAuraSkill } from "./character-aura-generation"
export {
  collectCustomAuraWebSearch,
  readCustomAuraLocalDocuments,
  readCustomAuraUrls,
} from "./character-aura-document"
export { safeSkillSlug } from "./character-aura-utils"

function isAbsoluteSkillPath(filePath: string): boolean {
  return filePath.startsWith("/") || filePath.startsWith("\\") || /^[a-zA-Z]:[\\/]/.test(filePath)
}

async function readSkillFileWithFallback(filePath: string, projectPath?: string): Promise<string> {
  const isRelative = !isAbsoluteSkillPath(filePath)
  let normalizedProjectRoot = ""
  if (isRelative && projectPath) {
    normalizedProjectRoot = normalizePath(projectPath)
    try {
      return await readFile(joinPath(normalizedProjectRoot, filePath))
    } catch (err) {
      // 项目目录下未命中时，继续尝试直接路径与打包资源目录
      logger.warn("character-aura", "project-relative skill file read failed, falling back", { filePath, error: toErrorMessage(err) })
    }
  }
  try {
    return await readFile(filePath)
  } catch (error) {
    const roots: string[] = []
    
    // 项目目录（相对路径前面已优先尝试，此处避免重复探测）
    if (projectPath && !normalizedProjectRoot) {
      roots.push(normalizePath(projectPath))
    }
    
    // Tauri 环境：尝试获取可执行文件目录和资源目录
    if (isTauri()) {
      try {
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
          logger.warn("character-aura", "silent-degrade: 降级返回空值（吞错已标记）", { line: 801 })
        }
        try {
          const resDir = await getResourceDir()
          roots.push(resDir)
          // Tauri NSIS 安装版把 ../skills 放到 _up_/skills
          roots.push(joinPath(resDir, "_up_"))
        } catch {
          logger.warn("character-aura", "silent-degrade: 降级返回空值（吞错已标记）", { line: 807 })
        }
      } catch {
        logger.warn("character-aura", "silent-degrade: 降级返回空值（吞错已标记）", { line: 808 })
      }

      try {
        const { resourceDir } = await import("@tauri-apps/api/path")
        try {
          const resDir = await resourceDir()
          roots.push(resDir)
          roots.push(joinPath(resDir, "_up_"))
        } catch {
          logger.warn("character-aura", "silent-degrade: 降级返回空值（吞错已标记）", { line: 816 })
        }
      } catch {
        logger.warn("character-aura", "silent-degrade: 降级返回空值（吞错已标记）", { line: 817 })
      }
    }
    
    // 去重
    const uniqueRoots = [...new Set(roots.filter(Boolean))]
    
    for (const root of uniqueRoots) {
      try {
        const fullPath = joinPath(root, filePath)
        return await readFile(fullPath)
      } catch {
        logger.warn("character-aura", "silent-degrade: 降级返回空值（吞错已标记）", { line: 829 })
      }
    }
    
    throw error
  }
}

async function syncStoredCustomAuraFiles(aura: CharacterAura): Promise<void> {
  if (!aura.skillFolder) return
  await createDirectory(aura.skillFolder)
  await createDirectory(joinPath(aura.skillFolder, "references", "research"))
  const existingResearchFiles = await loadExistingResearchFiles(aura.skillFolder)
  await writeFileAtomic(joinPath(aura.skillFolder, "SKILL.md"), storedCustomSkillMarkdown(aura, existingResearchFiles))
  for (const file of CHARACTER_AURA_RESEARCH_FILES) {
    if (existingResearchFiles[file.fileName]?.trim()) continue
    await writeFileAtomic(joinPath(aura.skillFolder, "references", "research", file.fileName), storedCustomResearchMarkdown(aura, file.fileName))
  }
}

async function loadExistingResearchFiles(
  skillFolder: string,
): Promise<Partial<Record<CharacterAuraResearchFileName, string>>> {
  const files: Partial<Record<CharacterAuraResearchFileName, string>> = {}
  const loaded = await Promise.all(
    CHARACTER_AURA_RESEARCH_FILES.map(async (file) => {
      try {
        const content = await readFile(joinPath(skillFolder, "references", "research", file.fileName))
        return { fileName: file.fileName, content: content.trim() ? content : null }
      } catch (err) {
        // 缺失部分研究文件时保持编辑流程可用
        logger.warn("character-aura", "loadExistingResearchFiles skipped missing/unreadable file", { fileName: file.fileName, error: toErrorMessage(err) })
        return { fileName: file.fileName, content: null }
      }
    }),
  )
  for (const item of loaded) {
    if (item.content) files[item.fileName] = item.content
  }
  return files
}

function storePath(projectPath: string): string {
  return `${normalizePath(projectPath)}/.niko-buddy/character-aura.json`
}

function normalizeCharacterText(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/\s+/g, "")
    .replace(/[，。、"'\u2018\u2019\u201c\u201d「」『』：:；;（）()\[\]【】《》<>！？!?,.·-]/g, "")
    .toLowerCase()
}
