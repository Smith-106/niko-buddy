import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ContextPack } from "../context/context-engine-types"
import type { UserSkill } from "./skill-library"
import type { UserSkillConfig } from "./user-skill-store"

const skillStoreMocks = vi.hoisted(() => ({
  loadUserSkillConfig: vi.fn<(projectPath?: string | null) => Promise<UserSkillConfig>>(),
  loadLinkedSkillContent: vi.fn<
    (skill: UserSkill, opts?: { projectPath?: string }) => Promise<string>
  >(),
}))

vi.mock("./user-skill-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./user-skill-store")>()
  return {
    ...actual,
    loadUserSkillConfig: skillStoreMocks.loadUserSkillConfig,
    loadLinkedSkillContent: skillStoreMocks.loadLinkedSkillContent,
  }
})

import {
  computeEffectiveContextTokenBudget,
  computeRuntimeSkillBudgetTokens,
  resolveRuntimeSkillsForStage,
} from "./runtime-skill-resolver"

function makeSkill(overrides: Partial<UserSkill> & { id: string; name: string }): UserSkill {
  return {
    description: "",
    kind: ["structure"],
    stages: ["drafting"],
    modes: ["standard"],
    content: "",
    source: "uploaded",
    priority: 50,
    tags: [],
    categoryId: "",
    ...overrides,
  }
}

function makeConfig(skills: UserSkill[], disabledSkillIds: string[] = []): UserSkillConfig {
  return {
    version: 1,
    selectedSkillId: skills[0]?.id ?? null,
    disabledSkillIds,
    skills,
    categories: [],
  }
}

describe("runtime-skill-resolver coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    skillStoreMocks.loadUserSkillConfig.mockResolvedValue(makeConfig([]))
    skillStoreMocks.loadLinkedSkillContent.mockResolvedValue("")
  })

  it("resolveRuntimeSkillsForStage stage→taskKey routing, computeRuntimeSkillBudgetTokens & computeEffectiveContextTokenBudget cover all branches", async () => {
    const pool = makeConfig([
      makeSkill({ id: "sk-outline", name: "OutlineSkill", content: "outline body" }),
      makeSkill({ id: "sk-writing", name: "WritingSkill", content: "writing body" }),
      makeSkill({ id: "sk-review", name: "ReviewSkill", content: "review body" }),
      makeSkill({ id: "sk-summary", name: "SummarySkill", content: "summary body" }),
      makeSkill({ id: "sk-extract", name: "ExtractSkill", content: "extract body" }),
    ])
    const novelConfig = {
      taskSkillNames: {
        outline: ["OutlineSkill"],
        writing: ["WritingSkill"],
        review: ["ReviewSkill"],
        summary: ["SummarySkill"],
        extract: ["ExtractSkill"],
      },
      contextTokenBudget: 32000,
    }
    const checkRoute = async (
      stage: "outline" | "chat",
      taskIntent: string | undefined,
      expectedSkill: string,
    ) => {
      const res = await resolveRuntimeSkillsForStage({
        projectPath: "/proj",
        stage,
        ...(taskIntent ? { taskIntent: taskIntent as never } : {}),
        novelConfig,
        skillConfigOverride: pool,
      })
      expect(res.skills.map((s) => s.name)).toContain(expectedSkill)
    }
    await checkRoute("outline", undefined, "OutlineSkill")
    await checkRoute("chat", undefined, "WritingSkill")
    await checkRoute("chat", "deep_outline", "OutlineSkill")
    await checkRoute("chat", "six_dim_review", "ReviewSkill")
    await checkRoute("chat", "chapter_summary", "SummarySkill")
    await checkRoute("chat", "character_extract", "ExtractSkill")
    await checkRoute("chat", "casual_chat", "WritingSkill")

    expect(computeRuntimeSkillBudgetTokens("writing", 1000, 900)).toBe(900)
    expect(computeRuntimeSkillBudgetTokens("summary", Number.NaN)).toBe(2500)
    expect(computeRuntimeSkillBudgetTokens("writing", 2000)).toBe(1200)

    expect(computeEffectiveContextTokenBudget(undefined, undefined, 0, 24000)).toBe(24000)
    expect(computeEffectiveContextTokenBudget({ contextTokenBudget: 16000 }, { maxContextSize: 2000 }, 100)).toBe(3900)
    expect(computeEffectiveContextTokenBudget({ contextTokenBudget: 10000 }, { maxContextSize: 64000 }, 9500)).toBe(2000)
  })

  it("handles skill pool load errors (with pack gaps), untrimmed/duplicate names, priority & updatedAt tiebreaks, and blank skills", async () => {
    const pack: Pick<ContextPack, "gaps"> = { gaps: [] }
    skillStoreMocks.loadUserSkillConfig.mockRejectedValueOnce(new Error("io down"))
    const errRes = await resolveRuntimeSkillsForStage({
      projectPath: "/proj",
      stage: "chat",
      novelConfig: { taskSkillNames: { writing: ["A"], outline: [], review: [], summary: [], extract: [] }, contextTokenBudget: 32000 },
      pack,
    })
    expect(errRes.gaps).toHaveLength(1)
    expect(pack.gaps).toHaveLength(1)

    const pool = makeConfig([
      makeSkill({ id: "blank", name: "   ", content: "ignored" }),
      makeSkill({ id: "fm-only", name: "FrontOnly", content: "---\ntitle: X\n---\n" }),
      makeSkill({ id: "p-low", name: "Tie", source: "project", priority: 10, content: "low-p" }),
      makeSkill({ id: "p-high", name: "Tie", source: "project", priority: 90, content: "high-p" }),
      makeSkill({ id: "t-old", name: "Time", source: "project", priority: undefined, updatedAt: 100, content: "older" }),
      makeSkill({ id: "t-new", name: "Time", source: "project", priority: undefined, updatedAt: 200, content: "newer" }),
      makeSkill({ id: "t-undef", name: "TimeNoTs", source: "project", updatedAt: undefined, content: "first" }),
      makeSkill({ id: "t-undef2", name: "TimeNoTs", source: "project", updatedAt: undefined, content: "second" }),
      makeSkill({ id: "untrim", name: "Untrimmed ", source: "uploaded", content: "exact-body" }),
    ])
    skillStoreMocks.loadUserSkillConfig.mockResolvedValueOnce(pool)

    const res = await resolveRuntimeSkillsForStage({
      projectPath: "/proj",
      stage: "writing",
      novelConfig: {
        taskSkillNames: { writing: ["Untrimmed", "Tie", "Tie", "Time", "TimeNoTs", "FrontOnly"], outline: [], review: [], summary: [], extract: [] },
        contextTokenBudget: 32000,
      },
      explicitReferences: [
        {},
        { skillId: "   ", title: " " },
        { skillId: "untrim" },
        { skillId: "untrim" },
        { skillId: "missing-id", title: "Tie" },
        { title: "Tie" },
      ],
    })
    expect(res.skills.map((s) => s.id)).toEqual(["untrim", "p-high", "t-new", "t-undef", "fm-only"])
    expect(res.skills.find((s) => s.id === "fm-only")?.content).toContain("title: X")
  })

  it("handles linked failures with fallback vs without fallback, truncation & full drop budget branches", async () => {
    const linkedPool = makeConfig([
      makeSkill({ id: "lnk-fail-fb", name: "FallbackSkill", source: "linked", linkedPath: "a.md", content: "" }),
      makeSkill({ id: "bi-fb", name: "FallbackSkill", source: "built-in", content: "内置回退内容" }),
      makeSkill({ id: "lnk-fail-only", name: "OrphanLinked", source: "linked", linkedPath: "b.md", content: "" }),
      makeSkill({ id: "lnk-empty", name: "EmptyNoLink", source: "uploaded", content: "   " }),
    ])
    skillStoreMocks.loadLinkedSkillContent.mockRejectedValue(new Error("missing link"))

    const linkRes = await resolveRuntimeSkillsForStage({
      projectPath: null,
      stage: "writing",
      skillConfigOverride: linkedPool,
      novelConfig: {
        taskSkillNames: { writing: ["FallbackSkill", "OrphanLinked", "EmptyNoLink"], outline: [], review: [], summary: [], extract: [] },
        contextTokenBudget: 32000,
      },
    })
    expect(linkRes.missingNames).toEqual(["OrphanLinked", "EmptyNoLink"])
    expect(linkRes.skills.map((s) => s.id)).toEqual(["bi-fb"])
    expect(linkRes.gaps.some((g) => g.ref === "runtime_skill_linked_fallback:FallbackSkill")).toBe(true)

    // Budget edge cases: truncated + dropped + all dropped -> empty renderedText
    const hugeBody = "玄幻战斗描写细节非常丰富。".repeat(300)
    const budgetPool = makeConfig([
      makeSkill({ id: "big1", name: "BigSkill1", content: hugeBody }),
      makeSkill({ id: "big2", name: "BigSkill2", content: hugeBody }),
    ])

    const allDropped = await resolveRuntimeSkillsForStage({
      stage: "writing",
      skillConfigOverride: budgetPool,
      maxSkillBudgetTokens: 20,
      novelConfig: { taskSkillNames: { writing: ["BigSkill1"], outline: [], review: [], summary: [], extract: [] }, contextTokenBudget: 32000 },
    })
    expect(allDropped.renderedText).toBe("")
    expect(allDropped.droppedNames).toEqual(["BigSkill1"])

    const truncAndDrop = await resolveRuntimeSkillsForStage({
      stage: "writing",
      skillConfigOverride: budgetPool,
      maxSkillBudgetTokens: 320,
      novelConfig: { taskSkillNames: { writing: ["BigSkill1", "BigSkill2"], outline: [], review: [], summary: [], extract: [] }, contextTokenBudget: 32000 },
    })
    expect(truncAndDrop.truncatedNames).toEqual(["BigSkill1"])
    expect(truncAndDrop.droppedNames).toEqual(["BigSkill2"])
    expect(truncAndDrop.renderedText).toContain("已按运行时技能预算截断")
  })
})
