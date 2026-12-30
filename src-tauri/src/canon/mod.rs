// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Canon 域（T11/T12/T13）——结构化时态/认知记忆存储、混合检索、
//! 项目备份/恢复导出与数据面 IPC 命令。
//! 由 `lib.rs` 注册 `mod canon;`（P2-5 Rust 分域移动）。

pub mod archive;
pub mod backend;
pub mod backfill;
pub mod bitemporal;
pub mod commands;
pub mod commands_core;
pub mod commands_types;
pub mod export;
pub mod export_fs;
pub mod export_restore;
pub(crate) mod export_retention;
pub mod export_sandbox;
pub mod export_types;
pub mod rerank_local;
pub mod search;
pub(crate) mod search_io;
pub mod search_scoring;
pub mod store;
pub mod store_helpers;
#[cfg(test)]
pub mod store_in_memory;
pub mod store_memory;
pub mod store_merge;
pub mod store_migrate;
pub mod store_state;
pub mod types;
pub mod types_query;
pub mod write_authority;
