// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ContextPack } from "../context/context-engine-types"
import type { StyleExemplar } from "../de-ai/style-exemplars-loader"
import type { DualModeExemplarPair } from "../de-ai/style-dual-mode"

const fsMocks = vi.hoisted(() => ({
  listDirectory: vi.fn<
    (path: string) => Promise<Array<{ name: string; path: string; is_dir: boolean }>>
  >(async () => []),
  readFile: vi.fn<(path: string) => Promise<string>>(async () => ""),
}))

const exemplarMocks = vi.hoisted(() => ({
  loadStyleExemplars: vi.fn<() => Promise<StyleExemplar[]>>(async () => []),
}))

const dualModeMocks = vi.hoisted(() => ({
  selectDualModeExemplars: vi.fn<
    (exemplars: readonly StyleExemplar[], opts?: { pairCount?: number }) => DualModeExemplarPair
  >(),
  extractDualModeSamples: vi.fn<
    (text: string, opts?: { perModeCount?: number }) => DualModeExemplarPair
  >(),
}))

const driftMocks = vi.hoisted(() => ({
  selectDualModeExemplarAnchors: vi.fn<
    (exemplars: readonly StyleExemplar[]) => {
      colloquialAnchor: StyleExemplar | null
      narrativeAnchor: StyleExemplar | null
    }
  >(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    listDirectory: fsMocks.listDirectory,
    readFile: fsMocks.readFile,
  }
})

vi.mock("../de-ai/style-exemplars-loader", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../de-ai/style-exemplars-loader")>()
  return {
    ...actual,
    loadStyleExemplars: exemplarMocks.loadStyleExemplars,
  }
})

vi.mock("../de-ai/style-dual-mode", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../de-ai/style-dual-mode")>()
  return {
    ...actual,
    selectDualModeExemplars: (
      exemplars: readonly StyleExemplar[],
      opts?: { pairCount?: number },
    ) =>
      dualModeMocks.selectDualModeExemplars.getMockImplementation()
        ? dualModeMocks.selectDualModeExemplars(exemplars, opts)
        : actual.selectDualModeExemplars(exemplars, opts),
    extractDualModeSamples: (text: string, opts?: { perModeCount?: number }) =>
      dualModeMocks.extractDualModeSamples.getMockImplementation()
        ? dualModeMocks.extractDualModeSamples(text, opts)
        : actual.extractDualModeSamples(text, opts),
  }
})

vi.mock("../de-ai/style-drift-guard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../de-ai/style-drift-guard")>()
  return {
    ...actual,
    selectDualModeExemplarAnchors: (exemplars: readonly StyleExemplar[]) =>
      driftMocks.selectDualModeExemplarAnchors.getMockImplementation()
        ? driftMocks.selectDualModeExemplarAnchors(exemplars)
        : actual.selectDualModeExemplarAnchors(exemplars),
  }
})

import { resolveVoiceprintBaseline } from "./voiceprint-baseline-resolver"

function makeExemplar(id: string, text: string): StyleExemplar {
  return {
    exemplarId: id,
    chapterId: "1",
    markType: "style",
    createdAt: "2026-12-01T00:00:00Z",
    text,
  }
}

beforeEach(() => {
  fsMocks.listDirectory.mockReset().mockResolvedValue([])
  fsMocks.readFile.mockReset().mockResolvedValue("")
  exemplarMocks.loadStyleExemplars.mockReset().mockResolvedValue([])
  dualModeMocks.selectDualModeExemplars.mockReset()
  dualModeMocks.extractDualModeSamples.mockReset()
  driftMocks.selectDualModeExemplarAnchors.mockReset()
})

describe("voiceprint-baseline-resolver (Wave 30 branch coverage)", () => {
  it("空 projectPath 与仅含斜杠路径直接返回 cold_start", async () => {
    const emptyRes = await resolveVoiceprintBaseline({ projectPath: "   " })
    expect(emptyRes.coldStart).toBe(true)
    expect(emptyRes.source).toBe("cold_start")
    expect(emptyRes.coldStartGap?.reason).toBe("cold_start_no_accepted_chapters")

    const slashRes = await resolveVoiceprintBaseline({ projectPath: "///" })
    expect(slashRes.coldStart).toBe(true)
  })

  it("缺省 readFile/listDirectory 回退到默认 fs 命令，且 loadStyleExemplars 抛错时非致命降级", async () => {
    exemplarMocks.loadStyleExemplars.mockRejectedValueOnce(new Error("corrupt json"))
    fsMocks.listDirectory.mockResolvedValueOnce([
      { name: "chapter-001-draft.md", path: "/proj/wiki/chapters/chapter-001-draft.md", is_dir: false },
    ])

    const res = await resolveVoiceprintBaseline({ projectPath: "/proj" })
    expect(res.coldStart).toBe(true)
    expect(fsMocks.listDirectory).toHaveBeenCalledWith("/proj/wiki/chapters")
    // #196.4 优先级 2.5：只读回退 .niko-buddy/writing-style.json，绝不读取草稿章节文件
    expect(fsMocks.readFile).toHaveBeenCalledTimes(1)
    expect(fsMocks.readFile).toHaveBeenCalledWith("/proj/.niko-buddy/writing-style.json")
    expect(fsMocks.readFile).not.toHaveBeenCalledWith(expect.stringContaining("draft"))
  })

  it("loadAcceptedWikiChapters 覆盖路径越界/..、读失败、空内容、无 frontmatter、draft/is_draft、非 chapter type、status 回退、文件名抽章号、非法章号、空正文与重复章号", async () => {
    const files: Record<string, string> = {
      "/proj/wiki/chapters/empty.md": "",
      "/proj/wiki/chapters/no-fm.md": "没有任何 frontmatter 的正文段落。",
      "/proj/wiki/chapters/draft-bool.md": "---\ndraft: true\nchapter_number: 1\nchapter_status: final\n---\n草稿",
      "/proj/wiki/chapters/draft-str.md": "---\ndraft: \"true\"\nchapter_number: 1\nchapter_status: final\n---\n草稿",
      "/proj/wiki/chapters/is-draft-bool.md": "---\nis_draft: true\nchapter_number: 1\nchapter_status: final\n---\n草稿",
      "/proj/wiki/chapters/is-draft-str.md": "---\nis_draft: \"true\"\nchapter_number: 1\nchapter_status: final\n---\n草稿",
      "/proj/wiki/chapters/non-chapter-type.md": "---\ntype: character\nchapter_number: 1\nchapter_status: final\n---\n角色卡",
      "/proj/wiki/chapters/status-draft-override.md": "---\nchapter_number: 1\nchapter_status: draft\nstatus: final\n---\n仍为草稿",
      "/proj/wiki/chapters/status-unknown.md": "---\nchapter_number: 1\nstatus: outline\n---\n未知状态",
      "/proj/wiki/chapters/no-number-note.md": "---\nstatus: final\n---\n无法解析章号",
      "/proj/wiki/chapters/zero-number.md": "---\nchapter_number: 0\nstatus: final\n---\n零章",
      "/proj/wiki/chapters/empty-body.md": "---\nchapter_number: 1\nstatus: final\n---\n   \n",
      "/proj/wiki/chapters/chapter-002.md":
        "\uFEFF---\ntype: chapter\nstatus: final\n---\n暮色压过青瓦屋檐，石阶在冷雨里泛着微光，远巷的铜铃在风声中缓缓晃动。",
      "/proj/wiki/chapters/chapter-002-dup.md":
        "---\nchapter_number: 2\nstatus: accepted\n---\n重复第二章应被忽略。",
      "/proj/wiki/chapters/chapter-003.md":
        "---\ntype: \"   \"\nstatus: accepted\n---\n「别愣着，快走！」他甩开披风，转身冲进夜雾。",
      "/proj/wiki/chapters/chapter-004.md":
        "---\nchapter_number: 4\nstatus: final\n---\n当前章不应被读取。",
    }

    const listDirectory = vi.fn(async () => [
      { name: "outside.md", path: "/other/outside.md", is_dir: false },
      { name: "traversal.md", path: "/proj/wiki/chapters/../secret.md", is_dir: false },
      { name: "read-error.md", path: "/proj/wiki/chapters/read-error.md", is_dir: false },
      ...Object.keys(files).map((p) => ({
        name: p.split("/").pop()!,
        path: p,
        is_dir: false,
      })),
    ])

    const readFile = vi.fn(async (p: string) => {
      if (p.endsWith("read-error.md")) throw new Error("io error")
      return files[p] ?? ""
    })

    const res = await resolveVoiceprintBaseline({
      projectPath: "/proj/",
      currentChapterNumber: 4,
      listDirectory,
      readFile,
    })

    expect(res.source).toBe("accepted_chapters")
    expect(res.coldStart).toBe(false)
    expect(res.chapterCount).toBe(2)
    expect(res.baselineText).not.toContain("重复第二章")
    expect(res.baselineText).not.toContain("当前章不应被读取")
    expect(readFile).not.toHaveBeenCalledWith("/other/outside.md")
    expect(readFile).not.toHaveBeenCalledWith("/proj/wiki/chapters/../secret.md")
  })

  it("覆盖 exemplar 双态锚点回退、空白锚点与 extractDualModeSamples 全空回退 combined", async () => {
    const ex = makeExemplar("e1", "示例正文")
    const pack = { task: "t", styleExemplars: [ex] } as unknown as ContextPack

    // 1) dualPair 全空 + anchors.colloquialAnchor 与 anchors.narrativeAnchor 均有效
    dualModeMocks.selectDualModeExemplars.mockReturnValue({
      colloquialShortBeat: [],
      narrativeLongSentence: [],
      unclassifiedCount: 0,
    } as unknown as DualModeExemplarPair)
    driftMocks.selectDualModeExemplarAnchors.mockReturnValue({
      colloquialAnchor: makeExemplar("ac", "「快跑！」"),
      narrativeAnchor: makeExemplar("an", "长街在寒雨里沉寂下来，石板映出微弱灯影。"),
    })
    dualModeMocks.extractDualModeSamples.mockReturnValue({
      colloquialShortBeat: [],
      narrativeLongSentence: [],
      unclassifiedCount: 0,
    } as unknown as DualModeExemplarPair)

    const r1 = await resolveVoiceprintBaseline({
      projectPath: "/proj",
      contextPack: pack,
      listDirectory: async () => [],
      readFile: async () => "",
    })
    expect(r1.source).toBe("style_exemplars")
    expect(r1.colloquialAnchorText).toBe("「快跑！」")
    expect(r1.narrativeAnchorTexts).toEqual(["长街在寒雨里沉寂下来，石板映出微弱灯影。"])

    // 2) dualPair 全空 + anchors.colloquialAnchor 仅空白（覆盖 if (col) false）
    driftMocks.selectDualModeExemplarAnchors.mockReturnValue({
      colloquialAnchor: makeExemplar("ac-blank", "   "),
      narrativeAnchor: null,
    })
    const r2 = await resolveVoiceprintBaseline({
      projectPath: "/proj",
      contextPack: pack,
      listDirectory: async () => [],
      readFile: async () => "",
    })
    expect(r2.coldStart).toBe(true)

    // 3) narrativeLongSentence 含一条 + anchors.colloquialAnchor 存在但 narrative 非空不回退
    dualModeMocks.selectDualModeExemplars.mockReturnValue({
      colloquialShortBeat: [],
      narrativeLongSentence: [
        makeExemplar("n-real", "冷风沿着瓦脊掠过，带起檐角铜铃清脆的余韵。"),
      ],
      unclassifiedCount: 0,
    } as unknown as DualModeExemplarPair)
    driftMocks.selectDualModeExemplarAnchors.mockReturnValue({
      colloquialAnchor: makeExemplar("ac-skip", "「不该命中」"),
      narrativeAnchor: makeExemplar("an-other", "未在 dualPair 中的叙述锚点"),
    })
    const r3 = await resolveVoiceprintBaseline({
      projectPath: "/proj",
      contextPack: pack,
      listDirectory: async () => [],
      readFile: async () => "",
    })
    expect(r3.colloquialAnchorText).toBeNull()
    expect(r3.narrativeAnchorTexts).toEqual(["冷风沿着瓦脊掠过，带起檐角铜铃清脆的余韵。"])

    // 3b) narrativeAnchor 为 null 且 narrativeLongSentence 含 undefined 文本（覆盖 pushNarrative raw?.trim() ?? ""）
    dualModeMocks.selectDualModeExemplars.mockReturnValue({
      colloquialShortBeat: [],
      narrativeLongSentence: [
        makeExemplar("n-undef", undefined as unknown as string),
        makeExemplar("n-real-2", "雨滴在青石板上溅出细碎水花，夜雾渐浓。"),
      ],
      unclassifiedCount: 0,
    } as unknown as DualModeExemplarPair)
    driftMocks.selectDualModeExemplarAnchors.mockReturnValue({
      colloquialAnchor: null,
      narrativeAnchor: null,
    })
    const r3b = await resolveVoiceprintBaseline({
      projectPath: "/proj",
      contextPack: pack,
      listDirectory: async () => [],
      readFile: async () => "",
    })
    expect(r3b.narrativeAnchorTexts).toEqual(["雨滴在青石板上溅出细碎水花，夜雾渐浓。"])

    // 4) dualPair.colloquialShortBeat 首项仅空白（if (col) false）
    dualModeMocks.selectDualModeExemplars.mockReturnValue({
      colloquialShortBeat: [makeExemplar("c-blank", "   ")],
      narrativeLongSentence: [],
      unclassifiedCount: 0,
    } as unknown as DualModeExemplarPair)
    driftMocks.selectDualModeExemplarAnchors.mockReturnValue({
      colloquialAnchor: null,
      narrativeAnchor: null,
    })
    // 正式章存在，但 extractDualModeSamples 返回全空 -> 触发 L271 pushNarrative(combined)
    const r4 = await resolveVoiceprintBaseline({
      projectPath: "/proj",
      contextPack: pack,
      listDirectory: async () => [
        { name: "ch1.md", path: "/proj/wiki/chapters/ch1.md", is_dir: false },
      ],
      readFile: async () => "---\nchapter_number: 1\nstatus: final\n---\n极短正式章正文",
    })
    expect(r4.source).toBe("accepted_chapters")
    expect(r4.narrativeAnchorTexts).toEqual(["极短正式章正文"])

    // 5) 正式章抽取的 colloquialShortBeat 全为空白/重复时不覆盖
    dualModeMocks.extractDualModeSamples.mockReturnValue({
      colloquialShortBeat: [makeExemplar("c-empty", "   ")],
      narrativeLongSentence: [],
      unclassifiedCount: 0,
    } as unknown as DualModeExemplarPair)
    const r5 = await resolveVoiceprintBaseline({
      projectPath: "/proj",
      contextPack: pack,
      listDirectory: async () => [
        { name: "ch1.md", path: "/proj/wiki/chapters/ch1.md", is_dir: false },
      ],
      readFile: async () => "---\nchapter_number: 1\nstatus: final\n---\n兜底合并正文",
    })
    expect(r5.colloquialAnchorText).toBeNull()
    expect(r5.narrativeAnchorTexts).toEqual(["兜底合并正文"])
  })
})
