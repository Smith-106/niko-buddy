/** 提示词注册表：只读枚举（键/场景/参数/占位符预览），失败不造空串。 */
import { describe, expect, it } from "vitest"
import { PROMPT_OVERRIDE_DESCRIPTORS, renderPromptWithVariables } from "./prompt-overrides-store"
import { PROMPTS } from "./prompt-templates"
import { groupPromptRegistry, listPromptRegistry, probeSlotCount, promptSceneOf } from "./prompt-registry"

describe("listPromptRegistry", () => {
  it("覆盖 PROMPTS 的全部函数键（不遗漏、不多造）", () => {
    const entries = listPromptRegistry()
    const sourceKeys = Object.keys(PROMPTS).sort()
    expect(entries.map((entry) => entry.id)).toEqual(sourceKeys)
  })

  it("预览是占位符骨架：含 «argN» 而不是真实上下文", () => {
    const entries = listPromptRegistry()
    const withArgs = entries.filter((entry) => entry.slotCount > 0 && entry.preview !== null)
    expect(withArgs.length).toBeGreaterThan(0)
    for (const entry of withArgs.slice(0, 5)) {
      expect(entry.preview).toContain("«arg1»")
      expect(entry.preview).not.toContain("undefined")
    }
  })

  it("组内按 id 码点排序（逆序输入也被排正）", () => {
    const mk = (id: string, scene: string) => ({
      id,
      scene,
      declaredParams: 0,
      slotCount: 0,
      slotCountExceedsDeclared: false,
      slotProbeCapped: false,
      preview: "x",
      truncated: false,
      missingSlots: [],
      error: null,
    })
    const groups = groupPromptRegistry([mk("zz", "chapter"), mk("aa", "chapter"), mk("mm", "chapter")])
    expect(groups[0]?.entries.map((entry) => entry.id)).toEqual(["aa", "mm", "zz"])
    const twoScenes = groupPromptRegistry([mk("b", "zeta"), mk("a", "alpha")])
    expect(twoScenes.map((group) => group.scene)).toEqual(["alpha", "zeta"])
  })

  it("场景分组稳定且全覆盖（组间码点序）", () => {
    const groups = groupPromptRegistry(listPromptRegistry())
    const scenes = groups.map((group) => group.scene)
    expect(scenes).toEqual([...scenes].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)))
    const total = groups.reduce((sum, group) => sum + group.entries.length, 0)
    expect(total).toBe(listPromptRegistry().length)
    expect(scenes).toContain("chapter")
  })

  it("promptSceneOf：驼峰首段；无前缀 → misc", () => {
    expect(promptSceneOf("chapterGeneration")).toBe("chapter")
    expect(promptSceneOf("deepChapterOutline")).toBe("deep")
    expect(promptSceneOf("standalone")).toBe("misc")
  })

  it("注入源：默认参数槽位被探测到（Function.length 低估时也不撒谎）", () => {
    const source = {
      sampleWithDefault: (a: unknown, b: unknown, c: unknown, d = "") => [a, b, c, d].join("|"),
    } as unknown as Record<string, (...args: unknown[]) => unknown>
    const [entry] = listPromptRegistry(source)
    expect(entry?.declaredParams).toBe(3)
    expect(entry?.slotCount).toBe(4)
    expect(entry?.slotCountExceedsDeclared).toBe(true)
    expect(entry?.preview).toContain("«arg4»")
  })

  it("注入源：抛错 → preview null + error；空输出 → error（都不静默给空串）", () => {
    const source = {
      throwsHard: () => {
        throw new Error("needs real context pack")
      },
      returnsEmpty: () => "",
    } as unknown as Record<string, (...args: unknown[]) => unknown>
    const entries = listPromptRegistry(source)
    const throwing = entries.find((entry) => entry.id === "throwsHard")
    expect(throwing?.preview).toBeNull()
    expect(throwing?.error).toContain("needs real context pack")
    const empty = entries.find((entry) => entry.id === "returnsEmpty")
    expect(empty?.preview).toBeNull()
    expect(empty?.error).toBeTruthy()
  })

  it("注入源：键按码点排序，非函数值被跳过", () => {
    const source = {
      bKey: () => "b",
      aKey: () => "a",
      notAFunction: 42,
    } as unknown as Record<string, (...args: unknown[]) => unknown>
    expect(listPromptRegistry(source).map((entry) => entry.id)).toEqual(["aKey", "bKey"])
  })
})

describe("probeSlotCount 边界", () => {
  it("prompt 返回非字符串 → 走 String() 兜底且槽位不增", () => {
    expect(probeSlotCount(() => 42)).toEqual({ slotCount: 0, capped: false })
  })

  it("多传参数即抛错 → 在越界处停止探测", () => {
    function prompt(a?: unknown): string {
      // 用 arguments.length 感知调用方传了几个哨兵
      if (arguments.length > 1) throw new Error("too many args")
      return String(a)
    }
    expect(probeSlotCount(prompt)).toEqual({ slotCount: 1, capped: false })
  })
})

describe("PROMPT_OVERRIDE_DESCRIPTORS 与注册表对齐", () => {
  it("完整覆盖 PROMPTS 的全部模板键，并补齐深章与审稿覆写描述符", () => {
    const descriptorIds = PROMPT_OVERRIDE_DESCRIPTORS.map((d) => d.id)
    expect(new Set(descriptorIds).size).toBe(descriptorIds.length)
    for (const key of Object.keys(PROMPTS)) {
      expect(descriptorIds).toContain(key)
    }
    expect(descriptorIds).toEqual([
      "outlineGeneration",
      "outlineRefinementGeneration",
      "chapterGeneration",
      "chapterContinuation",
      "chapterRevision",
      "consistencyCheck",
      "deepChapterBrief",
      "deepChapterDraft",
      "deepChapterRevision",
      "deepChapterExpansion",
      "deepChapterFinalPolish",
      "reviewChapterSystem",
    ])
  })

  it("每个描述符声明的占位变量与 defaultSampleVariables / defaultTemplate 双向一致且标注 runtimeStatus", () => {
    const activeIds = PROMPT_OVERRIDE_DESCRIPTORS.filter((d) => d.runtimeStatus === "active").map((d) => d.id)
    const legacyIds = PROMPT_OVERRIDE_DESCRIPTORS.filter((d) => d.runtimeStatus === "legacy").map((d) => d.id)
    expect(activeIds).toHaveLength(8)
    expect(legacyIds).toEqual([
      "chapterGeneration",
      "chapterContinuation",
      "chapterRevision",
      "consistencyCheck",
    ])

    for (const descriptor of PROMPT_OVERRIDE_DESCRIPTORS) {
      expect(descriptor.defaultTemplate.trim().length).toBeGreaterThan(0)
      if (descriptor.runtimeStatus === "legacy") {
        expect(descriptor.legacyNote).toBeTruthy()
      }
      for (const variable of descriptor.variables) {
        expect(descriptor.defaultSampleVariables[variable.name]).toBe(variable.sampleValue)
        expect(descriptor.defaultTemplate).toMatch(new RegExp(`\\{\\{\\s*${variable.name}\\s*\\}\\}`))
      }
      const renderedDefault = renderPromptWithVariables(
        descriptor.defaultTemplate,
        descriptor.defaultSampleVariables,
      )
      expect(renderedDefault).not.toMatch(/\{\{[^}]+\}\}/)
      if (descriptor.id.startsWith("deepChapter")) {
        expect(descriptor.preservesStablePrefix).toBe(true)
      }
    }

    const outlineDescriptor = PROMPT_OVERRIDE_DESCRIPTORS.find((d) => d.id === "outlineGeneration")!
    expect(outlineDescriptor.defaultTemplate).toContain("| ID | 内容 | 优先级 | 预计回收时机 |")
    expect(outlineDescriptor.defaultTemplate).toContain("| 章 | 定位 | 压力级 | 情绪强度 | 说明 |")
  })
})
