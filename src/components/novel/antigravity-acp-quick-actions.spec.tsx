// @vitest-environment jsdom
// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import * as jestDomMatchers from "@testing-library/jest-dom/matchers"
import { cleanup, within } from "@testing-library/react"
import { fireEvent, render, screen } from "@/test-helpers/component-test-utils"

expect.extend(jestDomMatchers)
import {
  AntigravityAcpQuickActions,
  buildWriterQuickActionPrompt,
  inferChapterContext,
  resolveRecommendedQuickAction,
  type InferredChapterContext,
  type WriterQuickActionId,
} from "./antigravity-acp-quick-actions"

const SAMPLE_CTX: InferredChapterContext = {
  currentChapter: 2,
  nextChapter: 3,
  currentChapterPath: "wiki/chapters/ch02.md",
  latestChapter: 2,
  chapterCount: 2,
}

afterEach(() => {
  cleanup()
})

describe("AntigravityAcpQuickActions", () => {
  it("renders all 5 writer quick actions and pre-fills composer only on click", () => {
    const onSelectPrompt = vi.fn()
    render(
      <AntigravityAcpQuickActions
        chapterContext={SAMPLE_CTX}
        disabled={false}
        onSelectPrompt={onSelectPrompt}
      />,
    )

    const actionIds = [
      "draft_next",
      "review_current",
      "polish_draft",
      "canon_audit",
      "book_setup",
    ] as const
    for (const id of actionIds) {
      expect(screen.getByTestId(`acp-quick-action-${id}`)).toBeInTheDocument()
    }

    // draft_next instructs context.prepare_write + rules.get + chapter.write + gate.check(mechanical)
    fireEvent.click(screen.getByTestId("acp-quick-action-draft_next"))
    expect(onSelectPrompt).toHaveBeenCalledTimes(1)
    const draftPrompt = onSelectPrompt.mock.calls[0]![0] as string
    expect(draftPrompt).toContain("context.prepare_write")
    expect(draftPrompt).toContain("rules.get")
    expect(draftPrompt).toContain("chapter.write")
    expect(draftPrompt).toContain('gate.check({ action: "mechanical"')
    expect(draftPrompt).toContain("3")

    // book_setup instructs workflow.next(director_check) + rules.get + outline.write
    fireEvent.click(screen.getByTestId("acp-quick-action-book_setup"))
    expect(onSelectPrompt).toHaveBeenCalledTimes(2)
    const setupPrompt = onSelectPrompt.mock.calls[1]![0] as string
    expect(setupPrompt).toContain('workflow.next({ action: "director_check" })')
    expect(setupPrompt).toContain("rules.get")
    expect(setupPrompt).toContain("outline.write")

    // review_current, polish_draft, canon_audit also pre-fill cleanly
    fireEvent.click(screen.getByTestId("acp-quick-action-review_current"))
    fireEvent.click(screen.getByTestId("acp-quick-action-polish_draft"))
    fireEvent.click(screen.getByTestId("acp-quick-action-canon_audit"))
    expect(onSelectPrompt).toHaveBeenCalledTimes(5)
    expect(onSelectPrompt.mock.calls[2]![0]).toContain('gate.check({ action: "mechanical"')
    expect(onSelectPrompt.mock.calls[2]![0]).not.toContain("writer-sub")
    expect(onSelectPrompt.mock.calls[3]![0]).toContain("chapter.write")
    expect(onSelectPrompt.mock.calls[3]![0]).toContain("niko-buddy-reviewer")
    expect(onSelectPrompt.mock.calls[3]![0]).not.toContain("writer-sub")
    expect(onSelectPrompt.mock.calls[4]![0]).toContain("canon.query")
  })

  it("disables all 5 buttons and emits zero callbacks when disabled", () => {
    const onSelectPrompt = vi.fn()
    render(
      <AntigravityAcpQuickActions
        chapterContext={SAMPLE_CTX}
        disabled={true}
        onSelectPrompt={onSelectPrompt}
      />,
    )

    for (const id of [
      "draft_next",
      "review_current",
      "polish_draft",
      "canon_audit",
      "book_setup",
    ]) {
      const btn = screen.getByTestId(`acp-quick-action-${id}`)
      expect(btn).toBeDisabled()
      fireEvent.click(btn)
    }
    expect(onSelectPrompt).not.toHaveBeenCalled()
  })

  it("builds grounded bilingual templates for draft_next and book_setup", () => {
    const emptyCtx = inferChapterContext([], null)

    const enDraft = buildWriterQuickActionPrompt("draft_next", SAMPLE_CTX, "en")
    expect(enDraft).toContain("context.prepare_write")
    expect(enDraft).toContain("rules.get")
    expect(enDraft).toContain("chapter.write")
    expect(enDraft).toContain("Chapter 3")

    const zhDraftEmpty = buildWriterQuickActionPrompt("draft_next", emptyCtx, "zh")
    expect(zhDraftEmpty).toContain("context.prepare_write")
    expect(zhDraftEmpty).toContain("rules.get")
    expect(zhDraftEmpty).toContain("chapter.write")
    expect(zhDraftEmpty).toContain("第 1 章")

    const enSetup = buildWriterQuickActionPrompt("book_setup", SAMPLE_CTX, "en")
    expect(enSetup).toContain('workflow.next({ action: "director_check" })')
    expect(enSetup).toContain("rules.get")
    expect(enSetup).toContain("outline.write")
    expect(enSetup).toContain("Chapter 3")

    const zhSetup = buildWriterQuickActionPrompt("book_setup", emptyCtx, "zh")
    expect(zhSetup).toContain('workflow.next({ action: "director_check" })')
    expect(zhSetup).toContain("rules.get")
    expect(zhSetup).toContain("outline.write")
  })

  it("enforces compact MCP schema args across all 5 templates (targetChapter, bookRules compact, draftId / quoted string chapter) and renders editorial role badges", () => {
    const onSelectPrompt = vi.fn()
    render(
      <AntigravityAcpQuickActions
        chapterContext={SAMPLE_CTX}
        disabled={false}
        onSelectPrompt={onSelectPrompt}
      />,
    )

    // Compact editorial role badges on all 5 buttons
    expect(screen.getByTestId("acp-quick-action-role-draft_next")).toHaveTextContent(/主笔|Writer/)
    expect(screen.getByTestId("acp-quick-action-role-review_current")).toHaveTextContent(/责编|Editor/)
    expect(screen.getByTestId("acp-quick-action-role-polish_draft")).toHaveTextContent(/润色师|Polish/)
    expect(screen.getByTestId("acp-quick-action-role-canon_audit")).toHaveTextContent(/考据官|Canon/)
    expect(screen.getByTestId("acp-quick-action-role-book_setup")).toHaveTextContent(/策划|Architect/)

    for (const lang of ["zh", "en"]) {
      const draft = buildWriterQuickActionPrompt("draft_next", SAMPLE_CTX, lang)
      expect(draft).toContain('context.prepare_write({ targetChapter: 3, retrievalMode: "local_only" })')
      expect(draft).toContain('rules.get({ sections: ["bookRules"], compact: true })')
      expect(draft).toContain("chapter.write")
      expect(draft).toContain('detailLevel: "compact"')
      expect(draft).toContain('gate.check({ action: "mechanical", draftId:')
      expect(draft).not.toMatch(/\bchapter\s*:/i)

      const polish = buildWriterQuickActionPrompt("polish_draft", SAMPLE_CTX, lang)
      expect(polish).toContain('rules.get({ sections: ["bookRules"], compact: true })')
      expect(polish).toContain('gate.check({ action: "mechanical", draftId:')
      expect(polish).toContain('detailLevel: "compact"')
      expect(polish).not.toMatch(/\bchapter\s*:\s*\d+/)

      const review = buildWriterQuickActionPrompt("review_current", SAMPLE_CTX, lang)
      expect(review).toContain('rules.get({ sections: ["bookRules"], compact: true })')
      expect(review).toContain('gate.check({ action: "mechanical", draftId:')
      expect(review).toContain('gate.check({ action: "mechanical", chapter: "2", detailLevel: "compact" })')
      expect(review).not.toMatch(/\bchapter\s*:\s*\d+/)

      const canon = buildWriterQuickActionPrompt("canon_audit", SAMPLE_CTX, lang)
      expect(canon).toContain('rules.get({ sections: ["bookRules"], compact: true })')

      const setup = buildWriterQuickActionPrompt("book_setup", SAMPLE_CTX, lang)
      expect(setup).toContain('rules.get({ sections: ["bookRules"], compact: true })')
    }

    // Specific ZH placeholder text in draft_next
    const zhDraft = buildWriterQuickActionPrompt("draft_next", SAMPLE_CTX, "zh")
    expect(zhDraft).toContain(
      'gate.check({ action: "mechanical", draftId: "<chapter.write 返回的 draftId>", detailLevel: "compact" })',
    )
  })

  it("resolves recommended quick action deterministically by profile, pending drafts, and chapter count", () => {
    expect(
      resolveRecommendedQuickAction({
        chapterCount: 5,
        pendingDraftCount: 0,
        activeProfile: "reviewer",
      }),
    ).toEqual({ actionId: "review_current", reason: "reviewerProfile" })

    expect(
      resolveRecommendedQuickAction({
        chapterCount: 5,
        pendingDraftCount: 3,
        activeProfile: "architect",
      }),
    ).toEqual({ actionId: "book_setup", reason: "architectProfile" })

    expect(
      resolveRecommendedQuickAction({
        chapterCount: 5,
        pendingDraftCount: 2,
        activeProfile: "writer-sub",
      }),
    ).toEqual({ actionId: "review_current", reason: "pendingDrafts" })

    expect(
      resolveRecommendedQuickAction({
        chapterCount: 0,
        pendingDraftCount: 0,
        activeProfile: "writer-sub",
      }),
    ).toEqual({ actionId: "book_setup", reason: "noChapters" })

    expect(
      resolveRecommendedQuickAction({
        chapterCount: 2,
        pendingDraftCount: 0,
        activeProfile: "writer-sub",
      }),
    ).toEqual({ actionId: "draft_next", reason: "readyNext" })
  })

  it("renders 6th workflow_next button with guide role badge, highlights recommended action, and shows role=status hint", () => {
    const onSelectPrompt = vi.fn()
    render(
      <AntigravityAcpQuickActions
        chapterContext={SAMPLE_CTX}
        disabled={false}
        onSelectPrompt={onSelectPrompt}
        pendingDraftCount={2}
        activeProfile="writer-sub"
      />,
    )

    const workflowBtn = screen.getByTestId("acp-quick-action-workflow_next")
    expect(workflowBtn).toBeInTheDocument()
    expect(screen.getByTestId("acp-quick-action-role-workflow_next")).toHaveTextContent(
      /向导|Guide/,
    )

    // Recommended highlight lands on review_current when pendingDraftCount > 0
    const reviewBtn = screen.getByTestId("acp-quick-action-review_current")
    expect(within(reviewBtn).getByTestId("acp-quick-action-recommended")).toBeInTheDocument()

    const hint = screen.getByTestId("acp-quick-actions-workflow-hint")
    expect(hint).toHaveAttribute("role", "status")
    expect(hint).toHaveTextContent("2")

    fireEvent.click(workflowBtn)
    expect(onSelectPrompt).toHaveBeenCalledTimes(1)
    const workflowPrompt = onSelectPrompt.mock.calls[0]![0] as string
    expect(workflowPrompt).toContain("workflow.next")
    expect(workflowPrompt).toContain("project.state")
    expect(workflowPrompt).toContain('draft.read({ action: "list" })')
    expect(workflowPrompt).toContain('planning.read({ action: "foreshadowing_list" })')
  })

  it("enforces canonical consolidated 54-tool names and forbids all retired Phase-3 tool names across all 8 templates (zh & en) (#193.6c)", () => {
    const allActions: WriterQuickActionId[] = [
      "draft_next",
      "review_current",
      "polish_draft",
      "canon_audit",
      "book_setup",
      "workflow_next",
      "arc_plan",
      "extract_snapshot",
    ]
    const retiredAndForbidden = [
      "draft.accept",
      "character.list",
      "timeline.list",
      "snapshot.read",
      "planning.list_storylines",
      "planning.list_scene_beats",
      "foreshadowing.list",
      "reference.search_pack",
      "planning.upsert_storyline",
      "planning.upsert_scene_beat",
      "draft.list",
      "skills.list",
      "skills.get",
      "gate.check_mechanical",
      "review.l9_diagnose",
      "director.check",
      "style.exemplars",
      "chapter.search",
    ]
    const canonicalToolNames = new Set([
      "app.info", "tools.describe", "tools.invoke", "settings.manage", "mcp.admin",
      "project.state", "project.manage", "ui.navigate",
      "workflow.next", "workflow.prepare_chapter_bundle", "workflow.settle_arc",
      "chapter.read", "chapter.write", "chapter.commit_bundle",
      "draft.read", "draft.patch", "draft.rollback_if_regressed", "draft.record_review", "draft.archive", "draft.accept",
      "context.prepare_write", "rules.get", "rules.upsert", "review.update_anti_ai_rule", "gate.check",
      "review.audit_bundle", "review.analyze", "audit.read", "audit.resolve", "editorial.list_annotations", "editorial.compile_patch_plan",
      "canon.query", "canon.write", "snapshot.stage_candidate", "snapshot.commit", "snapshot.maintenance",
      "outline.read", "outline.write", "planning.read", "planning.upsert", "world.read", "world.upsert", "character.read", "character.upsert",
      "knowledge.query", "web.fetch", "skills.read", "reference.query",
      "creative.book_analysis_read", "creative.book_analysis_write",
      "ops.read", "ops.lease", "ops.create_backup", "ops.export_book",
    ])
    const toolTokenRe = /\b(?:app|tools|settings|mcp|project|ui|workflow|chapter|draft|context|rules|review|gate|audit|editorial|canon|snapshot|outline|planning|world|character|knowledge|web|skills|reference|creative|ops|foreshadowing|director|style)\.[a-z][a-z0-9_]*\b/g

    for (const lang of ["zh", "en"]) {
      for (const action of allActions) {
        const prompt = buildWriterQuickActionPrompt(action, SAMPLE_CTX, lang)
        for (const bad of retiredAndForbidden) {
          expect(prompt, `${action} (${lang}) should not contain ${bad}`).not.toContain(bad)
        }
        const matchedTools = prompt.match(toolTokenRe) ?? []
        for (const toolName of matchedTools) {
          expect(canonicalToolNames.has(toolName), `${action} (${lang}) unknown tool ${toolName}`).toBe(true)
        }
      }

      const draft = buildWriterQuickActionPrompt("draft_next", SAMPLE_CTX, lang)
      expect(draft).toContain("workflow.next")
      expect(draft).toContain("prepareId")
      expect(draft).toContain('review.audit_bundle({ action: "l9_diagnose"')

      const polish = buildWriterQuickActionPrompt("polish_draft", SAMPLE_CTX, lang)
      expect(polish).toContain("draft.patch")
      expect(polish).toContain("expectedSha256")
      expect(polish).toContain("HARD_FUSE_LIMIT = 5")
      expect(polish).toContain("chapter.write")
      expect(polish).toContain("niko-buddy-reviewer")
      expect(polish).toContain("reviewer")
      expect(polish).not.toContain("writer-sub")
      expect(polish).not.toMatch(/并可按需调用\s*draft\.record_review|via\s+draft\.record_review\s+if\s+needed/i)

      const review = buildWriterQuickActionPrompt("review_current", SAMPLE_CTX, lang)
      expect(review).toContain("prepareId")
      expect(review).toContain('planning.read({ action: "foreshadowing_list" })')
      expect(review).toContain("character.read")
      expect(review).toContain("outline.read")
      expect(review).toContain('skills.read({ action: "style_exemplars" })')
      expect(review).toContain('chapter.read({ action: "search" })')
      expect(review).toContain("draft.record_review")
      expect(review).toContain("reviewer")
      expect(review).toContain("Project scope")
      expect(review).toContain("Read scope")
      expect(review).not.toContain("writer-sub")
      expect(review).not.toMatch(/writer-sub[\s\S]*draft\.record_review/i)

      const canon = buildWriterQuickActionPrompt("canon_audit", SAMPLE_CTX, lang)
      expect(canon).toContain('planning.read({ action: "foreshadowing_list" })')
      expect(canon).toContain("character.read")
      expect(canon).toContain("outline.read")
      expect(canon).toContain('chapter.read({ action: "search" })')

      const setup = buildWriterQuickActionPrompt("book_setup", SAMPLE_CTX, lang)
      expect(setup).toContain("workflow.next")
      expect(setup).toContain('workflow.next({ action: "director_check" })')
      expect(setup).toContain("outline.read")

      const next = buildWriterQuickActionPrompt("workflow_next", SAMPLE_CTX, lang)
      expect(next).toContain("workflow.next")
      expect(next).toContain("project.state")
      expect(next).toContain('draft.read({ action: "list" })')
      expect(next).toContain('planning.read({ action: "foreshadowing_list" })')

      // Read-only skills.read({ action: "list" | "get" }) rubric guidance across workflow_next, draft_next, review_current
      expect(next).toContain('skills.read({ action: "list" })')
      expect(next).toContain('skills.read({ action: "get" })')
      expect(draft).toContain('skills.read({ action: "list" })')
      expect(draft).toContain('skills.read({ action: "get" })')
      expect(review).toContain('skills.read({ action: "list" })')
      expect(review).toContain('skills.read({ action: "get" })')

      const arcPlan = buildWriterQuickActionPrompt("arc_plan", SAMPLE_CTX, lang)
      expect(arcPlan).toContain('planning.read({ action: "list_scene_beats" })')
      expect(arcPlan).toContain('planning.read({ action: "list_storylines" })')
      expect(arcPlan).toContain('reference.query({ action: "search_pack" })')
      expect(arcPlan).toContain('planning.upsert({ action: "storyline" })')
      expect(arcPlan).toContain('planning.upsert({ action: "scene_beat" })')
      expect(arcPlan).not.toContain("draft.accept")

      const snap = buildWriterQuickActionPrompt("extract_snapshot", SAMPLE_CTX, lang)
      expect(snap).toContain("chapter.read")
      expect(snap).toContain("ChapterSnapshot")
      expect(snap).not.toContain("draft.accept")
    }
  })

  it("allows overriding target chapter number inline for quick action pre-fill without auto-sending", () => {
    const onSelectPrompt = vi.fn()
    render(
      <AntigravityAcpQuickActions
        chapterContext={{ ...SAMPLE_CTX, nextChapter: 4 }}
        disabled={false}
        onSelectPrompt={onSelectPrompt}
      />,
    )
    const chapterInput = screen.getByTestId("acp-quick-action-chapter-input") as HTMLInputElement
    fireEvent.change(chapterInput, { target: { value: "12" } })
    fireEvent.click(screen.getByTestId("acp-quick-action-draft_next"))
    expect(onSelectPrompt).toHaveBeenCalledTimes(1)
    expect(onSelectPrompt.mock.calls[0]![0]).toContain("12")

    fireEvent.click(screen.getByTestId("acp-quick-action-arc_plan"))
    fireEvent.click(screen.getByTestId("acp-quick-action-extract_snapshot"))
    expect(onSelectPrompt).toHaveBeenCalledTimes(3)
    expect(onSelectPrompt.mock.calls[2]![0]).toContain("12")
  })
})
