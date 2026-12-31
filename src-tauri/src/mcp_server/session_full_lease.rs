// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

//! MCP 限时限次细粒度 Full 授权租约（`#219-3`）。
//!
//! 将 `FullGrantLease` 挂在 `SessionTable` 内部而不改变 [`SessionInfo`] 的 IPC 序列化结构，
//! 保持 `SessionInfo.full_granted` 100% 向后兼容；支持 TTL 过期、调用次数上限、规范工具白名单与
//! `forbid_force` 护栏，并在过期或额度归零时自动撤销 `full_granted` 无感回落基础权限域。

use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

use super::format_insufficient_scope_message;
use super::session::{
    effective_scope_of, SessionRegistry, SessionScope, SessionTable, ToolNamingStyle,
};

/// 限时限次细粒度 Full 授权租约（`#219-3`）。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FullGrantLease {
    /// Unix 秒级 TTL 过期时间戳（`now_secs >= expires_at` 视为已过期）。
    pub expires_at: Option<u64>,
    /// 最大允许调用次数。
    pub max_calls: Option<u32>,
    /// 剩余允许调用次数（若授予时为 `None` 且 `max_calls` 有值，自动初始化为 `max_calls`）。
    pub remaining_calls: Option<u32>,
    /// 允许走 Full 授权的规范工具名白名单（如 `["draft.accept"]`；`None` 或空列表表示不限制）。
    pub tool_allowlist: Option<Vec<String>>,
    /// 为 `true` 时禁止 `args["force"] == true`，防止破坏性覆盖或强行跳过门禁。
    pub forbid_force: bool,
}

/// 限时限次 Full 授权租约校验与扣减结果（`#219-3`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScopedFullDecision {
    /// 无租约限制或通过全部租约约束并已扣减剩余次数。
    Allowed {
        /// 本次放行是否耗尽了最后 1 次额度（若是，已同步撤销 `full_granted` 与租约回落基础权限）。
        exhausted_after_call: bool,
        /// 扣减后剩余调用次数（若配置了次数限制）。
        remaining_calls: Option<u32>,
    },
    /// 租约已过期或额度已耗尽，已自动撤销 `full_granted` 与租约并回落至 `fallback_scope`。
    ExpiredOrExhausted {
        fallback_scope: SessionScope,
        reason: &'static str,
    },
    /// 当前调用的工具不在 `tool_allowlist` 白名单内（不撤销租约、不扣减次数）。
    ToolNotAllowed { allowlist: Vec<String> },
    /// 租约启用了 `forbid_force`，拒绝 `force: true`（不撤销租约、不扣减次数）。
    ForceForbidden,
}

impl SessionRegistry {
    /// 授予某会话限时限次细粒度 Full 授权（`#219-3`）。未知 id 返回 `false`。
    ///
    /// 若 `lease.remaining_calls` 为 `None` 且 `lease.max_calls` 有值，自动将 `remaining_calls`
    /// 初始化为 `lease.max_calls`。`SessionInfo.full_granted` 同步置为 `true` 以保持 100% 向后兼容。
    pub fn grant_full_scoped(&self, id: &str, mut lease: FullGrantLease) -> bool {
        let mut guard = self.lock();
        if !guard.entries.contains_key(id) {
            return false;
        }
        if lease.remaining_calls.is_none() {
            lease.remaining_calls = lease.max_calls;
        }
        if let Some(list) = lease.tool_allowlist.as_mut() {
            list.retain(|item| !item.trim().is_empty());
            for item in list.iter_mut() {
                let trimmed = item.trim();
                if trimmed.len() != item.len() {
                    *item = trimmed.to_string();
                }
            }
        }
        if let Some(session) = guard.entries.get_mut(id) {
            session.full_granted = true;
        }
        guard.full_leases.insert(id.to_string(), lease);
        true
    }

    /// 查询某会话当前持有的限时限次 Full 租约快照（无租约或未知会话返回 `None`）。
    pub fn inspect_full_lease(&self, id: &str) -> Option<FullGrantLease> {
        self.lock().full_leases.get(id).cloned()
    }

    /// 校验并消费某会话的限时限次 Full 授权租约（`#219-3`）。
    pub fn check_and_consume_scoped_full(
        &self,
        id: &str,
        canonical_tool: &str,
        effective_args: &Value,
    ) -> ScopedFullDecision {
        self.check_and_consume_scoped_full_at(id, canonical_tool, effective_args, now_secs())
    }

    /// 指定 Unix 秒级时间戳执行限时限次 Full 租约校验与扣减（便于单测确定性时钟验证）。
    pub fn check_and_consume_scoped_full_at(
        &self,
        id: &str,
        canonical_tool: &str,
        effective_args: &Value,
        now_unix_secs: u64,
    ) -> ScopedFullDecision {
        let mut guard = self.lock();
        let Some(lease_snapshot) = guard.full_leases.get(id).cloned() else {
            return ScopedFullDecision::Allowed {
                exhausted_after_call: false,
                remaining_calls: None,
            };
        };

        // 1. TTL 过期检查
        if lease_snapshot
            .expires_at
            .is_some_and(|exp| now_unix_secs >= exp)
        {
            guard.full_leases.remove(id);
            let fallback_scope = if let Some(session) = guard.entries.get_mut(id) {
                session.full_granted = false;
                effective_scope_of(session)
            } else {
                SessionScope::Project
            };
            return ScopedFullDecision::ExpiredOrExhausted {
                fallback_scope,
                reason: "ttl_expired",
            };
        }

        // 2. 剩余调用次数归零检查
        if lease_snapshot.remaining_calls == Some(0)
            || (lease_snapshot.remaining_calls.is_none() && lease_snapshot.max_calls == Some(0))
        {
            guard.full_leases.remove(id);
            let fallback_scope = if let Some(session) = guard.entries.get_mut(id) {
                session.full_granted = false;
                effective_scope_of(session)
            } else {
                SessionScope::Project
            };
            return ScopedFullDecision::ExpiredOrExhausted {
                fallback_scope,
                reason: "max_calls_exhausted",
            };
        }

        // 3. 工具白名单检查（未命中时不扣减次数、不撤销租约）
        if let Some(ref allowlist) = lease_snapshot.tool_allowlist {
            if !allowlist.is_empty() && !allowlist.iter().any(|t| t == canonical_tool) {
                return ScopedFullDecision::ToolNotAllowed {
                    allowlist: allowlist.clone(),
                };
            }
        }

        // 4. forbid_force 检查（未通过时不扣减次数、不撤销租约）
        if lease_snapshot.forbid_force
            && effective_args.get("force").and_then(Value::as_bool) == Some(true)
        {
            return ScopedFullDecision::ForceForbidden;
        }

        // 5. 通过检查：扣减 remaining_calls；归零时本次调用放行后立即自动撤销 full_granted 与租约
        let (exhausted_after_call, remaining_calls) = {
            let lease_mut = guard
                .full_leases
                .get_mut(id)
                .expect("lease existence checked above");
            if let Some(rem) = lease_mut.remaining_calls.as_mut() {
                *rem = rem.saturating_sub(1);
                let next = *rem;
                (next == 0, Some(next))
            } else {
                (false, None)
            }
        };
        if exhausted_after_call {
            guard.full_leases.remove(id);
            if let Some(session) = guard.entries.get_mut(id) {
                session.full_granted = false;
            }
        }
        ScopedFullDecision::Allowed {
            exhausted_after_call,
            remaining_calls,
        }
    }
}

/// 在 `handle_tools_call` 与 `tools.invoke` 共享的限时限次 Full 租约门控辅助函数。
pub(crate) fn enforce_scoped_full_lease(
    sessions: &SessionRegistry,
    session_id: Option<&str>,
    required: SessionScope,
    canonical_name: &str,
    display_name: &str,
    tool_naming: ToolNamingStyle,
    effective_args: &Value,
) -> Result<(), String> {
    if required != SessionScope::Full {
        return Ok(());
    }
    let Some(sid) = session_id else {
        return Ok(());
    };
    match sessions.check_and_consume_scoped_full(sid, canonical_name, effective_args) {
        ScopedFullDecision::Allowed {
            exhausted_after_call,
            remaining_calls,
        } => {
            if exhausted_after_call {
                log::info!(
                    "[mcp_server] scoped full lease exhausted after call tool={canonical_name} remaining={remaining_calls:?}"
                );
            }
            Ok(())
        }
        ScopedFullDecision::ExpiredOrExhausted {
            fallback_scope,
            reason,
        } => {
            let base = format_insufficient_scope_message(display_name, required, fallback_scope);
            Err(format!(
                "限时 Full 授权租约已失效（{reason}），会话已自动回落至 scope=\"{}\"。{base}",
                fallback_scope.as_str()
            ))
        }
        ScopedFullDecision::ToolNotAllowed { allowlist } => {
            let allowed_names: Vec<String> = allowlist
                .iter()
                .map(|t| tool_naming.format_tool_name(t))
                .collect();
            Err(format!(
                "权限不足：当前会话的限时 Full 授权租约仅允许白名单内工具 [{}]，禁止调用 {display_name}。",
                allowed_names.join(", ")
            ))
        }
        ScopedFullDecision::ForceForbidden => Err(format!(
            "权限不足：当前会话的限时 Full 授权租约启用了 forbid_force=true，禁止向 {display_name} 传递 `force: true`。"
        )),
    }
}

pub(super) fn prune_orphan_leases_locked(table: &mut SessionTable) {
    let entries = &table.entries;
    table.full_leases.retain(|id, _| entries.contains_key(id));
}

pub(super) fn expire_full_lease_if_needed_locked(
    table: &mut SessionTable,
    id: &str,
    now_unix_secs: u64,
) {
    let expired = table.full_leases.get(id).is_some_and(|lease| {
        lease.expires_at.is_some_and(|exp| now_unix_secs >= exp)
            || lease.remaining_calls == Some(0)
            || (lease.remaining_calls.is_none() && lease.max_calls == Some(0))
    });
    if expired {
        table.full_leases.remove(id);
        if let Some(session) = table.entries.get_mut(id) {
            session.full_granted = false;
        }
    }
}

pub(super) fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn issue_219_3_scoped_full_lease_ttl_expiry_and_auto_fallback() {
        let reg = SessionRegistry::new();
        let sid = reg.create_at(SessionScope::Project, 100_000);
        assert!(!reg.grant_full_scoped(
            "unknown-sid",
            FullGrantLease {
                expires_at: Some(200),
                max_calls: Some(5),
                remaining_calls: None,
                tool_allowlist: None,
                forbid_force: false,
            }
        ));

        assert!(reg.grant_full_scoped(
            &sid,
            FullGrantLease {
                expires_at: Some(1_000),
                max_calls: Some(5),
                remaining_calls: None,
                tool_allowlist: Some(vec!["draft.accept".to_string()]),
                forbid_force: true,
            }
        ));
        assert!(reg.has_full(&sid));
        let inspected = reg.inspect_full_lease(&sid).expect("lease present");
        assert_eq!(inspected.remaining_calls, Some(5));

        // 未过期时正常放行
        assert_eq!(
            reg.check_and_consume_scoped_full_at(
                &sid,
                "draft.accept",
                &serde_json::json!({ "draftId": "d1" }),
                999
            ),
            ScopedFullDecision::Allowed {
                exhausted_after_call: false,
                remaining_calls: Some(4),
            }
        );

        // 达到 expires_at 自动撤销 full_granted 与租约，回落 Project
        assert_eq!(
            reg.check_and_consume_scoped_full_at(
                &sid,
                "draft.accept",
                &serde_json::json!({ "draftId": "d1" }),
                1_000
            ),
            ScopedFullDecision::ExpiredOrExhausted {
                fallback_scope: SessionScope::Project,
                reason: "ttl_expired",
            }
        );
        assert!(!reg.has_full(&sid));
        assert_eq!(reg.inspect_full_lease(&sid), None);
        assert_eq!(reg.effective_scope(&sid), Some(SessionScope::Project));
    }

    #[test]
    fn issue_219_3_scoped_full_lease_max_calls_allowlist_forbid_force_and_revoke() {
        let reg = SessionRegistry::new();
        let sid = reg.create(SessionScope::Project);

        assert!(reg.grant_full_scoped(
            &sid,
            FullGrantLease {
                expires_at: None,
                max_calls: Some(2),
                remaining_calls: None,
                tool_allowlist: Some(vec!["draft.accept".to_string()]),
                forbid_force: true,
            }
        ));

        // 1) 白名单拦截：不扣减次数、不撤销租约
        assert_eq!(
            reg.check_and_consume_scoped_full_at(
                &sid,
                "snapshot.commit",
                &serde_json::json!({ "chapterNumber": 1 }),
                500
            ),
            ScopedFullDecision::ToolNotAllowed {
                allowlist: vec!["draft.accept".to_string()],
            }
        );
        assert_eq!(
            reg.inspect_full_lease(&sid).unwrap().remaining_calls,
            Some(2)
        );

        // 2) forbid_force 拦截：不扣减次数、不撤销租约
        assert_eq!(
            reg.check_and_consume_scoped_full_at(
                &sid,
                "draft.accept",
                &serde_json::json!({ "draftId": "d1", "force": true }),
                500
            ),
            ScopedFullDecision::ForceForbidden
        );
        assert_eq!(
            reg.inspect_full_lease(&sid).unwrap().remaining_calls,
            Some(2)
        );

        // 3) 正常调用第 1 次：remaining_calls 2 -> 1，保持授权
        assert_eq!(
            reg.check_and_consume_scoped_full_at(
                &sid,
                "draft.accept",
                &serde_json::json!({ "draftId": "d1", "force": false }),
                500
            ),
            ScopedFullDecision::Allowed {
                exhausted_after_call: false,
                remaining_calls: Some(1),
            }
        );
        assert!(reg.has_full(&sid));
        assert_eq!(
            reg.inspect_full_lease(&sid).unwrap().remaining_calls,
            Some(1)
        );

        // 4) 正常调用第 2 次：放行并在扣减归零后自动撤销 full_granted 与租约
        assert_eq!(
            reg.check_and_consume_scoped_full_at(
                &sid,
                "draft.accept",
                &serde_json::json!({ "draftId": "d2" }),
                501
            ),
            ScopedFullDecision::Allowed {
                exhausted_after_call: true,
                remaining_calls: Some(0),
            }
        );
        assert!(!reg.has_full(&sid));
        assert_eq!(reg.inspect_full_lease(&sid), None);
        assert_eq!(reg.effective_scope(&sid), Some(SessionScope::Project));

        // 5) revoke_full 同步清空租约
        assert!(reg.grant_full_scoped(
            &sid,
            FullGrantLease {
                expires_at: None,
                max_calls: Some(5),
                remaining_calls: Some(5),
                tool_allowlist: None,
                forbid_force: false,
            }
        ));
        assert!(reg.inspect_full_lease(&sid).is_some());
        assert!(reg.revoke_full(&sid));
        assert!(!reg.has_full(&sid));
        assert_eq!(reg.inspect_full_lease(&sid), None);
        assert_eq!(reg.effective_scope(&sid), Some(SessionScope::Project));

        // 6) 传统 grant_full 清除既有租约并恢复无限制语义
        assert!(reg.grant_full_scoped(
            &sid,
            FullGrantLease {
                expires_at: Some(9_999_999_999),
                max_calls: Some(1),
                remaining_calls: Some(1),
                tool_allowlist: Some(vec!["draft.accept".to_string()]),
                forbid_force: true,
            }
        ));
        assert!(reg.grant_full(&sid));
        assert!(reg.has_full(&sid));
        assert_eq!(reg.inspect_full_lease(&sid), None);
        assert_eq!(
            reg.check_and_consume_scoped_full_at(
                &sid,
                "snapshot.commit",
                &serde_json::json!({ "force": true }),
                502
            ),
            ScopedFullDecision::Allowed {
                exhausted_after_call: false,
                remaining_calls: None,
            }
        );
    }
}
