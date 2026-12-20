/**
 * Merges per-platform Tauri updater fragments into a unified cross-platform
 * `latest.json` and emits deterministic `SHA256SUMS.txt` over all staged release assets.
 * Cryptographic minisign Ed25519 signature verification is performed subsequently
 * by `scripts/verify-windows-release-assets.mjs --require-all-platforms`.
 *
 * Usage:
 *   node scripts/merge-release-manifests.mjs <release-assets-dir>
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

export function mergePlatformManifests({ version, notes, pubDate, fragments }) {
  assert.ok(typeof version === "string" && version.trim(), "version is required")
  assert.ok(typeof notes === "string" && notes.trim(), "notes must be nonempty")
  assert.ok(Array.isArray(fragments) && fragments.length > 0, "at least one platform fragment is required")

  const platforms = {}
  for (const frag of fragments) {
    assert.ok(frag && typeof frag === "object", "invalid platform fragment")
    assert.equal(frag.version, version, "platform fragment version mismatch")
    assert.ok(frag.platforms && typeof frag.platforms === "object", "platform fragment missing platforms")
    for (const [key, entry] of Object.entries(frag.platforms)) {
      assert.ok(!(key in platforms), `duplicate platform entry: ${key}`)
      assert.ok(entry && typeof entry.signature === "string" && entry.signature.trim(), `empty signature for ${key}`)
      assert.ok(entry && typeof entry.url === "string" && entry.url.startsWith("https://github.com/"), `invalid URL for ${key}`)
      platforms[key] = { signature: entry.signature.trim(), url: entry.url }
    }
  }

  return {
    version,
    notes,
    pub_date: pubDate,
    platforms,
  }
}

export function buildSha256Sums(dir, excludeNames = new Set(["SHA256SUMS.txt", "release-notes.txt"])) {
  const entries = readdirSync(dir)
    .filter((name) => !excludeNames.has(name) && !name.endsWith(".fragment.json"))
    .filter((name) => statSync(join(dir, name)).isFile())
    .sort((a, b) => a.localeCompare(b))

  const lines = entries.map((name) => {
    const hash = createHash("sha256").update(readFileSync(join(dir, name))).digest("hex")
    return `${hash}  ${name}`
  })
  return `${lines.join("\n")}\n`
}

function main() {
  const [dir] = process.argv.slice(2)
  assert.ok(dir, "usage: node scripts/merge-release-manifests.mjs <release-assets-dir>")
  const resolvedDir = resolve(dir)
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  const version = pkg.version
  const notes = readFileSync(join(resolvedDir, "release-notes.txt"), "utf8")
  const fragmentFiles = readdirSync(resolvedDir)
    .filter((name) => name.endsWith(".latest.fragment.json"))
    .sort((a, b) => a.localeCompare(b))
  assert.ok(fragmentFiles.length > 0, "No *.latest.fragment.json files found in release-assets")

  const fragments = fragmentFiles.map((name) =>
    JSON.parse(readFileSync(join(resolvedDir, name), "utf8")),
  )
  const pubDate = fragments.find((f) => typeof f.pub_date === "string")?.pub_date ?? new Date().toISOString()
  const merged = mergePlatformManifests({ version, notes, pubDate, fragments })
  writeFileSync(join(resolvedDir, "latest.json"), `${JSON.stringify(merged, null, 2)}\n`, "utf8")

  const sums = buildSha256Sums(resolvedDir)
  writeFileSync(join(resolvedDir, "SHA256SUMS.txt"), sums, "utf8")
  console.log(
    JSON.stringify({
      version,
      platforms: Object.keys(merged.platforms),
      checksumEntries: sums.trim().split("\n").length,
    }),
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main()
}
