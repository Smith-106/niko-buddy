// @vitest-environment node
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it, vi } from "vitest"
import type { ChapterSnapshot } from "../chapter/chapter-ingest"
import type { ProjectionStatusLedger } from "../projection-status-ledger"
import type { CharacterReadResult, ForeshadowingListResult } from "@/lib/mcp/atomic-read-tools"
import type { MechanicalGateCompactReport } from "@/lib/mcp/mechanical-gate"
import type { AuditLongformHealthResult } from "@/lib/mcp/phase3-read-tools"
import type {
  CompassUpdateResult,
  DirectorCommitPhaseResult,
  DirectorUpsertWorldResult,
  ForeshadowingUpsertResult,
  RulesUpsertBookRulesResult,
  SubplotUpsertResult,
} from "@/lib/mcp/planning-write-tools"
import type { SkillsGetResult, SkillsListResult } from "@/lib/mcp/skills-read-tools"
import type { WorkflowNextResult } from "@/lib/mcp/workflow-draft-tools"
import {
  MAIN_CONTROL_MCP_TOOL_NAMES,
  MAIN_CONTROL_MCP_WRITE_TOOL_NAMES,
  MAX_MAIN_CONTROL_MCP_OUTPUT_CHARS,
  assertStage2ProjectPath,
  createMainControlMcpTools,
  createMainControlMcpWriteTools,
  formatMainControlMcpOutput,
  type MainControlMcpWriteToolDeps,
} from "./main-control-mcp-tools"

const PROJECT = "/proj/demo"
const MOCK_READ_ONLY_META = {
  readOnly: true as const,
  llmCalls: 0 as const,
  diskWrites: 0 as const,
}
const MOCK_PLANNING_META = {
  llmCalls: 0 as const,
  draftFirst: true as const,
  formalChaptersMutated: false as const,
}

function makeDirectorCommitPhaseResult(
  overrides: Partial<DirectorCommitPhaseResult> = {},
): DirectorCommitPhaseResult {
  const ideaInput = { title: "Demo", genre: "玄幻", coreConflict: "正邪对抗" }
  return {
    projectPath: PROJECT,
    path: `${PROJECT}/.novel/director-pipeline.json`,
    previousPhase: "idea",
    currentPhase: "world",
    advanced: true,
    completed: false,
    alreadyCompleted: false,
    persisted: true,
    blockedReason: null,
    gap: null,
    state: {
      version: "1.0",
      currentPhase: "world",
      statuses: {
        idea: "done",
        world: "running",
        character: "pending",
        outline: "pending",
        chapters: "pending",
      },
      retryCount: {},
      lastUpdated: "2026-01-01T00:00:00.000Z",
    },
    ideaInput,
    snapshot: {
      idea: ideaInput,
      worldComplete: false,
      protagonistNamed: false,
      antagonistNamed: false,
      frameworkChosen: false,
      volumesPlanned: false,
      firstChapterReady: false,
    },
    meta: MOCK_PLANNING_META,
    ...overrides,
  }
}

function makeCompassUpdateResult(
  overrides: Partial<CompassUpdateResult> = {},
): CompassUpdateResult {
  return {
    projectPath: PROJECT,
    path: `${PROJECT}/.novel/story-compass.json`,
    compass: {
      endingDirection: "",
      openThreads: ["线索A"],
      estimatedScale: "",
      finalVolumeDeclared: false,
      lastUpdated: "2026-01-01T00:00:00.000Z",
    },
    openThreadCount: 1,
    addedThreads: [],
    removedThreads: [],
    meta: MOCK_PLANNING_META,
    ...overrides,
  }
}

function makeSubplotUpsertResult(
  overrides: Partial<SubplotUpsertResult> = {},
): SubplotUpsertResult {
  return {
    projectPath: PROJECT,
    path: `${PROJECT}/.novel/subplot-board.json`,
    action: "created",
    item: {
      id: "sp_1",
      title: "药王谷旧怨",
      status: "active",
      startChapter: 1,
      relatedCharacters: [],
      summary: "",
      progress: [],
      notes: "",
    },
    totalCount: 1,
    activeCount: 1,
    meta: MOCK_PLANNING_META,
    ...overrides,
  }
}

function makeMechanicalGateCompactReport(
  overrides: Partial<MechanicalGateCompactReport> = {},
): MechanicalGateCompactReport {
  return {
    detailLevel: "compact",
    mechanicalOnly: true,
    semanticReviewCompleted: false,
    verdict: "mechanical_pass_pending_semantic",
    blockingGate: null,
    chapterNumber: 3,
    genre: "悬疑",
    bodySha256: "0".repeat(64),
    exclamationSplit: { narrationExclamations: 0, dialogueExclamations: 0, narrationChars: 3000, dialogueChars: 0, narrationPerK: 0, dialoguePerK: 0, narrationExceeded: false, dialogueExceeded: false, warnings: [] },
    bodyStats: {
      rawChars: 3000,
      bodyChars: 3000,
      nonWhitespaceChars: 2900,
      lineCount: 60,
      lengthSpec: {
        targetChars: 3000,
        minChars: 2200,
        draftMaxChars: 4200,
        maxOutputTokens: 8000,
      },
      lengthStatus: "ok",
    },
    summary: {
      verdict: "mechanical_pass_pending_semantic",
      blockingGate: null,
      p0ErrorCount: 0,
      p0WarningCount: 0,
      p1ErrorCount: 0,
      p1WarningCount: 0,
      p2Status: "pending",
      nextAction: "继续执行语义评审",
    },
    issues: [],
    issuesTotalCount: 0,
    issuesFilteredCount: 0,
    issuesTruncated: false,
    issueCategorySummary: {},
    pinpointHits: [],
    pinpointTotalCount: 0,
    pinpointTruncated: false,
    metricsSummary: {
      slopPenalty: 0,
      slopClassification: "clean",
      cavityPatternPenalty: 0,
      humanizerCavityScore: 0,
      overCorrectionFlagCount: 0,
      repeatedActionCount: 0,
      chorusHitCount: 0,
      silentStretchCount: 0,
      statisticalWarningCount: 0,
      avoidWordHitCount: 0,
      bookRulesLoaded: true,
      bookRulesVerdict: "comply",
      bookRulesFindingCount: 0,
    },
    workflowHint: "机械预检通过，等待语义评审",
    meta: {
      llmCalls: 0,
      diskWrites: 0,
      note: "mechanical-only",
    },
    ...overrides,
  }
}

function makeAuditLongformHealthResult(
  overrides: Partial<AuditLongformHealthResult> = {},
): AuditLongformHealthResult {
  return {
    projectPath: PROJECT,
    overallStatus: "healthy",
    priorityOrder: ["P0:consistency", "P1:anti_ai", "P2:quality"] as const,
    riskTriggers: [],
    currentChapter: 12,
    scope: {
      volume: null,
      chapterStart: null,
      chapterEnd: null,
      matchedChapters: 12,
    },
    sectionsRequested: ["foreshadowing", "chaseDebt", "emotion", "drafts", "canonRisk"],
    topK: 5,
    includeDetails: false,
    emotionBreakerThreshold: -3,
    sections: {},
    degradedSignals: [],
    memoryGapWarning: null,
    meta: MOCK_READ_ONLY_META,
    ...overrides,
  }
}

function makeForeshadowingListResult(
  overrides: Partial<ForeshadowingListResult> = {},
): ForeshadowingListResult {
  return {
    projectPath: PROJECT,
    currentChapter: 1,
    watermarkChapter: 1,
    lastUpdated: "2026-01-01T00:00:00.000Z",
    total: 0,
    filteredTotal: 0,
    offset: 0,
    limit: 50,
    hasMore: false,
    countsByStatus: {
      planted: 0,
      advanced: 0,
      resolved: 0,
      abandoned: 0,
    },
    items: [],
    meta: MOCK_READ_ONLY_META,
    ...overrides,
  }
}

function makeCharacterReadResult(
  overrides: Partial<CharacterReadResult> = {},
): CharacterReadResult {
  return {
    projectPath: PROJECT,
    total: 0,
    filteredTotal: 0,
    offset: 0,
    limit: 50,
    hasMore: false,
    lastUpdated: "2026-01-01T00:00:00.000Z",
    warnings: [],
    characters: [],
    meta: MOCK_READ_ONLY_META,
    ...overrides,
  }
}

function makeWorkflowNextResult(
  overrides: Partial<WorkflowNextResult> = {},
): WorkflowNextResult {
  return {
    projectPath: PROJECT,
    targetChapter: 4,
    activeDraftId: null,
    revisionRound: 0,
    hardFuseLimit: 5,
    arbiterConsultLimit: 3,
    hardFuseTripped: false,
    instruction: {
      action: "write_draft",
      chapter: 4,
      role: "writer",
      reason: "撰写下一章草稿",
      shellMode: "legacy",
    },
    firstFailedGate: null,
    gatePriority: ["consistency", "anti_ai", "quality"] as const,
    recommendedProfile: "writer-sub",
    recommendedTools: [],
    requiresHumanAccept: false,
    convergenceHint: null,
    recommendedAction: "continue_polish",
    activeDraftSha256: null,
    activeDraftCreatedAt: null,
    sameChapterActiveDraftCount: 0,
    concurrencyWarning: null,
    lookaheadSaturated: false,
    lookaheadStatus: {
      latestFormalChapter: 3,
      maxSimulationCardChapter: null,
      simulationCardCount: 0,
      leadChapters: 0,
      threshold: 10,
      lookaheadSaturated: false,
      warning: null,
    },
    workflowHint: "准备撰写第 4 章",
    controlState: {
      phase: "writing",
      stage: "draft",
      chapterNumber: 4,
      completedChapters: 3,
      pendingRewrites: [],
      gates: {
        consistency: "pending",
        anti_ai: "pending",
        quality: "pending",
      },
      antiAiMode: "block",
      manualReviewRequired: false,
      foundationMissing: [],
      planningTier: "long",
      reviewInterval: 5,
      lastGlobalReviewChapter: 0,
      hasArcReview: false,
      hasArcSummary: false,
      hasVolumeSummary: false,
      shellMode: "legacy",
    },
    summary: {
      formalChapterCount: 3,
      activeDraftCount: 0,
      hasSessionStatus: true,
      sessionStatus: null,
      draftStatus: null,
    },
    meta: MOCK_READ_ONLY_META,
    ...overrides,
  }
}

function makeSkillsListResult(
  overrides: Partial<SkillsListResult> = {},
): SkillsListResult {
  return {
    projectPath: PROJECT,
    filters: {
      stage: "outline",
      mappedSkillStage: "planning",
      mappedTaskKey: "outline",
      kind: "writing",
      includeDeAi: true,
      includeBuiltin: true,
      enabledOnly: true,
      query: null,
      offset: 0,
      limit: 50,
    },
    sources: {
      writing: "project_v2",
      writingCorrupt: false,
      deAi: "built_in_default",
      deAiCorrupt: false,
    },
    counts: {
      totalInCatalog: 2,
      writingTotal: 2,
      deAiTotal: 0,
      matched: 2,
    },
    total: 2,
    returned: 2,
    hasMore: false,
    items: [
      {
        id: "skill:1",
        name: "测试技能",
        description: "测试技能描述",
        library: "writing",
        source: "project",
        builtin: false,
        enabled: true,
        skillKinds: ["planning"],
        stages: ["planning"],
        modes: [],
        priority: 10,
        tags: [],
        categoryId: "default",
        configuredTaskKeys: ["outline"],
        configuredForStage: true,
        contentChars: 120,
      },
    ],
    meta: MOCK_READ_ONLY_META,
    ...overrides,
  }
}

function makeSkillsGetResult(
  overrides: Partial<SkillsGetResult> = {},
): SkillsGetResult {
  return {
    projectPath: PROJECT,
    query: {
      ids: ["skill:1"],
      names: [],
      stage: null,
      mappedSkillStage: null,
      mappedTaskKey: null,
      includeDeAi: true,
      includeDisabled: false,
      stripFrontmatter: true,
      maxCharsPerSkill: 2000,
      maxTotalChars: 18000,
    },
    returned: 1,
    totalReturnedChars: 2,
    totalTruncated: false,
    skills: [
      {
        id: "skill:1",
        name: "测试技能",
        description: "测试技能描述",
        library: "writing",
        source: "project",
        builtin: false,
        enabled: true,
        skillKinds: ["planning"],
        stages: ["planning"],
        modes: [],
        priority: 10,
        tags: [],
        categoryId: "default",
        configuredTaskKeys: ["outline"],
        configuredForStage: true,
        content: "正文",
        frontmatterStripped: true,
        originalChars: 2,
        returnedChars: 2,
        truncated: false,
      },
    ],
    notFound: [],
    disabledSkipped: [],
    omittedDueToBudget: [],
    meta: MOCK_READ_ONLY_META,
    ...overrides,
  }
}

function makeDirectorUpsertWorldResult(
  overrides: Partial<DirectorUpsertWorldResult> = {},
): DirectorUpsertWorldResult {
  const worldType = overrides.worldType ?? "玄幻"
  return {
    projectPath: PROJECT,
    path: `${PROJECT}/.novel/world-blueprint.json`,
    worldType,
    version: "1.0",
    mode: "merge",
    blueprint: {
      version: "1.0",
      worldType,
      layers: {},
    },
    validation: {
      findings: [],
      verdict: "complete",
    },
    missingRequiredLayers: [],
    promptFragmentChars: 120,
    meta: MOCK_PLANNING_META,
    ...overrides,
  }
}

function makeForeshadowingUpsertResult(
  overrides: Partial<ForeshadowingUpsertResult> = {},
): ForeshadowingUpsertResult {
  return {
    projectPath: PROJECT,
    path: `${PROJECT}/.novel/foreshadowing-tracker.json`,
    action: "created",
    item: {
      id: "fs_1",
      name: "铜钥匙",
      description: "",
      status: "planted",
      plantedChapter: 1,
      advancedChapters: [],
      relatedCharacters: [],
      relatedEvents: [],
      notes: "",
    },
    totalCount: 1,
    activeCount: 1,
    meta: MOCK_PLANNING_META,
    ...overrides,
  }
}

function makeRulesUpsertBookRulesResult(
  overrides: Partial<RulesUpsertBookRulesResult> = {},
): RulesUpsertBookRulesResult {
  return {
    projectPath: PROJECT,
    path: `${PROJECT}/.novel/book-rules.json`,
    mode: "merge",
    rules: {
      version: "1.0",
      prohibitions: ["禁重生挂"],
      allowedDeviations: [],
    },
    promptFragment: "",
    meta: MOCK_PLANNING_META,
    ...overrides,
  }
}

function makeChapterSnapshot(
  overrides: Partial<ChapterSnapshot> = {},
): ChapterSnapshot {
  const chapterNumber = overrides.chapterNumber ?? 1
  return {
    chapterId: `chapter-${chapterNumber}`,
    chapterNumber,
    summary: `第${chapterNumber}章`,
    characters: ["苏砚"],
    locations: [],
    organizations: [],
    items: [],
    events: [],
    characterStateChanges: [],
    relationshipChanges: [],
    knowledgeChanges: [],
    foreshadowingChanges: [],
    newCanonFacts: [],
    timelineEvents: [],
    conflicts: [],
    endingHook: "",
    graphNodes: [],
    graphEdges: [],
    ...overrides,
  }
}

function makeSnapshotProjectionEntry(
  status: "pending" | "committed" | "failed",
  lastError = "",
): ProjectionStatusLedger["chapters"][string][string] {
  return {
    projection: "snapshot",
    category: "single_snapshot_idempotent",
    status,
    updated_at: "2026-01-01T00:00:00.000Z",
    last_error: lastError,
  }
}

function makeProjectionStatusLedger(
  chapters: ProjectionStatusLedger["chapters"],
): ProjectionStatusLedger {
  return {
    schemaVersion: "2",
    projections: {
      snapshot: "single_snapshot_idempotent",
    },
    chapters,
  }
}

function toolByName(tools: ReturnType<typeof createMainControlMcpTools>, name: string) {
  const tool = tools.find((t) => t.name === name)
  if (!tool) throw new Error(`missing tool: ${name}`)
  return tool
}

describe("main-control-mcp-tools（8 个零 LLM 只读 MCP 本地门面）", () => {
  it("导出固定 8 个只读工具且全部声明 category=read / permission=auto", () => {
    expect(MAIN_CONTROL_MCP_TOOL_NAMES).toEqual([
      "gate_check_mechanical",
      "audit_longform_health",
      "canon_query",
      "foreshadowing_list",
      "character_read",
      "workflow_next",
      "skills_list",
      "skills_get",
    ])

    const tools = createMainControlMcpTools(PROJECT)
    expect(tools.map((t) => t.name)).toEqual([...MAIN_CONTROL_MCP_TOOL_NAMES])
    for (const tool of tools) {
      expect(tool.category).toBe("read")
      expect(tool.permission).toBe("auto")
    }
  })

  it("WARN-01 防环守卫：顶层零静态值导入 @/lib/mcp/*（仅 import type + 动态 await import）", () => {
    const source = readFileSync(
      resolve(__dirname, "main-control-mcp-tools.ts"),
      "utf8",
    )
    // 禁止任何顶层非 type-only 的 `@/lib/mcp/...` 静态 import
    const staticMcpValueImport = /^import\s+(?!type\b)[^;\n]*from\s+["']@\/lib\/mcp\//m
    expect(source).not.toMatch(staticMcpValueImport)
    // 确认使用懒加载动态 import
    expect(source).toContain('await import("@/lib/mcp/mechanical-gate")')
    expect(source).toContain('await import("@/lib/mcp/phase3-read-tools")')
    expect(source).toContain('await import("@/lib/mcp/atomic-read-tools")')
    expect(source).toContain('await import("@/lib/mcp/workflow-draft-tools")')
    expect(source).toContain('await import("@/lib/mcp/skills-read-tools")')
    expect(source).toContain('await import("@/lib/mcp/planning-write-parsers")')
    expect(source).toContain('await import("@/lib/mcp/planning-write-tools")')
    expect(source).toContain('await import("../planning/director-auto-advance")')
    // Check #15 单写手守卫：main-control-mcp-tools 严禁直接写磁盘
    expect(source).not.toMatch(/\b(writeFileAtomic|writeFile|saveDirectorPersisted|saveStoryCompass|saveSubplotBoard|saveWorldBlueprint|saveForeshadowingTracker|saveBookRules)\s*\(/)
  })

  it("gate_check_mechanical：默认 compact 模式调用门控并在缺 text 时返回中文错误", async () => {
    const runMechanicalGateForMcp = vi.fn(async () =>
      makeMechanicalGateCompactReport({
        verdict: "mechanical_pass_pending_semantic",
      }),
    )
    const tools = createMainControlMcpTools(PROJECT, { runMechanicalGateForMcp })
    const tool = toolByName(tools, "gate_check_mechanical")

    expect(await tool.execute({ text: "   " })).toContain("需要非空的 text 参数")
    expect(runMechanicalGateForMcp).not.toHaveBeenCalled()

    const out = await tool.execute({
      text: "第一章正文内容",
      chapterNumber: 3,
      genre: "悬疑",
      targetChars: 3000,
    })
    expect(runMechanicalGateForMcp).toHaveBeenCalledWith({
      projectPath: PROJECT,
      text: "第一章正文内容",
      detailLevel: "compact",
      chapterNumber: 3,
      genre: "悬疑",
      targetChars: 3000,
    })
    expect(JSON.parse(out)).toMatchObject({ verdict: "mechanical_pass_pending_semantic" })
  })

  it("audit_longform_health / foreshadowing_list / character_read / workflow_next 严格白名单透传参数", async () => {
    const auditResult = makeAuditLongformHealthResult({ overallStatus: "healthy" })
    const foreshadowingResult = makeForeshadowingListResult({
      total: 2,
      filteredTotal: 2,
      items: [],
    })
    const characterResult = makeCharacterReadResult({
      total: 1,
      filteredTotal: 1,
      characters: [],
    })
    const workflowResult = makeWorkflowNextResult({
      targetChapter: 4,
      activeDraftId: "draft_4",
      instruction: {
        action: "write_draft",
        chapter: 4,
        role: "writer",
        reason: "撰写第 4 章草稿",
        shellMode: "legacy",
      },
    })
    const runAuditLongformHealth = vi.fn(async () => auditResult)
    const runForeshadowingList = vi.fn(async () => foreshadowingResult)
    const runCharacterRead = vi.fn(async () => characterResult)
    const runWorkflowNext = vi.fn(async () => workflowResult)

    const tools = createMainControlMcpTools(PROJECT, {
      runAuditLongformHealth,
      runForeshadowingList,
      runCharacterRead,
      runWorkflowNext,
    })

    const auditOut = await toolByName(tools, "audit_longform_health").execute({
      currentChapter: 12,
      sections: ["foreshadowing", "emotion"],
      topK: 5,
      unknownExtraKey: "drop-me",
    })
    expect(runAuditLongformHealth).toHaveBeenCalledWith(PROJECT, {
      currentChapter: 12,
      sections: ["foreshadowing", "emotion"],
      topK: 5,
    })
    expect(JSON.parse(auditOut)).toEqual(auditResult)

    const fsOut = await toolByName(tools, "foreshadowing_list").execute({
      status: "overdue",
      character: "苏砚",
      rogueField: 123,
    })
    expect(runForeshadowingList).toHaveBeenCalledWith(PROJECT, {
      status: "overdue",
      character: "苏砚",
    })
    expect(JSON.parse(fsOut)).toEqual(foreshadowingResult)

    const charOut = await toolByName(tools, "character_read").execute({
      name: "苏砚",
      includeAura: true,
      rogueField: true,
    })
    expect(runCharacterRead).toHaveBeenCalledWith(PROJECT, {
      name: "苏砚",
      includeAura: true,
    })
    expect(JSON.parse(charOut)).toEqual(characterResult)

    const wfOut = await toolByName(tools, "workflow_next").execute({
      targetChapter: 4,
      draftId: "draft_4",
      extra: "ignored",
    })
    expect(runWorkflowNext).toHaveBeenCalledWith(PROJECT, {
      targetChapter: 4,
      draftId: "draft_4",
    })
    expect(JSON.parse(wfOut)).toEqual(workflowResult)
    expect(JSON.parse(wfOut)).toMatchObject({ instruction: { action: "write_draft" } })
  })

  it("REV1-005：pickDefinedParams 过滤显式 null 可选参数，防止 LLM 传 null 触发下游校验异常", async () => {
    const runAuditLongformHealth = vi.fn(async () =>
      makeAuditLongformHealthResult({ overallStatus: "healthy" }),
    )
    const runForeshadowingList = vi.fn(async () => makeForeshadowingListResult())
    const runCharacterRead = vi.fn(async () => makeCharacterReadResult())
    const runWorkflowNext = vi.fn(async () =>
      makeWorkflowNextResult({
        instruction: {
          action: "review",
          chapter: 4,
          role: "reviewer",
          reason: "待门控评审",
          shellMode: "legacy",
        },
        recommendedProfile: "reviewer",
      }),
    )

    const tools = createMainControlMcpTools(PROJECT, {
      runAuditLongformHealth,
      runForeshadowingList,
      runCharacterRead,
      runWorkflowNext,
    })

    await toolByName(tools, "audit_longform_health").execute({
      currentChapter: null,
      sections: null,
      topK: 5,
      includeDetails: undefined,
    })
    expect(runAuditLongformHealth).toHaveBeenCalledWith(PROJECT, { topK: 5 })

    await toolByName(tools, "foreshadowing_list").execute({
      status: null,
      character: "苏砚",
      debtLevel: null,
    })
    expect(runForeshadowingList).toHaveBeenCalledWith(PROJECT, { character: "苏砚" })

    await toolByName(tools, "character_read").execute({
      name: null,
      query: null,
      includeAura: true,
    })
    expect(runCharacterRead).toHaveBeenCalledWith(PROJECT, { includeAura: true })

    await toolByName(tools, "workflow_next").execute({
      targetChapter: null,
      draftId: null,
    })
    expect(runWorkflowNext).toHaveBeenCalledWith(PROJECT, {})
  })

  it("canon_query：Canon 图命中时直接返回 canon_graph 结果", async () => {
    const queryCanonEdges = vi.fn(async () => [
      {
        id: "edge-1",
        sourceId: "苏砚",
        targetId: "古玉",
        predicate: "持有",
        edgeKind: "world_fact" as const,
        validAt: 1,
        invalidAt: null,
        archived: false,
      },
    ])
    const loadAllSnapshots = vi.fn(async () => [])
    const tools = createMainControlMcpTools(PROJECT, { queryCanonEdges, loadAllSnapshots })

    const out = await toolByName(tools, "canon_query").execute({
      subject: "苏砚",
      validAtChapter: 3,
      predicate: "持有",
    })
    const parsed = JSON.parse(out)
    expect(parsed.source).toBe("canon_graph")
    expect(parsed.facts).toHaveLength(1)
    expect(parsed.facts[0]).toMatchObject({ sourceId: "苏砚", predicate: "持有", targetId: "古玉" })
    expect(loadAllSnapshots).not.toHaveBeenCalled()
  })

  it("canon_query：Canon 图为空或异常时确定性回退 committed snapshots（factsFromCommittedSnapshots + queryFactsAt）", async () => {
    const queryCanonEdges = vi.fn(async () => {
      throw new Error("Tauri IPC unavailable")
    })
    const snapshots: ChapterSnapshot[] = [
      makeChapterSnapshot({
        chapterNumber: 1,
        summary: "第1章",
        characters: ["苏砚"],
        newCanonFacts: ["苏砚：持有觉醒芯片", "陆沉舟：位于白塔"],
      }),
      makeChapterSnapshot({
        chapterNumber: 4,
        summary: "第4章",
        characters: ["苏砚"],
        newCanonFacts: ["苏砚：位于沉降区"],
      }),
      makeChapterSnapshot({
        chapterNumber: 2,
        summary: "失败快照",
        characters: ["苏砚"],
        newCanonFacts: ["苏砚：持有伪造物品"],
      }),
    ]
    const ledger = makeProjectionStatusLedger({
      "1": { snapshot: makeSnapshotProjectionEntry("committed") },
      "2": { snapshot: makeSnapshotProjectionEntry("failed", "snapshot failed") },
      "4": { snapshot: makeSnapshotProjectionEntry("committed") },
    })

    const tools = createMainControlMcpTools(PROJECT, {
      queryCanonEdges,
      loadAllSnapshots: async () => snapshots,
      loadProjectionStatusLedger: async () => ledger,
    })

    const out = await toolByName(tools, "canon_query").execute({
      subject: "苏砚",
      validAtChapter: 3,
      edgeKinds: ["world_fact"],
    })
    const parsed = JSON.parse(out)
    expect(parsed.source).toBe("committed_snapshots_fallback")
    expect(parsed.canonGraphError).toContain("Tauri IPC unavailable")
    expect(parsed.notes).toEqual(expect.arrayContaining([expect.stringContaining("edgeKinds")]))
    // validAtChapter=3 过滤掉第 4 章未来事实，且 ledger 过滤掉 failed 的第 2 章快照
    expect(parsed.total).toBe(1)
    expect(parsed.facts[0]).toMatchObject({
      subject: "苏砚",
      object: "持有觉醒芯片",
      validFrom: 1,
      source: "chapter-1",
    })
    expect(parsed.meta).toEqual({ readOnly: true, llmCalls: 0, diskWrites: 0 })

    // 自由句快照事实（无冒号分隔符）也可在同一时态窗口内被安全召回
    const freeFormTools = createMainControlMcpTools(PROJECT, {
      queryCanonEdges: async () => [],
      loadAllSnapshots: async () => [
        makeChapterSnapshot({
          chapterNumber: 1,
          summary: "第1章",
          characters: ["苏砚"],
          newCanonFacts: ["苏砚在旧城黑市修复芯片"],
        }),
      ],
      loadProjectionStatusLedger: async () => undefined,
    })
    const freeOut = await toolByName(freeFormTools, "canon_query").execute({
      subject: "苏砚",
      validAtChapter: 2,
    })
    const freeParsed = JSON.parse(freeOut)
    expect(freeParsed.source).toBe("committed_snapshots_fallback")
    expect(freeParsed.total).toBe(1)
    expect(freeParsed.facts[0].subject).toContain("苏砚")
  })

  it("REV1-004：canon_query 指定 knownBy 时严格 POV 隔离 — 图空返回 canon_graph 空集，图异常返回 canon_graph_unavailable，均绝不回退全知快照", async () => {
    const secretSnapshots: ChapterSnapshot[] = [
      makeChapterSnapshot({
        chapterNumber: 1,
        summary: "第1章",
        characters: ["苏砚"],
        newCanonFacts: ["苏砚：持有绝密芯片"],
      }),
    ]

    // 1. Canon 图查询成功但该 POV 角色知晓事实为空 -> 直接返回 source: "canon_graph", facts: []
    const loadSnapshotsEmptyCase = vi.fn(async () => secretSnapshots)
    const emptyGraphTools = createMainControlMcpTools(PROJECT, {
      queryCanonEdges: vi.fn(async () => []),
      loadAllSnapshots: loadSnapshotsEmptyCase,
    })
    const emptyOut = await toolByName(emptyGraphTools, "canon_query").execute({
      subject: "苏砚",
      validAtChapter: 2,
      knownBy: "沈知微",
    })
    const emptyParsed = JSON.parse(emptyOut)
    expect(emptyParsed.source).toBe("canon_graph")
    expect(emptyParsed.facts).toEqual([])
    expect(emptyParsed.total).toBe(0)
    expect(emptyParsed.returned).toBe(0)
    expect(emptyParsed.meta).toEqual({ readOnly: true, llmCalls: 0, diskWrites: 0 })
    expect(loadSnapshotsEmptyCase).not.toHaveBeenCalled()

    // 2. Canon 图查询异常 -> 返回 source: "canon_graph_unavailable", facts: []，绝不泄漏全知快照
    const loadSnapshotsErrorCase = vi.fn(async () => secretSnapshots)
    const errorGraphTools = createMainControlMcpTools(PROJECT, {
      queryCanonEdges: vi.fn(async () => {
        throw new Error("Tauri IPC unavailable")
      }),
      loadAllSnapshots: loadSnapshotsErrorCase,
    })
    const errOut = await toolByName(errorGraphTools, "canon_query").execute({
      subject: "苏砚",
      validAtChapter: 2,
      knownBy: "沈知微",
    })
    const errParsed = JSON.parse(errOut)
    expect(errParsed.source).toBe("canon_graph_unavailable")
    expect(errParsed.facts).toEqual([])
    expect(errParsed.total).toBe(0)
    expect(errParsed.returned).toBe(0)
    expect(errParsed.canonGraphError).toContain("Tauri IPC unavailable")
    expect(errParsed.notes).toEqual(
      expect.arrayContaining([expect.stringContaining("POV isolation"), expect.stringContaining("knownBy")]),
    )
    expect(errParsed.meta).toEqual({ readOnly: true, llmCalls: 0, diskWrites: 0 })
    expect(loadSnapshotsErrorCase).not.toHaveBeenCalled()
  })

  it("输出超过 12000 字符时安全截断到 <= 12000 并附显式截断提示", async () => {
    const huge = { payload: "甲".repeat(20_000) }
    const formatted = formatMainControlMcpOutput(huge)
    expect(formatted.length).toBeLessThanOrEqual(MAX_MAIN_CONTROL_MCP_OUTPUT_CHARS)
    expect(formatted).toContain("输出已截断")

    const hugeWorkflowResult = makeWorkflowNextResult({
      workflowHint: "甲".repeat(20_000),
    })
    const runWorkflowNext = vi.fn(async () => hugeWorkflowResult)
    const tools = createMainControlMcpTools(PROJECT, { runWorkflowNext })
    const out = await toolByName(tools, "workflow_next").execute({})
    expect(out.length).toBeLessThanOrEqual(MAX_MAIN_CONTROL_MCP_OUTPUT_CHARS)
    expect(out).toContain("输出已截断")
  })

  it("底层工具抛错时返回中文错误串而不是 reject", async () => {
    const runForeshadowingList = vi.fn(async () => {
      throw new Error("disk unreadable")
    })
    const tools = createMainControlMcpTools(PROJECT, { runForeshadowingList })
    await expect(toolByName(tools, "foreshadowing_list").execute({})).resolves.toBe(
      "错误：foreshadowing_list 执行失败 - disk unreadable",
    )
  })

  it("skills_list / skills_get：严格白名单透传、显式 null 剥离与错误处理", async () => {
    const runSkillsList = vi.fn(async () =>
      makeSkillsListResult({ total: 2, returned: 2 }),
    )
    const runSkillsGet = vi.fn(async () =>
      makeSkillsGetResult({ returned: 1 }),
    )

    const tools = createMainControlMcpTools(PROJECT, { runSkillsList, runSkillsGet })

    const listOut = await toolByName(tools, "skills_list").execute({
      stage: "outline",
      kind: "writing",
      query: null,
      enabledOnly: true,
      limit: null,
      rogueExtra: "drop-me",
    })
    expect(runSkillsList).toHaveBeenCalledWith(PROJECT, {
      stage: "outline",
      kind: "writing",
      enabledOnly: true,
    })
    expect(JSON.parse(listOut)).toMatchObject({ total: 2, returned: 2 })

    const getOut = await toolByName(tools, "skills_get").execute({
      ids: ["skill:1"],
      names: null,
      stage: null,
      stripFrontmatter: true,
      maxCharsPerSkill: 2000,
      unknownField: 42,
    })
    expect(runSkillsGet).toHaveBeenCalledWith(PROJECT, {
      ids: ["skill:1"],
      stripFrontmatter: true,
      maxCharsPerSkill: 2000,
    })
    expect(JSON.parse(getOut)).toMatchObject({ returned: 1 })

    // 错误捕获为中文错误串
    const errTools = createMainControlMcpTools(PROJECT, {
      runSkillsList: vi.fn(async () => {
        throw new Error("list failed")
      }),
      runSkillsGet: vi.fn(async () => {
        throw new Error("skills.get 至少需要提供 ids、names 或 stage 之一")
      }),
    })
    await expect(toolByName(errTools, "skills_list").execute({})).resolves.toBe(
      "错误：skills_list 执行失败 - list failed",
    )
    await expect(toolByName(errTools, "skills_get").execute({})).resolves.toBe(
      "错误：skills_get 执行失败 - skills.get 至少需要提供 ids、names 或 stage 之一",
    )
  })
})

describe("W2-3 & W3-03: MainControl 阶段 2 opt-in MCP 确认式写门面（createMainControlMcpWriteTools）", () => {
  it("导出固定 7 项写工具且全部声明 category=write / permission=confirm / generatePreview", () => {
    expect(MAIN_CONTROL_MCP_WRITE_TOOL_NAMES).toEqual([
      "director_upsert_world",
      "character_upsert",
      "foreshadowing_upsert",
      "rules_upsert_book_rules",
      "director_commit_phase",
      "compass_update",
      "subplot_upsert",
    ])
    const writeTools = createMainControlMcpWriteTools(PROJECT)
    expect(writeTools.map((t) => t.name)).toEqual([...MAIN_CONTROL_MCP_WRITE_TOOL_NAMES])
    for (const tool of writeTools) {
      expect(tool.category).toBe("write")
      expect(tool.permission).toBe("confirm")
      expect(typeof tool.generatePreview).toBe("function")
    }
  })

  it("STD-W25-04: assertStage2ProjectPath 规范化 Windows/UNC/POSIX 绝对路径并拦截相对路径、.. 越权与跨项目越界", async () => {
    expect(assertStage2ProjectPath("C:/book", "director_commit_phase")).toBe("C:/book")
    expect(assertStage2ProjectPath("C:\\book", "director_commit_phase")).toBe("C:/book")
    expect(assertStage2ProjectPath("\\\\server\\share\\book", "director_commit_phase")).toBe(
      "//server/share/book",
    )
    expect(assertStage2ProjectPath("/proj/book", "director_commit_phase")).toBe("/proj/book")
    expect(assertStage2ProjectPath("C:\\Users\\Niko\\Book\\\\", "director_commit_phase")).toBe(
      "C:/Users/Niko/Book",
    )
    expect(
      assertStage2ProjectPath(
        "C:\\Users\\Niko\\Book\\",
        "compass_update",
        "c:/users/niko/book/",
      ),
    ).toBe("C:/Users/Niko/Book")
    expect(() =>
      assertStage2ProjectPath(
        "C:\\Users\\Niko\\Book\\sub\\",
        "subplot_upsert",
        "c:/users/niko/book",
      ),
    ).toThrow("超出")
    expect(assertStage2ProjectPath("/proj/book/", "subplot_upsert", "/proj/book")).toBe(
      "/proj/book",
    )
    expect(() =>
      assertStage2ProjectPath("/proj/Book", "subplot_upsert", "/proj/book"),
    ).toThrow("超出")

    expect(() => assertStage2ProjectPath("   ", "director_commit_phase")).toThrow("projectPath 不能为空")
    expect(() => assertStage2ProjectPath("relative/book", "director_commit_phase")).toThrow(
      "projectPath必须是绝对路径",
    )
    expect(() => assertStage2ProjectPath("demo", "compass_update")).toThrow(
      "projectPath必须是绝对路径",
    )
    expect(() =>
      assertStage2ProjectPath("relative/book", "subplot_upsert", "relative/book"),
    ).toThrow("projectPath必须是绝对路径")
    expect(() =>
      assertStage2ProjectPath("/proj/book", "compass_update", "relative/book"),
    ).toThrow("期望项目根路径必须是绝对路径")
    expect(() => assertStage2ProjectPath("./book", "director_commit_phase")).toThrow("相对路径跃迁")
    expect(() => assertStage2ProjectPath("../book", "compass_update")).toThrow("相对路径跃迁")
    expect(() => assertStage2ProjectPath("C:foo", "subplot_upsert")).toThrow("路径格式非法")
    expect(() =>
      assertStage2ProjectPath("C:\\Users\\Niko\\Book\\..\\Other", "director_commit_phase"),
    ).toThrow("路径")
    expect(() =>
      assertStage2ProjectPath("/proj/demo/../evil", "compass_update"),
    ).toThrow("路径")
    expect(() =>
      assertStage2ProjectPath("/proj/demo/%2e%2e/evil", "subplot_upsert"),
    ).toThrow("路径")
    expect(() =>
      assertStage2ProjectPath("/proj/demo2", "compass_update", "/proj/demo"),
    ).toThrow("超出")
    expect(() =>
      assertStage2ProjectPath("D:\\Other\\Book", "subplot_upsert", "C:\\Users\\Niko\\Book"),
    ).toThrow("超出")
    for (const rootPath of [
      "/",
      "C:/",
      "C:\\",
      "\\\\?\\C:\\",
      "\\\\server\\share",
      "//server/share/",
      "\\\\?\\UNC\\server\\share",
    ]) {
      expect(() => assertStage2ProjectPath(rootPath, "director_commit_phase")).toThrow("根目录")
    }
    expect(() => assertStage2ProjectPath("\\\\.\\C:\\Windows", "director_commit_phase")).toThrow(
      "相对路径跃迁",
    )

    const relativeTools = createMainControlMcpWriteTools("relative/book")
    await expect(
      toolByName(relativeTools, "director_commit_phase").generatePreview!({ expectedPhase: "idea" }),
    ).rejects.toThrow("projectPath必须是绝对路径")
    await expect(
      toolByName(relativeTools, "compass_update").execute({ estimatedScale: "3-5 卷" }),
    ).resolves.toContain("projectPath必须是绝对路径")

    const guardedTools = createMainControlMcpWriteTools("C:\\Users\\Niko\\OtherBook", {
      expectedProjectPath: "c:/users/niko/book",
    })
    await expect(
      toolByName(guardedTools, "director_commit_phase").generatePreview!({ expectedPhase: "idea" }),
    ).rejects.toThrow("超出")
    await expect(
      toolByName(guardedTools, "compass_update").execute({ estimatedScale: "3-5 卷" }),
    ).resolves.toContain("错误：compass_update 执行失败")
  })

  it("7 项写工具 generatePreview 只做只读参数校验与预览，零磁盘写或真实执行", async () => {
    const runDirectorUpsertWorld = vi.fn<MainControlMcpWriteToolDeps["runDirectorUpsertWorld"]>()
    const upsertCharacterEntity = vi.fn<MainControlMcpWriteToolDeps["upsertCharacterEntity"]>()
    const runForeshadowingUpsert = vi.fn<MainControlMcpWriteToolDeps["runForeshadowingUpsert"]>()
    const runRulesUpsertBookRules = vi.fn<MainControlMcpWriteToolDeps["runRulesUpsertBookRules"]>()
    const runDirectorCommitPhase = vi.fn<MainControlMcpWriteToolDeps["runDirectorCommitPhase"]>()
    const runCompassUpdate = vi.fn<MainControlMcpWriteToolDeps["runCompassUpdate"]>()
    const runSubplotUpsert = vi.fn<MainControlMcpWriteToolDeps["runSubplotUpsert"]>()

    const writeTools = createMainControlMcpWriteTools("C:\\Proj\\Demo\\", {
      runDirectorUpsertWorld,
      upsertCharacterEntity,
      runForeshadowingUpsert,
      runRulesUpsertBookRules,
      runDirectorCommitPhase,
      runCompassUpdate,
      runSubplotUpsert,
    })

    const worldPreview = await toolByName(writeTools, "director_upsert_world").generatePreview!({
      worldType: "东方仙侠",
      mode: "merge",
      layers: { axioms: ["灵气潮汐"] },
      crossRefs: [{ from: "axioms", to: "factions", term: "宗门" }],
    })
    expect(worldPreview).toContain("C:/Proj/Demo/.novel/world-blueprint.json")
    expect(worldPreview).toContain("东方仙侠")
    expect(worldPreview).toContain("尚未写入磁盘")
    await expect(toolByName(writeTools, "director_upsert_world").generatePreview!({ mode: "merge" })).rejects.toThrow(
      "至少需提供",
    )
    await expect(
      toolByName(writeTools, "director_upsert_world").generatePreview!({ worldType: "玄幻", mode: "invalid" }),
    ).rejects.toThrow("mode")

    const charPreview = await toolByName(writeTools, "character_upsert").generatePreview!({
      name: "沈鸢",
      role: "protagonist",
      desire: "查明旧屋真相",
      flaw: "过度警惕",
    })
    expect(charPreview).toContain("C:/Proj/Demo/wiki/entities/characters/沈鸢.md")
    expect(charPreview).toContain("protagonist")
    await expect(
      toolByName(writeTools, "character_upsert").generatePreview!({
        name: "../evil",
        role: "protagonist",
        desire: "a",
        flaw: "b",
      }),
    ).rejects.toThrow("路径穿越")
    await expect(
      toolByName(writeTools, "character_upsert").generatePreview!({
        name: "张三",
        role: "villain",
        desire: "a",
        flaw: "b",
      }),
    ).rejects.toThrow("role")

    const fsPreview = await toolByName(writeTools, "foreshadowing_upsert").generatePreview!({
      name: "铜钥匙之谜",
      status: "planted",
      plantedChapter: 3,
    })
    expect(fsPreview).toContain("C:/Proj/Demo/.novel/foreshadowing-tracker.json")
    expect(fsPreview).toContain("铜钥匙之谜")
    await expect(toolByName(writeTools, "foreshadowing_upsert").generatePreview!({})).rejects.toThrow("至少需提供")

    const rulesPreview = await toolByName(writeTools, "rules_upsert_book_rules").generatePreview!({
      mode: "merge",
      prohibitions: ["严禁机械降神"],
      fanficMode: "canon",
    })
    expect(rulesPreview).toContain("C:/Proj/Demo/.novel/book-rules.json")
    expect(rulesPreview).toContain("禁止项：1 条")
    await expect(
      toolByName(writeTools, "rules_upsert_book_rules").generatePreview!({ mode: "merge" }),
    ).rejects.toThrow("至少需提供一个规则字段")

    const commitPreview = await toolByName(writeTools, "director_commit_phase").generatePreview!({
      idea: { title: "九渊纪", genre: "东方奇幻", coreConflict: "封神遗脉争夺" },
      expectedPhase: "idea",
      retryIfFailed: false,
    })
    expect(commitPreview).toContain("C:/Proj/Demo/.novel/director-pipeline.json")
    expect(commitPreview).toContain("idea")
    await expect(
      toolByName(writeTools, "director_commit_phase").generatePreview!({ expectedPhase: "bogus" }),
    ).rejects.toThrow("expectedPhase")
    await expect(
      toolByName(writeTools, "director_commit_phase").generatePreview!({ idea: { title: "   " } }),
    ).rejects.toThrow("idea.title")

    const compassPreview = await toolByName(writeTools, "compass_update").generatePreview!({
      endingDirection: "重塑天道秩序",
      newThreads: ["北境异变"],
      declareFinalVolume: 6,
    })
    expect(compassPreview).toContain("C:/Proj/Demo/.novel/story-compass.json")
    expect(compassPreview).toContain("重塑天道秩序")
    expect(compassPreview).toContain("第 6 卷")
    await expect(toolByName(writeTools, "compass_update").generatePreview!({})).rejects.toThrow("至少需提供")
    await expect(
      toolByName(writeTools, "compass_update").generatePreview!({ declareFinalVolume: 0 }),
    ).rejects.toThrow("declareFinalVolume")

    const subplotPreview = await toolByName(writeTools, "subplot_upsert").generatePreview!({
      title: "药王谷旧怨",
      status: "active",
      startChapter: 4,
      progressEntry: "第4章发现旧药方",
    })
    expect(subplotPreview).toContain("C:/Proj/Demo/.novel/subplot-board.json")
    expect(subplotPreview).toContain("药王谷旧怨")
    await expect(toolByName(writeTools, "subplot_upsert").generatePreview!({})).rejects.toThrow("至少需提供")
    await expect(
      toolByName(writeTools, "subplot_upsert").generatePreview!({ title: "支线", status: "bogus" }),
    ).rejects.toThrow("status")

    // 所有预览调用均零 execute / 零写盘副作用
    expect(runDirectorUpsertWorld).not.toHaveBeenCalled()
    expect(upsertCharacterEntity).not.toHaveBeenCalled()
    expect(runForeshadowingUpsert).not.toHaveBeenCalled()
    expect(runRulesUpsertBookRules).not.toHaveBeenCalled()
    expect(runDirectorCommitPhase).not.toHaveBeenCalled()
    expect(runCompassUpdate).not.toHaveBeenCalled()
    expect(runSubplotUpsert).not.toHaveBeenCalled()
  })

  it("7 项写工具 execute() 剥离 null/多余字段、精确委托写入并在异常时返回中文错误", async () => {
    const runDirectorUpsertWorld = vi.fn(async () =>
      makeDirectorUpsertWorldResult({
        worldType: "仙侠",
        blueprint: {
          version: "1.0",
          worldType: "仙侠",
          layers: {
            axioms: ["九洲灵脉体系与三界宗门秩序。".repeat(10)],
          },
        },
      }),
    )
    const upsertCharacterEntity = vi.fn(async (root: string, entry: { name: string }) => {
      return `${root}/wiki/entities/characters/${entry.name}.md`
    })
    const runForeshadowingUpsert = vi.fn(async () => makeForeshadowingUpsertResult())
    const runRulesUpsertBookRules = vi.fn(async () => makeRulesUpsertBookRulesResult())
    const runDirectorCommitPhase = vi.fn(async () => makeDirectorCommitPhaseResult())
    const runCompassUpdate = vi.fn(async () => makeCompassUpdateResult())
    const runSubplotUpsert = vi.fn(async () => makeSubplotUpsertResult())

    const tools = createMainControlMcpWriteTools(`${PROJECT}/`, {
      runDirectorUpsertWorld,
      upsertCharacterEntity,
      runForeshadowingUpsert,
      runRulesUpsertBookRules,
      runDirectorCommitPhase,
      runCompassUpdate,
      runSubplotUpsert,
      maxOutputChars: 140,
    })

    const worldOut = await toolByName(tools, "director_upsert_world").execute({
      worldType: "仙侠",
      mode: null,
      extraUnknown: "ignored",
    })
    expect(runDirectorUpsertWorld).toHaveBeenCalledWith(PROJECT, { worldType: "仙侠" })
    expect(worldOut.length).toBeLessThanOrEqual(140)
    expect(worldOut).toContain("输出已截断")

    const charOut = await toolByName(tools, "character_upsert").execute({
      name: "  林玄  ",
      role: "supporting",
      desire: "重振宗门",
      flaw: "孤僻",
      extra: 1,
    })
    expect(upsertCharacterEntity).toHaveBeenCalledWith(PROJECT, {
      name: "林玄",
      role: "supporting",
      desire: "重振宗门",
      flaw: "孤僻",
    })
    expect(charOut).toContain("wiki/entities/characters/林玄.md")

    await toolByName(tools, "foreshadowing_upsert").execute({
      id: "fs_1",
      name: "铜钥匙",
      resolvedChapter: null,
      unknownKey: true,
    })
    expect(runForeshadowingUpsert).toHaveBeenCalledWith(PROJECT, {
      id: "fs_1",
      name: "铜钥匙",
    })

    await toolByName(tools, "rules_upsert_book_rules").execute({
      prohibitions: ["禁重生挂"],
      fanficMode: null,
      rogue: 99,
    })
    expect(runRulesUpsertBookRules).toHaveBeenCalledWith(PROJECT, {
      prohibitions: ["禁重生挂"],
    })

    const fullWriteTools = createMainControlMcpWriteTools(`${PROJECT}/`, {
      runDirectorUpsertWorld,
      upsertCharacterEntity,
      runForeshadowingUpsert,
      runRulesUpsertBookRules,
      runDirectorCommitPhase,
      runCompassUpdate,
      runSubplotUpsert,
    })

    const commitOut = await toolByName(fullWriteTools, "director_commit_phase").execute({
      idea: { title: "  九渊纪  ", genre: null },
      expectedPhase: "idea",
      persistOnBlocked: null,
      rogue: "drop",
    })
    expect(runDirectorCommitPhase).toHaveBeenCalledWith(PROJECT, {
      idea: { title: "九渊纪" },
      expectedPhase: "idea",
    })
    expect(JSON.parse(commitOut)).toMatchObject({ currentPhase: "world", advanced: true })

    const compassOut = await toolByName(fullWriteTools, "compass_update").execute({
      endingDirection: "终极对决",
      newThreads: [" 线A ", "线A"],
      declareFinalVolume: null,
      stray: 1,
    })
    expect(runCompassUpdate).toHaveBeenCalledWith(PROJECT, {
      endingDirection: "终极对决",
      newThreads: ["线A"],
    })
    expect(JSON.parse(compassOut)).toMatchObject({ openThreadCount: 1 })

    const subplotOut = await toolByName(fullWriteTools, "subplot_upsert").execute({
      id: "  sp_1  ",
      title: "  药王谷旧怨  ",
      progressEntry: "  第4章线索引出  ",
      notes: null,
      strayField: true,
    })
    expect(runSubplotUpsert).toHaveBeenCalledWith(PROJECT, {
      id: "sp_1",
      title: "药王谷旧怨",
      progressEntry: "第4章线索引出",
    })
    expect(JSON.parse(subplotOut)).toMatchObject({ action: "created" })

    const errTools = createMainControlMcpWriteTools(PROJECT, {
      runDirectorUpsertWorld: vi.fn(async () => { throw new Error("world io err") }),
      upsertCharacterEntity: vi.fn(async () => { throw new Error("char io err") }),
      runForeshadowingUpsert: vi.fn(async () => { throw new Error("fs io err") }),
      runRulesUpsertBookRules: vi.fn(async () => { throw new Error("rules io err") }),
      runDirectorCommitPhase: vi.fn(async () => { throw new Error("commit io err") }),
      runCompassUpdate: vi.fn(async () => { throw new Error("compass io err") }),
      runSubplotUpsert: vi.fn(async () => { throw new Error("subplot io err") }),
    })
    await expect(toolByName(errTools, "director_upsert_world").execute({ worldType: "x" })).resolves.toBe(
      "错误：director_upsert_world 执行失败 - world io err",
    )
    await expect(
      toolByName(errTools, "character_upsert").execute({
        name: "林玄",
        role: "supporting",
        desire: "a",
        flaw: "b",
      }),
    ).resolves.toBe("错误：character_upsert 执行失败 - char io err")
    await expect(toolByName(errTools, "foreshadowing_upsert").execute({ name: "铜钥匙" })).resolves.toBe(
      "错误：foreshadowing_upsert 执行失败 - fs io err",
    )
    await expect(toolByName(errTools, "rules_upsert_book_rules").execute({ prohibitions: ["a"] })).resolves.toBe(
      "错误：rules_upsert_book_rules 执行失败 - rules io err",
    )
    await expect(toolByName(errTools, "director_commit_phase").execute({})).resolves.toBe(
      "错误：director_commit_phase 执行失败 - commit io err",
    )
    await expect(toolByName(errTools, "compass_update").execute({ endingDirection: "x" })).resolves.toBe(
      "错误：compass_update 执行失败 - compass io err",
    )
    await expect(toolByName(errTools, "subplot_upsert").execute({ title: "支线" })).resolves.toBe(
      "错误：subplot_upsert 执行失败 - subplot io err",
    )
  })

  it("STD-W2-06: 预览与执行共享同步解析校验（id trim、深度嵌套非法参数预览即拦截、干净载荷无默认键注入）", async () => {
    const runDirectorUpsertWorld = vi.fn(async () =>
      makeDirectorUpsertWorldResult({ worldType: "玄幻" }),
    )
    const runForeshadowingUpsert = vi.fn(async () =>
      makeForeshadowingUpsertResult({ action: "updated" }),
    )
    const runRulesUpsertBookRules = vi.fn(async () => makeRulesUpsertBookRulesResult())
    const runDirectorCommitPhase = vi.fn(async () => makeDirectorCommitPhaseResult())
    const runCompassUpdate = vi.fn(async () => makeCompassUpdateResult())
    const runSubplotUpsert = vi.fn(async () => makeSubplotUpsertResult())

    const tools = createMainControlMcpWriteTools(`${PROJECT}///`, {
      runDirectorUpsertWorld,
      runForeshadowingUpsert,
      runRulesUpsertBookRules,
      runDirectorCommitPhase,
      runCompassUpdate,
      runSubplotUpsert,
    })

    // 1. foreshadowing / subplot id 首尾空格在 preview 与 execute 均统一 trim，且纯空白在两处均拒绝
    const fsPreview = await toolByName(tools, "foreshadowing_upsert").generatePreview!({
      id: "  fs_1  ",
      name: "  铜钥匙  ",
    })
    expect(fsPreview).toContain("- 伏笔 ID：fs_1")
    expect(fsPreview).toContain("- 伏笔名称：铜钥匙")
    await toolByName(tools, "foreshadowing_upsert").execute({
      id: "  fs_1  ",
      name: "  铜钥匙  ",
    })
    expect(runForeshadowingUpsert).toHaveBeenCalledWith(PROJECT, {
      id: "fs_1",
      name: "铜钥匙",
    })
    await expect(
      toolByName(tools, "foreshadowing_upsert").generatePreview!({ id: "   ", name: "铜钥匙" }),
    ).rejects.toThrow("ASCII")
    await expect(
      toolByName(tools, "foreshadowing_upsert").execute({ id: "   ", name: "铜钥匙" }),
    ).resolves.toContain("错误：foreshadowing_upsert 执行失败")

    const spPreview = await toolByName(tools, "subplot_upsert").generatePreview!({
      id: "  sp_1  ",
      title: "  支线甲  ",
    })
    expect(spPreview).toContain("- 支线 ID：sp_1")
    expect(spPreview).toContain("- 支线标题：支线甲")
    await toolByName(tools, "subplot_upsert").execute({
      id: "  sp_1  ",
      title: "  支线甲  ",
    })
    expect(runSubplotUpsert).toHaveBeenCalledWith(PROJECT, {
      id: "sp_1",
      title: "支线甲",
    })

    // 2. 深度非法嵌套参数必须在 generatePreview 即被拦截（不透传至 execute）
    await expect(
      toolByName(tools, "director_upsert_world").generatePreview!({ layers: { bogusLayer: ["条目"] } }),
    ).rejects.toThrow("未知世界层")
    await expect(
      toolByName(tools, "director_upsert_world").generatePreview!({
        crossRefs: [{ from: "axioms", to: "not_a_layer", term: "词条" }],
      }),
    ).rejects.toThrow("合法世界层")
    await expect(
      toolByName(tools, "foreshadowing_upsert").generatePreview!({
        name: "铜钥匙",
        advancedChapters: [0],
      }),
    ).rejects.toThrow("advancedChapters[0]")
    await expect(
      toolByName(tools, "rules_upsert_book_rules").generatePreview!({
        protagonist: { name: "   " },
      }),
    ).rejects.toThrow("protagonist.name")
    await expect(
      toolByName(tools, "rules_upsert_book_rules").generatePreview!({
        eraConstraints: { enabled: "yes" },
      }),
    ).rejects.toThrow("eraConstraints.enabled")
    await expect(
      toolByName(tools, "director_commit_phase").generatePreview!({
        idea: { title: "书名", rogueNested: 1 },
      }),
    ).rejects.toThrow("未知参数")
    await expect(
      toolByName(tools, "subplot_upsert").generatePreview!({
        title: "支线",
        lastSeenChapter: 0,
      }),
    ).rejects.toThrow("lastSeenChapter")

    // 3. 转发给 deps.run* 时仅保留调用方提供字段，不合成 mode / deriveFromEntities / retryIfFailed 等默认值
    await toolByName(tools, "director_upsert_world").execute({
      worldType: "  玄幻  ",
      layers: { axioms: ["  法则A  ", "法则A"] },
      extraUnknown: "ignored",
    })
    expect(runDirectorUpsertWorld).toHaveBeenCalledWith(PROJECT, {
      worldType: "玄幻",
      layers: { axioms: ["法则A"] },
    })

    await toolByName(tools, "rules_upsert_book_rules").execute({
      protagonist: { name: "  沈砚  ", personalityLock: [" 隐忍 "], behavioralConstraints: null },
      unknownTopKey: 123,
    })
    expect(runRulesUpsertBookRules).toHaveBeenCalledWith(PROJECT, {
      protagonist: { name: "沈砚", personalityLock: ["隐忍"] },
    })

    await toolByName(tools, "director_commit_phase").execute({
      expectedPhase: "world",
      unknownKey: true,
    })
    expect(runDirectorCommitPhase).toHaveBeenCalledWith(PROJECT, {
      expectedPhase: "world",
    })

    await toolByName(tools, "compass_update").execute({
      resolvedThreads: ["  旧线  ", "旧线"],
      unknownKey: true,
    })
    expect(runCompassUpdate).toHaveBeenCalledWith(PROJECT, {
      resolvedThreads: ["旧线"],
    })
  })

  it("覆盖 canon_query entityIds/predicates 过滤与 gate/audit/write 默认加载出错降级路径", async () => {
    const snapshots: ChapterSnapshot[] = [
      makeChapterSnapshot({
        chapterNumber: 2,
        summary: "第2章",
        characters: ["林渊", "苏砚"],
        newCanonFacts: ["林渊：持有玄铁令", "苏砚：进入南门", "路人：无关事实"],
      }),
    ]
    const tools = createMainControlMcpTools(PROJECT, {
      queryCanonEdges: async () => [],
      loadAllSnapshots: async () => snapshots,
      loadProjectionStatusLedger: async () => makeProjectionStatusLedger({}),
      runMechanicalGateForMcp: async () => {
        throw new Error("gate exploded")
      },
      runAuditLongformHealth: async () => {
        throw new Error("audit exploded")
      },
    })

    const multi = JSON.parse(await toolByName(tools, "canon_query").execute({
      entityIds: ["林渊", "苏砚"],
      predicates: ["玄铁"],
    }))
    expect(multi.source).toBe("committed_snapshots_fallback")
    expect(multi.total).toBe(1)
    expect(multi.facts[0].subject).toBe("林渊")

    const defaultCanon = JSON.parse(await toolByName(
      createMainControlMcpTools("/nonexistent-cov-proj", { queryCanonEdges: async () => [] }),
      "canon_query",
    ).execute({ subject: "无人" }))
    expect(defaultCanon.source).toBe("committed_snapshots_fallback")

    expect(await toolByName(tools, "gate_check_mechanical").execute({ text: "测试正文" })).toContain("gate exploded")
    expect(await toolByName(tools, "audit_longform_health").execute({})).toContain("audit exploded")

    const defaultWriteTools = createMainControlMcpWriteTools("/nonexistent-cov-proj")
    expect(await toolByName(defaultWriteTools, "director_commit_phase").execute({ expectedPhase: "idea" })).toContain("错误：")
  }, 20_000)
})
