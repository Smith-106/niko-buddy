import { lazy, Suspense, useEffect, useRef, useState } from "react"
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from "@/components/ui/dialog"
import { useTranslation } from "react-i18next"
import { getActiveLocale } from "@/i18n"
import { readFile } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { extractTimelineModeFromFrontmatter, findChapterFileByNumber, listSnapshotHistory, loadSnapshot, restoreSnapshotHistory, syncSnapshotToMemory, sampleTruthFoldDrift, emitTruthFoldDriftAlarm } from "@/lib/novel/chapter"
import type { ChapterSnapshot, SnapshotHistoryEntry, SnapshotTimelineMode } from "@/lib/novel/chapter"
import { WikiReader } from "@/components/editor/wiki-reader"
import { logger, toErrorMessage } from "@/lib/utils"
import { requestConfirm } from "@/lib/confirm-dialog"

const LazyMonacoDiffEditor = lazy(() =>
  import("./monaco-diff-editor").then((m) => ({
    default: m.MonacoDiffEditor,
  })),
)

interface SnapshotViewerProps {
  projectPath: string
  chapterNumber: number
  onClose: () => void
}

function listToText(items: string[] | undefined): string {
  return (items ?? []).join("\n")
}

function textToList(value: string): string[] {
  return value
    .split("\n")
    .map((item) => item.trim())
    .filter(Boolean)
}

function updateListField(snapshot: ChapterSnapshot, key: keyof ChapterSnapshot, value: string): ChapterSnapshot {
  return { ...snapshot, [key]: textToList(value) }
}

function updateTextField(snapshot: ChapterSnapshot, key: keyof ChapterSnapshot, value: string): ChapterSnapshot {
  return { ...snapshot, [key]: value }
}

function formatSyncTime(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString(getActiveLocale(), { hour12: false })
}

// P2-IMP-08：保存成功且采样到未同步记忆类时，触发 IMP-06 告警通道（logger.warn +
// .novel/telemetry/drift-<ts>.jsonl，GOV-OBS-01 不静默降级）。fire-and-forget：
// 采样/告警失败由通道内部兜底，不阻断 UI。
async function triggerTruthFoldDriftAlarm(projectPath: string): Promise<void> {
  const sample = await sampleTruthFoldDrift(projectPath)
  await emitTruthFoldDriftAlarm(projectPath, sample)
}

function Section({ title, items }: { title: string; items: string[] }) {
  if (!items || items.length === 0) return null
  return (
    <div className="mb-3">
      <h4 className="mb-1 text-sm font-semibold text-foreground">{title}</h4>
      <ul className="list-inside list-disc space-y-0.5">
        {items.map((item, i) => (
          <li key={`snapshot-${item.slice(0, 32)}-${i}`} className="text-sm text-muted-foreground">{item}</li>
        ))}
      </ul>
    </div>
  )
}

function TextSection({ title, content }: { title: string; content: string }) {
  if (!content) return null
  return (
    <div className="mb-3">
      <h4 className="mb-1 text-sm font-semibold text-foreground">{title}</h4>
      <WikiReader body={content} />
    </div>
  )
}

function EditableTextSection({ title, value, onChange }: { title: string; value: string; onChange: (value: string) => void }) {
  return (
    <div className="mb-3">
      <h4 className="mb-1 text-sm font-semibold text-foreground">{title}</h4>
      <textarea
        aria-label={title}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="min-h-[90px] w-full rounded border border-border bg-background px-2 py-1.5 text-sm text-foreground outline-none focus:border-ring"
      />
    </div>
  )
}

function EditableListSection({ title, value, onChange }: { title: string; value: string[]; onChange: (value: string) => void }) {
  const { t } = useTranslation()
  return (
    <div className="mb-3">
      <h4 className="mb-1 text-sm font-semibold text-foreground">{title}</h4>
      <textarea
        aria-label={title}
        value={listToText(value)}
        onChange={(event) => onChange(event.target.value)}
        placeholder={t("novel.snapshot.lineHint")}
        className="min-h-[86px] w-full rounded border border-border bg-background px-2 py-1.5 text-sm text-foreground outline-none focus:border-ring"
      />
    </div>
  )
}

// P2-IMP-12 (M3a)：POV 人工声明输入（零新增 LLM 提取——用户显式声明本章视角角色，
// 保存进 ChapterSnapshot.povCharacter，供 resolveChapterPovCharacter 解析）。
function EditablePovSection({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const { t } = useTranslation()
  return (
    <div className="mb-3">
      <h4 className="mb-1 text-sm font-semibold text-foreground">{t("novel.snapshot.povOptional")}</h4>
      <input
        type="text"
        aria-label={t("novel.snapshot.povOptional")}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={t("novel.snapshot.povPlaceholder")}
        className="w-full rounded border border-border bg-background px-2 py-1.5 text-sm text-foreground outline-none focus:border-ring"
      />
      <p className="mt-1 text-xs text-muted-foreground">
        {t("components.novelD.snapshotViewer.povHelpText")}
      </p>
    </div>
  )
}

// TASK-303 历史版本对比：单行历史版本条目，含「对比当前版本」与「恢复」操作。
export interface HistoryEntryRowProps {
  entry: SnapshotHistoryEntry
  disabled: boolean
  restoring: boolean
  onCompare: () => void
  onRestore: () => void
}

export function HistoryEntryRow({ entry, disabled, restoring, onCompare, onRestore }: HistoryEntryRowProps) {
  const { t } = useTranslation()
  return (
    <div className="flex items-center justify-between gap-2 rounded border border-border bg-background px-2 py-1.5">
      <span className="truncate text-xs text-muted-foreground">{entry.createdAt}</span>
      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          onClick={onCompare}
          disabled={disabled}
          title={t("novel.snapshot.compareHint")}
          className="rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t("novel.snapshot.compareCurrent")}
        </button>
        <button
          type="button"
          onClick={onRestore}
          disabled={disabled}
          className="rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
        >
          {restoring
            ? t("components.novelD.snapshotViewer.restoring")
            : t("components.novelD.snapshotViewer.restore")}
        </button>
      </div>
    </div>
  )
}

// TASK-303 版本对比模态：只读 MonacoDiffEditor 展示 历史(original) ↔ 当前(modified) 的 JSON diff。
export interface SnapshotDiffModalProps {
  open: boolean
  original: string
  modified: string
  onClose: () => void
}

export function SnapshotDiffModal({ open, original, modified, onClose }: SnapshotDiffModalProps) {
  const { t } = useTranslation()
  // TASK-LE-5 (ISS-20260715-001): 已迁移至 Base UI Dialog（@base-ui/react/dialog）。
  // 与外层 SnapshotViewer 叠层：Escape/遮罩点击只作用于顶层（Base UI Dialog
  // 栈语义），不再需要手写的 stopPropagation / Escape 分流。
  if (!open) return null
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        aria-modal={true}
        tabIndex={-1}
        overlayProps={{ className: "z-[60] bg-black/40" }}
        className="z-[60] flex max-h-[80vh] w-[calc(100%-2rem)] max-w-[860px] sm:max-w-[860px] flex-col gap-0 overflow-hidden rounded-lg border border-border bg-background p-0 elevation-3 outline-none"
      >
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <DialogTitle render={<h3 className="text-lg font-semibold text-foreground" />}>
            {t("novel.snapshot.compareCurrent")}
          </DialogTitle>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("novel.snapshot.closeCompare")}
            className="rounded p-1 text-muted-foreground hover:bg-accent"
          >
            <svg className="h-4 w-4" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
        </div>
        <div className="flex-1 overflow-auto px-4 py-4">
          <Suspense
            fallback={
              <div
                data-testid="snapshot-diff-monaco-loading"
                className="flex h-[520px] items-center justify-center rounded-md border border-border/70 bg-muted/20 text-sm text-muted-foreground"
              >
                {t("common.loading")}
              </div>
            }
          >
            <LazyMonacoDiffEditor
              original={original}
              modified={modified}
              language="json"
              readOnly
              height={520}
            />
          </Suspense>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function SnapshotReadOnlyBody({ data }: { data: ChapterSnapshot }) {
  const { t } = useTranslation()
  return (
    <div className="space-y-2">
      <TextSection title={t("novel.snapshot.summary")} content={data.summary} />
      {data.povCharacter ? <TextSection title={t("novel.snapshot.pov")} content={data.povCharacter} /> : null}
      <Section title={t("novel.snapshot.characters")} items={data.characters} />
      <Section title={t("novel.snapshot.locations")} items={data.locations} />
      <Section title={t("novel.snapshot.organizations")} items={data.organizations} />
      <Section title={t("novel.snapshot.items")} items={data.items} />
      <Section title={t("novel.snapshot.events")} items={data.events} />
      <Section title={t("novel.snapshot.characterStateChanges")} items={data.characterStateChanges} />
      <Section title={t("novel.snapshot.relationshipChanges")} items={data.relationshipChanges} />
      <Section title={t("novel.snapshot.knowledgeChanges")} items={data.knowledgeChanges} />
      <Section title={t("novel.snapshot.foreshadowingChanges")} items={data.foreshadowingChanges} />
      <Section title={t("novel.snapshot.newCanonFacts")} items={data.newCanonFacts} />
      <Section title={t("novel.snapshot.timelineEvents")} items={data.timelineEvents} />
      <Section title={t("novel.snapshot.conflicts")} items={data.conflicts} />
      <TextSection title={t("novel.snapshot.endingHook")} content={data.endingHook} />
      <Section title={t("novel.snapshot.graphNodes")} items={data.graphNodes} />
      <Section title={t("novel.snapshot.graphRelationEdges")} items={data.graphEdges} />
    </div>
  )
}

function SnapshotEditorBody({
  data,
  patchDraft,
}: {
  data: ChapterSnapshot
  patchDraft: (updater: (current: ChapterSnapshot) => ChapterSnapshot) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="space-y-2">
      <EditableTextSection title={t("novel.snapshot.summary")} value={data.summary} onChange={(value) => patchDraft((c) => updateTextField(c, "summary", value))} />
      <EditablePovSection value={data.povCharacter ?? ""} onChange={(value) => patchDraft((c) => updateTextField(c, "povCharacter", value))} />
      <EditableListSection title={t("novel.snapshot.characters")} value={data.characters} onChange={(value) => patchDraft((c) => updateListField(c, "characters", value))} />
      <EditableListSection title={t("novel.snapshot.locations")} value={data.locations} onChange={(value) => patchDraft((c) => updateListField(c, "locations", value))} />
      <EditableListSection title={t("novel.snapshot.organizations")} value={data.organizations} onChange={(value) => patchDraft((c) => updateListField(c, "organizations", value))} />
      <EditableListSection title={t("novel.snapshot.items")} value={data.items} onChange={(value) => patchDraft((c) => updateListField(c, "items", value))} />
      <EditableListSection title={t("novel.snapshot.events")} value={data.events} onChange={(value) => patchDraft((c) => updateListField(c, "events", value))} />
      <EditableListSection title={t("novel.snapshot.characterStateChanges")} value={data.characterStateChanges} onChange={(value) => patchDraft((c) => updateListField(c, "characterStateChanges", value))} />
      <EditableListSection title={t("novel.snapshot.relationshipChanges")} value={data.relationshipChanges} onChange={(value) => patchDraft((c) => updateListField(c, "relationshipChanges", value))} />
      <EditableListSection title={t("novel.snapshot.knowledgeChanges")} value={data.knowledgeChanges} onChange={(value) => patchDraft((c) => updateListField(c, "knowledgeChanges", value))} />
      <EditableListSection title={t("novel.snapshot.foreshadowingChanges")} value={data.foreshadowingChanges} onChange={(value) => patchDraft((c) => updateListField(c, "foreshadowingChanges", value))} />
      <EditableListSection title={t("novel.snapshot.newCanonFacts")} value={data.newCanonFacts} onChange={(value) => patchDraft((c) => updateListField(c, "newCanonFacts", value))} />
      <EditableListSection title={t("novel.snapshot.timelineEvents")} value={data.timelineEvents} onChange={(value) => patchDraft((c) => updateListField(c, "timelineEvents", value))} />
      <EditableListSection title={t("novel.snapshot.conflicts")} value={data.conflicts} onChange={(value) => patchDraft((c) => updateListField(c, "conflicts", value))} />
      <EditableTextSection title={t("novel.snapshot.endingHook")} value={data.endingHook} onChange={(value) => patchDraft((c) => updateTextField(c, "endingHook", value))} />
      <EditableListSection title={t("novel.snapshot.graphNodes")} value={data.graphNodes} onChange={(value) => patchDraft((c) => updateListField(c, "graphNodes", value))} />
      <EditableListSection title={t("novel.snapshot.graphRelationEdges")} value={data.graphEdges} onChange={(value) => patchDraft((c) => updateListField(c, "graphEdges", value))} />
    </div>
  )
}

function SnapshotViewerHeader({
  chapterNumber, snapshot, loading, saveMessage, editing, draft, saving, restoring,
  onToggleHistory, onSave, onCancelEdit, onStartEdit, onClose,
}: {
  chapterNumber: number
  snapshot: ChapterSnapshot | null
  loading: boolean
  saveMessage: string
  editing: boolean
  draft: ChapterSnapshot | null
  saving: boolean
  restoring: boolean
  onToggleHistory: () => void
  onSave: (draft: ChapterSnapshot) => void
  onCancelEdit: () => void
  onStartEdit: (snapshot: ChapterSnapshot) => void
  onClose: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="flex items-center justify-between border-b border-border px-4 py-3">
      <div className="min-w-0">
        <DialogTitle render={<h3 className="text-lg font-semibold text-foreground" />}>
          {chapterNumber < 0 && snapshot?.chapterTitle
            ? t("components.novelD.snapshotViewer.titleWithName", { title: snapshot.chapterTitle })
            : t("novel.snapshot.title", { number: chapterNumber })}
        </DialogTitle>
        {snapshot && !loading ? (
          <p className="mt-1 text-xs text-muted-foreground">
            {snapshot.memorySyncedAt
              ? t("novel.snapshot.memorySyncedAt", { time: formatSyncTime(snapshot.memorySyncedAt) })
              : t("novel.snapshot.notSynced")}
          </p>
        ) : null}
        {saveMessage ? <p className="mt-1 text-xs text-muted-foreground">{saveMessage}</p> : null}
      </div>
      <div className="flex items-center gap-2">
        {snapshot && !loading ? (
          <button
            type="button" onClick={onToggleHistory} disabled={saving || restoring}
            title={t("novel.snapshot.historyHint")}
            className="rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t("novel.snapshot.history")}
          </button>
        ) : null}
        {snapshot && !loading ? (
          editing && draft ? (
            <>
              <button
                type="button" onClick={() => onSave(draft)} disabled={saving}
                className="rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
              >
                {saving
                  ? t("components.novelD.snapshotViewer.saving")
                  : t("components.novelD.snapshotViewer.save")}
              </button>
              <button
                type="button" onClick={onCancelEdit} disabled={saving}
                className="rounded border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t("components.novelD.snapshotViewer.cancel")}
              </button>
            </>
          ) : (
            <button
              type="button" onClick={() => onStartEdit(snapshot)}
              className="rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent"
            >
              {t("components.novelD.snapshotViewer.edit")}
            </button>
          )
        ) : null}
        <button onClick={onClose} aria-label={t("novel.snapshot.close")} className="rounded p-1 text-muted-foreground hover:bg-accent">
          <svg className="h-4 w-4" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      </div>
    </div>
  )
}

function SnapshotHistorySection({
  history, restoring, saving, onCompare, onRestore,
}: {
  history: SnapshotHistoryEntry[]
  restoring: boolean
  saving: boolean
  onCompare: (entry: SnapshotHistoryEntry) => void
  onRestore: (entry: SnapshotHistoryEntry) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="mb-4 rounded-md border border-border bg-muted/30 px-3 py-2">
      <div className="mb-2 text-sm font-medium text-foreground">{t("novel.snapshot.history")}</div>
      {history.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t("novel.snapshot.noHistory")}</p>
      ) : (
        <div className="space-y-2">
          {history.map((entry) => (
            <HistoryEntryRow
              key={entry.fileName} entry={entry} disabled={restoring || saving} restoring={restoring}
              onCompare={() => onCompare(entry)} onRestore={() => onRestore(entry)}
            />
          ))}
        </div>
      )}
    </div>
  )
}

function SnapshotViewerContent({
  loading, snapshot, editing, draft, showHistory, history, restoring, saving,
  patchDraft, onCompare, onRestore,
}: {
  loading: boolean
  snapshot: ChapterSnapshot | null
  editing: boolean
  draft: ChapterSnapshot | null
  showHistory: boolean
  history: SnapshotHistoryEntry[]
  restoring: boolean
  saving: boolean
  patchDraft: (updater: (current: ChapterSnapshot) => ChapterSnapshot) => void
  onCompare: (entry: SnapshotHistoryEntry) => void
  onRestore: (entry: SnapshotHistoryEntry) => void
}) {
  const { t } = useTranslation()
  const [showJson, setShowJson] = useState(false)
  return (
    <div className="flex-1 overflow-auto px-4 py-4">
      {loading ? (
        <p className="text-sm text-muted-foreground">{t("novel.snapshot.loading")}</p>
      ) : !snapshot ? (
        <p className="text-sm text-muted-foreground">{t("novel.snapshot.noSnapshot")}</p>
      ) : (
        <>
          <div className="mb-4 rounded-md border border-warning/45 bg-warning/15 px-3 py-2 text-sm text-warning-foreground">
            {t("components.novelD.snapshotViewer.memoryWarningBanner")}
          </div>
          {showHistory ? (
            <SnapshotHistorySection
              history={history} restoring={restoring} saving={saving}
              onCompare={onCompare} onRestore={onRestore}
            />
          ) : null}
          {editing && draft ? <SnapshotEditorBody data={draft} patchDraft={patchDraft} /> : <SnapshotReadOnlyBody data={snapshot} />}
          <div className="border-t border-border pt-2">
            <button onClick={() => setShowJson(!showJson)} className="text-xs text-muted-foreground hover:text-foreground">
              {showJson ? "▲ " : "▼ "}{t("novel.snapshot.jsonDetails")}
            </button>
            {showJson && (
              <pre className="mt-2 max-h-[200px] overflow-auto whitespace-pre-wrap rounded bg-muted p-2 text-xs text-muted-foreground">
                {JSON.stringify(editing && draft ? draft : snapshot, null, 2)}
              </pre>
            )}
          </div>
        </>
      )}
    </div>
  )
}

async function resolveSnapshotTimelineModeForSave(
  projectPath: string,
  chapterNumber: number,
  targetDraft: ChapterSnapshot,
): Promise<SnapshotTimelineMode | undefined> {
  // #208.2：透传双时间轴 timelineMode（优先快照自身字段，兜底读取对应章节 frontmatter），防止手动保存回忆/番外快照穿透主线头态。
  if (targetDraft.timelineMode) return targetDraft.timelineMode
  try {
    const chapterPath = await findChapterFileByNumber(projectPath, chapterNumber)
    if (!chapterPath) return undefined
    const chapterContent = await readFile(chapterPath)
    const { frontmatter } = parseFrontmatter(chapterContent)
    return extractTimelineModeFromFrontmatter(frontmatter)
  } catch (err) {
    logger.warn("SnapshotViewer", "failed to resolve chapter timelineMode; falling back to default", {
      chapterNumber,
      error: toErrorMessage(err),
    })
    return undefined
  }
}

function useSnapshotViewerLoader(
  projectPath: string,
  chapterNumber: number,
  onReset: () => void,
) {
  const [snapshot, setSnapshot] = useState<ChapterSnapshot | null>(null)
  const [draft, setDraft] = useState<ChapterSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [history, setHistory] = useState<SnapshotHistoryEntry[]>([])
  const onResetRef = useRef(onReset)
  onResetRef.current = onReset

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    onResetRef.current()
    loadSnapshot(projectPath, chapterNumber)
      .then((data) => { if (!cancelled) { setSnapshot(data); setDraft(data); setLoading(false) } })
      .catch(() => { if (!cancelled) setLoading(false) })
    listSnapshotHistory(projectPath, chapterNumber)
      .then((items) => { if (!cancelled) setHistory(items) })
      .catch(() => { if (!cancelled) setHistory([]) })
    return () => { cancelled = true }
  }, [projectPath, chapterNumber])

  return { snapshot, setSnapshot, draft, setDraft, loading, history, setHistory }
}

export function SnapshotViewer({ projectPath, chapterNumber, onClose }: SnapshotViewerProps) {
  const { t } = useTranslation()
  const [editing, setEditing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [showHistory, setShowHistory] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const [saveMessage, setSaveMessage] = useState("")
  const [diffState, setDiffState] = useState<{ open: boolean; original: string }>({ open: false, original: "" })

  const { snapshot, setSnapshot, draft, setDraft, loading, history, setHistory } = useSnapshotViewerLoader(
    projectPath,
    chapterNumber,
    () => { setEditing(false); setSaveMessage("") },
  )

  const previouslyFocusedRef = useRef<HTMLElement | null>(null)
  if (previouslyFocusedRef.current === null && typeof document !== "undefined") {
    previouslyFocusedRef.current = document.activeElement as HTMLElement | null
  }
  useEffect(() => () => { previouslyFocusedRef.current?.focus() }, [])

  const refreshHistory = async () => setHistory(await listSnapshotHistory(projectPath, chapterNumber))
  const startEditing = (target: ChapterSnapshot) => { setDraft(target); setEditing(true); setSaveMessage("") }
  const cancelEditing = () => { setDraft(snapshot); setEditing(false); setSaveMessage("") }

  const saveEditing = async (targetDraft: ChapterSnapshot) => {
    setSaving(true)
    setSaveMessage("")
    try {
      const resolvedTimelineMode = await resolveSnapshotTimelineModeForSave(projectPath, chapterNumber, targetDraft)
      const syncDraft: ChapterSnapshot =
        resolvedTimelineMode && !targetDraft.timelineMode
          ? { ...targetDraft, timelineMode: resolvedTimelineMode }
          : targetDraft
      const result = resolvedTimelineMode
        ? await syncSnapshotToMemory(projectPath, syncDraft, undefined, { timelineMode: resolvedTimelineMode })
        : await syncSnapshotToMemory(projectPath, syncDraft)
      const driftSuspected = result.driftSuspected ?? []
      const updatedSnapshot = { ...syncDraft, memorySyncedAt: result.memorySyncedAt }
      await refreshHistory()
      setSnapshot(updatedSnapshot)
      setDraft(updatedSnapshot)
      setEditing(false)
      const successMessage = t("novel.snapshot.syncMemorySuccess", { count: result.writtenEntityPaths.length })
      setSaveMessage(
        driftSuspected.length > 0
          ? t("components.novelD.snapshotViewer.syncDriftWarning", { message: successMessage, count: driftSuspected.length })
          : successMessage,
      )
      if (driftSuspected.length > 0) void triggerTruthFoldDriftAlarm(projectPath)
    } catch (err) {
      setSaveMessage(t("components.novelD.snapshotViewer.saveFailed", { message: toErrorMessage(err) }))
    } finally {
      setSaving(false)
    }
  }

  const restoreHistory = async (entry: SnapshotHistoryEntry) => {
    if (!(await requestConfirm(t("components.novelD.snapshotViewer.restoreConfirm")))) return
    setRestoring(true)
    setSaveMessage("")
    try {
      const restored = await restoreSnapshotHistory(projectPath, chapterNumber, entry.fileName)
      setSnapshot(restored)
      setDraft(restored)
      setEditing(false)
      await refreshHistory()
      setSaveMessage(t("components.novelD.snapshotViewer.restoreSuccess"))
    } catch (err) {
      setSaveMessage(t("components.novelD.snapshotViewer.restoreFailed", { message: toErrorMessage(err) }))
    } finally { setRestoring(false) }
  }

  const compareHistory = async (entry: SnapshotHistoryEntry) => {
    setSaveMessage("")
    try {
      const raw = await readFile(entry.path)
      setDiffState({ open: true, original: JSON.stringify(JSON.parse(raw), null, 2) })
    } catch (err) {
      setSaveMessage(t("components.novelD.snapshotViewer.compareFailed", { message: toErrorMessage(err) }))
    }
  }

  const patchDraft = (updater: (current: ChapterSnapshot) => ChapterSnapshot) => {
    setDraft((current) => updater(current!))
  }

  return (
    <>
      <Dialog
        open
        modal={!diffState.open}
        onOpenChange={(next, eventDetails) => {
          if (!next) {
            if (diffState.open) {
              eventDetails.cancel()
              return
            }
            onClose()
          }
        }}
      >
        <DialogContent
          showCloseButton={false}
          aria-describedby={undefined}
          aria-modal={!diffState.open || undefined}
          tabIndex={-1}
          overlayProps={{ className: "bg-black/40" }}
          className="flex max-h-[80vh] w-[min(720px,calc(100vw-2rem))] max-w-[720px] sm:max-w-[720px] flex-col gap-0 overflow-hidden rounded-lg border border-border bg-background p-0 elevation-3 outline-none"
        >
          <SnapshotViewerHeader
            chapterNumber={chapterNumber} snapshot={snapshot} loading={loading} saveMessage={saveMessage}
            editing={editing} draft={draft} saving={saving} restoring={restoring}
            onToggleHistory={() => setShowHistory((v) => !v)} onSave={(d) => void saveEditing(d)}
            onCancelEdit={cancelEditing} onStartEdit={startEditing} onClose={onClose}
          />
          <SnapshotViewerContent
            loading={loading} snapshot={snapshot} editing={editing} draft={draft}
            showHistory={showHistory} history={history} restoring={restoring} saving={saving}
            patchDraft={patchDraft}
            onCompare={(entry) => void compareHistory(entry)}
            onRestore={(entry) => void restoreHistory(entry)}
          />
        </DialogContent>
      </Dialog>
      <SnapshotDiffModal
        open={diffState.open} original={diffState.original}
        modified={snapshot ? JSON.stringify(snapshot, null, 2) : ""}
        onClose={() => setDiffState((value) => ({ ...value, open: false }))}
      />
    </>
  )
}
