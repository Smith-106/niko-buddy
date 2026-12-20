/**
 * asset-extraction-gap-panel.tsx — 「正文有、资产没有」的只读缺口面板。
 *
 * 续写 / 拆书共用：把「正文里已经出现、但资产库还没接」的人物与关系列出来，
 * 并给**可直接粘去草稿区**的补充建议（Draft-first：本面板不写任何文件）。
 */

import { useMemo } from "react"
import { FileSearch } from "lucide-react"

import { detectAssetExtractionGaps } from "@/lib/novel/skills"
import type { ExtractionGapInput, ExtractionGapProjection } from "@/lib/novel/skills"

export interface AssetExtractionGapPanelProps {
  /** 注入投影结果（测试可替换）。 */
  readonly projection?: ExtractionGapProjection
  /** 注入输入（未给 projection 时用于计算）。 */
  readonly input?: ExtractionGapInput
}

const EMPTY_INPUT: ExtractionGapInput = {
  chapterNumber: null,
  chapterText: "",
  characters: [],
  charactersLoaded: false,
  wikiCharacterNames: [],
  wikiLoaded: false,
}

const GAP_CODE_LABEL = {
  character_not_in_state: "人物未入库",
  relationship_not_in_state: "关系未入库",
} as const

export function AssetExtractionGapPanel({ projection, input }: AssetExtractionGapPanelProps) {
  const resolved = useMemo<ExtractionGapProjection>(
    () => projection ?? detectAssetExtractionGaps(input ?? EMPTY_INPUT),
    [input, projection],
  )

  const gapCount = resolved.gaps.length

  return (
    <section
      data-testid="asset-extraction-gap-panel"
      className="space-y-2 rounded-md border border-border/70 bg-card/60 p-3"
    >
      <header className="space-y-1">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
          <FileSearch className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          资产提取缺口（只读诊断）
        </h3>
        <p className="text-xs text-muted-foreground" data-testid="asset-extraction-gap-scope">
          只列缺口并提供草稿建议：本面板不新建实体、不改写资产。世界构建与场景暂未结构化，默认标记为不适用，不猜测实体以免污染资产库。
        </p>
      </header>

      <p className="text-xs text-muted-foreground" data-testid="asset-extraction-gap-summary">
        正文识别到人物：<b className="text-foreground">{resolved.counts.mentionedCharacters}</b> 人 · wiki 人物实体：
        <b className="text-foreground">{resolved.counts.wikiCharacters}</b> · 角色状态：
        <b className="text-foreground">{resolved.counts.stateCharacters}</b> 人 · 缺口：
        {resolved.checked ? (
          <>
            <b className="text-foreground">{gapCount}</b> 条
          </>
        ) : (
          <>
            暂未检查（未装载或无正文，不显示 0）
            <span className="sr-only">N/A</span>
          </>
        )}
      </p>

      {gapCount === 0 ? (
        <p
          className="text-xs text-muted-foreground"
          data-testid="asset-extraction-gap-empty"
        >
          暂无可判定的缺口（若上方提示未装载或无正文，这行
          <strong className="font-semibold text-foreground">不代表</strong>
          资产已齐）。
        </p>
      ) : (
        <ul className="grid grid-cols-1 gap-2 lg:grid-cols-2" data-testid="asset-extraction-gap-list">
          {resolved.gaps.map((gap, index) => (
            <li
              key={`${gap.code}-${index}`}
              // 序号按 code 各自计数：断言「人物缺口 0 号」「关系缺口 0 号」不受另一类插入影响。
              data-testid={`asset-extraction-gap-${gap.code}-${
                resolved.gaps.slice(0, index).filter((item) => item.code === gap.code).length
              }`}
              className="rounded border border-info/40 bg-info/10 p-2.5 text-xs text-info-foreground"
            >
              <b>{GAP_CODE_LABEL[gap.code]}</b>
              <span className="sr-only">{gap.code}</span> · {gap.subject}
              <div className="mt-0.5 text-xs text-muted-foreground">{gap.detail}</div>
              <div className="text-xs text-muted-foreground">证据：{gap.evidence}</div>
            </li>
          ))}
        </ul>
      )}

      {resolved.proposals.length > 0 ? (
        <details className="text-xs text-muted-foreground" data-testid="asset-extraction-gap-proposals">
          <summary className="cursor-pointer font-medium text-foreground">
            补充建议（{resolved.proposals.length} 条，贴入草稿区并确认采纳后生效
            <span className="sr-only">accept</span>）
          </summary>
          <ul className="mt-1.5 space-y-1.5">
            {resolved.proposals.map((proposal, index) => (
              <li
                key={`${proposal.kind}-${index}`}
                data-testid={`asset-extraction-proposal-${proposal.kind}-${index}`}
              >
                <b className="text-foreground">{proposal.title}</b>
                <div>{proposal.body}</div>
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      <ul className="space-y-0.5 text-xs text-muted-foreground" data-testid="asset-extraction-gap-na">
        <li className="font-medium text-foreground">
          不适用说明<span className="sr-only">N/A</span>
        </li>
        {resolved.na.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </section>
  )
}
