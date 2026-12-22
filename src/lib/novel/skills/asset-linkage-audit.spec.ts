/**
 * asset-linkage-audit.spec.ts — 联动诊断的**可失败**行为证据。
 *
 * 覆盖五条契约：①一致时零冲突 ②改 note 但产物仍旧 → 恰好一条 drift
 * ③快照有关系、状态空 → snapshot_relation_not_in_state ④图谱键缺/多各一条、不传则整面 N/A
 * ⑤函数无副作用（不改入参）。
 */
import { describe, expect, it } from "vitest"

import { auditAssetLinkage } from "./asset-linkage-audit"
import { buildLibraryArtifact } from "../memory/asset-library"
import { deriveRelationshipEntries } from "../control-plane/setting-projection"
import type { CharacterState } from "../character/character-state"

type Person = Pick<
  CharacterState,
  "characterName" | "relationships" | "currentLocation" | "status" | "equipment" | "abilities" | "lastUpdatedChapter" | "lastUpdatedAt"
>

const STUB = {
  currentLocation: "北门",
  status: "active",
  equipment: [] as string[],
  abilities: [] as string[],
  lastUpdatedChapter: 3,
  lastUpdatedAt: "2026-01-01T00:00:00.000Z",
}

const PEOPLE: Person[] = [
  { ...STUB, characterName: "甲", relationships: { 乙: "盟友，共守北门" } },
  { ...STUB, characterName: "乙", relationships: { 甲: "盟友，共守北门" } },
]

function artifactFor(characters: readonly Person[]) {
  const artifact = buildLibraryArtifact({
    libraryId: "relationship_edge",
    generatorVersion: "spec",
    generatedAt: "2026-01-01T00:00:00.000Z",
    entries: deriveRelationshipEntries({ characters }),
  })
  return { contentHash: artifact.contentHash, entryCount: artifact.entries.length }
}

const COVERING_LINE = { chapterNumber: 3, text: "甲与乙结盟，共守北门" }

describe("①一致：零冲突", () => {
  it("产物 hash 与状态复算一致 + 快照行被状态覆盖 → conflicts 为空", () => {
    const result = auditAssetLinkage({
      characters: PEOPLE,
      relationshipArtifact: artifactFor(PEOPLE),
      snapshotRelationLines: [COVERING_LINE],
    })
    expect(result.conflicts).toEqual([])
    expect(result.derivedEdgeCount).toBe(2)
    expect(result.artifactEdgeCount).toBe(2)
  })
})

describe("②产物陈旧：恰好一条 drift（不返回修好的新产物）", () => {
  it("改 note、产物仍旧 → 一条 relationship_edge_drift，left/right 是对不上的两个 hash", () => {
    const stale = artifactFor(PEOPLE)
    const changed: Person[] = [
      { ...STUB, characterName: "甲", relationships: { 乙: "反目，北门已破" } },
      { ...STUB, characterName: "乙", relationships: { 甲: "反目，北门已破" } },
    ]
    const result = auditAssetLinkage({
      characters: changed,
      relationshipArtifact: stale,
      snapshotRelationLines: [],
    })
    const drift = result.conflicts.filter((c) => c.code === "relationship_edge_drift")
    expect(drift).toHaveLength(1)
    expect(drift[0]!.left).not.toBe(drift[0]!.right)
    expect(drift[0]!.right).toBe(stale.contentHash)
    // 文案必须说清「条数相同 = 内容不同」，不能一律说条数不一致
    expect(drift[0]!.detail).toContain("内容字段不同")
    expect(drift[0]!.detail).not.toContain("条数也不同")
    // 契约：不返回所谓「已修复」的产物
    expect(result).not.toHaveProperty("artifact")
    expect(Object.keys(result).sort()).toEqual([
      "artifactEdgeCount",
      "conflicts",
      "derivedEdgeCount",
      "na",
      "naItems",
    ])
  })

  it("产物缺失 → 不是 drift，na 说明属提取缺口且 artifactEdgeCount=null（不写 0）", () => {
    const result = auditAssetLinkage({
      characters: PEOPLE,
      relationshipArtifact: null,
      snapshotRelationLines: [],
    })
    expect(result.conflicts.some((c) => c.code === "relationship_edge_drift")).toBe(false)
    expect(result.artifactEdgeCount).toBeNull()
    expect(result.na.some((line) => line.includes("提取缺口"))).toBe(true)
  })
})

describe("③快照有关系、状态没回填（生产回归锁）", () => {
  it("同行短描述不得盖住长描述的缺口（P1 回归锁）", () => {
    const result = auditAssetLinkage({
      characters: [
        {
          ...STUB,
          characterName: "张三",
          relationships: { 李四: "友", 王五: "宿敌多年，势不两立" },
        },
        { ...STUB, characterName: "王五", relationships: {} },
      ],
      relationshipArtifact: null,
      snapshotRelationLines: [{ chapterNumber: 6, text: "张三与李四决裂，王五旁观" }],
    })
    expect(result.conflicts.some((c) => c.code === "snapshot_relation_not_in_state")).toBe(true)
  })

  it("删标点后粘出的假短语不算覆盖（「共守，北门失守」≠「共守北门」）", () => {
    const result = auditAssetLinkage({
      characters: [{ ...STUB, characterName: "张三", relationships: { 李四: "共守北门" } }],
      relationshipArtifact: null,
      snapshotRelationLines: [{ chapterNumber: 8, text: "张三与李四共守，北门失守" }],
    })
    expect(result.conflicts.some((c) => c.code === "snapshot_relation_not_in_state")).toBe(true)
  })

  it("关系描述过短（<4 字）→ 记 N/A 不计冲突（缺证据 ≠ 缺回填）", () => {
    const result = auditAssetLinkage({
      characters: [{ ...STUB, characterName: "张三", relationships: { 李四: "友" } }],
      relationshipArtifact: null,
      snapshotRelationLines: [{ chapterNumber: 4, text: "张三与李四结盟" }],
    })
    expect(result.conflicts.some((c) => c.code === "snapshot_relation_not_in_state")).toBe(false)
    expect(result.na.some((line) => line.includes("过短"))).toBe(true)
  })

  it("所有角色 relationships 为空 → 一条 snapshot_relation_not_in_state，原文保留", () => {
    const result = auditAssetLinkage({
      characters: [{ ...STUB, characterName: "甲", relationships: {} }],
      relationshipArtifact: null,
      snapshotRelationLines: [COVERING_LINE],
    })
    const hits = result.conflicts.filter((c) => c.code === "snapshot_relation_not_in_state")
    expect(hits).toHaveLength(1)
    expect(hits[0]!.right).toBe(COVERING_LINE.text)
    expect(hits[0]!.left).toBe("第 3 章")
  })

  it("只有同名无内容交集不算覆盖（避免同名不同事被当成已回填）", () => {
    const result = auditAssetLinkage({
      characters: [{ ...STUB, characterName: "张三", relationships: { 李四: "同事，见过一面" } }],
      relationshipArtifact: null,
      snapshotRelationLines: [{ chapterNumber: 9, text: "张三与李四断交" }],
    })
    expect(result.conflicts.some((c) => c.code === "snapshot_relation_not_in_state")).toBe(true)
  })

  it("单字端点不判硬结论（王 ⊂ 王府）→ N/A 而非「没回填」", () => {
    const result = auditAssetLinkage({
      characters: [{ ...STUB, characterName: "王", relationships: { 李四: "旧识重逢多年" } }],
      relationshipArtifact: null,
      snapshotRelationLines: [{ chapterNumber: 3, text: "王府与李四决裂" }],
    })
    expect(result.conflicts.some((c) => c.code === "snapshot_relation_not_in_state")).toBe(false)
    expect(result.na.some((line) => line.includes("单字名"))).toBe(true)
  })

  it("整段描述（含逗号）原样出现即算覆盖，不因按标点切半而误报", () => {
    const result = auditAssetLinkage({
      characters: [{ ...STUB, characterName: "张三", relationships: { 王五: "宿敌多年，势不两立" } }],
      relationshipArtifact: null,
      snapshotRelationLines: [{ chapterNumber: 5, text: "张三与王五宿敌多年，势不两立" }],
    })
    expect(result.conflicts.some((c) => c.code === "snapshot_relation_not_in_state")).toBe(false)
  })

  it("同一行两条长描述：一条覆盖、一条不覆盖 → 仍报缺口（不短路）", () => {
    const result = auditAssetLinkage({
      characters: [
        {
          ...STUB,
          characterName: "张三",
          relationships: { 李四: "决裂多年", 王五: "旁观不语" },
        },
        { ...STUB, characterName: "王五", relationships: {} },
      ],
      relationshipArtifact: null,
      snapshotRelationLines: [{ chapterNumber: 7, text: "张三与李四决裂多年，王五旁观不语" }],
    })
    // 两条都覆盖 → 不算缺口
    expect(result.conflicts.some((c) => c.code === "snapshot_relation_not_in_state")).toBe(false)

    const partial = auditAssetLinkage({
      characters: [
        {
          ...STUB,
          characterName: "张三",
          relationships: { 李四: "决裂多年", 王五: "旁人眼中的旧识" },
        },
        { ...STUB, characterName: "王五", relationships: {} },
      ],
      relationshipArtifact: null,
      snapshotRelationLines: [{ chapterNumber: 7, text: "张三与李四决裂多年，王五旁观不语" }],
    })
    // 王五那条对不上 → 必须报缺口，不能被李四那条洗白
    expect(partial.conflicts.some((c) => c.code === "snapshot_relation_not_in_state")).toBe(true)
  })
})

describe("④图谱边对账：缺/多各一条，不传则 N/A", () => {
  const base = {
    characters: PEOPLE,
    relationshipArtifact: null,
    snapshotRelationLines: [] as { chapterNumber: number; text: string }[],
  }

  it("应有未有 → graph_edge_missing；现有不应有 → graph_edge_unbacked，且完整键不丢段", () => {
    const missingKey = "character:甲->ALLY->character:乙"
    const unbackedKey = "character:甲->ENEMY->character:丙"
    const result = auditAssetLinkage({
      ...base,
      graphEdgeKeys: [unbackedKey],
      snapshotGraphEdgeKeys: [missingKey],
    })
    const missing = result.conflicts.filter((c) => c.code === "graph_edge_missing")
    const unbacked = result.conflicts.filter((c) => c.code === "graph_edge_unbacked")
    expect(missing).toHaveLength(1)
    expect(unbacked).toHaveLength(1)
    // 三段键（含关系语义层）不得被截断成 "character:甲 -> ALLY"
    expect(missing[0]!.left).toBe(missingKey)
    expect(missing[0]!.right).toBe(missingKey)
    expect(unbacked[0]!.left).toBe(unbackedKey)
  })

  it("只传一个图谱参数 → 整面 N/A，两类边码都不出现", () => {
    const result = auditAssetLinkage({ ...base, graphEdgeKeys: ["a->b->c"] })
    expect(result.conflicts.some((c) => c.code.startsWith("graph_edge"))).toBe(false)
    expect(result.na.some((line) => line.includes("图谱边"))).toBe(true)
  })
})

describe("⑤无副作用 + 永不误报的面", () => {
  it("入参深度不变（检测不写关系、不改数组）", () => {
    const characters: Person[] = [{ ...STUB, characterName: "甲", relationships: { 乙: "盟友" } }]
    const before = JSON.stringify(characters)
    auditAssetLinkage({
      characters,
      relationshipArtifact: null,
      snapshotRelationLines: [COVERING_LINE],
      graphEdgeKeys: [],
      snapshotGraphEdgeKeys: [],
    })
    expect(JSON.stringify(characters)).toBe(before)
  })

  it("kind=unknown 且 hash 一致时零冲突；na 明确写清语义不猜", () => {
    const result = auditAssetLinkage({
      characters: PEOPLE,
      relationshipArtifact: artifactFor(PEOPLE),
      snapshotRelationLines: [COVERING_LINE],
    })
    // 输入里的 note 只有自由文本、kind 恒 unknown：一致时不应有任何冲突
    expect(result.conflicts).toHaveLength(0)
    expect(result.na.some((line) => line.includes("unknown"))).toBe(true)
  })

  it("审计复算 ≡ deriveRelationshipEntries（含超长 entryId 必须跳过，不抛）", () => {
    const longName = "-".repeat(80)
    const characters: Person[] = [
      { ...STUB, characterName: "甲", relationships: { 乙: "盟友，共守北门", [longName]: "不该入边" } },
      { ...STUB, characterName: "乙", relationships: { 甲: "盟友，共守北门" } },
    ]
    const expected = deriveRelationshipEntries({ characters })
    let result: ReturnType<typeof auditAssetLinkage> | null = null
    expect(() => {
      result = auditAssetLinkage({
        characters,
        relationshipArtifact: null,
        snapshotRelationLines: [],
      })
    }).not.toThrow()
    // entryCount 与迁移入口同口径（超长 id 被跳过 → 少一条）
    expect(result!.derivedEdgeCount).toBe(expected.length)
    expect(expected.length).toBeLessThan(3)
    // 条目深比较：复算出的正是迁移入口那一份（顺序、字段都一致）
    const direct = auditAssetLinkage({
      characters,
      relationshipArtifact: {
        contentHash: buildLibraryArtifact({
          libraryId: "relationship_edge",
          generatorVersion: "spec",
          generatedAt: "2026-01-01T00:00:00.000Z",
          entries: expected,
        }).contentHash,
        entryCount: expected.length,
      },
      snapshotRelationLines: [],
    })
    expect(direct.conflicts).toHaveLength(0)
    // 迁移入口不带 projectId（本诊断也不带）：条目里不应出现 projectId 键
    expect(expected.every((e) => !("projectId" in e))).toBe(true)
  })
})

describe("⑥分支补齐：空名/空关系/脏描述的防御分支", () => {
  it("整段描述原样等于整行时直接判覆盖（noteNorm === haystack 早退）", () => {
    const result = auditAssetLinkage({
      characters: [{ ...STUB, characterName: "张三", relationships: { 李四: "张三李四决裂" } }],
      relationshipArtifact: null,
      snapshotRelationLines: [{ chapterNumber: 1, text: "张三李四决裂" }],
    })
    // note 与整行完全一致 → 覆盖，不报缺口
    expect(result.conflicts.filter((c) => c.code === "snapshot_relation_not_in_state")).toHaveLength(0)
  })

  it("空白快照行记 undecidable（空行不是关系事实）", () => {
    const result = auditAssetLinkage({
      characters: PEOPLE,
      relationshipArtifact: null,
      snapshotRelationLines: [{ chapterNumber: 2, text: "   " }],
    })
    expect(result.conflicts.filter((c) => c.code === "snapshot_relation_not_in_state")).toHaveLength(0)
    expect(result.na.some((line) => line.includes("无法判定"))).toBe(true)
  })

  it("characterName 缺失（null/undefined）与 relationships 缺失的角色被跳过", () => {
    const result = auditAssetLinkage({
      characters: [
        { ...STUB, characterName: null as never, relationships: {} },
        { ...STUB, characterName: undefined as never, relationships: { 李四: "盟友共守北门" } },
        ...PEOPLE,
      ],
      relationshipArtifact: null,
      // 空快照行不驱动 judgeCoverage：给一行真实行，空名角色才走到防御分支
      snapshotRelationLines: [COVERING_LINE],
    })
    // 空名角色不产生边、不抛错；派生边条数与有效角色一致
    const expected = deriveRelationshipEntries({ characters: PEOPLE })
    expect(result.derivedEdgeCount).toBe(expected.length)
    expect(result.conflicts.filter((c) => c.code === "snapshot_relation_not_in_state")).toHaveLength(0)
  })

  it("relationships 为 null 的角色按空表处理", () => {
    const result = auditAssetLinkage({
      characters: [{ ...STUB, characterName: "甲", relationships: null as never }],
      relationshipArtifact: null,
      snapshotRelationLines: [COVERING_LINE],
    })
    // 空关系表覆盖不了快照行 → 报缺口（不断言崩溃，只断言缺口语义）
    expect(result.conflicts.some((c) => c.code === "snapshot_relation_not_in_state")).toBe(true)
  })

  it("空白对端键与空/非字符串描述被跳过（不计决定性描述）", () => {
    const result = auditAssetLinkage({
      characters: [
        {
          ...STUB,
          characterName: "张三",
          relationships: {
            "   ": "很长的关系描述文字内容",
            李四: 42 as never,
            王五: "",
          },
        },
      ],
      relationshipArtifact: null,
      snapshotRelationLines: [{ chapterNumber: 3, text: "张三与李四决裂，王五旁观不语" }],
    })
    // 三条脏条目全被跳过 → 无决定性描述 → 判没回填
    const hits = result.conflicts.filter((c) => c.code === "snapshot_relation_not_in_state")
    expect(hits).toHaveLength(1)
    expect(hits[0]!.left).toBe("第 3 章")
  })
})

describe("⑥分支补齐：产物条数不一致与无箭头图谱键", () => {
  it("产物条数也不同时漂移文案走「条数也不同」分支", () => {
    const stale = artifactFor(PEOPLE)
    const grown: Person[] = [
      ...PEOPLE,
      { ...STUB, characterName: "丙", relationships: { 甲: "旧识多年重逢" } },
    ]
    const result = auditAssetLinkage({
      characters: grown,
      relationshipArtifact: stale,
      snapshotRelationLines: [],
    })
    const drift = result.conflicts.filter((c) => c.code === "relationship_edge_drift")
    expect(drift).toHaveLength(1)
    expect(drift[0]!.detail).toContain("条数也不同")
    expect(drift[0]!.detail).not.toContain("内容字段不同")
  })

  it("图谱两面键集一致时两类边冲突都不出现", () => {
    const result = auditAssetLinkage({
      characters: PEOPLE,
      relationshipArtifact: null,
      snapshotRelationLines: [],
      graphEdgeKeys: ["甲->乙"],
      snapshotGraphEdgeKeys: ["甲->乙"],
    })
    expect(result.conflicts.some((c) => c.code.startsWith("graph_edge"))).toBe(false)
    expect(result.na.some((line) => line.includes("图谱边"))).toBe(false)
  })

  it("恰好一个 -> 的图谱键按 from/to 拆段对账（缺/多两侧）", () => {
    const arrowMissing = auditAssetLinkage({
      characters: PEOPLE,
      relationshipArtifact: null,
      snapshotRelationLines: [],
      graphEdgeKeys: ["甲->乙"],
      snapshotGraphEdgeKeys: ["甲->乙", "丙->丁"],
    })
    const arrowMiss = arrowMissing.conflicts.filter((c) => c.code === "graph_edge_missing")
    expect(arrowMiss).toHaveLength(1)
    expect(arrowMiss[0]!.left).toBe("丙")
    expect(arrowMiss[0]!.right).toBe("丁")

    const arrowUnbacked = auditAssetLinkage({
      characters: PEOPLE,
      relationshipArtifact: null,
      snapshotRelationLines: [],
      graphEdgeKeys: ["甲->乙", "戊->己"],
      snapshotGraphEdgeKeys: ["甲->乙"],
    })
    const arrowUn = arrowUnbacked.conflicts.filter((c) => c.code === "graph_edge_unbacked")
    expect(arrowUn).toHaveLength(1)
    expect(arrowUn[0]!.left).toBe("戊")
    expect(arrowUn[0]!.right).toBe("己")
  })

  it("不带 -> 的图谱键按整键原样对账（缺/多两侧）", () => {
    const missing = auditAssetLinkage({
      characters: PEOPLE,
      relationshipArtifact: null,
      snapshotRelationLines: [],
      graphEdgeKeys: [],
      snapshotGraphEdgeKeys: ["lonely-key"],
    })
    const missHits = missing.conflicts.filter((c) => c.code === "graph_edge_missing")
    expect(missHits).toHaveLength(1)
    expect(missHits[0]!.left).toBe("lonely-key")
    expect(missHits[0]!.right).toBe("lonely-key")

    const unbacked = auditAssetLinkage({
      characters: PEOPLE,
      relationshipArtifact: null,
      snapshotRelationLines: [],
      graphEdgeKeys: ["solo-key"],
      snapshotGraphEdgeKeys: [],
    })
    const unbackedHits = unbacked.conflicts.filter((c) => c.code === "graph_edge_unbacked")
    expect(unbackedHits).toHaveLength(1)
    expect(unbackedHits[0]!.left).toBe("solo-key")
    expect(unbackedHits[0]!.right).toBe("solo-key")
  })
})
