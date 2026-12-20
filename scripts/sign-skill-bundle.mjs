#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * Offline Ed25519 publisher signing & verification CLI for Niko Buddy `nbskill/1` bundles.
 *
 * Matches `src-tauri/src/commands/skill_bundle_manifest.rs` (`nbskill-sig/1` +
 * domain separation `niko-buddy:nbskill/1:publisher-sig:v1`) byte-for-byte.
 *
 * Commands:
 *   node scripts/sign-skill-bundle.mjs keygen --publisher-id <id> --key-id <kid> --out-dir <dir>
 *   node scripts/sign-skill-bundle.mjs sign --bundle <file.nbskill.zip> --key <private.pem> \
 *        --publisher-id <id> --key-id <kid> [--out <signed.nbskill.zip>]
 *   node scripts/sign-skill-bundle.mjs verify --bundle <file.nbskill.zip> [--trusted <trusted-publishers.json>]
 */

import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import zlib from "node:zlib"
import { fileURLToPath } from "node:url"

export const SKILL_BUNDLE_SIGNATURE_SCHEMA = "nbskill-sig/1"
export const SKILL_BUNDLE_SIG_DOMAIN = "niko-buddy:nbskill/1:publisher-sig:v1"
export const SKILL_BUNDLE_MANIFEST_FILE = "manifest.json"
export const SKILL_BUNDLE_SIGNATURE_FILE = "signature.json"

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex")
const MAX_ZIP_ENTRIES = 512
const MAX_ZIP_ENTRY_BYTES = 32 * 1024 * 1024
const MAX_ZIP_TOTAL_BYTES = 32 * 1024 * 1024
const MAX_COMPRESSION_RATIO = 100
const ENTRY_RATIO_MIN_UNCOMPRESSED = 64 * 1024
const TOTAL_RATIO_MIN_UNCOMPRESSED = 1024 * 1024
const SKILL_BUNDLE_REVIEW_RECEIPT_FILE = ".nb-review-receipt.json"
const ALLOWED_EXTENSIONS = new Set([".md", ".txt", ".json", ".yaml", ".csv", ".png", ".svg"])
const C007_CONTRACT_PATH = new URL("../src/lib/novel/c007-executable-extensions.json", import.meta.url)
const EXECUTABLE_EXTENSIONS = new Set(
  JSON.parse(fs.readFileSync(C007_CONTRACT_PATH, "utf8")).executableExtensions.map((ext) => {
    const cleaned = String(ext).trim().toLowerCase()
    return cleaned.startsWith(".") ? cleaned : `.${cleaned}`
  }),
)

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex")
}

function crc32(buf) {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * Read entries from a standard non-ZIP64 zip archive (Stored or Deflated).
 * Returns array of `{ name: string, data: Buffer, method: number }`.
 */
export function readZipEntries(zipBuffer) {
  let eocdOffset = -1
  const minOffset = Math.max(0, zipBuffer.length - 65557)
  for (let i = zipBuffer.length - 22; i >= minOffset; i -= 1) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid zip archive: EOCD signature not found")
  }
  const entryCount = zipBuffer.readUInt16LE(eocdOffset + 10)
  if (entryCount > MAX_ZIP_ENTRIES) {
    throw new Error(`Zip archive entry count ${entryCount} exceeds MAX_ZIP_ENTRIES=${MAX_ZIP_ENTRIES}`)
  }
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16)
  const entries = []
  const seenLower = new Set()
  let cursor = cdOffset
  let totalUncompressed = 0
  let totalCompressed = 0

  for (let i = 0; i < entryCount; i += 1) {
    if (zipBuffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`Invalid zip central directory header at index ${i}`)
    }
    const method = zipBuffer.readUInt16LE(cursor + 10)
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20)
    const uncompressedSize = zipBuffer.readUInt32LE(cursor + 24)
    if (uncompressedSize > MAX_ZIP_ENTRY_BYTES) {
      throw new Error(`Zip entry uncompressed size ${uncompressedSize} exceeds MAX_ZIP_ENTRY_BYTES`)
    }
    const nameLen = zipBuffer.readUInt16LE(cursor + 28)
    const extraLen = zipBuffer.readUInt16LE(cursor + 30)
    const commentLen = zipBuffer.readUInt16LE(cursor + 32)
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42)
    const name = zipBuffer.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8")
    cursor += 46 + nameLen + extraLen + commentLen
    if (!name.endsWith("/")) {
      const lowered = name.toLowerCase()
      if (seenLower.has(lowered)) {
        throw new Error(`Duplicate or case-colliding zip entry rejected: ${name}`)
      }
      seenLower.add(lowered)
    }

    if (zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid zip local file header for '${name}'`)
    }
    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const rawCompressed = zipBuffer.subarray(dataStart, dataStart + compressedSize)
    let data
    if (method === 0) {
      if (rawCompressed.length > MAX_ZIP_ENTRY_BYTES) {
        throw new Error(`Stored zip entry '${name}' exceeds MAX_ZIP_ENTRY_BYTES`)
      }
      data = Buffer.from(rawCompressed)
    } else if (method === 8) {
      data = zlib.inflateRawSync(rawCompressed, { maxOutputLength: MAX_ZIP_ENTRY_BYTES })
    } else {
      throw new Error(`Unsupported zip compression method ${method} for '${name}'`)
    }
    if (
      data.length >= ENTRY_RATIO_MIN_UNCOMPRESSED &&
      data.length > Math.max(1, compressedSize) * MAX_COMPRESSION_RATIO
    ) {
      throw new Error(
        `Zip bomb compression ratio exceeded for entry '${name}' (${data.length} / ${Math.max(1, compressedSize)} > ${MAX_COMPRESSION_RATIO}x)`,
      )
    }
    totalUncompressed += data.length
    totalCompressed += compressedSize
    if (totalUncompressed > MAX_ZIP_TOTAL_BYTES) {
      throw new Error(`Zip archive total uncompressed size exceeds MAX_ZIP_TOTAL_BYTES=${MAX_ZIP_TOTAL_BYTES}`)
    }
    if (
      totalUncompressed >= TOTAL_RATIO_MIN_UNCOMPRESSED &&
      totalUncompressed > Math.max(1, totalCompressed) * MAX_COMPRESSION_RATIO
    ) {
      throw new Error(
        `Zip archive total bomb compression ratio exceeded (${totalUncompressed} / ${Math.max(1, totalCompressed)} > ${MAX_COMPRESSION_RATIO}x)`,
      )
    }
    entries.push({ name, data, method })
  }
  return entries
}

/**
 * Write entries to a deterministic Deflated zip archive.
 */
export function writeZipEntries(entries) {
  const localParts = []
  const cdParts = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8")
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data)
    const compressed = zlib.deflateRawSync(raw)
    const crc = crc32(raw)

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4) // version needed
    localHeader.writeUInt16LE(0x0800, 6) // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8) // Deflate
    localHeader.writeUInt16LE(0, 10) // mod time
    localHeader.writeUInt16LE(0x5421, 12) // fixed deterministic date
    localHeader.writeUInt32LE(crc, 14)
    localHeader.writeUInt32LE(compressed.length, 18)
    localHeader.writeUInt32LE(raw.length, 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(0, 28)

    localParts.push(localHeader, nameBuf, compressed)

    const cdHeader = Buffer.alloc(46)
    cdHeader.writeUInt32LE(0x02014b50, 0)
    cdHeader.writeUInt16LE(20, 4)
    cdHeader.writeUInt16LE(20, 6)
    cdHeader.writeUInt16LE(0x0800, 8)
    cdHeader.writeUInt16LE(8, 10)
    cdHeader.writeUInt16LE(0, 12)
    cdHeader.writeUInt16LE(0x5421, 14)
    cdHeader.writeUInt32LE(crc, 16)
    cdHeader.writeUInt32LE(compressed.length, 20)
    cdHeader.writeUInt32LE(raw.length, 24)
    cdHeader.writeUInt16LE(nameBuf.length, 28)
    cdHeader.writeUInt16LE(0, 30)
    cdHeader.writeUInt16LE(0, 32)
    cdHeader.writeUInt16LE(0, 34)
    cdHeader.writeUInt16LE(0, 36)
    cdHeader.writeUInt32LE(0, 38)
    cdHeader.writeUInt32LE(offset, 42)
    cdParts.push(cdHeader, nameBuf)

    offset += localHeader.length + nameBuf.length + compressed.length
  }

  const cdBuf = Buffer.concat(cdParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, cdBuf, eocd])
}

export function extractRawEd25519PublicKeyBase64(keyObject) {
  const pubKey = keyObject.type === "private" ? crypto.createPublicKey(keyObject) : keyObject
  const spki = pubKey.export({ type: "spki", format: "der" })
  if (spki.length !== 44 || !spki.subarray(0, 12).equals(ED25519_SPKI_PREFIX)) {
    throw new Error("Key is not a standard Ed25519 key")
  }
  return spki.subarray(12).toString("base64")
}

export function rawEd25519PublicKeyToKeyObject(publicKeyBase64) {
  const raw = Buffer.from(String(publicKeyBase64).trim(), "base64")
  if (raw.length !== 32) {
    throw new Error(`Invalid Ed25519 public key length ${raw.length} (expected 32 bytes)`)
  }
  return crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
    format: "der",
    type: "spki",
  })
}

export function generatePublisherKeypair(publisherId, keyId) {
  const pid = String(publisherId ?? "").trim()
  const kid = String(keyId ?? "").trim()
  if (!pid || !kid) {
    throw new Error("publisher_id and key_id must be non-empty")
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519")
  const publicKeyBase64 = extractRawEd25519PublicKeyBase64(publicKey)
  return {
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    publicKeyBase64,
    trustedEntry: {
      publisher_id: pid,
      key_id: kid,
      public_key_base64: publicKeyBase64,
      revoked: false,
    },
  }
}

export function buildPublisherSigningMessage(manifest, manifestSha256) {
  return Buffer.from(
    `${SKILL_BUNDLE_SIG_DOMAIN}\nid=${manifest.id}\nversion=${manifest.version}\ncontent_hash=${manifest.content_hash}\nmanifest_sha256=${manifestSha256}\n`,
    "utf8",
  )
}

export function signManifestBytes({
  manifestBytes,
  privateKeyPem,
  publisherId,
  keyId,
  signedAt = new Date().toISOString(),
}) {
  const pid = String(publisherId ?? "").trim()
  const kid = String(keyId ?? "").trim()
  if (!pid || !kid) {
    throw new Error("publisher_id and key_id must be non-empty")
  }
  const manifest = JSON.parse(Buffer.from(manifestBytes).toString("utf8"))
  const manifestSha256 = sha256Hex(manifestBytes)
  const privateKey = crypto.createPrivateKey(privateKeyPem)
  const publicKeyBase64 = extractRawEd25519PublicKeyBase64(privateKey)
  const message = buildPublisherSigningMessage(manifest, manifestSha256)
  const signatureBase64 = crypto.sign(null, message, privateKey).toString("base64")

  return {
    schema: SKILL_BUNDLE_SIGNATURE_SCHEMA,
    algorithm: "ed25519",
    publisher_id: pid,
    key_id: kid,
    public_key_base64: publicKeyBase64,
    signature_base64: signatureBase64,
    manifest_sha256: manifestSha256,
    signed_at: signedAt,
  }
}

function verifyArchiveIntegrity(entries, manifest) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return { ok: false, error: "manifest.json must be a JSON object" }
  }
  if (!Array.isArray(manifest.files)) {
    return { ok: false, error: "manifest.files must be an array" }
  }
  if (typeof manifest.content_hash !== "string" || manifest.content_hash.length !== 64) {
    return { ok: false, error: "manifest.content_hash missing or invalid" }
  }
  const entryMap = new Map(entries.map((e) => [e.name, e.data]))
  const declaredFiles = manifest.files
  const declaredSet = new Set(declaredFiles.map((f) => f.path))
  for (const e of entries) {
    if (
      e.name.startsWith("/") ||
      e.name.includes("\\") ||
      e.name.includes(":") ||
      /[\x00-\x1f\x7f]/.test(e.name) ||
      e.name.split("/").includes("..")
    ) {
      return { ok: false, error: `unsafe archive entry path: ${e.name}` }
    }
    if (e.name.endsWith("/")) continue
    const baseName = path.posix.basename(e.name).toLowerCase()
    if (baseName === SKILL_BUNDLE_REVIEW_RECEIPT_FILE) {
      return { ok: false, error: `forged review receipt entry rejected: ${e.name}` }
    }
    const ext = path.posix.extname(e.name).toLowerCase()
    if (EXECUTABLE_EXTENSIONS.has(ext)) {
      return { ok: false, error: `executable archive entry rejected: ${e.name}` }
    }
    if (e.name !== SKILL_BUNDLE_MANIFEST_FILE && e.name !== SKILL_BUNDLE_SIGNATURE_FILE) {
      if (!ALLOWED_EXTENSIONS.has(ext)) {
        return { ok: false, error: `entry outside extension allowlist: ${e.name}` }
      }
      if (!declaredSet.has(e.name)) {
        return { ok: false, error: `undeclared archive entry: ${e.name}` }
      }
    }
  }
  const uniqueBlocks = new Map()
  for (const file of declaredFiles) {
    const data = entryMap.get(file.path)
    if (!data) {
      return { ok: false, error: `declared file missing: ${file.path}` }
    }
    const actualHash = sha256Hex(data)
    if (actualHash !== file.hash || data.length !== file.size) {
      return { ok: false, error: `file hash/size mismatch: ${file.path}` }
    }
    uniqueBlocks.set(actualHash, data.length)
  }
  const hasher = crypto.createHash("sha256")
  for (const hash of [...uniqueBlocks.keys()].sort()) {
    const sizeBuf = Buffer.alloc(8)
    sizeBuf.writeBigUInt64LE(BigInt(uniqueBlocks.get(hash)))
    hasher.update(hash, "utf8")
    hasher.update(Buffer.from([0]))
    hasher.update(sizeBuf)
    hasher.update(Buffer.from("\n", "utf8"))
  }
  const computedDigest = hasher.digest("hex")
  if (computedDigest !== manifest.content_hash) {
    return { ok: false, error: "manifest content_hash mismatch" }
  }
  return { ok: true }
}

export function signSkillBundleArchive({
  bundlePath,
  outPath = bundlePath,
  privateKeyPem,
  publisherId,
  keyId,
  signedAt = new Date().toISOString(),
}) {
  const zipBuf = fs.readFileSync(bundlePath)
  const entries = readZipEntries(zipBuf)
  const manifestEntry = entries.find((e) => e.name === SKILL_BUNDLE_MANIFEST_FILE)
  if (!manifestEntry) {
    throw new Error(`${SKILL_BUNDLE_MANIFEST_FILE} missing from archive: ${bundlePath}`)
  }
  const manifest = JSON.parse(manifestEntry.data.toString("utf8"))
  const integrity = verifyArchiveIntegrity(entries, manifest)
  if (!integrity.ok) {
    throw new Error(`Refusing to sign invalid archive (${bundlePath}): ${integrity.error}`)
  }
  const signatureObj = signManifestBytes({
    manifestBytes: manifestEntry.data,
    privateKeyPem,
    publisherId,
    keyId,
    signedAt,
  })
  const sigBytes = Buffer.from(`${JSON.stringify(signatureObj, null, 2)}\n`, "utf8")
  const filtered = entries.filter((e) => e.name !== SKILL_BUNDLE_SIGNATURE_FILE)
  filtered.push({ name: SKILL_BUNDLE_SIGNATURE_FILE, data: sigBytes, method: 8 })
  filtered.sort((a, b) => a.name.localeCompare(b.name))

  const signedZip = writeZipEntries(filtered)
  const tmpPath = `${outPath}.nb-sign-${process.pid}-${Date.now()}.tmp`
  fs.writeFileSync(tmpPath, signedZip)
  fs.renameSync(tmpPath, outPath)

  const sidecarPath = `${outPath}.sha256`
  const sidecarTmp = `${sidecarPath}.nb-sign-${process.pid}-${Date.now()}.tmp`
  fs.writeFileSync(sidecarTmp, `${signatureObj.manifest_sha256}  ${path.basename(outPath)}\n`, "utf8")
  fs.renameSync(sidecarTmp, sidecarPath)

  return {
    outPath,
    sidecarPath,
    signature: signatureObj,
  }
}

export function verifySkillBundleArchive({ bundlePath, trustedKeys = [] }) {
  const zipBuf = fs.readFileSync(bundlePath)
  const entries = readZipEntries(zipBuf)
  const manifestEntry = entries.find((e) => e.name === SKILL_BUNDLE_MANIFEST_FILE)
  if (!manifestEntry) {
    return { ok: false, signature_status: "invalid", error: "manifest.json missing" }
  }
  let manifest
  try {
    manifest = JSON.parse(manifestEntry.data.toString("utf8"))
  } catch {
    return { ok: false, signature_status: "invalid", error: "manifest.json invalid JSON" }
  }
  const integrity = verifyArchiveIntegrity(entries, manifest)
  if (!integrity.ok) {
    return { ok: false, signature_status: "invalid", error: integrity.error }
  }
  const sigEntry = entries.find((e) => e.name === SKILL_BUNDLE_SIGNATURE_FILE)
  if (!sigEntry) {
    return { ok: true, signature_status: "unsigned", publisher_verified: false, publisher_id: null }
  }
  const manifestSha256 = sha256Hex(manifestEntry.data)
  const sig = JSON.parse(sigEntry.data.toString("utf8"))
  if (sig.schema !== SKILL_BUNDLE_SIGNATURE_SCHEMA || String(sig.algorithm).toLowerCase() !== "ed25519") {
    return { ok: false, signature_status: "invalid", error: "unsupported schema or algorithm" }
  }
  if (sig.manifest_sha256 !== manifestSha256) {
    return { ok: false, signature_status: "invalid", error: "manifest_sha256 mismatch" }
  }
  const pubKeyObj = rawEd25519PublicKeyToKeyObject(sig.public_key_base64)
  const message = buildPublisherSigningMessage(manifest, manifestSha256)
  const sigBytes = Buffer.from(sig.signature_base64, "base64")
  if (sigBytes.length !== 64 || !crypto.verify(null, message, pubKeyObj, sigBytes)) {
    return { ok: false, signature_status: "invalid", error: "Ed25519 signature verification failed" }
  }
  const pkTrimmed = String(sig.public_key_base64).trim()
  if (
    trustedKeys.some(
      (k) =>
        k.revoked &&
        ((k.publisher_id === sig.publisher_id && k.key_id === sig.key_id) ||
          String(k.public_key_base64).trim() === pkTrimmed),
    )
  ) {
    return { ok: false, signature_status: "revoked", error: `publisher key '${sig.publisher_id}:${sig.key_id}' revoked` }
  }
  const trusted = trustedKeys.some(
    (k) =>
      !k.revoked &&
      k.publisher_id === sig.publisher_id &&
      k.key_id === sig.key_id &&
      String(k.public_key_base64).trim() === pkTrimmed,
  )
  return {
    ok: true,
    publisher_verified: trusted,
    publisher_id: sig.publisher_id,
    signature_status: trusted ? "verified_trusted" : "verified_untrusted_key",
  }
}

function parseCliArgs(argv) {
  const [command, ...rest] = argv
  const flags = {}
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]
    if (token.startsWith("--")) {
      const key = token.slice(2)
      const val = rest[i + 1]
      if (!val || val.startsWith("--")) {
        flags[key] = true
      } else {
        flags[key] = val
        i += 1
      }
    }
  }
  return { command, flags }
}

function runCli() {
  const { command, flags } = parseCliArgs(process.argv.slice(2))
  if (command === "keygen") {
    const kp = generatePublisherKeypair(flags["publisher-id"], flags["key-id"])
    const outDir = flags["out-dir"]
    if (outDir) {
      fs.mkdirSync(outDir, { recursive: true })
      fs.writeFileSync(path.join(outDir, `${flags["key-id"]}.private.pem`), kp.privateKeyPem, { mode: 0o600 })
      fs.writeFileSync(path.join(outDir, `${flags["key-id"]}.public.pem`), kp.publicKeyPem, "utf8")
      fs.writeFileSync(
        path.join(outDir, `${flags["key-id"]}.trusted-entry.json`),
        `${JSON.stringify(kp.trustedEntry, null, 2)}\n`,
        "utf8",
      )
    }
    console.log(JSON.stringify(kp.trustedEntry, null, 2))
    return
  }
  if (command === "sign") {
    const privateKeyPem = fs.readFileSync(flags.key, "utf8")
    const res = signSkillBundleArchive({
      bundlePath: flags.bundle,
      outPath: flags.out || flags.bundle,
      privateKeyPem,
      publisherId: flags["publisher-id"],
      keyId: flags["key-id"],
    })
    console.log(JSON.stringify(res, null, 2))
    return
  }
  if (command === "verify") {
    const trustedKeys = flags.trusted ? JSON.parse(fs.readFileSync(flags.trusted, "utf8")) : []
    const res = verifySkillBundleArchive({ bundlePath: flags.bundle, trustedKeys })
    console.log(JSON.stringify(res, null, 2))
    if (!res.ok) process.exit(1)
    return
  }
  console.error(
    "Usage: sign-skill-bundle.mjs <keygen|sign|verify> [--bundle <zip>] [--key <pem>] [--publisher-id <id>] [--key-id <kid>] [--out <zip>] [--out-dir <dir>] [--trusted <json>]",
  )
  process.exit(1)
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isDirectRun) {
  runCli()
}
