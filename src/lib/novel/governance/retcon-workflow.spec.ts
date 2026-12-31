// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { EntityAliasStore } from "../canon/entity-alias-store"
import { computeCheckpointDigest } from "../pipeline/checkpoint-digest"
import {
  compileRetconPatchDispatchPlan,
  createRetconPlan,
  expandRetconTermsWithAliases,
  loadRetconPlans,
  resolveRetconTicket,
  type RetconWorkflowIoDeps,
} from "./retcon-workflow"

function createMemoryIo(aliasStore?: EntityAliasStore): {
  files: Map<string, string>
  deps: RetconWorkflowIoDeps
} {
  const files = new Map<string, string>()
  let tick = 0
  return {
    files,
    deps: {
      readFile: async (path) => {
        const val = files.get(path)
        if (val === undefined) {
          throw new Error(`ENOENT: no such file or directory, open '${path}'`)
        }
        return val
      },
      writeFileAtomic: async (path, contents) => {
        files.set(path, contents)
      },
      createDirectory: async () => {},
      loadEntityAliases: async () =>
        aliasStore ?? {
          version: 1,
          aliases: {
            青云宗: ["青云派", "青云门"],
            林渊: ["阿渊", "林师兄"],
          },
          lastUpdated: "2026-12-31T00:00:00Z",
        },
      now: () => `2026-12-31T01:00:0${tick++}Z`,
    },
  }
}

describe("retcon-workflow", () => {
  it("expands aliases bidirectionally from entity-aliases.json (canonical -> alias and alias -> canonical + siblings)", () => {
    const aliasStore: EntityAliasStore = {
      version: 1,
      aliases: {
        青云宗: ["青云派", "青云门"],
        天机阁: ["天机楼"],
      },
      lastUpdated: "",
    }

    expect(expandRetconTermsWithAliases("青云宗", aliasStore)).toEqual(["青云宗", "青云派", "青云门"])
    expect(expandRetconTermsWithAliases("青云派", aliasStore, ["旧青云山门"])).toEqual([
      "旧青云山门",
      "青云宗",
      "青云派",
      "青云门",
    ])
    expect(expandRetconTermsWithAliases("未登记实体", aliasStore)).toEqual(["未登记实体"])
  })

  it("creates persisted Retcon plan with exact line hits, context snippets, and expectedSha256", async () => {
    const projectPath = "C:/books/retcon-demo"
    const { files, deps } = createMemoryIo()

    const ch1 = "第一章 初入山门\n林渊遥望青云宗大殿。\n山风吹过石阶。"
    const ch2 = "第二章 密议\n长老冷哼：青云派向来不收外姓。\n无人应答。"
    const ch3 = "第三章 远行\n他在东海集市买了一壶浊酒。"

    const plan = await createRetconPlan(
      projectPath,
      {
        planId: "plan-sect-rename",
        title: "将青云宗统一更名为太虚宗",
        targetEntity: "青云派",
        oldFact: "主角出身青云宗",
        newFact: "主角出身太虚宗",
        replacementMap: {
          青云宗: "太虚宗",
          青云派: "太虚宗",
          青云门: "太虚宗",
        },
        canonSupersedeMeta: {
          oldEdgeIds: ["edge-001", "edge-002"],
          capChapter: 1,
          newEdges: [
            {
              id: "edge-new-001",
              source_id: "char:linyuan",
              target_id: "org:taixu",
              predicate: "belongs_to",
              edge_kind: "world_fact",
              valid_at: 1,
            },
          ],
          causedBy: "author-retcon-214",
        },
        chapters: [
          { chapterNumber: 1, filePath: "QM/chapters/ch001.md", content: ch1 },
          { chapterNumber: 2, filePath: "QM/chapters/ch002.md", content: ch2 },
          { chapterNumber: 3, filePath: "QM/chapters/ch003.md", content: ch3 },
        ],
      },
      deps,
    )

    expect(plan.planId).toBe("plan-sect-rename")
    expect(plan.status).toBe("open")
    expect(plan.expandedTerms).toEqual(["青云宗", "青云派", "青云门"])
    expect(plan.tickets).toHaveLength(2)

    const t1 = plan.tickets[0]!
    expect(t1.chapterNumber).toBe(1)
    expect(t1.expectedSha256).toBe(await computeCheckpointDigest(ch1))
    expect(t1.hits).toHaveLength(1)
    expect(t1.hits[0]?.lineNumber).toBe(2)
    expect(t1.hits[0]?.matchedTerm).toBe("青云宗")
    expect(t1.hits[0]?.contextSnippet).toBe(ch1)

    const t2 = plan.tickets[1]!
    expect(t2.chapterNumber).toBe(2)
    expect(t2.hits[0]?.lineNumber).toBe(2)
    expect(t2.hits[0]?.matchedTerm).toBe("青云派")

    expect(files.has(`C:/books/retcon-demo/.novel/retcon-plans.json`)).toBe(true)
    const loaded = await loadRetconPlans(projectPath, deps)
    expect(loaded.schemaVersion).toBe(1)
    expect(loaded.plans).toHaveLength(1)
    expect(loaded.plans[0]?.canonSupersedeMeta?.oldEdgeIds).toEqual(["edge-001", "edge-002"])
  })

  it("compiles chunked draft.patch dispatch plans, detects sha256 drift, and falls back to manualGuidance for duplicate/unmapped lines", async () => {
    const projectPath = "C:/books/retcon-patch"
    const { deps } = createMemoryIo()

    // 构造超过 25 行唯一命中（验证分片） + 2 行重复文本（不唯一降级人工）
    const uniqueLines = Array.from({ length: 27 }, (_, i) => `第${i + 1}段：青云宗弟子巡逻。`)
    const ch1 = [...uniqueLines, "重复行：青云宗。", "重复行：青云宗。"].join("\n")
    const ch2 = "未映射别名：青云门旧址。"
    const ch3 = "将被篡改章节：青云派。"

    const plan = await createRetconPlan(
      projectPath,
      {
        planId: "plan-chunk",
        title: "分片与漂移测试",
        targetEntity: "青云宗",
        oldFact: "青云宗",
        newFact: "太虚宗",
        replacementMap: { 青云宗: "太虚宗", 青云派: "太虚宗" },
        chapters: [
          { chapterNumber: 1, filePath: "QM/chapters/ch001.md", content: ch1 },
          { chapterNumber: 2, filePath: "QM/chapters/ch002.md", content: ch2 },
          { chapterNumber: 3, filePath: "QM/chapters/ch003.md", content: ch3 },
          { chapterNumber: 4, filePath: "QM/chapters/ch004.md", content: "缺少内容测试：青云宗。" },
        ],
      },
      deps,
    )

    const dispatch = await compileRetconPatchDispatchPlan(plan, {
      "QM/chapters/ch001.md": ch1,
      "QM/chapters/ch002.md": ch2,
      "QM/chapters/ch003.md": "已被他人改动：青云派。",
    })

    expect(dispatch.readyTicketCount).toBe(1)
    // 27 条 edit 按每片上限 25 分成 2 片（25 + 2）
    expect(dispatch.chunks).toHaveLength(2)
    expect(dispatch.chunks[0]?.edits).toHaveLength(25)
    expect(dispatch.chunks[0]?.totalChunks).toBe(2)
    expect(dispatch.chunks[1]?.edits).toHaveLength(2)
    expect(dispatch.chunks[1]?.chunkIndex).toBe(1)
    expect(dispatch.chunks[0]?.expectedSha256).toBe(plan.tickets[0]?.expectedSha256)
    expect(dispatch.chunks[0]?.edits[0]).toEqual({
      find: "第1段：青云宗弟子巡逻。",
      replace: "第1段：太虚宗弟子巡逻。",
    })

    // ch3 内容被改 -> staleTickets
    expect(dispatch.staleTickets).toEqual(["plan-chunk-ch0003"])

    // ch1 重复行 + ch2 无映射 + ch4 未提供正文 -> manualGuidance
    expect(dispatch.manualGuidance).toHaveLength(3)
    expect(dispatch.manualGuidance.find((m) => m.chapterNumber === 1)?.lineNumbers).toEqual([28, 29])
    expect(dispatch.manualGuidance.find((m) => m.chapterNumber === 2)?.lineNumbers).toEqual([1])
    expect(dispatch.manualGuidance.find((m) => m.chapterNumber === 4)?.reason).toContain("未提供章节正文")
  })

  it("updates ticket statuses and emits Draft-first canon.write(supersede_edges) payload only when all non-dismissed tickets are verified", async () => {
    const projectPath = "C:/books/retcon-resolve"
    const { deps } = createMemoryIo()

    const plan = await createRetconPlan(
      projectPath,
      {
        title: "状态流转测试",
        targetEntity: "青云宗",
        oldFact: "旧宗门",
        newFact: "新宗门",
        canonSupersedeMeta: {
          oldEdgeIds: ["old-edge-1"],
          capChapter: 2,
          causedBy: "retcon-test",
        },
        chapters: [
          { chapterNumber: 2, filePath: "QM/chapters/ch002.md", content: "青云宗山门" },
          { chapterNumber: 5, filePath: "QM/chapters/ch005.md", content: "青云派弟子" },
          { chapterNumber: 8, filePath: "QM/chapters/ch008.md", content: "青云门传人" },
        ],
      },
      deps,
    )

    const [t1, t2, t3] = plan.tickets
    const r1 = await resolveRetconTicket(
      projectPath,
      {
        planId: plan.planId,
        ticketId: t1!.ticketId,
        status: "patched",
        resolutionNote: "已提交草稿补丁",
      },
      deps,
    )
    expect(r1.readyForCanonSupersede).toBe(false)
    expect(r1.canonSupersedePayload).toBeNull()
    expect(r1.plan.status).toBe("open")

    const r2 = await resolveRetconTicket(
      projectPath,
      {
        planId: plan.planId,
        ticketId: t2!.ticketId,
        status: "dismissed",
        resolutionNote: "人物口误保留旧称",
      },
      deps,
    )
    expect(r2.readyForCanonSupersede).toBe(false)

    const r3 = await resolveRetconTicket(
      projectPath,
      {
        planId: plan.planId,
        ticketId: t1!.ticketId,
        status: "verified",
        updatedSha256: "A".repeat(64),
      },
      deps,
    )
    expect(r3.ticket.expectedSha256).toBe("a".repeat(64))
    expect(r3.readyForCanonSupersede).toBe(false)

    const r4 = await resolveRetconTicket(
      projectPath,
      {
        planId: plan.planId,
        ticketId: t3!.ticketId,
        status: "verified",
      },
      deps,
    )
    expect(r4.readyForCanonSupersede).toBe(true)
    expect(r4.plan.status).toBe("ready_for_canon_supersede")
    expect(r4.canonSupersedePayload).toEqual({
      action: "canon.write",
      operation: "supersede_edges",
      draftFirstOnly: true,
      planId: plan.planId,
      verifiedTicketIds: [t1!.ticketId, t3!.ticketId],
      request: {
        old_edge_ids: ["old-edge-1"],
        cap_chapter: 2,
        new_edges: [],
        caused_by: "retcon-test",
      },
    })
  })

  it("marks plan completed when all tickets are dismissed (no false canon supersede) and validates error paths", async () => {
    const projectPath = "C:/books/retcon-errors"
    const { files, deps } = createMemoryIo()

    expect((await loadRetconPlans(projectPath, deps)).plans).toEqual([])

    await expect(
      createRetconPlan(projectPath, { title: "t", targetEntity: " ", oldFact: "a", newFact: "b" }, deps),
    ).rejects.toThrow("targetEntity 不能为空")
    await expect(
      createRetconPlan(projectPath, { title: " ", targetEntity: "x", oldFact: "a", newFact: "b" }, deps),
    ).rejects.toThrow("title 不能为空")

    const single = await createRetconPlan(
      projectPath,
      {
        planId: "plan-dismiss",
        title: "全部忽略测试",
        targetEntity: "青云宗",
        oldFact: "旧",
        newFact: "新",
        chapters: [{ chapterNumber: 1, filePath: "QM/chapters/ch001.md", content: "青云宗" }],
      },
      deps,
    )

    const dismissed = await resolveRetconTicket(
      projectPath,
      { planId: "plan-dismiss", ticketId: single.tickets[0]!.ticketId, status: "dismissed" },
      deps,
    )
    expect(dismissed.readyForCanonSupersede).toBe(false)
    expect(dismissed.canonSupersedePayload).toBeNull()
    expect(dismissed.plan.status).toBe("completed")

    await expect(
      resolveRetconTicket(projectPath, { planId: "missing", ticketId: "t", status: "verified" }, deps),
    ).rejects.toThrow("未找到 Retcon 计划")

    await expect(
      resolveRetconTicket(projectPath, { planId: "plan-dismiss", ticketId: "missing", status: "verified" }, deps),
    ).rejects.toThrow("未找到工单")

    // fail-closed 损坏 JSON / 非法结构 / 非 ENOENT I/O
    files.set(`C:/books/retcon-errors/.novel/retcon-plans.json`, "{bad")
    await expect(loadRetconPlans(projectPath, deps)).rejects.toThrow("损坏")

    files.set(`C:/books/retcon-errors/.novel/retcon-plans.json`, JSON.stringify({ plans: "bad" }))
    await expect(loadRetconPlans(projectPath, deps)).rejects.toThrow("缺少有效的 plans 数组")

    await expect(
      loadRetconPlans(projectPath, {
        readFile: async () => {
          throw new Error("EPERM: operation not permitted")
        },
      }),
    ).rejects.toThrow("EPERM")
  })

  it("covers default chapter discovery, default clock, malformed stored items normalization, and default canon supersede meta", async () => {
    const projectPath = "C:/books/retcon-defaults"
    const { files, deps } = createMemoryIo()
    files.set("C:/books/retcon-defaults/QM/chapters/ch003.md", "青云宗山门大开。")
    files.set("C:/books/retcon-defaults/QM/chapters/prologue.md", "序章提到青云派旧事。")

    const plan = await createRetconPlan(
      projectPath,
      {
        title: "自动扫描章节",
        targetEntity: "青云宗",
        oldFact: "旧",
        newFact: "新",
        replacementMap: { 青云宗: "太虚宗" },
      },
      {
        readFile: deps.readFile,
        writeFileAtomic: deps.writeFileAtomic,
        createDirectory: deps.createDirectory,
        loadEntityAliases: deps.loadEntityAliases,
        discoverChapterFiles: async () => [
          { name: "ch003.md", path: "C:/books/retcon-defaults/QM/chapters/ch003.md", dirPriority: 0, byName: 3 },
          { name: "prologue.md", path: "C:/books/retcon-defaults/QM/chapters/prologue.md", dirPriority: 0, byName: null },
        ],
      },
    )
    expect(plan.tickets).toHaveLength(2)

    // 先验证工单 -> 再编译补丁跳过已 verified 工单
    const res1 = await resolveRetconTicket(
      projectPath,
      { planId: plan.planId, ticketId: plan.tickets[0]!.ticketId, status: "verified" },
      deps,
    )
    const dispatchAfterVerified = await compileRetconPatchDispatchPlan(res1.plan, {
      [plan.tickets[0]!.filePath]: "青云宗山门大开。",
      [plan.tickets[1]!.filePath]: "序章提到青云派旧事。",
    })
    expect(dispatchAfterVerified.readyTicketCount).toBe(0)
    expect(dispatchAfterVerified.manualGuidance).toHaveLength(1)

    // 无 canonSupersedeMeta 时按受影响最小章号自动推导 cap_chapter 与 caused_by
    const res2 = await resolveRetconTicket(
      projectPath,
      { planId: plan.planId, ticketId: plan.tickets[1]!.ticketId, status: "verified" },
      deps,
    )
    expect(res2.readyForCanonSupersede).toBe(true)
    expect(res2.canonSupersedePayload?.request).toEqual({
      old_edge_ids: [],
      cap_chapter: 3,
      new_edges: [],
      caused_by: `retcon:${plan.planId}`,
    })

    // 非法工单状态抛错
    await expect(
      resolveRetconTicket(
        projectPath,
        { planId: plan.planId, ticketId: plan.tickets[0]!.ticketId, status: "invalid" as unknown as "pending" },
        deps,
      ),
    ).rejects.toThrow("非法工单状态")

    // 存储中含脏计划/脏工单/脏命中时规范化跳过非法项而不崩溃
    files.set(
      `C:/books/retcon-defaults/.novel/retcon-plans.json`,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: 123,
        plans: [
          null,
          { planId: "", title: "bad" },
          {
            planId: "p-clean",
            title: "正常计划",
            targetEntity: "甲",
            expandedTerms: ["甲", 99, ""],
            oldFact: "a",
            newFact: "b",
            status: "unknown_status",
            canonSupersedeMeta: { oldEdgeIds: ["e1"], capChapter: 0 },
            tickets: [
              null,
              { ticketId: "", chapterNumber: 1 },
              {
                ticketId: "t-ok",
                chapterNumber: 2,
                filePath: "QM/chapters/ch002.md",
                expectedSha256: "B".repeat(64),
                matchedTerms: ["甲"],
                status: "weird",
                resolutionNote: "备注",
                hits: [null, { lineNumber: 0 }, { lineNumber: 3, matchedTerm: "甲", lineText: "甲", contextSnippet: "甲" }],
              },
            ],
          },
        ],
      }),
    )
    const normalized = await loadRetconPlans(projectPath, deps)
    expect(normalized.plans).toHaveLength(1)
    expect(normalized.plans[0]?.status).toBe("open")
    expect(normalized.plans[0]?.canonSupersedeMeta).toBeUndefined()
    expect(normalized.plans[0]?.tickets).toHaveLength(1)
    expect(normalized.plans[0]?.tickets[0]?.status).toBe("pending")
    expect(normalized.plans[0]?.tickets[0]?.hits).toHaveLength(1)
  })
})
