// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { setupDomGlobals } from "@/test-helpers/component-test-utils"
import type { WorldBlueprint } from "@/lib/novel/canon"
import type { SettingProjection } from "@/lib/novel/control-plane"
import {
  WorldLayerCoverageStrip,
  WorldLibraryFindingsSection,
  WorldLibraryRightRail,
  WorldLibrarySettingCenterSection,
  buildWorldNavItems,
  buildWorldOverviewTiles,
} from "./world-library-editorial"

const t = (key: string) => key

function makeBlueprint(): WorldBlueprint {
  return {
    layers: {
      axioms: [{ id: "a1", title: "铁律", summary: "" }],
      geography: [],
    },
    locations: [{ id: "l1", name: "北境" }],
    planes: [{ id: "p1", name: "现世" }],
  } as unknown as WorldBlueprint
}

beforeEach(() => {
  setupDomGlobals()
})

afterEach(() => {
  cleanup()
})

describe("world-library-editorial", () => {
  it("builds nav items and overview tiles with and without blueprint", () => {
    const bp = makeBlueprint()
    const emptyNav = buildWorldNavItems({ t, blueprint: null, filledLayers: 0, totalLayers: 13, findingsCount: 0, relationsCount: 0 })
    expect(emptyNav[0]?.count).toBeUndefined()

    const filledNav = buildWorldNavItems({ t, blueprint: bp, filledLayers: 1, totalLayers: 13, findingsCount: 2, relationsCount: 3 })
    expect(filledNav.find((n) => n.id === "nature-geo")?.count).toBe(2)

    const onSelect = vi.fn()
    const tiles = buildWorldOverviewTiles({ t, blueprint: bp, relationsCount: 3, onSelectSection: onSelect })
    expect(tiles).toHaveLength(6)
    tiles.forEach((tile) => tile.onClick?.())
    expect(onSelect).toHaveBeenCalledTimes(6)
  })

  it("renders findings and setting center sections across all states", () => {
    const { rerender } = render(<WorldLibraryFindingsSection findings={[]} />)
    expect(screen.getByTestId("world-library-findings-empty")).toBeInTheDocument()
    rerender(
      <WorldLibraryFindingsSection
        findings={[
          { code: "E1", severity: "error", message: "致命缺项" },
          { code: "W1", severity: "warning", message: "建议补充", layer: "history" },
        ] as unknown as Parameters<typeof WorldLibraryFindingsSection>[0]["findings"]}
      />,
    )
    expect(screen.getByTestId("world-library-finding-0")).toBeInTheDocument()
    expect(screen.getByTestId("world-library-finding-1")).toBeInTheDocument()

    const settingView = render(
      <WorldLibrarySettingCenterSection setting={null} settingError="io boom" settingLoading={false} structuredEntries={[]} />,
    )
    expect(screen.getByTestId("setting-center-error")).toBeInTheDocument()
    settingView.rerender(
      <WorldLibrarySettingCenterSection setting={null} settingError={null} settingLoading={true} structuredEntries={[]} />,
    )
    expect(screen.getByTestId("setting-center-loading")).toBeInTheDocument()
    settingView.rerender(
      <WorldLibrarySettingCenterSection setting={null} settingError={null} settingLoading={false} structuredEntries={[]} />,
    )
    expect(screen.getByTestId("setting-center-empty")).toBeInTheDocument()

    const setting = {
      cast: [
        { name: "林渊", location: null, lastChapter: null, isAlive: false },
        { name: "沈清", location: "京城", lastChapter: 5, isAlive: true },
      ],
      edges: [],
      charactersWithoutRelations: 2,
    } as unknown as SettingProjection
    settingView.rerender(
      <WorldLibrarySettingCenterSection setting={setting} settingError={null} settingLoading={false} structuredEntries={[]} />,
    )
    expect(screen.getByTestId("setting-center-edges-empty")).toBeInTheDocument()
    expect(screen.getByTestId("setting-center-na-type")).toBeInTheDocument()

    settingView.rerender(
      <WorldLibrarySettingCenterSection
        setting={{ ...setting, edges: [{ from: "林渊", to: "沈清", description: "师徒" }] } as unknown as SettingProjection}
        settingError={null}
        settingLoading={false}
        structuredEntries={[
          { from: "林渊", to: "沈清", kind: "ally" },
          { from: "沈清", to: "陆川", kind: "rival", strength: 8 },
        ]}
      />,
    )
    expect(screen.getByTestId("setting-center-structured-source")).toBeInTheDocument()
  })

  it("renders right rail actions, linked studios, and coverage strip", () => {
    const onSelect = vi.fn()
    const onSeed = vi.fn()
    const onLedger = vi.fn()
    const onChronicle = vi.fn()
    const onCanon = vi.fn()
    const stats = { axiomsCount: 1, powerSystemsCount: 2, planesCount: 1, estimatedPromptChars: 300 }

    const rail = render(
      <WorldLibraryRightRail
        hasProject={true}
        hasSnapshot={false}
        loading={false}
        hasError={false}
        saving={false}
        verdict={null}
        filledLayers={0}
        totalLayers={13}
        crossRefsCount={0}
        castCount={0}
        edgesCount={0}
        activeSection="overview"
        onSelectSection={onSelect}
        onQuickSeed={onSeed}
      />,
    )
    fireEvent.click(screen.getByTestId("world-library-rail-primary-cta"))
    expect(onSeed).toHaveBeenCalledTimes(1)

    // incomplete -> validation
    rail.rerender(
      <WorldLibraryRightRail
        hasProject={true}
        hasSnapshot={true}
        loading={false}
        hasError={false}
        saving={false}
        verdict="incomplete"
        filledLayers={2}
        totalLayers={13}
        crossRefsCount={1}
        castCount={2}
        edgesCount={3}
        activeSection="overview"
        onSelectSection={onSelect}
        onQuickSeed={onSeed}
        stats={stats as unknown as Parameters<typeof WorldLibraryRightRail>[0]["stats"]}
        onOpenStateLedger={onLedger}
        onOpenStoryChronicle={onChronicle}
        onOpenCanonEditor={onCanon}
      />,
    )
    fireEvent.click(screen.getByTestId("world-library-rail-primary-cta"))
    expect(onSelect).toHaveBeenLastCalledWith("validation")
    fireEvent.click(screen.getByTestId("world-library-rail-relations-cta"))
    expect(onSelect).toHaveBeenLastCalledWith("people-relations")
    fireEvent.click(screen.getByTestId("world-library-jump-state-ledger"))
    fireEvent.click(screen.getByTestId("world-library-jump-story-chronicle"))
    fireEvent.click(screen.getByTestId("world-library-jump-canon-editor"))
    expect(onLedger).toHaveBeenCalledTimes(1)
    expect(onChronicle).toHaveBeenCalledTimes(1)
    expect(onCanon).toHaveBeenCalledTimes(1)

    // complete + overview -> rules-origin; complete + other -> overview
    rail.rerender(
      <WorldLibraryRightRail
        hasProject={true}
        hasSnapshot={true}
        loading={false}
        hasError={false}
        saving={false}
        verdict="complete"
        filledLayers={13}
        totalLayers={13}
        crossRefsCount={1}
        castCount={2}
        edgesCount={3}
        activeSection="overview"
        onSelectSection={onSelect}
        onQuickSeed={onSeed}
      />,
    )
    fireEvent.click(screen.getByTestId("world-library-rail-primary-cta"))
    expect(onSelect).toHaveBeenLastCalledWith("rules-origin")

    rail.rerender(
      <WorldLibraryRightRail
        hasProject={true}
        hasSnapshot={true}
        loading={false}
        hasError={false}
        saving={false}
        verdict="complete"
        filledLayers={13}
        totalLayers={13}
        crossRefsCount={1}
        castCount={2}
        edgesCount={3}
        activeSection="validation"
        onSelectSection={onSelect}
        onQuickSeed={onSeed}
      />,
    )
    fireEvent.click(screen.getByTestId("world-library-rail-primary-cta"))
    expect(onSelect).toHaveBeenLastCalledWith("overview")

    // coverage strip
    render(<WorldLayerCoverageStrip blueprint={makeBlueprint()} onSelectSection={onSelect} />)
    fireEvent.click(screen.getByTestId("world-library-overview-layer-axioms"))
    expect(onSelect).toHaveBeenLastCalledWith("rules-origin")
  })
})
