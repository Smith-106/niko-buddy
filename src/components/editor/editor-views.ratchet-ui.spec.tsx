// @vitest-environment jsdom
// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import type { KeyboardEvent as ReactKeyboardEvent } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import "@testing-library/jest-dom/vitest"
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react"
import "@/i18n"
import { useWikiStore } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"
import type { PageHoverPreview } from "@/lib/wikilink-index"

const mocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  convertFileSrc: vi.fn((p: string) => `asset://${p}`),
  openExternalUrl: vi.fn(async (_url: string) => {}),
  loadPageHoverPreview: vi.fn<
    (path: string, dataVersion: number) => Promise<PageHoverPreview | null>
  >(async () => ({
    title: "林渊",
    type: "character",
    summary: "主角简介",
    tags: ["主角"],
    path: "/proj/wiki/entities/linyuan.md",
  })),
  fileExists: vi.fn(async (_path: string) => false),
  createDirectory: vi.fn(async (_dir: string) => {}),
  listDirectory: vi.fn(async (_dir: string): Promise<FileNode[]> => []),
  writeFileAtomic: vi.fn(async (_path: string, _content: string) => {}),
}))

vi.mock("@/lib/platform", () => ({
  isTauri: () => mocks.isTauri(),
}))

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (p: string) => mocks.convertFileSrc(p),
}))

vi.mock("@/lib/open-external-url", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/open-external-url")>()
  return {
    ...actual,
    openExternalUrl: (url: string) => mocks.openExternalUrl(url),
  }
})

vi.mock("@/lib/wikilink-index", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/wikilink-index")>()
  return {
    ...actual,
    loadPageHoverPreview: (path: string, dataVersion: number) =>
      mocks.loadPageHoverPreview(path, dataVersion),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    fileExists: (p: string) => mocks.fileExists(p),
    createDirectory: (d: string) => mocks.createDirectory(d),
    listDirectory: (d: string) => mocks.listDirectory(d),
    writeFileAtomic: (p: string, c: string) => mocks.writeFileAtomic(p, c),
  }
})

import { FilePreview } from "./file-preview"
import { WikiReader } from "./wiki-reader"
import {
  useEditorSlashCommands,
  useWritingAutocompleteOverlays,
} from "./use-editor-slash-commands"
import {
  EDITOR_SLASH_COMMANDS,
  applySlashCommandInsert,
  buildParagraphSelectionAfterSlashStrip,
  detectActiveSlashTrigger,
  type EditorSlashCommand,
} from "@/lib/editor-slash-commands"

describe("FilePreview ratchet coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.isTauri.mockReturnValue(false)
    mocks.convertFileSrc.mockImplementation((p: string) => `asset://${p}`)
    mocks.openExternalUrl.mockResolvedValue(undefined)
  })

  afterEach(() => {
    cleanup()
  })

  it("Tauri 模式下 image/video/audio 的 convertFileSrc 抛错与快速卸载取消分支", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.convertFileSrc.mockImplementation(() => {
      throw new Error("convert boom")
    })

    const { rerender, unmount } = render(<FilePreview filePath="/book/a.png" textContent="" />)
    await waitFor(() => {
      expect(mocks.convertFileSrc).toHaveBeenCalledWith("/book/a.png")
    })

    rerender(<FilePreview filePath="/book/v.mp4" textContent="" />)
    await waitFor(() => {
      expect(mocks.convertFileSrc).toHaveBeenCalledWith("/book/v.mp4")
    })

    rerender(<FilePreview filePath="/book/s.mp3" textContent="" />)
    await waitFor(() => {
      expect(mocks.convertFileSrc).toHaveBeenCalledWith("/book/s.mp3")
    })

    // 卸载取消分支：动态 import 尚未 resolve 前 unmount
    mocks.convertFileSrc.mockImplementation((p: string) => `asset://${p}`)
    rerender(<FilePreview filePath="/book/b.png" textContent="" />)
    unmount()

    const vView = render(<FilePreview filePath="/book/b.mp4" textContent="" />)
    vView.unmount()

    const aView = render(<FilePreview filePath="/book/b.mp3" textContent="" />)
    aView.unmount()
  })

  it("Markdown 预览：锚点链接直放行、无 href 链接、外链打开失败走 warn", async () => {
    mocks.openExternalUrl.mockRejectedValueOnce(new Error("opener blocked"))

    const md = [
      "[内部锚点](#heading-1)",
      "[无地址]()",
      "[外部站点](https://example.com/docs)",
    ].join("\n\n")

    render(<FilePreview filePath="/book/readme.txt" textContent={md} />)

    // 1) 片段链接点击走 if (isFragment) return
    const fragmentLink = screen.getByText("内部锚点")
    fireEvent.click(fragmentLink)
    expect(mocks.openExternalUrl).not.toHaveBeenCalled()

    // 2) 无 href 链接渲染正常且点击不触发外链
    const emptyLink = screen.getByText("无地址")
    fireEvent.click(emptyLink)
    expect(mocks.openExternalUrl).not.toHaveBeenCalled()

    // 3) 安全外链失败触发 catch 日志
    const extLink = screen.getByText("外部站点")
    fireEvent.click(extLink)
    await waitFor(() => {
      expect(mocks.openExternalUrl).toHaveBeenCalledWith("https://example.com/docs")
    })
  })
})

describe("WikiReader ratchet coverage", () => {
  const FILE_TREE: FileNode[] = [
    {
      name: "wiki",
      path: "/proj/wiki",
      is_dir: true,
      children: [
        {
          name: "entities",
          path: "/proj/wiki/entities",
          is_dir: true,
          children: [
            { name: "linyuan.md", path: "/proj/wiki/entities/linyuan.md", is_dir: false },
          ],
        },
        {
          name: "broken-dir",
          path: "/proj/wiki/broken-dir",
          is_dir: true,
          children: null as unknown as FileNode[],
        },
      ],
    },
  ]

  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    mocks.openExternalUrl.mockResolvedValue(undefined)
    mocks.fileExists.mockResolvedValue(false)
    mocks.listDirectory.mockResolvedValue(FILE_TREE)
    mocks.writeFileAtomic.mockResolvedValue(undefined)
    mocks.loadPageHoverPreview.mockResolvedValue({
      title: "林渊",
      type: "character",
      summary: "主角摘要",
      tags: ["主角"],
      path: "/proj/wiki/entities/linyuan.md",
    })
    useWikiStore.setState({
      project: { id: "p1", name: "测试书", path: "/proj" },
      fileTree: FILE_TREE,
      selectedFile: null,
      dataVersion: 1,
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    cleanup()
  })

  it("覆盖外链失败日志、路径双链命中/未命中、悬停保持与导航点击、断链创建（新建/已存在/非法名/写盘失败）", async () => {
    mocks.openExternalUrl.mockRejectedValueOnce(new Error("open failed"))

    render(
      <WikiReader
        body={[
          "[官网](https://example.org)",
          "[[wiki/entities/linyuan.md|林渊 *重点*]]",
          "[[wiki/entities/missing-sub.md|缺失子路]]",
          "[[new-hero|新角色]]",
          "[[blank-label|   ]]",
          "[[CON|保留名]]",
        ].join("\n\n")}
      />,
    )

    // 1) 外链 reject 走 catch
    fireEvent.click(screen.getByText("官网"))
    await act(async () => {
      await Promise.resolve()
    })
    expect(mocks.openExternalUrl).toHaveBeenCalledWith("https://example.org")

    // 2) 悬停已解析双链 -> 卡片展开 -> mouseEnter keepOpen -> mouseLeave scheduleHide -> 点击打开导航
    const resolvedLink = screen.getByRole("link", { name: /林渊/ })
    fireEvent.mouseEnter(resolvedLink)
    await act(async () => {
      vi.advanceTimersByTime(250)
      await Promise.resolve()
    })

    const hoverCard = screen.getByTestId("wikilink-hover-card")
    // 连续触发 leave -> enter（keepOpen 清除 hideTimer）-> leave -> enter
    fireEvent.mouseLeave(resolvedLink)
    fireEvent.mouseEnter(hoverCard)
    fireEvent.mouseLeave(hoverCard)
    fireEvent.mouseLeave(hoverCard)
    fireEvent.mouseEnter(hoverCard)

    fireEvent.click(screen.getByTestId("wikilink-hover-open-btn"))
    expect(useWikiStore.getState().selectedFile).toBe("/proj/wiki/entities/linyuan.md")
    expect(screen.queryByTestId("wikilink-hover-card")).not.toBeInTheDocument()

    // 3) 悬停断链 -> 点击创建新词条（文件不存在 -> 创建目录+写文件+刷新树）
    const missingLink = screen.getByRole("link", { name: "新角色" })
    fireEvent.mouseEnter(missingLink)
    await act(async () => {
      vi.advanceTimersByTime(250)
    })
    const createBtn = screen.getByTestId("wikilink-hover-create-btn")
    await act(async () => {
      fireEvent.click(createBtn)
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.createDirectory).toHaveBeenCalledWith("/proj/wiki/entities")
    expect(mocks.writeFileAtomic).toHaveBeenCalledWith(
      "/proj/wiki/entities/new-hero.md",
      expect.stringContaining("# 新角色"),
    )
    expect(useWikiStore.getState().selectedFile).toBe("/proj/wiki/entities/new-hero.md")

    // 4) 文件已存在时跳过写盘直接打开
    mocks.fileExists.mockResolvedValueOnce(true)
    mocks.writeFileAtomic.mockClear()
    fireEvent.mouseEnter(missingLink)
    await act(async () => {
      vi.advanceTimersByTime(250)
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId("wikilink-hover-create-btn"))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()

    // 5) 写盘失败走 catch
    mocks.fileExists.mockRejectedValueOnce(new Error("disk error"))
    fireEvent.mouseEnter(missingLink)
    await act(async () => {
      vi.advanceTimersByTime(250)
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId("wikilink-hover-create-btn"))
      await Promise.resolve()
      await Promise.resolve()
    })

    // 6) Windows 保留名 CON 被 sanitizeEntityFilename 拦截返回 null
    const reservedLink = screen.getByRole("link", { name: "保留名" })
    fireEvent.mouseEnter(reservedLink)
    await act(async () => {
      vi.advanceTimersByTime(250)
    })
    mocks.fileExists.mockClear()
    await act(async () => {
      fireEvent.click(screen.getByTestId("wikilink-hover-create-btn"))
      await Promise.resolve()
    })
    expect(mocks.fileExists).not.toHaveBeenCalled()

    // 6b) 仅空白显示标签的断链：命中 label || slug 与 cleanTitle 回退 safeName
    const blankLabelLink = Array.from(document.querySelectorAll("a")).find(
      (a) => a.getAttribute("href") === "#blank-label",
    )
    expect(blankLabelLink).toBeDefined()
    fireEvent.mouseEnter(blankLabelLink as HTMLAnchorElement)
    await act(async () => {
      vi.advanceTimersByTime(250)
    })
    mocks.fileExists.mockResolvedValueOnce(false)
    await act(async () => {
      fireEvent.click(screen.getByTestId("wikilink-hover-create-btn"))
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.writeFileAtomic).toHaveBeenCalledWith(
      "/proj/wiki/entities/blank-label.md",
      expect.stringContaining("# blank-label"),
    )

    // 7) 过期的 loadPageHoverPreview resolve 被 reqSeqRef 丢弃
    let resolveDelayed!: (v: PageHoverPreview | null) => void
    mocks.loadPageHoverPreview.mockImplementationOnce(
      () => new Promise<PageHoverPreview | null>((res) => { resolveDelayed = res }),
    )
    fireEvent.mouseEnter(resolvedLink)
    await act(async () => {
      vi.advanceTimersByTime(250)
    })
    fireEvent.mouseLeave(resolvedLink)
    await act(async () => {
      vi.advanceTimersByTime(200)
    })
    // 再次点击 dismiss 或触发后 resolve 过期请求
    fireEvent.click(resolvedLink)
    await act(async () => {
      resolveDelayed({
        title: "过期",
        type: "entity",
        summary: "",
        tags: [],
        path: "/proj/wiki/entities/stale.md",
      })
      await Promise.resolve()
    })
  })

  it("无项目（wikiRoot=null）时悬停与点击双链安全忽略", () => {
    useWikiStore.setState({ project: null, fileTree: [] })
    render(<WikiReader body="[[orphan|孤链]]" />)
    const link = screen.getByRole("link", { name: "孤链" })
    fireEvent.mouseEnter(link)
    act(() => {
      vi.advanceTimersByTime(300)
    })
    expect(screen.queryByTestId("wikilink-hover-card")).not.toBeInTheDocument()
    fireEvent.click(link)
  })
})

describe("editor-slash-commands pure & hook ratchet coverage", () => {
  afterEach(() => {
    cleanup()
  })

  it("纯逻辑边界：未闭合双链内、无斜杠行、多段选区与空行回退多段、默认 snippet/caret", () => {
    // 1) 未闭合 [[ 内不触发
    expect(detectActiveSlashTrigger("[[foo /bar", 10)).toBeNull()
    // 2) 当前行无 / 不触发
    expect(detectActiveSlashTrigger("hello world", 5)).toBeNull()

    // 3) applySlashCommandInsert 无 snippet/caretOffsetFromSnippetStart 回退默认
    const minimalCmd: EditorSlashCommand = {
      id: "empty",
      command: "/empty",
      category: "structure",
      labelKey: "k",
      descriptionKey: "d",
      keywords: [],
    }
    const inserted = applySlashCommandInsert("abc /em def", { start: 4, end: 7, query: "em" }, minimalCmd)
    expect(inserted).toEqual({ nextText: "abc  def", nextCaret: 4 })

    // 4) 多段文稿中第二段末尾触发（blockStart >= 0）
    const text1 = "第一段\n\n第二段正文 /polish"
    const res1 = buildParagraphSelectionAfterSlashStrip(text1, {
      start: text1.indexOf("/polish"),
      end: text1.length,
      query: "polish",
    })
    expect(res1.selection?.text.trim()).toBe("第二段正文")

    // 5) 独立空行触发，且前文含两段 \n\n（prevBreak >= 0）
    const text2 = "第一段\n\n第二段\n\n/polish"
    const res2 = buildParagraphSelectionAfterSlashStrip(text2, {
      start: text2.indexOf("/polish"),
      end: text2.length,
      query: "polish",
    })
    expect(res2.selection?.text).toBe("第二段")

    // 6) 光标前全空白、后有正文
    const text3 = "/polish\n\n后续正文"
    const res3 = buildParagraphSelectionAfterSlashStrip(text3, {
      start: 0,
      end: 7,
      query: "polish",
    })
    expect(res3.selection?.text).toBe("后续正文")
  })

  it("useEditorSlashCommands & useWritingAutocompleteOverlays 全分支：同步、键盘导航、结构插入与 AI 命令", () => {
    const textarea = document.createElement("textarea")
    document.body.appendChild(textarea)
    const textareaRef = { current: textarea }
    const setValue = vi.fn()
    const markDirty = vi.fn()
    const rebuild = vi.fn()
    const scheduleRaf = vi.fn((_k: "enter", fn: () => void) => fn())
    const resize = vi.fn()
    const onSelectionAction = vi.fn()

    const makeKeyEvent = (key: string, extra: Partial<ReactKeyboardEvent<HTMLTextAreaElement>> = {}) =>
      ({
        key,
        preventDefault: vi.fn(),
        nativeEvent: { isComposing: false },
        ...extra,
      }) as unknown as ReactKeyboardEvent<HTMLTextAreaElement>

    const { result, rerender } = renderHook(
      (props: { value: string; disabled?: boolean; hasAction?: boolean }) =>
        useEditorSlashCommands({
          value: props.value,
          heading: "# 第一章",
          textareaRef,
          setValue,
          markDirty,
          rebuild,
          scheduleRaf,
          resize,
          onSelectionAction: props.hasAction === false ? undefined : onSelectionAction,
          selectionActionDisabled: props.disabled ?? false,
        }),
      { initialProps: { value: "正文 /", disabled: false, hasAction: true } },
    )

    // 1) 无 trigger 时 executeCommand / handleKeyDown 安全返回
    act(() => {
      result.current.executeCommand(EDITOR_SLASH_COMMANDS[0])
    })
    expect(setValue).not.toHaveBeenCalled()
    expect(result.current.handleKeyDown(makeKeyEvent("ArrowDown"))).toBe(false)

    // 2) syncFromTextarea(el=null) 与无触发文本均 dismiss
    act(() => {
      result.current.syncFromTextarea("abc", null)
    })
    expect(result.current.isOpen).toBe(false)
    textarea.value = "plain text"
    textarea.selectionStart = 10
    act(() => {
      result.current.syncFromTextarea("plain text", textarea)
    })
    expect(result.current.isOpen).toBe(false)

    // 3) 检测到 "/" 触发，测试 ArrowDown / ArrowUp / 其他键 / Escape
    textarea.value = "正文 /"
    textarea.selectionStart = 4
    act(() => {
      result.current.syncFromTextarea("正文 /", textarea)
    })
    expect(result.current.isOpen).toBe(true)

    act(() => {
      expect(result.current.handleKeyDown(makeKeyEvent("ArrowDown"))).toBe(true)
    })
    expect(result.current.activeIndex).toBe(1)

    act(() => {
      expect(result.current.handleKeyDown(makeKeyEvent("ArrowUp"))).toBe(true)
    })
    expect(result.current.activeIndex).toBe(0)

    expect(result.current.handleKeyDown(makeKeyEvent("x"))).toBe(false)

    act(() => {
      expect(result.current.handleKeyDown(makeKeyEvent("Escape"))).toBe(true)
    })
    expect(result.current.isOpen).toBe(false)

    // 4) 无匹配命令时 commands.length === 0 返回 false
    rerender({ value: "正文 /zzzz-no-match", disabled: false, hasAction: true })
    textarea.value = "正文 /zzzz-no-match"
    textarea.selectionStart = textarea.value.length
    act(() => {
      result.current.syncFromTextarea(textarea.value, textarea)
    })
    expect(result.current.commands).toHaveLength(0)
    expect(result.current.handleKeyDown(makeKeyEvent("Enter"))).toBe(false)

    // 5) 通过 Tab 执行结构插入命令（el 存在）
    rerender({ value: "正文 /scene", disabled: false, hasAction: true })
    textarea.value = "正文 /scene"
    textarea.selectionStart = textarea.value.length
    act(() => {
      result.current.syncFromTextarea(textarea.value, textarea)
    })
    act(() => {
      expect(result.current.handleKeyDown(makeKeyEvent("Tab"))).toBe(true)
    })
    expect(setValue).toHaveBeenCalled()
    expect(markDirty).toHaveBeenCalled()
    expect(rebuild).toHaveBeenCalled()
    expect(resize).toHaveBeenCalled()

    // 6) 执行 AI 命令：正常有选区
    rerender({ value: "这一段需要润色 /polish", disabled: false, hasAction: true })
    textarea.value = "这一段需要润色 /polish"
    textarea.selectionStart = textarea.value.length
    act(() => {
      result.current.syncFromTextarea(textarea.value, textarea)
    })
    act(() => {
      expect(result.current.handleKeyDown(makeKeyEvent("Enter"))).toBe(true)
    })
    expect(onSelectionAction).toHaveBeenCalledWith(
      "polish",
      expect.objectContaining({ text: expect.stringContaining("这一段需要润色") }),
    )

    // 7) 执行 AI 命令：正文仅剩空白（selection=null，不调用 onSelectionAction）
    onSelectionAction.mockClear()
    rerender({ value: "/polish", disabled: false, hasAction: true })
    textarea.value = "/polish"
    textarea.selectionStart = 7
    act(() => {
      result.current.syncFromTextarea("/polish", textarea)
    })
    const polishCmd = EDITOR_SLASH_COMMANDS.find((c) => c.id === "polish")!
    act(() => {
      result.current.executeCommand(polishCmd)
    })
    expect(onSelectionAction).not.toHaveBeenCalled()

    // 8) 执行 AI 命令时 selectionActionDisabled=true 直接 dismiss
    rerender({ value: "正文 /polish", disabled: true, hasAction: true })
    textarea.value = "正文 /polish"
    textarea.selectionStart = textarea.value.length
    act(() => {
      result.current.syncFromTextarea(textarea.value, textarea)
    })
    act(() => {
      result.current.executeCommand(polishCmd)
    })
    expect(onSelectionAction).not.toHaveBeenCalled()
    expect(result.current.isOpen).toBe(false)

    // 9) 组合 Hook useWritingAutocompleteOverlays + selectionStart=null 降级 + wikilink 优先消费按键
    const nullCursorEl = document.createElement("textarea")
    Object.defineProperty(nullCursorEl, "selectionStart", { value: null, configurable: true })
    act(() => {
      result.current.syncFromTextarea("正文 /", nullCursorEl)
    })
    expect(result.current.isOpen).toBe(true)

    useWikiStore.setState({
      project: { id: "p1", name: "测试书", path: "/proj" },
      fileTree: [
        {
          name: "wiki",
          path: "/proj/wiki",
          is_dir: true,
          children: [
            { name: "hero.md", path: "/proj/wiki/hero.md", is_dir: false },
          ],
        },
      ],
    })
    const overlayHook = renderHook(() =>
      useWritingAutocompleteOverlays({
        value: "正文 /",
        heading: "# 一",
        textareaRef,
        setValue,
        markDirty,
        rebuild,
        scheduleRaf,
        resize,
        onSelectionAction,
      }),
    )
    textarea.value = "正文 /"
    textarea.selectionStart = 4
    act(() => {
      overlayHook.result.current.syncFromTextarea("正文 /", textarea)
    })
    expect(overlayHook.result.current.slash.isOpen).toBe(true)
    act(() => {
      expect(overlayHook.result.current.handleKeyDown(makeKeyEvent("Escape"))).toBe(true)
    })
    // 触发 wikilink 补全，命中 wikilink.handleKeyDown(event) === true 短路分支
    textarea.value = "[[he"
    textarea.selectionStart = 4
    act(() => {
      overlayHook.result.current.syncFromTextarea("[[he", textarea)
    })
    if (overlayHook.result.current.wikilink.isOpen) {
      act(() => {
        expect(overlayHook.result.current.handleKeyDown(makeKeyEvent("Escape"))).toBe(true)
      })
    }
    act(() => {
      overlayHook.result.current.dismissAll()
    })
    expect(overlayHook.result.current.slash.isOpen).toBe(false)

    document.body.removeChild(textarea)
  })
})
