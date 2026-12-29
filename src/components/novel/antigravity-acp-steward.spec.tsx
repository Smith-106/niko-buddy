// @vitest-environment jsdom
// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { TFunction } from "i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { STEWARD_NAVIGATE_EVENT } from "@/lib/mcp/steward-bridge"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import { useWikiStore } from "@/stores/wiki-store"
import { AcpStewardReceiptStrip } from "./antigravity-acp-steward-strip"
import { AcpTranscriptMessageItem } from "./antigravity-acp-transcript-sections"
import {
  classifyStewardToolCall,
  extractLatestCompletedStewardAction,
  parseStewardNavigateEventDetail,
} from "./antigravity-acp-view-helpers"

const mockT = ((key: string, opts?: Record<string, unknown>) => {
  if (!opts) return key
  return `${key}:${JSON.stringify(opts)}`
}) as unknown as TFunction

describe("ACP Steward-to-MCP helpers & receipt linkage", () => {
  beforeEach(() => {
    useAntigravityAcpStore.getState().reset()
    useWikiStore.setState({
      project: { path: "/book/demo", name: "demo" } as never,
      activeView: "antigravityAcp",
      selectedFile: null,
    })
  })

  afterEach(() => {
    cleanup()
  })

  it("classifies steward tools across all 7 studio domains and prefixes", () => {
    expect(classifyStewardToolCall("planning.list_scene_beats")).toEqual({
      domain: "planning",
      canonicalName: "planning.list_scene_beats",
      isWrite: false,
      isNavigate: false,
      isExport: false,
    })
    expect(
      classifyStewardToolCall("mcp__niko-buddy-writer__world.upsert_section"),
    ).toEqual({
      domain: "world",
      canonicalName: "world.upsert_section",
      isWrite: true,
      isNavigate: false,
      isExport: false,
    })
    expect(classifyStewardToolCall("character_set_aura_binding")).toEqual({
      domain: "character",
      canonicalName: "character.set_aura_binding",
      isWrite: true,
      isNavigate: false,
      isExport: false,
    })
    expect(classifyStewardToolCall("review.analyze_impact")).toMatchObject({
      domain: "review",
      isWrite: false,
    })
    expect(classifyStewardToolCall("creative.book_analysis_read")).toMatchObject({
      domain: "creative",
      isWrite: false,
    })
    expect(classifyStewardToolCall("creative.inspect_style_engine")).toBeNull()
    expect(classifyStewardToolCall("ops.export_book")).toMatchObject({
      domain: "ops",
      isWrite: true,
      isExport: true,
    })
    expect(classifyStewardToolCall("ui.navigate")).toMatchObject({
      domain: "ui",
      isWrite: true,
      isNavigate: true,
    })
    expect(classifyStewardToolCall("chapter.write")).toBeNull()
    expect(classifyStewardToolCall("")).toBeNull()

    // #193.6b: single-underscore Antigravity wire naming (`mcp_<server>_<tool>`) + double-underscore parity
    expect(classifyStewardToolCall("mcp_niko-buddy-writer_world_upsert")).toEqual({
      domain: "world",
      canonicalName: "world.upsert",
      isWrite: true,
      isNavigate: false,
      isExport: false,
    })
    expect(classifyStewardToolCall("mcp_niko-buddy-writer_planning_read")).toEqual({
      domain: "planning",
      canonicalName: "planning.read",
      isWrite: false,
      isNavigate: false,
      isExport: false,
    })
    // Dual-domain tool name (`review` + `audit`): non-greedy prefix must capture `review.audit_bundle`, not `audit.bundle`
    expect(classifyStewardToolCall("mcp_niko-buddy-writer_review_audit_bundle")).toEqual({
      domain: "review",
      canonicalName: "review.audit_bundle",
      isWrite: false,
      isNavigate: false,
      isExport: false,
    })
    expect(classifyStewardToolCall("mcp__niko-buddy-writer__review_audit_bundle")).toEqual({
      domain: "review",
      canonicalName: "review.audit_bundle",
      isWrite: false,
      isNavigate: false,
      isExport: false,
    })
    expect(classifyStewardToolCall("mcp_niko_buddy_reviewer_audit_read")).toEqual({
      domain: "review",
      canonicalName: "audit.read",
      isWrite: false,
      isNavigate: false,
      isExport: false,
    })
    expect(classifyStewardToolCall("mcp_niko-buddy-writer_ui_navigate")).toMatchObject({
      domain: "ui",
      canonicalName: "ui.navigate",
      isNavigate: true,
    })
    expect(classifyStewardToolCall("mcp_niko-buddy-writer_ops_export_book")).toMatchObject({
      domain: "ops",
      canonicalName: "ops.export_book",
      isExport: true,
    })
    // Negative cases: non-steward tools or unknown catalog entries must not produce false positives
    expect(classifyStewardToolCall("mcp_niko-buddy-writer_chapter_write")).toBeNull()
    expect(classifyStewardToolCall("mcp_world_server_chapter_write")).toBeNull()
    expect(classifyStewardToolCall("mcp_niko-buddy-writer_world_nonexistent")).toBeNull()
  })

  it("validates steward navigate event detail fail-closed", () => {
    expect(parseStewardNavigateEventDetail(null)).toBeNull()
    expect(parseStewardNavigateEventDetail({ action: "delete_all" })).toBeNull()
    expect(parseStewardNavigateEventDetail({ action: "open_view" })).toBeNull()
    expect(parseStewardNavigateEventDetail({ action: "open_view", view: "unknownSecretView" })).toBeNull()
    expect(parseStewardNavigateEventDetail({ action: "open_file" })).toBeNull()
    expect(parseStewardNavigateEventDetail({ action: "open_file", filePath: "../secret.md" })).toBeNull()
    expect(parseStewardNavigateEventDetail({ action: "open_file", filePath: "/etc/passwd" })).toBeNull()
    expect(parseStewardNavigateEventDetail({ action: "open_file", filePath: "C:\\Windows\\win.ini" })).toBeNull()

    expect(
      parseStewardNavigateEventDetail({
        action: "open_view",
        view: "sceneBeats",
        timestamp: 123,
      }),
    ).toMatchObject({
      source: "navigate",
      domain: "ui",
      action: "open_view",
      view: "wiki",
      timestamp: 123,
    })

    expect(
      parseStewardNavigateEventDetail({
        action: "open_file",
        filePath: "chapters\\ch02.md",
        timestamp: 456,
      }),
    ).toMatchObject({
      source: "navigate",
      domain: "ui",
      action: "open_file",
      filePath: "chapters/ch02.md",
      timestamp: 456,
    })
  })

  it("extracts only the latest completed steward write/export/navigate action", () => {
    const item = extractLatestCompletedStewardAction([
      {
        id: "m1",
        tools: [
          { id: "t1", title: "planning.list_scene_beats", status: "completed" },
          { id: "t2", title: "world.upsert_section", status: "completed" },
          { id: "t3", title: "ops.export_book", status: "in_progress" },
        ],
      },
    ])
    expect(item).toMatchObject({
      source: "tool",
      domain: "world",
      toolName: "world.upsert_section",
    })
  })

  it("renders steward navigation receipt strip, jumps to target view/file, and hides in reviewer slot", () => {
    const setActiveViewSpy = vi.spyOn(useWikiStore.getState(), "setActiveView")
    const setSelectedFileSpy = vi.spyOn(useWikiStore.getState(), "setSelectedFile")

    const { rerender } = render(<AcpStewardReceiptStrip activeSlot="writer" t={mockT} />)
    expect(screen.queryByTestId("acp-steward-receipt-strip")).toBeNull()

    act(() => {
      window.dispatchEvent(
        new CustomEvent(STEWARD_NAVIGATE_EVENT, {
          detail: { action: "open_view", view: "sceneBeats", timestamp: 1001 },
        }),
      )
    })
    expect(screen.getByTestId("acp-steward-receipt-strip")).toBeTruthy()
    fireEvent.click(screen.getByTestId("acp-steward-receipt-open-btn"))
    expect(setActiveViewSpy).toHaveBeenCalledWith("wiki")

    // Reviewer slot must never show write/navigation receipt banners
    rerender(<AcpStewardReceiptStrip activeSlot="reviewer" t={mockT} />)
    expect(screen.queryByTestId("acp-steward-receipt-strip")).toBeNull()

    // Switch back to writer and test open_file + dismiss
    rerender(<AcpStewardReceiptStrip activeSlot="writer" t={mockT} />)
    act(() => {
      window.dispatchEvent(
        new CustomEvent(STEWARD_NAVIGATE_EVENT, {
          detail: { action: "open_file", filePath: "chapters/ch02.md", timestamp: 1002 },
        }),
      )
    })
    fireEvent.click(screen.getByTestId("acp-steward-receipt-open-btn"))
    expect(setSelectedFileSpy).toHaveBeenCalledWith("/book/demo/chapters/ch02.md")
    expect(setActiveViewSpy).toHaveBeenCalledWith("wiki")

    fireEvent.click(screen.getByTestId("acp-steward-receipt-dismiss"))
    expect(screen.queryByTestId("acp-steward-receipt-strip")).toBeNull()
  })

  it("renders steward domain badges on transcript tool chips", () => {
    render(
      <AcpTranscriptMessageItem
        item={{
          id: "msg-1",
          role: "assistant",
          text: "已完成波及面与细纲核查。",
          tools: [
            { id: "t1", title: "review.analyze_impact", status: "completed" },
            { id: "t2", title: "planning.upsert_scene_beat", status: "completed" },
          ],
        }}
        hasProjectPath={true}
        isStreamingMessage={false}
        savedDraftChapter={undefined}
        snapshotCandidate={null}
        handleCopyMessage={vi.fn(async () => {})}
        handleSaveMessageAsDraft={vi.fn(async () => {})}
        openMessageSnapshotPreview={vi.fn()}
        t={mockT}
      />,
    )

    expect(screen.getByTestId("acp-tool-steward-domain-review")).toBeTruthy()
    expect(screen.getByTestId("acp-tool-steward-domain-planning")).toBeTruthy()
  })

  it("supports multi-item steward receipt queue paging and rawInput fallback classification", () => {
    expect(
      classifyStewardToolCall("mcp_tool_call", '{"tool":"world.upsert_section"}'),
    ).toMatchObject({
      domain: "world",
      canonicalName: "world.upsert_section",
      isWrite: true,
    })

    render(<AcpStewardReceiptStrip activeSlot="writer" t={mockT} />)
    act(() => {
      window.dispatchEvent(
        new CustomEvent(STEWARD_NAVIGATE_EVENT, {
          detail: { action: "open_view", view: "sceneBeats", timestamp: 2001 },
        }),
      )
      window.dispatchEvent(
        new CustomEvent(STEWARD_NAVIGATE_EVENT, {
          detail: { action: "open_file", filePath: "chapters/ch05.md", timestamp: 2002 },
        }),
      )
    })

    expect(screen.getByTestId("acp-steward-receipt-pager").textContent).toContain("1/2")
    expect(screen.getByTestId("acp-steward-receipt-summary").textContent).toContain("ch05.md")
    fireEvent.click(screen.getByTestId("acp-steward-receipt-next"))
    expect(screen.getByTestId("acp-steward-receipt-pager").textContent).toContain("2/2")
    expect(screen.getByTestId("acp-steward-receipt-summary").textContent).toContain("navigatedView")
    fireEvent.click(screen.getByTestId("acp-steward-receipt-prev"))
    expect(screen.getByTestId("acp-steward-receipt-pager").textContent).toContain("1/2")
  })
})
