import { describe, expect, it } from "vitest"
import { buildTauriIpcContracts, rustTypeToTs, snakeToCamel, splitTopLevel } from "./gen-tauri-ipc-types.mjs"

describe("gen-tauri-ipc-types.mjs (D3.2 Rust<->TS IPC contract codegen)", () => {
  it("converts Rust snake_case params and Rust types to strict TypeScript equivalents", () => {
    expect(snakeToCamel("project_path")).toBe("projectPath")
    expect(snakeToCamel("query_embedding")).toBe("queryEmbedding")
    expect(splitTopLevel("HashMap<String, Vec<i32>>, Option<String>")).toEqual([
      "HashMap<String, Vec<i32>>",
      " Option<String>",
    ])
    const dtos = new Set(["LocalRerankResponse"])
    const used = new Set()
    expect(rustTypeToTs("Result<Option<Vec<String>>, String>", dtos, used)).toBe("string[] | null")
    expect(rustTypeToTs("HashMap<String, f64>", dtos, used)).toBe("Record<string, number>")
    expect(rustTypeToTs("Result<LocalRerankResponse, String>", dtos, used)).toBe("LocalRerankResponse")
    expect(used.has("LocalRerankResponse")).toBe(true)
  })

  it("generates deterministic contracts covering all registered Tauri commands and key DTOs", () => {
    const first = buildTauriIpcContracts()
    const second = buildTauriIpcContracts()
    expect(first.code).toBe(second.code)
    expect(first.commandCount).toBeGreaterThanOrEqual(170)
    expect(first.dtoCount).toBeGreaterThanOrEqual(30)
    expect(first.commands).toContain("safe_http_fetch")
    expect(first.commands).toContain("canon_rerank_local")
    expect(first.commands).toContain("write_files_atomic")
    expect(first.code).toContain("export interface TauriIpcCommandContracts")
    expect(first.code).toContain("export function invokeTyped")
    expect(first.code).toContain('"queryEmbedding"?: number[] | null')
    // 验证 #[serde(flatten)] 结构体生成为扁平 extends 接口而非错误嵌套字段
    expect(first.code).toContain(
      "export interface ProjectAntigravityMcpConfigWriteResult extends AntigravityMcpConfigWriteResult {",
    )
    expect(first.code).not.toContain('"config": AntigravityMcpConfigWriteResult')
    expect(first.code).toContain("export interface McpTokenRotateResult extends McpTokenStatus {")
  })
})
