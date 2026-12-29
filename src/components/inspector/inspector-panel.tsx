/**
 * EPIC-004 / ADR-33 / TASK-009: Inspector 实时只读面板。
 *
 * Chat 主链旁渲染的只读查询消费者面板，26 维分块展示 context-engine / session
 * 中间态。S-002 共识：只读、不写、不触 LLM、isStale 期间灰显 + "修复中" 提示。
 *
 * 设计决策（ADR-33）：
 * - 默认收起（不干扰写作，defaultCollapsed）。
 * - 26 维分 6 块：cognition-state / draft / contextPack / scene / review / decision。
 * - isStale 期间灰显 + "修复中" 提示（缓存非实时，防误判为门控）。
 * - queryInspectorState 防抖 ≥500ms（PAT-DC2 防 O(N²) onUpdate 放大）。
 * - inspectorEnabled flag（NovelConfig，默认 true）控制面板启用。
 */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { ChevronDown, PanelRightOpen, RefreshCw, Wrench } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useWikiStore } from "@/stores/wiki-store"
import { queryInspectorState } from "@/lib/novel/tools"
import type { InspectorSnapshot } from "@/lib/novel/tools"
import { formatOperationError } from "@/lib/format-operation-error"
import { WikiReader } from "@/components/editor/wiki-reader"

/** PAT-DC2 防抖阈值（≥500ms，防 O(N²) onUpdate 放大）。 */
const INSPECTOR_DEBOUNCE_MS = 500

interface InspectorPanelProps {
  /** 项目根路径。 */
  projectPath: string
  /** 当前章节标识（用于 scene-breakdown 数据源，EPIC-002 未落地时忽略）。 */
  chapterId: string
  /** 触发刷新的依赖（如草稿内容版本号）；变化时触发防抖刷新。 */
  refreshKey?: string | number
}

interface SectionProps {
  title: string
  defaultOpen?: boolean
  children: ReactNode
}

function Section({ title, defaultOpen = false, children }: SectionProps) {
  const [open, setOpen] = useState(defaultOpen)
  // P3: useId 生成稳定 id 关联 button↔region，让 screen reader 可跳转到展开区。
  const reactId = useId()
  const panelId = `inspector-section-${reactId}`
  return (
    <div className="inspector-section border-b border-border/40 pb-2 mb-2">
      <button
        type="button"
        className="flex w-full items-center gap-1 rounded px-1 -mx-1 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={panelId}
      >
        <ChevronDown
          className={`h-3 w-3 transition-transform duration-150 ${open ? "" : "-rotate-90"}`}
        />
        <span>{title}</span>
      </button>
      {open && (
        <div
          id={panelId}
          role="region"
          aria-label={title}
          className="mt-1 animate-in fade-in slide-in-from-top-1 pl-4 text-xs text-foreground duration-150"
        >
          {children}
        </div>
      )}
    </div>
  )
}

function StatusBadge({ status }: { status: string }) {
  // P2: 用 oklch 语义 token (success/warning/destructive) 替代硬编码 green/red/yellow，
  // 3 主题统一调校。覆盖 DimensionReviewStatus(error|high|medium|low|pass) 与
  // DeepChapterGateVerdict(pending|pass|warning|fail|manual_review) 全枚举，
  // 阻断态(error/fail/high)→destructive / 警告态(warning/medium/manual_review)→warning /
  // 中性态(pending/low)→muted / 通过态(pass)→success，避免阻断项与低优项扁平化为同色。
  // 此前只映射 passed/failed/warning，error→muted 把阻断项降级为中性灰。
  const tone =
    status === "pass" || status === "passed"
      ? "text-success-foreground"
      : status === "fail" || status === "failed" || status === "error" || status === "high"
        ? "text-destructive"
        : status === "warning" || status === "medium" || status === "manual_review"
          ? "text-warning-foreground"
          : "text-muted-foreground" // pending / low / unknown → 中性
  return <span className={`font-mono ${tone}`}>{status}</span>
}

function InspectorCognitionAndContextSections({ snapshot }: { snapshot: InspectorSnapshot }) {
  const { t } = useTranslation()
  return (
    <>
      <Section title={t("novel.inspector.cognitionState")}>
        {snapshot.cognitionState.characters.length === 0 ? (
          <div className="text-muted-foreground">{t("novel.inspector.noCognition")}</div>
        ) : (
          <ul className="space-y-1">
            {snapshot.cognitionState.characters.map((c) => (
              <li key={c.name}>
                <span className="font-medium">{c.name}</span>
                {c.knows.length > 0 && (
                  <div className="pl-2 text-success-foreground">
                    {t("novel.inspector.knows")}
                    {c.knows?.map((item, i) => (
                      <span key={`${item}-${i}`} className="inline-flex items-center px-1.5 py-0.5 rounded text-xs bg-muted text-muted-foreground mr-1 mb-1">{item}</span>
                    ))}
                  </div>
                )}
                {c.doesNotKnow.length > 0 && (
                  <div className="pl-2 text-destructive">
                    {t("novel.inspector.doesNotKnow")}
                    {c.doesNotKnow?.map((item, i) => (
                      <span key={`${item}-${i}`} className="inline-flex items-center px-1.5 py-0.5 rounded text-xs bg-muted text-muted-foreground mr-1 mb-1">{item}</span>
                    ))}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        {snapshot.cognitionState.readerKnows.length > 0 && (
          <div className="mt-1">
            {t("novel.inspector.readerKnows")}
            {snapshot.cognitionState.readerKnows?.map((item, i) => (
              <span key={`${item}-${i}`} className="inline-flex items-center px-1.5 py-0.5 rounded text-xs bg-muted text-muted-foreground mr-1 mb-1">{item}</span>
            ))}
          </div>
        )}
        {snapshot.cognitionState.lastUpdatedChapter !== null && (
          <div className="mt-1 text-muted-foreground">
            {t("novel.inspector.lastUpdatedChapter")}{snapshot.cognitionState.lastUpdatedChapter}
          </div>
        )}
      </Section>

      <Section title={t("novel.inspector.draft")} defaultOpen>
        <div>{t("novel.inspector.draftId")}{snapshot.draft.draftId || "—"}</div>
        <div>{t("novel.inspector.status")}<StatusBadge status={snapshot.draft.draftStatus} /></div>
        <div className="truncate" title={snapshot.draft.filePath || undefined}>
          {t("novel.inspector.filePath")}{snapshot.draft.filePath || "—"}
        </div>
        <div>{t("novel.inspector.updated")}{snapshot.draft.updatedAt || "—"}</div>
        {snapshot.draft.contentPreview && (
          <details className="mt-1">
            <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
              {t("novel.inspector.preview", { n: snapshot.draft.contentPreview.length })}
            </summary>
            <div className="mt-1 max-h-60 overflow-auto break-words rounded bg-muted/40 p-1">
              <WikiReader body={snapshot.draft.contentPreview} />
            </div>
          </details>
        )}
      </Section>

      <Section title={t("novel.inspector.contextPack")}>
        {snapshot.contextPack.characterCount === 0 ? (
          <div className="text-muted-foreground">{t("novel.inspector.noCognition")}</div>
        ) : (
          <div>{snapshot.contextPack.cognitionSummary}</div>
        )}
        <div>{t("novel.inspector.characterCount")}{snapshot.contextPack.characterCount}</div>
        <div>{t("novel.inspector.readerKnowsCount")}{snapshot.contextPack.readerKnowsCount}</div>
      </Section>

      <Section title={t("novel.inspector.scene")}>
        <div>{t("novel.inspector.sceneCount")}{snapshot.scene.sceneCount}</div>
        {snapshot.scene.sceneTitles.length > 0 && (
          <ul className="mt-1 list-disc pl-4">
            {snapshot.scene.sceneTitles.map((title, idx) => (
              <li key={`${idx}-${title.slice(0, 16)}`}>{title}</li>
            ))}
          </ul>
        )}
      </Section>
    </>
  )
}

function InspectorReviewAndDecisionSections({ snapshot }: { snapshot: InspectorSnapshot }) {
  const { t } = useTranslation()
  return (
    <>
      <Section title={t("novel.inspector.review")}>
        {snapshot.review.findings.length === 0 ? (
          <div className="text-muted-foreground">{t("novel.inspector.noReviewFindings")}</div>
        ) : (
          <ul className="space-y-1">
            {snapshot.review.findings.map((f) => (
              <li key={f.dimensionKey}>
                <div className="flex items-center gap-1">
                  <span className="font-medium">{f.dimensionLabel}</span>
                  <span className="font-mono text-xs">{f.score}/100</span>
                  <StatusBadge status={f.status} />
                </div>
                {f.summary && <div className="pl-2 text-muted-foreground">{f.summary}</div>}
                {f.messages.length > 0 && (
                  <ul className="pl-4 list-disc">
                    {f.messages.slice(0, 5).map((msg, idx) => (
                      <li key={`${idx}-${msg.slice(0, 16)}`} className="text-xs">{msg}</li>
                    ))}
                    {f.messages.length > 5 && (
                      <li className="text-xs text-muted-foreground">
                        {t("novel.inspector.moreMessages", { n: f.messages.length - 5 })}
                      </li>
                    )}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        )}
        {snapshot.review.reviewedAt && (
          <div className="mt-1 text-muted-foreground">{t("novel.inspector.cachedAt")}{snapshot.review.reviewedAt}</div>
        )}
        {snapshot.deAiSlopHits.length > 0 ? (
          <div className="mt-1">
            <div className="font-medium">{t("novel.inspector.deAiSlopHits")}</div>
            <ul className="pl-4 list-disc">
              {snapshot.deAiSlopHits.slice(0, 10).map((hit) => (
                <li key={hit.word} className="text-xs">{hit.word} ×{hit.count}</li>
              ))}
              {snapshot.deAiSlopHits.length > 10 && (
                <li className="text-xs text-muted-foreground">
                  {t("novel.inspector.moreSlop", { n: snapshot.deAiSlopHits.length - 10 })}
                </li>
              )}
            </ul>
          </div>
        ) : (
          <div className="mt-1 text-success-foreground">{t("novel.inspector.noSlop")}</div>
        )}
      </Section>

      <Section title={t("novel.inspector.decision")}>
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-1">
            {t("novel.inspector.consistency")}<StatusBadge status={snapshot.decision.consistency.status} />
            <span className="text-muted-foreground">/</span>
            <StatusBadge status={snapshot.decision.consistency.verdict} />
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {t("novel.inspector.antiAi", "Anti-AI：")}<StatusBadge status={snapshot.decision.anti_ai.status} />
            <span className="text-muted-foreground">/</span>
            <StatusBadge status={snapshot.decision.anti_ai.verdict} />
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {t("novel.inspector.quality")}<StatusBadge status={snapshot.decision.quality.status} />
            <span className="text-muted-foreground">/</span>
            <StatusBadge status={snapshot.decision.quality.verdict} />
          </div>
          <div className="mt-1 flex items-center gap-1 rounded bg-muted/40 px-1 py-0.5 font-medium">
            {t("novel.inspector.overall")}<StatusBadge status={snapshot.decision.overall} />
          </div>
        </div>
      </Section>
    </>
  )
}

export function InspectorPanel({ projectPath, chapterId, refreshKey }: InspectorPanelProps) {
  const { t } = useTranslation()
  const inspectorEnabled = useWikiStore((s) => s.novelConfig.inspectorEnabled)
  const [snapshot, setSnapshot] = useState<InspectorSnapshot | null>(null)
  const [collapsed, setCollapsed] = useState(true)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const requestSeqRef = useRef(0)

  // #165.5: 切换项目时立即作废在途请求并清空旧快照，防止跨书残留
  useEffect(() => {
    requestSeqRef.current += 1
    if (debounceTimer.current) {
      clearTimeout(debounceTimer.current)
      debounceTimer.current = null
    }
    setSnapshot(null)
    setError(null)
    setLoading(false)
  }, [projectPath])

  const fetchSnapshot = useCallback(async () => {
    if (!projectPath) return
    const seq = ++requestSeqRef.current
    setLoading(true)
    setError(null)
    try {
      const next = await queryInspectorState(projectPath, chapterId)
      if (requestSeqRef.current !== seq) return
      setSnapshot(next)
    } catch (err) {
      if (requestSeqRef.current !== seq) return
      setError(formatOperationError(t, err))
    } finally {
      if (requestSeqRef.current === seq) {
        setLoading(false)
      }
    }
  }, [projectPath, chapterId, t])

  useEffect(() => {
    if (!inspectorEnabled || collapsed) return
    if (debounceTimer.current) clearTimeout(debounceTimer.current)
    debounceTimer.current = setTimeout(() => { void fetchSnapshot() }, INSPECTOR_DEBOUNCE_MS)
    return () => { clearTimeout(debounceTimer.current!) }
  }, [inspectorEnabled, collapsed, fetchSnapshot, refreshKey])

  if (!inspectorEnabled) return null

  if (collapsed) {
    return (
      <div className="inspector-panel-collapsed flex items-center gap-1 border-b border-border/40 px-2 py-1">
        <Button variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={() => setCollapsed(false)} aria-expanded={false} aria-label={t("novel.inspector.expand")}>
          <PanelRightOpen className="h-3 w-3 mr-1" />
          {t("novel.inspector.title")}
        </Button>
      </div>
    )
  }

  const isStale = snapshot?.isStale === true
  const isRefreshing = snapshot !== null && loading

  return (
    <div
      className={`inspector-panel border-b border-border/40 px-2 py-2 ${isStale ? "bg-muted/40 saturate-0 border-dashed" : ""} ${isRefreshing ? "stale-refreshing" : ""}`}
      data-stale={isStale ? "true" : "false"}
      data-refreshing={isRefreshing ? "true" : "false"}
    >
      <div className="flex items-center justify-between mb-2">
        <Button variant="ghost" size="sm" className="h-6 px-2 text-xs font-medium" onClick={() => setCollapsed(true)} aria-expanded={true} aria-label={t("novel.inspector.collapse")}>
          <PanelRightOpen className="h-3 w-3 mr-1 rotate-180" />
          {t("novel.inspector.title")}
        </Button>
        <Button variant="ghost" size="sm" className="h-6 w-6 p-0" onClick={() => void fetchSnapshot()} disabled={loading} aria-label={t("novel.inspector.refresh")}>
          <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
        </Button>
      </div>
      {isRefreshing && (
        <div role="status" aria-live="polite" data-testid="inspector-refreshing" className="mb-2 flex items-center gap-1 rounded bg-muted/40 px-2 py-1 text-xs text-muted-foreground">
          <RefreshCw className="h-3 w-3 animate-spin" aria-hidden="true" />
          <span>{t("novel.inspector.refreshing")}</span>
        </div>
      )}
      {isStale && (
        <div role="status" aria-live="polite" className="mb-2 flex items-center gap-1 rounded bg-warning/10 px-2 py-1 text-xs text-warning-foreground">
          <Wrench className="h-3 w-3" />
          <span>{t("novel.inspector.staleHint")}</span>
        </div>
      )}
      {error && (
        <div role="alert" className="mb-2 flex items-center justify-between gap-1 rounded bg-destructive/10 px-2 py-1 text-xs text-destructive">
          <span>{error}</span>
          <Button variant="ghost" size="sm" className="h-5 px-1 text-xs text-destructive hover:text-destructive" onClick={() => void fetchSnapshot()} disabled={loading} aria-label={t("novel.inspector.retry")}>
            <RefreshCw className="h-3 w-3" />
          </Button>
        </div>
      )}
      {!snapshot && !loading && !error && (
        <div className="text-xs text-muted-foreground py-2">{t("novel.inspector.noData")}</div>
      )}
      {!snapshot && loading && (
        <div className="space-y-2 py-2" aria-hidden="true">
          <div className="h-3 w-full animate-pulse rounded bg-muted/60" />
          <div className="h-3 w-3/4 animate-pulse rounded bg-muted/60" />
          <div className="h-3 w-5/6 animate-pulse rounded bg-muted/60" />
          <span className="sr-only" role="status" aria-live="polite">{t("novel.inspector.loading")}</span>
        </div>
      )}
      {snapshot && (
        <>
          <InspectorCognitionAndContextSections snapshot={snapshot} />
          <InspectorReviewAndDecisionSections snapshot={snapshot} />
        </>
      )}
    </div>
  )
}
