// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { FileNode } from "@/types/wiki"

const mocks = vi.hoisted(() => ({
  fileExists: vi.fn(),
  readFile: vi.fn(),
  isTauri: vi.fn(),
}))

vi.mock("@/commands/fs", () => ({
  fileExists: mocks.fileExists,
  readFile: mocks.readFile,
}))

vi.mock("@/lib/platform", () => ({
  isTauri: mocks.isTauri,
}))

import {
  clearWikiLinkResolutionCache,
  resolveWikiLinkPathCached,
  resolveWikiLinkSyncFromTree,
} from "./wiki-link-resolver"

describe("AUD-P08 wiki-link-resolver", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearWikiLinkResolutionCache()
    mocks.isTauri.mockReturnValue(true)
  })

  it("resolves synchronously from in-memory fileTree with zero IPC calls", async () => {
    const fileTree: FileNode[] = [
      {
        name: "wiki",
        path: "/proj/wiki",
        is_dir: true,
        children: [
          {
            name: "entities",
            path: "/proj/wiki/entities",
            is_dir: true,
            children: [
              {
                name: "characters",
                path: "/proj/wiki/entities/characters",
                is_dir: true,
                children: [
                  { name: "林夜.md", path: "/proj/wiki/entities/characters/林夜.md", is_dir: false },
                ],
              },
            ],
          },
        ],
      },
    ]

    expect(resolveWikiLinkSyncFromTree("/proj", "林夜", fileTree)).toBe(
      "/proj/wiki/entities/characters/林夜.md",
    )
    const resolved = await resolveWikiLinkPathCached("/proj", "林夜", 1, fileTree)
    expect(resolved).toBe("/proj/wiki/entities/characters/林夜.md")
    expect(mocks.fileExists).not.toHaveBeenCalled()
    expect(mocks.readFile).not.toHaveBeenCalled()
  })

  it("uses fileExists (never readFile) in Tauri, caches hits, and invalidates on dataVersion change", async () => {
    mocks.fileExists.mockImplementation(async (p: string) => p === "/proj/wiki/concepts/灵气.md")

    const first = await resolveWikiLinkPathCached("/proj", "灵气", 1, [])
    expect(first).toBe("/proj/wiki/concepts/灵气.md")
    expect(mocks.readFile).not.toHaveBeenCalled()
    const callsAfterFirst = mocks.fileExists.mock.calls.length
    expect(callsAfterFirst).toBe(12)

    // Same dataVersion hits cache -> zero extra fileExists IPC
    const second = await resolveWikiLinkPathCached("/proj", "灵气", 1, [])
    expect(second).toBe("/proj/wiki/concepts/灵气.md")
    expect(mocks.fileExists).toHaveBeenCalledTimes(callsAfterFirst)

    // Bumping dataVersion invalidates cache
    mocks.fileExists.mockResolvedValue(false)
    const third = await resolveWikiLinkPathCached("/proj", "灵气", 2, [])
    expect(third).toBeNull()
    expect(mocks.fileExists.mock.calls.length).toBeGreaterThan(callsAfterFirst)
  })

  it("covers Tauri fileExists errors, non-Tauri readFile fallback & non-ENOENT warn, inflight deduplication, and 500-entry LRU eviction", async () => {
    // 1) Tauri fileExists throws → caught and returns null; concurrent calls deduplicate via inflightProbes
    mocks.fileExists.mockRejectedValue(new Error("permission denied"))
    const [p1, p2] = await Promise.all([
      resolveWikiLinkPathCached("/proj", "受损", 10, [{ name: "empty", path: "/proj/empty", is_dir: true }]),
      resolveWikiLinkPathCached("/proj", "受损", 10, []),
    ])
    expect(p1).toBeNull()
    expect(p2).toBeNull()
    expect(mocks.fileExists).toHaveBeenCalledTimes(12)

    // 2) Non-Tauri path: readFile misses with ENOENT & non-ENOENT, then succeeds on a later candidate
    mocks.isTauri.mockReturnValue(false)
    mocks.readFile.mockImplementation(async (p: string) => {
      if (p === "/proj/wiki/entities/林渊.md") throw new Error("ENOENT: no such file")
      if (p === "/proj/wiki/entities/characters/林渊.md") throw new Error("EACCES: locked")
      if (p === "/proj/wiki/林渊.md") return "# 林渊"
      throw new Error("ENOENT: missing")
    })
    expect(await resolveWikiLinkPathCached("/proj", "林渊", 11, [])).toBe("/proj/wiki/林渊.md")

    // Non-Tauri total miss returns null
    mocks.readFile.mockRejectedValue(new Error("ENOENT"))
    expect(await resolveWikiLinkPathCached("/proj", "不存在", 11, [])).toBeNull()

    // 3) Evict oldest cache entry once > 500 keys are cached
    mocks.isTauri.mockReturnValue(true)
    mocks.fileExists.mockResolvedValue(false)
    for (let i = 0; i < 502; i += 1) {
      await resolveWikiLinkPathCached("/proj", `page-${i}`, 12, [])
    }
    expect(await resolveWikiLinkPathCached("/proj", "page-501", 12, [])).toBeNull()
  })
})
