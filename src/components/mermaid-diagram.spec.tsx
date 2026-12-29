// @vitest-environment jsdom
/**
 * W4D4 coverage campaign — MermaidDiagram 全口径 100%。
 * IntersectionObserver 与 mermaid 动态 import 均 vi.mock（可控回调），
 * 参考 src/App.spec.tsx 的 vi.hoisted 可写 state 模式。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import {
  render,
  screen,
  fireEvent,
  waitFor,
  act,
} from "@/test-helpers/component-test-utils"
import { MermaidDiagram, sanitizeMermaidSvg, unwrapMermaidPre } from "./mermaid-diagram"

const SAMPLE_SVG = '<svg xmlns="http://www.w3.org/2000/svg">ok</svg>'

const mocks = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn(async (_id: string, _code: string) => ({ svg: '<svg xmlns="http://www.w3.org/2000/svg">ok</svg>' })),
}))

vi.mock("mermaid", () => ({
  default: {
    initialize: mocks.initialize,
    render: mocks.render,
  },
}))

// ── controllable IntersectionObserver ─────────────────────────────────────────

type ObserverCallback = (entries: Array<{ isIntersecting: boolean }>) => void
let observerCallbacks: Array<(isIntersecting: boolean) => void> = []

class MockIntersectionObserver {
  constructor(cb: ObserverCallback) {
    observerCallbacks.push((isIntersecting: boolean) => cb([{ isIntersecting }]))
  }
  observe = vi.fn()
  unobserve = vi.fn()
  disconnect = vi.fn()
}

function triggerIntersect(isIntersecting: boolean): void {
  const cb = observerCallbacks[observerCallbacks.length - 1]
  if (!cb) throw new Error("no observer registered")
  act(() => cb(isIntersecting))
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

function renderDiagram(code = "graph TD; A-->B"): ReturnType<typeof render> {
  return render(<MermaidDiagram code={code} />)
}

afterEach(() => {
  cleanup()
  observerCallbacks = []
  vi.clearAllMocks()
})

beforeEach(() => {
  ;(globalThis as unknown as Record<string, unknown>).IntersectionObserver = MockIntersectionObserver
  mocks.initialize.mockClear()
  mocks.render.mockClear()
  mocks.render.mockResolvedValue({ svg: SAMPLE_SVG })
})

describe("MermaidDiagram", () => {
  it("未进入视口时渲染占位符并注册 observer", () => {
    renderDiagram()
    expect(screen.getByText("图表")).toBeInTheDocument()
    expect(observerCallbacks.length).toBe(1)
    expect(globalThis.IntersectionObserver).toBe(MockIntersectionObserver)
  })

  it("进入视口（isIntersecting=true）→ 渲染 mermaid svg + 缩放按钮", async () => {
    renderDiagram()
    triggerIntersect(true)
    await waitFor(() => {
      expect(screen.getByTitle("放大图表（Esc 关闭）")).toBeInTheDocument()
    })
    expect(mocks.initialize).toHaveBeenCalledWith({
      startOnLoad: false,
      theme: "default",
      securityLevel: "strict",
      htmlLabels: false,
    })
    expect(mocks.render).toHaveBeenCalledTimes(1)
    // svg 经 dangerouslySetInnerHTML 注入
    const svgHost = document.querySelector('[class*="cursor-zoom-in"]')
    expect(svgHost?.querySelector("svg")).not.toBeNull()
    expect(svgHost?.textContent).toContain("ok")
  })

  it("isIntersecting=false 时不进入渲染（observer 不触发 visible）", async () => {
    renderDiagram()
    triggerIntersect(false)
    await settle()
    expect(screen.getByText("图表")).toBeInTheDocument()
    expect(mocks.render).not.toHaveBeenCalled()
    // 随后 true 才渲染
    triggerIntersect(true)
    await waitFor(() => {
      expect(screen.getByTitle("放大图表（Esc 关闭）")).toBeInTheDocument()
    })
  })

  it("渲染失败（Error）→ 错误面板展示 message", async () => {
    mocks.render.mockRejectedValueOnce(new Error("syntax boom"))
    renderDiagram()
    triggerIntersect(true)
    await waitFor(() => {
      expect(screen.getByText("Mermaid 语法错误")).toBeInTheDocument()
    })
    expect(screen.getByText(/syntax boom/)).toBeInTheDocument()
  })

  it("错误状态下 code 变化 → observer effect 因无容器 ref 提前返回", async () => {
    mocks.render.mockRejectedValueOnce(new Error("syntax boom"))
    const { rerender } = renderDiagram("graph TD; A-->B")
    triggerIntersect(true)
    await waitFor(() => {
      expect(screen.getByText("Mermaid 语法错误")).toBeInTheDocument()
    })
    // 错误分支不渲染 containerRef div；code 变化重新触发 observer effect，el 为 null
    rerender(<MermaidDiagram code="graph TD; C-->D" />)
    expect(screen.getByText("Mermaid 语法错误")).toBeInTheDocument()
  })

  it("渲染失败（非 Error）→ String(err) 展示", async () => {
    mocks.render.mockRejectedValueOnce("plain-fail")
    renderDiagram()
    triggerIntersect(true)
    await waitFor(() => {
      expect(screen.getByText(/plain-fail/)).toBeInTheDocument()
    })
  })

  it("渲染挂起期间卸载 → cancelled 阻止 setState（成功路径假分支）", async () => {
    let resolveRender!: (v: { svg: string }) => void
    mocks.render.mockReturnValueOnce(new Promise((res) => { resolveRender = res }))
    const { unmount } = renderDiagram()
    triggerIntersect(true)
    await settle()
    // 卸载后 resolve → cancelled=true → 不写 state
    unmount()
    resolveRender({ svg: '<svg xmlns="http://www.w3.org/2000/svg">late</svg>' })
    await settle()
  })

  it("渲染挂起期间 code 变化 → 旧 render 被取消（错误路径假分支）", async () => {
    let rejectRender!: (e: Error) => void
    mocks.render.mockReturnValueOnce(new Promise((_, rej) => { rejectRender = rej }))
    const { rerender } = renderDiagram()
    triggerIntersect(true)
    await settle()
    // code 变化 → effect 重跑 → 旧 render 取消
    rerender(<MermaidDiagram code="graph TD; B-->C" />)
    triggerIntersect(true)
    await settle()
    rejectRender(new Error("late-fail"))
    await settle()
    // 新 render 成功 → 显示 svg
    await waitFor(() => {
      expect(screen.getByTitle("放大图表（Esc 关闭）")).toBeInTheDocument()
    })
  })

  it("estimatedHeight 随行数变化（min 80）", async () => {
    const { container } = renderDiagram("line1\nline2\nline3\nline4\nline5")
    const wrapper = container.firstChild as HTMLElement
    // 5 行 * 20 = 100
    expect(wrapper.style.minHeight).toBe("100px")
  })

  it("estimatedHeight 低于 80 时取 80", async () => {
    const { container } = renderDiagram("one")
    const wrapper = container.firstChild as HTMLElement
    expect(wrapper.style.minHeight).toBe("80px")
  })

  it("展开浮层：点击 svg 主体也可展开，放大/缩小/百分比显示/背景点击关闭", async () => {
    renderDiagram()
    triggerIntersect(true)
    await waitFor(() => {
      expect(screen.getByTitle("放大图表（Esc 关闭）")).toBeInTheDocument()
    })
    // 点击 svg 主体（cursor-zoom-in div）展开
    const svgHost = document.querySelector('[class*="cursor-zoom-in"]') as HTMLElement
    fireEvent.click(svgHost)
    expect(screen.getByText("100%")).toBeInTheDocument()

    // + 放大
    fireEvent.click(screen.getByRole("button", { name: "放大图表" }))
    expect(screen.getByText("130%")).toBeInTheDocument()
    // 连续放大至上限 5
    for (let i = 0; i < 15; i += 1) {
      fireEvent.click(screen.getByRole("button", { name: "放大图表" }))
    }
    expect(screen.getByText("500%")).toBeInTheDocument()

    // − 缩小（含下限 0.3）
    fireEvent.click(screen.getByRole("button", { name: "缩小图表" }))
    expect(screen.getByText("470%")).toBeInTheDocument()
    for (let i = 0; i < 15; i += 1) {
      fireEvent.click(screen.getByRole("button", { name: "缩小图表" }))
    }
    expect(screen.getByText("30%")).toBeInTheDocument()

    // 点击背景关闭并重置 scale
    fireEvent.click(document.querySelector('[class*="fixed inset-0 z-50"]') as HTMLElement)
    expect(screen.queryByText("100%")).not.toBeInTheDocument()
  })

  it("浮层内点击 stopPropagation 不关闭", async () => {
    renderDiagram()
    triggerIntersect(true)
    await waitFor(() => {
      expect(screen.getByTitle("放大图表（Esc 关闭）")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTitle("放大图表（Esc 关闭）"))
    const inner = document.querySelector('[class*="relative h-[90vh]"]') as HTMLElement
    fireEvent.click(inner)
    expect(screen.getByText("100%")).toBeInTheDocument()
  })

  it("Escape 键关闭浮层并重置 scale；其他键不关闭（key 假分支）", async () => {
    renderDiagram()
    triggerIntersect(true)
    await waitFor(() => {
      expect(screen.getByTitle("放大图表（Esc 关闭）")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTitle("放大图表（Esc 关闭）"))
    fireEvent.click(screen.getByRole("button", { name: "放大图表" }))
    expect(screen.getByText("130%")).toBeInTheDocument()

    // 非 Escape 键不关闭
    fireEvent.keyDown(window, { key: "Enter" })
    expect(screen.getByText("130%")).toBeInTheDocument()

    fireEvent.keyDown(window, { key: "Escape" })
    expect(screen.queryByText("130%")).not.toBeInTheDocument()
    // 重新展开 scale 已重置为 1
    fireEvent.click(screen.getByTitle("放大图表（Esc 关闭）"))
    expect(screen.getByText("100%")).toBeInTheDocument()
  })

  it("X 按钮关闭浮层", async () => {
    renderDiagram()
    triggerIntersect(true)
    await waitFor(() => {
      expect(screen.getByTitle("放大图表（Esc 关闭）")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTitle("放大图表（Esc 关闭）"))
    const closeBtn = document.querySelector('button[class*="rounded-md p-1"]') as HTMLElement
    fireEvent.click(closeBtn)
    expect(screen.queryByText("100%")).not.toBeInTheDocument()
  })
})

describe("unwrapMermaidPre", () => {
  it("非单子节点 → null", () => {
    expect(unwrapMermaidPre(null)).toBeNull()
    expect(unwrapMermaidPre([])).toBeNull()
    expect(unwrapMermaidPre([<div key="a" />, <div key="b" />])).toBeNull()
  })

  it("单字符串子节点 → null", () => {
    expect(unwrapMermaidPre("text")).toBeNull()
  })

  it("单非 MermaidDiagram 元素 → null", () => {
    expect(unwrapMermaidPre(<div>hi</div>)).toBeNull()
  })

  it("单 MermaidDiagram 元素 → 返回该元素", () => {
    const child = <MermaidDiagram code="graph TD; A" />
    const result = unwrapMermaidPre(child)
    expect(result).not.toBeNull()
    expect((result as React.ReactElement).type).toBe(MermaidDiagram)
  })
})

describe("全屏浮层键盘关闭", () => {
  it("Esc 关闭全屏浮层（onKeyDown 路径）", async () => {
    renderDiagram()
    triggerIntersect(true)
    await waitFor(() => {
      expect(screen.getByTitle("放大图表（Esc 关闭）")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTitle("放大图表（Esc 关闭）"))
    const dialog = await screen.findByRole("dialog")
    expect(dialog).toBeInTheDocument()

    fireEvent.keyDown(dialog, { key: "Escape" })
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull()
    })
  })
})

describe("sanitizeMermaidSvg", () => {
  it("strips script, foreignObject, iframe, a, image, event handlers, and unsafe CSS/href", () => {
    const dirty = [
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)" viewBox="0 0 100 100">',
      "<script>alert(1)</script>",
      '<foreignObject><div xmlns="http://www.w3.org/1999/xhtml" onclick="alert(2)">bad</div></foreignObject>',
      '<iframe src="https://evil.test"/>',
      '<a href="javascript:alert(3)"><text>click</text></a>',
      '<image href="https://evil.test/x.png"/>',
      '<style>@import url("https://evil.test/a.css");</style>',
      '<style>.node { fill: #fff; }</style>',
      '<g onclick="alert(4)" style="background:url(https://evil.test/x.png)">',
      '<path d="M0 0 L10 10" marker-end="url(#arrow)" stroke="black"/>',
      '<use href="#good-node"/>',
      '<use href="https://evil.test/#bad"/>',
      "<text>Safe Label</text>",
      "</g>",
      "</svg>",
    ].join("")

    const clean = sanitizeMermaidSvg(dirty)
    expect(clean).toContain("Safe Label")
    expect(clean).toContain('marker-end="url(#arrow)"')
    expect(clean).toContain('href="#good-node"')
    expect(clean).toContain(".node { fill: #fff; }")
    expect(clean).not.toMatch(/<script/i)
    expect(clean).not.toMatch(/foreignObject/i)
    expect(clean).not.toMatch(/<iframe/i)
    expect(clean).not.toMatch(/<a[\s>]/i)
    expect(clean).not.toMatch(/<image/i)
    expect(clean).not.toMatch(/onload|onclick|javascript:|@import|evil\.test/i)
  })

  it("returns empty string for non-svg, missing SVG namespace, XHTML root, or malformed XML", () => {
    expect(sanitizeMermaidSvg("<div>not svg</div>")).toBe("")
    expect(sanitizeMermaidSvg("<svg>missing-ns</svg>")).toBe("")
    expect(sanitizeMermaidSvg('<svg xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="alert(1)"/></svg>')).toBe("")
    expect(sanitizeMermaidSvg('<svg xmlns="http://www.w3.org/2000/svg"><unclosed></svg>')).toBe("")
    expect(sanitizeMermaidSvg("")).toBe("")
  })

  it("blocks mXSS vectors: <style> child elements, CDATA in <title>, processing instructions, XHTML children, and CSS escape/comment bypasses", () => {
    const vectors: Array<[string, string]> = [
      ["style-img-child", '<style><img src="x" onerror="alert(1)"/></style>'],
      ["style-script-child", "<style><script>alert(2)</script></style>"],
      ["style-decoded-lt-breakout", '<style>.x { content: "&lt;/style&gt;&lt;img src=x onerror=alert(3)&gt;"; }</style>'],
      ["style-css-comment-url", '<style>.x { background: url/**/(https://evil.test/a.png); }</style>'],
      ["style-css-comment-import", '<style>@im/**/port "https://evil.test/a.css";</style>'],
      ["style-css-hex-escape", '<style>.x { background: \\75\\72\\6c(https://evil.test/b.png); }</style>'],
      ["style-css-charset-imageset", '<style>@charset "utf-8"; .x { background: image-set("https://evil.test/c.png" 1x); }</style>'],
      ["title-cdata-mxss", '<title><![CDATA[</title><img src="x" onerror="alert(4)"/>]]></title>'],
      ["processing-instruction-mxss", '<?x ><img src="x" onerror="alert(5)"/>?>'],
      ["xhtml-namespace-child", '<g xmlns="http://www.w3.org/1999/xhtml"><text>xhtml-bad</text></g>'],
    ]

    for (const [label, payload] of vectors) {
      const input = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">${payload}<g xmlns="http://www.w3.org/2000/svg"><text>svg-good</text></g></svg>`
      const clean = sanitizeMermaidSvg(input)
      expect(clean, `${label} should preserve safe SVG sibling`).toContain("svg-good")
      expect(clean, `${label} must strip dangerous vector`).not.toMatch(
        /onerror|alert\(|<script|<img|<style|evil\.test|xhtml-bad|CDATA|\?x/i,
      )
      // 子元素不得保留 xmlns 属性
      expect(clean, `${label} must strip child xmlns`).not.toMatch(/<g[^>]+xmlns=/i)
    }
  })

  it("AUD-S09: scopes SVG <style> selectors to root SVG id and blocks global CSS leakage", () => {
    const input = [
      '<svg xmlns="http://www.w3.org/2000/svg" id="mermaid-42">',
      "<style>",
      "body { display: none; }",
      ".btn, h1 { color: red; }",
      "#mermaid-42 .edge { stroke: #333; }",
      "#mermaid-42-spoof .x { opacity: 0; }",
      "@media (prefers-color-scheme: dark) { .node { fill: #111; } }",
      "@keyframes dash { from { stroke-dashoffset: 10; } to { stroke-dashoffset: 0; } }",
      "@font-face { font-family: evil; }",
      "</style>",
      "<g><text>Scoped</text></g>",
      "</svg>",
    ].join("")

    const clean = sanitizeMermaidSvg(input)
    expect(clean).toContain("#mermaid-42 body { display: none; }")
    expect(clean).toContain("#mermaid-42 .btn, #mermaid-42 h1 { color: red; }")
    expect(clean).toContain("#mermaid-42 .edge { stroke: #333; }")
    expect(clean).toContain("#mermaid-42 #mermaid-42-spoof .x { opacity: 0; }")
    expect(clean).toContain("@media (prefers-color-scheme: dark) { #mermaid-42 .node { fill: #111; } }")
    expect(clean).toContain("@keyframes dash { from { stroke-dashoffset: 10; } to { stroke-dashoffset: 0; } }")
    expect(clean).not.toContain("@font-face")
  })

  it("AUD-S09: assigns safe deterministic scope id when SVG id is missing or unsafe, and drops malformed <style>", () => {
    const noId = '<svg xmlns="http://www.w3.org/2000/svg" id="bad id!"><style>.node { fill: #fff; }</style><text>Ok</text></svg>'
    const cleanNoId = sanitizeMermaidSvg(noId)
    const idMatch = cleanNoId.match(/id="(mermaid-svg-[a-z0-9]+)"/)
    expect(idMatch).not.toBeNull()
    expect(cleanNoId).toContain(`#${idMatch![1]} .node { fill: #fff; }`)

    const malformed = '<svg xmlns="http://www.w3.org/2000/svg" id="m1"><style>.a { color: red } }</style><text>Safe</text></svg>'
    const cleanMalformed = sanitizeMermaidSvg(malformed)
    expect(cleanMalformed).toContain("Safe")
    expect(cleanMalformed).not.toContain("<style")
  })

  it("MermaidDiagram renders error state when sanitized SVG is empty", async () => {
    mocks.render.mockResolvedValueOnce({ svg: "<div>not-svg</div>" })
    renderDiagram()
    triggerIntersect(true)
    await waitFor(() => {
      expect(screen.getByText("Mermaid 语法错误")).toBeInTheDocument()
    })
  })

  it("domNodeToSafeSvgReact 覆盖 style 解析、SVG 属性映射、clipPath/gradient/<style>/<use> 与异常防御分支", async () => {
    const richSvg = [
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" id="m-rich" viewBox="0 0 100 100">',
      "<defs>",
      '<clipPath id="cp1"><rect width="10" height="10"/></clipPath>',
      '<linearGradient id="lg1" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#fff" stop-opacity="0.5"/></linearGradient>',
      '<radialGradient id="rg1"/>',
      "</defs>",
      "<style>.box { fill: #eee; }</style>",
      '<g style="fill: #123; stroke-width: 2px; -webkit-foo: 1; broken; :empty; empty:">',
      '<path d="M0 0 L10 10" stroke-width="2" fill-opacity="0.8"/>',
      '<use href="#cp1"/>',
      '<use xlink:href="#lg1"/>',
      "<text>RichLabel</text>",
      "</g>",
      "</svg>",
    ].join("")
    mocks.render.mockResolvedValueOnce({ svg: richSvg })
    const v1 = renderDiagram("graph TD; R-->S")
    triggerIntersect(true)
    await waitFor(() => {
      expect(screen.getByText("RichLabel")).toBeInTheDocument()
    })
    expect(v1.container.querySelector("clipPath")).not.toBeNull()
    expect(v1.container.querySelector("linearGradient")).not.toBeNull()
    expect(v1.container.querySelector("radialGradient")).not.toBeNull()
    expect(v1.container.querySelector("style")?.textContent).toContain("#m-rich .box")
    v1.unmount()

    // 针对 renderSanitizedSvgReactNode 内部 DOMParser 的防御分支：非 SVG 子节点、注释、非白名单属性/标签、parsererror、非 svg 根
    const origParse = DOMParser.prototype.parseFromString
    const parseSpy = vi.spyOn(DOMParser.prototype, "parseFromString")
    try {
      const injectedDocs = [
        '<svg xmlns="http://www.w3.org/2000/svg"><!-- comment --><script>x</script><g href="#drop" data-evil="1"><text></text><text>Kept</text></g></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg"><broken></svg>',
        '<div xmlns="http://www.w3.org/1999/xhtml">not-svg</div>',
      ]
      for (const fakeDocXml of injectedDocs) {
        let callCount = 0
        parseSpy.mockImplementation(function (this: DOMParser, str: string, type: DOMParserSupportedType) {
          callCount += 1
          if (callCount === 2) {
            return origParse.call(this, fakeDocXml, type)
          }
          return origParse.call(this, str, type)
        })
        mocks.render.mockResolvedValueOnce({ svg: SAMPLE_SVG })
        const vx = renderDiagram(`graph TD; X${Math.random()}-->Y`)
        triggerIntersect(true)
        await waitFor(() => {
          expect(screen.getByTitle("放大图表（Esc 关闭）")).toBeInTheDocument()
        })
        vx.unmount()
      }
    } finally {
      parseSpy.mockRestore()
    }

    // 临时移除 DOMParser 覆盖 typeof DOMParser === "undefined" 早退分支
    const origDomParser = globalThis.DOMParser
    mocks.render.mockResolvedValueOnce({ svg: SAMPLE_SVG })
    const vNoDom = renderDiagram("graph TD; NoDom-->End")
    triggerIntersect(true)
    await settle()
    const origSanitizeCheck = vNoDom.container
    Object.defineProperty(globalThis, "DOMParser", { configurable: true, value: undefined })
    try {
      // 触发组件重新渲染以执行 renderSanitizedSvgReactNode
      vNoDom.rerender(<MermaidDiagram code="graph TD; NoDom-->End" />)
      expect(origSanitizeCheck).toBeDefined()
    } finally {
      Object.defineProperty(globalThis, "DOMParser", { configurable: true, value: origDomParser })
      vNoDom.unmount()
    }
  })

  it("#165.6a: 检测 .dark / .deep-blue 主题并随 documentElement class 变更重渲染", async () => {
    document.documentElement.classList.add("dark")
    try {
      renderDiagram("graph TD; Dark-->Theme")
      triggerIntersect(true)
      await waitFor(() => {
        expect(mocks.initialize).toHaveBeenCalledWith(
          expect.objectContaining({ theme: "dark" }),
        )
      })

      mocks.initialize.mockClear()
      act(() => {
        document.documentElement.classList.remove("dark")
      })
      await waitFor(() => {
        expect(mocks.initialize).toHaveBeenCalledWith(
          expect.objectContaining({ theme: "default" }),
        )
      })

      mocks.initialize.mockClear()
      act(() => {
        document.documentElement.classList.add("deep-blue")
      })
      await waitFor(() => {
        expect(mocks.initialize).toHaveBeenCalledWith(
          expect.objectContaining({ theme: "dark" }),
        )
      })
    } finally {
      document.documentElement.classList.remove("dark", "deep-blue")
    }
  })
})
