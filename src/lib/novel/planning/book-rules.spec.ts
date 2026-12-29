import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  BOOK_RULES_FILE,
  BookRulesSchemaError,
  bookRulesPath,
  bookRulesToPromptFragment,
  bookRulesWithAuDeviations,
  collectUnknownBookRulesFields,
  EMPTY_BOOK_RULES,
  evaluateBookRulesMechanicalPreflight,
  fanficPolicyFromRules,
  levenshteinDistance,
  loadBookRules,
  loadBookRulesReadOnly,
  normalizeBookRules,
  runBookRulesMechanicalPreflight,
  saveBookRules,
  validateAgainstBookRules,
  validateBookRulesSchema,
  validateFanficChapter,
  type BookRules,
} from "./book-rules"

const mem = vi.hoisted(() => ({ files: new Map<string, string>() }))

vi.mock("@/commands/fs", () => ({
  fileExists: vi.fn(async (path: string) => mem.files.has(path)),
  readFile: vi.fn(async (path: string) => {
    const found = mem.files.get(path)
    if (found === undefined) throw new Error(`ENOENT ${path}`)
    return found
  }),
  writeFile: vi.fn(async (path: string, contents: string) => {
    mem.files.set(path, contents)
  }),
  writeFileAtomic: vi.fn(async (path: string, contents: string) => {
    mem.files.set(path, contents)
  }),
  createDirectory: vi.fn(async () => {}),
}))

const RULES: BookRules = {
  version: "1.0",
  protagonist: {
    name: "林澈",
    personalityLock: ["外冷内热"],
    behavioralConstraints: ["不杀降者"],
  },
  genreLock: { primary: "都市刑侦", forbidden: ["修仙", "斗气"] },
  eraConstraints: {
    enabled: true,
    period: "2010 年代",
    region: "华东",
    anachronismTerms: ["智能手机", "扫码支付"],
  },
  prohibitions: ["主角死亡", "涉及真实案件"],
  allowedDeviations: ["预言之梦"],
  fanficMode: undefined,
}

describe("book-rules（吸收自 inkos models/book-rules 治理约束模式）", () => {
  it("空规则 → comply 无 findings", () => {
    const result = validateAgainstBookRules(EMPTY_BOOK_RULES, "任意文本")
    expect(result).toEqual({ findings: [], verdict: "comply" })
  })

  it("命中禁止项 → error → violate", () => {
    const result = validateAgainstBookRules(RULES, "本章主角死亡，涉及真实案件。")
    expect(result.verdict).toBe("violate")
    expect(result.findings.filter((f) => f.code === "prohibition_hit")).toHaveLength(2)
    expect(result.findings.every((f) => f.severity === "error")).toBe(true)
  })

  it("命中题材锁禁止元素 → error", () => {
    const result = validateAgainstBookRules(RULES, "他体内斗气翻涌。")
    expect(result.verdict).toBe("violate")
    expect(result.findings[0].code).toBe("genre_forbidden_hit")
    expect(result.findings[0].message).toContain("都市刑侦")
  })

  it("命中时代穿越元素 → warn（不单独构成 violate）", () => {
    const result = validateAgainstBookRules(RULES, "他掏出智能手机扫码支付。")
    expect(result.findings.every((f) => f.code === "era_anachronism_hit" && f.severity === "warn")).toBe(true)
    expect(result.verdict).toBe("comply")
  })

  it("allowedDeviations 白名单豁免：命中白名单词的禁止项不报", () => {
    // 禁止项「预言之梦不在 prohibitions 里」——改为 prohibitions 含「预知」，
    // 白名单「预言之梦」包含子串命中场景
    const rules: BookRules = {
      ...RULES,
      prohibitions: ["预知"],
      allowedDeviations: ["预言之梦"],
    }
    const result = validateAgainstBookRules(rules, "她做了一个预言之梦。")
    expect(result.findings).toEqual([])
    expect(result.verdict).toBe("comply")
  })

  it("非白名单命中仍报（白名单不扩大豁免）", () => {
    const rules: BookRules = {
      ...RULES,
      prohibitions: ["预知"],
      allowedDeviations: ["预言之梦"],
    }
    const result = validateAgainstBookRules(rules, "他预知了车祸。")
    expect(result.verdict).toBe("violate")
  })

  it("确定性：同输入双跑全等", () => {
    const text = "主角死亡，斗气，智能手机"
    expect(JSON.stringify(validateAgainstBookRules(RULES, text))).toBe(
      JSON.stringify(validateAgainstBookRules(RULES, text)),
    )
  })

  it("bookRulesToPromptFragment 渲染全部规则段；空规则返回空串", () => {
    const frag = bookRulesToPromptFragment(RULES)
    expect(frag).toContain("全书禁止项")
    expect(frag).toContain("题材锁：都市刑侦")
    expect(frag).toContain("林澈 性格锁：外冷内热")
    expect(frag).toContain("时代约束")
    expect(bookRulesToPromptFragment(EMPTY_BOOK_RULES)).toBe("")
  })
})


describe("W1 补强：validateFanficChapter 同人四模式", () => {
  const base: BookRules = {
    version: "1.0",
    protagonist: {
      name: "林澈",
      personalityLock: ["外冷内热"],
      behavioralConstraints: ["不杀降者"],
    },
    prohibitions: [],
    allowedDeviations: [],
  }

  it("canon 模式：正典人设锁被否定改写 → fanfic_canon_lock error", () => {
    const rules: BookRules = { ...base, fanficMode: "canon" }
    const r = validateFanficChapter(rules, "林澈外冷内热的面具碎了，他不再外冷内热。", ["林澈"])
    expect(r.verdict).toBe("violate")
    expect(r.findings.some((f) => f.code === "fanfic_canon_lock" && f.severity === "error")).toBe(true)
  })

  it("canon 模式：无人设否定改写 → comply", () => {
    const rules: BookRules = { ...base, fanficMode: "canon" }
    const r = validateFanficChapter(rules, "林澈外冷内热，一言不发。", ["林澈"])
    expect(r.verdict).toBe("comply")
    expect(r.findings).toEqual([])
  })

  it("ooc 模式：符合性格锁时 comply；偏离性格锁且无标记 → violate；有标记 → comply（#194.3 修复反转极性）", () => {
    const rules: BookRules = { ...base, fanficMode: "ooc" }
    const conforming = validateFanficChapter(rules, "林澈外冷内热。", ["林澈"])
    expect(conforming.verdict).toBe("comply")
    expect(conforming.findings.some((f) => f.code === "fanfic_ooc_unmarked")).toBe(false)

    const bad = validateFanficChapter(rules, "林澈不再外冷内热，情绪彻底失控。", ["林澈"])
    expect(bad.verdict).toBe("violate")
    expect(bad.findings.some((f) => f.code === "fanfic_ooc_unmarked")).toBe(true)

    const ok = validateFanficChapter(rules, "（OOC）林澈不再外冷内热，情绪彻底失控。", ["林澈"])
    expect(ok.verdict).toBe("comply")
    expect(ok.findings.some((f) => f.code === "fanfic_ooc_unmarked")).toBe(false)
  })

  it("cp 模式：未配置 pairing 时只跑词面基线（不抛错）", () => {
    const rules: BookRules = { ...base, fanficMode: "cp" }
    const r = validateFanficChapter(rules, "林澈与苏遥并肩而立。", ["林澈", "苏遥"])
    expect(r.verdict).toBe("comply")
  })

  it("au 模式：词面基线不受影响", () => {
    const rules: BookRules = { ...base, fanficMode: "au" }
    const r = validateFanficChapter(rules, "林澈外冷内热。", ["林澈"])
    expect(r.verdict).toBe("comply")
  })

  it("无 fanficMode 时等价词面基线（policy 默认 canon 但无 protagonist 断言）", () => {
    const rules: BookRules = { ...base, fanficMode: undefined, prohibitions: ["主角死亡"] }
    const r = validateFanficChapter(rules, "本章主角死亡。", ["林澈"])
    expect(r.verdict).toBe("violate")
    expect(r.findings.some((f) => f.code === "prohibition_hit")).toBe(true)
  })
})

describe("W1 补强：bookRulesWithAuDeviations 白名单并入", () => {
  it("非 au 模式原样返回同一引用", () => {
    const rules: BookRules = { version: "1.0", prohibitions: [], allowedDeviations: [] }
    expect(bookRulesWithAuDeviations(rules)).toBe(rules)
  })

  it("au 模式合并后返回新对象（不得修改入参）", () => {
    const rules: BookRules = { version: "1.0", prohibitions: [], allowedDeviations: ["预言之梦"], fanficMode: "au" }
    const merged = bookRulesWithAuDeviations(rules)
    expect(merged).not.toBe(rules)
    expect(merged.fanficMode).toBe("au")
    expect(merged.allowedDeviations).toContain("预言之梦")
    expect(rules.allowedDeviations).toEqual(["预言之梦"])
  })
})

describe("W1 补强：bookRulesToPromptFragment 同人四模式渲染", () => {
  const base: BookRules = { version: "1.0", prohibitions: [], allowedDeviations: [] }

  it("canon/au/ooc/cp 各渲染对应段落", () => {
    const canon = bookRulesToPromptFragment({ ...base, fanficMode: "canon" })
    expect(canon).toContain("同人模式：canon")
    expect(canon).toContain("正典名册锁")
    expect(canon).toContain("全部既有角色")
    const au = bookRulesToPromptFragment({ ...base, fanficMode: "au" })
    expect(au).toContain("同人模式：au")
    expect(au).toContain("AU 设定分叉")
    const ooc = bookRulesToPromptFragment({ ...base, fanficMode: "ooc" })
    expect(ooc).toContain("OOC 必须显式标注")
    expect(ooc).toContain("(OOC)")
    const cp = bookRulesToPromptFragment({ ...base, fanficMode: "cp" })
    expect(cp).toContain("CP 配对双方须同时出现")
  })
})

describe("覆盖战役补齐：空串约束词", () => {
  it("空串 prohibitions 永不命中（countOccurrences 空词守卫）", () => {
    const rules: BookRules = { version: "1.0", prohibitions: [""], allowedDeviations: [] }
    const result = validateAgainstBookRules(rules, "任意正文都不会被空串污染")
    expect(result).toEqual({ findings: [], verdict: "comply" })
  })
})

describe("book-rules 分支覆盖补齐：空值回退与空集合渲染", () => {
  it("时代约束无 period/region：命中消息用 未标注；片段渲染空回退", () => {
    const rules: BookRules = {
      version: "1.0",
      prohibitions: [],
      allowedDeviations: [],
      eraConstraints: { enabled: true, anachronismTerms: ["电话"] },
    }
    const result = validateAgainstBookRules(rules, "他拿起电话拨号。")
    const hit = result.findings.find((f) => f.code === "era_anachronism_hit")
    expect(hit).toBeTruthy()
    expect(hit!.severity).toBe("warn")
    expect(hit!.message).toContain("未标注")
    expect(result.verdict).toBe("comply")
    const frag = bookRulesToPromptFragment(rules)
    expect(frag).toContain("时代约束：；禁出现：电话")
  })

  it("题材锁 forbidden 为空 → 三元 else（无禁止元素段）", () => {
    const rules: BookRules = {
      version: "1.0",
      prohibitions: [],
      allowedDeviations: [],
      genreLock: { primary: "都市刑侦", forbidden: [] },
    }
    const frag = bookRulesToPromptFragment(rules)
    expect(frag).toContain("题材锁：都市刑侦")
    expect(frag).not.toContain("禁止元素")
  })

  it("主角无性格锁 → personalityLock if else（只渲染行为约束）", () => {
    const rules: BookRules = {
      version: "1.0",
      prohibitions: [],
      allowedDeviations: [],
      protagonist: { name: "林澈", personalityLock: [], behavioralConstraints: ["不杀降者"] },
    }
    const frag = bookRulesToPromptFragment(rules)
    expect(frag).not.toContain("性格锁")
    expect(frag).toContain("林澈 行为约束：不杀降者")
  })

  it("主角无行为约束 → behavioralConstraints if else（只渲染性格锁）", () => {
    const rules: BookRules = {
      version: "1.0",
      prohibitions: [],
      allowedDeviations: [],
      protagonist: { name: "苏遥", personalityLock: ["寡言", "记仇"], behavioralConstraints: [] },
    }
    const frag = bookRulesToPromptFragment(rules)
    expect(frag).toContain("苏遥 性格锁：寡言、记仇")
    expect(frag).not.toContain("行为约束")
    expect(frag.split("\n")).toHaveLength(2)
  })
})

describe("TASK-002: book-rules 规范化与 .novel/book-rules.json 原子持久化", () => {
  beforeEach(() => {
    mem.files.clear()
  })

  it("normalizeBookRules 拒绝非对象并清洗/去重字段", () => {
    expect(normalizeBookRules(null)).toBeNull()
    expect(normalizeBookRules("bad")).toBeNull()
    expect(normalizeBookRules([])).toBeNull()

    const normalized = normalizeBookRules({
      version: " 2.0 ",
      prohibitions: [" 禁词A ", "", "禁词A", 123, "禁词B"],
      allowedDeviations: [" 豁免1 ", "豁免1"],
      protagonist: {
        name: " 林澈 ",
        personalityLock: ["冷静", "冷静", "  "],
        behavioralConstraints: ["不杀降者"],
      },
      genreLock: { primary: " 都市刑侦 ", forbidden: ["修仙", "修仙"] },
      eraConstraints: { enabled: true, anachronismTerms: ["智能手机"], period: " 2010s ", region: " 华东 " },
      fanficMode: "invalid-mode",
    })
    expect(normalized).toEqual({
      version: "2.0",
      prohibitions: ["禁词A", "禁词B"],
      allowedDeviations: ["豁免1"],
      protagonist: { name: "林澈", personalityLock: ["冷静"], behavioralConstraints: ["不杀降者"] },
      genreLock: { primary: "都市刑侦", forbidden: ["修仙"] },
      eraConstraints: { enabled: true, anachronismTerms: ["智能手机"], period: "2010s", region: "华东" },
    })
  })

  it("saveBookRules → loadBookRules 原子落盘至 .novel/book-rules.json 并完整往返", async () => {
    await saveBookRules("proj", RULES)
    const keys = [...mem.files.keys()].filter((k) => k.endsWith(".novel/book-rules.json"))
    expect(keys).toHaveLength(1)
    const loaded = await loadBookRules("proj")
    expect(loaded).toEqual({
      version: "1.0",
      protagonist: RULES.protagonist,
      genreLock: RULES.genreLock,
      eraConstraints: RULES.eraConstraints,
      prohibitions: RULES.prohibitions,
      allowedDeviations: RULES.allowedDeviations,
    })
  })

  it("loadBookRules 未写过返回 null，JSON 损坏时 fail-closed 抛错（DEF-W2-003）", async () => {
    await expect(loadBookRules("missing-proj")).resolves.toBeNull()
    mem.files.set("proj/.novel/book-rules.json", "{broken")
    await expect(loadBookRules("proj")).rejects.toThrow(/Failed to parse book-rules\.json/)
  })

  it("支持 v1.1 同人字段（canonLockNames / auDeviations / oocMarkers / pairing）规范化、path 解析与 cp 校验", async () => {
    expect(BOOK_RULES_FILE).toBe(".novel/book-rules.json")
    expect(bookRulesPath("C:\\proj\\")).toBe("C:/proj/.novel/book-rules.json")

    const v11 = normalizeBookRules({
      version: "1.1",
      prohibitions: ["禁止项"],
      allowedDeviations: [],
      fanficMode: "cp",
      canonLockNames: [" 萧炎 ", "萧炎", ""],
      auDeviations: ["现代都市背景"],
      oocMarkers: ["【剧场外OOC】"],
      pairing: [" 林澈 ", " 苏遥 "],
    })
    expect(v11).toEqual({
      version: "1.1",
      prohibitions: ["禁止项"],
      allowedDeviations: [],
      fanficMode: "cp",
      canonLockNames: ["萧炎"],
      auDeviations: ["现代都市背景"],
      oocMarkers: ["【剧场外OOC】"],
      pairing: ["林澈", "苏遥"],
    })
    const policy = fanficPolicyFromRules(v11 ?? EMPTY_BOOK_RULES)
    expect(policy.pairing).toEqual(["林澈", "苏遥"])
    expect(policy.oocMarkers).toEqual(["【剧场外OOC】"])

    const missingPair = validateFanficChapter(v11 ?? EMPTY_BOOK_RULES, "林澈独自走在雨夜。", ["林澈"])
    expect(missingPair.findings.some((f) => f.code === "fanfic_cp_missing_pair")).toBe(true)

    const frag = bookRulesToPromptFragment(v11 ?? EMPTY_BOOK_RULES)
    expect(frag).toContain("CP 配对：林澈 × 苏遥")

    await saveBookRules("proj-v11", v11 ?? EMPTY_BOOK_RULES)
    await expect(loadBookRules("proj-v11")).resolves.toEqual(v11)
  })
})

describe("W2-1: BookRules P0 机械预检共享引擎", () => {
  beforeEach(() => {
    mem.files.clear()
  })

  it("loadBookRulesReadOnly 缺失/损坏时优雅降级，存在合法规则时正确加载", async () => {
    await expect(loadBookRulesReadOnly("proj")).resolves.toEqual({ loaded: false, rules: EMPTY_BOOK_RULES })
    mem.files.set("proj/.novel/book-rules.json", "{broken")
    await expect(loadBookRulesReadOnly("proj")).resolves.toEqual({ loaded: false, rules: EMPTY_BOOK_RULES })

    mem.files.set("proj/.novel/book-rules.json", JSON.stringify(RULES))
    const loaded = await loadBookRulesReadOnly("proj")
    expect(loaded.loaded).toBe(true)
    expect(loaded.rules.prohibitions).toEqual(RULES.prohibitions)
  })

  it("evaluateBookRulesMechanicalPreflight 将禁止项映射为 P0 error、时代词映射为 warning", () => {
    const res = evaluateBookRulesMechanicalPreflight(
      RULES,
      "林澈突然拿出一台智能手机，结局却是主角死亡。",
      undefined,
      true,
    )
    expect(res.loaded).toBe(true)
    expect(res.validation.verdict).toBe("violate")
    expect(res.reviewResults.some((r) => r.severity === "error" && r.type === "consistency_mechanical" && r.relatedMemory === BOOK_RULES_FILE)).toBe(true)
    expect(res.reviewResults.some((r) => r.severity === "warning" && r.type === "consistency_mechanical")).toBe(true)
  })

  it("runBookRulesMechanicalPreflight 自动加载同人角色名单并在缺失时优雅降级", async () => {
    await expect(runBookRulesMechanicalPreflight("missing-proj", { chapterText: "任意文本" })).resolves.toMatchObject({
      loaded: false,
      reviewResults: [],
    })

    mem.files.set("proj-fan/.novel/book-rules.json", JSON.stringify({
      version: "1.1",
      prohibitions: ["禁术"],
      allowedDeviations: [],
      fanficMode: "cp",
      pairing: ["林澈", "苏遥"],
    }))
    mem.files.set("proj-fan/.novel/character-states.json", JSON.stringify({
      version: "1.0",
      characters: [{ characterName: "林澈", traits: [], relationships: [] }],
    }))

    const fanRes = await runBookRulesMechanicalPreflight("proj-fan", {
      chapterText: "林澈施展了禁术，独自站在雨夜里。",
    })
    expect(fanRes.loaded).toBe(true)
    expect(fanRes.reviewResults.some((r) => r.severity === "error" && r.evidence === "prohibition_hit: 禁术")).toBe(true)
    expect(fanRes.reviewResults.some((r) => r.severity === "warning" && r.evidence.includes("fanfic_cp_missing_pair"))).toBe(true)

    mem.files.set("proj-ooc/.novel/book-rules.json", JSON.stringify({
      version: "1.1",
      prohibitions: [],
      allowedDeviations: [],
      fanficMode: "ooc",
      oocMarkers: ["【OOC】"],
      protagonist: {
        name: "林澈",
        personalityLock: ["克制"],
        behavioralConstraints: [],
      },
    }))
    const oocRes = await runBookRulesMechanicalPreflight("proj-ooc", {
      chapterText: "林澈克制不住情绪，当场失控。",
      characterNames: ["林澈"],
    })
    expect(oocRes.loaded).toBe(true)
    expect(oocRes.reviewResults.some((r) => r.severity === "error" && r.evidence === "fanfic_ooc_unmarked: 克制")).toBe(true)
  })
})

describe("MOD-15: BookRules parse-time unknown-field validator & Levenshtein suggestions", () => {
  it("accepts valid full BookRules schema without unknown-field errors", () => {
    const validRaw = {
      version: "1.1",
      prohibitions: ["禁词"],
      allowedDeviations: [],
      protagonist: {
        name: "林澈",
        personalityLock: ["冷静"],
        behavioralConstraints: ["不背信"],
      },
      genreLock: { primary: "悬疑", forbidden: ["修仙"] },
      eraConstraints: { enabled: true, anachronismTerms: ["智能手机"], period: "1990s", region: "南方" },
      fanficMode: "cp",
      canonLockNames: ["角色甲"],
      auDeviations: ["现代设定"],
      oocMarkers: ["【OOC】"],
      pairing: ["林澈", "苏遥"],
    }
    expect(collectUnknownBookRulesFields(validRaw)).toEqual([])
    expect(validateBookRulesSchema(validRaw)).toEqual({ valid: true, errors: [] })
  })

  it("reports typo keys recursively with Levenshtein did-you-mean suggestions", () => {
    expect(levenshteinDistance("protagonst", "protagonist")).toBe(1)
    const rawWithTypos = {
      version: "1.1",
      prohibtions: ["禁词"],
      protagonst: { name: "林澈" },
      protagonist: {
        name: "林澈",
        personaltyLock: ["冷静"],
      },
      genreLock: {
        primary: "都市",
        forbiden: ["机甲"],
      },
      eraConstraints: {
        enabled: true,
        anachronismTerm: ["无人机"],
      },
      totallyUnknownFlag: true,
    }

    const res = validateBookRulesSchema(rawWithTypos)
    expect(res.valid).toBe(false)
    expect(res.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "prohibtions",
          suggestion: "prohibitions",
          message: expect.stringContaining('did you mean "prohibitions"'),
        }),
        expect.objectContaining({
          path: "protagonst",
          suggestion: "protagonist",
          message: expect.stringContaining('did you mean "protagonist"'),
        }),
        expect.objectContaining({
          path: "protagonist.personaltyLock",
          suggestion: "personalityLock",
          message: expect.stringContaining('did you mean "personalityLock"'),
        }),
        expect.objectContaining({
          path: "genreLock.forbiden",
          suggestion: "forbidden",
          message: expect.stringContaining('did you mean "forbidden"'),
        }),
        expect.objectContaining({
          path: "eraConstraints.anachronismTerm",
          suggestion: "anachronismTerms",
          message: expect.stringContaining('did you mean "anachronismTerms"'),
        }),
        expect.objectContaining({
          path: "totallyUnknownFlag",
        }),
      ]),
    )
    const unknownFlag = res.errors.find((e) => e.path === "totallyUnknownFlag")
    expect(unknownFlag?.suggestion).toBeUndefined()
  })

  it("rejects non-object roots, invalid nested containers, and invalid fanficMode without breaking normalizeBookRules", () => {
    expect(validateBookRulesSchema(null).valid).toBe(false)
    expect(validateBookRulesSchema([]).valid).toBe(false)
    const badNested = validateBookRulesSchema({
      version: "1.0",
      protagonist: "not-an-object",
      fanficMode: "bad-mode",
    })
    expect(badNested.valid).toBe(false)
    expect(badNested.errors.some((e) => e.path === "protagonist")).toBe(true)
    expect(badNested.errors.some((e) => e.path === "fanficMode")).toBe(true)
    expect(normalizeBookRules({ version: "1.0", prohibitions: [], allowedDeviations: [], fanficMode: "bad-mode" })).toEqual({
      version: "1.0",
      prohibitions: [],
      allowedDeviations: [],
    })
  })

  it("SPEC-3: loadBookRules 与 loadBookRulesReadOnly(strict) 在错拼属性名时抛 BookRulesSchemaError 并给出候选词", async () => {
    mem.files.set(
      "proj-typo/.novel/book-rules.json",
      JSON.stringify({
        version: "1.0",
        prohibtions: ["主角死亡"],
        protagonist: { name: "林澈", personaltyLock: ["冷静"] },
      }),
    )

    await expect(loadBookRules("proj-typo")).rejects.toThrow(BookRulesSchemaError)
    await expect(loadBookRules("proj-typo")).rejects.toThrow('did you mean "prohibitions"')
    await expect(loadBookRulesReadOnly("proj-typo", undefined, { strictSchema: true })).rejects.toThrow(
      BookRulesSchemaError,
    )

    const preflight = await runBookRulesMechanicalPreflight("proj-typo", { chapterText: "林澈推门而入。" })
    expect(preflight.loaded).toBe(true)
    expect(
      preflight.reviewResults.some(
        (r) => r.severity === "error" && r.evidence === "book_rules_schema_error: prohibtions",
      ),
    ).toBe(true)
  })

  it("Wave P0: eraConstraints.severity='error' 升格 P0 阻断、exemptContexts ±24 字豁免、validateFanficChapter 消费 auDeviations", () => {
    const rules: BookRules = {
      version: "1.0",
      prohibitions: [],
      allowedDeviations: [],
      eraConstraints: {
        enabled: true,
        period: "北宋",
        anachronismTerms: ["智能手机", "高铁"],
        severity: "error",
        exemptContexts: ["前世梦境"],
      },
    }
    expect(validateBookRulesSchema(rules).valid).toBe(true)
    const normalized = normalizeBookRules(rules)
    expect(normalized?.eraConstraints?.severity).toBe("error")
    expect(normalized?.eraConstraints?.exemptContexts).toEqual(["前世梦境"])

    // 命中时代词且 severity=error → 产出 P0 error 阻断
    const hit = validateAgainstBookRules(rules, "他在汴京酒楼掏出智能手机拍照。")
    expect(hit.verdict).toBe("violate")
    expect(hit.findings.some((v) => v.code === "era_anachronism_hit" && v.severity === "error")).toBe(true)
    const preflight = evaluateBookRulesMechanicalPreflight(rules, "他在汴京酒楼掏出智能手机拍照。")
    expect(preflight.reviewResults.some((r) => r.severity === "error" && r.evidence.includes("智能手机"))).toBe(true)

    // ±24 字内命中 exemptContexts → 豁免不误报；同文本第二次出现不在豁免窗口内 → 仍拦截
    const exempt = validateAgainstBookRules(rules, "他在前世梦境里仿佛握着一只智能手机。")
    expect(exempt.verdict).toBe("comply")
    expect(exempt.findings).toEqual([])
    const mixedOcc = validateAgainstBookRules(
      rules,
      `他在前世梦境里见过智能手机。${"后来他在汴京城中走过长街短巷，听见商贩吆喝，穿过朱雀门来到酒楼二层坐定，".repeat(2)}他直接掏出智能手机。`,
    )
    expect(mixedOcc.verdict).toBe("violate")

    // Review fix MED-03: 非法 eraConstraints.severity / exemptContexts 在解析期被 schema 校验拒绝
    expect(
      validateBookRulesSchema({
        ...rules,
        eraConstraints: { enabled: true, anachronismTerms: [], severity: "block" },
      }).valid,
    ).toBe(false)
    expect(
      validateBookRulesSchema({
        ...rules,
        eraConstraints: { enabled: true, anachronismTerms: [], exemptContexts: [123] },
      }).valid,
    ).toBe(false)

    // validateFanficChapter 尊重 auDeviations 白名单（禁止项命中 auDeviations 时放行）
    const fanficRules: BookRules = {
      version: "1.0",
      prohibitions: ["灵力复苏"],
      allowedDeviations: [],
      fanficMode: "au",
      auDeviations: ["灵力复苏"],
    }
    const fanficRes = validateFanficChapter(fanficRules, "城南昨夜爆发灵力复苏。", [])
    expect(fanficRes.verdict).toBe("comply")
  })
})

describe("Issue #152 回归：fanficMode 不重复执行 Wave C 且完整透传 chapterNumber", () => {
  beforeEach(() => {
    mem.files.clear()
  })

  it("fanficMode 下 evaluateBookRulesMechanicalPreflight 不重复触发 Wave C 规则（purgeTerms / forbidEmDash 仅报 1 次）", () => {
    const fanficWaveCRules: BookRules = {
      version: "1.1",
      prohibitions: [],
      allowedDeviations: [],
      fanficMode: "canon",
      purgeTerms: ["旧设定残词"],
      forbidEmDash: true,
      forbidEllipsis: true,
      spoilerGuards: [{ term: "终极幕后黑手", unlockChapter: 20 }],
      forbidAsciiAndDigitsUntilChapter: 10,
    }

    const res = evaluateBookRulesMechanicalPreflight(
      fanficWaveCRules,
      "正文含旧设定残词——还有省略号……以及终极幕后黑手和ABC123。",
      ["林澈"],
      true,
      undefined,
      5,
    )

    expect(res.validation.findings.filter((f) => f.code === "purge_term_hit")).toHaveLength(1)
    expect(res.validation.findings.filter((f) => f.code === "em_dash_forbidden_hit")).toHaveLength(1)
    expect(res.validation.findings.filter((f) => f.code === "ellipsis_forbidden_hit")).toHaveLength(1)
    expect(res.validation.findings.filter((f) => f.code === "spoiler_guard_hit")).toHaveLength(1)
    expect(res.validation.findings.filter((f) => f.code === "ascii_digits_forbidden_hit")).toHaveLength(1)
  })

  it("validateFanficChapter 与 runBookRulesMechanicalPreflight 正确透传 chapterNumber 触发分章解锁与前 N 章禁 ASCII 规则", async () => {
    const rules: BookRules = {
      version: "1.1",
      prohibitions: [],
      allowedDeviations: [],
      fanficMode: "au",
      spoilerGuards: [{ term: "真相揭晓", unlockChapter: 15 }],
      forbidAsciiAndDigitsUntilChapter: 10,
    }

    // 第 5 章命中两项规则，第 20 章均已解锁放行
    const ch5 = validateFanficChapter(rules, "真相揭晓与代码99。", [], 5)
    expect(ch5.findings.filter((f) => f.code === "spoiler_guard_hit")).toHaveLength(1)
    expect(ch5.findings.filter((f) => f.code === "ascii_digits_forbidden_hit")).toHaveLength(1)

    const ch20 = validateFanficChapter(rules, "真相揭晓与代码99。", [], 20)
    expect(ch20.findings).toEqual([])
    expect(ch20.verdict).toBe("comply")

    // runBookRulesMechanicalPreflight 透传 chapterNumber
    mem.files.set("proj-ch/.novel/book-rules.json", JSON.stringify(rules))
    const preflightHit = await runBookRulesMechanicalPreflight("proj-ch", {
      chapterText: "真相揭晓与代码99。",
      chapterNumber: 5,
      characterNames: [],
    })
    expect(preflightHit.validation.findings.filter((f) => f.code === "spoiler_guard_hit")).toHaveLength(1)
    expect(preflightHit.validation.findings.filter((f) => f.code === "ascii_digits_forbidden_hit")).toHaveLength(1)

    const preflightPass = await runBookRulesMechanicalPreflight("proj-ch", {
      chapterText: "真相揭晓与代码99。",
      chapterNumber: 20,
      characterNames: [],
    })
    expect(preflightPass.validation.findings).toEqual([])
    expect(preflightPass.validation.verdict).toBe("comply")
  })
})

describe("#194.3 回归：allowedDeviations 精确位置覆盖与 canon 本地句窗校验", () => {
  it("allowedDeviations 按命中位置区间豁免：操作系统不得全局放行裸「系统」", () => {
    const rules: BookRules = {
      version: "1.0",
      prohibitions: ["系统"],
      allowedDeviations: ["操作系统"],
    }

    expect(validateAgainstBookRules(rules, "他重启了服务器操作系统，又检查了备用操作系统。").verdict).toBe("comply")

    const mixed = validateAgainstBookRules(rules, "他重启了操作系统，随即脑中响起神秘系统的提示音。")
    expect(mixed.verdict).toBe("violate")
    expect(mixed.findings.some((f) => f.code === "prohibition_hit" && f.term === "系统")).toBe(true)

    expect(validateAgainstBookRules(rules, "他觉醒了签到系统。").verdict).toBe("violate")
  })

  it("canon 模式：仅在同句/±40 字局部窗口内判定人设否定，远距离无关否定词不误报", () => {
    const rules: BookRules = {
      version: "1.0",
      protagonist: {
        name: "林澈",
        personalityLock: ["外冷内热"],
        behavioralConstraints: [],
      },
      prohibitions: [],
      allowedDeviations: [],
      fanficMode: "canon",
    }
    const filler = "集市上人声鼎沸，商贩沿街叫卖着各地特产与古玩字画。".repeat(12)
    const distantNegation = `林澈外冷内热，独自站在檐下避雨。${filler}面对对方的无理要求，他果断拒绝，不再退让。`
    const ok = validateFanficChapter(rules, distantNegation, ["林澈"])
    expect(ok.verdict).toBe("comply")
    expect(ok.findings).toEqual([])

    const localContradiction = "林澈向来谨慎，今天却不再外冷内热，当众失态咆哮。"
    const bad = validateFanficChapter(rules, localContradiction, ["林澈"])
    expect(bad.verdict).toBe("violate")
    expect(bad.findings.some((f) => f.code === "fanfic_canon_lock")).toBe(true)
  })
})
