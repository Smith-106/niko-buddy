// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import fs from "node:fs"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { renderToStaticMarkup } from "react-dom/server"
import { useTranslation } from "react-i18next"
import type { BookStyleProfile, DismantlingChapter, ExtractedCharacter } from "@/lib/novel/character"
import type { DoctorReport } from "@/lib/novel/governance"
import type { EvidenceSnapshot, Foreshadowing } from "@/lib/novel/memory"
import type { NovelReviewEntry, ReviewItem } from "@/stores/review-store"
import { canRenderCanvasCharts, escapeHtml } from "@/lib/visual-theme-palette"
import {
  deriveStatusDashboardVisualSeries,
  filterDashboardForeshadowingChainView,
  getSharedDashboardForeshadowingChainModel,
  StatusDashboardVisualCharts,
} from "./status-dashboard-charts"
import { StatusDashboardDetailCards } from "./status-dashboard-visuals"
import { buildForeshadowingChainModel, type ForeshadowingChainModel } from "./foreshadowing-visual-model"

vi.mock("./foreshadowing-visual-model", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./foreshadowing-visual-model")>()
  return {
    ...actual,
    buildForeshadowingChainModel: vi.fn(actual.buildForeshadowingChainModel),
  }
})
import {
  extractStyleTraitBadges,
  pickLatestChapterFile,
  StyleEngineRadarCard,
} from "./style-engine-radar-card"
import {
  computeRadialRingSpec,
  CreativeHubVisualCockpit,
  deriveFollowupBreakdown,
  FollowupVisualSummary,
  GatePipelineTrack,
} from "./governance-visual-widgets"
import {
  BookAnalysisVisualOverview,
  deriveBookAnalysisVisualSeries,
} from "./book-analysis-visual-charts"

const sampleStyleProfile: BookStyleProfile = {
  schemaVersion: 1,
  generatedAt: 1,
  sampledChapterIds: ["ch1"],
  narrativeDensity: "紧促克制",
  descriptionWeight: "白描少饰",
  emotionRendering: "借景藏情",
  sentenceStyle: "长短错落",
  rhetoricDensity: "低比喻",
  transitionStyle: "动作跳切",
  narrativeVoice: "第三人称限知",
  dialogueStyle: "留白机锋",
  thematicHabits: "宿命与抉择",
  constitution: "动作推进优先",
  samples: ["窗外雨声骤紧。"],
}

const sampleProse = [
  "“你真要今夜动身？”沈听寒扣紧腰间短刀，廊下灯影微微晃动。",
  "苏晚晴没有回头，只把密信折进袖口，冷声道：“再迟一刻，城门便封了。”",
  "马蹄声自长街尽头碾过青石板，夜雨砸在瓦檐上，碎成一片冷白。",
].join("\n\n")

const sampleSnapshot: EvidenceSnapshot = {
  cards: [
    {
      gate: "consistency",
      display: "fail",
      label: "未通过",
      score: null,
      evidenceCount: 2,
      replayId: "rp-1",
      modelId: null,
      promptArtifact: null,
      ts: "2026-12-10T00:00:00Z",
      hasEvent: true,
    },
    {
      gate: "anti_ai",
      display: "pass",
      label: "通过",
      score: 92,
      evidenceCount: 0,
      replayId: "rp-2",
      modelId: null,
      promptArtifact: null,
      ts: "2026-12-10T00:00:00Z",
      hasEvent: true,
    },
    {
      gate: "quality",
      display: "not_evaluated",
      label: "未评估",
      score: null,
      evidenceCount: 0,
      replayId: null,
      modelId: null,
      promptArtifact: null,
      ts: null,
      hasEvent: false,
    },
  ],
  gateEventCoverage: 0.67,
  promptLineageRate: null,
  budgetCost: { tokens: 0, wallclockMs: 0, calls: 0, eventsCounted: 0 },
  libraryHealth: [],
  blocked: true,
  blockingGate: "consistency",
}

const sampleCharacters: ExtractedCharacter[] = [
  {
    id: "c1",
    name: "沈听寒",
    aliases: [],
    importance: 9.5,
    category: "protagonist",
    firstAppearance: 1,
    lastAppearance: 20,
    appearanceCount: 18,
    description: "主角",
    personality: "沉稳",
    speechStyle: "简洁",
    relationships: [],
    keyEvents: [],
  },
  {
    id: "c2",
    name: "谢玄冥",
    aliases: [],
    importance: 8.2,
    category: "antagonist",
    firstAppearance: 2,
    lastAppearance: 19,
    appearanceCount: 11,
    description: "反派",
    personality: "阴鸷",
    speechStyle: "冷峭",
    relationships: [],
    keyEvents: [],
  },
]

const sampleChapters: DismantlingChapter[] = [
  { id: "ch1", chapterNumber: 1, title: "雨夜赴约", content: "雨夜灯火长街青石板。".repeat(120), status: "done" },
  { id: "ch2", chapterNumber: 2, title: "秘阁截杀", content: "刀光闪过屋脊瓦片。".repeat(160), status: "pending" },
]

describe("Visual Batch 2 Modules", () => {
  afterEach(cleanup)

  it("derives status dashboard entity/relation bars decoupled from foreshadowing and renders live ForeshadowingTimelineChain", () => {
    const foreshadowings: Foreshadowing[] = [
      { id: "f1", name: "已回收旧约", description: "", status: "resolved", plantedChapter: 1, advancedChapters: [], resolvedChapter: 4, relatedCharacters: [], relatedEvents: [], notes: "" },
      { id: "f2", name: "悬置玉佩", description: "", status: "planted", plantedChapter: 1, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
      { id: "f3", name: "近期暗线", description: "", status: "planted", plantedChapter: 9, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
    ]
    const series = deriveStatusDashboardVisualSeries({
      fullCounts: { character: 6, location: 3, chapter: 10 },
      edgeGroups: { APPEARS_IN: 12, KNOWS: 5 },
    })

    expect(Object.keys(series).sort()).toEqual(["entityBars", "relationBars"])
    expect(series.entityBars[0]?.key).toBe("chapter")
    expect(series.relationBars[0]?.count).toBe(12)

    render(
      <StatusDashboardVisualCharts
        fullCounts={{ character: 6, location: 3, chapter: 10 }}
        edgeGroups={{ APPEARS_IN: 12, KNOWS: 5 }}
        foreshadowingItems={foreshadowings}
        anchor={10}
      />,
    )
    expect(screen.getByTestId("status-dashboard-visual-charts")).toBeTruthy()
    expect(screen.getByTestId("foreshadowing-timeline-chain")).toBeTruthy()
    // 逾期伏笔 f2 排在时间链条首位
    const timelineRows = Array.from(document.querySelectorAll("[data-testid^='timeline-chain-row-']")).map((el) =>
      el.getAttribute("data-testid"),
    )
    expect(timelineRows[0]).toBe("timeline-chain-row-f2")

    fireEvent.click(screen.getByTestId("status-chart-tab-relations"))
    expect(screen.getByTestId("status-chart-tab-relations").getAttribute("aria-pressed")).toBe("true")
    fireEvent.click(screen.getByTestId("status-swimlane-filter-resolved"))
    expect(screen.getByTestId("status-swimlane-filter-resolved").getAttribute("aria-pressed")).toBe("true")
    expect(screen.getByTestId("timeline-chain-row-f1")).toBeTruthy()
    expect(screen.queryByTestId("timeline-chain-row-f2")).toBeNull()
  })

  it("extracts 9-dim style trait badges, picks latest chapter, and mounts StyleRadarPanel", () => {
    const badges = extractStyleTraitBadges(sampleStyleProfile)
    expect(badges).toHaveLength(9)
    expect(badges[0]?.key).toBe("narrativeVoice")

    const latest = pickLatestChapterFile([
      { name: "02-第二章.md", path: "/p/wiki/chapters/02-第二章.md", is_dir: false },
      { name: "12-第十二章.md", path: "/p/wiki/chapters/12-第十二章.md", is_dir: false },
      { name: "index.md", path: "/p/wiki/chapters/index.md", is_dir: false },
    ])
    expect(latest?.name).toBe("12-第十二章.md")

    render(
      <StyleEngineRadarCard
        projectPath="/p"
        targetStyle={sampleStyleProfile}
        sampleTextOverride={sampleProse}
        sampleLabelOverride="第 12 章"
      />,
    )
    expect(screen.getByTestId("style-trait-matrix").textContent).toContain("叙事视角")
    expect(screen.getByTestId("style-radar-svg")).toBeTruthy()
  })

  it("renders governance gate pipeline, creative health cockpit with jumpable tiles, and followup progress ring", () => {
    const ring = computeRadialRingSpec(3, 4)
    expect(ring.pct).toBe(75)

    const onSelectGate = vi.fn()
    render(<GatePipelineTrack snapshot={sampleSnapshot} onSelectGate={onSelectGate} />)
    fireEvent.click(screen.getByTestId("gate-pipeline-node-consistency"))
    expect(onSelectGate).toHaveBeenCalledWith("consistency")
    expect(screen.getByTestId("gate-pipeline-node-quality").textContent).toContain("未评估")

    cleanup()
    const report: DoctorReport = {
      verdict: "degraded",
      findings: [
        { id: "status-json", name: "会话状态", severity: "ok", message: "ok" },
        { id: "fts-index", name: "全文检索", severity: "warn", message: "missing" },
      ],
    }
    const onOpenView = vi.fn()
    render(
      <CreativeHubVisualCockpit
        report={report}
        snapshot={sampleSnapshot}
        findingPlainLabels={{ "fts-index": { title: "全文检索", body: "需重建" } }}
        onOpenView={onOpenView}
        resolveFindingView={() => ({ view: "diagnosticsCenter", label: "前往诊断" })}
        resolveGateView={() => ({ view: "reviewCenter", label: "前往审稿" })}
      />,
    )
    fireEvent.click(screen.getByTestId("creative-signal-tile-fts-index"))
    expect(onOpenView).toHaveBeenCalledWith("diagnosticsCenter")
    fireEvent.click(screen.getByTestId("gate-pipeline-node-consistency"))
    expect(onOpenView).toHaveBeenCalledWith("reviewCenter")

    cleanup()
    const items: ReviewItem[] = [
      { id: "r1", type: "contradiction", title: "时间矛盾", description: "", options: [], resolved: false, createdAt: 1 },
      { id: "r2", type: "suggestion", title: "节奏建议", description: "", options: [], resolved: true, createdAt: 2 },
    ]
    const entries: NovelReviewEntry[] = [
      { id: "e1", chapterNumber: 2, results: [], createdAt: "2026-12-10", resolved: false },
    ]
    const breakdown = deriveFollowupBreakdown(items, entries, {
      contradiction: "矛盾",
      duplicate: "重复",
      "missing-page": "缺页",
      confirm: "待确认",
      suggestion: "建议",
    })
    expect(breakdown).toHaveLength(3)

    render(
      <FollowupVisualSummary
        snapshot={sampleSnapshot}
        pendingCount={2}
        resolvedCount={1}
        items={items}
        novelReviewEntries={entries}
        loopClosureRate={0.5}
        typeLabels={{ contradiction: "矛盾", duplicate: "重复", "missing-page": "缺页", confirm: "待确认", suggestion: "建议" }}
      />,
    )
    expect(screen.getByTestId("followup-visual-summary")).toBeTruthy()
  })

  it("derives book analysis character weights & chapter rhythm and stays SSR-safe", () => {
    const series = deriveBookAnalysisVisualSeries({
      characters: sampleCharacters,
      chapters: sampleChapters,
    })
    expect(series.topCharacters[0]?.name).toBe("沈听寒")
    expect(series.categoryCounts.protagonist).toBe(1)
    expect(series.categoryCounts.antagonist).toBe(1)
    expect(series.chapterRhythm).toHaveLength(2)
    expect(series.avgCharCount).toBeGreaterThan(1000)

    const ssrHtml = renderToStaticMarkup(
      <BookAnalysisVisualOverview
        characters={sampleCharacters}
        dismantlingChapters={sampleChapters}
        selectedCharacterId="c1"
      />,
    )
    expect(ssrHtml).toContain("核心角色戏份权重")
    expect(ssrHtml).toContain("拆书章节字数节奏")

    const onSelectCharacter = vi.fn()
    render(
      <BookAnalysisVisualOverview
        characters={sampleCharacters}
        dismantlingChapters={sampleChapters}
        selectedCharacterId="c1"
        onSelectCharacter={onSelectCharacter}
      />,
    )
    fireEvent.click(screen.getByTestId("book-analysis-weight-bar-c2"))
    expect(onSelectCharacter).toHaveBeenCalledWith("c2")
  })

  it("supports Issue #56 structureProfile metrics, >30-chapter pagination, and Golden Three summary card", () => {
    const manyBeats = Array.from({ length: 45 }, (_, idx) => ({
      chapterNumber: idx + 1,
      chapterId: `ch-${idx + 1}`,
      title: `第${idx + 1}章`,
      charCount: 3000 + (idx % 5) * 200,
      dialogueRatio: 0.35,
      conflict: "冲突",
      infoGap: "信息差",
      payoffType: (idx % 3 === 0 ? "face_slap" : "none") as "face_slap" | "none",
      tensionScore: 6 + (idx % 4),
      hookType: (idx % 2 === 0 ? "crisis_imminent" : "mystery_seed") as "crisis_imminent" | "mystery_seed",
      hookExcerpt: "危机逼近！",
    }))
    const structureProfile = {
      schemaVersion: 1 as const,
      generatedAt: 1,
      analyzedChapterRange: { start: 1, end: 45 },
      goldenThree: {
        firstConflictCharOffset: 95,
        protagonistDilemmaChapter: 1,
        goldfingerOrHookChapter: 2,
        firstPayoffChapter: 3,
        openingRetentionSummary: "开局 95 字抛冲突，前 3 章快速兑现首轮反转。",
        openingHooks: [],
      },
      chapterBeats: manyBeats,
      hookCounts: {
        crisis_imminent: 23,
        info_gap_reveal: 0,
        faction_pressure: 0,
        emotional_break: 0,
        profit_reversal: 0,
        mystery_seed: 22,
        other: 0,
      },
      payoffCounts: {
        face_slap: 15,
        upgrade: 0,
        harvest: 0,
        reversal: 0,
        comedy: 0,
        angst: 0,
        mystery_reveal: 0,
        none: 30,
      },
      worldviewGoldfinger: {
        highConceptPitch: "高压职场修仙逆袭",
        goldfingerCoreRule: "推演代价机制",
        costOrCooldown: "消耗寿元",
        upgradeLoop: "任务→筹码→跃迁",
        volumeArcPattern: "每卷30章大高潮",
      },
      desensitizedTemplate: {
        schemaVersion: 1 as const,
        generatedAt: 1,
        openingBeatPattern: [],
        chapterMicroBeatCycle: [],
        volumeArcTemplate: "",
        hookDistributionGuide: "",
        antiPlagiarismNotice: "严禁抄袭",
      },
      llmEnhanced: false,
    }

    const page2 = deriveBookAnalysisVisualSeries({
      structureProfile,
      maxChapters: 30,
      chapterOffset: 30,
    })
    expect(page2.totalChapters).toBe(45)
    expect(page2.chapterRhythm).toHaveLength(15)
    expect(page2.chapterRhythm[0]?.chapterNumber).toBe(31)
    expect(page2.hasStructureMetrics).toBe(true)
    expect(page2.avgTension).toBeGreaterThan(6)

    render(
      <BookAnalysisVisualOverview
        characters={sampleCharacters}
        structureProfile={structureProfile}
      />,
    )
    expect(screen.getByTestId("book-analysis-golden-three-card")).toBeTruthy()
    expect(screen.getByTestId("book-analysis-metric-tension")).toBeTruthy()
    expect(screen.getByTestId("book-analysis-range-page-1")).toBeTruthy()
    fireEvent.click(screen.getByTestId("book-analysis-metric-tension"))
    fireEvent.click(screen.getByTestId("book-analysis-range-page-1"))
    expect(screen.getByText(/共 15 章/)).toBeTruthy()
  })

  it("escapes untrusted HTML for tooltips, filters swimlane before truncating, and enforces defensive P0>P1>P2 ordering", () => {
    expect(escapeHtml(`<img src=x onerror="alert('xss')">&`)).toBe(
      "&lt;img src=x onerror=&quot;alert(&#39;xss&#39;)&quot;&gt;&amp;",
    )
    expect(canRenderCanvasCharts()).toBe(false)

    // 13 open + 1 resolved: filtering resolved in live ForeshadowingTimelineChain must NOT return empty
    const manyForeshadowings: Foreshadowing[] = [
      ...Array.from({ length: 13 }, (_, idx) => ({
        id: `open-${idx + 1}`,
        name: `未收伏笔 ${idx + 1}`,
        description: "",
        status: "planted" as const,
        plantedChapter: 1,
        advancedChapters: [],
        relatedCharacters: [],
        relatedEvents: [],
        notes: "",
      })),
      {
        id: "resolved-1",
        name: "已回收主线",
        description: "",
        status: "resolved" as const,
        plantedChapter: 2,
        advancedChapters: [],
        resolvedChapter: 6,
        relatedCharacters: [],
        relatedEvents: [],
        notes: "",
      },
    ]
    const baseModel = getSharedDashboardForeshadowingChainModel({
      items: manyForeshadowings,
      anchor: 12,
      stopWordsRaw: "",
    })
    const resolvedOnly = filterDashboardForeshadowingChainView(baseModel, "resolved", "all")
    expect(resolvedOnly.rows).toHaveLength(1)
    expect(resolvedOnly.rows[0]?.item.id).toBe("resolved-1")

    render(
      <StatusDashboardVisualCharts
        fullCounts={{ character: 2 }}
        edgeGroups={{}}
        foreshadowingItems={manyForeshadowings}
        anchor={12}
      />,
    )
    fireEvent.click(screen.getByTestId("status-swimlane-filter-resolved"))
    expect(screen.getByTestId("timeline-chain-row-resolved-1")).toBeTruthy()
    expect(screen.queryByTestId("timeline-chain-row-open-1")).toBeNull()
    cleanup()

    // Volume-prefixed chapter filenames: vol1-ch05.md must outrank vol2-ch01.md
    const latestVol = pickLatestChapterFile([
      { name: "vol2-ch01.md", path: "/p/wiki/chapters/vol2-ch01.md", is_dir: false },
      { name: "vol1-ch05.md", path: "/p/wiki/chapters/vol1-ch05.md", is_dir: false },
    ])
    expect(latestVol?.name).toBe("vol1-ch05.md")

    // Defensive P0 > P1 > P2 ordering + R-04 guard even with reversed input
    const shuffledSnapshot: EvidenceSnapshot = {
      ...sampleSnapshot,
      cards: [
        { ...sampleSnapshot.cards[2], display: "pass", hasEvent: false },
        sampleSnapshot.cards[1],
        sampleSnapshot.cards[0],
      ],
    }
    const { container } = render(<GatePipelineTrack snapshot={shuffledSnapshot} />)
    const ids = Array.from(container.querySelectorAll("[data-testid^='gate-pipeline-node-']")).map((el) =>
      el.getAttribute("data-testid"),
    )
    expect(ids).toEqual([
      "gate-pipeline-node-consistency",
      "gate-pipeline-node-anti_ai",
      "gate-pipeline-node-quality",
    ])
    expect(screen.getByTestId("gate-pipeline-node-quality").className).not.toContain("border-success")
  })

  it("REV2-005 & REV2-029: live chain model delegates overdue & watermark to SSOT, removes dead swimlane canvas, and deduplicates sibling cards", async () => {
    // 1. 死代码 StatusForeshadowingSwimlaneCanvas 与 swimlaneColor 已彻底移除
    const echartsSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/novel/status-dashboard-echarts.tsx"),
      "utf-8",
    )
    expect(echartsSource).not.toContain("StatusForeshadowingSwimlaneCanvas")
    expect(echartsSource).not.toContain("swimlaneColor")
    expect(echartsSource).toContain("useResponsiveEChart")

    const items: Foreshadowing[] = [
      {
        id: "adv-fresh",
        name: "近期已推进",
        description: "",
        status: "advanced",
        plantedChapter: 1,
        advancedChapters: [18],
        relatedCharacters: [],
        relatedEvents: [],
        notes: "",
      },
      {
        id: "adv-stale",
        name: "十章未推进",
        description: "",
        status: "advanced",
        plantedChapter: 1,
        advancedChapters: [5],
        relatedCharacters: [],
        relatedEvents: [],
        notes: "",
      },
      {
        id: "adv-empty",
        name: "空推进列表",
        description: "",
        status: "advanced",
        plantedChapter: 1,
        advancedChapters: [],
        relatedCharacters: [],
        relatedEvents: [],
        notes: "",
      },
      {
        id: "planted-by-adv-watermark",
        name: "随推进水位过期",
        description: "",
        status: "planted",
        plantedChapter: 1,
        advancedChapters: [],
        relatedCharacters: [],
        relatedEvents: [],
        notes: "",
      },
    ]

    // 2. anchor=20：adv-fresh 保持 normal；adv-stale 与 planted-by-adv-watermark 逾期；adv-empty 保持 normal
    const model = getSharedDashboardForeshadowingChainModel({
      items,
      anchor: 20,
      stopWordsRaw: "",
    })
    const byId = new Map(model.allRows.map((row) => [row.item.id, row]))
    expect(byId.get("adv-fresh")?.debtLevel).toBe("normal")
    expect(byId.get("adv-stale")?.debtLevel === "critical" || byId.get("adv-stale")?.debtLevel === "warning").toBe(true)
    expect(byId.get("adv-empty")?.debtLevel).toBe("normal")
    expect(
      byId.get("planted-by-adv-watermark")?.debtLevel === "critical" ||
        byId.get("planted-by-adv-watermark")?.debtLevel === "warning",
    ).toBe(true)

    // anchor 低于 advancedChapters 时，水位仍计入 advancedChapters (=14)
    const lowAnchorItems: Foreshadowing[] = [
      {
        id: "adv-high",
        name: "高章推进",
        description: "",
        status: "advanced",
        plantedChapter: 2,
        advancedChapters: [14],
        relatedCharacters: [],
        relatedEvents: [],
        notes: "",
      },
      {
        id: "planted-early",
        name: "早埋未推进",
        description: "",
        status: "planted",
        plantedChapter: 1,
        advancedChapters: [],
        relatedCharacters: [],
        relatedEvents: [],
        notes: "",
      },
    ]
    const lowAnchorModel = getSharedDashboardForeshadowingChainModel({
      items: lowAnchorItems,
      anchor: 5,
      stopWordsRaw: "",
    })
    expect(lowAnchorModel.maxChapter).toBe(14)
    const plantedEarly = lowAnchorModel.allRows.find((r) => r.item.id === "planted-early")
    expect(plantedEarly?.debtLevel === "critical" || plantedEarly?.debtLevel === "warning").toBe(true)

    // 3. 兄弟卡片去重：StatusDashboardVisualCharts + StatusDashboardDetailCards 共享同一份 buildForeshadowingChainModel 调用（仅 1 次）
    const siblingItems: Foreshadowing[] = [
      { id: "sib-1", name: "寒玉佩", description: "沈听寒贴身信物", status: "planted", plantedChapter: 1, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
      { id: "sib-2", name: "密信旧约", description: "", status: "resolved", plantedChapter: 2, advancedChapters: [5], resolvedChapter: 9, relatedCharacters: [], relatedEvents: [], notes: "" },
    ]
    const knownEntities = ["沈听寒", "苏晚晴"]
    const mockedBuild = vi.mocked(buildForeshadowingChainModel)
    mockedBuild.mockClear()

    function SiblingDashboardHarness({ injectedModel }: { readonly injectedModel?: ForeshadowingChainModel }) {
      const { t } = useTranslation()
      return (
        <>
          <StatusDashboardVisualCharts
            fullCounts={{ character: 4, chapter: 12 }}
            edgeGroups={{ KNOWS: 3 }}
            foreshadowingItems={siblingItems}
            anchor={12}
            knownEntities={knownEntities}
            chainModel={injectedModel}
          />
          <StatusDashboardDetailCards
            fullCounts={{ character: 4, chapter: 12 }}
            edgeGroups={{ KNOWS: 3 }}
            edgeCount={3}
            characterRows={{ matched: [], unmodeledCount: 0 }}
            foreshadowingView={{
              statusCounts: { planted: 1, resolved: 1 },
              debt: { debtScore: 85, criticalCount: 1, warningCount: 0, totalUnresolved: 1 },
              visible: siblingItems,
              hiddenCount: 0,
              total: siblingItems.length,
            }}
            foreshadowingItems={siblingItems}
            anchor={12}
            knownEntities={knownEntities}
            chainModel={injectedModel}
            canonFacts={[]}
            canonCapped={false}
            canonCap={500}
            canonJoin={{ ruleCount: 0, timelineCount: 0 }}
            tauriHost={false}
            emptyText="暂无数据"
            t={t}
          />
        </>
      )
    }

    render(<SiblingDashboardHarness />)
    expect(mockedBuild).toHaveBeenCalledTimes(1)

    // 切换伏笔筛选与明细卡时间线页签均不重复调用 buildForeshadowingChainModel
    fireEvent.click(screen.getByTestId("status-swimlane-filter-open"))
    fireEvent.click(screen.getByTestId("status-swimlane-filter-resolved"))
    fireEvent.click(screen.getByTestId("status-swimlane-filter-all"))
    fireEvent.click(screen.getByTestId("dashboard-foreshadowing-tab-timeline"))
    expect(mockedBuild).toHaveBeenCalledTimes(1)
    cleanup()

    // 显式透传预计算 chainModel 时 0 次额外调用
    const precomputed = buildForeshadowingChainModel({ items: siblingItems, anchor: 12, knownEntities })
    mockedBuild.mockClear()
    render(<SiblingDashboardHarness injectedModel={precomputed} />)
    expect(mockedBuild).not.toHaveBeenCalled()
    cleanup()

    // 4. 章节滑窗切片委托 SSOT filterForeshadowingChainModel，不触发重复建索引
    const wideItems: Foreshadowing[] = [
      { id: "early-closed", name: "早期已结", description: "", status: "resolved", plantedChapter: 1, advancedChapters: [], resolvedChapter: 5, relatedCharacters: [], relatedEvents: [], notes: "" },
      { id: "late-open", name: "近章新线", description: "", status: "planted", plantedChapter: 45, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
    ]
    mockedBuild.mockClear()
    const wideModel = getSharedDashboardForeshadowingChainModel({
      items: wideItems,
      anchor: 50,
      stopWordsRaw: "",
    })
    expect(mockedBuild).toHaveBeenCalledTimes(1)
    const recentSlice = filterDashboardForeshadowingChainView(wideModel, "all", "recent-30")
    expect(recentSlice.rows.map((r) => r.item.id)).toEqual(["late-open"])
    expect(recentSlice.viewStartChapter).toBe(21)
    expect(recentSlice.viewEndChapter).toBe(50)
    expect(mockedBuild).toHaveBeenCalledTimes(1)
  })
})
