/**
 * Wave 2 @引用系统 — canonical 公共出口。
 *
 * 主链/UI 只从本文件导入（耦合治理：与 user-memory 同款分层纪律）。
 */

export { parseReferences } from "./resolve"
export { loadAllReferenceCandidates, type ReferenceProvider } from "./providers"
export type {
  ReferenceKind,
  ReferenceToken,
  ReferenceCandidate,
  ResolvedReference,
  ReferenceSearchHit,
  ReferenceContextOptions,
} from "./types"
