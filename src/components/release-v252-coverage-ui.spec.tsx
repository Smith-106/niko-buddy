// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors
// @vitest-environment jsdom

import { useRef, useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { setupDomGlobals } from "@/test-helpers/component-test-utils"
import "@/i18n"
import type { FileNode } from "@/types/wiki"

const invokeMock = vi.hoisted(() => vi.fn())
const fsMocks = vi.hoisted(() => ({
  listDirectory: vi.fn<(path: string, opts?: { maxDepth?: number }) => Promise<FileNode[]>>(),
  readFile: vi.fn<(path: string) => Promise<string>>(),
  writeFileAtomic: vi.fn<(path: string, contents: string) => Promise<void>>(),
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    listDirectory: fsMocks.listDirectory,
    readFile: fsMocks.readFile,
    writeFileAtomic: fsMocks.writeFileAtomic,
  }
})

import {
  EditorFindReplaceBar,
  useEditorFindReplace,
} from "@/components/editor/editor-find-replace-bar"
import {
  EditorDiskConflictBanner,
  computeContentDigest,
} from "@/components/editor/editor-disk-conflict-banner"
import { ExternalControlClipperCard } from "@/components/settings/sections/external-control-clipper-card"
import { ExternalControlSection } from "@/components/settings/sections/external-control-section"
import { EntityRenameDialog } from "@/components/novel/entity-rename-dialog"

function FindReplaceHarness({
  initialValue,
  onScrollToRange = vi.fn(),
}: {
  initialValue: string
  onScrollToRange?: (textarea: HTMLTextAreaElement, text: string, start: number, end: number) => void
}) {
  const [value, setValue] = useState(initialValue)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const headingRef = useRef("# 第一章")
  const valueRef = useRef(initialValue)
  const suppressNextChangeRef = useRef(false)
  const controller = useEditorFindReplace({
    value,
    textareaRef,
    headingRef,
    valueRef,
    setValue: (next) => {
      valueRef.current = next
      setValue(next)
    },
    markDirty: vi.fn(),
    rebuild: vi.fn(),
    recordSnapshot: vi.fn(),
    suppressNextChangeRef,
    scheduleRaf: (_key, task) => {
      task()
      return () => {}
    },
    resize: vi.fn(),
    scrollToRange: onScrollToRange,
  })
  return (
    <div>
      <EditorFindReplaceBar controller={controller} />
      <textarea
        ref={textareaRef}
        data-testid="harness-textarea"
        value={value}
        onChange={(e) => {
          valueRef.current = e.target.value
          setValue(e.target.value)
        }}
        onKeyDown={(e) => {
          controller.handleTextareaKeyDown(e)
        }}
      />
    </div>
  )
}

describe("EditorFindReplaceBar full regex expansion, truncation & keyboard coverage", () => {
  beforeEach(() => {
    setupDomGlobals()
    vi.clearAllMocks()
  })

  afterEach(() => {
    cleanup()
  })

  it("prefills query from selection, navigates with buttons/Enter, toggles replace & closes on Escape", () => {
    const scrollSpy = vi.fn()
    render(<FindReplaceHarness initialValue="Alpha beta alpha GAMMA alpha" onScrollToRange={scrollSpy} />)
    const ta = screen.getByTestId("harness-textarea") as HTMLTextAreaElement

    // 非快捷键 / Alt 组合键被忽略
    fireEvent.keyDown(ta, { key: "f", ctrlKey: true, altKey: true })
    expect(screen.queryByTestId("editor-find-replace-bar")).toBeNull()
    fireEvent.keyDown(ta, { key: "x", ctrlKey: true })
    expect(screen.queryByTestId("editor-find-replace-bar")).toBeNull()

    // 选中单行文本后 Ctrl+F 自动填充搜索词
    ta.setSelectionRange(0, 5)
    fireEvent.keyDown(ta, { key: "f", ctrlKey: true })
    expect(screen.getByTestId("editor-find-replace-bar")).toBeInTheDocument()
    const queryInput = screen.getByTestId("find-replace-query-input") as HTMLInputElement
    expect(queryInput.value).toBe("Alpha")
    expect(screen.getByTestId("find-replace-count").textContent).toContain("1 / 3")

    // 点击展开替换行 + 前后导航 + Enter / Shift+Enter
    fireEvent.click(screen.getByTestId("find-replace-toggle-replace"))
    expect(screen.getByTestId("find-replace-replacement-input")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("find-replace-next-btn"))
    expect(screen.getByTestId("find-replace-count").textContent).toContain("2 / 3")
    fireEvent.click(screen.getByTestId("find-replace-prev-btn"))
    expect(screen.getByTestId("find-replace-count").textContent).toContain("1 / 3")
    fireEvent.keyDown(queryInput, { key: "Enter" })
    fireEvent.keyDown(queryInput, { key: "Enter", shiftKey: true })
    expect(scrollSpy).toHaveBeenCalled()

    // 区分大小写切换
    fireEvent.click(screen.getByTestId("find-replace-case-btn"))
    expect(screen.getByTestId("find-replace-count").textContent).toContain("1 / 1")

    // 替换输入内按 Enter 执行单条替换
    const repInput = screen.getByTestId("find-replace-replacement-input")
    fireEvent.change(repInput, { target: { value: "OMEGA" } })
    fireEvent.keyDown(repInput, { key: "Enter" })
    expect(ta.value).toContain("OMEGA beta alpha")

    // 按 Escape 关闭查找替换条
    fireEvent.keyDown(screen.getByTestId("editor-find-replace-bar"), { key: "Escape" })
    expect(screen.queryByTestId("editor-find-replace-bar")).toBeNull()
  })

  it("expands regex replacement tokens ($$, $&, $`, $', $<name>, $1, $12, unknown) & handles >10k truncation", () => {
    render(<FindReplaceHarness initialValue="pre[foo-42]post" />)
    const ta = screen.getByTestId("harness-textarea") as HTMLTextAreaElement
    fireEvent.keyDown(ta, { key: "h", ctrlKey: true })
    fireEvent.click(screen.getByTestId("find-replace-regex-btn"))

    // 非法正则展示告警
    fireEvent.change(screen.getByTestId("find-replace-query-input"), { target: { value: "[" } })
    expect(screen.getByTestId("find-replace-regex-error")).toBeInTheDocument()

    // 合法含命名分组与数字分组的正则替换全部特殊 token
    fireEvent.change(screen.getByTestId("find-replace-query-input"), {
      target: { value: "(?<word>foo)-(\\d+)" },
    })
    fireEvent.change(screen.getByTestId("find-replace-replacement-input"), {
      target: { value: "$$|$&|$`|$'|$<word>|$<missing>|$2|$12|$99" },
    })
    fireEvent.click(screen.getByTestId("find-replace-all-btn"))
    expect(ta.value).toBe("pre[$|foo-42|pre[|]post|foo|$<missing>|42|foo2|$99]post")

    // 零宽正则 + 超过 MAX_FIND_MATCHES (10,000) 截断显示 "+"
    fireEvent.change(ta, { target: { value: "a".repeat(10_050) } })
    fireEvent.change(screen.getByTestId("find-replace-query-input"), { target: { value: "a" } })
    expect(screen.getByTestId("find-replace-count").textContent).toContain("10000+")

    // 零宽匹配正则不会死循环
    fireEvent.change(ta, { target: { value: "ab" } })
    fireEvent.change(screen.getByTestId("find-replace-query-input"), { target: { value: "(?=a)" } })
    expect(screen.getByTestId("find-replace-count").textContent).toContain("1 / 1")

    fireEvent.click(screen.getByTestId("find-replace-close-btn"))
    expect(screen.queryByTestId("editor-find-replace-bar")).toBeNull()
  })

  it("handles IME guards, empty query no-ops, multiline selection ignore & optional regex capture groups", () => {
    render(<FindReplaceHarness initialValue={"line1\nline2\nb"} />)
    const ta = screen.getByTestId("harness-textarea") as HTMLTextAreaElement

    // 多行选中文本不应预填 query
    ta.setSelectionRange(0, 9)
    fireEvent.keyDown(ta, { key: "h", ctrlKey: true })
    const queryInput = screen.getByTestId("find-replace-query-input") as HTMLInputElement
    expect(queryInput.value).toBe("")

    // IME composing 下 Enter / Escape 均被忽略
    fireEvent.keyDown(queryInput, { key: "Enter", isComposing: true, keyCode: 229 })
    const repInput = screen.getByTestId("find-replace-replacement-input")
    fireEvent.keyDown(repInput, { key: "Enter", isComposing: true, keyCode: 229 })
    fireEvent.keyDown(screen.getByTestId("editor-find-replace-bar"), {
      key: "Escape",
      isComposing: true,
      keyCode: 229,
    })
    expect(screen.getByTestId("editor-find-replace-bar")).toBeInTheDocument()

    // 空 query 下点击导航/替换安全 no-op
    fireEvent.keyDown(queryInput, { key: "Enter" })
    fireEvent.keyDown(repInput, { key: "Enter" })

    // 可选捕获分组未命中时展开为空串（覆盖 groups[idx-1] ?? "" 与 namedGroups[name] ?? ""）
    fireEvent.click(screen.getByTestId("find-replace-regex-btn"))
    fireEvent.change(queryInput, { target: { value: "(?<opt>x)?(y)?b" } })
    fireEvent.change(repInput, { target: { value: "[$<opt>|$2|$20]" } })
    fireEvent.click(screen.getByTestId("find-replace-one-btn"))
    expect(ta.value).toContain("[||0]")

    // 末尾零宽匹配（$）验证 lastIndex > text.length 正常终止
    fireEvent.change(queryInput, { target: { value: "$" } })
    expect(screen.getByTestId("find-replace-count").textContent).toContain("1 /")
  })
})

describe("EditorDiskConflictBanner fallback UTF-8 measurement & diff rendering", () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it("falls back to manual UTF-8 byte length when TextEncoder is unavailable", () => {
    const sample = "Aé中😀" // 1 + 2 + 3 + 4 = 10 bytes
    const withEncoder = computeContentDigest(sample)
    vi.stubGlobal("TextEncoder", undefined)
    const fallback = computeContentDigest(sample)
    expect(fallback.byteLength).toBe(10)
    expect(fallback.hash).toBe(withEncoder.hash)
  })

  it("renders identical diff notice and multi-line context-trimmed diff with empty lines", () => {
    const onKeep = vi.fn()
    const onReload = vi.fn()
    const { rerender } = render(
      <EditorDiskConflictBanner
        conflict={{
          path: "/proj/ch1.md",
          diskContent: "line1\r\nline2",
          localContent: "line1\nline2",
          detectedAt: 1,
        }}
        onKeepLocalOverwrite={onKeep}
        onReloadDisk={onReload}
      />,
    )

    fireEvent.click(screen.getByTestId("disk-conflict-toggle-diff"))
    expect(screen.getByTestId("editor-disk-conflict-diff")).toBeInTheDocument()

    // 多行差异 + 首尾超过 2 行上下文裁剪 + 空行渲染
    rerender(
      <EditorDiskConflictBanner
        conflict={{
          path: "/proj/ch1.md",
          diskContent: "s1\ns2\ns3\ns4\nold-line\n\ne1\ne2\ne3\ne4",
          localContent: "s1\ns2\ns3\ns4\nnew-line\n\ne1\ne2\ne3\ne4",
          detectedAt: 2,
        }}
        busy={false}
        onKeepLocalOverwrite={onKeep}
        onReloadDisk={onReload}
      />,
    )
    const diffText = screen.getByTestId("editor-disk-conflict-diff").textContent ?? ""
    expect(diffText).toContain("old-line")
    expect(diffText).toContain("new-line")
    expect(diffText).not.toContain("s1")
    expect(diffText).not.toContain("e4")

    fireEvent.click(screen.getByTestId("disk-conflict-keep-local"))
    fireEvent.click(screen.getByTestId("disk-conflict-reload-disk"))
    expect(onKeep).toHaveBeenCalledTimes(1)
    expect(onReload).toHaveBeenCalledTimes(1)
  })
})

describe("ExternalControlClipperCard legacy clipboard fallback & error paths", () => {
  const validTokenStatus = {
    configured: true,
    prefix: "clip",
    maskedPreview: "clip••••••••",
    fingerprint: "1122aabb",
    length: 64,
  }

  beforeEach(() => {
    setupDomGlobals()
    invokeMock.mockReset()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("skips initial load when loadEnabled=false and surfaces load failure when enabled", async () => {
    invokeMock.mockRejectedValue(new Error("vault unavailable"))
    const { rerender } = render(<ExternalControlClipperCard loadEnabled={false} />)
    expect(invokeMock).not.toHaveBeenCalled()

    rerender(<ExternalControlClipperCard loadEnabled />)
    await waitFor(() => {
      expect(screen.getByTestId("clipper-card-error")).toHaveTextContent("vault unavailable")
    })
  })

  it("handles legacy execCommand clipboard fallback, double-copy timer reset, validation & IPC errors", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_clipper_token_status") return Promise.resolve(validTokenStatus)
      if (cmd === "mcp_clipper_allowed_extensions_get") return Promise.resolve(["abcdefghijklmnop"])
      if (cmd === "mcp_clipper_get_pairing_token") return Promise.resolve("secret-clipper-token")
      if (cmd === "mcp_clipper_rotate_token") return Promise.reject(new Error("rotate boom"))
      if (cmd === "mcp_clipper_allowed_extensions_add") return Promise.reject(new Error("add boom"))
      if (cmd === "mcp_clipper_allowed_extensions_remove") return Promise.reject(new Error("remove boom"))
      return Promise.resolve(null)
    })

    const writeText = vi.fn().mockRejectedValue(new Error("clipboard denied"))
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })
    const execCommand = vi.fn().mockReturnValue(true)
    Object.defineProperty(document, "execCommand", {
      value: execCommand,
      configurable: true,
    })

    const { unmount } = render(<ExternalControlClipperCard loadEnabled />)
    await waitFor(() => {
      expect(screen.getByTestId("clipper-token-preview")).toHaveTextContent("clip••••••••")
    })

    // 两次点击触发 legacy fallback + 计时器覆盖清理
    await act(async () => {
      fireEvent.click(screen.getByTestId("clipper-copy-token"))
    })
    expect(execCommand).toHaveBeenCalledWith("copy")
    await act(async () => {
      fireEvent.click(screen.getByTestId("clipper-copy-token"))
    })

    // legacy fallback 也失败 -> 抛出 clipboard 错误
    execCommand.mockReturnValueOnce(false)
    await act(async () => {
      fireEvent.click(screen.getByTestId("clipper-copy-token"))
    })
    await waitFor(() => {
      expect(screen.getByTestId("clipper-card-error")).toHaveTextContent("clipboard denied")
    })

    // 轮换失败
    await act(async () => {
      fireEvent.click(screen.getByTestId("clipper-rotate-token"))
    })
    await waitFor(() => {
      expect(screen.getByTestId("clipper-card-error")).toHaveTextContent("rotate boom")
    })

    // 非法扩展 ID 本地校验拦截
    fireEvent.change(screen.getByTestId("clipper-extension-input"), { target: { value: "bad!" } })
    fireEvent.click(screen.getByTestId("clipper-extension-add"))
    await waitFor(() => {
      expect(screen.getByTestId("clipper-card-error")).toBeInTheDocument()
    })

    // 合法扩展 ID 但后端 IPC 失败
    fireEvent.change(screen.getByTestId("clipper-extension-input"), {
      target: { value: "validextensionid1234" },
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId("clipper-extension-add"))
    })
    await waitFor(() => {
      expect(screen.getByTestId("clipper-card-error")).toHaveTextContent("add boom")
    })

    // 删除扩展 ID 后端失败
    await act(async () => {
      fireEvent.click(screen.getByTestId("clipper-extension-remove-0"))
    })
    await waitFor(() => {
      expect(screen.getByTestId("clipper-card-error")).toHaveTextContent("remove boom")
    })

    // 触发一次成功 copy 并在定时未到期时卸载，覆盖 unmount 清理 timer 分支
    execCommand.mockReturnValueOnce(true)
    await act(async () => {
      fireEvent.click(screen.getByTestId("clipper-copy-token"))
    })
    unmount()
  })

  it("covers copied timer expiry callback, missing execCommand fallback & invalid status shape", async () => {
    vi.useFakeTimers()
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_clipper_token_status") return Promise.resolve({ invalid: true })
      if (cmd === "mcp_clipper_allowed_extensions_get") return Promise.resolve("not-an-array")
      if (cmd === "mcp_clipper_get_pairing_token") return Promise.resolve("tok-123")
      return Promise.resolve(null)
    })

    const writeText = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("no clipboard"))
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })
    Object.defineProperty(document, "execCommand", {
      value: undefined,
      configurable: true,
    })

    render(<ExternalControlClipperCard loadEnabled />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByTestId("clipper-token-preview")).toHaveTextContent("—")

    // 成功复制并走完 1500ms 定时器重置 copied=false
    await act(async () => {
      fireEvent.click(screen.getByTestId("clipper-copy-token"))
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      vi.advanceTimersByTime(1600)
    })

    // 第二次写剪贴板失败且 document.execCommand 不存在 -> tryLegacyClipboardCopy 返回 false -> 显示错误
    await act(async () => {
      fireEvent.click(screen.getByTestId("clipper-copy-token"))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByTestId("clipper-card-error")).toHaveTextContent("no clipboard")
  })
})

describe("ExternalControlSection clipboard endpoint/token copy & error branches", () => {
  beforeEach(() => {
    setupDomGlobals()
    invokeMock.mockReset()
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("handles copyEndpoint success/error, copyToken success/error, and profile switch timer reset", async () => {
    const runningStatus = {
      running: true,
      port: 45871,
      tool_count: 5,
      tools: ["app.ping"],
      sessions: [],
      endpoint: "http://127.0.0.1:45871/mcp",
      scope: "read",
    }
    const tokenStatus = {
      configured: true,
      prefix: "abcd",
      maskedPreview: "abcd••••••••",
      fingerprint: "deadbeef",
      length: 64,
    }
    let copyTokenAttempt = 0
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_status") return Promise.resolve(runningStatus)
      if (cmd === "mcp_server_token_status") return Promise.resolve(tokenStatus)
      if (cmd === "mcp_server_copy_token") {
        copyTokenAttempt += 1
        if (copyTokenAttempt === 3) return Promise.reject(new Error("token copy failed"))
        return Promise.resolve(tokenStatus)
      }
      if (cmd === "trusted_workspace_roots_get") return Promise.resolve([])
      if (cmd === "mcp_clipper_token_status") return Promise.resolve(tokenStatus)
      if (cmd === "mcp_clipper_allowed_extensions_get") return Promise.resolve([])
      return Promise.resolve(null)
    })

    const writeText = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("endpoint clipboard failed"))
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })

    const { unmount } = render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-endpoint")).toHaveTextContent(
        "http://127.0.0.1:45871/mcp",
      )
    })

    // 连续两次复制 endpoint 覆盖 timer 重置，第三次失败展示告警
    const copyEndpointBtn = screen.getByTestId("external-control-copy")
    await act(async () => {
      fireEvent.click(copyEndpointBtn)
      fireEvent.click(copyEndpointBtn)
    })
    await act(async () => {
      fireEvent.click(copyEndpointBtn)
    })
    await waitFor(() => {
      expect(screen.getByTestId("external-control-error")).toHaveTextContent("endpoint clipboard failed")
    })

    // 复制 token 成功两次 + 切换 profile 触发 resetCopiedToken + 第三次复制 token 失败
    const copyTokenBtn = screen.getByTestId("external-control-copy-token")
    await act(async () => {
      fireEvent.click(copyTokenBtn)
    })
    await act(async () => {
      fireEvent.click(copyTokenBtn)
    })
    const profileSelect = screen.getByTestId("external-control-token-profile")
    fireEvent.change(profileSelect, { target: { value: "reviewer" } })
    await act(async () => {
      fireEvent.click(copyTokenBtn)
    })
    await waitFor(() => {
      expect(screen.getByTestId("external-control-error")).toHaveTextContent("token copy failed")
    })
    unmount()
  })

  it("expires copyEndpoint and copyToken timers after 1500ms and clears timers cleanly on unmount", async () => {
    vi.useFakeTimers()
    const runningStatus = {
      running: true,
      port: 45871,
      tool_count: 2,
      tools: ["app.ping"],
      sessions: [],
      endpoint: "http://127.0.0.1:45871/mcp",
      scope: "read",
    }
    const tokenStatus = {
      configured: true,
      prefix: "abcd",
      maskedPreview: "abcd••••••••",
      fingerprint: "deadbeef",
      length: 64,
    }
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_status") return Promise.resolve(runningStatus)
      if (cmd === "mcp_server_token_status") return Promise.resolve(tokenStatus)
      if (cmd === "mcp_server_copy_token") return Promise.resolve(tokenStatus)
      if (cmd === "trusted_workspace_roots_get") return Promise.resolve([])
      if (cmd === "mcp_clipper_token_status") return Promise.resolve(tokenStatus)
      if (cmd === "mcp_clipper_allowed_extensions_get") return Promise.resolve([])
      return Promise.resolve(null)
    })
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    })

    const { unmount } = render(<ExternalControlSection />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    await act(async () => {
      fireEvent.click(screen.getByTestId("external-control-copy"))
      fireEvent.click(screen.getByTestId("external-control-copy-token"))
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      vi.advanceTimersByTime(1600)
    })

    // 再次点击并在 timer 未到期时卸载，覆盖 cleanup 两条 clearTimeout 分支
    await act(async () => {
      fireEvent.click(screen.getByTestId("external-control-copy"))
      fireEvent.click(screen.getByTestId("external-control-copy-token"))
      await Promise.resolve()
      await Promise.resolve()
    })
    unmount()
    vi.useRealTimers()
  })
})

describe("EntityRenameDialog truncation, large-file skip, conflict & error branches", () => {
  beforeEach(() => {
    setupDomGlobals()
    vi.clearAllMocks()
    fsMocks.writeFileAtomic.mockResolvedValue(undefined)
  })

  afterEach(() => {
    cleanup()
  })

  it("handles MAX_SCAN_FILES truncation, oversized file skip, >8 hunks, conflict & write failure banners", async () => {
    const root = "C:/books/huge"
    const manyFiles: FileNode[] = [
      // 被跳过的路径与非 md/json 文件
      {
        name: ".novel",
        path: `${root}/.novel`,
        is_dir: true,
        children: [
          {
            name: "telemetry",
            path: `${root}/.novel/telemetry`,
            is_dir: true,
            children: [{ name: "a.md", path: `${root}/.novel/telemetry/a.md`, is_dir: false }],
          },
        ],
      },
      { name: "image.png", path: `${root}/image.png`, is_dir: false },
      { name: "oversized.md", path: `${root}/oversized.md`, is_dir: false },
      { name: "ch-001.md", path: `${root}/ch-001.md`, is_dir: false },
      { name: "ch-002.md", path: `${root}/ch-002.md`, is_dir: false },
      { name: "ch-003.md", path: `${root}/ch-003.md`, is_dir: false },
      { name: "ch-004.md", path: `${root}/ch-004.md`, is_dir: false },
    ]
    for (let i = 0; i < 2_005; i += 1) {
      manyFiles.push({
        name: `extra-${i}.md`,
        path: `${root}/extra-${i}.md`,
        is_dir: false,
      })
    }

    const manyLines = Array.from({ length: 10 }, (_, idx) => `第${idx + 1}行：旧名出场。`).join("\n")
    let phase: "scan" | "apply" = "scan"
    fsMocks.listDirectory.mockResolvedValue(manyFiles)
    fsMocks.readFile.mockImplementation(async (filePath) => {
      if (filePath.endsWith("oversized.md")) return "x".repeat(500_005)
      if (filePath.endsWith("ch-001.md")) return manyLines
      if (filePath.endsWith("ch-002.md")) {
        if (phase === "apply") throw new Error("EIO read verify failed")
        return "旧名在第二章。"
      }
      if (filePath.endsWith("ch-003.md")) {
        return phase === "apply" ? "外部已修改内容" : "旧名在第三章。"
      }
      if (filePath.endsWith("ch-004.md")) return "旧名在第四章。"
      return "无关内容"
    })
    fsMocks.writeFileAtomic.mockImplementation(async (filePath) => {
      if (filePath.endsWith("ch-004.md")) throw new Error("EACCES atomic write failed")
    })

    const onOpenChange = vi.fn()
    render(
      <EntityRenameDialog
        open
        onOpenChange={onOpenChange}
        projectPath={root}
        initialOldName="旧名"
      />,
    )

    // 修改旧名与新名均清空已有预览
    fireEvent.change(screen.getByTestId("entity-rename-old-input"), { target: { value: "旧名" } })
    fireEvent.change(screen.getByTestId("entity-rename-new-input"), { target: { value: "新名" } })
    fireEvent.click(screen.getByTestId("entity-rename-preview-btn"))

    await waitFor(() => {
      expect(screen.getByTestId("entity-rename-preview")).toBeInTheDocument()
    })
    expect(screen.getByTestId("entity-rename-truncated-warning")).toBeInTheDocument()
    expect(screen.getByTestId("entity-rename-skipped-count")).toBeInTheDocument()

    // 进入 apply 阶段：ch-001 成功，ch-002 复核读失败，ch-003 外部修改冲突，ch-004 原子写失败
    phase = "apply"
    fireEvent.click(screen.getByTestId("entity-rename-apply-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("entity-rename-result")).toBeInTheDocument()
    })
    const conflictsList = screen.getByTestId("entity-rename-conflicts")
    expect(conflictsList.textContent).toContain("ch-002.md")
    expect(conflictsList.textContent).toContain("ch-003.md")
    expect(conflictsList.textContent).toContain("ch-004.md")

    // 关闭按钮调用 onOpenChange(false)
    fireEvent.click(screen.getByTestId("entity-rename-close-btn"))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("renders preview scan error banner and no-matches empty state", async () => {
    const root = "C:/books/empty"
    fsMocks.listDirectory.mockRejectedValueOnce(new Error("permission denied"))

    render(
      <EntityRenameDialog
        open
        onOpenChange={vi.fn()}
        projectPath={root}
        initialOldName="不存在角色"
      />,
    )

    fireEvent.change(screen.getByTestId("entity-rename-new-input"), { target: { value: "替换名" } })
    fireEvent.click(screen.getByTestId("entity-rename-preview-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("entity-rename-error")).toBeInTheDocument()
    })

    // 第二次扫描返回空树 -> 展示无匹配提示
    fsMocks.listDirectory.mockResolvedValueOnce([])
    fireEvent.click(screen.getByTestId("entity-rename-preview-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("entity-rename-no-matches")).toBeInTheDocument()
    })
  })

  it("handles empty projectPath, open toggle reset, in-flight scan cancellation on input change & apply close guard", async () => {
    const { rerender, unmount } = render(
      <EntityRenameDialog
        open
        onOpenChange={vi.fn()}
        projectPath="   "
        initialOldName="旧名"
      />,
    )
    expect(screen.getByTestId("entity-rename-preview-btn")).toBeDisabled()

    // 切换 open=false 再 open=true 覆盖重置逻辑
    rerender(
      <EntityRenameDialog
        open={false}
        onOpenChange={vi.fn()}
        projectPath="C:/books/demo"
        initialOldName="旧名"
      />,
    )
    const onOpenChange = vi.fn()
    rerender(
      <EntityRenameDialog
        open
        onOpenChange={onOpenChange}
        projectPath="C:/books/demo"
        initialOldName="旧名"
      />,
    )

    // 扫描进行中改名取消过期请求
    let resolveList!: (nodes: FileNode[]) => void
    fsMocks.listDirectory.mockImplementationOnce(
      () => new Promise<FileNode[]>((res) => { resolveList = res }),
    )
    fsMocks.readFile.mockResolvedValue("旧名出场。")
    fireEvent.change(screen.getByTestId("entity-rename-new-input"), { target: { value: "新名" } })
    fireEvent.click(screen.getByTestId("entity-rename-preview-btn"))
    await act(async () => {
      resolveList([{ name: "ch1.md", path: "C:/books/demo/ch1.md", is_dir: false }])
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(screen.getByTestId("entity-rename-preview")).toBeInTheDocument()
    })

    // apply 进行中不允许关闭（handleDialogOpenChange 返回 early）
    let releaseWrite!: () => void
    fsMocks.writeFileAtomic.mockImplementationOnce(
      () => new Promise<void>((res) => { releaseWrite = res }),
    )
    fireEvent.click(screen.getByTestId("entity-rename-apply-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("entity-rename-close-btn")).toBeDisabled()
    })
    fireEvent.keyDown(screen.getByTestId("entity-rename-dialog"), { key: "Escape" })
    expect(onOpenChange).not.toHaveBeenCalled()
    await act(async () => {
      releaseWrite()
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(screen.getByTestId("entity-rename-result")).toBeInTheDocument()
    })
    unmount()
  })
})
