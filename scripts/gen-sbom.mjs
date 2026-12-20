/**
 * Deterministic CycloneDX 1.5 SBOM generator for Niko Buddy (npm + Cargo + bundled PDFium).
 *
 * Reads `package.json`, `package-lock.json`, `src-tauri/Cargo.lock`, and (when Cargo is
 * available) `cargo metadata --locked` to backfill 100% Cargo crate SPDX licenses,
 * producing a schema-compliant CycloneDX 1.5 JSON BOM with `bom-ref`, compound SPDX
 * `expression` objects, bundled `pdfium` component, and full `dependencies` graph.
 *
 * Usage:
 *   node scripts/gen-sbom.mjs [--out <path>] [--check]
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  PDFIUM_ARCHIVE_SHA256,
  PDFIUM_LICENSE,
  PDFIUM_RELEASE_TAG,
  PDFIUM_WINDOWS_DLL_SHA256,
} from "./verify-pdfium-archive.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, "..")

/** Verified upstream LICENSE overrides matching scripts/audit-licenses.mjs */
const VERIFIED_NPM_LICENSE_OVERRIDES = Object.freeze({
  "khroma@2.1.0": "MIT",
})

/**
 * Formats an SPDX license string according to CycloneDX 1.5 schema:
 * - Compound SPDX expressions (`OR`, `AND`, `WITH`, parentheses, or legacy `/`) use `{ expression }`.
 * - Single SPDX identifiers use `{ license: { id } }`.
 */
export function formatCycloneDxLicenses(rawLicense) {
  const expr = typeof rawLicense === "string" ? rawLicense.replace(/\s+/g, " ").trim() : ""
  if (!expr) return undefined
  if (/\b(?:OR|AND|WITH)\b|[()/]/.test(expr)) {
    const normalized = expr.includes("/") && !/\b(?:OR|AND)\b/.test(expr)
      ? expr.split("/").map((p) => p.trim()).filter(Boolean).join(" OR ")
      : expr
    return [{ expression: normalized }]
  }
  return [{ license: { id: expr } }]
}

function parseCargoLockPackages(cargoLockText) {
  const packages = []
  const blocks = cargoLockText.split(/\r?\n\[\[package\]\]\r?\n/).slice(1)
  for (const block of blocks) {
    const nameMatch = block.match(/^name\s*=\s*"([^"]+)"/m)
    const versionMatch = block.match(/^version\s*=\s*"([^"]+)"/m)
    if (!nameMatch || !versionMatch) continue
    const checksumMatch = block.match(/^checksum\s*=\s*"([0-9a-f]{64})"/m)
    const sourceMatch = block.match(/^source\s*=\s*"([^"]+)"/m)
    const depsMatch = block.match(/^dependencies\s*=\s*\[([\s\S]*?)\]/m)
    const dependencies = []
    if (depsMatch) {
      for (const m of depsMatch[1].matchAll(/"([^"]+)"/g)) {
        const parts = m[1].trim().split(/\s+/)
        dependencies.push({ name: parts[0], version: parts[1] ?? null })
      }
    }
    packages.push({
      name: nameMatch[1],
      version: versionMatch[1],
      checksum: checksumMatch?.[1] ?? null,
      source: sourceMatch?.[1] ?? null,
      dependencies,
    })
  }
  return packages
}

function resolveNpmLicense(repoRoot, pkgPath, name, version, meta) {
  if (typeof meta.license === "string" && meta.license.trim()) {
    return meta.license.trim()
  }
  const nmPkgPath = join(repoRoot, pkgPath, "package.json")
  if (existsSync(nmPkgPath)) {
    try {
      const nmPkg = JSON.parse(readFileSync(nmPkgPath, "utf8"))
      const raw =
        typeof nmPkg.license === "string"
          ? nmPkg.license.trim()
          : typeof nmPkg.license?.type === "string"
            ? nmPkg.license.type.trim()
            : ""
      if (raw) return raw
    } catch {
      // Fallback to verified override below
    }
  }
  const key = `${name}@${version}`
  if (VERIFIED_NPM_LICENSE_OVERRIDES[key]) {
    return VERIFIED_NPM_LICENSE_OVERRIDES[key]
  }
  return null
}

function parseNpmLockPackages(pkgLock, repoRoot) {
  const entries = []
  const byPath = new Map()
  const seen = new Set()
  const packagesObj = pkgLock?.packages ?? {}
  for (const [pkgPath, meta] of Object.entries(packagesObj)) {
    if (!pkgPath || !meta || typeof meta !== "object") continue
    const version = typeof meta.version === "string" ? meta.version.trim() : ""
    if (!version) continue
    const inferredName =
      typeof meta.name === "string" && meta.name.trim()
        ? meta.name.trim()
        : pkgPath.replace(/^.*node_modules\//, "")
    if (!inferredName || inferredName.startsWith("node_modules/")) continue
    const depNames = Object.keys({
      ...(meta.dependencies ?? {}),
      ...(meta.optionalDependencies ?? {}),
    }).sort()
    const record = {
      pkgPath,
      name: inferredName,
      version,
      license: resolveNpmLicense(repoRoot, pkgPath, inferredName, version, meta),
      integrity: typeof meta.integrity === "string" ? meta.integrity : null,
      dev: meta.dev === true || meta.devOptional === true,
      depNames,
    }
    byPath.set(pkgPath, record)
    const key = `${inferredName}@${version}`
    if (seen.has(key)) continue
    seen.add(key)
    entries.push(record)
  }
  return { entries, byPath }
}

function inferLicenseFromFile(manifestPath, licenseFileRel) {
  if (!manifestPath || !licenseFileRel) return null
  const abs = resolve(dirname(manifestPath), licenseFileRel)
  if (!existsSync(abs)) return null
  try {
    const head = readFileSync(abs, "utf8").slice(0, 2000)
    if (/Apache License\s*,?\s*Version 2\.0/i.test(head)) return "Apache-2.0"
    if (/MIT License|Permission is hereby granted, free of charge/i.test(head)) return "MIT"
    if (/BSD 3-Clause|Neither the name of .* nor the names of its contributors/i.test(head)) return "BSD-3-Clause"
    if (/BSD 2-Clause/i.test(head)) return "BSD-2-Clause"
    if (/ISC License/i.test(head)) return "ISC"
    if (/Mozilla Public License Version 2\.0/i.test(head)) return "MPL-2.0"
    if (/zlib License/i.test(head)) return "Zlib"
  } catch {
    return null
  }
  return null
}

function loadCargoMetadataInfo(repoRoot) {
  const manifestPath = resolve(repoRoot, "src-tauri/Cargo.toml")
  const licenses = new Map()
  const runtimeKeys = new Set()
  if (!existsSync(manifestPath)) return { licenses, runtimeKeys, hasResolveGraph: false }
  const raw = execFileSync(
    "cargo",
    ["metadata", "--manifest-path", manifestPath, "--locked", "--all-features", "--format-version", "1"],
    { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
  )
  const meta = JSON.parse(raw)
  const idToKey = new Map()
  for (const pkg of meta.packages ?? []) {
    if (!pkg?.name || !pkg?.version) continue
    const key = `${pkg.name}@${pkg.version}`
    if (pkg.id) idToKey.set(pkg.id, key)
    const declared = typeof pkg.license === "string" ? pkg.license.trim() : ""
    const resolved = declared || inferLicenseFromFile(pkg.manifest_path, pkg.license_file)
    if (resolved) licenses.set(key, resolved)
  }
  const nodesById = new Map((meta.resolve?.nodes ?? []).map((n) => [n.id, n]))
  const rootId = meta.resolve?.root
  let hasResolveGraph = false
  if (rootId && nodesById.has(rootId)) {
    hasResolveGraph = true
    const visited = new Set([rootId])
    const queue = [rootId]
    while (queue.length > 0) {
      const cur = queue.shift()
      const node = nodesById.get(cur)
      if (!node) continue
      const key = idToKey.get(cur)
      if (key) runtimeKeys.add(key)
      for (const dep of node.deps ?? []) {
        const kinds = Array.isArray(dep.dep_kinds) ? dep.dep_kinds : []
        const isRuntimeOrBuild =
          kinds.length === 0 || kinds.some((k) => k.kind === null || k.kind === undefined || k.kind === "build")
        if (isRuntimeOrBuild && dep.pkg && !visited.has(dep.pkg)) {
          visited.add(dep.pkg)
          queue.push(dep.pkg)
        }
      }
    }
  }
  return { licenses, runtimeKeys, hasResolveGraph }
}

function buildNpmPurl(name, version) {
  const encoded = name.startsWith("@")
    ? `%40${name.slice(1).split("/").map(encodeURIComponent).join("/")}`
    : encodeURIComponent(name)
  return `pkg:npm/${encoded}@${encodeURIComponent(version)}`
}

function buildCargoPurl(name, version) {
  return `pkg:cargo/${encodeURIComponent(name)}@${encodeURIComponent(version)}`
}

function resolveNpmDepPurl(fromPkgPath, depName, byPath, npmPurlByName) {
  let cursor = fromPkgPath
  while (cursor) {
    const nested = `${cursor}/node_modules/${depName}`
    const hit = byPath.get(nested)
    if (hit && !hit.dev) return buildNpmPurl(hit.name, hit.version)
    const idx = cursor.lastIndexOf("/node_modules/")
    cursor = idx >= 0 ? cursor.slice(0, idx) : ""
  }
  const top = byPath.get(`node_modules/${depName}`)
  if (top && !top.dev) return buildNpmPurl(top.name, top.version)
  return npmPurlByName.get(depName) ?? null
}

function buildPdfiumComponent() {
  const cleanVer = PDFIUM_RELEASE_TAG.replace("/", "-")
  const purl = `pkg:generic/pdfium@${encodeURIComponent(cleanVer)}`
  return {
    type: "library",
    "bom-ref": purl,
    name: "pdfium",
    version: PDFIUM_RELEASE_TAG,
    purl,
    scope: "required",
    hashes: [{ alg: "SHA-256", content: PDFIUM_WINDOWS_DLL_SHA256 }],
    licenses: formatCycloneDxLicenses(PDFIUM_LICENSE),
    externalReferences: [
      {
        type: "distribution",
        url: `https://github.com/bblanchon/pdfium-binaries/releases/tag/${PDFIUM_RELEASE_TAG}`,
      },
    ],
    properties: [
      { name: "niko-buddy:pdfium-sha256:pdfium.dll", value: PDFIUM_WINDOWS_DLL_SHA256 },
      ...Object.entries(PDFIUM_ARCHIVE_SHA256)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([asset, sha256]) => ({ name: `niko-buddy:pdfium-sha256:${asset}`, value: sha256 })),
    ],
  }
}

export function generateCycloneDxSbom(repoRoot = ROOT, options = {}) {
  const pkg = JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8"))
  const pkgLock = JSON.parse(readFileSync(resolve(repoRoot, "package-lock.json"), "utf8"))
  const cargoLockText = readFileSync(resolve(repoRoot, "src-tauri/Cargo.lock"), "utf8")
  const cargoMetaInfo =
    options.cargoLicenses instanceof Map
      ? { licenses: options.cargoLicenses, runtimeKeys: new Set(), hasResolveGraph: false }
      : options.skipCargoMetadata
        ? { licenses: new Map(), runtimeKeys: new Set(), hasResolveGraph: false }
        : loadCargoMetadataInfo(repoRoot)
  const cargoLicenses = cargoMetaInfo.licenses

  const { entries: npmEntries, byPath: npmByPath } = parseNpmLockPackages(pkgLock, repoRoot)
  const runtimeNpmEntries = npmEntries.filter((entry) => !entry.dev)
  const npmPurlByName = new Map()
  for (const entry of runtimeNpmEntries) {
    if (!npmPurlByName.has(entry.name)) {
      npmPurlByName.set(entry.name, buildNpmPurl(entry.name, entry.version))
    }
  }

  const npmComponents = runtimeNpmEntries.map((entry) => {
    const purl = buildNpmPurl(entry.name, entry.version)
    const comp = {
      type: "library",
      "bom-ref": purl,
      name: entry.name,
      version: entry.version,
      purl,
      scope: "required",
    }
    const licenses = formatCycloneDxLicenses(entry.license)
    if (licenses) comp.licenses = licenses
    if (entry.integrity && entry.integrity.startsWith("sha512-")) {
      const hex = Buffer.from(entry.integrity.slice("sha512-".length), "base64").toString("hex")
      comp.hashes = [{ alg: "SHA-512", content: hex }]
    }
    return comp
  })

  const cargoAll = parseCargoLockPackages(cargoLockText)
  const cargoRootPkg = cargoAll.find((entry) => entry.name === "niko-buddy") ?? null
  const cargoLibraries = cargoAll.filter((entry) => entry.name !== "niko-buddy")
  const cargoVersionsByName = new Map()
  for (const entry of cargoLibraries) {
    const list = cargoVersionsByName.get(entry.name) ?? []
    list.push(entry.version)
    cargoVersionsByName.set(entry.name, list)
  }

  const resolveCargoDepPurl = (dep) => {
    if (dep.version) {
      const exact = cargoLibraries.find((c) => c.name === dep.name && c.version === dep.version)
      if (exact) return buildCargoPurl(exact.name, exact.version)
    }
    const versions = cargoVersionsByName.get(dep.name)
    if (versions && versions.length > 0) {
      return buildCargoPurl(dep.name, versions[0])
    }
    return null
  }

  const cargoComponents = cargoLibraries.map((entry) => {
    const purl = buildCargoPurl(entry.name, entry.version)
    const key = `${entry.name}@${entry.version}`
    const isDevOnlyCargo = cargoMetaInfo.hasResolveGraph && !cargoMetaInfo.runtimeKeys.has(key)
    const comp = {
      type: "library",
      "bom-ref": purl,
      name: entry.name,
      version: entry.version,
      purl,
      scope: isDevOnlyCargo ? "optional" : "required",
    }
    const lic = cargoLicenses.get(key)
    const licenses = formatCycloneDxLicenses(lic)
    if (licenses) comp.licenses = licenses
    if (entry.checksum) {
      comp.hashes = [{ alg: "SHA-256", content: entry.checksum }]
    }
    return comp
  })

  const pdfiumComponent = buildPdfiumComponent()
  const components = [...npmComponents, ...cargoComponents, pdfiumComponent].sort((a, b) =>
    a.purl.localeCompare(b.purl),
  )

  const appName = pkg.name ?? "niko-buddy"
  const rootRef = `pkg:generic/${encodeURIComponent(appName)}@${encodeURIComponent(pkg.version)}`

  const depMap = new Map()
  const addEdges = (ref, targets) => {
    const unique = [...new Set(targets.filter((t) => t && t !== ref))].sort((a, b) => a.localeCompare(b))
    depMap.set(ref, unique)
  }

  const rootDirectDeps = [pdfiumComponent["bom-ref"]]
  for (const depName of Object.keys(pkg.dependencies ?? {}).sort()) {
    const resolved = resolveNpmDepPurl("", depName, npmByPath, npmPurlByName)
    if (resolved) rootDirectDeps.push(resolved)
  }
  for (const dep of cargoRootPkg?.dependencies ?? []) {
    const resolved = resolveCargoDepPurl(dep)
    if (resolved) rootDirectDeps.push(resolved)
  }
  addEdges(rootRef, rootDirectDeps)

  for (const entry of runtimeNpmEntries) {
    const ref = buildNpmPurl(entry.name, entry.version)
    const targets = entry.depNames
      .map((depName) => resolveNpmDepPurl(entry.pkgPath, depName, npmByPath, npmPurlByName))
      .filter(Boolean)
    addEdges(ref, targets)
  }

  for (const entry of cargoLibraries) {
    const ref = buildCargoPurl(entry.name, entry.version)
    const targets = entry.dependencies.map((dep) => resolveCargoDepPurl(dep)).filter(Boolean)
    addEdges(ref, targets)
  }
  addEdges(pdfiumComponent["bom-ref"], [])

  const dependencies = [...depMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([ref, dependsOn]) => ({ ref, dependsOn }))

  const deterministicSeed = createHash("sha256")
    .update(`${appName}@${pkg.version}:${components.map((c) => c.purl).join("\n")}`)
    .digest("hex")
  const serialNumber = `urn:uuid:${deterministicSeed.slice(0, 8)}-${deterministicSeed.slice(8, 12)}-5${deterministicSeed.slice(13, 16)}-a${deterministicSeed.slice(17, 20)}-${deterministicSeed.slice(20, 32)}`

  return {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    serialNumber,
    version: 1,
    metadata: {
      component: {
        type: "application",
        "bom-ref": rootRef,
        name: appName,
        version: pkg.version,
        purl: rootRef,
        licenses: formatCycloneDxLicenses(pkg.license ?? "GPL-3.0-only"),
      },
      tools: {
        components: [
          {
            type: "application",
            name: "niko-buddy-gen-sbom",
            version: pkg.version,
          },
        ],
      },
    },
    components,
    dependencies,
  }
}

function main() {
  const args = process.argv.slice(2)
  let outPath = null
  let checkMode = false
  let skipCargoMetadata = false
  let requireFullLicenses = false
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--out" && args[i + 1]) {
      outPath = resolve(args[i + 1])
      i += 1
    } else if (args[i] === "--check") {
      checkMode = true
    } else if (args[i] === "--skip-cargo-metadata") {
      skipCargoMetadata = true
    } else if (args[i] === "--require-full-licenses") {
      requireFullLicenses = true
    }
  }
  const bom = generateCycloneDxSbom(ROOT, { skipCargoMetadata })
  const missingLicenses = bom.components
    .filter((c) => !Array.isArray(c.licenses) || c.licenses.length === 0)
    .map((c) => c.purl)
  if (requireFullLicenses && missingLicenses.length > 0) {
    console.error(
      `[gen-sbom] FAIL: ${missingLicenses.length} component(s) missing SPDX license (fail-closed --require-full-licenses):`,
    )
    for (const purl of missingLicenses.slice(0, 20)) {
      console.error(`  - ${purl}`)
    }
    process.exit(1)
  }
  const serialized = `${JSON.stringify(bom, null, 2)}\n`
  if (checkMode) {
    if (!outPath) {
      console.error("[gen-sbom] --check requires --out <path>")
      process.exit(2)
    }
    const existing = readFileSync(outPath, "utf8")
    if (existing !== serialized) {
      console.error(`[gen-sbom] SBOM drift detected at ${outPath}`)
      process.exit(1)
    }
  } else if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, serialized, "utf8")
  }
  const npmCount = bom.components.filter((c) => c.purl.startsWith("pkg:npm/")).length
  const cargoCount = bom.components.filter((c) => c.purl.startsWith("pkg:cargo/")).length
  const licensedCount = bom.components.filter((c) => Array.isArray(c.licenses) && c.licenses.length > 0).length
  const dependencyEdges = bom.dependencies.reduce((acc, d) => acc + (d.dependsOn?.length ?? 0), 0)
  console.log(
    JSON.stringify({
      bomFormat: bom.bomFormat,
      specVersion: bom.specVersion,
      version: bom.metadata.component.version,
      totalComponents: bom.components.length,
      npmComponents: npmCount,
      cargoComponents: cargoCount,
      licensedComponents: licensedCount,
      licenseCoveragePct: Number(((licensedCount / Math.max(1, bom.components.length)) * 100).toFixed(2)),
      dependencyNodes: bom.dependencies.length,
      dependencyEdges,
      outPath,
    }),
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main()
}
