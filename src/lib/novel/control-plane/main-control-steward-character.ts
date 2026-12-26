// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 主控总管家 Wave 1 · 角色灵魂与档案域总管（`character_soul_studio`）。
 *
 * 接管视图：
 * - `soul`（角色灵魂光环库、自定义灵魂、角色灵魂绑定，真源 `.novel/character-auras.json`）
 * - 角色当前状态与灵魂绑定联合检视
 */

import type { Tool } from "@/lib/agent/types"
import type { MainControlAutonomyMode } from "@/types/app-config"
import { toErrorMessage } from "@/lib/utils"
import { formatMainControlMcpOutput } from "./main-control-mcp-tools-shared"
import {
  resolveStewardActionPermission,
  stewardCatchFallback,
  tryStewardBumpDataVersion,
  type StewardRiskTier,
} from "./main-control-steward-policy"

export const CHARACTER_SOUL_ACTION_TIERS: Readonly<Record<string, StewardRiskTier>> = Object.freeze({
  list_auras: "read",
  get_aura: "read",
  upsert_custom_aura: "routine_write",
  delete_custom_aura: "hard_confirm",
  bind_character_aura: "routine_write",
  unbind_character_aura: "routine_write",
  inspect_character_states: "read",
})

export interface CharacterSoulStudioDeps {
  bumpDataVersion?: () => void
}

function tryBumpDataVersion(deps?: CharacterSoulStudioDeps): void {
  tryStewardBumpDataVersion("steward-character", deps?.bumpDataVersion)
}

function asNonEmptyString(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map((v) => (typeof v === "string" ? v.trim() : "")).filter(Boolean)
}

type AuraStoreModule = typeof import("../character/character-aura-store")

async function handleListAuras(projectPath: string, auraStoreMod: AuraStoreModule): Promise<string> {
  const [auras, store, bindableMod] = await Promise.all([
    auraStoreMod.listCharacterAuras(projectPath),
    auraStoreMod.loadCharacterAuraStore(projectPath),
    import("../character/bindable-characters"),
  ])
  const bindableCharacters = await stewardCatchFallback(
    "steward-character",
    "读取可绑定角色列表",
    bindableMod.listBindableNovelCharacters(projectPath),
    [],
  )
  return formatMainControlMcpOutput({
    ok: true,
    totalAuras: auras.length,
    builtInCount: auras.filter((a) => a.builtIn).length,
    customCount: auras.filter((a) => !a.builtIn).length,
    auras: auras.map((a) => ({
      id: a.id,
      name: a.name,
      builtIn: a.builtIn,
      category: a.category ?? "",
      styleDescription: a.styleDescription.slice(0, 120),
    })),
    bindings: store.bindings,
    bindingsCount: store.bindings.length,
    bindableCharacters,
    bindableCount: bindableCharacters.length,
  })
}

async function handleGetAura(
  projectPath: string,
  params: Record<string, unknown>,
  auraStoreMod: AuraStoreModule,
): Promise<string> {
  const auraId = asNonEmptyString(params.auraId)
  const name = asNonEmptyString(params.name).toLowerCase()
  const auras = await auraStoreMod.listCharacterAuras(projectPath)
  const matched = auras.find(
    (a) => (auraId && a.id === auraId) || (name && a.name.toLowerCase() === name),
  )
  if (!matched) {
    return `错误：未找到角色灵魂（auraId="${auraId}", name="${name}"）。`
  }
  return formatMainControlMcpOutput({ ok: true, aura: matched })
}

async function handleUpsertCustomAura(
  projectPath: string,
  params: Record<string, unknown>,
  auraStoreMod: AuraStoreModule,
  deps?: CharacterSoulStudioDeps,
): Promise<string> {
  const auraId = asNonEmptyString(params.auraId)
  if (auraId) {
    const patch: Record<string, string> = {}
    const fields = [
      "name",
      "category",
      "sourceNote",
      "corpus",
      "styleDescription",
      "behaviorRules",
      "boundaries",
      "notes",
      "expressionDna",
      "mentalModel",
      "decisionHeuristics",
      "valueAntiPatterns",
      "honestyBoundaries",
    ] as const
    for (const key of fields) {
      if (typeof params[key] === "string") patch[key] = params[key] as string
    }
    const updated = await auraStoreMod.updateCustomCharacterAura(projectPath, auraId, patch)
    tryBumpDataVersion(deps)
    return formatMainControlMcpOutput({ ok: true, mode: "updated", aura: updated })
  }
  const name = asNonEmptyString(params.name)
  if (!name) return "错误：新建自定义灵魂需要非空 name。"
  const created = await auraStoreMod.createCustomCharacterAura(projectPath, {
    name,
    ...(asNonEmptyString(params.category) ? { category: asNonEmptyString(params.category) } : {}),
    sourceNote: asNonEmptyString(params.sourceNote),
    corpus: asNonEmptyString(params.corpus),
    styleDescription: asNonEmptyString(params.styleDescription),
    behaviorRules: asNonEmptyString(params.behaviorRules),
    boundaries: asNonEmptyString(params.boundaries),
    notes: asNonEmptyString(params.notes),
    ...(asNonEmptyString(params.expressionDna) ? { expressionDna: asNonEmptyString(params.expressionDna) } : {}),
    ...(asNonEmptyString(params.mentalModel) ? { mentalModel: asNonEmptyString(params.mentalModel) } : {}),
    ...(asNonEmptyString(params.decisionHeuristics) ? { decisionHeuristics: asNonEmptyString(params.decisionHeuristics) } : {}),
    ...(asNonEmptyString(params.valueAntiPatterns) ? { valueAntiPatterns: asNonEmptyString(params.valueAntiPatterns) } : {}),
    ...(asNonEmptyString(params.honestyBoundaries) ? { honestyBoundaries: asNonEmptyString(params.honestyBoundaries) } : {}),
  })
  tryBumpDataVersion(deps)
  return formatMainControlMcpOutput({ ok: true, mode: "created", aura: created })
}

async function handleCharacterSoulAction(
  projectPath: string,
  action: string,
  params: Record<string, unknown>,
  deps?: CharacterSoulStudioDeps,
): Promise<string> {
  const auraStoreMod = await import("../character/character-aura-store")
  switch (action) {
    case "list_auras":
      return handleListAuras(projectPath, auraStoreMod)
    case "get_aura":
      return handleGetAura(projectPath, params, auraStoreMod)
    case "upsert_custom_aura":
      return handleUpsertCustomAura(projectPath, params, auraStoreMod, deps)
    case "delete_custom_aura": {
      const auraId = asNonEmptyString(params.auraId)
      if (!auraId) return "错误：delete_custom_aura 需要 auraId。"
      const nextStore = await auraStoreMod.deleteCustomCharacterAura(projectPath, auraId)
      tryBumpDataVersion(deps)
      return formatMainControlMcpOutput({
        ok: true,
        deletedAuraId: auraId,
        remainingCustomCount: nextStore.customAuras.length,
        remainingBindingCount: nextStore.bindings.length,
      })
    }
    case "bind_character_aura": {
      const characterName = asNonEmptyString(params.characterName)
      const auraId = asNonEmptyString(params.auraId)
      if (!characterName || !auraId) {
        return "错误：bind_character_aura 需要 characterName 与 auraId。"
      }
      const { hasCharacterProfile } = await import("../character/character-aura-context")
      const aliases = asStringList(params.aliases)
      const nextStore = await auraStoreMod.bindCharacterAura(
        projectPath,
        { characterName, auraId, ...(aliases.length > 0 ? { aliases } : {}) },
        hasCharacterProfile,
      )
      tryBumpDataVersion(deps)
      return formatMainControlMcpOutput({
        ok: true,
        characterName,
        auraId,
        bindings: nextStore.bindings,
      })
    }
    case "unbind_character_aura": {
      const characterName = asNonEmptyString(params.characterName)
      if (!characterName) return "错误：unbind_character_aura 需要 characterName。"
      const auraId = asNonEmptyString(params.auraId) || undefined
      const nextStore = await auraStoreMod.unbindCharacterAura(projectPath, characterName, auraId)
      tryBumpDataVersion(deps)
      return formatMainControlMcpOutput({
        ok: true,
        characterName,
        remainingBindings: nextStore.bindings,
      })
    }
    case "inspect_character_states": {
      const [{ loadCharacterStates }, store] = await Promise.all([
        import("../character/character-state"),
        auraStoreMod.loadCharacterAuraStore(projectPath),
      ])
      const stateStore = await loadCharacterStates(projectPath)
      const filter = asNonEmptyString(params.characterName).toLowerCase()
      const characters = filter
        ? stateStore.characters.filter((c) => c.characterName.toLowerCase().includes(filter))
        : stateStore.characters.slice(0, 50)
      return formatMainControlMcpOutput({
        ok: true,
        totalCharacters: stateStore.characters.length,
        bindings: store.bindings,
        characters,
      })
    }
    default:
      return `错误：character_soul_studio 不支持的 action「${action || "(空)"}」。`
  }
}

export function createCharacterSoulStudioTool(
  projectPath: string,
  autonomyMode: MainControlAutonomyMode,
  deps?: CharacterSoulStudioDeps,
): Tool {
  return {
    name: "character_soul_studio",
    description:
      "角色灵魂与档案域总管：统一操作「灵魂（soul）」视图，支持列举内置/自定义角色灵魂、读取灵魂详情、创建或更新自定义灵魂、删除自定义灵魂（强制确认）、绑定/解绑角色灵魂及查看角色状态与灵魂映射。",
    category: "action",
    permission: "confirm",
    resolvePermission: (params) =>
      resolveStewardActionPermission(CHARACTER_SOUL_ACTION_TIERS, params, autonomyMode),
    parameters: {
      action: {
        type: "string",
        description: "操作动作",
        enum: Object.keys(CHARACTER_SOUL_ACTION_TIERS),
        required: true,
      },
      auraId: { type: "string", description: "角色灵魂 ID（get_aura / 更新 / 删除 / 绑定用）" },
      name: { type: "string", description: "灵魂名称" },
      category: { type: "string", description: "灵魂分类标签" },
      sourceNote: { type: "string", description: "来源说明" },
      corpus: { type: "string", description: "代表语料" },
      styleDescription: { type: "string", description: "说话风格与语言特征" },
      behaviorRules: { type: "string", description: "行为准则与决策习惯" },
      boundaries: { type: "string", description: "性格红线与底线" },
      notes: { type: "string", description: "补充说明" },
      expressionDna: { type: "string", description: "表达基因（可选）" },
      mentalModel: { type: "string", description: "思维模型（可选）" },
      decisionHeuristics: { type: "string", description: "决策启发（可选）" },
      valueAntiPatterns: { type: "string", description: "价值反模式（可选）" },
      honestyBoundaries: { type: "string", description: "诚实边界（可选）" },
      characterName: { type: "string", description: "待绑定/解绑/查询的小说角色名" },
      aliases: { type: "array", description: "角色别名列表（绑定时用于匹配）" },
    },
    generatePreview: async (params) => {
      const action = asNonEmptyString(params.action)
      const tier = CHARACTER_SOUL_ACTION_TIERS[action] ?? "hard_confirm"
      return `【角色灵魂总管 · ${tier === "hard_confirm" ? "高危确认" : "常规写入"}】即将执行 character_soul_studio.${action || "(未知)"}。\n参数摘要：${JSON.stringify(params).slice(0, 420)}`
    },
    execute: async (params) => {
      try {
        return await handleCharacterSoulAction(projectPath, asNonEmptyString(params.action), params, deps)
      } catch (err) {
        return `错误：character_soul_studio 执行失败 - ${toErrorMessage(err)}`
      }
    },
  }
}
