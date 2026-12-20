import type { Dispatch, RefObject, SetStateAction } from "react"
import type { TFunction } from "i18next"
import { writeDraft } from "@/lib/novel/chapter"
import { resolveDeepChapterRunner } from "@/lib/novel/control-plane"
import { buildStageJournalRuntime } from "@/lib/novel/pipeline"
import type { DeepChapterGenerationResult } from "@/lib/novel/chapter"
import { toErrorMessage } from "@/lib/utils"
import { useMainControlRuntimeStore } from "@/stores/main-control-runtime-store"
import type { WikiState } from "@/stores/wiki-store"
import {
  inFlightDeepAutoSaveOutputs,
  resolveRealDeepAdoptionGate,
} from "./main-control-view-helpers"

export interface UseMainControlDeepOutputParams {
  bumpDataVersion: () => void
  busyApprovalCallId: string | null
  currentChapterNumber: number | undefined
  deepChapterNumber: number | undefined
  deepOutput: DeepChapterGenerationResult | null
  deepRunning: boolean
  deepSavedDraftId: string | null
  deepSavingDraft: boolean
  goal: string
  goalRef: RefObject<string>
  llmConfig: WikiState["llmConfig"]
  mountedRef: RefObject<boolean>
  novelConfig: WikiState["novelConfig"]
  projectPath: string
  projectPathRef: RefObject<string>
  running: boolean
  setCancelledAt: Dispatch<SetStateAction<number | null>>
  setDeepCopyNote: Dispatch<SetStateAction<string | null>>
  setDeepGatesOpen: Dispatch<SetStateAction<boolean>>
  setDeepSaveNote: Dispatch<SetStateAction<{ text: string; isError: boolean } | null>>
  setDeepSavingDraft: Dispatch<SetStateAction<boolean>>
  setError: Dispatch<SetStateAction<string | null>>
  t: TFunction
}

function appendDeepThinkingActivity(
  controller: AbortController,
  content: string,
  t: TFunction,
) {
  const body = content.trim()
  if (!body) return
  const timestamp = Date.now()
  useMainControlRuntimeStore.getState().appendDeepActivity(controller, {
    id: `main_control_deep_chapter:thinking:${timestamp}`,
    stageId: "main_control_deep_chapter",
    kind: "stage_output",
    title: t("mainControl.deepChapterActivityTitle"),
    content: body.length > 240 ? `${body.slice(0, 240)}…` : body,
    timestamp,
  })
}

function appendDeepConsensusActivity(
  controller: AbortController,
  trace: { seatCount: number; debateRounds: number; winner: string },
  t: TFunction,
) {
  const timestamp = Date.now()
  const parts = [
    `${t("mainControl.consensusSeatCount")}: ${trace.seatCount}`,
    `${t("mainControl.consensusDebateRounds")}: ${trace.debateRounds}`,
    `${t("mainControl.consensusWinner")}: ${trace.winner}`,
  ]
  useMainControlRuntimeStore.getState().appendDeepActivity(controller, {
    id: `consensus_writing:${timestamp}`,
    stageId: "consensus_writing",
    kind: "analysis",
    title: t("mainControl.consensusTitle"),
    content: parts.join(" · "),
    timestamp,
  })
}

async function persistDeepOutputDraft({
  output,
  targetProjectPath,
  targetChapter,
  fallbackTitleSource,
  mountedRef,
  projectPathRef,
  isStale,
  setDeepSavingDraft,
  setDeepSaveNote,
  bumpDataVersion,
  t,
}: {
  output: DeepChapterGenerationResult
  targetProjectPath: string
  targetChapter: number | undefined
  fallbackTitleSource: string
  mountedRef: RefObject<boolean>
  projectPathRef: RefObject<string>
  isStale?: () => boolean
  setDeepSavingDraft: Dispatch<SetStateAction<boolean>>
  setDeepSaveNote?: Dispatch<SetStateAction<{ text: string; isError: boolean } | null>>
  bumpDataVersion: () => void
  t: TFunction
}) {
  inFlightDeepAutoSaveOutputs.add(output)
  setDeepSavingDraft(true)
  setDeepSaveNote?.(null)
  const canApplyResult = () =>
    mountedRef.current &&
    projectPathRef.current === targetProjectPath &&
    !(isStale?.() ?? false)
  try {
    const chapterName = targetChapter
      ? t("dashboard.section.chapterOrdinal", { chapter: targetChapter })
      : fallbackTitleSource.trim().slice(0, 30) || t("mainControl.deepChapterOutputTitle")
    const adoptionGate = resolveRealDeepAdoptionGate(output)
    const saved = await writeDraft(targetProjectPath, chapterName, output.finalContent, {
      partial: output.partial,
      adoptionGate,
      sourceConversationId: "main-control:deep-chapter",
    })
    const currentState = useMainControlRuntimeStore.getState()
    if (canApplyResult() && currentState.deepOutput === output && currentState.deepSavedDraftId === null) {
      if (saved?.id) {
        currentState.markDeepDraftSaved(output, saved.id)
        bumpDataVersion?.()
      } else {
        const errText = t("mainControl.deepChapterSaveDraftFailed", { message: "empty draft id" })
        currentState.markDeepAutoSaveError(output, errText)
        setDeepSaveNote?.({ text: errText, isError: true })
      }
    }
  } catch (err) {
    const errState = useMainControlRuntimeStore.getState()
    const checkEmptyIdGuard = isStale ? errState.deepSavedDraftId === null : true
    if (canApplyResult() && errState.deepOutput === output && checkEmptyIdGuard) {
      const errText = t("mainControl.deepChapterSaveDraftFailed", { message: toErrorMessage(err) })
      errState.markDeepAutoSaveError(output, errText)
      setDeepSaveNote?.({ text: errText, isError: true })
    }
  } finally {
    inFlightDeepAutoSaveOutputs.delete(output)
    if (
      mountedRef.current &&
      projectPathRef.current === targetProjectPath &&
      useMainControlRuntimeStore.getState().deepOutput === output
    ) {
      setDeepSavingDraft(false)
    }
  }
}

async function runStartDeepChapterExecution(params: UseMainControlDeepOutputParams) {
  const {
    bumpDataVersion, busyApprovalCallId, currentChapterNumber, deepRunning, goal,
    llmConfig, mountedRef, novelConfig, projectPath, projectPathRef, running,
    setCancelledAt, setDeepCopyNote, setDeepGatesOpen, setDeepSaveNote,
    setDeepSavingDraft, setError, t,
  } = params
  // 防重入：状态位 + 按钮 disabled 双保险（深章跑一次可能几十分钟，重入会双跑同一章）。
  if (deepRunning || running || busyApprovalCallId !== null) return
  if (!projectPath) {
    setError(t("mainControl.noProject"))
    return
  }
  const userRequest = goal.trim() || t("mainControl.deepChapterGoalFallback")
  setError(null)
  setCancelledAt(null)
  setDeepSaveNote(null)
  setDeepCopyNote(null)
  setDeepGatesOpen(false)
  const controller = new AbortController()
  useMainControlRuntimeStore.getState().beginDeepRun({
    projectPath,
    chapterNumber: currentChapterNumber,
    controller,
    startedAt: Date.now(),
  })
  try {
    const runDeepChapterGeneration = await resolveDeepChapterRunner(novelConfig)
    const stageJournal = buildStageJournalRuntime(projectPath, novelConfig.stageJournalEnabled, novelConfig.journalTtlMs)
    const out = await runDeepChapterGeneration(
      {
        projectPath,
        userRequest,
        chapterNumber: currentChapterNumber,
        llmConfig,
        novelConfig,
        genre: novelConfig.genre,
        reviewCircuitBreaker: {},
        ...(stageJournal ? { stageJournal } : {}),
      },
      { onThinking: (content) => appendDeepThinkingActivity(controller, content, t) },
      undefined,
      controller.signal,
      (trace) => appendDeepConsensusActivity(controller, trace, t),
    )
    useMainControlRuntimeStore.getState().finishDeepRunSuccess(controller, out)

    const postFinishState = useMainControlRuntimeStore.getState()
    if (
      !controller.signal.aborted &&
      postFinishState.deepOutput === out &&
      postFinishState.deepSavedDraftId === null &&
      projectPath &&
      !inFlightDeepAutoSaveOutputs.has(out)
    ) {
      await persistDeepOutputDraft({
        output: out,
        targetProjectPath: projectPath,
        targetChapter: postFinishState.deepChapterNumber ?? currentChapterNumber,
        fallbackTitleSource: goal,
        mountedRef,
        projectPathRef,
        isStale: () => controller.signal.aborted,
        setDeepSavingDraft,
        bumpDataVersion,
        t,
      })
    }
  } catch (err) {
    if (controller.signal.aborted) {
      useMainControlRuntimeStore.getState().finishDeepRunCancelled(controller, Date.now())
    } else {
      useMainControlRuntimeStore
        .getState()
        .finishDeepRunError(controller, t("mainControl.deepChapterFailed", { message: toErrorMessage(err) }))
    }
  }
}

async function runCopyDeepOutputExecution({
  deepOutput,
  projectPathRef,
  mountedRef,
  setDeepCopyNote,
  t,
}: {
  deepOutput: DeepChapterGenerationResult | null
  projectPathRef: RefObject<string>
  mountedRef: RefObject<boolean>
  setDeepCopyNote: Dispatch<SetStateAction<string | null>>
  t: TFunction
}) {
  if (!deepOutput) return
  const copyStartProjectPath = projectPathRef.current
  const targetOutput = deepOutput
  setDeepCopyNote(null)
  try {
    await navigator.clipboard.writeText(targetOutput.finalContent)
    if (
      mountedRef.current &&
      projectPathRef.current === copyStartProjectPath &&
      useMainControlRuntimeStore.getState().deepOutput === targetOutput
    ) {
      setDeepCopyNote(t("mainControl.deepChapterCopied"))
    }
  } catch (err) {
    if (
      mountedRef.current &&
      projectPathRef.current === copyStartProjectPath &&
      useMainControlRuntimeStore.getState().deepOutput === targetOutput
    ) {
      setDeepCopyNote(t("mainControl.deepChapterCopyFailed", { message: toErrorMessage(err) }))
    }
  }
}

export function useMainControlDeepOutput(params: UseMainControlDeepOutputParams) {
  const {
    bumpDataVersion,
    currentChapterNumber,
    deepChapterNumber,
    deepOutput,
    deepSavedDraftId,
    deepSavingDraft,
    goalRef,
    mountedRef,
    projectPathRef,
    setDeepCopyNote,
    setDeepSaveNote,
    setDeepSavingDraft,
    t,
  } = params

  /**
   * R03=a（TASK-008）+ P0-04：显式「跑深章」入口（纯内存 store 切页保活）。
   * 硬边界：产物只进内存 store 展示，点击路径零写盘；显式/自动落盘只写 `.qm-drafts/`。
   */
  const startDeepChapter = async () => runStartDeepChapterExecution(params)

  const handleSaveDeepOutputToDrafts = async () => {
    const saveStartProjectPath = projectPathRef.current
    if (
      !deepOutput ||
      !saveStartProjectPath ||
      deepSavingDraft ||
      deepSavedDraftId !== null ||
      inFlightDeepAutoSaveOutputs.has(deepOutput)
    ) {
      return
    }
    await persistDeepOutputDraft({
      output: deepOutput,
      targetProjectPath: saveStartProjectPath,
      targetChapter: deepChapterNumber ?? currentChapterNumber,
      fallbackTitleSource: goalRef.current,
      mountedRef,
      projectPathRef,
      setDeepSavingDraft,
      setDeepSaveNote,
      bumpDataVersion,
      t,
    })
  }

  const handleCopyDeepOutput = async () =>
    runCopyDeepOutputExecution({ deepOutput, projectPathRef, mountedRef, setDeepCopyNote, t })

  return { startDeepChapter, handleSaveDeepOutputToDrafts, handleCopyDeepOutput }
}
