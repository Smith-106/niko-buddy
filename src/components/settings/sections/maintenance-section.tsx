import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  Wrench,
  Loader2,
  AlertTriangle,
  CheckCircle2,
  XCircle,
  Trash2,
  RotateCcw,
  Clock,
  HelpCircle,
  ChevronDown,
  ChevronUp,
  BookOpen,
  Users,
  Lightbulb,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { WebhookSection } from "./webhook-section"
import { VectorHealthCard } from "./vector-health-card"
import { useWikiStore } from "@/stores/wiki-store"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { runDuplicateDetection } from "@/lib/dedup-runner"
import { addNotDuplicate } from "@/lib/dedup-storage"
import {
  enqueueMerge,
  cancelTask,
  retryTask,
  getQueue,
  groupKey,
  type DedupTask,
} from "@/lib/dedup-queue"
import type { DuplicateGroup } from "@/lib/dedup"
import { loadDivergenceTrace } from "@/lib/novel/canon"
import { registerProjectResetCallback } from "@/lib/project-reset-registry"
import { toErrorMessage } from "@/lib/utils"

interface GroupUiEntry {
  group: DuplicateGroup
  canonicalSlug: string
  /** Becomes true when the user marks the group as "not duplicates"
   *  in this session — the card transitions to skipped state. */
  skipped: boolean
}

interface MaintenanceScanState {
  projectPath: string | null
  scanning: boolean
  scanError: string | null
  groups: GroupUiEntry[]
  scanCompleted: boolean
}

const emptyScanState: MaintenanceScanState = {
  projectPath: null,
  scanning: false,
  scanError: null,
  groups: [],
  scanCompleted: false,
}

let sharedScanState: MaintenanceScanState = emptyScanState
const scanListeners = new Set<(state: MaintenanceScanState) => void>()

function setSharedScanState(patch: Partial<MaintenanceScanState>): void {
  sharedScanState = { ...sharedScanState, ...patch }
  for (const listener of scanListeners) listener(sharedScanState)
}

registerProjectResetCallback("maintenance-scan-state", () => {
  setSharedScanState(emptyScanState)
})

function subscribeScanState(listener: (state: MaintenanceScanState) => void): () => void {
  scanListeners.add(listener)
  listener(sharedScanState)
  return () => scanListeners.delete(listener)
}

/** Match a card to its task in the queue (if any) by slug-set. */
function findTaskForGroup(
  tasks: readonly DedupTask[],
  slugs: readonly string[],
): DedupTask | undefined {
  const key = groupKey(slugs)
  return tasks.find((t) => groupKey(t.group.slugs) === key)
}

interface DedupQueuePollState {
  tasks: readonly DedupTask[]
  signature: string
}

function computeDedupQueueSignature(tasks: readonly DedupTask[]): string {
  let sig = String(tasks.length)
  for (let i = 0; i < tasks.length; i += 1) {
    const task = tasks[i]
    sig += `;${task.id}|${task.status}|${task.canonicalSlug}|${task.retryCount}|${task.error ?? ""}|${groupKey(task.group.slugs)}`
  }
  return sig
}

function readInitialDedupQueueState(): DedupQueuePollState {
  const raw = getQueue()
  return {
    tasks: raw.length > 0 ? [...raw] : [],
    signature: computeDedupQueueSignature(raw),
  }
}

/** #140.6: 队列为空时自动停止 1 Hz 轮询，有任务或入队触发时才激活轮询，页面隐藏时暂停。 */
function usePolledDedupQueue(): { tasks: readonly DedupTask[]; syncQueue: (opts?: { kickPoll?: boolean }) => void } {
  const [state, setState] = useState<DedupQueuePollState>(readInitialDedupQueueState)
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const mountedRef = useRef(true)

  const stopPolling = useCallback(() => {
    if (intervalRef.current !== null) {
      clearInterval(intervalRef.current)
      intervalRef.current = null
    }
  }, [])

  const syncQueue = useCallback((opts?: { kickPoll?: boolean }) => {
    const raw = getQueue()
    const nextSignature = computeDedupQueueSignature(raw)
    setState((prev) => (prev.signature === nextSignature ? prev : { tasks: [...raw], signature: nextSignature }))
    const hidden = typeof document !== "undefined" && document.hidden
    if (!mountedRef.current || hidden) {
      stopPolling()
      return
    }
    if (raw.length > 0 || opts?.kickPoll) {
      if (intervalRef.current === null) {
        intervalRef.current = setInterval(() => {
          const latest = getQueue()
          const latestSig = computeDedupQueueSignature(latest)
          setState((prev) => (prev.signature === latestSig ? prev : { tasks: [...latest], signature: latestSig }))
          if (latest.length === 0) {
            stopPolling()
          }
        }, 1000)
      }
    } else {
      stopPolling()
    }
  }, [stopPolling])

  useEffect(() => {
    mountedRef.current = true
    const handleVisibilityChange = () => {
      if (typeof document !== "undefined" && document.hidden) {
        stopPolling()
      } else {
        syncQueue()
      }
    }

    syncQueue()
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange)
    }

    return () => {
      mountedRef.current = false
      stopPolling()
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange)
      }
    }
  }, [stopPolling, syncQueue])

  return { tasks: state.tasks, syncQueue }
}

function isMaintenanceProjectActive(targetPath: string, fallbackPath: string | null): boolean {
  const storeProject = typeof useWikiStore.getState === "function" ? useWikiStore.getState()?.project : undefined
  const activePath = storeProject !== undefined ? storeProject?.path : fallbackPath
  return activePath === targetPath && sharedScanState.projectPath === targetPath
}

async function runMaintenanceDuplicateScan(
  targetPath: string,
  llmConfig: ReturnType<typeof useWikiStore.getState>["llmConfig"],
): Promise<void> {
  setSharedScanState({ projectPath: targetPath, scanning: true, scanError: null, groups: [], scanCompleted: false })
  try {
    const detected = await runDuplicateDetection(targetPath, llmConfig)
    if (!isMaintenanceProjectActive(targetPath, targetPath)) return
    setSharedScanState({
      projectPath: targetPath,
      groups: detected.map((g) => ({ group: g, canonicalSlug: g.slugs[0], skipped: false })),
      scanCompleted: true,
    })
  } catch (err) {
    if (!isMaintenanceProjectActive(targetPath, targetPath)) return
    setSharedScanState({ projectPath: targetPath, scanError: toErrorMessage(err) })
  } finally {
    if (isMaintenanceProjectActive(targetPath, targetPath)) {
      setSharedScanState({ projectPath: targetPath, scanning: false })
    }
  }
}

export function MaintenanceSection() {
  const { t } = useTranslation()
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const project = useWikiStore((s) => s.project)

  const [scanState, setScanState] = useState<MaintenanceScanState>(sharedScanState)

  useEffect(() => subscribeScanState(setScanState), [])

  const { tasks, syncQueue } = usePolledDedupQueue()

  const llmReady = hasUsableLlm(llmConfig)
  const projectReady = !!project
  const projectScanState = project && scanState.projectPath === project.path ? scanState : emptyScanState
  const { scanning, scanError, groups, scanCompleted } = projectScanState

  const handleScan = useCallback(async () => {
    await runMaintenanceDuplicateScan(project!.path, llmConfig)
  }, [project, llmConfig])

  const handleCanonicalChange = useCallback(
    (idx: number, slug: string) => {
      if (!project || sharedScanState.projectPath !== project.path) return
      setSharedScanState({
        groups: sharedScanState.groups.map((g, i) => (i === idx ? { ...g, canonicalSlug: slug } : g)),
      })
    },
    [project],
  )

  const handleEnqueueClick = useCallback((entry: GroupUiEntry) => {
    const projectId = project!.id
    void (async () => {
      try {
        await enqueueMerge(projectId, entry.group, entry.canonicalSlug)
        syncQueue({ kickPoll: true })
      } catch (err) {
        console.error("[Maintenance] enqueue failed:", err)
      }
    })()
  }, [project, syncQueue])

  const handleCancelClick = useCallback((taskId: string) => {
    void (async () => {
      await cancelTask(taskId)
      syncQueue()
    })()
  }, [syncQueue])

  const handleRetryClick = useCallback((taskId: string) => {
    void (async () => {
      await retryTask(taskId)
      syncQueue({ kickPoll: true })
    })()
  }, [syncQueue])

  const handleNotDuplicateClick = useCallback((idx: number) => {
    const projectPath = project!.path
    if (sharedScanState.projectPath !== projectPath) return
    const entry = sharedScanState.groups[idx]
    if (!entry) return
    void (async () => {
      try {
        await addNotDuplicate(projectPath, entry.group.slugs)
        if (!isMaintenanceProjectActive(projectPath, projectPath)) return
        setSharedScanState({
          groups: sharedScanState.groups.map((g, i) => (i === idx ? { ...g, skipped: true } : g)),
        })
      } catch (err) {
        console.error("[Maintenance] addNotDuplicate failed:", err)
      }
    })()
  }, [project])

  // Drive each card's status from the queue.
  // - Card not in queue + not skipped → idle, can merge / dismiss
  // - Task pending → "Queued (N ahead)"
  // - Task processing → "Merging…"
  // - Task gone (after success) → "Merged" (queue removes done tasks
  //     immediately, so we only know it succeeded if we observed it
  //     in-flight before. Track that with a session-local set.)
  // - Task failed → show error + retry / delete.
  const [recentlyMergedKeys, setRecentlyMergedKeys] = useState<Set<string>>(
    () => new Set(),
  )
  const lastSeenTaskKeysRef = useRef<Set<string> | null>(null)
  const groupsRef = useRef(groups)
  useEffect(() => { groupsRef.current = groups }, [groups])

  useEffect(() => {
    // 检测离开队列的迁移；ref 推进置于 updater 之外，避免 StrictMode 双调丢状态。
    const currentKeys = new Set(tasks.map((t) => groupKey(t.group.slugs)))
    const lastSeen = lastSeenTaskKeysRef.current
    lastSeenTaskKeysRef.current = currentKeys
    const completedKeys: string[] = []
    for (const g of groupsRef.current) {
      const k = groupKey(g.group.slugs)
      if ((lastSeen?.has(k) ?? false) && !currentKeys.has(k)) completedKeys.push(k)
    }
    if (completedKeys.length === 0) return
    setRecentlyMergedKeys((prev) => {
      const missing = completedKeys.filter((k) => !prev.has(k))
      if (missing.length === 0) return prev
      const next = new Set(prev)
      for (const k of missing) next.add(k)
      return next
    })
  }, [tasks])

  // Pending position helper: "queued (N ahead)" — count pending tasks
  // before this one in arrival order.
  const pendingPositionByTaskId = useMemo(() => {
    const positions = new Map<string, number>()
    let position = 0
    for (const t of tasks) {
      if (t.status === "pending") {
        positions.set(t.id, position)
        position++
      }
    }
    return positions
  }, [tasks])

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold">
          {t("settings.sections.maintenance.title")}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t("settings.sections.maintenance.description")}
        </p>
      </div>

      {/* 65 号 G2: Webhook 守护配置（形态轴 F6 消费侧） */}
      <WebhookSection />

      {/* 控制面第一波：向量库健康度与手动运维（count/reconcile/compaction/dropLegacy） */}
      <VectorHealthCard />

      <div className="space-y-3 rounded-lg border border-border/60 bg-muted/20 p-4">
        <div className="flex items-center gap-2">
          <Wrench className="h-4 w-4 shrink-0 text-muted-foreground" />
          <h3 className="text-sm font-semibold">
            {t("settings.sections.maintenance.dedup.title")}
          </h3>
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {t("settings.sections.maintenance.dedup.description")}
        </p>

        {/* 小说写作场景详细说明 */}
        <NovelScenarioHelp />

        {/* 55 号设计 W2-2: divergence trace 审计读视图 */}
        <DivergenceTraceViewer />

        {!projectReady && (
          <p className="text-xs text-warning-foreground">
            {t("settings.sections.maintenance.noProject")}
          </p>
        )}
        {projectReady && !llmReady && (
          <p className="text-xs text-warning-foreground">
            {t("settings.sections.maintenance.noLlm")}
          </p>
        )}

        <Button
          onClick={() => void handleScan()}
          disabled={scanning || !projectReady || !llmReady}
        >
          {scanning ? (
            <>
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
              {t("settings.sections.maintenance.dedup.scanning")}
            </>
          ) : (
            t("settings.sections.maintenance.dedup.scanButton")
          )}
        </Button>

        {scanError && (
          <div className="flex items-start gap-1.5 rounded border border-destructive/40 bg-destructive/5 px-2 py-1.5 text-xs text-destructive">
            <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <div>{scanError}</div>
          </div>
        )}

        {scanCompleted && groups.length === 0 && !scanError && (
          <div className="flex items-start gap-1.5 rounded border border-success/40 bg-success/5 px-2 py-1.5 text-xs text-success-foreground">
            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <div>
              {t("settings.sections.maintenance.dedup.noneFound")}
            </div>
          </div>
        )}
      </div>

      <QueueOrphanList
        tasks={tasks}
        groups={groups}
        onCancel={handleCancelClick}
        onRetry={handleRetryClick}
        pendingPositionByTaskId={pendingPositionByTaskId}
      />

      {groups.map((entry, idx) => {
        const task = findTaskForGroup(tasks, entry.group.slugs)
        const merged = recentlyMergedKeys.has(groupKey(entry.group.slugs))
        const pendingPosition = task && task.status === "pending"
          ? pendingPositionByTaskId.get(task.id)!
          : 0
        return (
          <DuplicateGroupCard
            key={entry.group.slugs.join(",")}
            index={idx}
            entry={entry}
            task={task}
            merged={merged}
            pendingPosition={pendingPosition}
            onCanonicalChange={handleCanonicalChange}
            onEnqueue={handleEnqueueClick}
            onCancel={handleCancelClick}
            onRetry={handleRetryClick}
            onNotDuplicate={handleNotDuplicateClick}
          />
        )
      })}
    </div>
  )
}

// --- helpers ---------------------------------------------------------------

interface QueueOrphanListProps {
  tasks: readonly DedupTask[]
  groups: GroupUiEntry[]
  onCancel: (taskId: string) => void
  onRetry: (taskId: string) => void
  pendingPositionByTaskId: Map<string, number>
}

/**
 * Render queued tasks that don't have a matching card on screen. This
 * happens after the user closes the Maintenance pane and re-opens it,
 * or after an app restart with pending tasks: those tasks are real
 * but the user hasn't re-scanned, so without this list they'd be
 * invisible.
 */
const QueueOrphanList = memo(function QueueOrphanList({
  tasks,
  groups,
  onCancel,
  onRetry,
  pendingPositionByTaskId,
}: QueueOrphanListProps) {
  const { t } = useTranslation()
  const orphans = useMemo(() => {
    const groupKeys = new Set(groups.map((g) => groupKey(g.group.slugs)))
    return tasks.filter((t) => !groupKeys.has(groupKey(t.group.slugs)))
  }, [groups, tasks])

  if (orphans.length === 0) return null

  return (
    <div className="space-y-2 rounded-lg border border-border/60 bg-muted/10 p-4">
      <div className="flex items-center gap-2">
        <Clock className="h-4 w-4 shrink-0 text-muted-foreground" />
        <h3 className="text-sm font-semibold">
          {t("settings.sections.maintenance.dedup.queueTitle")}
        </h3>
      </div>
      <p className="text-xs text-muted-foreground">
        {t("settings.sections.maintenance.dedup.queueDescription")}
      </p>
      {orphans.map((task) => (
        <div
          key={task.id}
          className="flex flex-wrap items-center gap-2 rounded border border-border/40 bg-background px-3 py-2 text-xs"
        >
          <code className="font-mono">{task.group.slugs.join(" + ")}</code>
          <span className="text-muted-foreground">
            →{" "}
            <code className="font-mono">{task.canonicalSlug}</code>
          </span>
          <span className="ml-auto inline-flex items-center gap-1">
            <TaskStatusChip
              task={task}
              pendingPosition={pendingPositionByTaskId.get(task.id) ?? 0}
            />
            {task.status === "failed" && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => onRetry(task.id)}
              >
                <RotateCcw className="h-3.5 w-3.5 shrink-0" />
                {t("settings.sections.maintenance.dedup.retry")}
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={() => onCancel(task.id)}>
              <Trash2 className="h-3.5 w-3.5 shrink-0" />
              {t("settings.sections.maintenance.dedup.delete")}
            </Button>
          </span>
          {task.error && task.status === "failed" && (
            <div className="basis-full rounded border border-destructive/40 bg-destructive/5 px-2 py-1 text-destructive">
              {task.error}
            </div>
          )}
        </div>
      ))}
    </div>
  )
})

interface ChipProps {
  task: DedupTask
  pendingPosition: number
}

const TaskStatusChip = memo(function TaskStatusChip({ task, pendingPosition }: ChipProps) {
  const { t } = useTranslation()
  if (task.status === "processing") {
    return (
      <span className="inline-flex items-center gap-1 rounded bg-warning/15 px-1.5 py-0.5 text-xs font-semibold uppercase text-warning-foreground">
        <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
        {t("settings.sections.maintenance.dedup.merging")}
      </span>
    )
  }
  if (task.status === "pending") {
    if (pendingPosition === 0) {
      return (
        <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-xs font-semibold uppercase text-muted-foreground">
          {t("settings.sections.maintenance.dedup.queued")}
        </span>
      )
    }
    return (
      <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-xs font-semibold uppercase text-muted-foreground">
        {t("settings.sections.maintenance.dedup.queuedAhead", { n: pendingPosition })}
      </span>
    )
  }
  if (task.status === "failed") {
    return (
      <span className="inline-flex items-center gap-1 rounded bg-destructive/15 px-1.5 py-0.5 text-xs font-semibold uppercase text-destructive">
        <AlertTriangle className="h-3 w-3 shrink-0" />
        {t("settings.sections.maintenance.dedup.failed", { retries: task.retryCount })}
      </span>
    )
  }
  return null
})

interface CardProps {
  index: number
  entry: GroupUiEntry
  task: DedupTask | undefined
  merged: boolean
  pendingPosition: number
  onCanonicalChange: (index: number, slug: string) => void
  onEnqueue: (entry: GroupUiEntry) => void
  onCancel: (taskId: string) => void
  onRetry: (taskId: string) => void
  onNotDuplicate: (index: number) => void
}

const DuplicateGroupCard = memo(function DuplicateGroupCard({
  index,
  entry,
  task,
  merged,
  pendingPosition,
  onCanonicalChange,
  onEnqueue,
  onCancel,
  onRetry,
  onNotDuplicate,
}: CardProps) {
  const { t } = useTranslation()
  const canonicalLabelId = useId()
  const { group, canonicalSlug, skipped } = entry

  const inFlight = !!task && (task.status === "pending" || task.status === "processing")
  const failed = !!task && task.status === "failed"
  const finished = merged || skipped

  const confidenceClass =
    group.confidence === "high"
      ? "bg-success/15 text-success-foreground"
      : group.confidence === "medium"
        ? "bg-warning/15 text-warning-foreground"
        : "bg-muted text-muted-foreground"

  return (
    <div
      className={`space-y-3 rounded-lg border px-4 py-3 ${
        finished ? "border-dashed border-border/60 bg-muted/30" : "border-border bg-background"
      }`}
    >
      <div className="flex items-center gap-2">
        <span className={`rounded px-1.5 py-0.5 text-xs font-semibold uppercase ${confidenceClass}`}>
          {group.confidence}
        </span>
        <span className="text-xs text-muted-foreground">
          {t("settings.sections.maintenance.dedup.candidates", { n: group.slugs.length })}
        </span>
        {merged && (
          <span className="ml-auto inline-flex items-center gap-1 text-xs text-success-foreground">
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            {t("settings.sections.maintenance.dedup.merged")}
          </span>
        )}
        {skipped && (
          <span className="ml-auto inline-flex items-center gap-1 text-xs text-muted-foreground">
            {t("settings.sections.maintenance.dedup.skipped")}
          </span>
        )}
        {task && !finished && (
          <span className="ml-auto">
            <TaskStatusChip task={task} pendingPosition={pendingPosition} />
          </span>
        )}
      </div>

      {group.reason && (
        <div className="text-xs italic leading-relaxed text-muted-foreground">{group.reason}</div>
      )}

      {!finished && (
        <>
          <div role="radiogroup" aria-labelledby={canonicalLabelId} className="space-y-1.5">
            <span id={canonicalLabelId} className="block text-xs leading-none font-medium">
              {t("settings.sections.maintenance.dedup.canonicalLabel")}
            </span>
            {group.slugs.map((slug) => (
              <label
                key={slug}
                className="flex min-h-6 cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-sm hover:bg-accent"
              >
                <input
                  type="radio"
                  name={`canonical-${group.slugs.join(",")}`}
                  checked={canonicalSlug === slug}
                  onChange={() => onCanonicalChange(index, slug)}
                  disabled={inFlight}
                />
                <code className="font-mono text-xs">{slug}</code>
              </label>
            ))}
          </div>

          <div className="flex flex-wrap gap-2">
            {!task && (
              <>
                <Button size="sm" onClick={() => onEnqueue(entry)}>
                  {t("settings.sections.maintenance.dedup.mergeButton", { slug: canonicalSlug })}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => onNotDuplicate(index)}>
                  {t("settings.sections.maintenance.dedup.notDuplicates")}
                </Button>
              </>
            )}
            {inFlight && task && (
              <Button size="sm" variant="ghost" onClick={() => onCancel(task.id)}>
                <Trash2 className="h-3.5 w-3.5 shrink-0" />
                {t("settings.sections.maintenance.dedup.cancel")}
              </Button>
            )}
            {failed && task && (
              <>
                <Button size="sm" onClick={() => onRetry(task.id)}>
                  <RotateCcw className="h-3.5 w-3.5 shrink-0" />
                  {t("settings.sections.maintenance.dedup.retry")}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => onCancel(task.id)}>
                  <Trash2 className="h-3.5 w-3.5 shrink-0" />
                  {t("settings.sections.maintenance.dedup.delete")}
                </Button>
              </>
            )}
          </div>
        </>
      )}

      {failed && task?.error && (
        <div className="flex items-start gap-1.5 rounded border border-destructive/40 bg-destructive/5 px-2 py-1.5 text-xs text-destructive">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <div>{task.error}</div>
        </div>
      )}
    </div>
  )
})

// ─── 55 号设计 W2-2 (54⑤ 收尾): divergence trace 审计读视图 ───────────────────

const DivergenceTraceViewer = memo(function DivergenceTraceViewer() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const projectPath = project?.path ?? null
  const [open, setOpen] = useState(false)
  const [trace, setTrace] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const loadSeqRef = useRef(0)

  // #126.6a: 切换项目时重置 trace 与加载态，防止旧书审计日志残留或迟到回填
  useEffect(() => {
    loadSeqRef.current += 1
    setTrace(null)
    setLoading(false)
    setOpen(false)
  }, [projectPath])

  const handleToggle = useCallback(async () => {
    if (!open) {
      setOpen(true)
      if (projectPath && trace === null) {
        const seq = ++loadSeqRef.current
        setLoading(true)
        try {
          const loaded = await loadDivergenceTrace(projectPath)
          if (seq === loadSeqRef.current) setTrace(loaded)
        } finally {
          if (seq === loadSeqRef.current) setLoading(false)
        }
      }
    } else {
      setOpen(false)
    }
  }, [open, projectPath, trace])

  return (
    <div className="rounded-md border border-border/40 bg-background/60">
      <button
        type="button"
        onClick={handleToggle}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
      >
        <Clock className="h-3.5 w-3.5 shrink-0" />
        <span className="flex-1">
          {t("settings.sections.maintenance.divergenceTraceTitle")}
        </span>
        {open ? (
          <ChevronUp className="h-3.5 w-3.5 shrink-0" />
        ) : (
          <ChevronDown className="h-3.5 w-3.5 shrink-0" />
        )}
      </button>
      {open && (
        <div className="border-t border-border/40 px-3 py-3">
          {loading ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
          ) : trace ? (
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded bg-muted/40 p-2 font-mono text-xs leading-relaxed text-muted-foreground">
              {trace}
            </pre>
          ) : (
            <p className="text-xs text-muted-foreground">
              {t("settings.sections.maintenance.divergenceTraceEmpty")}
            </p>
          )}
        </div>
      )}
    </div>
  )
})

// ─── 小说写作场景详细说明 ───────────────────────────────────────────────────────

const NovelScenarioHelp = memo(function NovelScenarioHelp() {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)

  return (
    <div className="rounded-md border border-border/40 bg-background/60">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
      >
        <HelpCircle className="h-3.5 w-3.5 shrink-0" />
        <span className="flex-1">
          {t("settings.sections.maintenance.dedup.novelHelpTitle")}
        </span>
        {open ? (
          <ChevronUp className="h-3.5 w-3.5 shrink-0" />
        ) : (
          <ChevronDown className="h-3.5 w-3.5 shrink-0" />
        )}
      </button>
      {open && (
        <div className="space-y-3 border-t border-border/40 px-3 py-3 text-xs leading-relaxed text-muted-foreground">
          <p>
            {t("settings.sections.maintenance.dedup.novelHelpIntro")}
          </p>

          <div className="space-y-2">
            <div className="flex items-start gap-2">
              <Users className="mt-0.5 h-3.5 w-3.5 shrink-0 text-foreground" />
              <div>
                <div className="font-medium text-foreground">
                  {t("settings.sections.maintenance.dedup.novelHelpExample1Title")}
                </div>
                <p>
                  {t("settings.sections.maintenance.dedup.novelHelpExample1")}
                </p>
              </div>
            </div>

            <div className="flex items-start gap-2">
              <BookOpen className="mt-0.5 h-3.5 w-3.5 shrink-0 text-foreground" />
              <div>
                <div className="font-medium text-foreground">
                  {t("settings.sections.maintenance.dedup.novelHelpExample2Title")}
                </div>
                <p>
                  {t("settings.sections.maintenance.dedup.novelHelpExample2")}
                </p>
              </div>
            </div>

            <div className="flex items-start gap-2">
              <Lightbulb className="mt-0.5 h-3.5 w-3.5 shrink-0 text-foreground" />
              <div>
                <div className="font-medium text-foreground">
                  {t("settings.sections.maintenance.dedup.novelHelpHowTitle")}
                </div>
                <ul className="list-disc space-y-0.5 pl-4">
                  <li>
                    {t("settings.sections.maintenance.dedup.novelHelpHow1")}
                  </li>
                  <li>
                    {t("settings.sections.maintenance.dedup.novelHelpHow2")}
                  </li>
                  <li>
                    {t("settings.sections.maintenance.dedup.novelHelpHow3")}
                  </li>
                </ul>
              </div>
            </div>
          </div>

          <p className="pt-1 text-xs text-muted-foreground">
            {t("settings.sections.maintenance.dedup.novelHelpTip")}
          </p>
        </div>
      )}
    </div>
  )
})
