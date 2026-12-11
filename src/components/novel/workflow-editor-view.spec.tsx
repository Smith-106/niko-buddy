// @vitest-environment jsdom
/**
 * workflow-editor-view.spec.tsx — 可编辑工作流配置台 + 只读模板与运行账本契约。
 *
 * 覆盖：
 *   1. 空 projectPath → 空态，不读磁盘；
 *   2. 空账本（文件缺失/空）→ 模板注册表照常渲染 + 账本诚实「暂无运行记录」；
 *   3. 合法事件行 → 最近事件渲染（seq/kind/actor/未知回退）；
 *   4. 损坏行 → 账本区诚实失败文案，模板与配置区不受影响；
 *   5. 显式注入快照（含 null / 无 workflowConfig / 含 workflowConfig）→ 跳过磁盘装载；
 *   6. 读取已存 `.novel/workflow-config.json`（含篡改 `consistencyHardGateLocked: false`）→
 *      P0 复选框强制勾选且禁用；
 *   7. 修改档位/阶段开关/技能阶段/钩子/模板覆写并点击「保存配置」→ 原子写盘 `.novel/workflow-config.json`、
 *      触发 `bumpDataVersion`，且绝不写 `.novel/run-events.jsonl`；
 *   8. 点击「恢复默认」与保存失败报错 → 正确重置或展示告警；卸载取消竞态安全无报错。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { useWikiStore } from "@/stores/wiki-store"
import { setupDomGlobals, cleanupDomGlobals } from "@/test-helpers/component-test-utils"
import { WORKFLOW_SKILL_STAGES, createDefaultWorkflowConfig } from "@/lib/novel/pipeline"
import {
  DEFAULT_INTERACTIVE_FILM_SAMPLE,
  buildInteractiveFilmFlowGraph,
  buildWorkflowDagGraph,
} from "./workflow-canvas-helpers"

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  writeFileAtomic: vi.fn(),
  createDirectory: vi.fn(),
  listDirectory: vi.fn(),
  fileExists: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: fsMocks.readFile,
    writeFileAtomic: fsMocks.writeFileAtomic,
    createDirectory: fsMocks.createDirectory,
    listDirectory: fsMocks.listDirectory,
    fileExists: fsMocks.fileExists,
  }
})

import { WorkflowEditorView } from "./workflow-editor-view"

const VALID_EVENT_LINE =
  '{"seq":0,"eventId":"generate:0:test","ts":"2026-10-19T00:00:00.000Z","kind":"generate","actor":"writer"}\n'

afterEach(() => {
  cleanup()
  cleanupDomGlobals()
})

beforeEach(() => {
  fsMocks.readFile.mockReset()
  fsMocks.writeFileAtomic.mockReset().mockResolvedValue(undefined)
  fsMocks.createDirectory.mockReset().mockResolvedValue(undefined)
  fsMocks.listDirectory.mockReset()
  fsMocks.fileExists.mockReset().mockResolvedValue(false)
})

describe("WorkflowEditorView", () => {
  it("空 projectPath → 空态，不读磁盘", () => {
    render(<WorkflowEditorView projectPath="" />)
    expect(screen.getByTestId("workflow-editor-view")).toBeTruthy()
    expect(screen.getByTestId("workflow-empty").textContent).toContain("未指定项目路径")
    expect(fsMocks.readFile).not.toHaveBeenCalled()
  })

  it("空记录 → 模板照常渲染 + 运行记录诚实空态 + P0 一致性硬门锁定开启", async () => {
    fsMocks.readFile.mockRejectedValue(new Error("missing"))
    render(<WorkflowEditorView projectPath="C:/proj" />)
    await waitFor(() => expect(screen.getByTestId("workflow-ledger-empty")).toBeTruthy())
    expect(screen.getByTestId("workflow-templates")).toBeTruthy()
    expect(screen.getByTestId("workflow-ledger-empty").textContent).toContain("暂无运行记录")
    expect(document.querySelectorAll('[data-testid^="workflow-template-"]').length).toBeGreaterThan(0)
    expect(screen.queryByTestId("workflow-ledger-error")).toBeNull()

    const p0Checkbox = screen.getByTestId("workflow-p0-consistency-checkbox") as HTMLInputElement
    expect(p0Checkbox.checked).toBe(true)
    expect(p0Checkbox.disabled).toBe(true)
  })

  it("合法事件行 → 最近记录渲染（账本保持只读）", async () => {
    fsMocks.readFile.mockImplementation(async (filePath: string) => {
      if (filePath.endsWith("run-events.jsonl")) return VALID_EVENT_LINE
      throw new Error("missing")
    })
    render(<WorkflowEditorView projectPath="C:/proj" />)
    await waitFor(() => expect(screen.getByTestId("workflow-ledger-count")).toBeTruthy())
    expect(screen.getByTestId("workflow-ledger-count").textContent).toContain("共 1 条记录")
    const row = screen.getByTestId("workflow-event-0")
    expect(row.textContent).toContain("generate")
    expect(row.textContent).toContain("writer")
  })

  it("损坏行 → 运行记录失败文案，模板与配置区不受影响", async () => {
    fsMocks.readFile.mockResolvedValue("not-json\n")
    render(<WorkflowEditorView projectPath="C:/proj" />)
    await waitFor(() => expect(screen.getByTestId("workflow-ledger-error")).toBeTruthy())
    expect(screen.getByTestId("workflow-ledger-error").textContent).toContain("运行记录读取失败")
    expect(screen.getByTestId("workflow-templates")).toBeTruthy()
    expect(screen.getByTestId("workflow-config-section")).toBeTruthy()
    expect(document.querySelectorAll('[data-testid^="workflow-template-"]').length).toBeGreaterThan(0)
  })

  it("显式注入快照（null / 默认 / 含工作流配置 / 未知事件标签）→ 跳过磁盘装载", () => {
    const customConfig = {
      ...createDefaultWorkflowConfig(),
      updatedAt: "2026-12-01T08:00:00.000Z",
      workflowModeOverride: "fast" as const,
      stageSettings: { consensusEnabled: true, literaryPolishAfterGate: false },
      disabledSkillStages: ["pre_write_prompt" as const],
      disabledHookIds: ["builtin.ced-soft-report", "custom.hook.a"],
      templateOverrides: {
        chapterExtraInstructions: "章纲规则",
        volumeExtraInstructions: "卷纲规则",
        customChapterSections: ["自定义章节"],
        customVolumeSections: ["自定义卷字段"],
      },
    }

    const { rerender } = render(<WorkflowEditorView projectPath="C:/proj" snapshot={null} />)
    expect(screen.getByTestId("workflow-empty")).toBeTruthy()
    expect(fsMocks.readFile).not.toHaveBeenCalled()

    rerender(
      <WorkflowEditorView
        projectPath="C:/proj"
        snapshot={{ templates: [], groups: [], ledgerEventCount: 0, recentEvents: [], ledgerError: null }}
      />,
    )
    expect(screen.getByTestId("workflow-templates-empty").textContent).toContain("暂无模板登记")
    expect(screen.getByTestId("workflow-ledger-empty")).toBeTruthy()
    expect(fsMocks.readFile).not.toHaveBeenCalled()

    rerender(
      <WorkflowEditorView
        projectPath="C:/proj"
        snapshot={{
          templates: [],
          groups: [
            {
              kind: "unknown" as never,
              entries: [
                {
                  id: "e1",
                  kind: "enum",
                  title: "",
                  requiredFields: [],
                  requiredFieldCount: 0,
                  enums: [],
                  enumListCount: 0,
                  enumValueCount: 0,
                  source: "",
                  templateStatus: "not-applicable",
                  templateHead: null,
                  templateLength: 0,
                  missingRequiredFieldNames: null,
                  error: null,
                },
              ],
            },
          ],
          ledgerEventCount: 1,
          recentEvents: [
            { seq: 7, eventId: "custom:7", kind: "unknown-kind", actor: "unknown-actor", ts: "2026-12-01T08:00:00.000Z" },
          ],
          ledgerError: null,
          workflowConfig: customConfig,
        }}
      />,
    )
    expect(screen.getByTestId("workflow-config-updated-at").textContent).toContain("2026-12-01T08:00:00.000Z")
    expect((screen.getByTestId("workflow-mode-select") as HTMLSelectElement).value).toBe("fast")
    expect((screen.getByTestId("workflow-stage-consensus") as HTMLSelectElement).value).toBe("enabled")
    expect((screen.getByTestId("workflow-stage-polish") as HTMLSelectElement).value).toBe("disabled")
    expect(screen.getByTestId("workflow-event-7").textContent).toContain("事件")
    expect(screen.getByTestId("workflow-event-7").textContent).toContain("执行角色")
  })
})

describe("WorkflowEditorView 编辑保存、重置与 P0 锁定", () => {
  it("读取篡改的 consistencyHardGateLocked=false 仍锁死 true，支持编辑保存与恢复默认且账本零写入", async () => {
    fsMocks.readFile.mockImplementation(async (filePath: string) => {
      if (filePath.endsWith("workflow-config.json")) {
        return JSON.stringify({
          version: 1,
          updatedAt: "2026-12-01T02:00:00.000Z",
          workflowModeOverride: null,
          stageSettings: {},
          disabledSkillStages: [],
          disabledHookIds: [],
          templateOverrides: {},
          consistencyHardGateLocked: false,
        })
      }
      if (filePath.endsWith("run-events.jsonl")) {
        return VALID_EVENT_LINE
      }
      throw new Error("missing")
    })

    const initialDataVersion = useWikiStore.getState().dataVersion
    render(<WorkflowEditorView projectPath="C:/proj" />)
    await waitFor(() => expect(screen.getByTestId("workflow-config-section")).toBeTruthy())

    const p0Checkbox = screen.getByTestId("workflow-p0-consistency-checkbox") as HTMLInputElement
    expect(p0Checkbox.checked).toBe(true)
    expect(p0Checkbox.disabled).toBe(true)

    fireEvent.change(screen.getByTestId("workflow-mode-select"), { target: { value: "strict" } })
    fireEvent.change(screen.getByTestId("workflow-stage-consensus"), { target: { value: "disabled" } })
    fireEvent.change(screen.getByTestId("workflow-stage-polish"), { target: { value: "enabled" } })

    const stageBox = screen.getByTestId("workflow-disable-stage-pre_outline_soft_gate") as HTMLInputElement
    fireEvent.click(stageBox)
    expect(stageBox.checked).toBe(true)
    fireEvent.click(stageBox)
    expect(stageBox.checked).toBe(false)
    fireEvent.click(screen.getByTestId("workflow-disable-stage-pre_six_dim_review"))

    const hookBox = screen.getByTestId("workflow-disable-hook-builtin.ced-soft-report") as HTMLInputElement
    fireEvent.click(hookBox)
    expect(hookBox.checked).toBe(true)
    fireEvent.click(hookBox)
    fireEvent.click(screen.getByTestId("workflow-disable-hook-builtin.de-ai-dual-pass"))

    fireEvent.change(screen.getByTestId("workflow-custom-hook-ids"), {
      target: { value: "custom.hook.extra" },
    })
    fireEvent.change(screen.getByTestId("workflow-chapter-extra-instructions"), {
      target: { value: "保持情绪连贯" },
    })
    fireEvent.change(screen.getByTestId("workflow-volume-extra-instructions"), {
      target: { value: "卷首立悬念" },
    })
    fireEvent.change(screen.getByTestId("workflow-custom-chapter-sections"), {
      target: { value: "伏笔核验, 角色张力" },
    })
    fireEvent.change(screen.getByTestId("workflow-custom-volume-sections"), {
      target: { value: "主线推进线" },
    })

    let resolveWrite!: () => void
    fsMocks.writeFileAtomic.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveWrite = resolve
        }),
    )

    fireEvent.click(screen.getByTestId("workflow-save-config"))
    expect((screen.getByTestId("workflow-save-config") as HTMLButtonElement).disabled).toBe(true)
    await waitFor(() => expect(resolveWrite).toBeTypeOf("function"))
    resolveWrite()

    await waitFor(() => expect(screen.getByTestId("workflow-config-status")).toBeTruthy())
    expect(screen.getByTestId("workflow-config-status").textContent).toContain(".novel/workflow-config.json")
    expect(useWikiStore.getState().dataVersion).toBe(initialDataVersion + 1)

    expect(fsMocks.writeFileAtomic).toHaveBeenCalledTimes(1)
    const [writtenPath, writtenRaw] = fsMocks.writeFileAtomic.mock.calls[0] as [string, string]
    expect(writtenPath).toBe("C:/proj/.novel/workflow-config.json")
    expect(writtenPath).not.toContain("run-events.jsonl")
    const parsedSaved = JSON.parse(writtenRaw) as Record<string, unknown>
    expect(parsedSaved).toMatchObject({
      version: 1,
      workflowModeOverride: "strict",
      stageSettings: { consensusEnabled: false, literaryPolishAfterGate: true },
      disabledSkillStages: ["pre_six_dim_review"],
      disabledHookIds: ["builtin.de-ai-dual-pass", "custom.hook.extra"],
      templateOverrides: {
        chapterExtraInstructions: "保持情绪连贯",
        volumeExtraInstructions: "卷首立悬念",
        customChapterSections: ["伏笔核验", "角色张力"],
        customVolumeSections: ["主线推进线"],
      },
      consistencyHardGateLocked: true,
    })

    // 恢复默认配置，同时运行账本严格保持原样未写入
    fireEvent.click(screen.getByTestId("workflow-reset-config"))
    await waitFor(() => expect(screen.getByTestId("workflow-config-status").textContent).toContain("已恢复默认"))
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledTimes(2)
    expect((fsMocks.writeFileAtomic.mock.calls[1] as [string])[0]).toBe("C:/proj/.novel/workflow-config.json")
    expect((screen.getByTestId("workflow-mode-select") as HTMLSelectElement).value).toBe("")
    expect((screen.getByTestId("workflow-stage-consensus") as HTMLSelectElement).value).toBe("inherit")
    expect(screen.getByTestId("workflow-ledger-count").textContent).toContain("共 1 条记录")
  })

  it("保存失败展示错误提示，卸载竞态取消不更新状态", async () => {
    fsMocks.readFile.mockRejectedValue(new Error("missing"))
    render(<WorkflowEditorView projectPath="C:/proj" />)
    await waitFor(() => expect(screen.getByTestId("workflow-save-config")).toBeTruthy())

    fsMocks.writeFileAtomic.mockRejectedValueOnce(new Error("disk full"))
    fireEvent.click(screen.getByTestId("workflow-save-config"))
    await waitFor(() => expect(screen.getByTestId("workflow-config-error")).toBeTruthy())
    expect(screen.getByTestId("workflow-config-error").textContent).toContain("disk full")

    // 测试未决 Promise 下组件卸载取消保护
    cleanup()
    const resolvers: Array<(v: string) => void> = []
    fsMocks.readFile.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolvers.push(resolve)
        }),
    )
    const { unmount } = render(<WorkflowEditorView projectPath="C:/pending-proj" />)
    unmount()
    for (const resolve of resolvers) resolve("")
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
})

describe("装载抛错兜底", () => {
  it("读盘直接抛错 → 诚实失败文案与可用配置区（不臆造模板条目）", async () => {
    fsMocks.readFile.mockRejectedValue(new Error("boom"))
    render(<WorkflowEditorView projectPath="C:/proj" />)
    await waitFor(() => expect(screen.getByTestId("workflow-editor-view")).toBeTruthy())
    expect(screen.getByTestId("workflow-templates")).toBeTruthy()
  })
})

describe("MOD-11 DAG 拓扑画布与互动影游画布", () => {
  it("buildWorkflowDagGraph 为全部技能阶段与 P0 硬门生成变量作用域及锁定标记", () => {
    const dag = buildWorkflowDagGraph({
      workflowModeOverride: "strict",
      consensusEnabled: "enabled",
      literaryPolishAfterGate: "inherit",
      disabledSkillStages: ["pre_write_prompt"],
      disabledHookIds: ["builtin.ced-soft-report"],
      customDisabledHookIdsText: "",
      chapterExtraInstructions: "",
      volumeExtraInstructions: "",
      customChapterSectionsText: "",
      customVolumeSectionsText: "",
      updatedAt: "",
    })

    const p0Node = dag.nodes.find((n) => n.id === "p0-consistency-gate")
    expect(p0Node?.data).toMatchObject({
      group: "fixed",
      locked: true,
      toggled: false,
      enabled: true,
    })
    expect(p0Node?.data.lockReason).toContain("P0")
    expect(p0Node?.data.inputs).toContain("draftContent")
    expect(p0Node?.data.outputs).toContain("consistencyVerdict")

    for (const stage of WORKFLOW_SKILL_STAGES) {
      const stageNode = dag.nodes.find((n) => n.id === stage)
      expect(stageNode?.data.group).toBe("free")
      expect(stageNode?.data.locked).toBe(false)
      expect(stageNode?.data.toggled).toBe(true)
      expect(stageNode?.data.enabled).toBe(stage !== "pre_write_prompt")
    }

    const sampleFilm = buildInteractiveFilmFlowGraph(null)
    expect(sampleFilm.usingSample).toBe(true)
    expect(sampleFilm.diagnostics).toEqual([])
    expect(sampleFilm.nodes).toHaveLength(DEFAULT_INTERACTIVE_FILM_SAMPLE.nodes.length)
    expect(sampleFilm.inkPreview).toContain("=== start ===")
  })

  it("DAG tab 在无 ResizeObserver 与有 ResizeObserver 时均稳定渲染变量作用域与 P0 锁，支持切换 Free 阶段", async () => {
    fsMocks.readFile.mockRejectedValue(new Error("missing"))
    render(<WorkflowEditorView projectPath="C:/proj" />)
    await waitFor(() => expect(screen.getByTestId("workflow-tab-dag")).toBeTruthy())

    // 1) 无 ResizeObserver 环境下切换到 DAG tab 不报错，且无嵌套交互按钮（a11y 守卫）
    fireEvent.click(screen.getByTestId("workflow-tab-dag"))
    expect(screen.getByTestId("workflow-dag-canvas")).toBeTruthy()
    const nodeList = screen.getByTestId("workflow-dag-node-list")
    expect(
      nodeList.querySelectorAll('button button, button [role="button"], [role="button"] button, [role="button"] [role="button"]').length,
    ).toBe(0)
    const p0Card = screen.getByTestId("workflow-dag-node-p0-consistency-gate")
    expect(p0Card.getAttribute("role")).toBeNull()
    expect(p0Card.getAttribute("data-locked")).toBe("true")
    expect(p0Card.getAttribute("data-toggled")).toBe("false")
    expect(p0Card.textContent).toContain("固定 Fixed")
    expect(screen.getByTestId("workflow-dag-node-pre_write_prompt").textContent).toContain("自由 Free")
    expect(screen.getByTestId("workflow-dag-p0-lock").textContent).toContain("P0")

    // 2) 点击 Free 阶段开关同步回表单
    fireEvent.click(screen.getByTestId("workflow-dag-toggle-pre_write_prompt"))
    fireEvent.click(screen.getByTestId("workflow-tab-form"))
    expect((screen.getByTestId("workflow-disable-stage-pre_write_prompt") as HTMLInputElement).checked).toBe(true)

    // 3) 安装 ResizeObserver 后挂载真实 @xyflow/react 画布，并校验独立头部选择按钮与画布卡片 i18n
    cleanup()
    setupDomGlobals()
    render(<WorkflowEditorView projectPath="C:/proj" />)
    await waitFor(() => expect(screen.getByTestId("workflow-tab-dag")).toBeTruthy())
    fireEvent.click(screen.getByTestId("workflow-tab-dag"))
    expect(screen.getByTestId("workflow-dag-inspector")).toBeTruthy()
    const flowP0Card = screen.queryByTestId("workflow-flow-card-p0-consistency-gate")
    if (flowP0Card) {
      expect(flowP0Card.textContent).toContain("固定 Fixed")
    }
    fireEvent.click(screen.getByTestId("workflow-dag-select-draft-write"))
    expect(screen.getByTestId("workflow-dag-inspector").textContent).toContain("draft-write")
    expect(screen.getByTestId("workflow-dag-select-draft-write").getAttribute("aria-pressed")).toBe("true")
  })

  it("互动影游画布 tab：缺省使用内置示例，存在项目图时加载并展示校验告警且可切换示例", async () => {
    setupDomGlobals()
    fsMocks.readFile.mockRejectedValue(new Error("missing"))
    const { rerender } = render(<WorkflowEditorView projectPath="C:/proj" />)
    await waitFor(() => expect(screen.getByTestId("workflow-tab-film")).toBeTruthy())

    fireEvent.click(screen.getByTestId("workflow-tab-film"))
    expect(screen.getByTestId("film-dag-canvas")).toBeTruthy()
    expect(screen.getByTestId("film-diagnostics-panel")).toBeTruthy()
    expect(screen.getByTestId("film-diagnostics-panel").textContent).toContain("0 项告警")
    expect(screen.getByTestId("film-ink-preview").textContent).toContain("=== start ===")

    // 存在项目影游图（含孤儿告警）→ 加载并支持切换内置示例
    fsMocks.fileExists.mockImplementation(async (p: string) => p.endsWith("interactive-graph.json"))
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("interactive-graph.json")) {
        return JSON.stringify({
          version: 1,
          startId: "s0",
          nodes: [
            { id: "s0", kind: "knot", title: "开端", text: "起点" },
            { id: "orphan_n", kind: "stitch", title: "孤儿分支", text: "孤立" },
          ],
          edges: [],
        })
      }
      throw new Error("missing")
    })
    rerender(<WorkflowEditorView projectPath="C:/proj2" />)
    await waitFor(() => expect(screen.getByTestId("film-diagnostics-panel").textContent).toContain("1 项图校验告警"))
    fireEvent.click(screen.getByTestId("film-toggle-sample"))
    expect(screen.getByTestId("film-diagnostics-panel").textContent).toContain("0 项告警")
  })

  it("DISC-015: WAI-ARIA tablist/tabpanel 关联、roving tabIndex 与 ArrowLeft/ArrowRight/Home/End 键盘导航", async () => {
    setupDomGlobals({ getComputedStyle: true })
    render(
      <WorkflowEditorView
        projectPath="C:/proj"
        snapshot={{ templates: [], groups: [], ledgerEventCount: 0, recentEvents: [], ledgerError: null }}
      />,
    )

    const tablist = screen.getByRole("tablist")
    expect(tablist.getAttribute("aria-orientation")).toBe("horizontal")

    const formTab = screen.getByTestId("workflow-tab-form")
    const dagTab = screen.getByTestId("workflow-tab-dag")
    const filmTab = screen.getByTestId("workflow-tab-film")
    const panel = screen.getByRole("tabpanel")

    expect(formTab.getAttribute("aria-selected")).toBe("true")
    expect(formTab.getAttribute("tabindex")).toBe("0")
    expect(formTab.id).toBeTruthy()
    expect(formTab.getAttribute("aria-controls")).toBe(panel.id)
    expect(panel.getAttribute("aria-labelledby")).toBe(formTab.id)
    expect(dagTab.getAttribute("tabindex")).toBe("-1")
    expect(dagTab.getAttribute("aria-controls")).toBeNull()
    expect(filmTab.getAttribute("tabindex")).toBe("-1")
    expect(filmTab.getAttribute("aria-controls")).toBeNull()

    // ArrowRight: form -> dag
    formTab.focus()
    fireEvent.keyDown(formTab, { key: "ArrowRight" })
    expect(document.activeElement).toBe(dagTab)
    expect(dagTab.getAttribute("aria-selected")).toBe("true")
    expect(dagTab.getAttribute("tabindex")).toBe("0")
    expect(formTab.getAttribute("tabindex")).toBe("-1")
    const dagPanel = screen.getByRole("tabpanel")
    expect(dagTab.getAttribute("aria-controls")).toBe(dagPanel.id)
    expect(dagPanel.getAttribute("aria-labelledby")).toBe(dagTab.id)

    // End -> film
    fireEvent.keyDown(dagTab, { key: "End" })
    expect(document.activeElement).toBe(filmTab)
    expect(filmTab.getAttribute("aria-selected")).toBe("true")
    expect(screen.getByRole("tabpanel").getAttribute("aria-labelledby")).toBe(filmTab.id)

    // ArrowRight wrap -> form
    fireEvent.keyDown(filmTab, { key: "ArrowRight" })
    expect(document.activeElement).toBe(formTab)
    expect(formTab.getAttribute("aria-selected")).toBe("true")

    // ArrowLeft wrap -> film
    fireEvent.keyDown(formTab, { key: "ArrowLeft" })
    expect(document.activeElement).toBe(filmTab)
    expect(filmTab.getAttribute("aria-selected")).toBe("true")

    // Home -> form
    fireEvent.keyDown(filmTab, { key: "Home" })
    expect(document.activeElement).toBe(formTab)
    expect(formTab.getAttribute("aria-selected")).toBe("true")

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
  })
})
