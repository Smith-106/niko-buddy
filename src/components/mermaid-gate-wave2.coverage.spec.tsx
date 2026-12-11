// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { cleanup } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  act,
  fireEvent,
  render,
  screen,
  setupDomGlobals,
  waitFor,
} from "@/test-helpers/component-test-utils"
import type { LoopState, PendingGate } from "@/lib/novel/kernel"

const mocks = vi.hoisted(() => ({
  mermaidInitialize: vi.fn(),
  mermaidRender: vi.fn(async (_id: string, _code: string) => ({
    svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>ok</text></svg>',
  })),
  listPendingGates: vi.fn(),
  fetchLoopState: vi.fn(),
  resumeAfterHalt: vi.fn(),
  invoke: vi.fn(),
  isTauri: vi.fn(() => false),
  wikiState: {
    project: null as { id: string; name: string; path: string } | null,
  },
}))

vi.mock("mermaid", () => ({
  default: {
    initialize: (...args: unknown[]) => mocks.mermaidInitialize(...args),
    render: (id: string, code: string) => mocks.mermaidRender(id, code),
  },
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
}))

vi.mock("@/lib/novel/kernel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/kernel")>()
  return {
    ...actual,
    listPendingGates: (...args: unknown[]) => mocks.listPendingGates(...args),
    fetchLoopState: (...args: unknown[]) => mocks.fetchLoopState(...args),
    resumeAfterHalt: (...args: unknown[]) => mocks.resumeAfterHalt(...args),
  }
})

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
    isTauri: () => mocks.isTauri(),
  }
})

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: Object.assign(
      <T,>(selector: (s: typeof mocks.wikiState) => T) => selector(mocks.wikiState),
      { getState: () => mocks.wikiState },
    ),
  }
})

import { MermaidDiagram, sanitizeMermaidSvg, unwrapMermaidPre } from "./mermaid-diagram"
import GateHostDefault, { GATE_HOST_FAILURE_THRESHOLD, GateHost } from "./gate/GateHost"

// ── 可控 IntersectionObserver ────────────────────────────────────────────────

type ObserverCallback = (entries: Array<{ isIntersecting: boolean }>) => void
let observerCallbacks: Array<(isIntersecting: boolean) => void> = []

class ControllableIntersectionObserver {
  constructor(cb: ObserverCallback) {
    observerCallbacks.push((isIntersecting: boolean) => cb([{ isIntersecting }]))
  }
  observe = vi.fn()
  unobserve = vi.fn()
  disconnect = vi.fn()
}

function triggerIntersect(isIntersecting: boolean): void {
  const cb = observerCallbacks[observerCallbacks.length - 1]
  if (!cb) throw new Error("no IntersectionObserver registered")
  act(() => cb(isIntersecting))
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const SAMPLE_SVG = '<svg xmlns="http://www.w3.org/2000/svg"><text>ok</text></svg>'

const RUNNING_LOOP: LoopState = {
  halted: false,
  fingerprint: null,
  halt_request_id: null,
  count: 0,
  window_ms: 60_000,
  threshold: 3,
  since_ms: null,
  reason: null,
}

function makePendingGate(overrides: Partial<PendingGate> = {}): PendingGate {
  const now = Date.now()
  return {
    request_id: "req-1",
    op: "batchReplace",
    target: "QM/memory/facts.md",
    class: "irreversible",
    hit_criteria: ["protected_prefix"],
    actor: "external",
    created_at_ms: now,
    deadline_ms: now + 120_000,
    diff_summary: "-旧 +新",
    ...overrides,
  }
}

beforeEach(() => {
  setupDomGlobals()
  vi.clearAllMocks()
  observerCallbacks = []
  ;(globalThis as Record<string, unknown>).IntersectionObserver = ControllableIntersectionObserver
  mocks.mermaidRender.mockResolvedValue({ svg: SAMPLE_SVG })
  mocks.listPendingGates.mockResolvedValue([])
  mocks.fetchLoopState.mockResolvedValue({ ...RUNNING_LOOP })
  mocks.resumeAfterHalt.mockResolvedValue({ decision: "resume_after_halt" })
  mocks.invoke.mockResolvedValue({ decision: "denied" })
  mocks.isTauri.mockReturnValue(false)
  mocks.wikiState.project = null
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// ══════════════════════════════════════════════════════════════════════════════
// 1. sanitizeMermaidSvg & unwrapMermaidPre
// ══════════════════════════════════════════════════════════════════════════════

describe("sanitizeMermaidSvg & unwrapMermaidPre coverage", () => {
  it("严格校验输入、命名空间、前缀根元素与解析错误", () => {
    expect(sanitizeMermaidSvg("")).toBe("")
    expect(sanitizeMermaidSvg(null as unknown as string)).toBe("")
    expect(sanitizeMermaidSvg("<div>not-svg</div>")).toBe("")
    expect(sanitizeMermaidSvg("<svg>no-ns</svg>")).toBe("")
    expect(sanitizeMermaidSvg('<svg xmlns="http://www.w3.org/1999/xhtml"><g/></svg>')).toBe("")
    expect(sanitizeMermaidSvg('<svg:svg xmlns:svg="http://www.w3.org/2000/svg"><g/></svg:svg>')).toBe("")
    expect(sanitizeMermaidSvg('<svg xmlns="http://www.w3.org/2000/svg"><broken></svg>')).toBe("")
  })

  it("白名单过滤元素、命名空间、注释/PI/CDATA、事件属性、xmlns、href 与 CSS URL 属性", () => {
    const raw = [
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:evil="http://evil.test/ns" onload="alert(1)" data-evil="1" viewBox="0 0 100 100">',
      "<!-- html comment -->",
      "<?pi bad?>",
      "<script>alert(1)</script>",
      '<foreignObject><div xmlns="http://www.w3.org/1999/xhtml">bad</div></foreignObject>',
      '<g xmlns="http://www.w3.org/1999/xhtml"><text>xhtml</text></g>',
      '<g xmlns="http://www.w3.org/2000/svg" onclick="x()" href="#nope" style="background:url(https://evil.test/x.png)" fill="url(#grad)" stroke="url(#unclosed" clip-path="url(#clip)" mask="url(#m)" marker-start="url(#ms)" marker-mid="url(#mm)" marker-end="url(#me)">',
      '<use href="#good-1"/>',
      '<use xlink:href="#good-2"/>',
      '<use href="https://evil.test/#bad"/>',
      "<title><![CDATA[cdata-drop]]>SafeTitle</title>",
      "<text>Hello</text>",
      "</g>",
      "</svg>",
    ].join("")

    const clean = sanitizeMermaidSvg(raw)
    expect(clean).toContain("SafeTitle")
    expect(clean).toContain("Hello")
    expect(clean).toContain('href="#good-1"')
    expect(clean).toContain('xlink:href="#good-2"')
    expect(clean).toContain('fill="url(#grad)"')
    expect(clean).toContain('marker-end="url(#me)"')
    expect(clean).not.toMatch(/evil\.test|onload|onclick|data-evil|<script|foreignObject|xhtml|cdata-drop|unclosed|<!--|\?pi/i)

    // 带命名空间前缀的子元素被剥离
    const prefixedChild =
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg"><s:rect width="10" height="10"/><text>Keep</text></svg>'
    const cleanPrefixed = sanitizeMermaidSvg(prefixedChild)
    expect(cleanPrefixed).toContain("Keep")
    expect(cleanPrefixed).not.toContain("rect")
  })

  it("CSS 作用域化全分支：svg 根选择器、已带作用域、伪造前缀、属性引号、括号、@media/@supports/@keyframes/@namespace/未知 @ 规则与属性清洗", () => {
    const css = [
      '@namespace svg "http://www.w3.org/2000/svg";',
      "svg { fill: #fff; }",
      "svg.chart, svg > g { stroke: #111; }",
      "#m42 { opacity: 1; }",
      "#m42 .edge, #m42:hover { stroke: #333; }",
      "#m42-spoof .x { opacity: 0; }",
      'rect[data-k="a,b(c)[d]"], path[data-q=\'x,y\'], g:not(.a, .b) { fill: url(\'#ok\'); }',
      "@media screen { .node { fill: #111; } }",
      "@supports (display: grid) { }",
      '@keyframes spin { from { content: "a{b}c"; opacity: 0; } to { opacity: 1; } }',
      "@-webkit-keyframes pulse { from { opacity: 0; } to { opacity: 1; } }",
      "@font-face { font-family: drop; }",
      "@123 { .a { fill: red; } }",
      "   ",
    ].join("\n")

    const raw = `<svg xmlns="http://www.w3.org/2000/svg" id="m42"><style id="s1" class="c1" type="text/css"><!-- c -->${css}</style><text>Ok</text></svg>`
    const clean = sanitizeMermaidSvg(raw)

    expect(clean).toContain("#m42 { fill: #fff; }")
    expect(clean).toContain("#m42.chart, #m42 &gt; g { stroke: #111; }")
    expect(clean).toContain("#m42 { opacity: 1; }")
    expect(clean).toContain("#m42 .edge, #m42:hover { stroke: #333; }")
    expect(clean).toContain("#m42 #m42-spoof .x { opacity: 0; }")
    expect(clean).toContain('@media screen { #m42 .node { fill: #111; } }')
    expect(clean).toContain("@keyframes spin")
    expect(clean).toContain("@-webkit-keyframes pulse")
    expect(clean).not.toContain("@font-face")
    expect(clean).not.toContain("@namespace")
    expect(clean).not.toContain("@supports")
    expect(clean).not.toContain('type="text/css"')
    expect(clean).toContain('id="s1"')
    expect(clean).toContain('class="c1"')
  })

  it("恶意或畸形 <style> 全部丢弃：子元素、危险 CSS、嵌套超深、未闭合引号/括号/花括号、非法选择器与裸声明", () => {
    const badStyles = [
      '<style><img src="x" onerror="alert(1)"/></style>',
      '<style>@import url("https://evil.test/a.css");</style>',
      "<style>.a { background: url(https://evil.test/a.png); }</style>",
      "<style>.a { background: url(#unclosed }</style>",
      "<style>} .a { fill: red; }</style>",
      "<style>color: red;</style>",
      "<style>.a { fill: red;</style>",
      "<style>{ fill: red; }</style>",
      "<style>.a { .b { fill: red; } }</style>",
      "<style>.a) { fill: red; }</style>",
      "<style>.a( { fill: red; }</style>",
      "<style>.a] { fill: red; }</style>",
      "<style>.a[ { fill: red; }</style>",
      '<style>.a[x="unclosed] { fill: red; }</style>',
      '<style>.a "unclosed</style>',
      "<style>.a</style>",
      "<style>.a}</style>",
      "<style>, , { fill: red; }</style>",
      "<style>.a, @b { fill: red; }</style>",
      "<style>@media all { .a { .b { fill: red; } } }</style>",
      "<style>@media a{@media b{@media c{@media d{@media e{@media f{.x{fill:red}}}}}}}</style>",
      "<style>.a { content: 'unclosed; }</style>",
    ]

    for (const styleTag of badStyles) {
      const clean = sanitizeMermaidSvg(
        `<svg xmlns="http://www.w3.org/2000/svg" id="bad id!">${styleTag}<text>Safe</text></svg>`,
      )
      expect(clean, `should drop ${styleTag}`).toContain("Safe")
      expect(clean, `should strip style for ${styleTag}`).not.toContain("<style")
      expect(clean).toMatch(/id="mermaid-svg-[a-z0-9]+"/)
    }
  })

  it("unwrapMermaidPre 覆盖空值、多子节点、纯文本、非 Mermaid 元素与合法 MermaidDiagram", () => {
    expect(unwrapMermaidPre(null)).toBeNull()
    expect(unwrapMermaidPre([])).toBeNull()
    expect(unwrapMermaidPre([<div key="1" />, <div key="2" />])).toBeNull()
    expect(unwrapMermaidPre("raw-text")).toBeNull()
    expect(unwrapMermaidPre(<span>nope</span>)).toBeNull()

    const node = <MermaidDiagram code="graph TD; A-->B" />
    const unwrapped = unwrapMermaidPre(node)
    expect(unwrapped).not.toBeNull()
  })
})

// ══════════════════════════════════════════════════════════════════════════════
// 2. MermaidDiagram component
// ══════════════════════════════════════════════════════════════════════════════

describe("MermaidDiagram component coverage", () => {
  it("视口懒加载、渲染中状态、流式防抖更新（合并与同码短路）与 estimatedHeight", async () => {
    vi.useFakeTimers()
    const firstRender = deferred<{ svg: string }>()
    mocks.mermaidRender.mockReturnValueOnce(firstRender.promise)

    const { container, rerender, unmount } = render(
      <MermaidDiagram code={"line1\nline2\nline3\nline4\nline5"} />,
    )
    expect((container.firstChild as HTMLElement).style.minHeight).toBe("100px")
    expect(screen.getByText("图表")).toBeInTheDocument()

    // isIntersecting=false 不启动渲染
    triggerIntersect(false)
    expect(mocks.mermaidRender).not.toHaveBeenCalled()

    // isIntersecting=true 显示 rendering 态
    triggerIntersect(true)
    expect(screen.getByText("正在渲染图表...")).toBeInTheDocument()

    await act(async () => {
      firstRender.resolve({ svg: SAMPLE_SVG })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByTitle("放大图表（Esc 关闭）")).toBeInTheDocument()
    expect(mocks.mermaidRender).toHaveBeenCalledTimes(1)

    // 相同 code 不触发重新渲染
    rerender(<MermaidDiagram code={"line1\nline2\nline3\nline4\nline5"} />)
    await act(async () => {
      vi.advanceTimersByTime(400)
    })
    expect(mocks.mermaidRender).toHaveBeenCalledTimes(1)

    // 流式连续变更 code：260ms 防抖内前一次定时器被取消，仅最终 code 渲染一次
    rerender(<MermaidDiagram code="graph TD; A-->B" />)
    rerender(<MermaidDiagram code="graph TD; A-->C" />)
    expect(mocks.mermaidRender).toHaveBeenCalledTimes(1)
    await act(async () => {
      vi.advanceTimersByTime(260)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.mermaidRender).toHaveBeenCalledTimes(2)
    expect(mocks.mermaidRender).toHaveBeenLastCalledWith(expect.any(String), "graph TD; A-->C")

    // 待触发防抖期间卸载，清理 timer
    rerender(<MermaidDiagram code="graph TD; A-->D" />)
    unmount()
    await act(async () => {
      vi.advanceTimersByTime(300)
    })
    expect(mocks.mermaidRender).toHaveBeenCalledTimes(2)
  })

  it("灯箱展开/缩放上限与下限/内部点击阻止冒泡/背景点击、X 按钮与 Escape 关闭及焦点恢复", async () => {
    const { container } = render(<MermaidDiagram code="one" />)
    expect((container.firstChild as HTMLElement).style.minHeight).toBe("80px")

    triggerIntersect(true)
    const zoomBtn = await screen.findByTitle("放大图表（Esc 关闭）")

    // 点击 SVG 主体展开灯箱
    const svgHost = container.querySelector('[class*="cursor-zoom-in"]') as HTMLElement
    fireEvent.click(svgHost)
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(screen.getByText("100%")).toBeInTheDocument()

    // 内部容器点击 stopPropagation 不关闭
    const innerBox = document.querySelector('[class*="relative h-[90vh]"]') as HTMLElement
    fireEvent.click(innerBox)
    expect(screen.getByRole("dialog")).toBeInTheDocument()

    // 放大至上限 500% 与缩小至下限 30%
    const plusBtn = screen.getByRole("button", { name: "放大图表" })
    const minusBtn = screen.getByRole("button", { name: "缩小图表" })
    for (let i = 0; i < 16; i += 1) fireEvent.click(plusBtn)
    expect(screen.getByText("500%")).toBeInTheDocument()
    for (let i = 0; i < 18; i += 1) fireEvent.click(minusBtn)
    expect(screen.getByText("30%")).toBeInTheDocument()

    // 点击背景遮罩关闭并重置缩放
    fireEvent.click(screen.getByRole("dialog"))
    expect(screen.queryByRole("dialog")).toBeNull()

    // 聚焦按钮后点击展开 → Escape 关闭并调用焦点恢复
    zoomBtn.focus()
    fireEvent.click(zoomBtn)
    expect(screen.getByText("100%")).toBeInTheDocument()
    const focusSpy = vi.spyOn(HTMLElement.prototype, "focus")
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expect(focusSpy).toHaveBeenCalled()
    focusSpy.mockRestore()

    // 点击 X 关闭按钮
    fireEvent.click(zoomBtn)
    fireEvent.click(screen.getByRole("button", { name: "关闭图表" }))
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("错误态（无效 SVG、Error 异常、非 Error 异常）以及卸载取消竞态保护", async () => {
    // 1. 净化后为空 SVG -> 语法错误告警
    mocks.mermaidRender.mockResolvedValueOnce({ svg: "<div>invalid</div>" })
    const v1 = render(<MermaidDiagram code="bad1" />)
    triggerIntersect(true)
    expect(await screen.findByRole("alert")).toBeInTheDocument()
    // 错误状态下变更 code 不崩溃
    v1.rerender(<MermaidDiagram code="bad2" />)
    v1.unmount()

    // 2. 抛出 Error 与非 Error 字符串
    mocks.mermaidRender.mockRejectedValueOnce(new Error("syntax boom"))
    const v2 = render(<MermaidDiagram code="err1" />)
    triggerIntersect(true)
    expect(await screen.findByText(/syntax boom/)).toBeInTheDocument()
    v2.unmount()

    mocks.mermaidRender.mockRejectedValueOnce("plain-err")
    const v3 = render(<MermaidDiagram code="err2" />)
    triggerIntersect(true)
    expect(await screen.findByText(/plain-err/)).toBeInTheDocument()
    v3.unmount()

    // 3. 成功与失败在卸载后 resolve/reject，均被 cancelled 静默丢弃
    const pendingOk = deferred<{ svg: string }>()
    mocks.mermaidRender.mockReturnValueOnce(pendingOk.promise)
    const v4 = render(<MermaidDiagram code="cancel-ok" />)
    triggerIntersect(true)
    v4.unmount()
    await act(async () => {
      pendingOk.resolve({ svg: SAMPLE_SVG })
      await Promise.resolve()
    })

    const pendingErr = deferred<{ svg: string }>()
    mocks.mermaidRender.mockReturnValueOnce(pendingErr.promise)
    const v5 = render(<MermaidDiagram code="cancel-err" />)
    triggerIntersect(true)
    v5.unmount()
    await act(async () => {
      pendingErr.reject(new Error("late-err"))
      await Promise.resolve()
    })
  })
})

// ══════════════════════════════════════════════════════════════════════════════
// 3. GateHost
// ══════════════════════════════════════════════════════════════════════════════

describe("GateHost coverage", () => {
  it("默认导出、enabled 默认判定（isTauri && hasProject）、禁用与状态对比去重（isSamePendingGate/isSameLoopState/isSameStringArray）", async () => {
    expect(GateHostDefault).toBe(GateHost)
    expect(GATE_HOST_FAILURE_THRESHOLD).toBe(3)
    vi.useFakeTimers()

    // 未传 enabled 且 isTauri=false -> 不激活
    const { rerender, unmount } = render(<GateHost />)
    expect(mocks.listPendingGates).not.toHaveBeenCalled()

    // isTauri=true 但无项目 -> 仍不激活
    mocks.isTauri.mockReturnValue(true)
    rerender(<GateHost />)
    expect(mocks.listPendingGates).not.toHaveBeenCalled()

    // isTauri=true 且有项目 -> 激活并使用默认 pollMs=1000
    mocks.wikiState.project = { id: "p1", name: "Book", path: "/book" }
    const g1 = makePendingGate({ hit_criteria: ["protected_prefix", "destructive_op"] })
    mocks.listPendingGates.mockResolvedValue([g1])
    mocks.fetchLoopState.mockResolvedValue({ ...RUNNING_LOOP })
    rerender(<GateHost />)
    await act(async () => {})
    expect(screen.getByTestId("confirm-gate-dialog")).toBeInTheDocument()

    // 下一轮返回等值新对象（新数组同元素）→ isSamePendingGate / isSameLoopState / isSameStringArray 返回 true
    mocks.listPendingGates.mockResolvedValue([{ ...g1, hit_criteria: ["protected_prefix", "destructive_op"] }])
    mocks.fetchLoopState.mockResolvedValue({ ...RUNNING_LOOP })
    await act(async () => {
      vi.advanceTimersByTime(1000)
    })

    // 下一轮 hit_criteria 元素变化（同长不同值）→ isSameStringArray 返回 false
    mocks.listPendingGates.mockResolvedValue([{ ...g1, hit_criteria: ["protected_prefix", "external_side_effect"] }])
    await act(async () => {
      vi.advanceTimersByTime(1000)
    })

    // 下一轮 hit_criteria 长度变化 / undefined → isSameStringArray 返回 false
    mocks.listPendingGates.mockResolvedValue([{ ...g1, hit_criteria: ["protected_prefix"] }])
    await act(async () => {
      vi.advanceTimersByTime(1000)
    })
    mocks.listPendingGates.mockResolvedValue([
      { ...g1, hit_criteria: undefined as unknown as string[] },
    ])
    await act(async () => {
      vi.advanceTimersByTime(1000)
    })

    // 下一轮返回非数组 gates、缺 request_id 畸形项、以及非对象 loop state → 安全降级为 null
    mocks.listPendingGates.mockResolvedValue(null as unknown as PendingGate[])
    mocks.fetchLoopState.mockResolvedValue(null as unknown as LoopState)
    await act(async () => {
      vi.advanceTimersByTime(1000)
    })
    expect(screen.queryByTestId("confirm-gate-dialog")).toBeNull()

    mocks.listPendingGates.mockResolvedValue([{ op: "bad" } as unknown as PendingGate])
    await act(async () => {
      vi.advanceTimersByTime(1000)
    })
    expect(screen.queryByTestId("confirm-gate-dialog")).toBeNull()

    // enabled 从 true 切到 false 停止轮询
    rerender(<GateHost enabled={false} />)
    unmount()
  })

  it("确认弹窗裁决回调 onResolved、熔断横幅恢复（有/无 halt_request_id）与连续失败角标出现/清零", async () => {
    vi.useFakeTimers()

    // 1. 待裁决请求拒绝后触发 handleResolved 并立刻刷新
    mocks.listPendingGates.mockResolvedValueOnce([makePendingGate()]).mockResolvedValue([])
    mocks.fetchLoopState.mockResolvedValue({ ...RUNNING_LOOP })
    const { unmount } = render(<GateHost enabled pollMs={500} />)
    await act(async () => {})
    expect(screen.getByTestId("confirm-gate-dialog")).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(screen.getByTestId("confirm-gate-reject"))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.invoke).toHaveBeenCalledWith("confirm_gate_resolve", {
      requestId: "req-1",
      decision: "denied",
      note: "rejected in dialog",
    })
    expect(mocks.listPendingGates.mock.calls.length).toBeGreaterThanOrEqual(2)

    // 2. 熔断且缺 halt_request_id -> 仅横幅无恢复按钮
    mocks.fetchLoopState.mockResolvedValue({ ...RUNNING_LOOP, halted: true, halt_request_id: null })
    await act(async () => {
      vi.advanceTimersByTime(500)
    })
    expect(screen.getByTestId("gate-halt-banner")).toBeInTheDocument()
    expect(screen.queryByTestId("gate-halt-resume")).toBeNull()

    // 3. 熔断且携带 halt_request_id -> 点击恢复进入 resuming 态，完成后刷新
    const resumeDef = deferred<{ decision: string }>()
    mocks.resumeAfterHalt.mockReturnValueOnce(resumeDef.promise)
    mocks.fetchLoopState.mockResolvedValue({
      ...RUNNING_LOOP,
      halted: true,
      halt_request_id: "halt-42",
      count: 3,
    })
    await act(async () => {
      vi.advanceTimersByTime(500)
    })
    const resumeBtn = screen.getByTestId("gate-halt-resume") as HTMLButtonElement
    fireEvent.click(resumeBtn)
    expect(resumeBtn.disabled).toBe(true)
    expect(mocks.resumeAfterHalt).toHaveBeenCalledWith("halt-42", "resumed from host banner")

    mocks.fetchLoopState.mockResolvedValue({ ...RUNNING_LOOP })
    await act(async () => {
      resumeDef.resolve({ decision: "resume_after_halt" })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.queryByTestId("gate-halt-banner")).toBeNull()

    // 4. 连续失败 3 次挂角标，恢复后自动消失
    mocks.listPendingGates.mockRejectedValue(new Error("rpc down"))
    mocks.fetchLoopState.mockRejectedValue(new Error("rpc down"))
    await act(async () => {
      vi.advanceTimersByTime(500)
    })
    expect(screen.queryByTestId("gate-service-unavailable")).toBeNull()
    await act(async () => {
      vi.advanceTimersByTime(500)
    })
    expect(screen.queryByTestId("gate-service-unavailable")).toBeNull()
    await act(async () => {
      vi.advanceTimersByTime(500)
    })
    expect(screen.getByTestId("gate-service-unavailable")).toBeInTheDocument()

    mocks.listPendingGates.mockResolvedValue([])
    mocks.fetchLoopState.mockResolvedValue({ ...RUNNING_LOOP })
    await act(async () => {
      vi.advanceTimersByTime(500)
    })
    expect(screen.queryByTestId("gate-service-unavailable")).toBeNull()

    unmount()
  })

  it("空闲退避、焦点唤醒、页面隐藏暂停/恢复、初始隐藏、stale cycle 丢弃与卸载中完成竞态", async () => {
    vi.useFakeTimers()
    const origHidden = Object.getOwnPropertyDescriptor(document, "hidden")

    try {
      // 1. 初始挂载时 document.hidden=true → wakeNow 暂停不发请求，切回可见后立刻轮询
      Object.defineProperty(document, "hidden", { configurable: true, value: true })
      const firstView = render(<GateHost enabled pollMs={1000} />)
      await act(async () => {})
      expect(mocks.listPendingGates).not.toHaveBeenCalled()

      Object.defineProperty(document, "hidden", { configurable: true, value: false })
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"))
      })
      expect(mocks.listPendingGates).toHaveBeenCalledTimes(1)

      // 连续 2 次空闲 → 退避至 3000ms
      await act(async () => {
        vi.advanceTimersByTime(1000)
      })
      expect(mocks.listPendingGates).toHaveBeenCalledTimes(2)
      await act(async () => {
        vi.advanceTimersByTime(2000)
      })
      expect(mocks.listPendingGates).toHaveBeenCalledTimes(2)
      await act(async () => {
        vi.advanceTimersByTime(1000)
      })
      expect(mocks.listPendingGates).toHaveBeenCalledTimes(3)

      // focus 事件触发 wakeNow 立即重查
      await act(async () => {
        window.dispatchEvent(new Event("focus"))
      })
      expect(mocks.listPendingGates).toHaveBeenCalledTimes(4)

      // stale cycle：慢请求进行中触发 focus 开启新 cycle，旧请求稍后 resolve 不再调度
      const slowGates = deferred<PendingGate[]>()
      mocks.listPendingGates.mockReturnValueOnce(slowGates.promise)
      await act(async () => {
        vi.advanceTimersByTime(1000)
      })
      expect(mocks.listPendingGates).toHaveBeenCalledTimes(5)

      mocks.listPendingGates.mockResolvedValue([])
      await act(async () => {
        window.dispatchEvent(new Event("focus"))
      })
      expect(mocks.listPendingGates).toHaveBeenCalledTimes(6)

      await act(async () => {
        slowGates.resolve([])
        await Promise.resolve()
      })

      // 在 refresh 进行期间 document.hidden 变为 true → scheduleNext 检查 hidden 早退
      const hideInFlight = deferred<PendingGate[]>()
      mocks.listPendingGates.mockReturnValueOnce(hideInFlight.promise)
      await act(async () => {
        vi.advanceTimersByTime(1000)
      })
      Object.defineProperty(document, "hidden", { configurable: true, value: true })
      await act(async () => {
        hideInFlight.resolve([])
        await Promise.resolve()
      })
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"))
        // hidden=true 时 focus 事件触发 wakeNow 直接早退
        window.dispatchEvent(new Event("focus"))
        vi.advanceTimersByTime(5000)
      })
      const countWhileHidden = mocks.listPendingGates.mock.calls.length
      expect(countWhileHidden).toBe(7)

      // 恢复可见并启动一轮请求完成后，不发 visibilitychange 直接置 hidden=true，定时器触发时命中 runCycle hidden 早退
      Object.defineProperty(document, "hidden", { configurable: true, value: false })
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"))
      })
      const countAfterVisible = mocks.listPendingGates.mock.calls.length
      Object.defineProperty(document, "hidden", { configurable: true, value: true })
      await act(async () => {
        vi.advanceTimersByTime(1000)
      })
      expect(mocks.listPendingGates.mock.calls.length).toBe(countAfterVisible)

      // 恢复可见并启动挂起请求后立刻 unmount → disposed 保护丢弃结果
      Object.defineProperty(document, "hidden", { configurable: true, value: false })
      const unmountInFlight = deferred<PendingGate[]>()
      mocks.listPendingGates.mockReturnValueOnce(unmountInFlight.promise)
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"))
      })
      firstView.unmount()
      await act(async () => {
        unmountInFlight.resolve([])
        await Promise.resolve()
      })
    } finally {
      if (origHidden) {
        Object.defineProperty(document, "hidden", origHidden)
      } else {
        Object.defineProperty(document, "hidden", { configurable: true, value: false })
      }
    }
  })
})
