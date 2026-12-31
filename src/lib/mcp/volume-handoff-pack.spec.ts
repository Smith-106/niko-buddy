// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import { createEmptyStoryCompass, type OutlineModel } from "@/lib/novel/director"
import {
  generateVolumeHandoffPack,
  loadLatestVolumeHandoffPack,
  type VolumeHandoffPackDeps,
} from "./volume-handoff-pack"

function makeInMemoryFs(): {
  files: Map<string, string>
  readFile: (path: string) => Promise<string>
  writeFileAtomic: (path: string, content: string) => Promise<void>
  createDirectory: (path: string) => Promise<void>
  listDirectory: (path: string) => Promise<Array<{ name: string; path: string; is_dir: boolean }>>
} {
  const files = new Map<string, string>()
  return {
    files,
    readFile: vi.fn(async (path: string) => {
      const val = files.get(path)
      if (val === undefined) throw new Error(`ENOENT: ${path}`)
      return val
    }),
    writeFileAtomic: vi.fn(async (path: string, content: string) => {
      files.set(path, content)
    }),
    createDirectory: vi.fn(async () => {}),
    listDirectory: vi.fn(async (dir: string) => {
      const prefix = `${dir.replace(/\/+$/, "")}/`
      const out: Array<{ name: string; path: string; is_dir: boolean }> = []
      for (const path of files.keys()) {
        if (!path.startsWith(prefix)) continue
        const rest = path.slice(prefix.length)
        if (rest.includes("/")) continue
        out.push({ name: rest, path, is_dir: false })
      }
      if (out.length === 0) throw new Error(`ENOENT: ${dir}`)
      return out
    }),
  }
}

describe("volume-handoff-pack — #219-2 持久化零截断跨卷交接包", () => {
  it("零截断聚合 >25 条未结案伏笔、>25 条活跃保密锁、复式核账、多账户余额、角色常驻槽位与高权重专名，并写入确定性 SHA-256", async () => {
    const fs = makeInMemoryFs()
    fs.files.set(
      "/proj/.novel/account-state.json",
      JSON.stringify({
        accounts: {
          "reputation:sect": { balance: 420, unit: "声望", kind: "other" },
        },
        permanentSlots: {
          林渊: { weapon: "赤霄剑", bloodline: "太初剑骨" },
        },
      }),
    )

    const outlineModel: OutlineModel = {
      schemaVersion: 2,
      updatedAt: "2026-12-31T00:00:00.000Z",
      volumes: [
        {
          number: 1,
          title: "第一卷 潜龙出渊",
          arc: "北境起势",
          productionKit: {
            characterVoiceQuotas: [{ characterName: "林渊", minAppearances: 2 }],
            continuityLedger: [
              {
                chapter: 1,
                appearingCharacters: ["林渊", "苏清璃"],
                balances: [
                  { accountKey: "spirit_stone:linyuan", opening: 100, delta: 50, closing: 150, unit: "灵石", kind: "currency" },
                  { accountKey: "cultivation:linyuan", opening: 1, delta: 1, closing: 2, kind: "cultivation", monotonicNonDecreasing: true },
                ],
                seasonAnchor: { season: "spring", dayIndex: 1 },
              },
              {
                chapter: 2,
                appearingCharacters: ["林渊"],
                balances: [
                  { accountKey: "spirit_stone:linyuan", opening: 150, delta: -30, closing: 120, unit: "灵石", kind: "currency" },
                  { accountKey: "cultivation:linyuan", opening: 2, delta: 1, closing: 3, kind: "cultivation", monotonicNonDecreasing: true },
                ],
                seasonAnchor: { season: "spring", dayIndex: 5 },
              },
            ],
          },
          chapters: [
            {
              id: "v01c001",
              volume: 1,
              chapter: 1,
              title: "起势",
              pov: "林渊",
              arc: "北境起势",
              entities: ["苍穹学宫", "赤霄剑"],
              foreshadow: { plant: [], payoff: [] },
              constraints: [],
              prose: { goal: "入宗", scenes: [], emotion: "蓄势" },
              updatedAt: "2026-12-31T00:00:00.000Z",
            },
            {
              id: "v01c002",
              volume: 1,
              chapter: 2,
              title: "问道",
              pov: "林渊",
              arc: "北境起势",
              entities: ["苍穹学宫", "古剑碑"],
              foreshadow: { plant: [], payoff: [] },
              constraints: [],
              prose: { goal: "突破", scenes: [], emotion: "爽感" },
              updatedAt: "2026-12-31T00:00:00.000Z",
            },
          ],
        },
      ],
    }

    // 刻意构造 25 条未结案伏笔 + 2 条已完结伏笔，验证严禁 maxItems=20 截断
    const foreshadowings = [
      ...Array.from({ length: 25 }, (_, i) => ({
        id: `fs_${i + 1}`,
        name: `长线伏笔_${i + 1}`,
        description: `第 ${i + 1} 条伏笔描述`,
        status: i % 2 === 0 ? ("planted" as const) : ("advanced" as const),
        plantedChapter: i + 1,
        advancedChapters: [],
        relatedCharacters: ["林渊"],
        relatedEvents: [],
        notes: "",
      })),
      {
        id: "fs_closed",
        name: "已回收伏笔",
        description: "已结案",
        status: "resolved" as const,
        plantedChapter: 1,
        advancedChapters: [],
        resolvedChapter: 2,
        relatedCharacters: [],
        relatedEvents: [],
        notes: "",
      },
    ]

    // 刻意构造 24 条活跃保密锁 + 1 条已解锁
    const locks = [
      ...Array.from({ length: 24 }, (_, i) => ({
        secretId: `sec_${i + 1}`,
        title: `秘密_${i + 1}`,
        holders: ["林渊"],
        forbiddenWitnesses: ["苏清璃"],
        triggerLexemes: [`密钥${i + 1}`],
        plantedChapter: 1,
        status: "active" as const,
      })),
      {
        secretId: "sec_unlocked",
        title: "已揭晓秘密",
        holders: ["林渊"],
        forbiddenWitnesses: ["苏清璃"],
        triggerLexemes: ["旧密"],
        plantedChapter: 1,
        unlockedAtChapter: 2,
        status: "unlocked" as const,
      },
    ]

    const deps: VolumeHandoffPackDeps = {
      readFile: fs.readFile,
      writeFileAtomic: fs.writeFileAtomic,
      createDirectory: fs.createDirectory,
      listDirectory: fs.listDirectory,
      loadOutlineModel: async () => ({ model: outlineModel, migratedFrom: null }),
      loadCharacterStates: async () => ({
        lastUpdated: "2026-12-31T00:00:00.000Z",
        characters: [
          {
            characterName: "林渊",
            isProtagonist: true,
            roleWeight: 100,
            currentLocation: "苍穹学宫",
            status: "稳固突破",
            isAlive: true,
            cultivation: { system: "灵脉修仙", realm: "筑基期", stage: "中期" },
            equipment: ["赤霄剑"],
            abilities: ["流光剑诀"],
            relationships: { 苏清璃: "同门" },
            lastUpdatedChapter: 2,
            lastSeenChapter: 2,
            lastUpdatedAt: "2026-12-31T00:00:00.000Z",
          },
        ],
      }),
      loadResourceLedger: async () => ({
        lastUpdated: "2026-12-31T00:00:00.000Z",
        entries: [
          {
            item: "寒玉丹",
            currentHolder: "林渊",
            currentBalance: 12,
            unit: "枚",
            acquiredChapter: 2,
            transferHistory: [],
          },
        ],
      }),
      loadForeshadowingTracker: async () => ({
        lastUpdated: "2026-12-31T00:00:00.000Z",
        items: foreshadowings,
      }),
      loadSecrecyLocks: async () => ({
        schemaVersion: 1,
        updatedAt: "2026-12-31T00:00:00.000Z",
        locks,
      }),
      loadStoryCompass: async () => ({
        ...createEmptyStoryCompass("2026-12-31T00:00:00.000Z"),
        openThreads: ["[主线] 古剑碑背后的星域密道"],
      }),
      loadCanonicalTerms: async () => ({
        version: "1.0",
        terms: [
          {
            id: "term_1",
            category: "proper_noun",
            canonical: "太初剑冢",
            forbiddenVariants: ["太初剑塚"],
          },
        ],
      }),
      now: () => "2026-12-31T12:00:00.000Z",
    }

    const res = await generateVolumeHandoffPack(
      "/proj",
      { volume: 1, volumeSummary: "第一卷收束：林渊筑基中期，入主学宫。" },
      deps,
    )

    expect(res.volume).toBe(1)
    expect(res.jsonPath).toBe("/proj/.novel/handoffs/vol-01-handoff.json")
    expect(res.markdownPath).toBe("/proj/.novel/handoffs/vol-01-handoff.md")
    expect(res.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(res.ledgerReconciliation.ok).toBe(true)
    expect(res.ledgerReconciliation.checkedChapters).toBe(2)
    // 零截断验证
    expect(res.openForeshadowingCount).toBe(25)
    expect(res.activeSecrecyLockCount).toBe(24)
    expect(res.pack.openForeshadowings).toHaveLength(25)
    expect(res.pack.activeSecrecyLocks).toHaveLength(24)
    expect(res.pack.accountBalances.map((b) => b.accountKey)).toEqual(
      expect.arrayContaining(["spirit_stone:linyuan", "cultivation:linyuan", "reputation:sect", "resource:寒玉丹"]),
    )
    expect(res.pack.characterSnapshots[0]?.permanentSlots).toEqual({ weapon: "赤霄剑", bloodline: "太初剑骨" })
    expect(res.pack.introducedEntities.map((e) => e.name)).toEqual(
      expect.arrayContaining(["太初剑冢", "苍穹学宫", "古剑碑", "寒玉丹"]),
    )

    // 校验确定性 SHA-256（同样输入产出完全相同的 sha256）
    const resAgain = await generateVolumeHandoffPack(
      "/proj",
      { volume: 1, volumeSummary: "第一卷收束：林渊筑基中期，入主学宫。" },
      deps,
    )
    expect(resAgain.sha256).toBe(res.sha256)

    // Markdown 文件包含所有关键节与校验和
    const md = fs.files.get(res.markdownPath) ?? ""
    expect(md).toContain(res.sha256)
    expect(md).toContain("长线伏笔_25")
    expect(md).toContain("秘密_24")

    // loadLatestVolumeHandoffPack：第 2 卷加载第 1 卷交接包；第 1 卷无上一卷返回 null
    const anchorV2 = await loadLatestVolumeHandoffPack("/proj", 2, {
      listDirectory: fs.listDirectory,
      readFile: fs.readFile,
    })
    expect(anchorV2).not.toBeNull()
    expect(anchorV2?.volume).toBe(1)
    expect(anchorV2?.checksumValid).toBe(true)
    expect(anchorV2?.openForeshadowingCount).toBe(25)
    expect(anchorV2?.activeSecrecyLockCount).toBe(24)
    expect(anchorV2?.promptBlock).toContain("L1 跨卷硬交接锚点")
    expect(anchorV2?.promptBlock).toContain("长线伏笔_25")

    const anchorV1 = await loadLatestVolumeHandoffPack("/proj", 1, {
      listDirectory: fs.listDirectory,
      readFile: fs.readFile,
    })
    expect(anchorV1).toBeNull()
  })

  it("缺省文件容错并产生 clean 复式核账；检测被篡改交接包的 checksumValid=false", async () => {
    const fs = makeInMemoryFs()
    const res = await generateVolumeHandoffPack(
      "/empty-proj",
      { volume: 2 },
      {
        readFile: fs.readFile,
        writeFileAtomic: fs.writeFileAtomic,
        createDirectory: fs.createDirectory,
        loadOutlineModel: async () => ({ model: null, migratedFrom: null }),
        loadCharacterStates: async () => {
          throw new Error("ENOENT: no character states")
        },
        loadResourceLedger: async () => {
          throw new Error("ENOENT: no resource ledger")
        },
        loadForeshadowingTracker: async () => {
          throw new Error("ENOENT: no foreshadowing")
        },
        loadSecrecyLocks: async () => {
          throw new Error("ENOENT: no secrecy")
        },
        loadStoryCompass: async () => {
          throw new Error("ENOENT: no compass")
        },
        loadCanonicalTerms: async () => {
          throw new Error("ENOENT: no terms")
        },
        now: () => "2026-12-31T12:00:00.000Z",
      },
    )
    expect(res.ledgerReconciliation.ok).toBe(true)
    expect(res.ledgerReconciliation.checkedChapters).toBe(0)
    expect(res.openForeshadowingCount).toBe(0)

    // 篡改落盘 JSON 后校验 checksumValid=false
    const tampered = JSON.parse(fs.files.get(res.jsonPath)!)
    tampered.volumeTitle = "被篡改标题"
    fs.files.set(res.jsonPath, JSON.stringify(tampered))

    const loaded = await loadLatestVolumeHandoffPack("/empty-proj", undefined, {
      listDirectory: fs.listDirectory,
      readFile: fs.readFile,
    })
    expect(loaded?.volume).toBe(2)
    expect(loaded?.checksumValid).toBe(false)
    expect(loaded?.promptBlock).toContain("checksum=MISMATCH")
  })
})
