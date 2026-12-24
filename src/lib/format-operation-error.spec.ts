/** C4 冒烟覆盖：src/lib/format-operation-error.ts（自动生成，核心行为由专项 spec 加深） */
import { describe, expect, it } from "vitest"
import {
  formatOperationError,
  resolveOperationErrorGuidance,
  type OperationErrorCode,
} from "./format-operation-error"
describe("format-operation-error.ts", () => {
  const t = ((_k: string, def?: string) => def ?? "操作失败") as never

  it("exports formatOperationError", () => {
    expect(formatOperationError).toBeDefined()
  })

  it("formats Error, string, and plain objects without [object Object]", () => {
    expect(formatOperationError(t, new Error("disk full"))).toBe("操作失败：disk full")
    expect(formatOperationError(t, "plain error")).toBe("操作失败：plain error")
    expect(formatOperationError(t, { message: "msg-obj" })).toBe("操作失败：msg-obj")
    expect(formatOperationError(t, { error: "err-obj" })).toBe("操作失败：err-obj")
    expect(formatOperationError(t, { code: "EACCES" })).toBe('操作失败：{"code":"EACCES"}')

    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(formatOperationError(t, circular)).toBe("操作失败：未知错误")
    expect(formatOperationError(t, {})).toBe("操作失败：未知错误")
  })

  it("R2-001: 传入业务前缀时不叠加操作失败双前缀，并去重相同前缀", () => {
    expect(formatOperationError(t, new Error("ENOENT"), "打开项目失败")).toBe(
      "打开项目失败：ENOENT",
    )
    expect(formatOperationError(t, new Error("操作失败：ENOENT"), "打开项目失败")).toBe(
      "打开项目失败：ENOENT",
    )
    expect(formatOperationError(t, new Error("打开项目失败：目录不可读"), "打开项目失败")).toBe(
      "打开项目失败：目录不可读",
    )
    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(formatOperationError(t, circular, "初始化失败")).toBe("初始化失败：未知错误")
  })

  it("D8.1: 英文 locale 下使用半角冒号与空格（无全角中文冒号）", () => {
    const enDict: Record<string, string> = {
      "common.operationFailed": "Operation failed",
      "common.errorColon": ": ",
      "common.unknownError": "Unknown error",
    }
    const tEn = ((k: string, def?: string) => enDict[k] ?? def ?? k) as never
    expect(formatOperationError(tEn, new Error("disk full"))).toBe("Operation failed: disk full")
    expect(formatOperationError(tEn, new Error("disk full"), "Incubation failed")).toBe(
      "Incubation failed: disk full",
    )
    expect(formatOperationError(tEn, new Error("disk full"))).not.toContain("：")
  })

  it("Wave 4B: resolveOperationErrorGuidance 识别全部 11 类高频错误码并附带作者恢复指引", () => {
    const cases: Array<{ input: unknown; expectedCode: OperationErrorCode; hintKeyword: string }> = [
      { input: new Error("[SEC-AIRGAP] outbound blocked"), expectedCode: "sec_airgap", hintKeyword: "离线模式" },
      { input: new Error("[SEC-02] SSRF blocked by network policy"), expectedCode: "sec_ssrf", hintKeyword: "安全防护策略" },
      { input: new Error("APP_LOCK: vault is locked"), expectedCode: "app_lock", hintKeyword: "口令解锁" },
      { input: new Error("HTTP 401 Unauthorized auth_failed"), expectedCode: "auth_failed", hintKeyword: "API Key" },
      { input: new Error("HTTP 403 Forbidden"), expectedCode: "auth_failed", hintKeyword: "API Key" },
      { input: new Error("HTTP 429 rate_limit exceeded"), expectedCode: "rate_limit", hintKeyword: "备用模型" },
      { input: new Error("request failed: ETIMEDOUT"), expectedCode: "timeout", hintKeyword: "网络连接" },
      { input: new Error("PermissionDenied: EACCES writing file"), expectedCode: "permission_denied", hintKeyword: "写入权限" },
      { input: new Error("ENOENT: no such file or directory /tmp/x.md"), expectedCode: "not_found", hintKeyword: "移动或删除" },
      { input: new Error("SQLITE_CORRUPT: database disk image is malformed"), expectedCode: "sqlite_corrupt", hintKeyword: "索引重建" },
      { input: new Error("consent_declined: cloud consent required"), expectedCode: "consent_declined", hintKeyword: "云端授权" },
      { input: new Error("MCP_NOT_CONNECTED: transport is stdio"), expectedCode: "mcp_not_connected", hintKeyword: "外部控制服务" },
    ]

    for (const tc of cases) {
      const guidance = resolveOperationErrorGuidance(t, tc.input)
      expect(guidance).not.toBeNull()
      expect(guidance?.code).toBe(tc.expectedCode)
      expect(guidance?.title.length).toBeGreaterThan(0)
      expect(guidance?.recoveryHint).toContain(tc.hintKeyword)

      const formatted = formatOperationError(t, tc.input, "执行失败")
      expect(formatted).toContain("执行失败：")
      expect(formatted).toContain(guidance!.recoveryHint)
    }

    // 未知错误返回 null，不附加多余提示
    expect(resolveOperationErrorGuidance(t, new Error("custom unknown glitch"))).toBeNull()
    expect(formatOperationError(t, new Error("custom unknown glitch"))).toBe(
      "操作失败：custom unknown glitch",
    )
    // 裸 ENOENT 与裸 {"code":"EACCES"} 仍被 resolveOperationErrorGuidance 识别
    expect(resolveOperationErrorGuidance(t, new Error("ENOENT"))?.code).toBe("not_found")
    expect(resolveOperationErrorGuidance(t, { code: "EACCES" })?.code).toBe("permission_denied")
  })
})
