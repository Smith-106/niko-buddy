import { describe, expect, it } from "vitest"
import { estimateTokens } from "@/lib/token-estimator"
import {
  buildDraftHandleReceipt,
  DEFAULT_TOOL_RESULT_CONTEXT_LIMIT,
  formatToolResultForModel,
  isToolErrorResult,
  keepsFullToolResultForModel,
} from "./tool-result"

describe("isToolErrorResult", () => {
  it("错误前缀（全角冒号）判为错误", () => {
    expect(isToolErrorResult("错误：写入记忆失败")).toBe(true)
  })

  it("错误前缀（半角冒号）判为错误", () => {
    expect(isToolErrorResult("错误: 未知工具")).toBe(true)
  })

  it("前导空白后仍识别错误前缀", () => {
    expect(isToolErrorResult("  错误：超时")).toBe(true)
  })

  it("普通成功文本不判为错误", () => {
    expect(isToolErrorResult("已写入记忆「a」，读回验证通过。")).toBe(false)
  })

  it("缺冒号的裸「错误」二字不判为错误", () => {
    expect(isToolErrorResult("错误")).toBe(false)
  })

  it("空串不判为错误", () => {
    expect(isToolErrorResult("")).toBe(false)
  })
})

describe("keepsFullToolResultForModel", () => {
  it("章节终稿工具全量保留", () => {
    expect(keepsFullToolResultForModel("run_chapter_workflow")).toBe(true)
  })

  it("普通工具不全量保留", () => {
    expect(keepsFullToolResultForModel("read_chapter")).toBe(false)
    expect(keepsFullToolResultForModel("write_memory")).toBe(false)
  })
})

describe("formatToolResultForModel", () => {
  it("默认上限为 10000", () => {
    expect(DEFAULT_TOOL_RESULT_CONTEXT_LIMIT).toBe(10000)
  })

  it("非 draftMode 章节终稿（无草稿ID）超长仍原样返回", () => {
    const long = `正文${"啊".repeat(20000)}结尾`
    expect(formatToolResultForModel("run_chapter_workflow", long)).toBe(long)
  })

  it("K-04: draftMode 章节工作流结果（含草稿ID）自动收敛为 <=400 token 句柄回执且剥离整章正文", () => {
    const bodyMarker = "独一无二的整章正文敏感段落_K04_MARKER_"
    const raw = [
      "章节工作流完成。",
      "已生成章节草稿「第7章」，等待确认保存。",
      "草稿ID: draft_1734500000_ab12cd",
      "sha256: 0123456789abcdef",
      "字数：4200字",
      "是否返修：否",
      `任务书：${"任务详情".repeat(80)}`,
      `执行报告：\n${"执行步骤".repeat(80)}`,
      `计划履约度：\n${"履约细节".repeat(80)}`,
      "",
      "最终正文：",
      bodyMarker.repeat(120),
    ].join("\n")

    const formatted = formatToolResultForModel("run_chapter_workflow", raw)
    expect(formatted).toBe(buildDraftHandleReceipt(raw))
    expect(formatted).toContain("草稿ID: draft_1734500000_ab12cd")
    expect(formatted).toContain("sha256: 0123456789abcdef")
    expect(formatted).toContain("draftId")
    expect(formatted).not.toContain(bodyMarker)
    expect(formatted).not.toContain("最终正文：")
    expect(estimateTokens(formatted)).toBeLessThanOrEqual(400)
  })

  it("短文本原样返回", () => {
    expect(formatToolResultForModel("read_chapter", "第一章正文")).toBe("第一章正文")
  })

  it("恰等于上限时不截断", () => {
    const exact = "x".repeat(100)
    expect(formatToolResultForModel("read_chapter", exact, 100)).toBe(exact)
  })

  it("超长截断为头尾片段并标注原始长度", () => {
    const body = `${"头".repeat(300)}中${"尾".repeat(300)}`
    const out = formatToolResultForModel("read_chapter", body, 400)
    expect(out.length).toBeLessThan(body.length)
    expect(out).toContain(`工具 read_chapter 返回内容较长，已压缩给模型使用。原始长度：${body.length} 字。`)
    expect(out).toContain("## 开头片段")
    expect(out).toContain("## 结尾片段")
    // 头尾各保留原文首尾（trim 后），中段被丢弃
    expect(out).toContain("头".repeat(10))
    expect(out).toContain("尾".repeat(10))
    expect(out).not.toContain("中".repeat(50))
  })

  it("极小上限按 200 安全下限兜底仍产出头尾结构", () => {
    const body = `前${"a".repeat(500)}后`
    const out = formatToolResultForModel("read_chapter", body, 10)
    expect(out).toContain("## 开头片段")
    expect(out).toContain("## 结尾片段")
    expect(out).toContain(`原始长度：${body.length} 字。`)
  })

  it("覆盖 buildDraftHandleReceipt 边界：无草稿ID原样返回、空段/杂行/已有draftId提示、超长 mustKeep 裁剪与 token 缩减、write_chapter 超长收敛", () => {
    // 无草稿ID 原样返回
    expect(buildDraftHandleReceipt("普通文本无句柄")).toBe("普通文本无句柄")

    // 无「最终正文：」且包含改稿轮次/来源草稿/普通杂行/空 section/已含 draftId
    const withSections = [
      "已生成章节草稿「第8章」，等待确认保存。",
      "草稿ID: draft_008",
      "sha256: abcdef1234567890",
      "字数：3000字",
      "改稿轮次：2/5",
      "来源草稿：draft_007",
      "任务书：",
      "执行报告：首行内容",
      "执行报告续行",
      "未分组普通杂行".repeat(15),
      "如需调用请传 draftId。",
    ].join("\n")
    const outSections = buildDraftHandleReceipt(withSections)
    expect(outSections).toContain("草稿ID: draft_008")
    expect(outSections).toContain("改稿轮次：2/5")
    expect(outSections).toContain("来源草稿：draft_007")
    // 已有 draftId 时不重复追加默认提示
    expect(outSections.match(/draftId/g)?.length).toBe(1)

    // 超 380 字符且 mustKeep 本身超 400 tokens → 触发 mustKeep 过滤 + while 缩减循环
    const hugeMustKeep = [
      `章节工作流完成：${"超长标题信息".repeat(120)}`,
      "草稿ID: draft_huge_001",
      "sha256: 0123456789abcdef",
      `字数：${"9".repeat(400)}字`,
      "是否返修：是",
      `任务书：${"甲乙丙丁".repeat(80)}`,
    ].join("\n")
    const trimmedHuge = buildDraftHandleReceipt(hugeMustKeep)
    expect(estimateTokens(trimmedHuge)).toBeLessThanOrEqual(400)
    expect(trimmedHuge.endsWith("…")).toBe(true)

    // write_chapter 超 380 字符且含草稿ID → 走 buildDraftHandleReceipt
    const longWriteChapter = [
      "已生成章节草稿「第9章」",
      "草稿ID: draft_009",
      "sha256: 1234567890abcdef",
      "字数：3500字",
      "",
      "最终正文：",
      "这是很长的正文段落。".repeat(60),
    ].join("\n")
    const writeOut = formatToolResultForModel("write_chapter", longWriteChapter)
    expect(writeOut).toContain("草稿ID: draft_009")
    expect(writeOut).not.toContain("最终正文：")
  })
})
