import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import { afterEach, describe, expect, it } from "vitest"
import {
  SKILL_BUNDLE_SIG_DOMAIN,
  SKILL_BUNDLE_SIGNATURE_SCHEMA,
  buildPublisherSigningMessage,
  generatePublisherKeypair,
  readZipEntries,
  signSkillBundleArchive,
  verifySkillBundleArchive,
  writeZipEntries,
} from "./sign-skill-bundle.mjs"

const tempDirs = []

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nb-sign-skill-test-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true })
  }
})

describe("sign-skill-bundle CLI (nbskill-sig/1 Ed25519)", () => {
  it("generates an Ed25519 keypair, signs a .nbskill.zip archive, and verifies trusted/untrusted/revoked/tampered states", () => {
    const dir = makeTempDir()
    const kp = generatePublisherKeypair("pub-official", "k2026")
    expect(Buffer.from(kp.publicKeyBase64, "base64").length).toBe(32)
    expect(kp.trustedEntry).toEqual({
      publisher_id: "pub-official",
      key_id: "k2026",
      public_key_base64: kp.publicKeyBase64,
      revoked: false,
    })

    const skillData = Buffer.from("# Demo A\n", "utf8")
    const skillHash = crypto.createHash("sha256").update(skillData).digest("hex")
    const sizeBuf = Buffer.alloc(8)
    sizeBuf.writeBigUInt64LE(BigInt(skillData.length))
    const contentHash = crypto
      .createHash("sha256")
      .update(skillHash, "utf8")
      .update(Buffer.from([0]))
      .update(sizeBuf)
      .update(Buffer.from("\n", "utf8"))
      .digest("hex")

    const manifestObj = {
      schema: "nbskill/1",
      schema_version: 1,
      id: "demo-a",
      name: "Demo A",
      version: "1.0.0",
      content_hash: contentHash,
      source: "test",
      trust_level: "untrusted",
      min_nb_version: "2.0.0",
      deps: [],
      allowlist: { readable_state: [], writable_artifacts: [] },
      files: [{ path: "skills/demo-a/skill.md", hash: skillHash, size: skillData.length }],
    }
    const manifestBytes = Buffer.from(`${JSON.stringify(manifestObj, null, 2)}\n`, "utf8")
    const manifestSha = crypto.createHash("sha256").update(manifestBytes).digest("hex")
    const bundlePath = path.join(dir, "demo.nbskill.zip")
    fs.writeFileSync(
      bundlePath,
      writeZipEntries([
        { name: "manifest.json", data: manifestBytes },
        { name: "skills/demo-a/skill.md", data: skillData },
      ]),
    )

    // Unsigned check before signing
    expect(verifySkillBundleArchive({ bundlePath })).toMatchObject({
      ok: true,
      signature_status: "unsigned",
      publisher_verified: false,
    })

    // Exact domain separation payload matches Rust `build_publisher_signing_message`
    const msg = buildPublisherSigningMessage(manifestObj, manifestSha).toString("utf8")
    expect(msg).toBe(
      `${SKILL_BUNDLE_SIG_DOMAIN}\nid=demo-a\nversion=1.0.0\ncontent_hash=${contentHash}\nmanifest_sha256=${manifestSha}\n`,
    )

    // Sign bundle
    const signedPath = path.join(dir, "demo-signed.nbskill.zip")
    const signed = signSkillBundleArchive({
      bundlePath,
      outPath: signedPath,
      privateKeyPem: kp.privateKeyPem,
      publisherId: "pub-official",
      keyId: "k2026",
      signedAt: "2026-12-20T00:00:00Z",
    })
    expect(signed.signature.schema).toBe(SKILL_BUNDLE_SIGNATURE_SCHEMA)
    expect(signed.signature.manifest_sha256).toBe(manifestSha)
    expect(fs.readFileSync(`${signedPath}.sha256`, "utf8")).toContain(manifestSha)

    // Verified against trusted key -> verified_trusted
    expect(
      verifySkillBundleArchive({ bundlePath: signedPath, trustedKeys: [kp.trustedEntry] }),
    ).toEqual({
      ok: true,
      publisher_verified: true,
      publisher_id: "pub-official",
      signature_status: "verified_trusted",
    })

    // Verified without trusted key -> verified_untrusted_key
    expect(verifySkillBundleArchive({ bundlePath: signedPath, trustedKeys: [] })).toEqual({
      ok: true,
      publisher_verified: false,
      publisher_id: "pub-official",
      signature_status: "verified_untrusted_key",
    })

    // Revoked key -> fail-closed
    expect(
      verifySkillBundleArchive({
        bundlePath: signedPath,
        trustedKeys: [{ ...kp.trustedEntry, revoked: true }],
      }),
    ).toMatchObject({
      ok: false,
      signature_status: "revoked",
    })

    // Tampered manifest -> fail-closed
    const tamperedPath = path.join(dir, "demo-tampered.nbskill.zip")
    fs.writeFileSync(
      tamperedPath,
      writeZipEntries([
        {
          name: "manifest.json",
          data: Buffer.from(JSON.stringify({ ...manifestObj, version: "1.0.1" }), "utf8"),
        },
        {
          name: "signature.json",
          data: Buffer.from(JSON.stringify(signed.signature), "utf8"),
        },
      ]),
    )
    expect(
      verifySkillBundleArchive({ bundlePath: tamperedPath, trustedKeys: [kp.trustedEntry] }),
    ).toMatchObject({
      ok: false,
      signature_status: "invalid",
    })

    // Undeclared archive entry smuggling -> fail-closed
    const smuggledPath = path.join(dir, "demo-smuggled.nbskill.zip")
    fs.writeFileSync(
      smuggledPath,
      writeZipEntries([
        { name: "manifest.json", data: manifestBytes },
        { name: "signature.json", data: Buffer.from(JSON.stringify(signed.signature), "utf8") },
        { name: "skills/demo-a/skill.md", data: skillData },
        { name: "skills/demo-a/evil.sh", data: Buffer.from("echo smuggled\n", "utf8") },
      ]),
    )
    expect(
      verifySkillBundleArchive({ bundlePath: smuggledPath, trustedKeys: [kp.trustedEntry] }),
    ).toMatchObject({
      ok: false,
      signature_status: "invalid",
    })

    // Unsigned archive smuggling / tampering MUST also fail closed
    const unsignedSmuggledPath = path.join(dir, "demo-unsigned-smuggled.nbskill.zip")
    fs.writeFileSync(
      unsignedSmuggledPath,
      writeZipEntries([
        { name: "manifest.json", data: manifestBytes },
        { name: "skills/demo-a/skill.md", data: skillData },
        { name: "skills/demo-a/extra.md", data: Buffer.from("smuggled\n", "utf8") },
      ]),
    )
    expect(verifySkillBundleArchive({ bundlePath: unsignedSmuggledPath })).toMatchObject({
      ok: false,
      signature_status: "invalid",
    })

    // signSkillBundleArchive MUST refuse to sign tampered/smuggled archives before emitting a signature
    expect(() =>
      signSkillBundleArchive({
        bundlePath: unsignedSmuggledPath,
        outPath: path.join(dir, "should-not-exist.nbskill.zip"),
        privateKeyPem: kp.privateKeyPem,
        publisherId: "pub-official",
        keyId: "k2026",
      }),
    ).toThrow(/Refusing to sign invalid archive/)

    // Empty files list with forged content_hash MUST fail closed
    const emptyForgedPath = path.join(dir, "demo-empty-forged.nbskill.zip")
    fs.writeFileSync(
      emptyForgedPath,
      writeZipEntries([
        {
          name: "manifest.json",
          data: Buffer.from(
            JSON.stringify({ ...manifestObj, files: [], content_hash: "a".repeat(64) }),
            "utf8",
          ),
        },
      ]),
    )
    expect(verifySkillBundleArchive({ bundlePath: emptyForgedPath })).toMatchObject({
      ok: false,
      signature_status: "invalid",
    })

    // D9.2: C-007 single-source script extensions (.py / .js) & non-allowlisted (.bin) MUST be rejected before signing/verifying
    const badCases = [
      { badPath: "skills/demo-a/evil.py", expectedErr: /executable archive entry rejected/i },
      { badPath: "skills/demo-a/hook.js", expectedErr: /executable archive entry rejected/i },
      { badPath: "skills/demo-a/blob.bin", expectedErr: /executable archive entry rejected/i },
      { badPath: "skills/demo-a/blob.dat", expectedErr: /entry outside extension allowlist/i },
      { badPath: "skills/demo-a/.nb-review-receipt.json", expectedErr: /forged review receipt entry rejected/i },
      { badPath: "C:/evil/skill.md", expectedErr: /unsafe archive entry path/i },
    ]
    for (const { badPath, expectedErr } of badCases) {
      const badData = Buffer.from("print(1)\n", "utf8")
      const badHash = crypto.createHash("sha256").update(badData).digest("hex")
      const badSizeBuf = Buffer.alloc(8)
      badSizeBuf.writeBigUInt64LE(BigInt(badData.length))
      const badContentHash = crypto
        .createHash("sha256")
        .update(badHash, "utf8")
        .update(Buffer.from([0]))
        .update(badSizeBuf)
        .update(Buffer.from("\n", "utf8"))
        .digest("hex")
      const badManifest = Buffer.from(
        JSON.stringify({
          ...manifestObj,
          files: [{ path: badPath, hash: badHash, size: badData.length }],
          content_hash: badContentHash,
        }),
        "utf8",
      )
      const safeFileTag = badPath.replace(/[^a-zA-Z0-9._-]+/g, "_")
      const badBundlePath = path.join(dir, `bad-${safeFileTag}.nbskill.zip`)
      fs.writeFileSync(
        badBundlePath,
        writeZipEntries([
          { name: "manifest.json", data: badManifest },
          { name: badPath, data: badData },
        ]),
      )
      const verifyBad = verifySkillBundleArchive({ bundlePath: badBundlePath })
      expect(verifyBad).toMatchObject({
        ok: false,
        signature_status: "invalid",
      })
      expect(verifyBad.error).toMatch(expectedErr)
      expect(() =>
        signSkillBundleArchive({
          bundlePath: badBundlePath,
          outPath: path.join(dir, `signed-${safeFileTag}.nbskill.zip`),
          privateKeyPem: kp.privateKeyPem,
          publisherId: "pub-official",
          keyId: "k2026",
        }),
      ).toThrow(expectedErr)
    }

    // D9.2: Zip bomb compression ratio (> 100x on 256 KiB entry) MUST fail closed
    const bombBuf = writeZipEntries([
      { name: "skills/demo-a/skill.md", data: Buffer.alloc(256 * 1024, "A") },
    ])
    expect(() => readZipEntries(bombBuf)).toThrow(/compression ratio exceeded/i)
  })
})
