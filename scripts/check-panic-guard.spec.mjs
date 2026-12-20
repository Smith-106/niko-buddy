import { describe, expect, it } from "vitest"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  inspectPreGuardPrefix,
  runPanicGuardCheck,
  validatePanicGuardCoverage,
} from "./check-panic-guard.mjs"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

describe("check-panic-guard pre-guard gate (R9-A04)", () => {
  it("passes on live repository with zero pre-guard issues", () => {
    const report = runPanicGuardCheck(ROOT)
    expect(report.ok, report.details.join("\n")).toBe(true)
    expect(report.summary.totalRegistered).toBeGreaterThan(0)
    expect(report.summary.coveredTotal).toBe(report.summary.totalRegistered)
    expect(report.summary.preGuardIssues).toBe(0)
    expect(report.summary.violations).toBe(0)
  })

  it("allows top-level guard, trivial clone bindings, spawn_blocking wrapper, vault_status forms, and guarded comments/strings", () => {
    const res = validatePanicGuardCoverage({
      handlerNames: [
        "cmd_top_level",
        "cmd_trivial_binding",
        "vault_status_spawn_blocking",
        "vault_status_wrapped",
        "cmd_with_comments_and_strings",
        "cmd_delegated_clean",
        "cmd_read_file_like",
      ],
      delegatedHelpers: { do_read_file: "commands/fs.rs" },
      rustEntries: [
        {
          relPath: "src-tauri/src/commands/fs.rs",
          content: [
            'pub fn do_read_file(p: &str) -> Result<String, String> { run_guarded("do_read_file", || Ok(p.to_string())) }',
            "#[tauri::command]",
            "pub async fn cmd_top_level() -> Result<(), String> {",
            '  crate::panic_guard::run_guarded_async("cmd_top_level", async move {',
            "    crate::app_lock::require_unlocked_async().await?;",
            "    crate::fs_scope::assert_path(p, Access::Read)?;",
            "    Ok(())",
            "  }).await",
            "}",
            "#[tauri::command]",
            "pub async fn cmd_trivial_binding(path: String) -> Result<(), String> {",
            "  let p = path.clone();",
            '  tauri::async_runtime::spawn_blocking(move || { crate::panic_guard::run_guarded("cmd", || Ok(())) }).await.map_err(|e| e.to_string())?',
            "}",
            "#[tauri::command]",
            "pub async fn vault_status_spawn_blocking() -> Result<bool, String> {",
            '  tauri::async_runtime::spawn_blocking(|| { run_guarded("vault_status", || Ok(true)) }).await.map_err(|e| e.to_string())?',
            "}",
            "#[tauri::command]",
            "pub async fn vault_status_wrapped() -> Result<bool, String> {",
            '  crate::panic_guard::run_guarded_async("vault_status", async move { Ok(true) }).await',
            "}",
            "#[tauri::command]",
            "pub fn cmd_with_comments_and_strings() -> Result<(), String> {",
            "  // require_unlocked(); fs_scope::assert_path()?; return Err(x);",
            '  let _note = "require_unlocked_async() fs_scope:: return Err(x) ?";',
            '  run_guarded("ok", || Ok(()))',
            "}",
            "#[tauri::command]",
            "pub async fn cmd_delegated_clean(path: String) -> Result<String, String> {",
            "  let p = path.clone();",
            "  tauri::async_runtime::spawn_blocking(move || do_read_file(&p)).await.map_err(|e| e.to_string())?",
            "}",
            "#[tauri::command]",
            "pub async fn cmd_read_file_like(path: String, exact: Option<bool>) -> Result<String, String> {",
            "  let p = path.clone();",
            "  tauri::async_runtime::spawn_blocking(move || {",
            '    if exact.unwrap_or(false) { run_guarded("rf", || Ok(p)) } else { do_read_file(&p) }',
            "  }).await.map_err(|e| e.to_string())?",
            "}",
          ].join("\n"),
        },
      ],
    })
    expect(res.ok, res.details.join("\n")).toBe(true)
    expect(res.summary.directGuarded).toBe(6)
    expect(res.summary.delegatedGuarded).toBe(1)
    expect(res.summary.preGuardIssues).toBe(0)
  })

  it("rejects require_unlocked, require_unlocked_async, and fs_scope:: executed before run_guarded[_async]", () => {
    const res = validatePanicGuardCoverage({
      handlerNames: ["cmd_sync_unlock", "cmd_async_unlock", "cmd_fs_scope"],
      rustEntries: [
        {
          relPath: "src-tauri/src/commands/bad.rs",
          content: [
            "#[tauri::command]",
            "pub fn cmd_sync_unlock() -> Result<(), String> {",
            "  let _ = crate::app_lock::require_unlocked();",
            '  run_guarded("cmd_sync_unlock", || Ok(()))',
            "}",
            "#[tauri::command]",
            "pub async fn cmd_async_unlock() -> Result<(), String> {",
            "  crate::app_lock::require_unlocked_async().await?;",
            '  run_guarded_async("cmd_async_unlock", async { Ok(()) }).await',
            "}",
            "#[tauri::command]",
            "pub fn cmd_fs_scope(path: String) -> Result<(), String> {",
            "  let _ = crate::fs_scope::assert_path(path.as_ref(), Access::Read);",
            '  run_guarded("cmd_fs_scope", || Ok(()))',
            "}",
          ].join("\n"),
        },
      ],
    })
    expect(res.ok).toBe(false)
    expect(res.summary.preGuardIssues).toBe(3)
    expect(res.summary.coveredTotal).toBe(0)
    expect(res.details.find((d) => d.includes("cmd_sync_unlock"))).toContain("require_unlocked")
    expect(res.details.find((d) => d.includes("cmd_async_unlock"))).toContain("require_unlocked_async")
    expect(res.details.find((d) => d.includes("cmd_fs_scope"))).toContain("fs_scope::")
  })

  it("rejects early-return business logic (return, ?, Err, Ok) before run_guarded[_async] and before delegated helpers", () => {
    const res = validatePanicGuardCoverage({
      handlerNames: [
        "cmd_early_return",
        "cmd_try_operator",
        "cmd_else_err",
        "cmd_else_ok",
        "cmd_delegated_pre_guard",
      ],
      delegatedHelpers: { do_safe: "commands/early.rs" },
      rustEntries: [
        {
          relPath: "src-tauri/src/commands/early.rs",
          content: [
            'fn do_safe() -> Result<(), String> { run_guarded("do_safe", || Ok(())) }',
            "#[tauri::command]",
            "pub fn cmd_early_return(flag: bool) -> Result<(), String> {",
            '  if flag { return Err("bad".into()); }',
            '  run_guarded("cmd_early_return", || Ok(()))',
            "}",
            "#[tauri::command]",
            "pub fn cmd_try_operator(x: String) -> Result<(), String> {",
            "  validate(&x)?;",
            '  run_guarded("cmd_try_operator", || Ok(()))',
            "}",
            "#[tauri::command]",
            "pub fn cmd_else_err(flag: bool) -> Result<(), String> {",
            '  if flag { Err("bad".into()) } else { run_guarded("cmd_else_err", || Ok(())) }',
            "}",
            "#[tauri::command]",
            "pub fn cmd_else_ok(flag: bool) -> Result<(), String> {",
            '  if flag { Ok(()) } else { run_guarded("cmd_else_ok", || Ok(())) }',
            "}",
            "#[tauri::command]",
            "pub async fn cmd_delegated_pre_guard() -> Result<(), String> {",
            "  crate::app_lock::require_unlocked_async().await?;",
            "  do_safe()",
            "}",
          ].join("\n"),
        },
      ],
    })
    expect(res.ok).toBe(false)
    expect(res.summary.preGuardIssues).toBe(5)
    expect(res.details.find((d) => d.includes("cmd_early_return"))).toContain("early-return(return)")
    expect(res.details.find((d) => d.includes("cmd_try_operator"))).toContain("early-return(?)")
    expect(res.details.find((d) => d.includes("cmd_else_err"))).toContain("early-return(Err)")
    expect(res.details.find((d) => d.includes("cmd_else_ok"))).toContain("early-return(Ok)")
    expect(res.details.find((d) => d.includes("cmd_delegated_pre_guard"))).toContain("require_unlocked_async")
  })

  it("inspectPreGuardPrefix ignores ?Sized trait bounds and empty prefixes", () => {
    expect(inspectPreGuardPrefix('{run_guarded("a", || Ok(()))}', 1)).toEqual([])
    expect(inspectPreGuardPrefix('{ fn helper<T: ?Sized>(_: &T) {} run_guarded("a", || Ok(())) }', 33)).toEqual([])
  })

  it("accepts run_guarded_blocking and still rejects pre-guard calls before it", () => {
    const res = validatePanicGuardCoverage({
      handlerNames: ["cmd_blocking_ok", "cmd_blocking_bad_unlock", "cmd_blocking_bad_early"],
      rustEntries: [
        {
          relPath: "src-tauri/src/commands/blk.rs",
          content: [
            "#[tauri::command]",
            "pub async fn cmd_blocking_ok() -> Result<(), String> {",
            '  crate::panic_guard::run_guarded_blocking("cmd_blocking_ok", move || Ok(())).await',
            "}",
            "#[tauri::command]",
            "pub async fn cmd_blocking_bad_unlock() -> Result<(), String> {",
            "  crate::app_lock::require_unlocked_async().await?;",
            '  crate::panic_guard::run_guarded_blocking("cmd_blocking_bad_unlock", move || Ok(())).await',
            "}",
            "#[tauri::command]",
            "pub async fn cmd_blocking_bad_early(flag: bool) -> Result<(), String> {",
            '  if flag { return Err("no".into()); }',
            '  crate::panic_guard::run_guarded_blocking("cmd_blocking_bad_early", move || Ok(())).await',
            "}",
          ].join("\n"),
        },
      ],
    })
    expect(res.ok).toBe(false)
    expect(res.summary.directGuarded).toBe(1)
    expect(res.summary.preGuardIssues).toBe(2)
    expect(res.details.find((d) => d.includes("cmd_blocking_bad_unlock"))).toContain(
      "require_unlocked_async",
    )
    expect(res.details.find((d) => d.includes("cmd_blocking_bad_early"))).toContain(
      "early-return(return)",
    )
  })

  it("rejects delegated helpers with pre-guard calls or delegation depth > 2", () => {
    const res = validatePanicGuardCoverage({
      handlerNames: ["cmd_bad_helper", "cmd_deep_chain"],
      delegatedHelpers: {
        bad_helper: "commands/h.rs",
        hop_0: "commands/h.rs",
        hop_1: "commands/h.rs",
        hop_2: "commands/h.rs",
        hop_3: "commands/h.rs",
      },
      rustEntries: [
        {
          relPath: "src-tauri/src/commands/h.rs",
          content: [
            'fn bad_helper() -> Result<(), String> { crate::fs_scope::assert_path("x".as_ref(), Access::Read)?; run_guarded("bad", || Ok(())) }',
            "fn hop_0() -> Result<(), String> { hop_1() }",
            "fn hop_1() -> Result<(), String> { hop_2() }",
            "fn hop_2() -> Result<(), String> { hop_3() }",
            'fn hop_3() -> Result<(), String> { run_guarded("h3", || Ok(())) }',
            "#[tauri::command]",
            "pub fn cmd_bad_helper() -> Result<(), String> { bad_helper() }",
            "#[tauri::command]",
            "pub fn cmd_deep_chain() -> Result<(), String> { hop_0() }",
          ].join("\n"),
        },
      ],
    })
    expect(res.ok).toBe(false)
    expect(res.summary.coveredTotal).toBe(0)
    expect(res.summary.violations).toBe(2)
  })
})
