/**
 * asset-linkage-panel.tsx — 资产联动一致性（**只读诊断**）面板。
 *
 * 挂在既有资产库视图里，不新增导航页、不自动修复：产物是带 contentHash 的不可变
 * 快照，改写只能走既有迁移入口。这里只把「谁陈旧 / 哪条事实没回填 / 图谱边缺多」列清，
 * 并明确写出哪些面 N/A（没有数据 ≠ 不一致）。
 */

import { useMemo } from "react"
import { useTranslation } from "react-i18next"
import { Link2 } from "lucide-react"

import { auditAssetLinkage } from "@/lib/novel/skills"
import type { AssetLinkageAuditInput, AssetLinkageAuditResult } from "@/lib/novel/skills"

export interface AssetLinkagePanelProps {
  /** 注入审计结果（测试可替换）。 */
  readonly result?: AssetLinkageAuditResult
  /** 注入输入（未给 result 时用于计算）。 */
  readonly input?: AssetLinkageAuditInput
}

const CONFLICT_CODE_LABEL_KEY = {
  relationship_edge_drift: "components.novelA.assetLinkagePanel.conflictEdgeDrift",
  snapshot_relation_not_in_state: "components.novelA.assetLinkagePanel.conflictSnapshotNotInState",
  graph_edge_missing: "components.novelA.assetLinkagePanel.conflictGraphEdgeMissing",
  graph_edge_unbacked: "components.novelA.assetLinkagePanel.conflictGraphEdgeUnbacked",
} as const

export function AssetLinkagePanel({ result, input }: AssetLinkagePanelProps) {
  const { t } = useTranslation()
  const resolved = useMemo<AssetLinkageAuditResult>(
    () =>
      result ??
      auditAssetLinkage(
        // 注意：不传 snapshotRelationLines = 「本页未装载，未检查」；传 [] 才是「已装载且零条」。
        input ?? { characters: [], charactersLoaded: false, relationshipArtifact: null },
      ),
    [input, result],
  )

  const conflictCount = resolved.conflicts.length
  const unloaded = resolved.derivedEdgeCount === null

  return (
    <section
      data-testid="asset-linkage-panel"
      className="space-y-2 rounded-md border border-border/70 bg-card/60 p-3"
    >
      <header className="space-y-1">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
          <Link2 className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          {t("components.novelA.assetLinkagePanel.title")}
        </h3>
        <p className="text-xs text-muted-foreground" data-testid="asset-linkage-scope">
          {t("components.novelA.assetLinkagePanel.scope")}
          <span className="sr-only">contentHash unknown</span>
        </p>
      </header>

      <p className="text-xs text-muted-foreground" data-testid="asset-linkage-summary">
        {t("components.novelA.assetLinkagePanel.summaryDerivedLabel")}
        <b className="text-foreground">
          {resolved.derivedEdgeCount === null ? (
            <>
              {t("components.novelA.assetLinkagePanel.notApplicableUnloaded")}
              <span className="sr-only">{t("components.novelA.assetLinkagePanel.srNotApplicableUnloaded")}</span>
            </>
          ) : (
            t("components.novelA.assetLinkagePanel.edgeCount", { count: resolved.derivedEdgeCount })
          )}
        </b>
        {t("components.novelA.assetLinkagePanel.summaryArtifactLabel")}
        <b className="text-foreground">
          {resolved.artifactEdgeCount === null ? (
            <>
              {t("components.novelA.assetLinkagePanel.notApplicableUnmigrated")}
              <span className="sr-only">{t("components.novelA.assetLinkagePanel.srNotApplicableUnmigrated")}</span>
            </>
          ) : (
            t("components.novelA.assetLinkagePanel.edgeCount", { count: resolved.artifactEdgeCount })
          )}
        </b>
        {t("components.novelA.assetLinkagePanel.summaryConflictsLabel")}
        <b className="text-foreground">{conflictCount}</b>
        {t("components.novelA.assetLinkagePanel.summaryConflictsUnit")}
      </p>

      {unloaded ? (
        <p className="text-xs text-muted-foreground" data-testid="asset-linkage-unloaded">
          {t("components.novelA.assetLinkagePanel.unloadedNotice")}
        </p>
      ) : conflictCount === 0 ? (
        <p className="text-xs text-success-foreground" data-testid="asset-linkage-clean">
          {t("components.novelA.assetLinkagePanel.cleanNotice")}
        </p>
      ) : (
        <ul className="space-y-1.5" data-testid="asset-linkage-conflicts">
          {resolved.conflicts.map((conflict, index) => (
            <li
              key={`${conflict.code}-${index}`}
              data-testid={`asset-linkage-conflict-${conflict.code}-${index}`}
              className="rounded border border-warning/40 bg-warning/5 p-2 text-xs text-warning-foreground"
            >
              <b>{t(CONFLICT_CODE_LABEL_KEY[conflict.code])}</b>
              <span className="sr-only">{conflict.code}</span> · {conflict.left}
              {conflict.right ? ` → ${conflict.right}` : ""}
              <div className="mt-0.5 text-xs text-muted-foreground">{conflict.detail}</div>
            </li>
          ))}
        </ul>
      )}

      <ul className="space-y-0.5 text-xs text-muted-foreground" data-testid="asset-linkage-na">
        <li className="font-medium text-foreground">
          {t("components.novelA.assetLinkagePanel.naHeading")}
          <span className="sr-only">N/A</span>
        </li>
        {resolved.naItems
          ? resolved.naItems.map((item, index) => (
              <li key={`${item.key}-${index}`}>{t(item.key, { ...item.params, defaultValue: item.fallback })}</li>
            ))
          : resolved.na.map((line) => <li key={line}>{line}</li>)}
      </ul>
    </section>
  )
}
