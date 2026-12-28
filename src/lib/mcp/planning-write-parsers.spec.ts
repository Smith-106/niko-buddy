// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import * as ts from "typescript"
import { describe, expect, it } from "vitest"
import { WORLD_LAYERS } from "@/lib/novel/canon"
import { DIRECTOR_PHASES } from "@/lib/novel/director"
import {
  COMMIT_PHASE_KEYS,
  COMPASS_UPDATE_KEYS,
  CROSS_REF_KEYS,
  DIRECTOR_PHASE_SET,
  ERA_CONSTRAINTS_KEYS,
  FANFIC_MODE_SET,
  FORESHADOWING_STATUS_SET,
  FORESHADOWING_UPSERT_KEYS,
  GENRE_LOCK_KEYS,
  IDEA_KEYS,
  MAX_CHAPTER_NUMBER,
  MAX_VOLUME_NUMBER,
  PLANNING_DIRECTOR_PHASES,
  PROTAGONIST_KEYS,
  SUBPLOT_STATUS_SET,
  SUBPLOT_UPSERT_KEYS,
  UPSERT_BOOK_RULES_KEYS,
  UPSERT_WORLD_KEYS,
  WORLD_LAYER_SET,
  mergeUniqueStrings,
  normalizeStrictObject,
  parseCompassUpdateParams,
  parseDirectorCommitPhaseParams,
  parseDirectorUpsertWorldParams,
  parseForeshadowingUpsertParams,
  parseRulesUpsertBookRulesParams,
  parseSubplotUpsertParams,
  parseUpsertMode,
  validateAsciiId,
  validateMultilineString,
  validatePositiveInt,
  validatePositiveIntArray,
  validateSingleLineString,
  validateStringArray,
} from "./planning-write-parsers"

const PARSERS_PATH = resolve(process.cwd(), "src/lib/mcp/planning-write-parsers.ts")

describe("planning-write-parsers — STD-W25-01 架构与枚举对齐边界", () => {
  it("严格零运行时 @/lib/novel 导入且无任何 @/ 运行时导入", () => {
    const src = readFileSync(PARSERS_PATH, "utf8")
    const sourceFile = ts.createSourceFile(PARSERS_PATH, src, ts.ScriptTarget.Latest, true)
    let novelTypeImportCount = 0

    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text
        expect(spec.startsWith("node:")).toBe(false)
        if (spec.startsWith("@/")) {
          expect(spec).toMatch(/^@\/lib\/novel(?:\/(?:canon|chapter|character|context|control-plane|de-ai|director|export-kit|governance|memory|pipeline|review|skills|tools))?$/)
          expect(node.importClause?.isTypeOnly).toBe(true)
          novelTypeImportCount += 1
        }
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text
        if (spec.startsWith("@/")) {
          expect(node.isTypeOnly).toBe(true)
        }
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const arg = node.arguments[0]
        const spec = arg && ts.isStringLiteral(arg) ? arg.text : ""
        expect(spec.startsWith("@/")).toBe(false)
      }
      ts.forEachChild(node, visit)
    }

    visit(sourceFile)
    expect(novelTypeImportCount).toBeGreaterThan(0)
  })

  it("枚举集合与 @/lib/novel 领域定义严格一致", () => {
    expect([...PLANNING_DIRECTOR_PHASES]).toEqual([...DIRECTOR_PHASES])
    expect([...DIRECTOR_PHASE_SET]).toEqual([...DIRECTOR_PHASES])
    expect([...WORLD_LAYER_SET].sort()).toEqual([...WORLD_LAYERS].sort())
    expect([...FANFIC_MODE_SET].sort()).toEqual(["au", "canon", "cp", "ooc"])
    expect([...FORESHADOWING_STATUS_SET].sort()).toEqual([
      "abandoned",
      "advanced",
      "planted",
      "resolved",
    ])
    expect([...SUBPLOT_STATUS_SET].sort()).toEqual(["active", "paused", "proposed", "resolved"])
  })

  it("白名单常量集合完整（含 13 键 SUBPLOT_UPSERT_KEYS 与嵌套白名单）", () => {
    expect([...UPSERT_WORLD_KEYS].sort()).toEqual(
      ["crossRefs", "deriveFromEntities", "fillMissingRequired", "layers", "mode", "worldType"].sort(),
    )
    expect([...CROSS_REF_KEYS].sort()).toEqual(["from", "term", "to"])
    expect([...COMMIT_PHASE_KEYS].sort()).toEqual([
      "expectedPhase",
      "idea",
      "persistOnBlocked",
      "retryIfFailed",
    ])
    expect([...IDEA_KEYS].sort()).toEqual(["coreConflict", "genre", "title"])
    expect([...UPSERT_BOOK_RULES_KEYS].sort()).toEqual([
      "allowedDeviations",
      "blockReadyOnQualityWarning",
      "eraConstraints",
      "fanficMode",
      "forbidAsciiAndDigitsUntilChapter",
      "forbidEllipsis",
      "forbidEmDash",
      "genreLock",
      "maxRevisionRounds",
      "minDimensionScore",
      "minOverallScore",
      "mode",
      "paragraphRhythmPolicy",
      "prohibitions",
      "protagonist",
      "punctuationPolicy",
      "purgeTerms",
      "requireAllSixDimensions",
      "requireStyle07Immersion",
      "spoilerGuards",
      "stagnationFuseWindow",
      "version",
    ])
    expect([...PROTAGONIST_KEYS].sort()).toEqual([
      "behavioralConstraints",
      "name",
      "personalityLock",
    ])
    expect([...GENRE_LOCK_KEYS].sort()).toEqual(["forbidden", "primary"])
    expect([...ERA_CONSTRAINTS_KEYS].sort()).toEqual([
      "anachronismTerms",
      "enabled",
      "exemptContexts",
      "period",
      "region",
      "severity",
    ])
    expect([...COMPASS_UPDATE_KEYS].sort()).toEqual([
      "declareFinalVolume",
      "endingDirection",
      "estimatedScale",
      "newThreads",
      "resolvedThreads",
    ])
    expect([...FORESHADOWING_UPSERT_KEYS].sort()).toEqual([
      "advancedChapters",
      "description",
      "horizon",
      "id",
      "name",
      "nextTouchChapter",
      "notes",
      "plantedChapter",
      "relatedCharacters",
      "relatedEvents",
      "resolvedChapter",
      "status",
      "targetPayoffRange",
      "targetVolume",
    ])
    expect(SUBPLOT_UPSERT_KEYS.size).toBe(13)
    expect([...SUBPLOT_UPSERT_KEYS].sort()).toEqual([
      "abandoned",
      "id",
      "lastSeenChapter",
      "notes",
      "progress",
      "progressEntry",
      "relatedCharacters",
      "resolvedChapter",
      "startChapter",
      "status",
      "summary",
      "targetResolutionChapter",
      "title",
    ])
  })
})

describe("planning-write-parsers — 共享原语", () => {
  it("normalizeStrictObject 支持严格拒未知键、可选 null 剥离与 stripUnknownKeys", () => {
    expect(() => normalizeStrictObject([], UPSERT_WORLD_KEYS, new Set(), "t")).toThrow("必须是对象")
    expect(() =>
      normalizeStrictObject({ unknownKey: 1 }, UPSERT_WORLD_KEYS, new Set(), "t"),
    ).toThrow("未知参数 `unknownKey`")

    const stripped = normalizeStrictObject(
      { worldType: "修仙", extra: "ignore", mode: null },
      UPSERT_WORLD_KEYS,
      new Set(),
      "t",
      "params",
      { stripUnknownKeys: true },
    )
    expect(stripped).toEqual({ worldType: "修仙" })

    expect(() =>
      normalizeStrictObject({ id: null }, FORESHADOWING_UPSERT_KEYS, new Set(["id"]), "t"),
    ).toThrow("必填参数 `id` 不接受 null 或缺失")
    expect(() =>
      normalizeStrictObject({}, FORESHADOWING_UPSERT_KEYS, new Set(["id"]), "t"),
    ).toThrow("缺少必填参数 `id`")
  })

  it("validateSingleLineString / validateAsciiId / validatePositiveInt / validatePositiveIntArray / mergeUniqueStrings", () => {
    expect(validateSingleLineString("  林夜  ", "t", "name", 1, 20)).toBe("林夜")
    expect(() => validateSingleLineString("line1\nline2", "t", "name", 1, 50)).toThrow("控制字符")

    expect(validateAsciiId(" sub_1-a ", "t", "id")).toBe("sub_1-a")
    expect(() => validateAsciiId("中文_id", "t", "id")).toThrow("ASCII")

    expect(validatePositiveInt(MAX_CHAPTER_NUMBER, "t", "ch", 1, MAX_CHAPTER_NUMBER)).toBe(
      MAX_CHAPTER_NUMBER,
    )
    expect(() => validatePositiveInt(MAX_VOLUME_NUMBER + 1, "t", "vol", 1, MAX_VOLUME_NUMBER)).toThrow(
      "整数",
    )

    expect(validatePositiveIntArray([10, 2, 10, 5], "t", "chs", 10, 100)).toEqual([2, 5, 10])
    expect(mergeUniqueStrings([" a ", "b"], ["b", " c ", ""])).toEqual(["a", "b", "c"])
  })
})

describe("planning-write-parsers — 6 大解析器", () => {
  it("parseDirectorUpsertWorldParams：严格校验、stripUnknownKeys 与 cleanParams 不注入默认值", () => {
    expect(() => parseDirectorUpsertWorldParams({})).toThrow("至少需提供")
    expect(() =>
      parseDirectorUpsertWorldParams({ worldType: "玄幻", layers: { badLayer: ["x"] } }),
    ).toThrow("未知世界层 `badLayer`")
    expect(() =>
      parseDirectorUpsertWorldParams({ worldType: "玄幻", extra: true }),
    ).toThrow("未知参数 `extra`")

    const parsed = parseDirectorUpsertWorldParams(
      {
        worldType: "  东方仙侠  ",
        layers: { axioms: [" 灵气守恒 ", "灵气守恒"] },
        crossRefs: [{ from: "axioms", to: "magicSystem", term: "  灵脉共鸣 " }],
        extra: "ignored",
      },
      { toolName: "director_upsert_world", stripUnknownKeys: true },
    )
    expect(parsed.mode).toBe("merge")
    expect(parsed.deriveFromEntities).toBe(false)
    expect(parsed.fillMissingRequired).toBe(false)
    expect(parsed.worldType).toBe("东方仙侠")
    expect(parsed.layers).toEqual({ axioms: ["灵气守恒"] })
    expect(parsed.crossRefs).toEqual([{ from: "axioms", to: "magicSystem", term: "灵脉共鸣" }])
    expect(parsed.cleanParams).toEqual({
      worldType: "东方仙侠",
      layers: { axioms: ["灵气守恒"] },
      crossRefs: [{ from: "axioms", to: "magicSystem", term: "灵脉共鸣" }],
    })
  })

  it("parseDirectorCommitPhaseParams：解析 idea、expectedPhase、布尔控制项与空对象默认", () => {
    const emptyParsed = parseDirectorCommitPhaseParams({}, { toolName: "director_commit_phase" })
    expect(emptyParsed.retryIfFailed).toBe(true)
    expect(emptyParsed.persistOnBlocked).toBe(false)
    expect(emptyParsed.cleanParams).toEqual({})

    expect(() =>
      parseDirectorCommitPhaseParams({ expectedPhase: "bad" }, { toolName: "director_commit_phase" }),
    ).toThrow("director_commit_phase: `expectedPhase`")
    expect(() =>
      parseDirectorCommitPhaseParams({ idea: { title: "a", extra: 1 } }),
    ).toThrow("未知参数 `extra`")

    const parsed = parseDirectorCommitPhaseParams(
      {
        idea: { title: "  问鼎青冥  ", genre: " 仙侠 ", coreConflict: "天道压制与逆修" },
        expectedPhase: "idea",
        retryIfFailed: false,
        persistOnBlocked: true,
        ignoredTop: 42,
      },
      { toolName: "director_commit_phase", stripUnknownKeys: true },
    )
    expect(parsed.ideaPatch).toEqual({
      title: "问鼎青冥",
      genre: "仙侠",
      coreConflict: "天道压制与逆修",
    })
    expect(parsed.expectedPhase).toBe("idea")
    expect(parsed.retryIfFailed).toBe(false)
    expect(parsed.persistOnBlocked).toBe(true)
    expect(parsed.cleanParams).toEqual({
      idea: {
        title: "问鼎青冥",
        genre: "仙侠",
        coreConflict: "天道压制与逆修",
      },
      expectedPhase: "idea",
      retryIfFailed: false,
      persistOnBlocked: true,
    })
  })

  it("parseRulesUpsertBookRulesParams：校验嵌套子对象、fanficMode 与 replace 空载", () => {
    expect(() => parseRulesUpsertBookRulesParams({})).toThrow("merge 模式下至少需提供一个规则字段")
    expect(() =>
      parseRulesUpsertBookRulesParams({ fanficMode: "invalid" }),
    ).toThrow("`fanficMode` 仅支持")
    expect(() =>
      parseRulesUpsertBookRulesParams({ protagonist: { personalityLock: ["冷静"] } }),
    ).toThrow("缺少必填参数 `name`")
    expect(() =>
      parseRulesUpsertBookRulesParams({
        eraConstraints: { enabled: true, severity: "fatal" },
      }),
    ).toThrow("severity")

    const replaceParsed = parseRulesUpsertBookRulesParams({ mode: "replace" })
    expect(replaceParsed.mode).toBe("replace")
    expect(replaceParsed.cleanParams).toEqual({ mode: "replace" })

    const parsed = parseRulesUpsertBookRulesParams(
      {
        version: " v1.2 ",
        prohibitions: ["禁止降智", "禁止降智"],
        protagonist: { name: " 沈渊 ", personalityLock: ["冷峻"] },
        genreLock: { primary: "悬疑", forbidden: ["后宫"] },
        eraConstraints: {
          enabled: true,
          anachronismTerms: ["手机"],
          period: "明代",
          severity: "error",
          exemptContexts: [" 前世梦境 ", "幻象", "前世梦境"],
        },
        fanficMode: "au",
        extraTop: true,
      },
      { toolName: "rules_upsert_book_rules", stripUnknownKeys: true },
    )
    expect(parsed.prohibitions).toEqual(["禁止降智"])
    expect(parsed.protagonistPatch).toEqual({ name: "沈渊", personalityLock: ["冷峻"] })
    expect(parsed.genreLockPatch).toEqual({ primary: "悬疑", forbidden: ["后宫"] })
    expect(parsed.eraConstraintsPatch).toEqual({
      enabled: true,
      anachronismTerms: ["手机"],
      period: "明代",
      severity: "error",
      exemptContexts: ["前世梦境", "幻象"],
    })
    expect(parsed.cleanParams).toEqual({
      version: "v1.2",
      prohibitions: ["禁止降智"],
      protagonist: { name: "沈渊", personalityLock: ["冷峻"] },
      genreLock: { primary: "悬疑", forbidden: ["后宫"] },
      eraConstraints: {
        enabled: true,
        anachronismTerms: ["手机"],
        period: "明代",
        severity: "error",
        exemptContexts: ["前世梦境", "幻象"],
      },
      fanficMode: "au",
    })
  })

  it("parseCompassUpdateParams：要求至少一字段并严格校验字段边界", () => {
    expect(() => parseCompassUpdateParams({})).toThrow("至少需提供")
    expect(() =>
      parseCompassUpdateParams({ declareFinalVolume: MAX_VOLUME_NUMBER + 1 }),
    ).toThrow("declareFinalVolume")
    expect(() => parseCompassUpdateParams({ unknown: 1 })).toThrow("未知参数 `unknown`")

    const parsed = parseCompassUpdateParams(
      {
        endingDirection: "  双线合流归宗  ",
        newThreads: [" 南海异火 ", "南海异火"],
        resolvedThreads: [" 宗门内鬼 "],
        estimatedScale: "  120 万字  ",
        declareFinalVolume: 5,
        extra: "skip",
      },
      { toolName: "compass_update", stripUnknownKeys: true },
    )
    expect(parsed.patch).toEqual({
      endingDirection: "双线合流归宗",
      newThreads: ["南海异火"],
      resolvedThreads: ["宗门内鬼"],
      estimatedScale: "120 万字",
      declareFinalVolume: 5,
    })
    expect(parsed.cleanParams).toEqual(parsed.patch)
  })

  it("parseForeshadowingUpsertParams：校验 id/name 互斥必填、章节去重升序与 cleanParams", () => {
    expect(() => parseForeshadowingUpsertParams({})).toThrow("至少需提供 `id` 或 `name`")
    expect(() =>
      parseForeshadowingUpsertParams({ name: "玉佩", status: "bad" }),
    ).toThrow("`status` 仅支持")

    const parsed = parseForeshadowingUpsertParams(
      {
        id: " f_jade ",
        name: " 残缺玉佩 ",
        status: "advanced",
        plantedChapter: 1,
        advancedChapters: [18, 5, 18],
        relatedCharacters: ["林夜"],
        relatedEvents: ["宗门大比"],
        notes: "待二十章揭晓",
        extra: "ignore",
      },
      { toolName: "foreshadowing_upsert", stripUnknownKeys: true },
    )
    expect(parsed.id).toBe("f_jade")
    expect(parsed.advancedChapters).toEqual([5, 18])
    expect(parsed.cleanParams).toEqual({
      id: "f_jade",
      name: "残缺玉佩",
      status: "advanced",
      plantedChapter: 1,
      advancedChapters: [5, 18],
      relatedCharacters: ["林夜"],
      relatedEvents: ["宗门大比"],
      notes: "待二十章揭晓",
    })
  })

  it("parseSubplotUpsertParams：覆盖全部 13 个字段与校验规则", () => {
    expect(() => parseSubplotUpsertParams({})).toThrow("至少需提供 `id` 或 `title`")
    expect(() => parseSubplotUpsertParams({ id: "sub1", status: "unknown" })).toThrow("status")
    expect(() => parseSubplotUpsertParams({ id: "sub1", abandoned: "yes" })).toThrow("boolean")
    expect(() =>
      parseSubplotUpsertParams({ id: "sub1", progressEntry: "   " }),
    ).toThrow("progressEntry")

    const fullInput = {
      id: " sub_alchemy ",
      title: "  丹道会风波  ",
      status: "active",
      startChapter: 3,
      resolvedChapter: 45,
      lastSeenChapter: 20,
      targetResolutionChapter: 42,
      abandoned: false,
      relatedCharacters: [" 林夜 ", "苏清", "林夜"],
      summary: " 炼丹公会潜流 ",
      progressEntry: " 第二十章夺得初赛头筹 ",
      progress: [" 第五章报名 ", "第五章报名", "第十五章暗查"],
      notes: " 牵涉药王谷旧案 ",
      unknownField: 123,
    }
    expect(() => parseSubplotUpsertParams(fullInput)).toThrow("未知参数 `unknownField`")

    const parsed = parseSubplotUpsertParams(fullInput, {
      toolName: "subplot_upsert",
      stripUnknownKeys: true,
    })
    expect(parsed.id).toBe("sub_alchemy")
    expect(parsed.title).toBe("丹道会风波")
    expect(parsed.relatedCharacters).toEqual(["林夜", "苏清"])
    expect(parsed.progress).toEqual(["第五章报名", "第十五章暗查"])
    expect(parsed.cleanParams).toEqual({
      id: "sub_alchemy",
      title: "丹道会风波",
      status: "active",
      startChapter: 3,
      resolvedChapter: 45,
      lastSeenChapter: 20,
      targetResolutionChapter: 42,
      abandoned: false,
      relatedCharacters: ["林夜", "苏清"],
      summary: "炼丹公会潜流",
      progressEntry: "第二十章夺得初赛头筹",
      progress: ["第五章报名", "第十五章暗查"],
      notes: "牵涉药王谷旧案",
    })
  })

  it("W17 覆盖补齐 — 原语类型守卫、parseUpsertMode 与 world layers/crossRefs 错误分支", () => {
    expect(() => validateSingleLineString(123, "tool", "f", 1, 10)).toThrow("必须是字符串")
    expect(() => validateMultilineString(123, "tool", "f", 1, 10)).toThrow("必须是字符串")
    expect(() => validateAsciiId(123, "tool", "id")).toThrow("ASCII")
    expect(() => parseUpsertMode({ mode: "append" }, "tool")).toThrow("merge | replace")
    expect(() => validateStringArray("not-array", "tool", "items", { maxItems: 2, maxItemChars: 10 })).toThrow("字符串数组")
    expect(() => validateStringArray(["a", "b"], "tool", "items", { maxItems: 1, maxItemChars: 10 })).toThrow("最多 1 项")
    expect(() => validatePositiveIntArray("not-array", "tool", "nums", 2, 10)).toThrow("整数数组")
    expect(() => validatePositiveIntArray([1, 2], "tool", "nums", 1, 10)).toThrow("最多 1 项")

    expect(() => parseDirectorUpsertWorldParams({ layers: [] })).toThrow("必须是对象")
    expect(() => parseDirectorUpsertWorldParams({ crossRefs: "not-array" })).toThrow("必须是数组")
    const overRefs = Array.from({ length: 201 }, () => ({ from: "geography", to: "society", term: "x" }))
    expect(() => parseDirectorUpsertWorldParams({ crossRefs: overRefs })).toThrow("最多 200 项")
    expect(() =>
      parseDirectorUpsertWorldParams({ crossRefs: [{ from: "unknown", to: "geography", term: "x" }] }),
    ).toThrow("from 必须是合法世界层")
    expect(() =>
      parseDirectorUpsertWorldParams({ crossRefs: [{ from: "geography", to: "unknown", term: "x" }] }),
    ).toThrow("to 必须是合法世界层")

    const withNullLayer = parseDirectorUpsertWorldParams({
      layers: { geography: null, history: ["旧朝遗迹"] },
    })
    expect(withNullLayer.layers).toEqual({ history: ["旧朝遗迹"] })
  })
})
