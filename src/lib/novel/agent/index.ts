// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * novel/agent 领域公开子入口（显式具名导出，禁止通配符重导出）。
 */

export { buildAgentSystemSuffix, detectEditIntent, parseAgentResponse } from "../control-plane/agent-parser"
export type { FileEditAction, ParsedAgentResponse } from "../control-plane/agent-parser"
export { applyFileEdit, applyFileEdits, listScopeFiles, readScopeFileContents, undoFileEdit } from "../agent-tools"
export type { FileEditResult } from "../agent-tools"
