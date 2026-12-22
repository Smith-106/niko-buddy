/**
 * asset-extraction-gap-panel.tsx — 「正文有、资产没有」的只读缺口面板。
 *
 * 续写 / 拆书共用：把「正文里已经出现、但资产库还没接」的人物与关系列出来，
 * 并给**可直接粘去草稿区**的补充建议（Draft-first：本面板不写任何文件）。
 */

import { useMemo } from "react"
import { useTranslation } from "react-i18next"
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

const GAP_CODE_LABEL_KEY = {
  character_not_in_state: "components.novelA.assetExtractionGapPanel.gapCharacterNotInState",
  relationship_not_in_state: "components.novelA.assetExtractionGapPanel.gapRelationshipNotInState",
} as const

export function AssetExtractionGapPanel({ projection, input }: AssetExtractionGapPanelProps) {
  const { t } = useTranslation()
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
          {t("components.novelA.assetExtractionGapPanel.title")}
        </h3>
        <p className="text-xs text-muted-foreground" data-testid="asset-extraction-gap-scope">
          {t("components.novelA.assetExtractionGapPanel.scope")}
        </p>
      </header>

      <p className="text-xs text-muted-foreground" data-testid="asset-extraction-gap-summary">
        {t("components.novelA.assetExtractionGapPanel.summaryMentionedLabel")}
        <b className="text-foreground">{resolved.counts.mentionedCharacters}</b>
        {t("components.novelA.assetExtractionGapPanel.summaryWikiLabel")}
        <b className="text-foreground">{resolved.counts.wikiCharacters}</b>
        {t("components.novelA.assetExtractionGapPanel.summaryStateLabel")}
        <b className="text-foreground">{resolved.counts.stateCharacters}</b>
        {t("components.novelA.assetExtractionGapPanel.summaryGapsLabel")}
        {resolved.checked ? (
          <>
            <b className="text-foreground">{gapCount}</b>
            {t("components.novelA.assetExtractionGapPanel.summaryGapUnit")}
          </>
        ) : (
          <>
            {t("components.novelA.assetExtractionGapPanel.summaryUnchecked")}
            <span className="sr-only">N/A</span>
          </>
        )}
      </p>

      {gapCount === 0 ? (
        <p
          className="text-xs text-muted-foreground"
          data-testid="asset-extraction-gap-empty"
        >
          {t("components.novelA.assetExtractionGapPanel.emptyPrefix")}
          <strong className="font-semibold text-foreground">
            {t("components.novelA.assetExtractionGapPanel.emptyStrong")}
          </strong>
          {t("components.novelA.assetExtractionGapPanel.emptySuffix")}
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
              <b>{t(GAP_CODE_LABEL_KEY[gap.code])}</b>
              <span className="sr-only">{gap.code}</span> · {gap.subject}
              <div className="mt-0.5 text-xs text-muted-foreground">{gap.detail}</div>
              <div className="text-xs text-muted-foreground">
                {t("components.novelA.assetExtractionGapPanel.evidenceLabel")}
                {gap.evidence}
              </div>
            </li>
          ))}
        </ul>
      )}

      {resolved.proposals.length > 0 ? (
        <details className="text-xs text-muted-foreground" data-testid="asset-extraction-gap-proposals">
          <summary className="cursor-pointer font-medium text-foreground">
            {t("components.novelA.assetExtractionGapPanel.proposalsSummaryPrefix", {
              count: resolved.proposals.length,
            })}
            <span className="sr-only">accept</span>
            {t("components.novelA.assetExtractionGapPanel.proposalsSummarySuffix")}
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
          {t("components.novelA.assetExtractionGapPanel.naHeading")}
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
