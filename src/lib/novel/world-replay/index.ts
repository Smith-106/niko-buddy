// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * novel/world-replay 领域公开子入口（显式具名导出，禁止通配符重导出）。
 */

export {
  buildWorldSnapshotAsOf,
  deriveWorldChapterRange,
  diffWorldSnapshots,
} from "./build-world-snapshot"
export type {
  BuildWorldSnapshotInput,
  CharacterSnapshotDiffEntry,
  ForeshadowingSnapshotDiffEntry,
  ResourceSnapshotDiffEntry,
  WorldChapterRange,
  WorldDiffChangeKind,
  WorldFieldChange,
  WorldSnapshotAsOf,
  WorldSnapshotDiff,
  WorldSnapshotDiffSummary,
  WorldSnapshotMetrics,
} from "./build-world-snapshot"
