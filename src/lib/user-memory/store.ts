/**
 * Wave 1 用户记忆系统 — 持久化层
 *
 * 独立 `user-memory.json` 读写（R1 风险缓解：不并入 status.json）。
 * 纯 CRUD + 文件 IO，不包含业务逻辑。
 */

import { readFile, writeFileAtomic } from "@/commands/fs"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import type { UserPreference, UserMemoryStore, PreferenceCategory } from "./types"
import { createDefaultStore } from "./types"

// ── 文件 IO ──

/**
 * 从文件加载 UserMemoryStore。
 * - 默认模式（只读消费）：文件不存在或损坏时返回默认空 store 并记 warn。
 * - 严格模式（`strict: true`，用于所有 RMW 写路径）：仅 ENOENT 返回默认空 store，
 *   非缺失读错 / JSON 损坏 / 结构非法一律抛错，避免后续写回清空用户记忆（DEF-021）。
 */
export async function loadUserMemory(
  filePath: string,
  options: { strict?: boolean } = {},
): Promise<UserMemoryStore> {
  let raw: string
  try {
    raw = await readFile(filePath)
  } catch (err) {
    if (isFileNotFoundError(err)) {
      return createDefaultStore()
    }
    logger.warn("user-memory", "Failed to read user-memory file", {
      filePath,
      strict: Boolean(options.strict),
      error: toErrorMessage(err),
    })
    if (options.strict) {
      throw err instanceof Error ? err : new Error(toErrorMessage(err))
    }
    return createDefaultStore()
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    logger.warn("user-memory", "Corrupt user-memory JSON", {
      filePath,
      strict: Boolean(options.strict),
      error: toErrorMessage(err),
    })
    if (options.strict) {
      throw new Error(`Corrupt user-memory JSON (${filePath}): ${toErrorMessage(err)}`)
    }
    return createDefaultStore()
  }
  const obj = parsed as Partial<UserMemoryStore> | null
  // 基本结构校验：至少要有合法对象与 preferences 数组
  if (!obj || typeof obj !== "object" || Array.isArray(obj) || !Array.isArray(obj.preferences)) {
    logger.warn("user-memory", "Invalid user-memory structure", {
      filePath,
      strict: Boolean(options.strict),
    })
    if (options.strict) {
      throw new Error(`Invalid user-memory structure (${filePath})`)
    }
    return createDefaultStore()
  }
  // 补齐缺失字段（向后兼容旧版本）
  return {
    version: obj.version || "user-memory/1.0",
    preferences: obj.preferences,
    deAiWeights: obj.deAiWeights ?? { categoryBoosts: {}, severityThreshold: "medium", genreOverrides: {} },
    reviewCalibration: obj.reviewCalibration ?? { dimensionWeights: {}, severityDeductions: {} },
    updatedAt: obj.updatedAt ?? new Date().toISOString(),
  }
}

/** 保存 UserMemoryStore 到文件（原子写，防断电半写） */
export async function saveUserMemory(filePath: string, store: UserMemoryStore): Promise<void> {
  store.updatedAt = new Date().toISOString()
  await writeFileAtomic(filePath, JSON.stringify(store, null, 2))
}

// ── CRUD ──

/** 添加偏好条目（纯函数，修改传入的 store 并返回新条目） */
export function addPreference(
  store: UserMemoryStore,
  fields: Pick<UserPreference, "key" | "value" | "category"> & Partial<Pick<UserPreference, "label">>,
): UserPreference {
  const now = new Date().toISOString()
  const id = `upref-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const pref: UserPreference = {
    id,
    key: fields.key,
    value: fields.value,
    category: fields.category,
    label: fields.label,
    createdAt: now,
    updatedAt: now,
  }
  store.preferences.push(pref)
  return pref
}

/** 更新偏好条目；返回更新后的条目，未找到返回 null */
export function updatePreference(
  store: UserMemoryStore,
  id: string,
  updates: Partial<Pick<UserPreference, "key" | "value" | "category" | "label">>,
): UserPreference | null {
  const pref = store.preferences.find((p) => p.id === id)
  if (!pref) return null
  if (updates.key !== undefined) pref.key = updates.key
  if (updates.value !== undefined) pref.value = updates.value
  if (updates.category !== undefined) pref.category = updates.category
  if (updates.label !== undefined) pref.label = updates.label
  pref.updatedAt = new Date().toISOString()
  return pref
}

/** 删除偏好条目；成功返回 true，未找到返回 false */
export function deletePreference(store: UserMemoryStore, id: string): boolean {
  const idx = store.preferences.findIndex((p) => p.id === id)
  if (idx === -1) return false
  store.preferences.splice(idx, 1)
  return true
}

/** 查询偏好条目（可按分类过滤） */
export function getPreferences(
  store: UserMemoryStore,
  category?: PreferenceCategory,
): UserPreference[] {
  if (category === undefined) return [...store.preferences]
  return store.preferences.filter((p) => p.category === category)
}

/** 按 key 查找单条偏好 */
export function findPreferenceByKey(
  store: UserMemoryStore,
  key: string,
): UserPreference | undefined {
  return store.preferences.find((p) => p.key === key)
}

/**
 * 偏好原文通道（PR6 冻结项，Wave 2 @引用段消费）：
 * 把某分类下的偏好渲染为人类可读文本（label 优先，回退 key），
 * 供引用注入段直接拼入 prompt；无偏好返回空字符串。
 */
export function getUserPreferenceText(
  store: UserMemoryStore,
  category?: PreferenceCategory,
): string {
  const prefs = getPreferences(store, category)
  if (prefs.length === 0) return ""
  return prefs
    .map((p) => `${p.label ?? p.key}: ${p.value}`)
    .join("；")
}

/** 构建默认 user-memory.json 路径 */
export function getDefaultUserMemoryPath(projectPath: string): string {
  return `${projectPath}/.novel/user-memory.json`
}