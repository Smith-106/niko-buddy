import { describe, expect, it } from "vitest"
import { bindDeepChapterObservability } from "./deep-chapter-runtime-support"

describe("deep-chapter 可观测性 trace 绑定隔离与幂等还原", () => {
  it("bindDeepChapterObservability 支持幂等恢复原 traceId 且不覆盖较新并发 traceId", () => {
    let metricsTrace = "outer-metrics"
    let logTrace = "outer-log"
    const metricsPaths: string[] = []
    const contPaths: string[] = []
    const binding = bindDeepChapterObservability("E:\\Book\\Proj", 7, {
      setMetricsFilePath: (p) => metricsPaths.push(p),
      setContinuityMetricsFilePath: (p) => contPaths.push(p),
      getMetricsTraceId: () => metricsTrace,
      setMetricsTraceId: (id) => { metricsTrace = id },
      getLogTraceId: () => logTrace,
      setLogTraceId: (id) => { logTrace = id },
    })

    expect(metricsPaths).toEqual(["E:/Book/Proj/.novel/metrics.jsonl"])
    expect(contPaths).toEqual(["E:/Book/Proj/.novel/continuity-metrics.jsonl"])
    expect(binding.runTraceId).toBe("ch7")
    expect(metricsTrace).toBe("ch7")
    expect(logTrace).toBe("ch7")

    // 幂等还原
    binding.restoreTrace()
    expect(metricsTrace).toBe("outer-metrics")
    expect(logTrace).toBe("outer-log")
    metricsTrace = "after-restore"
    binding.restoreTrace()
    expect(metricsTrace).toBe("after-restore")

    // 并发新任务已覆写 traceId → 旧任务 restoreTrace 不得踩回
    const overlapBinding = bindDeepChapterObservability("/p", 8, {
      setMetricsFilePath: () => {},
      setContinuityMetricsFilePath: () => {},
      getMetricsTraceId: () => metricsTrace,
      setMetricsTraceId: (id) => { metricsTrace = id },
      getLogTraceId: () => logTrace,
      setLogTraceId: (id) => { logTrace = id },
    })
    expect(metricsTrace).toBe("ch8")
    metricsTrace = "ch9"
    logTrace = "ch9"
    overlapBinding.restoreTrace()
    expect(metricsTrace).toBe("ch9")
    expect(logTrace).toBe("ch9")
  })
})
