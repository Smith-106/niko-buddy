// SPDX-License-Identifier: GPL-3.0-only
// @vitest-environment jsdom

import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useRef, useState } from "react"

const uiB8Mocks = vi.hoisted(() => ({
  listDirectory: vi.fn(),
  readFile: vi.fn(),
  writeFileAtomic: vi.fn(async (..._args: unknown[]): Promise<void> => undefined),
  syncWikiFtsAfterWrite: vi.fn(async (..._args: unknown[]): Promise<void> => undefined),
}))

vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>()
  return {
    ...actual,
    useTranslation: () => ({ t: (k: string) => k }),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    listDirectory: (...args: unknown[]) => uiB8Mocks.listDirectory(...args),
    readFile: (...args: unknown[]) => uiB8Mocks.readFile(...args),
    writeFileAtomic: (...args: unknown[]) => uiB8Mocks.writeFileAtomic(...args),
  }
})

vi.mock("@/lib/wiki-fts-sync", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/wiki-fts-sync")>()
  return {
    ...actual,
    syncWikiFtsAfterWrite: (...args: unknown[]) => uiB8Mocks.syncWikiFtsAfterWrite(...args),
  }
})

import {
  EditorFindReplaceBar,
  useEditorFindReplace,
} from "@/components/editor/editor-find-replace-bar"
import { EntityRenameDialog } from "@/components/novel/entity-rename-dialog"

function FindReplaceHarness({ initialText }: { initialText: string }) {
  const [value, setValue] = useState(initialText)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const headingRef = useRef("H1")
  const valueRef = useRef(initialText)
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
    scheduleRaf: (_k, task) => {
      task()
      return () => undefined
    },
    resize: vi.fn(),
    scrollToRange: vi.fn(),
  })
  return (
    <div>
      <textarea
        ref={textareaRef}
        data-testid="harness-textarea"
        value={value}
        onChange={(e) => {
          valueRef.current = e.target.value
          setValue(e.target.value)
        }}
        onKeyDown={(e) => controller.handleTextareaKeyDown(e)}
      />
      <EditorFindReplaceBar controller={controller} />
    </div>
  )
}

describe("v2.52.0 coverage UI batch 8", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    uiB8Mocks.listDirectory.mockResolvedValue([])
    uiB8Mocks.readFile.mockResolvedValue("")
    uiB8Mocks.writeFileAtomic.mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("covers EditorFindReplaceBar regex expansion tokens, invalid regex, null textarea guards, and replaceAll", () => {
    // 1) UI interactive flow with regex capture groups, named groups, $$ $& $` $' $12 $99
    render(<FindReplaceHarness initialText="foo123 bar456" />)
    const ta = screen.getByTestId("harness-textarea") as HTMLTextAreaElement
    fireEvent.keyDown(ta, { key: "h", ctrlKey: true })
    expect(screen.getByTestId("editor-find-replace-bar")).toBeTruthy()

    // Toggle case-sensitive & regex
    fireEvent.click(screen.getByTestId("find-replace-case-btn"))
    fireEvent.click(screen.getByTestId("find-replace-regex-btn"))

    // Invalid regex triggers alert
    const queryInput = screen.getByTestId("find-replace-query-input")
    fireEvent.change(queryInput, { target: { value: "[" } })
    expect(screen.getByTestId("find-replace-regex-error")).toBeTruthy()

    // Valid regex with numbered & named groups + fallback $99 / $<missing>
    fireEvent.change(queryInput, { target: { value: "(?<word>[a-z]+)(\\d+)" } })
    const replInput = screen.getByTestId("find-replace-replacement-input")
    fireEvent.change(replInput, { target: { value: "$$|$&|$`|$'|$<word>|$<nope>|$12|$99" } })
    fireEvent.click(screen.getByTestId("find-replace-next-btn"))
    fireEvent.click(screen.getByTestId("find-replace-prev-btn"))
    fireEvent.click(screen.getByTestId("find-replace-one-btn"))
    expect(ta.value).toContain("$|foo123|")
    expect(ta.value).toContain("$<nope>")
    expect(ta.value).toContain("$99")

    // Zero-length regex replaceAll + Escape close
    fireEvent.change(queryInput, { target: { value: "^" } })
    fireEvent.change(replInput, { target: { value: ">" } })
    fireEvent.click(screen.getByTestId("find-replace-all-btn"))
    expect(ta.value.startsWith(">")).toBe(true)

    fireEvent.keyDown(screen.getByTestId("editor-find-replace-bar"), { key: "Escape" })
    expect(screen.queryByTestId("editor-find-replace-bar")).toBeNull()

    // 2) Hook with null textareaRef hits L189 (!el) & L260 (!textarea)
    const nullRef = { current: null as HTMLTextAreaElement | null }
    const valueRef = { current: "abc abc" }
    const { result } = renderHook(() =>
      useEditorFindReplace({
        value: valueRef.current,
        textareaRef: nullRef,
        headingRef: { current: "H" },
        valueRef,
        setValue: (next) => {
          valueRef.current = next
        },
        markDirty: vi.fn(),
        rebuild: vi.fn(),
        recordSnapshot: vi.fn(),
        suppressNextChangeRef: { current: false },
        scheduleRaf: (_k, task) => {
          task()
          return () => undefined
        },
        resize: vi.fn(),
        scrollToRange: vi.fn(),
      }),
    )
    act(() => {
      result.current.handleTextareaKeyDown({
        key: "f",
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        preventDefault: vi.fn(),
        nativeEvent: { isComposing: false, keyCode: 0 },
      } as unknown as Parameters<typeof result.current.handleTextareaKeyDown>[0])
      result.current.setQuery("abc")
    })
    act(() => {
      result.current.navigate(1)
      result.current.replaceCurrent()
    })
    expect(valueRef.current).toBe(" abc")
  })

  it("covers EntityRenameDialog trailing slash root, excluded paths, unmount mid-scan/mid-apply, and happy path", async () => {
    // 1) Happy path with trailing slash root, excluded paths, outside-root path, chapter & entity & json files
    uiB8Mocks.listDirectory.mockResolvedValueOnce([
      { name: "", path: "/proj/", is_dir: false },
      { name: "config", path: "/proj/.git/config", is_dir: false },
      { name: "cache.json", path: "/proj/.novel/cache/cache.json", is_dir: false },
      { name: "status.json", path: "/proj/status.json", is_dir: false },
      { name: "outside.md", path: "/other/outside.md", is_dir: false },
      { name: "ch01.md", path: "/proj/wiki/chapters/ch01.md", is_dir: false },
      { name: "hero.md", path: "/proj/wiki/entities/hero.md", is_dir: false },
      { name: "states.json", path: "/proj/.novel/character-states.json", is_dir: false },
    ])
    uiB8Mocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("ch01.md")) return "林远走进了大殿。"
      if (p.endsWith("hero.md")) return "# 林远\n主角简介。"
      if (p.endsWith("states.json")) return JSON.stringify({ characters: [{ name: "林远" }] })
      return "林远"
    })
    const onRenamed = vi.fn()
    const { unmount } = render(
      <EntityRenameDialog
        open
        onOpenChange={vi.fn()}
        projectPath="/proj/"
        initialOldName="林远"
        onRenamed={onRenamed}
      />,
    )
    fireEvent.change(screen.getByTestId("entity-rename-new-input"), { target: { value: "林清远" } })
    fireEvent.click(screen.getByTestId("entity-rename-preview-btn"))
    await waitFor(() =>
      expect((screen.getByTestId("entity-rename-apply-btn") as HTMLButtonElement).disabled).toBe(false),
    )
    fireEvent.click(screen.getByTestId("entity-rename-apply-btn"))
    await waitFor(() => expect(onRenamed).toHaveBeenCalledTimes(1))
    unmount()

    // 2) Unmount mid-scan (resolve path L703)
    let resolveScan!: (v: unknown[]) => void
    uiB8Mocks.listDirectory.mockImplementationOnce(
      () => new Promise<unknown[]>((res) => { resolveScan = res }),
    )
    const m1 = render(
      <EntityRenameDialog open onOpenChange={vi.fn()} projectPath="/proj" initialOldName="甲" />,
    )
    fireEvent.change(screen.getByTestId("entity-rename-new-input"), { target: { value: "乙" } })
    fireEvent.click(screen.getByTestId("entity-rename-preview-btn"))
    m1.unmount()
    await act(async () => {
      resolveScan([])
      await Promise.resolve()
    })

    // 3) Unmount mid-scan (reject path L708)
    let rejectScan!: (e: Error) => void
    uiB8Mocks.listDirectory.mockImplementationOnce(
      () => new Promise<unknown[]>((_res, rej) => { rejectScan = rej }),
    )
    const m2 = render(
      <EntityRenameDialog open onOpenChange={vi.fn()} projectPath="/proj" initialOldName="甲" />,
    )
    fireEvent.change(screen.getByTestId("entity-rename-new-input"), { target: { value: "乙" } })
    fireEvent.click(screen.getByTestId("entity-rename-preview-btn"))
    m2.unmount()
    await act(async () => {
      rejectScan(new Error("scan cancelled"))
      await Promise.resolve()
    })

    // 4) Unmount mid-apply (resolve L728 & reject L733)
    uiB8Mocks.listDirectory.mockResolvedValueOnce([
      { name: "ch01.md", path: "/proj/wiki/chapters/ch01.md", is_dir: false },
    ])
    uiB8Mocks.readFile.mockResolvedValue("甲出发了。")
    let resolveWrite: (() => void) | undefined
    uiB8Mocks.writeFileAtomic.mockImplementationOnce(
      () => new Promise<void>((res) => { resolveWrite = res }),
    )
    const m3 = render(
      <EntityRenameDialog open onOpenChange={vi.fn()} projectPath="/proj" initialOldName="甲" />,
    )
    fireEvent.change(screen.getByTestId("entity-rename-new-input"), { target: { value: "乙" } })
    fireEvent.click(screen.getByTestId("entity-rename-preview-btn"))
    await waitFor(() =>
      expect((screen.getByTestId("entity-rename-apply-btn") as HTMLButtonElement).disabled).toBe(false),
    )
    fireEvent.click(screen.getByTestId("entity-rename-apply-btn"))
    await waitFor(() => expect(resolveWrite).toBeDefined())
    m3.unmount()
    await act(async () => {
      resolveWrite?.()
      await Promise.resolve()
    })

    uiB8Mocks.listDirectory.mockResolvedValueOnce([
      { name: "ch01.md", path: "/proj/wiki/chapters/ch01.md", is_dir: false },
    ])
    uiB8Mocks.readFile.mockResolvedValue("甲出发了。")
    let rejectWrite: ((e: Error) => void) | undefined
    uiB8Mocks.writeFileAtomic.mockImplementationOnce(
      () => new Promise<void>((_res, rej) => { rejectWrite = rej }),
    )
    const m4 = render(
      <EntityRenameDialog open onOpenChange={vi.fn()} projectPath="/proj" initialOldName="甲" />,
    )
    fireEvent.change(screen.getByTestId("entity-rename-new-input"), { target: { value: "乙" } })
    fireEvent.click(screen.getByTestId("entity-rename-preview-btn"))
    await waitFor(() =>
      expect((screen.getByTestId("entity-rename-apply-btn") as HTMLButtonElement).disabled).toBe(false),
    )
    fireEvent.click(screen.getByTestId("entity-rename-apply-btn"))
    await waitFor(() => expect(rejectWrite).toBeDefined())
    m4.unmount()
    await act(async () => {
      rejectWrite?.(new Error("write cancelled"))
      await Promise.resolve()
    })
  })
})
