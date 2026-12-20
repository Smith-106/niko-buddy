import { describe, expect, it, vi } from "vitest"

// loadEntityLinkIndex 的外层 catch（ISS-20260709-025 PAT-IM2）：实体文件枚举失败时
// 必须降级为空索引 + 记诊断，控制流不变。注意 readFile 的失败在更内层逐项吞掉
// （L29-32），所以要命中外层 catch 必须让 listEntityFiles 本身 reject。
const listEntityFilesStub = vi.hoisted(() => vi.fn())
const readFileStub = vi.hoisted(() => vi.fn())
const fileExistsStub = vi.hoisted(() => vi.fn())
const warnStub = vi.hoisted(() => vi.fn())
const errorStub = vi.hoisted(() => vi.fn())

vi.mock("../canon/entity-subdir-resolver", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../canon/entity-subdir-resolver")>()
  return { ...actual, listEntityFiles: listEntityFilesStub }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return { ...actual, readFile: readFileStub, fileExists: fileExistsStub }
})

vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>()
  return { ...actual, logger: { ...actual.logger, warn: warnStub, error: errorStub } }
})

import {
  loadEntityLinkIndex,
  validateCanonConflicts,
  validateEntityReferences,
} from "./chapter-ingest-entity-validation"
import type { ChapterSnapshot } from "./chapter-ingest"

describe("DEF-W2-040: loadEntityLinkIndex 诚实区分缺失与非 ENOENT 故障", () => {
  it("entities 目录缺失（ENOENT）时返回空索引；非 ENOENT 枚举或读错向上传播", async () => {
    warnStub.mockClear()
    listEntityFilesStub.mockRejectedValueOnce(new Error("ENOENT: no such file or directory"))
    const emptyIdx = await loadEntityLinkIndex("proj-1")
    expect(emptyIdx).toBeDefined()

    listEntityFilesStub.mockRejectedValueOnce(new Error("EACCES: enumerate boom"))
    await expect(loadEntityLinkIndex("proj-1")).rejects.toThrow("EACCES: enumerate boom")
    expect(warnStub).toHaveBeenCalled()

    listEntityFilesStub.mockResolvedValueOnce([{ name: "hero", path: "proj-1/wiki/entities/hero.md" }])
    readFileStub.mockRejectedValueOnce(new Error("EIO: disk read error"))
    await expect(loadEntityLinkIndex("proj-1")).rejects.toThrow("EIO: disk read error")
  })
})

describe("DEF-W2-040: validateEntityReferences 不再将探针异常静默判为 entityIsNew=true", () => {
  it("fileExists 非 ENOENT 报错时输出 validation_failed 且不写入 entityIsNew=true", async () => {
    warnStub.mockClear()
    fileExistsStub.mockRejectedValue(new Error("EACCES: permission denied"))
    const snapshot = {
      characters: ["林深"],
      locations: [],
      organizations: [],
      items: [],
      events: [],
    } as unknown as ChapterSnapshot

    try {
      const warnings = await validateEntityReferences("/proj", snapshot)
      expect(snapshot.entityIsNew?.["林深"]).toBeUndefined()
      expect(warnings).toEqual([
        expect.objectContaining({
          type: "validation_failed",
          message: expect.stringContaining("林深"),
        }),
      ])
    } finally {
      fileExistsStub.mockReset()
    }
  })
})

describe("DEF-W2-040: validateCanonConflicts 仅 ENOENT 跳过，非 ENOENT 与运行时错误向上传播", () => {
  it("wiki/canon.md 缺失（ENOENT）时返回空告警；EACCES 或快照结构损坏向上抛出以触发 DEF-034", async () => {
    warnStub.mockClear()
    errorStub.mockClear()
    readFileStub.mockRejectedValueOnce(new Error("ENOENT: canon missing"))
    const skipped = await validateCanonConflicts("/proj", { events: ["推翻前文"] } as never)
    expect(skipped).toEqual([])

    readFileStub.mockRejectedValueOnce(new Error("EACCES: canon unreadable"))
    await expect(
      validateCanonConflicts("/proj", { events: ["正常事件"] } as never),
    ).rejects.toThrow("EACCES: canon unreadable")

    readFileStub.mockResolvedValueOnce("# 正史")
    await expect(
      validateCanonConflicts("/proj", { events: undefined } as never),
    ).rejects.toThrow()
  })
})
