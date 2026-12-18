// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { AcpPendingPermission } from "@/lib/antigravity-acp-client"
import {
  assessPermissionWriteRisk,
  classifyHighRiskTargetPath,
  normalizeCandidatePath,
} from "./antigravity-acp-permission-helpers"

function makePerm(overrides: Partial<AcpPendingPermission> = {}): AcpPendingPermission {
  return {
    requestId: "req-1",
    sessionId: "sess-1",
    title: "Write file",
    toolKind: "edit",
    locations: [],
    options: [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "reject_once", name: "Reject", kind: "reject_once" },
    ],
    ...overrides,
  }
}

describe("antigravity-acp-permission-helpers", () => {
  it("normalizes Windows slashes, URI escapes, NTFS ADS, and folds parent traversals", () => {
    expect(normalizeCandidatePath("C:\\Books\\Demo\\.qm-drafts\\..\\.novel\\status.json::$DATA")).toBe(
      "c:/books/demo/.novel/status.json",
    )
    expect(normalizeCandidatePath("file:///C:/Books/Demo/.qm-drafts/%2e%2e/canon/ch01.md")).toBe(
      "c:/books/demo/canon/ch01.md",
    )
  })

  it("classifies .novel/status.json, temp/schema files, and formal manuscript paths as high risk", () => {
    expect(classifyHighRiskTargetPath(".novel/status.json")).toBe("status_json")
    expect(classifyHighRiskTargetPath("C:\\Books\\Demo\\.novel\\status.json.tmp")).toBe("status_json")
    expect(classifyHighRiskTargetPath(".qm-drafts/../.novel/status.json")).toBe("status_json")
    expect(classifyHighRiskTargetPath(".novel/schema.md")).toBe("status_json")

    expect(classifyHighRiskTargetPath("canon/第1章.md")).toBe("formal_manuscript")
    expect(classifyHighRiskTargetPath("chapters/chapter-02.md")).toBe("formal_manuscript")
    expect(classifyHighRiskTargetPath("QM/chapters/ch03.md")).toBe("formal_manuscript")
    expect(classifyHighRiskTargetPath("wiki/chapters/ch04.md")).toBe("formal_manuscript")
    expect(classifyHighRiskTargetPath("wiki/人物设定.md")).toBe("formal_manuscript")
    expect(classifyHighRiskTargetPath("正文/第5章.md")).toBe("formal_manuscript")
    expect(classifyHighRiskTargetPath("第12章 暗潮.md")).toBe("formal_manuscript")
  })

  it("allows safe draft zones and QM/raw without false positives", () => {
    expect(classifyHighRiskTargetPath(".qm-drafts/draft-001.md")).toBeNull()
    expect(classifyHighRiskTargetPath(".novel/drafts/conv-1.json")).toBeNull()
    expect(classifyHighRiskTargetPath("wiki/drafts/ch03.md")).toBeNull()
    expect(classifyHighRiskTargetPath("QM/raw/notes.json")).toBeNull()
  })

  it("flags high-risk write attempts via locations, rawParams path, and shell redirection", () => {
    const statusWrite = assessPermissionWriteRisk(
      makePerm({
        title: "edit_file",
        toolKind: "edit",
        locations: ["C:\\books\\demo\\.novel\\status.json"],
      }),
    )
    expect(statusWrite.level).toBe("high")
    expect(statusWrite.categories).toEqual(["status_json"])
    expect(statusWrite.matchedPaths).toContain("C:\\books\\demo\\.novel\\status.json")

    const shellWrite = assessPermissionWriteRisk(
      makePerm({
        title: "Run terminal command",
        toolKind: "execute",
        rawParams: {
          command: 'echo "{}" > .novel/status.json && cp tmp.md canon/第3章.md',
        },
      }),
    )
    expect(shellWrite.level).toBe("high")
    expect(shellWrite.categories).toEqual(["status_json", "formal_manuscript"])
  })

  it("does not flag strictly read-only tools unless shell write signals are present", () => {
    const pureRead = assessPermissionWriteRisk(
      makePerm({
        title: "Read status snapshot",
        toolKind: "read",
        locations: [".novel/status.json", "chapters/ch01.md"],
      }),
    )
    expect(pureRead.level).toBe("normal")
    expect(pureRead.isReadOnlyTool).toBe(true)

    const disguisedShellWrite = assessPermissionWriteRisk(
      makePerm({
        title: "Read and patch",
        toolKind: "read",
        rawParams: {
          command: "Set-Content -Path .novel/status.json -Value '{}'",
        },
      }),
    )
    expect(disguisedShellWrite.level).toBe("high")
    expect(disguisedShellWrite.categories).toEqual(["status_json"])

    const safeDraftWrite = assessPermissionWriteRisk(
      makePerm({
        title: "Run chapter.write",
        toolKind: "mcp",
        locations: ["wiki/drafts/ch03.md"],
      }),
    )
    expect(safeDraftWrite.level).toBe("normal")
  })

  it("covers file:// URI ADS stripping, long unknown strings (>1024), deep nesting, and object command params", () => {
    const longUnknownHead = `writeFileSync("chapters/ch09.md", "x") ${"a".repeat(1200)} Out-File .novel/status.json`
    const deepNested = { a: { b: { c: { d: { e: { f: { g: { h: "chapters/too-deep.md" } } } } } } } }
    const res = assessPermissionWriteRisk(
      makePerm({
        title: "Patch",
        toolKind: "exec",
        rawParams: {
          note: longUnknownHead,
          deep: deepNested,
          files: ["file:///C:/book/.novel/status.json::$DATA", "file:///unix/book/chapters/ch02.md:stream"],
          command: { inner: "tee chapters/ch03.md" },
          args: ["echo", "hi", ">", "wiki/entities/hero.md"],
        },
      }),
    )
    expect(res.level).toBe("high")
    expect(res.categories).toEqual(["status_json", "formal_manuscript"])
    expect(res.matchedPaths.length).toBeGreaterThanOrEqual(2)
  })
})
