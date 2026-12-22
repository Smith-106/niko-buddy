/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { HealthReport } from "@/lib/diagnostics/health-check"
import type { DiagnosticBundle, DiagnosticBundlePreview } from "@/lib/diagnostics/diagnostic-bundle"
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

const diagMocks = vi.hoisted(() => ({
  project: { id: "p1", name: "Book", path: "C:/proj-a" } as { id: string; name: string; path: string } | null,
  llmConfig: { provider: "openai", model: "gpt-4o", apiKey: "k" },
  includeAuthorizedCollector: true,
  collectUserAuthorizedDiagnosticBundle: vi.fn(),
  collectHealthReport: vi.fn<() => Promise<HealthReport>>(),
  collectKbMetricsLive: vi.fn(async () => null),
  loadExportHistoryView: vi.fn<() => Promise<ExportHistoryViewEntry[]>>(async () => []),
  loadNovelSessionStatus: vi.fn(async () => null),
  previewDiagnosticBundle: vi.fn<(args: { bundle: DiagnosticBundle; targetPath: string }) => DiagnosticBundlePreview>(),
  ask: vi.fn(async () => true),
  pickSave: vi.fn<() => Promise<string | null>>(async () => "C:/out/diag.json"),
  writeFileAtomic: vi.fn(async () => {}),
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      const raw = lookupZhLocale(key) ?? (typeof opts?.defaultValue === "string" ? opts.defaultValue : key)
      return raw.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
        opts && opts[name] !== undefined ? String(opts[name]) : "",
      )
    },
  }),
}))

vi.mock("@/lib/confirm-dialog", () => ({
  requestConfirm: diagMocks.ask,
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    pickSave: diagMocks.pickSave,
    writeFileAtomic: diagMocks.writeFileAtomic,
  }
})

vi.mock("@/stores/wiki-store", () => {
  const getState = () => ({
    project: diagMocks.project,
    llmConfig: diagMocks.llmConfig,
  })
  const useWikiStore = (selector: (s: ReturnType<typeof getState>) => unknown) => selector(getState())
  Object.assign(useWikiStore, { getState })
  return { useWikiStore }
})

vi.mock("@/lib/diagnostics/health-check", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/diagnostics/health-check")>()
  return {
    ...actual,
    collectHealthReport: diagMocks.collectHealthReport,
  }
})

vi.mock("@/lib/diagnostics/diagnostic-bundle", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/diagnostics/diagnostic-bundle")>()
  return {
    ...actual,
    previewDiagnosticBundle: (args: { bundle: DiagnosticBundle; targetPath: string }) =>
      diagMocks.previewDiagnosticBundle(args),
  }
})

vi.mock("@/lib/doctor-extras", () => {
  const mod: Record<string, unknown> = {}
  Object.defineProperty(mod, "collectUserAuthorizedDiagnosticBundle", {
    enumerable: true,
    configurable: true,
    get: () =>
      diagMocks.includeAuthorizedCollector
        ? diagMocks.collectUserAuthorizedDiagnosticBundle
        : undefined,
  })
  return mod
})

vi.mock("@/lib/export/export-history-view", () => ({
  loadExportHistoryView: diagMocks.loadExportHistoryView,
}))

vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    loadNovelSessionStatus: diagMocks.loadNovelSessionStatus,
  }
})
vi.mock("@/lib/novel/governance", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/governance")>()
  return {
    ...actual,
    collectKbMetricsLive: diagMocks.collectKbMetricsLive,
  }
})

vi.mock("./agent-studio-panel", () => ({ AgentStudioPanelMounted: () => null }))
vi.mock("./closure-panel", () => ({ ClosurePanel: () => null }))
vi.mock("./methodology-panel", () => ({ MethodologyPanel: () => null }))
vi.mock("./prompt-registry-panel", () => ({ PromptRegistryPanel: () => null }))
vi.mock("./skill-prompt-coverage-panel", () => ({ SkillPromptCoveragePanel: () => null }))
vi.mock("./workflow-template-panel", () => ({ WorkflowTemplatePanel: () => null }))
vi.mock("./kb-health-view", () => ({ KbHealthView: () => null }))

import { DiagnosticsCenter, DiagnosticsCenterView } from "./diagnostics-center"

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeReport(overrides: Partial<HealthReport> = {}): HealthReport {
  return {
    checkedAt: "2026-12-08T00:00:00.000Z",
    projectPath: "C:/proj-a",
    overall: "degraded",
    items: [
      {
        id: "item-1",
        status: "degraded",
        objectName: "FTS",
        evidenceSource: "fs",
        checkedAt: "2026-12-08T00:00:00.000Z",
        userImpact: "impact",
        suggestedAction: "rebuild",
        autoRecoverable: false,
        recoveries: [
          {
            id: "act-confirm",
            label: "重建",
            level: "confirm",
            idempotent: true,
            reversible: true,
            run: vi.fn(async () => ({ ok: true, detail: "done" })),
          },
        ],
      },
    ],
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  diagMocks.project = { id: "p1", name: "Book", path: "C:/proj-a" }
  diagMocks.includeAuthorizedCollector = true
  diagMocks.collectHealthReport.mockResolvedValue(makeReport())
  diagMocks.collectKbMetricsLive.mockResolvedValue(null)
  diagMocks.loadExportHistoryView.mockResolvedValue([])
  diagMocks.loadNovelSessionStatus.mockResolvedValue(null)
  diagMocks.collectUserAuthorizedDiagnosticBundle.mockResolvedValue({
    schemaVersion: "diag/1",
    generatedAt: "2026-12-08T00:00:00.000Z",
    authorizedByUser: true,
    redactedFieldsCount: 1,
    payload: {
      metadata: {
        payloadSha256: "abcdef1234567890",
        payloadBytes: 42,
        excludedCategories: ["secrets"],
      },
    },
  })
  diagMocks.previewDiagnosticBundle.mockImplementation(({ bundle, targetPath }) => ({
    bundle,
    targetPath,
    approxBytes: 100,
    included: ["health"],
    excluded: ["secrets"],
    sanitizedFields: ["paths"],
  }))
  diagMocks.ask.mockResolvedValue(true)
  diagMocks.pickSave.mockResolvedValue("C:/out/diag.json")
  diagMocks.writeFileAtomic.mockResolvedValue(undefined)
})

afterEach(() => cleanup())

describe("diagnostics-center branch coverage", () => {
  it("expands health item without technicalDetail/autoRecoverable and toggles history provenance open and closed", () => {
    const historyEntry = {
      status: "available",
      entry: {
        id: "h1",
        chapterTitle: "第一章",
        exportedAt: "2026-12-08",
        pages: 3,
      },
      provenance: {
        confirmedVersion: { confirmedDigest: "sha" },
        run: { sessionId: "s1", conversationId: "c1", resolvable: true },
        sourceAsset: { chapterPath: "ch1.md", reachable: true, existsAtRecordedPath: true },
        output: { target: "out.docx", exists: true, bytesWritten: 120 },
      },
    } as unknown as ExportHistoryViewEntry

    render(
      <DiagnosticsCenter
        report={makeReport()}
        historyView={[historyEntry]}
        bundlePreview={null}
        loading={false}
        recovering={null}
        recoverNote={null}
        bundleNote={null}
        onRecheck={vi.fn()}
        onRecover={vi.fn()}
        onPreviewBundle={vi.fn()}
        onExportBundle={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByTestId("health-expand-item-1"))
    expect(screen.getByTestId("health-evidence-item-1")).toBeTruthy()
    expect(screen.queryByText(/技术详情/)).toBeNull()
    expect(screen.queryByText(/可自动恢复/)).toBeNull()

    fireEvent.click(screen.getByTestId("export-open-h1"))
    expect(screen.getByTestId("export-provenance-h1")).toBeTruthy()
    fireEvent.click(screen.getByTestId("export-open-h1"))
    expect(screen.queryByTestId("export-provenance-h1")).toBeNull()
  })

  it("drops stale refresh results after health report, kb metrics, and history view stages", async () => {
    // Stage 1: stale after collectHealthReport with project cleared to null
    const d1 = deferred<HealthReport>()
    diagMocks.collectHealthReport.mockReturnValueOnce(d1.promise)
    const { rerender, unmount } = render(<DiagnosticsCenterView />)
    diagMocks.project = null
    await act(async () => {
      d1.resolve(makeReport())
    })
    expect(diagMocks.collectKbMetricsLive).not.toHaveBeenCalled()
    unmount()

    // Stage 2: stale after collectKbMetricsLive
    diagMocks.project = { id: "p1", name: "Book", path: "C:/proj-a" }
    const d2 = deferred<null>()
    diagMocks.collectHealthReport.mockResolvedValueOnce(makeReport())
    diagMocks.collectKbMetricsLive.mockReturnValueOnce(d2.promise)
    const view2 = render(<DiagnosticsCenterView />)
    await waitFor(() => expect(diagMocks.collectKbMetricsLive).toHaveBeenCalledTimes(1))
    diagMocks.project = { id: "p2", name: "Book2", path: "C:/proj-b" }
    const holdB2 = deferred<HealthReport>()
    diagMocks.collectHealthReport.mockReturnValueOnce(holdB2.promise)
    await act(async () => {
      d2.resolve(null)
    })
    expect(diagMocks.loadExportHistoryView).not.toHaveBeenCalledWith("C:/proj-a")
    view2.unmount()

    // Stage 3: stale after loadExportHistoryView
    diagMocks.loadExportHistoryView.mockClear()
    diagMocks.project = { id: "p1", name: "Book", path: "C:/proj-a" }
    const d3 = deferred<ExportHistoryViewEntry[]>()
    diagMocks.collectHealthReport.mockResolvedValueOnce(makeReport())
    diagMocks.collectKbMetricsLive.mockResolvedValueOnce(null)
    diagMocks.loadExportHistoryView.mockReturnValueOnce(d3.promise)
    const view3 = render(<DiagnosticsCenterView />)
    await waitFor(() => expect(diagMocks.loadExportHistoryView).toHaveBeenCalledTimes(1))
    diagMocks.project = { id: "p2", name: "Book2", path: "C:/proj-b" }
    const holdB3 = deferred<HealthReport>()
    diagMocks.collectHealthReport.mockReturnValueOnce(holdB3.promise)
    await act(async () => {
      d3.resolve([])
    })
    expect(screen.queryByTestId("diagnostics-center")).toBeNull()
    void rerender
    view3.unmount()
  })

  it("covers authorized bundle collector edge cases, empty userAgent fallback, and stale preview guards", async () => {
    const origUa = Object.getOwnPropertyDescriptor(window.navigator, "userAgent")
    Object.defineProperty(window.navigator, "userAgent", { value: "", configurable: true })
    try {
      render(<DiagnosticsCenterView />)
      await screen.findByTestId("diagnostics-center")

      // No doctorExtras on authorized payload (L537) + empty navigator.userAgent (L554)
      fireEvent.click(screen.getByTestId("bundle-preview-btn"))
      await screen.findByTestId("bundle-authorized-health")

      // Missing payloadSha256 (L528)
      diagMocks.collectUserAuthorizedDiagnosticBundle.mockResolvedValueOnce({
        payload: { metadata: {} },
      })
      fireEvent.click(screen.getByTestId("bundle-preview-btn"))
      await waitFor(() => expect(screen.queryByTestId("bundle-authorized-health")).toBeNull())

      // Collector export missing (L515)
      diagMocks.includeAuthorizedCollector = false
      fireEvent.click(screen.getByTestId("bundle-preview-btn"))
      await waitFor(() => expect(diagMocks.previewDiagnosticBundle).toHaveBeenCalledTimes(3))
      diagMocks.includeAuthorizedCollector = true

      // Stale after loadNovelSessionStatus (L722 + L725)
      const dStatus = deferred<null>()
      diagMocks.loadNovelSessionStatus.mockReturnValueOnce(dStatus.promise)
      fireEvent.click(screen.getByTestId("bundle-preview-btn"))
      diagMocks.project = null
      await act(async () => {
        dStatus.resolve(null)
      })
      expect(diagMocks.previewDiagnosticBundle).toHaveBeenCalledTimes(3)

      // Stale after createAuthorizedBundlePreview resolves (L732)
      diagMocks.project = { id: "p1", name: "Book", path: "C:/proj-a" }
      const dAuth = deferred<unknown>()
      diagMocks.collectUserAuthorizedDiagnosticBundle.mockReturnValueOnce(dAuth.promise)
      fireEvent.click(screen.getByTestId("bundle-preview-btn"))
      await waitFor(() => expect(diagMocks.collectUserAuthorizedDiagnosticBundle).toHaveBeenCalled())
      diagMocks.project = { id: "p2", name: "Other", path: "C:/proj-b" }
      await act(async () => {
        dAuth.resolve(null)
      })
      expect(diagMocks.previewDiagnosticBundle).toHaveBeenCalledTimes(4)

      // Stale when preview throws (L736)
      diagMocks.project = { id: "p1", name: "Book", path: "C:/proj-a" }
      diagMocks.previewDiagnosticBundle.mockImplementationOnce(() => {
        diagMocks.project = { id: "p2", name: "Other", path: "C:/proj-b" }
        throw new Error("preview fail stale")
      })
      fireEvent.click(screen.getByTestId("bundle-preview-btn"))
      await waitFor(() => expect(diagMocks.previewDiagnosticBundle).toHaveBeenCalledTimes(5))
      expect(screen.queryByTestId("bundle-note")).toBeNull()
    } finally {
      if (origUa) {
        Object.defineProperty(window.navigator, "userAgent", origUa)
      }
    }
  })

  it("covers recovery in-flight, project mismatch, stale run result, and bundle export guards", async () => {
    const runDeferred = deferred<{ ok: boolean; detail: string }>()
    const report = makeReport({
      items: [
        {
          id: "item-1",
          status: "degraded",
          objectName: "FTS",
          evidenceSource: "fs",
          checkedAt: "2026-12-08T00:00:00.000Z",
          userImpact: "impact",
          suggestedAction: "rebuild",
          autoRecoverable: false,
          recoveries: [
            {
              id: "act-confirm",
              label: "重建",
              level: "confirm",
              idempotent: true,
              reversible: true,
              run: () => runDeferred.promise,
            },
          ],
        },
      ],
    })
    diagMocks.collectHealthReport.mockResolvedValue(report)

    const { rerender } = render(<DiagnosticsCenterView />)
    await screen.findByTestId("diagnostics-center")

    // L675 + L676: store project became null without rerender
    diagMocks.project = null
    fireEvent.click(screen.getByTestId("recover-item-1-act-confirm"))
    expect(diagMocks.ask).not.toHaveBeenCalled()
    diagMocks.project = { id: "p1", name: "Book", path: "C:/proj-a" }

    // L673 (re-entrant click while ask pending) + L680 + L698 (project set to null during action.run)
    const askDef = deferred<boolean>()
    diagMocks.ask.mockReturnValueOnce(askDef.promise)
    fireEvent.click(screen.getByTestId("recover-item-1-act-confirm"))
    fireEvent.click(screen.getByTestId("recover-item-1-act-confirm"))
    expect(diagMocks.ask).toHaveBeenCalledTimes(1)
    await act(async () => {
      askDef.resolve(true)
    })
    diagMocks.project = null
    await act(async () => {
      runDeferred.resolve({ ok: true, detail: "late" })
    })
    expect(screen.queryByTestId("recover-note")).toBeNull()

    // Bundle export guards: generate preview first
    diagMocks.project = { id: "p1", name: "Book", path: "C:/proj-a" }
    rerender(<DiagnosticsCenterView />)
    await screen.findByTestId("bundle-preview-btn")
    fireEvent.click(screen.getByTestId("bundle-preview-btn"))
    await screen.findByTestId("bundle-export-btn")

    // L745 + L746: store project null before export click
    diagMocks.project = null
    fireEvent.click(screen.getByTestId("bundle-export-btn"))
    expect(diagMocks.pickSave).not.toHaveBeenCalled()
    diagMocks.project = { id: "p1", name: "Book", path: "C:/proj-a" }

    // L744 (in-flight re-entry) + L748 + L771 (reject after project switched to null)
    const saveDef = deferred<string | null>()
    diagMocks.pickSave.mockReturnValueOnce(saveDef.promise)
    fireEvent.click(screen.getByTestId("bundle-export-btn"))
    fireEvent.click(screen.getByTestId("bundle-export-btn"))
    expect(diagMocks.pickSave).toHaveBeenCalledTimes(1)
    diagMocks.project = null
    await act(async () => {
      saveDef.reject(new Error("dialog boom"))
    })
    expect(screen.queryByTestId("bundle-note")).toBeNull()

    // L768 (setBundlePreview when p is null via project switch ABA during writeFileAtomic)
    diagMocks.project = { id: "p1", name: "Book", path: "C:/proj-a" }
    rerender(<DiagnosticsCenterView />)
    await screen.findByTestId("bundle-preview-btn")
    fireEvent.click(screen.getByTestId("bundle-preview-btn"))
    await screen.findByTestId("bundle-export-btn")
    const writeDef = deferred<void>()
    diagMocks.pickSave.mockResolvedValueOnce("C:/out/aba.json")
    diagMocks.ask.mockResolvedValueOnce(true)
    diagMocks.writeFileAtomic.mockReturnValueOnce(writeDef.promise)
    fireEvent.click(screen.getByTestId("bundle-export-btn"))
    await waitFor(() => expect(diagMocks.writeFileAtomic).toHaveBeenCalledTimes(1))
    diagMocks.project = { id: "p2", name: "Other", path: "C:/proj-b" }
    rerender(<DiagnosticsCenterView />)
    diagMocks.project = { id: "p1", name: "Book", path: "C:/proj-a" }
    rerender(<DiagnosticsCenterView />)
    await act(async () => {
      writeDef.resolve(undefined)
    })

    // L746:64: report.projectPath undefined fallback
    diagMocks.collectHealthReport.mockResolvedValueOnce(
      makeReport({ projectPath: undefined as unknown as string }),
    )
    diagMocks.project = { id: "p3", name: "P3", path: "C:/proj-c" }
    rerender(<DiagnosticsCenterView />)
    await screen.findByTestId("bundle-preview-btn")
    fireEvent.click(screen.getByTestId("bundle-preview-btn"))
    await screen.findByTestId("bundle-export-btn")
    diagMocks.pickSave.mockClear()
    fireEvent.click(screen.getByTestId("bundle-export-btn"))
    expect(diagMocks.pickSave).not.toHaveBeenCalled()
  })
})
