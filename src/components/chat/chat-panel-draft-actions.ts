import type { Dispatch, SetStateAction } from "react"
import type { TFunction } from "i18next"
import { logger, toErrorMessage } from "@/lib/utils"
import { useChatStore, type DisplayMessage } from "@/stores/chat-store"
import { useWikiStore } from "@/stores/wiki-store"
import { buildManagedChapterDocument, chapterMarkdownHasBody, commitAcceptedDeepChapterDraft, detectGeneratedTargetChapterNumber, findChapterFileByNumber, invalidateChapterCache, readManagedChapterForWrite, resolveChapterTitle } from "@/lib/novel/chapter"
import { getManagedDraftAdoptionGate, rejectDeepChapterDraft, requireManagedDeepChapterDraft, rerunMainControlGates } from "@/lib/novel/control-plane"
import { acceptDraftAndIngest, formatMemoryIngest, formatPostAcceptAnalysisSummary } from "@/lib/novel/pipeline"
import { normalizePath } from "@/lib/path-utils"
import { refreshProjectState } from "@/lib/project-refresh"
import { getCopyableAssistantContent } from "@/lib/chat-copy-content"
import { replaceManagedDeepChapterDraftMarker } from "./chat-message-markers"
import { readManagedDeepChapterDraftMessage } from "./chat-message-content"

type WikiState = ReturnType<typeof useWikiStore.getState>

export interface ChapterSaveState {
  conversationId: string
  messageId: string
  status: string
  pendingAction: "save" | "review" | "discard" | null
}

export interface LatestDraftContext {
  assistantMessage: DisplayMessage
  conversationId: string
  userRequest: string
}

export interface SaveDraftAsChapterResult {
  success: boolean
  chapterNumber: number
  chapterPath: string
}

export interface ExecuteSaveDraftParams {
  content: string
  reviewOnly: boolean
  project: NonNullable<WikiState["project"]>
  novelConfig: WikiState["novelConfig"]
  llmConfig: WikiState["llmConfig"]
  latestDraftContext: LatestDraftContext
  t: TFunction
  chapterSaveInFlight: { current: boolean }
  setChapterSaveState: Dispatch<SetStateAction<ChapterSaveState | null>>
  requestChapterOverwriteConfirm: (chapterNumber: number) => Promise<boolean>
}

export interface ExecuteDiscardDraftParams {
  pp: string
  latestDraftContext: LatestDraftContext
  markLastAssistantDiscarded: () => void
  t: TFunction
  setChapterSaveState: Dispatch<SetStateAction<ChapterSaveState | null>>
}

async function verifyReadyManagedDraft(pp: string, content: string, conversationId: string) {
  const messageDraft = readManagedDeepChapterDraftMessage(content)
  if (messageDraft?.draftStatus !== "ready" || messageDraft.conversationId !== conversationId) {
    throw new Error("The chat message is not a ready managed draft")
  }
  const draft = await requireManagedDeepChapterDraft(pp, conversationId, "accept")
  const prefixLength = messageDraft.body.length - draft.content.length
  const sameBody =
    messageDraft.body.endsWith(draft.content) &&
    (prefixLength === 0 ||
      /^(?:<think>\n[\s\S]*?\n<\/think>\n\n)+$/.test(messageDraft.body.slice(0, prefixLength)))
  if (
    draft.draft_status !== "ready" ||
    !draft.content.trim() ||
    !draft.session_id ||
    messageDraft.conversationId !== draft.conversation_id ||
    messageDraft.sessionId !== draft.session_id ||
    !sameBody
  ) {
    throw new Error("The chat message no longer matches the managed draft")
  }
  return draft
}

async function runManagedDraftReview(params: {
  draft: Awaited<ReturnType<typeof verifyReadyManagedDraft>>
  pp: string
  novelConfig: WikiState["novelConfig"]
  llmConfig: WikiState["llmConfig"]
  latestDraftContext: LatestDraftContext
  t: TFunction
  setChapterSaveState: Dispatch<SetStateAction<ChapterSaveState | null>>
}): Promise<null> {
  const { draft, pp, novelConfig, llmConfig, latestDraftContext, t, setChapterSaveState } = params
  const chapterNumber = draft.chapter_number ?? detectGeneratedTargetChapterNumber(draft.content)
  if (chapterNumber == null || !Number.isSafeInteger(chapterNumber) || chapterNumber < 1) {
    setChapterSaveState((prev) => (prev ? { ...prev, status: t("chat.draftReviewNeedsChapter"), pendingAction: null } : prev))
    return null
  }
  const result = await rerunMainControlGates({
    draftId: draft.draft_id,
    projectPath: pp,
    novelConfig,
    llmConfig,
    managedDraft: { artifact: draft, chapterNumber },
  })
  setChapterSaveState({
    conversationId: latestDraftContext.conversationId,
    messageId: latestDraftContext.assistantMessage.id,
    status: result.adoptionGate === "passed" ? t("chat.draftReviewPassed") : t("chat.draftReviewIncomplete"),
    pendingAction: null,
  })
  return null
}

function formatIngestOutcomeStatus(
  t: TFunction,
  chapterTitle: string,
  ingestOutcome: Awaited<ReturnType<typeof acceptDraftAndIngest>>,
): string {
  let nextStatus = t("chat.draftAcceptedSaved", { title: chapterTitle })
  if (
    ingestOutcome.ingest === "ok" ||
    ingestOutcome.failReason === "memory_pending" ||
    ingestOutcome.failReason === "memory_incomplete" ||
    ingestOutcome.failReason === "not_final" ||
    ingestOutcome.failReason === "ingest_error"
  ) {
    nextStatus += ` · ${formatMemoryIngest(t, ingestOutcome)}`
  } else if (ingestOutcome.ingest === "failed") {
    nextStatus = t("chat.draftAcceptedIngestFailed", { title: chapterTitle })
  } else if (ingestOutcome.ingest === "skipped-no-model") {
    nextStatus = t("chat.draftAcceptedNoModel", { title: chapterTitle })
  }
  const postSummary = formatPostAcceptAnalysisSummary(t, ingestOutcome)
  if (postSummary) nextStatus += ` · ${postSummary}`
  return nextStatus
}

async function commitVerifiedManagedDraft(params: {
  draft: Awaited<ReturnType<typeof verifyReadyManagedDraft>>
  pp: string
  projectPath: string
  novelConfig: WikiState["novelConfig"]
  latestDraftContext: LatestDraftContext
  t: TFunction
  setChapterSaveState: Dispatch<SetStateAction<ChapterSaveState | null>>
  requestChapterOverwriteConfirm: (chapterNumber: number) => Promise<boolean>
}): Promise<SaveDraftAsChapterResult | null> {
  const { draft, pp, projectPath, novelConfig, latestDraftContext, t, setChapterSaveState, requestChapterOverwriteConfirm } = params
  const targetChapterNumber = draft.chapter_number
  if (
    targetChapterNumber === undefined ||
    !Number.isSafeInteger(targetChapterNumber) ||
    targetChapterNumber < 1 ||
    (await getManagedDraftAdoptionGate(draft)) !== "passed"
  ) {
    setChapterSaveState((prev) => (prev ? { ...prev, status: t("chat.draftReviewRequired"), pendingAction: null } : prev))
    return null
  }
  const chapterTitle = resolveChapterTitle(draft.content, `Chapter ${targetChapterNumber}`)
  const chapterPath =
    (await findChapterFileByNumber(pp, targetChapterNumber)) ??
    `${pp}/wiki/chapters/chapter-${String(targetChapterNumber).padStart(3, "0")}.md`
  const existingContent = await readManagedChapterForWrite(chapterPath)
  const existingTargetHasBody =
    existingContent !== null && chapterMarkdownHasBody(existingContent.replace(/^\uFEFF/, ""))
  if (existingTargetHasBody) {
    const overwriteConfirmed = await requestChapterOverwriteConfirm(targetChapterNumber)
    if (!overwriteConfirmed) {
      setChapterSaveState({
        conversationId: latestDraftContext.conversationId,
        messageId: latestDraftContext.assistantMessage.id,
        status: t("chat.overwriteCancelled"),
        pendingAction: null,
      })
      return { success: false, chapterNumber: targetChapterNumber, chapterPath }
    }
  }
  if (
    useWikiStore.getState().project?.path !== projectPath ||
    useChatStore.getState().activeConversationId !== latestDraftContext.conversationId
  ) {
    return null
  }
  const finalChapterContent = buildManagedChapterDocument(targetChapterNumber, chapterTitle, draft.content)
  const ingestOutcome = await acceptDraftAndIngest({
    projectPath: pp,
    formalChapterPath: chapterPath,
    chapterNumber: targetChapterNumber,
    previousContent: existingContent ?? undefined,
    novelConfig,
    llmConfig: useWikiStore.getState().llmConfig,
    accept: async () => {
      await commitAcceptedDeepChapterDraft({
        projectPath: pp,
        conversationId: latestDraftContext.conversationId,
        sessionId: draft.session_id,
        userRequest: draft.user_request,
        chapterNumber: targetChapterNumber,
        chapterPath,
        finalChapterContent,
        expectedExistingContent: existingContent,
        overwriteExisting: existingTargetHasBody,
      })
      invalidateChapterCache(pp)
      useChatStore.getState().setMessages(
        useChatStore.getState().messages.map((message) =>
          message.id !== latestDraftContext.assistantMessage.id
            ? message
            : {
                ...message,
                content: replaceManagedDeepChapterDraftMarker(message.content, {
                  conversationId: latestDraftContext.conversationId,
                  sessionId: draft.session_id,
                  draftStatus: "accepted",
                }),
              },
        ),
      )
    },
  })
  setChapterSaveState({
    conversationId: latestDraftContext.conversationId,
    messageId: latestDraftContext.assistantMessage.id,
    status: formatIngestOutcomeStatus(t, chapterTitle, ingestOutcome),
    pendingAction: null,
  })
  useWikiStore.getState().setSelectedFile(chapterPath)
  await refreshProjectState(pp)
  useWikiStore.getState().setActiveView("wiki")
  return { success: true, chapterNumber: targetChapterNumber, chapterPath }
}

/** 校验并复核或正式接受托管深章草稿，保持 chapterSaveInFlight 与状态一致 */
export async function executeSaveDraftAsChapterCore(
  params: ExecuteSaveDraftParams,
): Promise<SaveDraftAsChapterResult | null> {
  const {
    content,
    reviewOnly,
    project,
    novelConfig,
    llmConfig,
    latestDraftContext,
    t,
    chapterSaveInFlight,
    setChapterSaveState,
    requestChapterOverwriteConfirm,
  } = params
  const pp = normalizePath(project.path)
  chapterSaveInFlight.current = true
  try {
    setChapterSaveState({
      conversationId: latestDraftContext.conversationId,
      messageId: latestDraftContext.assistantMessage.id,
      status: "",
      pendingAction: reviewOnly ? "review" : "save",
    })
    const draft = await verifyReadyManagedDraft(pp, content, latestDraftContext.conversationId)
    if (reviewOnly) {
      return await runManagedDraftReview({
        draft,
        pp,
        novelConfig,
        llmConfig,
        latestDraftContext,
        t,
        setChapterSaveState,
      })
    }
    return await commitVerifiedManagedDraft({
      draft,
      pp,
      projectPath: project.path,
      novelConfig,
      latestDraftContext,
      t,
      setChapterSaveState,
      requestChapterOverwriteConfirm,
    })
  } catch (error) {
    const detail = toErrorMessage(error).replace(/\s+/g, " ").trim()
    logger.warn("Chat", "Managed draft action failed", { error: detail })
    const base = t(reviewOnly ? "chat.draftReviewError" : "chat.draftSaveError")
    setChapterSaveState({
      conversationId: latestDraftContext.conversationId,
      messageId: latestDraftContext.assistantMessage.id,
      status: detail ? `${base}（${detail.slice(0, 120)}）` : base,
      pendingAction: null,
    })
    return { success: false, chapterNumber: 0, chapterPath: "" }
  } finally {
    chapterSaveInFlight.current = false
    setChapterSaveState((prev) => {
      if (
        !prev ||
        prev.conversationId !== latestDraftContext.conversationId ||
        prev.messageId !== latestDraftContext.assistantMessage.id
      ) {
        return prev
      }
      return { ...prev, pendingAction: null }
    })
  }
}

/** 拒绝托管深章草稿并更新消息 marker 与 discarded 标志 */
export async function executeDiscardDraftCore(params: ExecuteDiscardDraftParams): Promise<void> {
  const { pp, latestDraftContext, markLastAssistantDiscarded, t, setChapterSaveState } = params
  try {
    const cleanedContent = getCopyableAssistantContent(latestDraftContext.assistantMessage.content)
    const generatedTargetChapterNumber = detectGeneratedTargetChapterNumber(cleanedContent) ?? undefined
    const rejectedState = await rejectDeepChapterDraft({
      projectPath: pp,
      conversationId: latestDraftContext.conversationId,
      userRequest: latestDraftContext.userRequest || "draft rejected",
      chapterNumber: generatedTargetChapterNumber,
    })
    useChatStore.getState().setMessages(
      useChatStore.getState().messages.map((message) =>
        message.id !== latestDraftContext.assistantMessage.id
          ? message
          : {
              ...message,
              content: replaceManagedDeepChapterDraftMarker(message.content, {
                conversationId: latestDraftContext.conversationId,
                sessionId:
                  readManagedDeepChapterDraftMessage(message.content)?.sessionId ??
                  (rejectedState.current_task.conversation_id === latestDraftContext.conversationId
                    ? rejectedState.session_id
                    : undefined),
                draftStatus: "rejected",
              }),
            },
      ),
    )
    markLastAssistantDiscarded()
    setChapterSaveState({
      conversationId: latestDraftContext.conversationId,
      messageId: latestDraftContext.assistantMessage.id,
      status: t("chat.draftRejected"),
      pendingAction: null,
    })
  } catch (error) {
    const message = toErrorMessage(error)
    setChapterSaveState({
      conversationId: latestDraftContext.conversationId,
      messageId: latestDraftContext.assistantMessage.id,
      status: t("chat.saveFailed", { message }),
      pendingAction: null,
    })
  }
}
