// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * Nowledge Mem (nmem) 风格「建立实体连线（Connect Memories）」轻量表单：
 * 以当前实体为起点，搜索并选择目标节点、指定关系名与可选原因，持久化写入源节点 Wiki 档案。
 */

import { useEffect, useId, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { Link2, Search, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { GraphNode } from "@/lib/wiki-graph"
import { NOVEL_RELATION_LABELS } from "@/lib/novel/memory"
import { connectGraphNodesInWiki } from "@/lib/graph-relation-writer"
import { toErrorMessage } from "@/lib/utils"

const QUICK_RELATION_KEYS = [
  "ALLY_OF",
  "ENEMY_OF",
  "BELONGS_TO",
  "LOCATED_AT",
  "HAS_ITEM",
  "AFFECTS",
  "REVEALS",
  "CAUSES",
  "KNOWS",
  "HIDES_FROM",
] as const

const ALL_CANONICAL_RELATION_KEYS = Object.keys(NOVEL_RELATION_LABELS)

export interface GraphConnectModalProps {
  readonly projectPath: string
  readonly sourceNode: GraphNode
  readonly nodes: readonly GraphNode[]
  readonly nodeTypeLabels: Readonly<Record<string, string>>
  readonly onConnected: (info: { targetNode: GraphNode; relationLine: string; alreadyExists: boolean }) => void
  readonly onClose: () => void
}

function TargetNodeCandidatePicker({
  targetQuery,
  targetId,
  candidates,
  nodeTypeLabels,
  onChangeQuery,
  onSelectTarget,
}: {
  targetQuery: string
  targetId: string
  candidates: readonly GraphNode[]
  nodeTypeLabels: Readonly<Record<string, string>>
  onChangeQuery: (value: string) => void
  onSelectTarget: (id: string) => void
}) {
  const { t } = useTranslation()
  const searchInputId = useId()
  return (
    <div className="space-y-1">
      <label htmlFor={searchInputId} className="block text-[0.6875rem] font-medium text-muted-foreground">
        {t("graph.nmem.connectTargetLabel")}
      </label>
      <div className="flex items-center gap-1.5 rounded-md border border-input bg-background px-2 py-1">
        <Search className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
        <input
          id={searchInputId}
          type="text"
          data-testid="graph-connect-target-search"
          value={targetQuery}
          onChange={(e) => onChangeQuery(e.target.value)}
          placeholder={t("graph.nmem.connectTargetPlaceholder")}
          className="w-full bg-transparent text-xs outline-none placeholder:text-muted-foreground"
        />
      </div>
      <div className="max-h-28 space-y-0.5 overflow-y-auto rounded-md border border-border/60 bg-background/60 p-1">
        {candidates.length === 0 ? (
          <div className="px-2 py-1.5 text-center text-[0.6875rem] text-muted-foreground">
            {t("graph.searchNoResults")}
          </div>
        ) : (
          candidates.map((cand) => {
            const active = cand.id === targetId
            return (
              <button
                key={cand.id}
                type="button"
                data-testid={`graph-connect-candidate-${cand.id}`}
                onClick={() => onSelectTarget(cand.id)}
                className={`flex w-full items-center justify-between gap-2 rounded px-2 py-1 text-left transition-colors ${
                  active
                    ? "bg-primary/15 font-medium text-primary"
                    : "hover:bg-accent text-foreground"
                }`}
              >
                <span className="truncate">{cand.label}</span>
                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[0.625rem] text-muted-foreground">
                  {nodeTypeLabels[cand.type] ?? cand.type}
                </span>
              </button>
            )
          })
        )}
      </div>
    </div>
  )
}

function RelationPresetField({
  relation,
  onChangeRelation,
}: {
  relation: string
  onChangeRelation: (value: string) => void
}) {
  const { t } = useTranslation()
  const selectId = useId()
  return (
    <div className="space-y-1.5">
      <label htmlFor={selectId} className="block text-[0.6875rem] font-medium text-muted-foreground">
        {t("graph.nmem.connectRelationLabel")}
      </label>
      <div className="flex flex-wrap gap-1">
        {QUICK_RELATION_KEYS.map((key) => {
          const label = NOVEL_RELATION_LABELS[key] ?? key
          const active = relation === key
          return (
            <button
              key={key}
              type="button"
              aria-pressed={active}
              onClick={() => onChangeRelation(key)}
              className={`rounded-full border px-2 py-0.5 text-[0.6875rem] transition-colors ${
                active
                  ? "border-primary/50 bg-primary/15 font-medium text-primary"
                  : "border-border/70 bg-background text-muted-foreground hover:bg-accent hover:text-foreground"
              }`}
            >
              {label}
            </button>
          )
        })}
      </div>
      <select
        id={selectId}
        data-testid="graph-connect-relation-select"
        value={relation}
        onChange={(e) => onChangeRelation(e.target.value)}
        className="h-7 w-full rounded-md border border-input bg-background px-2 text-xs outline-none focus:ring-1 focus:ring-ring"
      >
        {ALL_CANONICAL_RELATION_KEYS.map((key) => (
          <option key={key} value={key}>
            {NOVEL_RELATION_LABELS[key] ?? key}
          </option>
        ))}
      </select>
    </div>
  )
}

export function GraphConnectModal({
  projectPath,
  sourceNode,
  nodes,
  nodeTypeLabels,
  onConnected,
  onClose,
}: GraphConnectModalProps) {
  const { t } = useTranslation()
  const reasonInputId = useId()
  const [targetQuery, setTargetQuery] = useState("")
  const [targetId, setTargetId] = useState("")
  const [relation, setRelation] = useState<string>("ALLY_OF")
  const [reason, setReason] = useState("")
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setTargetId((prev) => (prev === sourceNode.id ? "" : prev))
  }, [sourceNode.id])

  const candidates = useMemo(() => {
    const q = targetQuery.trim().toLowerCase()
    return nodes
      .filter((n) => n.id !== sourceNode.id)
      .filter((n) => !q || n.label.toLowerCase().includes(q) || n.type.toLowerCase().includes(q))
      .sort((a, b) => (b.linkCount ?? 0) - (a.linkCount ?? 0))
      .slice(0, 12)
  }, [nodes, sourceNode.id, targetQuery])

  const selectedTarget = useMemo(
    () => nodes.find((n) => n.id === targetId) ?? null,
    [nodes, targetId],
  )

  const handleSubmit = async () => {
    if (!selectedTarget || selectedTarget.id === sourceNode.id || !relation.trim()) return
    setSaving(true)
    setError(null)
    try {
      const result = await connectGraphNodesInWiki({
        projectPath,
        sourceNode,
        targetNode: selectedTarget,
        relation: relation.trim(),
        reason: reason.trim() || undefined,
      })
      onConnected({
        targetNode: selectedTarget,
        relationLine: result.relationLine,
        alreadyExists: result.alreadyExists,
      })
    } catch (err) {
      setError(toErrorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      data-testid="graph-connect-modal"
      role="region"
      aria-label={t("graph.nmem.connectTitle")}
      className="rounded-xl border border-primary/30 bg-card/95 p-3 text-xs elevation-2 space-y-2.5"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/60 pb-2">
        <div className="flex items-center gap-1.5 font-semibold text-foreground">
          <Link2 className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          <span>{t("graph.nmem.connectTitle")}</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t("common.close")}
          className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>

      <div className="rounded-md bg-muted/50 px-2.5 py-1.5 text-[0.6875rem] text-muted-foreground">
        {t("graph.nmem.connectSourcePrefix")}
        <span className="ml-1 font-semibold text-foreground">{sourceNode.label}</span>
      </div>

      <TargetNodeCandidatePicker
        targetQuery={targetQuery}
        targetId={targetId}
        candidates={candidates}
        nodeTypeLabels={nodeTypeLabels}
        onChangeQuery={setTargetQuery}
        onSelectTarget={setTargetId}
      />

      <RelationPresetField relation={relation} onChangeRelation={setRelation} />

      <div className="space-y-1">
        <label htmlFor={reasonInputId} className="block text-[0.6875rem] font-medium text-muted-foreground">
          {t("graph.nmem.connectReasonLabel")}
        </label>
        <input
          id={reasonInputId}
          type="text"
          data-testid="graph-connect-reason-input"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder={t("graph.nmem.connectReasonPlaceholder")}
          className="h-7 w-full rounded-md border border-input bg-background px-2 text-xs outline-none focus:ring-1 focus:ring-ring"
        />
      </div>

      {error && (
        <p role="alert" className="text-[0.6875rem] text-destructive">
          {error}
        </p>
      )}

      <div className="flex items-center justify-end gap-1.5 pt-1">
        <Button type="button" variant="ghost" size="sm" className="h-7 text-xs" onClick={onClose}>
          {t("graph.cancel")}
        </Button>
        <Button
          type="button"
          size="sm"
          data-testid="graph-connect-submit-btn"
          className="h-7 text-xs"
          disabled={!selectedTarget || !relation.trim() || saving}
          onClick={() => void handleSubmit()}
        >
          {saving ? t("graph.nmem.connecting") : t("graph.nmem.connectSubmit")}
        </Button>
      </div>
    </div>
  )
}
