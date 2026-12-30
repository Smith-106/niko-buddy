// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import fs from "node:fs"
import path from "node:path"
import ts from "typescript"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import type { FileNode, WikiProject } from "@/types/wiki"
import type { PreviewPanelWriteGate } from "./preview-panel"

const lazyDeAiState = vi.hoisted(() => {
  let loaderCalls = 0
  let resolveLoader: (() => void) | null = null
  const pendingLoader = new Promise<void>((resolve) => {
    resolveLoader = resolve
  })
  return {
    get loaderCalls() {
      return loaderCalls
    },
    markLoaded() {
      loaderCalls += 1
    },
    waitReady() {
      return pendingLoader
    },
    release() {
      resolveLoader?.()
    },
  }
})

const pvMocks = vi.hoisted(() => {
  const writeGate = {
    snapshot: vi.fn(),
    beginAdoption: vi.fn(),
    endAdoption: vi.fn(),
  } as unknown as PreviewPanelWriteGate

  return {
    writeGate,
    chapterToolbarRef: { current: null as HTMLDivElement | null },
    titleMeasureRef: { current: null as HTMLSpanElement | null },
    fileContentRef: { current: "" },
    selectedFileRef: { current: null as string | null },
    handleSave: vi.fn(),
    setTitleInput: vi.fn(),
    lastSetLoadedFilePath: null as ((path: string | null) => void) | null,
    wikiState: {
      project: { id: "p1", name: "Book", path: "/proj" } as WikiProject | null,
      selectedFile: "/proj/wiki/chapters/ch1.md" as string | null,
      selectedTrashItem: null,
      setSelectedTrashItem: vi.fn(),
      setActiveView: vi.fn(),
      fileContent: "# 第一章\n\n原文内容。",
      novelMode: true,
      chatExpanded: false,
      setChatExpanded: vi.fn(),
      setFileContent: vi.fn(),
      setFileTree: vi.fn(),
      setSelectedFile: vi.fn(),
      fileTree: [] as FileNode[],
      pendingEditorHighlight: null,
      setPendingEditorHighlight: vi.fn(),
      bumpDataVersion: vi.fn(),
      finalChapterSave: null,
      setFinalChapterSave: vi.fn(),
      clearFinalChapterSaveForPath: vi.fn(),
    },
  }
})

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  const useWikiStore = (selector: (s: typeof pvMocks.wikiState) => unknown) =>
    selector(pvMocks.wikiState)
  Object.assign(useWikiStore, { getState: () => pvMocks.wikiState })
  return { ...actual, useWikiStore }
})

vi.mock("@/stores/outline-generation-store", () => ({
  useOutlineGenerationStore: (selector: (s: { tasks: unknown[] }) => unknown) =>
    selector({ tasks: [] }),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    fileExists: vi.fn(async () => false),
    listDirectory: vi.fn(async () => []),
  }
})

vi.mock("./use-preview-chapter-lifecycle", () => ({
  usePreviewChapterLifecycle: (params: { setLoadedFilePath: (path: string | null) => void }) => {
    pvMocks.lastSetLoadedFilePath = params.setLoadedFilePath
    return {
      chapterToolbarRef: pvMocks.chapterToolbarRef,
      titleMeasureRef: pvMocks.titleMeasureRef,
      fileContentRef: pvMocks.fileContentRef,
      selectedFileRef: pvMocks.selectedFileRef,
      setTitleInput: pvMocks.setTitleInput,
      handleSave: pvMocks.handleSave,
      writeGate: pvMocks.writeGate,
    }
  },
}))

vi.mock("./use-preview-chapter-actions", () => ({
  usePreviewChapterActions: () => ({
    handleIngestOutline: vi.fn(),
    handleSaveAsFinal: vi.fn(async () => {}),
    handleReingest: vi.fn(async () => {}),
    handleFormatWriting: vi.fn(async () => {}),
    commitChapterTitleDraft: vi.fn(async () => {}),
    cancelChapterTitleEditing: vi.fn(),
  }),
}))

vi.mock("./use-preview-de-ai", () => ({
  usePreviewDeAi: (params: {
    setDeAiSourceContent: (v: string) => void
    setDeAiCandidateContent: (v: string) => void
    setDeAiPreviewOpen: (v: boolean) => void
  }) => ({
    handleDeAiProcess: vi.fn(async () => {
      params.setDeAiSourceContent("原文内容。")
      params.setDeAiCandidateContent("去AI味改写内容。")
      params.setDeAiPreviewOpen(true)
    }),
    handleDeAiModeChange: vi.fn(async () => {}),
    handleDeAiApply: vi.fn(),
    handleDeAiSaveDraft: vi.fn(async () => {}),
    handleDeAiClose: vi.fn(() => {
      params.setDeAiPreviewOpen(false)
    }),
    handleDeAiBatchStart: vi.fn(async () => {}),
    handleDeAiBatchCancel: vi.fn(),
    handleDeAiBatchAcceptAll: vi.fn(async () => {}),
    handleDeAiBatchAcceptChapter: vi.fn(async () => {}),
    handleDeAiBatchRejectChapter: vi.fn(async () => {}),
    handleDeAiBatchClose: vi.fn(),
  }),
}))

vi.mock("./use-preview-selection-transform", () => ({
  usePreviewSelectionTransform: () => ({
    handleSelectionAction: vi.fn(),
    handleSelectionActionCancel: vi.fn(),
    handleApplySelectionTransform: vi.fn(),
    handleCloseSelectionTransform: vi.fn(),
  }),
}))

vi.mock("./preview-chapter-toolbar", () => ({
  ChapterToolbarHeader: (props: { onDeAiProcess: () => void }) => (
    <div data-testid="stub-toolbar">
      <button type="button" data-testid="trigger-de-ai" onClick={props.onDeAiProcess}>
        de-ai
      </button>
    </div>
  ),
}))

vi.mock("@/components/editor/wiki-editor", () => ({
  WikiEditor: () => <div data-testid="stub-wiki-editor" />,
}))

vi.mock("@/components/editor/file-preview", () => ({
  FilePreview: () => <div data-testid="stub-file-preview" />,
}))

vi.mock("./preview-outline-overlays", () => ({ PreviewOutlineOverlays: () => null }))
vi.mock("./preview-cognition-overlays", () => ({ PreviewCognitionOverlays: () => null }))
vi.mock("@/components/novel/de-ai-batch-dialog", () => ({ DeAiBatchDialog: () => null }))
vi.mock("@/components/novel/text-transform-preview-dialog", () => ({
  TextTransformPreviewDialog: () => null,
}))

vi.mock("@/components/novel/de-ai-preview-dialog", async () => {
  lazyDeAiState.markLoaded()
  await lazyDeAiState.waitReady()
  return {
    DeAiPreviewDialog: (props: {
      open: boolean
      sourceContent: string
      candidateContent: string
      onClose: () => void
    }) => (
      <div
        data-testid="lazy-de-ai-dialog"
        data-open={String(props.open)}
        data-source={props.sourceContent}
        data-candidate={props.candidateContent}
      >
        <button type="button" data-testid="lazy-de-ai-close" onClick={props.onClose}>
          close
        </button>
      </div>
    ),
  }
})

import { PreviewPanel } from "./preview-panel"

function collectStaticValueImportSpecifiers(relativeFilePath: string): string[] {
  const fullPath = path.resolve(process.cwd(), relativeFilePath)
  const sourceText = fs.readFileSync(fullPath, "utf-8")
  const sf = ts.createSourceFile(fullPath, sourceText, ts.ScriptTarget.Latest, true)
  const specifiers: string[] = []
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const clause = stmt.importClause
    const isTypeOnly =
      Boolean(clause?.isTypeOnly) ||
      Boolean(
        clause &&
          !clause.name &&
          clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((el) => el.isTypeOnly),
      )
    if (!isTypeOnly) {
      specifiers.push(stmt.moduleSpecifier.text)
    }
  }
  return specifiers
}

function collectAllImportSpecifiers(relativeFilePath: string): string[] {
  const fullPath = path.resolve(process.cwd(), relativeFilePath)
  const sourceText = fs.readFileSync(fullPath, "utf-8")
  const sf = ts.createSourceFile(fullPath, sourceText, ts.ScriptTarget.Latest, true)
  const specifiers: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text)
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      specifiers.push(node.arguments[0].text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return specifiers
}

describe("DISC-011: Lazy DiffEditor & zero Monaco dependency regression guard", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    pvMocks.lastSetLoadedFilePath = null
  })

  afterEach(() => {
    cleanup()
  })

  it("preview-panel.tsx / de-ai-preview-dialog.tsx / snapshot-viewer.tsx keep lazy diff boundaries and all four files have zero @monaco-editor/react or monaco-editor imports", () => {
    const forbiddenStaticRe = /(?:^|\/)(?:de-ai-preview-dialog|monaco-diff-editor)$|^@monaco-editor\/react$|^monaco-editor(?:\/|$)/
    const forbiddenMonacoPkgRe = /^(?:@monaco-editor\/react|monaco-editor)(?:\/|$)/
    const guardedLazyFiles = [
      "src/components/layout/preview-panel.tsx",
      "src/components/novel/de-ai-preview-dialog.tsx",
      "src/components/novel/snapshot-viewer.tsx",
    ]
    const zeroMonacoFiles = [
      ...guardedLazyFiles,
      "src/components/novel/monaco-diff-editor.tsx",
    ]

    for (const file of guardedLazyFiles) {
      const staticImports = collectStaticValueImportSpecifiers(file)
      const violations = staticImports.filter((spec) => forbiddenStaticRe.test(spec))
      expect(violations, `${file} must not statically import lazy diff/DeAi dialog chunks`).toEqual([])
    }

    for (const file of zeroMonacoFiles) {
      const allImports = collectAllImportSpecifiers(file)
      const pkgViolations = allImports.filter((spec) => forbiddenMonacoPkgRe.test(spec))
      expect(pkgViolations, `${file} must have zero @monaco-editor/react or monaco-editor imports`).toEqual([])
    }

    // monaco-diff-editor.tsx must use narrow myers-diff helper rather than top-level @/lib/novel
    const monacoImports = collectStaticValueImportSpecifiers("src/components/novel/monaco-diff-editor.tsx")
    expect(monacoImports).not.toContain("@/lib/novel")
    expect(monacoImports).toContain("@/lib/myers-diff")
  })

  it("PreviewPanel does not load de-ai-preview-dialog chunk until opened, and mounts DeAiPreviewDialog when opened", async () => {
    render(<PreviewPanel />)

    await act(async () => {
      pvMocks.lastSetLoadedFilePath?.("/proj/wiki/chapters/ch1.md")
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(lazyDeAiState.loaderCalls).toBe(0)
    expect(screen.queryByTestId("lazy-de-ai-dialog")).toBeNull()

    fireEvent.click(screen.getByTestId("trigger-de-ai"))
    await waitFor(() => expect(lazyDeAiState.loaderCalls).toBe(1))
    expect(screen.queryByTestId("lazy-de-ai-dialog")).toBeNull()

    await act(async () => {
      lazyDeAiState.release()
      await Promise.resolve()
    })

    const dialog = await screen.findByTestId("lazy-de-ai-dialog")
    expect(dialog).toBeInTheDocument()
    expect(dialog.dataset.open).toBe("true")
    expect(dialog.dataset.source).toBe("原文内容。")
    expect(dialog.dataset.candidate).toBe("去AI味改写内容。")

    fireEvent.click(screen.getByTestId("lazy-de-ai-close"))
    await waitFor(() => expect(screen.queryByTestId("lazy-de-ai-dialog")).toBeNull())
  })
})
