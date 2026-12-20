import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ChatMessage, StreamCallbacks } from "@/lib/llm-client"
import type { LlmConfig, NovelConfig } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"
import type { DeepChapterDecisionGates } from "../chapter/deep-chapter-generation"

const llmMock = vi.hoisted(() => ({
  streamChat: vi.fn(),
}))

vi.mock("@/lib/llm-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-client")>()
  return {
    ...actual,
    streamChat: llmMock.streamChat,
  }
})

/**
 * 将真实临时文件系统挂载到 `@/commands/fs`，保持 `runMainControlAgent`、
 * `AgentRunner`、`ToolRegistry`、`executeAgentTool`、`run_chapter_workflow`、
 * `write_chapter`、`writeDraft`、`listChapterDrafts`、`adoptMainControlDraft`、
 * `acceptChapterDraft`、`acceptDraftAndIngest`、`markExternalDraftAcceptedInStatus`
 * 与 `finalizeAcceptedChapter` 全程真实执行（INT-P0-3 / INT-P0-4）。
 */
vi.mock("@/commands/fs", () => {
  const writeAtomic = async (filePath: string, contents: string) => {
    mkdirSync(dirname(filePath), { recursive: true })
    const tmpPath = `${filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
    writeFileSync(tmpPath, contents, "utf8")
    renameSync(tmpPath, filePath)
  }

  return {
    fileExists: async (filePath: string) => existsSync(filePath),
    createDirectory: async (dirPath: string) => {
      mkdirSync(dirPath, { recursive: true })
    },
    readFile: async (filePath: string) => readFileSync(filePath, "utf8"),
    readFileAsBase64: async (filePath: string) => ({
      base64: Buffer.from(readFileSync(filePath)).toString("base64"),
      mimeType: "text/markdown",
    }),
    writeFile: async (filePath: string, contents: string) => {
      mkdirSync(dirname(filePath), { recursive: true })
      writeFileSync(filePath, contents, "utf8")
    },
    writeFileAtomic: writeAtomic,
    writeFilesAtomic: async (batch: Array<[string, string]>, expectedContents?: Array<string | null>) => {
      if (expectedContents) {
        for (const [idx, [path]] of batch.entries()) {
          const current = existsSync(path) ? readFileSync(path, "utf8") : null
          if (current !== expectedContents[idx]) {
            throw new Error(`Batch target '${path}' changed before staging; left untouched`)
          }
        }
      }
      for (const [path, contents] of batch) {
        await writeAtomic(path, contents)
      }
    },
    deleteFile: async (filePath: string) => {
      if (existsSync(filePath)) unlinkSync(filePath)
    },
    listDirectory: async (dirPath: string): Promise<FileNode[]> => {
      if (!existsSync(dirPath)) return []
      return readdirSync(dirPath, { withFileTypes: true }).map((entry) => ({
        name: entry.name,
        path: `${dirPath.replace(/[\\/]+$/, "")}/${entry.name}`,
        is_dir: entry.isDirectory(),
      }))
    },
  }
})

import { resetApprovedToolCalls } from "@/lib/agent/tool-executor"
import { listChapterDrafts, writeDraft } from "@/lib/novel/chapter"
import { adoptMainControlDraft, loadNovelSessionStatus, runMainControlAgent } from "@/lib/novel/control-plane"

const createdDirs: string[] = []

function makeRealProjectDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "qmai-int-p0-mc-"))
  mkdirSync(join(dir, "wiki", "chapters"), { recursive: true })
  createdDirs.push(dir)
  return dir.replace(/\\/g, "/")
}

const LLM = {
  provider: "openai",
  model: "gpt-test",
  apiKey: "k-test",
  baseUrl: "",
  customEndpoint: "",
  ollamaUrl: "",
  maxContextSize: 120000,
} as unknown as LlmConfig

const NOVEL_CONFIG = {
  autoIngestOnSave: false,
  genre: "玄幻",
  chapterTargetChars: 3000,
} as unknown as NovelConfig

function passedDecisionGates(): DeepChapterDecisionGates {
  const gate = {
    status: "passed" as const,
    verdict: "pass" as const,
    findings: [],
    repair_suggestions: [],
    retry_count: 0,
  }
  return {
    consistency: gate,
    anti_ai: gate,
    quality: gate,
    overall: "pass",
  }
}

beforeEach(() => {
  resetApprovedToolCalls()
  llmMock.streamChat.mockReset()
})

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("INT-P0-3/4：主控 Agent 工作流草稿落盘、confirm 批准取消与真实采纳入库全闭环", () => {
  it("run_chapter_workflow（draftMode: true）真实写入 .qm-drafts/ 并经 adoptMainControlDraft 落盘正式章与 .novel 状态", async () => {
    const projectPath = makeRealProjectDir()
    const wikiPath = `${projectPath}/wiki`
    const body = "# 第4章 夜雨微澜\n\n青衫客立于石桥之上，雨水顺着檐角滑落，远处灯火明灭。"

    let turn = 0
    llmMock.streamChat.mockImplementation(
      async (_llm: unknown, _messages: ChatMessage[], cb: StreamCallbacks) => {
        if (turn === 0) {
          turn += 1
          cb.onToolCallDelta?.({
            index: 0,
            id: "call_wf_int_4",
            name: "run_chapter_workflow",
            arguments: JSON.stringify({ userRequest: "写第4章", chapterNumber: 4 }),
          })
          cb.onFinishReason?.("tool_calls")
          cb.onDone()
          return
        }
        cb.onToken("工作流已生成第4章草稿。")
        cb.onFinishReason?.("stop")
        cb.onDone()
      },
    )

    const out = await runMainControlAgent({
      projectPath,
      wikiPath,
      goal: "为第4章生成章节草稿",
      llmConfig: LLM,
      aiWorkflowMode: "standard",
      novelMode: true,
      gateIntent: "write_chapter",
      runDeepChapterGeneration: async (_input, callbacks) => {
        callbacks?.onFinalContent?.(body)
        return {
          finalContent: body,
          taskBrief: "第四章石桥初遇",
          draftContent: body,
          reviewResults: [],
          decisionGates: passedDecisionGates(),
          finalConsistencyReviewed: true,
          manualReviewRequired: false,
          retryCount: 0,
          partial: false,
          partialReason: null,
          status: "passed",
          verdict: "pass",
          findings: [],
          revised: false,
        }
      },
    })

    expect(out.ok).toBe(true)
    expect(out.drafts).toHaveLength(1)
    const draftId = out.drafts[0].id

    const diskDrafts = await listChapterDrafts(projectPath)
    expect(diskDrafts).toHaveLength(1)
    expect(diskDrafts[0].id).toBe(draftId)
    expect(diskDrafts[0].sourceConversationId).toBe("main-control:run_chapter_workflow")
    expect(diskDrafts[0].adoptionGate?.status).toBe("passed")
    expect(diskDrafts[0].content).toBe(body)

    const adoptOutcome = await adoptMainControlDraft({
      projectPath,
      draftId,
      chapterName: diskDrafts[0].chapterName,
      confirmed: true,
      novelConfig: NOVEL_CONFIG,
      llmConfig: LLM,
      expectedDraftContent: diskDrafts[0].content,
      adoptionGate: diskDrafts[0].adoptionGate,
    })

    expect(adoptOutcome.ingest).toBe("skipped-config")
    expect(existsSync(adoptOutcome.formalChapterPath)).toBe(true)
    expect(readFileSync(adoptOutcome.formalChapterPath, "utf8")).toContain("青衫客立于石桥之上")

    const draftsAfterAccept = await listChapterDrafts(projectPath)
    expect(draftsAfterAccept[0].status).toBe("saved")

    const sessionStatus = await loadNovelSessionStatus(projectPath)
    const externalEntry = sessionStatus?.external_draft_states?.[draftId]
    expect(externalEntry?.draft_status).toBe("accepted")
    expect(externalEntry?.chapter_number).toBe(4)

    const promotionsPath = `${projectPath}/.novel/promotions.json`
    expect(existsSync(promotionsPath)).toBe(true)
    expect(readFileSync(promotionsPath, "utf8")).toContain("formal-writeback")
  })

  it("write_chapter confirm 拦截：批准前零写盘，approveToolCall 后真实落盘；rejectToolCall 则保持 cancelled 且零写盘", async () => {
    const projectPath = makeRealProjectDir()
    const wikiPath = `${projectPath}/wiki`
    const content = "# 第5章 月下长街\n\n石板路在月光下泛起幽蓝微光。"

    let round = 0
    llmMock.streamChat.mockImplementation(
      async (_llm: unknown, _messages: ChatMessage[], cb: StreamCallbacks) => {
        if (round === 0) {
          round += 1
          cb.onToolCallDelta?.({
            index: 0,
            id: "call_wc_approve",
            name: "write_chapter",
            arguments: JSON.stringify({ name: "第5章", content }),
          })
          cb.onToolCallDelta?.({
            index: 1,
            id: "call_wc_reject",
            name: "write_chapter",
            arguments: JSON.stringify({ name: "第6章", content: "未批准草稿内容" }),
          })
          cb.onFinishReason?.("tool_calls")
          cb.onDone()
          return
        }
        cb.onToken("已生成第5章和第6章写盘确认预览。")
        cb.onFinishReason?.("stop")
        cb.onDone()
      },
    )

    const out = await runMainControlAgent({
      projectPath,
      wikiPath,
      goal: "整理并输出第5章",
      llmConfig: LLM,
      enabledToolNames: ["read_chapter", "write_chapter"],
    })

    // 未确认前：两步都处于 approval_required，物理磁盘 .qm-drafts/ 无任何文件
    expect(out.steps.map((s) => s.status)).toEqual(["approval_required", "approval_required"])
    expect(out.drafts).toEqual([])
    expect(await listChapterDrafts(projectPath)).toEqual([])

    // 拒绝第6章：变为 cancelled，仍零写盘
    expect(out.rejectToolCall?.("call_wc_reject", "无需写入第6章")).toBe(true)
    expect(out.steps.find((s) => s.callId === "call_wc_reject")?.status).toBe("cancelled")
    expect(await listChapterDrafts(projectPath)).toEqual([])

    // 批准第5章：真实写入 .qm-drafts/ 并把步骤转 done
    const approveRes = await out.approveToolCall?.("call_wc_approve")
    expect(approveRes?.ok).toBe(true)
    expect(approveRes?.approved).toBe(true)
    expect(approveRes?.step?.status).toBe("done")
    expect(approveRes?.drafts).toHaveLength(1)

    const savedDrafts = await listChapterDrafts(projectPath)
    expect(savedDrafts).toHaveLength(1)
    expect(savedDrafts[0].id).toBe(approveRes?.drafts[0].id)
    expect(savedDrafts[0].chapterName).toBe("第5章")
    expect(savedDrafts[0].content).toBe(content)
    // AI write_chapter 产物默认 unassessed（fail-closed：未经门控评审不得直接正式采纳）
    await expect(
      adoptMainControlDraft({
        projectPath,
        draftId: savedDrafts[0].id,
        chapterName: savedDrafts[0].chapterName,
        confirmed: true,
        novelConfig: NOVEL_CONFIG,
        llmConfig: LLM,
        expectedDraftContent: savedDrafts[0].content,
        adoptionGate: savedDrafts[0].adoptionGate,
      }),
    ).rejects.toThrow()
  })

  it("未过门控的非 passed AI 草稿无法绕过 adoptMainControlDraft 进入正式章", async () => {
    const projectPath = makeRealProjectDir()
    const draft = await writeDraft(projectPath, "第9章", "待审草稿", {
      sourceConversationId: "main-control:run_chapter_workflow",
      adoptionGate: "blocked",
    })

    await expect(
      adoptMainControlDraft({
        projectPath,
        draftId: draft.id,
        chapterName: draft.chapterName,
        confirmed: true,
        novelConfig: NOVEL_CONFIG,
        llmConfig: LLM,
        expectedDraftContent: draft.content,
        adoptionGate: draft.adoptionGate,
      }),
    ).rejects.toThrow()

    expect(readdirSync(join(projectPath, "wiki", "chapters"))).toEqual([])
  })
})
