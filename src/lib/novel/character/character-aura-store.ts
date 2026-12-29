// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { joinPath, normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import { withProjectLock } from "../novel-locks"
import type {
  CharacterAura,
  CharacterAuraBinding,
  CharacterAuraInput,
  CharacterAuraStore,
  CharacterAuraResearchFileName,
} from "./character-aura-types"
import { CHARACTER_AURA_RESEARCH_FILES } from "./character-aura-types"
import { BUILT_IN_CHARACTER_AURAS } from "./character-aura-builtin"
import { storePath } from "./character-aura-utils"

/**
 * Issue #100 / #114：#100 大瘦身移除的 43 个旧内置灵魂 ID → 现存 8 大商业原型灵魂的确定性映射表。
 * 读取历史项目绑定时自动解析，避免旧项目角色绑定静默悬空。
 */
export const LEGACY_AURA_PRESET_MIGRATION_MAP: Readonly<Record<string, string>> = Object.freeze({
  "builtin-qin-shihuang": "builtin-fuhei-quanmou",
  "builtin-li-shimin": "builtin-fuhei-quanmou",
  "builtin-li-si": "builtin-fuhei-quanmou",
  "builtin-zhao-gao": "builtin-wenrun-weishan",
  "builtin-zhang-liang": "builtin-goudao-laoliu",
  "builtin-steve-jobs": "builtin-fengpi-fanpai",
  "builtin-elon-musk": "builtin-fengpi-fanpai",
  "builtin-zhang-yiming": "builtin-goudao-laoliu",
  "builtin-charlie-munger": "builtin-goudao-laoliu",
  "builtin-zhang-xuefeng": "builtin-shijing-jingming",
  "builtin-sun-yuchen": "builtin-shijing-jingming",
  "builtin-feynman": "builtin-dushe-tucao",
  "builtin-taleb": "builtin-dushe-tucao",
  "builtin-naval": "builtin-gaoleng-jianxiu",
  "builtin-paul-graham": "builtin-goudao-laoliu",
  "builtin-andrej-karpathy": "builtin-gaoleng-jianxiu",
  "builtin-ilya-sutskever": "builtin-gaoleng-jianxiu",
  "builtin-mrbeast": "builtin-shijing-jingming",
  "builtin-wu-zetian": "builtin-fuhei-quanmou",
  "builtin-zhuge-liang": "builtin-fuhei-quanmou",
  "builtin-lv-shu": "builtin-dushe-tucao",
  "builtin-lu-xun": "builtin-dushe-tucao",
  "builtin-xiao-feng": "builtin-rexue-shaonian",
  "builtin-cao-cao": "builtin-fengpi-fanpai",
  "builtin-fan-xian": "builtin-fuhei-quanmou",
  "builtin-li-bai": "builtin-rexue-shaonian",
  "builtin-zhuang-zi": "builtin-gaoleng-jianxiu",
  "builtin-wang-yangming": "builtin-gaoleng-jianxiu",
  "builtin-nezha": "builtin-rexue-shaonian",
  "builtin-er-lang-shen": "builtin-gaoleng-jianxiu",
  "builtin-sun-wukong": "builtin-rexue-shaonian",
  "builtin-su-shi": "builtin-dushe-tucao",
  "builtin-han-fei": "builtin-fuhei-quanmou",
  "builtin-zhang-xiaofan": "builtin-goudao-laoliu",
  "builtin-chen-pingan": "builtin-goudao-laoliu",
  "builtin-wang-xifeng": "builtin-wenrun-weishan",
  "builtin-li-qingzhao": "builtin-gaoleng-jianxiu",
  "builtin-lin-daiyu": "builtin-dushe-tucao",
  "builtin-marie-curie": "builtin-gaoleng-jianxiu",
  "builtin-huang-rong": "builtin-fuhei-quanmou",
  "builtin-hua-mulan": "builtin-rexue-shaonian",
  "builtin-jane-austen": "builtin-dushe-tucao",
  "builtin-catherine-great": "builtin-fuhei-quanmou",
})

export interface DanglingAuraBindingItem {
  characterName: string
  auraId: string
}

export interface LegacyMigratableAuraBindingItem {
  characterName: string
  legacyAuraId: string
  targetAuraId: string
}

export interface DanglingAuraBindingsReport {
  totalBindings: number
  danglingCount: number
  legacyMigratableCount: number
  dangling: DanglingAuraBindingItem[]
  legacyMigratable: LegacyMigratableAuraBindingItem[]
  warnings: string[]
}

/** 将已下线的旧内置 `auraId` 确定性映射至现存 8 大原型 ID；非旧 ID 原样返回。 */
export function resolveLegacyAuraId(auraId: string): string {
  return LEGACY_AURA_PRESET_MIGRATION_MAP[auraId] ?? auraId
}

function migrateLegacyBindings(
  bindings: CharacterAuraBinding[],
  customAuraIds: ReadonlySet<string>,
): CharacterAuraBinding[] {
  return bindings.map((binding) => {
    if (customAuraIds.has(binding.auraId)) return binding
    const mapped = LEGACY_AURA_PRESET_MIGRATION_MAP[binding.auraId]
    return mapped ? { ...binding, auraId: mapped } : binding
  })
}

async function loadCharacterAuraStoreForWrite(projectPath: string): Promise<CharacterAuraStore> {
  let raw: string
  try {
    raw = await readFile(storePath(projectPath))
  } catch (err) {
    if (isFileNotFoundError(err)) {
      return { customAuras: [], bindings: [] }
    }
    throw err
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new Error(`角色灵魂存储 JSON 损坏，拒绝覆写：${toErrorMessage(err)}`)
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("角色灵魂存储根节点无效，拒绝覆写")
  }
  const rec = parsed as Record<string, unknown>
  if (rec.customAuras !== undefined && !Array.isArray(rec.customAuras)) {
    throw new Error("角色灵魂存储 customAuras 字段损坏，拒绝覆写")
  }
  if (rec.bindings !== undefined && !Array.isArray(rec.bindings)) {
    throw new Error("角色灵魂存储 bindings 字段损坏，拒绝覆写")
  }
  const customAuras = Array.isArray(rec.customAuras) ? (rec.customAuras as CharacterAura[]) : []
  const customAuraIds = new Set(customAuras.map((a) => a.id))
  const rawBindings = Array.isArray(rec.bindings) ? (rec.bindings as CharacterAuraBinding[]) : []
  return {
    customAuras,
    bindings: migrateLegacyBindings(rawBindings, customAuraIds),
  }
}

function characterAuraLockKey(projectPath: string): string {
  return `character-aura:${normalizePath(projectPath).replace(/\/+$/, "")}`
}

export async function loadCharacterAuraStore(projectPath: string): Promise<CharacterAuraStore> {
  try {
    const raw = await readFile(storePath(projectPath))
    const parsed = JSON.parse(raw) as Partial<CharacterAuraStore>
    const customAuras = Array.isArray(parsed.customAuras) ? parsed.customAuras : []
    const customAuraIds = new Set(customAuras.map((a) => a.id))
    const rawBindings = Array.isArray(parsed.bindings) ? parsed.bindings : []
    return {
      customAuras,
      bindings: migrateLegacyBindings(rawBindings, customAuraIds),
    }
  } catch (err) {
    if (!isFileNotFoundError(err)) {
      logger.warn("character-aura-store", "failed to load character aura store", { error: toErrorMessage(err) })
    }
    return { customAuras: [], bindings: [] }
  }
}

/**
 * 只读巡检 `character-auras.json` 中的悬空绑定与待迁移旧版内置灵魂 ID（零写盘）。
 */
export async function detectDanglingAuraBindings(projectPath: string): Promise<DanglingAuraBindingsReport> {
  const empty: DanglingAuraBindingsReport = {
    totalBindings: 0,
    danglingCount: 0,
    legacyMigratableCount: 0,
    dangling: [],
    legacyMigratable: [],
    warnings: [],
  }
  let raw: string
  try {
    raw = await readFile(storePath(projectPath))
  } catch (err) {
    if (!isFileNotFoundError(err)) {
      logger.warn("character-aura-store", "detectDanglingAuraBindings read failed", { error: toErrorMessage(err) })
    }
    return empty
  }
  let parsed: Partial<CharacterAuraStore>
  try {
    parsed = JSON.parse(raw) as Partial<CharacterAuraStore>
  } catch (err) {
    logger.warn("character-aura-store", "detectDanglingAuraBindings JSON parse failed", { error: toErrorMessage(err) })
    return empty
  }
  const customAuras = Array.isArray(parsed.customAuras) ? parsed.customAuras : []
  const bindings = Array.isArray(parsed.bindings) ? parsed.bindings : []
  const validIds = new Set<string>([
    ...BUILT_IN_CHARACTER_AURAS.map((a) => a.id),
    ...customAuras.map((a) => a.id),
  ])
  const dangling: DanglingAuraBindingItem[] = []
  const legacyMigratable: LegacyMigratableAuraBindingItem[] = []
  for (const b of bindings) {
    if (!b || typeof b.auraId !== "string" || typeof b.characterName !== "string") continue
    if (validIds.has(b.auraId)) continue
    const mapped = LEGACY_AURA_PRESET_MIGRATION_MAP[b.auraId]
    if (mapped && validIds.has(mapped)) {
      legacyMigratable.push({ characterName: b.characterName, legacyAuraId: b.auraId, targetAuraId: mapped })
    } else {
      dangling.push({ characterName: b.characterName, auraId: b.auraId })
    }
  }
  const warnings: string[] = []
  if (dangling.length > 0) {
    warnings.push(
      `检测到 ${dangling.length} 条悬空角色灵魂绑定（${dangling.slice(0, 5).map((d) => `${d.characterName}→${d.auraId}`).join("、")}），请重新绑定有效灵魂。`,
    )
  }
  if (legacyMigratable.length > 0) {
    warnings.push(
      `检测到 ${legacyMigratable.length} 条旧版内置灵魂绑定（运行时已自动映射至 8 大原型，保存后将持久化迁移）。`,
    )
  }
  return {
    totalBindings: bindings.length,
    danglingCount: dangling.length,
    legacyMigratableCount: legacyMigratable.length,
    dangling,
    legacyMigratable,
    warnings,
  }
}

export async function saveCharacterAuraStore(projectPath: string, store: CharacterAuraStore): Promise<void> {
  await writeFileAtomic(storePath(projectPath), JSON.stringify(store, null, 2))
}

export async function listCharacterAuras(projectPath: string): Promise<CharacterAura[]> {
  const store = await loadCharacterAuraStore(projectPath)
  return [...BUILT_IN_CHARACTER_AURAS, ...store.customAuras]
}

export async function createCustomCharacterAura(projectPath: string, input: CharacterAuraInput): Promise<CharacterAura> {
  return withProjectLock(characterAuraLockKey(projectPath), async () => {
    const store = await loadCharacterAuraStoreForWrite(projectPath)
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
  })
}

export async function updateCustomCharacterAura(projectPath: string, auraId: string, patch: Partial<CharacterAuraInput>): Promise<CharacterAura> {
  return withProjectLock(characterAuraLockKey(projectPath), async () => {
    const store = await loadCharacterAuraStoreForWrite(projectPath)
    const index = store.customAuras.findIndex((aura) => aura.id === auraId)
    if (index < 0) throw new Error("未找到自定义灵魂")
    const updated = { ...store.customAuras[index], ...patch, builtIn: false, updatedAt: Date.now() }
    store.customAuras[index] = updated
    await saveCharacterAuraStore(projectPath, store)
    await syncStoredCustomAuraFiles(updated)
    return updated
  })
}

export async function deleteCustomCharacterAura(projectPath: string, auraId: string): Promise<CharacterAuraStore> {
  return withProjectLock(characterAuraLockKey(projectPath), async () => {
    const store = await loadCharacterAuraStoreForWrite(projectPath)
    const nextStore = {
      customAuras: store.customAuras.filter((aura) => aura.id !== auraId),
      bindings: store.bindings.filter((binding) => binding.auraId !== auraId),
    }
    await saveCharacterAuraStore(projectPath, nextStore)
    return nextStore
  })
}

export async function bindCharacterAura(
  projectPath: string,
  binding: CharacterAuraBinding,
  hasCharacterProfile: (projectPath: string, characterName: string) => Promise<boolean>,
): Promise<CharacterAuraStore> {
  return withProjectLock(characterAuraLockKey(projectPath), async () => {
    const store = await loadCharacterAuraStoreForWrite(projectPath)
    const resolvedAuraId = resolveLegacyAuraId(binding.auraId)
    const allAuras = [...BUILT_IN_CHARACTER_AURAS, ...store.customAuras]
    if (!allAuras.some((aura) => aura.id === resolvedAuraId)) {
      throw new Error("请选择有效的角色灵魂")
    }
    const characterName = binding.characterName.trim()
    const hasProfile = await hasCharacterProfile(projectPath, characterName)
    if (!hasProfile) {
      throw new Error("请先在大纲中添加人物小传或人物设定，再绑定角色灵魂")
    }
    const nextBinding = { ...binding, auraId: resolvedAuraId, characterName }
    const existingIndex = store.bindings.findIndex((item) => item.characterName === characterName)
    const bindings = existingIndex >= 0
      ? store.bindings.map((item, index) => (index === existingIndex ? nextBinding : item))
      : [...store.bindings, nextBinding]
    const nextStore = { ...store, bindings }
    await saveCharacterAuraStore(projectPath, nextStore)
    return nextStore
  })
}

export async function unbindCharacterAura(
  projectPath: string,
  characterName: string,
  auraId?: string,
): Promise<CharacterAuraStore> {
  return withProjectLock(characterAuraLockKey(projectPath), async () => {
    const store = await loadCharacterAuraStoreForWrite(projectPath)
    const normalizedCharacterName = characterName.trim()
    const bindings = store.bindings.filter((binding) => {
      if (binding.characterName !== normalizedCharacterName) return true
      if (auraId && binding.auraId !== auraId) return true
      return false
    })
    const nextStore = { ...store, bindings }
    await saveCharacterAuraStore(projectPath, nextStore)
    return nextStore
  })
}

export async function getCharacterAuraBindings(projectPath: string): Promise<CharacterAuraBinding[]> {
  return (await loadCharacterAuraStore(projectPath)).bindings
}

export async function syncStoredCustomAuraFiles(aura: CharacterAura): Promise<void> {
  if (!aura.skillFolder) return
  await createDirectory(aura.skillFolder)
  await createDirectory(joinPath(aura.skillFolder, "references", "research"))
  const existingResearchFiles = await loadExistingResearchFiles(aura.skillFolder)
  // Note: storedCustomSkillMarkdown and storedCustomResearchMarkdown are imported from markdown module
  const { storedCustomSkillMarkdown, storedCustomResearchMarkdown } = await import("./character-aura-markdown")
  await writeFileAtomic(joinPath(aura.skillFolder, "SKILL.md"), storedCustomSkillMarkdown(aura, existingResearchFiles))
  for (const file of CHARACTER_AURA_RESEARCH_FILES) {
    if (existingResearchFiles[file.fileName]?.trim()) continue
    await writeFileAtomic(joinPath(aura.skillFolder, "references", "research", file.fileName), storedCustomResearchMarkdown(aura, file.fileName))
  }
}

export async function loadExistingResearchFiles(
  skillFolder: string,
): Promise<Partial<Record<CharacterAuraResearchFileName, string>>> {
  const files: Partial<Record<CharacterAuraResearchFileName, string>> = {}
  for (const file of CHARACTER_AURA_RESEARCH_FILES) {
    try {
      const content = await readFile(joinPath(skillFolder, "references", "research", file.fileName))
      if (content.trim()) files[file.fileName] = content
    } catch (err) {
      if (!isFileNotFoundError(err)) {
        throw err
      }
      // Keep edit flow resilient only when generated research files do not exist yet.
    }
  }
  return files
}
