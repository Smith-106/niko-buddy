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

export type DiffChangeType = "equal" | "insert" | "delete"

export interface DiffChange {
  type: DiffChangeType
  text: string
}

/**
 * 计算 original → replacement 的字符级差异序列。
 * 使用经典动态规划求解 LCS，然后回溯生成变化序列。
 * 相邻同类型块会被合并，降低 Change 数量。
 *
 * @param original - 原始文本
 * @param replacement - 替换后的文本
 * @returns 差异变化序列
 */
/**
 * Myers 差异算法 — O(ND) 时间复杂度，适合章节级大文本。
 *
 * 算法要点:
 *   - 使用 Myers 1986 的贪心差分算法，在编辑图 (edit graph) 上沿对角线搜索
 *   - O((N+M) + D²) 时间，O(N+M) 空间（N = original 行数，M = replacement 行数，D = 差异数）
 *   - 行级 diff（按换行符分割），输出行级 DiffChange 序列
 *   - 相邻同类型块自动合并
 *
 * 对比 LCS 版本:
 *   - LCS O(NM) 空间 DP 表在章节级（数千字符）下内存爆炸
 *   - Myers 仅 O(N+M) 空间，且 D 通常远小于 N+M
 *
 * @param original - 原始文本（按换行符分割为行）
 * @param replacement - 替换后文本
 * @returns 行级差异变化序列
 */
const MYERS_MAX_EDIT_DISTANCE = 2048

interface MyersTraceResult {
  finalD: number
  trace: Int32Array[]
}

function appendLineChange(changes: DiffChange[], type: DiffChangeType, text: string): void {
  const last = changes[changes.length - 1]
  if (last && last.type === type) {
    last.text += "\n" + text
  } else {
    changes.push({ type, text })
  }
}

function runMyersTrace(
  oldLines: readonly string[],
  newLines: readonly string[],
  maxEditDistance: number,
): MyersTraceResult | null {
  const n = oldLines.length
  const m = newLines.length
  const maxD = Math.min(n + m, maxEditDistance)
  const offset = maxD
  const v = new Int32Array(2 * maxD + 1)
  const trace: Int32Array[] = []

  for (let d = 0; d <= maxD; d += 1) {
    // 仅保存当前步长 d 的有效对角线（共 d + 1 个），避免按完整 2*(n+m)+1 尺寸复制
    const snap = new Int32Array(d + 1)
    for (let k = -d, idx = 0; k <= d; k += 2, idx += 1) {
      let x: number
      if (k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset])) {
        // 从 k+1 向下移动（insert：y + 1）
        x = v[k + 1 + offset]
      } else {
        // 从 k-1 向右移动（delete：x + 1）
        x = v[k - 1 + offset] + 1
      }

      let y = x - k
      while (x < n && y < m && oldLines[x] === newLines[y]) {
        x += 1
        y += 1
      }

      v[k + offset] = x
      snap[idx] = x

      if (x === n && y === m) {
        return { finalD: d, trace }
      }
    }
    trace.push(snap)
  }

  return null
}

function backtrackMyersDiff(
  oldLines: readonly string[],
  newLines: readonly string[],
  finalD: number,
  trace: readonly Int32Array[],
): Array<{ type: DiffChangeType; text: string }> {
  let x = oldLines.length
  let y = newLines.length
  const reversed: Array<{ type: DiffChangeType; text: string }> = []

  for (let d = finalD; d > 0; d -= 1) {
    const prevSnap = trace[d - 1]
    const prevOffset = d - 1
    const k = x - y
    const leftV = k > -d ? prevSnap[(k - 1 + prevOffset) >> 1] : -1
    const upV = k < d ? prevSnap[(k + 1 + prevOffset) >> 1] : -1
    const prevK = k === -d || (k !== d && leftV < upV) ? k + 1 : k - 1
    const prevX = prevSnap[(prevK + prevOffset) >> 1]
    const prevY = prevX - prevK

    while (x > prevX && y > prevY) {
      reversed.push({ type: "equal", text: oldLines[x - 1] })
      x -= 1
      y -= 1
    }

    if (x === prevX) {
      reversed.push({ type: "insert", text: newLines[prevY] })
    } else {
      reversed.push({ type: "delete", text: oldLines[prevX] })
    }

    x = prevX
    y = prevY
  }

  while (x > 0 && y > 0) {
    reversed.push({ type: "equal", text: oldLines[x - 1] })
    x -= 1
    y -= 1
  }

  return reversed
}

export function computeMyersDiff(original: string, replacement: string): DiffChange[] {
  if (original === replacement) {
    return original === "" ? [] : [{ type: "equal", text: original }]
  }

  const oldLines = original === "" ? [] : original.split("\n")
  const newLines = replacement === "" ? [] : replacement.split("\n")
  if (oldLines.length === 0) {
    return [{ type: "insert", text: replacement }]
  }
  if (newLines.length === 0) {
    return [{ type: "delete", text: original }]
  }

  // 先做 O(N) 公共前后缀裁剪，完全未改动区间零 DP / 零轨迹分配
  const minLen = Math.min(oldLines.length, newLines.length)
  let prefixLen = 0
  while (prefixLen < minLen && oldLines[prefixLen] === newLines[prefixLen]) {
    prefixLen += 1
  }

  const maxSuffix = minLen - prefixLen
  let suffixLen = 0
  while (
    suffixLen < maxSuffix &&
    oldLines[oldLines.length - 1 - suffixLen] === newLines[newLines.length - 1 - suffixLen]
  ) {
    suffixLen += 1
  }

  const midOld = oldLines.slice(prefixLen, oldLines.length - suffixLen)
  const midNew = newLines.slice(prefixLen, newLines.length - suffixLen)
  const changes: DiffChange[] = []

  if (prefixLen > 0) {
    appendLineChange(changes, "equal", oldLines.slice(0, prefixLen).join("\n"))
  }

  if (midOld.length === 0) {
    if (midNew.length > 0) {
      appendLineChange(changes, "insert", midNew.join("\n"))
    }
  } else if (midNew.length === 0) {
    appendLineChange(changes, "delete", midOld.join("\n"))
  } else {
    const traceResult = runMyersTrace(midOld, midNew, MYERS_MAX_EDIT_DISTANCE)
    if (traceResult === null) {
      // 超大无关输入保护：当编辑距离超过上限时做线性整块删除+插入，杜绝 O(NM) 内存爆涨
      appendLineChange(changes, "delete", midOld.join("\n"))
      appendLineChange(changes, "insert", midNew.join("\n"))
    } else {
      const reversed = backtrackMyersDiff(midOld, midNew, traceResult.finalD, traceResult.trace)
      for (let i = reversed.length - 1; i >= 0; i -= 1) {
        const op = reversed[i]
        appendLineChange(changes, op.type, op.text)
      }
    }
  }

  if (suffixLen > 0) {
    appendLineChange(changes, "equal", oldLines.slice(oldLines.length - suffixLen).join("\n"))
  }

  return changes
}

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
