/**
 * Wave 3 Zero-LLM Sandboxed Deduction Read Tools Tests
 *
 * 1. 验证静态安全边界（零 `@/lib/novel/*` 深层导入、零写盘前缀导出、零 `createDirectory`/`writeFile*`）；
 * 2. 验证空目录 / `.niko-buddy/simulations/` 不存在时安全返回空列表且不触发任何写操作；
 * 3. 验证 `listSimulations` 的分类筛选、关键字检索、确定性排序与分页边界；
 * 4. 验证 `readSimulation` 的合法相对路径读取、字符窗口切片与缺失文件脱敏报错；
 * 5. 验证 SEC-4 路径沙箱拒绝全部越狱攻击（`..`、多重编码、控制字符、绝对路径/盘符/UNC、前缀欺骗、dotfile、保留设备名、非白名单扩展名、符号链接/联接点），并确保被拦截路径绝不调用 `readFileText`；
 * 6. 验证与 Rust `normalize_strict_object_args` 对称的参数校验（可选字段 `null` 宽容、未知字段包括 `{ unknown: null }` 拒绝）。
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"
import * as deductionTools from "./deduction-read-tools"
import {
  DEDUCTION_SIMULATIONS_SUBDIR,
  listSimulations,
  readSimulation,
  type DeductionReadDeps,
} from "./deduction-read-tools"
import type { FileNode } from "@/types/wiki"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PROJECT = "C:/books/demo-novel"
const SIM_ROOT = `${PROJECT}/.niko-buddy/simulations`

function makeSampleTree(): FileNode[] {
  return [
    {
      name: "frameworks",
      path: `${SIM_ROOT}/frameworks`,
      is_dir: true,
      children: [
        {
          name: "fw-alpha.md",
          path: `${SIM_ROOT}/frameworks/fw-alpha.md`,
          is_dir: false,
          mtime_ms: 1700000001000,
        },
        {
          name: ".secret.md",
          path: `${SIM_ROOT}/frameworks/.secret.md`,
          is_dir: false,
          mtime_ms: 1700000001500,
        },
        {
          name: "bad.exe",
          path: `${SIM_ROOT}/frameworks/bad.exe`,
          is_dir: false,
          mtime_ms: 1700000002000,
        },
      ],
    },
    {
      name: "results",
      path: `${SIM_ROOT}/results`,
      is_dir: true,
      children: [
        {
          name: "fw-alpha",
          path: `${SIM_ROOT}/results/fw-alpha`,
          is_dir: true,
          children: [
            {
              name: "result-001.json",
              path: `${SIM_ROOT}/results/fw-alpha/result-001.json`,
              is_dir: false,
              mtime_ms: 1700000003000,
            },
            {
              name: "result-001.md",
              path: `${SIM_ROOT}/results/fw-alpha/result-001.md`,
              is_dir: false,
              mtime_ms: 1700000004000,
            },
          ],
        },
      ],
    },
    {
      name: "bindings",
      path: `${SIM_ROOT}/bindings`,
      is_dir: true,
      children: [
        {
          name: "active-binding.json",
          path: `${SIM_ROOT}/bindings/active-binding.json`,
          is_dir: false,
          mtime_ms: 1700000005000,
        },
      ],
    },
    {
      name: "interviews",
      path: `${SIM_ROOT}/interviews`,
      is_dir: true,
      children: [
        {
          name: "iv-01.json",
          path: `${SIM_ROOT}/interviews/iv-01.json`,
          is_dir: false,
          mtime_ms: 1700000006000,
        },
      ],
    },
    {
      name: "exports",
      path: `${SIM_ROOT}/exports`,
      is_dir: true,
      children: [
        {
          name: "branch-draft.md",
          path: `${SIM_ROOT}/exports/branch-draft.md`,
          is_dir: false,
          mtime_ms: 1700000007000,
        },
      ],
    },
    {
      name: "notes.txt",
      path: `${SIM_ROOT}/notes.txt`,
      is_dir: false,
      mtime_ms: 1700000008000,
    },
  ]
}

describe("deduction-read-tools static safety boundary", () => {
  it("contains zero deep @/lib/novel/* imports, zero write-command imports, and zero write exports", () => {
    const source = fs.readFileSync(
      path.join(HERE, "deduction-read-tools.ts"),
      "utf8",
    )
    expect(source).not.toMatch(/from\s+["']@\/lib\/novel\//)
    expect(source).not.toMatch(/\b(createDirectory|writeFileAtomic|writeFile|removeFile|deleteFile)\b/)
    expect(source).not.toMatch(/\buseAi[A-Za-z]*Store\b/)
    for (const exportName of Object.keys(deductionTools)) {
      expect(exportName).not.toMatch(/^(set|write|remove|delete|update)/i)
    }
    expect(DEDUCTION_SIMULATIONS_SUBDIR).toBe(".niko-buddy/simulations")
  })
})

describe("listSimulations", () => {
  it("returns an empty list safely when .niko-buddy/simulations does not exist or is empty", async () => {
    const listMissing = vi.fn(async () => {
      throw new Error("ENOENT: no such file or directory")
    })
    const missingRes = await listSimulations(PROJECT, {}, { listDirectory: listMissing })
    expect(missingRes.exists).toBe(false)
    expect(missingRes.total).toBe(0)
    expect(missingRes.returned).toBe(0)
    expect(missingRes.hasMore).toBe(false)
    expect(missingRes.items).toEqual([])
    expect(missingRes.meta).toEqual({
      zeroLlm: true,
      readOnly: true,
      writesPerformed: 0,
      sandboxRoot: ".niko-buddy/simulations",
    })

    const emptyRes = await listSimulations(
      PROJECT,
      {},
      { listDirectory: async () => [] },
    )
    expect(emptyRes.exists).toBe(true)
    expect(emptyRes.total).toBe(0)
    expect(emptyRes.items).toEqual([])
  })

  it("filters allowlisted .md/.json files, skips dotfiles and unknown extensions, and supports category/query/pagination", async () => {
    const deps: DeductionReadDeps = {
      listDirectory: async () => makeSampleTree(),
    }

    const all = await listSimulations(PROJECT, {}, deps)
    expect(all.exists).toBe(true)
    expect(all.total).toBe(6)
    expect(all.items.map((item) => item.relativePath)).toEqual([
      "bindings/active-binding.json",
      "exports/branch-draft.md",
      "frameworks/fw-alpha.md",
      "interviews/iv-01.json",
      "results/fw-alpha/result-001.json",
      "results/fw-alpha/result-001.md",
    ])
    expect(all.items.every((item) => item.ext === ".md" || item.ext === ".json")).toBe(true)

    const resultsOnly = await listSimulations(PROJECT, { category: "results" }, deps)
    expect(resultsOnly.total).toBe(2)
    expect(resultsOnly.items.map((item) => item.relativePath)).toEqual([
      "results/fw-alpha/result-001.json",
      "results/fw-alpha/result-001.md",
    ])

    const queried = await listSimulations(
      PROJECT,
      { query: "ALPHA", offset: 1, limit: 1 },
      deps,
    )
    expect(queried.total).toBe(3)
    expect(queried.returned).toBe(1)
    expect(queried.hasMore).toBe(true)
    expect(queried.items[0]?.relativePath).toBe("results/fw-alpha/result-001.json")
  })

  it("skips symlinked or escaped FileNode entries when listing", async () => {
    const tree: FileNode[] = [
      {
        name: "frameworks",
        path: `${SIM_ROOT}/frameworks`,
        is_dir: true,
        children: [
          {
            name: "safe.md",
            path: `${SIM_ROOT}/frameworks/safe.md`,
            is_dir: false,
          },
          {
            name: "link.md",
            path: `${SIM_ROOT}/frameworks/link.md`,
            is_dir: false,
          },
        ],
      },
      {
        name: "spoofed.json",
        path: `${PROJECT}/.niko-buddy/simulations2/spoofed.json`,
        is_dir: false,
      },
    ]

    const res = await listSimulations(PROJECT, {}, {
      listDirectory: async () => tree,
      isSymlinkOrReparse: async (target) => target.endsWith("link.md"),
    })
    expect(res.total).toBe(1)
    expect(res.items[0]?.relativePath).toBe("frameworks/safe.md")
  })

  it("accepts null for optional parameters and rejects unknown keys or invalid types/ranges", async () => {
    const deps: DeductionReadDeps = {
      listDirectory: async () => [],
    }
    const nullAccepted = await listSimulations(
      PROJECT,
      { category: null, query: null, offset: null, limit: null },
      deps,
    )
    expect(nullAccepted.total).toBe(0)

    const badPayloads: unknown[] = [
      [],
      "invalid",
      { unknown: null },
      { category: "scripts" },
      { query: "   " },
      { query: "line1\nline2" },
      { query: "a".repeat(201) },
      { offset: -1 },
      { offset: 100_001 },
      { limit: 0 },
      { limit: 201 },
      { limit: "10" },
    ]
    for (const payload of badPayloads) {
      await expect(listSimulations(PROJECT, payload, deps)).rejects.toThrow()
    }
  })
})

describe("readSimulation & SEC-4 sandboxing", () => {
  it("reads allowlisted simulation files and supports character window slicing", async () => {
    const readFileText = vi.fn(async (targetPath: string) => {
      expect(targetPath).toBe(`${SIM_ROOT}/results/fw-alpha/result-001.json`)
      return '{"summary":"ABCDEFGHIJ"}'
    })
    const res = await readSimulation(
      PROJECT,
      { relativePath: "results/fw-alpha/result-001.json", offset: 12, limit: 5 },
      { readFileText },
    )
    expect(readFileText).toHaveBeenCalledTimes(1)
    expect(res).toEqual({
      relativePath: "results/fw-alpha/result-001.json",
      category: "results",
      ext: ".json",
      content: "ABCDE",
      totalChars: 24,
      offset: 12,
      limit: 5,
      returnedChars: 5,
      truncated: true,
      hasMore: true,
      meta: {
        zeroLlm: true,
        readOnly: true,
        writesPerformed: 0,
        sandboxRoot: ".niko-buddy/simulations",
      },
    })
  })

  it("masks host filesystem paths when simulation file is missing", async () => {
    const readFileText = vi.fn(async () => {
      throw new Error(`ENOENT: ${SIM_ROOT}/frameworks/missing.md`)
    })
    await expect(
      readSimulation(PROJECT, { relativePath: "frameworks/missing.md" }, { readFileText }),
    ).rejects.toThrow("Simulation file not found: frameworks/missing.md")
  })

  it("propagates underlying non-missing read error message via toErrorMessage", async () => {
    const readFileText = vi.fn(async () => {
      throw "disk I/O permission denied"
    })
    await expect(
      readSimulation(PROJECT, { relativePath: "frameworks/fw.md" }, { readFileText }),
    ).rejects.toThrow("Failed to read simulation file: frameworks/fw.md (disk I/O permission denied)")
  })

  it("blocks all SEC-4 traversal, encoding, prefix-spoofing, reserved, and extension attacks before touching readFileText", async () => {
    const readFileText = vi.fn(async () => "MUST_NOT_BE_READ")
    const attackPaths = [
      "",
      "   ",
      " frameworks/fw.md",
      "frameworks/fw.md ",
      "../status.json",
      "frameworks/../../secret.json",
      "..\\secret.json",
      "%2e%2e/secret.json",
      "%252e%252e/secret.json",
      "frameworks%2ffw.md",
      "frameworks%5cfw.md",
      "frameworks/fw.md\0.json",
      "frameworks/fw\x07.md",
      "/etc/passwd.json",
      "C:/secret/data.json",
      "C:relative.json",
      "//server/share/data.json",
      "\\\\server\\share\\data.json",
      "~/.ssh/id.json",
      "frameworks/.hidden.json",
      ".niko-buddy/simulations/frameworks/fw.md",
      "../simulations2/fw.md",
      "simulations2/fw.md:stream",
      "frameworks/CON.json",
      "frameworks/LPT1.md",
      "frameworks/script.ts",
      "frameworks/payload.exe",
      "frameworks/.json",
      "frameworks//fw.md",
      "frameworks/fw.md/",
    ]

    for (const badPath of attackPaths) {
      await expect(
        readSimulation(PROJECT, { relativePath: badPath }, { readFileText }),
      ).rejects.toThrow()
    }
    expect(readFileText).not.toHaveBeenCalled()
  })

  it("rejects %25, 5+ layer encoding, %7f/C1 encoded controls, and malformed percent sequences without calling readFileText", async () => {
    const readFileText = vi.fn(async () => "MUST_NOT_BE_READ")
    const encodedAttackPaths = [
      "frameworks/a%25b.md",
      "%252525252e%252525252e/secret.json",
      "frameworks/a%7fb.md",
      "frameworks/a%c2%80b.md",
      "frameworks/a%c2%9fb.md",
      "frameworks/%c0%ae%c0%ae/secret.json",
      "frameworks/%80.md",
      "frameworks/%%32%65/secret.json",
      "%7e/secret.md",
      "C%3arelative.json",
      "frameworks/%43%4f%4e.json",
      "frameworks/fw.md%20",
    ]

    for (const badPath of encodedAttackPaths) {
      await expect(
        readSimulation(PROJECT, { relativePath: badPath }, { readFileText }),
      ).rejects.toThrow()
    }
    expect(readFileText).not.toHaveBeenCalled()

    const safeRead = vi.fn(async () => "ok")
    await expect(
      readSimulation(PROJECT, { relativePath: "frameworks/50% done.md" }, { readFileText: safeRead }),
    ).resolves.toMatchObject({ relativePath: "frameworks/50% done.md", content: "ok" })
    await expect(
      readSimulation(
        PROJECT,
        { relativePath: "frameworks/%E7%AC%AC1%E7%AB%A0.md" },
        { readFileText: safeRead },
      ),
    ).resolves.toMatchObject({ relativePath: "frameworks/%E7%AC%AC1%E7%AB%A0.md", content: "ok" })
    expect(safeRead).toHaveBeenCalledTimes(2)
  })

  it("blocks symlinks or Windows junctions in any path prefix before reading", async () => {
    const readFileText = vi.fn(async () => "SECRET")
    const isSymlinkOrReparse = vi.fn(
      async (p: string) => p === `${SIM_ROOT}/frameworks` || p.endsWith("linked.md"),
    )
    await expect(
      readSimulation(
        PROJECT,
        { relativePath: "frameworks/linked.md" },
        { readFileText, isSymlinkOrReparse },
      ),
    ).rejects.toThrow(/symlink|reparse/i)
    expect(readFileText).not.toHaveBeenCalled()
  })

  it("rejects invalid parameter shapes, missing relativePath, and unknown keys", async () => {
    const readFileText = vi.fn(async () => "{}")
    const badArgs: unknown[] = [
      {},
      { relativePath: null },
      { relativePath: 123 },
      { relativePath: "frameworks/a.md", unknown: null },
      { relativePath: "frameworks/a.md", offset: -1 },
      { relativePath: "frameworks/a.md", limit: 0 },
      { relativePath: "frameworks/a.md", limit: 50_001 },
    ]
    for (const args of badArgs) {
      await expect(readSimulation(PROJECT, args, { readFileText })).rejects.toThrow()
    }
    expect(readFileText).not.toHaveBeenCalled()
  })
})
