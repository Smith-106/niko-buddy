import { readFile, writeFileAtomic } from "@/commands/fs"
import {
  buildAnalysisPrompt,
  buildGenerationPrompt,
  languageRule,
} from "./ingest-prompts"
import { streamChatManaged } from "@/lib/llm-stream"
import type { LlmConfig, MultimodalConfig } from "@/stores/wiki-store"
import { captionMarkdownImages } from "@/lib/image-caption-pipeline"
import type { MergeFn } from "@/lib/page-merge"
import { toErrorMessage, todayStamp } from "@/lib/utils"
import i18n from "@/i18n"
import {
  sanitizeBackupRelativePath,
  type IngestWriteOperation,
} from "./ingest-blocks"

export interface IngestActivityPort {
  updateItem: (id: string, patch: { status?: "error"; detail?: string }) => void
  findErrorDetail: (id: string) => string | undefined
}

/** 脱敏 LLM 传输或 IPC 错误中的 URL 与鉴权头（CWE-532 / PAT-DC1-MSG-UI）。 */
export function redactIngestError(err: unknown): string {
  const raw = toErrorMessage(err)
  return raw
    .replace(/https?:\/\/[^\s"']+/g, "[url]")
    .replace(/(Bearer|Authorization|api[-_]?key)\s*[:=]?\s*[^\s"']+/gi, "[redacted]")
}

/**
 * Resolve the LLM config that the caption pipeline should use.
 * `null` = captioning is OFF.
 */
export function resolveCaptionConfig(
  mm: MultimodalConfig,
  mainLlm: LlmConfig,
): LlmConfig | null {
  if (!mm.enabled) return null
  if (mm.useMainLlm) return mainLlm
  return {
    provider: mm.provider,
    apiKey: mm.apiKey,
    model: mm.model,
    ollamaUrl: mm.ollamaUrl,
    customEndpoint: mm.customEndpoint,
    apiMode: mm.apiMode,
    maxContextSize: mainLlm.maxContextSize,
  }
}

export async function tryReadFile(path: string): Promise<string> {
  try {
    return await readFile(path)
  } catch {
    return ""
  }
}

/**
 * Best-effort snapshot of a page before a fallback merge overwrites it.
 */
export async function backupExistingPage(
  projectPath: string,
  relativePath: string,
  existingContent: string,
): Promise<void> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const sanitized = sanitizeBackupRelativePath(relativePath)
  const backupPath = `${projectPath}/.niko-buddy/page-history/${sanitized}-${stamp}`
  await writeFileAtomic(backupPath, existingContent)
}

/**
 * Build a MergeFn for a given LLM config to merge two versions of a wiki page.
 */
export function buildPageMerger(llmConfig: LlmConfig): MergeFn {
  return async (existingContent, incomingContent, sourceFileName, signal) => {
    const systemPrompt = [
      "You are merging two versions of the same wiki page into one coherent document.",
      "Both versions describe the same entity / concept; one is already on disk,",
      "the other was just generated from a different source document.",
      "",
      "Output ONE merged version that:",
      "- Preserves every factual claim from both versions (do not drop content)",
      "- Eliminates redundancy when both versions state the same fact",
      "- Reorganizes sections so the structure is logical for the merged topic,",
      "  not just a concatenation of the two inputs",
      "- Uses consistent markdown structure (headings, tables, lists, callouts)",
      "- Keeps `[[wikilink]]` references intact",
      "",
      "Output requirements:",
      "- The FIRST character of your response MUST be `-` (the opening of `---`)",
      "- Output the COMPLETE file: YAML frontmatter + body",
      "- No preamble (no \"Here is the merged version:\"), no analysis prose",
      "- The caller will overwrite `sources`/`tags`/`related`/`updated` with",
      "  deterministic values — your job is the body and any other fields",
    ].join("\n")

    const userMessage = [
      `## Existing version on disk`,
      "",
      existingContent,
      "",
      "---",
      "",
      `## Newly generated version (from ${sourceFileName})`,
      "",
      incomingContent,
      "",
      "---",
      "",
      "Now output the merged file. Start with `---` on the first line.",
    ].join("\n")

    let result = ""
    let streamError: Error | null = null
    await new Promise<void>((resolve) => {
      streamChatManaged(
        llmConfig,
        [
          { role: "system", content: systemPrompt },
          { role: "user", content: userMessage },
        ],
        {
          onToken: (token) => {
            result += token
          },
          onDone: () => resolve(),
          onError: (err) => {
            streamError = err
            resolve()
          },
        },
        signal,
        { temperature: 0.1 },
        { source: "IngestMerge" },
      ).catch((err) => {
        streamError = err instanceof Error ? err : new Error(String(err))
        resolve()
      })
    })
    if (streamError) throw streamError
    return result
  }
}

/** Step 0.6: strip image markers when multimodal is OFF, or caption extracted images when ON. */
export async function captionExtractedSourceImages(params: {
  pp: string
  fileName: string
  sourceContent: string
  savedImagesCount: number
  mmCfg: MultimodalConfig
  captionLlm: LlmConfig | null
  activityId: string
  activityPort: IngestActivityPort
  signal?: AbortSignal
}): Promise<string> {
  const { pp, fileName, sourceContent, savedImagesCount, mmCfg, captionLlm, activityId, activityPort, signal } = params
  if (!mmCfg.enabled && savedImagesCount > 0) {
    return sourceContent.replace(/!\[[^\]]*\]\([^)\s]+\)/g, " ")
  }
  if (!captionLlm || savedImagesCount === 0 || !/!\[\]\(/.test(sourceContent)) {
    return sourceContent
  }
  activityPort.updateItem(activityId, { detail: i18n.t("activity.ingest.captioningImages") })
  const sourceSlug = fileName.replace(/\.[^.]+$/, "")
  const ourMediaPrefix = `${pp}/wiki/media/${sourceSlug}/`
  try {
    const result = await captionMarkdownImages(pp, sourceContent, captionLlm, {
      signal,
      shouldCaption: (url) => url.startsWith(ourMediaPrefix),
      urlToAbsPath: (url) => url,
      concurrency: mmCfg.concurrency,
      onProgress: (done, total) =>
        activityPort.updateItem(activityId, {
          detail: i18n.t("activity.ingest.captioningProgress", { done, total }),
        }),
    })
    return result.enrichedMarkdown
  } catch (err) {
    console.warn(`[ingest:caption] 处理流程失败，文件 "${fileName}"：`, toErrorMessage(err))
    return sourceContent
  }
}

/** Step 1: stream LLM analysis stage and fail fast if the stream reported an error. */
export async function runAutoIngestAnalysisStage(params: {
  fileName: string
  folderContext?: string
  purpose: string
  index: string
  truncatedContent: string
  llmConfig: LlmConfig
  activityId: string
  activityPort: IngestActivityPort
  signal?: AbortSignal
}): Promise<string> {
  const { fileName, folderContext, purpose, index, truncatedContent, llmConfig, activityId, activityPort, signal } = params
  activityPort.updateItem(activityId, { detail: i18n.t("activity.ingest.analyzingSource") })

  let analysis = ""
  await streamChatManaged(
    llmConfig,
    [
      { role: "system", content: buildAnalysisPrompt(purpose, index, truncatedContent) },
      {
        role: "user",
        content: `Analyze this source document:\n\n**File:** ${fileName}${folderContext ? `\n**Folder context:** ${folderContext}` : ""}\n\n---\n\n${truncatedContent}`,
      },
    ],
    {
      onToken: (token) => { analysis += token },
      onDone: () => {},
      onError: (err) => {
        const safe = redactIngestError(err)
        console.error("[ingest] analysis stream error:", safe)
        activityPort.updateItem(activityId, { status: "error", detail: i18n.t("activity.ingest.analysisFailed", { message: safe }) })
      },
    },
    signal,
    { temperature: 0.1, reasoning: { mode: "off" }, max_tokens: 4096 },
    { source: "IngestAnalysis" },
  )

  const errDetail = activityPort.findErrorDetail(activityId)
  if (errDetail !== undefined) {
    throw new Error(errDetail || "Analysis stream failed")
  }
  return analysis
}

/** Step 2: stream LLM generation stage producing FILE and REVIEW blocks. */
export async function runAutoIngestGenerationStage(params: {
  fileName: string
  schema: string
  purpose: string
  index: string
  overview: string
  analysis: string
  truncatedContent: string
  llmConfig: LlmConfig
  activityId: string
  activityPort: IngestActivityPort
  signal?: AbortSignal
}): Promise<string> {
  const { fileName, schema, purpose, index, overview, analysis, truncatedContent, llmConfig, activityId, activityPort, signal } = params
  activityPort.updateItem(activityId, { detail: i18n.t("activity.ingest.generatingWikiPages") })

  let generation = ""
  await streamChatManaged(
    llmConfig,
    [
      { role: "system", content: buildGenerationPrompt(schema, purpose, index, fileName, overview, truncatedContent) },
      {
        role: "user",
        content: [
          `Source document to process: **${fileName}**`,
          "",
          "The Stage 1 analysis below is CONTEXT to inform your output. Do NOT echo",
          "its tables, bullet points, or prose. Your output must be FILE/REVIEW",
          "blocks as specified in the system prompt — nothing else.",
          "",
          "## Stage 1 Analysis (context only — do not repeat)",
          "",
          analysis,
          "",
          "## Original Source Content",
          "",
          truncatedContent,
          "",
          "---",
          "",
          `Now emit the FILE blocks for the wiki files derived from **${fileName}**.`,
          "Your response MUST begin with `---FILE:` as the very first characters.",
          "No preamble. No analysis prose. Start immediately.",
        ].join("\n"),
      },
    ],
    {
      onToken: (token) => { generation += token },
      onDone: () => {},
      onError: (err) => {
        const safe = redactIngestError(err)
        console.error("[ingest] generation stream error:", safe)
        activityPort.updateItem(activityId, { status: "error", detail: i18n.t("activity.ingest.generationFailed", { message: safe }) })
      },
    },
    signal,
    { temperature: 0.1, reasoning: { mode: "off" }, max_tokens: 8192 },
    { source: "IngestGeneration" },
  )

  const errDetail = activityPort.findErrorDetail(activityId)
  if (errDetail !== undefined) {
    throw new Error(errDetail || "Generation stream failed")
  }
  return generation
}

/** Build minimal source-summary stub content when stage 2 omitted `wiki/sources/*`. */
export function buildSourceSummaryFallbackContent(fileName: string, analysis: string): string {
  const date = todayStamp()
  return [
    "---",
    `type: source`,
    `title: "Source: ${fileName}"`,
    `created: ${date}`,
    `updated: ${date}`,
    `sources: ["${fileName}"]`,
    `tags: []`,
    `related: []`,
    "---",
    "",
    `# Source: ${fileName}`,
    "",
    analysis ? analysis.slice(0, 3000) : i18n.t("activity.ingest.analysisNotAvailable"),
    "",
  ].join("\n")
}

/** Build prompts for `startIngest` initial chat analysis turn. */
export function buildStartIngestMessages(
  fileName: string,
  sourceContent: string,
  purpose: string,
  schema: string,
  index: string,
): { systemPrompt: string; userMessage: string } {
  const systemPrompt = [
    "You are a knowledgeable assistant helping to build a wiki from source documents.",
    "",
    languageRule(sourceContent),
    "",
    purpose ? `## Wiki Purpose\n${purpose}` : "",
    schema ? `## Wiki Schema\n${schema}` : "",
    index ? `## Current Wiki Index\n${index}` : "",
  ]
    .filter(Boolean)
    .join("\n\n")

  const userMessage = [
    `I'm ingesting the following source file into my wiki: **${fileName}**`,
    "",
    "Please read it carefully and present the key takeaways, important concepts, and information that would be valuable to capture in the wiki. Highlight anything that relates to the wiki's purpose and schema.",
    "",
    "---",
    `**File: ${fileName}**`,
    "```",
    sourceContent || "(empty file)",
    "```",
  ].join("\n")

  return { systemPrompt, userMessage }
}

/** Build writePrompt, updated history slice, and systemPrompt for `executeIngestWrites`. */
export function buildExecuteWritesPrompts(
  schema: string,
  index: string,
  userGuidance: string | undefined,
  existingHistory: Array<{ role: "user" | "assistant"; content: string }>,
): {
  writePrompt: string
  conversationHistory: Array<{ role: "user" | "assistant"; content: string }>
  systemPrompt: string
} {
  const writePrompt = [
    "Based on our discussion, please generate the wiki files that should be created or updated.",
    "",
    userGuidance ? `Additional guidance: ${userGuidance}` : "",
    "",
    schema ? `## Wiki Schema\n${schema}` : "",
    index ? `## Current Wiki Index\n${index}` : "",
    "",
    "Output ONLY the file contents in this exact format for each file:",
    "```",
    "---FILE: wiki/path/to/file.md---",
    "(file content here)",
    "---END FILE---",
    "```",
    "",
    "For wiki/log.md, include a log entry to append. For all other files, output the complete file content.",
    "Use relative paths from the project root (e.g., wiki/sources/topic.md).",
    "Do not include any other text outside the FILE blocks.",
  ]
    .filter((line) => line !== undefined)
    .join("\n")

  const conversationHistory = [...existingHistory, { role: "user" as const, content: writePrompt }]
  const historyText = conversationHistory
    .map((m) => m.content)
    .join("\n")
    .slice(0, 2000)

  const systemPrompt = [
    "You are a wiki generation assistant. Your task is to produce structured wiki file contents.",
    "",
    languageRule(historyText),
    schema ? `## Wiki Schema\n${schema}` : "",
  ]
    .filter(Boolean)
    .join("\n\n")

  return { writePrompt, conversationHistory, systemPrompt }
}

/** Execute file write operations produced by `buildIngestWritePlan` and return full written paths. */
export async function applyIngestWritePlanOperations(
  operations: IngestWriteOperation[],
): Promise<string[]> {
  const writtenPaths: string[] = []
  for (const op of operations) {
    try {
      if (op.isLogAppend) {
        const existing = await tryReadFile(op.fullPath)
        const appended = existing
          ? `${existing}\n\n${op.content.trim()}`
          : op.content.trim()
        await writeFileAtomic(op.fullPath, appended)
      } else {
        await writeFileAtomic(op.fullPath, op.content)
      }
      writtenPaths.push(op.fullPath)
    } catch (err) {
      // F-16 (CWE-532): message-only to avoid leaking OS/IPC error payload.
      console.error(`[ingest] 写入 ${op.fullPath} 失败：${toErrorMessage(err)}`)
    }
  }
  return writtenPaths
}
