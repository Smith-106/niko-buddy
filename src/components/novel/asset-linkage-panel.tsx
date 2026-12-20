/**
 * asset-linkage-panel.tsx — 资产联动一致性（**只读诊断**）面板。
 *
 * 挂在既有资产库视图里，不新增导航页、不自动修复：产物是带 contentHash 的不可变
 * 快照，改写只能走既有迁移入口。这里只把「谁陈旧 / 哪条事实没回填 / 图谱边缺多」列清，
 * 并明确写出哪些面 N/A（没有数据 ≠ 不一致）。
 */

import { useMemo } from "react"
import { Link2 } from "lucide-react"

import { auditAssetLinkage } from "@/lib/novel/skills"
import type { AssetLinkageAuditInput, AssetLinkageAuditResult } from "@/lib/novel/skills"

export interface AssetLinkagePanelProps {
  /** 注入审计结果（测试可替换）。 */
  readonly result?: AssetLinkageAuditResult
  /** 注入输入（未给 result 时用于计算）。 */
  readonly input?: AssetLinkageAuditInput
}

const CONFLICT_CODE_LABEL = {
  relationship_edge_drift: "产物已陈旧",
  snapshot_relation_not_in_state: "快照关系未回填",
  graph_edge_missing: "图谱缺失关系边",
  graph_edge_unbacked: "图谱存在未登记边",
} as const

export function AssetLinkagePanel({ result, input }: AssetLinkagePanelProps) {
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
          资产联动一致性（只读诊断）
        </h3>
        <p className="text-xs text-muted-foreground" data-testid="asset-linkage-scope">
          只比对、不改写：资产产物为带内容指纹的不可变快照，如需重建请使用上方迁移入口；关系语义统一标记为「未分类」，不自动猜测种类。
          <span className="sr-only">contentHash unknown</span>
        </p>
      </header>

      <p className="text-xs text-muted-foreground" data-testid="asset-linkage-summary">
        角色状态关系边：
        <b className="text-foreground">
          {resolved.derivedEdgeCount === null ? (
            <>
              不适用（未装载）
              <span className="sr-only">N/A（未装载）</span>
            </>
          ) : `${resolved.derivedEdgeCount} 条`}
        </b>{" "}
        · 已存产物：
        <b className="text-foreground">
          {resolved.artifactEdgeCount === null ? (
            <>
              不适用（未迁移）
              <span className="sr-only">N/A（未迁移）</span>
            </>
          ) : `${resolved.artifactEdgeCount} 条`}
        </b>{" "}
        · 冲突：<b className="text-foreground">{conflictCount}</b> 条
      </p>

      {unloaded ? (
        <p className="text-xs text-muted-foreground" data-testid="asset-linkage-unloaded">
          角色状态尚未装载：比对面整段不适用，不能当成「暂无不一致」。
        </p>
      ) : conflictCount === 0 ? (
        <p className="text-xs text-success-foreground" data-testid="asset-linkage-clean">
          暂未发现联动不一致（缺失面见下方不适用说明，不要当成「全部一致」）。
        </p>
      ) : (
        <ul className="space-y-1.5" data-testid="asset-linkage-conflicts">
          {resolved.conflicts.map((conflict, index) => (
            <li
              key={`${conflict.code}-${index}`}
              data-testid={`asset-linkage-conflict-${conflict.code}-${index}`}
              className="rounded border border-warning/40 bg-warning/5 p-2 text-xs text-warning-foreground"
            >
              <b>{CONFLICT_CODE_LABEL[conflict.code]}</b>
              <span className="sr-only">{conflict.code}</span> · {conflict.left}
              {conflict.right ? ` → ${conflict.right}` : ""}
              <div className="mt-0.5 text-xs text-muted-foreground">{conflict.detail}</div>
            </li>
          ))}
        </ul>
      )}

      <ul className="space-y-0.5 text-xs text-muted-foreground" data-testid="asset-linkage-na">
        <li className="font-medium text-foreground">
          不适用与非冲突说明<span className="sr-only">N/A</span>
        </li>
        {resolved.na.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </section>
  )
}
