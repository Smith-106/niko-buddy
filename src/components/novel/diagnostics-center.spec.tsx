// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors
//
// J15 诊断中心组件测试（消化 J14-UI-001：用户可见入口）。
// 覆盖：分组渲染（异常优先）/详情展开（证据/错误码）/恢复按钮分级渲染
// （run!=null 才有按钮，forbidden 级无按钮）/历史列表+溯源展开/
// 诊断包预览展示（包含/排除/脱敏/位置）+导出按钮存在。

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { act, fireEvent, render, screen } from "@/test-helpers/component-test-utils"

afterEach(() => cleanup())
import { DiagnosticsCenter } from "./diagnostics-center"
import type { HealthReport } from "@/lib/diagnostics/health-check"
import type { DiagnosticBundlePreview } from "@/lib/diagnostics/diagnostic-bundle"
import type { ExportHistoryViewEntry } from "@/lib/export/export-history-view"
import zhLocale from "@/i18n/zh.json"

function lookupZhLocale(key: string): string | undefined {
  let cur: unknown = zhLocale
  for (const part of key.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return typeof cur === "string" ? cur : undefined
}

const i18nStubs = vi.hoisted(() => ({
  t: vi.fn((key: string, opts?: Record<string, unknown>) => {
    const raw = lookupZhLocale(key) ?? (opts?.defaultValue as string) ?? key
    return raw.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
      opts && opts[name] !== undefined ? String(opts[name]) : "",
    )
  }),
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: i18nStubs.t }),
}))

vi.mock("@/lib/confirm-dialog", () => ({
  requestConfirm: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/commands/fs")>(),
  pickSave: vi.fn(),
  writeFileAtomic: vi.fn(),
  fileExists: vi.fn(),
  readFile: vi.fn(),
  listDirectory: vi.fn(),
  createDirectory: vi.fn(),
  writeFile: vi.fn(),
}))

function makeReport(): HealthReport {
  return {
    checkedAt: "2026-09-23T00:00:00.000Z",
    projectPath: "C:/proj",
    overall: "attention_required",
    items: [
      {
        id: "run",
        status: "attention_required",
        objectName: "写作会话 (Run)",
        evidenceSource: "C:/proj/.novel/status.json",
        checkedAt: "2026-09-23T00:00:00.000Z",
        userImpact: "上次写作会话被中断，可能需要恢复",
        suggestedAction: "打开项目恢复会话",
        autoRecoverable: true,
        errorCode: "RUN_INTERRUPTED",
        technicalDetail: "status=interrupted; session_id=sess-i",
        recoveries: [
          { id: "resume-run", label: "恢复被中断的会话", level: "auto", idempotent: true, reversible: true, run: async () => ({ ok: true, detail: "ok" }) },
        ],
      },
      {
        id: "search_index",
        status: "degraded",
        objectName: "搜索索引 (FTS)",
        evidenceSource: "C:/proj/.niko-buddy/fts-index.json",
        checkedAt: "2026-09-23T00:00:00.000Z",
        userImpact: "搜索索引缺失——回退全量扫描",
        suggestedAction: "重建搜索索引",
        autoRecoverable: true,
        errorCode: "INDEX_STALE_OR_MISSING",
        recoveries: [
          { id: "rebuild-fts", label: "重建搜索索引", level: "auto", idempotent: true, reversible: true, run: async () => ({ ok: true, detail: "indexed=5" }) },
        ],
      },
      {
        id: "project_fs",
        status: "healthy",
        objectName: "项目文件结构",
        evidenceSource: "markers",
        checkedAt: "2026-09-23T00:00:00.000Z",
        userImpact: "项目结构完整",
        suggestedAction: "无需操作",
        autoRecoverable: false,
        recoveries: [],
      },
      {
        id: "version",
        status: "unknown",
        objectName: "应用版本与数据协议",
        evidenceSource: "version",
        checkedAt: "2026-09-23T00:00:00.000Z",
        userImpact: "无法检测版本/协议状态",
        suggestedAction: "重新检测",
        autoRecoverable: false,
        recoveries: [
          // forbidden 级：有说明无 run——组件不得渲染执行按钮。
          { id: "force-migrate", label: "强制迁移数据", level: "forbidden", idempotent: false, reversible: false, run: null },
        ],
      },
    ],
  }
}

function makeHistory(): ExportHistoryViewEntry[] {
  return [
    {
      entry: {
        id: "out/ch.pdf::abc",
        target: "out/ch.pdf",
        chapterPath: "QM/chapters/chapter-001.md",
        contentDigest: "abc",
        confirmedDigest: "abc",
        chapterNumber: 1,
        chapterTitle: "第一章",
        sessionId: "sess-x",
        conversationId: "c1",
        userRequest: "req",
        pages: 3,
        bytesWritten: 100,
        font: "cjk",
        exportedAt: "2026-09-23T00:00:00Z",
      },
      provenance: {
        exportId: "out/ch.pdf::abc",
        confirmedVersion: { confirmedDigest: "abc", contentDigest: "abc" },
        run: { sessionId: "sess-x", conversationId: "c1", userRequest: "req", resolvable: true },
        sourceAsset: { chapterPath: "QM/chapters/chapter-001.md", chapterNumber: 1, existsAtRecordedPath: true, resolvedPath: "QM/chapters/chapter-001.md", reachable: true },
        output: { target: "out/ch.pdf", exists: true, pages: 3, bytesWritten: 100, font: "cjk", exportedAt: "2026-09-23T00:00:00Z" },
        status: "available",
        projectPath: "C:/proj",
      },
      status: "available",
    },
  ]
}

function makePreview(): DiagnosticBundlePreview {
  return {
    included: ["应用版本", "Run 状态摘要"],
    excluded: ["API Key / 凭据", "项目与章节正文全文"],
    sanitizedFields: ["URL 端点", "文件系统用户名与绝对路径"],
    targetPath: "diagnostic-bundle.json（由保存对话框确认）",
    approxBytes: 1234,
    bundle: {
      schema: "niko-buddy/diagnostic-bundle@1",
      generatedAt: "2026-09-23T00:00:00.000Z",
      appVersion: "2.11.1",
      platform: "test",
      project: { present: true, markers: ["QM/"] },
      health: [],
      run: null,
      historyCounts: {},
      exportEntryCount: 1,
    },
  }
}

const baseProps = {
  historyView: makeHistory(),
  bundlePreview: makePreview(),
  loading: false,
  recovering: null,
  recoverNote: null,
  bundleNote: null,
  onRecheck: vi.fn(),
  onRecover: vi.fn(),
  onPreviewBundle: vi.fn(),
  onExportBundle: vi.fn(),
}

describe("DiagnosticsCenter — 统一健康视图", () => {
  it("总体横幅 + 异常分组优先 + 健康项影响文案", () => {
    render(<DiagnosticsCenter report={makeReport()} {...baseProps} />)
    expect(screen.getByTestId("diagnostics-center")).toBeTruthy()
    expect(screen.getByTestId("diagnostics-overall").textContent).toContain("需要处理")
    expect(screen.getByTestId("health-status-run").textContent).toBe("需要处理")
    expect(screen.getByTestId("health-impact-run").textContent).toContain("中断")
  })

  it("详情展开显示证据来源/错误码/检测时间", () => {
    render(<DiagnosticsCenter report={makeReport()} {...baseProps} />)
    fireEvent.click(screen.getByTestId("health-expand-run"))
    expect(screen.getByTestId("health-evidence-run").textContent).toContain("status.json")
    expect(screen.getByTestId("health-error-run").textContent).toContain("RUN_INTERRUPTED")
  })

  it("恢复按钮：auto 级可执行；forbidden 级不渲染按钮只显示手动文字", () => {
    render(<DiagnosticsCenter report={makeReport()} {...baseProps} />)
    expect(screen.getByTestId("recover-run-resume-run")).toBeTruthy()
    expect(screen.getByTestId("recover-search_index-rebuild-fts")).toBeTruthy()
    // forbidden 级动作无执行按钮
    expect(screen.queryByTestId("recover-version-force-migrate")).toBeNull()
  })

  it("恢复按钮点击透传 itemId/actionId", () => {
    const onRecover = vi.fn()
    render(<DiagnosticsCenter report={makeReport()} {...baseProps} onRecover={onRecover} />)
    fireEvent.click(screen.getByTestId("recover-search_index-rebuild-fts"))
    expect(onRecover).toHaveBeenCalledWith("search_index", "rebuild-fts")
  })

  it("重新检测按钮透传", () => {
    const onRecheck = vi.fn()
    render(<DiagnosticsCenter report={makeReport()} {...baseProps} onRecheck={onRecheck} />)
    fireEvent.click(screen.getByTestId("diagnostics-recheck"))
    expect(onRecheck).toHaveBeenCalled()
  })
})

describe("DiagnosticsCenter — J14 反查用户入口（J14-UI-001）", () => {
  it("历史列表渲染 + 点击溯源展开 provenance", () => {
    render(<DiagnosticsCenter report={makeReport()} {...baseProps} />)
    expect(screen.getByTestId("history-view-list")).toBeTruthy()
    expect(screen.getByTestId("export-entry-out/ch.pdf::abc")).toBeTruthy()
    expect(screen.getByTestId("export-status-out/ch.pdf::abc").textContent).toBe("可用")
    fireEvent.click(screen.getByTestId("export-open-out/ch.pdf::abc"))
    const prov = screen.getByTestId("export-provenance-out/ch.pdf::abc")
    expect(prov.textContent).toContain("sess-x")
    expect(prov.textContent).toContain("chapter-001")
  })

  it("空历史显示空态（非崩溃）", () => {
    render(<DiagnosticsCenter report={makeReport()} {...baseProps} historyView={[]} />)
    expect(screen.getByTestId("history-view-empty")).toBeTruthy()
  })
})

describe("DiagnosticsCenter — 诊断包预览（门禁 11）", () => {
  it("预览展示包含/排除/脱敏/保存位置 + 导出按钮", () => {
    render(<DiagnosticsCenter report={makeReport()} {...baseProps} />)
    const preview = screen.getByTestId("bundle-preview")
    expect(preview.textContent).toContain("将包含")
    expect(preview.textContent).toContain("将排除")
    expect(preview.textContent).toContain("已脱敏")
    expect(preview.textContent).toContain("保存位置")
    expect(screen.getByTestId("bundle-export-btn")).toBeTruthy()
  })

  it("无预览时只显示说明（不直接给导出按钮）", () => {
    render(<DiagnosticsCenter report={makeReport()} {...baseProps} bundlePreview={null} />)
    expect(screen.queryByTestId("bundle-preview")).toBeNull()
    expect(screen.queryByTestId("bundle-export-btn")).toBeNull()
  })
})


describe("观测面板挂载（审查回归：删掉挂载必须变红）", () => {
  afterEach(cleanup)

  it("六个只读审计面板都挂载在诊断中心里（删任一个即红）", async () => {
    render(
      <DiagnosticsCenter
        report={makeReport()}
        historyView={[]}
        bundlePreview={null}
        loading={false}
        recovering={null}
        recoverNote={null}
        bundleNote={null}
        onRecheck={() => undefined}
        onRecover={() => undefined}
        onPreviewBundle={() => undefined}
        onExportBundle={() => undefined}
      />,
    )
    for (const testId of [
      "prompt-registry-panel",
      "methodology-panel",
      "workflow-template-panel",
      "skill-prompt-coverage-panel",
      "closure-panel",
      "agent-studio-panel",
    ]) {
      expect(screen.getByTestId(testId)).toBeTruthy()
    }
  })
})

describe("信息架构：健康结论在审计之前（审查回归 2）", () => {
  afterEach(cleanup)

  it("审计区默认折叠，且 DOM 顺序在总体健康结论之后", () => {
    render(
      <DiagnosticsCenter
        report={makeReport()}
        historyView={[]}
        bundlePreview={null}
        loading={false}
        recovering={null}
        recoverNote={null}
        bundleNote={null}
        onRecheck={() => undefined}
        onRecover={() => undefined}
        onPreviewBundle={() => undefined}
        onExportBundle={() => undefined}
      />,
    )
    const audit = screen.getByTestId("diagnostics-audit-section")
    expect(audit.tagName).toBe("DETAILS")
    expect((audit as HTMLDetailsElement).open).toBe(false)
    const overall = screen.getByTestId("diagnostics-overall")
    // Node.DOCUMENT_POSITION_FOLLOWING = 4 → overall 在 audit 之前
    expect(overall.compareDocumentPosition(audit) & 4).toBe(4)
    // audit 不得被 overall 包住（位与 4 在"被包含"时也会过，审查点）
    expect(overall.contains(audit)).toBe(false)
    // 静态声明口径必须真的渲染出来（删掉那行文案即红）
    expect(screen.getByTestId("agent-studio-static-scope").textContent).toContain("未")
  })
})

// ── 覆盖率加深（增补：原有用例保留不动）───────────────────────────────────────
// 目标：状态徽标全分支（unavailable）、历史全状态+溯源分支、恢复按钮分级/
// busy/空动作分支、Bundle 稀疏预览、提示条/加载态、kbMetrics 面板、
// DiagnosticsCenterView 容器（刷新/恢复确认/取消/失败/预览导出）全链路。
import { waitFor } from "@testing-library/react"
import { requestConfirm as ask } from "@/lib/confirm-dialog"
import { pickSave, readFile, writeFileAtomic } from "@/commands/fs"
import { DiagnosticsCenterView } from "./diagnostics-center"
import type { HealthItem } from "@/lib/diagnostics/health-check"
import type { KbMetrics } from "@/lib/novel/governance"

import { clearRecentLogs, logger } from "@/lib/utils"
import { useUpdaterStore } from "@/stores/updater-store"

const diagStubs = vi.hoisted(() => ({
  collectHealthReport: vi.fn(),
  collectKbMetricsLive: vi.fn(),
  loadExportHistoryView: vi.fn(),
  loadNovelSessionStatus: vi.fn(),
  buildDiagnosticBundleOverride: null as null | ((...args: unknown[]) => unknown),
  buildGlobalDiagnosticBundleOverride: null as null | ((...args: unknown[]) => unknown),
  collectRecentRustDiagnosticLogsOverride: null as null | ((...args: unknown[]) => unknown),
  collectAuthorizedBundleOverride: null as null | ((...args: unknown[]) => unknown),
}))

vi.mock("@/lib/doctor-extras", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/doctor-extras")>()
  return {
    ...actual,
    collectUserAuthorizedDiagnosticBundle: ((
      ...args: Parameters<typeof actual.collectUserAuthorizedDiagnosticBundle>
    ) =>
      diagStubs.collectAuthorizedBundleOverride
        ? diagStubs.collectAuthorizedBundleOverride(...args)
        : actual.collectUserAuthorizedDiagnosticBundle(...args)) as typeof actual.collectUserAuthorizedDiagnosticBundle,
  }
})

vi.mock("@/lib/diagnostics/diagnostic-bundle", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/diagnostics/diagnostic-bundle")>()
  return {
    ...actual,
    buildDiagnosticBundle: ((...args: Parameters<typeof actual.buildDiagnosticBundle>) =>
      diagStubs.buildDiagnosticBundleOverride
        ? diagStubs.buildDiagnosticBundleOverride(...args)
        : actual.buildDiagnosticBundle(...args)) as typeof actual.buildDiagnosticBundle,
    buildGlobalDiagnosticBundle: ((...args: Parameters<typeof actual.buildGlobalDiagnosticBundle>) =>
      diagStubs.buildGlobalDiagnosticBundleOverride
        ? diagStubs.buildGlobalDiagnosticBundleOverride(...args)
        : actual.buildGlobalDiagnosticBundle(...args)) as typeof actual.buildGlobalDiagnosticBundle,
    collectRecentRustDiagnosticLogs: ((
      ...args: Parameters<typeof actual.collectRecentRustDiagnosticLogs>
    ) =>
      diagStubs.collectRecentRustDiagnosticLogsOverride
        ? diagStubs.collectRecentRustDiagnosticLogsOverride(...args)
        : actual.collectRecentRustDiagnosticLogs(...args)) as typeof actual.collectRecentRustDiagnosticLogs,
  }
})

vi.mock("@/lib/diagnostics/health-check", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/diagnostics/health-check")>()
  return { ...actual, collectHealthReport: diagStubs.collectHealthReport }
})

vi.mock("@/lib/export/export-history-view", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/export/export-history-view")>()
  return { ...actual, loadExportHistoryView: diagStubs.loadExportHistoryView }
})

vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    loadNovelSessionStatus: diagStubs.loadNovelSessionStatus,
  }
})
vi.mock("@/lib/novel/governance", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/governance")>()
  return {
    ...actual,
    collectKbMetricsLive: diagStubs.collectKbMetricsLive,
  }
})

// 唯一的 @/stores/wiki-store mock（不得重复声明：两个 vi.mock 同一模块时谁生效
// 取决于模块注册表状态，全量并发下曾导致容器用例拿到 project=null 而渲染空态）。
// 默认 project=null 保持既有用例行为不变，wikiState 可写供容器用例注入项目。
const wikiState = vi.hoisted(() => ({
  project: null as null | { id: string; name: string; path: string },
  llmConfig: null as null,
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  const useWikiStore = Object.assign(
    (selector: (s: { project: unknown; llmConfig: unknown }) => unknown) =>
      selector({ project: wikiState.project, llmConfig: wikiState.llmConfig }),
    { getState: () => ({ project: wikiState.project, llmConfig: wikiState.llmConfig }) },
  )
  return { ...actual, useWikiStore }
})

function makeItem(partial: Partial<HealthItem> & { id: string }): HealthItem {
  return {
    status: "healthy",
    objectName: `对象-${partial.id}`,
    evidenceSource: "证据源",
    checkedAt: "2026-09-23T00:00:00.000Z",
    userImpact: "影响",
    suggestedAction: "建议",
    autoRecoverable: false,
    recoveries: [],
    ...partial,
  } as HealthItem
}

function makeReportWith(items: HealthItem[]): HealthReport {
  return {
    checkedAt: "2026-09-23T00:00:00.000Z",
    projectPath: "C:/proj",
    overall: "attention_required",
    items,
  }
}

const nullMetrics: KbMetrics = {
  canon_violation_rate: { value: null, unavailableReason: "seed-missing" },
  obligation_coverage: { value: null, unavailableReason: "seed-missing" },
  hard_injection_budget_usage: { value: null, unavailableReason: "no-hard-inject" },
  promotion_replay_success: { value: null, unavailableReason: "no-promotion" },
  truth_fold_drift: { value: null, unavailableReason: "no-truth" },
  gap_report_rate: { value: null, unavailableReason: "no-gaps" },
}

describe("DiagnosticsCenter — 状态/恢复/历史分支（增补）", () => {
  afterEach(cleanup)

  function baseProps(overrides: Record<string, unknown> = {}) {
    return {
      report: makeReport(),
      historyView: [],
      bundlePreview: null,
      loading: false,
      recovering: null,
      recoverNote: null,
      bundleNote: null,
      onRecheck: () => undefined,
      onRecover: () => undefined,
      onPreviewBundle: () => undefined,
      onExportBundle: () => undefined,
      ...overrides,
    }
  }

  it("unavailable 状态徽标（与 unknown 同色不同分支）", () => {
    render(
      <DiagnosticsCenter
        {...baseProps({ report: makeReportWith([makeItem({ id: "net", status: "unavailable", objectName: "远端服务" })]) })}
      />,
    )
    expect(screen.getByTestId("health-status-net").textContent).toBe("不可用")
    expect(screen.getByTestId("diagnostics-overall").textContent).toContain("1 项")
  })

  it("历史溯源分支：重命名→新路径 / 不可关联 / 缺失 / 空摘要", () => {
    const renamed = {
      entry: {
        id: "renamed::d1",
        target: "out/renamed.pdf",
        chapterPath: "QM/chapters/old.md",
        contentDigest: "d1",
        confirmedDigest: "d1",
        chapterNumber: 5,
        chapterTitle: "第五章",
        sessionId: "sess-r",
        conversationId: "c-r",
        userRequest: "req",
        pages: 2,
        bytesWritten: 50,
        font: "cjk",
        exportedAt: "2026-09-23T00:00:00Z",
      },
      provenance: {
        exportId: "renamed::d1",
        confirmedVersion: { confirmedDigest: "d1", contentDigest: "d1" },
        run: { sessionId: "sess-r", conversationId: "c-r", userRequest: "req", resolvable: true },
        sourceAsset: {
          chapterPath: "QM/chapters/old.md",
          chapterNumber: 5,
          existsAtRecordedPath: false,
          resolvedPath: "QM/chapters/new.md",
          reachable: true,
        },
        output: {
          target: "out/renamed.pdf",
          exists: true,
          pages: 2,
          bytesWritten: 50,
          font: "cjk",
          exportedAt: "2026-09-23T00:00:00Z",
        },
        status: "available",
        projectPath: "C:/proj",
      },
      status: "available",
    }
    const missing = {
      entry: {
        id: "missing::d2",
        target: "",
        chapterPath: "",
        contentDigest: "d2",
        confirmedDigest: "",
        chapterNumber: 6,
        chapterTitle: "第六章",
        sessionId: "",
        conversationId: "",
        userRequest: "",
        pages: 0,
        bytesWritten: 0,
        font: "",
        exportedAt: "2026-09-23T00:00:00Z",
      },
      provenance: {
        exportId: "missing::d2",
        confirmedVersion: { confirmedDigest: "", contentDigest: "d2" },
        run: { sessionId: "", conversationId: "", userRequest: "", resolvable: false },
        sourceAsset: {
          chapterPath: "",
          chapterNumber: 6,
          existsAtRecordedPath: false,
          resolvedPath: "",
          reachable: false,
        },
        output: { target: "", exists: false, pages: 0, bytesWritten: 0, font: "", exportedAt: "" },
        status: "source_missing",
        projectPath: "C:/proj",
      },
      status: "source_missing",
    }
    render(<DiagnosticsCenter {...baseProps({ historyView: [renamed, missing] })} />)
    fireEvent.click(screen.getByTestId("export-open-renamed::d1"))
    const provRenamed = screen.getByTestId("export-provenance-renamed::d1")
    expect(provRenamed.textContent).toContain("已重命名→QM/chapters/new.md")
    expect(provRenamed.textContent).toContain("sess-r / c-r")
    fireEvent.click(screen.getByTestId("export-open-missing::d2"))
    const provMissing = screen.getByTestId("export-provenance-missing::d2")
    expect(provMissing.textContent).toContain("不可关联")
    expect(provMissing.textContent).toContain("无会话")
    expect(provMissing.textContent).toContain("无）")
    expect(provMissing.textContent).toContain("缺失")
    expect(screen.getByTestId("export-status-missing::d2").textContent).toBe("源缺失")
  })

  it.each([
    ["output_missing", "产物缺失"],
    ["partially_available", "部分可用"],
    ["invalid", "记录损坏"],
  ] as const)("历史状态 %s 显示为 %s", (status, zh) => {
    const base = makeHistory()[0]
    const entry = { ...base, status, provenance: { ...base.provenance, status } }
    render(<DiagnosticsCenter {...baseProps({ historyView: [entry] })} />)
    expect(screen.getByTestId(`export-status-${base.entry.id}`).textContent).toBe(zh)
    cleanup()
  })

  it("confirm 级恢复按钮带需确认后缀 + 二次确认标题", () => {
    render(
      <DiagnosticsCenter
        {...baseProps({
          report: makeReportWith([
            makeItem({
              id: "migrate",
              status: "degraded",
              recoveries: [
                { id: "do-it", label: "执行迁移", level: "confirm", idempotent: false, reversible: false, run: async () => ({ ok: true, detail: "ok" }) },
              ],
            }),
          ]),
        })}
      />,
    )
    const btn = screen.getByTestId("recover-migrate-do-it")
    expect(btn.textContent).toContain("需确认")
    expect(btn.getAttribute("title")).toContain("二次确认")
  })

  it("recovering 忙：当前按钮显示执行中，其余禁用", () => {
    const onRecover = vi.fn()
    render(
      <DiagnosticsCenter {...baseProps({ recovering: "search_index:rebuild-fts", onRecover })} />,
    )
    const busy = screen.getByTestId("recover-search_index-rebuild-fts")
    expect(busy.textContent).toContain("执行中")
    expect(busy.hasAttribute("disabled")).toBe(true)
    expect(screen.getByTestId("recover-run-resume-run").hasAttribute("disabled")).toBe(true)
  })

  it("详情展开：技术详情+可自动恢复；无错误码时不渲染错误行", () => {
    render(
      <DiagnosticsCenter
        {...baseProps({
          report: makeReportWith([
            makeItem({ id: "idx", status: "degraded", autoRecoverable: true, technicalDetail: "stale; docs=3" }),
          ]),
        })}
      />,
    )
    fireEvent.click(screen.getByTestId("health-expand-idx"))
    expect(screen.getByTestId("health-evidence-idx")).toBeTruthy()
    expect(screen.queryByTestId("health-error-idx")).toBeNull()
    const region = screen.getByRole("region", { name: "对象-idx详情" })
    expect(region.textContent).toContain("可自动恢复：是")
    expect(region.textContent).toContain("stale; docs=3")
  })

  it("空恢复列表：无执行按钮、无手动文字（非崩溃）", () => {
    const { container } = render(
      <DiagnosticsCenter {...baseProps({ report: makeReportWith([makeItem({ id: "bare", recoveries: [] })]) })} />,
    )
    expect(container.querySelector('[data-testid^="recover-"]')).toBeNull()
    expect(screen.getByTestId("health-item-bare").textContent).not.toContain("需手动处理")
  })

  it("稀疏预览（未定义数组）渲染不崩且保留导出按钮", () => {
    const sparse = { ...makePreview(), included: undefined, excluded: undefined, sanitizedFields: undefined }
    render(<DiagnosticsCenter {...baseProps({ bundlePreview: sparse })} />)
    expect(screen.getByTestId("bundle-preview")).toBeTruthy()
    expect(screen.getByTestId("bundle-export-btn")).toBeTruthy()
  })

  it("提示条/加载态/回调透传：recoverNote + bundleNote + 生成预览/导出回调", () => {
    const onPreviewBundle = vi.fn()
    const onExportBundle = vi.fn()
    render(
      <DiagnosticsCenter
        {...baseProps({
          bundlePreview: makePreview(),
          loading: true,
          recoverNote: "恢复成功：indexed=5",
          bundleNote: "诊断包已导出：C:/out.json",
          onPreviewBundle,
          onExportBundle,
        })}
      />,
    )
    expect(screen.getByTestId("recover-note").textContent).toContain("indexed=5")
    expect(screen.getByTestId("bundle-note").textContent).toContain("C:/out.json")
    const recheck = screen.getByTestId("diagnostics-recheck")
    expect(recheck.hasAttribute("disabled")).toBe(true)
    expect(recheck.textContent).toContain("检测中")
    fireEvent.click(screen.getByTestId("bundle-preview-btn"))
    expect(onPreviewBundle).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId("bundle-export-btn"))
    expect(onExportBundle).toHaveBeenCalledTimes(1)
  })

  it("kbMetrics 缺省不渲染面板；传入则渲染 6 指标 N/A", () => {
    const { unmount } = render(<DiagnosticsCenter {...baseProps()} />)
    expect(screen.queryByTestId("kb-health-view")).toBeNull()
    unmount()
    render(<DiagnosticsCenter {...baseProps({ kbMetrics: nullMetrics })} />)
    expect(screen.getByTestId("kb-health-view")).toBeTruthy()
    expect(screen.getByTestId("kb-metric-truth_fold_drift-na")).toBeTruthy()
  })
})

/**
 * 宿主容器用例要穿过动态 import + 异步采集链路，默认 1000ms 在 4-worker 并发争抢下
 * 会假红（项目已记录的 A 类 flaky，见 vite.config.ts poolOptions 注释与
 * testTimeout=15000 的取值理由）。这里显式放宽到 5s，仍远小于 testTimeout，
 * 真回归（元素永不出现）依旧会红。
 */
const waitForHost = (fn: () => void) => waitFor(fn, { timeout: 5000 })

describe("DiagnosticsCenterView — 宿主容器（增补）", () => {
  afterEach(cleanup)

  function resetAll() {
    wikiState.project = null
    diagStubs.collectHealthReport.mockReset()
    diagStubs.collectKbMetricsLive.mockReset()
    diagStubs.loadExportHistoryView.mockReset()
    diagStubs.loadNovelSessionStatus.mockReset()
    diagStubs.buildDiagnosticBundleOverride = null
    diagStubs.collectAuthorizedBundleOverride = null
    vi.mocked(ask).mockReset()
    vi.mocked(pickSave).mockReset()
    vi.mocked(writeFileAtomic).mockReset()
  }

  function withProject() {
    wikiState.project = { id: "p1", name: "p", path: "C:/proj" }
  }

  const liveMetrics: KbMetrics = {
    ...nullMetrics,
    hard_injection_budget_usage: { value: 0.2 },
  }

  it("无项目 → 空态（不触发采集）", () => {
    resetAll()
    render(<DiagnosticsCenterView />)
    expect(screen.getByTestId("diagnostics-center-empty")).toBeTruthy()
    expect(diagStubs.collectHealthReport).not.toHaveBeenCalled()
  })

  it("采集中 → 加载态", async () => {
    resetAll()
    withProject()
    diagStubs.collectHealthReport.mockReturnValue(new Promise(() => {}))
    diagStubs.collectKbMetricsLive.mockResolvedValue(liveMetrics)
    diagStubs.loadExportHistoryView.mockResolvedValue([])
    const { unmount } = render(<DiagnosticsCenterView />)
    await waitForHost(() => expect(screen.getByTestId("diagnostics-center-loading")).toBeTruthy())
    unmount()
  })

  it("采集成功 → 主视图 + KB 面板 + 重新检测透传", async () => {
    resetAll()
    withProject()
    diagStubs.collectHealthReport.mockResolvedValue(makeReport())
    diagStubs.collectKbMetricsLive.mockResolvedValue(liveMetrics)
    diagStubs.loadExportHistoryView.mockResolvedValue(makeHistory())
    render(<DiagnosticsCenterView />)
    await waitForHost(() => expect(screen.getByTestId("diagnostics-center")).toBeTruthy())
    expect(screen.getByTestId("kb-health-view")).toBeTruthy()
    expect(diagStubs.collectHealthReport).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId("diagnostics-recheck"))
    await waitForHost(() => expect(diagStubs.collectHealthReport).toHaveBeenCalledTimes(2))
  })

  it("KB 采集失败 → 诚实降级（主视图照常、无 KB 面板）", async () => {
    resetAll()
    withProject()
    diagStubs.collectHealthReport.mockResolvedValue(makeReport())
    diagStubs.collectKbMetricsLive.mockRejectedValue(new Error("no bridge"))
    diagStubs.loadExportHistoryView.mockResolvedValue([])
    render(<DiagnosticsCenterView />)
    await waitForHost(() => expect(screen.getByTestId("diagnostics-center")).toBeTruthy())
    expect(screen.queryByTestId("kb-health-view")).toBeNull()
  })

  it("auto 恢复成功 → 成功提示并重刷报告", async () => {
    resetAll()
    withProject()
    diagStubs.collectHealthReport.mockResolvedValue(makeReport())
    diagStubs.collectKbMetricsLive.mockResolvedValue(liveMetrics)
    diagStubs.loadExportHistoryView.mockResolvedValue([])
    render(<DiagnosticsCenterView />)
    await waitForHost(() => expect(screen.getByTestId("recover-search_index-rebuild-fts")).toBeTruthy())
    fireEvent.click(screen.getByTestId("recover-search_index-rebuild-fts"))
    await waitForHost(() => expect(screen.getByTestId("recover-note")).toBeTruthy())
    expect(screen.getByTestId("recover-note").textContent).toContain("恢复成功")
    await waitForHost(() => expect(diagStubs.collectHealthReport.mock.calls.length).toBeGreaterThanOrEqual(2))
  })

  it("confirm 恢复：默认 ask 未确认 → 不执行；确认后执行并提示", async () => {
    const run = vi.fn(async () => ({ ok: true, detail: "migrated" }))
    const confirmReport = makeReportWith([
      makeItem({
        id: "migrate",
        status: "degraded",
        recoveries: [{ id: "do-it", label: "执行迁移", level: "confirm", idempotent: false, reversible: false, run }],
      }),
    ])
    resetAll()
    withProject()
    diagStubs.collectHealthReport.mockResolvedValue(confirmReport)
    diagStubs.collectKbMetricsLive.mockResolvedValue(liveMetrics)
    diagStubs.loadExportHistoryView.mockResolvedValue([])
    render(<DiagnosticsCenterView />)
    await waitForHost(() => expect(screen.getByTestId("recover-migrate-do-it")).toBeTruthy())
    // 默认 ask 返回 undefined（假值）→ 不执行；并验证 confirmActionPrompt 正确透传 { label } 插值（不消费为空串）
    i18nStubs.t.mockClear()
    fireEvent.click(screen.getByTestId("recover-migrate-do-it"))
    await waitForHost(() => expect(vi.mocked(ask)).toHaveBeenCalledTimes(1))
    expect(i18nStubs.t).toHaveBeenCalledWith(
      "diagnostics.confirmActionPrompt",
      expect.objectContaining({ label: "执行迁移" }),
    )
    expect(vi.mocked(ask)).toHaveBeenCalledWith(
      expect.objectContaining({ message: "执行「执行迁移」？", variant: "destructive" }),
    )
    expect(run).not.toHaveBeenCalled()
    // 确认后执行
    vi.mocked(ask).mockResolvedValueOnce(true)
    fireEvent.click(screen.getByTestId("recover-migrate-do-it"))
    await waitForHost(() => expect(run).toHaveBeenCalledTimes(1))
    await waitForHost(() => expect(screen.getByTestId("recover-note").textContent).toContain("migrated"))
  })

  it("恢复未完成（ok=false）与抛错 → 分级提示", async () => {
    const failReport = makeReportWith([
      makeItem({
        id: "a",
        status: "degraded",
        recoveries: [{ id: "no", label: "不行", level: "auto", idempotent: true, reversible: true, run: async () => ({ ok: false, detail: "skip" }) }],
      }),
      makeItem({
        id: "b",
        status: "degraded",
        recoveries: [{ id: "boom", label: "炸", level: "auto", idempotent: true, reversible: true, run: async () => { throw new Error("EIO") } }],
      }),
    ])
    resetAll()
    withProject()
    diagStubs.collectHealthReport.mockResolvedValue(failReport)
    diagStubs.collectKbMetricsLive.mockResolvedValue(liveMetrics)
    diagStubs.loadExportHistoryView.mockResolvedValue([])
    render(<DiagnosticsCenterView />)
    await waitForHost(() => expect(screen.getByTestId("recover-a-no")).toBeTruthy())
    fireEvent.click(screen.getByTestId("recover-a-no"))
    await waitForHost(() => expect(screen.getByTestId("recover-note").textContent).toContain("恢复未完成"))
    fireEvent.click(screen.getByTestId("recover-b-boom"))
    await waitForHost(() => expect(screen.getByTestId("recover-note").textContent).toContain("恢复失败"))
    expect(screen.getByTestId("recover-note").textContent).toContain("EIO")
  })

  it("诊断包：生成预览（含会话）→ 确认导出写盘并更新位置", async () => {
    resetAll()
    withProject()
    diagStubs.collectHealthReport.mockResolvedValue(makeReport())
    diagStubs.collectKbMetricsLive.mockResolvedValue(liveMetrics)
    diagStubs.loadExportHistoryView.mockResolvedValue(makeHistory())
    diagStubs.loadNovelSessionStatus.mockResolvedValue({
      status: "interrupted",
      session_id: "sess-i",
      current_task: null,
    })
    vi.mocked(pickSave).mockResolvedValueOnce("C:/out/diagnostic-bundle.json")
    vi.mocked(writeFileAtomic).mockResolvedValueOnce(undefined as never)
    render(<DiagnosticsCenterView />)
    await waitForHost(() => expect(screen.getByTestId("diagnostics-center")).toBeTruthy())
    fireEvent.click(screen.getByTestId("bundle-preview-btn"))
    await waitForHost(() => expect(screen.getByTestId("bundle-preview")).toBeTruthy())
    vi.mocked(ask).mockResolvedValueOnce(true)
    fireEvent.click(screen.getByTestId("bundle-export-btn"))
    await waitForHost(() => expect(screen.getByTestId("bundle-note")).toBeTruthy())
    expect(vi.mocked(pickSave)).toHaveBeenCalledWith({
      defaultPath: "diagnostic-bundle.json",
      filters: [{ name: "JSON", extensions: ["json"] }],
    })
    expect(screen.getByTestId("bundle-note").textContent).toContain("诊断包已导出")
    expect(vi.mocked(ask)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(writeFileAtomic)).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("bundle-preview").textContent).toContain("C:/out/diagnostic-bundle.json")
  })

  it("诊断包：会话缺失（null）仍可预览；取消保存 → 已取消导出", async () => {
    resetAll()
    withProject()
    diagStubs.collectHealthReport.mockResolvedValue(makeReport())
    diagStubs.collectKbMetricsLive.mockResolvedValue(liveMetrics)
    diagStubs.loadExportHistoryView.mockResolvedValue([])
    diagStubs.loadNovelSessionStatus.mockResolvedValue(null)
    render(<DiagnosticsCenterView />)
    await waitForHost(() => expect(screen.getByTestId("diagnostics-center")).toBeTruthy())
    fireEvent.click(screen.getByTestId("bundle-preview-btn"))
    await waitForHost(() => expect(screen.getByTestId("bundle-preview")).toBeTruthy())
    // save 默认返回 undefined（取消）
    fireEvent.click(screen.getByTestId("bundle-export-btn"))
    await waitForHost(() => expect(screen.getByTestId("bundle-note").textContent).toContain("已取消导出"))
    expect(vi.mocked(writeFileAtomic)).not.toHaveBeenCalled()
  })

  it("诊断包：会话读取抛错 → 降级为无会话预览", async () => {
    resetAll()
    withProject()
    diagStubs.collectHealthReport.mockResolvedValue(makeReport())
    diagStubs.collectKbMetricsLive.mockResolvedValue(liveMetrics)
    diagStubs.loadExportHistoryView.mockResolvedValue([])
    diagStubs.loadNovelSessionStatus.mockRejectedValue(new Error("no status"))
    render(<DiagnosticsCenterView />)
    await waitForHost(() => expect(screen.getByTestId("diagnostics-center")).toBeTruthy())
    fireEvent.click(screen.getByTestId("bundle-preview-btn"))
    await waitForHost(() => expect(screen.getByTestId("bundle-preview")).toBeTruthy())
  })

  // ── 重入/契约漂移守卫（增补：原有用例保留不动）──────────────────────────────
  // handleRecover 的两个早退守卫此前无入口：一个是「已有恢复在执行中」的重入闸，
  // 一个是「上游给的恢复动作没有执行体」的契约漂移闸。二者都是防并发/防脏数据的
  // 防御守卫，必须证明它们真的拦得住（重入闸的 UI 层实证：恢复期间其余按钮 disabled；
  // 即使事件派发到 disabled 按钮，React 也不会触发 onClick）。
  it("恢复执行中再触发其它恢复 → 被重入保护拦下（不并发第二个恢复）", async () => {
    const hanging = vi.fn(() => new Promise<{ ok: boolean; detail: string }>(() => {}))
    const other = vi.fn(async () => ({ ok: true, detail: "other" }))
    const report = makeReportWith([
      makeItem({
        id: "a",
        status: "degraded",
        recoveries: [{ id: "go", label: "执行A", level: "auto", idempotent: true, reversible: true, run: hanging }],
      }),
      makeItem({
        id: "b",
        status: "degraded",
        recoveries: [{ id: "go", label: "执行B", level: "auto", idempotent: true, reversible: true, run: other }],
      }),
    ])
    resetAll()
    withProject()
    diagStubs.collectHealthReport.mockResolvedValue(report)
    diagStubs.collectKbMetricsLive.mockResolvedValue(liveMetrics)
    diagStubs.loadExportHistoryView.mockResolvedValue([])
    render(<DiagnosticsCenterView />)
    await waitForHost(() => expect(screen.getByTestId("recover-a-go")).toBeTruthy())
    fireEvent.click(screen.getByTestId("recover-a-go"))
    await waitForHost(() => expect(screen.getByTestId("recover-a-go").textContent).toContain("执行中"))
    // 其它恢复按钮在恢复期间一律 disabled（重入闸的第一层）
    expect(screen.getByTestId("recover-b-go").hasAttribute("disabled")).toBe(true)
    // 即便点击事件被派发到 disabled 按钮，也不得启动第二个恢复
    fireEvent.click(screen.getByTestId("recover-b-go"))
    await waitForHost(() => expect(screen.getByTestId("recover-a-go").textContent).toContain("执行中"))
    expect(other).not.toHaveBeenCalled()
    expect(hanging).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId("recover-note")).toBeNull()
    // 只采过一次报告（没被第二个恢复的 finally 重刷）
    expect(diagStubs.collectHealthReport).toHaveBeenCalledTimes(1)
  })

  it("上游恢复动作缺 run（契约漂移）→ 点击被守卫拦下：不弹确认、不执行、不产提示", async () => {
    const report = makeReportWith([
      makeItem({
        id: "drift",
        status: "degraded",
        recoveries: [
          {
            id: "no-run",
            label: "缺执行体",
            level: "confirm",
            idempotent: true,
            reversible: true,
          } as unknown as HealthItem["recoveries"][number],
        ],
      }),
    ])
    resetAll()
    withProject()
    diagStubs.collectHealthReport.mockResolvedValue(report)
    diagStubs.collectKbMetricsLive.mockResolvedValue(liveMetrics)
    diagStubs.loadExportHistoryView.mockResolvedValue([])
    render(<DiagnosticsCenterView />)
    await waitForHost(() => expect(screen.getByTestId("recover-drift-no-run")).toBeTruthy())
    fireEvent.click(screen.getByTestId("recover-drift-no-run"))
    await waitForHost(() => expect(screen.getByTestId("recover-drift-no-run")).toBeTruthy())
    expect(vi.mocked(ask)).not.toHaveBeenCalled()
    expect(screen.queryByTestId("recover-note")).toBeNull()
    expect(diagStubs.collectHealthReport).toHaveBeenCalledTimes(1)
  })

  // ── U4-08：异常展示 / 重试 / 构包捕获 / 并发与项目切换竞态（5 组单测）────
  it("U4-08-1：首次 collectHealthReport 失败 → 退出 loading 展示错误态并支持重试恢复", async () => {
    resetAll()
    withProject()
    diagStubs.collectHealthReport
      .mockRejectedValueOnce(new Error("health io down"))
      .mockResolvedValueOnce(makeReport())
    diagStubs.collectKbMetricsLive.mockResolvedValue(liveMetrics)
    diagStubs.loadExportHistoryView.mockResolvedValue([])
    render(<DiagnosticsCenterView />)
    const errBox = await waitFor(() => screen.getByTestId("diagnostics-center-error"), { timeout: 5000 })
    expect(errBox).toHaveAttribute("role", "alert")
    expect(errBox.textContent).toContain("health io down")
    expect(screen.queryByTestId("diagnostics-center-loading")).toBeNull()
    fireEvent.click(screen.getByTestId("diagnostics-retry"))
    await waitForHost(() => expect(screen.getByTestId("diagnostics-center")).toBeTruthy())
    expect(screen.queryByTestId("diagnostics-center-error")).toBeNull()
    expect(diagStubs.collectHealthReport).toHaveBeenCalledTimes(2)
  })

  it("U4-08-2：首次 loadExportHistoryView 失败 → 展示错误态并可重试恢复", async () => {
    resetAll()
    withProject()
    diagStubs.collectHealthReport.mockResolvedValue(makeReport())
    diagStubs.collectKbMetricsLive.mockResolvedValue(liveMetrics)
    diagStubs.loadExportHistoryView
      .mockRejectedValueOnce(new Error("history corrupt"))
      .mockResolvedValueOnce(makeHistory())
    render(<DiagnosticsCenterView />)
    const errBox = await waitFor(() => screen.getByTestId("diagnostics-center-error"), { timeout: 5000 })
    expect(errBox).toHaveAttribute("role", "alert")
    expect(errBox.textContent).toContain("history corrupt")
    fireEvent.click(screen.getByTestId("diagnostics-retry"))
    await waitForHost(() => expect(screen.getByTestId("diagnostics-center")).toBeTruthy())
    expect(screen.getByTestId("history-view-list")).toBeTruthy()
  })

  it("U4-08-3：已有报告后重检失败 → 保留原报告并展示 recheck-error，再次成功后清空", async () => {
    resetAll()
    withProject()
    diagStubs.collectHealthReport
      .mockResolvedValueOnce(makeReport())
      .mockRejectedValueOnce(new Error("recheck timeout"))
      .mockResolvedValueOnce(makeReport())
    diagStubs.collectKbMetricsLive.mockResolvedValue(liveMetrics)
    diagStubs.loadExportHistoryView.mockResolvedValue([])
    render(<DiagnosticsCenterView />)
    await waitForHost(() => expect(screen.getByTestId("diagnostics-center")).toBeTruthy())
    fireEvent.click(screen.getByTestId("diagnostics-recheck"))
    const recheckErr = await waitFor(() => screen.getByTestId("diagnostics-center-recheck-error"), { timeout: 5000 })
    expect(recheckErr).toHaveAttribute("role", "alert")
    expect(recheckErr.textContent).toContain("recheck timeout")
    // 原报告内容保持可见
    expect(screen.getByTestId("diagnostics-overall")).toBeTruthy()
    fireEvent.click(screen.getByTestId("diagnostics-recheck"))
    await waitForHost(() => expect(screen.queryByTestId("diagnostics-center-recheck-error")).toBeNull())
  })

  it("U4-08-4：handlePreviewBundle 构包抛错 → 捕获并在 bundle-note 展示错误", async () => {
    resetAll()
    withProject()
    diagStubs.collectHealthReport.mockResolvedValue(makeReport())
    diagStubs.collectKbMetricsLive.mockResolvedValue(liveMetrics)
    diagStubs.loadExportHistoryView.mockResolvedValue([])
    diagStubs.loadNovelSessionStatus.mockResolvedValue(null)
    diagStubs.buildDiagnosticBundleOverride = () => {
      throw new Error("bundle serialize fail")
    }
    render(<DiagnosticsCenterView />)
    await waitForHost(() => expect(screen.getByTestId("diagnostics-center")).toBeTruthy())
    fireEvent.click(screen.getByTestId("bundle-preview-btn"))
    await waitForHost(() => expect(screen.getByTestId("bundle-note").textContent).toContain("bundle serialize fail"))
    expect(screen.queryByTestId("bundle-preview")).toBeNull()
  })

  it("U4-08-5：项目切换竞态 → 项目 A 慢请求迟到返回/报错不得覆盖项目 B 报告或污染错误态", async () => {
    resetAll()
    let rejectProjA!: (err: Error) => void
    const projAPromise = new Promise<HealthReport>((_res, rej) => { rejectProjA = rej })
    const reportB: HealthReport = {
      ...makeReport(),
      projectPath: "C:/projB",
      checkedAt: "2026-10-01T00:00:00.000Z",
      overall: "healthy",
      items: [makeItem({ id: "b-only", status: "healthy", objectName: "项目B专属项" })],
    }
    wikiState.project = { id: "pA", name: "projA", path: "C:/projA" }
    diagStubs.collectHealthReport.mockImplementation(({ projectPath }: { projectPath: string }) => {
      if (projectPath === "C:/projA") return projAPromise
      return Promise.resolve(reportB)
    })
    diagStubs.collectKbMetricsLive.mockResolvedValue(liveMetrics)
    diagStubs.loadExportHistoryView.mockResolvedValue([])

    const view = render(<DiagnosticsCenterView />)
    await waitForHost(() => expect(screen.getByTestId("diagnostics-center-loading")).toBeTruthy())

    // 切换到项目 B：先清空并完成项目 B 的采集
    wikiState.project = { id: "pB", name: "projB", path: "C:/projB" }
    view.rerender(<DiagnosticsCenterView />)
    await waitForHost(() => expect(screen.getByTestId("health-item-b-only")).toBeTruthy())

    // 此时项目 A 的旧请求迟到失败：不得触发 error 或覆盖项目 B 视图
    rejectProjA(new Error("stale projA error"))
    await new Promise((r) => setTimeout(r, 30))
    expect(screen.getByTestId("health-item-b-only")).toBeTruthy()
    expect(screen.queryByTestId("diagnostics-center-recheck-error")).toBeNull()
    expect(screen.queryByTestId("diagnostics-center-error")).toBeNull()
    view.unmount()
  })

  it("U-6v2：恢复动作在切换项目后 reject 时，不污染新项目的 recover-note", async () => {
    resetAll()
    let rejectRecover!: (err: Error) => void
    const runProjA = vi.fn(
      () => new Promise<{ ok: boolean; detail: string }>((_res, rej) => { rejectRecover = rej }),
    )
    const reportA: HealthReport = {
      ...makeReport(),
      projectPath: "C:/projA",
      items: [
        makeItem({
          id: "idx-a",
          status: "degraded",
          objectName: "项目A索引",
          recoveries: [
            { id: "rebuild-a", label: "重建A", level: "auto", idempotent: true, reversible: true, run: runProjA },
          ],
        }),
      ],
    }
    const reportB: HealthReport = {
      ...makeReport(),
      projectPath: "C:/projB",
      overall: "healthy",
      items: [makeItem({ id: "b-clean", status: "healthy", objectName: "项目B健康项" })],
    }

    wikiState.project = { id: "pA", name: "projA", path: "C:/projA" }
    diagStubs.collectHealthReport.mockImplementation(({ projectPath }: { projectPath: string }) =>
      Promise.resolve(projectPath === "C:/projA" ? reportA : reportB),
    )
    diagStubs.collectKbMetricsLive.mockResolvedValue(liveMetrics)
    diagStubs.loadExportHistoryView.mockResolvedValue([])

    const view = render(<DiagnosticsCenterView />)
    await waitForHost(() => expect(screen.getByTestId("recover-idx-a-rebuild-a")).toBeTruthy())

    // 在项目 A 启动恢复动作，动作保持挂起
    fireEvent.click(screen.getByTestId("recover-idx-a-rebuild-a"))
    await waitForHost(() => expect(runProjA).toHaveBeenCalledTimes(1))

    // 切换到项目 B 并等待项目 B 报告加载完成
    wikiState.project = { id: "pB", name: "projB", path: "C:/projB" }
    view.rerender(<DiagnosticsCenterView />)
    await waitForHost(() => expect(screen.getByTestId("health-item-b-clean")).toBeTruthy())
    const callsBeforeReject = diagStubs.collectHealthReport.mock.calls.length

    // 项目 A 的恢复动作迟到 reject：不得污染项目 B 的 recover-note，也不应触发旧项目重刷
    await act(async () => {
      rejectRecover(new Error("projA recovery failed"))
      await new Promise((r) => setTimeout(r, 30))
    })
    expect(screen.queryByTestId("recover-note")).toBeNull()
    expect(screen.getByTestId("health-item-b-clean")).toBeTruthy()
    expect(diagStubs.collectHealthReport).toHaveBeenCalledTimes(callsBeforeReject)
    view.unmount()
  })

  it("Rem-C：诊断包导出在 writeFileAtomic 挂起期间切换项目 → 迟到完成不得污染项目 B 提示或预览", async () => {
    resetAll()
    let resolveWrite!: () => void
    const reportA: HealthReport = {
      ...makeReport(),
      projectPath: "C:/projA",
      items: [makeItem({ id: "a-only", status: "healthy", objectName: "项目A专属项" })],
    }
    const reportB: HealthReport = {
      ...makeReport(),
      projectPath: "C:/projB",
      overall: "healthy",
      items: [makeItem({ id: "b-clean", status: "healthy", objectName: "项目B健康项" })],
    }

    wikiState.project = { id: "pA", name: "projA", path: "C:/projA" }
    diagStubs.collectHealthReport.mockImplementation(({ projectPath }: { projectPath: string }) =>
      Promise.resolve(projectPath === "C:/projA" ? reportA : reportB),
    )
    diagStubs.collectKbMetricsLive.mockResolvedValue(liveMetrics)
    diagStubs.loadExportHistoryView.mockResolvedValue([])
    diagStubs.loadNovelSessionStatus.mockResolvedValue(null)
    vi.mocked(pickSave).mockResolvedValueOnce("C:/out/projA-bundle.json")
    vi.mocked(ask).mockResolvedValueOnce(true)
    vi.mocked(writeFileAtomic).mockImplementationOnce(
      () => new Promise<void>((res) => { resolveWrite = res }) as never,
    )

    const view = render(<DiagnosticsCenterView />)
    await waitForHost(() => expect(screen.getByTestId("health-item-a-only")).toBeTruthy())
    fireEvent.click(screen.getByTestId("bundle-preview-btn"))
    await waitForHost(() => expect(screen.getByTestId("bundle-preview")).toBeTruthy())

    // 在项目 A 启动导出，save 和 ask 通过，writeFileAtomic 保持挂起
    fireEvent.click(screen.getByTestId("bundle-export-btn"))
    await waitForHost(() => expect(vi.mocked(writeFileAtomic)).toHaveBeenCalledTimes(1))

    // 切换到项目 B 并等待项目 B 视图就绪
    wikiState.project = { id: "pB", name: "projB", path: "C:/projB" }
    view.rerender(<DiagnosticsCenterView />)
    await waitForHost(() => expect(screen.getByTestId("health-item-b-clean")).toBeTruthy())
    expect(screen.queryByTestId("bundle-preview")).toBeNull()

    // 项目 A 的 writeFileAtomic 迟到 resolve：不得向项目 B 写入「诊断包已导出」或旧预览
    await act(async () => {
      resolveWrite()
      await new Promise((r) => setTimeout(r, 30))
    })
    expect(screen.queryByTestId("bundle-note")).toBeNull()
    expect(screen.queryByTestId("bundle-preview")).toBeNull()
    expect(screen.getByTestId("health-item-b-clean")).toBeTruthy()
    view.unmount()
  })

  it("Rem-C：诊断包导出在 save 挂起期间切换项目后取消 → 不得向项目 B 写入「已取消导出」", async () => {
    resetAll()
    let resolveSave!: (value: string | null) => void
    const reportA: HealthReport = {
      ...makeReport(),
      projectPath: "C:/projA",
      items: [makeItem({ id: "a-only", status: "healthy", objectName: "项目A专属项" })],
    }
    const reportB: HealthReport = {
      ...makeReport(),
      projectPath: "C:/projB",
      overall: "healthy",
      items: [makeItem({ id: "b-clean", status: "healthy", objectName: "项目B健康项" })],
    }

    wikiState.project = { id: "pA", name: "projA", path: "C:/projA" }
    diagStubs.collectHealthReport.mockImplementation(({ projectPath }: { projectPath: string }) =>
      Promise.resolve(projectPath === "C:/projA" ? reportA : reportB),
    )
    diagStubs.collectKbMetricsLive.mockResolvedValue(liveMetrics)
    diagStubs.loadExportHistoryView.mockResolvedValue([])
    diagStubs.loadNovelSessionStatus.mockResolvedValue(null)
    vi.mocked(pickSave).mockImplementationOnce(
      () => new Promise<string | null>((res) => { resolveSave = res }),
    )

    const view = render(<DiagnosticsCenterView />)
    await waitForHost(() => expect(screen.getByTestId("health-item-a-only")).toBeTruthy())
    fireEvent.click(screen.getByTestId("bundle-preview-btn"))
    await waitForHost(() => expect(screen.getByTestId("bundle-preview")).toBeTruthy())

    // 在项目 A 启动导出，save 对话框保持挂起
    fireEvent.click(screen.getByTestId("bundle-export-btn"))
    await waitForHost(() => expect(vi.mocked(pickSave)).toHaveBeenCalledTimes(1))

    // 切换到项目 B 并等待项目 B 视图就绪
    wikiState.project = { id: "pB", name: "projB", path: "C:/projB" }
    view.rerender(<DiagnosticsCenterView />)
    await waitForHost(() => expect(screen.getByTestId("health-item-b-clean")).toBeTruthy())

    // 用户取消旧对话框（返回 null）：不得向项目 B 写入「已取消导出。」
    await act(async () => {
      resolveSave(null)
      await new Promise((r) => setTimeout(r, 30))
    })
    expect(screen.queryByTestId("bundle-note")).toBeNull()
    expect(vi.mocked(ask)).not.toHaveBeenCalled()
    expect(vi.mocked(writeFileAtomic)).not.toHaveBeenCalled()
    view.unmount()
  })

  it("Rem-C：诊断包导出在 ask 取消与 writeFileAtomic 失败时给出准确提示；ask 挂起期切项目不写盘", async () => {
    resetAll()
    withProject()
    diagStubs.collectHealthReport.mockResolvedValue(makeReport())
    diagStubs.collectKbMetricsLive.mockResolvedValue(liveMetrics)
    diagStubs.loadExportHistoryView.mockResolvedValue([])
    diagStubs.loadNovelSessionStatus.mockResolvedValue(null)

    const view = render(<DiagnosticsCenterView />)
    await waitForHost(() => expect(screen.getByTestId("diagnostics-center")).toBeTruthy())
    fireEvent.click(screen.getByTestId("bundle-preview-btn"))
    await waitForHost(() => expect(screen.getByTestId("bundle-preview")).toBeTruthy())

    // 1. ask 返回 false → 同项目显示「已取消导出。」且不写盘
    vi.mocked(pickSave).mockResolvedValueOnce("C:/out/cancel.json")
    vi.mocked(ask).mockResolvedValueOnce(false)
    fireEvent.click(screen.getByTestId("bundle-export-btn"))
    await waitForHost(() => expect(screen.getByTestId("bundle-note").textContent).toContain("已取消导出"))
    expect(vi.mocked(writeFileAtomic)).not.toHaveBeenCalled()

    // 2. writeFileAtomic 抛错 → 同项目显示「诊断包导出失败：disk full」
    vi.mocked(pickSave).mockResolvedValueOnce("C:/out/fail.json")
    vi.mocked(ask).mockResolvedValueOnce(true)
    vi.mocked(writeFileAtomic).mockRejectedValueOnce(new Error("disk full"))
    fireEvent.click(screen.getByTestId("bundle-export-btn"))
    await waitForHost(() => expect(screen.getByTestId("bundle-note").textContent).toContain("disk full"))
    expect(screen.getByTestId("bundle-note").textContent).toContain("诊断包导出失败")

    // 3. ask 挂起期间切换项目 → 切项目后确认也不得写盘或写提示
    let resolveAsk!: (v: boolean) => void
    const reportB: HealthReport = {
      ...makeReport(),
      projectPath: "C:/projB",
      overall: "healthy",
      items: [makeItem({ id: "b-clean", status: "healthy", objectName: "项目B健康项" })],
    }
    diagStubs.collectHealthReport.mockResolvedValue(reportB)
    vi.mocked(pickSave).mockResolvedValueOnce("C:/out/stale-ask.json")
    vi.mocked(ask).mockImplementationOnce(() => new Promise<boolean>((res) => { resolveAsk = res }))
    vi.mocked(writeFileAtomic).mockClear()
    fireEvent.click(screen.getByTestId("bundle-export-btn"))
    await waitForHost(() => expect(vi.mocked(ask)).toHaveBeenCalledTimes(3))

    wikiState.project = { id: "pB", name: "projB", path: "C:/projB" }
    view.rerender(<DiagnosticsCenterView />)
    await waitForHost(() => expect(screen.getByTestId("health-item-b-clean")).toBeTruthy())

    await act(async () => {
      resolveAsk(true)
      await new Promise((r) => setTimeout(r, 30))
    })
    expect(vi.mocked(writeFileAtomic)).not.toHaveBeenCalled()
    expect(screen.queryByTestId("bundle-note")).toBeNull()
    view.unmount()
  })
})

describe("DiagnosticsCenter — PromptRegistryPanel projectPath 传递（TASK-W4-05）", () => {
  afterEach(cleanup)

  it("有项目路径时向 PromptRegistryPanel 透传 report.projectPath 并渲染可编辑模式；无项目路径时降级只读不写盘", async () => {
    vi.mocked(readFile).mockRejectedValue(new Error("ENOENT"))
    const baseCallbacks = {
      historyView: [],
      bundlePreview: null,
      loading: false,
      recovering: null,
      recoverNote: null,
      bundleNote: null,
      onRecheck: () => undefined,
      onRecover: () => undefined,
      onPreviewBundle: () => undefined,
      onExportBundle: () => undefined,
    }

    const view = render(<DiagnosticsCenter report={makeReport()} {...baseCallbacks} />)
    expect(screen.getByTestId("prompt-overrides-section")).toBeTruthy()
    expect(screen.getByTestId("prompt-registry-writable-notice")).toBeTruthy()
    await waitForHost(() =>
      expect(vi.mocked(readFile)).toHaveBeenCalledWith("C:/proj/.novel/prompt-overrides.json"),
    )

    vi.mocked(readFile).mockClear()
    view.rerender(<DiagnosticsCenter report={{ ...makeReport(), projectPath: "" }} {...baseCallbacks} />)
    expect(screen.getByTestId("prompt-registry-readonly-notice")).toBeTruthy()
    expect(vi.mocked(readFile)).not.toHaveBeenCalled()
    view.unmount()
  })
})

describe("DiagnosticsCenterView — collectUserAuthorizedDiagnosticBundle 集成", () => {
  afterEach(() => {
    cleanup()
    diagStubs.collectAuthorizedBundleOverride = null
    vi.mocked(ask).mockReset()
    vi.mocked(pickSave).mockReset()
    vi.mocked(writeFileAtomic).mockReset()
  })

  it("用户触发预览与导出时附带脱敏 authorizedHealthBundle 摘要与 SHA-256 校验和", async () => {
    vi.mocked(ask).mockReset()
    vi.mocked(pickSave).mockReset()
    vi.mocked(writeFileAtomic).mockReset()
    wikiState.project = { id: "p-auth", name: "p", path: "C:/proj" }
    diagStubs.collectHealthReport.mockResolvedValue(makeReport())
    diagStubs.collectKbMetricsLive.mockResolvedValue(nullMetrics)
    diagStubs.loadExportHistoryView.mockResolvedValue(makeHistory())
    diagStubs.loadNovelSessionStatus.mockResolvedValue(null)

    const authSpy = vi.fn(async () => ({
      schemaVersion: "niko-buddy/novel-diagnostic-bundle@1" as const,
      generatedAt: "2026-12-03T12:00:00.000Z",
      authorizedByUser: true as const,
      redactedFieldsCount: 2,
      payload: {
        doctorExtras: { canonDualWriteEnabled: true, ftsIndexReady: true },
        snapshotSummary: { projectPathHint: "<PROJECT_ROOT>", exportEntryCount: 1 },
        metadata: {
          payloadSha256: "a".repeat(64),
          payloadBytes: 128,
          excludedCategories: ["raw_chapter_prose", "api_keys_and_tokens"],
        },
      },
    }))
    diagStubs.collectAuthorizedBundleOverride = authSpy
    vi.mocked(pickSave).mockResolvedValueOnce("C:/out/auth-bundle.json")
    vi.mocked(ask).mockResolvedValueOnce(true)
    vi.mocked(writeFileAtomic).mockResolvedValueOnce(undefined as never)

    try {
      render(<DiagnosticsCenterView />)
      await waitForHost(() => expect(screen.getByTestId("diagnostics-center")).toBeTruthy())
      fireEvent.click(screen.getByTestId("bundle-preview-btn"))
      await waitForHost(() => expect(screen.getByTestId("bundle-authorized-health")).toBeTruthy())

      expect(authSpy).toHaveBeenCalledWith(
        "C:/proj",
        expect.objectContaining({ userAuthorized: true }),
      )
      expect(screen.getByTestId("bundle-authorized-health").textContent).toContain("a".repeat(12))

      fireEvent.click(screen.getByTestId("bundle-export-btn"))
      await waitForHost(() => expect(vi.mocked(writeFileAtomic)).toHaveBeenCalledTimes(1))
      const writtenJson = vi.mocked(writeFileAtomic).mock.calls[0]?.[1]
      const parsed = JSON.parse(writtenJson)
      expect(parsed.schema).toBe("niko-buddy/diagnostic-bundle@1")
      expect(parsed.authorizedHealthBundle).toMatchObject({
        schemaVersion: "niko-buddy/novel-diagnostic-bundle@1",
        authorizedByUser: true,
        payloadSha256: "a".repeat(64),
        doctorExtras: { canonDualWriteEnabled: true, ftsIndexReady: true },
      })
    } finally {
      diagStubs.collectAuthorizedBundleOverride = null
    }
  })

  it("collectUserAuthorizedDiagnosticBundle 失败时优雅降级为 undefined，不阻断基础诊断包预览导出", async () => {
    wikiState.project = { id: "p-fallback", name: "p", path: "C:/proj" }
    diagStubs.collectHealthReport.mockResolvedValue(makeReport())
    diagStubs.collectKbMetricsLive.mockResolvedValue(nullMetrics)
    diagStubs.loadExportHistoryView.mockResolvedValue([])
    diagStubs.loadNovelSessionStatus.mockResolvedValue(null)
    diagStubs.collectAuthorizedBundleOverride = async () => {
      throw new Error("doctor extras failed")
    }
    vi.mocked(pickSave).mockResolvedValueOnce("C:/out/fallback-bundle.json")
    vi.mocked(ask).mockResolvedValueOnce(true)
    vi.mocked(writeFileAtomic).mockResolvedValueOnce(undefined as never)

    try {
      render(<DiagnosticsCenterView />)
      await waitForHost(() => expect(screen.getByTestId("diagnostics-center")).toBeTruthy())
      fireEvent.click(screen.getByTestId("bundle-preview-btn"))
      await waitForHost(() => expect(screen.getByTestId("bundle-preview")).toBeTruthy())
      expect(screen.queryByTestId("bundle-authorized-health")).toBeNull()

      fireEvent.click(screen.getByTestId("bundle-export-btn"))
      await waitForHost(() => expect(vi.mocked(writeFileAtomic)).toHaveBeenCalledTimes(1))
      const parsed = JSON.parse(vi.mocked(writeFileAtomic).mock.calls[0]?.[1])
      expect(parsed.schema).toBe("niko-buddy/diagnostic-bundle@1")
      expect(parsed.authorizedHealthBundle).toBeUndefined()
    } finally {
      diagStubs.collectAuthorizedBundleOverride = null
    }
  })
})

describe("DiagnosticsCenterView — Rust 日志附带与无项目全局诊断包导出", () => {
  afterEach(() => {
    cleanup()
    clearRecentLogs()
    useUpdaterStore.getState().clearUpdate()
    wikiState.project = null
    diagStubs.buildGlobalDiagnosticBundleOverride = null
    diagStubs.collectRecentRustDiagnosticLogsOverride = null
    diagStubs.collectAuthorizedBundleOverride = null
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
    vi.mocked(ask).mockReset()
    vi.mocked(pickSave).mockReset()
    vi.mocked(writeFileAtomic).mockReset()
    vi.restoreAllMocks()
  })

  it("项目态导出诊断包自动附带 Rust 崩溃/日志尾部、更新态与 LLM 错误分类汇总", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      logger.warn("llm.client", "non-error ignored")
      logger.error("ui.other", "non-llm scope ignored")
      logger.error("llm.provider", "429 rate limit exceeded")
      logger.error("llm.auth", "401 unauthorized key")
      logger.error("agent.stream", "request timeout")
      logger.error("provider.client", "503 service unavailable")
      logger.error("llm.client", "unexpected parse failure")
    } finally {
      errSpy.mockRestore()
      warnSpy.mockRestore()
    }
    useUpdaterStore.getState().setAvailableUpdate({ version: "2.52.0" })

    wikiState.project = { id: "p-rust", name: "Book", path: "C:/proj" }
    diagStubs.collectHealthReport.mockResolvedValue(makeReport())
    diagStubs.collectKbMetricsLive.mockResolvedValue(nullMetrics)
    diagStubs.loadExportHistoryView.mockResolvedValue([])
    diagStubs.loadNovelSessionStatus.mockResolvedValue(null)
    diagStubs.collectRecentRustDiagnosticLogsOverride = vi.fn(async () => ({
      appVersion: "2.51.0",
      os: "windows",
      arch: "x86_64",
      recentPanics: ["[panic_hook] panic at src/main.rs:10:1: boom"],
      logLines: ["ERROR rust tail line"],
    }))
    vi.mocked(pickSave).mockResolvedValueOnce("C:/out/with-rust.json")
    vi.mocked(ask).mockResolvedValueOnce(true)
    vi.mocked(writeFileAtomic).mockResolvedValueOnce(undefined as never)

    render(<DiagnosticsCenterView />)
    await waitForHost(() => expect(screen.getByTestId("diagnostics-center")).toBeTruthy())
    fireEvent.click(screen.getByTestId("bundle-preview-btn"))
    await waitForHost(() => expect(screen.getByTestId("bundle-preview")).toBeTruthy())
    fireEvent.click(screen.getByTestId("bundle-export-btn"))
    await waitForHost(() => expect(vi.mocked(writeFileAtomic)).toHaveBeenCalledTimes(1))

    const parsed = JSON.parse(vi.mocked(writeFileAtomic).mock.calls[0]?.[1] ?? "{}")
    expect(parsed.rustDiagnostics).toMatchObject({
      os: "windows",
      arch: "x86_64",
      recentPanics: ["[panic_hook] panic at src/main.rs:10:1: boom"],
      logLines: ["ERROR rust tail line"],
    })
    expect(parsed.updaterStatus).toEqual({ status: "available", latestVersion: "2.52.0" })
    expect(parsed.llmErrorSummary).toEqual({
      totalErrors: 5,
      byCategory: { rate_limit: 1, auth: 1, timeout: 1, server: 1, other: 1 },
    })
  })

  it("无项目模式：浏览器回落先预览再确认导出（含取消与 Blob 下载）", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {})
    try {
      logger.info("startup", "app initialized")
    } finally {
      infoSpy.mockRestore()
    }
    const createUrlSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:diag-global")
    const revokeUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})

    diagStubs.collectRecentRustDiagnosticLogsOverride = vi.fn(async () => null)

    render(<DiagnosticsCenterView />)
    expect(screen.getByTestId("diagnostics-center-empty")).toBeTruthy()
    fireEvent.click(screen.getByTestId("global-bundle-preview-btn"))
    await waitForHost(() => expect(screen.getByTestId("global-bundle-preview")).toBeTruthy())
    expect(screen.getByTestId("global-bundle-meta-summary").textContent).toContain("前端日志 1 条")

    // 取消确认 → 不触发下载
    vi.mocked(ask).mockResolvedValueOnce(false)
    fireEvent.click(screen.getByTestId("global-bundle-export-btn"))
    await waitForHost(() =>
      expect(screen.getByTestId("global-bundle-note").textContent).toContain("已取消导出"),
    )
    expect(createUrlSpy).not.toHaveBeenCalled()

    // 确认后触发浏览器 Blob 下载并释放 ObjectURL
    vi.mocked(ask).mockResolvedValueOnce(true)
    fireEvent.click(screen.getByTestId("global-bundle-export-btn"))
    await waitForHost(() =>
      expect(screen.getByTestId("global-bundle-note").textContent).toContain("diagnostic-bundle-global.json"),
    )
    expect(createUrlSpy).toHaveBeenCalledTimes(1)
    expect(clickSpy).toHaveBeenCalledTimes(1)
    expect(revokeUrlSpy).toHaveBeenCalledWith("blob:diag-global")
  })

  it("无项目模式：Tauri 桌面导出支持取消保存、取消确认、原子写盘与失败告警", async () => {
    ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    diagStubs.collectRecentRustDiagnosticLogsOverride = vi.fn(async () => ({
      appVersion: "2.51.0",
      os: "windows",
      arch: "x86_64",
      recentPanics: ["[panic_hook] sample"],
      logLines: ["INFO tail"],
    }))

    render(<DiagnosticsCenterView />)
    fireEvent.click(screen.getByTestId("global-bundle-preview-btn"))
    await waitForHost(() => expect(screen.getByTestId("global-bundle-preview")).toBeTruthy())
    expect(screen.getByTestId("global-bundle-meta-summary").textContent).toContain("Rust 日志 1 条")
    expect(screen.getByTestId("global-bundle-meta-summary").textContent).toContain("崩溃记录 1 条")

    // 1. pickSave 返回 null → 取消
    vi.mocked(pickSave).mockResolvedValueOnce(null)
    fireEvent.click(screen.getByTestId("global-bundle-export-btn"))
    await waitForHost(() =>
      expect(screen.getByTestId("global-bundle-note").textContent).toContain("已取消导出"),
    )

    // 2. requestConfirm 返回 false → 取消
    vi.mocked(pickSave).mockResolvedValueOnce("C:/out/global.json")
    vi.mocked(ask).mockResolvedValueOnce(false)
    fireEvent.click(screen.getByTestId("global-bundle-export-btn"))
    await waitForHost(() =>
      expect(screen.getByTestId("global-bundle-note").textContent).toContain("已取消导出"),
    )
    expect(vi.mocked(writeFileAtomic)).not.toHaveBeenCalled()

    // 3. 确认写盘成功
    vi.mocked(pickSave).mockResolvedValueOnce("C:/out/global.json")
    vi.mocked(ask).mockResolvedValueOnce(true)
    vi.mocked(writeFileAtomic).mockResolvedValueOnce(undefined as never)
    fireEvent.click(screen.getByTestId("global-bundle-export-btn"))
    await waitForHost(() =>
      expect(screen.getByTestId("global-bundle-note").textContent).toContain("C:/out/global.json"),
    )
    const written = JSON.parse(vi.mocked(writeFileAtomic).mock.calls[0]?.[1] ?? "{}")
    expect(written.project).toEqual({ present: false, markers: [] })
    expect(written.health).toEqual([])
    expect(written.rustDiagnostics.recentPanics).toEqual(["[panic_hook] sample"])

    // 4. writeFileAtomic 失败 → console.warn + 错误提示
    vi.mocked(pickSave).mockResolvedValueOnce("C:/out/fail.json")
    vi.mocked(ask).mockResolvedValueOnce(true)
    vi.mocked(writeFileAtomic).mockRejectedValueOnce(new Error("permission denied"))
    fireEvent.click(screen.getByTestId("global-bundle-export-btn"))
    await waitForHost(() =>
      expect(screen.getByTestId("global-bundle-note").textContent).toContain("permission denied"),
    )
    expect(warnSpy).toHaveBeenCalledWith(
      "[diagnostics-global-bundle] Failed to export global bundle:",
      "permission denied",
    )
  })

  it("无项目模式：预览构建失败时输出 console.warn 并展示错误提示", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    diagStubs.buildGlobalDiagnosticBundleOverride = () => {
      throw new Error("global preview boom")
    }

    render(<DiagnosticsCenterView />)
    fireEvent.click(screen.getByTestId("global-bundle-preview-btn"))
    await waitForHost(() =>
      expect(screen.getByTestId("global-bundle-note").textContent).toContain("global preview boom"),
    )
    expect(warnSpy).toHaveBeenCalledWith(
      "[diagnostics-global-bundle] Failed to preview global bundle:",
      "global preview boom",
    )
  })

  it("无项目模式：覆盖重入保护、空 UA 回落与组件卸载期间异步守卫", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const origUa = Object.getOwnPropertyDescriptor(window.navigator, "userAgent")
    Object.defineProperty(window.navigator, "userAgent", { value: "", configurable: true })

    try {
      // 1. 预览异步挂起期间卸载（resolve 与 reject 均安全静默，不报错）
      let resolveRust!: (v: null) => void
      diagStubs.collectRecentRustDiagnosticLogsOverride = () =>
        new Promise<null>((res) => {
          resolveRust = res
        })
      const v1 = render(<DiagnosticsCenterView />)
      fireEvent.click(screen.getByTestId("global-bundle-preview-btn"))
      v1.unmount()
      await act(async () => {
        resolveRust(null)
      })

      let rejectRust!: (err: Error) => void
      diagStubs.collectRecentRustDiagnosticLogsOverride = () =>
        new Promise<null>((_res, rej) => {
          rejectRust = rej
        })
      const v2 = render(<DiagnosticsCenterView />)
      fireEvent.click(screen.getByTestId("global-bundle-preview-btn"))
      v2.unmount()
      await act(async () => {
        rejectRust(new Error("unmounted preview err"))
      })
      expect(warnSpy).toHaveBeenCalledWith(
        "[diagnostics-global-bundle] Failed to preview global bundle:",
        "unmounted preview err",
      )

      // 2. 浏览器导出重入保护 + 卸载期间 confirm resolve / reject
      diagStubs.collectRecentRustDiagnosticLogsOverride = async () => null
      let resolveAsk!: (v: boolean) => void
      vi.mocked(ask).mockImplementationOnce(
        () =>
          new Promise<boolean>((res) => {
            resolveAsk = res
          }),
      )
      const v3 = render(<DiagnosticsCenterView />)
      fireEvent.click(screen.getByTestId("global-bundle-preview-btn"))
      await waitForHost(() => expect(screen.getByTestId("global-bundle-export-btn")).toBeTruthy())
      fireEvent.click(screen.getByTestId("global-bundle-export-btn"))
      // 第二次点击被重入保护拦截
      fireEvent.click(screen.getByTestId("global-bundle-export-btn"))
      expect(vi.mocked(ask)).toHaveBeenCalledTimes(1)
      v3.unmount()
      await act(async () => {
        resolveAsk(true)
      })

      // 3. Tauri 导出：pickSave / ask / writeFileAtomic / reject 期间卸载均安全中止
      ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}

      let resolveSave!: (v: string | null) => void
      vi.mocked(pickSave).mockImplementationOnce(
        () =>
          new Promise<string | null>((res) => {
            resolveSave = res
          }),
      )
      const v4 = render(<DiagnosticsCenterView />)
      fireEvent.click(screen.getByTestId("global-bundle-preview-btn"))
      await waitForHost(() => expect(screen.getByTestId("global-bundle-export-btn")).toBeTruthy())
      fireEvent.click(screen.getByTestId("global-bundle-export-btn"))
      v4.unmount()
      await act(async () => {
        resolveSave("C:/out/ignored.json")
      })
      expect(vi.mocked(writeFileAtomic)).not.toHaveBeenCalled()

      let resolveTauriAsk!: (v: boolean) => void
      vi.mocked(pickSave).mockResolvedValueOnce("C:/out/ignored2.json")
      vi.mocked(ask).mockImplementationOnce(
        () =>
          new Promise<boolean>((res) => {
            resolveTauriAsk = res
          }),
      )
      const v5 = render(<DiagnosticsCenterView />)
      fireEvent.click(screen.getByTestId("global-bundle-preview-btn"))
      await waitForHost(() => expect(screen.getByTestId("global-bundle-export-btn")).toBeTruthy())
      fireEvent.click(screen.getByTestId("global-bundle-export-btn"))
      await waitForHost(() => expect(vi.mocked(ask)).toHaveBeenCalledTimes(2))
      v5.unmount()
      await act(async () => {
        resolveTauriAsk(true)
      })
      expect(vi.mocked(writeFileAtomic)).not.toHaveBeenCalled()

      let resolveWrite!: () => void
      vi.mocked(pickSave).mockResolvedValueOnce("C:/out/ignored3.json")
      vi.mocked(ask).mockResolvedValueOnce(true)
      vi.mocked(writeFileAtomic).mockImplementationOnce(
        () =>
          new Promise<void>((res) => {
            resolveWrite = res
          }) as never,
      )
      const v6 = render(<DiagnosticsCenterView />)
      fireEvent.click(screen.getByTestId("global-bundle-preview-btn"))
      await waitForHost(() => expect(screen.getByTestId("global-bundle-export-btn")).toBeTruthy())
      fireEvent.click(screen.getByTestId("global-bundle-export-btn"))
      await waitForHost(() => expect(vi.mocked(writeFileAtomic)).toHaveBeenCalledTimes(1))
      v6.unmount()
      await act(async () => {
        resolveWrite()
      })

      let rejectSave!: (err: Error) => void
      vi.mocked(pickSave).mockImplementationOnce(
        () =>
          new Promise<string | null>((_res, rej) => {
            rejectSave = rej
          }),
      )
      const v7 = render(<DiagnosticsCenterView />)
      fireEvent.click(screen.getByTestId("global-bundle-preview-btn"))
      await waitForHost(() => expect(screen.getByTestId("global-bundle-export-btn")).toBeTruthy())
      fireEvent.click(screen.getByTestId("global-bundle-export-btn"))
      v7.unmount()
      await act(async () => {
        rejectSave(new Error("unmounted export err"))
      })
      expect(warnSpy).toHaveBeenCalledWith(
        "[diagnostics-global-bundle] Failed to export global bundle:",
        "unmounted export err",
      )
    } finally {
      if (origUa) {
        Object.defineProperty(window.navigator, "userAgent", origUa)
      }
    }
  })
})
