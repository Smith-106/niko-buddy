// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 主控总管家 Wave 1 · 世界引擎与正典资产域总管（`world_studio`）。
 *
 * 接管视图：
 * - `worldLibrary`（世界与设定，真源 `.novel/world-blueprint.json`，Check #15 单写手入口）
 * - `knowledgeLibrary`（资产库，EB-2 只读产物 + 显式关系库迁移）
 * - `canonEditor` / `graph`（设定校正与知识图谱，只读检索 + 确认式正典实体验证/超代）
 * - `sources`（资料源浏览与沙箱只读）
 * - `genreLibrary` / `storyModeLibrary`（题材库与故事模式目录、项目题材绑定）
 */

import type { Tool } from "@/lib/agent/types"
import type { MainControlAutonomyMode } from "@/types/app-config"
import { isPathInside, normalizeLexicalPath, normalizePath } from "@/lib/path-utils"
import { toErrorMessage } from "@/lib/utils"
import { getWikiStorePort } from "../host-port"
import { formatMainControlMcpOutput } from "./main-control-mcp-tools-shared"
import {
  resolveStewardActionPermission,
  stewardCatchFallback,
  tryStewardBumpDataVersion,
  type StewardRiskTier,
} from "./main-control-steward-policy"
import { withProjectLock } from "../novel-locks"
import type { LibraryId } from "../memory/asset-library"
import type {
  WorldAxiomRule,
  WorldBlueprint,
  WorldLayer,
  WorldLocationNode,
  WorldPlaneRule,
  WorldPowerSystemSpec,
  WorldRealityPolicy,
} from "../planning/world-blueprint"

export const WORLD_STUDIO_ACTION_TIERS: Readonly<Record<string, StewardRiskTier>> = Object.freeze({
  inspect_world: "read",
  upsert_world_section: "routine_write",
  list_knowledge_assets: "read",
  migrate_relationship_library: "routine_write",
  inspect_canon_graph: "read",
  upsert_canon_fact: "hard_confirm",
  list_sources: "read",
  read_source_file: "read",
  list_genres_and_modes: "read",
  set_project_genre: "routine_write",
})

export interface WorldStudioDeps {
  bumpDataVersion?: () => void
}

function tryBumpDataVersion(deps?: WorldStudioDeps): void {
  tryStewardBumpDataVersion("steward-world", deps?.bumpDataVersion)
}

function asNonEmptyString(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map((v) => (typeof v === "string" ? v.trim() : "")).filter(Boolean)
}

async function handleInspectWorld(projectPath: string, params: Record<string, unknown>): Promise<string> {
  const { loadWorldBlueprint, validateWorldBlueprint, WORLD_LAYERS } = await import("../planning/world-blueprint")
  const bp = await loadWorldBlueprint(projectPath)
  if (!bp) {
    return formatMainControlMcpOutput({
      ok: true,
      present: false,
      availableLayers: WORLD_LAYERS,
      message: "当前项目尚未创建 .novel/world-blueprint.json，可调用 upsert_world_section 初始化。",
    })
  }
  const layerFilter = asNonEmptyString(params.layer) as WorldLayer
  const validation = validateWorldBlueprint(bp)
  if (layerFilter && WORLD_LAYERS.includes(layerFilter)) {
    return formatMainControlMcpOutput({
      ok: true,
      present: true,
      worldType: bp.worldType,
      layer: layerFilter,
      items: bp.layers[layerFilter] ?? [],
      validation,
    })
  }
  return formatMainControlMcpOutput({
    ok: true,
    present: true,
    blueprint: bp,
    validation,
  })
}

async function handleUpsertWorldSection(
  projectPath: string,
  params: Record<string, unknown>,
  deps?: WorldStudioDeps,
): Promise<string> {
  const {
    WORLD_LAYERS,
    createEmptyWorldBlueprint,
    loadWorldBlueprint,
    saveWorldBlueprint,
    validateWorldBlueprint,
  } = await import("../planning/world-blueprint")

  const lockKey = `world-blueprint:${normalizePath(projectPath)}`
  return withProjectLock(lockKey, async () => {
    const existing = await loadWorldBlueprint(projectPath)
    const worldType = asNonEmptyString(params.worldType) || existing?.worldType || "未定题材"
    const base: WorldBlueprint = existing
      ? { ...existing, layers: { ...existing.layers } }
      : createEmptyWorldBlueprint(worldType)
    base.worldType = worldType

    const mode = params.mode === "replace" ? "replace" : "merge"
    const layer = asNonEmptyString(params.layer) as WorldLayer
    if (layer) {
      if (!WORLD_LAYERS.includes(layer)) {
        return `错误：未知世界分层「${layer}」，允许值：${WORLD_LAYERS.join(", ")}。`
      }
      const incoming = asStringArray(params.items)
      if (mode === "replace") {
        base.layers[layer] = incoming
      } else {
        const merged = new Set<string>([...(base.layers[layer] ?? []), ...incoming])
        base.layers[layer] = Array.from(merged)
      }
    }

    if (params.realityPolicy && typeof params.realityPolicy === "object") {
      base.realityPolicy = params.realityPolicy as WorldRealityPolicy
    }
    if (Array.isArray(params.axiomsStructured)) {
      const incomingAxioms = params.axiomsStructured as WorldAxiomRule[]
      base.axiomsStructured =
        mode === "replace"
          ? incomingAxioms
          : [
              ...(base.axiomsStructured ?? []).filter(
                (a) => !incomingAxioms.some((inc) => inc.id === a.id),
              ),
              ...incomingAxioms,
            ]
    }
    if (Array.isArray(params.powerSystems)) {
      const incomingSystems = params.powerSystems as WorldPowerSystemSpec[]
      base.powerSystems =
        mode === "replace"
          ? incomingSystems
          : [
              ...(base.powerSystems ?? []).filter(
                (p) => !incomingSystems.some((inc) => inc.id === p.id),
              ),
              ...incomingSystems,
            ]
    }
    if (Array.isArray(params.locations)) {
      const incomingLocs = params.locations as WorldLocationNode[]
      base.locations =
        mode === "replace"
          ? incomingLocs
          : [
              ...(base.locations ?? []).filter(
                (loc) => !incomingLocs.some((inc) => inc.id === loc.id),
              ),
              ...incomingLocs,
            ]
    }
    if (Array.isArray(params.planes)) {
      const incomingPlanes = params.planes as WorldPlaneRule[]
      base.planes =
        mode === "replace"
          ? incomingPlanes
          : [
              ...(base.planes ?? []).filter(
                (pl) => !incomingPlanes.some((inc) => inc.id === pl.id),
              ),
              ...incomingPlanes,
            ]
    }

    await saveWorldBlueprint(projectPath, base)
    tryBumpDataVersion(deps)
    const validation = validateWorldBlueprint(base)
    return formatMainControlMcpOutput({
      ok: true,
      mode,
      worldType: base.worldType,
      layerCount: Object.keys(base.layers).length,
      validation,
    })
  })
}

async function handleListKnowledgeAssets(projectPath: string, params: Record<string, unknown>): Promise<string> {
  const [{ loadAllAssetLibrarySnapshots, loadAssetLibraryArtifact }, { LIBRARY_IDS }] = await Promise.all([
    import("../memory/asset-library-store"),
    import("../memory/asset-library"),
  ])
  const requestedId = asNonEmptyString(params.libraryId) as LibraryId
  if (requestedId) {
    if (!LIBRARY_IDS.includes(requestedId)) {
      return `错误：未知资产库 libraryId「${requestedId}」，允许值：${LIBRARY_IDS.join(", ")}。`
    }
    const artifact = await loadAssetLibraryArtifact(projectPath, requestedId)
    return formatMainControlMcpOutput({
      ok: true,
      libraryId: requestedId,
      present: Boolean(artifact),
      entryCount: artifact?.entries.length ?? 0,
      entries: artifact?.entries.slice(0, 60) ?? [],
    })
  }
  const snapshots = await loadAllAssetLibrarySnapshots(projectPath)
  return formatMainControlMcpOutput({
    ok: true,
    libraries: snapshots,
  })
}

async function handleMigrateRelationshipLibrary(
  projectPath: string,
  deps?: WorldStudioDeps,
): Promise<string> {
  const { migrateRelationshipLibrary } = await import("../character/relationship-migration")
  const result = await migrateRelationshipLibrary(projectPath)
  tryBumpDataVersion(deps)
  return formatMainControlMcpOutput({ ok: true, migration: result })
}

async function handleInspectCanonGraph(projectPath: string, params: Record<string, unknown>): Promise<string> {
  const [{ queryCanonEdges, searchCanonHybrid }, { getCanonRevision, loadDivergenceTrace }] =
    await Promise.all([
      import("../canon/canon-graph-client"),
      import("../canon/canon-dual-write"),
    ])
  const query = asNonEmptyString(params.query)
  const revision = await stewardCatchFallback(
    "steward-world",
    "读取正典版本号",
    getCanonRevision(projectPath),
    0,
  )
  const divergence = await stewardCatchFallback(
    "steward-world",
    "读取正典漂移轨迹",
    loadDivergenceTrace(projectPath),
    "",
  )
  if (query) {
    const hits = await stewardCatchFallback(
      "steward-world",
      "混合检索正典图谱",
      searchCanonHybrid(projectPath, query, { limit: 25 }),
      [],
    )
    return formatMainControlMcpOutput({
      ok: true,
      revision,
      query,
      hitCount: hits.length,
      hits,
      hasDivergenceTrace: Boolean(divergence.trim()),
    })
  }
  const entityName = asNonEmptyString(params.entityName)
  const edges = await stewardCatchFallback(
    "steward-world",
    "查询正典图谱关系边",
    queryCanonEdges(projectPath, {
      ...(entityName ? { subject: entityName } : {}),
      limit: 50,
    }),
    [],
  )
  return formatMainControlMcpOutput({
    ok: true,
    revision,
    edgeCount: edges.length,
    edges,
    hasDivergenceTrace: Boolean(divergence.trim()),
  })
}

async function handleUpsertCanonFact(
  projectPath: string,
  params: Record<string, unknown>,
  deps?: WorldStudioDeps,
): Promise<string> {
  const { canonUpsertEntities } = await import("@/commands/canon")
  const name = asNonEmptyString(params.entityName ?? params.name)
  const kind = asNonEmptyString(params.entityKind ?? params.kind) || "concept"
  const summary = asNonEmptyString(params.summary ?? params.fact)
  if (!name) {
    return "错误：upsert_canon_fact 需要非空的 entityName（或 name）。"
  }
  const aliases = asStringArray(params.aliases)
  const rawChapter = typeof params.chapterNumber === "number" && Number.isFinite(params.chapterNumber)
    ? Math.max(1, Math.floor(params.chapterNumber))
    : 1
  const entityId = asNonEmptyString(params.entityId) || `${kind}:${name}`
  const craftMeta: Record<string, unknown> = {
    ...(summary ? { summary } : {}),
    ...(aliases.length > 0 ? { aliases } : {}),
  }
  const response = await canonUpsertEntities(normalizePath(projectPath), [
    {
      id: entityId,
      type: kind,
      canonical_name: name,
      first_seen_chapter: rawChapter,
      ...(Object.keys(craftMeta).length > 0 ? { craft_meta: craftMeta } : {}),
    },
  ])
  tryBumpDataVersion(deps)
  return formatMainControlMcpOutput({
    ok: true,
    entityName: name,
    kind,
    response,
  })
}

interface StewardSourceFileNode {
  path: string
  is_dir?: boolean
  children?: readonly StewardSourceFileNode[]
}

function flattenSourceFileNodes(nodes: readonly StewardSourceFileNode[]): string[] {
  const out: string[] = []
  const walk = (list: readonly StewardSourceFileNode[]) => {
    for (const item of list) {
      if (item.is_dir) {
        if (Array.isArray(item.children) && item.children.length > 0) {
          walk(item.children)
        }
        continue
      }
      if (typeof item.path === "string" && item.path.length > 0) {
        out.push(item.path)
      }
    }
  }
  walk(nodes)
  return out
}

async function handleListSources(projectPath: string): Promise<string> {
  const [{ listDirectory }, { resolveProjectKnowledgeDirName, toProjectKnowledgeDisplayPath }] =
    await Promise.all([
      import("@/commands/fs"),
      import("../canon/wiki-root-display"),
    ])
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  const knowledgeDir = await resolveProjectKnowledgeDirName(root)
  const dirs = [`${root}/sources`, `${root}/${knowledgeDir}/entities`, `${root}/${knowledgeDir}/outlines`]
  const buckets: Record<string, string[]> = {}
  for (const dir of dirs) {
    const entries = await stewardCatchFallback("steward-world", `列出目录 ${dir}`, listDirectory(dir), [])
    const bucketKey = dir.slice(root.length + 1)
    buckets[bucketKey] = flattenSourceFileNodes(entries as readonly StewardSourceFileNode[])
      .slice(0, 80)
      .map((itemPath) => {
        const normalized = normalizePath(itemPath)
        const rel = normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : normalized
        return toProjectKnowledgeDisplayPath(root, rel, knowledgeDir)
      })
  }
  return formatMainControlMcpOutput({
    ok: true,
    projectPath: root,
    knowledgeDir,
    directories: buckets,
  })
}

async function handleReadSourceFile(projectPath: string, params: Record<string, unknown>): Promise<string> {
  const { readFile } = await import("@/commands/fs")
  const rawPath = asNonEmptyString(params.filePath)
  if (!rawPath) return "错误：read_source_file 需要非空 filePath。"
  const root = normalizeLexicalPath(projectPath)
  if (!root) return "错误：项目路径无效。"
  const resolved = rawPath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(rawPath)
    ? normalizeLexicalPath(rawPath)
    : normalizeLexicalPath(`${root}/${normalizePath(rawPath)}`)
  if (!resolved || (!isPathInside(resolved, root) && resolved !== root)) {
    return "错误：filePath 超出当前项目目录边界，已拒绝读取。"
  }
  let effectivePath = resolved
  let content: string
  try {
    content = await readFile(resolved)
  } catch (err) {
    const rel = resolved.startsWith(`${root}/`) ? resolved.slice(root.length + 1) : ""
    const altRel = rel.startsWith("QM/")
      ? `wiki/${rel.slice(3)}`
      : rel.startsWith("wiki/")
        ? `QM/${rel.slice(5)}`
        : null
    if (!altRel) throw err
    const altPath = normalizeLexicalPath(`${root}/${altRel}`)
    if (!altPath || !isPathInside(altPath, root)) throw err
    content = await readFile(altPath)
    effectivePath = altPath
  }
  return formatMainControlMcpOutput({
    ok: true,
    filePath: effectivePath,
    chars: content.length,
    content: content.slice(0, 7500),
    truncated: content.length > 7500,
  })
}

async function handleListGenresAndModes(): Promise<string> {
  const [{ OUTLINE_GENRE_CODES }, { WEB_NOVEL_GENRES, GENRE_BASELINES }, { CHANNELS }] =
    await Promise.all([
      import("../planning/genre-codes"),
      import("../de-ai/de-ai-rules"),
      import("../planning/outline-genres"),
    ])
  return formatMainControlMcpOutput({
    ok: true,
    outlineGenreCodes: OUTLINE_GENRE_CODES,
    webNovelGenres: WEB_NOVEL_GENRES,
    genreBaselineCount: GENRE_BASELINES.length,
    channels: CHANNELS.map((ch) => ({
      key: ch.key,
      label: ch.label,
      mainGenres: ch.mainGenres.map((g) => ({ key: g.key, label: g.label })),
    })),
  })
}

async function handleSetProjectGenre(
  projectPath: string,
  params: Record<string, unknown>,
  deps?: WorldStudioDeps,
): Promise<string> {
  const genre = asNonEmptyString(params.genre)
  if (!genre) return "错误：set_project_genre 需要非空 genre。"
  const { persistNovelConfigPatch } = await import("../novel-config-persist")
  const state = getWikiStorePort().getState()
  const { next } = await persistNovelConfigPatch({
    patch: { genre },
    prev: state.novelConfig,
    projectId: state.project?.id,
    projectPath: state.project?.path ?? projectPath,
    apply: state.setNovelConfig,
  })
  tryBumpDataVersion(deps)
  return formatMainControlMcpOutput({ ok: true, genre: next.genre })
}

export function createWorldStudioTool(
  projectPath: string,
  autonomyMode: MainControlAutonomyMode,
  deps?: WorldStudioDeps,
): Tool {
  return {
    name: "world_studio",
    description:
      "世界引擎与正典资产域总管：统一操作「世界与设定（worldLibrary）」「资产库（knowledgeLibrary）」「设定校正与小说图谱（canonEditor/graph）」「资料源（sources）」「题材库与故事模式（genreLibrary/storyModeLibrary）」。读取自动执行；增量世界写入按自主模式门控；replace 整份覆写与正典图谱写入始终强制确认。",
    category: "action",
    permission: "confirm",
    resolvePermission: (params) =>
      resolveStewardActionPermission(WORLD_STUDIO_ACTION_TIERS, params, autonomyMode),
    parameters: {
      action: {
        type: "string",
        description: "操作动作",
        enum: Object.keys(WORLD_STUDIO_ACTION_TIERS),
        required: true,
      },
      worldType: { type: "string", description: "世界观类型标识" },
      layer: { type: "string", description: "世界分层键名（axioms/background/geography/cultures/races/magicSystem/politics/technology/economy/religions/history/conflicts/factions）" },
      items: { type: "array", description: "写入该世界分层的条目数组" },
      mode: { type: "string", description: "写入模式：merge（默认增量合并）或 replace（整份替换，强制确认）", enum: ["merge", "replace"] },
      realityPolicy: { type: "object", description: "世界写实基调配置" },
      axiomsStructured: { type: "array", description: "结构化世界宪法公理列表" },
      powerSystems: { type: "array", description: "有序力量/境界阶梯配置列表" },
      locations: { type: "array", description: "结构化地点节点列表" },
      planes: { type: "array", description: "位面/秘境规则列表" },
      libraryId: { type: "string", description: "资产库 ID（list_knowledge_assets 可选）" },
      query: { type: "string", description: "正典图谱混合检索关键词" },
      entityName: { type: "string", description: "正典实体名" },
      entityKind: { type: "string", description: "正典实体类别（character/location/organization/item/event/concept）" },
      aliases: { type: "array", description: "实体别名列表" },
      summary: { type: "string", description: "实体摘要或正典事实描述" },
      filePath: { type: "string", description: "项目内资料源相对或绝对路径" },
      genre: { type: "string", description: "题材标识（set_project_genre 必填）" },
    },
    generatePreview: async (params) => {
      const action = asNonEmptyString(params.action)
      const isReplace = params.mode === "replace"
      const tier = isReplace ? "hard_confirm" : (WORLD_STUDIO_ACTION_TIERS[action] ?? "hard_confirm")
      return `【世界引擎总管 · ${tier === "hard_confirm" ? "高危确认" : "常规写入"}】即将执行 world_studio.${action || "(未知)"}。\n参数摘要：${JSON.stringify(params).slice(0, 420)}`
    },
    execute: async (params) => {
      try {
        const action = asNonEmptyString(params.action)
        switch (action) {
          case "inspect_world":
            return await handleInspectWorld(projectPath, params)
          case "upsert_world_section":
            return await handleUpsertWorldSection(projectPath, params, deps)
          case "list_knowledge_assets":
            return await handleListKnowledgeAssets(projectPath, params)
          case "migrate_relationship_library":
            return await handleMigrateRelationshipLibrary(projectPath, deps)
          case "inspect_canon_graph":
            return await handleInspectCanonGraph(projectPath, params)
          case "upsert_canon_fact":
            return await handleUpsertCanonFact(projectPath, params, deps)
          case "list_sources":
            return await handleListSources(projectPath)
          case "read_source_file":
            return await handleReadSourceFile(projectPath, params)
          case "list_genres_and_modes":
            return await handleListGenresAndModes()
          case "set_project_genre":
            return await handleSetProjectGenre(projectPath, params, deps)
          default:
            return `错误：world_studio 不支持的 action「${action || "(空)"}」。`
        }
      } catch (err) {
        return `错误：world_studio 执行失败 - ${toErrorMessage(err)}`
      }
    },
  }
}
