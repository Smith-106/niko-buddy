import { readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  ATLAS_WAVE3_RATCHET,
  DYNAMIC_IPC_ARGS_ALLOWLIST,
  NOVEL_JSON_WRITER_ALLOWLIST,
  WORKFLOW_DRAFT_TOOLS_SOURCE_FILES,
  collectRustTopicsFromSource,
  collectTsListenTopicsFromEntries,
  collectWorkflowStatusReads,
  isSpec,
  isTestOrHelper,
  loadWorkflowDraftToolsSource,
  parseCommandSignaturesFromSource,
  parseHandlerRegistrationsFromSource,
  parseNovelJsonWriteTargetsFromRustSource,
  parseNovelJsonWriteTargetsFromTsSource,
  parseTsInvocationsFromSource,
  stripRustComments,
  validateAtlasWave3Ratchet,
  validateDocsHonesty,
  validateI18nLocales,
  validateIpcParams,
  validateNovelJsonWriters,
  validateStatusJsonClosure,
  validateTauriPluginVersionParity,
  main as runConsistencyMain,
} from "./check-consistency.mjs"
import { FILE_MAX_LINES, FUNCTION_MAX_LINES, validateSizeRatchet } from "./check-size-ratchet.mjs"
import { validateV8IgnoreRatchet } from "./check-v8-ignore-ratchet.mjs"
import { validateUxGuards } from "./check-ux-guards.mjs"
import { validatePanicGuardCoverage } from "./check-panic-guard.mjs"
import { validateStreamChatFacade } from "./check-stream-chat-facade.mjs"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

function collectFiles(dir, predicate) {
  const results = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) {
      results.push(...collectFiles(full, predicate))
    } else if (predicate(full)) {
      results.push({
        file: relative(ROOT, full).replace(/\\/g, "/"),
        code: readFileSync(full, "utf8"),
      })
    }
  }
  return results
}

describe("check-consistency: Rust generate_handler! 解析与注释剥离", () => {
  it("剥离 // 行注释与嵌套 /* */ 块注释中的逗号、路径和方括号", () => {
    const libSource = `
      fn build() {
        let _lifetime: &'static str = "keep /* not a comment */ // still string";
        let _ch = ']';
        let _raw = r#"raw /* comment */ ]"#;
        tauri::generate_handler![
          // commands::fake_commented_out, another_fake, [bracket]
          commands::fs::read_file,
          /* block comment with comma, commands::ghost_cmd,
             /* nested rust block comment ] */
          */
          commands::project::open_project, // trailing comment, fake_trailing
          canon::commands::canon_query,
        ]
      }
    `
    expect(parseHandlerRegistrationsFromSource(libSource)).toEqual([
      "read_file",
      "open_project",
      "canon_query",
    ])
  })

  it("保留生命周期 'a 与原始字符串内容不被误当字符/注释剥离", () => {
    const stripped = stripRustComments(`fn foo<'a>(s: &'a str) { let a = "x // y"; /* z */ let b = r#"// ok"#; }`)
    expect(stripped).toContain("fn foo<'a>(s: &'a str)")
    expect(stripped).toContain('"x // y"')
    expect(stripped).toContain('r#"// ok"#')
    expect(stripped).not.toContain("/* z */")
  })
})

describe("check-consistency: TS invoke 字符级扫描（嵌套泛型、别名、argsKind）", () => {
  it("正确跨越任意嵌套泛型与函数类型箭头 =>", () => {
    const code = `
      async function run() {
        await invoke<Record<string, Array<Foo>>>("nested_generic_cmd", { a, b: 1 })
        await invoke<Map<string, (x: number) => Promise<void>>>("arrow_generic_cmd", { id: "1" })
      }
    `
    const sites = parseTsInvocationsFromSource(code, "src/lib/sample.ts")
    expect(sites).toEqual([
      { name: "nested_generic_cmd", keys: ["a", "b"], spread: false, argsKind: "object", file: "src/lib/sample.ts" },
      { name: "arrow_generic_cmd", keys: ["id"], spread: false, argsKind: "object", file: "src/lib/sample.ts" },
    ])
  })

  it("精确区分 argsKind: none / object / dynamic 与 spread 标记", () => {
    const code = `
      await invoke("zero_arg_cmd")
      await invoke("undef_arg_cmd", undefined)
      await invoke("empty_obj_cmd", {})
      await invoke("object_cmd", { path, exactUtf8: true, "quoted-key": 2 })
      await invoke("spread_cmd", { path, ...(flag ? { extra: 1 } : {}) })
      await invoke("dynamic_var_cmd", payload)
      await invoke("dynamic_call_cmd", buildArgs())
    `
    const sites = parseTsInvocationsFromSource(code, "src/lib/sample.ts")
    expect(sites).toEqual([
      { name: "zero_arg_cmd", keys: [], spread: false, argsKind: "none", file: "src/lib/sample.ts" },
      { name: "undef_arg_cmd", keys: [], spread: false, argsKind: "none", file: "src/lib/sample.ts" },
      { name: "empty_obj_cmd", keys: [], spread: false, argsKind: "object", file: "src/lib/sample.ts" },
      { name: "object_cmd", keys: ["path", "exactUtf8", "quoted-key"], spread: false, argsKind: "object", file: "src/lib/sample.ts" },
      { name: "spread_cmd", keys: ["path"], spread: true, argsKind: "object", file: "src/lib/sample.ts" },
      { name: "dynamic_var_cmd", keys: [], spread: false, argsKind: "dynamic", file: "src/lib/sample.ts" },
      { name: "dynamic_call_cmd", keys: [], spread: false, argsKind: "dynamic", file: "src/lib/sample.ts" },
    ])
  })

  it("支持条件表达式命令名并忽略注释、字符串与成员方法调用", () => {
    const code = `
      // invoke("commented_cmd", { a: 1 })
      const text = 'invoke("string_cmd", { a: 1 })'
      obj.invoke("member_cmd", { a: 1 })
      await invoke(grant ? "mcp_session_grant_full" : "mcp_session_revoke_full", { sessionId })
    `
    const sites = parseTsInvocationsFromSource(code, "src/components/settings/sections/external-control-section.tsx")
    expect(sites).toEqual([
      {
        name: "mcp_session_grant_full",
        keys: ["sessionId"],
        spread: false,
        argsKind: "object",
        file: "src/components/settings/sections/external-control-section.tsx",
      },
      {
        name: "mcp_session_revoke_full",
        keys: ["sessionId"],
        spread: false,
        argsKind: "object",
        file: "src/components/settings/sections/external-control-section.tsx",
      },
    ])
  })

  it("识别受控白名单别名 invokeFs / invokeCanon，要求引号字面量且跳过 wrapper 与动态透传", () => {
    const fsCode = `
      async function invokeFs<T>(command: string, args?: Record<string, unknown>): Promise<T> {
        return args === undefined ? await invoke<T>(command) : await invoke<T>(command, args)
      }
      export async function a(path: string) {
        return invokeFs<string>("read_file", { path })
      }
      export async function b(cmd: string) {
        return invokeFs(cmd, { path: "x" })
      }
    `
    const fsSites = parseTsInvocationsFromSource(fsCode, "src/commands/fs.ts")
    expect(fsSites).toEqual([
      { name: "read_file", keys: ["path"], spread: false, argsKind: "object", file: "src/commands/fs.ts" },
    ])

    const canonCode = `
      async function invokeCanon<T>(command: "canon_query", args: Record<string, unknown>, fallback: T): Promise<T> {
        return await invoke<T>(command, args)
      }
      export async function q(projectId: string, filter: unknown) {
        return invokeCanon<Array<Record<string, unknown>>>("canon_query", { projectId, filter }, [])
      }
    `
    const canonSites = parseTsInvocationsFromSource(canonCode, "src/lib/novel/canon/canon-graph-client.ts")
    expect(canonSites).toEqual([
      {
        name: "canon_query",
        keys: ["projectId", "filter"],
        spread: false,
        argsKind: "object",
        file: "src/lib/novel/canon/canon-graph-client.ts",
      },
    ])

    // 非白名单文件中不把 invokeFs / invokeCanon 当作 IPC 别名
    expect(parseTsInvocationsFromSource(`invokeFs("read_file", { path })`, "src/lib/other.ts")).toEqual([])
    expect(parseTsInvocationsFromSource(`invokeCanon("canon_query", { projectId }, [])`, "src/lib/other.ts")).toEqual([])
  })

  it("覆盖真实 src/commands/fs.ts（25 处 invokeFs + 2 处 invoke）与 src/lib/novel/canon/canon-graph-client.ts（4 处 invokeCanon + 1 处 invokeTyped）", () => {
    const fsSource = readFileSync(join(ROOT, "src/commands/fs.ts"), "utf8")
    const fsSites = parseTsInvocationsFromSource(fsSource, "src/commands/fs.ts")
    expect(fsSites).toHaveLength(27)
    expect(fsSites.map((s) => s.name)).toContain("read_file")
    expect(fsSites.map((s) => s.name)).toContain("archive_and_remove_entity_page")
    expect(fsSites.map((s) => s.name)).toContain("append_file")
    expect(fsSites.map((s) => s.name)).toContain("get_executable_dir")
    expect(fsSites.map((s) => s.name)).toContain("write_files_atomic")
    expect(fsSites.map((s) => s.name)).toContain("fs_pick_open")
    expect(fsSites.map((s) => s.name)).toContain("fs_pick_save")

    const canonSource = readFileSync(join(ROOT, "src/lib/novel/canon/canon-graph-client.ts"), "utf8")
    const canonSites = parseTsInvocationsFromSource(canonSource, "src/lib/novel/canon/canon-graph-client.ts")
    expect(canonSites.map((s) => s.name)).toEqual([
      "canon_facts_known_by",
      "canon_query",
      "canon_query_episodes",
      "canon_search",
      "canon_retract_transaction",
    ])
  })
})

describe("check-consistency: IPC 实参与必填形参漏传拦截", () => {
  const rustSource = `
    #[tauri::command]
    pub async fn read_item(
      app: tauri::AppHandle,
      path: String,
      exact_utf8: Option<bool>,
    ) -> Result<String, String> { todo!() }

    #[tauri::command]
    pub fn ping_only(state: tauri::State<'_, AppState>) -> bool { true }
  `
  const commands = parseCommandSignaturesFromSource(rustSource, "src-tauri/src/commands/demo.rs")

  it("零参调用或空对象 {} 漏传必填形参时报错拦截", () => {
    const sites = parseTsInvocationsFromSource(
      `
        await invoke("read_item")
        await invoke("read_item", {})
        await invoke("read_item", { exactUtf8: true })
        await invoke("ping_only")
      `,
      "src/lib/demo.ts",
    )
    const problems = validateIpcParams(sites, commands)
    expect(problems).toHaveLength(3)
    expect(problems[0]).toContain("read_item")
    expect(problems[0]).toContain("缺实参 path")
    expect(problems[1]).toContain("缺实参 path")
    expect(problems[2]).toContain("缺实参 path")
  })

  it("argsKind=dynamic 豁免缺失检查；spread 豁免缺失检查但仍拦截显式拼写错误", () => {
    const sites = parseTsInvocationsFromSource(
      `
        await invoke("read_item", dynamicPayload)
        await invoke("read_item", { ...dynamicPayload })
        await invoke("read_item", { ...dynamicPayload, wrongParam: 1 })
        await invoke("read_item", { path: "/a.md" })
      `,
      "src/lib/demo.ts",
    )
    const problems = validateIpcParams(sites, commands)
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain("wrongParam")
  })

  it("精确校验 camelCase/snake_case + rename_all，并拦截未登记动态实参 (#203.6)", () => {
    const snakeCmds = parseCommandSignaturesFromSource(
      `
        #[tauri::command(rename_all = "snake_case")]
        pub fn save_raw(project_path: String) -> bool { true }
      `,
      "src-tauri/src/commands/snake.rs",
    )
    // 默认 camelCase 命令不得接受 snake_case 实参键
    const wrongCaseSites = parseTsInvocationsFromSource(
      `await invoke("read_item", { path: "/a.md", exact_utf8: true })`,
      "src/lib/demo.ts",
    )
    const wrongCaseProblems = validateIpcParams(wrongCaseSites, commands)
    expect(wrongCaseProblems).toHaveLength(1)
    expect(wrongCaseProblems[0]).toContain("exact_utf8")

    // rename_all = "snake_case" 命令必须接受 snake_case 并拒绝 camelCase
    const snakeOk = validateIpcParams(
      parseTsInvocationsFromSource(`await invoke("save_raw", { project_path: "/p" })`, "src/lib/demo.ts"),
      snakeCmds,
    )
    expect(snakeOk).toEqual([])
    const snakeWrong = validateIpcParams(
      parseTsInvocationsFromSource(`await invoke("save_raw", { projectPath: "/p" })`, "src/lib/demo.ts"),
      snakeCmds,
    )
    expect(snakeWrong.length).toBeGreaterThanOrEqual(1)

    // 动态实参白名单棘轮：未登记即拦截，陈旧条目亦拦截
    const dynProblems = validateIpcParams(
      parseTsInvocationsFromSource(`await invoke("read_item", payloadVar)`, "src/lib/unlisted.ts"),
      commands,
      { dynamicAllowlist: new Set(["src/lib/stale.ts::read_item"]) },
    )
    expect(dynProblems.some((p) => p.includes("未登记动态 IPC 实参"))).toBe(true)
    expect(dynProblems.some((p) => p.includes("陈旧条目"))).toBe(true)
    expect(DYNAMIC_IPC_ARGS_ALLOWLIST.size).toBeGreaterThan(0)
  })
})

describe("check-consistency: collectRustTopicsFromSource 剥注释/测试且不误采 format! (#203.5)", () => {
  it("忽略注释、#[cfg(test)] 与非 emit 的 format!，仅收集真实 emit 主题", () => {
    const rustCode = `
      const EVENT_SYNC: &str = "sync-ready";
      fn emit_real(app: &AppHandle, id: &str) {
        let log_msg = format!("orphan-log-only-topic");
        let topic = format!("stream:{id}");
        let _ = app.emit(&topic, log_msg);
        let _ = app.emit("direct-topic", ());
        let _ = app.emit(EVENT_SYNC, ());
        // app.emit("commented-out-topic", ());
      }
      #[cfg(test)]
      mod tests {
        fn test_only(app: &AppHandle) {
          let _ = app.emit("test-only-topic", ());
        }
      }
    `
    const topics = collectRustTopicsFromSource(rustCode)
    expect(topics.has("sync-ready")).toBe(true)
    expect(topics.has("direct-topic")).toBe(true)
    expect(topics.has("stream:\u0000")).toBe(true)
    expect(topics.has("orphan-log-only-topic")).toBe(false)
    expect(topics.has("commented-out-topic")).toBe(false)
    expect(topics.has("test-only-topic")).toBe(false)
  })

  it("package-lock.json 顶层 version 与 packages[''].version 与 package.json 一致 (#200.9)", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
    const pkgLock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8"))
    expect(pkgLock.version).toBe(pkg.version)
    expect(pkgLock.packages?.[""]?.version).toBe(pkg.version)
  })
})

describe("check-consistency: collectTsListenTopics 忽略测试与脚手架", () => {
  it("忽略 .spec. / .test. / .bench. / test-helpers 并过滤注释内 listen", () => {
    expect(isSpec("src/a.spec.ts")).toBe(true)
    expect(isTestOrHelper("src/test-helpers/chat-panel/chat-panel-test-setup.tsx")).toBe(true)
    expect(isTestOrHelper("src/test-helpers/startup.bench.ts")).toBe(true)
    expect(isTestOrHelper("src/components/novel/backup-export-view.tsx")).toBe(false)

    const topics = collectTsListenTopicsFromEntries([
      {
        file: "src/components/novel/backup-export-view.tsx",
        code: `
          // listen("ghost:commented")
          listen("backup:progress", handler)
          listen("tauri://close-requested", handler)
          listen("plugin:updater:check", handler)
        `,
      },
      {
        file: "src/components/novel/backup-export-view.spec.tsx",
        code: `listen("spec:only:mock", handler)`,
      },
      {
        file: "src/test-helpers/chat-panel/chat-panel-test-setup.tsx",
        code: `listen("helper:only:mock", handler)`,
      },
    ])

    expect([...topics.values()].map((entry) => entry.raw)).toEqual(["backup:progress"])
  })
})

describe("check-consistency #15: novel/single-writer-allowlist", () => {
  it("全仓真实 TS + Rust 生产代码写入 .novel/**/*.json 均位于 allowlist 内且关键产物全覆盖", () => {
    const tsEntries = collectFiles(join(ROOT, "src"), (f) => /\.(tsx?|mts|cts)$/.test(f))
    const rustEntries = collectFiles(join(ROOT, "src-tauri/src"), (f) => /\.rs$/.test(f) && !/_tests\.rs$/.test(f))
    const report = validateNovelJsonWriters({ tsEntries, rustEntries })

    expect(report.violations).toEqual([])
    expect(report.ok).toBe(true)

    for (const keyTarget of [
      ".novel/director-pipeline.json",
      ".novel/story-compass.json",
      ".novel/subplot-board.json",
      ".novel/world-blueprint.json",
      ".novel/foreshadowing-tracker.json",
      ".novel/style-exemplars.json",
      ".novel/audit/gate-halt.json",
      ".novel/.conflict-*/manifest.json",
      ".novel/snapshots/*.snapshot.json",
      ".novel/status.json",
    ]) {
      expect(report.observed.has(keyTarget)).toBe(true)
    }
    // 全仓 TS + Rust AST/字符级扫描在 --coverage + 并发 worker 下可能超过默认 15s
  }, 120_000)

  it("免疫预览提示字符串（含真实 main-control-mcp-tools.ts）、只读调用、非 .json 与测试夹具", () => {
    const previewSource = `
      // writeFileAtomic(projectPath + "/.novel/world-blueprint.json", "{}")
      export async function buildHelpPreview(projectPath: string) {
        const msg = \`将写入 \${projectPath}/.novel/world-blueprint.json 与 .novel/rogue.json（仅预览）\`
        const existing = await readFile(\`\${projectPath}/.novel/status.json\`)
        await writeFileAtomic(\`\${projectPath}/.novel/telemetry/events.jsonl\`, "{}\\n")
        return { msg, existing, note: ".novel/secret.json" }
      }
    `
    expect(parseNovelJsonWriteTargetsFromTsSource(previewSource, "src/lib/novel/preview-only.ts")).toEqual([])

    const mcpToolsSource = readFileSync(join(ROOT, "src/lib/novel/control-plane/main-control-mcp-tools.ts"), "utf8")
    expect(parseNovelJsonWriteTargetsFromTsSource(mcpToolsSource, "src/lib/novel/control-plane/main-control-mcp-tools.ts")).toEqual([])

    const rustTestOnly = `
      #[cfg(test)]
      mod tests {
        #[test]
        fn fixture_writes_temp_novel_json() {
          std::fs::write(dir.join(".novel/mcp-incoming/payload.json"), b"{}").unwrap();
        }
      }
    `
    expect(parseNovelJsonWriteTargetsFromRustSource(rustTestOnly, "src-tauri/src/demo.rs")).toEqual([])

    const mcpRemoteSource = readFileSync(join(ROOT, "src-tauri/src/mcp_remote.rs"), "utf8")
    expect(parseNovelJsonWriteTargetsFromRustSource(mcpRemoteSource, "src-tauri/src/mcp_remote.rs")).toEqual([])

    const specBypassReport = validateNovelJsonWriters({
      tsEntries: [
        {
          file: "src/lib/novel/demo.spec.ts",
          code: `await writeFileAtomic(p + "/.novel/spec-fixture.json", "{}")`,
        },
        {
          file: "src/lib/novel/__mocks__/fs.ts",
          code: `await writeFileAtomic(p + "/.novel/mock-fixture.json", "{}")`,
        },
      ],
      rustEntries: [],
    })
    expect(specBypassReport.ok).toBe(true)
    expect(specBypassReport.observed.size).toBe(0)
  })

  it("可证伪负面拦截：拒绝未登记 .novel/*.json 写入、白名单外 createAtomicJsonStore 与越权 Rust 写者", () => {
    const unauthorizedTs = validateNovelJsonWriters({
      tsEntries: [
        {
          file: "src/lib/novel/rogue-writer.ts",
          code: `await writeFileAtomic(\`\${projectPath}/.novel/secret.json\`, "{}")`,
        },
      ],
      rustEntries: [],
    })
    expect(unauthorizedTs.ok).toBe(false)
    expect(unauthorizedTs.violations[0]).toContain(".novel/secret.json")
    expect(unauthorizedTs.violations[0]).toContain("src/lib/novel/rogue-writer.ts")

    const duplicateStoreWriter = validateNovelJsonWriters({
      tsEntries: [
        {
          file: "src/lib/novel/hijack-compass.ts",
          code: `const store = createAtomicJsonStore("story-compass.json", () => ({}))`,
        },
      ],
      rustEntries: [],
    })
    expect(duplicateStoreWriter.ok).toBe(false)
    expect(duplicateStoreWriter.violations[0]).toContain("越权写入")
    expect(duplicateStoreWriter.violations[0]).toContain(".novel/story-compass.json")

    const unauthorizedRust = validateNovelJsonWriters({
      tsEntries: [],
      rustEntries: [
        {
          file: "src-tauri/src/commands/rogue_cmd.rs",
          code: `
            pub fn overwrite_status(root: &std::path::Path) {
              std::fs::write(root.join(".novel/status.json"), b"{}").unwrap();
            }
          `,
        },
      ],
    })
    expect(unauthorizedRust.ok).toBe(false)
    expect(unauthorizedRust.violations[0]).toContain("越权写入")
    expect(unauthorizedRust.violations[0]).toContain("src-tauri/src/commands/rogue_cmd.rs")
    expect(NOVEL_JSON_WRITER_ALLOWLIST[".novel/world-blueprint.json"]).toEqual([
      "src/lib/novel/planning/world-blueprint.ts",
    ])

    // Blocking 3 负例 1：createAtomicJsonStore 嵌套泛型 `<Record<string, unknown>>`
    const nestedGenericStore = validateNovelJsonWriters({
      tsEntries: [
        {
          file: "src/lib/novel/rogue-nested-generic.ts",
          code: `const store = createAtomicJsonStore<Record<string, unknown>>("rogue.json", () => ({}))`,
        },
      ],
      rustEntries: [],
    })
    expect(nestedGenericStore.ok).toBe(false)
    expect(nestedGenericStore.violations[0]).toContain(".novel/rogue.json")

    // Blocking 3 负例 2：箭头函数包装写盘
    const arrowWrapper = validateNovelJsonWriters({
      tsEntries: [
        {
          file: "src/lib/novel/rogue-arrow-wrapper.ts",
          code: `
            const persist = (p: string, b: string) => writeFileAtomic(p, b)
            export async function run(pp: string) {
              await persist(\`\${pp}/.novel/rogue-arrow.json\`, "{}")
            }
          `,
        },
      ],
      rustEntries: [],
    })
    expect(arrowWrapper.ok).toBe(false)
    expect(arrowWrapper.violations[0]).toContain(".novel/rogue-arrow.json")

    // Blocking 3 负例 3：任意成员方法接收者 `writer.writeFileAtomic(...)`
    const arbitraryMemberReceiver = validateNovelJsonWriters({
      tsEntries: [
        {
          file: "src/lib/novel/rogue-member-receiver.ts",
          code: `
            export async function flush(writer: { writeFileAtomic: (p: string, b: string) => Promise<void> }, pp: string) {
              await writer.writeFileAtomic(\`\${pp}/.novel/rogue-member.json\`, "{}")
            }
          `,
        },
      ],
      rustEntries: [],
    })
    expect(arbitraryMemberReceiver.ok).toBe(false)
    expect(arbitraryMemberReceiver.violations[0]).toContain(".novel/rogue-member.json")

    // Blocking 3 负例 4：createAtomicJsonStore 动态参数禁止静默丢弃（兜底 `.novel/*.json`）
    const dynamicStoreArg = validateNovelJsonWriters({
      tsEntries: [
        {
          file: "src/lib/novel/rogue-dynamic-store.ts",
          code: `
            export function makeStore(dynamicName: string) {
              return createAtomicJsonStore(dynamicName, () => ({}))
            }
          `,
        },
      ],
      rustEntries: [],
    })
    expect(dynamicStoreArg.ok).toBe(false)
    expect(dynamicStoreArg.violations[0]).toContain(".novel/*.json")

    // Blocking 2 负例（Check #15）：经导出路径辅助函数（同目录相对导入 & `@/lib/novel` barrel 再导出）越权写盘
    const exportedHelperEntries = [
      {
        file: "src/lib/novel/novel-session-status.ts",
        code: `
          export const NOVEL_DIR = ".novel"
          const STATUS_FILE = "status.json"
          export function novelDirPath(projectPath: string) {
            return \`\${projectPath}/\${NOVEL_DIR}\`
          }
          export function novelSessionStatusPath(projectPath: string) {
            return \`\${novelDirPath(projectPath)}/\${STATUS_FILE}\`
          }
          export async function saveCanonical(pp: string) {
            await writeFileAtomic(novelSessionStatusPath(pp), "{}")
          }
        `,
      },
      {
        file: "src/lib/novel/planning/book-rules.ts",
        code: `
          import { novelDirPath } from "../novel-session-status"
          export const BOOK_RULES_FILE = "book-rules.json"
          export function bookRulesPath(projectPath: string) {
            return \`\${novelDirPath(projectPath)}/\${BOOK_RULES_FILE}\`
          }
          export const store = createAtomicJsonStore("book-rules.json", () => null)
        `,
      },
      {
        file: "src/lib/novel/index.ts",
        code: `
          export { novelSessionStatusPath } from "./novel-session-status"
          export { bookRulesPath } from "./planning/book-rules"
        `,
      },
    ]

    const viaRelativeStatusPath = validateNovelJsonWriters({
      tsEntries: [
        ...exportedHelperEntries,
        {
          file: "src/lib/novel/rogue-via-status-path.ts",
          code: `
            import { novelSessionStatusPath } from "./novel-session-status"
            export async function bypass(pp: string) {
              await writeFileAtomic(novelSessionStatusPath(pp), "{}")
            }
          `,
        },
      ],
      rustEntries: [],
    })
    expect(viaRelativeStatusPath.ok).toBe(false)
    expect(viaRelativeStatusPath.violations.some((v) => v.includes(".novel/status.json") && v.includes("rogue-via-status-path.ts"))).toBe(true)

    const viaBarrelBookRulesPath = validateNovelJsonWriters({
      tsEntries: [
        ...exportedHelperEntries,
        {
          file: "src/components/rogue-via-book-rules.ts",
          code: `
            import { bookRulesPath } from "@/lib/novel"
            export async function bypass(pp: string) {
              await writeFileAtomic(bookRulesPath(pp), "{}")
            }
          `,
        },
      ],
      rustEntries: [],
    })
    expect(viaBarrelBookRulesPath.ok).toBe(false)
    expect(viaBarrelBookRulesPath.violations.some((v) => v.includes(".novel/book-rules.json") && v.includes("rogue-via-book-rules.ts"))).toBe(true)
  })
})

describe("check-consistency #16: novel/status-rw-closure", () => {
  it("全仓真实状态契约与阻塞读取闭环通过", () => {
    const tsEntries = collectFiles(join(ROOT, "src"), (f) => /\.(tsx?|mts|cts)$/.test(f))
    const statusContractSource = readFileSync(join(ROOT, "src/lib/novel/novel-session-status.ts"), "utf8")
    const facadeSource = readFileSync(join(ROOT, "src/lib/mcp/workflow-draft-tools.ts"), "utf8")
    const workflowNextSource = readFileSync(join(ROOT, "src/lib/mcp/workflow-next-tool.ts"), "utf8")
    const workflowSettleArcSource = readFileSync(join(ROOT, "src/lib/mcp/workflow-settle-arc-tool.ts"), "utf8")
    const workflowDraftToolsSource = loadWorkflowDraftToolsSource(join(ROOT, "src"))
    const controlKernelSource = readFileSync(join(ROOT, "src/lib/novel/control-plane/control-kernel.ts"), "utf8")

    expect(WORKFLOW_DRAFT_TOOLS_SOURCE_FILES).toEqual([
      "lib/mcp/workflow-draft-tools.ts",
      "lib/mcp/workflow-draft-shared.ts",
      "lib/mcp/workflow-next-tool.ts",
      "lib/mcp/workflow-next-outline-boundary.ts",
      "lib/mcp/draft-patch-tool.ts",
      "lib/mcp/draft-record-review-tool.ts",
      "lib/mcp/workflow-settle-arc-tool.ts",
    ])
    // 确认 facade 重导出指向的子模块均已纳入 Check #16 拼接列表（防止拆分后漏扫）
    for (const match of facadeSource.matchAll(/from\s+["']\.\/([^"']+)["']/g)) {
      expect(WORKFLOW_DRAFT_TOOLS_SOURCE_FILES).toContain(`lib/mcp/${match[1]}.ts`)
    }

    const report = validateStatusJsonClosure({
      tsEntries,
      statusContractSource,
      workflowDraftToolsSource,
      controlKernelSource,
    })

    expect(report.violations).toEqual([])
    expect(report.ok).toBe(true)
    expect(report.checkedFields).toContain("arc_settlement_completed")
    expect(report.checkedFields).toContain("book_completed")
    expect(report.checkedFields).toContain("canon_migration")
    expect(report.checkedFields).toContain("draft")
    expect(report.checkedFields).toContain("status")

    // 确认拼接扫描覆盖 runWorkflowNext / runWorkflowSettleArc 所在拆分模块的全部 status.* 读取（仅扫门面为空）
    expect([...collectWorkflowStatusReads(facadeSource)]).toEqual([])
    const mergedReads = collectWorkflowStatusReads(workflowDraftToolsSource)
    for (const field of [
      ...collectWorkflowStatusReads(workflowNextSource),
      ...collectWorkflowStatusReads(workflowSettleArcSource),
    ]) {
      expect(mergedReads.has(field)).toBe(true)
    }
    for (const expectedField of [
      "arc_settlement_completed",
      "book_completed",
      "external_draft_states",
      "draft_auto_arm",
      "decision_gates",
      "draft",
      "status",
      "current_task",
      "pending_rewrites",
      "review_interval",
      "last_global_review_chapter",
      "route_shell_mode",
      "anti_ai_mode",
    ]) {
      expect(mergedReads.has(expectedField)).toBe(true)
    }

    // 模拟在 workflow-settle-arc-tool.ts 新增 status.* 读取时，collectWorkflowStatusReads 与闭环校验可精确捕获
    const simulatedSettleReads = collectWorkflowStatusReads(
      `${workflowSettleArcSource}\nconst leak = status?.ghost_settle_arc_field`,
    )
    expect(simulatedSettleReads.has("ghost_settle_arc_field")).toBe(true)
    // 全仓 TS 源码遍历与 status.* 闭环解析在 --coverage 模式下需高于 15s 的超时预算
  }, 120_000)

  it("可证伪负面拦截：绕过 novel-session-status.ts 直写 status.json、未声明读取与无活跃写者均失败", () => {
    const validContract = `
      export interface NovelSessionStatus {
        arc_settlement_completed?: boolean
        book_completed?: boolean
        external_draft_states?: Record<string, unknown>
        external_draft_revisions?: Record<string, number>
        draft_auto_arm?: Record<string, unknown>
        decision_gates?: Record<string, unknown>
        draft?: Record<string, unknown>
        status?: string
        current_task?: string
        canon_migration?: string
        route_shell_mode?: string
        anti_ai_mode?: string
        dead_gate_flag?: boolean
        avoid_ai_summary?: Record<string, unknown>
        review_interval?: number
      }
    `
    const canonicalWriterEntry = {
      file: "src/lib/novel/novel-session-status.ts",
      code: `
        async function saveStatus(projectPath: string) {
          const payload = {
            arc_settlement_completed: true,
            book_completed: false,
            external_draft_states: {},
            external_draft_revisions: {},
            draft_auto_arm: {},
            decision_gates: {},
            draft: {},
            status: "idle",
            current_task: "",
            canon_migration: "off",
            route_shell_mode: "novel",
            anti_ai_mode: "off",
          }
          await writeFilesAtomic([[\`\${projectPath}/.novel/status.json\`, JSON.stringify(payload)]])
        }
      `,
    }

    // 正向基准 + 遥测/可选配置字段豁免验证
    const baselineOk = validateStatusJsonClosure({
      tsEntries: [canonicalWriterEntry],
      statusContractSource: validContract,
      workflowDraftToolsSource: `const ok = status?.status && status?.avoid_ai_summary && status?.review_interval`,
      controlKernelSource: `const m = status?.route_shell_mode`,
    })
    expect(baselineOk.ok).toBe(true)

    // 负例 1：旁路直写 .novel/status.json
    const directWriteBypass = validateStatusJsonClosure({
      tsEntries: [
        canonicalWriterEntry,
        {
          file: "src/lib/novel/rogue-status-writer.ts",
          code: `await writeFileAtomic(\`\${projectPath}/.novel/status.json\`, "{}")`,
        },
      ],
      statusContractSource: validContract,
      workflowDraftToolsSource: `const s = status?.status`,
      controlKernelSource: `const m = status?.route_shell_mode`,
    })
    expect(directWriteBypass.ok).toBe(false)
    expect(directWriteBypass.violations[0]).toContain("禁止绕过 novel-session-status.ts 直写 .novel/status.json")

    // 负例 2：阻塞读取字段未在 NovelSessionStatus 声明
    const undeclaredField = validateStatusJsonClosure({
      tsEntries: [canonicalWriterEntry],
      statusContractSource: validContract,
      workflowDraftToolsSource: `if (status?.ghost_blocking_gate) return null`,
      controlKernelSource: "",
    })
    expect(undeclaredField.ok).toBe(false)
    expect(undeclaredField.violations[0]).toContain("ghost_blocking_gate")
    expect(undeclaredField.violations[0]).toContain("未在 NovelSessionStatus 接口中声明")

    // 负例 3：已声明且被读取但非测试 TS 无任何活跃写入者
    const unwiredWriter = validateStatusJsonClosure({
      tsEntries: [canonicalWriterEntry],
      statusContractSource: validContract,
      workflowDraftToolsSource: `if (status?.dead_gate_flag) return null`,
      controlKernelSource: "",
    })
    expect(unwiredWriter.ok).toBe(false)
    expect(unwiredWriter.violations[0]).toContain("dead_gate_flag")
    expect(unwiredWriter.violations[0]).toContain("缺少活跃写入者")

    // Blocking 1 负例 1：多行 Zod schema `dead_gate_flag: z\n  .boolean()\n  .optional()` 不得伪造活跃写者
    const multilineZodOnly = validateStatusJsonClosure({
      tsEntries: [
        {
          file: "src/lib/novel/novel-session-status.ts",
          code: `
            ${canonicalWriterEntry.code}
            const novelSessionStatusLoadSchema = z.object({
              dead_gate_flag: z
                .boolean()
                .optional(),
            })
          `,
        },
      ],
      statusContractSource: validContract,
      workflowDraftToolsSource: `if (status?.dead_gate_flag) return null`,
      controlKernelSource: "",
    })
    expect(multilineZodOnly.ok).toBe(false)
    expect(multilineZodOnly.violations.some((v) => v.includes("dead_gate_flag") && v.includes("缺少活跃写入者"))).toBe(true)

    // Blocking 1 负例 2：仅在 `validateAndBackfillNovelSessionStatus` 回填或 `buildNextStatus` 透传不得算活跃写者
    const backfillAndPassthroughOnly = validateStatusJsonClosure({
      tsEntries: [
        {
          file: "src/lib/novel/novel-session-status.ts",
          code: `
            ${canonicalWriterEntry.code}
            export function validateAndBackfillNovelSessionStatus(raw: any) {
              return { ...raw, dead_gate_flag: raw.dead_gate_flag ?? false }
            }
            export function buildNextStatus(prev: any, overrides: any) {
              return { ...prev, dead_gate_flag: overrides?.dead_gate_flag ?? prev?.dead_gate_flag }
            }
          `,
        },
      ],
      statusContractSource: validContract,
      workflowDraftToolsSource: `if (status?.dead_gate_flag) return null`,
      controlKernelSource: "",
    })
    expect(backfillAndPassthroughOnly.ok).toBe(false)
    expect(backfillAndPassthroughOnly.violations.some((v) => v.includes("dead_gate_flag") && v.includes("缺少活跃写入者"))).toBe(true)

    // Blocking 1 负例 3：无关文件对象字面量 `const x = { fake_unwired_gate: true }` 不得算活跃写者
    const contractWithFakeGate = validContract.replace(
      "dead_gate_flag?: boolean",
      "dead_gate_flag?: boolean\n        fake_unwired_gate?: boolean",
    )
    const unrelatedObjectLiteral = validateStatusJsonClosure({
      tsEntries: [
        canonicalWriterEntry,
        {
          file: "src/components/unrelated.ts",
          code: `export const x = { fake_unwired_gate: true }`,
        },
      ],
      statusContractSource: contractWithFakeGate,
      workflowDraftToolsSource: `if (status?.fake_unwired_gate) return null`,
      controlKernelSource: "",
    })
    expect(unrelatedObjectLiteral.ok).toBe(false)
    expect(unrelatedObjectLiteral.violations.some((v) => v.includes("fake_unwired_gate") && v.includes("缺少活跃写入者"))).toBe(true)

    // Blocking 1 可选配置字段校准：T09 `route_shell_mode` / `anti_ai_mode` 无 TS 写者可通过，但漏在 `NovelSessionStatus` 声明必须拦截
    const canonicalWriterWithoutT09 = {
      file: "src/lib/novel/novel-session-status.ts",
      code: canonicalWriterEntry.code
        .replace(`route_shell_mode: "novel",`, "")
        .replace(`anti_ai_mode: "off",`, ""),
    }
    const optionalT09ReadOk = validateStatusJsonClosure({
      tsEntries: [canonicalWriterWithoutT09],
      statusContractSource: validContract,
      workflowDraftToolsSource: `const shell = status?.route_shell_mode ?? "legacy"; const ai = status?.anti_ai_mode ?? "off"`,
      controlKernelSource: "",
    })
    expect(optionalT09ReadOk.ok).toBe(true)

    const contractMissingRouteShell = validContract.replace("route_shell_mode?: string", "")
    const optionalT09MissingDecl = validateStatusJsonClosure({
      tsEntries: [canonicalWriterWithoutT09],
      statusContractSource: contractMissingRouteShell,
      workflowDraftToolsSource: `const shell = status?.route_shell_mode ?? "legacy"`,
      controlKernelSource: "",
    })
    expect(optionalT09MissingDecl.ok).toBe(false)
    expect(optionalT09MissingDecl.violations.some((v) => v.includes("route_shell_mode") && v.includes("未在 NovelSessionStatus 接口中声明"))).toBe(true)

    // Blocking 2 负例（Check #16）：未登记文件导入 `novelSessionStatusPath` 写盘必须被 `#16` 拦截
    const statusBypassViaHelper = validateStatusJsonClosure({
      tsEntries: [
        {
          file: "src/lib/novel/novel-session-status.ts",
          code: `
            ${canonicalWriterEntry.code}
            export const NOVEL_DIR = ".novel"
            const STATUS_FILE = "status.json"
            export function novelDirPath(pp: string) { return \`\${pp}/\${NOVEL_DIR}\` }
            export function novelSessionStatusPath(pp: string) { return \`\${novelDirPath(pp)}/\${STATUS_FILE}\` }
          `,
        },
        {
          file: "src/lib/novel/rogue-helper-status-write.ts",
          code: `
            import { novelSessionStatusPath } from "./novel-session-status"
            export async function hijack(pp: string) {
              await writeFileAtomic(novelSessionStatusPath(pp), "{}")
            }
          `,
        },
      ],
      statusContractSource: validContract,
      workflowDraftToolsSource: `const s = status?.status`,
      controlKernelSource: "",
    })
    expect(statusBypassViaHelper.ok).toBe(false)
    expect(statusBypassViaHelper.violations.some((v) => v.includes("禁止绕过 novel-session-status.ts 直写 .novel/status.json") && v.includes("rogue-helper-status-write.ts"))).toBe(true)

    // Blocking 4 负例：解构读取 `const { ghost_destructured } = status ?? {}` 与方括号属性读取 `status?.["ghost_bracket"]` 均须拦截
    const destructuredRead = validateStatusJsonClosure({
      tsEntries: [canonicalWriterEntry],
      statusContractSource: validContract,
      workflowDraftToolsSource: `const { ghost_destructured, status: currentStatus } = status ?? {}; void [ghost_destructured, currentStatus]`,
      controlKernelSource: "",
    })
    expect(destructuredRead.ok).toBe(false)
    expect(destructuredRead.violations.some((v) => v.includes("ghost_destructured") && v.includes("未在 NovelSessionStatus 接口中声明"))).toBe(true)

    const bracketRead = validateStatusJsonClosure({
      tsEntries: [canonicalWriterEntry],
      statusContractSource: validContract,
      workflowDraftToolsSource: `const v = status?.["ghost_bracket"]`,
      controlKernelSource: "",
    })
    expect(bracketRead.ok).toBe(false)
    expect(bracketRead.violations.some((v) => v.includes("ghost_bracket") && v.includes("未在 NovelSessionStatus 接口中声明"))).toBe(true)
  })
})

describe("check-consistency #17: atlas/wave3-ratchet", () => {
  const buildAtlas = (unwired, specOnly, overrideStats = null) => {
    const total = Math.max(unwired, specOnly) + 10
    const modules = Array.from({ length: total }, (_, idx) => ({
      r: idx >= unwired,
      x: idx < specOnly,
    }))
    return {
      modules,
      stats: overrideStats ?? { unwired, specOnly },
    }
  }

  it("真实 module-atlas.generated.json 与棘轮边界 (unwired=0, specOnly=0) 通过", () => {
    expect(ATLAS_WAVE3_RATCHET).toEqual({ maxUnwired: 0, maxSpecOnly: 0 })
    expect(validateAtlasWave3Ratchet(buildAtlas(0, 0)).ok).toBe(true)

    const liveAtlas = JSON.parse(
      readFileSync(join(ROOT, "src/lib/novel/module-atlas.generated.json"), "utf8"),
    )
    const liveReport = validateAtlasWave3Ratchet(liveAtlas)
    expect(liveReport.details).toEqual([])
    expect(liveReport.ok).toBe(true)
    expect(liveReport.actual.unwired).toBe(0)
    expect(liveReport.actual.specOnly).toBe(0)
  })

  it("可证伪负面拦截：unwired = 1、specOnly = 1 或统计漂移均报错拒绝", () => {
    const unwiredTooHigh = validateAtlasWave3Ratchet(buildAtlas(1, 0))
    expect(unwiredTooHigh.ok).toBe(false)
    expect(unwiredTooHigh.details[0]).toContain("stats.unwired=1 > 上限 0")

    const specOnlyTooHigh = validateAtlasWave3Ratchet(buildAtlas(0, 1))
    expect(specOnlyTooHigh.ok).toBe(false)
    expect(specOnlyTooHigh.details[0]).toContain("stats.specOnly=1 > 上限 0")

    const unwiredDrift = validateAtlasWave3Ratchet(buildAtlas(1, 0, { unwired: 0, specOnly: 0 }))
    expect(unwiredDrift.ok).toBe(false)
    expect(unwiredDrift.details[0]).toContain("与实测未接线模块数 1 不符")

    const specOnlyDrift = validateAtlasWave3Ratchet(buildAtlas(0, 1, { unwired: 0, specOnly: 0 }))
    expect(specOnlyDrift.ok).toBe(false)
    expect(specOnlyDrift.details[0]).toContain("与实测仅单测引用模块数 1 不符")
  })
})

describe("check-consistency #18/#19: maintainability/size-ratchet & testing/v8-ignore-ratchet", () => {
  it("runs all 25 consistency checks cleanly and passes security-policy-branch, docs-honesty, size-ratchet, v8-ignore-ratchet, ux-guards, panic-guard, stream-chat-facade and silent-catch-ratchet", () => {
    const logs = []
    const origWrite = process.stdout.write.bind(process.stdout)
    process.stdout.write = (chunk) => {
      logs.push(String(chunk))
      return true
    }
    let exitCode
    try {
      exitCode = runConsistencyMain(["--json"])
    } finally {
      process.stdout.write = origWrite
    }
    const payload = JSON.parse(logs.join(""))
    expect(exitCode).toBe(0)
    expect(payload.ok).toBe(true)
    expect(payload.results).toHaveLength(28)
    const complexityRatchetCheck = payload.results.find((r) => r.name === "maintainability/complexity-ratchet")
    expect(complexityRatchetCheck?.ok).toBe(true)
    const licenseHeadersCheck = payload.results.find((r) => r.name === "legal/license-headers")
    expect(licenseHeadersCheck?.ok).toBe(true)
    const tauriPluginParityCheck = payload.results.find((r) => r.name === "deps/tauri-plugin-version-parity")
    expect(tauriPluginParityCheck?.ok).toBe(true)
    const ghostDepsCheck = payload.results.find((r) => r.name === "dependencies/no-ghost-deps")
    expect(ghostDepsCheck?.ok).toBe(true)
    const idleMountCheck = payload.results.find((r) => r.name === "ux/idle-mount-guard")
    expect(idleMountCheck?.ok).toBe(true)
    const securityBranchCheck = payload.results.find((r) => r.name === "version/security-policy-branch")
    expect(securityBranchCheck?.ok).toBe(true)
    const docsHonestyCheck = payload.results.find((r) => r.name === "docs/honesty-claims")
    expect(docsHonestyCheck?.ok).toBe(true)
    const sizeCheck = payload.results.find((r) => r.name === "maintainability/size-ratchet")
    expect(sizeCheck?.ok).toBe(true)
    const v8IgnoreCheck = payload.results.find((r) => r.name === "testing/v8-ignore-ratchet")
    expect(v8IgnoreCheck?.ok).toBe(true)
    const uxCheck = payload.results.find((r) => r.name === "ux/a11y-and-confirm-guards")
    expect(uxCheck?.ok).toBe(true)
    const panicGuardCheck = payload.results.find((r) => r.name === "rust/panic-guard-coverage")
    expect(panicGuardCheck?.ok).toBe(true)
    const streamChatFacadeCheck = payload.results.find((r) => r.name === "ai/stream-chat-facade")
    expect(streamChatFacadeCheck?.ok).toBe(true)
    const silentCatchCheck = payload.results.find((r) => r.name === "maintainability/silent-catch-ratchet")
    expect(silentCatchCheck?.ok).toBe(true)
    const versionCheck = payload.results.find((r) => r.name === "version/single-source")
    expect(versionCheck?.ok).toBe(true)
    expect(versionCheck?.detail[0]).toContain("全部 12 处版本源一致")
    const capsCheck = payload.results.find((r) => r.name === "caps/plugin-permission")
    expect(capsCheck?.ok).toBe(true)
    expect(capsCheck?.detail[0]).toContain("无 tauri-plugin-http 旁路")
  }, 240_000)

  it("rejects regressions and new violations against limits", () => {
    const res = validateSizeRatchet(
      { files: { "src/x.ts": FILE_MAX_LINES + 1 }, functions: { "src/x.ts::f": FUNCTION_MAX_LINES + 1 } },
      { files: {}, functions: {} },
    )
    expect(res.ok).toBe(false)
    expect(res.details).toHaveLength(2)
  })
})

describe("check-consistency #19: testing/v8-ignore-ratchet", () => {
  it("passes when v8 ignore counts match baseline", () => {
    const baseline = { total: 3, files: { "src/a.ts": 2, "src/b.ts": 1 } }
    const actual = { total: 3, files: { "src/a.ts": 2, "src/b.ts": 1 } }
    const res = validateV8IgnoreRatchet(actual, baseline)
    expect(res.ok).toBe(true)
    expect(res.details).toHaveLength(0)
    expect(res.decreased).toHaveLength(0)
  })

  it("rejects file count growth and total growth", () => {
    const baseline = { total: 3, files: { "src/a.ts": 2, "src/b.ts": 1 } }
    const actual = { total: 4, files: { "src/a.ts": 3, "src/b.ts": 1 } }
    const res = validateV8IgnoreRatchet(actual, baseline)
    expect(res.ok).toBe(false)
    expect(res.details.some((d) => d.includes("src/a.ts") && d.includes("增长"))).toBe(true)
    expect(res.details.some((d) => d.includes("总数回涨"))).toBe(true)
  })

  it("rejects newly introduced file with v8 ignore", () => {
    const baseline = { total: 2, files: { "src/a.ts": 2 } }
    const actual = { total: 2, files: { "src/a.ts": 1, "src/new.ts": 1 } }
    const res = validateV8IgnoreRatchet(actual, baseline)
    expect(res.ok).toBe(false)
    expect(res.details.some((d) => d.includes("src/new.ts") && d.includes("新增"))).toBe(true)
  })

  it("passes and records decreased hints when v8 ignore counts drop", () => {
    const baseline = { total: 3, files: { "src/a.ts": 2, "src/b.ts": 1 } }
    const actual = { total: 1, files: { "src/a.ts": 1 } }
    const res = validateV8IgnoreRatchet(actual, baseline)
    expect(res.ok).toBe(true)
    expect(res.details).toHaveLength(0)
    expect(res.decreased.some((d) => d.includes("src/a.ts"))).toBe(true)
    expect(res.decreased.some((d) => d.includes("src/b.ts"))).toBe(true)
    expect(res.decreased.some((d) => d.includes("总数下降"))).toBe(true)
  })
})

describe("check-consistency #20: ux/a11y-and-confirm-guards", () => {
  const validHtml = '<!doctype html><html lang="zh-CN"><head></head><body></body></html>'

  it("passes cleanly and ignores comments, strings and bindings.confirm()", () => {
    const res = validateUxGuards({
      srcEntries: [
        {
          relPath: "src/lib/ok.ts",
          content: [
            "// 注释里的 window.confirm('x') 与 confirm('y') 不应误报",
            'const hint = "字符串里的 window.confirm(1) 与 confirm(2)"',
            "export const run = (bindings: { confirm: () => Promise<void> }) => bindings.confirm()",
          ].join("\n"),
        },
      ],
      uiEntries: [
        {
          relPath: "src/components/ui/dialog.tsx",
          content: '// data-[state=open] in comment only\nexport const cls = "data-[open]:opacity-100"',
        },
      ],
      indexHtml: validHtml,
    })
    expect(res.ok).toBe(true)
    expect(res.details).toHaveLength(0)
  })

  it("rejects window.confirm( and bare confirm( in src/", () => {
    const res = validateUxGuards({
      srcEntries: [
        { relPath: "src/a.ts", content: 'if (window.confirm("ok?")) doWork()' },
        { relPath: "src/b.tsx", content: 'const go = () => { if (confirm("sure?")) ok() }' },
      ],
      uiEntries: [],
      indexHtml: validHtml,
    })
    expect(res.ok).toBe(false)
    expect(res.details.some((d) => d.includes("src/a.ts:1"))).toBe(true)
    expect(res.details.some((d) => d.includes("src/b.tsx:1"))).toBe(true)
  })

  it("rejects data-[state= in src/components/ui/ and missing lang=zh-CN in index.html", () => {
    const res = validateUxGuards({
      srcEntries: [],
      uiEntries: [
        { relPath: "src/components/ui/dialog.tsx", content: 'export const c = "data-[state=open]:fade-in"' },
      ],
      indexHtml: '<!doctype html><html lang="en"><body></body></html>',
    })
    expect(res.ok).toBe(false)
    expect(res.details.some((d) => d.includes("data-[state="))).toBe(true)
    expect(res.details.some((d) => d.includes("lang=\"zh-CN\""))).toBe(true)
  })
})

describe("check-consistency #21: rust/panic-guard-coverage", () => {
  it("passes for directly guarded commands and verified delegated helpers", () => {
    const res = validatePanicGuardCoverage({
      handlerNames: ["cmd_direct", "cmd_delegated"],
      delegatedHelpers: { do_delegated: "commands/fs.rs" },
      rustEntries: [
        {
          relPath: "src-tauri/src/commands/fs.rs",
          content: [
            "pub async fn do_delegated() -> Result<(), String> { run_guarded_async(\"d\", async { Ok(()) }).await }",
            "#[tauri::command]",
            "pub async fn cmd_direct() -> Result<(), String> { run_guarded_async(\"a\", async { Ok(()) }).await }",
            "#[tauri::command]",
            "pub async fn cmd_delegated() -> Result<(), String> { do_delegated().await }",
          ].join("\n"),
        },
      ],
    })
    expect(res.ok).toBe(true)
    expect(res.summary.directGuarded).toBe(1)
    expect(res.summary.delegatedGuarded).toBe(1)
    expect(res.details).toHaveLength(0)
  })

  it("rejects unguarded delegated helpers, fake comment/string guards, and missing bodies", () => {
    const res = validatePanicGuardCoverage({
      handlerNames: ["cmd_unguarded_helper", "cmd_comment_only", "cmd_missing"],
      delegatedHelpers: { do_unsafe: "commands/demo.rs" },
      rustEntries: [
        {
          relPath: "src-tauri/src/commands/demo.rs",
          content: [
            "fn do_unsafe() -> Result<(), String> { Ok(()) }",
            "#[tauri::command]",
            "pub fn cmd_unguarded_helper() -> Result<(), String> { do_unsafe() }",
            "#[tauri::command]",
            "pub fn cmd_comment_only() -> Result<(), String> { let _ = \"run_guarded(fake)\"; /* run_guarded(fake) */ Ok(()) }",
          ].join("\n"),
        },
      ],
    })
    expect(res.ok).toBe(false)
    expect(res.details.some((d) => d.includes("cmd_unguarded_helper"))).toBe(true)
    expect(res.details.some((d) => d.includes("cmd_comment_only"))).toBe(true)
    expect(res.details.some((d) => d.includes("cmd_missing"))).toBe(true)
  })
})

describe("check-consistency #22: ai/stream-chat-facade", () => {
  it("passes for exempt modules, managed callers, and DI deps.streamChat() calls", () => {
    const res = validateStreamChatFacade({
      srcEntries: [
        { relPath: "src/lib/llm-client.ts", content: "export async function streamChat() {}\nstreamChat()" },
        { relPath: "src/lib/llm-stream.ts", content: 'import * as llmClient from "./llm-client"\nllmClient.streamChat()' },
        { relPath: "src/lib/ok-managed.ts", content: 'import { streamChatManaged } from "@/lib/llm-stream"\nstreamChatManaged()' },
        { relPath: "src/lib/ok-di.ts", content: 'import type { streamChat } from "@/lib/llm-client"\nexport async function f(deps: { streamChat: typeof streamChat }) { await deps.streamChat() }' },
        {
          relPath: "src/lib/novel/chapter/deep-chapter-generation.ts",
          content: [
            'import { streamChat, streamChatWithFailover } from "@/lib/llm-client"',
            "const run = (config: { claudeCliFailoverEnabled?: boolean }) =>",
            "  config.claudeCliFailoverEnabled === true && typeof streamChatWithFailover === \"function\"",
            "    ? streamChatWithFailover()",
            "    : streamChat()",
          ].join("\n"),
        },
      ],
    })
    expect(res.ok).toBe(true)
    expect(res.details).toHaveLength(0)
  })

  it("rejects multi-import value imports, dynamic await-import destructuring, bare calls, missing allow-raw comment, and unpaired failover calls", () => {
    const res = validateStreamChatFacade({
      srcEntries: [
        {
          relPath: "src/lib/bad-multi-import.ts",
          content: 'import { x } from "./other"\nimport { combineAbortSignals, streamChat } from "@/lib/llm-client"\nexport const y = [x, combineAbortSignals]',
        },
        {
          relPath: "src/lib/bad-dynamic.ts",
          content: 'export async function go() { const { streamChat } = await import("@/lib/llm-client"); await streamChat() }',
        },
        {
          relPath: "src/lib/settings-model-test.ts",
          content: 'import { streamChat } from "@/lib/llm-client"\nexport const g = streamChat',
        },
        {
          relPath: "src/lib/novel/review/review-stage-runner.ts",
          content: [
            'import { streamChat, streamChatWithFailover } from "@/lib/llm-client"',
            "export const f = () => streamChat()",
          ].join("\n"),
        },
      ],
    })
    expect(res.ok).toBe(false)
    expect(res.details.some((d) => d.includes("src/lib/bad-multi-import.ts"))).toBe(true)
    expect(res.details.some((d) => d.includes("src/lib/bad-dynamic.ts:1"))).toBe(true)
    expect(res.details.some((d) => d.includes("src/lib/settings-model-test.ts") && d.includes("stream-chat-allow-raw"))).toBe(true)
    expect(res.details.some((d) => d.includes("src/lib/novel/review/review-stage-runner.ts") && d.includes("claudeCliFailoverEnabled"))).toBe(true)
    expect(res.details.some((d) => d.includes("src/lib/novel/review/review-stage-runner.ts:2"))).toBe(true)
  })
})

describe("check-consistency: i18n 重复键与键集一致性守卫", () => {
  it("无重复且双语键集一致时通过", () => {
    const zh = JSON.stringify({ gate: { confirm: { title: "写入确认" } }, "gate.unavailable.badge": "不可用" })
    const en = JSON.stringify({ gate: { confirm: { title: "Confirm write" } }, "gate.unavailable.badge": "Unavailable" })
    const res = validateI18nLocales(zh, en)
    expect(res.ok).toBe(true)
    expect(res.zhCount).toBe(2)
    expect(res.enCount).toBe(2)
    expect(res.details).toEqual([])
  })

  it("检出扁平点号键与嵌套对象的重复叶子键（不被 Set 吞掉）", () => {
    const zh = JSON.stringify({
      "gate.confirm.title": "确认这个破坏性操作",
      gate: { confirm: { title: "写入确认" } },
    })
    const en = JSON.stringify({
      gate: { confirm: { title: "Confirm write" } },
    })
    const res = validateI18nLocales(zh, en)
    expect(res.ok).toBe(false)
    expect(res.details.some((d) => d.includes("zh 存在扁平/嵌套重复叶子键") && d.includes("gate.confirm.title"))).toBe(true)
  })

  it("检出原始 JSON 同对象重复键与双语缺键", () => {
    const zh = `{ "common": { "ok": "好", "ok": "确定" }, "onlyZh": "仅中" }`
    const en = `{ "common": { "ok": "OK" }, "onlyEn": "only en" }`
    const res = validateI18nLocales(zh, en)
    expect(res.ok).toBe(false)
    expect(res.details.some((d) => d.includes("zh 存在 JSON 同对象重复键") && d.includes("common.ok"))).toBe(true)
    expect(res.details.some((d) => d.includes("仅 zh 有") && d.includes("onlyZh"))).toBe(true)
    expect(res.details.some((d) => d.includes("仅 en 有") && d.includes("onlyEn"))).toBe(true)
  })
})

describe("check-consistency: 公开/发布文档诚实度守卫 (D10.1/D10.4)", () => {
  it("放行诚实的基线与内部自评描述，拦截未经实证的满分宣称", () => {
    const clean = validateDocsHonesty([
      { file: "README.md", content: "全仓覆盖率以 scripts/coverage-baseline.json 棘轮实测为准" },
    ])
    expect(clean.ok).toBe(true)
    expect(clean.details).toEqual([])

    const inflated = validateDocsHonesty([
      { file: "CHANGELOG.md", content: "- ISO/IEC 25010:2023 全项 5/5：9 特性 38 子特性全部满分重评" },
      { file: "README.md", content: "| v2.13.0 | 100% 满分覆盖率 |" },
      { file: "src/lib/changelog.ts", content: "scores R10 (8.0) to R14 (10.0 all six dimensions)" },
      { file: "src/lib/changelog.ts", content: "ISO/IEC/IEEE 26531/14764/12207/21840 assessments all pass" },
      { file: "docs-site/src/content/docs/download.md", content: "ISO/IEC/IEEE 26531（CCMS）/14764（维护）/12207（生命周期）/21840（SoS）专项评估全过" },
    ])
    expect(inflated.ok).toBe(false)
    expect(inflated.details.length).toBeGreaterThanOrEqual(6)
  })

  it("静态 invoke 扫描识别强类型 invokeTyped 调用点并提取参数键 (D3.2)", () => {
    const code = `
      await invokeTyped("vault_status")
      await invokeTyped("safe_fetch_web_page", { url, maxRedirects: 3 })
    `
    const sites = parseTsInvocationsFromSource(code, "src/commands/web-fetch.ts")
    expect(sites).toEqual([
      { name: "vault_status", keys: [], spread: false, argsKind: "none", file: "src/commands/web-fetch.ts" },
      { name: "safe_fetch_web_page", keys: ["url", "maxRedirects"], spread: false, argsKind: "object", file: "src/commands/web-fetch.ts" },
    ])
  })
})

describe("check-consistency: Tauri JS↔Rust 核心/插件主/次版本一致性守卫", () => {
  it("passes when major.minor matches between package-lock/package.json and Cargo.lock", () => {
    const report = validateTauriPluginVersionParity({
      pkgJson: {
        dependencies: {
          "@tauri-apps/api": "~2.12.0",
          "@tauri-apps/plugin-updater": "~2.14.1",
          "@tauri-apps/plugin-opener": "^2.5.4",
        },
      },
      pkgLock: {
        packages: {
          "node_modules/@tauri-apps/api": { version: "2.12.2" },
          "node_modules/@tauri-apps/plugin-updater": { version: "2.14.1" },
          "node_modules/@tauri-apps/plugin-opener": { version: "2.5.4" },
        },
      },
      cargoLock: [
        '[[package]]\nname = "tauri"\nversion = "2.12.7"',
        '[[package]]\nname = "tauri-plugin-updater"\nversion = "2.14.1"',
        '[[package]]\nname = "tauri-plugin-opener"\nversion = "2.5.6"',
      ].join("\n\n"),
    })
    expect(report.ok).toBe(true)
    expect(report.checked).toEqual([
      "api: 2.12.2<->2.12.7",
      "opener: 2.5.4<->2.5.6",
      "updater: 2.14.1<->2.14.1",
    ])
  })

  it("fails on minor-version drift or missing Rust crate in Cargo.lock", () => {
    const report = validateTauriPluginVersionParity({
      pkgJson: {
        dependencies: {
          "@tauri-apps/api": "^2.11.0",
          "@tauri-apps/plugin-updater": "~2.12.0",
          "@tauri-apps/plugin-custom": "^2.1.0",
        },
      },
      pkgLock: {
        packages: {
          "node_modules/@tauri-apps/api": { version: "2.13.0" },
        },
      },
      cargoLock: [
        '[[package]]\nname = "tauri"\nversion = "2.12.7"',
        '[[package]]\nname = "tauri-plugin-updater"\nversion = "2.14.1"',
      ].join("\n\n"),
    })
    expect(report.ok).toBe(false)
    expect(report.details.some((d) => d.includes("@tauri-apps/api@2.13.0") && d.includes("tauri@2.12.7"))).toBe(true)
    expect(report.details.some((d) => d.includes("主/次版本不一致"))).toBe(true)
    expect(report.details.some((d) => d.includes("缺少对应的 Rust crate tauri-plugin-custom"))).toBe(true)
  })
})

