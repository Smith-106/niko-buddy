// ISS-20260709-050: 全项目 51 LLM 文件 console.error 脱敏 sweep（错误对象只记名与 message，禁原文/密钥外泄）。
// @vitest-environment node
import { describe, expect, it } from "vitest"

describe("ISS-20260709-050 LLM console.error 脱敏", () => {
  it("ingest/lint：控制台记 safe（redacted），不记 raw（含 URL/密钥）", async () => {
    const { readFile } = await import("node:fs/promises")
    const ingest = await readFile("src/lib/ingest.ts", "utf8")
    expect(ingest).not.toMatch(/console\.error\(\"\[ingest\] analysis stream error:\", raw\)/)
    expect(ingest).not.toMatch(/console\.error\(\"\[ingest\] generation stream error:\", raw\)/)
    expect(ingest).toContain("ISS-20260709-050")
    const lint = await readFile("src/lib/lint.ts", "utf8")
    expect(lint).not.toMatch(/console\.error\(\"\[Novel Lint\] LLM stream error:\", raw\)/)
  })

  it("projection/novel-session 保全路径：console.error 已收敛为 logger（脱敏）", async () => {
    const { readFile } = await import("node:fs/promises")
    const ledger = await readFile("src/lib/novel/projection-status-ledger.ts", "utf8")
    // 保全失败路径不再裸 console.error(..., preserveErr)
    expect(ledger).not.toMatch(/console\.error\(\s*\"\[projection-status-ledger\] failed to preserve[^\"]*\",\s*preserveErr/)
    const session = await readFile("src/lib/novel/novel-session-status.ts", "utf8")
    expect(session).not.toMatch(/console\.error\(\s*`\[novel-session-status\] FAILED[^\"]*`\s*,/)
  })
})
