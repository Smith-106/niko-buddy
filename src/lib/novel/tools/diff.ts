/**
 * 差异计算 — 纯函数，零 IO/零依赖。
 *
 * 提供两个算法:
 *   1. computeLcsDiff — 经典 LCS 动态规划 O(NM)，适合短文本/字符级差异
 *   2. computeMyersDiff — Myers O(ND) 算法，适合章节级大文本，内存 O(N+M)
 *
 * 按公共知识自实现标准算法（MIT licensed），不拷贝任何上游代码（GPL-FENCE 约束）。
 * 供 Monaco DiffEditor 轻量场景、测试断言、或章节级改写收敛检测使用；
 * Monaco 自身也内置 diff，此函数用于无需加载编辑器的纯逻辑比对。
 *
 * T21: computeMyersDiff 新增用于 anti-ai-rewrite-convergence 的章节级 diff，
 * 替换 LCS 大文本路径（O(NM) → O(ND)），Myers 在长文本下性能更优。
 */

import type { DiffChange, DiffChangeType } from "../../myers-diff"

export { computeMyersDiff } from "../../myers-diff"
export type { DiffChange, DiffChangeType } from "../../myers-diff"

/** 经典 LCS 差异计算 — O(NM) 字符级，适合短文本。 */
export function computeLcsDiff(original: string, replacement: string): DiffChange[] {
  const m = original.length
  const n = replacement.length

  // dp[i][j] = original[i..] 与 replacement[j..] 的 LCS 长度
  const dp: number[][] = Array.from({ length: m + 1 }, () => 
    new Array(n + 1).fill(0)
  )

  // 填充 DP 表（从后往前）
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (original[i] === replacement[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1
      } else {
        dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1])
      }
    }
  }

  const changes: DiffChange[] = []
  let i = 0
  let j = 0

  // 辅助函数：推送变化并合并相邻同类块
  const push = (type: DiffChangeType, text: string): void => {
    const last = changes[changes.length - 1]
    if (last && last.type === type) {
      last.text += text
    } else {
      changes.push({ type, text })
    }
  }

  // 回溯生成变化序列
  while (i < m && j < n) {
    if (original[i] === replacement[j]) {
      // 相等段：尽量延伸合并
      let k = i
      let l = j
      while (k < m && l < n && original[k] === replacement[l]) {
        k += 1
        l += 1
      }
      push("equal", original.slice(i, k))
      i = k
      j = l
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      // 从 original 删除一个字符（LCS 走 original 侧）
      push("delete", original[i])
      i += 1
    } else {
      // 从 replacement 插入一个字符（LCS 走 replacement 侧）
      push("insert", replacement[j])
      j += 1
    }
  }

  while (i < m) {
    push("delete", original[i])
    i += 1
  }
  while (j < n) {
    push("insert", replacement[j])
    j += 1
  }

  return changes
}
