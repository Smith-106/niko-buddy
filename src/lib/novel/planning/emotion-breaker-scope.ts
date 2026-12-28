// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * emotion-breaker-scope.ts — 情绪熔断器角色阵营过滤（Issue #61，机械层零 LLM）。
 *
 * 反派 / 敌对阵营角色的负面情绪属于剧情爽点（吃瘪/破防/受挫），不应触发全局
 * `emotion_circuit_breaker_tripped` P0 熔断阻断主角写作。
 *
 * 读取来源（全零 LLM、只读、缺失优雅降级）：
 * 1. `.novel/book-rules.json` 的 `protagonist.name`（主角永不被误排除）；
 * 2. `wiki/entities/characters/*.md` 与 `QM/entities/characters/*.md` 的 frontmatter /
 *    首部定位元数据（`name` / `role` / `camp` / `faction` / `alignment` / `aliases`）。
 */

import { listDirectory, readFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import type { EmotionLedgerStore } from "@/lib/novel/character/character-state"
import { loadBookRulesReadOnly } from "./book-rules"

export interface EmotionCircuitBreakerOptions {
  /** 仅纳入熔断器判定的角色名白名单（可选；提供且非空时仅白名单内角色可触发熔断）。 */
  includedCharacterNames?: ReadonlyArray<string> | ReadonlySet<string>
  /** 从熔断器判定中排除的角色名集合（如反派、敌对势力角色）。 */
  excludedCharacterNames?: ReadonlyArray<string> | ReadonlySet<string>
}

export interface EmotionBreakerRoleScope extends EmotionCircuitBreakerOptions {
  /** 明确识别出的主角名集合（永不被反派关键词误排除）。 */
  protagonistNames: string[]
  /** 明确识别为反派/敌对并排除出熔断器判定的角色名集合。 */
  excludedCharacterNames: string[]
}

const ANTAGONIST_ROLE_PATTERN =
  /反派|敌对|宿敌|幕后黑手|大反派|死敌|仇敌|恶役|邪派|魔头|敌方|反角|头号对手|核心对手|\b(?:villain|antagonist|enemy|boss|nemesis)\b/i

const PROTAGONIST_OR_ALLY_ROLE_PATTERN =
  /主角|男主|女主|第一主角|核心主角|视角人物|\bPOV\b|同盟|盟友|正派|伙伴|队友|挚友|\b(?:protagonist|hero|heroine|ally|companion)\b/i

function toNormalizedNameSet(
  values?: ReadonlyArray<string> | ReadonlySet<string>,
): Set<string> {
  const out = new Set<string>()
  if (!values) return out
  for (const item of values) {
    if (typeof item !== "string") continue
    const trimmed = item.trim()
    if (trimmed) out.add(trimmed)
  }
  return out
}

function unquoteScalar(raw: string): string {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

function parseAliasesField(raw: string): string[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  const inner =
    trimmed.startsWith("[") && trimmed.endsWith("]")
      ? trimmed.slice(1, -1)
      : trimmed
  return inner
    .split(/[,，、|/]/)
    .map((item) => unquoteScalar(item))
    .filter(Boolean)
}

interface ParsedCharacterRoleMeta {
  name: string
  aliases: string[]
  roleText: string
}

/**
 * 从角色卡 Markdown 提取角色名、别名与定位/阵营文本（纯机械解析，零 LLM）。
 */
export function parseCharacterEntityRoleMeta(
  markdown: string,
  fallbackName: string,
): ParsedCharacterRoleMeta {
  let name = fallbackName.trim()
  const aliases: string[] = []
  const roleParts: string[] = []

  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)
  if (fmMatch) {
    const lines = fmMatch[1].split(/\r?\n/)
    for (const line of lines) {
      const kv = /^\s*([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line)
      if (!kv) continue
      const key = kv[1].toLowerCase()
      const val = unquoteScalar(kv[2])
      if (!val) continue
      if (key === "name" || key === "title") {
        name = val
      } else if (key === "role" || key === "camp" || key === "faction" || key === "alignment" || key === "side" || key === "identity") {
        roleParts.push(val)
      } else if (key === "aliases" || key === "alias") {
        aliases.push(...parseAliasesField(kv[2]))
      }
    }
  }

  // 兼容无 YAML frontmatter 的旧格式角色文档（取前 20 行中的“定位/阵营/身份/角色”行）
  const headLines = markdown.split(/\r?\n/).slice(0, 25)
  for (const rawLine of headLines) {
    const line = rawLine.trim()
    const match = /^(?:[-*]\s*)?(?:\*{1,2})?(?:角色定位|定位|阵营|身份|立场|role|camp|alignment)(?:\*{1,2})?\s*[：:]\s*(.+)$/i.exec(line)
    if (match && match[1].trim()) {
      roleParts.push(match[1].trim())
    }
  }

  return {
    name,
    aliases: Array.from(new Set(aliases)),
    roleText: roleParts.join(" "),
  }
}

/** 判断角色定位文本是否属于反派/敌对阵营（命中反派词且非主角/盟友词）。 */
export function isAntagonistRoleText(roleText: string): boolean {
  const normalized = roleText.trim()
  if (!normalized) return false
  if (PROTAGONIST_OR_ALLY_ROLE_PATTERN.test(normalized)) return false
  return ANTAGONIST_ROLE_PATTERN.test(normalized)
}

/**
 * 按阵营/白名单过滤用于情绪熔断器判定的账本条目（纯函数，不修改原 store）。
 * 当 options 未提供或 included/excluded 均为空时原样返回，100% 向后兼容。
 */
export function filterEmotionLedgerForBreaker(
  store: EmotionLedgerStore,
  options?: EmotionCircuitBreakerOptions,
): EmotionLedgerStore {
  if (!options) return store
  const included = toNormalizedNameSet(options.includedCharacterNames)
  const excluded = toNormalizedNameSet(options.excludedCharacterNames)
  if (included.size === 0 && excluded.size === 0) return store

  const entries = store.entries.filter((entry) => {
    const name = entry.characterName.trim()
    if (included.size > 0) {
      return included.has(name)
    }
    return !excluded.has(name)
  })

  return {
    ...store,
    entries,
  }
}

async function scanCharacterDirForAntagonists(
  dir: string,
  protagonistSet: Set<string>,
  excludedSet: Set<string>,
): Promise<void> {
  let entries: Array<{ name: string; path: string; is_dir: boolean }>
  try {
    entries = await listDirectory(dir)
  } catch (err) {
    logger.warn("emotion-breaker-scope", "character entity directory unavailable (non-fatal)", {
      dir,
      error: toErrorMessage(err),
    })
    return
  }
  for (const item of entries) {
    if (item.is_dir || !item.name.toLowerCase().endsWith(".md")) continue
    let markdown: string
    try {
      markdown = await readFile(item.path)
    } catch (err) {
      logger.warn("emotion-breaker-scope", "failed to read character card for emotion breaker scope", {
        path: item.path,
        error: toErrorMessage(err),
      })
      continue
    }
    const meta = parseCharacterEntityRoleMeta(markdown, item.name.replace(/\.md$/i, ""))
    if (!meta.name) continue
    if (PROTAGONIST_OR_ALLY_ROLE_PATTERN.test(meta.roleText)) {
      protagonistSet.add(meta.name)
      continue
    }
    if (!isAntagonistRoleText(meta.roleText) || protagonistSet.has(meta.name)) continue
    excludedSet.add(meta.name)
    for (const alias of meta.aliases) {
      if (!protagonistSet.has(alias)) excludedSet.add(alias)
    }
  }
}

/**
 * 扫描项目规则与角色卡，自动识别应从情绪熔断器排除的反派/敌对角色（零 LLM、只读）。
 * 任意目录/文件缺失或读取异常均记录告警并降级为空集合，不阻断健康审计与写作主链。
 */
export async function loadEmotionBreakerRoleScope(
  projectPath: string,
): Promise<EmotionBreakerRoleScope> {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  if (!root) {
    return { protagonistNames: [], excludedCharacterNames: [] }
  }

  const protagonistSet = new Set<string>()
  try {
    const bookRulesRes = await loadBookRulesReadOnly(root)
    const protagonistName = bookRulesRes.rules.protagonist?.name?.trim()
    if (protagonistName) protagonistSet.add(protagonistName)
  } catch (err) {
    logger.warn("emotion-breaker-scope", "failed to load book rules for emotion breaker scope", {
      projectPath: root,
      error: toErrorMessage(err),
    })
  }

  const excludedSet = new Set<string>()
  await scanCharacterDirForAntagonists(`${root}/wiki/entities/characters`, protagonistSet, excludedSet)
  await scanCharacterDirForAntagonists(`${root}/QM/entities/characters`, protagonistSet, excludedSet)

  for (const protagonist of protagonistSet) {
    excludedSet.delete(protagonist)
  }

  return {
    protagonistNames: Array.from(protagonistSet),
    excludedCharacterNames: Array.from(excludedSet),
  }
}
