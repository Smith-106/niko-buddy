import { getStore } from "@/lib/web-store"
import {
  __resetDiscardedWritingConfigForTest,
  noteDiscardedWritingConfig,
} from "@/lib/discarded-writing-config-notice"
import type { WikiProject } from "@/types/wiki"
import type { LlmConfig, SearchApiConfig, EmbeddingConfig, MultimodalConfig, OutputLanguage, ProviderConfigs, ProxyConfig, ScheduledImportConfig, SourceWatchConfig, NovelConfig, RerankConfig } from "@/types/app-config"
import {
  DEFAULT_NOVEL_CONFIG,
  DEFAULT_RERANK_CONFIG,
  clampChapterTargetChars,
  clampConsensusDebateRounds,
  clampMainControlMaxRounds,
  clampMultimodalConcurrency,
  clampReviewStageTimeoutMs,
  isSearchRecipeId,
  normalizeMainControlAutonomyMode,
} from "@/lib/novel-config-defaults"
import { normalizeSourceWatchConfig } from "@/lib/source-watch-config"
import { normalizeMcpConfig, type McpConfig } from "@/lib/mcp/config"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import type { AiWorkflowMode } from "@/lib/agent/workflow-mode"
// Leaf import on purpose: this module is loaded through a deferred
// `await import("@/lib/project-store")` from UI; routing it through domain
// barrels (@/lib/novel/governance or @/lib/novel/pipeline) pulls heavy graphs
// (e.g. accept-draft-with-ingest / draft-manager / openkb-linter) into the deferred path.
import { assertInvariantsNotDisabled, pickInvariantOverrides, sanitizeJournalTtlMs } from "@/lib/novel/kernel"
import { createDirectory, readFile, writeFile, writeFileAtomic, fileExists } from "@/commands/fs"
import {
  isOsVaultAvailable,
  migrateConfigSecrets,
  resolveApiKeysInObject,
  sealApiKeysInObject,
} from "@/lib/credential-ref-helpers"
import { canonicalProjectPath, removeProjectFromRegistry } from "@/lib/project-identity"
import {
  LAST_PROJECT_KEY,
  PROJECT_FILE_SYNC_KEY,
  PROJECT_NOVEL_CONFIG_KEY,
  PROJECT_NOVEL_MODE_KEY,
  PROJECT_OUTPUT_LANGUAGE_KEY,
  PROJECT_RERANK_CONFIG_KEY,
  PROJECT_REVISION_FEEDBACK_WINDOW_CONFIG_KEY,
  RECENT_PROJECTS_KEY,
  SCHEDULED_IMPORT_KEY_PREFIX,
  SOURCE_WATCH_CONFIG_KEY,
  pruneOrphanedProjectConfigs,
  purgeProjectConfig,
} from "@/lib/project-config-gc"

export { pruneOrphanedProjectConfigs, purgeProjectConfig }

export async function getRecentProjects(): Promise<WikiProject[]> {
  const store = await getStore()
  const projects = await store.get<WikiProject[]>(RECENT_PROJECTS_KEY)
  return projects ?? []
}

export async function getLastProject(): Promise<WikiProject | null> {
  const store = await getStore()
  const project = await store.get<WikiProject>(LAST_PROJECT_KEY)
  return project ?? null
}

type StoreHandle = Awaited<ReturnType<typeof getStore>>

async function addToRecentProjectsWithStore(
  store: StoreHandle,
  project: WikiProject,
): Promise<void> {
  const existing = (await store.get<WikiProject[]>(RECENT_PROJECTS_KEY)) ?? []
  const filtered = existing.filter((p) => p.path !== project.path)
  const updated = [project, ...filtered].slice(0, 10)
  await store.set(RECENT_PROJECTS_KEY, updated)
}

export async function saveLastProject(project: WikiProject): Promise<void> {
  const store = await getStore()
  await store.set(LAST_PROJECT_KEY, project)
  await addToRecentProjectsWithStore(store, project)
}

export async function addToRecentProjects(
  project: WikiProject
): Promise<void> {
  const store = await getStore()
  await addToRecentProjectsWithStore(store, project)
}

const LLM_CONFIG_KEY = "llmConfig"
const AI_CHAT_MODEL_KEY = "aiChatModel"
const DEFAULT_LLM_MODEL_KEY = "defaultLlmModel"
const PROVIDER_CONFIGS_KEY = "providerConfigs"
const ACTIVE_PRESET_KEY = "activePresetId"

export async function saveLlmConfig(config: LlmConfig): Promise<void> {
  const store = await getStore()
  await store.set(LLM_CONFIG_KEY, await sealApiKeysInObject(config, LLM_CONFIG_KEY))
}

export async function loadLlmConfig(): Promise<LlmConfig | null> {
  const store = await getStore()
  const raw = (await store.get<LlmConfig>(LLM_CONFIG_KEY)) ?? null
  return raw === null ? null : await resolveApiKeysInObject(raw)
}

export async function saveAiChatModel(model: string): Promise<void> {
  const store = await getStore()
  await store.set(AI_CHAT_MODEL_KEY, model)
}

export async function loadAiChatModel(): Promise<string | null> {
  const store = await getStore()
  return (await store.get<string>(AI_CHAT_MODEL_KEY)) ?? null
}

export async function saveDefaultLlmModel(model: string): Promise<void> {
  const store = await getStore()
  await store.set(DEFAULT_LLM_MODEL_KEY, model)
}

export async function loadDefaultLlmModel(): Promise<string | null> {
  const store = await getStore()
  return (await store.get<string>(DEFAULT_LLM_MODEL_KEY)) ?? null
}

export async function saveProviderConfigs(configs: ProviderConfigs): Promise<void> {
  const store = await getStore()
  await store.set(PROVIDER_CONFIGS_KEY, await sealApiKeysInObject(configs, PROVIDER_CONFIGS_KEY))
}

export async function loadProviderConfigs(): Promise<ProviderConfigs | null> {
  const store = await getStore()
  const raw = (await store.get<ProviderConfigs>(PROVIDER_CONFIGS_KEY)) ?? null
  return raw === null ? null : await resolveApiKeysInObject(raw)
}

export async function saveActivePresetId(id: string | null): Promise<void> {
  const store = await getStore()
  await store.set(ACTIVE_PRESET_KEY, id)
}

export async function loadActivePresetId(): Promise<string | null> {
  const store = await getStore()
  return (await store.get<string | null>(ACTIVE_PRESET_KEY)) ?? null
}

const SEARCH_API_KEY = "searchApiConfig"

export async function saveSearchApiConfig(config: SearchApiConfig): Promise<void> {
  const store = await getStore()
  await store.set(SEARCH_API_KEY, await sealApiKeysInObject(config, SEARCH_API_KEY))
}

export async function loadSearchApiConfig(): Promise<SearchApiConfig | null> {
  const store = await getStore()
  const raw = (await store.get<SearchApiConfig>(SEARCH_API_KEY)) ?? null
  return raw === null ? null : await resolveApiKeysInObject(raw)
}

const EMBEDDING_KEY = "embeddingConfig"

export async function saveEmbeddingConfig(config: EmbeddingConfig): Promise<void> {
  const store = await getStore()
  await store.set(EMBEDDING_KEY, await sealApiKeysInObject(config, EMBEDDING_KEY))
}

export async function loadEmbeddingConfig(): Promise<EmbeddingConfig | null> {
  const store = await getStore()
  const raw = (await store.get<EmbeddingConfig>(EMBEDDING_KEY)) ?? null
  return raw === null ? null : await resolveApiKeysInObject(raw)
}

const MULTIMODAL_KEY = "multimodalConfig"

export async function saveMultimodalConfig(config: MultimodalConfig): Promise<void> {
  const store = await getStore()
  const normalized: MultimodalConfig = {
    ...config,
    concurrency: clampMultimodalConcurrency(config.concurrency),
  }
  await store.set(MULTIMODAL_KEY, await sealApiKeysInObject(normalized, MULTIMODAL_KEY))
}

export async function loadMultimodalConfig(): Promise<MultimodalConfig | null> {
  const store = await getStore()
  const raw = (await store.get<MultimodalConfig>(MULTIMODAL_KEY)) ?? null
  if (raw === null) return null
  const resolved = await resolveApiKeysInObject(raw)
  return {
    ...resolved,
    concurrency: clampMultimodalConcurrency(resolved.concurrency),
  }
}

// IMPORTANT: Keep this key in sync with the Rust setup hook
// (src-tauri/src/proxy.rs), which reads this exact field name from
// the same `app-state.json` store at app launch to translate the
// config into HTTP_PROXY / HTTPS_PROXY / NO_PROXY env vars.
const PROXY_CONFIG_KEY = "proxyConfig"

export async function saveProxyConfig(config: ProxyConfig): Promise<void> {
  const store = await getStore()
  await store.set(PROXY_CONFIG_KEY, config)
  // Force-flush to disk. The store is opened with `autoSave: true`,
  // which is a 100ms debounce — not an immediate write. For most
  // settings that's fine, but the proxy config is on the startup
  // critical path: the Rust setup hook reads `app-state.json` on
  // launch to apply HTTP_PROXY / HTTPS_PROXY / NO_PROXY. If the
  // user saves and quits within the debounce window the disk
  // value would lag behind in-memory, and the next launch would
  // boot with the wrong proxy.
  await store.save()
}

export async function loadProxyConfig(): Promise<ProxyConfig | null> {
  const store = await getStore()
  return (await store.get<ProxyConfig>(PROXY_CONFIG_KEY)) ?? null
}

function scheduledImportKey(projectPath: string): string {
  return `${SCHEDULED_IMPORT_KEY_PREFIX}${normalizePath(projectPath)}`
}

const SCHEDULED_IMPORT_GLOBAL_KEY = "scheduledImportConfig"

export async function saveScheduledImportConfig(projectPath: string, config: ScheduledImportConfig): Promise<void> {
  const store = await getStore()
  await store.set(scheduledImportKey(projectPath), config)
  await store.save()
}

export async function loadScheduledImportConfig(projectPath: string): Promise<ScheduledImportConfig | null> {
  const store = await getStore()
  const perProject = await store.get<ScheduledImportConfig>(scheduledImportKey(projectPath))
  if (perProject) return perProject
  // Migrate from legacy global key (pre-0.4.8)
  const legacy = await store.get<ScheduledImportConfig>(SCHEDULED_IMPORT_GLOBAL_KEY)
  if (legacy) {
    await store.set(scheduledImportKey(projectPath), legacy)
    await store.delete(SCHEDULED_IMPORT_GLOBAL_KEY)
    await store.save()
    return legacy
  }
  return null
}

export async function removeFromRecentProjects(
  path: string
): Promise<void> {
  const store = await getStore()
  const canonicalTarget = canonicalProjectPath(path)
  const matchesTargetPath = (candidate?: string): boolean => {
    if (!candidate) return false
    if (candidate === path) return true
    return canonicalTarget !== "" && canonicalProjectPath(candidate) === canonicalTarget
  }

  const existing = (await store.get<WikiProject[]>(RECENT_PROJECTS_KEY)) ?? []
  const matchingIds = new Set<string>()
  for (const entry of existing) {
    if (matchesTargetPath(entry.path) && entry.id) {
      matchingIds.add(entry.id)
    }
  }
  const updated = existing.filter((p) => !matchesTargetPath(p.path))
  await store.set(RECENT_PROJECTS_KEY, updated)
  // ALSO clear the last-project pointer if it points at the project
  // we just removed. Without this, App.tsx's startup auto-open
  // (`getLastProject()` → `openProject()` → `saveLastProject()`)
  // re-adds the removed entry back to recents on the next launch,
  // making the delete look like it didn't take. Reported by user
  // as "deleted project comes back after restart."
  const last = await store.get<WikiProject>(LAST_PROJECT_KEY)
  if (last && matchesTargetPath(last.path)) {
    if (last.id) matchingIds.add(last.id)
    await store.delete(LAST_PROJECT_KEY)
  }

  const removedRegistry = await removeProjectFromRegistry({ path })
  for (const entry of removedRegistry) {
    if (entry.id) matchingIds.add(entry.id)
  }

  await purgeProjectConfig({
    projectPath: path,
    projectIds: [...matchingIds],
  })
}

const LANGUAGE_KEY = "language"

export async function saveLanguage(lang: string): Promise<void> {
  const store = await getStore()
  await store.set(LANGUAGE_KEY, lang)
}

export async function loadLanguage(): Promise<string | null> {
  const store = await getStore()
  return (await store.get<string>(LANGUAGE_KEY)) ?? null
}

const OUTPUT_LANGUAGE_KEY = "outputLanguage"

export async function saveOutputLanguage(lang: OutputLanguage, projectId?: string): Promise<void> {
  const store = await getStore()
  if (projectId) {
    const existing = (await store.get<Record<string, OutputLanguage>>(PROJECT_OUTPUT_LANGUAGE_KEY)) ?? {}
    await store.set(PROJECT_OUTPUT_LANGUAGE_KEY, { ...existing, [projectId]: lang })
  }
  await store.set(OUTPUT_LANGUAGE_KEY, lang)
}

export async function loadOutputLanguage(projectId?: string): Promise<OutputLanguage | null> {
  const store = await getStore()
  if (projectId) {
    const projectLanguages = await store.get<Record<string, OutputLanguage>>(PROJECT_OUTPUT_LANGUAGE_KEY)
    return projectLanguages?.[projectId] ?? null
  }
  return (await store.get<OutputLanguage>(OUTPUT_LANGUAGE_KEY)) ?? null
}

// D1=A：工作流强度是应用级偏好（非项目级配置），全局单键落盘，范式 saveOutputLanguage。
const AI_WORKFLOW_MODE_KEY = "aiWorkflowMode"

export async function saveAiWorkflowMode(mode: AiWorkflowMode): Promise<void> {
  const store = await getStore()
  await store.set(AI_WORKFLOW_MODE_KEY, mode)
}

/** 返回原始值或 null（不在此归一化，保留「未设置」与「standard」的区别，归一化交给 resolveAiWorkflowMode）。 */
export async function loadAiWorkflowMode(): Promise<AiWorkflowMode | null> {
  const store = await getStore()
  const raw = await store.get<AiWorkflowMode>(AI_WORKFLOW_MODE_KEY)
  return raw ?? null
}

export async function saveProjectFileSyncEnabled(enabled: boolean, projectId?: string): Promise<void> {
  const store = await getStore()
  if (projectId) {
    const existing = (await store.get<Record<string, boolean>>(PROJECT_FILE_SYNC_KEY)) ?? {}
    await store.set(PROJECT_FILE_SYNC_KEY, { ...existing, [projectId]: enabled })
    return
  }
  const existing = (await store.get<Record<string, boolean>>(PROJECT_FILE_SYNC_KEY)) ?? {}
  await store.set(PROJECT_FILE_SYNC_KEY, { ...existing, default: enabled })
}

async function readProjectFileSyncEnabledFromStore(
  store: StoreHandle,
  projectId?: string,
): Promise<boolean> {
  const settings = await store.get<Record<string, boolean>>(PROJECT_FILE_SYNC_KEY)
  if (projectId && settings && typeof settings[projectId] === "boolean") {
    return settings[projectId]
  }
  if (settings && typeof settings.default === "boolean") {
    return settings.default
  }
  return true
}

export async function loadProjectFileSyncEnabled(projectId?: string): Promise<boolean> {
  const store = await getStore()
  return readProjectFileSyncEnabledFromStore(store, projectId)
}

const SOURCE_WATCH_CONFIG_FILE = ".niko-buddy/source-watch-config.json"

function sourceWatchConfigFilePath(projectPath: string): string {
  return `${normalizePath(projectPath)}/${SOURCE_WATCH_CONFIG_FILE}`
}

export async function saveSourceWatchConfig(config: SourceWatchConfig, projectId?: string, projectPath?: string): Promise<void> {
  const store = await getStore()
  const normalized = normalizeSourceWatchConfig(config)
  const existing = (await store.get<Record<string, SourceWatchConfig>>(SOURCE_WATCH_CONFIG_KEY)) ?? {}
  await store.set(SOURCE_WATCH_CONFIG_KEY, {
    ...existing,
    [projectId ?? "default"]: normalized,
  })
  await store.save()
  if (projectPath) {
    try {
      await writeFile(sourceWatchConfigFilePath(projectPath), JSON.stringify(normalized, null, 2))
    } catch (err) {
      logger.warn("ProjectStore", "saveSourceWatchConfig file write failed", { error: toErrorMessage(err) })
    }
  }
}

async function readProjectConfigFile(
  filePath: string,
  logLabel: string,
): Promise<{ found: true; parsed: unknown } | { found: false; existedOnDisk: boolean }> {
  let existedOnDisk = false
  try {
    if (await fileExists(filePath)) {
      existedOnDisk = true
      const raw = await readFile(filePath)
      return { found: true, parsed: JSON.parse(raw) }
    }
    return { found: false, existedOnDisk: false }
  } catch (err) {
    existedOnDisk = !isFileNotFoundError(err)
    logger.warn("ProjectStore", `${logLabel} file read failed, falling back to store`, { error: toErrorMessage(err) })
    return { found: false, existedOnDisk }
  }
}

export async function loadSourceWatchConfig(projectId?: string, projectPath?: string): Promise<SourceWatchConfig> {
  let existedOnDisk = false
  if (projectPath) {
    const disk = await readProjectConfigFile(sourceWatchConfigFilePath(projectPath), "loadSourceWatchConfig")
    if (disk.found) {
      return normalizeSourceWatchConfig(disk.parsed as Partial<SourceWatchConfig>)
    }
    existedOnDisk = disk.existedOnDisk
  }
  const store = await getStore()
  const settings = await store.get<Record<string, SourceWatchConfig>>(SOURCE_WATCH_CONFIG_KEY)
  let config: SourceWatchConfig | undefined
  if (projectId && settings?.[projectId]) {
    config = normalizeSourceWatchConfig(settings[projectId])
  }
  if (!config && settings?.default) {
    config = normalizeSourceWatchConfig(settings.default)
  }
  if (!config) {
    const legacyEnabled = await readProjectFileSyncEnabledFromStore(store, projectId)
    config = normalizeSourceWatchConfig({ enabled: legacyEnabled })
  }
  if (config && projectPath && !existedOnDisk) {
    try {
      await writeFileAtomic(sourceWatchConfigFilePath(projectPath), JSON.stringify(config, null, 2))
    } catch (err) {
      logger.warn("ProjectStore", "loadSourceWatchConfig migration write failed", { error: toErrorMessage(err) })
    }
  }
  return config
}

const NOVEL_MODE_KEY = "novelMode"
const REVISION_FEEDBACK_WINDOW_CONFIG_KEY = "revisionFeedbackWindowConfig"

export async function saveNovelMode(mode: boolean, projectId?: string, projectPath?: string): Promise<void> {
  const store = await getStore()
  if (projectId) {
    const existing = (await store.get<Record<string, boolean>>(PROJECT_NOVEL_MODE_KEY)) ?? {}
    await store.set(PROJECT_NOVEL_MODE_KEY, { ...existing, [projectId]: mode })
  }
  await store.set(NOVEL_MODE_KEY, mode)
  if (projectPath) {
    try {
      const { saveNovelProjectMeta, loadNovelProjectMeta } = await import("@/lib/novel/project-meta")
      const existing = await loadNovelProjectMeta(projectPath)
      if (existing) {
        await saveNovelProjectMeta(projectPath, { ...existing, novelMode: mode })
      }
    } catch (err) {
      logger.warn("ProjectStore", "saveNovelMode project-meta sync failed", { error: toErrorMessage(err) })
    }
  }
}

export async function loadNovelMode(projectId?: string, projectPath?: string): Promise<boolean | null> {
  if (projectPath) {
    try {
      const { loadNovelProjectMeta } = await import("@/lib/novel/project-meta")
      const meta = await loadNovelProjectMeta(projectPath)
      if (meta && typeof meta.novelMode === "boolean") {
        return meta.novelMode
      }
    } catch (err) {
      logger.warn("ProjectStore", "loadNovelMode project-meta read failed, falling back to store", { error: toErrorMessage(err) })
    }
  }
  const store = await getStore()
  if (projectId) {
    const projectModes = await store.get<Record<string, boolean>>(PROJECT_NOVEL_MODE_KEY)
    if (projectModes && typeof projectModes[projectId] === "boolean") {
      return projectModes[projectId]
    }
    return null
  }
  return (await store.get<boolean>(NOVEL_MODE_KEY)) ?? null
}

export interface RevisionFeedbackWindowConfig {
  currentChapterIncludeShouldImprove: boolean
  previousChapterCarryEnabled: boolean
  lookbackChapterCount: number
  lookbackIncludeMustFixOnly: boolean
}

const DEFAULT_REVISION_FEEDBACK_WINDOW_CONFIG: RevisionFeedbackWindowConfig = {
  currentChapterIncludeShouldImprove: true,
  previousChapterCarryEnabled: true,
  lookbackChapterCount: 2,
  lookbackIncludeMustFixOnly: true,
}

const REVISION_FEEDBACK_CONFIG_FILE = ".niko-buddy/revision-feedback-config.json"

function revisionFeedbackConfigFilePath(projectPath: string): string {
  return `${normalizePath(projectPath)}/${REVISION_FEEDBACK_CONFIG_FILE}`
}

export async function saveRevisionFeedbackWindowConfig(
  config: RevisionFeedbackWindowConfig,
  projectId?: string,
  projectPath?: string,
): Promise<void> {
  const store = await getStore()
  if (projectId) {
    const existing = (await store.get<Record<string, RevisionFeedbackWindowConfig>>(PROJECT_REVISION_FEEDBACK_WINDOW_CONFIG_KEY)) ?? {}
    await store.set(PROJECT_REVISION_FEEDBACK_WINDOW_CONFIG_KEY, { ...existing, [projectId]: config })
  }
  await store.set(REVISION_FEEDBACK_WINDOW_CONFIG_KEY, config)
  if (projectPath) {
    try {
      await writeFile(revisionFeedbackConfigFilePath(projectPath), JSON.stringify(config, null, 2))
    } catch (err) {
      logger.warn("ProjectStore", "saveRevisionFeedbackWindowConfig file write failed", { error: toErrorMessage(err) })
    }
  }
}

export async function loadRevisionFeedbackWindowConfig(
  projectId?: string,
  projectPath?: string,
): Promise<RevisionFeedbackWindowConfig> {
  let existedOnDisk = false
  if (projectPath) {
    const disk = await readProjectConfigFile(
      revisionFeedbackConfigFilePath(projectPath),
      "loadRevisionFeedbackWindowConfig",
    )
    if (disk.found) {
      return normalizeRevisionFeedbackWindowConfig(disk.parsed as Partial<RevisionFeedbackWindowConfig>)
    }
    existedOnDisk = disk.existedOnDisk
  }
  const store = await getStore()
  let config: RevisionFeedbackWindowConfig | null = null
  if (projectId) {
    const projectConfigs = await store.get<Record<string, RevisionFeedbackWindowConfig>>(PROJECT_REVISION_FEEDBACK_WINDOW_CONFIG_KEY)
    if (projectConfigs && projectConfigs[projectId]) {
      config = normalizeRevisionFeedbackWindowConfig(projectConfigs[projectId])
    }
  }
  if (!config) {
    const globalConfig = await store.get<RevisionFeedbackWindowConfig>(REVISION_FEEDBACK_WINDOW_CONFIG_KEY)
    config = normalizeRevisionFeedbackWindowConfig(globalConfig)
  }
  if (config && projectPath && !existedOnDisk) {
    try {
      await writeFileAtomic(revisionFeedbackConfigFilePath(projectPath), JSON.stringify(config, null, 2))
    } catch (err) {
      logger.warn("ProjectStore", "loadRevisionFeedbackWindowConfig migration write failed", { error: toErrorMessage(err) })
    }
  }
  return config
}

function normalizeRevisionFeedbackWindowConfig(
  config?: Partial<RevisionFeedbackWindowConfig> | null,
): RevisionFeedbackWindowConfig {
  return {
    currentChapterIncludeShouldImprove: config?.currentChapterIncludeShouldImprove ?? DEFAULT_REVISION_FEEDBACK_WINDOW_CONFIG.currentChapterIncludeShouldImprove,
    previousChapterCarryEnabled: config?.previousChapterCarryEnabled ?? DEFAULT_REVISION_FEEDBACK_WINDOW_CONFIG.previousChapterCarryEnabled,
    lookbackChapterCount: Math.max(0, config?.lookbackChapterCount ?? DEFAULT_REVISION_FEEDBACK_WINDOW_CONFIG.lookbackChapterCount),
    lookbackIncludeMustFixOnly: config?.lookbackIncludeMustFixOnly ?? DEFAULT_REVISION_FEEDBACK_WINDOW_CONFIG.lookbackIncludeMustFixOnly,
  }
}

const NOVEL_CONFIG_KEY = "novelConfig"

const NOVEL_CONFIG_FILE = ".niko-buddy/novel-config.json"

function novelConfigFilePath(projectPath: string): string {
  return `${normalizePath(projectPath)}/${NOVEL_CONFIG_FILE}`
}

export async function saveNovelConfig(
  config: NovelConfig,
  projectId?: string,
  projectPath?: string,
  options?: { strictFileWrite?: boolean },
): Promise<void> {
  const store = await getStore()
  if (projectId) {
    const existing = (await store.get<Record<string, NovelConfig>>(PROJECT_NOVEL_CONFIG_KEY)) ?? {}
    await store.set(PROJECT_NOVEL_CONFIG_KEY, { ...existing, [projectId]: config })
  }
  // Phase 3：仅在全局级保存（无 projectId 且无 projectPath）时写入全局 NOVEL_CONFIG_KEY，
  // 防止单项目配置（如 taskSkillNames/activeCraftPresetId）反向污染其他新开项目。
  if (!projectId && !projectPath) {
    await store.set(NOVEL_CONFIG_KEY, config)
  }
  if (projectPath) {
    try {
      await createDirectory(`${normalizePath(projectPath)}/.niko-buddy`).catch((err) => { logger.warn("ProjectStore", "saveNovelConfig createDirectory failed", { error: toErrorMessage(err) }); return undefined })
      await writeFileAtomic(novelConfigFilePath(projectPath), JSON.stringify(config, null, 2))
    } catch (err) {
      if (options?.strictFileWrite) {
        throw err
      }
      // 兼容缺省调用：非严格模式允许文件写失败时保留 store 持久化
    }
  }
}

export async function loadNovelConfig(projectId?: string, projectPath?: string): Promise<NovelConfig | null> {
  let existedOnDisk = false
  if (projectPath) {
    const filePath = novelConfigFilePath(projectPath)
    const disk = await readProjectConfigFile(filePath, "loadNovelConfig")
    if (disk.found) {
      // GOV-OBS-05: 置于读盘 try/catch 之外，禁用安全不变量必须 fail-loud 向上抛出。
      return normalizeNovelConfig(disk.parsed as Partial<NovelConfig>, `项目文件 ${filePath}`, projectPath)
    }
    existedOnDisk = disk.existedOnDisk
  }
  const store = await getStore()
  let config: NovelConfig | null = null
  if (projectId) {
    const projectConfigs = await store.get<Record<string, NovelConfig>>(PROJECT_NOVEL_CONFIG_KEY)
    if (projectConfigs && projectConfigs[projectId]) {
      config = normalizeNovelConfig(projectConfigs[projectId], `项目 ${projectId}`, projectPath)
    }
  }
  if (!config) {
    config = normalizeNovelConfig(
      await store.get<NovelConfig>(NOVEL_CONFIG_KEY),
      projectId ? `项目 ${projectId}（回退全局配置）` : "全局配置",
      projectPath,
    )
  }
  if (config && projectPath && !existedOnDisk) {
    try {
      await writeFileAtomic(novelConfigFilePath(projectPath), JSON.stringify(config, null, 2))
    } catch (err) {
      logger.warn("ProjectStore", "loadNovelConfig migration write failed", { error: toErrorMessage(err) })
    }
  }
  return config
}

const RERANK_CONFIG_KEY = "rerankConfig"

function rerankConfigDirPath(projectPath: string): string {
  return `${canonicalProjectPath(projectPath)}/.niko-buddy`
}

function rerankConfigFilePath(projectPath: string): string {
  return `${rerankConfigDirPath(projectPath)}/rerank-config.json`
}

/** 从将写入项目目录 `.niko-buddy/rerank-config.json` 的配置对象中剥离所有 `apiKey` 字段，密钥仅留在 app-state。 */
function stripRerankSecret(config: RerankConfig | Record<string, unknown>): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(config)) {
    if (/api[_-]?key/i.test(key)) continue
    cleaned[key] = value
  }
  return cleaned
}

function nonEmptyApiKey(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined
}

async function writeRerankNonSecretFile(projectPath: string, config: RerankConfig | Record<string, unknown>): Promise<void> {
  await Promise.resolve(createDirectory(rerankConfigDirPath(projectPath))).catch((err) => { logger.warn("ProjectStore", "writeRerankNonSecretFile createDirectory failed", { error: toErrorMessage(err) }); return undefined })
  await writeFileAtomic(
    rerankConfigFilePath(projectPath),
    JSON.stringify(stripRerankSecret(config), null, 2),
  )
}

async function loadRerankSecretFromStore(
  store: Awaited<ReturnType<typeof getStore>>,
  projectId?: string,
): Promise<{ projectSecret?: string; globalSecret?: string }> {
  let projectSecret: string | undefined
  if (projectId) {
    const projectConfigs = await store.get<Record<string, RerankConfig>>(PROJECT_RERANK_CONFIG_KEY)
    const entry = projectConfigs?.[projectId]
    if (entry && Object.prototype.hasOwnProperty.call(entry, "apiKey") && entry.apiKey !== undefined) {
      const decrypted = await resolveApiKeysInObject(entry)
      projectSecret = nonEmptyApiKey(decrypted.apiKey)
    }
  }
  let globalSecret: string | undefined
  const globalConfig = await store.get<RerankConfig>(RERANK_CONFIG_KEY)
  if (globalConfig && Object.prototype.hasOwnProperty.call(globalConfig, "apiKey") && globalConfig.apiKey !== undefined) {
    const decrypted = await resolveApiKeysInObject(globalConfig)
    globalSecret = nonEmptyApiKey(decrypted.apiKey)
  }
  return { projectSecret, globalSecret }
}

async function migrateLegacyRerankFile(input: {
  store: Awaited<ReturnType<typeof getStore>>
  projectId?: string
  projectPath: string
  parsed: Record<string, unknown>
  decryptedFile: Record<string, unknown>
  storeSecret: { projectSecret?: string; globalSecret?: string }
  legacyFileKey?: string
}): Promise<void> {
  const { store, projectId, projectPath, parsed, decryptedFile, storeSecret, legacyFileKey } = input
  const existingStoreKey = projectId ? storeSecret.projectSecret : storeSecret.globalSecret
  const needsStoreWrite = Boolean(legacyFileKey) && !existingStoreKey

  let storePersisted = Boolean(existingStoreKey) || !legacyFileKey
  if (needsStoreWrite && legacyFileKey) {
    try {
      const storeKey = projectId ? `${PROJECT_RERANK_CONFIG_KEY}.${projectId}` : RERANK_CONFIG_KEY
      const encryptedEntry = await sealApiKeysInObject(
        {
          ...decryptedFile,
          apiKey: legacyFileKey,
        } as RerankConfig,
        storeKey,
      )
      if (projectId) {
        const existing = (await store.get<Record<string, RerankConfig>>(PROJECT_RERANK_CONFIG_KEY)) ?? {}
        await store.set(PROJECT_RERANK_CONFIG_KEY, { ...existing, [projectId]: encryptedEntry })
      } else {
        await store.set(RERANK_CONFIG_KEY, encryptedEntry)
      }
      storePersisted = true
    } catch (err) {
      // store 写入失败时保留磁盘旧文件，绝不剥离导致项目密钥丢失
      logger.warn("ProjectStore", "migrateLegacyRerankFile store persist failed", { error: toErrorMessage(err) })
      storePersisted = false
    }
  }

  if (storePersisted) {
    try {
      await writeRerankNonSecretFile(projectPath, parsed)
    } catch (err) {
      logger.warn("ProjectStore", "migrateLegacyRerankFile strip write failed", { error: toErrorMessage(err) })
    }
  }
}

export async function saveRerankConfig(config: RerankConfig, projectId?: string, projectPath?: string): Promise<void> {
  const store = await getStore()
  const storeKey = projectId ? `${PROJECT_RERANK_CONFIG_KEY}.${projectId}` : RERANK_CONFIG_KEY
  const sealed = await sealApiKeysInObject(config, storeKey)
  if (projectId) {
    const existing = (await store.get<Record<string, RerankConfig>>(PROJECT_RERANK_CONFIG_KEY)) ?? {}
    await store.set(PROJECT_RERANK_CONFIG_KEY, { ...existing, [projectId]: sealed })
  }
  if (!projectId && !projectPath) {
    await store.set(RERANK_CONFIG_KEY, sealed)
  }
  if (projectPath) {
    try {
      await writeRerankNonSecretFile(projectPath, config)
    } catch (err) {
      logger.warn("ProjectStore", "saveRerankConfig file write failed", { error: toErrorMessage(err) })
    }
  }
}

export async function loadRerankConfig(projectId?: string, projectPath?: string): Promise<RerankConfig | null> {
  const store = await getStore()
  let existedOnDisk = false

  if (projectPath) {
    try {
      const filePath = rerankConfigFilePath(projectPath)
      if (await fileExists(filePath)) {
        existedOnDisk = true
        const raw = await readFile(filePath)
        const parsed = JSON.parse(raw) as Record<string, unknown>
        const hasLegacySecretKey = Object.keys(parsed).some((k) => /api[_-]?key/i.test(k))
        const decryptedFile = await resolveApiKeysInObject(parsed)
        const storeSecret = await loadRerankSecretFromStore(store, projectId)
        const legacyFileKey = nonEmptyApiKey(decryptedFile.apiKey)

        // 密钥仅存 OS 加密 store；优先项目非空密文，其次旧磁盘非空密钥，最后全局非空回退
        const mergedApiKey = storeSecret.projectSecret ?? legacyFileKey ?? storeSecret.globalSecret
        if (hasLegacySecretKey) {
          await migrateLegacyRerankFile({
            store,
            projectId,
            projectPath,
            parsed,
            decryptedFile,
            storeSecret,
            legacyFileKey,
          })
        }

        return normalizeRerankConfig({
          ...(decryptedFile as Partial<RerankConfig>),
          ...(mergedApiKey !== undefined ? { apiKey: mergedApiKey } : {}),
        })
      }
    } catch (err) {
      existedOnDisk = !isFileNotFoundError(err)
      logger.warn("ProjectStore", "loadRerankConfig file read failed, falling back to store", { error: toErrorMessage(err) })
    }
  }

  let config: RerankConfig | null = null
  if (projectId) {
    const projectConfigs = await store.get<Record<string, RerankConfig>>(PROJECT_RERANK_CONFIG_KEY)
    if (projectConfigs && projectConfigs[projectId]) {
      const entry = projectConfigs[projectId]
      const decryptedEntry = await resolveApiKeysInObject(entry)
      const projectKey = nonEmptyApiKey(decryptedEntry.apiKey)
      const fallbackSecret = projectKey ? undefined : (await loadRerankSecretFromStore(store)).globalSecret
      config = normalizeRerankConfig({
        ...decryptedEntry,
        ...(projectKey ? { apiKey: projectKey } : fallbackSecret !== undefined ? { apiKey: fallbackSecret } : {}),
      })
    }
  }
  if (!config) {
    config = normalizeRerankConfig(await resolveApiKeysInObject(await store.get<RerankConfig>(RERANK_CONFIG_KEY)))
  }
  if (config && projectPath && !existedOnDisk) {
    try {
      await writeRerankNonSecretFile(projectPath, config)
    } catch (err) {
      logger.warn("ProjectStore", "loadRerankConfig migration write failed", { error: toErrorMessage(err) })
    }
  }
  return config
}

/**
 * One-time plaintext-to-encrypted apiKey migration.
 * Loads every persisted config holding apiKeys, re-saves any that still carry plaintext
 * (the save* functions now encrypt at the persistence boundary), and flushes the store.
 * Idempotent: the guard inspects the RAW (undecrypted) store values, so already-encrypted
 * configs (every apiKey prefixed `enc::v1::`) short-circuit and are never re-written.
 */
export async function migratePlaintextApiKeys(): Promise<void> {
  // Inspect raw persisted values BEFORE resolution so plaintext and legacy `enc::v1::`
  // entries migrate cleanly into OS vault pointers (`vault::llm-key:...`) when available,
  // or into `enc::v1::` fallback otherwise. Already-vaulted entries short-circuit.
  const store = await getStore()
  const vaultAvailable = await isOsVaultAvailable()
  const [
    rawLlm,
    rawProviders,
    rawSearch,
    rawEmbedding,
    rawMultimodal,
    rawRerank,
    rawProjectReranks,
  ] = await Promise.all([
    store.get(LLM_CONFIG_KEY),
    store.get(PROVIDER_CONFIGS_KEY),
    store.get(SEARCH_API_KEY),
    store.get(EMBEDDING_KEY),
    store.get(MULTIMODAL_KEY),
    store.get<RerankConfig>(RERANK_CONFIG_KEY),
    store.get<Record<string, RerankConfig>>(PROJECT_RERANK_CONFIG_KEY),
  ])

  const scalarEntries: Array<[string, unknown]> = [
    [LLM_CONFIG_KEY, rawLlm],
    [PROVIDER_CONFIGS_KEY, rawProviders],
    [SEARCH_API_KEY, rawSearch],
    [EMBEDDING_KEY, rawEmbedding],
    [MULTIMODAL_KEY, rawMultimodal],
    [RERANK_CONFIG_KEY, rawRerank],
  ]

  for (const [key, raw] of scalarEntries) {
    if (!raw) continue
    const migrated = await migrateConfigSecrets(raw, key, vaultAvailable)
    if (migrated.changed) {
      await store.set(key, migrated.value)
    }
  }

  if (rawProjectReranks) {
    const nextProjectReranks: Record<string, RerankConfig> = { ...rawProjectReranks }
    let projectChanged = false
    for (const [pid, cfg] of Object.entries(rawProjectReranks)) {
      if (!cfg) continue
      const migrated = await migrateConfigSecrets(cfg, `${PROJECT_RERANK_CONFIG_KEY}.${pid}`, vaultAvailable)
      if (migrated.changed) {
        nextProjectReranks[pid] = migrated.value
        projectChanged = true
      }
    }
    if (projectChanged) {
      await store.set(PROJECT_RERANK_CONFIG_KEY, nextProjectReranks)
    }
  }
}

const THEME_KEY = "theme"

export async function saveTheme(theme: "light" | "dark" | "deep-blue" | "eye-care" | "paper-ink" | "system"): Promise<void> {
  const store = await getStore()
  await store.set(THEME_KEY, theme)
}

export async function loadTheme(): Promise<"light" | "dark" | "deep-blue" | "eye-care" | "paper-ink" | "system" | null> {
  const store = await getStore()
  const savedTheme = await store.get<"light" | "dark" | "deep-blue" | "eye-care" | "paper-ink" | "system">(THEME_KEY)
  return savedTheme ?? null
}

const UI_FONT_SIZE_SCALE_KEY = "uiFontSizeScale"
const MAX_HISTORY_MESSAGES_KEY = "maxHistoryMessages"

export async function saveUiFontSizeScale(scale: number, _projectId?: string, _projectPath?: string): Promise<void> {
  const store = await getStore()
  await store.set(UI_FONT_SIZE_SCALE_KEY, scale)
  await store.save()
}

export async function saveMaxHistoryMessages(max: number, _projectId?: string, _projectPath?: string): Promise<void> {
  const store = await getStore()
  await store.set(MAX_HISTORY_MESSAGES_KEY, max)
  await store.save()
}

export async function loadMaxHistoryMessages(_projectId?: string, _projectPath?: string): Promise<number | null> {
  const store = await getStore()
  const val = await store.get<number>(MAX_HISTORY_MESSAGES_KEY)
  return val ?? null
}

// F12：sanitizeJournalTtlMs 真源已迁至 stage-output-journal（全局/per-project 同谓词）。
// 本地 re-export 保留既有导入面零破坏（project-store.spec 既有引用不改）。
export { sanitizeJournalTtlMs } from "@/lib/novel/kernel"

/**
 * 已发出过 `writingModel` 废弃提示的作用域集合（进程内去重）。
 *
 * 为什么要去重：旧配置的 `writingModel` 键可能长期残留在 global store 里
 * （`loadNovelConfig` 只回写项目文件，不重写 store），若不去重则每次载入都刷屏。
 * 粒度取「作用域字符串」（项目文件路径 / 项目 ID / 全局），即每个来源只提醒一次。
 */
const warnedDeprecatedWritingModelScopes = new Set<string>()

/**
 * 废弃键名常量：旧版本落盘的 `writingModel`。
 *
 * 只允许以**字符串**形式出现在本文件（`agent-studio-projection.spec.ts` 的反向漂移闸
 * 会把任何代码位的 `writingModel` 标识符判红——这正是我们想要的：字段不得复活，
 * 仅允许“按名字比对旧键”的迁移逻辑）。
 */
const DEPRECATED_NOVEL_CONFIG_KEY = "writingModel"

/** 仅供测试：清空去重集合与留痕（不在生产路径上使用）。 */
export function __resetWritingModelDeprecationWarningsForTest(): void {
  warnedDeprecatedWritingModelScopes.clear()
  __resetDiscardedWritingConfigForTest()
}

/**
 * DEC-R5=A 迁移日志：`writingModel` 已废弃（TASK-009 已从 `NovelConfig` 真删除）。
 *
 * 契约：
 *   - **检测**：原始配置对象上是否**存在该键**（`hasOwnProperty`），不看值——即使写的是空串
 *     也算旧数据，因为旧版本会主动落盘 `writingModel: ""`；
 *   - **只告警不阻断**：不 throw、不改返回值、不改载入流程（白名单重建本就会丢掉该键）；
 *   - **不刷屏**：同一作用域（项目文件 / 项目 ID / 全局）进程内只告警一次。
 *
 * @param projectPath 项目文件路径，用于留痕的 key（`noticeKeyForProject` 归一化）。
 *   必须传**真实路径**而不是人类可读作用域串：留痕的读侧只能用同一个归一化函数算 key，
 *   两者一旦分裂，设置页的告知横幅就永远查不到（上一版就是这样空转的）。
 */
function warnDeprecatedWritingModel(
  config: Partial<NovelConfig> | null | undefined,
  scope: string,
  projectPath?: string,
): void {
  if (!config || typeof config !== "object") return
  if (!Object.prototype.hasOwnProperty.call(config, DEPRECATED_NOVEL_CONFIG_KEY)) return

  const discarded = (config as unknown as Record<string, unknown>)[DEPRECATED_NOVEL_CONFIG_KEY]
  // DEBT-residual-04：先留痕（供设置页告知），再做日志去重判定。
  // 两件事的粒度不同：日志按 scope 去重防刷屏，留痕按归一化路径自身 first-wins。
  // 放在闸前是为了让留痕不受「日志已告警过」这个状态影响，而不是为了改变结果。
  noteDiscardedWritingConfig({ projectPath, raw: discarded, label: scope })

  if (warnedDeprecatedWritingModelScopes.has(scope)) return
  warnedDeprecatedWritingModelScopes.add(scope)

  console.warn(
    `[project-store] ${scope} 的 novelConfig 已含废弃字段 writingModel（值 ${JSON.stringify(discarded)}），`
      + "该值已被丢弃。写作模型不再可配置：TASK-009 已从 NovelConfig 删除该字段，"
      + "正文始终使用 AI 会话当前模型。如需为审稿指定模型，请用 reviewModel。",
  )
}

function normalizeNovelConfig(
  config?: Partial<NovelConfig> | null,
  /** 迁移日志用的项目标识（项目文件路径 / 项目 ID / 全局），缺省即「未知项目」。 */
  scope = "未知项目",
  /** 项目文件路径：留痕 key 的真源，缺省则不按项目归属登记（落到全局哨兵）。 */
  projectPath?: string,
): NovelConfig | null {
  if (!config) return null
  // P1-IMP-01: 三安全不变量运行时强制（GOV-OBS-05）——任何试图关闭不变量的配置 → fail-loud。
  // 放在迁移告警之前：不变量不合法的配置直接 throw，不应先打一条「writingModel 已丢弃」的日志。
  assertInvariantsNotDisabled(pickInvariantOverrides(config))
  // DEC-R5=A：旧配置里的 writingModel 键——只告警、不阻断，值由下方白名单重建自然丢弃。
  warnDeprecatedWritingModel(config, scope, projectPath)
  return {
    contextTokenBudget: Math.max(
      0,
      typeof config.contextTokenBudget === "number" && Number.isFinite(config.contextTokenBudget)
        ? config.contextTokenBudget
        : DEFAULT_NOVEL_CONFIG.contextTokenBudget,
    ),
    recentSummaryWindow: Math.max(
      1,
      Math.min(
        30,
        typeof config.recentSummaryWindow === "number" && Number.isFinite(config.recentSummaryWindow)
          ? Math.floor(config.recentSummaryWindow)
          : DEFAULT_NOVEL_CONFIG.recentSummaryWindow,
      ),
    ),
    searchTopK: Math.max(
      1,
      Math.min(
        20,
        typeof config.searchTopK === "number" && Number.isFinite(config.searchTopK)
          ? Math.floor(config.searchTopK)
          : DEFAULT_NOVEL_CONFIG.searchTopK,
      ),
    ),
    chapterTargetChars: clampChapterTargetChars(config.chapterTargetChars),
    autoIngestOnSave: config.autoIngestOnSave ?? DEFAULT_NOVEL_CONFIG.autoIngestOnSave,
    autoExtractOnImport: config.autoExtractOnImport ?? DEFAULT_NOVEL_CONFIG.autoExtractOnImport,
    reviewBeforeSave: config.reviewBeforeSave ?? DEFAULT_NOVEL_CONFIG.reviewBeforeSave,
    deepPreviousChaptersAnalysis: config.deepPreviousChaptersAnalysis ?? DEFAULT_NOVEL_CONFIG.deepPreviousChaptersAnalysis,
    deepChapterReview: config.deepChapterReview ?? DEFAULT_NOVEL_CONFIG.deepChapterReview,
    literaryPolishAfterGate: config.literaryPolishAfterGate ?? DEFAULT_NOVEL_CONFIG.literaryPolishAfterGate,
    // B8: canon 写前门模式透传 (非法值/缺席一律回退 warn；仅显式 "block" 提升为硬拦)。
    preWriteGateMode: config.preWriteGateMode === "block" ? "block" : "warn",
    residualCampaignEnabled: config.residualCampaignEnabled ?? DEFAULT_NOVEL_CONFIG.residualCampaignEnabled,
    residualCampaignIncludeFreezeChapters:
      config.residualCampaignIncludeFreezeChapters
      ?? DEFAULT_NOVEL_CONFIG.residualCampaignIncludeFreezeChapters,
    stageJournalEnabled: config.stageJournalEnabled ?? DEFAULT_NOVEL_CONFIG.stageJournalEnabled,
    // F11-2：per-project TTL 源稀疏透传（undefined=走全局链；正数=本项目显式覆盖）。
    // sanitize：仅接受有限正数，其余一律视为缺席（回退全局），避免脏值污染装配。
    journalTtlMs: sanitizeJournalTtlMs(config.journalTtlMs),
    reviewReasoningEffort: config.reviewReasoningEffort ?? DEFAULT_NOVEL_CONFIG.reviewReasoningEffort,
    reviewModel: config.reviewModel ?? DEFAULT_NOVEL_CONFIG.reviewModel,
    summaryModel: config.summaryModel ?? DEFAULT_NOVEL_CONFIG.summaryModel,
    extractModel: config.extractModel ?? DEFAULT_NOVEL_CONFIG.extractModel,
    plannerModel: typeof config.plannerModel === "string"
      ? config.plannerModel
      : (DEFAULT_NOVEL_CONFIG.plannerModel ?? ""),
    polishModel: typeof config.polishModel === "string"
      ? config.polishModel
      : (DEFAULT_NOVEL_CONFIG.polishModel ?? ""),
    canonAuditModel: typeof config.canonAuditModel === "string"
      ? config.canonAuditModel
      : (DEFAULT_NOVEL_CONFIG.canonAuditModel ?? ""),
    // task customization（每任务追加提示词/技能名单）：Partial 输入归一化为完整 Record
    taskPrompts: { ...DEFAULT_NOVEL_CONFIG.taskPrompts, ...config.taskPrompts },
    taskSkillNames: { ...DEFAULT_NOVEL_CONFIG.taskSkillNames, ...config.taskSkillNames },
    consensusEnabled: config.consensusEnabled ?? DEFAULT_NOVEL_CONFIG.consensusEnabled,
    consensusReviewModels: config.consensusReviewModels ?? DEFAULT_NOVEL_CONFIG.consensusReviewModels,
    consensusWritingModels: config.consensusWritingModels ?? DEFAULT_NOVEL_CONFIG.consensusWritingModels,
    consensusDebateRounds: clampConsensusDebateRounds(config.consensusDebateRounds),
    communitySummaryEnabled: config.communitySummaryEnabled ?? DEFAULT_NOVEL_CONFIG.communitySummaryEnabled,
    communitySummaryInterval: Math.max(1, Math.min(50, config.communitySummaryInterval ?? DEFAULT_NOVEL_CONFIG.communitySummaryInterval)),
    communitySummaryAsync: config.communitySummaryAsync ?? DEFAULT_NOVEL_CONFIG.communitySummaryAsync,
    autoGenerateChapterTitle: config.autoGenerateChapterTitle ?? DEFAULT_NOVEL_CONFIG.autoGenerateChapterTitle,
    exemplarEnabled: config.exemplarEnabled ?? DEFAULT_NOVEL_CONFIG.exemplarEnabled,
    // S2a (roadmap R06 / TASK-101): 四维反查生产接线默认 true；显式 false 保留（照 exemplarEnabled 模式）。
    relatedChaptersEnabled: config.relatedChaptersEnabled ?? DEFAULT_NOVEL_CONFIG.relatedChaptersEnabled,
    // EPIC-002/ADR-30: scene-breakdown 阶段 1.5 默认 false 向后兼容。
    sceneBreakdownEnabled: config.sceneBreakdownEnabled ?? DEFAULT_NOVEL_CONFIG.sceneBreakdownEnabled,
    conditionalRoutingEnabled: config.conditionalRoutingEnabled ?? DEFAULT_NOVEL_CONFIG.conditionalRoutingEnabled,
    inspectorEnabled: config.inspectorEnabled ?? DEFAULT_NOVEL_CONFIG.inspectorEnabled,
    // Quality Foundation v1: default true; explicit false in saved config is preserved.
    temporalFactsEnabled: config.temporalFactsEnabled ?? DEFAULT_NOVEL_CONFIG.temporalFactsEnabled,
    entityBoostEnabled: config.entityBoostEnabled ?? DEFAULT_NOVEL_CONFIG.entityBoostEnabled,
    entityBoostWeight: Math.max(0, Math.min(1, config.entityBoostWeight ?? DEFAULT_NOVEL_CONFIG.entityBoostWeight)),
    stateDeltaLightCheckEnabled: config.stateDeltaLightCheckEnabled ?? DEFAULT_NOVEL_CONFIG.stateDeltaLightCheckEnabled,
    stateDeltaBlocksTrackA: config.stateDeltaBlocksTrackA ?? DEFAULT_NOVEL_CONFIG.stateDeltaBlocksTrackA,
    outlineThrillSoftGateEnabled: config.outlineThrillSoftGateEnabled ?? DEFAULT_NOVEL_CONFIG.outlineThrillSoftGateEnabled,
    // W15 (R4-A02): trustFilterEnabled 默认 true（保留显式 false 可逆回退）
    trustFilterEnabled: config.trustFilterEnabled ?? DEFAULT_NOVEL_CONFIG.trustFilterEnabled,
    // E-02 (capability-kb-retrieval): 三 flag 默认 false（接线前零行为变更，可逆上线）
    dualKbRoutingEnabled: config.dualKbRoutingEnabled ?? DEFAULT_NOVEL_CONFIG.dualKbRoutingEnabled,
    hardInjectEnabled: config.hardInjectEnabled ?? DEFAULT_NOVEL_CONFIG.hardInjectEnabled,
    usefulnessRerankEnabled: config.usefulnessRerankEnabled ?? DEFAULT_NOVEL_CONFIG.usefulnessRerankEnabled,
    // Wave 2 (v2.5.0): @引用开关默认 true；显式 false 保留。
    referenceEnabled: config.referenceEnabled ?? DEFAULT_NOVEL_CONFIG.referenceEnabled,
    // 55 号设计 W1-1: genre 透传 (undefined 保留, 旧配置文件无此字段 → 加载 undefined 不报错)。
    genre: config.genre,
    // 自动分章计划隐式阶段开关：默认 true，显式 false 保留。
    autoPlanningEnabled: config.autoPlanningEnabled ?? DEFAULT_NOVEL_CONFIG.autoPlanningEnabled,
    // F-011 Voice Preservation spelling convention 三字段归一化。
    dialoguePunctuationStyle: config.dialoguePunctuationStyle ?? DEFAULT_NOVEL_CONFIG.dialoguePunctuationStyle,
    paragraphIndent: config.paragraphIndent ?? DEFAULT_NOVEL_CONFIG.paragraphIndent,
    quoteConvention: config.quoteConvention ?? DEFAULT_NOVEL_CONFIG.quoteConvention,
    // Phase 3：保留单阶段审稿超时覆盖与当前激活工艺预设 ID（避免 normalize 静默丢弃扩展键，并按唯一真源钳制 60s..30min；DEF-055）。
    ...(typeof config.reviewStageTimeoutMs === "number" && Number.isFinite(config.reviewStageTimeoutMs) && config.reviewStageTimeoutMs > 0
      ? { reviewStageTimeoutMs: clampReviewStageTimeoutMs(config.reviewStageTimeoutMs) }
      : {}),
    ...(typeof config.activeCraftPresetId === "string" && config.activeCraftPresetId.trim()
      ? { activeCraftPresetId: config.activeCraftPresetId.trim() }
      : {}),
    ...(typeof config.routeShellMode === "string" &&
    (config.routeShellMode === "legacy" ||
      config.routeShellMode === "route" ||
      config.routeShellMode === "authoritative")
      ? { routeShellMode: config.routeShellMode }
      : {}),
    ...(typeof config.antiAiMode === "string" &&
    (config.antiAiMode === "off" || config.antiAiMode === "warn" || config.antiAiMode === "block")
      ? { antiAiMode: config.antiAiMode }
      : {}),
    enableMultiAgentOutline: config.enableMultiAgentOutline === true,
    enableUserMcpTools: config.enableUserMcpTools === true,
    enableProjectLifecycleTools: config.enableProjectLifecycleTools === true,
    enableAntigravitySubagentTool: config.enableAntigravitySubagentTool === true,
    mainControlMaxRounds: clampMainControlMaxRounds(config.mainControlMaxRounds),
    mainControlAutonomyMode: normalizeMainControlAutonomyMode(config.mainControlAutonomyMode),
  }
}

function normalizeRerankConfig(
  config?: Partial<RerankConfig> | null,
): RerankConfig | null {
  if (!config) return null
  return {
    enabled: config.enabled ?? DEFAULT_RERANK_CONFIG.enabled,
    useMainLlm: config.useMainLlm ?? DEFAULT_RERANK_CONFIG.useMainLlm,
    provider: config.provider ?? DEFAULT_RERANK_CONFIG.provider,
    apiKey: config.apiKey ?? DEFAULT_RERANK_CONFIG.apiKey,
    model: config.model ?? DEFAULT_RERANK_CONFIG.model,
    ollamaUrl: config.ollamaUrl ?? DEFAULT_RERANK_CONFIG.ollamaUrl,
    customEndpoint: config.customEndpoint ?? DEFAULT_RERANK_CONFIG.customEndpoint,
    apiMode: config.apiMode ?? DEFAULT_RERANK_CONFIG.apiMode,
    maxCandidates: Math.max(3, Math.min(30, config.maxCandidates ?? DEFAULT_RERANK_CONFIG.maxCandidates)),
    recipe: (config.recipe && isSearchRecipeId(config.recipe)) ? config.recipe : "default",
  }
}

const MCP_CONFIG_KEY = "mcpConfig"

export async function saveMcpConfig(config: McpConfig, projectPath?: string): Promise<void> {
  const store = await getStore()
  await store.set(MCP_CONFIG_KEY, normalizeMcpConfig(config))
  void import("@/lib/mcp/real-connector")
    .then((mod) => mod.closeAllPooledMcpConnectors(projectPath))
    .catch((err) => {
      logger.warn("ProjectStore", "closeAllPooledMcpConnectors after saveMcpConfig failed", {
        projectPath,
        error: toErrorMessage(err),
      })
    })
}

export async function loadMcpConfig(): Promise<McpConfig | null> {
  const store = await getStore()
  return (await store.get<McpConfig>(MCP_CONFIG_KEY)) ?? null
}
