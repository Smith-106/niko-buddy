import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const NOVEL_DIR = resolve(__dirname)

function readSource(rel: string): string {
  return readFileSync(resolve(NOVEL_DIR, rel), "utf-8")
}

describe("F-002 ingest atomicity — structural invariants (grep-verifiable)", () => {
  it("commits the snapshot before projecting and persists projection deltas in finally", () => {
    const ingest = readSource("chapter-ingest.ts")
    const projections = readSource("chapter-ingest-projections.ts")
    expect(ingest).toMatch(/const commitResult[^=]*= await commitIngestSnapshot\([\s\S]*?if \(commitResult\.status !== "committed"\)[\s\S]*?return runIngestProjections\(/)
    // W24 拆分后投影包装器命名为 executeTrackedProjection，账本增量收口到 state.projectionDelta，
    // 且 runSnapshotProjectionSuite 必须在 runIngestProjections 的 try...finally 内执行。
    expect(projections).toMatch(/Object\.entries\(PROJECTION_REGISTRY\)[\s\S]*?await executeTrackedProjection\(state, projection,/)
    expect(projections).toMatch(/export async function runIngestProjections[\s\S]*?try \{[\s\S]*?await runSnapshotProjectionSuite\(params, state\)[\s\S]*?\} finally \{[\s\S]*?await saveProjectionLedgerWithSingleRetry\(pp, state\.projectionDelta\)/)
  })

  it("character-state.ts 经域容器/原子工厂原子写（E-03 + Phase 3 迁移，ANL-010 C5 语义保留）", () => {
    const src = readSource("../character/character-state.ts")
    // 原子写由 createAtomicJsonStore / createDomainContainerSliceStore 内部 writeFileAtomic 保证。
    expect(src).toMatch(/createAtomicJsonStore|createDomainContainerSliceStore/)
    expect(src).not.toMatch(/writeFileAtomic/)
    expect(src).not.toMatch(/import\s*\{[^}]*\bwriteFile\b[^}]*\}/)
  })

  it("foreshadowing-tracker.ts 经域容器/原子工厂原子写（E-03 + Phase 3 迁移，ANL-010 C5 语义保留）", () => {
    const src = readSource("../planning/foreshadowing-tracker.ts")
    expect(src).toMatch(/createAtomicJsonStore|createDomainContainerSliceStore/)
    expect(src).not.toMatch(/writeFileAtomic/)
    expect(src).not.toMatch(/import\s*\{[^}]*\bwriteFile\b[^}]*\}/)
  })

  it("chapter-ingest.ts has rebuildFromCommittedSnapshot covering vector+graph (extended rebuild)", () => {
    // W3 拆分后 rebuildFromCommittedSnapshot 迁至 chapter-ingest-fold-registry.ts，
    // 不变量（vector+graph 全覆盖）不变，故聚合两文件扫描。
    const src = [
      readSource("chapter-ingest.ts"),
      readSource("chapter-ingest-fold-registry.ts"),
    ].join("\\n")
    expect(src).toMatch(/rebuildFromCommittedSnapshot/)
    // The extended rebuild covers vector (embedPage) and graph (writeSnapshotToWiki) via dedicated helpers.
    const rebuildIdx = src.indexOf("export async function rebuildFromCommittedSnapshot(")
    const derivedIdx = src.indexOf("export async function rebuildDerivedMemoryFromSnapshots(", rebuildIdx)
    expect(rebuildIdx).toBeGreaterThan(-1)
    expect(derivedIdx).toBeGreaterThan(rebuildIdx)
    const rebuildBody = src.slice(rebuildIdx, derivedIdx)
    expect(rebuildBody).toMatch(/await rebuildGraphEntityPagesFromSnapshots\(/)
    expect(rebuildBody).toMatch(/await rebuildVectorProjectionsFromSnapshots\(/)

    const graphIdx = src.indexOf("async function rebuildGraphEntityPagesFromSnapshots(")
    const vectorIdx = src.indexOf("async function rebuildVectorProjectionsFromSnapshots(")
    expect(graphIdx).toBeGreaterThan(-1)
    expect(vectorIdx).toBeGreaterThan(graphIdx)
    expect(src.slice(graphIdx, vectorIdx)).toMatch(/writeSnapshotToWiki/)
    expect(src.slice(vectorIdx, rebuildIdx)).toMatch(/embedPage/)
  })

  it("graph-adapter.ts has supersession (no destructive in-place fact overwrite, ANL-010 L4)", () => {
    const src = readSource("../graph-adapter.ts")
    expect(src).toMatch(/supersedeFact|superseded_by_snapshot|supersession/)
  })
})
