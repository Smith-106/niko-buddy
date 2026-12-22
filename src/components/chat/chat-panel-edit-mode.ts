// SPDX-License-Identifier: GPL-3.0-only
import { findChapterFileByNumber, normalizeChapterEditFile, readSelectedChapterNumberForFile, writeDraft } from "@/lib/novel/chapter"
import { resolveChatEditTarget, validateStructuredChapterEditResult } from "@/lib/novel/control-plane"
import { readFile } from "@/commands/fs"
import {
  ChapterAdoptionUnavailableError,
  getChapterWriteCoordinator,
  type ChapterWriteIntent,
} from "@/components/layout/preview-panel-helpers"
import { parseFrontmatter } from "@/lib/frontmatter"
import { getFileStem } from "@/lib/path-utils"
import { resolveUserVisibleReasoning } from "@/lib/user-visible-reasoning"
import { refreshProjectState } from "@/lib/project-refresh"
import { streamChat, streamChatWithFailover } from "@/lib/llm-client"
import { buildPromptCacheKey } from "@/lib/prompt-cache-key"
import { logger, toErrorMessage } from "@/lib/utils"
import i18n from "@/i18n"
import { useWikiStore, type LlmConfig } from "@/stores/wiki-store"
import type { MessageReference } from "@/stores/chat-store"
import type { StreamSessionGuard } from "./stream-session"

export interface ChatEditModeContext {
  /** 用户原始请求文本。 */
  text: string
  /** 已被 handleSend 捕获的会话 ID（finalizeStream 目标）。 */
  capturedConvId: string
  /** stream-session guard 分配的会话代数。 */
  sessionId: number
  /** 归一化后的项目根路径。 */
  pp: string
  /** 当前选中文件（用于定位待改章节）。 */
  selectedFile: string | null
  /** 已解析的生效 LLM 配置。 */
  effectiveChatLlmConfig: LlmConfig
  /** 调用方预创建的取消控制器（R2-U01/U06：支持装配期即中止）。 */
  controller?: AbortController
  finalizeStream: (content: string, references?: MessageReference[] | undefined, targetConvId?: string) => void
  appendStreamToken: (token: string, conversationId: string) => void
  abortControllersRef: { current: Record<string, AbortController> }
  activeStreamSessionsRef: { current: Record<string, number> }
  streamSessionGuardRef: { current: StreamSessionGuard }
}

/**
 * 章节修改模式（chat-panel 拆分 T4；R2-U01 中止与写协调器加固）。
 *
 * 行为保留自 handleSend 内的 shouldUseEditMode 分支并收敛到 Draft-first 边界：
 * 目标解析失败 / 章节缺失 / 流式错误 / 结构化校验失败 / 单章缺少结果 /
 * 归一化失败各自经 streamSessionGuardRef.finish finalizeStream 后提前返回；
 * 已中止或失效会话绝不写盘；成功路径经 ChapterWriteCoordinator("chat-edit") 串行化
 * 剥离 YAML frontmatter 后通过 writeDraft 写入 .qm-drafts/ 待审草稿箱，等待作者采纳。
 */
async function streamChatEditDraft(opts: {
  config: LlmConfig
  editPrompt: string
  projectPath: string
  capturedConvId: string
  signal: AbortSignal
  isStillActive: () => boolean
  appendStreamToken: (token: string, conversationId: string) => void
}): Promise<{ editResult: string; editError: Error | null }> {
  const { config, editPrompt, projectPath, capturedConvId, signal, isStillActive, appendStreamToken } = opts
  let editResult = ""
  let editError: Error | null = null
  const invokeEditStream =
    config.claudeCliFailoverEnabled === true && typeof streamChatWithFailover === "function"
      ? streamChatWithFailover
      : streamChat
  await invokeEditStream(
    config,
    [{ role: "user", content: editPrompt }],
    {
      onToken: (token) => {
        if (!isStillActive()) return
        editResult += token
        appendStreamToken(token, capturedConvId)
      },
      onDone: () => {},
      onError: (error) => {
        editError = error
      },
      onStatus: (msg) => {
        if (!isStillActive()) return
        logger.info("ChatEditMode", msg)
      },
    },
    signal,
    {
      reasoning: resolveUserVisibleReasoning(config.reasoning),
      promptCacheKey: buildPromptCacheKey({
        projectPath,
        scope: "chat_edit",
        conversationId: capturedConvId,
      }),
    },
  )
  return { editResult, editError }
}

function buildChatEditPrompt(
  text: string,
  chapterPayloads: readonly { chapterNumber: number; content: string }[],
): string {
  return [
    i18n.t("components.chat.editMode.promptInstructions"),
    "",
    i18n.t("components.chat.editMode.promptUserRequest", { request: text }),
    "",
    i18n.t("components.chat.editMode.promptChaptersHeader"),
    ...chapterPayloads.map((item) =>
      i18n.t("components.chat.editMode.promptChapterOriginal", {
        chapter: item.chapterNumber,
        content: item.content,
      }),
    ),
  ].join("\n")
}

export async function runChatEditMode(ctx: ChatEditModeContext): Promise<void> {
  const {
    text,
    capturedConvId,
    sessionId,
    pp,
    selectedFile,
    effectiveChatLlmConfig,
    finalizeStream,
    appendStreamToken,
    abortControllersRef,
    activeStreamSessionsRef,
    streamSessionGuardRef,
  } = ctx

  const controller = ctx.controller ?? new AbortController()
  if (!controller.signal.aborted && abortControllersRef.current[capturedConvId] !== controller) {
    abortControllersRef.current[capturedConvId] = controller
  }

  const isStillActive = () =>
    !controller.signal.aborted && streamSessionGuardRef.current.isActive(capturedConvId, sessionId)

  let finalized = false
  const finishWithMessage = (message: string) => {
    if (finalized) return
    finalized = true
    streamSessionGuardRef.current.finish(capturedConvId, sessionId, () => {
      finalizeStream(message, [], capturedConvId)
      if (activeStreamSessionsRef.current[capturedConvId] === sessionId) {
        delete activeStreamSessionsRef.current[capturedConvId]
      }
    })
  }

  try {
    if (!isStillActive()) return

    const selectedChapterNumber = (await readSelectedChapterNumberForFile(selectedFile)) ?? null
    if (!isStillActive()) return

    const resolvedTarget = resolveChatEditTarget({
      userRequest: text,
      selectedChapterNumber,
    })
    if (!resolvedTarget.ok) {
      finishWithMessage(resolvedTarget.message)
      return
    }

    const coordinator = getChapterWriteCoordinator()
    const chapterPayloads = await Promise.all(
      resolvedTarget.target.chapterNumbers.map(async (chapterNumber) => {
        const chapterPath = await findChapterFileByNumber(pp, chapterNumber)
        if (!chapterPath) {
          return { chapterNumber, chapterPath: null, content: "", writeIntent: null as ChapterWriteIntent | null }
        }
        const observedSeq = coordinator.currentSequence()
        const writeIntent = coordinator.captureIntent("chat-edit", chapterPath, observedSeq)
        let original = ""
        try {
          original = await readFile(chapterPath)
        } catch (err) {
          logger.warn("ChatEditMode", "read chapter before edit failed, degrading to empty", {
            chapterPath,
            error: toErrorMessage(err),
          })
        }
        return { chapterNumber, chapterPath, content: original, writeIntent }
      }),
    )

    if (!isStillActive()) return

    if (chapterPayloads.some((item) => !item.chapterPath)) {
      const missing = chapterPayloads.filter((item) => !item.chapterPath).map((item) => item.chapterNumber).join(i18n.t("components.chat.editMode.chapterListSeparator"))
      finishWithMessage(i18n.t("components.chat.editMode.missingChapters", { chapters: missing }))
      return
    }

    const editPrompt = buildChatEditPrompt(text, chapterPayloads)

    const { editResult, editError } = await streamChatEditDraft({
      config: effectiveChatLlmConfig,
      editPrompt,
      projectPath: pp,
      capturedConvId,
      signal: controller.signal,
      isStillActive,
      appendStreamToken,
    })

    // R2-U01: 流结束后强验未中止且会话仍活跃，已中止绝不写回正式章。
    if (!isStillActive()) return

    if (editError) {
      const editErrorMessage = String(editError)
      finishWithMessage(i18n.t("components.chat.editMode.editFailed", { message: editErrorMessage }))
      return
    }

    const validatedEdits = resolvedTarget.target.mode === "single"
      ? {
        ok: true as const,
        files: [{
          chapterNumber: resolvedTarget.target.chapterNumbers[0],
          content: editResult,
        }],
      }
      : validateStructuredChapterEditResult({
        content: editResult,
        targetChapterNumbers: resolvedTarget.target.chapterNumbers,
      })

    if (!validatedEdits.ok) {
      finishWithMessage(validatedEdits.message)
      return
    }

    for (const chapter of chapterPayloads) {
      if (!isStillActive()) return
      const chapterPath = chapter.chapterPath!
      const rawResult = validatedEdits.files.find((item) => item.chapterNumber === chapter.chapterNumber)?.content
      if (!rawResult) {
        finishWithMessage(i18n.t("components.chat.editMode.missingEditResult", { chapter: chapter.chapterNumber }))
        return
      }
      const normalizedResult = normalizeChapterEditFile({
        targetChapterNumber: chapter.chapterNumber,
        content: rawResult,
        originalContent: chapter.content,
      })
      if (!normalizedResult.ok) {
        finishWithMessage(normalizedResult.message)
        return
      }
      const parsedNormalized = parseFrontmatter(normalizedResult.content.replace(/^\uFEFF/, ""))
      const draftBody = parsedNormalized.rawBlock
        ? parsedNormalized.body.replace(/^(?:\r?\n)+/, "")
        : normalizedResult.content
      if (!draftBody.trim()) {
        finishWithMessage(i18n.t("components.chat.editMode.emptyEditResult", { chapter: chapter.chapterNumber }))
        return
      }
      const chapterName = getFileStem(chapterPath).trim() || i18n.t("components.chat.editMode.chapterFallbackName", { chapter: chapter.chapterNumber })
      if (!isStillActive()) return
      const admission = coordinator.admitMutation(chapter.writeIntent!, [chapterPath], async () => {
        if (!isStillActive()) return
        await writeDraft(pp, chapterName, draftBody, {
          sourceConversationId: capturedConvId,
        })
      })
      if (admission.kind === "fenced") {
        finishWithMessage(i18n.t("components.chat.editMode.chapterBusy", { chapter: chapter.chapterNumber }))
        return
      }
      try {
        await admission.result
      } catch (err) {
        if (err instanceof ChapterAdoptionUnavailableError && err.reason === "relocated") {
          finishWithMessage(i18n.t("components.chat.editMode.chapterRelocated", { chapter: chapter.chapterNumber }))
          return
        }
        throw err
      }
      if (!isStillActive()) return
    }

    await refreshProjectState(pp)
    if (!isStillActive()) return
    /* v8 ignore next -- UI convenience: select first created chapter path when present */
    if (chapterPayloads[0]?.chapterPath) {
      useWikiStore.getState().setSelectedFile(chapterPayloads[0].chapterPath)
    }
    finishWithMessage(
      resolvedTarget.target.mode === "single"
        ? i18n.t("components.chat.editMode.singleEditDone", { chapter: resolvedTarget.target.chapterNumbers[0] })
        : i18n.t("components.chat.editMode.batchEditDone", { count: resolvedTarget.target.chapterNumbers.length }),
    )
  } catch (err) {
    if (isStillActive()) {
      finishWithMessage(i18n.t("components.chat.editMode.editFailed", { message: toErrorMessage(err) }))
    }
  } finally {
    if (!finalized) {
      finalized = true
      streamSessionGuardRef.current.finish(capturedConvId, sessionId, () => {
        if (!controller.signal.aborted) {
          finalizeStream(i18n.t("chat.generationStopped"), [], capturedConvId)
        }
        if (activeStreamSessionsRef.current[capturedConvId] === sessionId) {
          delete activeStreamSessionsRef.current[capturedConvId]
        }
      })
    }
    if (abortControllersRef.current[capturedConvId] === controller) {
      delete abortControllersRef.current[capturedConvId]
    }
    if (activeStreamSessionsRef.current[capturedConvId] === sessionId) {
      delete activeStreamSessionsRef.current[capturedConvId]
    }
  }
}
