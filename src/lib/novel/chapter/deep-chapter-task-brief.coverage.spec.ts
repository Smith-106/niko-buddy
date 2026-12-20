// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  CHAPTER_CONTRACT_HEADER,
  CHAPTER_CONTRACT_WAIVER,
  buildChapterContractSection,
  buildFallbackTaskBrief,
  checkChapterContract,
  parseChapterContractSection,
} from "./deep-chapter-task-brief"
import type { ContextPack } from "../context/context-engine"
import type { ChapterLengthSpec } from "./deep-chapter-prompts"

const lengthSpec: ChapterLengthSpec = {
  targetChars: 3000,
  minChars: 2400,
  draftMaxChars: 3600,
  maxOutputTokens: 4096,
}

describe("deep-chapter-task-brief coverage branches", () => {
  it("buildChapterContractSection 与 parseChapterContractSection 覆盖核心冲突/爽点节拍（多行、紧凑行、空值与重复忽略）", () => {
    const rendered = buildChapterContractSection({
      requiredBeats: ["雨夜对峙"],
      forbiddenMoves: ["提前暴露身份"],
      continuityChecks: ["左臂旧伤尚未痊愈"],
      conflictGoal: "争夺玄铁剑归属",
      thrillBeat: "反手破阵镇压全场",
      hookGoal: "密信落入敌手",
    })
    expect(rendered).toContain("核心冲突：争夺玄铁剑归属")
    expect(rendered).toContain("爽点节拍：反手破阵镇压全场")

    const parsedMultiline = parseChapterContractSection(rendered)
    expect(parsedMultiline?.conflictGoal).toBe("争夺玄铁剑归属")
    expect(parsedMultiline?.thrillBeat).toBe("反手破阵镇压全场")

    // 多行空值 -> undefined
    const parsedEmptyMulti = parseChapterContractSection(
      [CHAPTER_CONTRACT_HEADER, "核心冲突：   ", "爽点节拍：", CHAPTER_CONTRACT_WAIVER].join("\n"),
    )
    expect(parsedEmptyMulti?.conflictGoal).toBeUndefined()
    expect(parsedEmptyMulti?.thrillBeat).toBeUndefined()

    // 紧凑行（‖ 分隔）：先空值后非空再重复
    const parsedCompact = parseChapterContractSection(
      [
        CHAPTER_CONTRACT_HEADER,
        "必须节拍：雨夜对峙‖核心冲突：   ‖核心冲突：山门夺剑‖核心冲突：重复忽略‖爽点节拍：‖爽点节拍：一剑破甲‖爽点节拍：重复忽略",
      ].join("\n"),
    )
    expect(parsedCompact?.conflictGoal).toBe("山门夺剑")
    expect(parsedCompact?.thrillBeat).toBe("一剑破甲")
  })

  it("checkChapterContract 覆盖连贯核对未覆盖与钩子目标未兑现告警", () => {
    const res = checkChapterContract(
      {
        requiredBeats: [],
        forbiddenMoves: [],
        continuityChecks: ["左臂旧伤尚未痊愈"],
        hookGoal: "密信落入敌手引发追杀",
      },
      "林澈在客栈喝了一杯热茶，随后安心入睡。",
    )
    expect(res.passed).toBe(true)
    expect(res.findings.some((f) => f.relatedMemory === "chapter_contract.continuity_checks")).toBe(true)
    expect(res.findings.some((f) => f.message.includes("钩子目标未兑现"))).toBe(true)
  })

  it("buildFallbackTaskBrief 覆盖纯分隔符字段清洗回退、空连贯核对与 canonHash 正史指纹输出", () => {
    const contextPack = {
      mustDo: "；；",
      mustAvoid: ";;",
    } as unknown as ContextPack

    const brief = buildFallbackTaskBrief(contextPack, "推进主线", 5, lengthSpec, "sha256:deadbeef")
    expect(brief).toContain("正史指纹：sha256:deadbeef")
    expect(brief).toContain("目标约 3000 字")
    expect(brief).toContain(CHAPTER_CONTRACT_HEADER)
    expect(brief).toContain("连贯核对：—")
  })
})
