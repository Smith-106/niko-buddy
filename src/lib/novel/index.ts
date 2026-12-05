// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * novel 域兼容外观入口（re-export 14 个显式领域子入口）。
 *
 * 新代码优先按需从 `@/lib/novel/<domain>` 导入窄接口；本文件仅为兼容既有消费者及
 * `vi.mock("@/lib/novel")` 单测保留。
 */

export * from "./canon"
export * from "./chapter"
export * from "./character"
export * from "./context"
export * from "./control-plane"
export * from "./de-ai"
export * from "./director"
export * from "./export-kit"
export * from "./governance"
export * from "./memory"
export * from "./pipeline"
export * from "./review"
export * from "./skills"
export * from "./tools"
