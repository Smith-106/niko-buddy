import { readFile, writeFileAtomic, listDirectory } from "@/commands/fs"
import { parseFrontmatter } from "./frontmatter"
import {
  buildAnalysisPrompt,
  buildGenerationPrompt,
  languageRule,
  parseReviewBlocks,
  stripFencedCodeSegments,
} from "./ingest-prompts"
export {
  buildAnalysisPrompt,
  buildGenerationPrompt,
  languageRule,
  parseReviewBlocks,
  stripFencedCodeSegments,
}; // re-export: external `from "./ingest"` sites keep working (M4-3)
import {
  FILE_BLOCK_REGEX,
  buildIngestWritePlan,
  buildIngestWriteSummary,
  contentMatchesTargetLanguage,
  isLogAppendPath,
  isSafeIngestPath,
  parseFileBlocks,
  sanitizeBackupRelativePath,
  type IngestWriteOperation,
  type IngestWritePlan,
  type ParseFileBlocksResult,
  type ParsedFileBlock,
} from "./ingest-blocks"
export {
  FILE_BLOCK_REGEX,
  buildIngestWritePlan,
  buildIngestWriteSummary,
  isSafeIngestPath,
  parseFileBlocks,
  sanitizeBackupRelativePath,
}
export type {
  IngestWriteOperation,
  IngestWritePlan,
  ParseFileBlocksResult,
  ParsedFileBlock,
}
import {
  applyIngestWritePlanOperations,
  backupExistingPage,
  buildExecuteWritesPrompts,
  buildPageMerger,
  buildSourceSummaryFallbackContent,
  buildStartIngestMessages,
  captionExtractedSourceImages,
  redactIngestError,
  resolveCaptionConfig,
  runAutoIngestAnalysisStage,
  runAutoIngestGenerationStage,
  tryReadFile,
  type IngestActivityPort,
} from "./ingest-helpers"
import { streamChatManaged } from "@/lib/llm-stream"
import type { LlmConfig } from "@/stores/wiki-store"
import {
  getActivityStorePort,
  getChatStorePort,
  getReviewStorePort,
  getWikiStorePort,
} from "@/lib/novel/host-port"
import i18n from "@/i18n"
import { getFileName, normalizePath, sanitizeFileStem } from "@/lib/path-utils"
import { checkIngestCache, saveIngestCache } from "@/lib/ingest-cache"
import { sanitizeIngestedFileContent } from "@/lib/ingest-sanitize"
import { mergePageContent } from "@/lib/page-merge"
import { withProjectLock } from "@/lib/project-mutex"
import {
  extractAndSaveSourceImages,
  buildImageMarkdownSection,
} from "@/lib/extract-source-images"
import { captionMarkdownImages, loadCaptionCache } from "@/lib/image-caption-pipeline"
import { logger, toErrorMessage, todayStamp } from "@/lib/utils"
import { syncWikiFtsAfterWrite } from "@/lib/wiki-fts-sync"

interface PendingBlock {
  index: number
  relativePath: string
  content: string
  fullPath: string
  kind: "log" | "listing" | "content"
}

interface SlotResult {
  index: number
  writtenPath?: string
  warning?: string
  hardFailure?: string
}

/** executeIngestWrites 数据侧注入（全部可选；缺省回退原 store 读取）。 */
export interface ExecuteIngestWritesDeps {
  /** 显式 ingest 源路径（默认读 chat store ingestSource）。 */
  ingestSource?: string | null
  /** multimodal 总开关（默认读 UI store multimodalConfig.enabled）。 */
  multimodalEnabled?: boolean
}

function getStore() {
  return getChatStorePort().getState()
}

/**
 * Auto-ingest: reads source -> LLM analyzes -> LLM writes wiki pages, all in one go.
 * Holds a per-project lock for its full duration.
 */
export async function autoIngest(
  projectPath: string,
  sourcePath: string,
  llmConfig: LlmConfig,
  signal?: AbortSignal,
  folderContext?: string,
): Promise<string[]> {
  return withProjectLock(normalizePath(projectPath), () =>
    autoIngestImpl(projectPath, sourcePath, llmConfig, signal, folderContext),
  )
}

async function handleAutoIngestCacheHit(params: {
  pp: string
  sp: string
  fileName: string
  sourceContent: string
  cachedFiles: string[]
  llmConfig: LlmConfig
  activityId: string
  signal?: AbortSignal
}): Promise<string[]> {
  const { pp, sp, fileName, sourceContent, cachedFiles, llmConfig, activityId, signal } = params
  const activity = getActivityStorePort().getState()
  try {
    const savedImages = await extractAndSaveSourceImages(pp, sp)
    if (savedImages.length > 0) {
      const mmCfg = getWikiStorePort().getState().multimodalConfig
      if (mmCfg.enabled) {
        const captionLlm = resolveCaptionConfig(mmCfg, llmConfig)
        if (captionLlm) {
          try {
            await captionMarkdownImages(pp, sourceContent, captionLlm, {
              signal,
              shouldCaption: (url) =>
                url.startsWith(`${pp}/wiki/media/${fileName.replace(/\.[^.]+$/, "")}/`),
              urlToAbsPath: (url) => url,
              concurrency: mmCfg.concurrency,
              onProgress: (done, total) =>
                activity.updateItem(activityId, {
                  detail: i18n.t("activity.ingest.captioningProgress", { done, total }),
                }),
            })
          } catch (err) {
            console.warn(`[ingest:caption] 缓存命中图片标注失败：`, toErrorMessage(err))
          }
        }
        await injectImagesIntoSourceSummary(pp, fileName, savedImages)
        await reembedSourceSummary(pp, fileName)
      }
    }
  } catch (err) {
    console.warn(`[ingest:images] 缓存命中注入失败，文件 "${fileName}"：`, toErrorMessage(err))
  }
  activity.updateItem(activityId, {
    status: "done",
    detail: i18n.t("activity.ingest.skippedUnchanged", { count: cachedFiles.length }),
    filesWritten: cachedFiles,
  })
  return cachedFiles
}

async function ensureFallbackSourceSummary(
  pp: string,
  fileName: string,
  analysis: string,
  writtenPaths: string[],
  signal?: AbortSignal,
): Promise<void> {
  const sourceBaseName = sanitizeFileStem(fileName.replace(/\.[^.]+$/, ""))
  const sourceSummaryPath = `wiki/sources/${sourceBaseName}.md`
  const sourceSummaryFullPath = `${pp}/${sourceSummaryPath}`
  const hasSourceSummary = writtenPaths.some((p) => p.startsWith("wiki/sources/"))

  if (!hasSourceSummary && !signal?.aborted) {
    const fallbackContent = buildSourceSummaryFallbackContent(fileName, analysis)
    try {
      await writeFileAtomic(sourceSummaryFullPath, fallbackContent)
      writtenPaths.push(sourceSummaryPath)
    } catch (err) {
      logger.warn("ingest", "failed to write fallback source summary (non-critical)", {
        path: sourceSummaryPath,
        error: toErrorMessage(err),
      })
    }
  }
}

async function refreshWikiTreeAndCache(
  pp: string,
  sp: string,
  fileName: string,
  sourceContent: string,
  generation: string,
  writtenPaths: string[],
  hardFailures: string[],
): Promise<number> {
  if (writtenPaths.length > 0) {
    try {
      const tree = await listDirectory(pp)
      getWikiStorePort().getState().setFileTree(tree)
      getWikiStorePort().getState().bumpDataVersion()
    } catch (err) {
      logger.warn("ingest", "failed to refresh wiki tree after ingest", {
        error: toErrorMessage(err),
      })
    }
  }

  const reviewItems = parseReviewBlocks(generation, sp)
  if (reviewItems.length > 0) {
    getReviewStorePort().getState().addItems(reviewItems)
  }

  if (writtenPaths.length > 0 && hardFailures.length === 0) {
    await saveIngestCache(pp, fileName, sourceContent, writtenPaths)
  } else if (hardFailures.length > 0) {
    console.warn(
      `[ingest] 跳过 "${fileName}" 的缓存保存 — ${hardFailures.length} 个代码块写入失败：${hardFailures.join(", ")}`,
    )
  }

  await syncWikiFtsAfterWrite(pp, writtenPaths.map((p) => `${pp}/${p}`))
  return reviewItems.length
}

async function embedAutoIngestedPages(pp: string, writtenPaths: string[]): Promise<void> {
  const embCfg = getWikiStorePort().getState().embeddingConfig
  if (!embCfg.enabled || !embCfg.model || writtenPaths.length === 0) return
  try {
    // ISS-20260709-048: embedding 为显式懒加载依赖（首屏不进主 chunk）。
    type EmbeddingModule = typeof import("@/lib/embedding")
    const embeddingModule: EmbeddingModule = await import("@/lib/embedding")
    const { embedPage } = embeddingModule
    await Promise.all(
      writtenPaths.map(async (wpath) => {
        /* v8 ignore next */
        const pageId = wpath.split("/").pop()?.replace(/\.md$/, "") ?? ""
        if (!pageId || ["index", "log", "overview"].includes(pageId)) return
        try {
          const content = await readFile(`${pp}/${wpath}`)
          const { frontmatter } = parseFrontmatter(content)
          const title = (frontmatter?.title as string | undefined)?.trim() || pageId
          await embedPage(pp, pageId, title, content, embCfg)
        } catch (err) {
          logger.warn("ingest", "failed to embed auto-ingested page (non-critical)", {
            path: wpath,
            error: toErrorMessage(err),
          })
        }
      }),
    )
  } catch (err) {
    logger.warn("ingest", "embedding module unavailable during auto-ingest", {
      error: toErrorMessage(err),
    })
  }
}

function finalizeAutoIngestActivity(
  activityId: string,
  writtenPaths: string[],
  reviewCount: number,
): void {
  const detail = writtenPaths.length > 0
    ? (reviewCount > 0
        ? i18n.t("activity.ingest.filesWrittenWithReview", { fileCount: writtenPaths.length, reviewCount })
        : i18n.t("activity.ingest.filesWritten", { count: writtenPaths.length }))
    : i18n.t("activity.ingest.noFilesGenerated")

  getActivityStorePort().getState().updateItem(activityId, {
    status: writtenPaths.length > 0 ? "done" : "error",
    detail,
    filesWritten: writtenPaths,
  })
}

async function autoIngestImpl(
  projectPath: string,
  sourcePath: string,
  llmConfig: LlmConfig,
  signal?: AbortSignal,
  folderContext?: string,
): Promise<string[]> {
  const pp = normalizePath(projectPath)
  const sp = normalizePath(sourcePath)
  const activity = getActivityStorePort().getState()
  const fileName = getFileName(sp)
  const activityId = activity.addItem({
    type: "ingest",
    title: fileName,
    status: "running",
    detail: i18n.t("activity.ingest.readingSource"),
    filesWritten: [],
  })

  const [sourceContent, schema, purpose, index, overview] = await Promise.all([
    tryReadFile(sp),
    tryReadFile(`${pp}/schema.md`),
    tryReadFile(`${pp}/purpose.md`),
    tryReadFile(`${pp}/wiki/index.md`),
    tryReadFile(`${pp}/wiki/overview.md`),
  ])

  const cachedFiles = await checkIngestCache(pp, fileName, sourceContent)
  if (cachedFiles !== null) {
    return handleAutoIngestCacheHit({
      pp, sp, fileName, sourceContent, cachedFiles, llmConfig, activityId, signal,
    })
  }

  activity.updateItem(activityId, { detail: i18n.t("activity.ingest.extractingImages") })
  const activityPort: IngestActivityPort = {
    updateItem: (id, patch) => getActivityStorePort().getState().updateItem(id, patch),
    findErrorDetail: (id) => {
      const item = getActivityStorePort().getState().items.find((entry) => entry.id === id)
      return item?.status === "error" ? (item.detail ?? "") : undefined
    },
  }
  const savedImages = await extractAndSaveSourceImages(pp, sp)
  const mmCfg = getWikiStorePort().getState().multimodalConfig
  const captionLlm = resolveCaptionConfig(mmCfg, llmConfig)
  const enrichedSourceContent = await captionExtractedSourceImages({
    pp,
    fileName,
    sourceContent,
    savedImagesCount: savedImages.length,
    mmCfg,
    captionLlm,
    activityId,
    activityPort,
    signal,
  })

  const truncatedContent = enrichedSourceContent.length > 50000
    ? enrichedSourceContent.slice(0, 50000) + "\n\n[...truncated...]"
    : enrichedSourceContent

  const analysis = await runAutoIngestAnalysisStage({
    fileName, folderContext, purpose, index, truncatedContent, llmConfig, activityId, activityPort, signal,
  })
  const generation = await runAutoIngestGenerationStage({
    fileName, schema, purpose, index, overview, analysis, truncatedContent, llmConfig, activityId, activityPort, signal,
  })

  activity.updateItem(activityId, { detail: i18n.t("activity.ingest.writingFiles") })
  const { writtenPaths, warnings: writeWarnings, hardFailures } = await writeFileBlocks(
    pp, generation, llmConfig, fileName, signal,
  )
  if (writeWarnings.length > 0) {
    const summary = writeWarnings.length === 1
      ? writeWarnings[0]
      : `${writeWarnings.length} 条提取警告：${writeWarnings.slice(0, 2).join(" · ")}${writeWarnings.length > 2 ? ` … (+${writeWarnings.length - 2} 条更多见控制台)` : ""}`
    activity.updateItem(activityId, { detail: summary })
  }

  await ensureFallbackSourceSummary(pp, fileName, analysis, writtenPaths, signal)
  if (mmCfg.enabled && savedImages.length > 0 && !signal?.aborted) {
    await injectImagesIntoSourceSummary(pp, fileName, savedImages)
  }

  const reviewCount = await refreshWikiTreeAndCache(
    pp, sp, fileName, sourceContent, generation, writtenPaths, hardFailures,
  )
  await embedAutoIngestedPages(pp, writtenPaths)
  finalizeAutoIngestActivity(activityId, writtenPaths, reviewCount)
  return writtenPaths
}

function preparePendingFileBlocks(
  blocks: ParsedFileBlock[],
  projectPath: string,
  targetLang: string,
): { pending: PendingBlock[]; softDropByIndex: Map<number, string> } {
  const pending: PendingBlock[] = []
  const softDropByIndex = new Map<number, string>()

  blocks.forEach(({ path: relativePath, content: rawContent }, index) => {
    const content = sanitizeIngestedFileContent(rawContent)
    const isLog = isLogAppendPath(relativePath)
    const isEntityOrSource =
      relativePath.startsWith("wiki/entities/") ||
      relativePath.includes("/entities/") ||
      relativePath.startsWith("wiki/sources/") ||
      relativePath.includes("/sources/")

    if (
      targetLang &&
      targetLang !== "auto" &&
      !isLog &&
      !isEntityOrSource &&
      !contentMatchesTargetLanguage(content, targetLang)
    ) {
      const msg = `已丢弃 "${relativePath}" — 正文语言与目标语言 ${targetLang} 不匹配。`
      console.warn(`[ingest] ${msg}`)
      softDropByIndex.set(index, msg)
      return
    }

    const fullPath = `${projectPath}/${relativePath}`
    const kind: PendingBlock["kind"] = isLog
      ? "log"
      : relativePath === "wiki/index.md" ||
          relativePath.endsWith("/index.md") ||
          relativePath === "wiki/overview.md" ||
          relativePath.endsWith("/overview.md")
        ? "listing"
        : "content"
    pending.push({ index, relativePath, content, fullPath, kind })
  })

  return { pending, softDropByIndex }
}

function groupPendingBlocksByPath(pending: PendingBlock[]): Map<string, PendingBlock[]> {
  const groups = new Map<string, PendingBlock[]>()
  for (const p of pending) {
    const arr = groups.get(p.fullPath)
    if (arr) arr.push(p)
    else groups.set(p.fullPath, [p])
  }
  for (const arr of groups.values()) arr.sort((a, b) => a.index - b.index)
  return groups
}

async function writeSinglePendingBlock(
  block: PendingBlock,
  projectPath: string,
  llmConfig: LlmConfig,
  sourceFileName: string,
  signal?: AbortSignal,
): Promise<SlotResult> {
  const { index, relativePath, content, fullPath, kind } = block
  try {
    if (kind === "log") {
      const existing = await tryReadFile(fullPath)
      const appended = existing ? `${existing}\n\n${content.trim()}` : content.trim()
      await writeFileAtomic(fullPath, appended)
    } else if (kind === "listing") {
      await writeFileAtomic(fullPath, content)
    } else {
      const existing = await tryReadFile(fullPath)
      const toWrite = await mergePageContent(
        content,
        existing || null,
        buildPageMerger(llmConfig),
        {
          sourceFileName,
          pagePath: relativePath,
          signal,
          backup: (oldContent) => backupExistingPage(projectPath, relativePath, oldContent),
        },
      )
      await writeFileAtomic(fullPath, toWrite)
    }
    return { index, writtenPath: relativePath }
  } catch (err) {
    const msg = `写入 "${relativePath}" 失败：${toErrorMessage(err)}`
    console.error(`[ingest] ${msg}`)
    return { index, warning: msg, hardFailure: relativePath }
  }
}

// ISS-20260713-008: exported for perf regression spec (parallel保序/hardFailures semantics).
export async function writeFileBlocks(
  projectPath: string,
  text: string,
  llmConfig: LlmConfig,
  sourceFileName: string,
  signal?: AbortSignal,
): Promise<{ writtenPaths: string[]; warnings: string[]; hardFailures: string[] }> {
  const { blocks, warnings: parseWarnings } = parseFileBlocks(text)
  const warnings = [...parseWarnings]
  const writtenPaths: string[] = []
  const hardFailures: string[] = []
  const targetLang = getWikiStorePort().getState().outputLanguage

  const { pending, softDropByIndex } = preparePendingFileBlocks(blocks, projectPath, targetLang)
  const groups = groupPendingBlocksByPath(pending)

  const groupedResults = await Promise.all(
    [...groups.values()].map(async (group) => {
      const out: SlotResult[] = []
      for (const block of group) {
        out.push(await writeSinglePendingBlock(block, projectPath, llmConfig, sourceFileName, signal))
      }
      return out
    }),
  )
  const slotByIndex = new Map<number, SlotResult>()
  for (const out of groupedResults) for (const r of out) slotByIndex.set(r.index, r)

  for (let i = 0; i < blocks.length; i++) {
    const soft = softDropByIndex.get(i)
    if (soft !== undefined) {
      warnings.push(soft)
      continue
    }
    const r = slotByIndex.get(i)
    /* v8 ignore next -- 台账 ingest.ts L1000：groups 由全部 blocks 分组而来（同一文件一组），每组逐块 writeOne 后回填 index，故非软丢块在 slotByIndex 中必有条目 */
    if (!r) continue
    if (r.warning !== undefined) warnings.push(r.warning)
    if (r.writtenPath !== undefined) writtenPaths.push(r.writtenPath)
    if (r.hardFailure !== undefined) hardFailures.push(r.hardFailure)
  }

  return { writtenPaths, warnings, hardFailures }
}

/** Append (or replace) the embedded-images section on the source-summary page. Idempotent. */
async function injectImagesIntoSourceSummary(
  pp: string,
  fileName: string,
  savedImages: { relPath: string; page: number | null; sha256?: string }[],
): Promise<void> {
  /* v8 ignore next */
  if (savedImages.length === 0) return
  const sourceBaseName = sanitizeFileStem(fileName.replace(/\.[^.]+$/, ""))
  const sourceSummaryPath = `wiki/sources/${sourceBaseName}.md`
  const sourceSummaryFullPath = `${pp}/${sourceSummaryPath}`
  try {
    const existing = await tryReadFile(sourceSummaryFullPath)
    const captionsBySha = await loadCaptionCache(pp)
    const newSection = buildImageMarkdownSection(savedImages as never, captionsBySha)
    const marker = "<!-- llm-wiki:embedded-images -->"
    const wrapped = `\n\n${marker}\n${newSection.trim()}\n${marker}\n`
    if (existing) {
      const stripped = existing.replace(
        new RegExp(`\\n*${marker}[\\s\\S]*?${marker}\\n*`, "g"),
        "",
      )
      await writeFileAtomic(sourceSummaryFullPath, stripped.trimEnd() + wrapped)
    } else {
      const date = todayStamp()
      const stubFrontmatter = [
        "---",
        "type: source",
        `title: "Source: ${fileName}"`,
        `created: ${date}`,
        `updated: ${date}`,
        `sources: ["${fileName}"]`,
        "tags: []",
        "related: []",
        "---",
        "",
        `# Source: ${fileName}`,
        "",
      ].join("\n")
      await writeFileAtomic(sourceSummaryFullPath, stubFrontmatter + wrapped)
    }
  } catch (err) {
    console.warn(
      `[ingest:images] 向 ${sourceSummaryPath} 追加图片引用失败：`,
      err instanceof Error ? err.message : err,
    )
  }
}

async function reembedSourceSummary(pp: string, fileName: string): Promise<void> {
  const embCfg = getWikiStorePort().getState().embeddingConfig
  if (!embCfg.enabled || !embCfg.model) return
  const sourceBaseName = sanitizeFileStem(fileName.replace(/\.[^.]+$/, ""))
  const sourceSummaryFullPath = `${pp}/wiki/sources/${sourceBaseName}.md`
  try {
    const content = await readFile(sourceSummaryFullPath)
    const titleMatch = content.match(
      /^---\n[\s\S]*?^title:\s*["']?(.+?)["']?\s*$/m,
    )
    const title = titleMatch ? titleMatch[1].trim() : sourceBaseName
    // ISS-20260709-048: 同上 —— embedding 显式懒加载依赖声明（第二调用点）。
    type EmbeddingModuleLocal = typeof import("@/lib/embedding")
    const embeddingModuleLocal: EmbeddingModuleLocal = await import("@/lib/embedding")
    const { embedPage } = embeddingModuleLocal
    await embedPage(pp, sourceBaseName, title, content, embCfg)
  } catch (err) {
    console.warn(
      `[ingest:caption] 重新嵌入 ${sourceBaseName} 失败：`,
      toErrorMessage(err),
    )
  }
}

export async function startIngest(
  projectPath: string,
  sourcePath: string,
  llmConfig: LlmConfig,
  signal?: AbortSignal,
): Promise<void> {
  const pp = normalizePath(projectPath)
  const sp = normalizePath(sourcePath)
  const store = getStore()
  store.setMode("ingest")
  store.setIngestSource(sp)
  store.clearMessages()
  const activeId = store.activeConversationId
  if (activeId) store.clearStreaming(activeId)

  void extractAndSaveSourceImages(pp, sp).catch((err) => {
    console.warn(
      `[startIngest:images] 预提取失败，文件 "${getFileName(sp)}"：`,
      err instanceof Error ? err.message : err,
    )
  })

  const [sourceContent, schema, purpose, index] = await Promise.all([
    tryReadFile(sp),
    tryReadFile(`${pp}/wiki/schema.md`),
    tryReadFile(`${pp}/wiki/purpose.md`),
    tryReadFile(`${pp}/wiki/index.md`),
  ])

  const fileName = getFileName(sp)
  const { systemPrompt, userMessage } = buildStartIngestMessages(
    fileName, sourceContent, purpose, schema, index,
  )

  store.addMessage("user", userMessage)
  const convId = store.activeConversationId
  if (convId) store.startStreaming(convId)

  let accumulated = ""

  await streamChatManaged(
    llmConfig,
    [
      { role: "system", content: systemPrompt },
      { role: "user", content: userMessage },
    ],
    {
      onToken: (token) => {
        accumulated += token
        const cid = getStore().activeConversationId
        if (cid) getStore().appendStreamToken(token, cid)
      },
      onDone: () => {
        getStore().finalizeStream(accumulated)
      },
      onError: (err) => {
        // F-16 (CWE-532 / PAT-DC1-MSG-UI): ISS-20260709-050: 控制台只记 safe。
        const safe = redactIngestError(err)
        console.error("[ingest] startIngest stream error:", safe)
        getStore().finalizeStream(`Error during ingest: ${safe}`)
      },
    },
    signal,
    undefined,
    { source: "IngestStart" },
  )
}

export async function executeIngestWrites(
  projectPath: string,
  llmConfig: LlmConfig,
  userGuidance?: string,
  signal?: AbortSignal,
  deps?: ExecuteIngestWritesDeps,
): Promise<string[]> {
  const pp = normalizePath(projectPath)
  const store = getStore()

  const [schema, index] = await Promise.all([
    tryReadFile(`${pp}/wiki/schema.md`),
    tryReadFile(`${pp}/wiki/index.md`),
  ])

  const existingHistory = store.messages
    .filter((m) => m.role !== "system")
    .map((m) => ({ role: m.role as "user" | "assistant", content: m.content }))

  const { writePrompt, conversationHistory, systemPrompt } = buildExecuteWritesPrompts(
    schema, index, userGuidance, existingHistory,
  )

  store.addMessage("user", writePrompt)
  const writeConvId = store.activeConversationId
  if (writeConvId) store.startStreaming(writeConvId)

  let accumulated = ""
  let streamCompleted = false
  let streamFailed = false

  await streamChatManaged(
    llmConfig,
    [{ role: "system", content: systemPrompt }, ...conversationHistory],
    {
      onToken: (token) => {
        accumulated += token
        const cid = getStore().activeConversationId
        if (cid) getStore().appendStreamToken(token, cid)
      },
      onDone: () => {
        streamCompleted = true
        getStore().finalizeStream(accumulated)
      },
      onError: (err) => {
        streamFailed = true
        // F-16 (CWE-532 / PAT-DC1-MSG-UI): ISS-20260709-050: 控制台只记 safe。
        const safe = redactIngestError(err)
        console.error("[ingest] executeIngestWrites stream error:", safe)
        getStore().finalizeStream(`Error generating wiki files: ${safe}`)
      },
    },
    signal,
    undefined,
    { source: "IngestWrites" },
  )

  if (streamFailed || !streamCompleted || signal?.aborted) {
    return []
  }

  const writePlan = buildIngestWritePlan(pp, accumulated)
  for (const w of writePlan.warnings) store.addMessage("system", w)

  const writtenPaths = await applyIngestWritePlanOperations(writePlan.operations)
  getStore().addMessage("system", buildIngestWriteSummary(writtenPaths))

  const ingestSource = deps?.ingestSource !== undefined ? deps.ingestSource : getStore().ingestSource
  const multimodalEnabled = deps?.multimodalEnabled
    ?? getWikiStorePort().getState().multimodalConfig.enabled
  if (ingestSource && multimodalEnabled) {
    try {
      const savedImages = await extractAndSaveSourceImages(pp, ingestSource)
      if (savedImages.length > 0) {
        const fileName = getFileName(ingestSource)
        await injectImagesIntoSourceSummary(pp, fileName, savedImages)
      }
    } catch (err) {
      console.warn(
        `[executeIngestWrites:images] 写入后注入失败：`,
        err instanceof Error ? err.message : err,
      )
    }
  }

  return writtenPaths
}
