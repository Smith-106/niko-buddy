// SPDX-License-Identifier: GPL-3.0-only
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  generateThirdPartyNotices,
  parseCargoLockVersions,
  parseCargoTomlDependencies,
  parsePdfiumMetadata,
  runGenThirdPartyNoticesCli,
} from "./gen-third-party-notices.mjs"
import { PDFIUM_LICENSE, PDFIUM_RELEASE_TAG } from "./verify-pdfium-archive.mjs"

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

function createFixtureRepo() {
  const dir = mkdtempSync(join(tmpdir(), "niko-third-party-notices-"))
  mkdirSync(join(dir, "src-tauri"), { recursive: true })
  mkdirSync(join(dir, "scripts"), { recursive: true })

  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify(
      {
        name: "demo-app",
        version: "1.2.3",
        license: "GPL-3.0-only",
        dependencies: {
          zustand: "^5.0.0",
          react: "^19.0.0",
        },
      },
      null,
      2,
    ),
    "utf8",
  )

  writeFileSync(
    join(dir, "package-lock.json"),
    JSON.stringify({
      packages: {
        "": { name: "demo-app", version: "1.2.3" },
        "node_modules/react": { version: "19.2.4", license: "MIT" },
        "node_modules/zustand": { version: "5.1.0", license: "MIT" },
      },
    }),
    "utf8",
  )

  writeFileSync(
    join(dir, "src-tauri/Cargo.toml"),
    [
      "[package]",
      'name = "demo-app"',
      'version = "1.2.3"',
      "",
      "[build-dependencies]",
      'tauri-build = "2"',
      "",
      "[dependencies]",
      'tauri = { version = "2", features = ["protocol-asset"] } # core',
      'serde = "1"',
      'optional-crate = { version = "0.5", optional = true }',
      "",
      "[dev-dependencies]",
      'proptest = "1"',
      "",
      "[target.'cfg(windows)'.dependencies]",
      'windows = { version = "0.62", features = ["Win32_Foundation"] }',
      "",
    ].join("\n"),
    "utf8",
  )

  writeFileSync(
    join(dir, "src-tauri/Cargo.lock"),
    [
      "[[package]]",
      'name = "serde"',
      'version = "1.0.228"',
      "",
      "[[package]]",
      'name = "tauri"',
      'version = "2.12.7"',
      "",
      "[[package]]",
      'name = "windows"',
      'version = "0.62.2"',
      "",
    ].join("\n"),
    "utf8",
  )

  writeFileSync(
    join(dir, "scripts/verify-pdfium-archive.mjs"),
    [
      'export const PDFIUM_RELEASE_TAG = "chromium/8206"',
      'export const PDFIUM_LICENSE = "Apache-2.0"',
      'export const PDFIUM_ARCHIVE_SHA256 = Object.freeze({',
      '  "pdfium-win-x64.tgz": "6b24b1d1247e2471ef90042546ec8500bffc3d6948b03c367bc148e87dd45489",',
      "})",
      'export const PDFIUM_WINDOWS_DLL_SHA256 = "5a0723ec5688592620ffa437f60a018aedaa0cf112c2ccd9504427c14f20033f"',
    ].join("\n"),
    "utf8",
  )

  return dir
}

describe("gen-third-party-notices.mjs (SEC-09)", () => {
  it("parses Cargo.toml runtime and target dependencies while excluding dev/build dependencies", () => {
    const deps = parseCargoTomlDependencies(
      [
        "[build-dependencies]",
        'tauri-build = "2"',
        "[dependencies]",
        'zip = "9"',
        'ring = { version = "0.17" } # crypto',
        "[dev-dependencies]",
        'proptest = "1"',
        "[target.'cfg(windows)'.dependencies]",
        'windows = { version = "0.62" }',
      ].join("\n"),
    )
    expect(deps).toEqual([
      { name: "ring", spec: "0.17", optional: false, target: null },
      { name: "windows", spec: "0.62", optional: false, target: "cfg(windows)" },
      { name: "zip", spec: "9", optional: false, target: null },
    ])
  })

  it("parses Cargo.lock versions deterministically and extracts PDFium metadata", () => {
    const lockMap = parseCargoLockVersions(
      [
        "[[package]]",
        'name = "base64"',
        'version = "0.22.1"',
        "[[package]]",
        'name = "base64"',
        'version = "0.21.7"',
      ].join("\n"),
    )
    expect(lockMap.get("base64")).toEqual(["0.21.7", "0.22.1"])

    const pdfium = parsePdfiumMetadata(
      [
        'export const PDFIUM_RELEASE_TAG = "chromium/8206"',
        'export const PDFIUM_LICENSE = "Apache-2.0"',
        'export const PDFIUM_WINDOWS_DLL_SHA256 = "5a0723ec5688592620ffa437f60a018aedaa0cf112c2ccd9504427c14f20033f"',
        '"pdfium-linux-x64.tgz": "d9a0530e58ba813240eb699ad47c1c699e4dd6f967941b4a76ca1e9e61f38d89"',
      ].join("\n"),
    )
    expect(pdfium.releaseTag).toBe("chromium/8206")
    expect(pdfium.license).toBe("Apache-2.0")
    expect(pdfium.archives).toHaveLength(1)
  })

  it("generates deterministic notices without timestamps and supports --check drift detection", () => {
    const dir = createFixtureRepo()
    try {
      const first = generateThirdPartyNotices(dir)
      const second = generateThirdPartyNotices(dir)
      expect(first).toBe(second)
      expect(first).toContain("pdfium-binaries")
      expect(first).toContain("Release Tag: chromium/8206")
      expect(first).toContain("License: Apache-2.0")
      expect(first).toContain("Chromium / PDFium")
      expect(first).toContain("FreeType")
      expect(first).toContain("OpenJPEG")
      expect(first).toContain("Little CMS (LCMS / lcms2)")
      expect(first).toContain("- react @ 19.2.4 (range: ^19.0.0) | License: MIT")
      expect(first).toContain("- windows @ 0.62.2 (range: 0.62) [target: cfg(windows)]")
      expect(first).not.toContain("proptest")
      expect(first).not.toContain("tauri-build")

      // --check fails when output file does not exist yet
      const missingErrors = []
      expect(
        runGenThirdPartyNoticesCli({
          argv: ["--check"],
          rootDir: dir,
          log: () => {},
          error: (m) => missingErrors.push(m),
        }),
      ).toBe(1)
      expect(missingErrors.join("\n")).toContain("missing")

      // write mode creates file and --check succeeds
      expect(
        runGenThirdPartyNoticesCli({
          argv: [],
          rootDir: dir,
          log: () => {},
          error: () => {},
        }),
      ).toBe(0)
      expect(
        runGenThirdPartyNoticesCli({
          argv: ["--check"],
          rootDir: dir,
          log: () => {},
          error: () => {},
        }),
      ).toBe(0)

      // tampering causes --check to fail closed with diff line info
      writeFileSync(join(dir, "THIRD-PARTY-NOTICES.txt"), `${first}\nTAMPERED\n`, "utf8")
      const driftErrors = []
      expect(
        runGenThirdPartyNoticesCli({
          argv: ["--check"],
          rootDir: dir,
          log: () => {},
          error: (m) => driftErrors.push(m),
        }),
      ).toBe(1)
      expect(driftErrors.join("\n")).toContain("out of date")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("keeps committed THIRD-PARTY-NOTICES.txt in sync with repo manifests and pinned PDFium tag", () => {
    const errors = []
    const code = runGenThirdPartyNoticesCli({
      argv: ["--check"],
      rootDir: REPO_ROOT,
      log: () => {},
      error: (m) => errors.push(m),
    })
    expect(code, errors.join("\n")).toBe(0)

    const committed = readFileSync(resolve(REPO_ROOT, "THIRD-PARTY-NOTICES.txt"), "utf8")
    expect(committed).toContain(`Release Tag: ${PDFIUM_RELEASE_TAG}`)
    expect(committed).toContain(`License: ${PDFIUM_LICENSE}`)
    expect(committed).toContain("FreeType")
    expect(committed).toContain("OpenJPEG")
    expect(committed).toContain("Little CMS (LCMS / lcms2)")
  })
})
