// @vitest-environment node
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  buildTauriCommandsDoc,
  parseRegisteredHandlers,
  runGenTauriCommandsDoc,
} from "./gen-tauri-commands-doc.mjs"

const tempDirs = []

function makeTempWorkspace() {
  const root = mkdtempSync(join(tmpdir(), "cmdoc-spec-"))
  tempDirs.push(root)
  mkdirSync(join(root, "qmai", "src-tauri", "src", "commands"), { recursive: true })
  mkdirSync(join(root, "qmai", "docs", "generated"), { recursive: true })
  mkdirSync(join(root, "docs", "niko-buddy-codex-delivery"), { recursive: true })
  return {
    qmaiRoot: join(root, "qmai"),
    mirrorPath: join(root, "docs", "niko-buddy-codex-delivery", "90-tauri-commands-reference-20260907.md"),
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true })
  }
})

describe("gen-tauri-commands-doc", () => {
  it("parses comma-separated registrations on one line, nested module paths, bare handlers, and ignores comments", () => {
    const parsed = parseRegisteredHandlers(`
      // foo::commented_out,
      greet_cmd,
      commands::canon::canon_query, // inline comment
      mcp_remote::api::mcp_transport_get_mode, mcp_remote::api::mcp_transport_set_mode,
    `)

    expect(parsed.get("commented_out")).toBeUndefined()
    expect(parsed.get("greet_cmd")).toBe("lib")
    expect(parsed.get("canon_query")).toBe("canon")
    expect(parsed.get("mcp_transport_get_mode")).toBe("mcp_remote::api")
    expect(parsed.get("mcp_transport_set_mode")).toBe("mcp_remote::api")
    expect(parsed.size).toBe(4)
  })

  it("reports dead commands when declared #[tauri::command] is absent from generate_handler!", () => {
    const { qmaiRoot } = makeTempWorkspace()
    writeFileSync(
      join(qmaiRoot, "src-tauri", "src", "lib.rs"),
      `fn run() {\n  tauri::Builder::default().invoke_handler(tauri::generate_handler![\n    commands::demo::alpha,\n    mcp_remote::api::m1, mcp_remote::api::m2,\n  ]);\n}`,
      "utf8",
    )
    writeFileSync(
      join(qmaiRoot, "src-tauri", "src", "commands", "demo.rs"),
      `#[tauri::command]
pub fn alpha() {}

#[tauri::command]
pub async fn orphan_cmd() {}
`,
      "utf8",
    )

    const built = buildTauriCommandsDoc({ rootDir: qmaiRoot, today: "2026-12-07" })
    expect(built.registered.size).toBe(3)
    expect(built.dead).toEqual([{ name: "orphan_cmd", file: "src-tauri/src/commands/demo.rs" }])
    expect(built.doc).toContain("注册数：**3**")
    expect(built.doc).toContain("死命令）：**1**")
  })

  it("syncs existing mirror in write mode and fails --check if primary or mirror drifts", () => {
    const { qmaiRoot, mirrorPath } = makeTempWorkspace()
    writeFileSync(
      join(qmaiRoot, "src-tauri", "src", "lib.rs"),
      `fn run() {\n  tauri::Builder::default().invoke_handler(tauri::generate_handler![\n    commands::demo::alpha,\n    mcp_remote::api::m1, mcp_remote::api::m2,\n  ]);\n}`,
      "utf8",
    )
    writeFileSync(
      join(qmaiRoot, "src-tauri", "src", "commands", "demo.rs"),
      `#[tauri::command]\npub fn alpha() {}\n`,
      "utf8",
    )
    writeFileSync(
      join(qmaiRoot, "src-tauri", "src", "mcp_remote.rs"),
      `#[tauri::command]\npub fn m1() {}\n#[tauri::command]\npub fn m2() {}\n`,
      "utf8",
    )
    // Pre-create mirror so single-way mirror sync activates
    writeFileSync(mirrorPath, "stale", "utf8")

    const writeRes = runGenTauriCommandsDoc([], { rootDir: qmaiRoot, today: "2026-12-01" })
    expect(writeRes.exitCode).toBe(0)
    expect(writeRes.registered).toBe(3)
    expect(writeRes.dead).toBe(0)

    const passDifferentDate = runGenTauriCommandsDoc(["--check"], { rootDir: qmaiRoot, today: "2026-12-07" })
    expect(passDifferentDate.exitCode).toBe(0)

    writeFileSync(mirrorPath, readFileSync(mirrorPath, "utf8") + "\ndrift\n", "utf8")
    const failMirror = runGenTauriCommandsDoc(["--check"], { rootDir: qmaiRoot, today: "2026-12-07" })
    expect(failMirror.exitCode).toBe(1)
  })
})
