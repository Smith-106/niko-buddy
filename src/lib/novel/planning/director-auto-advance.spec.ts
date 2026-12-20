import { beforeEach, describe, expect, it, vi } from "vitest"

// 内存 fs：writeFileAtomic / createDirectory / readFile 全部走内存，测试零磁盘。
const files = new Map<string, string>()
vi.mock("@/commands/fs", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/commands/fs")>(),
  fileExists: async (path: string) => files.has(path),
  readFile: async (path: string) => {
    const found = files.get(path)
    if (found === undefined) throw new Error(`ENOENT ${path}`)
    return found
  },
  writeFile: async (path: string, contents: string) => {
    files.set(path, contents)
  },
  writeFileAtomic: async (path: string, contents: string) => {
    files.set(path, contents)
  },
  createDirectory: async () => {},
  listDirectory: async (path: string) => {
    const prefix = path.endsWith("/") ? path : `${path}/`
    return [...files.keys()]
      .filter((key) => key.startsWith(prefix))
      .map((key) => ({ name: key.slice(prefix.length), path: key, is_dir: false }))
  },
}))

const invokeMock = vi.hoisted(() => vi.fn(async () => ({ upserted: 0, max_revision: 0 })))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}))

vi.mock("../telemetry/module-heat", () => ({ recordModuleHit: () => {} }))

// W-覆盖增补缝：默认正文链路（defaultProse）才调 streamChat；
// 既有用例恒注入 completeProse 从未走到这里，默认实现对既有行为无影响。
vi.mock("@/lib/llm-client", () => ({
  streamChat: vi.fn(
    async (
      _config: unknown,
      _messages: unknown,
      callbacks: { onToken: (token: string) => void; onDone: () => void; onError: (error: Error) => void },
    ) => {
      callbacks.onToken("正文".repeat(400))
      callbacks.onDone()
    },
  ),
}))

const {
  advanceDirectorAutomatically,
  advanceDirectorToStall,
  assertIrreversible,
  recoveryCursor,
  isPipelineCompleted,
} = await import("./director-auto-advance")
const { createDirectorPipeline, advanceDirectorPhase, DIRECTOR_PHASES } = await import("./director-pipeline")
const { memoryJournal } = await import("@/test-helpers/stage-output-journal-test-helpers")

import type { DirectorSnapshot } from "./director-orchestrator"
import type { LlmConfig } from "@/stores/wiki-store"
import { parseFrontmatter } from "@/lib/frontmatter"

const LLM = { provider: "custom", apiKey: "k", model: "m", customEndpoint: "https://x/v1" } as unknown as LlmConfig

const PROJECT = "/proj"

const IDEA_JSON = JSON.stringify({
  title: "身体都是租的",
  genre: "都市异能",
  coreConflict: "主角要赎身，房东要收回他的身体",
  logline: "l",
  hooks: ["h1", "h2"],
})
const CHARACTER_JSON = JSON.stringify({
  characters: [
    { name: "陈默", role: "protagonist", desire: "赎身", flaw: "撒谎" },
    { name: "房东", role: "antagonist", desire: "收租", flaw: "赌" },
  ],
})
const OUTLINE_JSON = JSON.stringify({
  framework: "三幕",
  volumes: [
    { title: "第一卷", arc: "起", chapterCount: 30 },
    { title: "第二卷", arc: "转", chapterCount: 30 },
  ],
})
const CHAPTERS_JSON = JSON.stringify({
  firstChapter: { title: "第一章 租约", beats: ["签合同", "让渡"], hook: "房东用了他的脸" },
})
const PROSE = "正文".repeat(400)

function stageCompleter(counter: { calls: number }) {
  return async (messages: Array<{ role: string; content: string }>) => {
    counter.calls += 1
    const prompt = messages[1]?.content ?? ""
    if (prompt.includes("character 阶段")) return CHARACTER_JSON
    if (prompt.includes("outline 阶段")) return OUTLINE_JSON
    if (prompt.includes("chapters 阶段")) return CHAPTERS_JSON
    return IDEA_JSON
  }
}

/** 门输入：产物落盘后（generatedStages 命中）对应门为真，模拟真实门读取。 */
function snapshotFactory(generated: Set<string>): (projectPath: string, idea: { title: string; genre: string; coreConflict: string }) => Promise<DirectorSnapshot> {
  return async (_projectPath, idea) => ({
    idea,
    worldComplete: generated.has("world"),
    protagonistNamed: generated.has("character"),
    antagonistNamed: generated.has("character"),
    frameworkChosen: generated.has("outline"),
    volumesPlanned: generated.has("outline"),
    firstChapterReady: generated.has("chapters"),
  })
}

function deps(
  generated: Set<string>,
  counter: { calls: number },
  journal?: ReturnType<typeof memoryJournal>["runtime"],
  overrides: Record<string, unknown> = {},
) {
  return {
    llmConfig: LLM,
    complete: stageCompleter(counter),
    completeProse: async () => PROSE,
    collectSnapshot: snapshotFactory(generated),
    persistArtifacts: async (_projectPath: string, stage: string) => {
      generated.add(stage)
    },
    deriveWorld: async () => {
      generated.add("world")
    },
    writeFirstChapterDraft: async (_p: string, _chapterName: string, content: string) => {
      generated.add("chapters")
      return { id: "draft_test_1", chars: content.length }
    },
    ...(journal ? { journal } : {}),
    ...overrides,
  }
}

beforeEach(() => {
  files.clear()
})

describe("开书导演自动推进 · 门未过 → 生成 → 门过 → 推进", () => {
  it("idea 阶段：生成立意卡后过门并推进到 world", async () => {
    const counter = { calls: 0 }
    const generated = new Set<string>()
    const state = createDirectorPipeline()
    const outcome = await advanceDirectorAutomatically(
      PROJECT,
      state,
      { title: "", genre: "", coreConflict: "" },
      deps(generated, counter),
    )

    expect(outcome.generated).toBe(true)
    expect(outcome.stage).toBe("idea")
    expect(outcome.advanced).toBe(true)
    expect(outcome.state.currentPhase).toBe("world")
    expect(outcome.state.statuses.idea).toBe("done")
    expect(counter.calls).toBe(1)
    // 产物存档可用于后续阶段当上游
    const artifacts = JSON.parse(files.get(`${PROJECT}/.novel/director-stage-artifacts.json`) ?? "{}")
    expect(artifacts.stages.idea.title).toBe("身体都是租的")
    // 状态已通过 director-pipeline-store 包装格式原子持久化
    const rawPersisted = files.get(`${PROJECT}/.novel/director-pipeline.json`) ?? ""
    expect(rawPersisted).toContain("\"currentPhase\": \"world\"")
    const parsedPersisted = JSON.parse(rawPersisted) as {
      fileVersion: number
      state: { currentPhase: string; statuses: Record<string, string> }
      ideaInput: { title: string; genre: string; coreConflict: string }
    }
    expect(parsedPersisted.fileVersion).toBe(1)
    expect(parsedPersisted.state.currentPhase).toBe("world")
    expect(parsedPersisted.state.statuses.idea).toBe("done")
    expect(parsedPersisted.ideaInput.title).toBe("身体都是租的")
  })

  it("world 阶段走既有蓝图派生（不调四阶段生成器）", async () => {
    const counter = { calls: 0 }
    const generated = new Set<string>()
    const state = { ...createDirectorPipeline(), currentPhase: "world" as const }
    const outcome = await advanceDirectorAutomatically(
      PROJECT,
      state,
      { title: "身体都是租的", genre: "都市异能", coreConflict: "赎身" },
      deps(generated, counter),
    )
    expect(counter.calls).toBe(0)
    expect(outcome.stage).toBeUndefined()
    expect(outcome.advanced).toBe(true)
    expect(outcome.state.currentPhase).toBe("character")
  })

  it("chapters 阶段：生成计划 + 首章草稿，门未过时留恢复游标（Draft-first 不放宽）", async () => {
    const counter = { calls: 0 }
    const generated = new Set<string>(["idea", "world", "character", "outline"])
    const state = { ...createDirectorPipeline(), currentPhase: "chapters" as const }
    const outcome = await advanceDirectorAutomatically(
      PROJECT,
      state,
      { title: "身体都是租的", genre: "都市异能", coreConflict: "赎身" },
      deps(generated, counter),
    )
    // 生成器写草稿 → 测试桩把 chapters 标记为就绪时才会推进；这里模拟「接受后才算就绪」
    expect(outcome.generated).toBe(true)
    expect(outcome.drafts).toEqual([{ id: "draft_test_1", chapterName: "第一章 租约", chars: PROSE.length }])
    expect(outcome.advanced).toBe(true)
    expect(outcome.completed).toBe(true)
  })

  it("首章正文过短判失败，不写草稿", async () => {
    const counter = { calls: 0 }
    const generated = new Set<string>(["idea", "world", "character", "outline"])
    const writeFirstChapterDraft = vi.fn()
    const state = { ...createDirectorPipeline(), currentPhase: "chapters" as const }
    const outcome = await advanceDirectorAutomatically(
      PROJECT,
      state,
      { title: "身体都是租的", genre: "都市异能", coreConflict: "赎身" },
      deps(generated, counter, undefined, { completeProse: async () => "太短了", writeFirstChapterDraft }),
    )
    expect(outcome.advanced).toBe(false)
    expect(outcome.error).toContain("首章正文过短")
    expect(writeFirstChapterDraft).not.toHaveBeenCalled()
    expect(outcome.state.statuses.chapters).toBe("failed")
  })
})

describe("开书导演自动推进 · 生成失败 → failed + 可重试", () => {
  it("结构校验失败：状态 failed + retryCount 1 + lastError，且未落产物存档", async () => {
    const counter = { calls: 0 }
    const generated = new Set<string>()
    const state = createDirectorPipeline()
    const outcome = await advanceDirectorAutomatically(
      PROJECT,
      state,
      { title: "x", genre: "y", coreConflict: "z" },
      deps(generated, counter, undefined, {
        complete: async () => JSON.stringify({ title: "只有书名" }),
      }),
    )
    expect(outcome.advanced).toBe(false)
    expect(outcome.error).toContain("idea 阶段产物结构不合格")
    expect(outcome.findings?.length).toBeGreaterThan(0)
    expect(outcome.state.statuses.idea).toBe("failed")
    expect(outcome.state.retryCount.idea).toBe(1)
    expect(outcome.state.lastError).toContain("结构不合格")
    expect(outcome.recovery).toMatchObject({ phase: "idea", retryCount: 1 })
    expect(files.has(`${PROJECT}/.novel/director-stage-artifacts.json`)).toBe(false)
    // 状态也已以 { fileVersion: 1, state, ideaInput } 包装格式落盘（面板重启后仍能看到失败与重试次数）
    const failedRaw = files.get(`${PROJECT}/.novel/director-pipeline.json`) ?? ""
    expect(failedRaw).toContain("\"failed\"")
    const failedParsed = JSON.parse(failedRaw) as {
      fileVersion: number
      state: { statuses: Record<string, string>; retryCount: Record<string, number> }
      ideaInput: { title: string; genre: string; coreConflict: string }
    }
    expect(failedParsed.fileVersion).toBe(1)
    expect(failedParsed.state.statuses.idea).toBe("failed")
    expect(failedParsed.state.retryCount.idea).toBe(1)
    expect(failedParsed.ideaInput).toEqual({ title: "x", genre: "y", coreConflict: "z" })
  })

  it("重试会再次生成，成功后清空 lastError 并推进", async () => {
    const counter = { calls: 0 }
    const generated = new Set<string>()
    let attempt = 0
    const complete = async (messages: Array<{ role: string; content: string }>) => {
      attempt += 1
      counter.calls += 1
      const prompt = messages[1]?.content ?? ""
      if (attempt === 1) return "不是 JSON"
      if (prompt.includes("character 阶段")) return CHARACTER_JSON
      if (prompt.includes("outline 阶段")) return OUTLINE_JSON
      if (prompt.includes("chapters 阶段")) return CHAPTERS_JSON
      return IDEA_JSON
    }
    const state = createDirectorPipeline()
    const first = await advanceDirectorAutomatically(
      PROJECT,
      state,
      { title: "x", genre: "y", coreConflict: "z" },
      deps(generated, counter, undefined, { complete }),
    )
    expect(first.state.statuses.idea).toBe("failed")

    const { retryDirectorPhase } = await import("./director-pipeline")
    const retried = retryDirectorPhase(first.state)
    const second = await advanceDirectorAutomatically(
      PROJECT,
      retried,
      { title: "x", genre: "y", coreConflict: "z" },
      deps(generated, counter, undefined, { complete }),
    )
    expect(second.advanced).toBe(true)
    expect(second.state.statuses.idea).toBe("done")
    expect(second.state.lastError).toBeUndefined()
    expect(counter.calls).toBe(2)
  })

  it("落盘失败也按失败处理（不假装推进）", async () => {
    const counter = { calls: 0 }
    const generated = new Set<string>()
    const outcome = await advanceDirectorAutomatically(
      PROJECT,
      createDirectorPipeline(),
      { title: "a", genre: "b", coreConflict: "c" },
      deps(generated, counter, undefined, {
        persistArtifacts: async () => {
          throw new Error("磁盘只读")
        },
      }),
    )
    expect(outcome.advanced).toBe(false)
    expect(outcome.error).toContain("磁盘只读")
    expect(outcome.state.statuses.idea).toBe("failed")
  })
})

describe("开书导演自动推进 · journal 命中不重复生成", () => {
  it("同指令二次推进：命中 journal（cached=true，LLM 只调 1 次）", async () => {
    const counter = { calls: 0 }
    const journal = memoryJournal()
    const generated = new Set<string>()

    const firstState = createDirectorPipeline()
    const first = await advanceDirectorAutomatically(
      PROJECT,
      firstState,
      { title: "身体都是租的", genre: "都市异能", coreConflict: "赎身" },
      deps(generated, counter, journal.runtime),
    )
    expect(first.cached).toBe(false)
    expect(counter.calls).toBe(1)

    // 回退到同一阶段再跑一次（模拟失败重试/重入），应命中 journal
    const replay = await advanceDirectorAutomatically(
      PROJECT,
      firstState,
      { title: "身体都是租的", genre: "都市异能", coreConflict: "赎身" },
      deps(generated, counter, journal.runtime),
    )
    expect(replay.cached).toBe(true)
    expect(counter.calls).toBe(1)
    expect(replay.advanced).toBe(true)
  })
})

describe("开书导演自动推进 · 状态不可逆", () => {
  it("done 阶段不允许回退", () => {
    const done = { ...createDirectorPipeline(), statuses: { ...createDirectorPipeline().statuses, idea: "done" as const } }
    const reverted = { ...done, statuses: { ...done.statuses, idea: "pending" as const } }
    expect(() => assertIrreversible(done, reverted)).toThrow(/不可逆/)
  })

  it("currentPhase 不允许后移", () => {
    const forward = { ...createDirectorPipeline(), currentPhase: "outline" as const }
    const backward = { ...forward, currentPhase: "character" as const }
    expect(() => assertIrreversible(forward, backward)).toThrow(/不可逆/)
  })

  it("已完成管线不再生成也不再推进", async () => {
    const completed = {
      ...createDirectorPipeline(),
      currentPhase: "chapters" as const,
      statuses: Object.fromEntries(DIRECTOR_PHASES.map((p) => [p, "done"]) ) as Record<string, "done">,
    }
    const counter = { calls: 0 }
    const generated = new Set<string>()
    const outcome = await advanceDirectorAutomatically(
      PROJECT,
      completed as unknown as ReturnType<typeof createDirectorPipeline>,
      { title: "a", genre: "b", coreConflict: "c" },
      deps(generated, counter),
    )
    expect(isPipelineCompleted(completed as never)).toBe(true)
    expect(outcome.advanced).toBe(false)
    expect(outcome.completed).toBe(true)
    expect(outcome.generated).toBe(false)
    expect(counter.calls).toBe(0)
  })

  it("门未过时只置 failed，不跳到下一阶段", async () => {
    const counter = { calls: 0 }
    const emptyGate = async (_p: string, idea: DirectorSnapshot["idea"]) => ({
      idea,
      worldComplete: false,
      protagonistNamed: false,
      antagonistNamed: false,
      frameworkChosen: false,
      volumesPlanned: false,
      firstChapterReady: false,
    })
    const state = { ...createDirectorPipeline(), currentPhase: "world" as const }
    const outcome = await advanceDirectorAutomatically(
      PROJECT,
      state,
      { title: "a", genre: "b", coreConflict: "c" },
      deps(new Set<string>(), counter, undefined, { collectSnapshot: emptyGate, deriveWorld: async () => {} }),
    )
    expect(outcome.advanced).toBe(false)
    expect(outcome.blockedReason).toContain("世界骨架未完备")
    expect(outcome.state.currentPhase).toBe("world")
    expect(outcome.state.statuses.world).toBe("failed")
    expect(recoveryCursor(outcome.state)).toMatchObject({ phase: "world", retryCount: 1 })
  })
})

describe("开书导演自动推进 · 连续推进到停滞", () => {
  it("从全新管线一路推进到 chapters 草稿完成（五阶段串联）", async () => {
    const counter = { calls: 0 }
    const generated = new Set<string>()
    const journal = memoryJournal()
    const run = await advanceDirectorToStall(
      PROJECT,
      { title: "身体都是租的", genre: "都市异能", coreConflict: "赎身" },
      deps(generated, counter, journal.runtime),
    )
    expect(run.steps.map((s) => s.state.currentPhase)).toEqual(["world", "character", "outline", "chapters", "chapters"])
    expect(run.state.statuses.idea).toBe("done")
    expect(run.state.statuses.character).toBe("done")
    expect(run.state.statuses.outline).toBe("done")
    expect(isPipelineCompleted(run.state)).toBe(true)
    expect(run.steps[run.steps.length - 1]?.drafts?.[0].id).toBe("draft_test_1")
    // idea/character/outline/chapters 各调 1 次（world 走蓝图派生）
    expect(counter.calls).toBe(4)
  })
})

describe("开书导演自动推进 · 门过之后的状态推进仍走既有纯函数", () => {
  it("advanceDirectorPhase 与自动推进结果一致（同一门输入）", async () => {
    const generated = new Set<string>()
    const counter = { calls: 0 }
    const state = createDirectorPipeline()
    const outcome = await advanceDirectorAutomatically(
      PROJECT,
      state,
      { title: "t", genre: "g", coreConflict: "c" },
      deps(generated, counter),
    )
    const manual = advanceDirectorPhase(state, {
      idea: { title: "身体都是租的", genre: "都市异能", coreConflict: "主角要赎身，房东要收回他的身体" },
      worldComplete: false,
      protagonistNamed: false,
      antagonistNamed: false,
      frameworkChosen: false,
      volumesPlanned: false,
      firstChapterReady: false,
    })
    expect(outcome.state.currentPhase).toBe(manual.state.currentPhase)
    expect(outcome.state.statuses).toEqual(manual.state.statuses)
  })
})

const {
  persistStageArtifacts: persistReal,
  characterEntityPath: characterEntityPathReal,
  buildFirstChapterPrompt: buildPromptReal,
  loadStageArtifacts: loadArtifactsReal,
  saveStageArtifacts: saveArtifactsReal,
  directorArtifactsPath: artifactsPathReal,
} = await import("./director-auto-advance")

function readyGate(_generated: Set<string>) {
  return async (_projectPath: string, idea: { title: string; genre: string; coreConflict: string }) => ({
    idea,
    worldComplete: true,
    protagonistNamed: true,
    antagonistNamed: true,
    frameworkChosen: true,
    volumesPlanned: true,
    firstChapterReady: true,
  })
}

describe("开书导演自动推进 · 真实落盘 persistStageArtifacts", () => {
  it("character 阶段：角色实体 md 含名/欲望/缺陷，非法字符转义", async () => {
    await persistReal(PROJECT, "character", {
      characters: [
        { name: "陈默", role: "protagonist", desire: "赎身", flaw: "撒谎" },
        { name: "a/b:c", role: "supporting", desire: "d", flaw: "f" },
      ],
    })
    const doc = files.get(`${PROJECT}/wiki/entities/characters/陈默.md`)
    expect(doc).toContain("# 陈默")
    expect(doc).toContain('name: "陈默"')
    expect(doc).toContain("欲望：赎身")
    expect(doc).toContain("缺陷：撒谎")
    expect(files.get(`${PROJECT}/wiki/entities/characters/a_b_c.md`)).toContain('name: "a/b:c"')
  })

  it("character 阶段：含冒号/双引号/反斜杠/#/换行的 name 与 role 经 YAML 转义后可被 parseFrontmatter 无损回读", async () => {
    const rawName = '林: "暗影" \\ #1\n续行'
    const rawRole = 'antagonist: "幕后" \\ #2\r\n副手'
    await persistReal(PROJECT, "character", {
      characters: [
        { name: rawName, role: rawRole, desire: "夺权", flaw: "多疑" },
      ],
    })
    const doc = files.get(characterEntityPathReal(PROJECT, rawName))
    expect(doc).toBeTruthy()
    const parsed = parseFrontmatter(doc!)
    expect(parsed.frontmatter).not.toBeNull()
    expect(parsed.frontmatter?.name).toBe('林: "暗影" \\ #1 续行')
    expect(parsed.frontmatter?.role).toBe('antagonist: "幕后" \\ #2 副手')
  })

  it("outline 阶段：框架 + 分卷文件落盘，分卷名非法字符转义", async () => {
    await persistReal(PROJECT, "outline", {
      framework: "三幕",
      volumes: [
        { title: "第一卷", arc: "起", chapterCount: 30 },
        { title: "a/b", arc: "承", chapterCount: 10 },
      ],
    })
    expect(files.get(`${PROJECT}/wiki/outlines/00-framework.md`)).toContain("共 2 卷")
    expect(files.get(`${PROJECT}/wiki/outlines/01-第一卷.md`)).toContain("计划 30 章")
    expect(files.get(`${PROJECT}/wiki/outlines/02-a_b.md`)).toContain("计划 10 章")
  })

  it("idea 等其余阶段：只存档不写实体文件", async () => {
    await persistReal(PROJECT, "idea", { title: "t", genre: "g", coreConflict: "c" })
    expect(files.size).toBe(0)
  })

  it("W2-2: character 阶段同步调用 canon_upsert_entities（失败非致命，不阻断落盘）", async () => {
    invokeMock.mockClear()
    invokeMock.mockResolvedValueOnce({ upserted: 1, max_revision: 3 })
    await persistReal(PROJECT, "character", {
      characters: [{ name: "陈默", role: "protagonist", desire: "赎身", flaw: "撒谎" }],
    })
    expect(invokeMock).toHaveBeenCalledWith("canon_upsert_entities", {
      projectId: PROJECT,
      entities: [
        {
          id: "character:陈默",
          type: "character",
          canonical_name: "陈默",
          first_seen_chapter: 0,
          wish: ["赎身"],
          significant_details: ["protagonist", "缺陷：撒谎"],
        },
      ],
    })
  })

  it("P2-OBS-003: persistStageArtifacts 在 embeddingConfig.enabled=true 时为角色实体补全嵌入后 upsert", async () => {
    invokeMock.mockClear()
    invokeMock.mockResolvedValueOnce({ upserted: 1, max_revision: 4 })
    const embeddingMod = await import("@/lib/embedding")
    const fetchSpy = vi.spyOn(embeddingMod, "fetchEmbedding").mockResolvedValue([0.25, 0.75])
    const embeddingConfig = {
      enabled: true,
      endpoint: "https://emb.example/v1",
      apiKey: "k-director",
      model: "text-embedding-3-small",
    }
    try {
      await persistReal(
        PROJECT,
        "character",
        { characters: [{ name: "陈默", role: "protagonist", desire: "赎身", flaw: "撒谎" }] },
        { embeddingConfig },
      )
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(invokeMock).toHaveBeenCalledWith("canon_upsert_entities", {
        projectId: PROJECT,
        entities: [
          expect.objectContaining({
            id: "character:陈默",
            embedding: [0.25, 0.75],
          }),
        ],
      })
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it("REV-POST-003: advanceDirectorAutomatically 显式传入 embeddingConfig.enabled=false 时不被 store 启用态覆盖", async () => {
    invokeMock.mockClear()
    invokeMock.mockResolvedValueOnce({ upserted: 2, max_revision: 5 })
    const wikiStoreMod = await import("@/stores/wiki-store")
    const embeddingMod = await import("@/lib/embedding")
    const prevEmb = wikiStoreMod.useWikiStore.getState().embeddingConfig
    const fetchSpy = vi.spyOn(embeddingMod, "fetchEmbedding").mockResolvedValue([0.99, 0.01])
    const counter = { calls: 0 }
    try {
      wikiStoreMod.useWikiStore.setState({
        embeddingConfig: {
          ...prevEmb,
          enabled: true,
          endpoint: "https://store.example/v1",
          apiKey: "k-store",
          model: "text-embedding-3-small",
        },
      })
      const state = { ...createDirectorPipeline(), currentPhase: "character" as const }
      const outcome = await advanceDirectorAutomatically(
        PROJECT,
        state,
        { title: "身体都是租的", genre: "都市异能", coreConflict: "赎身" },
        {
          llmConfig: LLM,
          complete: stageCompleter(counter),
          collectSnapshot: async (_p, idea) => ({
            idea,
            worldComplete: true,
            protagonistNamed: true,
            antagonistNamed: true,
            frameworkChosen: false,
            volumesPlanned: false,
            firstChapterReady: false,
          }),
          embeddingConfig: {
            ...prevEmb,
            enabled: false,
            endpoint: "",
            apiKey: "",
            model: "",
          },
        },
      )
      expect(outcome.advanced).toBe(true)
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(invokeMock).toHaveBeenCalledWith("canon_upsert_entities", {
        projectId: PROJECT,
        entities: expect.arrayContaining([
          expect.objectContaining({ id: "character:陈默" }),
        ]),
      })
      const upsertCall = (
        invokeMock.mock.calls as unknown as Array<[string, { entities?: Array<Record<string, unknown>> }]>
      ).find(([cmd]) => cmd === "canon_upsert_entities")
      expect(upsertCall?.[1]?.entities?.length).toBeGreaterThan(0)
      expect(upsertCall?.[1]?.entities?.every((entity) => !("embedding" in entity))).toBe(true)
    } finally {
      fetchSpy.mockRestore()
      wikiStoreMod.useWikiStore.setState({ embeddingConfig: prevEmb })
    }
  })
})

describe("开书导演自动推进 · buildFirstChapterPrompt 行为", () => {
  const plan = { title: "第一章 租约", beats: ["签合同", "让渡"], hook: "房东用了他的脸" }
  const idea = { title: "身体都是租的", genre: "都市异能", coreConflict: "赎身" }

  it("含角色与附加要求 → 提示词含角色小传与附加段", () => {
    const prompt = buildPromptReal({
      idea,
      plan,
      characters: { characters: [{ name: "陈默", role: "protagonist", desire: "赎身", flaw: "撒谎" }] },
      brief: "多写点",
    })
    expect(prompt).toContain("## 角色")
    expect(prompt).toContain("陈默")
    expect(prompt).toContain("## 附加要求")
    expect(prompt).toContain("多写点")
    expect(prompt).toContain("章末钩子")
  })

  it("无角色无 brief → 不含角色段与附加段", () => {
    const prompt = buildPromptReal({ idea, plan })
    expect(prompt).not.toContain("## 角色")
    expect(prompt).not.toContain("## 附加要求")
    expect(prompt).toContain("签合同")
  })
})

describe("开书导演自动推进 · 默认链路（省略可选注入）", () => {
  it("chapters 省略 completeProse/writeFirstChapterDraft → 走默认正文链路与默认草稿写入", async () => {
    const counter = { calls: 0 }
    const generated = new Set<string>()
    const state = { ...createDirectorPipeline(), currentPhase: "chapters" as const }
    const outcome = await advanceDirectorAutomatically(
      PROJECT,
      state,
      { title: "身体都是租的", genre: "都市异能", coreConflict: "赎身" },
      {
        llmConfig: LLM,
        complete: stageCompleter(counter),
        collectSnapshot: readyGate(generated),
        persistArtifacts: async () => {},
      },
    )
    expect(outcome.advanced).toBe(true)
    expect(outcome.drafts?.[0].chars).toBe(PROSE.length)
    // 默认草稿写入真实落盘（Draft-first，不写正式章节）
    const draftKeys = [...files.keys()].filter((k) => k.includes("drafts"))
    expect(draftKeys.length).toBe(1)
    expect(files.get(draftKeys[0] as string)).toContain("正文")
  })

  it("默认正文链路 onError → 推进失败并记录错误", async () => {
    const { streamChat } = await import("@/lib/llm-client")
    vi.mocked(streamChat).mockImplementationOnce(async (_c, _m, cb) => {
      cb.onError(new Error("限流"))
    })
    const counter = { calls: 0 }
    const generated = new Set<string>()
    const state = { ...createDirectorPipeline(), currentPhase: "chapters" as const }
    const outcome = await advanceDirectorAutomatically(
      PROJECT,
      state,
      { title: "身体都是租的", genre: "都市异能", coreConflict: "赎身" },
      {
        llmConfig: LLM,
        complete: stageCompleter(counter),
        collectSnapshot: readyGate(generated),
        persistArtifacts: async () => {},
      },
    )
    expect(outcome.advanced).toBe(false)
    expect(outcome.error).toContain("限流")
    expect(outcome.state.statuses.chapters).toBe("failed")
  })

  it("world 阶段省略全部可选注入 → 真实派生补齐 5 个必填层并顺利推进到 character（消除死锁）", async () => {
    const counter = { calls: 0 }
    const state = { ...createDirectorPipeline(), currentPhase: "world" as const }
    const outcome = await advanceDirectorAutomatically(
      PROJECT,
      state,
      { title: "身体都是租的", genre: "都市异能", coreConflict: "赎身" },
      { llmConfig: LLM },
    )
    expect(counter.calls).toBe(0)
    expect(outcome.generated).toBe(true)
    expect(outcome.stage).toBeUndefined()
    expect(outcome.advanced).toBe(true)
    expect(outcome.state.statuses.world).toBe("done")
    expect(outcome.state.currentPhase).toBe("character")
    expect(outcome.blockedReason).toBeUndefined()
    const raw = files.get(`${PROJECT}/.novel/world-blueprint.json`)
    expect(raw).toContain('"worldType": "fantasy"')
    expect(raw).toContain('"axioms"')
    expect(raw).toContain('"background"')
    expect(raw).toContain("赎身")
  })

  it("world 阶段若自定义 deriveWorld 产出残缺骨架 → 阶段门仍严格阻断不放水", async () => {
    const state = { ...createDirectorPipeline(), currentPhase: "world" as const }
    let receivedSeed: unknown
    const outcome = await advanceDirectorAutomatically(
      PROJECT,
      state,
      { title: "身体都是租的", genre: "都市异能", coreConflict: "赎身" },
      {
        llmConfig: LLM,
        deriveWorld: async (_pp, _wt, seed) => {
          receivedSeed = seed
          files.set(
            `${PROJECT}/.novel/world-blueprint.json`,
            JSON.stringify({ version: "1.0", worldType: "fantasy", layers: { geography: ["某城"] } }),
          )
        },
      },
    )
    expect(receivedSeed).toEqual({
      idea: { title: "身体都是租的", genre: "都市异能", coreConflict: "赎身" },
      fillMissingRequired: true,
    })
    expect(outcome.advanced).toBe(false)
    expect(outcome.blockedReason).toContain("世界骨架未完备")
    expect(outcome.recovery).toMatchObject({ phase: "world", retryCount: 1 })
  })
})

describe("开书导演自动推进 · 提示词上游与围栏剥离", () => {
  it("brief/targetVolumes/角色上游进入生成指令与正文提示词", async () => {
    await saveArtifactsReal(PROJECT, {
      character: { characters: [{ name: "陈默", role: "protagonist", desire: "赎身", flaw: "撒谎" }] },
    })
    let seen = ""
    const counter = { calls: 0 }
    const generated = new Set<string>()
    const state = { ...createDirectorPipeline(), currentPhase: "chapters" as const }
    const outcome = await advanceDirectorAutomatically(
      PROJECT,
      state,
      { title: "身体都是租的", genre: "都市异能", coreConflict: "赎身" },
      deps(generated, counter, undefined, {
        brief: "多写点",
        targetVolumes: 5,
        collectSnapshot: readyGate(generated),
        completeProse: async (messages: Array<{ role: "system" | "user"; content: string }>) => {
          seen = messages[1]?.content ?? ""
          return PROSE
        },
      }),
    )
    expect(outcome.advanced).toBe(true)
    expect(seen).toContain("陈默")
    expect(seen).toContain("多写点")
  })

  it("代码围栏正文被剥离后再判长写草稿", async () => {
    let saved = ""
    const counter = { calls: 0 }
    const generated = new Set<string>()
    const state = { ...createDirectorPipeline(), currentPhase: "chapters" as const }
    const outcome = await advanceDirectorAutomatically(
      PROJECT,
      state,
      { title: "身体都是租的", genre: "都市异能", coreConflict: "赎身" },
      deps(generated, counter, undefined, {
        collectSnapshot: readyGate(generated),
        completeProse: async () => `\`\`\`markdown\n${PROSE}\n\`\`\``,
        writeFirstChapterDraft: async (_p: string, _name: string, content: string) => {
          saved = content
          return { id: "d1", chars: content.length }
        },
      }),
    )
    expect(outcome.advanced).toBe(true)
    expect(saved).toBe(PROSE)
    expect(outcome.drafts?.[0].chars).toBe(PROSE.length)
  })

  it("门采集在草稿之后抛错 → outcome 保留草稿收据", async () => {
    const counter = { calls: 0 }
    const generated = new Set<string>()
    const state = { ...createDirectorPipeline(), currentPhase: "chapters" as const }
    const outcome = await advanceDirectorAutomatically(
      PROJECT,
      state,
      { title: "身体都是租的", genre: "都市异能", coreConflict: "赎身" },
      deps(generated, counter, undefined, {
        collectSnapshot: async () => {
          throw new Error("门采集炸了")
        },
      }),
    )
    expect(outcome.advanced).toBe(false)
    expect(outcome.error).toContain("门采集炸了")
    expect(outcome.drafts?.[0]).toMatchObject({ chapterName: "第一章 租约", chars: PROSE.length })
  })
})

describe("开书导演自动推进 · world 失败与跳过", () => {
  it("world 派生抛错 → failed（stage 未设置）+ 恢复游标", async () => {
    const counter = { calls: 0 }
    const state = { ...createDirectorPipeline(), currentPhase: "world" as const }
    const outcome = await advanceDirectorAutomatically(
      PROJECT,
      state,
      { title: "a", genre: "b", coreConflict: "c" },
      {
        llmConfig: LLM,
        complete: stageCompleter(counter),
        collectSnapshot: snapshotFactory(new Set<string>()),
        persistArtifacts: async () => {},
        deriveWorld: async () => {
          throw new Error("派生炸了")
        },
      },
    )
    expect(outcome.advanced).toBe(false)
    expect(outcome.stage).toBeUndefined()
    expect(outcome.error).toContain("派生炸了")
    expect(outcome.state.statuses.world).toBe("failed")
    expect(outcome.recovery).toMatchObject({ phase: "world", retryCount: 1 })
  })

  it("world 已完备 → 跳过派生直接过门", async () => {
    const counter = { calls: 0 }
    const deriveWorld = vi.fn(async () => {
      throw new Error("不应被调用")
    })
    const state = { ...createDirectorPipeline(), currentPhase: "world" as const }
    const outcome = await advanceDirectorAutomatically(
      PROJECT,
      state,
      { title: "a", genre: "b", coreConflict: "c" },
      {
        llmConfig: LLM,
        complete: stageCompleter(counter),
        collectSnapshot: async (_p, idea) => ({
          idea,
          worldComplete: true,
          protagonistNamed: false,
          antagonistNamed: false,
          frameworkChosen: false,
          volumesPlanned: false,
          firstChapterReady: false,
        }),
        persistArtifacts: async () => {},
        deriveWorld,
      },
    )
    expect(deriveWorld).not.toHaveBeenCalled()
    expect(counter.calls).toBe(0)
    expect(outcome.generated).toBe(false)
    expect(outcome.stage).toBeUndefined()
    expect(outcome.advanced).toBe(true)
    expect(outcome.state.currentPhase).toBe("character")
  })
})

describe("开书导演自动推进 · 游标/存档/连续推进边角", () => {
  it("recoveryCursor 新管线 → retryCount 0 且无上次错误", () => {
    expect(recoveryCursor(createDirectorPipeline())).toMatchObject({ phase: "idea", retryCount: 0 })
    expect(recoveryCursor(createDirectorPipeline()).lastError).toBeUndefined()
  })

  it("DEF-W2-016: loadStageArtifacts 缺失/缺 stages 返回 {}，损坏 JSON/非 ENOENT 抛错", async () => {
    files.set(artifactsPathReal(PROJECT), "not json{{{")
    await expect(loadArtifactsReal(PROJECT)).rejects.toThrow(/导演阶段产物文件损坏/)
    files.set(artifactsPathReal(PROJECT), JSON.stringify({ version: "1.0" }))
    expect(await loadArtifactsReal(PROJECT)).toEqual({})
    await saveArtifactsReal(PROJECT, { idea: { title: "t" } })
    expect(await loadArtifactsReal(PROJECT)).toMatchObject({ idea: { title: "t" } })
  })

  it("advanceDirectorToStall：已完成管线直接返回空步数", async () => {
    const completed = {
      ...createDirectorPipeline(),
      currentPhase: "chapters" as const,
      statuses: Object.fromEntries(DIRECTOR_PHASES.map((p) => [p, "done"])) as Record<string, "done">,
    }
    const run = await advanceDirectorToStall(
      PROJECT,
      { title: "a", genre: "b", coreConflict: "c" },
      deps(new Set<string>(), { calls: 0 }),
      { state: completed as unknown as ReturnType<typeof createDirectorPipeline> },
    )
    expect(run.steps).toEqual([])
    expect(isPipelineCompleted(run.state)).toBe(true)
  })

  it("advanceDirectorToStall：首步失败即停滞", async () => {
    const counter = { calls: 0 }
    const run = await advanceDirectorToStall(
      PROJECT,
      { title: "x", genre: "y", coreConflict: "z" },
      deps(new Set<string>(), counter, undefined, {
        complete: async () => "不是 JSON",
      }),
    )
    expect(run.steps.length).toBe(1)
    expect(run.steps[0]?.advanced).toBe(false)
    expect(isPipelineCompleted(run.state)).toBe(false)
  })
})
