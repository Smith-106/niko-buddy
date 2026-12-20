import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ContextPack } from "../context/context-engine-types"
import type { StyleExemplar } from "../de-ai/style-exemplars-loader"
import { resolveVoiceprintBaseline } from "./voiceprint-baseline-resolver"

const mockExemplarLoader = vi.hoisted(() => ({
  loadStyleExemplars: vi.fn<() => Promise<StyleExemplar[]>>(async () => []),
}))

vi.mock("../de-ai/style-exemplars-loader", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../de-ai/style-exemplars-loader")>()
  return {
    ...actual,
    loadStyleExemplars: mockExemplarLoader.loadStyleExemplars,
  }
})

const COLLOQUIAL_EX: StyleExemplar = {
  exemplarId: "ex-col-1",
  chapterId: "1",
  markType: "voice",
  beatMode: "colloquialShortBeat",
  createdAt: "2026-12-01T00:00:00Z",
  text: "「啥？这就撤了？」他瞪大眼，啐了一口，「行了行了，咱走！」",
}

const NARRATIVE_EX_1: StyleExemplar = {
  exemplarId: "ex-nar-1",
  chapterId: "1",
  markType: "style",
  beatMode: "narrativeLongSentence",
  createdAt: "2026-12-01T00:00:00Z",
  text: "暮色沿着青砖墙根缓缓爬上飞檐，冷风穿过老槐树干枯的枝杈，在空旷的庭院里拖出低沉而绵长的回响。",
}

const NARRATIVE_EX_2: StyleExemplar = {
  exemplarId: "ex-nar-2",
  chapterId: "2",
  markType: "pacing",
  beatMode: "narrativeLongSentence",
  createdAt: "2026-12-02T00:00:00Z",
  text: "雨水顺着油纸伞骨滑落石阶，在昏黄的灯影下碎成无数细小的光斑，映照着长街尽头逐渐逼近的马车轮廓。",
}

function makeChapterDoc(chapterNumber: number, status: string, body: string, type = "chapter"): string {
  return `---\ntype: ${type}\nchapter_number: ${chapterNumber}\nchapter_status: ${status}\n---\n\n${body}`
}

beforeEach(() => {
  mockExemplarLoader.loadStyleExemplars.mockReset()
  mockExemplarLoader.loadStyleExemplars.mockResolvedValue([])
})

describe("resolveVoiceprintBaseline (P0-2a & Draft-first)", () => {
  it("优先级 1：contextPack.styleExemplars 已含 1 口语 + 2 叙述时直接组装且不扫盘", async () => {
    const listDirectory = vi.fn(async () => [])
    const readFile = vi.fn(async () => "")
    const pack = {
      task: "写第4章",
      styleExemplars: [COLLOQUIAL_EX, NARRATIVE_EX_1, NARRATIVE_EX_2],
    } as unknown as ContextPack

    const result = await resolveVoiceprintBaseline({
      projectPath: "/proj",
      currentChapterNumber: 4,
      contextPack: pack,
      listDirectory,
      readFile,
    })

    expect(result.source).toBe("style_exemplars")
    expect(result.coldStart).toBe(false)
    expect(result.coldStartGap).toBeUndefined()
    expect(result.colloquialAnchorText).toBe(COLLOQUIAL_EX.text)
    expect(result.narrativeAnchorTexts).toHaveLength(2)
    expect(result.narrativeAnchorTexts).toContain(NARRATIVE_EX_1.text)
    expect(result.narrativeAnchorTexts).toContain(NARRATIVE_EX_2.text)
    expect(result.baselineFingerprint).not.toBeNull()
    expect(result.baselineFingerprint!.sampleSize).toBeGreaterThan(0)
    expect(result.chapterCount).toBe(0)
    expect(listDirectory).not.toHaveBeenCalled()
    expect(readFile).not.toHaveBeenCalled()
  })

  it("优先级 1 不足 2 叙述时从 wiki/chapters 已定稿历史章补齐第 2 条叙述锚点", async () => {
    mockExemplarLoader.loadStyleExemplars.mockResolvedValue([COLLOQUIAL_EX, NARRATIVE_EX_1])

    const chapter2Narrative =
      "黎明前的薄雾笼罩着河面与石桥，岸边芦苇在寒潮中反复俯仰，远处渡口缓缓亮起一盏摇曳的青铜风灯。"
    const files = new Map<string, string>([
      ["/proj/wiki/chapters/chapter-002.md", makeChapterDoc(2, "final", chapter2Narrative)],
    ])

    const result = await resolveVoiceprintBaseline({
      projectPath: "/proj",
      currentChapterNumber: 3,
      listDirectory: async () => [
        { name: "chapter-002.md", path: "/proj/wiki/chapters/chapter-002.md", is_dir: false },
      ],
      readFile: async (p) => files.get(p) ?? "",
    })

    expect(result.source).toBe("style_exemplars")
    expect(result.coldStart).toBe(false)
    expect(result.colloquialAnchorText).toBe(COLLOQUIAL_EX.text)
    expect(result.narrativeAnchorTexts).toHaveLength(2)
    expect(result.narrativeAnchorTexts).toContain(NARRATIVE_EX_1.text)
    expect(result.narrativeAnchorTexts).toContain(chapter2Narrative)
    expect(result.chapterCount).toBe(1)
  })

  it("优先级 2（Draft-first 硬守卫）：只读 wiki/chapters 已定稿且 chapterNumber < currentChapterNumber 的最近 maxAcceptedChapters 章", async () => {
    const ch1Body = "「咋还不走呢？」\n\n第一夜的山风呼啸着穿过松林，将火堆旁的枯枝吹得噼啪作响，火星四下飞溅。"
    const ch2Body = "「行了，别瞎琢磨了，先喝口水吧。」\n\n石廊深处的铜钟在子时敲响第三声，回音顺着潮湿的墙砖一路传到山门之外。"
    const ch3Body = "「喂，你听见没？东边有动静！」\n\n晨光破开云层照进铁匠铺，炉火余烬泛着暗红的光泽，锤痕在铁砧上清晰可见。"
    const ch4Body = "「别动！」\n\n第四章已定稿的正文叙述长句描写了长街骤雨与青瓦屋檐交错的景象。"

    const files = new Map<string, string>([
      ["/proj/wiki/chapters/chapter-001.md", makeChapterDoc(1, "final", ch1Body)],
      ["/proj/wiki/chapters/chapter-002.md", makeChapterDoc(2, "accepted", ch2Body)],
      ["/proj/wiki/chapters/chapter-003.md", makeChapterDoc(3, "final", ch3Body)],
      ["/proj/wiki/chapters/chapter-004.md", makeChapterDoc(4, "final", ch4Body)],
      ["/proj/wiki/chapters/chapter-003.draft.md", makeChapterDoc(3, "final", "草稿文件名必须忽略！")],
      ["/proj/wiki/chapters/draft.md", makeChapterDoc(2, "final", "根目录draft文件名必须忽略！")],
      ["/proj/wiki/chapters/chapter-002-draft.md", makeChapterDoc(2, "final", "连字符draft文件名必须忽略！")],
      ["/proj/wiki/chapters/drafts/chapter-002.md", makeChapterDoc(2, "final", "drafts子目录文件必须忽略！")],
      ["/proj/wiki/chapters/chapter-002-draft-status.md", makeChapterDoc(2, "draft", "草稿状态必须忽略！")],
      ["/proj/wiki/chapters/outline-001.md", makeChapterDoc(1, "final", "大纲类型必须忽略！", "outline")],
    ])

    const readCalls: string[] = []
    const listCalls: string[] = []

    const result = await resolveVoiceprintBaseline({
      projectPath: "/proj",
      currentChapterNumber: 4,
      maxAcceptedChapters: 2,
      listDirectory: async (dir) => {
        listCalls.push(dir)
        return [
          { name: "chapter-001.md", path: "/proj/wiki/chapters/chapter-001.md", is_dir: false },
          { name: "chapter-002.md", path: "/proj/wiki/chapters/chapter-002.md", is_dir: false },
          { name: "chapter-003.md", path: "/proj/wiki/chapters/chapter-003.md", is_dir: false },
          { name: "chapter-004.md", path: "/proj/wiki/chapters/chapter-004.md", is_dir: false },
          { name: "chapter-003.draft.md", path: "/proj/wiki/chapters/chapter-003.draft.md", is_dir: false },
          { name: "draft.md", path: "/proj/wiki/chapters/draft.md", is_dir: false },
          { name: "chapter-002-draft.md", path: "/proj/wiki/chapters/chapter-002-draft.md", is_dir: false },
          {
            name: "drafts",
            path: "/proj/wiki/chapters/drafts",
            is_dir: true,
            children: [{ name: "chapter-002.md", path: "/proj/wiki/chapters/drafts/chapter-002.md", is_dir: false }],
          },
          { name: "chapter-002-draft-status.md", path: "/proj/wiki/chapters/chapter-002-draft-status.md", is_dir: false },
          { name: "outline-001.md", path: "/proj/wiki/chapters/outline-001.md", is_dir: false },
        ]
      },
      readFile: async (p) => {
        readCalls.push(p)
        return files.get(p) ?? ""
      },
    })

    // 仅扫描 wiki/chapters，绝不探测或读取其他草稿目录
    expect(listCalls).toEqual(["/proj/wiki/chapters"])
    expect(readCalls).not.toContain("/proj/wiki/chapters/chapter-003.draft.md")
    expect(readCalls).not.toContain("/proj/wiki/chapters/draft.md")
    expect(readCalls).not.toContain("/proj/wiki/chapters/chapter-002-draft.md")
    expect(readCalls).not.toContain("/proj/wiki/chapters/drafts/chapter-002.md")
    expect(result.source).toBe("accepted_chapters")
    expect(result.coldStart).toBe(false)
    expect(result.chapterCount).toBe(2) // maxAcceptedChapters=2 -> 仅取第 2、3 章（排除第 1 章与 >=4 未来章）
    expect(result.baselineText).not.toContain("草稿文件名必须忽略")
    expect(result.baselineText).not.toContain("草稿状态必须忽略")
    expect(result.baselineText).not.toContain("大纲类型必须忽略")
    expect(result.baselineText).not.toContain("第四章已定稿")
    expect(result.baselineText).not.toContain("第一夜的山风")
    expect(result.colloquialAnchorText).not.toBeNull()
    expect(result.narrativeAnchorTexts.length).toBeGreaterThanOrEqual(1)
    expect(result.baselineFingerprint).not.toBeNull()
  })

  it("优先级 3（第 1 章冷启动）：无 exemplars 且无已定稿前序章时非阻断返回 coldStartGap", async () => {
    const result = await resolveVoiceprintBaseline({
      projectPath: "/proj",
      currentChapterNumber: 1,
      listDirectory: async () => [
        // 即使存在第 1 章自身或草稿，严格 chapterNumber < 1 与 Draft-first 仍将其排除
        { name: "chapter-001.md", path: "/proj/wiki/chapters/chapter-001.md", is_dir: false },
      ],
      readFile: async () => makeChapterDoc(1, "final", "第一章自身不应作第1章基线。"),
    })

    expect(result.source).toBe("cold_start")
    expect(result.coldStart).toBe(true)
    expect(result.baselineText).toBe("")
    expect(result.baselineFingerprint).toBeNull()
    expect(result.colloquialAnchorText).toBeNull()
    expect(result.narrativeAnchorTexts).toEqual([])
    expect(result.chapterCount).toBe(0)
    expect(result.coldStartGap).toEqual({
      type: "unavailable",
      ref: "voiceprint_baseline",
      reason: "cold_start_no_accepted_chapters",
    })
  })
})
