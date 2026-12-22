import { readdirSync, readFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import * as ts from "typescript"
import { describe, expect, it } from "vitest"

const REPO_ROOT = resolve(__dirname, "../..")

const ANCHOR_FILES = [
  "src/components/chat/chat-message.tsx",
  "src/App.tsx",
  "src/components/novel/creative-hub-actions.ts",
  "src/components/novel/story-simulation/story-simulation-view.tsx",
  "src/components/canon-editor/canon-types.ts",
  "src/components/canon-editor/canon-editor.tsx",
  "src/components/layout/activity-panel.tsx",
  "src/components/dashboard/dashboard-view.tsx",
  "src/components/layout/app-layout.tsx",
  "src/components/layout/icon-sidebar.tsx",
  "src/components/settings/mcp-remote-credential-control.tsx",
  "src/components/settings/McpTransportSettings.tsx",
  "src/components/canon-editor/canon-fact-table.tsx",
  "src/components/canon-editor/book-rules-panel.tsx",
  "src/components/novel/mcp-manager-view.tsx",
  "src/stores/book-analysis-store.ts",
  "src/components/chat/chat-panel-empty-state.tsx",
  "src/components/dashboard/debt-board-view.tsx",
  "src/components/chat/chat-input.tsx",
  "src/components/project/welcome-screen.tsx",
  "src/components/settings/sections/mcp-section.tsx",
  "src/components/chat/chat-model-selector.tsx",
  "src/components/canon-editor/canon-facts-known-by-panel.tsx",
  "src/components/layout/content-area.tsx",
  "src/components/layout/preview-panel.tsx",
  "src/components/settings/sections/changelog-section.tsx",
  "src/components/sources/outline-action-toolbar.tsx",
  "src/components/editor/file-preview.tsx",
  "src/components/layout/panel-header-with-help.tsx",
  "src/components/settings/hooks/use-batch-model-test.ts",
  "src/components/ui/dialog.tsx",
  "src/components/dashboard/capability-replay-drawer.tsx",
  "src/components/layout/knowledge-tree.tsx",
  "src/components/backup/CloudBackupPanel.tsx",
  "src/components/settings/sections/llm-provider-section.tsx",
  "src/components/settings/sections/novel-section-panels.tsx",
  "src/components/canon-editor/canon-revision-viewer.tsx",
  "src/components/settings/model-select-input.tsx",
  "src/components/novel/cognition-panel.tsx",
  "src/components/novel/pipeline-motion-panel.tsx",
  "src/components/novel/story-simulation/interview-history-view.tsx",
  "src/components/novel/story-simulation/progress-panel.tsx",
  "src/components/novel/text-transform-preview-dialog.tsx",
  "src/components/novel/director-panel.tsx",
  "src/components/novel/evidence-dashboard-section.tsx",
  "src/components/novel/market-radar-view.tsx",
  "src/components/novel/story-simulation/agent-chat-panel.tsx",
  "src/components/novel/story-simulation/simulation-view-body.tsx",
  "src/components/skill-library/writing-skill-md-panel.tsx",
  "src/components/ui/confirm-dialog-host.tsx",
  "src/components/lint/lint-view.tsx",
  "src/components/novel/book-analysis-result-viewer.tsx",
  "src/components/chat/context-ring.tsx",
  "src/components/novel/pipeline-motion-view.tsx",
  "src/components/novel/memory-center-view.tsx",
  "src/components/mermaid-diagram.tsx",
  "src/components/novel/story-simulation/story-draft-view.tsx",
  "src/components/editor/wiki-editor.tsx",
  "src/components/novel/timeline-view.tsx",
  "src/components/graph/graph-node-search.tsx",
  "src/components/layout/graph-sidebar-panel.tsx",
  "src/components/novel/module-heatmap-lane.tsx",
  "src/components/novel/book-analysis-active-context.tsx",
  "src/components/novel/devtools-header.tsx",
  "src/components/layout/writing-workspace-widgets.tsx",
  "src/components/novel/module-heatmap-drill.tsx",
  "src/components/settings/sections/usage-guide-section.tsx",
  "src/components/layout/chapter-empty-state.tsx",
  "src/components/graph/mindmap-views.tsx",
  "src/components/novel/module-heatmap-chrome.tsx",
  "src/components/novel/subgate-alerts-section.tsx",
  "src/components/settings/sections/webhook-section.tsx",
  "src/components/novel/world-library-helpers.ts",
  "src/components/novel/antigravity-acp-view-helpers.ts",
  "src/components/novel/foreshadowing-panel.tsx",
  "src/components/novel/use-main-control-deep-output.ts",
  "src/components/novel/story-simulation/use-simulation-actions.ts",
  "src/components/novel/story-simulation/simulation-run-helpers.ts",
  "src/components/novel/use-main-control-run-actions.ts",
  "src/components/novel/main-control-view.tsx",
  "src/components/review/review-view-helpers.ts",
  "src/components/review/review-view.tsx",
  "src/components/error-boundary.tsx",
  "src/components/settings/sections/feedback-section.tsx",
  "src/components/chat/chat-panel-draft-actions.ts",
  "src/components/layout/use-preview-chapter-lifecycle.ts",
  "src/components/review/review-section-panels.tsx",
  "src/components/chat/reference-mention.tsx",
  "src/components/novel/book-analysis-input-dialog.tsx",
  "src/components/review/review-action-panels.tsx",
  "src/components/novel/evidence-gate-card.tsx",
  "src/components/novel/book-analysis-style-card.tsx",
  "src/components/gate/ConfirmGateDialog.tsx",
  "src/components/review/review-center-view.tsx",
  "src/components/novel/followup-center-view.tsx",
  "src/components/layout/review-center-sidebar-panel.tsx",
  "src/components/novel/world-library-view.tsx",
  "src/components/novel/world-library-widgets.tsx",
  "src/components/novel/context-pack-replay-panel.tsx",
  "src/components/review/finding-compare-dialog.tsx",
  "src/components/novel/foreshadowing-studio-view.tsx",
  "src/components/novel/foreshadowing-timeline-chain.tsx",
  "src/components/novel/foreshadowing-plot-tree.tsx",
  "src/components/novel/foreshadowing-visual-model.ts",
  "src/components/novel/book-optimization-panel.tsx",
  "src/components/novel/book-optimization-draft-list.tsx",
  "src/components/novel/book-optimization-policy-card.tsx",
  "src/components/ui/prose-diff-viewer.tsx",
  "src/components/ui/prose-diff-stats.tsx",
  "src/components/dashboard/doctor-panel.tsx",
  "src/components/project/welcome-wizard.tsx",
  // Wave 3B core zeroed anchors
  "src/components/novel/de-ai-hit-labels.ts",
  "src/components/novel/antigravity-acp-handoff-helpers.ts",
  "src/components/novel/antigravity-acp-quick-actions.tsx",
  "src/components/novel/campaign-dashboard-dialog.tsx",
  "src/components/novel/creative-hub-view.tsx",
  "src/components/novel/work-heatmap-panel.tsx",
  "src/components/novel/skill-prompt-coverage-panel.tsx",
  "src/components/novel/closure-panel.tsx",
  "src/components/novel/title-studio-view.tsx",
  "src/components/layout/writing-workspace.tsx",
  "src/components/layout/sidebar-panel-import.ts",
  "src/components/layout/command-palette.tsx",
  "src/components/layout/chapter-draft-dock.tsx",
  "src/components/inspector/inspector-panel.tsx",
  "src/components/chat/chat-panel.tsx",
  "src/components/chat/chat-panel-edit-mode.ts",
  "src/components/chat/planning-panel.tsx",
  "src/components/graph/document-graph-view.tsx",
  "src/components/novel/export-center-view.tsx",
  "src/components/novel/workflow-editor-view.tsx",
  "src/components/novel/workflow-canvas-helpers.ts",
  "src/components/novel/workflow-template-panel.tsx",
  "src/components/novel/asset-library-view.tsx",
  "src/components/novel/agent-studio-panel.tsx",
  "src/components/novel/anti-ai-rules-view.tsx",
  "src/components/novel/character-aura-view.tsx",
  "src/components/novel/story-mode-library-view.tsx",
  "src/components/novel/model-routes-view.tsx",
  "src/components/novel/director-view.tsx",
  "src/components/novel/book-analysis-view.tsx",
  "src/components/novel/craft/thrill-dashboard.tsx",
  "src/components/novel/craft/thrill-echarts.tsx",
  "src/components/novel/story-simulation/multi-pov-mesh-panel.tsx",
  "src/components/skill-library/writing-skill-library-view.tsx",
  "src/components/sources/outline-chat-panel.tsx",
  "src/components/settings/sections/maintenance-section.tsx",
  // Wave 3C final zeroed anchors
  "src/components/layout/title-bar.tsx",
  "src/components/novel/backup-export-view.tsx",
  "src/components/novel/diagnostics-center.tsx",
  "src/components/project/create-project-dialog.tsx",
] as const

const MAX_CJK_COMPONENT_FILES = 0

const CJK_CHAR_RE = /[\u4e00-\u9fff]/
const CJK_UNICODE_ESCAPE_RE = /\\u(?:4[eEfF][0-9a-fA-F]{2}|[5-8][0-9a-fA-F]{3}|9[0-9a-fA-F]{3})/

/** Extract non-comment string, template, and JSX text literals via the TS compiler AST. */
function collectNonCommentLiterals(fileName: string, source: string): string[] {
  const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind)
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
  if (Object.prototype.hasOwnProperty.call(obj, dotKey)) {
    return obj[dotKey]
  }
  let cur: unknown = obj
  for (const part of dotKey.split(".")) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur
}

function walkComponentSources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walkComponentSources(full, out)
    } else if ((entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) && !/\.(spec|test)\.[jt]sx?$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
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

export const WAVE16_I18N_KEYS = [
  "lock.overlay.passphraseLabel",
  "lock.overlay.passphraseHint",
  "mcp.transport.credential.present",
  "mcp.transport.credential.absent",
  "mcp.transport.credential.label",
  "mcp.transport.credential.placeholder",
  "mcp.transport.credential.hint",
  "mcp.transport.credential.save",
  "mcp.transport.credential.clear",
  "mcp.transport.credential.saved",
  "mcp.transport.credential.cleared",
  "mcp.transport.credential.error",
  "mcp.transport.credential.needServerId",
  "mcp.transport.optin.loopback",
  "mcp.transport.optin.plaintextHttp",
  "mcp.transport.serverId",
  "appLayout.resizeSidebar",
  "novel.nav.railLabel",
  "novel.nav.more",
  "novel.nav.less",
  "dashboard.section.chapterEcg",
  "dashboard.ecg.emotionLegend",
  "dashboard.ecg.foreshadowingLegend",
  "dashboard.ecg.chapter",
  "activity.dirPermissionDenied",
  "activity.fileSync",
  "activity.fileSyncConflict",
  "activity.fileSyncSuperseded",
  "activity.filterKind",
  "activity.filterAllKinds",
  "activity.filterStatus",
  "activity.filterAllStatus",
  "activity.prevPage",
  "activity.pageInfo",
  "activity.nextPage",
  "activity.fsKind.created",
  "activity.fsKind.modified",
  "activity.fsKind.deleted",
  "activity.fsStatus.pending",
  "activity.fsStatus.processing",
  "activity.fsStatus.done",
  "activity.fsStatus.failed",
  "activity.fsStatus.superseded",
  "activity.fileType.sources",
  "activity.fileType.entities",
  "activity.fileType.concepts",
  "activity.fileType.queries",
  "activity.fileType.synthesis",
  "activity.fileType.comparisons",
  "activity.fileType.index",
  "activity.fileType.log",
  "activity.fileType.file",
  "common.cancel",
  "canon.common.loading",
  "canon.common.refresh",
  "canon.correctionDiscardConfirm",
  "canon.filterKnownBy",
  "canon.edgeKinds.worldFact",
  "canon.edgeKinds.motivation",
  "canon.edgeKinds.arc",
  "canon.edgeKinds.foreshadow",
  "canon.edgeKinds.hook",
  "canon.edgeKinds.attribute",
  "canon.chapterNumberPlaceholder",
  "canon.allEdgeKinds",
  "canon.applyFilter",
  "canon.resetFilter",
  "canon.loadError",
  "canon.invalidRevealedAt",
  "canon.saveError",
  "canon.title",
  "canon.browseMode",
  "canon.bookRulesMode",
  "canon.correctAction",
  "canon.backToBrowse",
  "canon.browseDescription",
  "canon.openProjectForRules",
  "canon.correctDescription",
  "canon.noEdgesFiltered",
  "canon.correctPanelHeading",
  "canon.validFromChapter",
  "canon.noValidChapter",
  "canon.removePov",
  "canon.addAction",
  "canon.savingCorrection",
  "canon.saveCorrection",
  "canon.saveCorrectionHint",
] as const

const WAVE23_I18N_KEYS = [
  "common.helpWithTitle",
  "common.loading",
  "common.close",
  "project.cancel",
  "welcome.restoreBackup",
  "welcome.restoreConfirmTitle",
  "welcome.restoreConfirmBody",
  "welcome.restoreConfirmGo",
  "welcome.restoring",
  "welcome.restoreSuccessSummary",
  "welcome.restoreFailedWithError",
  "welcome.unknownError",
  "welcome.removeRecentAria",
  "chat.contextPackDegraded",
  "chat.suggestKnowledgeStructure",
  "chat.suggestConceptRelations",
  "chat.suggestCompareSources",
  "chat.generationStopped",
  "chat.soulContextCancelled",
  "chat.defaultInputPlaceholder",
  "chat.customModelLabel",
  "novel.chat.suggestWorldview",
  "novel.chat.suggestNextChapter",
  "novel.chat.suggestCharacterArc",
  "dashboard.section.chaseDebtRateUnit",
  "dashboard.section.chapterOrdinal",
  "dashboard.section.chaseDebtSpanRange",
  "dashboard.section.chaseDebtCurrentChapter",
  "dashboard.section.chaseDebtOverdue",
  "preview.loading",
  "preview.unsupportedFileType",
  "settings.sections.shared.selectModelFirst",
  "settings.sections.shared.currentModelNotFetched",
  "settings.sections.changelog.title",
  "settings.sections.llm.noProjectGlobalTitle",
  "settings.sections.llm.noProjectGlobalDesc",
  "novel.settings.experimentalOptions",
  "novel.settings.experimentalOptionsHint",
  "novel.doctor.capabilityReplay",
  "novel.doctor.capabilityReplayEmpty",
  "novel.outlineGenerator.aiOutlineButton",
  "canon.factsPanel.loadFailed",
  "canon.revisionViewer.loadFailed",
  "canon.revisionViewer.diffLoadFailed",
  "knowledgeTree.renameFailed",
] as const

const WAVE26_I18N_KEYS = [
  "common.confirmOk",
  "common.unknownError",
  "novel.gateEvidenceLoadFailed",
  "novel.gateEvidenceLoading",
  "storySimulation.liveLines",
  "storySimulation.waitingEvents",
  "pipelineMotion.emptyNotice",
  "skillLibrary.kindLabel",
  "skillLibrary.tagsLabel",
  "bookAnalysis.untitledWork",
  "bookAnalysis.viewer.categories.protagonist",
  "bookAnalysis.viewer.categories.antagonist",
  "bookAnalysis.viewer.categories.supporting",
  "bookAnalysis.viewer.categories.minor",
  "bookAnalysis.viewer.reextractBatchSuccess",
  "bookAnalysis.viewer.reextractBatchFailed",
  "bookAnalysis.viewer.missingBookId",
  "bookAnalysis.viewer.missingLlmConfig",
  "bookAnalysis.viewer.styleExtractedToast",
  "bookAnalysis.viewer.styleExtractFailed",
  "bookAnalysis.viewer.styleDisabledToast",
  "bookAnalysis.viewer.stylePresetName",
  "bookAnalysis.viewer.styleEnabledToast",
  "bookAnalysis.viewer.operationFailed",
  "bookAnalysis.viewer.missingProjectInfo",
  "bookAnalysis.viewer.singleReextractStarted",
  "bookAnalysis.viewer.singleReextractDone",
  "bookAnalysis.viewer.singleReextractFailed",
  "bookAnalysis.viewer.modeSimple",
  "bookAnalysis.viewer.modeDeep",
  "bookAnalysis.viewer.missingProjectOrResult",
  "bookAnalysis.viewer.selectCharacterToAdd",
  "bookAnalysis.viewer.addedSkillsToSoul",
  "bookAnalysis.viewer.addFailed",
  "bookAnalysis.viewer.selectSoulAndCharacter",
  "bookAnalysis.viewer.defaultAuraName",
  "bookAnalysis.viewer.bindAllSucceeded",
  "bookAnalysis.viewer.bindPartialSummary",
  "bookAnalysis.viewer.notFoundResult",
  "bookAnalysis.viewer.extracting",
  "bookAnalysis.viewer.reextractCharacters",
  "bookAnalysis.viewer.simpleExtractOption",
  "bookAnalysis.viewer.deepExtractOption",
  "bookAnalysis.viewer.start",
  "bookAnalysis.viewer.styleExtractedFallback",
  "bookAnalysis.viewer.styleNotExtractedHint",
  "bookAnalysis.viewer.styleEnabledBtn",
  "bookAnalysis.viewer.styleEnableBtn",
  "bookAnalysis.viewer.reextractStyleBtn",
  "bookAnalysis.viewer.extractStyleBtn",
  "bookAnalysis.viewer.manageInLibraryHint",
  "bookAnalysis.viewer.styleEnabledBanner",
  "bookAnalysis.viewer.bindEmptyHint",
  "bookAnalysis.viewer.bindNovelTitle",
  "bookAnalysis.viewer.selectedCount",
  "bookAnalysis.viewer.bindAndAdd",
  "bookAnalysis.viewer.bindAndAddCount",
  "bookAnalysis.viewer.noCharacters",
  "bookAnalysis.viewer.noCharactersHint",
  "bookAnalysis.viewer.totalCharacters",
  "bookAnalysis.viewer.sortedByImportanceTag",
  "bookAnalysis.viewer.selectedCountDot",
  "bookAnalysis.viewer.restoreOriginalOrder",
  "bookAnalysis.viewer.sortByImportanceBtn",
  "bookAnalysis.viewer.selectAll",
  "bookAnalysis.viewer.clear",
  "bookAnalysis.viewer.aliasPrefix",
  "bookAnalysis.viewer.aliasSrOnly",
  "bookAnalysis.viewer.importanceMetric",
  "bookAnalysis.viewer.appearancesMetric",
  "bookAnalysis.viewer.singleReextractingHint",
  "bookAnalysis.viewer.retrySimpleBtn",
  "bookAnalysis.viewer.noDescription",
  "bookAnalysis.viewer.noneYet",
  "bookAnalysis.viewer.chapterOrdinal",
  "bookAnalysis.viewer.timesCount",
  "bookAnalysis.viewer.selectCharacterPrompt",
  "bookAnalysis.viewer.charactersTabCount",
  "bookAnalysis.viewer.adding",
  "bookAnalysis.viewer.addSelectedToSoul",
] as const

const WAVE29_I18N_KEYS = [
  "gate.confirm.opLabel",
  "gate.confirm.targetLabel",
  "gate.confirm.diffLabel",
  "contextRing.ariaLabel",
  "contextRing.itemSeparator",
  "contextRing.segmentTitle",
  "novel.memoryCenter.nextStepTitle",
  "novel.memoryCenter.nextStepEmpty",
  "editor.selectionToolbar.polish",
  "editor.selectionToolbar.deAi",
  "graph.wikiKnowledgeGraph",
  "graph.graphMode",
  "graph.edgeSettings",
  "graph.zoomIn",
  "graph.zoomOut",
  "graph.resetView",
  "bookAnalysis.activeContext.enabledStyleTitle",
  "bookAnalysis.activeContext.styleSourceLabel",
  "bookAnalysis.activeContext.singleStyleRuleHint",
  "bookAnalysis.activeContext.characterBindingsTitle",
  "bookAnalysis.activeContext.unknownAuraName",
  "settings.sections.usageGuide.links.fullGuideTitle",
  "settings.sections.usageGuide.links.fullGuideDesc",
  "settings.sections.usageGuide.links.userManualTitle",
  "settings.sections.usageGuide.links.userManualDesc",
  "settings.sections.usageGuide.links.novelIntroTitle",
  "settings.sections.usageGuide.links.novelIntroDesc",
  "novel.subgateAlerts.categorySubgate",
  "novel.subgateAlerts.categoryAlert",
  "novel.subgateAlerts.categoryCounterfactual",
  "novel.subgateAlerts.loadFailed",
  "novel.subgateAlerts.empty",
  "novel.subgateAlerts.evidenceCount",
  "novel.subgateAlerts.loading",
] as const

const WAVE30_I18N_KEYS = [
  "novel.worldLibrary.corruptBlueprint",
  "storySimulation.noConflictActions",
  "settings.feedback.submitted",
  "settings.feedback.description",
  "settings.feedback.other",
  "settings.feedback.privacyHint",
  "chat.draftAcceptedSaved",
  "chat.draftAcceptedIngestFailed",
  "chat.draftAcceptedNoModel",
  "chat.draftRejected",
  "preview.lifecycle.adoptionCommittedFallback",
  "preview.lifecycle.adoptionUnconfirmedFallback",
  "preview.lifecycle.chapterTreeRefreshFailedPrefix",
  "preview.lifecycle.leaveFlushFailedPrefix",
  "preview.lifecycle.pendingTitleRetained",
  "preview.lifecycle.readErrorRetainedSuffix",
  "review.dimensionScore",
  "review.compareRewrite",
  "chat.reference.kind.character",
  "chat.reference.kind.chapter",
  "chat.reference.kind.setting",
  "chat.reference.kind.fallback",
  "bookAnalysis.selectFileFailed",
  "bookAnalysis.browse",
  "bookAnalysis.largeNovelTip",
  "novel.evidenceGate.blockedBanner",
  "novel.evidenceGate.gateConsistency",
  "novel.evidenceGate.gateAntiAi",
  "novel.evidenceGate.gateQuality",
  "novel.evidenceGate.evidenceCount",
  "novel.evidenceGate.eventCoverage",
  "novel.evidenceGate.promptLineage",
  "bookAnalysis.styleCard.emptyHint",
  "bookAnalysis.styleCard.disableBtn",
  "bookAnalysis.styleCard.collapseDetails",
  "bookAnalysis.styleCard.expandDetails",
] as const

const WAVE31_I18N_KEYS = [
  "reviewCenter.dimension.thrill",
  "reviewCenter.dimension.consistency",
  "reviewCenter.dimension.pacing",
  "reviewCenter.dimension.character",
  "reviewCenter.dimension.continuity",
  "reviewCenter.dimension.pull",
  "novel.cognition.knowsLabel",
  "novel.cognition.doesNotKnowLabel",
  "novel.webhook.dispatchOk",
  "novel.webhook.dispatchFailed",
  "novel.webhook.pingFailedWithError",
  "novel.storyboardStudio.sidebarTab",
  "novel.worldLibrary.jumpToLayer",
  "welcome.quickStart1Wiki",
  "welcome.quickStart3Wiki",
  "novel.doctor.verdictCritical",
  "novel.doctor.verdictDegraded",
  "novel.doctor.verdictHealthy",
  "novel.doctor.noProblems",
  "novel.doctor.okCount",
  "novel.doctor.rebuildFts",
  "novel.doctor.rebuildingFts",
  "novel.doctor.ftsHealNote",
  "novel.doctor.vectorCompact",
  "novel.doctor.compacting",
  "novel.doctor.compactHealNote",
  "novel.doctor.vectorReconcile",
  "novel.doctor.reconciling",
  "novel.doctor.reconcileHealNote",
  "novel.doctor.onboardingSummary",
  "novel.doctor.onboardingCompleted",
  "novel.doctor.onboardingInProgress",
  "novel.doctor.onboardingReset",
  "novel.doctor.onboardingResetDone",
] as const

const WAVE3B_I18N_KEYS = [
  "components.canon.canonCorrection.emptyPov",
  "components.chat.chatPanel.contextPackReplaySummary",
  "components.layout.bookAnalysisSidebarPanel.bookStats",
  "components.layout.sidebarPanelImport.batchExtracting",
  "components.search.searchView.rerankPurpose",
  "components.skillLibrary.writingView.reloadLinkedBtn",
  "components.novelCraft.arcWorkbench.stageGhostExposed",
  "components.novelHooks.characterExtraction.resumeAllDone",
  "components.novelA.agentCapabilityMatrixPanel.notApplicableNoSkills",
  "components.novelA.antigravityAcpHandoffHelpers.preflightIntro",
  "components.novelB.bookAnalysisCharacterPanel.categoryProtagonist",
  "components.novelB.chapterSelectionPanel.extractedCharacters",
  "components.novelC.coverPromptWorkbench.untitled",
  "components.novelC.dataManagerView.restoreFailed",
  "components.novelD.liveExecutionView.loading",
  "components.novelD.pipelineMotionInspector.stageDraft",
  "components.novelE.skillPromptCoveragePanel.skillsHeading",
  "components.novelE.workHeatmapPanel.stageSimulationAgentRun",
] as const

const WAVE3C_I18N_KEYS = [
  "novel.backupExport.zipFilterName",
  "novel.backupExport.packageFilterName",
  "novel.backupExport.listSeparator",
  "components.novelFinal.diagnosticsCenter.title",
  "components.novelFinal.diagnosticsCenter.healthStatus.healthy",
  "components.novelFinal.diagnosticsCenter.healthStatus.degraded",
  "components.novelFinal.diagnosticsCenter.healthStatus.attention_required",
  "components.novelFinal.diagnosticsCenter.healthStatus.unavailable",
  "components.novelFinal.diagnosticsCenter.healthStatus.unknown",
  "components.novelFinal.diagnosticsCenter.historyStatus.available",
  "components.novelFinal.diagnosticsCenter.historyStatus.source_missing",
  "components.novelFinal.diagnosticsCenter.historyStatus.output_missing",
  "components.novelFinal.diagnosticsCenter.historyStatus.partially_available",
  "components.novelFinal.diagnosticsCenter.historyStatus.invalid",
  "components.novelFinal.diagnosticsCenter.overallPrefix",
  "components.novelFinal.diagnosticsCenter.auditSummary",
  "components.novelFinal.diagnosticsCenter.bundleExportSuccess",
  "components.novelFinal.diagnosticsCenter.noProject",
] as const

function assertKeysSynchronized(keys: readonly string[]) {
  const zh = JSON.parse(readFileSync(resolve(REPO_ROOT, "src/i18n/zh.json"), "utf8")) as Record<string, unknown>
  const en = JSON.parse(readFileSync(resolve(REPO_ROOT, "src/i18n/en.json"), "utf8")) as Record<string, unknown>
  for (const key of keys) {
    const zhVal = getNestedValue(zh, key)
    const enVal = getNestedValue(en, key)
    expect(typeof zhVal, `missing zh key ${key}`).toBe("string")
    expect(typeof enVal, `missing en key ${key}`).toBe("string")
    expect(String(zhVal).trim().length, `empty zh key ${key}`).toBeGreaterThan(0)
    expect(String(enVal).trim().length, `empty en key ${key}`).toBeGreaterThan(0)
    expect(String(enVal), `en key ${key} leaks CJK`).not.toMatch(CJK_CHAR_RE)
  }
}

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
    assertKeysSynchronized(WAVE12_I18N_KEYS)
  })

  it("keeps Wave 16 zh.json / en.json keys synchronized with zero CJK in en.json", () => {
    assertKeysSynchronized(WAVE16_I18N_KEYS)
  })

  it("keeps Wave 23 zh.json / en.json keys synchronized with zero CJK in en.json", () => {
    assertKeysSynchronized(WAVE23_I18N_KEYS)
  })

  it("keeps Wave 26 zh.json / en.json keys synchronized with zero CJK in en.json", () => {
    assertKeysSynchronized(WAVE26_I18N_KEYS)
  })

  it("keeps Wave 29 zh.json / en.json keys synchronized with zero CJK in en.json", () => {
    assertKeysSynchronized(WAVE29_I18N_KEYS)
  })

  it("keeps Wave 30 zh.json / en.json keys synchronized with zero CJK in en.json", () => {
    assertKeysSynchronized(WAVE30_I18N_KEYS)
  })

  it("keeps Wave 31 zh.json / en.json keys synchronized with zero CJK in en.json", () => {
    assertKeysSynchronized(WAVE31_I18N_KEYS)
  })

  it("keeps Wave 3B zh.json / en.json keys synchronized with zero CJK in en.json", () => {
    assertKeysSynchronized(WAVE3B_I18N_KEYS)
  })

  it("keeps Wave 3C zh.json / en.json keys synchronized with zero CJK in en.json", () => {
    assertKeysSynchronized(WAVE3C_I18N_KEYS)
  })

  it("ratchets src/components files containing non-comment CJK literals", () => {
    const componentsRoot = resolve(REPO_ROOT, "src/components")
    const offenders = walkComponentSources(componentsRoot).filter((fullPath) => {
      const relPath = relative(REPO_ROOT, fullPath).replace(/\\/g, "/")
      const src = readFileSync(fullPath, "utf8")
      const literals = collectNonCommentLiterals(relPath, src).join("\n")
      return CJK_CHAR_RE.test(literals) || CJK_UNICODE_ESCAPE_RE.test(literals)
    })
    expect(offenders.length).toBeLessThanOrEqual(MAX_CJK_COMPONENT_FILES)
  }, 60_000)

  it("ensures en.json contains zero CJK characters", () => {
    const enRaw = readFileSync(resolve(REPO_ROOT, "src/i18n/en.json"), "utf8")
    expect(enRaw).not.toMatch(CJK_CHAR_RE)
  })
})
