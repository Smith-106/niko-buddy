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
})
