import React, { useRef, useCallback, useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import i18n from "@/i18n"
import { X, Save, Copy, RefreshCw, FileText, Plus, Trash2, Layers } from "lucide-react"
import { useWikiStore } from "@/stores/wiki-store"
import { flushStreamingContent, useOutlineChatStore, type OutlineChatMessage } from "@/stores/outline-chat-store"
import { normalizePath } from "@/lib/path-utils"
import { refreshProjectState } from "@/lib/project-refresh"
import { readFile, writeFileAtomic, listDirectory, createDirectory, fileExists } from "@/commands/fs"
import { type ChatMessage } from "@/lib/llm-client"
import { streamChatManaged } from "@/lib/llm-stream"
import { isDraftChapterFile } from "@/lib/novel/chapter"
import { finalizeStructuredMarkdownMessage, repairMarkdownFormatWithAi } from "@/lib/novel/de-ai"
import { OUTLINE_SECTION_GENERATION_CONFIGS, runDeepOutlineGeneration } from "@/lib/novel/director"
import { resolveNovelModel } from "@/lib/novel/tools"
import { toast } from "@/lib/toast"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import ReactMarkdown from "react-markdown"
import { FileEditPreview } from "@/components/chat/file-edit-preview"
import { ChatDockControls } from "@/components/chat/chat-dock-controls"
import { TooltipProvider } from "@/components/ui/tooltip"
import { UnpackOutlineDialog } from "@/components/novel/unpack-outline-dialog"
import { prepareOutlineSaveDraft } from "@/lib/outline-save"
import { resolveUserVisibleReasoning } from "@/lib/user-visible-reasoning"
import { createDeepThinkingStreamRenderer } from "@/lib/deep-thinking-stream"
import { parseAgentResponse } from "@/lib/novel/agent"
import { ChatInput } from "@/components/chat/chat-input"
import {
  buildWebResearchContext,
  collectWebResearch,
  shouldUseWebResearch,
} from "@/lib/web-research"
import { logger, toErrorMessage } from "@/lib/utils"

async function loadOutlineContext(projectPath: string): Promise<{ context: string; sources: string[] }> {
  const pp = normalizePath(projectPath)
  const sections: string[] = []
  const sources: string[] = []

  try {
    const outlinesDir = `${pp}/wiki/outlines`
    const tree = await listDirectory(outlinesDir)
    // PAT-IM: 独立项并行 —— 并发 readFile（Promise.all 保序回填），再按切片原序串行组装，顺序不变。
    const outlineSlice = tree.slice(0, 10).filter((file) => file.name.endsWith(".md"))
    const outlineContents = await Promise.all(
      outlineSlice.map((file) => readFile(`${outlinesDir}/${file.name}`).then(
        (content) => ({ ok: true as const, content }),
        (err) => {
          logger.warn("OutlineChatPanel", "read outline file failed", { file: file.name, error: toErrorMessage(err) })
          return { ok: false as const, content: "" }
        },
      )),
    )
    for (let outlineIndex = 0; outlineIndex < outlineSlice.length; outlineIndex += 1) {
      const file = outlineSlice[outlineIndex]
      const read = outlineContents[outlineIndex]
      if (!read.ok) continue
      try {
        const content = read.content
        const trimmed = content.length > 3000 ? `${content.slice(0, 3000)}\n${i18n.t("components.sources.outlineChatPanel.truncatedSuffix")}` : content
        sections.push(`【${file.name.replace(/\.md$/, "")}】\n${trimmed}`)
        sources.push(i18n.t("components.sources.outlineChatPanel.sourceOutline", { name: file.name.replace(/\.md$/, "") }))
      } catch (err) {
        logger.warn("OutlineChatPanel", "format outline section failed", { file: file.name, error: toErrorMessage(err) })
      }
    }
  } catch (err) {
    logger.warn("OutlineChatPanel", "list outlines directory failed", { error: toErrorMessage(err) })
  }

  try {
    const chaptersDir = `${pp}/wiki/chapters`
    const tree = await listDirectory(chaptersDir)
    const chapterFiles = tree.filter(f => f.name.endsWith(".md") && !isDraftChapterFile(f.name)).slice(-5)
    // PAT-IM: 独立项并行 —— 并发 readFile（Promise.all 保序回填），再按原序串行组装。
    const chapterContents = await Promise.all(
      chapterFiles.map((file) => readFile(`${chaptersDir}/${file.name}`).then(
        (content) => ({ ok: true as const, content }),
        (err) => {
          logger.warn("OutlineChatPanel", "read chapter file failed", { file: file.name, error: toErrorMessage(err) })
          return { ok: false as const, content: "" }
        },
      )),
    )
    for (let chapterIndex = 0; chapterIndex < chapterFiles.length; chapterIndex += 1) {
      const file = chapterFiles[chapterIndex]
      const read = chapterContents[chapterIndex]
      if (!read.ok) continue
      try {
        const content = read.content
        const preview = content.length > 1500 ? `${content.slice(0, 1500)}\n${i18n.t("components.sources.outlineChatPanel.truncatedSuffix")}` : content
        const chapterName = file.name.replace(/\.md$/, "")
        sections.push(`${i18n.t("components.sources.outlineChatPanel.chapterSectionHeader", { name: chapterName })}\n${preview}`)
        sources.push(i18n.t("components.sources.outlineChatPanel.sourceChapter", { name: chapterName }))
      } catch (err) {
        logger.warn("OutlineChatPanel", "format chapter section failed", { file: file.name, error: toErrorMessage(err) })
      }
    }
  } catch (err) {
    logger.warn("OutlineChatPanel", "list chapters directory failed", { error: toErrorMessage(err) })
  }

  return { context: sections.join("\n\n---\n\n"), sources }
}

async function getUniqueOutlinePath(outlinesDir: string, title: string): Promise<string> {
  const fileName = `${title}.md`
  const firstPath = `${outlinesDir}/${fileName}`
  if (!(await fileExists(firstPath))) return firstPath
  for (let i = 2; i <= 99; i++) {
    const candidate = `${outlinesDir}/${title}-${i}.md`
    if (!(await fileExists(candidate))) return candidate
  }
  return `${outlinesDir}/${title}-${Date.now()}.md`
}

function separateThinking(text: string): { thinking: string | null; answer: string } {
  const thinkParts: string[] = []
  let answer = text.replace(/<(think|thinking)>([\s\S]*?)<\/\1>/gi, (_match, _tag, inner) => {
    thinkParts.push(String(inner).trim())
    return ""
  })

  const openMatch = answer.match(/<(think|thinking)>([\s\S]*)$/i)
  if (openMatch && openMatch.index !== undefined) {
    thinkParts.push(openMatch[2].trim())
    answer = answer.slice(0, openMatch.index)
  }

  return {
    thinking: thinkParts.length > 0 ? thinkParts.filter(Boolean).join("\n\n") : null,
    answer: answer.trim(),
  }
}

const OutlineThinkingBlock = React.memo(function OutlineThinkingBlock({ content, open }: { content: string; open: boolean }) {
  const { t } = useTranslation()
  return (
    <div className="mb-2 rounded-md border border-dashed border-warning/40 bg-warning/10 px-3 py-2 text-xs dark:bg-warning/15 min-h-[3rem]">
      <div className="mb-1.5 flex items-center gap-1.5 text-warning-foreground">
        <span className={open ? "animate-pulse" : undefined}>💭</span>
        <span className="font-medium">
          {open ? t("components.sources.outlineChatPanel.thinking") : t("components.sources.outlineChatPanel.thinkingProcess")}
        </span>
      </div>
      <div className="max-h-72 overflow-y-auto border-t border-warning/25 pt-2 pr-1 whitespace-pre-wrap break-words font-mono leading-5 text-foreground/85">
        {content}
      </div>
    </div>
  )
})

interface OutlineAssistantMessageProps {
  msg: OutlineChatMessage
  index: number
  isStreaming: boolean
  displayContent: string
  isCopied: boolean
  projectPath: string | null
  onSaveAsOutline: (content: string) => Promise<void>
  onUnpackOutline: (content: string) => void
  onCopy: (content: string, id: string) => void
  onRegenerate: (index: number) => Promise<void>
}

const OutlineAssistantMessage = React.memo(function OutlineAssistantMessage({
  msg,
  index,
  isStreaming,
  displayContent,
  isCopied,
  projectPath,
  onSaveAsOutline,
  onUnpackOutline,
  onCopy,
  onRegenerate,
}: OutlineAssistantMessageProps) {
  const { t } = useTranslation()
  const [editApplied, setEditApplied] = useState(false)
  const [editResults, setEditResults] = useState<import("@/lib/novel/agent").FileEditResult[]>([])
  const [editDismissed, setEditDismissed] = useState(false)

  const { thinking, answer } = useMemo(() => separateThinking(displayContent), [displayContent])
  const actionContent = answer || displayContent

  // Parse for file edits
  const parsed = useMemo(() => {
    if (!answer) return { textContent: "", edits: [], hasEdits: false }
    return parseAgentResponse(answer)
  }, [answer])

  const handleApplyEdits = useCallback(async (edits: import("@/lib/novel/agent").FileEditAction[]) => {
    const activeProjectPath = projectPath!
    const { applyFileEdits } = await import("@/lib/novel/agent")
    const results = await applyFileEdits(activeProjectPath, edits)
    setEditResults(results)
    setEditApplied(true)
    await refreshProjectState(activeProjectPath)
    return results
  }, [projectPath])

  const handleUndoEdit = useCallback(async (result: import("@/lib/novel/agent").FileEditResult) => {
    const activeProjectPath = projectPath!
    const { undoFileEdit } = await import("@/lib/novel/agent")
    const ok = await undoFileEdit(result, activeProjectPath)
    if (ok) await refreshProjectState(activeProjectPath)
    return ok
  }, [projectPath])

  return (
    <>
      {thinking ? <OutlineThinkingBlock content={thinking} open={isStreaming} /> : null}
      <div className="editorial-prose editorial-prose-sm max-w-none">
        <ReactMarkdown>{parsed.textContent || answer}</ReactMarkdown>
      </div>
      {/* File edit preview */}
      {parsed.hasEdits && !editDismissed && projectPath && !isStreaming ? (
        <FileEditPreview
          edits={parsed.edits}
          onApply={handleApplyEdits}
          onUndo={handleUndoEdit}
          onDismiss={() => setEditDismissed(true)}
          applied={editApplied}
          results={editResults}
        />
      ) : null}
      {/* Sources */}
      {msg.sources && msg.sources.length > 0 && !isStreaming ? (
        <details className="mt-2 border-t pt-2">
          <summary className="flex cursor-pointer items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
            <FileText className="h-3 w-3 shrink-0" />
            {t("components.sources.outlineChatPanel.referencedSources", { count: msg.sources.length })}
          </summary>
          <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
            {msg.sources.map((src, si) => <li key={si}>• {src}</li>)}
          </ul>
        </details>
      ) : null}
      {/* Action buttons */}
      {actionContent && !isStreaming ? (
        <div className="mt-2 flex flex-wrap gap-2 border-t pt-2">
          <button onClick={() => void onSaveAsOutline(actionContent)} className="inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs hover:bg-accent">
            <Save className="h-3 w-3 shrink-0" /> {t("components.sources.outlineChatPanel.saveAsOutline")}
          </button>
          <button onClick={() => onUnpackOutline(actionContent)} className="inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs text-primary hover:bg-accent" title={t("components.sources.outlineChatPanel.unpackOutlineTooltip")}>
            <Layers className="h-3 w-3 shrink-0" /> {t("components.sources.outlineChatPanel.unpackOutline")}
          </button>
          <button onClick={() => onCopy(actionContent, msg.id)} className="inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs hover:bg-accent">
            <Copy className="h-3 w-3 shrink-0" /> {isCopied ? t("components.sources.outlineChatPanel.copied") : t("components.sources.outlineChatPanel.copy")}
          </button>
          <button onClick={() => void onRegenerate(index)} disabled={isStreaming} className="inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs hover:bg-accent disabled:opacity-50">
            <RefreshCw className="h-3 w-3 shrink-0" /> {t("components.sources.outlineChatPanel.regenerate")}
          </button>
        </div>
      ) : null}
    </>
  )
})

const OutlineStreamingAssistantTail = React.memo(function OutlineStreamingAssistantTail(
  props: Omit<OutlineAssistantMessageProps, "displayContent" | "isStreaming">,
) {
  const streamingContent = useOutlineChatStore((s) => s.streamingContent)
  return (
    <OutlineAssistantMessage
      {...props}
      displayContent={streamingContent}
      isStreaming={true}
    />
  )
})

const OutlineFloatingStreamBubble = React.memo(function OutlineFloatingStreamBubble() {
  const streamingContent = useOutlineChatStore((s) => s.streamingContent)
  if (!streamingContent) return null
  return (
    <div className="flex justify-start">
      <div className="max-w-[85%] rounded-lg bg-muted px-3 py-2 text-sm text-foreground">
        <div className="editorial-prose editorial-prose-sm max-w-none">
          <ReactMarkdown>{streamingContent}</ReactMarkdown>
        </div>
      </div>
    </div>
  )
})

function getNoUsableLlmNotice(): string {
  return i18n.t("components.sources.outlineChatPanel.noUsableLlmNotice")
}

async function assembleOutlineContextWithWeb(
  projectPath: string,
  prompt: string,
): Promise<{ outlineContext: string; outlineSources: string[] }> {
  const { context, sources } = await loadOutlineContext(projectPath)
  let outlineContext = context
  let outlineSources = [...sources]
  if (shouldUseWebResearch(prompt)) {
    const webResearch = await collectWebResearch({
      text: prompt,
      searchApiConfig: useWikiStore.getState().searchApiConfig,
      maxSearchResults: 5,
      maxImportedDocuments: 4,
    })
    const webResearchContext = buildWebResearchContext(webResearch)
    if (webResearchContext.markdown.trim()) {
      outlineContext = [outlineContext, webResearchContext.markdown].filter(Boolean).join("\n\n---\n\n")
    }
    outlineSources = [...outlineSources, ...webResearchContext.sources]
  }
  return { outlineContext, outlineSources }
}

async function resolveOutlineEditIntentPayload(prompt: string, projectPath: string) {
  const { detectEditIntent, buildAgentSystemSuffix } = await import("@/lib/novel/agent")
  const hasEditIntent = detectEditIntent(prompt)
  const agentSuffix = hasEditIntent ? buildAgentSystemSuffix("outlines") : ""
  let fileListStr = ""
  if (hasEditIntent) {
    const { readScopeFileContents } = await import("@/lib/novel/agent")
    const filesWithContent = await readScopeFileContents(projectPath, "outlines")
    fileListStr = filesWithContent.length > 0
      ? `\n\n${i18n.t("components.sources.outlineChatPanel.currentOutlinesHeading")}\n${filesWithContent.map(f => `### ${f.name}\n\`\`\`\n${f.content}\n\`\`\``).join("\n\n")}`
      : `\n\n${i18n.t("components.sources.outlineChatPanel.noOutlineFilesSection")}`
  }
  return { hasEditIntent, agentSuffix, fileListStr }
}

async function streamOutlineEditChat(
  effectiveLlmConfig: ReturnType<typeof resolveNovelModel>,
  systemPrompt: string,
  historyMessages: ChatMessage[],
  signal: AbortSignal,
  appendToResult: (token: string) => void,
) {
  const chatMessages: ChatMessage[] = [{ role: "system", content: systemPrompt }, ...historyMessages]
  let thinkingOpen = false
  const appendReasoning = (token: string) => {
    if (!token) return
    if (!thinkingOpen) {
      thinkingOpen = true
      appendToResult("<think>")
    }
    appendToResult(token)
  }
  const closeReasoning = () => {
    if (!thinkingOpen) return
    thinkingOpen = false
    appendToResult("</think>")
  }
  await streamChatManaged(
    effectiveLlmConfig,
    chatMessages,
    {
      onToken: (token) => { closeReasoning(); appendToResult(token) },
      onReasoningToken: appendReasoning,
      onDone: closeReasoning,
      onError: closeReasoning,
    },
    signal,
    { reasoning: resolveUserVisibleReasoning(effectiveLlmConfig.reasoning) },
    { source: "OutlineChatPanel" },
  )
}

function isAbortLikeError(err: unknown): boolean {
  if (err instanceof Error && err.name === "AbortError") return true
  const msg = toErrorMessage(err)
  return !msg || msg.toLowerCase().includes("aborted")
}

function handleOutlineStreamError(
  convId: string,
  err: unknown,
  replaceLastAssistant: (id: string, content: string, sources?: string[]) => void,
  setStreamingContent: (content: string) => void,
  removeLastMessage?: (id: string) => void,
) {
  flushStreamingContent()
  const partial = useOutlineChatStore.getState().streamingContent
  if (partial) {
    replaceLastAssistant(convId, partial)
  } else {
    const errorMsg = toErrorMessage(err)
    if (errorMsg && !isAbortLikeError(err)) {
      replaceLastAssistant(convId, i18n.t("components.sources.outlineChatPanel.generateFailed", { error: errorMsg }))
    } else if (removeLastMessage) {
      removeLastMessage(convId)
    }
  }
  setStreamingContent("")
}

async function saveOutlineContentToDisk(projectPath: string, content: string): Promise<string> {
  const pp = normalizePath(projectPath)
  const outlinesDir = `${pp}/wiki/outlines`
  await createDirectory(outlinesDir)
  const existingFiles = await listDirectory(outlinesDir).catch((err) => {
    logger.warn("OutlineChatPanel", "list outlines directory before save failed", { error: toErrorMessage(err) })
    return []
  })
  const existingTitles = existingFiles
    .filter((file) => file.name.endsWith(".md"))
    .map((file) => file.name.replace(/\.md$/i, "").trim())
    .filter(Boolean)
  const draft = prepareOutlineSaveDraft(content, existingTitles)
  const outlinePath = await getUniqueOutlinePath(outlinesDir, draft.title)
  const fileName = outlinePath.split("/").pop()!.replace(/\.md$/, "") || draft.title
  const body = draft.content.replace(/^#\s+.+(?:\r?\n){1,2}/, "").trim()
  const mdContent = `---\ntype: outline\ntitle: "${fileName}"\n---\n\n# ${fileName}\n\n${body}\n`
  await writeFileAtomic(outlinePath, mdContent)
  await refreshProjectState(pp)
  return fileName
}

function useOutlineAutoScroll(activeMessages: OutlineChatMessage[]) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const userScrolledUpRef = useRef(false)
  const lastScrollTopRef = useRef(0)

  useEffect(() => {
    const container = scrollRef.current
    if (!container || userScrolledUpRef.current) return
    container.scrollTop = container.scrollHeight
    lastScrollTopRef.current = container.scrollTop
  }, [activeMessages])

  useEffect(() => {
    const container = scrollRef.current
    if (!container) return
    lastScrollTopRef.current = container.scrollTop
    let rafId: number | null = null
    const flushScrollState = () => {
      rafId = null
      const currentScrollTop = container.scrollTop
      const atBottom = container.scrollHeight - currentScrollTop - container.clientHeight < 50
      if (currentScrollTop < lastScrollTopRef.current - 1) {
        userScrolledUpRef.current = true
      } else if (atBottom) {
        userScrolledUpRef.current = false
      }
      lastScrollTopRef.current = currentScrollTop
    }
    const handleScroll = () => {
      if (rafId !== null) return
      rafId = requestAnimationFrame(flushScrollState)
    }
    container.addEventListener("scroll", handleScroll, { passive: true })
    return () => {
      container.removeEventListener("scroll", handleScroll)
      if (rafId !== null) {
        cancelAnimationFrame(rafId)
        rafId = null
      }
    }
  }, [])

  return { scrollRef, userScrolledUpRef, lastScrollTopRef }
}

function OutlineStreamAutoScroller({
  scrollRef,
  userScrolledUpRef,
  lastScrollTopRef,
}: {
  scrollRef: React.RefObject<HTMLDivElement | null>
  userScrolledUpRef: React.MutableRefObject<boolean>
  lastScrollTopRef: React.MutableRefObject<number>
}) {
  const streamingContent = useOutlineChatStore((s) => s.streamingContent)
  useEffect(() => {
    const container = scrollRef.current
    if (!container || userScrolledUpRef.current) return
    container.scrollTop = container.scrollHeight
    lastScrollTopRef.current = container.scrollTop
  }, [streamingContent, scrollRef, userScrolledUpRef, lastScrollTopRef])
  return null
}

interface ActiveOutlineStream {
  convId: string
  controller: AbortController
  assistantAdded: boolean
  finalized: boolean
  abortedBy: "user" | "unmount" | null
}

interface OutlineStreamDeps {
  projectPath: string
  llmConfig: ReturnType<typeof useWikiStore.getState>["llmConfig"]
  novelConfig: ReturnType<typeof useWikiStore.getState>["novelConfig"]
  activeStreamRef: React.MutableRefObject<ActiveOutlineStream | null>
  userScrolledUpRef: React.MutableRefObject<boolean>
  addMessage: (id: string, msg: OutlineChatMessage) => void
  replaceLastAssistant: (id: string, content: string, sources?: string[]) => void
  removeLastMessage: (id: string) => void
  setStreamingContent: (content: string) => void
  setIsStreaming: (v: boolean) => void
}

function settleStoppedStream(
  stream: ActiveOutlineStream,
  deps: Pick<
    OutlineStreamDeps,
    "activeStreamRef" | "replaceLastAssistant" | "removeLastMessage" | "setStreamingContent" | "setIsStreaming"
  >,
): void {
  if (stream.finalized) return
  stream.finalized = true
  if (deps.activeStreamRef.current === stream) {
    deps.activeStreamRef.current = null
  }
  flushStreamingContent()
  const partial = useOutlineChatStore.getState().streamingContent
  if (partial) {
    deps.replaceLastAssistant(stream.convId, partial)
  } else if (stream.assistantAdded) {
    deps.removeLastMessage(stream.convId)
  }
  deps.setStreamingContent("")
  deps.setIsStreaming(false)
}

async function runOutlineSendFlow(convId: string, prompt: string, deps: OutlineStreamDeps) {
  const effectiveLlmConfig = resolveNovelModel(deps.llmConfig, deps.novelConfig, "writing")
  deps.addMessage(convId, { id: crypto.randomUUID(), role: "user", content: prompt })
  const stream: ActiveOutlineStream = {
    convId,
    controller: new AbortController(),
    assistantAdded: false,
    finalized: false,
    abortedBy: null,
  }
  deps.activeStreamRef.current = stream
  deps.setIsStreaming(true)
  deps.setStreamingContent("")
  deps.userScrolledUpRef.current = false
  try {
    const { outlineContext, outlineSources } = await assembleOutlineContextWithWeb(deps.projectPath, prompt)
    if (stream.finalized || stream.controller.signal.aborted) return
    const allMsgs = [...(useOutlineChatStore.getState().conversations.find(c => c.id === convId)?.messages ?? [])]
    const { hasEditIntent, agentSuffix, fileListStr } = await resolveOutlineEditIntentPayload(prompt, deps.projectPath)
    if (stream.finalized || stream.controller.signal.aborted) return
    const historyMessages: ChatMessage[] = allMsgs.map(m => ({ role: m.role as "user" | "assistant", content: m.content }))
    let result = ""
    const appendToResult = (token: string) => {
      if (stream.finalized || stream.controller.signal.aborted) return
      result += token
      deps.setStreamingContent(result)
    }
    const deepStream = createDeepThinkingStreamRenderer()
    const updateDeepResult = (content: string) => {
      if (stream.finalized || stream.controller.signal.aborted) return
      result = content
      deps.setStreamingContent(result)
    }
    deps.addMessage(convId, { id: crypto.randomUUID(), role: "assistant", content: "", sources: outlineSources })
    stream.assistantAdded = true

    if (hasEditIntent) {
      const systemPrompt = `${i18n.t("components.sources.outlineChatPanel.editSystemPrompt")}\n\n${outlineContext}${agentSuffix}${fileListStr}`
      await streamOutlineEditChat(effectiveLlmConfig, systemPrompt, historyMessages, stream.controller.signal, appendToResult)
    } else {
      await runDeepOutlineGeneration(
        {
          llmConfig: effectiveLlmConfig, userRequest: prompt, context: outlineContext,
          historyMessages, novelConfig: deps.novelConfig, projectPath: deps.projectPath,
        },
        {
          onThinking: (c) => updateDeepResult(deepStream.updateThinking(c)),
          onFinalContent: (c) => updateDeepResult(deepStream.appendFinal(c)),
        },
        undefined,
        stream.controller.signal,
      )
    }
    if (stream.finalized || stream.controller.signal.aborted) return
    // Markdown 质量流水线：对完成的大纲内容做结构化修复（AI 修复失败时保留原内容）
    result = await finalizeStructuredMarkdownMessage(result, {
      enabled: true,
      repairWithAi: ({ content, maxTokens }) =>
        repairMarkdownFormatWithAi({ content, llmConfig: effectiveLlmConfig, signal: stream.controller.signal, maxTokens }),
      onFailure: () => { toast.info(i18n.t("components.sources.outlineChatPanel.markdownRepairFallback")) },
    })
    if (stream.finalized || stream.controller.signal.aborted) return
    stream.finalized = true
    deps.replaceLastAssistant(convId, result, outlineSources)
    deps.setStreamingContent("")
  } catch (err) {
    if (stream.finalized) return
    stream.finalized = true
    handleOutlineStreamError(
      convId,
      err,
      deps.replaceLastAssistant,
      deps.setStreamingContent,
      stream.assistantAdded ? deps.removeLastMessage : undefined,
    )
  } finally {
    if (deps.activeStreamRef.current === stream) {
      deps.activeStreamRef.current = null
      deps.setIsStreaming(false)
    }
  }
}

async function runOutlineRegenerateFlow(convId: string, msgIndex: number, deps: OutlineStreamDeps) {
  const effectiveLlmConfig = resolveNovelModel(deps.llmConfig, deps.novelConfig, "writing")
  const conv = useOutlineChatStore.getState().conversations.find(c => c.id === convId)
  if (!conv) return
  const targetMessages = conv.messages.slice(0, msgIndex)
  useOutlineChatStore.setState((s) => ({
    conversations: s.conversations.map(c => (c.id === convId ? { ...c, messages: targetMessages } : c)),
  }))
  const stream: ActiveOutlineStream = {
    convId,
    controller: new AbortController(),
    assistantAdded: false,
    finalized: false,
    abortedBy: null,
  }
  deps.activeStreamRef.current = stream
  deps.setIsStreaming(true)
  deps.setStreamingContent("")
  deps.userScrolledUpRef.current = false
  try {
    const { context, sources } = await loadOutlineContext(deps.projectPath)
    if (stream.finalized || stream.controller.signal.aborted) return
    const chatMessages: ChatMessage[] = targetMessages.map(m => ({ role: m.role as "user" | "assistant", content: m.content }))
    const lastUserRequest = [...targetMessages].reverse().find((m) => m.role === "user")?.content ?? i18n.t("components.sources.outlineChatPanel.regenerateFallbackPrompt")
    let result = ""
    const deepStream = createDeepThinkingStreamRenderer()
    const updateDeepResult = (content: string) => {
      if (stream.finalized || stream.controller.signal.aborted) return
      result = content
      deps.setStreamingContent(result)
    }
    deps.addMessage(convId, { id: crypto.randomUUID(), role: "assistant", content: "", sources })
    stream.assistantAdded = true
    await runDeepOutlineGeneration(
      {
        llmConfig: effectiveLlmConfig, userRequest: lastUserRequest, context,
        historyMessages: chatMessages, novelConfig: deps.novelConfig, projectPath: deps.projectPath,
      },
      {
        onThinking: (c) => updateDeepResult(deepStream.updateThinking(c)),
        onFinalContent: (c) => updateDeepResult(deepStream.appendFinal(c)),
      },
      undefined,
      stream.controller.signal,
    )
    if (stream.finalized || stream.controller.signal.aborted) return
    // #140.8d: 重新生成同样执行 Markdown 结构化修复收尾，与首次生成对齐
    result = await finalizeStructuredMarkdownMessage(result, {
      enabled: true,
      repairWithAi: ({ content, maxTokens }) =>
        repairMarkdownFormatWithAi({ content, llmConfig: effectiveLlmConfig, signal: stream.controller.signal, maxTokens }),
      onFailure: () => { toast.info(i18n.t("components.sources.outlineChatPanel.markdownRepairFallback")) },
    })
    if (stream.finalized || stream.controller.signal.aborted) return
    stream.finalized = true
    deps.replaceLastAssistant(convId, result, sources)
    deps.setStreamingContent("")
  } catch (err) {
    if (stream.finalized) return
    stream.finalized = true
    handleOutlineStreamError(
      convId,
      err,
      deps.replaceLastAssistant,
      deps.setStreamingContent,
      stream.assistantAdded ? deps.removeLastMessage : undefined,
    )
  } finally {
    if (deps.activeStreamRef.current === stream) {
      deps.activeStreamRef.current = null
      deps.setIsStreaming(false)
    }
  }
}

const OutlineChatHeader = React.memo(function OutlineChatHeader(props: {
  conversations: ReturnType<typeof useOutlineChatStore.getState>["conversations"]
  activeConversationId: string | null
  saveStatus: string
  newChatTitle: string
  onCreateConversation: () => void
  onSelectConversation: (id: string) => void
  onDeleteConversation: (id: string) => void
  onClose: () => void
}) {
  const { t } = useTranslation()
  const { conversations, activeConversationId, saveStatus, newChatTitle } = props
  return (
    <div className="flex items-center gap-1 border-b px-2 py-1.5 overflow-x-auto min-w-0">
      <button
        type="button"
        onClick={props.onCreateConversation}
        className="shrink-0 rounded px-2 py-1 text-xs text-muted-foreground hover:bg-accent"
        title={newChatTitle}
        aria-label={newChatTitle}
      >
        <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      </button>
      {conversations.map((conv) => (
        <div
          key={conv.id}
          className={`group shrink-0 flex items-center gap-0.5 rounded text-xs ${
            conv.id === activeConversationId ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/50"
          }`}
        >
          <button
            type="button"
            onClick={() => props.onSelectConversation(conv.id)}
            className="flex items-center px-2 py-1 text-left"
          >
            <span className="max-w-[100px] truncate">{conv.title}</span>
          </button>
          <button
            type="button"
            aria-label={t("components.sources.outlineChatPanel.deleteConversation")}
            title={t("components.sources.outlineChatPanel.deleteConversation")}
            className="mr-1 rounded p-0.5 opacity-0 group-hover:opacity-100 hover:text-destructive focus:opacity-100"
            onClick={() => props.onDeleteConversation(conv.id)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault()
                props.onDeleteConversation(conv.id)
              }
            }}
          >
            <Trash2 className="h-3 w-3 shrink-0" aria-hidden="true" />
          </button>
        </div>
      ))}
      <div className="ml-auto flex items-center gap-1 shrink-0">
        {saveStatus && <span className="text-xs text-muted-foreground">{saveStatus}</span>}
        <button type="button" onClick={props.onClose} aria-label={t("common.close")} className="rounded p-1 text-muted-foreground hover:bg-accent">
          <X className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        </button>
      </div>
    </div>
  )
})

const OutlineChatMessageList = React.memo(function OutlineChatMessageList(props: {
  scrollRef: React.RefObject<HTMLDivElement | null>
  activeMessages: OutlineChatMessage[]
  isStreaming: boolean
  copied: string | null
  projectPath: string | null
  onSaveAsOutline: (content: string) => Promise<void>
  onUnpackOutline: (content: string) => void
  onCopy: (content: string, id: string) => void
  onRegenerate: (index: number) => Promise<void>
}) {
  const { t } = useTranslation()
  const {
    scrollRef, activeMessages, isStreaming, copied, projectPath,
    onSaveAsOutline, onUnpackOutline, onCopy, onRegenerate,
  } = props
  const lastIndex = activeMessages.length - 1
  const showFloatingStreamSlot =
    isStreaming &&
    !(activeMessages.length > 0 && activeMessages[lastIndex]?.content === "") &&
    activeMessages[lastIndex]?.role !== "assistant"

  return (
    <div ref={scrollRef} className="flex-1 overflow-y-auto px-3 py-2 space-y-3">
      {activeMessages.length === 0 && !isStreaming ? (
        <p className="text-center text-xs text-muted-foreground py-8">
          {t("components.sources.outlineChatPanel.emptyHint")}
        </p>
      ) : null}
      {activeMessages.map((msg, i) => {
        const isStreamingTailPlaceholder =
          msg.role === "assistant" && isStreaming && i === lastIndex && !msg.content
        return (
          <div key={msg.id} className={`flex ${msg.role === "user" ? "justify-end" : "justify-start"}`}>
            <div className={`max-w-[85%] min-w-0 break-words rounded-lg px-3 py-2 text-sm ${
              msg.role === "user" ? "bg-primary text-primary-foreground" : "bg-muted text-foreground"
            }`}>
              {msg.role === "assistant" ? (
                isStreamingTailPlaceholder ? (
                  <OutlineStreamingAssistantTail
                    msg={msg}
                    index={i}
                    isCopied={copied === msg.id}
                    projectPath={projectPath}
                    onSaveAsOutline={onSaveAsOutline}
                    onUnpackOutline={onUnpackOutline}
                    onCopy={onCopy}
                    onRegenerate={onRegenerate}
                  />
                ) : (
                  <OutlineAssistantMessage
                    msg={msg}
                    index={i}
                    isStreaming={isStreaming}
                    displayContent={msg.content}
                    isCopied={copied === msg.id}
                    projectPath={projectPath}
                    onSaveAsOutline={onSaveAsOutline}
                    onUnpackOutline={onUnpackOutline}
                    onCopy={onCopy}
                    onRegenerate={onRegenerate}
                  />
                )
              ) : (
                <span className="break-words">{msg.content}</span>
              )}
            </div>
          </div>
        )
      })}
      {showFloatingStreamSlot ? <OutlineFloatingStreamBubble /> : null}
    </div>
  )
})

const OutlineSectionQuickButtons = React.memo(function OutlineSectionQuickButtons({
  isStreaming,
  onGenerateSection,
}: {
  isStreaming: boolean
  onGenerateSection: (title: string, requestHint: string) => void
}) {
  return (
    <div className="border-t px-3 py-2">
      <div className="mb-2 flex flex-wrap gap-1.5">
        {OUTLINE_SECTION_GENERATION_CONFIGS.map((config) => (
          <button
            key={config.key}
            type="button"
            onClick={() => onGenerateSection(config.title, config.requestHint)}
            disabled={isStreaming}
            className="rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent disabled:opacity-50"
          >
            {config.title}
          </button>
        ))}
      </div>
    </div>
  )
})

const OutlineChatComposer = React.memo(function OutlineChatComposer({
  isStreaming,
  placeholder,
  onSend,
  onStop,
}: {
  isStreaming: boolean
  placeholder: string
  onSend: (text: string) => void
  onStop: () => void
}) {
  const [inputValue, setInputValue] = useState("")
  const footerControls = useMemo(
    () => (
      <TooltipProvider delay={200}>
        <div className="flex items-center gap-2 flex-nowrap overflow-x-auto">
          <ChatDockControls />
        </div>
      </TooltipProvider>
    ),
    [],
  )

  return (
    <ChatInput
      onSend={onSend}
      onStop={onStop}
      isStreaming={isStreaming}
      placeholder={placeholder}
      value={inputValue}
      onChange={setInputValue}
      footerControls={footerControls}
    />
  )
})

function useOutlineChatStreamLifecycle(params: {
  projectPath: string | null | undefined
  replaceLastAssistant: (id: string, content: string, sources?: string[]) => void
  removeLastMessage: (id: string) => void
  setStreamingContent: (content: string) => void
  setIsStreaming: (v: boolean) => void
}) {
  const { projectPath, replaceLastAssistant, removeLastMessage, setStreamingContent, setIsStreaming } = params
  const activeStreamRef = useRef<ActiveOutlineStream | null>(null)
  const prevProjectPathRef = useRef<string | null | undefined>(projectPath)
  const replaceLastAssistantRef = useRef(replaceLastAssistant)
  replaceLastAssistantRef.current = replaceLastAssistant
  const removeLastMessageRef = useRef(removeLastMessage)
  removeLastMessageRef.current = removeLastMessage
  const setStreamingContentRef = useRef(setStreamingContent)
  setStreamingContentRef.current = setStreamingContent
  const setIsStreamingRef = useRef(setIsStreaming)
  setIsStreamingRef.current = setIsStreaming

  // #140.8d: 切换项目时立即中断旧书在途大纲流，防止跨书写入与持续消耗额度
  useEffect(() => {
    if (prevProjectPathRef.current === projectPath) return
    prevProjectPathRef.current = projectPath
    const stream = activeStreamRef.current
    if (!stream) return
    stream.abortedBy = "unmount"
    stream.finalized = true
    activeStreamRef.current = null
    setStreamingContentRef.current("")
    setIsStreamingRef.current(false)
    stream.controller.abort()
  }, [projectPath])

  useEffect(() => {
    return () => {
      const stream = activeStreamRef.current
      if (!stream) return
      stream.abortedBy = "unmount"
      const convStillExists = useOutlineChatStore
        .getState()
        .conversations.some((c) => c.id === stream.convId)
      if (convStillExists) {
        settleStoppedStream(stream, {
          activeStreamRef,
          replaceLastAssistant: replaceLastAssistantRef.current,
          removeLastMessage: removeLastMessageRef.current,
          setStreamingContent: setStreamingContentRef.current,
          setIsStreaming: setIsStreamingRef.current,
        })
      } else {
        stream.finalized = true
        activeStreamRef.current = null
        setStreamingContentRef.current("")
        setIsStreamingRef.current(false)
      }
      stream.controller.abort()
    }
  }, [])

  const handleStop = useCallback(() => {
    const stream = activeStreamRef.current
    if (!stream) return
    stream.abortedBy = "user"
    settleStoppedStream(stream, {
      activeStreamRef,
      replaceLastAssistant,
      removeLastMessage,
      setStreamingContent,
      setIsStreaming,
    })
    stream.controller.abort()
  }, [replaceLastAssistant, removeLastMessage, setStreamingContent, setIsStreaming])

  return { activeStreamRef, handleStop }
}

export function OutlineChatPanel({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const novelConfig = useWikiStore((s) => s.novelConfig)
  const conversations = useOutlineChatStore((s) => s.conversations)
  const activeConversationId = useOutlineChatStore((s) => s.activeConversationId)
  const isStreaming = useOutlineChatStore((s) => s.isStreaming)
  const loaded = useOutlineChatStore((s) => s.loaded)
  const createConversation = useOutlineChatStore((s) => s.createConversation)
  const setActiveConversation = useOutlineChatStore((s) => s.setActiveConversation)
  const addMessage = useOutlineChatStore((s) => s.addMessage)
  const replaceLastAssistant = useOutlineChatStore((s) => s.replaceLastAssistant)
  const removeLastMessage = useOutlineChatStore((s) => s.removeLastMessage)
  const deleteConversation = useOutlineChatStore((s) => s.deleteConversation)
  const setStreamingContent = useOutlineChatStore((s) => s.setStreamingContent)
  const setIsStreaming = useOutlineChatStore((s) => s.setIsStreaming)
  const loadFromDisk = useOutlineChatStore((s) => s.loadFromDisk)

  const [saveStatus, setSaveStatus] = useState("")
  const [copied, setCopied] = useState<string | null>(null)
  const [unpackOutlineContent, setUnpackOutlineContent] = useState<string | null>(null)
  const { activeStreamRef, handleStop } = useOutlineChatStreamLifecycle({
    projectPath: project?.path,
    replaceLastAssistant,
    removeLastMessage,
    setStreamingContent,
    setIsStreaming,
  })

  useEffect(() => {
    if (!loaded) void loadFromDisk()
  }, [loaded, loadFromDisk])

  const activeConv = conversations.find((c) => c.id === activeConversationId)
  const activeMessages = useMemo(() => activeConv?.messages ?? [], [activeConv?.messages])
  const { scrollRef, userScrolledUpRef, lastScrollTopRef } = useOutlineAutoScroll(activeMessages)

  const handleSend = useCallback(async (inputText: string) => {
    const prompt = inputText.trim()
    if (!prompt || !project || isStreaming) return
    const effectiveLlmConfig = resolveNovelModel(llmConfig, novelConfig, "writing")
    if (!hasUsableLlm(effectiveLlmConfig)) {
      const convId = activeConversationId ?? createConversation()
      addMessage(convId, { id: crypto.randomUUID(), role: "assistant", content: getNoUsableLlmNotice() })
      return
    }
    const convId = activeConversationId ?? createConversation()
    await runOutlineSendFlow(convId, prompt, {
      projectPath: project.path, llmConfig, novelConfig, activeStreamRef, userScrolledUpRef,
      addMessage, replaceLastAssistant, removeLastMessage, setStreamingContent, setIsStreaming,
    })
  }, [project, isStreaming, llmConfig, novelConfig, activeConversationId, createConversation, activeStreamRef, addMessage, replaceLastAssistant, removeLastMessage, setIsStreaming, setStreamingContent, userScrolledUpRef])

  const handleGenerateSection = useCallback((title: string, requestHint: string) => {
    void handleSend(i18n.t("components.sources.outlineChatPanel.generateSectionPrompt", { title, requestHint }))
  }, [handleSend])

  const handleSendFromComposer = useCallback((text: string) => {
    void handleSend(text)
  }, [handleSend])

  const handleCreateConversation = useCallback(() => {
    createConversation()
  }, [createConversation])

  const handleRegenerate = useCallback(async (msgIndex: number) => {
    if (!project || isStreaming || !activeConversationId) return
    const effectiveLlmConfig = resolveNovelModel(llmConfig, novelConfig, "writing")
    if (!hasUsableLlm(effectiveLlmConfig)) {
      addMessage(activeConversationId, { id: crypto.randomUUID(), role: "assistant", content: getNoUsableLlmNotice() })
      return
    }
    await runOutlineRegenerateFlow(activeConversationId, msgIndex, {
      projectPath: project.path, llmConfig, novelConfig, activeStreamRef, userScrolledUpRef,
      addMessage, replaceLastAssistant, removeLastMessage, setStreamingContent, setIsStreaming,
    })
  }, [project, isStreaming, llmConfig, novelConfig, activeConversationId, activeStreamRef, addMessage, replaceLastAssistant, removeLastMessage, setIsStreaming, setStreamingContent, userScrolledUpRef])

  const handleCopy = useCallback((content: string, id: string) => {
    navigator.clipboard.writeText(content).then(() => {
      setCopied(id)
      setTimeout(() => setCopied(null), 2000)
    }).catch((err) => {
      logger.warn("OutlineChatPanel", "clipboard write failed", { error: toErrorMessage(err) })
    })
  }, [])

  const handleSaveAsOutline = useCallback(async (content: string) => {
    if (!project) return
    setSaveStatus(i18n.t("components.sources.outlineChatPanel.saving"))
    try {
      const fileName = await saveOutlineContentToDisk(project.path, content)
      setSaveStatus(i18n.t("components.sources.outlineChatPanel.savedStatus", { fileName }))
    } catch (err) {
      setSaveStatus(i18n.t("components.sources.outlineChatPanel.saveFailedStatus", { error: toErrorMessage(err) }))
    }
  }, [project])

  return (
    <div className="flex h-full flex-col border-border bg-background">
      <OutlineStreamAutoScroller
        scrollRef={scrollRef}
        userScrolledUpRef={userScrolledUpRef}
        lastScrollTopRef={lastScrollTopRef}
      />
      <OutlineChatHeader
        conversations={conversations}
        activeConversationId={activeConversationId}
        saveStatus={saveStatus}
        newChatTitle={t("novel.outlineNewChat")}
        onCreateConversation={handleCreateConversation}
        onSelectConversation={setActiveConversation}
        onDeleteConversation={deleteConversation}
        onClose={onClose}
      />

      <OutlineChatMessageList
        scrollRef={scrollRef}
        activeMessages={activeMessages}
        isStreaming={isStreaming}
        copied={copied}
        projectPath={project?.path ?? null}
        onSaveAsOutline={handleSaveAsOutline}
        onUnpackOutline={setUnpackOutlineContent}
        onCopy={handleCopy}
        onRegenerate={handleRegenerate}
      />

      <OutlineSectionQuickButtons isStreaming={isStreaming} onGenerateSection={handleGenerateSection} />
      <OutlineChatComposer
        onSend={handleSendFromComposer}
        onStop={handleStop}
        isStreaming={isStreaming}
        placeholder={t("novel.outlineAskPlaceholder")}
      />
      <UnpackOutlineDialog
        open={Boolean(unpackOutlineContent)}
        onOpenChange={(open) => { if (!open) setUnpackOutlineContent(null) }}
        outlineContent={unpackOutlineContent ?? ""}
      />
    </div>
  )
}
