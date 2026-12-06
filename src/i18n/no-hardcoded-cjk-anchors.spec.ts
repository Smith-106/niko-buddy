import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import * as ts from "typescript"
import { describe, expect, it } from "vitest"

const REPO_ROOT = resolve(__dirname, "../..")

const ANCHOR_FILES = [
  "src/components/chat/chat-message.tsx",
  "src/App.tsx",
  "src/components/novel/creative-hub-actions.ts",
  "src/components/novel/story-simulation/story-simulation-view.tsx",
] as const

const CJK_CHAR_RE = /[\u4e00-\u9fff]/
const CJK_UNICODE_ESCAPE_RE = /\\u(?:4[eEfF][0-9a-fA-F]{2}|[5-8][0-9a-fA-F]{3}|9[0-9a-fA-F]{3})/

/** Extract non-comment string, template, and JSX text literals via the TS compiler AST. */
function collectNonCommentLiterals(fileName: string, source: string): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const literals: string[] = []
  const visit = (node: ts.Node): void => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node) ||
      ts.isJsxText(node)
    ) {
      literals.push(node.getText(sf))
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return literals
}

function getNestedValue(obj: Record<string, unknown>, dotKey: string): unknown {
  let cur: unknown = obj
  for (const part of dotKey.split(".")) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur
}

export const WAVE12_I18N_KEYS = [
  "common.projectOccupiedConfirm",
  "appLayout.sidebar",
  "settings.sections.mcp.transportHttp",
  "settings.sections.mcp.transportSse",
  "settings.sections.mcp.endpoint",
  "settings.sections.mcp.endpointPlaceholder",
  "settings.sections.mcp.endpointHint",
  "mainControl.userMcpToolsOptIn",
  "chat.deepThinkingSavedNotice",
  "chat.savingDraft",
  "chat.acceptDraft",
  "chat.acceptAndContinueNextTitle",
  "chat.acceptAndContinueNext",
  "chat.rejectDraft",
  "chat.continueNextChapter",
  "chat.continueUnfinished",
  "chat.regenerateShort",
  "chat.citedSourcesCount",
  "chat.openFirstImageSource",
  "chat.expandMoreReferences",
  "chat.moreReferencesShort",
  "chat.workflowStagesCount",
  "storySimulation.narrator",
  "storySimulation.conflictDraftTitle",
  "storySimulation.partialRecommendation",
  "storySimulation.cancelledPartialReason",
  "storySimulation.degradedPartialReason",
  "storySimulation.saveResultFailedLog",
  "creativeHub.actions.initDirector",
  "creativeHub.actions.canonCorrection",
  "creativeHub.actions.rebuildFtsIndex",
  "creativeHub.actions.backupRestore",
  "creativeHub.actions.diagnosticsCenter",
  "creativeHub.actions.volumeArc",
  "creativeHub.actions.diagnosticsHandle",
  "creativeHub.actions.diagnosticsView",
  "creativeHub.actions.playGraph",
  "creativeHub.actions.gateConsistency",
  "creativeHub.actions.gateAntiAi",
  "creativeHub.actions.gateQuality",
  "creativeHub.actions.reviewCenter",
  "creativeHub.actions.mainControl",
  "creativeHub.actions.continueWriting",
  "creativeHub.actions.diagnosticsCheck",
  "creativeHub.actions.completeDirector",
  "creativeHub.actions.viewStatusDashboard",
  "creativeHub.actions.directorSettings",
  "creativeHub.actions.writeInWiki",
  "settings.sections.llm.claudeCliFailoverEnabled",
  "settings.sections.llm.claudeCliFailoverEnabledHint",
  "settings.sections.llm.claudeCliFailoverOn",
  "settings.sections.llm.claudeCliFailoverOff",
  "novel.settings.orchestrationSection",
  "novel.settings.enableMultiAgentOutline",
  "novel.settings.enableMultiAgentOutlineHint",
  "novel.settings.enableUserMcpTools",
  "novel.settings.enableUserMcpToolsHint",
  "graph.refresh",
  "search.emptyHint",
  "novel.search.emptyHint",
] as const

describe("A-08 i18n hardcoded CJK anchor guard", () => {
  it("contains zero non-comment CJK literals or unicode escapes in anchor files", () => {
    for (const relPath of ANCHOR_FILES) {
      const src = readFileSync(resolve(REPO_ROOT, relPath), "utf8")
      const literals = collectNonCommentLiterals(relPath, src).join("\n")
      expect(literals, `${relPath} still contains raw CJK characters`).not.toMatch(CJK_CHAR_RE)
      expect(literals, `${relPath} still contains escaped CJK unicode literals`).not.toMatch(CJK_UNICODE_ESCAPE_RE)
    }
  })

  it("keeps Wave 12 zh.json / en.json keys synchronized with zero CJK in en.json", () => {
    const zh = JSON.parse(readFileSync(resolve(REPO_ROOT, "src/i18n/zh.json"), "utf8")) as Record<string, unknown>
    const en = JSON.parse(readFileSync(resolve(REPO_ROOT, "src/i18n/en.json"), "utf8")) as Record<string, unknown>
    for (const key of WAVE12_I18N_KEYS) {
      const zhVal = getNestedValue(zh, key)
      const enVal = getNestedValue(en, key)
      expect(typeof zhVal, `missing zh key ${key}`).toBe("string")
      expect(typeof enVal, `missing en key ${key}`).toBe("string")
      expect(String(zhVal).trim().length, `empty zh key ${key}`).toBeGreaterThan(0)
      expect(String(enVal).trim().length, `empty en key ${key}`).toBeGreaterThan(0)
      expect(String(enVal), `en key ${key} leaks CJK`).not.toMatch(CJK_CHAR_RE)
    }
  })
})
