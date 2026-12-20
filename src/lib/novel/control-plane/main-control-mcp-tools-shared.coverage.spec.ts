// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  asOptionalNonEmptyString,
  asOptionalNonNegativeInt,
  asOptionalStringArray,
  assertStage2ProjectPath,
  formatMainControlMcpOutput,
  parseCanonQueryParams,
  parseCharacterUpsertParams,
} from "./main-control-mcp-tools-shared"

describe("main-control-mcp-tools-shared coverage branches", () => {
  it("formatMainControlMcpOutput 覆盖 undefined 序列化回退与极小 cap 截断说明", () => {
    expect(formatMainControlMcpOutput(undefined)).toBe("undefined")

    const tiny = formatMainControlMcpOutput({ payload: "x".repeat(200) }, 6)
    expect(tiny).toHaveLength(6)
    expect(tiny.startsWith("\n...[")).toBe(true)
  })

  it("基础参数解析器覆盖空白串、非负整数与空数组回退", () => {
    expect(asOptionalNonEmptyString("   ")).toBeUndefined()
    expect(asOptionalNonEmptyString(" ok ")).toBe("ok")

    expect(asOptionalNonNegativeInt(0)).toBe(0)
    expect(asOptionalNonNegativeInt(7)).toBe(7)
    expect(asOptionalNonNegativeInt(-1)).toBeUndefined()
    expect(asOptionalNonNegativeInt(1.5)).toBeUndefined()
    expect(asOptionalNonNegativeInt("2")).toBeUndefined()

    expect(asOptionalStringArray(["", "   "])).toBeUndefined()
    expect(asOptionalStringArray([" a ", "b"])).toEqual(["a", "b"])
  })

  it("parseCanonQueryParams 覆盖嵌套 filter、数组 filter、空 subject 与 boolean 开关", () => {
    const empty = parseCanonQueryParams({ filter: ["not-object"] })
    expect(empty.entityIds).toBeUndefined()
    expect(empty.includeInvalidated).toBeUndefined()
    expect(empty.archived).toBeUndefined()
    expect(empty.offset).toBe(0)

    const nested = parseCanonQueryParams({
      filter: {
        entityIds: ["char:1"],
        includeInvalidated: true,
        archived: false,
        offset: 10,
      },
    })
    expect(nested.entityIds).toEqual(["char:1"])
    expect(nested.includeInvalidated).toBe(true)
    expect(nested.archived).toBe(false)
    expect(nested.offset).toBe(10)

    const fromSubject = parseCanonQueryParams({ subject: "林澈" })
    expect(fromSubject.entityIds).toEqual(["林澈"])
  })

  it("assertStage2ProjectPath 与 parseCharacterUpsertParams 覆盖控制字符、根目录与非字符串/缺省 role", () => {
    expect(() => assertStage2ProjectPath("/proj/\x07bad", "director_write")).toThrow("控制字符")
    expect(() => assertStage2ProjectPath("/", "director_write")).toThrow("根目录")

    expect(() =>
      parseCharacterUpsertParams("/proj", {
        name: "   ",
        role: "protagonist",
        desire: "求道",
        flaw: "固执",
      }),
    ).toThrow("需要非空字符串参数 name")

    expect(() =>
      parseCharacterUpsertParams("/proj", {
        name: "林\x00澈",
        role: "protagonist",
        desire: "求道",
        flaw: "固执",
      }),
    ).toThrow("不能包含控制字符")

    expect(() =>
      parseCharacterUpsertParams("/proj", {
        name: "林澈",
        role: 123,
        desire: "求道",
        flaw: "固执",
      }),
    ).toThrow("收到 123")

    expect(() =>
      parseCharacterUpsertParams("/proj", {
        name: "林澈",
        desire: "求道",
        flaw: "固执",
      }),
    ).toThrow("收到 ")
  })
})
