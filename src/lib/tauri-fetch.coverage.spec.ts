// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import { isPrivateOrReservedHostname, withUrlGuard } from "./tauri-fetch"

describe("tauri-fetch coverage branches", () => {
  it("isPrivateOrReservedHostname 覆盖空主机名与 IPv4 各种越界/短段解析路径", () => {
    expect(isPrivateOrReservedHostname("")).toBe(true)
    expect(isPrivateOrReservedHostname("...")).toBe(true)

    // 空段 (!token)
    expect(isPrivateOrReservedHostname("127..0.1")).toBe(false)
    // 超出安全整数 (isSafeInteger === false)
    expect(isPrivateOrReservedHostname("99999999999999999999")).toBe(false)
    // 超过 4 段
    expect(isPrivateOrReservedHostname("1.2.3.4.5")).toBe(false)
    // 单整数 > 0xffff_ffff
    expect(isPrivateOrReservedHostname("4294967296")).toBe(false)
    // 非末段 > 0xff
    expect(isPrivateOrReservedHostname("256.1")).toBe(false)
    // 两段末段 > 0xff_ffff
    expect(isPrivateOrReservedHostname("1.16777216")).toBe(false)
    // 三段合法私网 / 合法公网 / 末段 > 0xffff
    expect(isPrivateOrReservedHostname("127.0.1")).toBe(true)
    expect(isPrivateOrReservedHostname("8.8.2056")).toBe(false)
    expect(isPrivateOrReservedHostname("1.2.65536")).toBe(false)
    // 四段末段 > 0xff
    expect(isPrivateOrReservedHostname("1.2.3.256")).toBe(false)
  })

  it("isPrivateOrReservedHostname 覆盖 IPv6 裸地址、无冒号方括号、双 ::、零压缩溢出与非法段", () => {
    // IPv4-mapped 中点分十进制 octet > 255
    expect(isPrivateOrReservedHostname("[::ffff:999.0.0.1]")).toBe(true)
    // parseHextets 空 chunk (trailing :)
    expect(isPrivateOrReservedHostname("[::1:]")).toBe(true)
    // 无方括号完整 8 段公网 IPv6（覆盖 L154 裸主机名与 L171 长度 8）
    expect(isPrivateOrReservedHostname("2001:4860:4860:0:0:0:0:8888")).toBe(false)
    // 缺段非 8 段 IPv6（fail-closed）
    expect(isPrivateOrReservedHostname("[1:2:3:4:5:6:7]")).toBe(true)
    // 非法 hextet（segments === null）
    expect(isPrivateOrReservedHostname("[1:2:3:4:5:6:7:zzzz]")).toBe(true)
    // 方括号内无冒号
    expect(isPrivateOrReservedHostname("[nocolon]")).toBe(true)
    // 多个 ::
    expect(isPrivateOrReservedHostname("[2001::1::1]")).toBe(true)
    // :: 两侧已有 8 段导致 zeros < 1
    expect(isPrivateOrReservedHostname("[1:2:3:4::5:6:7:8]")).toBe(true)
  })

  it("withUrlGuard 允许本地 http:// 重定向至本地 http://（覆盖 isLocalHttpUrl true 分支）", async () => {
    const inner = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "http://localhost:11434/v2/models" },
        }),
      )
      .mockResolvedValueOnce(new Response("ok", { status: 200 }))

    const guarded = withUrlGuard(inner)
    const res = await guarded("http://localhost:11434/v1/models")
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("ok")
    expect(inner).toHaveBeenCalledTimes(2)
  })
})
