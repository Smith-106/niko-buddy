// @vitest-environment node
/**
 * health-check.spec.ts — J15 统一健康聚合的错误面契约。
 *
 * 建文件理由：diagnostics.spec.ts 只走全健康路径，各检测器 catch（读失败→
 * unknown/unavailable）与索引恢复动作 run() 从未被执行（11 行缺口）。
 * 本文件在模块边界 mock，直接命中每条 catch 与恢复执行体。
 */
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return { ...actual, fileExists: vi.fn(async () => true) }
})

vi.mock("@/lib/novel/control-plane", () => ({
  loadNovelSessionStatus: vi.fn(async () => null),
}))

vi.mock("@/lib/export/export-history-view", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/export/export-history-view")>()
  return { ...actual, loadExportHistoryView: vi.fn(async () => []) }
})

vi.mock("@/lib/novel/fts-index", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/fts-index")>()
  return {
    ...actual,
    loadFtsIndex: vi.fn(async () => ({ docs: {}, builtAt: "2026-01-01T00:00:00.000Z" })),
    rebuildWikiFtsIndex: vi.fn(async () => ({ indexed: 5, errors: [] as string[] })),
    getWikiFtsStatsNative: vi.fn(async () => null),
  }
})

vi.mock("@/lib/platform", () => ({ isTauri: vi.fn(() => false) }))

vi.mock("@/lib/tauri-ipc-contracts.generated", () => ({
  invokeTyped: vi.fn(async () => ({ edges: [], total: 0, max_revision: 0 })),
}))

vi.mock("@/lib/quality/golden-baseline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/quality/golden-baseline")>()
  return { ...actual, structuralFingerprint: vi.fn((...args: []) => actual.structuralFingerprint(...args)) }
})

import { fileExists } from "@/commands/fs"
import { loadNovelSessionStatus } from "@/lib/novel/control-plane"
import { loadExportHistoryView } from "@/lib/export/export-history-view"
import { getWikiFtsStatsNative, loadFtsIndex, rebuildWikiFtsIndex } from "@/lib/novel/fts-index"
import { isTauri } from "@/lib/platform"
import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"
import { structuralFingerprint } from "@/lib/quality/golden-baseline"
import { collectHealthReport } from "./health-check"

const itemOf = (report: Awaited<ReturnType<typeof collectHealthReport>>, id: string) =>
  report.items.find((i) => i.id === id)!

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(fileExists).mockResolvedValue(true)
  vi.mocked(loadNovelSessionStatus).mockResolvedValue(null)
  vi.mocked(loadExportHistoryView).mockResolvedValue([])
  vi.mocked(loadFtsIndex).mockResolvedValue({ docs: {}, builtAt: "2026-01-01T00:00:00.000Z" } as never)
  vi.mocked(rebuildWikiFtsIndex).mockResolvedValue({ indexed: 5, errors: [] })
  vi.mocked(getWikiFtsStatsNative).mockResolvedValue(null)
  vi.mocked(isTauri).mockReturnValue(false)
  vi.mocked(invokeTyped).mockResolvedValue({ edges: [], total: 0, max_revision: 0 } as never)
  vi.mocked(structuralFingerprint).mockImplementation(() => '["Consistency(P0)","Anti-AI(P1)","Quality(P2)"]')
})

describe("collectHealthReport 全健康基线", () => {
  it("八项齐全、run 空会话诚实 healthy（llm 未配置 → overall 随最差项为 degraded）", async () => {
    const report = await collectHealthReport({ projectPath: "/p/book", llmCfg: null })
    expect(report.items).toHaveLength(8)
    expect(report.items.map((i) => i.id)).toEqual(
      expect.arrayContaining([
        "llm",
        "run",
        "history",
        "search_index",
        "project_fs",
        "version",
        "runtime",
        "canon_store",
      ]),
    )
    // worst 聚合：llm 未配置=degraded 拉低 overall（门禁：最差项决定）
    expect(itemOf(report, "llm").status).toBe("degraded")
    expect(report.overall).toBe("degraded")
    expect(itemOf(report, "run").status).toBe("healthy")
    expect(itemOf(report, "version").status).toBe("healthy")
    expect(itemOf(report, "canon_store").status).toBe("healthy")
  })
})

describe("分支补齐：run/history/version 状态分岔（读成功路径）", () => {
  it("未知会话状态 → run=unknown（map 缺省分支），影响面诚实为状态正常", async () => {
    vi.mocked(loadNovelSessionStatus).mockResolvedValue({
      status: "archived",
      session_id: "s-arch",
    } as never)
    const report = await collectHealthReport({ projectPath: "/p/book", llmCfg: null })
    const run = itemOf(report, "run")
    expect(run.status).toBe("unknown")
    expect(run.errorCode).toBeUndefined()
    expect(run.userImpact).toContain("状态正常")
    expect(run.suggestedAction).toBe("无需操作")
    expect(run.recoveries).toEqual([])
  })

  it("paused 会话 → run=degraded（暂停/阻塞影响面）", async () => {
    vi.mocked(loadNovelSessionStatus).mockResolvedValue({
      status: "paused",
      session_id: "s-paused",
    } as never)
    const report = await collectHealthReport({ projectPath: "/p/book", llmCfg: null })
    const run = itemOf(report, "run")
    expect(run.status).toBe("degraded")
    expect(run.userImpact).toContain("已暂停/阻塞")
    expect(run.autoRecoverable).toBe(false)
  })

  it("老 status.json 缺 session_id → technicalDetail 回退空串（向后兼容）", async () => {
    vi.mocked(loadNovelSessionStatus).mockResolvedValue({ status: "running" } as never)
    const report = await collectHealthReport({ projectPath: "/p/book", llmCfg: null })
    const run = itemOf(report, "run")
    expect(run.status).toBe("healthy")
    expect(run.technicalDetail).toContain("status=running; session_id=")
  })

  it("含 invalid 记录 → history=attention_required(HISTORY_INVALID_RECORD)", async () => {
    vi.mocked(loadExportHistoryView).mockResolvedValue([
      { status: "available" },
      { status: "source_missing" },
      { status: "invalid" },
    ] as never)
    const report = await collectHealthReport({ projectPath: "/p/book", llmCfg: null })
    const history = itemOf(report, "history")
    expect(history.status).toBe("attention_required")
    expect(history.errorCode).toBe("HISTORY_INVALID_RECORD")
    expect(history.userImpact).toContain("损坏")
    expect(history.suggestedAction).toContain("定位")
  })

  it("schema_version 前进 → version=attention_required(SCHEMA_VERSION_MISMATCH)", async () => {
    vi.mocked(loadNovelSessionStatus).mockResolvedValue({
      status: "running",
      session_id: "s1",
      schema_version: "2",
    } as never)
    const report = await collectHealthReport({ projectPath: "/p/book", llmCfg: null })
    const version = itemOf(report, "version")
    expect(version.status).toBe("attention_required")
    expect(version.errorCode).toBe("SCHEMA_VERSION_MISMATCH")
    expect(version.userImpact).toContain("不匹配")
  })

  it("门控指纹漂移 → version=degraded(GATE_PRIORITY_DRIFT)，缺指纹记 missing", async () => {
    vi.mocked(structuralFingerprint).mockReturnValue("")
    const report = await collectHealthReport({ projectPath: "/p/book", llmCfg: null })
    const version = itemOf(report, "version")
    expect(version.status).toBe("degraded")
    expect(version.errorCode).toBe("GATE_PRIORITY_DRIFT")
    expect(version.technicalDetail).toContain("missing")
    expect(version.technicalDetail).toContain("GATE_PRIORITY order drift")
  })
})

describe("各检测器读失败 → unknown/unavailable（门禁4）", () => {
  it("status.json 读取抛错 → run=unknown(RUN_STATUS_UNREADABLE) 带快照恢复指引，version 内层同步 attention", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      vi.mocked(loadNovelSessionStatus).mockRejectedValue(new Error("status corrupt"))
      const report = await collectHealthReport({ projectPath: "/p/book", llmCfg: null })
      const run = itemOf(report, "run")
      expect(run.status).toBe("unknown")
      expect(run.errorCode).toBe("RUN_STATUS_UNREADABLE")
      expect(run.userImpact).toContain("无法读取写作会话状态")
      expect(run.recoveries).toEqual([
        {
          id: "restore-status-from-snapshot",
          label: "前往快照时间机或备份恢复 status.json",
          labelKey: "components.novelFinal.runtimeLabels.healthCheck.run.recoverFromSnapshot",
          level: "confirm",
          idempotent: true,
          reversible: true,
          run: null,
        },
      ])
      expect(warnSpy).toHaveBeenCalledWith(
        "[health-check] Failed to read .novel/status.json:",
        "status corrupt",
      )
      // 同一故障同步命中 version 内层 catch：schemaOk=false → attention_required
      const version = itemOf(report, "version")
      expect(version.status).toBe("attention_required")
      expect(version.errorCode).toBe("SCHEMA_VERSION_MISMATCH")
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("导出历史读取抛错 → history=unknown(HISTORY_UNREADABLE)", async () => {
    vi.mocked(loadExportHistoryView).mockRejectedValue(new Error("history gone"))
    const report = await collectHealthReport({ projectPath: "/p/book", llmCfg: null })
    const history = itemOf(report, "history")
    expect(history.status).toBe("unknown")
    expect(history.errorCode).toBe("HISTORY_UNREADABLE")
  })

  it("索引读取抛错 → search_index=unknown(INDEX_CHECK_FAILED)，恢复动作可执行", async () => {
    vi.mocked(loadFtsIndex).mockRejectedValue(new Error("fts corrupt"))
    const report = await collectHealthReport({ projectPath: "/p/book", llmCfg: null })
    const index = itemOf(report, "search_index")
    expect(index.status).toBe("unknown")
    expect(index.errorCode).toBe("INDEX_CHECK_FAILED")
    expect(index.autoRecoverable).toBe(true)
    const recovery = index.recoveries.find((r) => r.id === "rebuild-fts")!
    expect(recovery.level).toBe("auto")
    expect(recovery.idempotent).toBe(true)
    const result = await recovery.run!()
    expect(result).toEqual({ ok: true, detail: "indexed=5" })
    expect(rebuildWikiFtsIndex).toHaveBeenCalledWith("/p/book")
  })

  it("重建索引失败 → 恢复返回 ok=false 计数（errors 非零）", async () => {
    vi.mocked(loadFtsIndex).mockRejectedValue(new Error("fts corrupt"))
    vi.mocked(rebuildWikiFtsIndex).mockResolvedValue({ indexed: 2, errors: ["shard-3"] })
    const report = await collectHealthReport({ projectPath: "/p/book", llmCfg: null })
    const result = await itemOf(report, "search_index").recoveries[0]!.run!()
    expect(result).toEqual({ ok: false, detail: "indexed=2" })
  })

  it("目录探测抛错 → project_fs=unavailable(PROJECT_UNREACHABLE)", async () => {
    vi.mocked(fileExists).mockImplementation(() => {
      throw new Error("EACCES")
    })
    const report = await collectHealthReport({ projectPath: "/p/book", llmCfg: null })
    const fs = itemOf(report, "project_fs")
    expect(fs.status).toBe("unavailable")
    expect(fs.errorCode).toBe("PROJECT_UNREACHABLE")
    expect(report.overall).toBe("unavailable")
  })

  it("指纹计算抛错 → version=unknown(VERSION_CHECK_FAILED)", async () => {
    vi.mocked(structuralFingerprint).mockImplementation(() => {
      throw new Error("fingerprint down")
    })
    const report = await collectHealthReport({ projectPath: "/p/book", llmCfg: null })
    const version = itemOf(report, "version")
    expect(version.status).toBe("unknown")
    expect(version.errorCode).toBe("VERSION_CHECK_FAILED")
  })

  it("Tauri 探测同步抛错 → runtime=unavailable(RUNTIME_PROBE_FAILED)", async () => {
    vi.mocked(isTauri).mockReturnValue(true)
    vi.mocked(fileExists).mockImplementation(() => {
      throw new Error("ipc down")
    })
    const report = await collectHealthReport({ projectPath: "/p/book", llmCfg: null })
    const runtime = itemOf(report, "runtime")
    expect(runtime.status).toBe("unavailable")
    expect(runtime.errorCode).toBe("RUNTIME_PROBE_FAILED")
  })

  it("Tauri 探测 reject（非同步抛错）→ 探活 promise 走 catch 降级为 false", async () => {
    // 与上一条互补：上一条是同步 throw（外层 catch 兜住），本条是异步 reject
    // （由 probeOk 链上的 .catch(() => false) 兜住），两者是不同的失败面。
    vi.mocked(isTauri).mockReturnValue(true)
    vi.mocked(fileExists).mockRejectedValue(new Error("ipc timeout"))
    const report = await collectHealthReport({ projectPath: "/p/book", llmCfg: null })
    const runtime = itemOf(report, "runtime")
    expect(runtime.status).toBe("unavailable")
    expect(runtime.errorCode).toBe("RUNTIME_UNREACHABLE")
    expect(runtime.technicalDetail).toContain("probeOk=false")
    expect(runtime.recoveries).toHaveLength(1)
  })
})

describe("W17 health-check 分支补齐", () => {
  it("search_index: loadFtsIndex 为 null 时按 nativeStats 判定健康/降级并覆盖 try 内 rebuild 执行体", async () => {
    vi.mocked(loadFtsIndex).mockResolvedValue(null)
    vi.mocked(getWikiFtsStatsNative).mockResolvedValueOnce({
      ready: true,
      docCount: 12,
      wikiDir: "/p/book/wiki",
      dbPath: "/p/book/.niko-buddy/wiki-fts.sqlite",
      updatedAt: 1,
    })
    const nativeHealthy = await collectHealthReport({ projectPath: "/p/book", llmCfg: null })
    const idxHealthy = itemOf(nativeHealthy, "search_index")
    expect(idxHealthy.status).toBe("healthy")
    expect(idxHealthy.evidenceSource).toBe("/p/book/.niko-buddy/wiki-fts.sqlite")
    expect(idxHealthy.technicalDetail).toContain("nativeSqlite=wiki-fts.sqlite")
    const recOk = await idxHealthy.recoveries[0]!.run!()
    expect(recOk).toEqual({ ok: true, detail: "重建完成 indexed=5 errors=0" })

    vi.mocked(rebuildWikiFtsIndex).mockResolvedValueOnce({ indexed: 2, errors: ["err1"] })
    const recFail = await idxHealthy.recoveries[0]!.run!()
    expect(recFail).toEqual({ ok: false, detail: "重建完成 indexed=2 errors=1" })

    vi.mocked(getWikiFtsStatsNative).mockResolvedValueOnce({
      ready: true,
      docCount: 3,
      wikiDir: "/p/book/wiki",
      dbPath: "",
      updatedAt: 1,
    })
    const emptyDbReport = await collectHealthReport({ projectPath: "/p/book", llmCfg: null })
    expect(itemOf(emptyDbReport, "search_index").evidenceSource).toBe("/p/book/.niko-buddy/fts-index.json")

    vi.mocked(getWikiFtsStatsNative).mockRejectedValueOnce(new Error("native stats failed"))
    const degradedReport = await collectHealthReport({ projectPath: "/p/book", llmCfg: null })
    const idxDegraded = itemOf(degradedReport, "search_index")
    expect(idxDegraded.status).toBe("degraded")
    expect(idxDegraded.errorCode).toBe("INDEX_STALE_OR_MISSING")
    expect(idxDegraded.technicalDetail).toBe("index missing/corrupt (loadFtsIndex→null)")
  })

  it("project_fs 缺 marker 报 attention_required；Tauri runtime probe 成功报 healthy", async () => {
    vi.mocked(isTauri).mockReturnValue(true)
    vi.mocked(fileExists).mockImplementation(async (p: string) => !p.endsWith("/schema.md"))
    const report = await collectHealthReport({ projectPath: "/p/book", llmCfg: null })
    const fs = itemOf(report, "project_fs")
    expect(fs.status).toBe("attention_required")
    expect(fs.errorCode).toBe("PROJECT_STRUCTURE_INCOMPLETE")
    expect(fs.technicalDetail).toContain("schema.md")

    const runtime = itemOf(report, "runtime")
    expect(runtime.status).toBe("healthy")
    expect(runtime.technicalDetail).toContain("probeOk=true")
  })
})

describe("canon_store 第八项健康探测与恢复动作", () => {
  it("Web 模式跳过原生设定库探测并返回 healthy，不调用 invokeTyped", async () => {
    vi.mocked(isTauri).mockReturnValue(false)
    const report = await collectHealthReport({ projectPath: "/p/book", llmCfg: null })
    const canon = itemOf(report, "canon_store")
    expect(canon.status).toBe("healthy")
    expect(canon.objectNameKey).toBe(
      "components.novelFinal.runtimeLabels.healthCheck.canonStore.objectName",
    )
    expect(canon.userImpactKey).toBe(
      "components.novelFinal.runtimeLabels.healthCheck.canonStore.impactWebMode",
    )
    expect(canon.suggestedActionKey).toBe(
      "components.novelFinal.runtimeLabels.healthCheck.noAction",
    )
    expect(canon.technicalDetail).toBe("isTauri=false; native probe skipped")
    expect(canon.recoveries).toEqual([])
    expect(invokeTyped).not.toHaveBeenCalled()
  })

  it("Tauri 模式探测 canon_get_revision 成功 → healthy 并记录 maxRevision", async () => {
    vi.mocked(isTauri).mockReturnValue(true)
    vi.mocked(invokeTyped).mockResolvedValueOnce({
      edges: [],
      total: 3,
      max_revision: 42,
    } as never)
    const report = await collectHealthReport({ projectPath: "C:\\books\\demo", llmCfg: null })
    const canon = itemOf(report, "canon_store")
    expect(invokeTyped).toHaveBeenCalledWith("canon_get_revision", { projectId: "C:/books/demo" })
    expect(canon.status).toBe("healthy")
    expect(canon.errorCode).toBeUndefined()
    expect(canon.userImpact).toBe("设定库读写正常")
    expect(canon.technicalDetail).toBe("maxRevision=42")
    expect(canon.recoveries).toEqual([])
  })

  it("Tauri 模式探测失败 → degraded(CANON_STORE_UNAVAILABLE) 且 recheck-canon-store 恢复动作可重测", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      vi.mocked(isTauri).mockReturnValue(true)
      vi.mocked(invokeTyped).mockRejectedValueOnce(new Error("lancedb table corrupt"))
      const report = await collectHealthReport({ projectPath: "/p/book", llmCfg: null })
      const canon = itemOf(report, "canon_store")
      expect(canon.status).toBe("degraded")
      expect(canon.errorCode).toBe("CANON_STORE_UNAVAILABLE")
      expect(canon.autoRecoverable).toBe(false)
      expect(canon.userImpact).toContain("设定库暂不可用")
      expect(canon.technicalDetail).toBe("lancedb table corrupt")
      expect(warnSpy).toHaveBeenCalledWith(
        "[health-check] Canon store probe failed:",
        "lancedb table corrupt",
      )

      const recheck = canon.recoveries.find((r) => r.id === "recheck-canon-store")!
      expect(recheck).toBeDefined()
      expect(recheck.level).toBe("auto")
      expect(recheck.idempotent).toBe(true)
      expect(recheck.reversible).toBe(true)
      expect(recheck.labelKey).toBe(
        "components.novelFinal.runtimeLabels.healthCheck.canonStore.recoverRecheck",
      )

      vi.mocked(invokeTyped).mockResolvedValueOnce({
        edges: [],
        total: 0,
        max_revision: 7,
      } as never)
      const okRes = await recheck.run!()
      expect(okRes).toEqual({ ok: true, detail: "maxRevision=7" })

      vi.mocked(invokeTyped).mockRejectedValueOnce(new Error("still unavailable"))
      const failRes = await recheck.run!()
      expect(failRes).toEqual({ ok: false, detail: "still unavailable" })
      expect(warnSpy).toHaveBeenCalledWith(
        "[health-check] Canon store recheck failed:",
        "still unavailable",
      )
    } finally {
      warnSpy.mockRestore()
    }
  })
})
