/** read-deduction.spec.ts — 沙箱边界与读取失败文案测试。 */
import { describe, expect, it, vi } from "vitest"

import { createReadDeductionTool } from "./read-deduction"

describe("createReadDeductionTool", () => {
  it("读取失败 → 返回带名称的错误文案（不抛出）", async () => {
    const tool = createReadDeductionTool("/sim", async () => {
      throw new Error("ENOENT")
    })
    const out = await tool.execute({ name: "推演A" }, {} as never)
    expect(String(out)).toContain("无法读取推演室内容")
    expect(String(out)).toContain("推演A")
  })

  it("path 优先于 name 拼接并允许合法沙箱内路径", async () => {
    let seen = ""
    const tool = createReadDeductionTool("/sim", async (p: string) => {
      seen = p
      return "内容"
    })
    const out = await tool.execute({ name: "推演A", path: "/sim/sub/x.json" }, {} as never)
    expect(String(out)).toBe("内容")
    expect(seen).toBe("/sim/sub/x.json")
  })

  it("simDir 含相对父段（wiki/../.niko-buddy/simulations）仍正常放行沙箱内文件", async () => {
    let seen = ""
    const tool = createReadDeductionTool("/project/wiki/../.niko-buddy/simulations", async (p: string) => {
      seen = p
      return "框架正文"
    })
    const out = await tool.execute({ path: "frameworks/a.json" }, {} as never)
    expect(String(out)).toBe("框架正文")
    expect(seen).toBe("/project/.niko-buddy/simulations/frameworks/a.json")
  })

  it("拒绝项目外绝对路径、../ 越狱、编码穿越与 NUL 字节，且不调用读文件函数", async () => {
    const readSpy = vi.fn(async () => "leak")
    const tool = createReadDeductionTool("/sim", readSpy)

    const attacks: Array<Record<string, unknown>> = [
      { path: "/abs/x.json" },
      { path: "../secret.json" },
      { path: "/sim/../secret.json" },
      { path: "/sim2/secret.json" },
      { path: "%2e%2e/secret.json" },
      { path: "%252e%252e/secret.json" },
      { path: "a\0.json" },
      { name: "../../secret" },
      { name: "/etc/passwd" },
      { name: "%2e%2e/secret" },
    ]
    for (const input of attacks) {
      const out = await tool.execute(input, {} as never)
      expect(String(out)).toContain("必须位于推演室目录内")
    }
    expect(readSpy).not.toHaveBeenCalled()
  })
})
