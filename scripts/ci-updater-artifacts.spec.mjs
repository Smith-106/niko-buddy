import { describe, expect, it } from "vitest"
import { load } from "js-yaml"
import {
  checkUpdaterManifest,
  checkUploadedAssets,
  crossPlatformOptionalAssetNames,
  parseSha256Sums,
  verifyMinisignSignature,
  windowsAssetNames,
} from "./verify-windows-release-assets.mjs"
import { createHash, generateKeyPairSync, sign } from "node:crypto"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

// 发布构建回归检查（run-fe6288c0ce65）：只有产品 tag 构建使用签名密钥和 CI overlay。
// 仅静态检查 workflow 与配置，用合成数据检验校验规则；不联网、不签名、不执行构建。
const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, "..")

const BUILD_WORKFLOW = ".github/workflows/build.yml"
const BASE_CONFIG = "src-tauri/tauri.conf.json"
const CI_OVERLAY = "src-tauri/tauri.ci.conf.json"
const PLATFORM_OVERLAYS = [
  "src-tauri/tauri.windows.conf.json",
  "src-tauri/tauri.linux.conf.json",
  "src-tauri/tauri.macos.conf.json",
]

const SIGNED_RELEASE_GUARD =
  "github.event_name == 'push' && github.ref_type == 'tag' && github.repository == 'Smith-106/niko-buddy'"
const MANUAL_BUILD_GUARD = "github.event_name == 'workflow_dispatch'"
const SIGNED_WIN_BUILD_COMMAND =
  "        run: npx tauri build --bundles nsis --config src-tauri/tauri.ci.conf.json"
const SIGNED_UNIX_BUILD_COMMAND =
  "        run: npx tauri build ${{ matrix.tauri_args }} --config src-tauri/tauri.ci.conf.json"
const UNSIGNED_BUILD_COMMAND =
  "        run: npx tauri build --bundles nsis"

const readSourceIfExists = (relativePath) => {
  try {
    return readFileSync(resolve(repoRoot, relativePath), "utf8")
  } catch (error) {
    if (error && error.code === "ENOENT") return null
    throw error
  }
}

// Parses a config source; a missing file becomes a named assertion failure and a
// present-but-invalid file stays a loud parse error (JSON.parse is deterministic).
const parseConfig = (source, relativePath) => {
  expect(source, `${relativePath} must exist`).not.toBeNull()
  return JSON.parse(source ?? "null")
}

const countExactLines = (lines, expected) =>
  lines.filter((line) => line === expected).length

// Slices one `- name: <step>` block out of the workflow source up to the next step
// header. Static text only; nothing is executed.
const extractStepBlock = (lines, stepName) => {
  const startIndex = lines.findIndex((line) => line === `      - name: ${stepName}`)
  if (startIndex === -1) return null
  const remainder = lines.slice(startIndex + 1)
  const endOffset = remainder.findIndex((line) => line.startsWith("      - name: "))
  return (endOffset === -1 ? remainder : remainder.slice(0, endOffset)).join("\n")
}

const readWorkflowLines = () => {
  const source = readSourceIfExists(BUILD_WORKFLOW)
  expect(source, `${BUILD_WORKFLOW} must exist`).not.toBeNull()
  return (source ?? "").split("\n")
}

describe("CI updater artifact production and unsigned manual builds", () => {
  it("leaves the base Tauri config free of createUpdaterArtifacts (key-less local builds)", () => {
    const base = parseConfig(readSourceIfExists(BASE_CONFIG), BASE_CONFIG)

    expect(base?.bundle).toBeTypeOf("object")
    expect("createUpdaterArtifacts" in base.bundle).toBe(false)
    expect(base.bundle.createUpdaterArtifacts).toBeUndefined()
  })

  it.each(PLATFORM_OVERLAYS)(
    "keeps the platform overlay %s free of createUpdaterArtifacts",
    (relativePath) => {
      const overlay = parseConfig(readSourceIfExists(relativePath), relativePath)

      expect(overlay?.bundle).toBeTypeOf("object")
      expect("createUpdaterArtifacts" in overlay.bundle).toBe(false)
      expect(overlay.bundle.createUpdaterArtifacts).toBeUndefined()
    },
  )

  it("enables exactly one updater-artifact flag through the CI overlay", () => {
    const overlaySource = readSourceIfExists(CI_OVERLAY)
    const overlay = parseConfig(overlaySource, CI_OVERLAY)

    // Whole-object strict equality is the sole-flag proof: no extra leaf key
    // ($schema / version / targets / build / plugins ...) can exist, and strict
    // boolean true is required (1 or "true" would fail).
    expect(overlay).toStrictEqual({ bundle: { createUpdaterArtifacts: true } })
    expect(Object.keys(overlay)).toStrictEqual(["bundle"])
    expect(overlay.bundle.createUpdaterArtifacts).toBe(true)
  })

  it("writes the CI overlay as canonical JSON (2-space indent, trailing LF)", () => {
    const overlaySource = readSourceIfExists(CI_OVERLAY)
    const overlay = parseConfig(overlaySource, CI_OVERLAY)

    expect(overlaySource).not.toBeNull()
    expect(overlaySource?.endsWith("\n")).toBe(true)
    expect(overlaySource?.endsWith("\n\n")).toBe(false)
    expect(overlaySource).toBe(`${JSON.stringify(overlay, null, 2)}\n`)
  })

  it("uses the CI overlay only for the signed build and leaves the manual build keyless", () => {
    const lines = readWorkflowLines()
    const signedWin = extractStepBlock(lines, "Build signed Tauri app (Windows x64)")
    const signedMac = extractStepBlock(lines, "Build signed Tauri app (macOS Apple Silicon)")
    const signedLinux = extractStepBlock(lines, "Build signed Tauri app (Linux x64)")
    const unsigned = extractStepBlock(lines, "Build unsigned Tauri app")

    expect(signedWin).toContain(SIGNED_WIN_BUILD_COMMAND)
    for (const signed of [signedMac, signedLinux]) {
      expect(signed).toContain(SIGNED_UNIX_BUILD_COMMAND)
    }
    expect(unsigned).toContain(UNSIGNED_BUILD_COMMAND)
    expect(unsigned).not.toMatch(/\benv:|secrets\.|TAURI_SIGNING_|--config\b/)
    expect(countExactLines(lines, SIGNED_WIN_BUILD_COMMAND)).toBe(1)
    expect(countExactLines(lines, SIGNED_UNIX_BUILD_COMMAND)).toBe(2)
    expect(countExactLines(lines, UNSIGNED_BUILD_COMMAND)).toBe(1)
    expect(lines.filter((line) => line.startsWith("        run: npx tauri build "))).toHaveLength(4)
    expect(lines.filter((line) => line.includes("--config "))).toHaveLength(3)
  })

  it("scopes signing secrets strictly per-OS so no runner receives another OS's signing credentials", () => {
    const lines = readWorkflowLines()
    const winBlock = extractStepBlock(lines, "Build signed Tauri app (Windows x64)")
    const macBlock = extractStepBlock(lines, "Build signed Tauri app (macOS Apple Silicon)")
    const linuxBlock = extractStepBlock(lines, "Build signed Tauri app (Linux x64)")

    for (const [label, block] of [
      ["windows", winBlock],
      ["macos", macBlock],
      ["linux", linuxBlock],
    ]) {
      expect(block, `${label} signed build step must exist`).not.toBeNull()
      expect(block).toContain("        env:")
      expect(block).not.toContain("GITHUB_TOKEN")
      expect(block).toContain("          TAURI_SIGNING_PRIVATE_KEY: ${{ secrets.WINDOWS_RELEASE_TAURI_KEY }}")
      expect(block).toContain("          TAURI_SIGNING_PRIVATE_KEY_PASSWORD: ${{ secrets.WINDOWS_RELEASE_TAURI_PASSWORD }}")
    }

    // Windows receives only Windows + Tauri updater secrets (zero APPLE_* secrets)
    expect(winBlock).toContain("          WINDOWS_CODESIGN_CERT_PASSWORD: ${{ secrets.WINDOWS_CODESIGN_CERT_PASSWORD }}")
    expect(winBlock).not.toContain("APPLE_")
    expect(winBlock?.match(/secrets\./g) ?? []).toHaveLength(3)

    // macOS receives only Apple + Tauri updater secrets (zero WINDOWS_CODESIGN_* secrets)
    for (const appleSecret of [
      "APPLE_CERTIFICATE",
      "APPLE_CERTIFICATE_PASSWORD",
      "APPLE_SIGNING_IDENTITY",
      "APPLE_ID",
      "APPLE_PASSWORD",
      "APPLE_TEAM_ID",
    ]) {
      expect(macBlock).toContain(`          ${appleSecret}: \${{ secrets.${appleSecret} }}`)
    }
    expect(macBlock).not.toContain("WINDOWS_CODESIGN_")
    expect(macBlock?.match(/secrets\./g) ?? []).toHaveLength(8)

    // Linux receives ONLY Tauri updater secrets (zero Windows/Apple secrets)
    expect(linuxBlock).not.toContain("WINDOWS_CODESIGN_")
    expect(linuxBlock).not.toContain("APPLE_")
    expect(linuxBlock?.match(/secrets\./g) ?? []).toHaveLength(2)

    expect(lines.filter((line) => line.includes("TAURI_SIGNING_PRIVATE_KEY"))).toHaveLength(6)
  })

  it("carries no key material into the workflow source", () => {
    const workflow = readWorkflowLines().join("\n")

    // No base64/hex-looking blob long enough to be a key or signature body.
    expect(workflow).not.toMatch(/[A-Za-z0-9+/]{60,}/)
    expect(workflow).not.toMatch(/TAURI_SIGNING_PRIVATE_KEY\s*=\s*\S/)
  })
})

describe("release workflow — draft-only staging (YAML structure)", () => {
  const workflow = load(readFileSync(new URL("../.github/workflows/build.yml", import.meta.url), "utf8"))
  const ci = load(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"))
  const allText = readFileSync(new URL("../.github/workflows/build.yml", import.meta.url), "utf8")
  const buildWin = workflow.jobs["build-windows"]
  const buildUnix = workflow.jobs["build-unix"]
  const unsigned = workflow.jobs["build-unsigned"]
  const findWinStep = (name) => buildWin.steps.find((step) => step.name === name)
  const findUnixStep = (name) => buildUnix.steps.find((step) => step.name === name)
  const findUnsignedStep = (name) => unsigned.steps.find((step) => step.name === name)

  it("split job guards: per-OS isolated signing environments & least-privilege permissions; unsigned manual-only and secret-free", () => {
    expect(buildWin.if).toBe(SIGNED_RELEASE_GUARD)
    expect(buildWin.needs).toBe("ci-gate")
    expect(buildWin.environment).toBe("windows-release-signing")
    expect(buildWin.permissions).toEqual({ contents: "read", "id-token": "write" })

    expect(buildUnix.if).toBe(SIGNED_RELEASE_GUARD)
    expect(buildUnix.needs).toBe("ci-gate")
    expect(buildUnix.environment).toBe("${{ matrix.environment }}")
    expect(buildUnix.permissions).toEqual({ contents: "read" })
    expect(buildUnix.permissions).not.toHaveProperty("id-token")
    const unixSerialized = JSON.stringify(buildUnix)
    expect(unixSerialized).not.toContain("windows-release-signing")
    expect(unixSerialized).not.toContain("AZURE_CODESIGN")
    expect(unixSerialized).not.toContain("WINDOWS_CODESIGN_")

    expect(unsigned.if).toBe(MANUAL_BUILD_GUARD)
    expect(unsigned.needs).toBe("ci-gate")
    expect(unsigned).not.toHaveProperty("environment")
    // 整个 unsigned job 序列化后不带任何 secrets 引用或签名 env 覆盖。
    const serialized = JSON.stringify(unsigned)
    expect(serialized).not.toContain("secrets.")
    expect(serialized).not.toContain("TAURI_SIGNING_PRIVATE_KEY")
  })

  it("ci-gate delegates to ci.yml and ci.yml exposes workflow_call", () => {
    expect(workflow.jobs["ci-gate"].uses).toBe("./.github/workflows/ci.yml")
    expect(ci.on).toHaveProperty("workflow_call")
    expect(ci.permissions.contents).toBe("read")
    expect(buildWin.needs).toBe("ci-gate")
    expect(buildUnix.needs).toBe("ci-gate")
  })

  it("checks the signed release version and commit before building", () => {
    for (const [label, job, signedStepName] of [
      ["build-windows", buildWin, "Build signed Tauri app (Windows x64)"],
      ["build-unix", buildUnix, "Build signed Tauri app (macOS Apple Silicon)"],
    ]) {
      const checkout = job.steps.find((s) => s.name === "Checkout")
      expect(checkout?.with, label).toMatchObject({
        "fetch-depth": 0,
        "persist-credentials": false,
      })
      const source = job.steps.find((s) => s.name === "Check signed release source")
      const setup = job.steps.find((s) => s.name === "Setup Node.js")
      const signedBuild = job.steps.find((s) => s.name === signedStepName)
      expect(setup, label).toBeDefined()
      expect(job.steps.indexOf(source)).toBeGreaterThan(job.steps.indexOf(setup))
      expect(job.steps.indexOf(signedBuild)).toBeGreaterThan(job.steps.indexOf(source))
      const cadence = job.steps.find((s) => s.name === "Check release cadence")
      expect(cadence, label).toBeDefined()
      expect(job.steps.indexOf(cadence)).toBeGreaterThan(job.steps.indexOf(source))
      expect(job.steps.indexOf(signedBuild)).toBeGreaterThan(job.steps.indexOf(cadence))
      expect(cadence?.run).toBe('npm run release:cadence -- --simulate-tag "$GITHUB_REF_NAME"')
      expect(cadence?.env?.GH_TOKEN).toBe("${{ secrets.GITHUB_TOKEN }}")
      expect(source).toMatchObject({ shell: "bash" })
      expect(source.run.trimEnd().split("\n")).toEqual([
        "set -euo pipefail",
        `version="$(node -p "require('./package.json').version")"`,
        String.raw`[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]`,
        'test "$GITHUB_REF_NAME" = "v$version"',
        'test "$(git rev-parse HEAD)" = "$(git rev-parse \"${GITHUB_SHA}^{commit}\")"',
        'test "$(git rev-parse HEAD)" = "$(git rev-parse "${GITHUB_REF}^{commit}")"',
        "git merge-base --is-ancestor HEAD refs/remotes/origin/master",
      ])
    }
  })

  it("restricts platform-specific signed build steps while staging all platforms", () => {
    for (const name of [
      "Prepare Windows Authenticode certificate (fail-closed on stable tags unless opted out)",
      "Verify Windows Authenticode signature",
      "Prepare Windows updater manifest",
      "Build Windows portable",
      "Verify Windows release files",
    ]) {
      expect(findWinStep(name), name).toBeDefined()
    }
    expect(findWinStep("Azure Login (OIDC for Trusted Signing)")?.if).toBe(
      `vars.AZURE_CODESIGN_ENDPOINT != ''`,
    )
    expect(findWinStep("Stage verified release files")?.with?.name).toBe("windows-release-files")

    expect(findUnixStep("Prepare macOS signing & notarization guard (fail-closed on stable tags unless opted out)")?.if).toBe(
      `matrix.label == 'macos-arm64'`,
    )
    expect(findUnixStep("Package macOS release assets")?.if).toBe(`matrix.label == 'macos-arm64'`)
    expect(findUnixStep("Package Linux release assets")?.if).toBe(`matrix.label == 'linux-x64'`)
    expect(findUnixStep("Stage verified release files")?.with?.name).toBe("${{ matrix.artifact_name }}")
  })

  it("uses runner environment variables in release scripts instead of interpolating GitHub context", () => {
    const manifest = findWinStep("Prepare Windows updater manifest")
    expect(manifest?.run).toContain('url = "https://github.com/$($env:GITHUB_REPOSITORY)/releases/download/$($env:GITHUB_REF_NAME)/$assetName"')
    expect(manifest?.run).toMatch(/^\s+notes = \$notes$/m)
    for (const job of Object.values(workflow.jobs)) {
      for (const step of job.steps ?? []) {
        if (step.run) expect(step.run, step.name).not.toMatch(/\$\{\{[^}]*\bgithub\s*(?:\.|\[)/i)
      }
    }
  })

  it("builds and uploads only the unsigned NSIS installer on workflow_dispatch", () => {
    const unsignedBuild = findUnsignedStep("Build unsigned Tauri app")
    expect(unsignedBuild?.run).toBe("npx tauri build --bundles nsis")
    expect(findUnsignedStep("Verify committed Windows PDFium DLL SHA-256")?.run).toContain(
      "--verify-windows-dll src-tauri/pdfium/pdfium.dll",
    )
    const uploadStep = findUnsignedStep("Upload bundles as workflow artifacts")
    expect(uploadStep?.uses).toMatch(/^actions\/upload-artifact@[0-9a-f]{40}$/)
    expect(uploadStep?.with).toEqual({
      name: "niko-buddy-windows-x64",
      path: "src-tauri/target/release/bundle/nsis/*.exe",
      "if-no-files-found": "error",
      "retention-days": 14,
    })
    expect(uploadStep).not.toHaveProperty("if")
  })

  it("binds an unpublished release to the remote tag before staging and after asset verification", () => {
    const job = workflow.jobs["stage-release-draft"]
    const createStep = job.steps.find((step) => step.name === "Create and verify unpublished release draft")
    expect(createStep).toBeTruthy()
    const run = createStep.run
    const lines = run.split("\n").map((line) => line.trim())
    const createIdx = lines.findIndex((line) => line.startsWith("gh release create "))
    const preflight = lines.findIndex((line) => line.includes("releases?per_page=100"))
    const rejectExisting = lines.findIndex((line) => line.includes("refusing to change it"))
    const verifyIdx = lines.findIndex((line) => line.startsWith("node scripts/verify-windows-release-assets.mjs --require-all-platforms release-assets "))
    expect(preflight).toBeGreaterThanOrEqual(0)
    expect(rejectExisting).toBeGreaterThan(preflight)
    expect(lines.indexOf("check_remote_tag")).toBeGreaterThan(rejectExisting)
    expect(createIdx).toBeGreaterThan(lines.indexOf("check_remote_tag"))
    expect(verifyIdx).toBeGreaterThan(createIdx)
    expect(lines.lastIndexOf("check_remote_tag")).toBeGreaterThan(verifyIdx)
    expect(createStep.env.GH_TOKEN).toBe('${{ secrets.GITHUB_TOKEN }}')
    expect(run).toContain('tag_sha="$(git rev-parse --verify "$GITHUB_REF")"')
    expect(run).toContain('test "$(git rev-parse --verify "${tag_sha}^{commit}")" = "$head_sha"')
    expect(run).toContain(`remote_sha="$(gh api "repos/$GITHUB_REPOSITORY/git/ref/tags/$GITHUB_REF_NAME" --jq '.object.sha')" || return 1`)
    expect(run).toContain('[[ "$remote_sha" != "$tag_sha" ]]')
    expect(run).not.toContain('git ls-remote')
  })

  it("release draft job is tag-push-only, needs build-windows & build-unix, writes no assets directly", () => {
    const job = workflow.jobs["stage-release-draft"]
    expect(job.needs).toEqual(["build-windows", "build-unix"])
    expect(job.if).toBe(SIGNED_RELEASE_GUARD)
    expect(job.permissions.contents).toBe("write")
    expect(allText).toContain('--verify-tag --target "$head_sha" --draft --latest=false')
    expect(allText).not.toMatch(/gh release (upload|edit|delete)/)
    expect(allText).not.toContain("--clobber")
  })

  it("pins every third-party GitHub Action to an immutable 40-char commit SHA across all workflows", () => {
    const workflowFiles = [
      "build.yml",
      "ci.yml",
      "checks.yml",
      "cross-platform-unsigned.yml",
      "deploy-analytics-worker.yml",
      "deploy-docs.yml",
      "real-llm-smoke.yml",
    ]
    for (const file of workflowFiles) {
      const wf = load(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8"))
      for (const [jobName, job] of Object.entries(wf.jobs ?? {})) {
        if (typeof job.uses === "string" && !job.uses.startsWith("./")) {
          expect(job.uses, `${file}:${jobName}`).toMatch(/@[0-9a-f]{40}$/)
        }
        for (const step of job.steps ?? []) {
          if (typeof step.uses === "string" && !step.uses.startsWith("./")) {
            expect(step.uses, `${file}:${jobName}:${step.name ?? step.uses}`).toMatch(/@[0-9a-f]{40}$/)
          }
        }
      }
    }
  })

  it("prevents tag-scoped Rust cache pollution across release and CI workflows", () => {
    const checks = load(readFileSync(new URL("../.github/workflows/checks.yml", import.meta.url), "utf8"))
    const assertRustCacheSaveGuard = (wf, label, allowed) => {
      for (const [jobName, job] of Object.entries(wf.jobs ?? {})) {
        for (const step of job.steps ?? []) {
          if (typeof step.uses === "string" && step.uses.startsWith("Swatinem/rust-cache@")) {
            expect(allowed, `${label}:${jobName} rust-cache save-if`).toContain(step.with?.["save-if"])
          }
        }
      }
    }
    assertRustCacheSaveGuard(ci, "ci.yml", ["${{ github.ref == 'refs/heads/master' }}"])
    assertRustCacheSaveGuard(checks, "checks.yml", ["${{ github.ref == 'refs/heads/master' }}"])
    expect(findWinStep("Rust cache")?.with?.["save-if"]).toBe(false)
    expect(findUnixStep("Rust cache")?.with?.["save-if"]).toBe(false)
  })

  it("publishes signed cross-platform matrix (Windows/macOS/Linux) with Authenticode, SBOM, SHA256SUMS, and build provenance", () => {
    const checks = load(readFileSync(new URL("../.github/workflows/checks.yml", import.meta.url), "utf8"))
    const checksRaw = readFileSync(new URL("../.github/workflows/checks.yml", import.meta.url), "utf8")
    expect(checksRaw).not.toContain("macos-latest")
    expect(ci.jobs.check["runs-on"]).toBe("windows-latest")
    expect(ci.jobs.e2e["runs-on"]).toBe("windows-latest")
    expect(checks.jobs["rust-clippy"]["runs-on"]).toBe("windows-latest")

    const unixMatrix = buildUnix.strategy?.matrix?.include ?? []
    expect(unixMatrix.map((item) => item.label)).toEqual(
      expect.arrayContaining(["macos-arm64", "linux-x64"]),
    )
    expect(unixMatrix.map((item) => item.environment)).toEqual(
      expect.arrayContaining(["macos-release-signing", "linux-release-signing"]),
    )
    expect(buildWin.permissions).toMatchObject({
      contents: "read",
      "id-token": "write",
    })
    const azureLoginStep = findWinStep("Azure Login (OIDC for Trusted Signing)")
    const prepCertStep = findWinStep("Prepare Windows Authenticode certificate (fail-closed on stable tags unless opted out)")
    const prepMacStep = findUnixStep("Prepare macOS signing & notarization guard (fail-closed on stable tags unless opted out)")
    const buildSignedWinStep = findWinStep("Build signed Tauri app (Windows x64)")
    const buildSignedMacStep = findUnixStep("Build signed Tauri app (macOS Apple Silicon)")
    const authenticodeStep = findWinStep("Verify Windows Authenticode signature")
    expect(azureLoginStep?.uses).toMatch(/^azure\/login@[0-9a-f]{40}$/)
    expect(prepCertStep).toBeTruthy()
    expect(prepMacStep).toBeTruthy()
    expect(buildWin.steps.indexOf(azureLoginStep)).toBeLessThan(buildWin.steps.indexOf(prepCertStep))
    expect(buildWin.steps.indexOf(prepCertStep)).toBeLessThan(buildWin.steps.indexOf(buildSignedWinStep))
    expect(buildUnix.steps.indexOf(prepMacStep)).toBeLessThan(buildUnix.steps.indexOf(buildSignedMacStep))
    // Azure Trusted Signing MUST execute inside signCommand before minisign (no post-build azure/trusted-signing-action)
    expect(allText).not.toContain("azure/trusted-signing-action")
    expect(prepCertStep.run).toContain("AZURE_CODESIGN_DLIB_PATH")
    expect(prepCertStep.run).toContain("1.0.95")
    expect(prepCertStep.run).toContain("--verify-trusted-signing-nupkg")
    expect(prepCertStep.run).toContain("--verify-trusted-signing-dlib")
    expect(prepCertStep.env).toHaveProperty("AZURE_CODESIGN_DLIB_SHA256")
    expect(prepCertStep.env).toHaveProperty("AZURE_CODESIGN_NUPKG_SHA256")
    expect(prepMacStep.env).toHaveProperty("APPLE_CERTIFICATE_PASSWORD")
    expect(authenticodeStep).toBeTruthy()
    expect(authenticodeStep.run).toContain("verify /pa /v")
    expect(authenticodeStep.run).toContain("fail-closed")
    expect(authenticodeStep.run).not.toContain("{ continue }")

    // Mandatory .dmg and .deb packaging (no silent skip) + explicit .dmg codesign/notarytool/stapler
    const packageMacRun = findUnixStep("Package macOS release assets")?.run ?? ""
    expect(packageMacRun).toContain("Missing required macOS .dmg bundle")
    expect(packageMacRun).toContain("codesign --force --timestamp")
    expect(packageMacRun).toContain("xcrun notarytool submit")
    expect(packageMacRun).toContain('xcrun stapler staple "$dmg_path"')
    expect(packageMacRun).toContain('xcrun stapler validate "$dmg_path"')
    expect(findUnixStep("Package Linux release assets")?.run).toContain("Missing required Linux .deb bundle")
    expect(findUnixStep("Smoke-verify Linux release binary (no test-bridge symbols, ldd, bundled skills & xvfb runtime launch)")?.run).toContain("Missing required Linux .deb bundle")

    // Pinned PDFium release + SHA-256 verification across all 4 workflows (including Windows DLL)
    const ciRaw = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8")
    const unsignedCrossRaw = readFileSync(
      new URL("../.github/workflows/cross-platform-unsigned.yml", import.meta.url),
      "utf8",
    )
    for (const [label, raw] of [
      ["build.yml", allText],
      ["ci.yml", ciRaw],
      ["checks.yml", checksRaw],
      ["cross-platform-unsigned.yml", unsignedCrossRaw],
    ]) {
      expect(raw, `${label} must not use floating latest PDFium URL`).not.toContain("pdfium-binaries/releases/latest/download")
      expect(raw, `${label} must verify PDFium SHA-256 before tar extraction`).toContain("node scripts/verify-pdfium-archive.mjs")
    }
    expect(ciRaw).toContain("--verify-windows-dll src-tauri/pdfium/pdfium.dll")
    // cross-platform-unsigned.yml must pass inputs.platform via env: rather than inline shell interpolation
    expect(unsignedCrossRaw).not.toContain("requested platform=${{ inputs.platform }}")
    expect(unsignedCrossRaw).toContain("REQUESTED_PLATFORM: ${{ inputs.platform }}")

    const stageJob = workflow.jobs["stage-release-draft"]
    expect(stageJob.permissions).toMatchObject({
      contents: "write",
      "id-token": "write",
      attestations: "write",
    })
    const attestStep = stageJob.steps.find((s) => /^actions\/attest-build-provenance@[0-9a-f]{40}$/.test(s.uses ?? ""))
    expect(attestStep).toBeTruthy()
    expect(attestStep?.with?.["subject-path"]).toContain("release-assets/latest.json")
    const sbomStep = stageJob.steps.find((s) => s.name === "Generate CycloneDX SBOM and merge cross-platform manifests")
    expect(sbomStep?.run).toContain("scripts/gen-sbom.mjs")
    expect(sbomStep?.run).toContain("--require-full-licenses")
    expect(sbomStep?.run).toContain("scripts/merge-release-manifests.mjs")
    expect(stageJob.steps.some((s) => s.run?.includes("npm ci"))).toBe(true)
    expect(stageJob.steps.some((s) => /^dtolnay\/rust-toolchain@[0-9a-f]{40}$/.test(s.uses ?? ""))).toBe(true)
    expect(allText).toContain("dotnet nuget verify --all")
    expect(allText).toContain("Get-AuthenticodeSignature")
    expect(allText).toContain("--verify-windows-dll src-tauri/pdfium/pdfium.dll")
    expect(allText).toContain('xcrun stapler validate "$dmg_path"')

    const crossJob = ci.jobs["cross-platform-rust-check"]
    expect(crossJob).toBeTruthy()
    expect(crossJob.strategy?.matrix?.os).toEqual(expect.arrayContaining(["ubuntu-22.04", "macos-latest"]))
    const crossRustRun = (crossJob.steps ?? []).map((s) => s.run ?? "").join("\n")
    expect(crossRustRun).toContain("cargo clippy --all-targets -- -D warnings")
    expect(crossRustRun).toContain("cargo test --lib --tests --features test-vault-stub")

    const crossE2eJob = ci.jobs["cross-platform-e2e"]
    expect(crossE2eJob).toBeTruthy()
    expect(crossE2eJob.strategy?.matrix?.os).toEqual(expect.arrayContaining(["ubuntu-22.04", "macos-latest"]))
    expect(crossE2eJob["runs-on"]).toBe("${{ matrix.os }}")

    const unsignedCross = load(unsignedCrossRaw)
    expect(Object.keys(unsignedCross.on ?? {})).toEqual(["workflow_dispatch"])
    expect(unsignedCrossRaw).not.toContain("secrets.")
    const unsignedInclude = unsignedCross.jobs?.["build-unsigned-cross-platform"]?.strategy?.matrix?.include ?? []
    expect(unsignedInclude.map((item) => item.platform)).toEqual(expect.arrayContaining(["macos", "linux"]))
  })
})

describe("windowsAssetNames / checkUpdaterManifest / checkUploadedAssets", () => {
  const files = windowsAssetNames("2.28.1")
  it("names the four release files", () => {
    expect(files).toEqual([
      "niko-buddy_2.28.1_windows_X64.exe",
      "niko-buddy_2.28.1_windows_X64.exe.sig",
      "niko-buddy_2.28.1_windows_X64_portable.zip",
      "latest.json",
    ])
  })
  const manifest = {
    version: "2.28.1",
    notes: "Niko Buddy release notes",
    pub_date: "2026-11-22T10:20:30.123Z",
    platforms: { "windows-x86_64": { signature: "SIG", url: "https://github.com/Org/repo/releases/download/v2.28.1/niko-buddy_2.28.1_windows_X64.exe" } },
  }
  const checkManifest = (candidate) => checkUpdaterManifest(candidate, "SIG", "Org/repo", "v2.28.1", "2.28.1")
  it("accepts a consistent manifest and rejects mismatches", () => {
    expect(() => checkManifest(manifest)).not.toThrow()
    expect(() => checkManifest({ ...manifest, pub_date: "2026-11-22T10:20:30Z" })).not.toThrow()
    expect(() => checkManifest({ ...manifest, version: "9.9.9" })).toThrow()
    expect(() => checkUpdaterManifest(manifest, "OTHER", "Org/repo", "v2.28.1", "2.28.1")).toThrow()
    expect(() => checkUpdaterManifest(manifest, "SIG", "Org/repo", "v9.9.9", "2.28.1")).toThrow()
    expect(() => checkManifest({
      ...manifest,
      platforms: { "windows-x86_64": { signature: "SIG", url: "https://github.com/Org/repo/releases/download/v9.9.9/wrong.exe" } },
    })).toThrow("Unexpected updater URL")
  })
  it.each([undefined, " \t\n", 42])("rejects invalid manifest notes (%j)", (notes) => {
    expect(() => checkManifest({ ...manifest, notes })).toThrow("Updater notes must be a nonempty string")
  })
  it.each([
    undefined,
    "2026-11-22",
    "2026-11-22T10:20:30.123",
    "2026-11-22T10:20:30+08:00",
    "2026-02-30T10:20:30.123Z",
  ])("rejects invalid UTC publication dates (%j)", (pub_date) => {
    expect(() => checkManifest({ ...manifest, pub_date })).toThrow("Updater pub_date must be a valid ISO-8601 UTC timestamp")
  })
  it.each([
    ["missing platforms", undefined],
    ["empty platforms", {}],
    ["empty Windows entry", { "windows-x86_64": {} }],
    ["an unsupported platform", { "windows-aarch64": manifest.platforms["windows-x86_64"] }],
    ["an extra platform", { ...manifest.platforms, "windows-aarch64": manifest.platforms["windows-x86_64"] }],
  ])("rejects %s", (_name, platforms) => {
    expect(() => checkManifest({ ...manifest, platforms })).toThrow()
  })
  const meta = files.map((name, i) => ({ name, state: "uploaded", size: 10 + i, digest: `sha256:d${i}` }))
  const sizes = files.map((name, i) => ({ name, size: 10 + i, sha256: `d${i}` }))
  it("validates uploaded asset metadata and refuses bad sets", () => {
    expect(() => checkUploadedAssets(sizes, [meta])).not.toThrow()
    expect(() => checkUploadedAssets(sizes, [meta.map((a) => ({ ...a, size: 0 }))])).toThrow()
    expect(() => checkUploadedAssets(sizes, [meta.slice(0, 3)])).toThrow()
    expect(() => checkUploadedAssets(sizes, meta[0])).toThrow()
    expect(() => checkUploadedAssets(sizes, [[...meta, { ...meta[0] }]])).toThrow()
    expect(() => checkUploadedAssets(sizes, [meta.map((a) => ({ ...a, state: "starter" }))])).toThrow()
    expect(() => checkUploadedAssets(sizes, [meta.map((a) => ({ ...a, digest: "sha256:wrong" }))])).toThrow("Wrong uploaded digest")
  })

  it("supports cross-platform optional release assets, exact multi-platform URL/signature binding, and SHA256SUMS parsing", () => {
    const crossNames = [...windowsAssetNames("2.48.2"), ...crossPlatformOptionalAssetNames("2.48.2")]
    const crossFiles = crossNames.map((name, i) => ({ name, size: 100 + i, sha256: `c${i}` }))
    const crossPages = [crossNames.map((name, i) => ({ name, state: "uploaded", size: 100 + i, digest: `sha256:c${i}` }))]
    expect(() => checkUploadedAssets(crossFiles, crossPages)).not.toThrow()
    const sums = parseSha256Sums(`${"a".repeat(64)}  niko-buddy_2.48.2_windows_X64.exe\n`)
    expect(sums.get("niko-buddy_2.48.2_windows_X64.exe")).toBe("a".repeat(64))

    const multiManifest = {
      version: "2.49.0",
      notes: "Cross-platform release",
      pub_date: "2026-12-20T10:00:00Z",
      platforms: {
        "windows-x86_64": {
          signature: "WIN_SIG",
          url: "https://github.com/Org/repo/releases/download/v2.49.0/niko-buddy_2.49.0_windows_X64.exe",
        },
        "darwin-aarch64": {
          signature: "MAC_SIG",
          url: "https://github.com/Org/repo/releases/download/v2.49.0/niko-buddy_2.49.0_macOS_AppleSilicon.app.tar.gz",
        },
        "linux-x86_64": {
          signature: "LINUX_SIG",
          url: "https://github.com/Org/repo/releases/download/v2.49.0/niko-buddy_2.49.0_linux_X64.AppImage",
        },
      },
    }
    expect(() =>
      checkUpdaterManifest(multiManifest, "WIN_SIG", "Org/repo", "v2.49.0", "2.49.0", {
        allowMultiPlatform: true,
        requireAllPlatforms: true,
        platformSignatures: { "darwin-aarch64": "MAC_SIG", "linux-x86_64": "LINUX_SIG" },
      }),
    ).not.toThrow()

    // Rejects wrong macOS filename even under valid release prefix
    expect(() =>
      checkUpdaterManifest(
        {
          ...multiManifest,
          platforms: {
            ...multiManifest.platforms,
            "darwin-aarch64": {
              signature: "MAC_SIG",
              url: "https://github.com/Org/repo/releases/download/v2.49.0/wrong-asset.tar.gz",
            },
          },
        },
        "WIN_SIG",
        "Org/repo",
        "v2.49.0",
        "2.49.0",
        { allowMultiPlatform: true, requireAllPlatforms: true },
      ),
    ).toThrow("Unexpected updater URL for darwin-aarch64")

    // Rejects mismatched Linux signature against sidecar
    expect(() =>
      checkUpdaterManifest(multiManifest, "WIN_SIG", "Org/repo", "v2.49.0", "2.49.0", {
        allowMultiPlatform: true,
        requireAllPlatforms: true,
        platformSignatures: { "darwin-aarch64": "MAC_SIG", "linux-x86_64": "TAMPERED_SIG" },
      }),
    ).toThrow("Updater signature for linux-x86_64 differs from sidecar")
  })
})

describe("verifyMinisignSignature", () => {
  const DEFAULT_KEY_ID = Buffer.from("0102030405060708", "hex")
  const DEFAULT_TRUSTED_COMMENT = "timestamp:1700000000\tfile:niko-buddy_2.28.1_windows_X64.exe\thashed"

  const encodePubkey = (rawPublicKey, { alg = "Ed", keyId = DEFAULT_KEY_ID } = {}) => {
    const keyPacket = Buffer.concat([Buffer.from(alg, "ascii"), keyId, rawPublicKey])
    const text = `untrusted comment: minisign public key synthetic\n${keyPacket.toString("base64")}\n`
    return Buffer.from(text, "utf8").toString("base64")
  }

  const encodeSidecar = (lines) => Buffer.from(`${lines.join("\n")}\n`, "utf8").toString("base64")

  const buildFixture = ({
    payload = Buffer.from("synthetic-windows-installer-bytes"),
    keyId = DEFAULT_KEY_ID,
    sigKeyId = keyId,
    sigAlg = "ED",
    trustedPrefix = "trusted comment: ",
    trustedComment = DEFAULT_TRUSTED_COMMENT,
    signedComment = trustedComment,
  } = {}) => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519")
    const spkiDer = publicKey.export({ format: "der", type: "spki" })
    const rawPub = spkiDer.subarray(spkiDer.length - 32)
    const digest = createHash("blake2b512").update(payload).digest()
    const signature = sign(null, digest, privateKey)
    const sigPacket = Buffer.concat([Buffer.from(sigAlg, "ascii"), sigKeyId, signature])
    const globalSignature = sign(null, Buffer.concat([signature, Buffer.from(signedComment, "utf8")]), privateKey)
    const pubkeyBase64 = encodePubkey(rawPub, { keyId })
    const sidecarLines = [
      "untrusted comment: signature from synthetic minisign key",
      sigPacket.toString("base64"),
      `${trustedPrefix}${trustedComment}`,
      globalSignature.toString("base64"),
    ]
    return {
      digest,
      pubkeyBase64,
      sidecarBase64: encodeSidecar(sidecarLines),
      sidecarLines,
      sigPacket,
      rawPub,
      globalSignature,
    }
  }

  it("accepts a valid synthetic Ed25519 minisign signature", () => {
    const { digest, sidecarBase64, pubkeyBase64 } = buildFixture()
    expect(() => verifyMinisignSignature(digest, sidecarBase64, pubkeyBase64)).not.toThrow()
  })

  it("rejects a tampered installer digest", () => {
    const { sidecarBase64, pubkeyBase64 } = buildFixture()
    const tamperedDigest = createHash("blake2b512").update("tampered-windows-installer-bytes").digest()
    expect(() => verifyMinisignSignature(tamperedDigest, sidecarBase64, pubkeyBase64)).toThrow(
      "Installer signature verification failed",
    )
  })

  it("rejects a tampered trusted comment", () => {
    const { digest, sidecarBase64, pubkeyBase64 } = buildFixture({
      trustedComment: "timestamp:1700000000\tfile:tampered.exe\thashed",
      signedComment: DEFAULT_TRUSTED_COMMENT,
    })
    expect(() => verifyMinisignSignature(digest, sidecarBase64, pubkeyBase64)).toThrow(
      "Global signature verification failed",
    )
  })

  it("rejects mismatched signature and public key IDs", () => {
    const { digest, sidecarBase64, pubkeyBase64 } = buildFixture({
      sigKeyId: Buffer.from("ffeeddccbbaa9988", "hex"),
    })
    expect(() => verifyMinisignSignature(digest, sidecarBase64, pubkeyBase64)).toThrow(
      "Signature key ID differs from updater key",
    )
  })

  it("rejects invalid signature packet length, algorithm header, layout, or global signature length", () => {
    const { digest, sidecarLines, sigPacket, pubkeyBase64, globalSignature } = buildFixture()

    const shortPacketSidecar = encodeSidecar([
      sidecarLines[0],
      sigPacket.subarray(0, 40).toString("base64"),
      sidecarLines[2],
      sidecarLines[3],
    ])
    expect(() => verifyMinisignSignature(digest, shortPacketSidecar, pubkeyBase64)).toThrow(
      "Unexpected signature packet",
    )

    const wrongAlgFixture = buildFixture({ sigAlg: "Ed" })
    expect(() =>
      verifyMinisignSignature(wrongAlgFixture.digest, wrongAlgFixture.sidecarBase64, wrongAlgFixture.pubkeyBase64),
    ).toThrow()

    const badLayoutSidecar = encodeSidecar(sidecarLines.slice(0, 3))
    expect(() => verifyMinisignSignature(digest, badLayoutSidecar, pubkeyBase64)).toThrow(
      "Unexpected sidecar signature layout",
    )

    const shortGlobalSidecar = encodeSidecar([
      sidecarLines[0],
      sidecarLines[1],
      sidecarLines[2],
      globalSignature.subarray(0, 32).toString("base64"),
    ])
    expect(() => verifyMinisignSignature(digest, shortGlobalSidecar, pubkeyBase64)).toThrow(
      "Unexpected global signature",
    )
  })

  it("rejects a sidecar missing the trusted comment prefix", () => {
    const { digest, sidecarBase64, pubkeyBase64 } = buildFixture({
      trustedPrefix: "comment: ",
    })
    expect(() => verifyMinisignSignature(digest, sidecarBase64, pubkeyBase64)).toThrow("Missing trusted comment")
  })

  it("rejects an invalid public key packet (bad length or algorithm header)", () => {
    const { digest, sidecarBase64, rawPub } = buildFixture()

    const shortPubkey = encodePubkey(rawPub.subarray(0, 16))
    expect(() => verifyMinisignSignature(digest, sidecarBase64, shortPubkey)).toThrow(
      "Unexpected updater public key packet",
    )

    const emptyPubkey = Buffer.from("untrusted comment: empty\n\n", "utf8").toString("base64")
    expect(() => verifyMinisignSignature(digest, sidecarBase64, emptyPubkey)).toThrow(
      "Unexpected updater public key packet",
    )

    const wrongAlgPubkey = encodePubkey(rawPub, { alg: "XX" })
    expect(() => verifyMinisignSignature(digest, sidecarBase64, wrongAlgPubkey)).toThrow()
  })
})
