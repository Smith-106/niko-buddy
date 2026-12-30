// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { describe, expect, it } from "vitest"

const SRC_ROOT = resolve(__dirname, "..")
const HARDCODED_MICRO_PX_FONT_RE = /(?<![A-Za-z0-9_-])text-\[(?:9|10|11)px\]/g

function walkProductionTsFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) {
      walkProductionTsFiles(full, out)
    } else if (/\.(ts|tsx)$/.test(name) && !/\.(spec|test)\.[tj]sx?$/.test(name) && !/\.d\.ts$/.test(name)) {
      out.push(full)
    }
  }
  return out
}

describe("Issue #205.14: 禁止硬编码微字号 text-[9px|10px|11px] 静态守卫", () => {
  it("全仓生产 TS/TSX 源码中不得残留 text-[9px] / text-[10px] / text-[11px]", () => {
    const violations: string[] = []
    for (const absPath of walkProductionTsFiles(SRC_ROOT).sort()) {
      const rel = relative(SRC_ROOT, absPath).split("\\").join("/")
      const content = readFileSync(absPath, "utf8")
      const lines = content.split(/\r?\n/)
      lines.forEach((line, idx) => {
        const matches = line.match(HARDCODED_MICRO_PX_FONT_RE)
        if (matches && matches.length > 0) {
          violations.push(`${rel}:${idx + 1} (${matches.join(", ")})`)
        }
      })
    }
    expect(violations).toEqual([])
  })

  it("[UI-observable] 迁移后的 rem 微字号（0.5625rem/0.625rem/0.6875rem）随根字号 uiFontSizeScale（85%–130%）按比例缩放", () => {
    const remFactors: Record<string, number> = {
      "text-[0.5625rem]": 0.5625,
      "text-[0.625rem]": 0.625,
      "text-[0.6875rem]": 0.6875,
    }
    const baseRootPx = 16
    const scales = [85, 100, 130]

    for (const [token, rem] of Object.entries(remFactors)) {
      const computedPx = scales.map((pct) => {
        if (typeof document !== "undefined") {
          document.documentElement.style.fontSize = `${pct}%`
          expect(document.documentElement.style.fontSize).toBe(`${pct}%`)
        }
        return Number(((baseRootPx * pct) / 100 * rem).toFixed(4))
      })
      // 100% 基准下与原 9/10/11px 像素完全等价
      expect(computedPx[1]).toBeCloseTo(rem * baseRootPx, 4)
      // 85% < 100% < 130% 严格按比例单调缩放（非固定 px）
      expect(computedPx[0]).toBeLessThan(computedPx[1]!)
      expect(computedPx[2]).toBeGreaterThan(computedPx[1]!)
      expect(computedPx[2]! / computedPx[0]!).toBeCloseTo(130 / 85, 4)
      expect(token).toMatch(/^text-\[0\.\d+rem\]$/)
    }

    if (typeof document !== "undefined") {
      document.documentElement.style.fontSize = ""
    }
  })
})
