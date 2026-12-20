import { describe, expect, it } from "vitest"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import {
  PDFIUM_ARCHIVE_SHA256,
  PDFIUM_RELEASE_TAG,
  verifyPdfiumArchive,
} from "./verify-pdfium-archive.mjs"

describe("verify-pdfium-archive (D6.3 / D9.4 supply-chain integrity)", () => {
  it("pins 64-char hex SHA-256 digests for all 4 desktop platforms", () => {
    expect(PDFIUM_RELEASE_TAG).toMatch(/^chromium\/\d+$/)
    for (const asset of [
      "pdfium-linux-x64.tgz",
      "pdfium-mac-arm64.tgz",
      "pdfium-mac-x64.tgz",
      "pdfium-win-x64.tgz",
    ]) {
      expect(PDFIUM_ARCHIVE_SHA256[asset]).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  it("verifies matching digest and fails closed on mismatch, empty, missing, or unknown asset", () => {
    const dir = mkdtempSync(join(tmpdir(), "pdfium-verify-"))
    try {
      const payload = Buffer.from("synthetic-pdfium-tarball-content")
      const digest = createHash("sha256").update(payload).digest("hex")
      const file = join(dir, "pdfium-linux-x64.tgz")
      writeFileSync(file, payload)

      const ok = verifyPdfiumArchive("pdfium-linux-x64.tgz", file, { "pdfium-linux-x64.tgz": digest })
      expect(ok.ok).toBe(true)
      expect(ok.sha256).toBe(digest)

      expect(() =>
        verifyPdfiumArchive("pdfium-linux-x64.tgz", file, { "pdfium-linux-x64.tgz": "0".repeat(64) }),
      ).toThrow("PDFium SHA-256 mismatch")

      expect(() => verifyPdfiumArchive("pdfium-unknown.tgz", file)).toThrow("Unknown PDFium archive asset")
      expect(() => verifyPdfiumArchive("pdfium-linux-x64.tgz", join(dir, "missing.tgz"))).toThrow(
        "PDFium archive not found",
      )

      const emptyFile = join(dir, "empty.tgz")
      writeFileSync(emptyFile, "")
      expect(() =>
        verifyPdfiumArchive("pdfium-linux-x64.tgz", emptyFile, { "pdfium-linux-x64.tgz": digest }),
      ).toThrow("PDFium archive is empty")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
