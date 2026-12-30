// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * Pure static catalog of Writer Depth Profiles (zero runtime novel-domain imports).
 *
 * Kept in `src/lib/` so cold-start entry components (`WelcomeWizard`, `onboarding-funnel`)
 * can read the 3 profile IDs without pulling the heavy `@/lib/novel/skills` barrel into
 * `dist/index.html`. Re-exported by `src/lib/novel/skills/writer-depth-profiles.ts` as
 * the single source of truth.
 */

import type { AiWorkflowMode } from "@/lib/agent/workflow-mode"
import type { NovelConfig } from "@/types/app-config"

export type WriterDepthProfileId = "fast_serial" | "balanced_pro" | "deep_craft" | "hybrid_serial"

export type WriterCapabilityKey =
  | "sceneBreakdownEnabled"
  | "deepPreviousChaptersAnalysis"
  | "literaryPolishAfterGate"
  | "deepChapterReview"
  | "temporalFactsEnabled"
  | "communitySummaryEnabled"

export interface WriterDepthProfileDefinition {
  readonly id: WriterDepthProfileId
  readonly recommendedWorkflowMode: AiWorkflowMode
  readonly patch: Readonly<Partial<NovelConfig>>
  readonly highlightCapabilityKeys: readonly WriterCapabilityKey[]
}

export interface WriterCapabilityReadiness {
  readonly score: number
  readonly activeCount: number
  readonly totalCount: number
  readonly tier: "basic" | "balanced" | "full"
  readonly activeKeys: readonly WriterCapabilityKey[]
  readonly inactiveKeys: readonly WriterCapabilityKey[]
}

export const WRITER_CORE_CAPABILITY_KEYS: readonly WriterCapabilityKey[] = [
  "sceneBreakdownEnabled",
  "deepPreviousChaptersAnalysis",
  "literaryPolishAfterGate",
  "deepChapterReview",
  "temporalFactsEnabled",
  "communitySummaryEnabled",
] as const

export const WRITER_DEPTH_PROFILES: readonly WriterDepthProfileDefinition[] = [
  {
    id: "fast_serial",
    recommendedWorkflowMode: "fast",
    patch: {
      sceneBreakdownEnabled: false,
      deepPreviousChaptersAnalysis: false,
      literaryPolishAfterGate: false,
      deepChapterReview: true,
      autoPlanningEnabled: true,
      autoIngestOnSave: true,
      reviewBeforeSave: true,
      temporalFactsEnabled: true,
      entityBoostEnabled: true,
      stateDeltaLightCheckEnabled: true,
      outlineThrillSoftGateEnabled: true,
      communitySummaryEnabled: false,
      reviewReasoningEffort: "low",
    },
    highlightCapabilityKeys: ["deepChapterReview", "temporalFactsEnabled"],
  },
  {
    id: "balanced_pro",
    recommendedWorkflowMode: "standard",
    patch: {
      sceneBreakdownEnabled: true,
      deepPreviousChaptersAnalysis: true,
      literaryPolishAfterGate: true,
      deepChapterReview: true,
      autoPlanningEnabled: true,
      autoIngestOnSave: true,
      reviewBeforeSave: true,
      temporalFactsEnabled: true,
      entityBoostEnabled: true,
      stateDeltaLightCheckEnabled: true,
      outlineThrillSoftGateEnabled: true,
      communitySummaryEnabled: true,
      reviewReasoningEffort: "medium",
    },
    highlightCapabilityKeys: [
      "sceneBreakdownEnabled",
      "deepPreviousChaptersAnalysis",
      "literaryPolishAfterGate",
      "deepChapterReview",
      "temporalFactsEnabled",
      "communitySummaryEnabled",
    ],
  },
  {
    id: "deep_craft",
    recommendedWorkflowMode: "strict",
    patch: {
      sceneBreakdownEnabled: true,
      deepPreviousChaptersAnalysis: true,
      literaryPolishAfterGate: true,
      deepChapterReview: true,
      autoPlanningEnabled: true,
      autoIngestOnSave: true,
      reviewBeforeSave: true,
      temporalFactsEnabled: true,
      entityBoostEnabled: true,
      stateDeltaLightCheckEnabled: true,
      outlineThrillSoftGateEnabled: true,
      communitySummaryEnabled: true,
      exemplarEnabled: true,
      relatedChaptersEnabled: true,
      inspectorEnabled: true,
      stateDeltaBlocksTrackA: true,
      reviewReasoningEffort: "high",
    },
    highlightCapabilityKeys: [
      "sceneBreakdownEnabled",
      "deepPreviousChaptersAnalysis",
      "literaryPolishAfterGate",
      "deepChapterReview",
      "temporalFactsEnabled",
      "communitySummaryEnabled",
    ],
  },
  {
    id: "hybrid_serial",
    recommendedWorkflowMode: "standard",
    patch: {
      sceneBreakdownEnabled: true,
      deepPreviousChaptersAnalysis: true,
      literaryPolishAfterGate: false,
      deepChapterReview: false,
      autoPlanningEnabled: true,
      autoIngestOnSave: true,
      reviewBeforeSave: false,
      temporalFactsEnabled: true,
      entityBoostEnabled: true,
      stateDeltaLightCheckEnabled: true,
      outlineThrillSoftGateEnabled: true,
      communitySummaryEnabled: true,
      reviewReasoningEffort: "medium",
    },
    highlightCapabilityKeys: [
      "sceneBreakdownEnabled",
      "deepPreviousChaptersAnalysis",
      "temporalFactsEnabled",
      "communitySummaryEnabled",
    ],
  },
] as const
