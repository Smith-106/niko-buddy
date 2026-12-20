// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { WRITER_DEPTH_PROFILES } from "@/lib/novel/skills"
import {
  WELCOME_WIZARD_DEPTH_PROFILE_KEY,
  WELCOME_WIZARD_DISMISSED_KEY,
  WELCOME_WIZARD_FUNNEL_KEY,
  WELCOME_WIZARD_STEP_KEY,
  WELCOME_WIZARD_TONE_KEY,
  computeOnboardingCompletionRate,
  clearOnboardingForceExpand,
  ensureOnboardingFunnelStarted,
  isOnboardingFunnelOptedIn,
  readOnboardingForceExpand,
  readOnboardingFunnelMetrics,
  readStoredDepthProfile,
  readStoredDismissed,
  readStoredStep,
  readStoredTone,
  recordOnboardingCompleted,
  recordOnboardingMilestone,
  recordOnboardingSkipped,
  resetWelcomeWizardStorage,
  restartOnboardingWizard,
  setOnboardingFunnelOptIn,
  updateOnboardingFunnel,
} from "./onboarding-funnel"

describe("onboarding-funnel storage helpers", () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
  })

  it("reads defaults and persisted values for step, dismissed, tone, and depth profile", () => {
    expect(readStoredStep()).toBe(0)
    expect(readStoredDismissed()).toBe(false)
    expect(readStoredTone()).toBe("fantasy")
    expect(readStoredDepthProfile()).toBe("balanced_pro")

    const altProfile = WRITER_DEPTH_PROFILES.find((p) => p.id !== "balanced_pro")?.id ?? "balanced_pro"
    localStorage.setItem(WELCOME_WIZARD_STEP_KEY, "2")
    localStorage.setItem(WELCOME_WIZARD_DISMISSED_KEY, "1")
    localStorage.setItem(WELCOME_WIZARD_TONE_KEY, "mystery")
    localStorage.setItem(WELCOME_WIZARD_DEPTH_PROFILE_KEY, altProfile)

    expect(readStoredStep()).toBe(2)
    expect(readStoredDismissed()).toBe(true)
    expect(readStoredTone()).toBe("mystery")
    expect(readStoredDepthProfile()).toBe(altProfile)

    localStorage.setItem(WELCOME_WIZARD_STEP_KEY, "99")
    localStorage.setItem(WELCOME_WIZARD_TONE_KEY, "invalid-tone")
    localStorage.setItem(WELCOME_WIZARD_DEPTH_PROFILE_KEY, "invalid-profile")
    expect(readStoredStep()).toBe(0)
    expect(readStoredTone()).toBe("fantasy")
    expect(readStoredDepthProfile()).toBe("balanced_pro")
  })

  it("handles valid, sanitized, malformed, and corrupt funnel JSON snapshots", () => {
    expect(readOnboardingFunnelMetrics()).toBeNull()

    localStorage.setItem(WELCOME_WIZARD_FUNNEL_KEY, JSON.stringify({ startedAt: 123 }))
    expect(readOnboardingFunnelMetrics()).toBeNull()

    localStorage.setItem(
      WELCOME_WIZARD_FUNNEL_KEY,
      JSON.stringify({
        startedAt: "2026-12-18T00:00:00.000Z",
        visitedSteps: [0, 1, 99],
        selectedTone: "unknown",
        selectedDepthProfile: "unknown",
        completedAt: "2026-12-18T00:05:00.000Z",
        collapsedCount: Number.NaN,
      }),
    )
    expect(readOnboardingFunnelMetrics()).toEqual({
      startedAt: "2026-12-18T00:00:00.000Z",
      visitedSteps: [0, 1],
      selectedTone: "fantasy",
      selectedDepthProfile: "balanced_pro",
      completedAt: "2026-12-18T00:05:00.000Z",
      collapsedCount: 0,
    })

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    localStorage.setItem(WELCOME_WIZARD_FUNNEL_KEY, "{broken-json")
    expect(readOnboardingFunnelMetrics()).toBeNull()
    expect(warnSpy).toHaveBeenCalled()

    updateOnboardingFunnel((prev) => ({
      ...prev,
      visitedSteps: [0, 1, 2],
      collapsedCount: prev.collapsedCount + 1,
    }))
    const updated = readOnboardingFunnelMetrics()
    expect(updated?.visitedSteps).toEqual([0, 1, 2])
    expect(updated?.collapsedCount).toBe(1)

    resetWelcomeWizardStorage()
    expect(readOnboardingFunnelMetrics()).toBeNull()
  })

  it("returns safe defaults when localStorage is undefined (SSR/node)", () => {
    const saved = globalThis.localStorage
    vi.stubGlobal("localStorage", undefined)
    try {
      expect(readStoredStep()).toBe(0)
      expect(readStoredDismissed()).toBe(false)
      expect(readStoredTone()).toBe("fantasy")
      expect(readStoredDepthProfile()).toBe("balanced_pro")
      expect(readOnboardingFunnelMetrics()).toBeNull()
      expect(isOnboardingFunnelOptedIn()).toBe(true)
      expect(readOnboardingForceExpand()).toBe(false)
      expect(ensureOnboardingFunnelStarted()).toBeNull()
      expect(() => setOnboardingFunnelOptIn(false)).not.toThrow()
      expect(() => updateOnboardingFunnel((p) => p)).not.toThrow()
      expect(() => recordOnboardingCompleted()).not.toThrow()
      expect(() => recordOnboardingSkipped()).not.toThrow()
      expect(() => clearOnboardingForceExpand()).not.toThrow()
      expect(() => recordOnboardingMilestone("firstProjectCreatedAt")).not.toThrow()
      expect(() => resetWelcomeWizardStorage()).not.toThrow()
      expect(restartOnboardingWizard()).toBeNull()
    } finally {
      vi.stubGlobal("localStorage", saved)
    }
  })

  it("tracks completedCount, skippedCount, completion rate, and opt-out privacy cleanly", () => {
    expect(computeOnboardingCompletionRate(null)).toEqual({
      completed: 0,
      skipped: 0,
      totalClosed: 0,
      completionRate: null,
      stepProgress: 0,
    })

    ensureOnboardingFunnelStarted()
    recordOnboardingSkipped()
    const afterSkip = readOnboardingFunnelMetrics()
    expect(afterSkip?.skippedAt).toBeTruthy()
    expect(afterSkip?.skippedCount).toBe(1)
    expect(afterSkip?.completedCount).toBeUndefined()
    expect(computeOnboardingCompletionRate(afterSkip)).toMatchObject({
      completed: 0,
      skipped: 1,
      totalClosed: 1,
      completionRate: 0,
    })

    const restarted = restartOnboardingWizard()
    expect(restarted?.skippedCount).toBe(1)
    expect(restarted?.resetCount).toBe(1)
    expect(readOnboardingForceExpand()).toBe(true)

    recordOnboardingCompleted()
    const afterComplete = readOnboardingFunnelMetrics()
    expect(afterComplete?.completedAt).toBeTruthy()
    expect(afterComplete?.completedCount).toBe(1)
    expect(afterComplete?.skippedCount).toBe(1)
    expect(readOnboardingForceExpand()).toBe(false)
    expect(computeOnboardingCompletionRate(afterComplete)).toMatchObject({
      completed: 1,
      skipped: 1,
      totalClosed: 2,
      completionRate: 0.5,
    })

    // Opt-out clears local funnel snapshot and pauses recording while preserving forceExpand restart
    setOnboardingFunnelOptIn(false)
    expect(isOnboardingFunnelOptedIn()).toBe(false)
    expect(readOnboardingFunnelMetrics()).toBeNull()
    expect(ensureOnboardingFunnelStarted()).toBeNull()
    expect(restartOnboardingWizard()).toBeNull()
    expect(readOnboardingForceExpand()).toBe(true)

    setOnboardingFunnelOptIn(true)
    expect(isOnboardingFunnelOptedIn()).toBe(true)
    expect(ensureOnboardingFunnelStarted()).not.toBeNull()
  })

  it("reads sanitized skippedAt/skippedCount fields and computes fallback completion rate", () => {
    localStorage.setItem(
      WELCOME_WIZARD_FUNNEL_KEY,
      JSON.stringify({
        startedAt: "2026-12-18T00:00:00.000Z",
        visitedSteps: [0, 1],
        selectedTone: "fantasy",
        selectedDepthProfile: "balanced_pro",
        skippedAt: "2026-12-18T00:02:00.000Z",
        collapsedCount: 0,
      }),
    )
    const parsed = readOnboardingFunnelMetrics()
    expect(parsed?.skippedAt).toBe("2026-12-18T00:02:00.000Z")
    expect(computeOnboardingCompletionRate(parsed)).toEqual({
      completed: 0,
      skipped: 1,
      totalClosed: 1,
      completionRate: 0,
      stepProgress: 0.6667,
    })
  })

  it("tracks completedCount across restartOnboardingWizard resets", () => {
    updateOnboardingFunnel((prev) => ({
      ...prev,
      visitedSteps: [0, 1, 2],
      completedAt: "2026-12-18T00:10:00.000Z",
    }))
    const first = readOnboardingFunnelMetrics()
    expect(first?.completedCount).toBe(1)

    const restarted = restartOnboardingWizard()
    expect(restarted?.completedAt).toBeUndefined()
    expect(restarted?.completedCount).toBe(1)
    expect(restarted?.resetCount).toBe(1)
    expect(restarted?.forceExpand).toBe(true)
    expect(restarted?.visitedSteps).toEqual([0])
    expect(readOnboardingFunnelMetrics()?.forceExpand).toBe(true)
  })

  it("clears stale skippedAt on completion, clears forceExpand even when opted out, and preserves activation milestones", () => {
    ensureOnboardingFunnelStarted()
    recordOnboardingSkipped()
    expect(readOnboardingFunnelMetrics()?.skippedAt).toBeTruthy()
    recordOnboardingCompleted()
    const completed = readOnboardingFunnelMetrics()
    expect(completed?.completedAt).toBeTruthy()
    expect(completed?.skippedAt).toBeUndefined()
    expect(completed?.skippedCount).toBe(1)

    recordOnboardingMilestone("llmConfiguredAt")
    recordOnboardingMilestone("firstProjectCreatedAt")
    recordOnboardingMilestone("firstChapterCreatedAt")
    const firstTs = readOnboardingFunnelMetrics()?.firstProjectCreatedAt
    expect(firstTs).toBeTruthy()
    // Idempotent second call keeps original timestamp
    recordOnboardingMilestone("firstProjectCreatedAt")
    expect(readOnboardingFunnelMetrics()?.firstProjectCreatedAt).toBe(firstTs)

    const restarted = restartOnboardingWizard()
    expect(restarted?.llmConfiguredAt).toBeTruthy()
    expect(restarted?.firstProjectCreatedAt).toBe(firstTs)
    expect(restarted?.firstChapterCreatedAt).toBeTruthy()
    expect(readOnboardingForceExpand()).toBe(true)
    clearOnboardingForceExpand()
    expect(readOnboardingForceExpand()).toBe(false)
    expect(readOnboardingFunnelMetrics()?.forceExpand).toBeUndefined()

    // Also clears forceExpand key when funnel tracking is opted out
    setOnboardingFunnelOptIn(false)
    restartOnboardingWizard()
    expect(readOnboardingForceExpand()).toBe(true)
    clearOnboardingForceExpand()
    expect(readOnboardingForceExpand()).toBe(false)
    recordOnboardingMilestone("llmConfiguredAt")
    expect(readOnboardingFunnelMetrics()).toBeNull()
  })
})
