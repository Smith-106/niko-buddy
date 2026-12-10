import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  checkIngestCache,
  removeFromIngestCache,
  saveIngestCache,
} from "./ingest-cache"

const mocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  writeFileAtomic: vi.fn(),
  fileExists: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      readFile: mocks.readFile,
      writeFileAtomic: mocks.writeFileAtomic,
      fileExists: mocks.fileExists,
    
  }
})

const cachePath = "/proj/.niko-buddy/ingest-cache.json"

const entry = (hash: string, filesWritten: string[]) => ({
  hash,
  timestamp: 123,
  filesWritten,
})

async function sha256(content: string): Promise<string> {
  const data = new TextEncoder().encode(content)
  const hashBuffer = await crypto.subtle.digest("SHA-256", data)
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.readFile.mockRejectedValue(new Error("ENOENT: no cache file"))
  mocks.writeFileAtomic.mockResolvedValue(undefined)
  mocks.fileExists.mockResolvedValue(true)
})

// ── checkIngestCache ─────────────────────────────────────────────────────────

describe("checkIngestCache", () => {
  it("returns null when there is no cache file on disk", async () => {
    mocks.readFile.mockRejectedValue(new Error("ENOENT"))
    expect(await checkIngestCache("/proj", "a.pdf", "content")).toBeNull()
  })

  it("returns null when the cache file is corrupt or entries is not a plain object (DEF-W2-072)", async () => {
    mocks.readFile.mockResolvedValueOnce("not json {{")
    expect(await checkIngestCache("/proj", "a.pdf", "content")).toBeNull()
    mocks.readFile.mockResolvedValueOnce(JSON.stringify({}))
    expect(await checkIngestCache("/proj", "a.pdf", "content")).toBeNull()
    mocks.readFile.mockResolvedValueOnce(JSON.stringify({ entries: [] }))
    expect(await checkIngestCache("/proj", "a.pdf", "content")).toBeNull()
  })

  it("returns null when the source file has no cache entry", async () => {
    mocks.readFile.mockResolvedValue(JSON.stringify({ entries: {} }))
    expect(await checkIngestCache("/proj", "a.pdf", "content")).toBeNull()
  })

  it("returns null when the hash does not match the current content", async () => {
    mocks.readFile.mockResolvedValue(
      JSON.stringify({ entries: { "a.pdf": entry("deadbeef", ["wiki/a.md"]) } }),
    )
    expect(await checkIngestCache("/proj", "a.pdf", "different content")).toBeNull()
  })

  it("returns the previously written files on a full hit (relative paths)", async () => {
    mocks.readFile.mockResolvedValue(
      JSON.stringify({ entries: { "a.pdf": entry(await sha256("content"), ["wiki/a.md"]) } }),
    )
    const hit = await checkIngestCache("/proj", "a.pdf", "content")
    expect(hit).toEqual(["wiki/a.md"])
    expect(mocks.fileExists).toHaveBeenCalledWith("/proj/wiki/a.md")
  })

  it("resolves absolute written paths against the filesystem directly", async () => {
    mocks.readFile.mockResolvedValue(
      JSON.stringify({
        entries: { "a.pdf": entry(await sha256("content"), ["/abs/wiki/a.md"]) },
      }),
    )
    const hit = await checkIngestCache("/proj", "a.pdf", "content")
    expect(hit).toEqual(["/abs/wiki/a.md"])
    expect(mocks.fileExists).toHaveBeenCalledWith("/abs/wiki/a.md")
  })

  it("returns null (cache miss) when a previously written file is gone", async () => {
    mocks.fileExists.mockResolvedValue(false)
    mocks.readFile.mockResolvedValue(
      JSON.stringify({ entries: { "a.pdf": entry(await sha256("content"), ["wiki/a.md"]) } }),
    )
    expect(await checkIngestCache("/proj", "a.pdf", "content")).toBeNull()
  })

  it("returns null when the existence check itself fails", async () => {
    mocks.fileExists.mockRejectedValue(new Error("lancedb/fs error"))
    mocks.readFile.mockResolvedValue(
      JSON.stringify({
        entries: {
          "a.pdf": entry(await sha256("content"), ["wiki/a.md", "wiki/b.md"]),
        },
      }),
    )
    expect(await checkIngestCache("/proj", "a.pdf", "content")).toBeNull()
  })
})

// ── saveIngestCache ──────────────────────────────────────────────────────────

describe("saveIngestCache", () => {
  it("writes the hash entry keyed by source filename", async () => {
    await saveIngestCache("/proj", "a.pdf", "content", ["wiki/a.md"])
    expect(mocks.writeFileAtomic).toHaveBeenCalledWith(
      cachePath,
      expect.any(String),
    )
    const saved = JSON.parse(mocks.writeFileAtomic.mock.calls[0][1] as string)
    expect(saved.entries["a.pdf"].hash).toBe(await sha256("content"))
    expect(saved.entries["a.pdf"].filesWritten).toEqual(["wiki/a.md"])
    expect(typeof saved.entries["a.pdf"].timestamp).toBe("number")
  })

  it("merges with existing entries instead of dropping them", async () => {
    mocks.readFile.mockResolvedValue(
      JSON.stringify({ entries: { "old.pdf": entry("oldhash", ["wiki/old.md"]) } }),
    )
    await saveIngestCache("/proj", "new.pdf", "new content", ["wiki/new.md"])
    const saved = JSON.parse(mocks.writeFileAtomic.mock.calls[0][1] as string)
    expect(saved.entries["old.pdf"].hash).toBe("oldhash")
    expect(saved.entries["new.pdf"].hash).toBe(await sha256("new content"))
  })

  it("overwrites the entry for an already-cached source", async () => {
    mocks.readFile.mockResolvedValue(
      JSON.stringify({ entries: { "a.pdf": entry("oldhash", ["wiki/a.md"]) } }),
    )
    await saveIngestCache("/proj", "a.pdf", "newer content", ["wiki/a.md"])
    const saved = JSON.parse(mocks.writeFileAtomic.mock.calls[0][1] as string)
    expect(saved.entries["a.pdf"].hash).toBe(await sha256("newer content"))
    expect(saved.entries["a.pdf"].filesWritten).toEqual(["wiki/a.md"])
  })

  it("DEF-W2-072: logs and surfaces writeFileAtomic failures instead of swallowing", async () => {
    mocks.writeFileAtomic.mockRejectedValueOnce(new Error("disk full"))
    await expect(saveIngestCache("/proj", "a.pdf", "content", ["wiki/a.md"])).rejects.toThrow("disk full")
  })

  it("DEF-W2-072: writes when cache file is missing (ENOENT) but fails closed on corrupt JSON, invalid entries, or non-ENOENT error", async () => {
    mocks.readFile.mockRejectedValueOnce(new Error("ENOENT"))
    await saveIngestCache("/proj", "a.pdf", "content", ["wiki/a.md"])
    expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(1)

    mocks.writeFileAtomic.mockClear()
    mocks.readFile.mockResolvedValueOnce("{corrupt-json")
    await expect(saveIngestCache("/proj", "a.pdf", "content", ["wiki/a.md"])).rejects.toThrow(/JSON 损坏/)
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()

    mocks.readFile.mockResolvedValueOnce(JSON.stringify({ entries: [] }))
    await expect(saveIngestCache("/proj", "a.pdf", "content", ["wiki/a.md"])).rejects.toThrow(/entries/)
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()

    mocks.readFile.mockRejectedValueOnce(new Error("EACCES: locked"))
    await expect(saveIngestCache("/proj", "a.pdf", "content", ["wiki/a.md"])).rejects.toThrow("EACCES")
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
  })

  it("DEF-W2-072: serializes concurrent saveIngestCache calls via withProjectLock without losing entries", async () => {
    let disk: string | null = null
    mocks.readFile.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 10))
      if (disk === null) throw new Error("ENOENT")
      return disk
    })
    mocks.writeFileAtomic.mockImplementation(async (_p: string, content: string) => {
      disk = content
    })
    await Promise.all([
      saveIngestCache("/proj", "a.pdf", "A", ["wiki/a.md"]),
      saveIngestCache("/proj", "b.pdf", "B", ["wiki/b.md"]),
    ])
    const saved = JSON.parse(disk ?? "{}") as { entries: Record<string, unknown> }
    expect(Object.keys(saved.entries).sort()).toEqual(["a.pdf", "b.pdf"])
  })
})

// ── removeFromIngestCache ────────────────────────────────────────────────────

describe("removeFromIngestCache", () => {
  it("removes only the named entry", async () => {
    mocks.readFile.mockResolvedValue(
      JSON.stringify({
        entries: {
          "a.pdf": entry("h1", ["wiki/a.md"]),
          "b.pdf": entry("h2", ["wiki/b.md"]),
        },
      }),
    )
    await removeFromIngestCache("/proj", "a.pdf")
    const saved = JSON.parse(mocks.writeFileAtomic.mock.calls[0][1] as string)
    expect(saved.entries["a.pdf"]).toBeUndefined()
    expect(saved.entries["b.pdf"].hash).toBe("h2")
  })

  it("is a no-op for a source that is not cached", async () => {
    mocks.readFile.mockResolvedValue(JSON.stringify({ entries: {} }))
    await removeFromIngestCache("/proj", "missing.pdf")
    const saved = JSON.parse(mocks.writeFileAtomic.mock.calls[0][1] as string)
    expect(saved.entries).toEqual({})
  })

  it("survives a missing cache file", async () => {
    mocks.readFile.mockRejectedValue(new Error("ENOENT"))
    await expect(removeFromIngestCache("/proj", "a.pdf")).resolves.toBeUndefined()
    expect(mocks.writeFileAtomic).toHaveBeenCalled()
  })

  it("DEF-W2-072: refuses to overwrite corrupt or unreadable ingest-cache.json", async () => {
    mocks.readFile.mockResolvedValueOnce("{corrupt")
    await expect(removeFromIngestCache("/proj", "a.pdf")).rejects.toThrow(/JSON 损坏/)
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()

    mocks.readFile.mockRejectedValueOnce(new Error("EACCES: denied"))
    await expect(removeFromIngestCache("/proj", "a.pdf")).rejects.toThrow("EACCES")
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
  })
})
