// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { WorldBlueprint } from "@/lib/novel/canon"
import { createBookOptimizationPresetPolicy } from "@/lib/novel/book-optimization"
import {
  buildCharacterRelationGraph,
  CharacterRelationSection,
  classifyRelationTone,
} from "./character-relation-canvas"
import { buildWorldTopologyGraph, WorldTopologySection } from "./world-topology-canvas"
import { parseWorldTimelineEvents, WorldHistoryTimeline } from "./world-history-timeline"
import { BookQualityCharts, deriveBookQualitySeries } from "./book-quality-charts"
import { WikilinkAutocompletePopover } from "@/components/editor/wikilink-autocomplete"
import { BacklinksPanel } from "@/components/editor/backlinks-panel"

const sampleBlueprint: WorldBlueprint = {
  version: "1.0",
  worldType: "玄幻",
  layers: {
    axioms: ["灵气枯竭法则"],
    geography: ["青石镇", "云海宗"],
    magicSystem: ["灵脉吐纳"],
    history: ["300年前：仙门裂变", "十年前：青石镇大火"],
    conflicts: ["魔潮南下危机"],
  },
  crossRefs: [{ from: "magicSystem", to: "geography", term: "灵脉" }],
}

describe("Visual Studio & Backlinks Modules", () => {
  afterEach(cleanup)

  it("builds world topology graph and renders fallback nodes with click jump", () => {
    const graph = buildWorldTopologyGraph(sampleBlueprint, (key) => key)
    expect(graph.nodes).toHaveLength(13)
    expect(graph.edges).toHaveLength(1)

    const onSelectSection = vi.fn()
    render(<WorldTopologySection blueprint={sampleBlueprint} onSelectSection={onSelectSection} />)
    expect(screen.getByTestId("world-topology-section")).toBeTruthy()
    fireEvent.click(screen.getByTestId("world-topology-node-magicSystem"))
    expect(onSelectSection).toHaveBeenCalledWith("rules-origin")
  })

  it("parses and renders world history & conflicts timeline ribbon", () => {
    const events = parseWorldTimelineEvents(sampleBlueprint)
    expect(events).toHaveLength(3)
    expect(events[0]).toMatchObject({ era: "300年前", title: "仙门裂变", kind: "history" })
    expect(events[2]).toMatchObject({ kind: "conflict", title: "魔潮南下危机" })

    render(<WorldHistoryTimeline blueprint={sampleBlueprint} />)
    expect(screen.getByTestId("world-history-timeline")).toBeTruthy()
    expect(screen.getByText("仙门裂变")).toBeTruthy()
    expect(screen.getByText("魔潮南下危机")).toBeTruthy()
  })

  it("classifies character relation tones, builds radial graph, and filters interactively", () => {
    expect(classifyRelationTone("师徒情深")).toBe("ally")
    expect(classifyRelationTone("杀父宿敌")).toBe("rival")
    expect(classifyRelationTone("青梅竹马恋人")).toBe("bond")
    expect(classifyRelationTone("路人")).toBe("neutral")

    const graph = buildCharacterRelationGraph({
      characters: [{ id: "林砚", name: "林砚" }, { id: "苏晚", name: "苏晚" }],
      edges: [{ from: "林砚", to: "苏晚", label: "师徒" }],
      activeCharacterId: "林砚",
      toneFilter: "all",
    })
    expect(graph.nodes).toHaveLength(2)
    expect(graph.edges).toHaveLength(1)
    expect(graph.edges[0]?.data.tone).toBe("ally")

    const onSelect = vi.fn()
    render(
      <CharacterRelationSection
        characters={[{ id: "林砚", name: "林砚" }, { id: "苏晚", name: "苏晚" }]}
        relationEdges={[{ from: "林砚", to: "苏晚", description: "师徒", lastChapter: 3 }]}
        activeCharacterId="林砚"
        onSelectCharacter={onSelect}
      />,
    )
    expect(screen.getByTestId("character-relation-canvas-section")).toBeTruthy()
    fireEvent.click(screen.getByTestId("character-relation-node-苏晚"))
    expect(onSelect).toHaveBeenCalledWith("苏晚")
    fireEvent.click(screen.getByTestId("character-relation-filter-rival"))
    expect(screen.getByTestId("character-relation-canvas-section").textContent).toContain("0")
  })

  it("derives book quality skyline & radar series and renders interactive fallback chips", () => {
    const policy = createBookOptimizationPresetPolicy("serial_threshold_repair")
    const series = deriveBookQualitySeries({
      preflight: {
        projectPath: "/book",
        generatedAt: "2026-12-10T00:00:00Z",
        totalChapters: 2,
        flaggedChapters: 1,
        missingSnapshotChapters: [],
        openKbErrorCount: 0,
        openKbWarnCount: 0,
        longformHealthWarnings: [],
        items: [
          {
            chapterNumber: 1,
            filePath: "/book/wiki/ch01.md",
            title: "第一章",
            wordCount: 3000,
            hasSnapshot: true,
            bookRulesErrors: 1,
            bookRulesWarnings: 0,
            slopPenalty: 6.2,
            slopPer1k: 2.0,
            slopHitCount: 6,
            flagged: true,
            reasons: ["slop"],
          },
        ],
      },
      state: null,
      drafts: [
        {
          schemaVersion: "book-optimization/1.0",
          batchId: "b1",
          chapterNumber: 1,
          sourcePath: "/book/wiki/ch01.md",
          title: "第一章",
          originalContent: "原稿",
          candidateContent: "新稿",
          before: {
            p0Passed: false,
            p0ErrorCount: 1,
            p1Passed: false,
            p1ErrorCount: 1,
            slopPenalty: 6.2,
            slopPer1k: 2,
            slopHitCount: 6,
            p2Passed: false,
            p2Evaluated: true,
            sixDimScores: { thrill: 7, pacing: 7.5 },
            sixDimMedian: 7.25,
            overallPassed: false,
            failedReasons: ["p0"],
            weakestDimensions: ["thrill"],
          },
          after: {
            p0Passed: true,
            p0ErrorCount: 0,
            p1Passed: true,
            p1ErrorCount: 0,
            slopPenalty: 2.1,
            slopPer1k: 0.7,
            slopHitCount: 2,
            p2Passed: true,
            p2Evaluated: true,
            sixDimScores: { thrill: 8.8, pacing: 8.6 },
            sixDimMedian: 8.7,
            overallPassed: true,
            failedReasons: [],
            weakestDimensions: [],
          },
          retriesUsed: 1,
          status: "ready",
          degradedRollbackCount: 0,
          preserveMissing: [],
          repairNotes: [],
          createdAt: "2026-12-10T00:00:00Z",
          updatedAt: "2026-12-10T00:00:00Z",
        },
      ],
      policy,
    })

    expect(series?.mode).toBe("scores")
    expect(series?.improvedCount).toBe(1)
    expect(series?.avgAfterRadar?.thrill).toBe(8.8)

    const onSelectChapter = vi.fn()
    render(
      <BookQualityCharts
        preflight={null}
        state={null}
        drafts={[]}
        policy={policy}
        onSelectChapter={onSelectChapter}
      />,
    )
    expect(screen.queryByTestId("book-quality-charts")).toBeNull()

    render(
      <BookQualityCharts
        preflight={{
          projectPath: "/book",
          generatedAt: "2026-12-10T00:00:00Z",
          totalChapters: 1,
          flaggedChapters: 1,
          missingSnapshotChapters: [],
          openKbErrorCount: 0,
          openKbWarnCount: 0,
          longformHealthWarnings: [],
          items: [
            {
              chapterNumber: 3,
              filePath: "/book/wiki/ch03.md",
              title: "第三章",
              wordCount: 2500,
              hasSnapshot: true,
              bookRulesErrors: 0,
              bookRulesWarnings: 0,
              slopPenalty: 4.5,
              slopPer1k: 1.8,
              slopHitCount: 4,
              flagged: true,
              reasons: [],
            },
          ],
        }}
        state={null}
        drafts={[]}
        policy={policy}
        onSelectChapter={onSelectChapter}
      />,
    )
    fireEvent.click(screen.getByTestId("book-quality-chapter-chip-3"))
    expect(onSelectChapter).toHaveBeenCalledWith(3)
  })

  it("renders wikilink autocomplete popover and selects candidate on click", () => {
    const onSelect = vi.fn()
    render(
      <WikilinkAutocompletePopover
        query="林"
        position={{ top: 10, left: 20, placement: "below" }}
        candidates={[
          {
            slug: "林砚",
            label: "林砚",
            path: "/book/wiki/entities/林砚.md",
            relativePath: "entities/林砚.md",
            category: "entity",
          },
        ]}
        activeIndex={0}
        onHoverIndex={() => {}}
        onSelect={onSelect}
        onDismiss={() => {}}
      />,
    )
    fireEvent.click(screen.getByTestId("wikilink-candidate-林砚"))
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ slug: "林砚" }))
  })

  it("renders BacklinksPanel empty/drawer state safely when no file is selected", () => {
    render(
      <BacklinksPanel
        projectPath="/book"
        filePath={null}
        variant="drawer"
        onNavigate={() => {}}
      />,
    )
    expect(screen.getByTestId("backlinks-panel-drawer")).toBeTruthy()
  })
})
