// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/commands/fs", () => ({
  createDirectory: vi.fn(async () => {}),
  readFile: vi.fn(async () => ""),
  writeFileAtomic: vi.fn(async () => {}),
}))

import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { logger } from "@/lib/utils"
import {
  DEFAULT_TENSION_THRESHOLD_CHAPTERS,
  SECRECY_LOCKS_FILE,
  SECRECY_LOCKS_SCHEMA_VERSION,
  createEmptySecrecyLocksStore,
  evaluateSecrecyLocks,
  isLockActiveAtChapter,
  loadSecrecyLocks,
  normalizeSecrecyLocksStore,
  saveSecrecyLocks,
  secrecyLocksFilePath,
  splitDraftIntoScenes,
  suggestSecrecyLockUnlocks,
  upsertSecrecyLocks,
  type SecrecyLockRule,
  type SecrecyLocksStore,
} from "./secrecy-locks"

const createDirectoryMock = vi.mocked(createDirectory)
const readFileMock = vi.mocked(readFile)
const writeFileAtomicMock = vi.mocked(writeFileAtomic)

describe("secrecy-locks", () => {
  beforeEach(() => {
    createDirectoryMock.mockReset().mockResolvedValue(undefined)
    readFileMock.mockReset().mockResolvedValue("")
    writeFileAtomicMock.mockReset().mockResolvedValue(undefined)
  })

  describe("存储读写与原子 upsert", () => {
    it("ENOENT 返回空 store，损坏 JSON 与非 ENOENT 读取错误 fail-closed 抛错且 upsert 不覆写磁盘", async () => {
      const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
      readFileMock.mockRejectedValueOnce(new Error("ENOENT: no such file"))

      const empty = await loadSecrecyLocks("C:\\Books\\Demo\\")
      expect(empty).toEqual(createEmptySecrecyLocksStore())
      expect(SECRECY_LOCKS_FILE).toBe(".novel/secrecy-locks.json")
      expect(secrecyLocksFilePath("C:\\Books\\Demo\\")).toBe("C:/Books/Demo/.novel/secrecy-locks.json")
      expect(infoSpy).toHaveBeenCalled()
      infoSpy.mockRestore()

      const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
      readFileMock.mockResolvedValue("{bad json")
      await expect(loadSecrecyLocks("/books/demo")).rejects.toThrow(/Corrupt \.novel\/secrecy-locks\.json/)
      await expect(
        upsertSecrecyLocks("/books/demo", [
          {
            secretId: "sec-1",
            holders: ["林渊"],
            forbiddenWitnesses: ["苏清璃"],
            triggerLexemes: ["秘辛"],
          },
        ]),
      ).rejects.toThrow(/Corrupt \.novel\/secrecy-locks\.json/)
      expect(writeFileAtomicMock).not.toHaveBeenCalled()

      readFileMock.mockRejectedValue(new Error("EACCES: permission denied"))
      await expect(loadSecrecyLocks("/books/demo")).rejects.toThrow(/Failed to read \.novel\/secrecy-locks\.json/)
      await expect(
        upsertSecrecyLocks("/books/demo", [
          {
            secretId: "sec-1",
            holders: ["林渊"],
            forbiddenWitnesses: ["苏清璃"],
            triggerLexemes: ["秘辛"],
          },
        ]),
      ).rejects.toThrow(/Failed to read \.novel\/secrecy-locks\.json/)
      expect(writeFileAtomicMock).not.toHaveBeenCalled()

      readFileMock.mockRejectedValueOnce(new Error("NotFound (os error 2)"))
      const notFoundStore = await loadSecrecyLocks("/books/demo")
      expect(notFoundStore.schemaVersion).toBe(SECRECY_LOCKS_SCHEMA_VERSION)
      expect(notFoundStore.locks).toEqual([])
      expect(warnSpy).toHaveBeenCalled()
      warnSpy.mockRestore()
    })

    it("saveSecrecyLocks 与 upsertSecrecyLocks 支持合并、替换与参数校验", async () => {
      const lockA: SecrecyLockRule = {
        secretId: "sec-origin",
        title: "穿越者身份",
        holders: ["林渊"],
        forbiddenWitnesses: ["苏清璃"],
        triggerLexemes: ["系统面板", "穿越"],
        plantedChapter: 1,
        status: "active",
      }
      const lockB: SecrecyLockRule = {
        secretId: "sec-relic",
        title: "断剑真名",
        holders: ["林渊"],
        forbiddenWitnesses: ["陈长老"],
        triggerLexemes: ["太初剑灵"],
        plantedChapter: 8,
        status: "active",
      }

      await saveSecrecyLocks("/books/demo", {
        schemaVersion: 1,
        locks: [lockA],
        updatedAt: "2026-12-28T00:00:00.000Z",
      })
      expect(createDirectoryMock).toHaveBeenCalledWith("/books/demo/.novel")
      expect(writeFileAtomicMock).toHaveBeenCalledTimes(1)

      readFileMock.mockResolvedValueOnce(
        JSON.stringify({ schemaVersion: 1, locks: [lockA], updatedAt: "2026-12-28T00:00:00.000Z" }),
      )
      const merged = await upsertSecrecyLocks(
        "/books/demo",
        [{ ...lockA, title: "穿越者真身" }, lockB],
        { merge: true, now: "2026-12-28T01:00:00.000Z" },
      )
      expect(merged.locks).toHaveLength(2)
      expect(merged.locks[0]!.title).toBe("穿越者真身")
      expect(merged.locks[1]!.secretId).toBe("sec-relic")

      // #153: merge: true 局部补丁只更新传入字段，保留原有 title/holders/forbiddenWitnesses/triggerLexemes/plantedChapter/witnessAliases
      readFileMock.mockResolvedValueOnce(
        JSON.stringify({
          schemaVersion: 1,
          locks: [
            {
              ...lockA,
              unlockCondition: "筑基大典后坦白",
              witnessAliases: { 苏清璃: ["清璃师姐"] },
            },
          ],
          updatedAt: "2026-12-28T01:00:00.000Z",
        }),
      )
      const partialMerged = await upsertSecrecyLocks(
        "/books/demo",
        [{ secretId: "sec-origin", status: "unlocked", unlockedAtChapter: 30 }],
        { merge: true, now: "2026-12-28T01:30:00.000Z" },
      )
      expect(partialMerged.locks).toHaveLength(1)
      expect(partialMerged.locks[0]).toMatchObject({
        secretId: "sec-origin",
        title: "穿越者身份",
        holders: ["林渊"],
        forbiddenWitnesses: ["苏清璃"],
        triggerLexemes: ["系统面板", "穿越"],
        plantedChapter: 1,
        unlockCondition: "筑基大典后坦白",
        witnessAliases: { 苏清璃: ["清璃师姐"] },
        status: "unlocked",
        unlockedAtChapter: 30,
      })

      const replaced = await upsertSecrecyLocks("/books/demo", [lockB], {
        merge: false,
        now: "2026-12-28T02:00:00.000Z",
      })
      expect(replaced.locks).toHaveLength(1)
      expect(replaced.locks[0]!.secretId).toBe("sec-relic")

      await expect(
        upsertSecrecyLocks("/books/demo", [{ ...lockA, secretId: "   " }]),
      ).rejects.toThrow(/secretId/)
    })
  })

  describe("splitDraftIntoScenes", () => {
    it("按 *** / --- / === 及连续双空行切分场景并保留精确 1-based 行号", () => {
      const text = [
        "场景一第一段。",
        "",
        "场景一第二段。",
        "***",
        "场景二第一段。",
        "---",
        "场景三第一段。",
        "",
        "",
        "场景四第一段。",
      ].join("\n")

      const scenes = splitDraftIntoScenes(text)
      expect(scenes).toHaveLength(4)
      expect(scenes[0]).toMatchObject({ sceneIndex: 0, startLine: 1, endLine: 3 })
      expect(scenes[1]).toMatchObject({ sceneIndex: 1, startLine: 5, endLine: 5 })
      expect(scenes[2]).toMatchObject({ sceneIndex: 2, startLine: 7, endLine: 7 })
      expect(scenes[3]).toMatchObject({ sceneIndex: 3, startLine: 10, endLine: 10 })
    })

    it("Issue #153: 识别全角 ＊＊＊ 与 # / ## Markdown 标题分隔符", () => {
      const text = [
        "场景一正文。",
        "＊＊＊",
        "场景二正文。",
        "## 场景三：密室",
        "场景三正文。",
        "# 尾声",
        "场景四正文。",
      ].join("\n")

      const scenes = splitDraftIntoScenes(text)
      expect(scenes).toHaveLength(4)
      expect(scenes.map((s) => s.text)).toEqual([
        "场景一正文。",
        "场景二正文。",
        "场景三正文。",
        "场景四正文。",
      ])
    })
  })

  describe("evaluateSecrecyLocks", () => {
    const baseStore: SecrecyLocksStore = {
      schemaVersion: 1,
      updatedAt: "2026-12-28T00:00:00.000Z",
      locks: [
        {
          secretId: "sec-origin",
          title: "穿越者身份",
          holders: ["林渊"],
          forbiddenWitnesses: ["苏清璃"],
          witnessAliases: { 苏清璃: ["清璃师姐", "苏姑娘"] },
          triggerLexemes: ["系统面板", "地球"],
          unlockCondition: "筑基大典后坦白",
          plantedChapter: 2,
          status: "active",
        },
        {
          secretId: "sec-unlocked",
          title: "已揭晓旧秘密",
          holders: ["林渊"],
          forbiddenWitnesses: ["苏清璃"],
          triggerLexemes: ["旧玉佩"],
          plantedChapter: 1,
          unlockedAtChapter: 15,
          status: "active",
        },
        {
          secretId: "sec-short",
          title: "短期暗线",
          holders: ["林渊"],
          forbiddenWitnesses: ["赵长老"],
          triggerLexemes: ["秘库钥匙"],
          plantedChapter: 20,
          status: "active",
        },
      ],
    }

    it("同场景内见证人别称与触发词共现触发疑似泄密并带复核标记", () => {
      const text = [
        "夜色渐深，清璃师姐推门端来一盏青灯。",
        "林渊心神一震，脱口而出：“系统面板刚才明明亮了！”",
        "***",
        "苏清璃转身离开，院中再无他人。",
      ].join("\n")

      const report = evaluateSecrecyLocks({
        chapterNumber: 25,
        text,
        store: baseStore,
      })

      expect(report.passed).toBe(false)
      expect(report.activeLockCount).toBe(2)
      expect(report.leakCount).toBe(1)
      expect(report.findings[0]).toMatchObject({
        secretId: "sec-origin",
        severity: "P0",
        witness: "苏清璃",
        matchedWitnessTerm: "清璃师姐",
        matchedLexeme: "系统面板",
        sceneIndex: 0,
        lineNumber: 2,
        requiresReviewerConfirmation: true,
      })
      expect(report.findings[0]!.excerpt).toContain("系统面板")
    })

    it("跨场景分隔符不误报，且已解锁秘密不再触发告警", () => {
      const text = [
        "林渊独坐密室，默念系统面板与地球往事，又摩挲着旧玉佩。",
        "---",
        "苏清璃立在廊下，只当他闭关修炼，并未察觉异样，还问起旧玉佩的来历。",
      ].join("\n")

      const report = evaluateSecrecyLocks({
        chapterNumber: 25,
        text,
        store: baseStore,
      })

      expect(report.passed).toBe(true)
      expect(report.leakCount).toBe(0)
      expect(report.findings).toEqual([])
    })

    it("戏剧反讽张力看板按潜伏章数降序排列并标注引爆建议", () => {
      const report = evaluateSecrecyLocks({
        chapterNumber: 25,
        text: "本章无任何泄密桥段。",
        store: baseStore,
        tensionThresholdChapters: DEFAULT_TENSION_THRESHOLD_CHAPTERS,
      })

      expect(report.passed).toBe(true)
      expect(report.tensionBoard).toHaveLength(2)
      expect(report.tensionBoard[0]).toMatchObject({
        secretId: "sec-origin",
        plantedChapter: 2,
        heldChapters: 23,
        readyToDetonate: true,
      })
      expect(report.tensionBoard[0]!.suggestion).toContain("达到 20 章引爆阈值")
      expect(report.tensionBoard[0]!.suggestion).toContain("筑基大典后坦白")

      expect(report.tensionBoard[1]).toMatchObject({
        secretId: "sec-short",
        plantedChapter: 20,
        heldChapters: 5,
        readyToDetonate: false,
      })
    })

    it("chapterNumber < plantedChapter 时 isLockActiveAtChapter 返回 false 且评估不误报", () => {
      const futureLock = baseStore.locks[2]!
      expect(isLockActiveAtChapter(futureLock, 19)).toBe(false)
      expect(isLockActiveAtChapter(futureLock, 20)).toBe(true)

      const earlyReport = evaluateSecrecyLocks({
        chapterNumber: 10,
        text: "赵长老盯着林渊手中的秘库钥匙，神色微变。",
        store: baseStore,
      })
      expect(earlyReport.passed).toBe(true)
      expect(earlyReport.leakCount).toBe(0)
      expect(earlyReport.tensionBoard.map((item) => item.secretId)).not.toContain("sec-short")
    })
  })

  describe("Issue #216-3: YAML frontmatter 剥离、null 清空、错键告警、否定/心理/距离豁免与只读解锁提示", () => {
    it("splitDraftIntoScenes 与 evaluateSecrecyLocks 剥离 YAML frontmatter，不误报 Scene #0 泄密且保留正文精确行号", () => {
      const store: SecrecyLocksStore = {
        schemaVersion: 1,
        updatedAt: "2026-12-30T00:00:00.000Z",
        locks: [
          {
            secretId: "sec-origin",
            title: "穿越者身份",
            holders: ["林渊"],
            forbiddenWitnesses: ["苏清璃"],
            triggerLexemes: ["系统面板"],
            plantedChapter: 1,
            status: "active",
          },
        ],
      }

      const cleanDraftWithFm = [
        "---",
        "title: 第25章",
        "summary: 苏清璃与林渊同行，读者视角提及系统面板风险",
        "characters: [林渊, 苏清璃]",
        "---",
        "夜雨敲打青瓦，林渊独自推窗远眺。",
        "院外并无旁人，风声掠过竹林。",
      ].join("\n")

      const scenes = splitDraftIntoScenes(cleanDraftWithFm)
      expect(scenes).toHaveLength(1)
      expect(scenes[0]).toMatchObject({ sceneIndex: 0, startLine: 6, endLine: 7 })
      expect(scenes[0]!.text).not.toContain("summary:")

      const cleanReport = evaluateSecrecyLocks({ chapterNumber: 25, text: cleanDraftWithFm, store })
      expect(cleanReport.passed).toBe(true)
      expect(cleanReport.leakCount).toBe(0)

      const leakyDraftWithFm = [
        "---",
        "title: 第25章",
        "---",
        "苏清璃站在桌旁倒茶。",
        "林渊失口喊道：“系统面板怎么熄火了！”",
      ].join("\n")

      const leakyReport = evaluateSecrecyLocks({ chapterNumber: 25, text: leakyDraftWithFm, store })
      expect(leakyReport.passed).toBe(false)
      expect(leakyReport.findings[0]).toMatchObject({ sceneIndex: 0, lineNumber: 5 })
    })

    it("mergeSecrecyLockRule 支持显式 null 清空字段，未知拼写错键输出结构化 warning 且不落盘", async () => {
      const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
      readFileMock.mockResolvedValueOnce(
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: "2026-12-30T00:00:00.000Z",
          locks: [
            {
              secretId: "sec-plague",
              title: "锈疫源头",
              description: "旧描述",
              holders: ["林渊"],
              forbiddenWitnesses: ["苏清璃"],
              witnessAliases: { 苏清璃: ["清璃"] },
              triggerLexemes: ["锈疫母株"],
              unlockCondition: "第66章揭晓",
              plantedChapter: 3,
              unlockedAtChapter: 66,
              status: "active",
            },
          ],
        }),
      )

      const updated = await upsertSecrecyLocks(
        "/books/demo",
        [
          {
            secretId: "sec-plague",
            title: null,
            description: null,
            unlockCondition: null,
            unlockedAtChapter: null,
            witnessAliases: null,
            unlockedChapter: 66,
          } as never,
        ],
        { merge: true, now: "2026-12-30T01:00:00.000Z" },
      )

      expect(updated.locks[0]!.title).toBeUndefined()
      expect(updated.locks[0]!.description).toBeUndefined()
      expect(updated.locks[0]!.unlockCondition).toBeUndefined()
      expect(updated.locks[0]!.unlockedAtChapter).toBeUndefined()
      expect(updated.locks[0]!.witnessAliases).toBeUndefined()
      expect(updated.warnings).toEqual([
        expect.objectContaining({
          code: "UNKNOWN_LOCK_FIELD",
          secretId: "sec-plague",
          field: "unlockedChapter",
          suggestedField: "unlockedAtChapter",
        }),
      ])
      expect(warnSpy).toHaveBeenCalled()

      // 落盘 JSON 不包含瞬态 warnings 字段
      const writtenRaw = writeFileAtomicMock.mock.calls[writeFileAtomicMock.mock.calls.length - 1]?.[1] ?? ""
      expect(JSON.parse(writtenRaw)).not.toHaveProperty("warnings")
      warnSpy.mockRestore()
    })

    it("否定句/保密心理/回忆片段与超 600 字距离不误报泄密，同段当面脱口仍触发 P0", () => {
      const store: SecrecyLocksStore = {
        schemaVersion: 1,
        updatedAt: "2026-12-30T00:00:00.000Z",
        locks: [
          {
            secretId: "sec-origin",
            title: "穿越者身份",
            holders: ["林渊"],
            forbiddenWitnesses: ["苏清璃"],
            triggerLexemes: ["系统面板"],
            plantedChapter: 1,
            status: "active",
          },
        ],
      }

      // 1) 否定/防泄密语境
      const negationReport = evaluateSecrecyLocks({
        chapterNumber: 12,
        text: "林渊暗自告诫，绝不能让苏清璃知道系统面板的存在，必须瞒着苏清璃。",
        store,
      })
      expect(negationReport.passed).toBe(true)

      // 2) 心理独白与回忆片段
      const innerThoughtReport = evaluateSecrecyLocks({
        chapterNumber: 12,
        text: "苏清璃端茶走过窗前。\n林渊心中暗道，系统面板的能量快见底了，他不禁回想起昔日系统面板初启那一夜。",
        store,
      })
      expect(innerThoughtReport.passed).toBe(true)

      // 3) 同场景超过 MAX_SCENE_CHAR_DISTANCE (600 字) 不误报
      const farFiller = "青石长廊雨声滴答，众人各自低头整理行囊，廊下灯笼随风摇曳。".repeat(25)
      const farReport = evaluateSecrecyLocks({
        chapterNumber: 12,
        text: `苏清璃在廊头轻咳一声。\n${farFiller}\n林渊在廊尾压低声音念出系统面板三字。`,
        store,
      })
      expect(farReport.passed).toBe(true)

      // 4) 心理叙述句但紧接当面口头对话仍必须命中 P0
      const spokenReport = evaluateSecrecyLocks({
        chapterNumber: 12,
        text: "苏清璃端茶走近。\n林渊心头一紧，脱口而出：“系统面板刚才突然报警了！”",
        store,
      })
      expect(spokenReport.passed).toBe(false)
      expect(spokenReport.leakCount).toBe(1)
    })

    it("suggestSecrecyLockUnlocks 给出只读解锁核验提示（不自动修改锁状态）", () => {
      const store: SecrecyLocksStore = {
        schemaVersion: 1,
        updatedAt: "2026-12-30T00:00:00.000Z",
        locks: [
          {
            secretId: "lock-rust-plague-source",
            title: "锈疫源头真相",
            holders: ["林渊"],
            forbiddenWitnesses: ["苏清璃"],
            triggerLexemes: ["锈疫母株"],
            unlockCondition: "第66章在议事堂公开锈疫源头真相",
            plantedChapter: 3,
            status: "active",
          },
          {
            secretId: "lock-fresh",
            title: "近期暗桩",
            holders: ["林渊"],
            forbiddenWitnesses: ["赵长老"],
            triggerLexemes: ["寒鸦令"],
            unlockCondition: "第120章收网",
            plantedChapter: 62,
            status: "active",
          },
        ],
      }

      const hints = suggestSecrecyLockUnlocks({
        store,
        currentChapter: 66,
        foreshadowings: [
          {
            id: "fs-rust",
            name: "锈疫源头真相",
            status: "resolved",
            resolvedChapter: 66,
          },
        ],
        chapterEvents: ["林渊当众揭晓锈疫母株真凶"],
      })

      expect(hints).toHaveLength(1)
      expect(hints[0]).toMatchObject({
        secretId: "lock-rust-plague-source",
        matchedForeshadowingIds: ["fs-rust"],
        suggestedUnlockedAtChapter: 66,
      })
      expect(hints[0]!.reasons.join("；")).toContain("关联伏笔")
      expect(hints[0]!.reasons.join("；")).toContain("解锁条件提及第 66 章")
      expect(hints[0]!.suggestion).toContain("只读核验提示")
      // 严禁自动改写原始锁状态
      expect(store.locks[0]!.status).toBe("active")
      expect(store.locks[0]!.unlockedAtChapter).toBeUndefined()
    })

    it("#220-2: 严格捕获 secret_id / unlock_chapter / 类型错误与顶层错键并生成明确 SecrecyLockSchemaWarning", () => {
      const store = normalizeSecrecyLocksStore({
        schemaVersion: 1,
        rules: [],
        locks: [
          {
            secret_id: "sec-typo-id",
            unlock_chapter: 20,
            holders: ["林渊"],
            forbiddenWitnesses: ["苏清璃"],
            triggerLexemes: ["秘钥"],
          },
          {
            secretId: "sec-bad-types",
            holders: "林渊",
            forbiddenWitnesses: ["苏清璃"],
            triggerLexemes: ["玄铁令"],
            unlockedAtChapter: "30",
            status: "open",
            unlock_chapter: 30,
          },
        ],
      })

      expect(store.locks).toHaveLength(1)
      const warnings = store.warnings ?? []
      expect(warnings.some((w) => w.code === "UNKNOWN_ROOT_FIELD" && w.field === "rules" && w.suggestedField === "locks")).toBe(true)
      expect(warnings.some((w) => w.code === "UNKNOWN_LOCK_FIELD" && w.field === "secret_id" && w.suggestedField === "secretId")).toBe(true)
      expect(warnings.some((w) => w.code === "MISSING_REQUIRED_FIELD" && w.field === "secretId")).toBe(true)
      expect(warnings.some((w) => w.code === "UNKNOWN_LOCK_FIELD" && w.field === "unlock_chapter" && w.suggestedField === "unlockedAtChapter")).toBe(true)
      expect(warnings.some((w) => w.code === "INVALID_FIELD_TYPE" && w.field === "unlockedAtChapter")).toBe(true)
      expect(warnings.some((w) => w.code === "INVALID_FIELD_TYPE" && w.field === "status")).toBe(true)
      expect(warnings.some((w) => w.code === "INVALID_FIELD_TYPE" && w.field === "holders")).toBe(true)
    })
  })
})
