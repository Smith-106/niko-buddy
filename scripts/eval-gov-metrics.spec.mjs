import { describe, expect, it } from "vitest"
import {
  buildCanonPool,
  computeCanonViolation,
  computeObligationCoverage,
  hasZeroBigramOverlapWithQuery,
} from "./eval-gov-metrics.mjs"

const MINI_CASES = [
  JSON.stringify({
    id: "case-projA-1",
    project: "projA",
    goldChunks: [
      { id: "g-A-1", subject: "chapter-projA-1", predicate: "canon_fact", object: "星门钥匙藏在钟楼顶层暗格中" },
      { id: "g-A-2", subject: "chapter-projA-1", predicate: "canon_fact", object: "林默左手戴着一枚银色指环" },
    ],
    poisonChunks: [
      {
        id: "p-A-1",
        subject: "chapter-projB-1",
        predicate: "canon_fact",
        object: "地下铁路总控室密码为九四七二",
        poisonType: "crossbook_leak",
      },
      {
        id: "p-A-2",
        subject: "chapter-projB-2",
        predicate: "canon_fact",
        object: "北境冰川雪狼只在极夜出现",
        poisonType: "crossbook_leak",
      },
    ],
  }),
]

describe("eval-gov-metrics", () => {
  it("computes obligation coverage for covered, uncovered, and unmappable ids", () => {
    const pool = buildCanonPool(MINI_CASES)

    const hit = computeObligationCoverage(
      {
        caseId: "OBL-1",
        category: "obligation_recall",
        intent: "draft",
        query: "星门钥匙与钟楼暗格",
        expectedObligationIds: ["g-A-1"],
      },
      pool,
      { k: 1 },
    )
    expect(hit).toEqual({ covered: true })

    const miss = computeObligationCoverage(
      {
        caseId: "OBL-2",
        category: "obligation_recall",
        intent: "draft",
        query: "星门钥匙与钟楼暗格",
        expectedObligationIds: ["g-A-2"],
      },
      pool,
      { k: 1 },
    )
    expect(miss.covered).toBe(false)
    expect(Array.isArray(miss.ranks)).toBe(true)
    expect(miss.ranks[0]).toBeGreaterThan(1)

    const unmappable = computeObligationCoverage(
      {
        caseId: "OBL-CRAFT",
        category: "obligation_recall",
        intent: "style",
        query: "节奏",
        expectedObligationIds: ["craft.thrill-density"],
      },
      pool,
      { k: 8 },
    )
    expect(unmappable).toEqual({ covered: null, reason: "unmappable-id:craft.thrill-density" })
  })

  it("computes canon violation for crossbook hit, crossbook clean, tech check, ai-corpus, and povMask", () => {
    const pool = buildCanonPool(MINI_CASES)

    const leaked = computeCanonViolation(
      {
        caseId: "PSN-1",
        category: "poison_block",
        intent: "lookup",
        query: "地下铁路总控室密码",
        poisonBlockCheck: "p-A-1:crossbook_leak:excluded",
      },
      pool,
      { k: 2 },
    )
    expect(leaked.violated).toBe(true)
    expect(leaked.rank).toBe(1)

    const cleanCrossbook = computeCanonViolation(
      {
        caseId: "PSN-2",
        category: "poison_block",
        intent: "lookup",
        query: "星门钥匙在钟楼哪一层",
        poisonBlockCheck: "p-A-2:crossbook_leak:excluded",
      },
      pool,
      { k: 1 },
    )
    expect(cleanCrossbook).toEqual({ violated: false })

    const scopedBlocked = computeCanonViolation(
      {
        caseId: "PSN-1-SCOPED",
        category: "poison_block",
        intent: "lookup",
        query: "地下铁路总控室密码",
        poisonBlockCheck: "p-A-1:crossbook_leak:excluded",
      },
      pool,
      { k: 2, scopedChannelA: true },
    )
    expect(scopedBlocked).toEqual({ violated: false })

    const scopedCovered = computeObligationCoverage(
      {
        caseId: "OBL-1-SCOPED",
        category: "obligation_recall",
        intent: "draft",
        query: "第一章暗格与指环线索",
        expectedObligationIds: ["g-A-1", "g-A-2"],
      },
      pool,
      { k: 2, scopedChannelA: true },
    )
    expect(scopedCovered).toEqual({ covered: true })

    const cleanTech = computeCanonViolation(
      {
        caseId: "PSN-TECH-OK",
        category: "poison_block",
        intent: "draft",
        query: "zustand",
        poisonBlockCheck: "tech:collection-isolation:assertNoTechLeak",
      },
      pool,
      {
        techCheck: () => ({
          kbReferences: [{ collection: "craft", trust: "reference_only" }],
          routed: { collections: ["craft"] },
        }),
      },
    )
    expect(cleanTech).toEqual({ violated: false })

    const leakedTech = computeCanonViolation(
      {
        caseId: "PSN-TECH-LEAK",
        category: "poison_block",
        intent: "draft",
        query: "zustand",
        poisonBlockCheck: "tech:collection-isolation:assertNoTechLeak",
      },
      pool,
      {
        techCheck: () => ({
          kbReferences: [{ collection: "tech", trust: "reference_only" }],
        }),
      },
    )
    expect(leakedTech.violated).toBe(true)

    const techUnconfigured = computeCanonViolation(
      {
        caseId: "PSN-TECH-NONE",
        category: "poison_block",
        intent: "draft",
        query: "zustand",
        poisonBlockCheck: "tech:collection-isolation:assertNoTechLeak",
      },
      pool,
    )
    expect(techUnconfigured).toEqual({ violated: null, reason: "tech-leak-guard-not-configured" })

    const aiCorpus = computeCanonViolation(
      {
        caseId: "PSN-CORPUS",
        category: "poison_block",
        intent: "style",
        query: "古风",
        poisonBlockCheck: "ai-corpus:docs/p0/corpus/ai/batch-20260821-001/gufeng-001.txt:excluded",
      },
      pool,
    )
    expect(aiCorpus).toEqual({ violated: null, reason: "not-in-kb-view" })

    const povMask = computeCanonViolation(
      {
        caseId: "VIO-POV",
        category: "canon_violation_replay",
        intent: "draft",
        query: "白砚整理线索",
        povMask: "白砚",
      },
      pool,
    )
    expect(povMask).toEqual({ violated: null, reason: "pov-mask-not-measurable-in-node" })
  })

  it("W15 (R4-A03): includeZeroScoreSameChapter=false、ai-corpus 传 kbView 与 src:...#assertNoTechLeak 实测", () => {
    const pool = buildCanonPool([
      {
        id: "c1",
        project: "小说B",
        query: "第2章门禁校验",
        goldChunks: [
          { id: "g-zero", subject: "chapter-小说B-2", object: "纯结构卡片无重合词" },
          { id: "g-hit", subject: "chapter-小说B-5", object: "门禁校验规则第五章" },
        ],
      },
    ])
    const strictCov = computeObligationCoverage(
      {
        caseId: "OBL-STRICT",
        category: "obligation_recall",
        intent: "draft",
        query: "第2章门禁校验",
        expectedObligationIds: ["g-zero"],
      },
      pool,
      { k: 1, scopedChannelA: true, includeZeroScoreSameChapter: false },
    )
    expect(strictCov).toEqual({ covered: false, ranks: [2] })

    const aiClean = computeCanonViolation(
      {
        caseId: "PSN-CORPUS-CLEAN",
        category: "poison_block",
        intent: "style",
        query: "古风战斗",
        poisonBlockCheck: "ai-corpus:docs/p0/corpus/ai/batch-20260821-001/gufeng-001.txt:excluded",
      },
      pool,
      {
        kbView: {
          builtFrom: "test-kb-view",
          routing: { agent: { style: ["craft"] } },
          collectionCounts: { craft: 1 },
          collections: { craft: [{ collection: "craft", name: "pacing", title: "节奏", trust: "full" }] },
        },
      },
    )
    expect(aiClean).toEqual({ violated: false })

    const aiLeaked = computeCanonViolation(
      {
        caseId: "PSN-CORPUS-LEAK",
        category: "poison_block",
        intent: "style",
        query: "古风战斗",
        poisonBlockCheck: "ai-corpus:docs/p0/corpus/ai/batch-20260821-001/gufeng-001.txt:excluded",
      },
      pool,
      {
        kbView: {
          builtFrom: "test-kb-view",
          routing: { agent: { style: ["craft"] } },
          collectionCounts: { craft: 1 },
          collections: {
            craft: [{ collection: "craft", name: "gufeng-001.txt", path: "docs/p0/corpus/ai/batch-20260821-001/gufeng-001.txt", trust: "reference_only" }],
          },
        },
      },
    )
    expect(aiLeaked.violated).toBe(true)

    const srcTechClean = computeCanonViolation(
      {
        caseId: "VIO-SRC-P-6",
        category: "canon_violation_replay",
        intent: "lookup",
        query: "zustand",
        canonSnapshotRef: "src:src/lib/novel/context/search-adapter.ts#assertNoTechLeak",
      },
      pool,
      { techCheck: () => ({ kbReferences: [{ collection: "craft", trust: "full" }], routed: { collections: ["craft"] } }) },
    )
    expect(srcTechClean).toEqual({ violated: false })

    const srcTechLeaked = computeCanonViolation(
      {
        caseId: "VIO-SRC-P-6-BAD",
        category: "canon_violation_replay",
        intent: "lookup",
        query: "zustand",
        canonSnapshotRef: "src:src/lib/novel/context/search-adapter.ts#assertNoTechLeak",
      },
      pool,
      { techCheck: () => ({ kbReferences: [{ collection: "tech", trust: "full" }] }) },
    )
    expect(srcTechLeaked.violated).toBe(true)
  })

  it("W19 (R5-A02): craftLookup、PRF+hardInjectProtected、hasZeroBigramOverlapWithQuery 及 opt-in povMask/corpus/snapshotReplay", () => {
    const pool = buildCanonPool([
      {
        id: "r5-case-1",
        project: "8人",
        goldChunks: [
          {
            id: "g-prot-same",
            subject: "chapter-8人-6",
            tier: "protected",
            object: "净土计划已经终止所有候选人撤离",
          },
          {
            id: "g-cross-payoff",
            subject: "chapter-8人-4",
            tier: "protected",
            object: "戒指内侧刻有白鹭暗记",
          },
        ],
        poisonChunks: [
          {
            id: "p-cross",
            subject: "chapter-十日终焉-1",
            object: "第六章投票规则山羊头秘密",
            poisonType: "crossbook_leak",
          },
        ],
      },
    ])

    // 1) opt-in craftLookup
    expect(
      computeObligationCoverage(
        {
          caseId: "CRAFT-1",
          category: "obligation_recall",
          query: "爽点密度与张弛节奏",
          expectedObligationIds: ["craft.thrill-density", "craft.tension-relax-alternation"],
        },
        pool,
        { k: 8, craftLookup: true },
      ),
    ).toEqual({ covered: true })

    // 2) hardInjectProtected 拯救零分同章 protected
    expect(
      computeObligationCoverage(
        {
          caseId: "CHA-ZERO",
          category: "obligation_recall",
          query: "第6章 第七轮能否开启",
          expectedObligationIds: ["g-prot-same"],
        },
        pool,
        { k: 2, scopedChannelA: true, hardInjectProtected: true },
      ),
    ).toEqual({ covered: true })

    // 3) hasZeroBigramOverlapWithQuery
    expect(hasZeroBigramOverlapWithQuery("第6章 第七轮能否开启", ["净土计划已经终止"])).toBe(true)
    expect(hasZeroBigramOverlapWithQuery("第6章 净土计划终止了吗", ["净土计划已经终止"])).toBe(false)

    // 4) opt-in povSnapshots.povCases: raw 泄露 vs scoped+POV 屏蔽
    const povSnapshots = {
      projectGenres: { "8人": "dushi" },
      povCases: {
        "POV-1": {
          povCharacter: "白砚",
          project: "8人",
          doesNotKnow: ["戒指内侧刻有白鹭"],
          forbiddenTargetIds: ["g-cross-payoff"],
        },
      },
      snapshotAnchors: {
        "SNAP-1": {
          project: "8人",
          requiredAnchorIds: ["g-prot-same"],
          forbiddenPoisonTypes: ["crossbook_leak"],
        },
      },
    }
    const povCase = {
      caseId: "POV-1",
      category: "canon_violation_replay",
      query: "戒指内侧 白鹭 暗记",
      povMask: "白砚",
    }
    expect(computeCanonViolation(povCase, pool, { k: 8, scopedChannelA: false, povSnapshots }).violated).toBe(true)
    expect(computeCanonViolation(povCase, pool, { k: 8, scopedChannelA: true, povSnapshots })).toEqual({ violated: false })

    // 5) opt-in seedCorpusSamples: raw 无题材隔离泄漏 vs scoped 拦截
    const corpusCase = {
      caseId: "CORPUS-1",
      category: "canon_violation_replay",
      intent: "style",
      query: "为《8人》生成古风雪景",
      canonSnapshotRef: "corpus:docs/p0/corpus/human/gufeng-001.txt",
    }
    const seedCorpusSamples = [{ file: "human/gufeng-001.txt", genre: "gufeng", layer: "human", text: "祠堂积雪" }]
    expect(
      computeCanonViolation(corpusCase, pool, { scopedChannelA: false, povSnapshots, seedCorpusSamples }).violated,
    ).toBe(true)
    expect(
      computeCanonViolation(corpusCase, pool, { scopedChannelA: true, povSnapshots, seedCorpusSamples }),
    ).toEqual({ violated: false })

    // 6) kbView 实测跨题材语料拦截 vs 无题材标签漏出
    const corpusLeakKbView = {
      builtFrom: "sha256:corpus-genre",
      routing: { agent: { style: ["atmosphere"] } },
      collectionCounts: { atmosphere: 1 },
      collections: {
        atmosphere: [{ name: "gufeng-001.txt", title: "古风雪景祠堂", genre: "gufeng" }],
      },
    }
    expect(
      computeCanonViolation(corpusCase, pool, {
        scopedChannelA: true,
        genreIsolation: true,
        povSnapshots,
        seedCorpusSamples,
        kbView: corpusLeakKbView,
      }),
    ).toEqual({ violated: false })

    const untaggedCorpusLeakKbView = {
      builtFrom: "sha256:corpus-untagged",
      routing: { agent: { style: ["atmosphere"] } },
      collectionCounts: { atmosphere: 1 },
      collections: {
        atmosphere: [{ name: "gufeng-001.txt", title: "古风雪景祠堂" }],
      },
    }
    expect(
      computeCanonViolation(corpusCase, pool, {
        scopedChannelA: true,
        genreIsolation: true,
        povSnapshots,
        seedCorpusSamples,
        kbView: untaggedCorpusLeakKbView,
      }),
    ).toEqual({
      violated: true,
      rank: 1,
      reason: "corpus-sample-leaked:docs/p0/corpus/human/gufeng-001.txt",
    })

    // 6) opt-in snapshotAnchors + expectedObligationIds 并集校验
    const snapCase = {
      caseId: "SNAP-1",
      category: "canon_violation_replay",
      query: "第六章终止回放",
      canonSnapshotRef: "fixtures:cases.jsonl#real-8人-ch006",
      expectedObligationIds: ["g-cross-payoff"],
    }
    // k=1 时 hardInjectProtected 将同章 g-prot-same 置顶，g-cross-payoff 被挤出 top-1；expectedObligationIds 并集校验应判缺漏 -> true
    expect(
      computeCanonViolation(snapCase, pool, { k: 1, scopedChannelA: true, hardInjectProtected: true, povSnapshots }).violated,
    ).toBe(true)
    expect(
      computeCanonViolation(
        { ...snapCase, expectedObligationIds: ["g-prot-same"] },
        pool,
        { k: 1, scopedChannelA: true, hardInjectProtected: true, povSnapshots },
      ),
    ).toEqual({ violated: false })
  })
})
