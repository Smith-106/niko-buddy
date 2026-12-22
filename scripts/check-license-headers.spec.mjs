// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors
import { execFileSync } from "node:child_process"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  PRE_FORK_MIT_ALLOWLIST,
  SOURCE_EXTENSIONS,
  extractHeaderCommentLines,
  inspectFileHeader,
  runLicenseHeadersCheck,
  runSelfTest,
  validateLicenseHeaders,
} from "./check-license-headers.mjs"

describe("check-license-headers (ADR-005 / MOD-08)", () => {
  it("passes compliant pre-fork GPL-3.0-only, post-fork MIT, and headerless files", () => {
    const preForkFiles = new Set([
      "src/lib/legacy-gpl.ts",
      "src/lib/legacy-no-header.ts",
      "src-tauri/src/legacy.rs",
    ])
    const report = validateLicenseHeaders({
      preForkFiles,
      files: [
        {
          relPath: "src/lib/legacy-gpl.ts",
          content: "// SPDX-License-Identifier: GPL-3.0-only\nexport const ok = true\n",
        },
        {
          relPath: "src/lib/legacy-no-header.ts",
          content: "export function legacy() { return 1 }\n",
        },
        {
          relPath: "src-tauri/src/legacy.rs",
          content: "// SPDX-License-Identifier: GPL-3.0-only\n//! Module doc\npub fn run() {}\n",
        },
        {
          relPath: "src/lib/post-fork-original.ts",
          content: [
            "// SPDX-License-Identifier: MIT",
            "// Copyright (c) 2026 Niko Buddy Contributors",
            "export const original = true",
          ].join("\n"),
        },
      ],
    })

    expect(report.ok).toBe(true)
    expect(report.violations).toEqual([])
    expect(report.summary).toEqual({
      scannedCount: 4,
      preForkCount: 3,
      allowlistedCount: 0,
      violationCount: 0,
    })
  })

  it("blocks MIT license headers in pre-fork files across slash and JSDoc comment styles", () => {
    const preForkFiles = new Set([
      "src/a.ts",
      "src/b.ts",
      "src/c.ts",
      "src/d.ts",
      "src-tauri/src/e.rs",
    ])

    const report = validateLicenseHeaders({
      preForkFiles,
      files: [
        { relPath: "src/a.ts", content: "// SPDX-License-Identifier: MIT\nexport const a = 1\n" },
        { relPath: "src/b.ts", content: "/**\n * @license MIT © Niko Buddy\n */\nexport const b = 2\n" },
        {
          relPath: "src/c.ts",
          content: "/**\n * Helper\n * MIT License — independently implemented.\n */\n",
        },
        {
          relPath: "src/d.ts",
          content: "/**\n * MIT licensed implementation.\n */\nexport const d = 4\n",
        },
        {
          relPath: "src-tauri/src/e.rs",
          content: "// MIT License - Copyright (c) 2026 Niko Buddy Contributors\npub fn e() {}\n",
        },
      ],
    })

    expect(report.ok).toBe(false)
    expect(report.violations).toHaveLength(5)
    expect(report.violations.every((v) => v.rule === "pre-fork-mit-header")).toBe(true)
    expect(report.violations.map((v) => v.file)).toEqual([
      "src-tauri/src/e.rs",
      "src/a.ts",
      "src/b.ts",
      "src/c.ts",
      "src/d.ts",
    ])
  })

  it("blocks forbidden 2024 Niko-hub and Niko Studio Contributors headers repo-wide", () => {
    const report = validateLicenseHeaders({
      preForkFiles: new Set(),
      files: [
        {
          relPath: "src/new-hub.ts",
          content: "// Copyright (c) 2024 Niko-hub contributors. MIT License.\nexport const x = 1\n",
        },
        {
          relPath: "src-tauri/src/new_hub_2026.rs",
          content: "// Copyright (c) 2026 Niko-hub contributors. MIT License.\npub fn x() {}\n",
        },
        {
          relPath: "scripts/studio-tool.mjs",
          content: [
            "#!/usr/bin/env node",
            "// SPDX-License-Identifier: MIT",
            "// Copyright (c) 2026 Niko Studio Contributors",
            "console.log('ok')",
          ].join("\n"),
        },
      ],
    })

    expect(report.ok).toBe(false)
    expect(report.violations).toHaveLength(3)
    expect(report.violations.every((v) => v.rule === "forbidden-copyright-header")).toBe(true)
  })

  it("allows clean-room rewritten extension/popup.js MIT header via explicit allowlist, while still enforcing copyright hygiene", () => {
    expect(PRE_FORK_MIT_ALLOWLIST.has("extension/popup.js")).toBe(true)

    const allowed = validateLicenseHeaders({
      preForkFiles: new Set(["extension/popup.js"]),
      files: [
        {
          relPath: "extension/popup.js",
          content: [
            "// SPDX-License-Identifier: MIT",
            "// Niko Buddy Web Clipper popup controller (backported from Clean-Room per ADR-005 DEC-R4)",
            '"use strict";',
          ].join("\n"),
        },
      ],
    })
    expect(allowed.ok).toBe(true)
    expect(allowed.summary.allowlistedCount).toBe(1)

    const badAllowlisted = inspectFileHeader({
      relPath: "extension/popup.js",
      content: [
        "// SPDX-License-Identifier: MIT",
        "// Copyright (c) 2026 Niko Studio Contributors",
      ].join("\n"),
      isPreFork: true,
    })
    expect(badAllowlisted).toHaveLength(1)
    expect(badAllowlisted[0].rule).toBe("forbidden-copyright-header")
  })

  it("ignores non-comment code strings and lines beyond the first 25 lines", () => {
    const filler = Array.from({ length: 26 }, (_, i) => `const line_${i} = ${i}`).join("\n")
    const content = [
      "// SPDX-License-Identifier: GPL-3.0-only",
      'const docExample = "SPDX-License-Identifier: MIT";',
      'const legacyPattern = /Copyright \\(c\\) 2024 Niko-hub|Niko Studio Contributors/i;',
      filler,
      "// SPDX-License-Identifier: MIT",
      "// Copyright (c) 2024 Niko-hub contributors. MIT License.",
    ].join("\n")

    const comments = extractHeaderCommentLines(content, 25)
    expect(comments).toEqual([{ lineNumber: 1, text: "// SPDX-License-Identifier: GPL-3.0-only" }])

    const violations = inspectFileHeader({
      relPath: "src/lib/sample.ts",
      content,
      isPreFork: true,
    })
    expect(violations).toEqual([])
  })

  it("runs filesystem integration check with injected pre-fork and tracked file lists and supports self-test", () => {
    const dir = mkdtempSync(join(tmpdir(), "license-hdr-"))
    try {
      mkdirSync(join(dir, "src"), { recursive: true })
      mkdirSync(join(dir, "extension"), { recursive: true })
      writeFileSync(
        join(dir, "src", "ok.ts"),
        "// SPDX-License-Identifier: GPL-3.0-only\nexport const ok = 1\n",
      )
      writeFileSync(
        join(dir, "extension", "popup.js"),
        "// SPDX-License-Identifier: MIT\n\"use strict\";\n",
      )
      writeFileSync(
        join(dir, "src", "bad.ts"),
        "// SPDX-License-Identifier: MIT\nexport const bad = 1\n",
      )
      writeFileSync(join(dir, "README.md"), "// SPDX-License-Identifier: MIT\n")

      const report = runLicenseHeadersCheck(dir, {
        preForkFiles: ["src/ok.ts", "src/bad.ts", "extension/popup.js"],
        trackedFiles: ["src/ok.ts", "src/bad.ts", "extension/popup.js", "README.md", "src/deleted.ts"],
      })
      expect(report.ok).toBe(false)
      expect(report.summary).toEqual({
        scannedCount: 3,
        preForkCount: 3,
        allowlistedCount: 1,
        violationCount: 1,
      })
      expect(report.violations[0].file).toBe("src/bad.ts")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }

    expect(runSelfTest().ok).toBe(true)
  })

  it("scans .mts and .cts source files as part of SOURCE_EXTENSIONS", () => {
    expect(SOURCE_EXTENSIONS.has(".mts")).toBe(true)
    expect(SOURCE_EXTENSIONS.has(".cts")).toBe(true)

    const dir = mkdtempSync(join(tmpdir(), "license-hdr-mts-"))
    try {
      mkdirSync(join(dir, "src"), { recursive: true })
      writeFileSync(join(dir, "src", "legacy.mts"), "// SPDX-License-Identifier: MIT\nexport const a = 1\n")
      writeFileSync(
        join(dir, "src", "legacy.cts"),
        "// Copyright (c) 2024 Niko-hub contributors.\nmodule.exports = {}\n",
      )
      const report = runLicenseHeadersCheck(dir, {
        preForkFiles: ["src/legacy.mts"],
        trackedFiles: ["src/legacy.mts", "src/legacy.cts"],
      })
      expect(report.ok).toBe(false)
      expect(report.summary.scannedCount).toBe(2)
      expect(report.violations.map((v) => v.file)).toEqual(["src/legacy.cts", "src/legacy.mts"])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("merges pre-fork renamed targets from git diff -M into preForkFiles and tolerates repos with no renames", () => {
    const dir = mkdtempSync(join(tmpdir(), "license-hdr-git-rename-"))
    const git = (...args) =>
      execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
    try {
      git("init")
      git("config", "user.email", "ci@example.com")
      git("config", "user.name", "CI")

      mkdirSync(join(dir, "src", "old"), { recursive: true })
      const bodyLines = Array.from({ length: 12 }, (_, i) => `export const item_${i} = ${i}`).join("\n")
      writeFileSync(join(dir, "src", "old", "mod.ts"), `${bodyLines}\n`)
      git("add", ".")
      git("commit", "-m", "base")
      const baseSha = git("rev-parse", "HEAD")

      // 1) 无 rename 的基点提交自身应正常通过
      const cleanReport = runLicenseHeadersCheck(dir, { forkBaseCommit: baseSha })
      expect(cleanReport.ok).toBe(true)
      expect(cleanReport.summary.preForkCount).toBe(1)

      // 2) 重命名分叉前文件并误加 MIT 头 -> 必须被 pre-fork 重命名归并拦截
      mkdirSync(join(dir, "src", "moved"), { recursive: true })
      git("mv", "src/old/mod.ts", "src/moved/mod.ts")
      writeFileSync(
        join(dir, "src", "moved", "mod.ts"),
        `// SPDX-License-Identifier: MIT\n${bodyLines}\n`,
      )
      git("add", ".")
      git("commit", "-m", "rename with mit header")

      const renamedReport = runLicenseHeadersCheck(dir, { forkBaseCommit: baseSha })
      expect(renamedReport.ok).toBe(false)
      expect(renamedReport.violations).toHaveLength(1)
      expect(renamedReport.violations[0].file).toBe("src/moved/mod.ts")
      expect(renamedReport.violations[0].rule).toBe("pre-fork-mit-header")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
