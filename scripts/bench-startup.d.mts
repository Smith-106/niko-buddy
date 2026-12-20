export interface StartupTimingStats {
  p50: number
  p95: number
  p99: number
  avg: number
  min: number
  max: number
}

export interface StartupBenchmarkMetrics {
  entryScriptCount: number
  entryStyleCount: number
  entryScripts: string[]
  entryRawKiB: number
  compileMode: string
  compileFailures: number
  iterations: number
  warmIterations: number
  coldDiskReadMs: number
  diskReadMs: StartupTimingStats
  coldV8CompileMs: number
  v8CompileMs: StartupTimingStats
  budgets: Record<string, number>
}

export interface StartupBenchmarkResult {
  ok: boolean
  failures: string[]
  metrics: StartupBenchmarkMetrics | null
}

export function runStartupBenchmark(
  distDir?: string,
  options?: {
    iterations?: number
    budget?: Partial<Record<string, number>>
  },
): StartupBenchmarkResult
