// Canon 事实表子组件（T18a / F-01 只读版）。
//
// 纯展示：接收已过滤的 CanonEdge[] 与 max_revision，渲染事实表。
// 不发起任何 IPC，不做过滤——过滤逻辑在父组件 canon-editor.tsx 中，
// 通过 canon_query_batch 的 filter 参数下推到 Rust 侧。

import { Database } from "lucide-react"
import { useTranslation } from "react-i18next"
import { EDGE_KIND_LABELS, type CanonEdge, type EdgeKind } from "./canon-types"

/** 表格列定义（只读）。 */
const COLUMNS = [
  "predicate",
  "edge_kind",
  "source → target",
  "valid_at",
  "invalid_at",
  "known_by",
  "revealed_at",
  "confidence",
  "source_chapter",
  "digest",
] as const

function formatChapter(value: number | null | undefined): string {
  if (value === null || value === undefined) return "—"
  return String(value)
}

function formatKnownBy(povs: string[] | null | undefined): string {
  if (!povs || povs.length === 0) return "—"
  return povs.join(", ")
}

function formatConfidence(value: number | null | undefined): string {
  if (value === null || value === undefined) return "—"
  return value.toFixed(2)
}

function formatDigest(digest: string | null | undefined): string {
  if (!digest) return "—"
  if (digest.length <= 8) return digest
  return `${digest.slice(0, 8)}…`
}

function edgeKindLabel(kind: EdgeKind, t: (key: string) => string): string {
  const key = EDGE_KIND_LABELS[kind]
  return key ? t(key) : kind
}

export interface CanonFactTableProps {
  edges: CanonEdge[]
  /** 当前 canon revision，用于在表头展示（缓存失效判定依据）。 */
  maxRevision: number | null
}

/**
 * 只读事实表：渲染 canon_query_batch 返回的边集。
 *
 * 设计要点：
 * - 空态：edges 为空时渲染占位行（不与 loading/error 状态竞争）。
 * - max_revision 展示：表头右侧徽标；null 表示尚未加载。
 * - 无任何编辑控件（只读版硬约束）。
 */
export function CanonFactTable({ edges, maxRevision }: CanonFactTableProps) {
  const { t } = useTranslation()
  const columnLabel = (col: (typeof COLUMNS)[number]): string => {
    switch (col) {
      case "predicate": return t("canon.predicate")
      case "edge_kind": return t("canon.filterEdgeKind")
      case "valid_at": return t("canon.factsPanel.validFrom")
      case "invalid_at": return t("canon.factsPanel.invalidFrom")
      case "known_by": return t("canon.filterKnownBy")
      case "revealed_at": return t("canon.revealedAtHeader")
      case "confidence": return t("canon.factTableConfidence")
      case "source → target": return t("canon.factTableSourceToTarget")
      case "source_chapter": return t("canon.factTableSourceChapter")
      case "digest": return t("canon.factTableDigest")
      /* v8 ignore next -- 台账 canon-fact-table.tsx L77：columnLabel 的入参类型是 (typeof COLUMNS)[number]，10 个成员逐一无遗漏列出，default 是编译期穷尽性的兜底 */
      default: return col
    }
  }
  return (
    <div className="editorial-paper-sheet overflow-hidden">
      <div className="flex items-center justify-between border-b border-border/70 px-4 py-3">
        <div className="text-sm font-semibold text-foreground">
          {t("canon.factTableTitle")}
          <span className="ml-2 text-xs font-normal tabular-nums text-muted-foreground">
            {t("canon.factTableEdgeCount", { count: edges.length })}
          </span>
        </div>
        <div
          className="rounded-full bg-secondary/80 px-2.5 py-1 text-xs tabular-nums text-muted-foreground"
          data-testid="canon-max-revision"
        >
          {t("canon.maxRevision")}:{" "}
          <span data-testid="canon-max-revision-value">
            {maxRevision === null ? "—" : String(maxRevision)}
          </span>
        </div>
      </div>
      <div className="subtle-scroll max-h-[62vh] min-h-[14rem] overflow-auto">
        <table className="w-full border-collapse text-sm">
          <thead className="sticky top-0 z-10 bg-card">
            <tr className="border-b text-left text-xs text-muted-foreground">
              {COLUMNS.map((col, idx) => (
                <th
                  key={col}
                  className={idx === 0 ? "sticky left-0 z-20 whitespace-nowrap bg-card px-3 py-2 font-medium" : "whitespace-nowrap px-3 py-2 font-medium"}
                >
                  {columnLabel(col)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {edges.length === 0 ? (
              <tr data-testid="canon-fact-table-empty">
                <td
                  colSpan={COLUMNS.length}
                  className="px-4 py-12 text-center text-muted-foreground"
                >
                  <span className="mx-auto mb-2.5 flex h-10 w-10 items-center justify-center rounded-full bg-secondary/85 text-foreground" aria-hidden="true">
                    <Database className="h-5 w-5" />
                  </span>
                  <div className="text-sm font-semibold text-foreground">{t("canon.factTableEmptyTitle")}</div>
                  <div className="mt-1 text-xs text-muted-foreground">{t("canon.factTableEmptyHint")}</div>
                </td>
              </tr>
            ) : (
              edges.map((edge) => (
                <tr
                  key={edge.id}
                  data-testid={`canon-fact-row-${edge.id}`}
                  className="group border-b last:border-0 hover:bg-muted/20"
                >
                  <td className="sticky left-0 bg-card px-3 py-2 font-medium group-hover:bg-muted/20">{edge.predicate}</td>
                  <td className="px-3 py-2">{edgeKindLabel(edge.edge_kind, t)}</td>
                  <td className="whitespace-nowrap px-3 py-2">
                    <span data-testid={`canon-fact-source-${edge.id}`}>{edge.source_id}</span>
                    {" → "}
                    <span data-testid={`canon-fact-target-${edge.id}`}>{edge.target_id}</span>
                  </td>
                  <td className="px-3 py-2 tabular-nums" data-testid={`canon-fact-valid-at-${edge.id}`}>
                    {formatChapter(edge.valid_at)}
                  </td>
                  <td className="px-3 py-2 tabular-nums" data-testid={`canon-fact-invalid-at-${edge.id}`}>
                    {formatChapter(edge.invalid_at)}
                  </td>
                  <td
                    className="px-3 py-2"
                    data-testid={`canon-fact-known-by-${edge.id}`}
                  >
                    {formatKnownBy(edge.known_by)}
                  </td>
                  <td className="px-3 py-2 tabular-nums">{formatChapter(edge.revealed_at)}</td>
                  <td
                    className="px-3 py-2 tabular-nums"
                    data-testid={`canon-fact-confidence-${edge.id}`}
                  >
                    {formatConfidence(edge.confidence)}
                  </td>
                  <td className="px-3 py-2 tabular-nums">{formatChapter(edge.source_chapter)}</td>
                  <td
                    className="px-3 py-2 font-mono text-xs"
                    title={edge.digest ?? ""}
                  >
                    {formatDigest(edge.digest)}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}
