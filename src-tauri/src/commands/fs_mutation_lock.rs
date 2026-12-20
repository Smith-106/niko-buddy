// Copyright (c) 2024 Niko-hub contributors. MIT License.
// SPDX-License-Identifier: MIT

//! 进程内文件写互斥屏障与 64 槽规范化路径分片锁（自 `fs.rs` 拆分）。

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock, RwLock, RwLockReadGuard, RwLockWriteGuard};

const PATH_MUTATION_SHARD_COUNT: usize = 64;

pub(super) static FILE_MUTATION_LOCK: Mutex<()> = Mutex::new(());
static FILE_MUTATION_BARRIER: RwLock<()> = RwLock::new(());
static PATH_MUTATION_SHARDS: OnceLock<[Mutex<()>; PATH_MUTATION_SHARD_COUNT]> = OnceLock::new();

fn path_mutation_shards() -> &'static [Mutex<()>; PATH_MUTATION_SHARD_COUNT] {
    PATH_MUTATION_SHARDS.get_or_init(|| std::array::from_fn(|_| Mutex::new(())))
}

/// 全局互斥写屏障守卫：用于备份导出、整目录删除与跨模块批量操作。
/// 字段按声明顺序 Drop：先释放 barrier 写锁，再释放全局锁（严格反向于加锁顺序）。
pub(crate) struct FileMutationGuard {
    _barrier: RwLockWriteGuard<'static, ()>,
    _global: MutexGuard<'static, ()>,
}

/// 仅供 RAII Drop 生命周期保活，按升序持有规范化路径分片锁。
enum ShardGuards {
    Single {
        _guard: MutexGuard<'static, ()>,
    },
    Multi {
        _guards: Vec<MutexGuard<'static, ()>>,
    },
}

/// 按规范化路径分片的并发写锁守卫：不同路径可并发落盘，同时与全局 `FileMutationGuard` 严格互斥。
/// 字段按声明顺序 Drop：先释放路径分片锁，再释放 barrier 读锁。
pub(crate) struct PathMutationGuard {
    _shards: ShardGuards,
    _barrier: RwLockReadGuard<'static, ()>,
}

fn canonicalize_lock_key_path(path: &Path) -> PathBuf {
    let stripped = crate::agent_gate_policy::strip_trailing_entry_traversal(path);
    let mut existing = stripped.as_path();
    let mut missing = Vec::new();
    loop {
        match fs::symlink_metadata(existing) {
            Ok(_) => break,
            Err(_) => {
                let (Some(name), Some(parent)) = (existing.file_name(), existing.parent()) else {
                    return stripped;
                };
                missing.push(name);
                if parent.as_os_str().is_empty() {
                    existing = Path::new(".");
                    break;
                }
                existing = parent;
            }
        }
    }
    let mut resolved = match fs::canonicalize(existing) {
        Ok(p) => p,
        Err(_) => return stripped,
    };
    for part in missing.into_iter().rev() {
        resolved.push(part);
    }
    resolved
}

fn mutation_shard_index(path: &Path) -> usize {
    let resolved = canonicalize_lock_key_path(path);
    let stripped = crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(&resolved);
    let key = crate::commands::file_sync_watch::normalize_path_key(&stripped);
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for b in key.as_bytes() {
        hash ^= u64::from(*b);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    (hash as usize) % PATH_MUTATION_SHARD_COUNT
}

/// Serialize desktop and MCP file commits within this process (global exclusive barrier).
pub(crate) fn lock_file_mutations() -> Result<FileMutationGuard, String> {
    let global = FILE_MUTATION_LOCK.lock().unwrap_or_else(|poisoned| {
        log::error!("[fs] FILE_MUTATION_LOCK poisoned; recovering");
        poisoned.into_inner()
    });
    let barrier = FILE_MUTATION_BARRIER.write().unwrap_or_else(|poisoned| {
        log::error!("[fs] FILE_MUTATION_BARRIER poisoned; recovering");
        poisoned.into_inner()
    });
    Ok(FileMutationGuard {
        _barrier: barrier,
        _global: global,
    })
}

/// 获取单个规范化目标路径的写分片锁（与全局 `lock_file_mutations` 互斥，不同分片可并发）。
pub(crate) fn lock_file_mutation_path(path: &Path) -> Result<PathMutationGuard, String> {
    let barrier = FILE_MUTATION_BARRIER.read().unwrap_or_else(|poisoned| {
        log::error!("[fs] FILE_MUTATION_BARRIER poisoned; recovering");
        poisoned.into_inner()
    });
    let idx = mutation_shard_index(path);
    let shard = path_mutation_shards()[idx]
        .lock()
        .unwrap_or_else(|poisoned| {
            log::error!("[fs] PATH_MUTATION_SHARDS[{idx}] poisoned; recovering");
            poisoned.into_inner()
        });
    Ok(PathMutationGuard {
        _shards: ShardGuards::Single { _guard: shard },
        _barrier: barrier,
    })
}

/// 按排序去重后的分片下标依次加锁，保证多文件批量写无死锁且不同批次可并发执行。
pub(crate) fn lock_file_mutation_paths(paths: &[PathBuf]) -> Result<PathMutationGuard, String> {
    let barrier = FILE_MUTATION_BARRIER.read().unwrap_or_else(|poisoned| {
        log::error!("[fs] FILE_MUTATION_BARRIER poisoned; recovering");
        poisoned.into_inner()
    });
    let shards = path_mutation_shards();
    let mut indices: Vec<usize> = paths.iter().map(|p| mutation_shard_index(p)).collect();
    indices.sort_unstable();
    indices.dedup();
    let mut guards = Vec::with_capacity(indices.len());
    for idx in indices {
        let g = shards[idx].lock().unwrap_or_else(|poisoned| {
            log::error!("[fs] PATH_MUTATION_SHARDS[{idx}] poisoned; recovering");
            poisoned.into_inner()
        });
        guards.push(g);
    }
    Ok(PathMutationGuard {
        _shards: ShardGuards::Multi { _guards: guards },
        _barrier: barrier,
    })
}
