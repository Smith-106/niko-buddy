import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { isAuthoritativeGateRun, projectPipelineMotion } from "@/lib/novel"
import type { PipelineMotionInput, PipelineMotionProjection } from "@/lib/novel/control-plane"
import type { RunEvent } from "@/lib/novel/pipeline"

export const REFERENCE_BRANCH_POINT = "evidence->outline" as const

export type PipelineRouteId = "A" | "B" | "C" | "D"
export const PIPELINE_ROUTE_IDS: readonly PipelineRouteId[] = ["A", "B", "C", "D"]
export const ROUTE_STUB_IDS = [
  "motion-route-stub-b",
  "motion-route-stub-c",
  "motion-route-stub-d",
] as const

export type MorphBranchId = "morph-chapter" | "morph-volume" | "morph-setting" | "morph-export"
export const MORPH_BRANCHES: ReadonlyArray<{ id: MorphBranchId; i18nKey: string }> = [
  { id: "morph-chapter", i18nKey: "pipelineMotion.morphChapter" },
  { id: "morph-volume", i18nKey: "pipelineMotion.morphVolume" },
  { id: "morph-setting", i18nKey: "pipelineMotion.morphSetting" },
  { id: "morph-export", i18nKey: "pipelineMotion.morphExport" },
]

export type PipelineMotionMode = "LIVE" | "SNAPSHOT" | "REPLAY" | "DEMO"

/** 管线动态节点到模块接线泳道 ID 的反向映射（供 G4 双向跳转）。 */
export const PIPELINE_TO_HEATMAP_STAGE: Readonly<Record<string, string>> = {
  goal: "bootstrap",
  evidence: "director",
  outline: "outline",
  "chapter-plan": "plan",
  "knowledge-base": "knowledge",
  "model-router": "agent",
  draft: "draft",
  "self-gate": "gate",
  review: "review",
  "review-gate": "review",
  revise: "draft",
  ingest: "accept",
  deliver: "deliver",
  reflow: "memory",
  retrospective: "review",
}

const EMPTY_INPUT: PipelineMotionInput = { events: [], traceEntries: [] }
const DEMO_TS = "2026-10-19T00:00:00.000Z"

/** 内置示例事件流（取证→生成→审稿门返修→v2通过→入库→回流）。 */
export function buildDemoEvents(): RunEvent[] {
  let seq = 0
  const ev = (kind: RunEvent["kind"], extra?: Partial<RunEvent>): RunEvent =>
    ({ seq: seq++, eventId: `demo:${seq}`, ts: DEMO_TS, actor: "system", kind, ...extra }) as RunEvent
  return [
    ev("retrieval"),
    ev("generate"),
    ev("gate-run", { actor: "system", payload: { gate: "consistency", pass: false } }),
    ev("retry"),
    ev("generate"),
    ev("gate-run", { actor: "system", payload: { gate: "consistency", pass: true } }),
    ev("accept"),
    ev("stage"),
  ]
}

export interface UsePipelineReplayOptions {
  readonly projection?: PipelineMotionProjection
  readonly input?: PipelineMotionInput
  readonly chapterId: number | null
  readonly authoritativeOnly: boolean
  readonly isLivePolling?: boolean
}

export function usePipelineReplay({
  projection,
  input,
  chapterId,
  authoritativeOnly,
  isLivePolling = false,
}: UsePipelineReplayOptions) {
  const [replaying, setReplaying] = useState(false)
  const [frame, setFrame] = useState(0)
  const [demoMode, setDemoMode] = useState(false)
  const [finished, setFinished] = useState(false)
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const sourceEvents = useMemo<readonly RunEvent[]>(() => {
    if (projection) return []
    return input?.events && input.events.length > 0 ? input.events : []
  }, [input, projection])

  const replaySourceEvents = useMemo<readonly RunEvent[]>(
    () =>
      sourceEvents.filter((ev) => {
        if (typeof chapterId === "number" && ev.chapterId !== chapterId) return false
        if (authoritativeOnly && ev.kind === "gate-run" && !isAuthoritativeGateRun(ev)) return false
        return true
      }),
    [sourceEvents, chapterId, authoritativeOnly],
  )

  const filteredInput = useMemo<PipelineMotionInput>(
    () => ({
      ...(input ?? EMPTY_INPUT),
      chapterId,
      authoritativeOnly,
    }),
    [input, chapterId, authoritativeOnly],
  )

  const baseResolved = useMemo<PipelineMotionProjection>(
    () => projection ?? projectPipelineMotion(filteredInput),
    [filteredInput, projection],
  )

  const demoEvts = useMemo(() => buildDemoEvents(), [])

  const activeEvents = useMemo(() => {
    if (replaying && !demoMode) return replaySourceEvents.slice(0, frame + 1)
    if (replaying && demoMode) return demoEvts.slice(0, frame + 1)
    return null
  }, [replaying, demoMode, frame, replaySourceEvents, demoEvts])

  const resolved = useMemo<PipelineMotionProjection>(() => {
    if (!replaying || !activeEvents) return baseResolved
    return projectPipelineMotion({
      events: activeEvents,
      traceEntries: input?.traceEntries ?? [],
      chapterId,
      authoritativeOnly,
    })
  }, [replaying, activeEvents, baseResolved, input, chapterId, authoritativeOnly])

  const availableChapterIds = useMemo<readonly number[]>(() => {
    const ids = new Set<number>(baseResolved.chapterIds ?? [])
    for (const ev of sourceEvents) {
      if (typeof ev.chapterId === "number") ids.add(ev.chapterId)
    }
    return [...ids].sort((a, b) => a - b)
  }, [baseResolved.chapterIds, sourceEvents])

  const stopReplay = useCallback(() => {
    if (timerRef.current !== null) {
      clearInterval(timerRef.current)
      timerRef.current = null
    }
    setReplaying(false)
    setDemoMode(false)
    setFrame(0)
    setFinished(false)
  }, [])

  useEffect(() => {
    stopReplay()
  }, [chapterId, authoritativeOnly, stopReplay])

  useEffect(
    () => () => {
      if (timerRef.current !== null) clearInterval(timerRef.current)
    },
    [],
  )

  const toggleReplay = useCallback(() => {
    if (replaying) {
      stopReplay()
      return
    }
    const useDemo = replaySourceEvents.length === 0
    const total = useDemo ? demoEvts.length : replaySourceEvents.length
    /* v8 ignore next -- demoEvents() 恒返回 8 条；replaySourceEvents 非空时 total > 0 */
    if (total === 0) return
    setDemoMode(useDemo)
    setFrame(0)
    setFinished(false)
    setReplaying(true)
    timerRef.current = setInterval(() => {
      setFrame((f) => {
        if (f + 1 >= total) {
          if (timerRef.current !== null) {
            clearInterval(timerRef.current)
            timerRef.current = null
          }
          setFinished(true)
          return f
        }
        return f + 1
      })
    }, 700)
  }, [replaying, replaySourceEvents, demoEvts, stopReplay])

  const showingDemo = replaying && demoMode
  const mode: PipelineMotionMode = showingDemo
    ? "DEMO"
    : replaying
      ? "REPLAY"
      : isLivePolling
        ? "LIVE"
        : "SNAPSHOT"

  return {
    resolved,
    replaying,
    showingDemo,
    finished,
    mode,
    isEmpty: !resolved.checked && !replaying,
    availableChapterIds,
    toggleReplay,
  }
}
