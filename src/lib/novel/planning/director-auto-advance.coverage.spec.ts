// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { DirectorSnapshot } from "./director-orchestrator"
import { createDirectorPipeline, type DirectorPipelineState } from "./director-pipeline"
import type { DirectorIdeaInput, DirectorPersistedFile } from "./director-pipeline-store"
import type { LlmConfig } from "@/types/app-config"
import type { WorldBlueprintSeed } from "./world-blueprint"

const mocks = vi.hoisted(() => ({
  loadDirectorPersisted: vi.fn<() => Promise<DirectorPersistedFile | null>>(async () => null),
  saveDirectorPersisted: vi.fn<
    (projectPath: string, data: DirectorPersistedFile) => Promise<void>
  >(async () => {}),
  upsertCanonEntities: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
  readFile: vi.fn(async () => ""),
  writeFileAtomic: vi.fn(async () => {}),
  createDirectory: vi.fn(async () => {}),
  fileExists: vi.fn(async () => false),
  listDirectory: vi.fn(async () => []),
}))

vi.mock("./director-pipeline-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./director-pipeline-store")>()
  return {
    ...actual,
    loadDirectorPersisted: mocks.loadDirectorPersisted,
    saveDirectorPersisted: mocks.saveDirectorPersisted,
  }
})

vi.mock("../canon/canon-dual-write", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../canon/canon-dual-write")>()
  return {
    ...actual,
    upsertCanonEntities: mocks.upsertCanonEntities,
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: mocks.readFile,
    writeFileAtomic: mocks.writeFileAtomic,
    createDirectory: mocks.createDirectory,
    fileExists: mocks.fileExists,
    listDirectory: mocks.listDirectory,
  }
})

import {
  advanceDirectorAutomatically,
  persistDirectorState,
  persistStageArtifacts,
} from "./director-auto-advance"

beforeEach(() => {
  vi.clearAllMocks()
  mocks.loadDirectorPersisted.mockResolvedValue(null)
  mocks.saveDirectorPersisted.mockResolvedValue(undefined)
  mocks.upsertCanonEntities.mockResolvedValue(undefined)
  mocks.readFile.mockResolvedValue("")
  mocks.writeFileAtomic.mockResolvedValue(undefined)
  mocks.createDirectory.mockResolvedValue(undefined)
  mocks.fileExists.mockResolvedValue(false)
  mocks.listDirectory.mockResolvedValue([])
})

describe("director-auto-advance (Wave 30 branch coverage)", () => {
  it("persistStageArtifacts(character) 覆盖缺省 role/flaw/desire、空名跳过与全字段实体", async () => {
    await persistStageArtifacts("/proj", "character", {
      characters: [
        { name: "   ", role: "", flaw: "", desire: "" },
        { name: "林澈", role: "   ", flaw: "  ", desire: "" },
        { name: "苏璃", role: "女配", flaw: "多疑", desire: "查清真相" },
      ],
    })

    expect(mocks.upsertCanonEntities).toHaveBeenCalledTimes(1)
    const passedEntities = mocks.upsertCanonEntities.mock.calls[0]?.[1] as Array<
      Record<string, unknown>
    >
    expect(passedEntities).toHaveLength(2)
    expect(passedEntities[0]).toEqual({
      id: "character:林澈",
      type: "character",
      canonical_name: "林澈",
      first_seen_chapter: 0,
    })
    expect(passedEntities[1]).toEqual({
      id: "character:苏璃",
      type: "character",
      canonical_name: "苏璃",
      first_seen_chapter: 0,
      wish: ["查清真相"],
      significant_details: ["女配", "缺陷：多疑"],
    })

    // 全部角色名为空白 -> entities.length === 0，不调用 upsertCanonEntities (L160 false)
    mocks.upsertCanonEntities.mockClear()
    await persistStageArtifacts("/proj", "character", {
      characters: [{ name: "  ", role: "", flaw: "", desire: "" }],
    })
    expect(mocks.upsertCanonEntities).not.toHaveBeenCalled()
  })

  it("persistDirectorState 覆盖 ideaInput 显式提供、缺省沿用 existing 与回退 EMPTY_IDEA_INPUT 全分支", async () => {
    const state = createDirectorPipeline()

    // 1) ideaInput 缺失且 existing 存在 -> 沿用 existing.ideaInput
    mocks.loadDirectorPersisted.mockResolvedValueOnce({
      fileVersion: 1,
      state,
      ideaInput: { title: "旧书名", genre: "悬疑", coreConflict: "旧冲突" },
    })
    await persistDirectorState("/proj", state)
    expect(mocks.saveDirectorPersisted.mock.calls[0]?.[1].ideaInput).toEqual({
      title: "旧书名",
      genre: "悬疑",
      coreConflict: "旧冲突",
    })

    // 2) ideaInput 全空白且 existing 为 null -> 回退 EMPTY_IDEA_INPUT
    mocks.loadDirectorPersisted.mockResolvedValueOnce(null)
    await persistDirectorState("/proj", state, {
      title: "   ",
      genre: " ",
      coreConflict: "\t",
    })
    expect(mocks.saveDirectorPersisted.mock.calls[1]?.[1].ideaInput).toEqual({
      title: "",
      genre: "",
      coreConflict: "",
    })

    // 3) DEF-W2-016: loadDirectorPersisted 抛错（损坏/I/O）时 fail-closed 透传，绝不覆盖磁盘状态
    mocks.loadDirectorPersisted.mockRejectedValueOnce(new Error("EACCES: denied"))
    const fullIdea: DirectorIdeaInput = {
      title: "新书名",
      genre: "奇幻",
      coreConflict: "新冲突",
    }
    await expect(persistDirectorState("/proj", state, fullIdea)).rejects.toThrow(/EACCES/)
    expect(mocks.saveDirectorPersisted).toHaveBeenCalledTimes(2)
  })

  it("advanceDirectorAutomatically(world) 覆盖 effectiveIdea -> storedIdea -> 空串 三级回退", async () => {
    const base = createDirectorPipeline()
    const worldState: DirectorPipelineState = {
      ...base,
      currentPhase: "world",
      statuses: { ...base.statuses, idea: "done", world: "running" },
    }
    const incompleteSnap = {
      ideaReady: true,
      worldComplete: false,
      characterCount: 0,
      outlineReady: false,
      firstChapterReady: false,
    } as unknown as DirectorSnapshot
    const completeSnap = { ...incompleteSnap, worldComplete: true } as unknown as DirectorSnapshot

    const derivedSeeds: Array<WorldBlueprintSeed | undefined> = []
    const deriveWorld = vi.fn(
      async (_pp: string, _wt: string, seed?: WorldBlueprintSeed) => {
        derivedSeeds.push(seed)
      },
    )

    // 1) effectiveIdea 全空，artifacts.idea 有值 -> 命中 storedIdea?.trim()
    mocks.readFile.mockResolvedValueOnce(
      JSON.stringify({
        version: "1.0",
        stages: {
          idea: { title: "存档书名", genre: "科幻", coreConflict: "存档冲突" },
        },
      }),
    )
    let callIdx = 0
    await advanceDirectorAutomatically(
      "/proj",
      worldState,
      { title: " ", genre: "", coreConflict: "  " },
      {
        llmConfig: {} as unknown as LlmConfig,
        collectSnapshot: async () => (callIdx++ === 0 ? incompleteSnap : completeSnap),
        deriveWorld,
      },
    )
    expect(derivedSeeds[0]?.idea).toEqual({
      title: "存档书名",
      genre: "科幻",
      coreConflict: "存档冲突",
    })

    // 2) effectiveIdea 与 artifacts.idea 均为空 -> 命中 ""
    mocks.readFile.mockResolvedValueOnce(JSON.stringify({}))
    callIdx = 0
    await advanceDirectorAutomatically(
      "/proj",
      worldState,
      { title: "", genre: "", coreConflict: "" },
      {
        llmConfig: {} as unknown as LlmConfig,
        collectSnapshot: async () => (callIdx++ === 0 ? incompleteSnap : completeSnap),
        deriveWorld,
      },
    )
    expect(derivedSeeds[1]?.idea).toEqual({
      title: "",
      genre: "",
      coreConflict: "",
    })
  })
})
