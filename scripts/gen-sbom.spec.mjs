import { describe, expect, it } from "vitest"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { formatCycloneDxLicenses, generateCycloneDxSbom } from "./gen-sbom.mjs"

describe("gen-sbom (D6.4 CycloneDX 1.5 schema, dependency graph, PDFium & license backfill)", () => {
  it("formats single SPDX ids as { license: { id } } and compound expressions as { expression }", () => {
    expect(formatCycloneDxLicenses("MIT")).toEqual([{ license: { id: "MIT" } }])
    expect(formatCycloneDxLicenses("GPL-3.0-only")).toEqual([{ license: { id: "GPL-3.0-only" } }])
    expect(formatCycloneDxLicenses("(MIT OR Apache-2.0)")).toEqual([{ expression: "(MIT OR Apache-2.0)" }])
    expect(formatCycloneDxLicenses("Apache-2.0 WITH LLVM-exception")).toEqual([
      { expression: "Apache-2.0 WITH LLVM-exception" },
    ])
    expect(formatCycloneDxLicenses("MIT AND BSD-3-Clause")).toEqual([{ expression: "MIT AND BSD-3-Clause" }])
    expect(formatCycloneDxLicenses("Apache-2.0 / MIT")).toEqual([{ expression: "Apache-2.0 OR MIT" }])
    expect(formatCycloneDxLicenses("")).toBeUndefined()
  })

  it("emits bom-ref, dependencies graph, bundled PDFium, and Cargo/npm license backfill", () => {
    const dir = mkdtempSync(join(tmpdir(), "sbom-test-"))
    try {
      mkdirSync(join(dir, "src-tauri"), { recursive: true })
      mkdirSync(join(dir, "node_modules", "fallback-pkg"), { recursive: true })
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name: "niko-buddy",
          version: "2.48.2",
          license: "GPL-3.0-only",
          dependencies: { "dual-pkg": "^1.0.0", "fallback-pkg": "^2.0.0" },
        }),
      )
      writeFileSync(
        join(dir, "node_modules", "fallback-pkg", "package.json"),
        JSON.stringify({ name: "fallback-pkg", version: "2.0.0", license: "BSD-3-Clause" }),
      )
      writeFileSync(
        join(dir, "package-lock.json"),
        JSON.stringify({
          packages: {
            "": { name: "niko-buddy", version: "2.48.2" },
            "node_modules/dual-pkg": {
              version: "1.0.0",
              license: "(MIT OR Apache-2.0)",
              dependencies: { "fallback-pkg": "^2.0.0" },
            },
            "node_modules/fallback-pkg": {
              version: "2.0.0",
            },
            "node_modules/dev-only": {
              version: "0.1.0",
              license: "MIT",
              dev: true,
            },
          },
        }),
      )
      writeFileSync(
        join(dir, "src-tauri", "Cargo.lock"),
        [
          "version = 4",
          "",
          "[[package]]",
          'name = "niko-buddy"',
          'version = "2.48.2"',
          "dependencies = [",
          ' "serde",',
          "]",
          "",
          "[[package]]",
          'name = "serde"',
          'version = "1.0.200"',
          'checksum = "' + "a".repeat(64) + '"',
          "dependencies = [",
          ' "serde_derive 1.0.200",',
          "]",
          "",
          "[[package]]",
          'name = "serde_derive"',
          'version = "1.0.200"',
          'checksum = "' + "b".repeat(64) + '"',
          "",
        ].join("\n"),
      )

      const cargoLicenses = new Map([
        ["serde@1.0.200", "MIT OR Apache-2.0"],
        ["serde_derive@1.0.200", "MIT OR Apache-2.0"],
      ])
      const bom = generateCycloneDxSbom(dir, { cargoLicenses })
      expect(bom.bomFormat).toBe("CycloneDX")
      expect(bom.specVersion).toBe("1.5")
      expect(bom.metadata.component["bom-ref"]).toBe("pkg:generic/niko-buddy@2.48.2")

      const dual = bom.components.find((c) => c.name === "dual-pkg")
      expect(dual?.licenses).toEqual([{ expression: "(MIT OR Apache-2.0)" }])
      const fallback = bom.components.find((c) => c.name === "fallback-pkg")
      expect(fallback?.licenses).toEqual([{ license: { id: "BSD-3-Clause" } }])
      const serde = bom.components.find((c) => c.name === "serde")
      expect(serde?.licenses).toEqual([{ expression: "MIT OR Apache-2.0" }])
      const pdfium = bom.components.find((c) => c.name === "pdfium")
      expect(pdfium?.licenses).toEqual([{ license: { id: "Apache-2.0" } }])
      expect(bom.components.find((c) => c.name === "dev-only")).toBeUndefined()

      // Every component has a bom-ref and matching dependency entry
      for (const comp of bom.components) {
        expect(comp["bom-ref"]).toBeTruthy()
        expect(bom.dependencies.some((d) => d.ref === comp["bom-ref"])).toBe(true)
      }
      const rootDep = bom.dependencies.find((d) => d.ref === "pkg:generic/niko-buddy@2.48.2")
      expect(rootDep?.dependsOn).toContain("pkg:npm/dual-pkg@1.0.0")
      expect(rootDep?.dependsOn).toContain("pkg:cargo/serde@1.0.200")
      expect(rootDep?.dependsOn).toContain(pdfium["bom-ref"])

      const serdeDep = bom.dependencies.find((d) => d.ref === "pkg:cargo/serde@1.0.200")
      expect(serdeDep?.dependsOn).toEqual(["pkg:cargo/serde_derive@1.0.200"])

      // Determinism: regenerating produces byte-identical JSON
      expect(JSON.stringify(generateCycloneDxSbom(dir, { cargoLicenses }))).toBe(JSON.stringify(bom))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("produces zero invalid compound license.id entries on the live repository SBOM", () => {
    const bom = generateCycloneDxSbom(undefined, { skipCargoMetadata: true })
    expect(bom.components.length).toBeGreaterThan(100)
    expect(bom.dependencies.length).toBe(bom.components.length + 1)
    for (const comp of bom.components) {
      for (const lic of comp.licenses ?? []) {
        if (lic.license?.id) {
          expect(lic.license.id).not.toMatch(/\b(?:OR|AND|WITH)\b|[()]/)
        }
      }
    }
  })
})
