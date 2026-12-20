#!/usr/bin/env node
/**
 * verify-pdfium-archive.mjs — PDFium 预编译归档 SHA-256 供应链表校验 (D6.3 / D9.4)
 *
 * 锁定 bblanchon/pdfium-binaries 发布标签与四平台归档 SHA-256 摘要，
 * 供 build.yml / ci.yml / checks.yml / cross-platform-unsigned.yml 在解压前 fail-closed 验签，
 * 并作为 gen-sbom.mjs 的 PDFium 组件单一真源。
 *
 * Usage:
 *   node scripts/verify-pdfium-archive.mjs <asset-name> <archive-path>
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, statSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

export const PDFIUM_RELEASE_TAG = "chromium/8206"
export const PDFIUM_LICENSE = "Apache-2.0"

/** Official GitHub Release SHA-256 digests for bblanchon/pdfium-binaries@chromium/8206 */
export const PDFIUM_ARCHIVE_SHA256 = Object.freeze({
  "pdfium-linux-x64.tgz": "d9a0530e58ba813240eb699ad47c1c699e4dd6f967941b4a76ca1e9e61f38d89",
  "pdfium-mac-arm64.tgz": "ff8b91a67548f723170700a4b6ca68d4facf40c12996b503f33b7a8b440fbc45",
  "pdfium-mac-x64.tgz": "db2e919b147fb3135ee7a8c4ee6266facf0639c29c15f4b057b13d57a0101122",
  "pdfium-win-x64.tgz": "6b24b1d1247e2471ef90042546ec8500bffc3d6948b03c367bc148e87dd45489",
})

/** Pinned SHA-256 digest of the committed Windows x64 PDFium binary (`src-tauri/pdfium/pdfium.dll`). */
export const PDFIUM_WINDOWS_DLL_SHA256 =
  "5a0723ec5688592620ffa437f60a018aedaa0cf112c2ccd9504427c14f20033f"

export function verifyWindowsPdfiumDll(dllPath, expectedSha256 = PDFIUM_WINDOWS_DLL_SHA256) {
  assert.ok(/^[0-9a-f]{64}$/.test(expectedSha256), "Invalid pinned SHA-256 digest for pdfium.dll")
  const absPath = resolve(String(dllPath ?? ""))
  assert.ok(existsSync(absPath), `Windows PDFium DLL not found: ${absPath}`)
  const size = statSync(absPath).size
  assert.ok(size > 0, `Windows PDFium DLL is empty: ${absPath}`)
  const actual = createHash("sha256").update(readFileSync(absPath)).digest("hex")
  assert.equal(
    actual,
    expectedSha256,
    `Windows pdfium.dll SHA-256 mismatch: expected ${expectedSha256}, got ${actual}`,
  )
  return { ok: true, releaseTag: PDFIUM_RELEASE_TAG, assetName: "pdfium.dll", size, sha256: actual }
}

export function verifyPdfiumArchive(assetName, archivePath, expectedMap = PDFIUM_ARCHIVE_SHA256) {
  const key = String(assetName ?? "").trim()
  assert.ok(key && Object.prototype.hasOwnProperty.call(expectedMap, key), `Unknown PDFium archive asset: ${key || "(empty)"}`)
  const expected = expectedMap[key]
  assert.ok(/^[0-9a-f]{64}$/.test(expected), `Invalid pinned SHA-256 digest for ${key}`)

  const absPath = resolve(String(archivePath ?? ""))
  assert.ok(existsSync(absPath), `PDFium archive not found: ${absPath}`)
  const size = statSync(absPath).size
  assert.ok(size > 0, `PDFium archive is empty: ${absPath}`)

  const actual = createHash("sha256").update(readFileSync(absPath)).digest("hex")
  assert.equal(
    actual,
    expected,
    `PDFium SHA-256 mismatch for ${key} (${PDFIUM_RELEASE_TAG}): expected ${expected}, got ${actual}`,
  )
  return {
    ok: true,
    releaseTag: PDFIUM_RELEASE_TAG,
    assetName: key,
    size,
    sha256: actual,
  }
}

function main() {
  const args = process.argv.slice(2)
  if (args.includes("--print-tag")) {
    process.stdout.write(`${PDFIUM_RELEASE_TAG}\n`)
    return
  }
  if (args[0] === "--verify-windows-dll") {
    assert.ok(args[1], "usage: node scripts/verify-pdfium-archive.mjs --verify-windows-dll <dll-path>")
    const res = verifyWindowsPdfiumDll(args[1])
    console.log(JSON.stringify(res))
    return
  }
  const [assetName, archivePath] = args
  assert.ok(
    assetName && archivePath,
    "usage: node scripts/verify-pdfium-archive.mjs <asset-name> <archive-path>",
  )
  const expectedTag = process.env.PDFIUM_RELEASE_TAG?.trim()
  if (expectedTag) {
    assert.equal(
      expectedTag,
      PDFIUM_RELEASE_TAG,
      `PDFIUM_RELEASE_TAG mismatch: workflow=${expectedTag}, pinned=${PDFIUM_RELEASE_TAG}`,
    )
  }
  const res = verifyPdfiumArchive(assetName, archivePath)
  console.log(JSON.stringify(res))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main()
  } catch (err) {
    console.error(`[verify-pdfium-archive] FAIL: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}
