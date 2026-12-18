// @vitest-environment jsdom
// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import type { Tool } from "@/lib/agent/types"
import {
  STEWARD_NAVIGATE_EVENT,
  isStewardStateOp,
  runStewardBridgeRequest,
} from "./steward-bridge"

function makeTool(name: string, executeImpl: (args: Record<string, unknown>) => Promise<string>): Tool {
  return {
    name,
    description: name,
    category: "read" as never,
    parameters: {} as never,
    execute: executeImpl,
  }
}

describe("steward-bridge full branch coverage", () => {
  it("validates op guard, empty project path, missing action, and disallowed actions", async () => {
    expect(isStewardStateOp("steward-planning-read")).toBe(true)
    expect(isStewardStateOp("steward-unknown")).toBe(false)

    await expect(runStewardBridgeRequest("steward-ops-read", "   ")).rejects.toThrow("未打开项目")
    await expect(runStewardBridgeRequest("steward-ops-read", "/book", {})).rejects.toThrow("缺少必填字符串参数 action")
    await expect(
      runStewardBridgeRequest("steward-ops-read", "/book", { action: "delete_everything" }),
    ).rejects.toThrow("拒绝未授权或高危动作")
  })

  it("enforces all 7 hard-redline parameter guards", async () => {
    await expect(
      runStewardBridgeRequest("steward-planning-write", "/book", {
        action: "upsert_scene_beat",
        beats: [],
      }),
    ).rejects.toThrow("整章 beats 覆写或清空")

    await expect(
      runStewardBridgeRequest("steward-planning-write", "/book", {
        action: "upsert_chronicle_event",
        calendar: {},
      }),
    ).rejects.toThrow("替换整份历法配置")

    await expect(
      runStewardBridgeRequest("steward-world-write", "/book", {
        action: "upsert_world_section",
        mode: "replace",
      }),
    ).rejects.toThrow("mode='replace'")

    await expect(
      runStewardBridgeRequest("steward-review-write", "/book", {
        action: "update_anti_ai_rule",
        operation: "delete",
      }),
    ).rejects.toThrow("拒绝不支持或高危的 operation")

    await expect(
      runStewardBridgeRequest("steward-ui-navigate", "/book", {
        action: "open_view",
        view: "nonexistent_view",
      }),
    ).rejects.toThrow("未知或受限视图")

    await expect(
      runStewardBridgeRequest("steward-ui-navigate", "/book", {
        action: "open_file",
        filePath: "../secret.txt",
      }),
    ).rejects.toThrow("路径非法")

    await expect(
      runStewardBridgeRequest("steward-ui-navigate", "/book", {
        action: "open_file",
        filePath: "C:\\Windows\\win.ini",
      }),
    ).rejects.toThrow("路径非法")

    await expect(
      runStewardBridgeRequest("steward-ui-navigate", "/book", {
        action: "open_file",
        filePath: "chapters/\x00bad.md",
      }),
    ).rejects.toThrow("路径非法")

    await expect(
      runStewardBridgeRequest("steward-world-read", "/book", {
        action: "read_source_file",
        relativePath: "chapters/ch01.md",
      }),
    ).rejects.toThrow("world.read_source 路径非法")

    await expect(
      runStewardBridgeRequest("steward-world-read", "/book", {
        action: "read_source_file",
        relativePath: "sources/",
      }),
    ).rejects.toThrow("world.read_source 路径非法")

    await expect(
      runStewardBridgeRequest("steward-world-read", "/book", {
        action: "read_source_file",
        relativePath: "sources/note.md",
        maxChars: 50,
      }),
    ).rejects.toThrow("maxChars 必须为 200–7500")

    await expect(
      runStewardBridgeRequest("steward-ops-write", "/book", {
        action: "export_book",
        mode: "invalid_mode",
      }),
    ).rejects.toThrow("不支持的导出模式")

    await expect(
      runStewardBridgeRequest("steward-ops-write", "/book", {
        action: "export_book",
        exportPath: "chapters/book.md",
      }),
    ).rejects.toThrow("exports/ 沙箱目录内")
  })

  it("handles read_source truncation, market_radar filtering, export normalization, and output parsing", async () => {
    const receivedArgs: Record<string, unknown>[] = []
    const createTools = () => [
      makeTool("world_studio", async (args) => {
        receivedArgs.push(args)
        return JSON.stringify({ ok: true, content: "A".repeat(400) })
      }),
      makeTool("research_creative_studio", async () =>
        JSON.stringify({
          ok: true,
          signals: [
            { title: "Xianxia Cultivation", tag: "fantasy" },
            { title: "Cyberpunk Noir", tag: "scifi" },
            "raw xianxia signal",
            null,
          ],
        }),
      ),
      makeTool("maintenance_ops_studio", async (args) => {
        receivedArgs.push(args)
        if (args.action === "run_diagnostics") {
          return JSON.stringify({ ok: true, apiKey: "sk-secret-1234567890" })
        }
        return "plain-text-export-ok"
      }),
      makeTool("ui_navigate", async () => JSON.stringify({ ok: true })),
    ]

    const readOut = (await runStewardBridgeRequest(
      "steward-world-read",
      "/book",
      { action: "read_source_file", relativePath: "./sources\\notes.md", maxChars: 200, ignored: null },
      { createStewardTools: createTools },
    )) as Record<string, unknown>
    expect(readOut.truncated).toBe(true)
    expect((readOut.content as string).length).toBe(200)
    expect(receivedArgs[0]).toEqual({ action: "read_source_file", filePath: "sources/notes.md" })

    const radarOut = (await runStewardBridgeRequest(
      "steward-creative-read",
      "/book",
      { action: "inspect_market_radar", query: "xianxia", genre: "fantasy", limit: 1 },
      { createStewardTools: createTools },
    )) as Record<string, unknown>
    expect(radarOut.totalSignalCount).toBe(4)
    expect(radarOut.signalCount).toBe(1)

    const radarRaw = (await runStewardBridgeRequest(
      "steward-creative-read",
      "/book",
      { action: "inspect_market_radar" },
      { createStewardTools: createTools },
    )) as Record<string, unknown>
    expect((radarRaw.signals as unknown[]).length).toBe(4)

    const exportOut = (await runStewardBridgeRequest(
      "steward-ops-write",
      "/book",
      { action: "export_book", mode: "full", exportPath: "exports/out.md" },
      { createStewardTools: createTools },
    )) as Record<string, unknown>
    expect(exportOut).toEqual({ ok: true, action: "export_book", message: "plain-text-export-ok" })
    expect(receivedArgs[1]).toEqual({
      action: "export_book",
      mode: "all",
      exportPath: "exports/out.md",
    })

    const diagOut = (await runStewardBridgeRequest(
      "steward-ops-read",
      "/book",
      { action: "run_diagnostics" },
      { createStewardTools: createTools },
    )) as Record<string, unknown>
    expect(JSON.stringify(diagOut)).not.toContain("sk-secret-1234567890")

    // Default window navigate event dispatch + error catch
    const navEvents: unknown[] = []
    const listener = (evt: Event) => navEvents.push((evt as CustomEvent).detail)
    window.addEventListener(STEWARD_NAVIGATE_EVENT, listener)
    await runStewardBridgeRequest(
      "steward-ui-navigate",
      "/book",
      { action: "open_file", filePath: "chapters/ch01.md" },
      { createStewardTools: createTools },
    )
    window.removeEventListener(STEWARD_NAVIGATE_EVENT, listener)
    expect(navEvents).toHaveLength(1)

    const dispatchSpy = vi.spyOn(window, "dispatchEvent").mockImplementation(() => {
      throw new Error("dispatch boom")
    })
    await expect(
      runStewardBridgeRequest(
        "steward-ui-navigate",
        "/book",
        { action: "open_view", view: "workbench" },
        { createStewardTools: createTools },
      ),
    ).resolves.toEqual({ ok: true })
    dispatchSpy.mockRestore()
  })

  it("handles parse errors, ok:false payloads, missing tools, and read-only specializations", async () => {
    await expect(
      runStewardBridgeRequest("steward-ops-read", "/book", { action: "list_backups" }, {
        createStewardTools: () => [],
      }),
    ).rejects.toThrow("未就绪")

    const runWithOutput = (output: string) =>
      runStewardBridgeRequest(
        "steward-ops-read",
        "/book",
        { action: "list_backups" },
        { createStewardTools: () => [makeTool("maintenance_ops_studio", async () => output)] },
      )

    await expect(runWithOutput("   ")).rejects.toThrow("返回空响应")
    await expect(runWithOutput("错误：磁盘满")).rejects.toThrow("错误：磁盘满")
    await expect(runWithOutput("Error: boom")).rejects.toThrow("Error: boom")
    await expect(runWithOutput(JSON.stringify({ ok: false, error: "bad arg" }))).rejects.toThrow("bad arg")
    await expect(runWithOutput(JSON.stringify({ ok: false, message: "msg err" }))).rejects.toThrow("msg err")
    await expect(runWithOutput(JSON.stringify({ ok: false }))).rejects.toThrow("执行失败")
    await expect(runWithOutput(JSON.stringify([1, 2, 3]))).resolves.toEqual([1, 2, 3])

    const viewsFiltered = (await runStewardBridgeRequest("steward-ops-read", "/book", {
      action: "list_views",
      domain: "planning",
    })) as Record<string, unknown>
    expect(viewsFiltered.ok).toBe(true)
    expect((viewsFiltered.total as number) > 0).toBe(true)

    const rulesOut = (await runStewardBridgeRequest(
      "steward-review-read",
      "/book",
      { action: "list_anti_ai_rules" },
      {
        readDeAiConfigReadOnly: (async () => ({
          source: "default",
          corrupt: false,
          config: {
            version: 1,
            defaultSkillId: null,
            disabledSkillIds: [],
            projectSkills: [],
            builtInSkillOverrides: [],
          },
        })) as never,
      },
    )) as Record<string, unknown>
    expect(rulesOut.ok).toBe(true)
  })
})
