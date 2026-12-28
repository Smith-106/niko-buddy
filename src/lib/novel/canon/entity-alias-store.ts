// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * Issue #72：项目级实体别称映射表（`.novel/entity-aliases.json`）。
 *
 * 将 `entity.merge_aliases` 登记的 `canonicalName -> aliasNames[]` 持久化，
 * 并在后续章节入库（`writeSnapshotToWiki`）时自动合并到 `snapshot.characterAliases`，
 * 从根源阻止同名角色因称谓变化反复分裂出多张实体卡。
 */

import { createAtomicJsonStore } from "../projection-store"
import type { ChapterSnapshot } from "../chapter/chapter-ingest"

export interface EntityAliasStore {
  version: 1
  aliases: Record<string, string[]>
  lastUpdated: string
}

export function createEmptyEntityAliasStore(now = ""): EntityAliasStore {
  return {
    version: 1,
    aliases: {},
    lastUpdated: now,
  }
}

const entityAliasJsonStore = createAtomicJsonStore<EntityAliasStore>(
  "entity-aliases.json",
  createEmptyEntityAliasStore,
)

export async function loadEntityAliases(projectPath: string): Promise<EntityAliasStore> {
  const loaded = await entityAliasJsonStore.load(projectPath)
  return {
    version: 1,
    aliases: loaded && typeof loaded.aliases === "object" && !Array.isArray(loaded.aliases)
      ? loaded.aliases
      : {},
    lastUpdated: typeof loaded?.lastUpdated === "string" ? loaded.lastUpdated : "",
  }
}

export async function saveEntityAliases(
  projectPath: string,
  store: EntityAliasStore,
): Promise<void> {
  await entityAliasJsonStore.save(projectPath, store)
}

/**
 * 将 `canonicalName -> aliasNames` 幂等合入 `EntityAliasStore`（自动清理反向冲突与自指向）。
 */
export function mergeEntityAliasesIntoStore(
  store: EntityAliasStore,
  canonicalName: string,
  aliasNames: readonly string[],
  now = new Date().toISOString(),
): EntityAliasStore {
  const canonical = canonicalName.trim()
  if (!canonical) return store
  const cleanedAliases = Array.from(
    new Set(
      aliasNames
        .map((a) => a.trim())
        .filter((a) => a.length > 0 && a !== canonical),
    ),
  )
  const nextAliases: Record<string, string[]> = {}
  const absorbedAliases: string[] = []

  for (const [key, list] of Object.entries(store.aliases)) {
    const trimmedKey = key.trim()
    if (!trimmedKey) continue
    if (cleanedAliases.includes(trimmedKey)) {
      // 旧别名曾作为独立主键存在：将其既有下级别名一并吸收到新规范名下
      for (const sub of list) {
        const s = sub.trim()
        if (s && s !== canonical) absorbedAliases.push(s)
      }
      continue
    }
    const filtered = list
      .map((a) => a.trim())
      .filter((a) => a.length > 0 && a !== trimmedKey && a !== canonical && !cleanedAliases.includes(a))
    if (trimmedKey === canonical) {
      absorbedAliases.push(...filtered)
    } else if (filtered.length > 0) {
      nextAliases[trimmedKey] = Array.from(new Set(filtered))
    }
  }

  const mergedForCanonical = Array.from(new Set([...absorbedAliases, ...cleanedAliases])).sort()
  if (mergedForCanonical.length > 0) {
    nextAliases[canonical] = mergedForCanonical
  }

  return {
    version: 1,
    aliases: nextAliases,
    lastUpdated: now,
  }
}

/**
 * 将项目级别称表无侵入合入单章 `ChapterSnapshot.characterAliases`（不修改原对象）。
 */
export function mergeProjectAliasesIntoSnapshot(
  snapshot: ChapterSnapshot,
  store: EntityAliasStore,
): ChapterSnapshot {
  const entries = Object.entries(store.aliases)
  if (entries.length === 0) return snapshot
  const merged: Record<string, string[]> = {}
  for (const [k, list] of Object.entries(snapshot.characterAliases ?? {})) {
    const key = k.trim()
    if (!key) continue
    merged[key] = Array.from(new Set((list ?? []).map((x) => x.trim()).filter((x) => x && x !== key)))
  }
  for (const [canonical, list] of entries) {
    const key = canonical.trim()
    if (!key) continue
    const existing = merged[key] ?? []
    merged[key] = Array.from(
      new Set([...existing, ...list.map((x) => x.trim()).filter((x) => x && x !== key)]),
    )
  }
  return {
    ...snapshot,
    characterAliases: merged,
  }
}
