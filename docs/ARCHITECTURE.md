# Niko Buddy Architecture Overview

> Canonical technical map of the `QMAI/` production mainline (Tauri 2 + React + TypeScript + Rust + LanceDB).
> For session-level file anchor tables and modification rules, see [`CLAUDE.md`](../CLAUDE.md).

## 1. Layered Frontend Architecture

Dependency direction is mechanically enforced by `eslint-plugin-boundaries` (`eslint.config.js`) and 26 positive/negative fixture assertions (`scripts/check-boundaries.mjs`):

```
types (src/types)
  ↑
i18n (src/i18n)
  ↑
infra (src/commands)  ↔  shared (src/lib — non-novel infrastructure: LLM, MCP, IPC, storage; bidirectional peer boundary)
  ↑
novel (src/lib/novel — long-form writing domain core; zero upward deps to stores/app)
  ↑  (accessed by stores/app ONLY via narrow domain sub-barrels: src/lib/novel/*/index.ts)
stores (src/stores — Zustand state & host-port registration)
  ↑
ui (src/components/ui — pure design-system primitives, zero novel imports)
  ↑
app (src/components/**, src/App.tsx — feature views & orchestration)
```

### Key Architectural Contracts

- **Narrow Domain Sub-Barrels (`src/lib/novel/*/index.ts`)**: The former top-level god-barrel (`src/lib/novel/index.ts`) and deferred whitelist (`novel-deferred`) are permanently retired and blocked by `check-boundaries.mjs` (C3, C17, C24). Every consumer imports only the domain sub-barrel it requires (e.g. `@/lib/novel/pipeline`, `@/lib/novel/chapter`, `@/lib/novel/review`, `@/lib/novel/de-ai`, `@/lib/novel/context`, `@/lib/novel/canon`, `@/lib/novel/character`, `@/lib/novel/planning`, `@/lib/novel/memory`, `@/lib/novel/skills`, `@/lib/novel/export-kit`, `@/lib/novel/telemetry`, `@/lib/novel/agent`, `@/lib/novel/control-plane`, `@/lib/novel/governance`, `@/lib/novel/startup`).
- **Host Port Inversion (`src/lib/novel/host-port.ts`)**: `novel` never imports `stores` directly; `src/stores/register-novel-host.ts` injects host state accessors at startup.
- **Pluggable LLM Provider Registry (`src/lib/llm/provider-registry.ts`)**: All 11 built-in LLM protocols/providers register into `defaultRegistry`, enabling runtime protocol lookup and drop-in provider extension without modifying core dispatch loops.
- **Generated Rust ↔ TypeScript IPC Contracts (`src/lib/tauri-ipc-contracts.generated.ts`)**: Deterministically generated from `src-tauri/src/lib.rs` (`generate_handler!`) and Rust Serde DTOs via `scripts/gen-tauri-ipc-types.mjs`, checked byte-for-byte in CI (`npm run gen:check`).

## 2. Rust Desktop & Storage Core (`src-tauri/src/`)

| Subsystem | Location | Responsibility |
| :--- | :--- | :--- |
| IPC Entry & Registration | `src-tauri/src/lib.rs` | Single source of truth `generate_handler![]` across 190 commands, panic guard, startup hooks |
| Outbound HTTP & SSRF Guard | `src-tauri/src/commands/safe_http.rs` | DNS-pinned outbound HTTP proxy (`safe_http_fetch`) blocking loopback/private/link-local/metadata IP ranges & redirect rebinding |
| Credential Vault & Crypto | `src-tauri/src/credential_vault.rs`, `src-tauri/src/commands/crypto.rs`, `src-tauri/src/commands/backup_sanitize.rs` | OS Keyring primary storage, `enc::v2` fallback with 256-bit install salt + NTFS ACL, recursive backup secret stripping |
| Canon Knowledge Graph & Storage Trait | `src-tauri/src/canon/{backend.rs,store.rs,search.rs,bitemporal.rs,rerank_local.rs}` | `CanonStorageBackend` trait (`LanceDbCanonBackend` + `InMemoryCanonBackend`), bitemporal edge queries, built-in local hybrid semantic/BM25 reranker (ON by default; no bundled ONNX runtime by design — optional external neural Cross-Encoder available via `/v1/rerank`) |
| Atomic Filesystem & Sync | `src-tauri/src/commands/{fs.rs,fs_atomic_batch.rs,fs_mutation_lock.rs,file_sync.rs}` | 64-shard path locks, tmp + `sync_all` + retry rename, symlink/reparse point rejection, scope enforcement (`fs_scope.rs`) |
| Local & Remote MCP Runtime | `src-tauri/src/mcp_server/`, `src-tauri/src/commands/mcp_stdio.rs`, `src-tauri/src/mcp_remote_http.rs` | Loopback HTTP MCP with DACL-protected token files, stdio pipelined JSON-RPC with async notification event forwarding, DNS-pinned remote SSE |
| Skill Bundles & Integrity | `src-tauri/src/commands/{skill_bundle.rs,skill_bundle_io.rs,skill_bundle_manifest.rs,skill_bundle_declarative.rs,skill_bundle_installed.rs}` | `nbskill/1` per-file SHA-256 verification, Ed25519 signature verification & persistent Publisher Trust Store (revocation/TOFU), undeclared/case-colliding entry rejection, untrusted quarantine |

## 3. Core Writing Pipeline & Runtime Invariants

1. **Single Runtime Source of Truth**: `.novel/status.json` (`src/lib/novel/novel-session-status.ts`) governs active chapter/draft/review/job state with lock + CAS retry and Rust `agent_gate` write protection.
2. **Draft-First Boundary**: AI generation writes strictly into `draft` (`src/lib/novel/chapter/draft-manager.ts`); formal manuscript and memory layers mutate only after explicit confirmation through `accept` (`draft` → `confirming` → `saving` → `saved` atomic transition tracking with crash recovery & rollback to `draft` on write failure).
3. **Gate Precedence**: `Consistency (P0) > Anti-AI (P1) > Quality (P2)` (`src/lib/novel/chapter/deep-chapter-decision-gates.ts`); mechanical checks execute before semantic checks, and P2 scores can never override a P0 failure.
4. **Dual-KB & Canon Hard Injection**: `dualKbRoutingEnabled`, `usefulnessRerankEnabled`, `sceneBreakdownEnabled`, and `stateDeltaBlocksTrackA` are enabled by default in `src/lib/novel-config-defaults.ts`, with P0 Canon hard-injection preserved across all context budget compression tiers.

## 4. Quality & Governance Gates

- **Type & Static Analysis**: `npm run typecheck:force` (`strict`, `noImplicitOverride`, `noUncheckedSideEffectImports`), `npm run lint` (`--max-warnings=0`, `boundaries`, `complexity <= 45`, `max-depth <= 6`), `npm run lint:typed` (`no-floating-promises`, `no-misused-promises`, `await-thenable`).
- **Debt & Structural Ratchets**: `check-size-ratchet.mjs` (0 files >1200L, <=67 functions >150L), `check-v8-ignore-ratchet.mjs`, `check-dead-exports.mjs`, `check-rust-dead-code.mjs` (0 production `allow(dead_code)`), `check-silent-catch.mjs`, `check-claude-anchors.mjs`, `gen:check` (9 generated artifacts).
- **Rust & Security Gates**: `cargo clippy --all-targets -- -D warnings`, `cargo test`, `cargo audit`, `cargo deny`, SPDX license audit, CycloneDX SBOM generation (`scripts/gen-sbom.mjs`).
