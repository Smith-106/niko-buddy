// @vitest-environment jsdom
// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import type { Tool } from "@/lib/agent/types"
import * as stateBridgeModule from "./state-bridge"
import { dispatchStateRequest } from "./state-bridge-handlers"
import type { StateBridgeDeps } from "./state-bridge-types"
import {
  STEWARD_NAVIGATE_EVENT,
  STEWARD_STATE_OPS,
  isStewardStateOp,
  runStewardBridgeRequest,
  type StewardNavigateReceipt,
  type StewardStateOp,
  type StewardToolsOptions,
} from "./steward-bridge"

function makeStubTools(
  onExecute: (toolName: string, params: Record<string, unknown>) => unknown,
): Tool[] {
  const names = [
    "planning_studio",
    "world_studio",
    "character_soul_studio",
    "review_impact_studio",
    "research_creative_studio",
    "maintenance_ops_studio",
    "ui_navigate",
  ]
  return names.map((name) => ({
    name,
    description: `stub ${name}`,
    category: "action" as const,
    parameters: {},
    permission: "auto",
    execute: async (params: Record<string, unknown>) =>
      JSON.stringify(onExecute(name, params)),
  }))
}

describe("steward-bridge (ACP Steward-to-MCP Parity)", () => {
  it("keeps state-bridge.ts free of write-prefix exports", () => {
    const exported = Object.keys(stateBridgeModule)
    const writePrefixed = exported.filter((name) =>
      /^(set|write|remove|delete|update)/i.test(name),
    )
    expect(writePrefixed).toEqual([])
  })

  it("recognizes all 13 steward ops and rejects non-steward ops", () => {
    expect(STEWARD_STATE_OPS).toHaveLength(13)
    for (const op of STEWARD_STATE_OPS) {
      expect(isStewardStateOp(op)).toBe(true)
    }
    expect(isStewardStateOp("project-state")).toBe(false)
    expect(isStewardStateOp("draft-accept")).toBe(false)
  })

  it("enforces zero-LLM tool construction options across steward ops", async () => {
    let capturedOptions: StewardToolsOptions | undefined
    const executeSpy = vi.fn(() => ({ ok: true, items: [] }))

    const result = await runStewardBridgeRequest(
      "steward-planning-read",
      "/book/demo",
      { action: "list_scene_beats", chapterNumber: 3 },
      {
        createStewardTools: (_pp, opts) => {
          capturedOptions = opts
          return makeStubTools(executeSpy)
        },
      },
    )

    expect(result).toEqual({ ok: true, items: [] })
    expect(capturedOptions).toBeDefined()
    expect(capturedOptions?.llmConfig).toBeUndefined()
    expect(capturedOptions?.enableProjectLifecycleTools).toBe(false)
    expect(capturedOptions?.enableAntigravitySubagentTool).toBe(false)
    expect(executeSpy).toHaveBeenCalledWith("planning_studio", {
      action: "list_scene_beats",
      chapterNumber: 3,
    })
  })

  it("blocks every hard_confirm destructive action and LLM job fail-closed", async () => {
    const createSpy = vi.fn(() => makeStubTools(() => ({ ok: true })))
    const forbiddenCases: Array<[StewardStateOp, Record<string, unknown>]> = [
      // Planning destructive ops (real action names + sanitize guard cases)
      ["steward-planning-write", { action: "delete_scene_beat", chapterNumber: 1, beatId: "b1" }],
      ["steward-planning-write", { action: "delete_storyline", id: "s1" }],
      ["steward-planning-write", { action: "delete_chronicle_event", id: "e1" }],
      ["steward-planning-write", { action: "upsert_scene_beat", chapterNumber: 1, beats: [] }],
      ["steward-planning-write", { action: "upsert_chronicle_event", calendar: { era: "x" } }],
      // World & canon destructive ops
      ["steward-world-write", { action: "upsert_canon_fact", fact: "boom" }],
      ["steward-world-write", { action: "upsert_world_section", section: "magic", mode: "replace", content: "x" }],
      ["steward-world-write", { action: "delete_asset", id: "a1" }],
      // Character destructive ops
      ["steward-character-write", { action: "delete_custom_aura", auraId: "c1" }],
      // Review destructive & LLM ops
      ["steward-review-write", { action: "update_anti_ai_rule", operation: "delete", id: "r1" }],
      ["steward-review-read", { action: "start_book_optimization_job" }],
      ["steward-review-write", { action: "start_book_optimization_job" }],
      // Creative LLM ops
      ["steward-creative-read", { action: "start_book_analysis_job" }],
      ["steward-creative-read", { action: "start_simulation_job" }],
      ["steward-creative-read", { action: "generate_titles" }],
      // Ops destructive & privileged config ops
      ["steward-ops-write", { action: "restore_backup", backupId: "b1" }],
      ["steward-ops-write", { action: "clean_orphan_cache" }],
      ["steward-ops-write", { action: "restore_trash_domain", domain: "chapters" }],
      ["steward-ops-write", { action: "update_model_route", stage: "writing" }],
      ["steward-ops-write", { action: "toggle_mcp_server", id: "x" }],
      ["steward-ops-write", { action: "delegate_antigravity_subagent", prompt: "x" }],
      // Read/Write physical op separation (real write action names rejected on read ops)
      ["steward-planning-read", { action: "upsert_scene_beat", chapterNumber: 1, beat: { title: "a" } }],
      ["steward-world-read", { action: "upsert_world_section", section: "magic", content: "a" }],
      ["steward-character-read", { action: "bind_character_aura", auraId: "a", characterName: "Lin" }],
      ["steward-review-read", { action: "update_anti_ai_rule", operation: "create" }],
      ["steward-ops-read", { action: "export_book", format: "txt" }],
      ["steward-ops-read", { action: "open_view", view: "outline" }],
    ]

    for (const [op, params] of forbiddenCases) {
      await expect(
        runStewardBridgeRequest(op, "/book/demo", params, {
          createStewardTools: createSpy,
        }),
      ).rejects.toThrow()
    }
    expect(createSpy).not.toHaveBeenCalled()

    // Explicitly assert sanitizeAndValidateParams guard messages (not just allowlist errors)
    await expect(
      runStewardBridgeRequest(
        "steward-planning-write",
        "/book/demo",
        { action: "upsert_scene_beat", chapterNumber: 1, beats: [] },
        { createStewardTools: createSpy },
      ),
    ).rejects.toThrow(/整章 beats 覆写/)
    await expect(
      runStewardBridgeRequest(
        "steward-planning-write",
        "/book/demo",
        { action: "upsert_chronicle_event", calendar: { era: "x" } },
        { createStewardTools: createSpy },
      ),
    ).rejects.toThrow(/替换整份历法配置/)
  })

  it("maps world.read_source relativePath to filePath, enforces sandbox prefixes, and applies maxChars", async () => {
    const executeSpy = vi.fn(() => ({
      ok: true,
      filePath: "/book/demo/sources/ref.md",
      chars: 1200,
      content: "A".repeat(1200),
      truncated: false,
    }))

    for (const badPath of [
      ".novel/status.json",
      ".niko-buddy/writing-skills.json",
      "AGENTS.md",
      "../escape.md",
      "/etc/passwd",
      "sources/",
    ]) {
      await expect(
        runStewardBridgeRequest(
          "steward-world-read",
          "/book/demo",
          { action: "read_source_file", relativePath: badPath },
          { createStewardTools: () => makeStubTools(executeSpy) },
        ),
      ).rejects.toThrow(/路径非法/)
    }
    expect(executeSpy).not.toHaveBeenCalled()

    const result = (await runStewardBridgeRequest(
      "steward-world-read",
      "/book/demo",
      { action: "read_source_file", relativePath: "sources\\ref.md", maxChars: 300 },
      { createStewardTools: () => makeStubTools(executeSpy) },
    )) as { content: string; truncated: boolean }

    expect(executeSpy).toHaveBeenCalledWith("world_studio", {
      action: "read_source_file",
      filePath: "sources/ref.md",
    })
    expect(result.content).toHaveLength(300)
    expect(result.truncated).toBe(true)
  })

  it("enforces exports/ sandbox and mode normalization on ops.export_book", async () => {
    const executeSpy = vi.fn(() => ({ ok: true, exported: "exports/book.md" }))

    for (const badPath of [
      "AGENTS.md",
      ".novel/exports/book.md",
      "../escape.md",
      "/tmp/book.md",
      "exports/",
    ]) {
      await expect(
        runStewardBridgeRequest(
          "steward-ops-write",
          "/book/demo",
          { action: "export_book", format: "markdown", exportPath: badPath },
          { createStewardTools: () => makeStubTools(executeSpy) },
        ),
      ).rejects.toThrow(/exports\/ 沙箱目录/)
    }
    await expect(
      runStewardBridgeRequest(
        "steward-ops-write",
        "/book/demo",
        { action: "export_book", mode: "bogus" },
        { createStewardTools: () => makeStubTools(executeSpy) },
      ),
    ).rejects.toThrow(/不支持的导出模式/)
    expect(executeSpy).not.toHaveBeenCalled()

    await runStewardBridgeRequest(
      "steward-ops-write",
      "/book/demo",
      { action: "export_book", format: "markdown", mode: "full", exportPath: "exports\\book.md" },
      { createStewardTools: () => makeStubTools(executeSpy) },
    )
    expect(executeSpy).toHaveBeenCalledWith("maintenance_ops_studio", {
      action: "export_book",
      format: "markdown",
      mode: "all",
      exportPath: "exports/book.md",
    })
  })

  it("injects zero-disk-write writing skill loader into creative.inspect_hub and filters market radar signals", async () => {
    let capturedOptions: StewardToolsOptions | undefined
    const readWritingSkillsSpy = vi.fn(async () => ({
      source: "built_in_default" as const,
      corrupt: false,
      config: {
        version: 1 as const,
        selectedSkillId: null,
        disabledSkillIds: [],
        skills: [],
        categories: [],
      },
    }))
    const executeSpy = vi.fn((_name: string, params: Record<string, unknown>) => {
      if (params.action === "inspect_market_radar") {
        return {
          ok: true,
          action: "inspect_market_radar",
          signalCount: 3,
          signals: [
            { signalId: "s1", topic: "克苏鲁修仙热潮", sourceRef: "qidian", origin: "manual" },
            { signalId: "s2", topic: "都市异能短剧", sourceRef: "fanqie", origin: "manual" },
            { signalId: "s3", topic: "修仙种田流回暖", sourceRef: "qidian", origin: "manual" },
          ],
        }
      }
      return { ok: true, action: "inspect_creative_hub" }
    })

    await runStewardBridgeRequest(
      "steward-creative-read",
      "/book/demo",
      { action: "inspect_creative_hub" },
      {
        createStewardTools: (_pp, opts) => {
          capturedOptions = opts
          return makeStubTools(executeSpy)
        },
        readWritingSkillConfigReadOnly: readWritingSkillsSpy,
      },
    )

    expect(capturedOptions?.deps?.creative?.loadUserSkillConfig).toBeTypeOf("function")
    await capturedOptions?.deps?.creative?.loadUserSkillConfig?.("/book/demo")
    expect(readWritingSkillsSpy).toHaveBeenCalledWith("/book/demo")

    const filteredRadar = (await runStewardBridgeRequest(
      "steward-creative-read",
      "/book/demo",
      { action: "inspect_market_radar", query: "修仙", limit: 1 },
      {
        createStewardTools: () => makeStubTools(executeSpy),
        readWritingSkillConfigReadOnly: readWritingSkillsSpy,
      },
    )) as { totalSignalCount: number; signalCount: number; signals: Array<{ signalId: string }> }

    expect(filteredRadar.totalSignalCount).toBe(3)
    expect(filteredRadar.signalCount).toBe(1)
    expect(filteredRadar.signals).toHaveLength(1)
    expect(filteredRadar.signals[0]?.signalId).toBe("s1")
  })

  it("forces merge-only mode on world.upsert_section", async () => {
    const executeSpy = vi.fn(() => ({ ok: true }))
    await runStewardBridgeRequest(
      "steward-world-write",
      "/book/demo",
      { action: "upsert_world_section", section: "geography", content: "Northern Wastes" },
      { createStewardTools: () => makeStubTools(executeSpy) },
    )
    expect(executeSpy).toHaveBeenCalledWith("world_studio", {
      action: "upsert_world_section",
      section: "geography",
      content: "Northern Wastes",
      mode: "merge",
    })
  })

  it("executes review.list_anti_ai_rules with zero disk writes and zero steward tool instantiation", async () => {
    const createSpy = vi.fn(() => makeStubTools(() => ({ ok: true })))
    const readDeAiSpy = vi.fn(async () => ({
      source: "project_v2" as const,
      corrupt: false,
      config: {
        version: 1 as const,
        defaultSkillId: "de-ai-prose",
        lastChapterDeAiSkillId: null,
        disabledSkillIds: [],
        builtInSkillOverrides: [],
        projectSkills: [
          {
            id: "custom-rule-1",
            templateId: "general",
            name: "禁止高频转折",
            description: "减少然而/突然",
            content: "避免句首连续然而",
            source: "project" as const,
            createdAt: 1700000000000,
            updatedAt: 1700000000000,
          },
        ],
      },
    }))

    const result = (await runStewardBridgeRequest(
      "steward-review-read",
      "/book/demo",
      { action: "list_anti_ai_rules" },
      { createStewardTools: createSpy, readDeAiConfigReadOnly: readDeAiSpy },
    )) as Record<string, unknown>

    expect(createSpy).not.toHaveBeenCalled()
    expect(readDeAiSpy).toHaveBeenCalledWith("/book/demo")
    expect(result.ok).toBe(true)
    expect(result.meta).toEqual({ readOnly: true, llmCalls: 0, diskWrites: 0 })
    expect(Array.isArray(result.skills)).toBe(true)
  })

  it("returns read-only view directory with optional domain filter for ui.list_views", async () => {
    const createSpy = vi.fn(() => makeStubTools(() => ({ ok: true })))
    const allResult = (await runStewardBridgeRequest(
      "steward-ops-read",
      "/book/demo",
      { action: "list_views" },
      { createStewardTools: createSpy },
    )) as { ok: boolean; total: number; views: Array<{ view: string; domain: string }> }

    expect(createSpy).not.toHaveBeenCalled()
    expect(allResult.ok).toBe(true)
    expect(allResult.total).toBeGreaterThan(0)

    const sampleDomain = allResult.views[0]!.domain
    const filtered = (await runStewardBridgeRequest(
      "steward-ops-read",
      "/book/demo",
      { action: "list_views", domain: sampleDomain },
      { createStewardTools: createSpy },
    )) as { views: Array<{ domain: string }> }
    expect(filtered.views.every((v) => v.domain === sampleDomain)).toBe(true)
  })

  it("double-redacts secret fields from ops.diagnostics output", async () => {
    const result = (await runStewardBridgeRequest(
      "steward-ops-read",
      "/book/demo",
      { action: "run_diagnostics" },
      {
        createStewardTools: () =>
          makeStubTools(() => ({
            ok: true,
            status: "healthy",
            apiKey: "sk-live-secret-1234567890",
            nested: {
              token: "Bearer super-secret-token",
              safeCount: 42,
            },
          })),
      },
    )) as Record<string, unknown>

    expect(JSON.stringify(result)).not.toContain("sk-live-secret-1234567890")
    expect(JSON.stringify(result)).not.toContain("super-secret-token")
    expect((result.nested as Record<string, unknown>).safeCount).toBe(42)
  })

  it("validates ui.navigate views/paths fail-closed and emits receipt event on success", async () => {
    const receipts: StewardNavigateReceipt[] = []
    const executeSpy = vi.fn(() => ({ ok: true, navigated: true }))

    await expect(
      runStewardBridgeRequest(
        "steward-ui-navigate",
        "/book/demo",
        { action: "open_view", view: "nonexistent-secret-view" },
        { createStewardTools: () => makeStubTools(executeSpy) },
      ),
    ).rejects.toThrow(/未知或受限视图/)

    await expect(
      runStewardBridgeRequest(
        "steward-ui-navigate",
        "/book/demo",
        { action: "open_file", filePath: "../secrets.env" },
        { createStewardTools: () => makeStubTools(executeSpy) },
      ),
    ).rejects.toThrow(/路径非法/)

    await expect(
      runStewardBridgeRequest(
        "steward-ui-navigate",
        "/book/demo",
        { action: "open_file", filePath: "/etc/passwd" },
        { createStewardTools: () => makeStubTools(executeSpy) },
      ),
    ).rejects.toThrow(/路径非法/)

    await expect(
      runStewardBridgeRequest(
        "steward-ui-navigate",
        "/book/demo",
        { action: "open_view", view: "settings", settingsCategory: "secret-admin-tab" },
        { createStewardTools: () => makeStubTools(executeSpy) },
      ),
    ).rejects.toThrow(/未知设置分区/)

    expect(executeSpy).not.toHaveBeenCalled()

    await runStewardBridgeRequest(
      "steward-ui-navigate",
      "/book/demo",
      { action: "open_view", view: "sceneBeats", settingsCategory: "   " },
      {
        createStewardTools: () => makeStubTools(executeSpy),
        emitNavigateReceipt: (r) => receipts.push(r),
      },
    )
    expect(receipts).toHaveLength(1)
    expect(receipts[0]).toMatchObject({ action: "open_view", view: "sceneBeats" })
    expect(receipts[0]?.settingsCategory).toBeUndefined()

    await runStewardBridgeRequest(
      "steward-ui-navigate",
      "/book/demo",
      { action: "open_view", view: "settings", settingsCategory: "external-control" },
      {
        createStewardTools: () => makeStubTools(executeSpy),
        emitNavigateReceipt: (r) => receipts.push(r),
      },
    )
    expect(receipts).toHaveLength(2)
    expect(receipts[1]).toMatchObject({
      action: "open_view",
      view: "settings",
      settingsCategory: "external-control",
    })

    const dispatched: CustomEvent[] = []
    const listener = (e: Event) => dispatched.push(e as CustomEvent)
    window.addEventListener(STEWARD_NAVIGATE_EVENT, listener)
    try {
      await runStewardBridgeRequest(
        "steward-ui-navigate",
        "/book/demo",
        { action: "open_file", filePath: "chapters/ch01.md" },
        { createStewardTools: () => makeStubTools(executeSpy) },
      )
    } finally {
      window.removeEventListener(STEWARD_NAVIGATE_EVENT, listener)
    }
    expect(dispatched).toHaveLength(1)
    expect(dispatched[0]?.detail).toMatchObject({
      action: "open_file",
      filePath: "chapters/ch01.md",
    })
  })

  it("routes steward-* ops through handleStateRequest and triggers onDraftWritten only on writes", async () => {
    const onDraftWritten = vi.fn()
    const runStewardOp = vi.fn(async (op: StewardStateOp) => ({ ok: true, op }))
    const deps = {
      readProjectPath: () => "/book/demo",
      onDraftWritten,
      runStewardOp,
    } as unknown as StateBridgeDeps

    const emptyDraftLister = async () => []
    const readResp = await dispatchStateRequest(
      {
        id: "req-r",
        op: "steward-planning-read",
        params: { action: "list_scene_beats" },
      },
      deps,
      emptyDraftLister,
    )
    expect(readResp.ok).toBe(true)
    expect(onDraftWritten).not.toHaveBeenCalled()

    const writeResp = await dispatchStateRequest(
      {
        id: "req-w",
        op: "steward-planning-write",
        params: { action: "upsert_scene_beat", chapterNumber: 2, beat: { title: "转折" } },
      },
      deps,
      emptyDraftLister,
    )
    expect(writeResp.ok).toBe(true)
    expect(onDraftWritten).toHaveBeenCalledTimes(1)

    const navResp = await dispatchStateRequest(
      {
        id: "req-n",
        op: "steward-ui-navigate",
        params: { action: "open_view", view: "outline" },
      },
      deps,
      emptyDraftLister,
    )
    expect(navResp.ok).toBe(true)
    expect(onDraftWritten).toHaveBeenCalledTimes(1)
  })

  it("Wave A: annotates primary vs archived outline sources on steward-world-read list_sources", async () => {
    const annotated = await runStewardBridgeRequest(
      "steward-world-read",
      "/book/demo",
      { action: "list_sources" },
      {
        createStewardTools: () =>
          makeStubTools(() => ({
            ok: true,
            buckets: {
              "wiki/outlines": [
                "wiki/outlines/总大纲.md",
                "wiki/outlines/archive/旧大纲.md",
                "wiki/outlines/outline.backup.md",
                123,
              ],
            },
          })),
      },
    ) as {
      primaryOutlineFiles: string[]
      archivedOutlineFiles: string[]
      archivedOutlineCount: number
    }
    expect(annotated.primaryOutlineFiles).toEqual(["wiki/outlines/总大纲.md"])
    expect(annotated.archivedOutlineFiles).toEqual([
      "wiki/outlines/archive/旧大纲.md",
      "wiki/outlines/outline.backup.md",
    ])
    expect(annotated.archivedOutlineCount).toBe(2)

    // 覆盖 buckets 缺失、wiki/outlines 非数组、parsed 非对象原样返回分支
    const noBuckets = await runStewardBridgeRequest(
      "steward-world-read",
      "/book/demo",
      { action: "list_sources" },
      { createStewardTools: () => makeStubTools(() => ({ ok: true })) },
    ) as Record<string, unknown>
    expect(noBuckets.primaryOutlineFiles).toBeUndefined()

    const badOutlines = await runStewardBridgeRequest(
      "steward-world-read",
      "/book/demo",
      { action: "list_sources" },
      { createStewardTools: () => makeStubTools(() => ({ ok: true, buckets: { "wiki/outlines": "bad" } })) },
    ) as Record<string, unknown>
    expect(badOutlines.primaryOutlineFiles).toBeUndefined()

    const arrOut = await runStewardBridgeRequest(
      "steward-world-read",
      "/book/demo",
      { action: "list_sources" },
      { createStewardTools: () => makeStubTools(() => ["raw"]) },
    )
    expect(arrOut).toEqual(["raw"])
  })

  it("Wave B: dispatches steward-creative-write actions, preserves empty enableStyleId, and validates frameworkId", async () => {
    const seen: Record<string, unknown>[] = []
    const res = await runStewardBridgeRequest(
      "steward-creative-write",
      "/book/demo",
      { action: "update_style_config", enableStyleId: "" },
      {
        createStewardTools: () =>
          makeStubTools((_toolName, args) => {
            seen.push(args)
            return { ok: true, enabledStyleId: null }
          }),
      },
    ) as { ok: boolean }
    expect(res.ok).toBe(true)
    expect(seen).toEqual([{ action: "update_style_config", enableStyleId: "" }])

    const simOk = await runStewardBridgeRequest(
      "steward-creative-write",
      "/book/demo",
      { action: "upsert_simulation_framework", frameworkId: "  hero-arc  " },
      {
        createStewardTools: () =>
          makeStubTools((_toolName, args) => {
            seen.push(args)
            return { ok: true }
          }),
      },
    ) as { ok: boolean }
    expect(simOk.ok).toBe(true)
    expect(seen[seen.length - 1]).toEqual({
      action: "upsert_simulation_framework",
      frameworkId: "hero-arc",
    })

    for (const badId of ["../evil", "a/b", "a\\b", "   ", 123]) {
      await expect(
        runStewardBridgeRequest(
          "steward-creative-write",
          "/book/demo",
          { action: "upsert_simulation_framework", frameworkId: badId },
          { createStewardTools: () => makeStubTools(() => ({ ok: true })) },
        ),
      ).rejects.toThrow("frameworkId")
    }

    const simHintsOk = await runStewardBridgeRequest(
      "steward-creative-write",
      "/book/demo",
      {
        action: "upsert_simulation_framework",
        frameworkId: "fw-hints",
        minefields: ["禁用机械降神"],
        rhythmHints: ["开篇 200 字抛出悬念"],
      },
      {
        createStewardTools: () =>
          makeStubTools((_toolName, args) => {
            seen.push(args)
            return { ok: true }
          }),
      },
    ) as { ok: boolean }
    expect(simHintsOk.ok).toBe(true)
    expect(seen[seen.length - 1]).toMatchObject({
      action: "upsert_simulation_framework",
      minefields: ["禁用机械降神"],
      rhythmHints: ["开篇 200 字抛出悬念"],
    })

    await expect(
      runStewardBridgeRequest(
        "steward-creative-write",
        "/book/demo",
        { action: "upsert_simulation_framework", minefields: "not-array" },
        { createStewardTools: () => makeStubTools(() => ({ ok: true })) },
      ),
    ).rejects.toThrow("minefields")

    await expect(
      runStewardBridgeRequest(
        "steward-creative-write",
        "/book/demo",
        { action: "upsert_simulation_framework", rhythmHints: [""] },
        { createStewardTools: () => makeStubTools(() => ({ ok: true })) },
      ),
    ).rejects.toThrow("rhythmHints")

    // 覆盖 parseStewardToolOutput 空响应/错误前缀/ok=false(error|message|默认)/纯文本回退 + 路径非法控制字符/./
    await expect(
      runStewardBridgeRequest(
        "steward-creative-write",
        "/book/demo",
        { action: "update_style_config" },
        {
          createStewardTools: () =>
            makeStubTools(() => {
              return ""
            }).map((t) => ({ ...t, execute: async () => "   " })),
        },
      ),
    ).rejects.toThrow("返回空响应")
    await expect(
      runStewardBridgeRequest(
        "steward-creative-write",
        "/book/demo",
        { action: "update_style_config" },
        {
          createStewardTools: () =>
            makeStubTools(() => ({})).map((t) => ({ ...t, execute: async () => "Error: bad op" })),
        },
      ),
    ).rejects.toThrow("Error: bad op")
    await expect(
      runStewardBridgeRequest(
        "steward-creative-write",
        "/book/demo",
        { action: "update_style_config" },
        {
          createStewardTools: () =>
            makeStubTools(() => ({ ok: false, error: "denied" })),
        },
      ),
    ).rejects.toThrow("denied")
    await expect(
      runStewardBridgeRequest(
        "steward-creative-write",
        "/book/demo",
        { action: "update_style_config" },
        {
          createStewardTools: () =>
            makeStubTools(() => ({ ok: false, message: "msg-fail" })),
        },
      ),
    ).rejects.toThrow("msg-fail")
    await expect(
      runStewardBridgeRequest(
        "steward-creative-write",
        "/book/demo",
        { action: "update_style_config" },
        {
          createStewardTools: () =>
            makeStubTools(() => ({ ok: false })),
        },
      ),
    ).rejects.toThrow("执行失败")
    const plainRes = await runStewardBridgeRequest(
      "steward-creative-write",
      "/book/demo",
      { action: "update_style_config" },
      {
        createStewardTools: () =>
          makeStubTools(() => ({})).map((t) => ({ ...t, execute: async () => "plain ok" })),
      },
    )
    expect(plainRes).toEqual({ ok: true, action: "update_style_config", message: "plain ok" })

    await expect(
      runStewardBridgeRequest(
        "steward-world-read",
        "/book/demo",
        { action: "read_source_file", relativePath: 123 },
        { createStewardTools: () => makeStubTools(() => ({ ok: true })) },
      ),
    ).rejects.toThrow("路径非法")
    await expect(
      runStewardBridgeRequest(
        "steward-world-read",
        "/book/demo",
        { action: "read_source_file", relativePath: "sources/a\x00b.md" },
        { createStewardTools: () => makeStubTools(() => ({ ok: true })) },
      ),
    ).rejects.toThrow("路径非法")
    await expect(
      runStewardBridgeRequest(
        "steward-world-read",
        "/book/demo",
        { action: "read_source_file", relativePath: "sources/./a.md" },
        { createStewardTools: () => makeStubTools(() => ({ ok: true })) },
      ),
    ).rejects.toThrow("路径非法")
    await expect(
      runStewardBridgeRequest(
        "steward-world-read",
        "/book/demo",
        { action: "read_source_file", relativePath: "sources/a.md", maxChars: 10 },
        { createStewardTools: () => makeStubTools(() => ({ ok: true })) },
      ),
    ).rejects.toThrow()
  })
})
