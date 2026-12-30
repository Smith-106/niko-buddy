import { useState, useCallback, useEffect, useId } from "react"
import { useTranslation } from "react-i18next"
import { ThumbsUp, ThumbsDown, History, Tag, MessageSquarePlus, ChevronDown, ChevronRight } from "lucide-react"
import { chunkFingerprint } from "@/lib/chunk-fingerprint"
import type {
  AnnotationPolarity,
  ChunkAnnotationHistoryAction,
  ChunkAnnotationStore,
  ChunkAnnotationSummary,
} from "@/lib/novel/context"

export interface HitlAnnotationTarget {
  path: string
  snippet: string
}

export interface UseChunkAnnotationHitlResult {
  store: ChunkAnnotationStore | null
  saving: boolean
  statusMessage: string | null
  getSummary: (target: HitlAnnotationTarget) => ChunkAnnotationSummary | null
  annotateResult: (
    target: HitlAnnotationTarget,
    polarity: AnnotationPolarity,
    options?: { reason?: string; tags?: readonly string[] },
  ) => Promise<void>
  mergeTagAlias: (alias: string, canonical: string) => Promise<void>
}

export function computeSearchResultChunkId(target: HitlAnnotationTarget): string {
  const fingerprintInput = target.snippet.trim() || target.path
  return chunkFingerprint(fingerprintInput)
}

function parseTagInput(raw: string): string[] {
  return raw
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function actionLabelKey(action: ChunkAnnotationHistoryAction): string {
  switch (action) {
    case "polarity_change":
      return "novel.search.hitl.actionPolarity"
    case "revise_reason":
      return "novel.search.hitl.actionReason"
    case "tags_update":
      return "novel.search.hitl.actionTags"
    case "tag_alias_merge":
      return "novel.search.hitl.actionAliasMerge"
    default:
      return "novel.search.hitl.actionCreate"
  }
}

export function useChunkAnnotationHitl(projectPath: string | null): UseChunkAnnotationHitlResult {
  const { t } = useTranslation()
  const [store, setStore] = useState<ChunkAnnotationStore | null>(null)
  const [saving, setSaving] = useState(false)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    if (!projectPath) {
      setStore(null)
      return
    }
    void import("@/lib/novel/context")
      .then(async (mod) => {
        if (typeof mod.loadChunkAnnotations !== "function") return null
        return mod.loadChunkAnnotations(projectPath)
      })
      .then((loaded) => {
        if (!cancelled && loaded) setStore(loaded)
      })
      .catch(() => {
        if (!cancelled) setStore(null)
      })
    return () => {
      cancelled = true
    }
  }, [projectPath])

  const getSummary = useCallback(
    (target: HitlAnnotationTarget): ChunkAnnotationSummary | null => {
      if (!store) return null
      const chunkId = computeSearchResultChunkId(target)
      const matching = store.annotations.filter((a) => a.chunkId === chunkId)
      if (matching.length === 0) return null
      let boost = 0
      const tagSet = new Set<string>()
      const history: ChunkAnnotationSummary["history"] = []
      for (const m of matching) {
        boost += m.weight
        for (const tag of m.tags ?? []) tagSet.add(tag)
        if (m.history && m.history.length > 0) {
          history.push(...m.history)
        } else {
          history.push({
            at: m.createdAt,
            action: "create",
            polarity: m.polarity,
            weight: m.weight,
            ...(m.reason ? { reason: m.reason } : {}),
            ...(m.tags?.length ? { tags: m.tags } : {}),
          })
        }
      }
      const latest = matching[matching.length - 1]
      return {
        chunkId,
        boost: Math.max(-1, Math.min(1, boost)),
        polarity: boost > 0 ? "positive" : boost < 0 ? "negative" : latest?.polarity ?? null,
        reason: latest?.reason ?? latest?.note ?? "",
        tags: [...tagSet],
        history: history.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)),
        latestUpdatedAt: latest?.updatedAt ?? latest?.createdAt,
      }
    },
    [store],
  )

  const annotateResult = useCallback(
    async (
      target: HitlAnnotationTarget,
      polarity: AnnotationPolarity,
      options?: { reason?: string; tags?: readonly string[] },
    ) => {
      if (!projectPath) return
      setSaving(true)
      try {
        const mod = await import("@/lib/novel/context")
        if (
          typeof mod.applyHitlChunkAnnotation !== "function" ||
          typeof mod.saveChunkAnnotations !== "function"
        ) {
          return
        }
        const baseStore =
          store ??
          (typeof mod.loadChunkAnnotations === "function"
            ? await mod.loadChunkAnnotations(projectPath)
            : mod.createEmptyChunkAnnotationStore())
        const chunkId = computeSearchResultChunkId(target)
        const nextStore = mod.applyHitlChunkAnnotation(baseStore, {
          chunkId,
          polarity,
          ...(options?.reason !== undefined ? { reason: options.reason } : {}),
          ...(options?.tags !== undefined ? { tags: options.tags } : {}),
        })
        await mod.saveChunkAnnotations(projectPath, nextStore)
        setStore(nextStore)
        setStatusMessage(null)
      } finally {
        setSaving(false)
      }
    },
    [projectPath, store],
  )

  const mergeTagAlias = useCallback(
    async (alias: string, canonical: string) => {
      if (!projectPath || !alias.trim() || !canonical.trim()) return
      setSaving(true)
      try {
        const mod = await import("@/lib/novel/context")
        if (
          typeof mod.mergeAnnotationTagAliases !== "function" ||
          typeof mod.saveChunkAnnotations !== "function"
        ) {
          return
        }
        const baseStore =
          store ??
          (typeof mod.loadChunkAnnotations === "function"
            ? await mod.loadChunkAnnotations(projectPath)
            : mod.createEmptyChunkAnnotationStore())
        const nextStore = mod.mergeAnnotationTagAliases(baseStore, {
          [alias.trim()]: canonical.trim(),
        })
        await mod.saveChunkAnnotations(projectPath, nextStore)
        setStore(nextStore)
        setStatusMessage(t("novel.search.hitl.aliasMergeSuccess"))
      } finally {
        setSaving(false)
      }
    },
    [projectPath, store, t],
  )

  return {
    store,
    saving,
    statusMessage,
    getSummary,
    annotateResult,
    mergeTagAlias,
  }
}

function SearchHitlReasonEditor({
  initialReason,
  initialTags,
  disabled,
  onCancel,
  onSave,
}: {
  initialReason: string
  initialTags: string
  disabled?: boolean
  onCancel: () => void
  onSave: (reason: string, tags: string[]) => void
}) {
  const { t } = useTranslation()
  const [reasonDraft, setReasonDraft] = useState(initialReason)
  const [tagsDraft, setTagsDraft] = useState(initialTags)

  useEffect(() => {
    setReasonDraft(initialReason)
    setTagsDraft(initialTags)
  }, [initialReason, initialTags])

  return (
    <div className="mt-2 flex flex-col gap-1.5 rounded border bg-muted/30 p-2">
      <input
        type="text"
        value={reasonDraft}
        onChange={(e) => setReasonDraft(e.target.value)}
        placeholder={t("novel.search.hitl.reasonPlaceholder")}
        aria-label={t("novel.search.hitl.reasonPlaceholder")}
        className="w-full rounded border bg-background px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-ring"
      />
      <input
        type="text"
        value={tagsDraft}
        onChange={(e) => setTagsDraft(e.target.value)}
        placeholder={t("novel.search.hitl.tagsPlaceholder")}
        aria-label={t("novel.search.hitl.tagsPlaceholder")}
        className="w-full rounded border bg-background px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-ring"
      />
      <div className="flex items-center justify-end gap-1.5">
        <button
          type="button"
          onClick={onCancel}
          className="rounded border px-2 py-0.5 text-[0.6875rem] text-muted-foreground hover:bg-accent"
        >
          {t("novel.search.hitl.cancel")}
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={() => onSave(reasonDraft, parseTagInput(tagsDraft))}
          className="rounded bg-primary px-2 py-0.5 text-[0.6875rem] font-medium text-primary-foreground hover:bg-primary/90"
        >
          {t("novel.search.hitl.saveAnnotation")}
        </button>
      </div>
    </div>
  )
}

function SearchHitlHistoryLog({
  historyList,
}: {
  historyList: ChunkAnnotationSummary["history"]
}) {
  const { t } = useTranslation()
  return (
    <div className="mt-2 rounded border bg-muted/20 p-2">
      {historyList.length === 0 ? (
        <div className="text-[0.6875rem] text-muted-foreground">
          {t("novel.search.hitl.historyEmpty")}
        </div>
      ) : (
        <ul className="flex flex-col gap-1">
          {historyList.map((entry, idx) => (
            <li
              key={`${entry.at}-${entry.action}-${idx}`}
              className="flex flex-wrap items-center gap-1.5 text-[0.6875rem] text-muted-foreground"
            >
              <span className="font-medium text-foreground">
                {t(actionLabelKey(entry.action))}
              </span>
              {entry.polarity && (
                <span>({entry.polarity === "positive" ? "+1" : "-1"})</span>
              )}
              {entry.reason && <span>· {entry.reason}</span>}
              {entry.tags && entry.tags.length > 0 && (
                <span>[{entry.tags.join(", ")}]</span>
              )}
              {entry.note && <span>· {entry.note}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function SearchHitlPanel({
  controlsPanelId,
  target,
  summary,
  boost,
  disabled,
  onAnnotate,
}: {
  controlsPanelId: string
  target: HitlAnnotationTarget
  summary: ChunkAnnotationSummary | null
  boost: number
  disabled?: boolean
  onAnnotate: (
    target: HitlAnnotationTarget,
    polarity: AnnotationPolarity,
    options?: { reason?: string; tags?: readonly string[] },
  ) => Promise<void> | void
}) {
  const { t } = useTranslation()
  const [editorOpen, setEditorOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)

  const activePolarity: AnnotationPolarity =
    boost < 0 ? "negative" : summary?.polarity ?? "positive"
  const historyList = summary?.history ?? []

  return (
    <div
      id={controlsPanelId}
      role="region"
      aria-label={t("novel.search.hitl.feedbackToggle")}
      data-testid="search-hitl-panel"
      className="mt-1.5"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          disabled={disabled}
          aria-pressed={boost > 0}
          aria-label={t("novel.search.hitl.upvote")}
          title={t("novel.search.hitl.upvote")}
          onClick={() => void onAnnotate(target, "positive")}
          className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 border transition-colors ${
            boost > 0
              ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
              : "text-muted-foreground hover:bg-accent"
          }`}
        >
          <ThumbsUp className="h-3 w-3" />
          <span>+1</span>
        </button>
        <button
          type="button"
          disabled={disabled}
          aria-pressed={boost < 0}
          aria-label={t("novel.search.hitl.downvote")}
          title={t("novel.search.hitl.downvote")}
          onClick={() => void onAnnotate(target, "negative")}
          className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 border transition-colors ${
            boost < 0
              ? "border-rose-500/60 bg-rose-500/15 text-rose-700 dark:text-rose-300"
              : "text-muted-foreground hover:bg-accent"
          }`}
        >
          <ThumbsDown className="h-3 w-3" />
          <span>-1</span>
        </button>

        {boost !== 0 && (
          <span className="rounded bg-muted px-1.5 py-0.5 text-[0.6875rem] font-medium text-foreground">
            {t("novel.search.hitl.boostBadge", {
              score: boost > 0 ? `+${boost}` : `${boost}`,
            })}
          </span>
        )}

        {(summary?.tags ?? []).map((tag) => (
          <span
            key={tag}
            className="inline-flex items-center gap-0.5 rounded-full bg-primary/10 px-2 py-0.5 text-[0.6875rem] text-primary"
          >
            <Tag className="h-2.5 w-2.5" />
            {tag}
          </span>
        ))}

        <button
          type="button"
          onClick={() => setEditorOpen((v) => !v)}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <MessageSquarePlus className="h-3 w-3" />
          <span>{t("novel.search.hitl.editReason")}</span>
        </button>

        <button
          type="button"
          onClick={() => setHistoryOpen((v) => !v)}
          aria-expanded={historyOpen}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {historyOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
          <History className="h-3 w-3" />
          <span>{t("novel.search.hitl.historyToggle", { count: historyList.length })}</span>
        </button>
      </div>

      {summary?.reason && !editorOpen && (
        <div className="mt-1 text-[0.6875rem] text-muted-foreground truncate">
          {summary.reason}
        </div>
      )}

      {editorOpen && (
        <SearchHitlReasonEditor
          initialReason={summary?.reason ?? ""}
          initialTags={(summary?.tags ?? []).join(", ")}
          disabled={disabled}
          onCancel={() => setEditorOpen(false)}
          onSave={(reason, tags) => {
            void onAnnotate(target, activePolarity, { reason, tags })
            setEditorOpen(false)
          }}
        />
      )}

      {historyOpen && <SearchHitlHistoryLog historyList={historyList} />}
    </div>
  )
}

export function SearchHitlControls({
  target,
  summary,
  disabled,
  onAnnotate,
  defaultExpanded = false,
}: {
  target: HitlAnnotationTarget
  summary: ChunkAnnotationSummary | null
  disabled?: boolean
  onAnnotate: (
    target: HitlAnnotationTarget,
    polarity: AnnotationPolarity,
    options?: { reason?: string; tags?: readonly string[] },
  ) => Promise<void> | void
  /** SLIM-30：默认折叠 RAG +1/-1 样本标注条，避免检索卡片常驻工程标注噪音。 */
  defaultExpanded?: boolean
}) {
  const { t } = useTranslation()
  const [controlsOpen, setControlsOpen] = useState(defaultExpanded)
  const controlsPanelId = useId()
  const boost = summary?.boost ?? 0

  return (
    <div className="mt-2 border-t pt-2 text-xs">
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          data-testid="search-hitl-toggle"
          aria-expanded={controlsOpen}
          aria-controls={controlsPanelId}
          onClick={() => setControlsOpen((v) => !v)}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[0.6875rem] text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {controlsOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
          <span>{t("novel.search.hitl.feedbackToggle")}</span>
        </button>

        {!controlsOpen && boost !== 0 && (
          <span className="rounded bg-muted px-1.5 py-0.5 text-[0.6875rem] font-medium text-foreground">
            {t("novel.search.hitl.boostBadge", {
              score: boost > 0 ? `+${boost}` : `${boost}`,
            })}
          </span>
        )}
      </div>

      {controlsOpen && (
        <SearchHitlPanel
          controlsPanelId={controlsPanelId}
          target={target}
          summary={summary}
          boost={boost}
          disabled={disabled}
          onAnnotate={onAnnotate}
        />
      )}
    </div>
  )
}

export function SearchHitlAliasToolbar({
  disabled,
  statusMessage,
  onMergeAlias,
}: {
  disabled?: boolean
  statusMessage?: string | null
  onMergeAlias: (alias: string, canonical: string) => Promise<void> | void
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [aliasInput, setAliasInput] = useState("")
  const [canonicalInput, setCanonicalInput] = useState("")

  return (
    <div className="inline-flex flex-col items-end gap-1">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <Tag className="h-3 w-3" />
        <span>{t("novel.search.hitl.aliasMergeToggle")}</span>
      </button>
      {open && (
        <div className="mt-1 flex flex-wrap items-center gap-1.5 rounded border bg-muted/30 p-1.5">
          <input
            type="text"
            value={aliasInput}
            onChange={(e) => setAliasInput(e.target.value)}
            placeholder={t("novel.search.hitl.aliasFromPlaceholder")}
            aria-label={t("novel.search.hitl.aliasFromPlaceholder")}
            className="w-32 rounded border bg-background px-2 py-0.5 text-xs"
          />
          <input
            type="text"
            value={canonicalInput}
            onChange={(e) => setCanonicalInput(e.target.value)}
            placeholder={t("novel.search.hitl.aliasToPlaceholder")}
            aria-label={t("novel.search.hitl.aliasToPlaceholder")}
            className="w-32 rounded border bg-background px-2 py-0.5 text-xs"
          />
          <button
            type="button"
            disabled={disabled || !aliasInput.trim() || !canonicalInput.trim()}
            onClick={() => {
              void onMergeAlias(aliasInput, canonicalInput)
              setAliasInput("")
              setCanonicalInput("")
            }}
            className="rounded bg-primary px-2 py-0.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {t("novel.search.hitl.aliasMergeAction")}
          </button>
          {statusMessage && (
            <span className="text-[0.6875rem] text-emerald-600 dark:text-emerald-400">
              {statusMessage}
            </span>
          )}
        </div>
      )}
    </div>
  )
}
