// Canon 编辑器 —— 合并实现（T18a 只读版 + T29b 写路径校正版，裁决：双实现合一）。
//
// 职责：
//   - 浏览模式（默认）：接 canon_query_batch 渲染只读事实表（CanonFactTable），
//     提供 known_by / valid_at_chapter / edge_kinds 过滤（下推到 IPC）+
//     服务端分页（offset/limit + total，v2.8 P1-2，PaginationControls）；
//   - 校正模式（入口=浏览模式「校正」按钮，退出=「返回浏览」）：复用同一 IPC 缝合点，
//     渲染事实边列表 + 认知轴校正面板（known_by 白名单 fail-closed + 时态不变量守卫
//     + 保存态），保存走 canon_supersede_edges，成功后自动重新 query 刷新边列表。
//
// 硬约束：
//   - 只读版不含任何写入/编辑控件（写路径全部收敛到校正模式）；
//   - POV 防泄密 known_by 白名单校验 fail-closed 必须保留（白名单空 = 禁止一切增补）；
//   - 导出名与 props 不变（导航域 agent 挂载此组件）：CanonEditor / CanonEditorProps。
//
// IPC 缝合点：canon-editor-client.ts（浏览查询）与 @/commands/canon（校正查写），
// 与只读版共享同一后端命令，无新增 Rust 面。

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { BookOpen, Database } from "lucide-react"
import type { TFunction } from "i18next"
import { useTranslation } from "react-i18next"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { canonQueryBatch, canonSupersedeEdges } from "@/commands/canon"
import { CanonFactTable } from "./canon-fact-table"
import { CanonFactsKnownByPanel } from "./canon-facts-known-by-panel"
import { CanonRevisionViewer } from "./canon-revision-viewer"
import { BookRulesPanel } from "./book-rules-panel"
import { buildFilter, parseChapterInput } from "./canon-editor-client"
import { useCanonWorldTarget, type CanonEditorMode, type CanonWorldTargetBanner } from "./use-canon-world-target"
import { EntityRenameDialog } from "@/components/novel/entity-rename-dialog"
import { PaginationControls } from "@/components/ui/pagination"
import { requestConfirm } from "@/lib/confirm-dialog"
import {
  EDGE_KIND_LABELS,
  type CanonEdge,
  type CanonEdgeFilter,
  type EdgeKind,
} from "./canon-types"
import type { RawCanonEdge } from "@/lib/novel/canon"

const EDGE_KIND_OPTIONS = Object.entries(EDGE_KIND_LABELS) as Array<[EdgeKind, string]>

function resolveEdgeKindLabel(kind: string, t: (key: string) => string): string {
  const key = EDGE_KIND_LABELS[kind as EdgeKind]
  return key ? t(key) : kind
}

/** 服务端分页页大小（offset/limit 载荷，v2.8 P1-2；不引新依赖）。 */
const PAGE_SIZE = 100

import { buildSupersedeRequestForCorrection, validateKnownByCorrection, validateRevealedAtCorrection, type CorrectionViolation } from "./canon-correction"

export {
  buildSupersedeRequestForCorrection,
  computeCorrectionDigest,
  makeCorrectionId,
  validateKnownByCorrection,
  validateRevealedAtCorrection,
} from "./canon-correction"
export type {
  CanonSupersedeRequest,
  CanonSupersedeResponse,
  CorrectionViolation,
  CorrectionViolationCode,
  CorrectionValidation,
} from "./canon-correction"

type EditorMode = CanonEditorMode

// ============================================================================
// 子组件：筛选条（浏览 / 校正两模式共用）
// ============================================================================

interface FilterBarProps {
  knownBy: string
  validAtChapter: string
  edgeKind: EdgeKind | "all"
  filterDirty: boolean
  loading: boolean
  onKnownBy: (v: string) => void
  onValidAtChapter: (v: string) => void
  onEdgeKind: (v: EdgeKind | "all") => void
  onApply: () => void
  onReset: () => void
  onRefresh: () => void
}

function FilterBar({
  knownBy,
  validAtChapter,
  edgeKind,
  filterDirty,
  loading,
  onKnownBy,
  onValidAtChapter,
  onEdgeKind,
  onApply,
  onReset,
  onRefresh,
}: FilterBarProps) {
  const { t } = useTranslation()
  return (
    <section
      className="rounded-lg border bg-card p-4 elevation-1"
      aria-label={t("canon.filter")}
    >
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-sm" htmlFor="canon-filter-known-by-input">
          <span className="text-xs text-muted-foreground">{t("canon.filterKnownBy")}</span>
          <input
            id="canon-filter-known-by-input"
            type="text"
            className="h-8 min-w-48 rounded-md border bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-ring"
            placeholder={t("canon.filterPlaceholder")}
            value={knownBy}
            onChange={(e) => onKnownBy(e.target.value)}
            data-testid="canon-filter-known-by"
          />
        </label>
        <label className="flex flex-col gap-1 text-sm" htmlFor="canon-filter-valid-at-chapter-input">
          <span className="text-xs text-muted-foreground">{t("canon.filterValidAtChapter")}</span>
          <input
            id="canon-filter-valid-at-chapter-input"
            type="number"
            className="h-8 w-28 rounded-md border bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-ring"
            placeholder={t("canon.chapterNumberPlaceholder")}
            value={validAtChapter}
            onChange={(e) => onValidAtChapter(e.target.value)}
            data-testid="canon-filter-valid-at-chapter"
          />
        </label>
        <label className="flex flex-col gap-1 text-sm" htmlFor="canon-filter-edge-kind-select">
          <span className="text-xs text-muted-foreground">{t("canon.filterEdgeKind")}</span>
          <select
            id="canon-filter-edge-kind-select"
            className="h-8 rounded-md border bg-background px-2 text-sm outline-none focus:ring-2 focus:ring-ring"
            value={edgeKind}
            onChange={(e) => onEdgeKind(e.target.value as EdgeKind | "all")}
            data-testid="canon-filter-edge-kind"
          >
            <option value="all">{t("canon.allEdgeKinds")}</option>
            {EDGE_KIND_OPTIONS.map(([kind, labelKey]) => (
              <option key={kind} value={kind}>
                {t(labelKey)}
              </option>
            ))}
          </select>
        </label>
        <div className="flex items-center gap-2">
          <button
            type="button"
            className="h-8 rounded-md border bg-background px-3 text-sm transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            onClick={onApply}
            disabled={!filterDirty || loading}
            data-testid="canon-filter-apply"
          >
            {t("canon.applyFilter")}
          </button>
          <button
            type="button"
            className="h-8 rounded-md border bg-background px-3 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            onClick={onReset}
            disabled={loading}
            data-testid="canon-filter-reset"
          >
            {t("canon.resetFilter")}
          </button>
          <button
            type="button"
            className="h-8 rounded-md border bg-background px-3 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            onClick={onRefresh}
            disabled={loading}
            data-testid="canon-refresh"
          >
            {t("canon.common.refresh")}
          </button>
        </div>
      </div>
    </section>
  )
}

// 分页控件：@/components/ui/pagination 的 PaginationControls（服务端分页，v2.8 P1-2）。

// ============================================================================
// 主组件
// ============================================================================

export interface CanonEditorProps {
  /**
   * 历史沿用 prop 名 `projectId`（canon_commands 首参；对应 Rust `project_id`）。
   * 运行时必须传入项目绝对路径（`project.path`），严禁传入 UUID。
   */
  projectId: string
  /**
   * POV 白名单（项目角色注册表投影）。
   * fail-closed：缺省/空数组 = 禁止一切 known_by 增补（仅允许移除）。
   * 浏览模式不消费此 prop；合并后组件导出名与 props 不变。
   */
  povAllowlist?: readonly string[]
  className?: string
}

interface SaveOutcome {
  capped: number
  inserted: number
  missing: string[]
  maxRevision: number
}

// 脏草稿守卫：取消/切行会静默丢弃未保存校正时，先经用户确认；干净态保持同步更新。
function runWithDirtyConfirm(dirty: boolean, message: string, action: () => void) {
  if (!dirty) {
    action()
    return
  }
  void requestConfirm(message).then((confirmed) => { if (confirmed) action() })
}

async function fetchCanonPageData(
  mode: "browse" | "correct",
  projectId: string,
  pagedFilter: CanonEdgeFilter,
): Promise<{
  browseEdges?: CanonEdge[]
  correctEdges?: RawCanonEdge[]
  maxRevision: number | null
  respTotal: number
  pageEmpty: boolean
}> {
  // CanonEditor 浏览与校正视图均需展示原始边字段（含 known_by 与 digest），直接经 @/commands/canon 的 canonQueryBatch 读取；
  // 受限投影读出口 queryCanonBatch（#127.7 assertNoHandleLeak）仅供外部上下文读取使用。
  const response = await canonQueryBatch(projectId, [pagedFilter])
  const edges = response.results[0] ?? []
  if (mode === "browse") {
    return {
      browseEdges: edges as CanonEdge[],
      maxRevision: response.max_revision,
      respTotal: response.totals?.[0] ?? edges.length,
      pageEmpty: edges.length === 0,
    }
  }
  return {
    correctEdges: edges,
    maxRevision: response.max_revision,
    respTotal: response.totals?.[0] ?? edges.length,
    pageEmpty: edges.length === 0,
  }
}

function validateCorrectionDraft(
  draftKnownBy: string[],
  draftRevealedAt: string,
  validAt: number | null,
  povAllowlist: readonly string[],
  t: TFunction,
): { parsed: number | null; violations: CorrectionViolation[] } {
  const parsed = parseChapterInput(draftRevealedAt)
  const knownByCheck = validateKnownByCorrection(draftKnownBy, povAllowlist)
  const revealedCheck =
    Number.isNaN(parsed as number) && draftRevealedAt.trim() !== ""
      ? {
          ok: false,
          violations: [
            {
              code: "invalid_revealed_at" as const,
              message: t("canon.invalidRevealedAt"),
            },
          ],
        }
      : validateRevealedAtCorrection(parsed, validAt, draftKnownBy.length)
  return {
    parsed,
    violations: [...knownByCheck.violations, ...revealedCheck.violations],
  }
}

function useCanonQueryState(projectId: string, t: TFunction) {
  const [mode, setMode] = useState<EditorMode>("browse")
  const [knownBy, setKnownBy] = useState("")
  const [validAtChapter, setValidAtChapter] = useState("")
  const [edgeKind, setEdgeKind] = useState<EdgeKind | "all">("all")
  // 初始值 = buildFilter(空输入)（全 null 字段对象）：与 filterDirty 的 JSON 比对保持同构，防假脏。
  const [appliedFilter, setAppliedFilter] = useState<CanonEdgeFilter>(() =>
    buildFilter({ knownBy: "", validAtChapter: "", edgeKind: "all" }),
  )
  const [browseEdges, setBrowseEdges] = useState<CanonEdge[]>([])
  const [correctEdges, setCorrectEdges] = useState<RawCanonEdge[]>([])
  const [maxRevision, setMaxRevision] = useState<number | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [page, setPage] = useState(1)
  const [total, setTotal] = useState(0)
  // #140.5: reload 请求序号守卫 + 稳定 tRef，防止切书/快速切换模式时旧响应覆盖新结果或因 t 引用变化误取消
  const reloadSeqRef = useRef(0)
  const tRef = useRef(t)
  tRef.current = t

  useEffect(() => {
    setPage(1)
  }, [appliedFilter, mode, projectId])

  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const safePage = Math.min(page, pageCount)

  const reload = useCallback(async () => {
    const seq = ++reloadSeqRef.current
    if (mode === "rules") {
      setLoading(false)
      setError(null)
      return
    }
    setLoading(true)
    setError(null)
    // 服务端分页：offset/limit 仅在调用点注入（appliedFilter 不含分页字段），每次 IPC 只传输当前页边（≤PAGE_SIZE 条）。
    const pagedFilter: CanonEdgeFilter = {
      ...appliedFilter,
      offset: (safePage - 1) * PAGE_SIZE,
      limit: PAGE_SIZE,
    }
    try {
      const outcome = await fetchCanonPageData(mode, projectId, pagedFilter)
      if (seq !== reloadSeqRef.current) return
      if (outcome.browseEdges) setBrowseEdges(outcome.browseEdges)
      if (outcome.correctEdges) setCorrectEdges(outcome.correctEdges)
      setMaxRevision(outcome.maxRevision)
      setTotal(outcome.respTotal)
      // 越界回跳守卫：page>1 且当前页为空但服务端仍有数据 → 回第 1 页重取。
      if (safePage > 1 && outcome.pageEmpty && outcome.respTotal > 0) {
        setPage(1)
      }
    } catch (err) {
      if (seq !== reloadSeqRef.current) return
      setError(err instanceof Error ? err.message : tRef.current("canon.loadError"))
      if (mode === "browse") setBrowseEdges([])
      else setCorrectEdges([])
      setMaxRevision(null)
      setTotal(0)
    } finally {
      if (seq === reloadSeqRef.current) {
        setLoading(false)
      }
    }
  }, [projectId, appliedFilter, mode, safePage])

  useEffect(() => {
    void reload()
  }, [reload])

  const handleApplyFilter = useCallback(() => {
    setAppliedFilter(buildFilter({ knownBy, validAtChapter, edgeKind }))
    setPage(1)
  }, [knownBy, validAtChapter, edgeKind])

  const handleResetFilter = useCallback(() => {
    setKnownBy("")
    setValidAtChapter("")
    setEdgeKind("all")
    setAppliedFilter(buildFilter({ knownBy: "", validAtChapter: "", edgeKind: "all" }))
    setPage(1)
  }, [])

  const filterDirty = useMemo(() => {
    const pending = buildFilter({ knownBy, validAtChapter, edgeKind })
    return JSON.stringify(pending) !== JSON.stringify(appliedFilter)
  }, [knownBy, validAtChapter, edgeKind, appliedFilter])

  return {
    mode, setMode,
    knownBy, setKnownBy,
    validAtChapter, setValidAtChapter,
    edgeKind, setEdgeKind,
    browseEdges, correctEdges, maxRevision,
    loading, error,
    pageCount, safePage, total, setPage,
    reload, handleApplyFilter, handleResetFilter, filterDirty,
  }
}

function useCanonCorrectionDraft(
  correctEdges: RawCanonEdge[],
  povAllowlist: readonly string[],
  t: TFunction,
) {
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [draftKnownBy, setDraftKnownBy] = useState<string[]>([])
  const [draftRevealedAt, setDraftRevealedAt] = useState("")
  const [povInput, setPovInput] = useState("")
  const [addPovError, setAddPovError] = useState<string | null>(null)
  const [saveViolations, setSaveViolations] = useState<CorrectionViolation[]>([])
  const [saveError, setSaveError] = useState<string | null>(null)
  const [lastSave, setLastSave] = useState<SaveOutcome | null>(null)

  const selected = useMemo(
    () => correctEdges.find((e) => e.id === selectedId) ?? null,
    [correctEdges, selectedId],
  )
  // 无变更守卫：草稿与原边完全一致时禁止保存（避免零差异冗余后继边污染事实表）。
  const correctionDirty = useMemo(() => {
    if (!selected) return false
    const original = [...(selected.known_by ?? [])]
    const sameSet =
      original.length === draftKnownBy.length &&
      original.every((p) => draftKnownBy.includes(p))
    const originalRevealed = selected.revealed_at == null ? "" : String(selected.revealed_at)
    return !sameSet || originalRevealed !== draftRevealedAt.trim()
  }, [selected, draftKnownBy, draftRevealedAt])

  const discardMsg = t("canon.correctionDiscardConfirm")
  const resetCorrectionSelection = useCallback(() => {
    setSelectedId(null)
    setDraftKnownBy([])
    setDraftRevealedAt("")
    setPovInput("")
    setAddPovError(null)
    setSaveViolations([])
    setSaveError(null)
  }, [])
  const handleSelect = useCallback((edge: RawCanonEdge) => {
    runWithDirtyConfirm(correctionDirty, discardMsg, () => {
      setSelectedId(edge.id)
      setDraftKnownBy([...(edge.known_by ?? [])])
      setDraftRevealedAt(edge.revealed_at == null ? "" : String(edge.revealed_at))
      setPovInput("")
      setAddPovError(null)
      setSaveViolations([])
      setSaveError(null)
      setLastSave(null)
    })
  }, [correctionDirty, discardMsg])
  const handleDeselect = useCallback(
    () => runWithDirtyConfirm(correctionDirty, discardMsg, resetCorrectionSelection),
    [correctionDirty, discardMsg, resetCorrectionSelection],
  )
  const handleRemovePov = useCallback((pov: string) => {
    // 移除知晓成员永不扩大知晓面（POV 安全方向），不做白名单限制。
    setDraftKnownBy((prev) => prev.filter((p) => p !== pov))
    setSaveViolations([])
  }, [])
  const handleAddPov = useCallback(() => {
    const pov = povInput.trim()
    setAddPovError(null)
    if (!pov) return
    // 增补前即时白名单校验（fail-closed；违规不入草稿、更不触达 IPC）。
    const check = validateKnownByCorrection([...draftKnownBy, pov], povAllowlist)
    if (!check.ok) {
      setAddPovError(check.violations.map((v) => v.message).join("；"))
      return
    }
    setDraftKnownBy((prev) => [...prev, pov])
    setPovInput("")
  }, [povInput, draftKnownBy, povAllowlist])

  return {
    selectedId, setSelectedId, selected,
    draftKnownBy, draftRevealedAt, setDraftRevealedAt,
    povInput, setPovInput, addPovError, setAddPovError,
    saveViolations, setSaveViolations,
    saveError, setSaveError, lastSave, setLastSave,
    correctionDirty, resetCorrectionSelection,
    handleSelect, handleDeselect, handleRemovePov, handleAddPov,
  }
}

function useCanonCorrectionSave(params: {
  projectId: string
  povAllowlist: readonly string[]
  draft: ReturnType<typeof useCanonCorrectionDraft>
  reload: () => Promise<void>
  t: TFunction
}) {
  const { projectId, povAllowlist, draft, reload, t } = params
  const [saving, setSaving] = useState(false)
  const {
    selected, draftKnownBy, draftRevealedAt,
    setSaveError, setLastSave, setSaveViolations, resetCorrectionSelection,
  } = draft

  const handleSave = useCallback(async () => {
    if (!selected) return
    const activeSelected = selected
    setSaveError(null)
    setLastSave(null)

    const { parsed, violations } = validateCorrectionDraft(
      draftKnownBy, draftRevealedAt, activeSelected.valid_at ?? null, povAllowlist, t,
    )
    if (violations.length > 0) {
      setSaveViolations(violations)
      return
    }
    setSaveViolations([])

    const request = buildSupersedeRequestForCorrection(
      activeSelected,
      { knownBy: draftKnownBy, revealedAt: parsed },
      `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    )
    setSaving(true)
    try {
      const res = await canonSupersedeEdges(projectId, request)
      setLastSave({ ...res.result, missing: res.result.missing ?? [], maxRevision: res.max_revision })
      resetCorrectionSelection()
      // ③-2 保存后刷新：成功回调内自动重新 query 刷新边列表。
      await reload()
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : t("canon.saveError"))
    } finally {
      setSaving(false)
    }
  }, [
    selected, draftRevealedAt, draftKnownBy, povAllowlist,
    projectId, resetCorrectionSelection, reload, setLastSave, setSaveError,
    setSaveViolations, t,
  ])

  return { saving, handleSave }
}

export function CanonEditor({ projectId, povAllowlist = [], className }: CanonEditorProps) {
  const { t } = useTranslation()
  const query = useCanonQueryState(projectId, t)
  const worldTarget = useCanonWorldTarget({ setMode: query.setMode, reload: query.reload })
  const draft = useCanonCorrectionDraft(query.correctEdges, povAllowlist, t)
  const { saving, handleSave } = useCanonCorrectionSave({
    projectId,
    povAllowlist,
    draft,
    reload: query.reload,
    t,
  })
  const { resetCorrectionSelection, setLastSave, setSaveError, setSelectedId, correctionDirty } = draft

  // #140.5: 切换项目时重置校正草稿与上次保存态，避免跨书草稿残留
  useEffect(() => {
    resetCorrectionSelection()
    setLastSave(null)
  }, [projectId, resetCorrectionSelection, setLastSave])

  const enterCorrect = useCallback(() => {
    setLastSave(null)
    setSaveError(null)
    setSelectedId(null)
    query.setMode("correct")
    query.setPage(1)
  }, [query, setLastSave, setSaveError, setSelectedId])

  const exitCorrect = useCallback(() => {
    runWithDirtyConfirm(correctionDirty, t("canon.correctionDiscardConfirm"), () => {
      resetCorrectionSelection()
      setLastSave(null)
      query.setMode("browse")
      query.setPage(1)
    })
  }, [correctionDirty, query, resetCorrectionSelection, setLastSave, t])

  const enterRules = useCallback(() => {
    runWithDirtyConfirm(correctionDirty, t("canon.correctionDiscardConfirm"), () => {
      resetCorrectionSelection()
      setLastSave(null)
      query.setMode("rules")
    })
  }, [correctionDirty, query, resetCorrectionSelection, setLastSave, t])

  const viewNode = query.mode === "browse" ? (
    <CanonBrowseView
      projectId={projectId} povAllowlist={povAllowlist} className={className} query={query}
      activeWorldTarget={worldTarget.activeWorldTarget} onDismissWorldTarget={worldTarget.dismissWorldTarget}
      onOpenRename={() => worldTarget.openRenameForEntity(query.browseEdges[0]?.source_id)}
      onEnterRules={enterRules} onEnterCorrect={enterCorrect} t={t}
    />
  ) : query.mode === "rules" ? (
    <CanonRulesView
      projectPath={projectId} className={className}
      activeWorldTarget={worldTarget.activeWorldTarget} onDismissWorldTarget={worldTarget.dismissWorldTarget}
      onBackToBrowse={() => query.setMode("browse")} onEnterCorrect={enterCorrect} t={t}
    />
  ) : (
    <CanonCorrectView
      className={className} query={query} draft={draft} povAllowlist={povAllowlist} saving={saving}
      onRenameEntity={worldTarget.openRenameForEntity} onExitCorrect={exitCorrect} onSave={() => void handleSave()} t={t}
    />
  )

  return (
    <>
      {viewNode}
      {worldTarget.renameOpen ? (
        <EntityRenameDialog
          open={worldTarget.renameOpen}
          onOpenChange={worldTarget.setRenameOpen}
          projectPath={projectId}
          initialOldName={worldTarget.renameEntityName}
          onRenamed={worldTarget.handleRenamed}
        />
      ) : null}
    </>
  )
}

function CanonWorldTargetBannerBar({
  target,
  onDismiss,
  t,
}: {
  target: CanonWorldTargetBanner | null
  onDismiss: () => void
  t: TFunction
}) {
  if (!target) return null
  return (
    <div data-testid="canon-world-target-banner" data-section-id={target.sectionId ?? ""} data-layer-key={target.layerKey ?? ""} className="mt-3 flex items-center justify-between gap-2 rounded-md border border-primary/30 bg-primary/5 px-3 py-1.5 text-xs text-foreground">
      <span>{t("canon.worldTargetLocated", { target: target.sectionId ?? target.layerKey ?? "" })}</span>
      <button type="button" className="text-muted-foreground hover:text-foreground" onClick={onDismiss}>{t("common.close")}</button>
    </div>
  )
}

function CanonBrowseView({ projectId, povAllowlist, className, query, activeWorldTarget, onDismissWorldTarget, onOpenRename, onEnterRules, onEnterCorrect, t }: {
  projectId: string; povAllowlist: readonly string[]; className?: string; query: ReturnType<typeof useCanonQueryState>
  activeWorldTarget: CanonWorldTargetBanner | null; onDismissWorldTarget: () => void; onOpenRename: () => void
  onEnterRules: () => void; onEnterCorrect: () => void; t: TFunction
}) {
  return (
    <div className={className ?? "subtle-scroll h-full overflow-auto bg-background p-6"} data-testid="canon-editor-root">
      <div className="mx-auto w-full max-w-[1600px] min-w-0 space-y-5">
        <header className="rounded-lg border bg-card p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h1 className="flex flex-wrap items-baseline gap-2 text-xl font-semibold" data-testid="canon-editor-title">
              <span>{t("canon.title")}</span>
              <span className="text-sm font-normal text-muted-foreground">{t("canon.browseMode")}</span>
            </h1>
            <div className="flex items-center gap-2">
              <button type="button" className="h-8 rounded-md border bg-background px-3 text-sm transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={onOpenRename} data-testid="canon-open-rename">{t("canon.renameEntityAction")}</button>
              <button type="button" className="h-8 rounded-md border bg-background px-3 text-sm transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={onEnterRules} data-testid="canon-enter-rules">{t("canon.bookRulesMode")}</button>
              <button type="button" className="h-8 rounded-md border bg-background px-3 text-sm transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={onEnterCorrect} data-testid="canon-enter-correct">{t("canon.correctAction")}</button>
            </div>
          </div>
          <p className="mt-2 text-sm text-muted-foreground">{t("canon.browseDescription")}</p>
          <CanonWorldTargetBannerBar target={activeWorldTarget} onDismiss={onDismissWorldTarget} t={t} />
        </header>
        <FilterBar
          knownBy={query.knownBy}
          validAtChapter={query.validAtChapter}
          edgeKind={query.edgeKind}
          filterDirty={query.filterDirty}
          loading={query.loading}
          onKnownBy={query.setKnownBy}
          onValidAtChapter={query.setValidAtChapter}
          onEdgeKind={query.setEdgeKind}
          onApply={query.handleApplyFilter}
          onReset={query.handleResetFilter}
          onRefresh={() => void query.reload()}
        />
        {query.error && (
          <div
            className="rounded-md border border-destructive bg-destructive/10 px-4 py-3 text-sm text-destructive dark:border-destructive dark:text-destructive"
            data-testid="canon-editor-error"
            role="alert"
          >
            {query.error}
          </div>
        )}
        {query.loading && (
          <div
            className="rounded-md border bg-muted/20 px-4 py-3 text-sm text-muted-foreground"
            data-testid="canon-editor-loading"
          >
            {t("canon.common.loading")}
          </div>
        )}
        {/* v2.8 P1-2：服务端分页 —— 当前页边集直渲染（无客户端切片） */}
        <CanonFactTable edges={query.browseEdges} maxRevision={query.maxRevision} />
        <PaginationControls
          page={query.safePage}
          pageCount={query.pageCount}
          total={query.total}
          onPageChange={query.setPage}
          disabled={query.loading}
          testIdPrefix="canon"
        />
        <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-2">
          <div className="min-w-0">
            <CanonFactsKnownByPanel
              projectId={projectId}
              povAllowlist={povAllowlist}
              refreshSignal={query.maxRevision ?? 0}
            />
          </div>
          <div className="min-w-0">
            <CanonRevisionViewer projectId={projectId} refreshSignal={query.maxRevision ?? 0} />
          </div>
        </div>
      </div>
    </div>
  )
}

function CanonRulesView({
  projectPath,
  className,
  activeWorldTarget,
  onDismissWorldTarget,
  onBackToBrowse,
  onEnterCorrect,
  t,
}: {
  projectPath: string
  className?: string
  activeWorldTarget: CanonWorldTargetBanner | null
  onDismissWorldTarget: () => void
  onBackToBrowse: () => void
  onEnterCorrect: () => void
  t: TFunction
}) {
  return (
    <div
      className={className ?? "h-full overflow-auto bg-background p-6"}
      data-testid="canon-editor-root"
    >
      <div className="mx-auto flex min-h-full w-full max-w-[1600px] min-w-0 flex-col gap-5">
        <header className="rounded-lg border bg-card p-5 elevation-1">
          <div className="flex items-center justify-between gap-3">
            <h1 className="text-xl font-semibold" data-testid="canon-editor-title">
              {t("canon.title")}
              <span className="ml-2 text-sm font-normal text-muted-foreground">{t("canon.bookRulesMode")}</span>
              <span className="sr-only">Canon</span>
            </h1>
            <div className="flex items-center gap-2">
              <button
                type="button"
                className="h-8 rounded-md border bg-background px-3 text-sm transition-colors hover:bg-muted"
                onClick={onBackToBrowse}
                data-testid="canon-rules-back-browse"
              >
                {t("canon.backToBrowse")}
              </button>
              <button
                type="button"
                className="h-8 rounded-md border bg-background px-3 text-sm transition-colors hover:bg-muted"
                onClick={onEnterCorrect}
                data-testid="canon-enter-correct"
              >
                {t("canon.correctAction")}
              </button>
            </div>
          </div>
          <CanonWorldTargetBannerBar target={activeWorldTarget} onDismiss={onDismissWorldTarget} t={t} />
        </header>
        {projectPath ? (
          <BookRulesPanel projectPath={projectPath} />
        ) : (
          <section className="editorial-paper-sheet flex flex-1 flex-col">
            <EditorialEmptyState
              surface="plain"
              className="min-h-[18rem] flex-1"
              icon={<BookOpen className="h-5 w-5" />}
              description={t("canon.openProjectForRules")}
            />
          </section>
        )}
      </div>
    </div>
  )
}

function CanonCorrectView({
  className,
  query,
  draft,
  povAllowlist,
  saving,
  onRenameEntity,
  onExitCorrect,
  onSave,
  t,
}: {
  className?: string
  query: ReturnType<typeof useCanonQueryState>
  draft: ReturnType<typeof useCanonCorrectionDraft>
  povAllowlist: readonly string[]
  saving: boolean
  onRenameEntity: (entityId: string) => void
  onExitCorrect: () => void
  onSave: () => void
  t: TFunction
}) {
  return (
    <div
      className={className ?? "h-full overflow-auto bg-background p-6"}
      data-testid="canon-editor-root"
    >
      <div className="mx-auto w-full max-w-[1600px] min-w-0 space-y-5">
        <header className="rounded-lg border bg-card p-5 elevation-1">
          <div className="flex items-center justify-between gap-3">
            <h1 className="text-xl font-semibold" data-testid="canon-editor-title">
              {t("canon.title")}
              <span className="sr-only">Canon</span>
            </h1>
            <div className="flex items-center gap-2">
              <span
                className="rounded-full border px-2 py-0.5 text-xs text-muted-foreground"
                data-testid="canon-max-revision"
              >
                {t("canon.maxRevision")}: {query.maxRevision === null ? "—" : query.maxRevision}
              </span>
              <button
                type="button"
                className="h-8 rounded-md border bg-background px-3 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                onClick={onExitCorrect}
                data-testid="canon-exit-correct"
              >
                {t("canon.backToBrowse")}
              </button>
            </div>
          </div>
          <p className="mt-2 text-sm text-muted-foreground">{t("canon.correctDescription")}</p>
        </header>
        <FilterBar
          knownBy={query.knownBy}
          validAtChapter={query.validAtChapter}
          edgeKind={query.edgeKind}
          filterDirty={query.filterDirty}
          loading={query.loading}
          onKnownBy={query.setKnownBy}
          onValidAtChapter={query.setValidAtChapter}
          onEdgeKind={query.setEdgeKind}
          onApply={query.handleApplyFilter}
          onReset={query.handleResetFilter}
          onRefresh={() => void query.reload()}
        />
        {query.error && (
          <div
            className="rounded-md border border-destructive bg-destructive/10 px-4 py-3 text-sm text-destructive dark:border-destructive dark:text-destructive"
            role="alert"
            data-testid="canon-editor-error"
          >
            {query.error}
          </div>
        )}
        {query.loading && (
          <div
            className="rounded-md border bg-muted/20 px-4 py-3 text-sm text-muted-foreground"
            data-testid="canon-editor-loading"
          >
            {t("canon.common.loading")}
          </div>
        )}
        <CanonCorrectEdgeListSection query={query} onSelect={draft.handleSelect} onRenameEntity={onRenameEntity} t={t} />
        {draft.selected && (
          <CanonCorrectionPanel
            selected={draft.selected}
            draft={draft}
            povAllowlist={povAllowlist}
            saving={saving}
            onSave={onSave}
            t={t}
          />
        )}
        {draft.lastSave && (
          <div
            className="rounded-md border border-success bg-success/10 px-4 py-3 text-sm text-success-foreground dark:border-success dark:text-success-foreground"
            role="status"
            data-testid="correction-saved"
          >
            {t("canon.correctionSaved", {
              inserted: draft.lastSave.inserted,
              cappedSuffix:
                draft.lastSave.capped > 0 ? t("canon.correctionCappedSuffix", { count: draft.lastSave.capped }) : "",
              revision: draft.lastSave.maxRevision,
              missingSuffix:
                draft.lastSave.missing.length > 0
                  ? t("canon.correctionMissingSuffix", { names: draft.lastSave.missing.join(", ") })
                  : "",
            })}
          </div>
        )}
      </div>
    </div>
  )
}

function CanonCorrectEdgeListSection({
  query,
  onSelect,
  onRenameEntity,
  t,
}: {
  query: ReturnType<typeof useCanonQueryState>
  onSelect: (edge: RawCanonEdge) => void
  onRenameEntity: (entityId: string) => void
  t: TFunction
}) {
  return (
    <section aria-label={t("canon.edgeList")} className="rounded-lg border bg-card p-4 elevation-1">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-sm font-semibold">{t("canon.edge")}</h2>
        <span className="text-xs text-muted-foreground">
          {t("canon.edgeTotalLine", { count: query.total })}
        </span>
      </div>
      {query.correctEdges.length === 0 ? (
        <EditorialEmptyState
          surface="plain"
          testId="canon-empty"
          className="min-h-[12rem] p-4 sm:p-6"
          icon={<Database className="h-5 w-5" />}
          description={t("canon.noEdgesFiltered")}
        />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs" data-testid="canon-edge-table">
            <thead className="text-muted-foreground">
              <tr>
                <th className="px-2 py-1.5">{t("canon.factIndexHeader")}</th>
                <th className="px-2 py-1.5">{t("canon.predicate")}</th>
                <th className="px-2 py-1.5">{t("canon.category")}</th>
                <th className="px-2 py-1.5">{t("canon.knownByHeader")}</th>
                <th className="px-2 py-1.5">{t("canon.revealedAtHeader")}</th>
                <th className="px-2 py-1.5">{t("canon.actions")}</th>
              </tr>
            </thead>
            <tbody>
              {query.correctEdges.map((edge) => (
                <tr key={edge.id} className="border-t">
                  <td className="px-2 py-1.5 font-mono">{edge.id}</td>
                  <td className="px-2 py-1.5">{edge.predicate}</td>
                  <td className="px-2 py-1.5">{resolveEdgeKindLabel(edge.edge_kind, t)}</td>
                  <td className="px-2 py-1.5">{(edge.known_by ?? []).join(", ") || "—"}</td>
                  <td className="px-2 py-1.5">{edge.revealed_at ?? "—"}</td>
                  <td className="px-2 py-1.5">
                    <div className="flex items-center gap-1.5">
                      <button type="button" className="rounded-md border px-2 py-0.5 transition-colors hover:bg-muted" onClick={() => onSelect(edge)} data-testid={`canon-select-${edge.id}`}>
                        {t("canon.correctAction")}
                      </button>
                      <button type="button" className="rounded-md border px-2 py-0.5 transition-colors hover:bg-muted" onClick={() => onRenameEntity(edge.source_id)} data-testid={`canon-rename-${edge.id}`}>
                        {t("canon.renameEntityAction")}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <PaginationControls
        page={query.safePage}
        pageCount={query.pageCount}
        total={query.total}
        onPageChange={query.setPage}
        disabled={query.loading}
        testIdPrefix="canon"
      />
    </section>
  )
}

function CanonPovChipsEditor({
  draft,
  povAllowlist,
  t,
}: {
  draft: ReturnType<typeof useCanonCorrectionDraft>
  povAllowlist: readonly string[]
  t: TFunction
}) {
  return (
    <>
      {/* known_by 草稿 chips */}
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted-foreground">{t("canon.filterKnownBy")}:</span>
        {draft.draftKnownBy.length === 0 && (
          <span className="text-xs italic text-muted-foreground">{t("canon.emptyUnknown")}</span>
        )}
        {draft.draftKnownBy.map((pov) => (
          <span
            key={pov}
            className="inline-flex items-center gap-1 rounded-full border bg-muted/40 px-2 py-0.5 text-xs"
            data-testid={`correction-pov-chip-${pov}`}
          >
            {pov}
            <button
              type="button"
              className="text-muted-foreground hover:text-destructive"
              aria-label={t("canon.removePov", { pov })}
              onClick={() => draft.handleRemovePov(pov)}
            >
              ×
            </button>
          </span>
        ))}
      </div>
      {/* 增补 POV（白名单 datalist） */}
      <div className="mb-3 flex items-center gap-2">
        <input
          type="text"
          list="canon-pov-allowlist"
          className="h-8 w-56 rounded-md border bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-ring"
          placeholder={t("canon.addKnownByPlaceholder")}
          value={draft.povInput}
          onChange={(e) => {
            draft.setPovInput(e.target.value)
            draft.setAddPovError(null)
          }}
          data-testid="correction-pov-input"
        />
        <datalist id="canon-pov-allowlist">
          {povAllowlist.map((pov) => (
            <option key={pov} value={pov} />
          ))}
        </datalist>
        <button
          type="button"
          className="h-8 rounded-md border bg-background px-3 text-sm transition-colors hover:bg-muted"
          onClick={draft.handleAddPov}
          data-testid="correction-pov-add"
        >
          {t("canon.addAction")}
        </button>
      </div>
      {draft.addPovError && (
        <p className="mb-3 text-xs text-destructive" role="alert" data-testid="correction-pov-error">
          {draft.addPovError}
        </p>
      )}
    </>
  )
}

function CanonCorrectionPanel({
  selected,
  draft,
  povAllowlist,
  saving,
  onSave,
  t,
}: {
  selected: RawCanonEdge
  draft: ReturnType<typeof useCanonCorrectionDraft>
  povAllowlist: readonly string[]
  saving: boolean
  onSave: () => void
  t: TFunction
}) {
  return (
    <section
      aria-label={t("canon.cognitionPanel")}
      className="rounded-lg border bg-card p-4 elevation-1"
      data-testid="correction-panel"
    >
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold">
          {t("canon.correctPanelHeading")} ·{" "}
          <span className="font-mono text-xs text-muted-foreground">
            {selected.predicate} (
            {resolveEdgeKindLabel(selected.edge_kind, t)}
            , {selected.valid_at != null ? t("canon.validFromChapter", { chapter: selected.valid_at }) : t("canon.noValidChapter")})
          </span>
        </h2>
        <button
          type="button"
          className="text-xs text-muted-foreground transition-colors hover:text-foreground"
          onClick={() => draft.handleDeselect()}
          data-testid="correction-cancel"
        >
          {t("common.cancel")}
        </button>
      </div>
      <CanonPovChipsEditor draft={draft} povAllowlist={povAllowlist} t={t} />
      {/* revealed_at（text+inputMode：让非法输入留在框内被校验拦截，而非被浏览器静默清洗） */}
      <label className="mb-3 flex flex-col gap-1 text-sm">
        <span className="text-xs text-muted-foreground">{t("canon.revealedAtHint")}</span>
        <input
          type="text"
          inputMode="numeric"
          className="h-8 w-32 rounded-md border bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-ring"
          value={draft.draftRevealedAt}
          onChange={(e) => {
            draft.setDraftRevealedAt(e.target.value)
            draft.setSaveViolations([])
          }}
          data-testid="correction-revealed-at"
        />
      </label>
      <div className="flex items-center gap-2">
        <button
          type="button"
          className="h-8 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
          onClick={onSave}
          disabled={saving || !draft.correctionDirty}
          data-testid="correction-save"
        >
          {saving ? t("canon.savingCorrection") : t("canon.saveCorrection")}
        </button>
        <span className="text-xs text-muted-foreground">{t("canon.saveCorrectionHint")}</span>
      </div>
      {draft.saveViolations.length > 0 && (
        <ul
          className="mt-3 list-inside list-disc rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-xs text-destructive dark:border-destructive dark:text-destructive"
          role="alert"
          data-testid="correction-violations"
        >
          {draft.saveViolations.map((v) => (
            <li key={v.code}>{v.message}</li>
          ))}
        </ul>
      )}
      {draft.saveError && (
        <p className="mt-3 text-xs text-destructive" role="alert" data-testid="correction-save-error">
          {draft.saveError}
        </p>
      )}
    </section>
  )
}
