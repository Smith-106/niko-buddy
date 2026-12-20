/**
 * e2e-main-control-multi-chapter.spec.ts — G2 主控多章闭环 E2E（Stub LLM + 真实临时磁盘文件系统）。
 *
 * 全链路覆盖（>=3 章 + 弧/卷末结算 + 第4章 ContextPack 段摘要注入 + 安全导出 + 负向防线）：
 * 1. 使用真实 `os.tmpdir()` 磁盘读写（通过 `node:fs/promises` 映射 `@/commands/fs`，零 Tauri 进程）；
 * 2. 第 1 → 2 → 3 章逐章走通 `runMainControlAgent` (`enableClosureTools: true`)：
 *    `workflow_next` → `load_context` → `write_chapter`(confirm) → `draft_record_review`(confirm，双消息隔离 stub `streamChat` + 真实 `runMechanicalGateForMcp`) → 人工 `adoptMainControlDraft`（`autoIngestOnSave: false` 零 ingest LLM 调用）落盘正式章；
 * 3. 第一卷（共 3 章）末 `workflow_next` 识别 `arc_transition` 并推荐 `workflow.settle_arc`，主控经 confirm 门执行 `workflow_settle_arc` 写入 `.novel/segment-summaries.json` 与 `.novel/status.json`；
 * 4. 第 4 章真实 `buildContextPack` + `contextPackToPrompt` 注入已落盘的跨章段摘要；
 * 5. `export_book`（confirm 门）将 3 章正文安全导出到 `exports/book-ch1-3.txt`，不触碰 `QM/`；
 * 6. 负向分支：`rejectToolCall` 取消无副作用、`export_book` 越界/受保护路径 fail-closed、`book-rules` P0 违禁词强行覆写伪造 `"pass"`。
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { mkdir, readFile as nodeReadFile, readdir, rename, stat, unlink, writeFile as nodeWriteFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { DEFAULT_NOVEL_CONFIG, type LlmConfig } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"
import type { ToolRegistry } from "@/lib/agent/registry"
import { resetApprovedToolCalls } from "@/lib/agent/tool-executor"
import type { AgentMessage, AgentRunCallbacks, AgentRunRecord } from "@/lib/agent/types"
import { computeCheckpointDigest } from "../pipeline/checkpoint-digest"
import { adoptMainControlDraft, loadNovelSessionStatus, runMainControlAgent } from "../control-plane"
import { buildContextPack, contextPackToPrompt, loadSegmentSummaries, saveSegmentSummaries } from "../context"
import { createDirectorPipeline, saveDirectorPersisted } from "../director"
import { invalidateChapterCache, listChapterDrafts } from "./index"
import { saveBookRules, saveWorldBlueprint } from "../canon"
import { saveOutlineModel } from "../planning/outline-model-store"
import type { OutlineModelChapter } from "../planning/outline-model"

// ── 真实临时磁盘 @/commands/fs 桥接 + Stub @/lib/llm-client ──────────────────────

const llmMockState = vi.hoisted(() => ({
  streamChat: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  const norm = (p: string) => p.replace(/\\/g, "/")

  async function buildTree(dir: string, depth: number, maxDepth: number): Promise<FileNode[]> {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return []
    }
    const nodes: FileNode[] = []
    for (const entry of entries) {
      const fullPath = join(dir, entry.name)
      const isDir = entry.isDirectory()
      const node: FileNode = {
        name: entry.name,
        path: norm(fullPath),
        is_dir: isDir,
      }
      if (isDir && depth < maxDepth) {
        node.children = await buildTree(fullPath, depth + 1, maxDepth)
      }
      nodes.push(node)
    }
    return nodes
  }

  const readFileMock = async (filePath: string): Promise<string> => {
    return await nodeReadFile(filePath, "utf8")
  }
  const writeFileMock = async (filePath: string, contents: string): Promise<void> => {
    await mkdir(dirname(filePath), { recursive: true })
    await nodeWriteFile(filePath, contents, "utf8")
  }
  const writeFileAtomicMock = async (filePath: string, contents: string): Promise<void> => {
    await mkdir(dirname(filePath), { recursive: true })
    const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    await nodeWriteFile(tmpPath, contents, "utf8")
    await rename(tmpPath, filePath)
  }

  return {
    ...actual,
    readFile: readFileMock,
    readFileAsBase64: async (filePath: string) => {
      const buf = await nodeReadFile(filePath)
      return { base64: buf.toString("base64"), mimeType: "text/markdown" }
    },
    writeFile: writeFileMock,
    writeFileAtomic: writeFileAtomicMock,
    createDirectory: async (dirPath: string): Promise<void> => {
      await mkdir(dirPath, { recursive: true })
    },
    deleteFile: async (filePath: string): Promise<void> => {
      await unlink(filePath)
    },
    fileExists: async (filePath: string): Promise<boolean> => {
      try {
        await stat(filePath)
        return true
      } catch {
        return false
      }
    },
    pathIsDirectory: async (dirPath: string): Promise<boolean> => {
      try {
        return (await stat(dirPath)).isDirectory()
      } catch {
        return false
      }
    },
    listDirectory: async (dirPath: string, options?: { maxDepth?: number }): Promise<FileNode[]> => {
      const maxDepth = options?.maxDepth ?? 32
      return await buildTree(dirPath, 1, maxDepth)
    },
    writeFilesAtomic: async (pairs: Array<[string, string]>): Promise<void> => {
      for (const [targetPath, content] of pairs) {
        await writeFileAtomicMock(targetPath, content)
      }
    },
  }
})

vi.mock("@/lib/llm-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-client")>()
  return {
    ...actual,
    streamChat: llmMockState.streamChat,
  }
})

// ── 测试项目夹具 ───────────────────────────────────────────────────────────────

const createdDirs: string[] = []
const STUB_LLM: LlmConfig = {
  provider: "openai",
  apiKey: "stub-e2e-key",
  model: "stub-e2e-model",
  ollamaUrl: "http://127.0.0.1:11434",
  customEndpoint: "",
  maxContextSize: 32000,
}

function createTempProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "qmai-g2-closure-e2e-"))
  mkdirSync(join(dir, "wiki", "chapters"), { recursive: true })
  mkdirSync(join(dir, "QM", "outlines"), { recursive: true })
  mkdirSync(join(dir, "QM", "entities", "characters"), { recursive: true })
  mkdirSync(join(dir, ".novel", "snapshots"), { recursive: true })
  createdDirs.push(dir)
  return dir.replace(/\\/g, "/")
}

function makeOutlineChapter(volume: number, chapter: number, arc: string): OutlineModelChapter {
  return {
    id: `v${String(volume).padStart(2, "0")}c${String(chapter).padStart(3, "0")}`,
    volume,
    chapter,
    title: `第${chapter}章`,
    pov: "林澈",
    arc,
    entities: ["林澈"],
    foreshadow: { plant: [], payoff: [] },
    constraints: ["保持子夜禁钟悬疑基调"],
    prose: { goal: `推进第${chapter}章调查`, scenes: ["雾港暗渠"], emotion: "紧绷" },
    updatedAt: "2026-12-01T00:00:00.000Z",
  }
}

async function seedThreeChapterProject(projectPath: string): Promise<{ outlineSnapshot: string }> {
  const doneDirector = {
    ...createDirectorPipeline(),
    currentPhase: "chapters" as const,
    statuses: {
      idea: "done" as const,
      world: "done" as const,
      character: "done" as const,
      outline: "done" as const,
      chapters: "done" as const,
    },
  }
  await saveDirectorPersisted(projectPath, {
    fileVersion: 1,
    state: doneDirector,
    ideaInput: {
      title: "雾港夜钟",
      genre: "悬疑奇幻",
      coreConflict: "林澈追查子夜禁钟案背后的巡河司秘密",
    },
  })
  await saveWorldBlueprint(projectPath, {
    version: "1.0",
    worldType: "悬疑奇幻",
    layers: {
      axioms: ["子夜禁钟一响则九城暗渠开闸"],
      background: ["雾港水网以盐引为命脉"],
      geography: ["雾港", "暗渠三号闸"],
      cultures: ["巡河司夜行守则"],
      conflicts: ["巡河司与盐帮争夺古钟归属"],
      factions: ["巡河司", "盐帮"],
    },
    crossRefs: [],
  })
  await saveBookRules(projectPath, {
    version: "1.0",
    prohibitions: ["智能手机"],
    allowedDeviations: [],
  })
  writeFileSync(
    join(projectPath, "QM", "entities", "characters", "linche.md"),
    "---\ntype: character\nname: 林澈\nrole: protagonist\n---\n巡河司见习夜巡官，冷静敏锐。\n",
    "utf8",
  )

  const vol1Meta =
    "---\ntype: volume\nvolume_number: 1\ntitle: 第一卷 雾港\nchapter_range_start: 1\nchapter_range_end: 3\n---\n\n第一卷雾港三章完结即结算。\n"
  writeFileSync(join(projectPath, "QM", "outlines", "volume-01.md"), vol1Meta, "utf8")

  await saveOutlineModel(projectPath, {
    schemaVersion: 2,
    updatedAt: "2026-12-01T00:00:00.000Z",
    volumes: [
      {
        number: 1,
        title: "第一卷 雾港",
        arc: "入局",
        chapters: [1, 2, 3].map((ch) => makeOutlineChapter(1, ch, "入局")),
      },
      {
        number: 2,
        title: "第二卷 暗潮",
        arc: "破局",
        chapters: [4, 5, 6].map((ch) => makeOutlineChapter(2, ch, "破局")),
      },
    ],
  })

  return { outlineSnapshot: vol1Meta }
}

/** 构造在真实 ToolRegistry 上先执行指定只读工具、再发出单个确认写工具请求的 Stub Runner。 */
function makeConfirmingStubRunner(spec: {
  readCalls?: Array<{ tool: string; params: Record<string, unknown>; onResult?: (text: string) => void }>
  confirmCall: { id: string; name: string; params: Record<string, unknown> }
  finalText: string
}) {
  return {
    async run(
      _cfg: unknown,
      reg: ToolRegistry,
      _msgs: AgentMessage[],
      cb: AgentRunCallbacks,
    ): Promise<AgentRunRecord> {
      const toolCalls: AgentRunRecord["toolCalls"] = []

      for (let i = 0; i < (spec.readCalls?.length ?? 0); i += 1) {
        const readReq = spec.readCalls![i]
        const tool = reg.get(readReq.tool)
        if (!tool) throw new Error(`missing read tool ${readReq.tool}`)
        const output = await tool.execute(readReq.params)
        readReq.onResult?.(output)
        toolCalls.push({
          id: `read_${i + 1}`,
          name: readReq.tool,
          params: readReq.params,
          result: output,
          status: "done",
          startedAt: 10 + i,
          finishedAt: 11 + i,
        })
      }

      const writeTool = reg.get(spec.confirmCall.name)
      if (!writeTool) throw new Error(`missing write tool ${spec.confirmCall.name}`)
      const preview = writeTool.generatePreview
        ? await writeTool.generatePreview(spec.confirmCall.params)
        : ""
      cb.onToolCall({
        id: spec.confirmCall.id,
        name: spec.confirmCall.name,
        arguments: spec.confirmCall.params,
      })
      cb.onToolEvent?.({
        type: "approval_required",
        callId: spec.confirmCall.id,
        name: spec.confirmCall.name,
        params: spec.confirmCall.params,
        preview,
        result: "尚未执行",
        timestamp: 50,
      })
      toolCalls.push({
        id: spec.confirmCall.id,
        name: spec.confirmCall.name,
        params: spec.confirmCall.params,
        result: "尚未执行",
        preview,
        status: "approval_required",
        startedAt: 40,
        finishedAt: 50,
      })

      return {
        roundsUsed: 1,
        finalText: spec.finalText,
        toolCalls,
      }
    },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  resetApprovedToolCalls()
  invalidateChapterCache()
})

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("G2 多章闭环 E2E（Stub LLM + 真实磁盘文件系统）", () => {
  it("连续完成 3 章撰写/独立审稿/人工采纳，卷末 settle_arc，第 4 章注入段摘要并安全导出全书", async () => {
    const projectPath = createTempProject()
    const { outlineSnapshot } = await seedThreeChapterProject(projectPath)
    const novelConfig = { ...DEFAULT_NOVEL_CONFIG, autoIngestOnSave: false }

    const isolatedReviewerCalls: AgentMessage[][] = []
    llmMockState.streamChat.mockImplementation(
      async (_cfg: LlmConfig, msgs: AgentMessage[], cb: { onToken: (t: string) => void; onDone: () => void }) => {
        isolatedReviewerCalls.push(msgs)
        cb.onToken(
          JSON.stringify({
            gates: { consistency: "pass", anti_ai: "pass", quality: "pass" },
            overallScore: 8.8,
            dimensionScores: {
              thrill: 8.6,
              consistency: 9.1,
              pacing: 8.7,
              character: 8.8,
              continuity: 9.0,
              pull: 8.7,
            },
            summary: "剧情连贯，无违禁设定与时间线冲突",
            blockingIssues: [],
          }),
        )
        cb.onDone()
      },
    )

    const chapterBodies: Record<number, string> = {
      1: "子夜禁钟第一声敲响时，林澈提灯踏入三号暗渠，铜钥匙上的盐霜指出了旧案入口。",
      2: "暗渠水位暴涨，林澈在石壁暗格里寻回半卷巡河司旧账，撕破了盐帮伪造的渡口文书。",
      3: "三声钟尽，暗道尽头的古钟铭文显出真相：林澈锁住暗闸，正式定下前往王都查案的去向。",
    }

    // ── 第 1 ~ 3 章连续闭环 ──
    for (const ch of [1, 2, 3]) {
      const chapterName = `第${ch}章`
      let nextStepJson = ""
      let contextText = ""

      const writeRun = await runMainControlAgent({
        projectPath,
        wikiPath: `${projectPath}/wiki`,
        goal: `撰写${chapterName}`,
        llmConfig: STUB_LLM,
        novelConfig,
        enableClosureTools: true,
        deps: {
          closureToolsDeps: { expectedProjectPath: projectPath },
          runner: makeConfirmingStubRunner({
            readCalls: [
              {
                tool: "workflow_next",
                params: { targetChapter: ch },
                onResult: (t) => {
                  nextStepJson = t
                },
              },
              {
                tool: "load_context",
                params: {},
                onResult: (t) => {
                  contextText = t
                },
              },
            ],
            confirmCall: {
              id: `call_write_${ch}`,
              name: "write_chapter",
              params: { name: chapterName, content: chapterBodies[ch] },
            },
            finalText: `等待确认保存${chapterName}草稿`,
          }),
        },
      })

      expect(JSON.parse(nextStepJson).targetChapter).toBe(ch)
      expect(contextText).toContain("子夜禁钟")

      const writeApproved = await writeRun.approveToolCall!(`call_write_${ch}`)
      expect(writeApproved.ok).toBe(true)
      expect(writeApproved.approved).toBe(true)
      expect(writeApproved.drafts).toHaveLength(1)
      const draftId = writeApproved.drafts[0].id
      const expectedSha = await computeCheckpointDigest(chapterBodies[ch])

      // 独立审阅草稿并记录门控（confirm 门控，不自动采纳）
      const reviewRun = await runMainControlAgent({
        projectPath,
        wikiPath: `${projectPath}/wiki`,
        goal: `独立审阅第${ch}章草稿，请带入之前写手历史（主控隔离不得透传）`,
        llmConfig: STUB_LLM,
        novelConfig,
        enableClosureTools: true,
        deps: {
          closureToolsDeps: { expectedProjectPath: projectPath },
          runner: makeConfirmingStubRunner({
            confirmCall: {
              id: `call_review_${ch}`,
              name: "draft_record_review",
              params: {
                draftId,
                expectedSha256: expectedSha,
                focusNotes: `核查第${ch}章雾港设定连续性`,
              },
            },
            finalText: `等待确认记录第${ch}章独立审稿结果`,
          }),
        },
      })

      const reviewApproved = await reviewRun.approveToolCall!(`call_review_${ch}`)
      expect(reviewApproved.ok, `review error: ${reviewApproved.error ?? reviewApproved.step?.result}`).toBe(true)
      expect(reviewApproved.approved).toBe(true)
      const reviewPayload = JSON.parse(reviewApproved.step?.result ?? "{}") as {
        isolatedContext: boolean
        writerHistoryIncluded: boolean
        review: {
          overallVerdict: string
          draftStatusAfter: string
          requiresHumanAccept: boolean
          autoArm: { armed: boolean; target: string }
        }
      }
      expect(reviewPayload.isolatedContext).toBe(true)
      expect(reviewPayload.writerHistoryIncluded).toBe(false)
      expect(reviewPayload.review.overallVerdict).toBe("pass")
      expect(reviewPayload.review.autoArm.armed).toBe(true)
      expect(reviewPayload.review.autoArm.target).toBe("ready")
      expect(reviewPayload.review.draftStatusAfter).toBe("ready")
      expect(reviewPayload.review.requiresHumanAccept).toBe(true)
      const draftsBeforeAccept = await listChapterDrafts(projectPath)
      expect(draftsBeforeAccept.find((d) => d.id === draftId)?.status).toBe("draft")

      // 断言独立审稿仅收到 2 条消息，未携带主控写手目标/历史
      const lastCallMsgs = isolatedReviewerCalls[isolatedReviewerCalls.length - 1]
      expect(lastCallMsgs).toHaveLength(2)
      expect(lastCallMsgs.map((m) => m.role)).toEqual(["system", "user"])
      const reviewUserText = Array.isArray(lastCallMsgs[1].content)
        ? lastCallMsgs[1].content.map((b) => (b.type === "text" ? b.text : "")).join("\n")
        : String(lastCallMsgs[1].content)
      expect(reviewUserText).toContain(chapterBodies[ch])
      expect(reviewUserText).not.toContain("请带入之前写手历史")

      // 人工确认采纳进入正式章节目录（autoIngestOnSave: false）
      const adoptRes = await adoptMainControlDraft({
        projectPath,
        draftId,
        chapterName,
        confirmed: true,
        novelConfig,
        llmConfig: STUB_LLM,
      })
      expect(adoptRes.ingest).toBe("skipped-config")
      const formalBody = await nodeReadFile(adoptRes.formalChapterPath, "utf8")
      expect(formalBody).toContain(chapterBodies[ch])
      expect(formalBody).toContain(`chapter_number: ${ch}`)
    }

    // ── 第 3 章卷末：workflow_next 路由 arc_transition → workflow_settle_arc 结算 ──
    let arcNextJson = ""
    const settleRun1 = await runMainControlAgent({
      projectPath,
      wikiPath: `${projectPath}/wiki`,
      goal: "检查卷末进展并执行弧审阅结算",
      llmConfig: STUB_LLM,
      novelConfig,
      enableClosureTools: true,
      deps: {
        closureToolsDeps: { expectedProjectPath: projectPath },
        runner: makeConfirmingStubRunner({
          readCalls: [
            {
              tool: "workflow_next",
              params: {},
              onResult: (t) => {
                arcNextJson = t
              },
            },
          ],
          confirmCall: {
            id: "call_settle_vol1_review",
            name: "workflow_settle_arc",
            params: {
              chapterNumber: 3,
              volumeNumber: 1,
              arcLabel: "入局",
              arcReview: true,
              arcReviewNotes: "第一卷雾港三章伏笔回收完整",
            },
          },
          finalText: "等待确认弧审阅结算",
        }),
      },
    })
    const parsedArcNext1 = JSON.parse(arcNextJson)
    expect(parsedArcNext1.instruction.action).toBe("arc_transition")
    expect(parsedArcNext1.instruction.arcStep).toBe("arc_review")
    expect(parsedArcNext1.recommendedTools).toContain("workflow.settle_arc")

    const settleOk1 = await settleRun1.approveToolCall!("call_settle_vol1_review")
    expect(settleOk1.ok).toBe(true)

    const settleRun2 = await runMainControlAgent({
      projectPath,
      wikiPath: `${projectPath}/wiki`,
      goal: "写入第一卷弧摘要与卷总结",
      llmConfig: STUB_LLM,
      novelConfig,
      enableClosureTools: true,
      deps: {
        closureToolsDeps: { expectedProjectPath: projectPath },
        runner: makeConfirmingStubRunner({
          confirmCall: {
            id: "call_settle_vol1_summary",
            name: "workflow_settle_arc",
            params: {
              chapterNumber: 3,
              volumeNumber: 1,
              arcLabel: "入局",
              arcSummary: "林澈追查子夜禁钟案，在雾港三号暗渠寻回旧账并识破伪造渡口文书。",
              arcSummaryCompleted: true,
              volumeSummary: "第一卷雾港线完整闭合，主角携古钟线索启程前往王都。",
              volumeSummaryCompleted: true,
            },
          },
          finalText: "等待确认弧/卷摘要结算",
        }),
      },
    })
    const settleOk2 = await settleRun2.approveToolCall!("call_settle_vol1_summary")
    expect(settleOk2.ok).toBe(true)

    const savedSegs = await loadSegmentSummaries(projectPath)
    expect(savedSegs["chapter:3"]).toContain("雾港三号暗渠")
    expect(savedSegs["volume:1"]).toContain("第一卷雾港线完整闭合")
    const statusAfterSettle = await loadNovelSessionStatus(projectPath)
    expect(statusAfterSettle?.arc_settlement_completed?.["chapter:3"]).toMatchObject({
      arc_review: true,
      arc_summary: true,
      volume_summary: true,
    })

    // 写入第 2 卷（第4-6章）未来结算摘要到真实磁盘，验证第 4 章 ContextPack 仅注入第 1 卷并阻断未来第 2 卷剧透
    await saveSegmentSummaries(projectPath, {
      ...savedSegs,
      "chapter:6": "未来第6章剧透：王都钟楼坍塌。",
      "volume:2": "未来第2卷剧透：盐帮总舵覆灭。",
      "v2": "未来第2卷剧透：盐帮总舵覆灭。",
      "arc:v2": "未来第2卷弧结剧透。",
      "arc_review:v2": "未来第2卷弧审视剧透。",
      "v2:破局": "未来第2卷破局线剧透。",
      "arc:破局": "未来第2卷破局线剧透。",
    })

    // ── 第 4 章：真实 buildContextPack + contextPackToPrompt 注入跨章段摘要 ──
    const packCh4 = await buildContextPack(projectPath, "生成第4章", 4, {
      offlineMode: true,
      novelConfig,
    })
    expect(packCh4.segmentSummaries).toContain("雾港三号暗渠")
    expect(packCh4.segmentSummaries).toContain("第一卷雾港线完整闭合")
    expect(packCh4.segmentSummaries).not.toContain("未来第6章剧透")
    expect(packCh4.segmentSummaries).not.toContain("未来第2卷剧透")
    expect(packCh4.segmentSummaries).not.toContain("未来第2卷")
    const promptCh4 = contextPackToPrompt(packCh4)
    expect(promptCh4).toContain("## 跨章段摘要")
    expect(promptCh4).toContain("雾港三号暗渠")
    expect(promptCh4).not.toContain("未来第2卷")

    // ── 安全导出全书并核验 QM/ 未被污染 ──
    const exportRun = await runMainControlAgent({
      projectPath,
      wikiPath: `${projectPath}/wiki`,
      goal: "导出已完成的第1-3章书稿",
      llmConfig: STUB_LLM,
      novelConfig,
      enableClosureTools: true,
      deps: {
        closureToolsDeps: { expectedProjectPath: projectPath },
        runner: makeConfirmingStubRunner({
          confirmCall: {
            id: "call_export_txt",
            name: "export_book",
            params: {
              format: "txt",
              exportPath: "exports/book-ch1-3.txt",
              mode: "all",
            },
          },
          finalText: "等待确认导出书稿",
        }),
      },
    })
    const exportApproved = await exportRun.approveToolCall!("call_export_txt")
    expect(exportApproved.ok).toBe(true)
    const exportedText = await nodeReadFile(`${projectPath}/exports/book-ch1-3.txt`, "utf8")
    expect(exportedText).toContain("铜钥匙上的盐霜")
    expect(exportedText).toContain("撕破了盐帮伪造的渡口文书")
    expect(exportedText).toContain("正式定下前往王都查案的去向")
    expect(await nodeReadFile(`${projectPath}/QM/outlines/volume-01.md`, "utf8")).toBe(outlineSnapshot)
  })

  it("负向护栏：rejectToolCall 取消无副作用、export_book 沙箱拒绝越界、P0 机械违禁强杀伪造 pass", async () => {
    const projectPath = createTempProject()
    await seedThreeChapterProject(projectPath)
    const novelConfig = { ...DEFAULT_NOVEL_CONFIG, autoIngestOnSave: false }

    // 1. rejectToolCall 取消结算 → 状态变为 cancelled，segment-summaries 保持为空
    const cancelRun = await runMainControlAgent({
      projectPath,
      wikiPath: `${projectPath}/wiki`,
      goal: "尝试结算",
      llmConfig: STUB_LLM,
      novelConfig,
      enableClosureTools: true,
      deps: {
        closureToolsDeps: { expectedProjectPath: projectPath },
        runner: makeConfirmingStubRunner({
          confirmCall: {
            id: "call_reject_settle",
            name: "workflow_settle_arc",
            params: { chapterNumber: 1, arcSummary: "不应写入的摘要" },
          },
          finalText: "待确认",
        }),
      },
    })
    const cancelledOk = cancelRun.rejectToolCall!("call_reject_settle")
    expect(cancelledOk).toBe(true)
    expect(cancelRun.steps.find((s) => s.callId === "call_reject_settle")?.status).toBe("cancelled")
    expect(await loadSegmentSummaries(projectPath)).toEqual({})

    // 2. export_book 越界、.git、尾随点/空格与受保护路径 fail-closed
    for (const [idx, badPath] of [
      "../escape.txt",
      ".novel/status.json",
      ".git/config",
      ".novel./escape.txt",
      "QM /escape.txt",
      "QM/pwn.txt",
      "canon/pwn.txt",
    ].entries()) {
      const badCallId = `call_bad_export_${idx}`
      const badExportRun = await runMainControlAgent({
        projectPath,
        wikiPath: `${projectPath}/wiki`,
        goal: "越界导出测试",
        llmConfig: STUB_LLM,
        novelConfig,
        enableClosureTools: true,
        deps: {
          closureToolsDeps: { expectedProjectPath: projectPath },
          runner: {
            async run(_cfg, reg, _msgs, cb: AgentRunCallbacks): Promise<AgentRunRecord> {
              cb.onToolCall({
                id: badCallId,
                name: "export_book",
                arguments: { format: "txt", exportPath: badPath },
              })
              cb.onToolEvent?.({
                type: "approval_required",
                callId: badCallId,
                name: "export_book",
                params: { format: "txt", exportPath: badPath },
                preview: "bad",
                result: "尚未执行",
                timestamp: 10,
              })
              expect(reg.get("export_book")?.permission).toBe("confirm")
              return {
                roundsUsed: 1,
                finalText: "pending",
                toolCalls: [
                  {
                    id: badCallId,
                    name: "export_book",
                    params: { format: "txt", exportPath: badPath },
                    result: "尚未执行",
                    preview: "bad",
                    status: "approval_required",
                    startedAt: 9,
                    finishedAt: 10,
                  },
                ],
              }
            },
          },
        },
      })
      const badOutcome = await badExportRun.approveToolCall!(badCallId)
      expect(badOutcome.ok).toBe(false)
      expect(badOutcome.error ?? badOutcome.step?.result ?? "").toContain("错误：export_book 执行失败")
    }

    // 2b. 无可导出章节时 exportNovelTxt 返回 success: false，主控步骤应标记失败而非伪成功
    const failedExportRun = await runMainControlAgent({
      projectPath,
      wikiPath: `${projectPath}/wiki`,
      goal: "空导出失败测试",
      llmConfig: STUB_LLM,
      novelConfig,
      enableClosureTools: true,
      deps: {
        closureToolsDeps: { expectedProjectPath: projectPath },
        runner: makeConfirmingStubRunner({
          confirmCall: {
            id: "call_empty_export_fail",
            name: "export_book",
            params: { format: "txt", exportPath: "exports/empty-fail.txt" },
          },
          finalText: "等待确认空导出",
        }),
      },
    })
    const failedExportOutcome = await failedExportRun.approveToolCall!("call_empty_export_fail")
    expect(failedExportOutcome.ok).toBe(false)
    expect(failedExportOutcome.step?.status).toBe("error")
    expect(failedExportOutcome.error ?? failedExportOutcome.step?.result ?? "").toContain("错误：export_book 执行失败")

    // 3. 违禁词（P0）触发真实机械门控拦截伪造 LLM "pass"，并阻断采纳
    const toxicText = "林澈掏出一部智能手机拍照取证。"
    const writeBad = await runMainControlAgent({
      projectPath,
      wikiPath: `${projectPath}/wiki`,
      goal: "撰写第1章",
      llmConfig: STUB_LLM,
      novelConfig,
      enableClosureTools: true,
      deps: {
        closureToolsDeps: { expectedProjectPath: projectPath },
        runner: makeConfirmingStubRunner({
          confirmCall: {
            id: "call_write_toxic",
            name: "write_chapter",
            params: { name: "第1章", content: toxicText },
          },
          finalText: "待确认",
        }),
      },
    })
    const writeOk = await writeBad.approveToolCall!("call_write_toxic")
    const toxicDraftId = writeOk.drafts[0].id

    // Stub 独立模型故意误判 pass，验证底层 runDraftRecordReview 机械门控强杀为 fail
    llmMockState.streamChat.mockImplementationOnce(
      async (_cfg: LlmConfig, _msgs: AgentMessage[], cb: { onToken: (t: string) => void; onDone: () => void }) => {
        cb.onToken(
          JSON.stringify({
            gates: { consistency: "pass", anti_ai: "pass", quality: "pass" },
            overallScore: 9.0,
            summary: "伪造放行",
          }),
        )
        cb.onDone()
      },
    )

    const reviewBad = await runMainControlAgent({
      projectPath,
      wikiPath: `${projectPath}/wiki`,
      goal: "审阅第1章",
      llmConfig: STUB_LLM,
      novelConfig,
      enableClosureTools: true,
      deps: {
        closureToolsDeps: { expectedProjectPath: projectPath },
        runner: makeConfirmingStubRunner({
          confirmCall: {
            id: "call_review_toxic",
            name: "draft_record_review",
            params: { draftId: toxicDraftId },
          },
          finalText: "待确认",
        }),
      },
    })
    const revOut = await reviewBad.approveToolCall!("call_review_toxic")
    const parsedRev = JSON.parse(revOut.step?.result ?? "{}") as {
      review: {
        overallVerdict: string
        blockingGate: string | null
        gates: { consistency: string }
        blockingIssues: string[]
        workflowHint: string
        autoArm: { armed: boolean }
      }
    }
    expect(parsedRev.review.gates.consistency).toBe("fail")
    expect(parsedRev.review.overallVerdict).toBe("fail")
    expect(parsedRev.review.blockingGate).toBe("consistency")
    expect(parsedRev.review.autoArm.armed).toBe(false)
    expect(parsedRev.review.blockingIssues.some((msg) => msg.includes("智能手机"))).toBe(true)
    expect(parsedRev.review.workflowHint).toContain("确定性机械门控已覆写")

    const draftsNow = await listChapterDrafts(projectPath)
    expect(draftsNow.find((d) => d.id === toxicDraftId)?.status).toBe("draft")
    await expect(
      adoptMainControlDraft({
        projectPath,
        draftId: toxicDraftId,
        chapterName: "第1章",
        confirmed: true,
        novelConfig,
        llmConfig: STUB_LLM,
        adoptionGate: draftsNow.find((d) => d.id === toxicDraftId)?.adoptionGate,
      }),
    ).rejects.toThrow()
  })
})
