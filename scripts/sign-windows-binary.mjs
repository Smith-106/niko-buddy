/**
 * Windows Authenticode signing hook invoked by Tauri `bundle.windows.signCommand`.
 *
 * Supports two signing backends BEFORE Tauri computes the `.exe.sig` minisign updater
 * signature (guaranteeing Authenticode never invalidates `.exe.sig`):
 *   1. PFX certificate (`WINDOWS_CODESIGN_CERT_PFX_PATH` + `WINDOWS_CODESIGN_CERT_PASSWORD`)
 *   2. Azure Trusted Signing via OIDC (`AZURE_CODESIGN_ENDPOINT` + `AZURE_CODESIGN_ACCOUNT` +
 *      `AZURE_CODESIGN_PROFILE` + `AZURE_CODESIGN_DLIB_PATH`)
 *
 * When neither backend is provisioned (local dev or unsigned CI builds), exits 0 cleanly
 * as a no-op. When provisioned, signs the binary and immediately runs `signtool verify /pa /v`.
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

export const TRUSTED_SIGNING_CLIENT_VERSION = "1.0.95"
export const TRUSTED_SIGNING_NUPKG_SHA256 =
  "3bfcf1e0a3cb42af1692f0a8ed45c15de070c2de86f28a59b2795d904d8a920f"
export const TRUSTED_SIGNING_DLIB_SHA256 =
  "a359b420f676bc0223a379a84ca8369588ae7f265fd4f3e761e3425cba376916"

export function verifyTrustedSigningDigest(kind, filePath, overrideSha256 = "") {
  const defaultExpected =
    kind === "nupkg"
      ? TRUSTED_SIGNING_NUPKG_SHA256
      : kind === "dlib"
        ? TRUSTED_SIGNING_DLIB_SHA256
        : ""
  const expected = String(overrideSha256 || defaultExpected).trim().toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(expected)) {
    throw new Error(`[sign-windows-binary] invalid expected SHA-256 for ${kind}: ${expected || "(empty)"}`)
  }
  const absPath = resolve(String(filePath ?? ""))
  if (!existsSync(absPath) || statSync(absPath).size === 0) {
    throw new Error(`[sign-windows-binary] ${kind} file missing or empty: ${absPath}`)
  }
  const actual = createHash("sha256").update(readFileSync(absPath)).digest("hex")
  if (actual !== expected) {
    throw new Error(
      `[sign-windows-binary] ${kind} SHA-256 mismatch (fail-closed): expected ${expected}, got ${actual}`,
    )
  }
  return { ok: true, kind, version: TRUSTED_SIGNING_CLIENT_VERSION, sha256: actual }
}

export function findSigntool(env = process.env) {
  if (env.SIGNTOOL_PATH && existsSync(env.SIGNTOOL_PATH)) {
    return env.SIGNTOOL_PATH
  }
  const kitsBin = "C:\\Program Files (x86)\\Windows Kits\\10\\bin"
  if (!existsSync(kitsBin)) return null
  const versions = readdirSync(kitsBin)
    .filter((entry) => /^\d+\./.test(entry))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
  for (const ver of versions) {
    const candidate = join(kitsBin, ver, "x64", "signtool.exe")
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * Resolves the active Windows Authenticode signing plan from environment variables.
 * Fails closed (throws) when Azure Trusted Signing is partially configured.
 */
export function resolveSigningPlan(env = process.env) {
  const pfxPath = env.WINDOWS_CODESIGN_CERT_PFX_PATH?.trim() || ""
  const azureEndpoint = env.AZURE_CODESIGN_ENDPOINT?.trim() || ""

  if (pfxPath) {
    return {
      mode: "pfx",
      pfxPath,
      password: env.WINDOWS_CODESIGN_CERT_PASSWORD ?? "",
      timestampUrl: env.WINDOWS_CODESIGN_TIMESTAMP_URL?.trim() || "https://timestamp.digicert.com",
    }
  }

  if (azureEndpoint) {
    const account = env.AZURE_CODESIGN_ACCOUNT?.trim() || ""
    const profile = env.AZURE_CODESIGN_PROFILE?.trim() || ""
    const dlibPath = env.AZURE_CODESIGN_DLIB_PATH?.trim() || ""
    if (!account || !profile) {
      throw new Error(
        "[sign-windows-binary] AZURE_CODESIGN_ENDPOINT is set but AZURE_CODESIGN_ACCOUNT or AZURE_CODESIGN_PROFILE is missing",
      )
    }
    if (!dlibPath) {
      throw new Error(
        "[sign-windows-binary] AZURE_CODESIGN_ENDPOINT is set but AZURE_CODESIGN_DLIB_PATH is missing",
      )
    }
    return {
      mode: "azure-trusted-signing",
      endpoint: azureEndpoint,
      account,
      profile,
      dlibPath,
      timestampUrl: env.WINDOWS_CODESIGN_TIMESTAMP_URL?.trim() || "https://timestamp.acs.microsoft.com",
    }
  }

  return { mode: "noop" }
}

export function buildSigntoolSignArgs(plan, targetFile, metadataPath = "") {
  if (plan.mode === "pfx") {
    return [
      "sign",
      "/fd",
      "SHA256",
      "/tr",
      plan.timestampUrl,
      "/td",
      "SHA256",
      "/f",
      plan.pfxPath,
      "/p",
      plan.password,
      targetFile,
    ]
  }
  if (plan.mode === "azure-trusted-signing") {
    if (!metadataPath) {
      throw new Error("[sign-windows-binary] metadataPath is required for Azure Trusted Signing")
    }
    return [
      "sign",
      "/v",
      "/fd",
      "SHA256",
      "/tr",
      plan.timestampUrl,
      "/td",
      "SHA256",
      "/dlib",
      plan.dlibPath,
      "/dmdf",
      metadataPath,
      targetFile,
    ]
  }
  throw new Error(`[sign-windows-binary] unsupported signing mode: ${plan.mode}`)
}

function main() {
  const args = process.argv.slice(2)
  if (args[0] === "--verify-trusted-signing-nupkg") {
    const res = verifyTrustedSigningDigest("nupkg", args[1], process.env.AZURE_CODESIGN_NUPKG_SHA256)
    console.log(JSON.stringify(res))
    return
  }
  if (args[0] === "--verify-trusted-signing-dlib") {
    const res = verifyTrustedSigningDigest("dlib", args[1], process.env.AZURE_CODESIGN_DLIB_SHA256)
    console.log(JSON.stringify(res))
    return
  }
  const plan = resolveSigningPlan(process.env)
  if (plan.mode === "noop") {
    process.exit(0)
  }

  const targetFile = process.argv[2]
  if (!targetFile || !existsSync(targetFile)) {
    console.error(`[sign-windows-binary] target binary not found: ${targetFile ?? "(missing)"}`)
    process.exit(1)
  }

  if (plan.mode === "pfx" && !existsSync(plan.pfxPath)) {
    console.error(`[sign-windows-binary] PFX certificate path not found: ${plan.pfxPath}`)
    process.exit(1)
  }
  if (plan.mode === "azure-trusted-signing" && !existsSync(plan.dlibPath)) {
    console.error(`[sign-windows-binary] Azure.CodeSigning.Dlib.dll not found: ${plan.dlibPath}`)
    process.exit(1)
  }

  const signtool = findSigntool(process.env)
  if (!signtool) {
    console.error("[sign-windows-binary] signtool.exe not found in Windows SDK path")
    process.exit(1)
  }

  let tempDir = null
  try {
    let metadataPath = ""
    if (plan.mode === "azure-trusted-signing") {
      tempDir = mkdtempSync(join(tmpdir(), "nb-azure-sign-"))
      mkdirSync(tempDir, { recursive: true })
      metadataPath = join(tempDir, "metadata.json")
      writeFileSync(
        metadataPath,
        JSON.stringify(
          {
            Endpoint: plan.endpoint,
            CodeSigningAccountName: plan.account,
            CertificateProfileName: plan.profile,
          },
          null,
          2,
        ),
        "utf8",
      )
    }
    const signArgs = buildSigntoolSignArgs(plan, targetFile, metadataPath)
    execFileSync(signtool, signArgs, { stdio: "inherit" })
    execFileSync(signtool, ["verify", "/pa", "/v", targetFile], { stdio: "inherit" })
  } finally {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true })
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main()
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
}
