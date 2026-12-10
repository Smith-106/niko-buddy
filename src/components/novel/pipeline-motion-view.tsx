// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * pipeline-motion-view.tsx — 「管线动态」视图（只读接线层）。
 *
 * 只做一件事：只读装载运行事件账本（run-events.jsonl）与主控轨迹快照，
 * 交给 PipelineMotionPanel 做纯投影渲染。本视图不写任何文件。
 *
 * 失败口径：装载失败保留旧数据并显式报错（不弹空、不重试刷屏）；
 * 轮询间隔 10 秒，读到新事件才重渲染（投影层是纯函数，同输入同输出）。
 */

import { useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { createFsRunEventLedgerStoreDeps, loadRunEventLedgerStore, loadTraceSnapshot } from "@/lib/novel"
import type { TraceEntry } from "@/lib/novel/control-plane"
import type { RunEvent, RunEventLedgerStoreDeps } from "@/lib/novel/pipeline"

import { PipelineMotionPanel } from "./pipeline-motion-panel"
import { DevToolsHeader } from "./devtools-header"
import { useModuleHeatStore } from "@/stores/module-heat-store"
import { useWikiStore } from "@/stores/wiki-store"
import { toErrorMessage } from "@/lib/utils"

export interface PipelineMotionViewProps {
  /** 项目磁盘路径（content-area 传 project.path，不是 UUID；UUID 读不到账本）。 */
  readonly projectPath: string
  /** 显式注入账本（测试；优先于磁盘装载）。 */
  readonly ledgerEvents?: readonly RunEvent[] | null
  /** 显式注入轨迹条目（测试；优先于磁盘装载）。 */
  readonly traceEntries?: readonly TraceEntry[] | null
  /** deps 注入（jsdom 测试；缺省生产 deps）。 */
  readonly deps?: RunEventLedgerStoreDeps
  /** 轮询间隔毫秒（测试可调小；预设 10 秒）。 */
  readonly pollMs?: number
  /** 嵌入主控时的紧凑模式（隐藏重复头部提示等）。 */
  readonly embedded?: boolean
}

const DEFAULT_POLL_MS = 10_000

export function PipelineMotionView({
  projectPath,
  ledgerEvents,
  traceEntries,
  deps,
  pollMs = DEFAULT_POLL_MS,
  embedded = false,
}: PipelineMotionViewProps) {
  const { t } = useTranslation()
  const focusStage = useModuleHeatStore((s) => s.focusStage)
  const setFocusStage = useModuleHeatStore((s) => s.setFocusStage)
  const [events, setEvents] = useState<readonly RunEvent[] | null>(ledgerEvents ?? null)
  const [entries, setEntries] = useState<readonly TraceEntry[] | null>(traceEntries ?? null)
  const [ready, setReady] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [refreshTick, setRefreshTick] = useState(0)
  const hasDataRef = useRef(false)
  const failStreakRef = useRef(0)
  const traceEntriesRef = useRef(traceEntries)
  traceEntriesRef.current = traceEntries
  const prevSourceKeyRef = useRef<string | null>(null)

  useEffect(() => {
    if (traceEntries !== undefined) setEntries(traceEntries)
  }, [traceEntries])

  useEffect(() => {
    if (ledgerEvents !== undefined) {
      prevSourceKeyRef.current = "fixed"
      setEvents(ledgerEvents)
      if (traceEntriesRef.current !== undefined) setEntries(traceEntriesRef.current)
      setLoadError(null)
      setReady(true)
      return
    }
    if (!projectPath) {
      prevSourceKeyRef.current = ""
      setEvents(null)
      setEntries(traceEntriesRef.current ?? null)
      setLoadError(null)
      setReady(true)
      return
    }
    const sourceKey = `poll:${projectPath}`
    if (prevSourceKeyRef.current !== sourceKey) {
      prevSourceKeyRef.current = sourceKey
      setEvents(null)
      setEntries(traceEntriesRef.current ?? null)
      setLoadError(null)
      setReady(false)
      hasDataRef.current = false
      failStreakRef.current = 0
    }
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const storeDeps = deps ?? createFsRunEventLedgerStoreDeps()
    // 串行轮询：结算后才排下一轮，请求永不重叠（慢读只会推迟下一轮，
    // 不会被超车作废——每轮成功都写入，不存在永久 loading）。
    const tick = async (first: boolean): Promise<void> => {
      /* v8 ignore next -- 台账 pipeline-motion-view.tsx L84：tick 的唯一来源是 L113 的 setTimeout 与 L117 的首次调用；前者在 cleanup（L120）被 clearTimeout，后者在挂载时 cancelled 必为 false。定时器回调开始执行时 cleanup 尚未跑，cancelled 仍为 false，故恒不成立 */
      if (cancelled) return
      try {
        const [ledger, snapshot] = await Promise.all([
          loadRunEventLedgerStore(storeDeps, projectPath),
          loadTraceSnapshot(projectPath),
        ])
        if (cancelled) return
        hasDataRef.current = true
        failStreakRef.current = 0
        setEvents(ledger.events)
        if (traceEntriesRef.current === undefined) {
          setEntries(snapshot?.snapshot?.entries ?? [])
        } else {
          setEntries(traceEntriesRef.current)
        }
        setLoadError(null)
        setReady(true)
      } catch (error) {
        if (cancelled) return
        failStreakRef.current += 1
        const streak = failStreakRef.current
        // 错误文案只在失败已成定局时出现：首轮失败立刻报（空态＋错
        // 误同现）；有旧数据时后续失败只添错误条、不清空管线；首轮悬挂
        // 时无任何失败可报（串行链下后轮尚未开火），保持 loading。
        // 无重叠请求，error 与 loading 不可能并存，也不会有过期错误覆盖新数据。
        if (first || hasDataRef.current || streak >= 2) {
          setLoadError(toErrorMessage(error))
          setReady(true)
        }
      }
      /* v8 ignore next -- 台账 pipeline-motion-view.tsx L112：cancelled 只可能在 await 期间被 cleanup 置真，而 await 之后的 L90/L100 已先行 return；从 L90 到 L112 之间无任何 await，cancelled 不会变化，故恒不成立 */
      if (cancelled) return
      timer = setTimeout(() => {
        void tick(false)
      }, pollMs)
    }
    void tick(!hasDataRef.current)
    return () => {
      cancelled = true
      if (timer !== null) clearTimeout(timer)
    }
  }, [projectPath, ledgerEvents, deps, pollMs, refreshTick])

  const livePolling = ledgerEvents === undefined && Boolean(projectPath)
  const panelInput = useMemo(
    () => ({ events: events ?? [], traceEntries: entries ?? [] }),
    [events, entries],
  )

  return (
    <div
      data-testid="pipeline-motion-view"
      className={embedded ? "h-full w-full min-w-0 space-y-2 overflow-y-auto" : "h-full w-full min-w-0 space-y-2 overflow-y-auto p-4"}
    >
      {!embedded ? (
        <>
          <h1 className="sr-only">{t("pipelineMotion.title", { defaultValue: "管线实时动效" })}</h1>
          <DevToolsHeader active="pipelineMotion" isLivePolling={livePolling} />
        </>
      ) : null}
      {loadError ? (
        <p data-testid="motion-load-error" className="text-xs text-destructive">
          {t("pipelineMotion.loadError")}{loadError}
        </p>
      ) : null}
      {!ready ? (
        <p data-testid="motion-view-loading" className="text-xs text-muted-foreground">
          {t("pipelineMotion.loading")}
        </p>
      ) : (
        <PipelineMotionPanel
          input={panelInput}
          projectPath={projectPath}
          embedded={embedded}
          isLivePolling={livePolling}
          onRefresh={livePolling ? () => setRefreshTick((n) => n + 1) : undefined}
          focusedStage={focusStage}
          onClearFocus={() => setFocusStage(null)}
          onJumpToHeatmap={(atlasStageId) => {
            setFocusStage(atlasStageId)
            useWikiStore.getState().setActiveView("moduleHeatmap")
          }}
        />
      )}
    </div>
  )
}
