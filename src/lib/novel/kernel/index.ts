// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * novel/kernel 领域公开无环原语子入口（显式具名导出，禁止通配符重导出）。
 *
 * 专供 shared 基础层（graph/search/lock/config/memory 等被 novel 主链反向依赖的模块）
 * 复用纯常量、纯工具与无重依赖原语，避免拉入重型领域 barrel 造成初始化环。
 */

export { NOVEL_NODE_TYPE_LABELS, NOVEL_RELATION_LABELS } from "./graph-labels"
export type { NovelNodeType } from "./graph-labels"
export { sanitizeEntitySlug } from "./entity-slug"
export { VECTOR_WIKI_DIRS } from "./vector-wiki-dirs"
export {
  ENTITY_SUBDIRS,
  entitySubdirFromTags,
  entitySubdirOf,
  listEntityFiles,
  resolveEntityPath,
} from "../canon/entity-subdir-resolver"
export type { EntitySubdir, ResolveEntityPathOptions } from "../canon/entity-subdir-resolver"
export { clipText } from "./clip-text"
export {
  assertInvariantsNotDisabled,
  isDraftChapterFile,
  isFinalChapter,
  pickInvariantOverrides,
  sanitizeJournalTtlMs,
} from "../config-invariants"
export {
  GATE_TIMEOUT_MS,
  classifyGate,
  confirmGate,
  fetchLoopState,
  isExpired,
  listPendingGates,
  rejectGate,
  remainingWindowMs,
  resumeAfterHalt,
} from "./confirm-gate-entry"
export type { GateDecision, GateOutcome, LoopState, PendingGate } from "./confirm-gate-entry"
export { computeCheckpointDigest } from "../pipeline/checkpoint-digest"
export {
  OUTLINE_FIND_CHAPTER_INTENTS,
  buildOutlineFindProtocol,
  shouldIncludeOutlineFindProtocol,
  stripOutlineFindProtocol,
} from "../planning/outline-find-protocol"
export { DEFAULT_OUTLINE_FOLDERS } from "../planning/outline-workbench"
export { recordModuleHit } from "../telemetry/module-heat"
export { resolveDefaultModel } from "../tools/model-resolver"
export {
  LOCK_WAIT_TIMEOUT_MS,
  canonicalLockKey,
  withProjectLock,
  __resetLocksForTest,
} from "../novel-locks"
export {
  DEFAULT_JSONL_MAX_BYTES,
  DEFAULT_JSONL_MAX_LINES,
  splitJsonlLines,
  writeJsonlWithRotation,
} from "../jsonl-rotation"
export {
  deleteWikiFtsNative,
  getWikiFtsStatsNative,
  rebuildWikiFtsNative,
  searchWikiFtsNative,
  upsertWikiFtsNative,
} from "../context/wiki-fts-native"
export {
  CHINESE_NOVEL_DE_AI_RULES,
  DE_AI_CATEGORIES,
  DE_AI_SEVERITIES,
  DE_AI_STRUCTURED_RULES,
  HUMANIZER_CAVITY_GUARD,
  buildStructuredDeAiRules,
  filterRulesBySeverity,
  getGenreBaseline,
} from "../de-ai/de-ai-rules"
export type {
  DeAiCategory,
  DeAiSeverity,
  DeAiStructuredRule,
  GenreBaseline,
  WebNovelGenre,
} from "../de-ai/de-ai-rules"
export { flattenMdFiles } from "../chapter/chapter-utils"
export { isDefaultMissingFileError } from "../projection-store"
export { routeTask } from "../control-plane/task-router"
export { loadNovelProjectMeta, saveNovelProjectMeta } from "../project-meta"
export type { NovelProjectMeta } from "../project-meta"
export { createDefaultTrackBMultiObjectivePolicy } from "./track-b-multi-objective"
export type { TrackBMultiObjectivePolicy } from "./track-b-multi-objective"
