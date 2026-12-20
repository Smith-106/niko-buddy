import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  buildSigntoolSignArgs,
  resolveSigningPlan,
  TRUSTED_SIGNING_CLIENT_VERSION,
  TRUSTED_SIGNING_DLIB_SHA256,
  TRUSTED_SIGNING_NUPKG_SHA256,
  verifyTrustedSigningDigest,
} from "./sign-windows-binary.mjs"

describe("sign-windows-binary (D6.3 / D9.4 pre-minisign PFX & Azure Trusted Signing)", () => {
  it("returns noop when no Authenticode backend is configured", () => {
    expect(resolveSigningPlan({})).toEqual({ mode: "noop" })
  })

  it("resolves PFX signing plan and builds SHA-256 + RFC 3161 signtool arguments", () => {
    const plan = resolveSigningPlan({
      WINDOWS_CODESIGN_CERT_PFX_PATH: "C:\\temp\\cert.pfx",
      WINDOWS_CODESIGN_CERT_PASSWORD: "secret",
      WINDOWS_CODESIGN_TIMESTAMP_URL: "http://timestamp.sectigo.com",
    })
    expect(plan).toEqual({
      mode: "pfx",
      pfxPath: "C:\\temp\\cert.pfx",
      password: "secret",
      timestampUrl: "http://timestamp.sectigo.com",
    })
    expect(buildSigntoolSignArgs(plan, "C:\\out\\niko-buddy.exe")).toEqual([
      "sign",
      "/fd",
      "SHA256",
      "/tr",
      "http://timestamp.sectigo.com",
      "/td",
      "SHA256",
      "/f",
      "C:\\temp\\cert.pfx",
      "/p",
      "secret",
      "C:\\out\\niko-buddy.exe",
    ])
  })

  it("resolves Azure Trusted Signing OIDC plan and builds /dlib + /dmdf arguments", () => {
    const plan = resolveSigningPlan({
      AZURE_CODESIGN_ENDPOINT: "https://eus.codesigning.azure.net/",
      AZURE_CODESIGN_ACCOUNT: "niko-buddy-acct",
      AZURE_CODESIGN_PROFILE: "niko-buddy-pub",
      AZURE_CODESIGN_DLIB_PATH: "C:\\dlib\\Azure.CodeSigning.Dlib.dll",
    })
    expect(plan).toEqual({
      mode: "azure-trusted-signing",
      endpoint: "https://eus.codesigning.azure.net/",
      account: "niko-buddy-acct",
      profile: "niko-buddy-pub",
      dlibPath: "C:\\dlib\\Azure.CodeSigning.Dlib.dll",
      timestampUrl: "https://timestamp.acs.microsoft.com",
    })
    expect(buildSigntoolSignArgs(plan, "C:\\out\\installer.exe", "C:\\tmp\\meta.json")).toEqual([
      "sign",
      "/v",
      "/fd",
      "SHA256",
      "/tr",
      "https://timestamp.acs.microsoft.com",
      "/td",
      "SHA256",
      "/dlib",
      "C:\\dlib\\Azure.CodeSigning.Dlib.dll",
      "/dmdf",
      "C:\\tmp\\meta.json",
      "C:\\out\\installer.exe",
    ])
  })

  it("fails closed when Azure Trusted Signing is partially configured", () => {
    expect(() =>
      resolveSigningPlan({
        AZURE_CODESIGN_ENDPOINT: "https://eus.codesigning.azure.net/",
        AZURE_CODESIGN_ACCOUNT: "acct-only",
      }),
    ).toThrow("AZURE_CODESIGN_ACCOUNT or AZURE_CODESIGN_PROFILE is missing")

    expect(() =>
      resolveSigningPlan({
        AZURE_CODESIGN_ENDPOINT: "https://eus.codesigning.azure.net/",
        AZURE_CODESIGN_ACCOUNT: "acct",
        AZURE_CODESIGN_PROFILE: "profile",
      }),
    ).toThrow("AZURE_CODESIGN_DLIB_PATH is missing")
  })

  it("pins Microsoft.Trusted.Signing.Client SHA-256 digests and fails closed on mismatch", () => {
    expect(TRUSTED_SIGNING_CLIENT_VERSION).toBe("1.0.95")
    expect(TRUSTED_SIGNING_NUPKG_SHA256).toMatch(/^[0-9a-f]{64}$/)
    expect(TRUSTED_SIGNING_DLIB_SHA256).toMatch(/^[0-9a-f]{64}$/)
    const dir = mkdtempSync(join(tmpdir(), "sign-win-"))
    try {
      const sample = join(dir, "sample.dll")
      writeFileSync(sample, "trusted-signing-bytes")
      const digest = createHash("sha256").update("trusted-signing-bytes").digest("hex")
      expect(verifyTrustedSigningDigest("dlib", sample, digest)).toMatchObject({
        ok: true,
        kind: "dlib",
        sha256: digest,
      })
      expect(() => verifyTrustedSigningDigest("dlib", sample, "0".repeat(64))).toThrow(
        "SHA-256 mismatch (fail-closed)",
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
