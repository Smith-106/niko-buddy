// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import type { TFunction } from "i18next"
import type { AgentActivityEvent } from "@/lib/agent/types"
import type {
  MainControlConfirmOutcome,
  MainControlResult,
  MainControlStep,
} from "@/lib/novel/control-plane"
import type { WikiState } from "@/stores/wiki-store"
import { useMainControlRuntimeStore } from "@/stores/main-control-runtime-store"
import {
  useMainControlRunActions,
  type UseMainControlRunActionsParams,
} from "./use-main-control-run-actions"

const mocks = vi.hoisted(() => ({
  fileExists: vi.fn<(path: string) => Promise<boolean>>(async () => false),
  resolveWikiPath: vi.fn<(projectPath: string) => Promise<string>>(async (p) => `${p}/wiki`),
  createMainControlQualityDeps: vi.fn(() => ({ score: vi.fn() })),
  resolveDeepChapterRunner: vi.fn(async () => vi.fn()),
  buildStageJournalRuntime: vi.fn(() => undefined),
  loadConfirmedPlanRecord: vi.fn(async () => undefined),
  loadTraceSnapshot: vi.fn(async () => ({ status: "missing" as const })),
  saveTraceSnapshot: vi.fn(async () => {}),
  runMainControlAgent: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    fileExists: mocks.fileExists,
  }
})

vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    resolveWikiPath: mocks.resolveWikiPath,
    createMainControlQualityDeps: mocks.createMainControlQualityDeps,
    resolveDeepChapterRunner: mocks.resolveDeepChapterRunner,
    loadConfirmedPlanRecord: mocks.loadConfirmedPlanRecord,
    loadTraceSnapshot: mocks.loadTraceSnapshot,
    saveTraceSnapshot: mocks.saveTraceSnapshot,
    runMainControlAgent: mocks.runMainControlAgent,
  }
})
vi.mock("@/lib/novel/pipeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/pipeline")>()
  return {
    ...actual,
    buildStageJournalRuntime: mocks.buildStageJournalRuntime,
  }
})

const mockT = ((key: string) => key) as unknown as TFunction

function makeActivity(id: string): AgentActivityEvent {
  return {
    id,
    stageId: "stage-1",
    kind: "stage_output",
    title: "事件",
    content: "内容",
    timestamp: 1000,
  }
}

function makeStep(overrides: Partial<MainControlStep> = {}): MainControlStep {
  return {
    callId: "call-1",
    name: "write_chapter",
    params: {},
    status: "approval_required",
    at: 1000,
    ...overrides,
  }
}

function makeResult(overrides: Partial<MainControlResult> = {}): MainControlResult {
  return {
    ok: false,
    finalText: "初始结论",
    steps: [makeStep()],
    drafts: [],
    roundsUsed: 1,
    ...overrides,
  }
}

function makeParams(
  overrides: Partial<UseMainControlRunActionsParams> = {},
): UseMainControlRunActionsParams {
  const projectPath = overrides.projectPath ?? "/proj"
  return {
    abortRef: { current: null },
    activeApprovalToolRef: { current: null },
    aiWorkflowMode: "standard",
    applyGoal: vi.fn(),
    bumpDataVersion: vi.fn(),
    busyApprovalCallId: null,
    currentChapterNumber: undefined,
    deepActivities: [],
    deepRunning: false,
    enableAntigravitySubagentTool: false,
    enableProjectLifecycleTools: false,
    enableUserMcpTools: undefined,
    extraActivities: [],
    goal: "写第一章草稿",
    goalFromReplay: false,
    goalRef: { current: "写第一章草稿" },
    goalSource: "user-input",
    liveActivities: [],
    llmConfig: {} as unknown as WikiState["llmConfig"],
    mountedRef: { current: true },
    novelConfig: {
      stageJournalEnabled: false,
      journalTtlMs: 0,
      enableUserMcpTools: true,
    } as unknown as WikiState["novelConfig"],
    novelMode: false,
    offlineMode: false,
    projectPath,
    projectPathRef: { current: projectPath },
    result: null,
    resultProjectPathRef: { current: projectPath },
    resultRef: { current: null },
    runGoalRef: { current: "" },
    running: false,
    setBusyApprovalCallId: vi.fn(),
    setCancelledAt: vi.fn(),
    setConfirmReplayGoal: vi.fn(),
    setError: vi.fn(),
    setExtraActivities: vi.fn(),
    setGoalFromReplay: vi.fn(),
    setMotionOpen: vi.fn(),
    setPlanBlueprintNotice: vi.fn(),
    setReplay: vi.fn(),
    setResult: vi.fn(),
    setRunStartAt: vi.fn(),
    setRunning: vi.fn(),
    setSteps: vi.fn(),
    setTrace: vi.fn(),
    stepsRef: { current: [] },
    t: mockT,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  useMainControlRuntimeStore.getState().reset()
  mocks.resolveWikiPath.mockImplementation(async (p) => `${p}/wiki`)
  mocks.loadConfirmedPlanRecord.mockResolvedValue(undefined)
  mocks.loadTraceSnapshot.mockResolvedValue({ status: "missing" })
  mocks.saveTraceSnapshot.mockResolvedValue(undefined)
  mocks.runMainControlAgent.mockResolvedValue(makeResult({ ok: true, steps: [] }))
})

describe("useMainControlRunActions branch coverage", () => {
  it("covers start() non-novel mode, chapter-draft-handoff, fallback params, empty targetPath, stale onStep, and unmount guards", async () => {
    const mountedRef = { current: true }
    const projectPathRef = { current: "" }
    const setSteps = vi.fn()
    const params = makeParams({
      novelMode: false,
      goalSource: "chapter-draft-handoff",
      enableUserMcpTools: undefined,
      currentChapterNumber: undefined,
      projectPath: "/proj",
      projectPathRef,
      mountedRef,
      setSteps,
    })

    let capturedFallback: Record<string, unknown> | undefined
    let capturedGateIntent: string | undefined
    let capturedUserMcp: boolean | undefined
    mocks.runMainControlAgent.mockImplementationOnce(
      async (opts: {
        gateIntent?: string
        enableUserMcpTools?: boolean
        getFallbackParams: () => Record<string, unknown>
        onStep: (s: MainControlStep) => void
      }) => {
        capturedGateIntent = opts.gateIntent
        capturedUserMcp = opts.enableUserMcpTools
        capturedFallback = opts.getFallbackParams()
        // 切换项目后 onStep 早退，不污染新项目运行态
        useMainControlRuntimeStore.getState().syncProject("/other")
        opts.onStep(makeStep({ callId: "stale-step", status: "running" }))
        return makeResult({ ok: true, steps: [] })
      },
    )

    const { result } = renderHook(() => useMainControlRunActions(params))
    await act(async () => {
      await result.current.start()
    })

    expect(mocks.resolveDeepChapterRunner).not.toHaveBeenCalled()
    expect(capturedGateIntent).toBe("write_chapter")
    expect(capturedUserMcp).toBe(true)
    expect(capturedFallback).toEqual({})
    // runStartProjectPath 为空字符串 -> persistSnapshot 命中早退，不写盘
    expect(mocks.saveTraceSnapshot).not.toHaveBeenCalled()
    expect(useMainControlRuntimeStore.getState().runSteps).toEqual([])

    // resolveWikiPath 期间切换项目 -> 立即中止并不调 runMainControlAgent
    const paramsSwitchBeforeRun = makeParams({ projectPath: "/proj" })
    mocks.resolveWikiPath.mockImplementationOnce(async () => {
      useMainControlRuntimeStore.getState().syncProject("/other-proj")
      return "/proj/wiki"
    })
    const h2 = renderHook(() => useMainControlRunActions(paramsSwitchBeforeRun))
    mocks.runMainControlAgent.mockClear()
    await act(async () => {
      await h2.result.current.start()
    })
    expect(mocks.runMainControlAgent).not.toHaveBeenCalled()

    // 同项目卸载（mountedRef=false）期间常规任务继续推进并写入 runtime store（切页保活）
    useMainControlRuntimeStore.getState().reset()
    const paramsKeepAlive = makeParams({ projectPath: "/proj" })
    mocks.runMainControlAgent.mockImplementationOnce(async (opts: { onStep: (s: MainControlStep) => void }) => {
      paramsKeepAlive.mountedRef.current = false
      opts.onStep(makeStep({ callId: "bg-step-1", status: "done" }))
      return makeResult({ ok: true, finalText: "后台保活完成", steps: [makeStep({ callId: "bg-step-1", status: "done" })] })
    })
    const hKeep = renderHook(() => useMainControlRunActions(paramsKeepAlive))
    await act(async () => {
      await hKeep.result.current.start()
    })
    expect(useMainControlRuntimeStore.getState().runResult?.finalText).toBe("后台保活完成")
    expect(useMainControlRuntimeStore.getState().runSteps).toHaveLength(1)

    // runMainControlAgent 抛错且已切换项目 -> catch 早退，不污染新项目错误状态
    useMainControlRuntimeStore.getState().reset()
    const paramsThrowSwitched = makeParams({ projectPath: "/proj" })
    mocks.runMainControlAgent.mockImplementationOnce(async () => {
      useMainControlRuntimeStore.getState().syncProject("/proj-new")
      throw new Error("boom after switch")
    })
    const h3 = renderHook(() => useMainControlRunActions(paramsThrowSwitched))
    await act(async () => {
      await h3.result.current.start()
    })
    expect(useMainControlRuntimeStore.getState().runError).toBeNull()
  })

  it("covers handleApproveStep guards, errors, continuationError, abort, controller replacement, and activity fallbacks", async () => {
    const deepEvt = makeActivity("deep-1")

    // L391-397：无 approveToolCall 时早退
    const paramsNoApprove = makeParams({
      resultRef: { current: makeResult({ approveToolCall: undefined }) },
    })
    const hGuard = renderHook(() => useMainControlRunActions(paramsNoApprove))
    await act(async () => {
      await hGuard.result.current.handleApproveStep("call-1")
    })
    expect(paramsNoApprove.setBusyApprovalCallId).not.toHaveBeenCalled()

    // L401 (goalRef fallback), L405 (missing step -> null), L416-417 (project switched on non-switch tool)
    const projectPathRef = { current: "/proj" }
    const approveSwitchAway = vi.fn(async (): Promise<MainControlConfirmOutcome> => {
      projectPathRef.current = "/proj-other"
      return { ok: true, approved: true, drafts: [] }
    })
    const paramsSwitched = makeParams({
      projectPathRef,
      resultProjectPathRef: { current: "/proj" },
      runGoalRef: { current: "" },
      goalRef: { current: "  fallback goal  " },
      stepsRef: { current: [] },
      resultRef: { current: makeResult({ approveToolCall: approveSwitchAway }) },
    })
    const hSwitch = renderHook(() => useMainControlRunActions(paramsSwitched))
    await act(async () => {
      await hSwitch.result.current.handleApproveStep("unknown-call")
    })
    expect(mocks.saveTraceSnapshot).not.toHaveBeenCalled()

    // L419 (no outcome.step), L431 (roundsUsed undefined), L441-442 (!outcome.ok && outcome.error),
    // L469 (nextActivities undefined + deepActivities), L491-492 (setError)
    const approveFailOutcome = vi.fn(async (): Promise<MainControlConfirmOutcome> => ({
      ok: false,
      approved: false,
      drafts: [],
      error: "tool rejected",
    }))
    const paramsFailOutcome = makeParams({
      deepActivities: [deepEvt],
      stepsRef: { current: [makeStep()] },
      resultRef: {
        current: {
          ...makeResult({
            activities: undefined,
            approveToolCall: approveFailOutcome,
          }),
          roundsUsed: undefined as unknown as number,
        },
      },
    })
    const hFail = renderHook(() => useMainControlRunActions(paramsFailOutcome))
    await act(async () => {
      await hFail.result.current.handleApproveStep("call-1")
    })
    expect(paramsFailOutcome.setError).toHaveBeenCalledWith("tool rejected")

    // L444 (continuationError) + L491 (!outcome.ok false -> Boolean(continuationError) true)
    const approveContErr = vi.fn(async (): Promise<MainControlConfirmOutcome> => ({
      ok: true,
      approved: true,
      drafts: [],
      continuationError: "continuation broke",
    }))
    const paramsCont = makeParams({
      stepsRef: { current: [makeStep()] },
      resultRef: { current: makeResult({ approveToolCall: approveContErr }) },
    })
    const hCont = renderHook(() => useMainControlRunActions(paramsCont))
    await act(async () => {
      await hCont.result.current.handleApproveStep("call-1")
    })
    expect(paramsCont.setError).toHaveBeenCalledWith("continuation broke")

    // L491 false when currentResult.error exists but outcome.ok=true & no continuationError
    const approvePrevErr = vi.fn(async (): Promise<MainControlConfirmOutcome> => ({
      ok: true,
      approved: true,
      drafts: [],
    }))
    const paramsPrevErr = makeParams({
      stepsRef: { current: [makeStep()] },
      resultRef: { current: makeResult({ error: "prior err", approveToolCall: approvePrevErr }) },
    })
    const hPrevErr = renderHook(() => useMainControlRunActions(paramsPrevErr))
    await act(async () => {
      await hPrevErr.result.current.handleApproveStep("call-1")
    })
    expect(paramsPrevErr.setError).toHaveBeenCalledTimes(1)
    expect(paramsPrevErr.setError).toHaveBeenCalledWith(null)

    // L491 aborted branch (nextError truthy but approveController.signal.aborted === true)
    const abortRefAborted = { current: null as AbortController | null }
    const approveAbortedOutcome = vi.fn(async (): Promise<MainControlConfirmOutcome> => {
      abortRefAborted.current?.abort()
      return { ok: false, approved: false, drafts: [], error: "aborted outcome" }
    })
    const paramsAbortedOut = makeParams({
      abortRef: abortRefAborted,
      stepsRef: { current: [makeStep()] },
      resultRef: { current: makeResult({ approveToolCall: approveAbortedOutcome }) },
    })
    const hAbortedOut = renderHook(() => useMainControlRunActions(paramsAbortedOut))
    await act(async () => {
      await hAbortedOut.result.current.handleApproveStep("call-1")
    })
    expect(paramsAbortedOut.setError).toHaveBeenCalledTimes(1)

    // L496-502: approveToolCall rejects while mounted & not aborted -> setError
    const paramsReject = makeParams({
      stepsRef: { current: [makeStep()] },
      resultRef: {
        current: makeResult({
          approveToolCall: vi.fn(async () => {
            throw new Error("approve threw")
          }),
        }),
      },
    })
    const hRej = renderHook(() => useMainControlRunActions(paramsReject))
    await act(async () => {
      await hRej.result.current.handleApproveStep("call-1")
    })
    expect(paramsReject.setError).toHaveBeenCalledWith("approve threw")

    // L500 false: approveToolCall rejects after signal aborted -> no setError
    const abortRefThrow = { current: null as AbortController | null }
    const paramsRejectAborted = makeParams({
      abortRef: abortRefThrow,
      stepsRef: { current: [makeStep()] },
      resultRef: {
        current: makeResult({
          approveToolCall: vi.fn(async () => {
            abortRefThrow.current?.abort()
            throw new Error("aborted throw")
          }),
        }),
      },
    })
    const hRejAborted = renderHook(() => useMainControlRunActions(paramsRejectAborted))
    await act(async () => {
      await hRejAborted.result.current.handleApproveStep("call-1")
    })
    expect(paramsRejectAborted.setError).toHaveBeenCalledTimes(1)

    // L506 false: abortRef replaced before finally
    const abortRefSwap = { current: null as AbortController | null }
    const paramsSwap = makeParams({
      abortRef: abortRefSwap,
      stepsRef: { current: [makeStep()] },
      resultRef: {
        current: makeResult({
          approveToolCall: vi.fn(async () => {
            abortRefSwap.current = new AbortController()
            return { ok: true, approved: true, drafts: [] }
          }),
        }),
      },
    })
    const hSwap = renderHook(() => useMainControlRunActions(paramsSwap))
    await act(async () => {
      await hSwap.result.current.handleApproveStep("call-1")
    })
    expect(paramsSwap.setBusyApprovalCallId).toHaveBeenCalledTimes(1)
    expect(paramsSwap.setBusyApprovalCallId).toHaveBeenCalledWith("call-1")
  })

  it("covers handleRejectStep and stop() guards, null resultRef fallbacks, and deep/extra activities", () => {
    const evt1 = makeActivity("a-1")
    const evt2 = makeActivity("a-2")

    // L517-523: handleRejectStep early return when running=true
    const paramsBusy = makeParams({ running: true })
    const hBusy = renderHook(() => useMainControlRunActions(paramsBusy))
    act(() => {
      hBusy.result.current.handleRejectStep("call-1")
    })
    expect(paramsBusy.setSteps).not.toHaveBeenCalled()

    // L539, L541, L546 (nextResult?.activities ?? []), L550, L552, L553, L554:
    // rejectToolCall clears resultRef.current to null while deepActivities is non-empty
    const resultRefNull: { current: MainControlResult | null } = { current: null }
    resultRefNull.current = makeResult({
      rejectToolCall: vi.fn(() => {
        resultRefNull.current = null
        return true
      }),
    })
    const paramsRejNull = makeParams({
      resultRef: resultRefNull,
      stepsRef: { current: [makeStep({ callId: "call-1" })] },
      deepActivities: [evt1],
      runGoalRef: { current: "" },
      goal: "  reject fallback goal  ",
    })
    const hRejNull = renderHook(() => useMainControlRunActions(paramsRejNull))
    act(() => {
      hRejNull.result.current.handleRejectStep("call-1")
    })
    expect(paramsRejNull.setResult).not.toHaveBeenCalled()
    expect(mocks.saveTraceSnapshot).toHaveBeenCalledTimes(1)

    // L546 with extraActivities & defined nextResult.activities
    const paramsRejAct = makeParams({
      resultRef: {
        current: makeResult({
          activities: [evt1],
          rejectToolCall: vi.fn(() => true),
        }),
      },
      stepsRef: { current: [makeStep({ callId: "call-1" })] },
      extraActivities: [evt2],
      runGoalRef: { current: "explicit goal" },
    })
    const hRejAct = renderHook(() => useMainControlRunActions(paramsRejAct))
    act(() => {
      hRejAct.result.current.handleRejectStep("call-1")
    })
    expect(paramsRejAct.setResult).toHaveBeenCalled()

    // stop() with resultRef.current === null + deepActivities -> L591, L593, L598#1, L602, L604, L605, L606
    const paramsStopNull = makeParams({
      resultRef: { current: null },
      stepsRef: { current: [makeStep({ callId: "c-run", status: "running" })] },
      deepActivities: [evt1],
      runGoalRef: { current: "" },
      goal: "  stop fallback goal  ",
    })
    const hStopNull = renderHook(() => useMainControlRunActions(paramsStopNull))
    act(() => {
      hStopNull.result.current.stop()
    })
    expect(paramsStopNull.setResult).not.toHaveBeenCalled()
    expect(paramsStopNull.setRunning).toHaveBeenCalledWith(false)

    // stop() with resultRef.current defined (error: undefined, activities: [evt1]) + extraActivities -> L590#1, L598#0
    const paramsStopRes = makeParams({
      resultRef: {
        current: makeResult({
          error: undefined,
          activities: [evt1],
        }),
      },
      stepsRef: { current: [makeStep({ callId: "c-wait", status: "approval_required" })] },
      extraActivities: [evt2],
      deepRunning: true,
    })
    const abortDeepSpy = vi.spyOn(useMainControlRuntimeStore.getState(), "abortDeepRun")
    const hStopRes = renderHook(() => useMainControlRunActions(paramsStopRes))
    act(() => {
      hStopRes.result.current.stop()
    })
    expect(abortDeepSpy).toHaveBeenCalled()
    expect(paramsStopRes.setResult).toHaveBeenCalled()
    abortDeepSpy.mockRestore()
  })

  it("K-03: 超轮续跑 continueFromMaxRounds 锁定首次启动的 gateIntent，不清空导致 toolMask 漂移", async () => {
    const capturedGateIntents: Array<string | undefined> = []
    mocks.runMainControlAgent.mockImplementation(async (opts: { gateIntent?: string }) => {
      capturedGateIntents.push(opts.gateIntent)
      return makeResult({ ok: false, hitMaxRounds: true, steps: [makeStep({ callId: "s1", status: "done" })] })
    })
    const params = makeParams({
      goalSource: "chapter-draft-handoff",
      goal: "为第 3 章生成草稿",
      runGoalRef: { current: "为第 3 章生成草稿" },
      stepsRef: { current: [makeStep({ callId: "s1", status: "done" })] },
    })
    const { result } = renderHook(() => useMainControlRunActions(params))
    await act(async () => {
      await result.current.start()
    })
    await act(async () => {
      await result.current.continueFromMaxRounds()
    })
    expect(capturedGateIntents).toEqual(["write_chapter", "write_chapter"])
  })

  it("Phase3: 自由文本无显式 gateIntent 启动后，超轮续跑自动锁死首轮 resolvedIntent 防止 toolMask 漂移", async () => {
    const capturedGateIntents: Array<string | undefined> = []
    mocks.runMainControlAgent.mockImplementation(async (opts: { gateIntent?: string }) => {
      capturedGateIntents.push(opts.gateIntent)
      return makeResult({
        ok: false,
        hitMaxRounds: true,
        resolvedIntent: opts.gateIntent === undefined ? "review_chapter" : (opts.gateIntent as never),
        steps: [makeStep({ callId: "s-free", status: "done" })],
      })
    })
    const params = makeParams({
      goalSource: undefined,
      goal: "帮我检查最近三章的人物一致性",
      runGoalRef: { current: "帮我检查最近三章的人物一致性" },
      stepsRef: { current: [makeStep({ callId: "s-free", status: "done" })] },
    })
    const { result } = renderHook(() => useMainControlRunActions(params))
    await act(async () => {
      await result.current.start()
    })
    await act(async () => {
      await result.current.continueFromMaxRounds()
    })
    expect(capturedGateIntents).toEqual([undefined, "review_chapter"])
  })
})
