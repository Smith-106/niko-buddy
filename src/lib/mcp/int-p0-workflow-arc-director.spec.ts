// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * int-p0-workflow-arc-director.spec.ts — INT-P0-5 / INT-P0-6 真盘非 Mock 集成测试（TASK-003）。
 *
 * 将 `@/commands/fs` 挂载至真实 OS 临时目录，不 Mock 任何核心业务逻辑，端到端验证：
 *  1. 单章/未闭合部分大纲下 `workflow.next` 不误判卷末，第 1/3 章正常推进至下一章；
 *  2. 真实卷末经 `workflow.next` -> `workflow.settle_arc`（落盘 `.novel/status.json` 与 `.novel/segment-summaries.json`）
 *     打破 `arc_settlement_completed` 零写者死锁，推进至后续卷或 `bookCompleted=true` 完本终态；
 *  3. 旧版扁平 `.novel/director-pipeline.json` 经 `loadDirectorPersisted` 无损迁移，
 *     `persistDirectorState` 统一经 `director-pipeline-store` 以 `{ fileVersion: 1, state, ideaInput }` 写盘；
 *  4. 老项目缺少 `.novel/status.json` 时 `setCanonMigrationMode(..., { createIfMissing: true })` 正常晋升 `canon_migration="dual"`；
 *  5. 对齐 Rust `create_project_impl::bootstrap_novel_status` 产出的 `.novel/status.json` 结构通过 `loadNovelSessionStatus`（Zod 护栏）。
 */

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
import { afterEach, describe, expect, it, vi } from "vitest"
import type { FileNode } from "@/types/wiki"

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
    writeFile: async (filePath: string, contents: string) => {
      mkdirSync(dirname(filePath), { recursive: true })
      writeFileSync(filePath, contents, "utf8")
    },
    writeFileAtomic: writeAtomic,
    writeFilesAtomic: async (
      batch: Array<[string, string]>,
      expectedContents?: Array<string | null>,
    ) => {
      if (expectedContents) {
        for (const [idx, [filePath]] of batch.entries()) {
          const current = existsSync(filePath) ? readFileSync(filePath, "utf8") : null
          if (current !== expectedContents[idx]) {
            throw new Error(`Batch target '${filePath}' changed before staging; left untouched`)
          }
        }
      }
      for (const [filePath, contents] of batch) {
        await writeAtomic(filePath, contents)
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

vi.mock("@/lib/search", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/search")>()
  const walkMarkdown = (dir: string, acc: Array<{ path: string; title: string; score: number }>): void => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walkMarkdown(full, acc)
      } else if (entry.name.endsWith(".md")) {
        acc.push({
          path: full.replace(/\\/g, "/"),
          title: entry.name,
          score: 1,
        })
      }
    }
  }
  return {
    ...actual,
    searchWiki: async (projectPath: string) => {
      const hits: Array<{ path: string; title: string; score: number }> = []
      walkMarkdown(join(projectPath, "QM"), hits)
      walkMarkdown(join(projectPath, "wiki"), hits)
      return hits
    },
  }
})

import { saveWorldBlueprint } from "@/lib/novel/canon"
import { loadSegmentSummaries } from "@/lib/novel/context"
import { loadNovelSessionStatus, setCanonMigrationMode } from "@/lib/novel/control-plane"
import { createDirectorPipeline, loadDirectorPersisted, persistDirectorState, saveDirectorPersisted, saveOutlineModel, type OutlineModel, type OutlineModelChapter } from "@/lib/novel/director"
import { runWorkflowNext, runWorkflowSettleArc } from "./workflow-draft-tools"

const createdDirs: string[] = []

function createTempProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "qmai-int-p0-arc-dir-"))
  mkdirSync(join(dir, "wiki", "chapters"), { recursive: true })
  mkdirSync(join(dir, "QM", "outlines"), { recursive: true })
  mkdirSync(join(dir, "QM", "entities", "characters"), { recursive: true })
  mkdirSync(join(dir, ".novel", "snapshots"), { recursive: true })
  createdDirs.push(dir)
  return dir.replace(/\\/g, "/")
}

function makeOutlineChapter(volume: number, chapter: number, arc = "入局"): OutlineModelChapter {
  return {
    id: `v${String(volume).padStart(2, "0")}c${String(chapter).padStart(3, "0")}`,
    volume,
    chapter,
    title: `第${chapter}章`,
    pov: "林澈",
    arc,
    entities: ["林澈"],
    foreshadow: { plant: [], payoff: [] },
    constraints: [],
    prose: { goal: `推进第${chapter}章`, scenes: ["主场景"], emotion: "紧凑" },
    updatedAt: "2026-11-30T00:00:00.000Z",
  }
}

async function seedReadyFoundation(projectPath: string): Promise<void> {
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
      title: "长夜行舟",
      genre: "悬疑奇幻",
      coreConflict: "主角追查失踪兄长与古钟秘密",
    },
  })
  await saveWorldBlueprint(projectPath, {
    version: "1.0",
    worldType: "悬疑奇幻",
    layers: {
      axioms: ["子夜禁钟鸣响则暗渠涨潮"],
      background: ["九城水网以盐引运道为脉"],
      geography: ["雾港", "九城暗渠"],
      cultures: ["巡河司夜行规约"],
      conflicts: ["巡河司与私盐帮围绕古钟归属暗斗"],
      factions: ["巡河司", "盐帮"],
    },
    crossRefs: [],
  })
  writeFileSync(
    join(projectPath, "QM", "entities", "characters", "protagonist.md"),
    "---\ntype: character\nname: 林澈\nrole: protagonist\n---\n主角设定\n",
    "utf8",
  )
}

function writeFormalChapter(projectPath: string, chapterNumber: number): void {
  const fileName = `chapter-${String(chapterNumber).padStart(3, "0")}.md`
  writeFileSync(
    join(projectPath, "wiki", "chapters", fileName),
    `---\nchapter_status: final\nchapter_number: ${chapterNumber}\n---\n\n第${chapterNumber}章正文。\n`,
    "utf8",
  )
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("INT-P0-5 / INT-P0-6：workflow.next / workflow.settle_arc / director-store / status bootstrap 真实文件系统集成", () => {
  it("INT-P0-5a/b: 仅有第 1 章单章大纲或未抵达 chapterRangeEnd 的部分大纲时，不触发卷末死锁", async () => {
    const projectPath = createTempProject()
    await seedReadyFoundation(projectPath)
    writeFormalChapter(projectPath, 1)

    const singleChapterOutline: OutlineModel = {
      schemaVersion: 2,
      updatedAt: "2026-11-30T00:00:00.000Z",
      volumes: [
        {
          number: 1,
          title: "第一卷 雾港",
          arc: "开篇",
          chapters: [makeOutlineChapter(1, 1, "开篇")],
        },
      ],
    }
    await saveOutlineModel(projectPath, singleChapterOutline)

    const resAfterCh1 = await runWorkflowNext(projectPath)
    expect(resAfterCh1.controlState.arcBoundary).toBeUndefined()
    expect(resAfterCh1.instruction.action).not.toBe("arc_transition")
    expect(resAfterCh1.targetChapter).toBe(2)

    // 扩展为第1..3章部分大纲 + 真实卷元数据声明 chapter_range_end: 10，写完第3章不应提前卷末死锁
    writeFormalChapter(projectPath, 2)
    writeFormalChapter(projectPath, 3)
    writeFileSync(
      join(projectPath, "QM", "outlines", "volume-01.md"),
      "---\ntype: volume\nvolume_number: 1\ntitle: 第一卷 雾港\nchapter_range_start: 1\nchapter_range_end: 10\n---\n\n卷一规划\n",
      "utf8",
    )
    await saveOutlineModel(projectPath, {
      schemaVersion: 2,
      updatedAt: "2026-11-30T00:00:00.000Z",
      volumes: [
        {
          number: 1,
          title: "第一卷 雾港",
          arc: "开篇",
          chapters: [1, 2, 3].map((ch) => makeOutlineChapter(1, ch, "开篇")),
        },
      ],
    })

    const resAfterCh3 = await runWorkflowNext(projectPath)
    expect(resAfterCh3.controlState.arcBoundary).toBeUndefined()
    expect(resAfterCh3.instruction.action).not.toBe("arc_transition")
    expect(resAfterCh3.targetChapter).toBe(4)
  })

  it("INT-P0-5c: 到达真实卷末后，workflow.settle_arc 原子落盘并解除死锁推进新卷或完本终态", async () => {
    const projectPath = createTempProject()
    await seedReadyFoundation(projectPath)
    for (let ch = 1; ch <= 10; ch += 1) {
      writeFormalChapter(projectPath, ch)
    }
    writeFileSync(
      join(projectPath, "QM", "outlines", "volume-01.md"),
      "---\ntype: volume\nvolume_number: 1\ntitle: 第一卷 雾港\nchapter_range_start: 1\nchapter_range_end: 10\n---\n",
      "utf8",
    )
    await saveOutlineModel(projectPath, {
      schemaVersion: 2,
      updatedAt: "2026-11-30T00:00:00.000Z",
      volumes: [
        {
          number: 1,
          title: "第一卷 雾港",
          arc: "入局",
          chapters: Array.from({ length: 10 }, (_, i) => makeOutlineChapter(1, i + 1, "入局")),
        },
      ],
    })

    // 1. 抵达第 10 章卷末 → 路由 arc_review 并推荐 workflow.settle_arc
    const step1 = await runWorkflowNext(projectPath)
    expect(step1.instruction.action).toBe("arc_transition")
    expect(step1.instruction.arcStep).toBe("arc_review")
    expect(step1.recommendedTools).toContain("workflow.settle_arc")

    // 2. 调用真实 workflow.settle_arc 完成 arc_review → 下一步推进到 arc_summary
    await runWorkflowSettleArc(projectPath, {
      chapterNumber: 10,
      volumeNumber: 1,
      arcReview: true,
      arcReviewNotes: "第1-10章伏笔回收完整",
    })
    const step2 = await runWorkflowNext(projectPath)
    expect(step2.instruction.action).toBe("arc_transition")
    expect(step2.instruction.arcStep).toBe("arc_summary")

    // 3. 调用真实 workflow.settle_arc 写入 arcSummary + volumeSummary → 落盘 segment-summaries.json 与 status.json
    await runWorkflowSettleArc(projectPath, {
      chapterNumber: 10,
      volumeNumber: 1,
      arcLabel: "入局",
      arcSummary: "第1-10章弧摘要：雾港查案闭环",
      volumeSummary: "第一卷卷总结：破除水网迷案",
    })
    const summariesOnDisk = await loadSegmentSummaries(projectPath)
    expect(summariesOnDisk["chapter:10"]).toBe("第1-10章弧摘要：雾港查案闭环")
    expect(summariesOnDisk["volume:1"]).toBe("第一卷卷总结：破除水网迷案")

    const statusAfterVolSummary = await loadNovelSessionStatus(projectPath)
    expect(statusAfterVolSummary?.arc_settlement_completed?.["chapter:10"]).toMatchObject({
      arc_review: true,
      arc_summary: true,
      volume_summary: true,
    })

    // 此时尚未新增第 2 卷大纲 → 路由 new_volume（architect）
    const step3 = await runWorkflowNext(projectPath)
    expect(step3.instruction.action).toBe("arc_transition")
    expect(step3.instruction.arcStep).toBe("new_volume")
    expect(step3.recommendedProfile).toBe("architect")

    // 4. 在大纲模型补充第 2 卷后，不再卡死在 arc_transition，顺畅进入第 11 章写作准备
    await saveOutlineModel(projectPath, {
      schemaVersion: 2,
      updatedAt: "2026-11-30T00:00:00.000Z",
      volumes: [
        {
          number: 1,
          title: "第一卷 雾港",
          arc: "入局",
          chapters: Array.from({ length: 10 }, (_, i) => makeOutlineChapter(1, i + 1, "入局")),
        },
        {
          number: 2,
          title: "第二卷 暗潮",
          arc: "破局",
          chapters: [makeOutlineChapter(2, 11, "破局"), makeOutlineChapter(2, 12, "破局")],
        },
      ],
    })
    const step4 = await runWorkflowNext(projectPath)
    expect(step4.instruction.action).not.toBe("arc_transition")
    expect(step4.targetChapter).toBe(11)

    // 5. 提交 bookCompleted=true 后，workflow.next 稳定收敛为 phase="complete" + action="halt"
    await runWorkflowSettleArc(projectPath, {
      bookCompleted: true,
      endingAnswered: true,
      characterFatesClear: true,
    })
    const completedStatus = await loadNovelSessionStatus(projectPath)
    expect(completedStatus?.book_completed).toBe(true)

    const finalNext = await runWorkflowNext(projectPath)
    expect(finalNext.controlState.phase).toBe("complete")
    expect(finalNext.instruction.action).toBe("halt")
  })

  it("INT-P0-6a: 兼容迁移旧版扁平 director-pipeline.json，并用包装格式统一落盘", async () => {
    const projectPath = createTempProject()
    const legacyFlatState = {
      ...createDirectorPipeline(),
      currentPhase: "outline" as const,
      statuses: {
        idea: "done" as const,
        world: "done" as const,
        character: "done" as const,
        outline: "running" as const,
        chapters: "locked" as const,
      },
    }
    writeFileSync(
      join(projectPath, ".novel", "director-pipeline.json"),
      JSON.stringify(legacyFlatState, null, 2),
      "utf8",
    )

    const loaded = await loadDirectorPersisted(projectPath)
    expect(loaded.fileVersion).toBe(1)
    expect(loaded.state.currentPhase).toBe("outline")
    expect(loaded.state.statuses.character).toBe("done")

    await persistDirectorState(
      projectPath,
      {
        ...loaded.state,
        currentPhase: "chapters",
        statuses: { ...loaded.state.statuses, outline: "done", chapters: "running" },
      },
      { title: "暗夜航路", genre: "科幻", coreConflict: "跨星系逃亡" },
    )

    const raw = JSON.parse(
      readFileSync(join(projectPath, ".novel", "director-pipeline.json"), "utf8"),
    ) as {
      fileVersion?: number
      state?: { currentPhase?: string; statuses?: Record<string, string> }
      ideaInput?: { title?: string; genre?: string; coreConflict?: string }
    }
    expect(raw.fileVersion).toBe(1)
    expect(raw.state?.currentPhase).toBe("chapters")
    expect(raw.state?.statuses?.outline).toBe("done")
    expect(raw.ideaInput).toEqual({
      title: "暗夜航路",
      genre: "科幻",
      coreConflict: "跨星系逃亡",
    })
  })

  it("INT-P0-6b: 创项基线 status.json 通过 Zod 校验且老项目 Ch2+ 可无死锁自动晋升 canon_migration=dual", async () => {
    // 1. 验证 Rust bootstrap_novel_status 契约与 novelSessionStatusLoadSchema 严格兼容（无 project_path / 无 idle）
    const bootstrapProject = createTempProject()
    const nowIso = "2026-11-30T00:00:00.000Z"
    const bootstrapJson = {
      schema_version: "1",
      session_id: "ns-1764460800000-bootstrap",
      created_at: nowIso,
      updated_at: nowIso,
      status: "completed",
      active_step_index: null,
      current_task: {
        conversation_id: "project-bootstrap",
        user_request: "project initialization",
        checkpoint_stage: "completed",
        status: "completed",
      },
      draft: {
        draft_id: "",
        file_path: "",
        draft_status: "pending",
        content: "",
        review_results: [],
        created_at: nowIso,
        updated_at: nowIso,
      },
      decision_gates: {
        consistency: { status: "pending", verdict: "pending", findings: [], repair_suggestions: [], retry_count: 0 },
        anti_ai: { status: "pending", verdict: "pending", findings: [], repair_suggestions: [], retry_count: 0 },
        quality: { status: "pending", verdict: "pending", findings: [], repair_suggestions: [], retry_count: 0 },
        overall: "pending",
      },
      evidence_refs: [],
      canon_migration: "dual",
    }
    writeFileSync(
      join(bootstrapProject, ".novel", "status.json"),
      JSON.stringify(bootstrapJson, null, 2),
      "utf8",
    )

    const loadedBootstrap = await loadNovelSessionStatus(bootstrapProject)
    expect(loadedBootstrap).not.toBeNull()
    expect(loadedBootstrap?.status).toBe("completed")
    expect(loadedBootstrap?.draft.draft_status).toBe("pending")
    expect(loadedBootstrap?.canon_migration).toBe("dual")
    expect((loadedBootstrap as unknown as Record<string, unknown>)?.project_path).toBeUndefined()
    // 确认未因损坏落出 .corrupt-* 备份文件
    const corruptFiles = readdirSync(join(bootstrapProject, ".novel")).filter((f) =>
      f.startsWith("status.corrupt-"),
    )
    expect(corruptFiles).toEqual([])

    // 2. 老项目无 .novel/status.json 时传入 createIfMissing: true 成功建立 canon_migration="dual"
    const legacyProject = createTempProject()
    expect(existsSync(join(legacyProject, ".novel", "status.json"))).toBe(false)
    const promoted = await setCanonMigrationMode(legacyProject, "dual", {
      onlyIfUnset: true,
      createIfMissing: true,
      now: nowIso,
    })
    expect(promoted?.canon_migration).toBe("dual")
    const verifiedLegacy = await loadNovelSessionStatus(legacyProject)
    expect(verifiedLegacy?.canon_migration).toBe("dual")
    expect(verifiedLegacy?.draft.draft_status).toBe("pending")
  })
})
