// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * main-control-steward-policy.spec — 主控总管家安全分层、高自主托管与四大永久硬红线测试。
 */

import { describe, expect, it } from "vitest"
import type { Tool } from "@/lib/agent/types"
import {
  MAIN_CONTROL_HARD_REDLINES,
  applyAutonomyModeToTool,
  redactSecretFields,
  resolveStewardActionPermission,
  resolveStewardPermission,
  type StewardRiskTier,
} from "./main-control-steward-policy"

function stubTool(name: string, permission: "auto" | "confirm" = "confirm"): Tool {
  return {
    name,
    description: `stub ${name}`,
    category: "write",
    permission,
    parameters: {},
    execute: async () => "ok",
  }
}

describe("main-control-steward-policy", () => {
  it("暴露 4 条永久硬红线标识", () => {
    expect(MAIN_CONTROL_HARD_REDLINES).toEqual([
      "formal_draft_accept",
      "destructive_overwrite_or_delete",
      "backup_restore",
      "secrets_and_external_permissions",
    ])
  })

  it("resolveStewardPermission：read 永自动、routine_write 仅 high_autonomy 自动、hard_confirm 永确认、未知 fail-closed", () => {
    expect(resolveStewardPermission("read", "standard")).toBe("auto")
    expect(resolveStewardPermission("read", "high_autonomy")).toBe("auto")

    expect(resolveStewardPermission("routine_write", "standard")).toBe("confirm")
    expect(resolveStewardPermission("routine_write", "high_autonomy")).toBe("auto")

    expect(resolveStewardPermission("hard_confirm", "standard")).toBe("confirm")
    expect(resolveStewardPermission("hard_confirm", "high_autonomy")).toBe("confirm")

    expect(resolveStewardPermission(undefined, "high_autonomy")).toBe("confirm")
  })

  it("resolveStewardActionPermission：高自主下 mode=replace / overwrite=true / destructive=true 与未知 action 强制 confirm", () => {
    const tiers: Readonly<Record<string, StewardRiskTier>> = {
      inspect: "read",
      upsert: "routine_write",
      remove: "hard_confirm",
    }
    expect(resolveStewardActionPermission(tiers, { action: "inspect" }, "standard")).toBe("auto")
    expect(resolveStewardActionPermission(tiers, { action: "upsert" }, "standard")).toBe("confirm")
    expect(resolveStewardActionPermission(tiers, { action: "upsert" }, "high_autonomy")).toBe("auto")
    // 破坏性参数升级为硬确认（含首尾空白与大小写变体）
    expect(resolveStewardActionPermission(tiers, { action: "upsert", mode: "replace" }, "high_autonomy")).toBe("confirm")
    expect(resolveStewardActionPermission(tiers, { action: "upsert", mode: " REPLACE " }, "high_autonomy")).toBe("confirm")
    expect(resolveStewardActionPermission(tiers, { action: "upsert", overwrite: true }, "high_autonomy")).toBe("confirm")
    expect(resolveStewardActionPermission(tiers, { action: "upsert", destructive: true }, "high_autonomy")).toBe("confirm")
    // hard_confirm & 未知 action 永不放行
    expect(resolveStewardActionPermission(tiers, { action: "remove" }, "high_autonomy")).toBe("confirm")
    expect(resolveStewardActionPermission(tiers, { action: "nonexistent" }, "high_autonomy")).toBe("confirm")
    expect(resolveStewardActionPermission(tiers, {}, "high_autonomy")).toBe("confirm")
  })

  it("applyAutonomyModeToTool：standard 不改动；high_autonomy 仅放行白名单常规写，严守 replace/项目生命周期/委派/正式采纳红线", () => {
    const writeChapter = stubTool("write_chapter")
    const worldUpsert = stubTool("director_upsert_world")
    const projectSwitch = stubTool("project_switch")
    const projectCreate = stubTool("project_create")
    const delegateAgy = stubTool("delegate_antigravity_subagent")
    const writeMemory = stubTool("write_memory")
    const draftAccept = stubTool("draft.accept")

    // standard 模式下保持原样
    expect(applyAutonomyModeToTool(writeChapter, "standard")).toBe(writeChapter)

    // high_autonomy 模式下白名单常规写动态放行
    const autoChapter = applyAutonomyModeToTool(writeChapter, "high_autonomy")
    expect(autoChapter.resolvePermission?.({ chapterNumber: 1 })).toBe("auto")

    const autoWorld = applyAutonomyModeToTool(worldUpsert, "high_autonomy")
    expect(autoWorld.resolvePermission?.({ mode: "merge" })).toBe("auto")
    expect(autoWorld.resolvePermission?.({ mode: "replace" })).toBe("confirm")
    expect(autoWorld.resolvePermission?.({ overwrite: true })).toBe("confirm")

    // 红线工具永不降级为 auto
    for (const guarded of [projectSwitch, projectCreate, delegateAgy, writeMemory, draftAccept]) {
      const result = applyAutonomyModeToTool(guarded, "high_autonomy")
      expect(result.resolvePermission).toBeUndefined()
      expect(result.permission).toBe("confirm")
    }
  })

  it("redactSecretFields：递归脱敏 apiKey/token/password/Authorization/Bearer/nested 对象且保留非敏感字段", () => {
    const input = {
      provider: "openai",
      model: "gpt-5",
      apiKey: "sk-live-secret-123",
      emptyToken: "",
      authHeader: "Bearer eyJhbGciOiJIUzI1NiJ9.abc",
      basicAuth: "Basic dXNlcjpwYXNz",
      nested: {
        refresh_token: "rt_999",
        credentials: { private_key: "pem-body" },
        safeList: ["ok", "Bearer hidden-in-array"],
      },
    }
    const redacted = redactSecretFields(input) as Record<string, unknown>
    expect(redacted.provider).toBe("openai")
    expect(redacted.model).toBe("gpt-5")
    expect(redacted.apiKey).toBe("[REDACTED]")
    expect(redacted.emptyToken).toBe("")
    expect(redacted.authHeader).toBe("[REDACTED]")
    expect(redacted.basicAuth).toBe("[REDACTED]")
    const nested = redacted.nested as Record<string, unknown>
    expect(nested.refresh_token).toBe("[REDACTED]")
    expect(nested.credentials).toBe("[REDACTED]")
    expect(nested.safeList).toEqual(["ok", "[REDACTED]"])

    // 超出最大递归深度（>8）时不得原样泄漏深层敏感对象
    let deep: Record<string, unknown> = { apiKey: "sk-deep-secret" }
    for (let i = 0; i < 10; i += 1) deep = { child: deep }
    const serialized = JSON.stringify(redactSecretFields(deep))
    expect(serialized).not.toContain("sk-deep-secret")
    expect(serialized).toContain("[REDACTED_MAX_DEPTH]")
  })
})
