// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors
import { describe, expect, it } from "vitest"
import { analyzeIssue, planBatches, renderMarkdown } from "./issue-triage.mjs"

describe("issue-triage: Issue 分析、规模分级、标记与批次装箱", () => {
  it("analyzeIssue 正确判定 kind（bug / rfc）与规模分级边界（S/M/L/XL）", () => {
    const sIssue = analyzeIssue({
      number: 1,
      title: "[P1 Bug] 单个按钮报错",
      body: "复现步骤：\n1. 点击设置\n2. 观察报错\n锚点：src/components/settings.tsx",
      labels: [{ name: "bug" }],
    })
    expect(sIssue.kind).toBe("bug")
    expect(sIssue.priority).toBe("P1")
    expect(sIssue.subItems).toBe(2)
    expect(sIssue.fileRefs).toBe(1)
    expect(sIssue.size).toBe("S")
    expect(sIssue.flags).toEqual([])

    const mBody = Array.from({ length: 8 }, (_, i) => `- 子项 ${i + 1}`).join("\n") + "\n复现：步骤\nsrc/a.ts"
    expect(analyzeIssue({ number: 2, title: "[Bug] 中等", body: mBody, labels: [] }).size).toBe("M")

    const lBody = Array.from({ length: 15 }, (_, i) => `${i + 1}. 项 ${i + 1}`).join("\n") + "\nrepro\nsrc/b.ts"
    const lRes = analyzeIssue({ number: 3, title: "[Bug] 较大", body: lBody, labels: [] })
    expect(lRes.size).toBe("L")
    expect(lRes.flags).toContain("bundle")

    const xlBody = Array.from({ length: 16 }, (_, i) => `### 小节 ${i + 1}`).join("\n")
    const xlRes = analyzeIssue({
      number: 4,
      title: "[P0 Feature RFC] 大型提案",
      body: xlBody,
      labels: [{ name: "enhancement" }],
    })
    expect(xlRes.kind).toBe("rfc")
    expect(xlRes.priority).toBe("P0")
    expect(xlRes.size).toBe("XL")
    expect(xlRes.flags).toEqual(["no-anchor"])
  })

  it("analyzeIssue 准确触发 bundle / mixed / no-repro / no-anchor 全部标记", () => {
    const res = analyzeIssue({
      number: 99,
      title: "[Bug][RFC] 问题A + 问题B + 问题C",
      body: "只有泛泛描述，没有文件也没有步骤",
      labels: [],
    })
    expect(res.kind).toBe("rfc")
    expect(res.flags).toContain("mixed")
    expect(res.flags).toContain("no-anchor")

    const bundledBug = analyzeIssue({
      number: 100,
      title: "[P0 Bug] 问题A + 问题B + 问题C",
      body: "简述，无步骤无文件",
      labels: ["bug"],
    })
    expect(bundledBug.kind).toBe("bug")
    expect(bundledBug.flags).toEqual(expect.arrayContaining(["bundle", "no-repro", "no-anchor"]))
  })

  it("planBatches 保证 Bug 优先（P0 > P1 > P2）、超大独占标需拆分、RFC 单独分轮且每轮最多 1 个", () => {
    const analyses = [
      analyzeIssue({ number: 20, title: "[P2 Bug] 小修", body: "1. a\n2. b\n3. c\n复现 src/a.ts", labels: [] }),
      analyzeIssue({ number: 10, title: "[P0 Bug] 核心崩溃", body: "- a\n- b\n- c\n- d\n- e\n复现 src/b.ts", labels: [] }),
      analyzeIssue({ number: 15, title: "[P1 Bug] 常规问题", body: Array.from({ length: 16 }, (_, i) => `- x${i}`).join("\n") + "\n复现 src/c.ts", labels: [] }),
      analyzeIssue({ number: 30, title: "[P0 Bug] 超大合集", body: Array.from({ length: 25 }, (_, i) => `- y${i}`).join("\n") + "\n复现 src/d.ts", labels: [] }),
      analyzeIssue({ number: 40, title: "[RFC] 新功能甲", body: "1. mvp\n2. test\nsrc/e.ts", labels: ["rfc"] }),
      analyzeIssue({ number: 41, title: "[RFC] 新功能乙", body: "1. mvp\nsrc/f.ts", labels: ["enhancement"] }),
    ]

    const batches = planBatches(analyses, { maxItems: 20 })
    // Batch 1: #10 (P0, 5) + #20 (P2, 3) => 8 <= 20（因为 #30 超限独占，#15=16 与 #10 合计 21 超限另开一轮）
    expect(batches[0].kind).toBe("bug")
    expect(batches[0].items.map((i) => i.number)).toEqual([10, 20])
    expect(batches[0].totalSubItems).toBe(8)
    expect(batches[0].needsSplit).toBe(false)

    // Batch 2: #30 (P0, 25 > 20) 独占且 needsSplit=true
    expect(batches[1].kind).toBe("bug")
    expect(batches[1].items.map((i) => i.number)).toEqual([30])
    expect(batches[1].needsSplit).toBe(true)
    expect(batches[1].note).toContain("需拆分")

    // Batch 3: #15 (P1, 16)
    expect(batches[2].kind).toBe("bug")
    expect(batches[2].items.map((i) => i.number)).toEqual([15])

    // Batch 4 & 5: RFC 各自独立一轮
    expect(batches[3].kind).toBe("rfc")
    expect(batches[3].items.map((i) => i.number)).toEqual([40])
    expect(batches[4].kind).toBe("rfc")
    expect(batches[4].items.map((i) => i.number)).toEqual([41])

    const md = renderMarkdown(analyses, batches)
    expect(md).toContain("## Issue 分诊清单")
    expect(md).toContain("## 建议执行批次计划")
    expect(md).toContain("[需拆分]")
    expect(md).toContain("#40")
  })
})
