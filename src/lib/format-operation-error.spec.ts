/** C4 冒烟覆盖：src/lib/format-operation-error.ts（自动生成，核心行为由专项 spec 加深） */
import { describe, expect, it } from "vitest"
import { formatOperationError } from "./format-operation-error"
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
})
