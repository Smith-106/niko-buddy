import { describe, expect, it, vi } from "vitest"
import { logger } from "@/lib/utils"
import {
  buildStyleExtractionPrompt,
  parseStyleProfileResult,
  FALLBACK_STYLE_CONSTITUTION,
} from "./style-prompts"

describe("parseStyleProfileResult", () => {
  it("parses a clean JSON object and keeps sampled chapter ids", () => {
    const raw = JSON.stringify({
      narrativeDensity: "密度高、推进快",
      descriptionWeight: "环境描写少且具体",
      constitution: "1. 朴素\n2. 克制",
      samples: ["原文片段一", "原文片段二"],
    })
    const profile = parseStyleProfileResult(raw, ["ch-0001", "ch-0050"])

    expect(profile.narrativeDensity).toBe("密度高、推进快")
    expect(profile.descriptionWeight).toBe("环境描写少且具体")
    expect(profile.constitution).toBe("1. 朴素\n2. 克制")
    expect(profile.samples).toEqual(["原文片段一", "原文片段二"])
    expect(profile.sampledChapterIds).toEqual(["ch-0001", "ch-0050"])
  })

  it("strips ```json fences and extracts the object", () => {
    const raw = "分析完成，结果如下：\n```json\n" + JSON.stringify({ constitution: "宪法X", samples: [] }) + "\n```"
    expect(parseStyleProfileResult(raw, []).constitution).toBe("宪法X")
  })

  it("extracts the trailing JSON even when prose with brackets precedes it", () => {
    const raw = "我读了样本[第1章]，下面是 JSON：" + JSON.stringify({ constitution: "宪法Y", samples: ["s"] })
    const profile = parseStyleProfileResult(raw, [])
    expect(profile.constitution).toBe("宪法Y")
    expect(profile.samples).toEqual(["s"])
  })

  it("falls back to the default constitution on non-JSON output", () => {
    expect(parseStyleProfileResult("这里没有 JSON", []).constitution).toBe(FALLBACK_STYLE_CONSTITUTION)
  })

  it("falls back to the default constitution when the field is missing", () => {
    const raw = JSON.stringify({ narrativeDensity: "高" })
    const profile = parseStyleProfileResult(raw, [])
    expect(profile.constitution).toBe(FALLBACK_STYLE_CONSTITUTION)
    expect(profile.narrativeDensity).toBe("高")
  })

  it("caps samples at 6", () => {
    const raw = JSON.stringify({ constitution: "x", samples: Array.from({ length: 10 }, (_, i) => `s${i}`) })
    expect(parseStyleProfileResult(raw, []).samples).toHaveLength(6)
  })

  it("falls back to the default constitution when the JSON body is invalid", () => {
    const profile = parseStyleProfileResult("```json\n{invalid}\n```", [])
    expect(profile.constitution).toBe(FALLBACK_STYLE_CONSTITUTION)
  })

  it("Issue #153: repairs trailing-comma JSON via parseLlmJsonObject and logs warning on unparseable output", () => {
    const repaired = parseStyleProfileResult('{"constitution": "1. 极简动作", "samples": ["片段A",],}', ["ch-1"])
    expect(repaired.constitution).toBe("1. 极简动作")
    expect(repaired.samples).toEqual(["片段A"])

    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    try {
      const failed = parseStyleProfileResult("纯文本无任何大括号", [])
      expect(failed.constitution).toBe(FALLBACK_STYLE_CONSTITUTION)
      expect(warnSpy).toHaveBeenCalledWith(
        "style-prompts",
        expect.stringContaining("解析失败"),
        expect.objectContaining({ rawLength: expect.any(Number) }),
      )
    } finally {
      warnSpy.mockRestore()
    }
  })
})

describe("buildStyleExtractionPrompt", () => {
  it("includes the book title, dimension keys and the samples field instruction", () => {
    const prompt = buildStyleExtractionPrompt("一段原文样本。", "凡人修仙传")
    expect(prompt).toContain("凡人修仙传")
    expect(prompt).toContain("narrativeDensity")
    expect(prompt).toContain("constitution")
    expect(prompt).toContain("samples")
    expect(prompt).toContain("一段原文样本。")
  })

  it("handles empty sample text, preserves 8x5000 full-book samples, and truncates above 48000", () => {
    const empty = buildStyleExtractionPrompt("", "书")
    expect(empty).toContain("书")
    expect(empty).toContain("voiceStyleGuide")
    // Issue #55: 8 章各 5,000 字（约 40,000 字）完整进入 Prompt，不再被 24,000 静默腰斩
    const eightChapters = Array.from({ length: 8 }, (_, i) => `【第${i + 1}章】\n${"文".repeat(5000)}`).join("\n\n———\n\n")
    const fullPrompt = buildStyleExtractionPrompt(eightChapters, "长篇书")
    expect(fullPrompt).toContain("【第1章】")
    expect(fullPrompt).toContain("【第8章】")
    expect(fullPrompt).not.toContain("样本过长已截断")
    const long = buildStyleExtractionPrompt("甲".repeat(50000), "书")
    expect(long).toContain("已截断")
    expect(long).not.toContain("甲".repeat(50000))
  })

  it("parses voiceStyleGuide when present in LLM JSON (#55)", () => {
    const raw = JSON.stringify({
      constitution: "1. 短句",
      samples: ["片段"],
      voiceStyleGuide: {
        punctuationStyle: "直角引号「」为主",
        paragraphStyle: "短段推进",
        dialogueTagStyle: "动作带出说话人",
      },
    })
    const parsed = parseStyleProfileResult(raw, ["ch-0001"])
    expect(parsed.voiceStyleGuide).toEqual({
      punctuationStyle: "直角引号「」为主",
      paragraphStyle: "短段推进",
      dialogueTagStyle: "动作带出说话人",
    })
  })
})
