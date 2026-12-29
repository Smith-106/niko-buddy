use super::*;

fn serial() -> tokio::sync::MutexGuard<'static, ()> {
    gate_test_serial()
}

struct TempTree {
    root: PathBuf,
}

impl TempTree {
    fn new(tag: &str) -> TempTree {
        let mut root = std::env::temp_dir();
        let uniq = format!("nb-gate-{}-{}-{}", tag, std::process::id(), now_ms());
        root.push(uniq);
        std::fs::create_dir_all(root.join(".novel/audit")).expect("mkdir");
        TempTree { root }
    }

    fn path(&self, rel: &str) -> PathBuf {
        self.root.join(rel)
    }
}

impl Drop for TempTree {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn use_tree(tag: &str) -> TempTree {
    let t = TempTree::new(tag);
    set_gate_project_root(t.root.clone());
    __reset_state_for_test();
    t
}

#[test]
fn bracket_timeout_is_denied() {
    let _serial = serial();
    let _t = use_tree("timeout");
    let target = "output/irreversible-draft.bin";
    assert_eq!(
        classify_rebuild_class(target),
        RebuildClass::Irreversible,
        "fixture must be irreversible so the gate opens a bracket"
    );

    let first = gate_authorize("deleteFile", target, GateActor::Agent);
    assert_eq!(first.decision, Decision::RequireConfirm);
    let request_id = first.request_id.clone().expect("bracket request id");
    assert!(
        !first.may_proceed(),
        "a bracket must not authorize the side effect"
    );

    // 把请求推到窗口之外，模拟 120s 无响应。
    {
        let mut g = state().lock().unwrap();
        let p = g.pending.get_mut(&request_id).expect("pending");
        p.deadline_ms = now_ms().saturating_sub(1);
    }

    let late = resolve_impl(&request_id, Decision::Allowed, "too late");
    assert!(late.is_ok());
    assert_eq!(late.unwrap().decision, Decision::Denied);
    assert!(
        pending_impl().is_empty(),
        "timed-out bracket must be dropped"
    );
    assert_eq!(
        sweep_timeouts_impl(now_ms()).len(),
        0,
        "timeout must not be re-armed or retried"
    );
}

#[test]
fn cli_path_cannot_bypass() {
    let _serial = serial();
    for target in [
        ".novel/status.json",
        "QM/raw/notes.md",
        "canon/entities.json",
    ] {
        let out = gate_authorize("deleteFile", target, GateActor::Cli);
        assert_eq!(
            out.decision,
            Decision::Denied,
            "CLI must not bypass protected target {}",
            target
        );
        assert!(!out.may_proceed());
    }
    // 反斜杠与重复分隔符不得成为绕过路径。
    let sneaky = gate_authorize("deleteFile", "QM\\..\\QM/raw/notes.md", GateActor::Cli);
    assert_eq!(sneaky.decision, Decision::Denied);

    // 非保护区的 CLI 执行仍被记录为外部副作用，但不拦普通使用。
    let normal = gate_authorize("runCommand", "book/chapter-1.md", GateActor::Cli);
    assert!(
        normal.may_proceed(),
        "ordinary CLI execution must not regress"
    );
    assert!(normal
        .hit_criteria
        .iter()
        .any(|c| c == "external_side_effect"));
}

#[test]
fn loop_halts_without_auto_resume() {
    let _serial = serial();
    let t = use_tree("loop");
    let target = "output/tmp-draft.bin";

    for _ in 0..(LOOP_THRESHOLD - 1) {
        let out = gate_authorize("deleteFile", target, GateActor::Agent);
        assert_eq!(out.decision, Decision::RequireConfirm);
        let id = out.request_id.expect("request id");
        // 人工拒绝，避免 grant 掩盖循环信号。
        let _ = resolve_impl(&id, Decision::Denied, "no");
    }

    let halting = gate_authorize("deleteFile", target, GateActor::Agent);
    assert_eq!(halting.decision, Decision::Denied, "threshold must halt");
    assert!(loop_state_impl().halted);
    assert!(t.path(GATE_HALT_FILE).exists(), "halt must be persisted");

    // 熔断后连普通操作都被拒，且不会自我恢复。
    let after = gate_authorize("deleteFile", "book/ok.md", GateActor::Agent);
    assert_eq!(after.decision, Decision::Denied);

    // 进程重启（状态重建 + 从盘上恢复）不得自动放行。
    __reset_state_for_test();
    assert!(loop_state_impl().halted, "restart must not auto-resume");
    let post_restart = gate_authorize("deleteFile", "book/ok.md", GateActor::Agent);
    assert_eq!(post_restart.decision, Decision::Denied);

    // 仅人工 ResumeAfterHalt 解除。
    let halt_id = loop_state_impl().halt_request_id.expect("halt id");
    let resumed = resolve_impl(&halt_id, Decision::ResumeAfterHalt, "reviewed").expect("resume");
    assert_eq!(resumed.decision, Decision::ResumeAfterHalt);
    assert!(!loop_state_impl().halted);
    assert!(
        !t.path(GATE_HALT_FILE).exists(),
        "resume must clear the marker"
    );

    let cleared = gate_authorize("deleteFile", "book/ok.md", GateActor::Agent);
    assert_ne!(
        cleared.decision,
        Decision::Denied,
        "after a human resume the gate must evaluate normally"
    );
}

#[test]
fn rebuildable_targets_pass_and_are_audited() {
    let _serial = serial();
    let t = use_tree("rebuildable");
    let draft = gate_authorize(
        "deleteFile",
        ".novel/drafts/ch1/draft.json",
        GateActor::Agent,
    );
    assert_eq!(draft.decision, Decision::Allowed);
    assert_eq!(draft.class, RebuildClass::DerivedRebuildable);

    let derived = gate_authorize("deleteFolder", ".niko-buddy/lancedb", GateActor::Agent);
    assert_eq!(derived.decision, Decision::Allowed);
    assert_eq!(derived.class, RebuildClass::DerivedRebuildable);

    let log = std::fs::read_to_string(t.path(GATE_AUDIT_FILE)).expect("audit log");
    assert!(
        log.lines().count() >= 2,
        "allowed decisions must be audited"
    );
    assert!(log.contains("rebuildable"));
}

#[test]
fn non_destructive_write_to_truth_surface_needs_human() {
    let _serial = serial();
    let _t = use_tree("protected-write");

    // 真源面的**非破坏性**写入：Agent/CLI/External 必须人工确认，不得静默落地。
    // （每个 actor 用不同目标，避开同指纹的循环计数互扰。）
    for (i, actor) in [GateActor::Agent, GateActor::Cli, GateActor::External]
        .into_iter()
        .enumerate()
    {
        let target = format!("QM/memory/remote-{i}.md");
        let out = gate_authorize("writeFile", &target, actor);
        assert_eq!(
            out.decision,
            Decision::RequireConfirm,
            "{actor:?} 写真源面必须人工确认，实际 {:?}（{}）",
            out.decision,
            out.reason
        );
        assert!(!out.may_proceed(), "确认前不得放行副作用");
        let id = out.request_id.expect("应产出确认请求");
        let resolved = resolve_impl(&id, Decision::Denied, "no").expect("resolve");
        assert_eq!(resolved.decision, Decision::Denied);
    }

    // 人类主体写同一面：允许（用户显式编辑 canon/QM 是正当路径）。
    let human = gate_authorize("writeFile", "QM/memory/human.md", GateActor::User);
    assert_eq!(human.decision, Decision::Allowed, "人类编辑真源面不得被拦");

    // 非保护区写入不得回归。
    let normal = gate_authorize("writeFile", "book/chapter-2.md", GateActor::Agent);
    assert_eq!(normal.decision, Decision::Allowed);

    // 保护区的破坏性操作仍是硬拒（任何 actor）。
    let destructive = gate_authorize("deleteFile", "QM/memory/remote-0.md", GateActor::User);
    assert_eq!(destructive.decision, Decision::Denied);

    // 反复尝试静默写真源面属循环信号：同指纹达阈值即熔断。
    // 门的熔断态是**进程级单例**且会落盘，所以本用例结束前必须由人工解除，
    // 否则会污染同进程其他用例（同 `loop_halts_without_auto_resume` 的收尾纪律）。
    let loop_target = "QM/memory/loop.md";
    let mut halted = false;
    for _ in 0..LOOP_THRESHOLD {
        let out = gate_authorize("writeFile", loop_target, GateActor::External);
        if out.decision == Decision::Denied {
            assert!(
                out.reason.contains("loop"),
                "阈值内应为确认请求，超出后应为熔断：{}",
                out.reason
            );
            halted = true;
            break;
        }
        let id = out.request_id.expect("request id");
        let _ = resolve_impl(&id, Decision::Denied, "no");
    }
    assert!(halted, "重复静默写真源面必须在阈值内触发熔断");
    assert!(loop_state_impl().halted);

    let halt_id = loop_state_impl().halt_request_id.expect("halt id");
    assert_eq!(
        resolve_impl(&halt_id, Decision::ResumeAfterHalt, "test cleanup")
            .expect("resume")
            .decision,
        Decision::ResumeAfterHalt
    );
    assert!(
        !loop_state_impl().halted,
        "本用例必须清理熔断态，避免污染同进程其他用例"
    );
}

#[test]
fn granted_retries_do_not_trip_the_loop_breaker() {
    let _serial = serial();
    let _t = use_tree("grant-loop");
    let target = "output/irreversible-draft.bin";

    let first = gate_authorize("deleteFile", target, GateActor::Agent);
    assert_eq!(first.decision, Decision::RequireConfirm);
    let id = first.request_id.clone().expect("request id");
    assert_eq!(
        resolve_impl(&id, Decision::Allowed, "user confirmed")
            .expect("resolve")
            .decision,
        Decision::Allowed
    );

    // 已授权的重试反复发生不得触发熔断——多文件批量会逐个确认并反复重跑整批。
    for round in 0..(LOOP_THRESHOLD + 2) {
        let retry = gate_authorize("deleteFile", target, GateActor::Agent);
        assert_eq!(
            retry.decision,
            Decision::Allowed,
            "第 {round} 次已授权重试被拦：{}",
            retry.reason
        );
        assert!(retry.reason.contains("grant"));
        assert!(!loop_state_impl().halted, "已授权重试不得把门停在熔断态");
    }

    // 但“未获授权”的反复尝试仍必须熔断（安全检查未被削弱）。
    let other = "output/irreversible-draft-2.bin";
    for _ in 0..(LOOP_THRESHOLD - 1) {
        let out = gate_authorize("deleteFile", other, GateActor::Agent);
        assert_eq!(out.decision, Decision::RequireConfirm);
        let id = out.request_id.expect("request id");
        let _ = resolve_impl(&id, Decision::Denied, "no");
    }
    let halting = gate_authorize("deleteFile", other, GateActor::Agent);
    assert_eq!(halting.decision, Decision::Denied, "未授权反复尝试仍须熔断");
    assert!(loop_state_impl().halted);

    // 收尾：解除熔断，避免污染同进程其他用例。
    let halt_id = loop_state_impl().halt_request_id.expect("halt id");
    assert_eq!(
        resolve_impl(&halt_id, Decision::ResumeAfterHalt, "test cleanup")
            .expect("resume")
            .decision,
        Decision::ResumeAfterHalt
    );
    assert!(!loop_state_impl().halted);
}

#[test]
fn non_destructive_ops_are_not_gated() {
    let _serial = serial();
    let _t = use_tree("nondestructive");
    let out = gate_authorize("writeFile", "book/chapter-1.md", GateActor::Agent);
    assert_eq!(out.decision, Decision::Allowed);
    assert!(out.hit_criteria.is_empty() || !out.hit_criteria.iter().any(|c| c == "destructive_op"));
}

#[test]
fn confirm_grant_lets_the_retry_through_once() {
    let _serial = serial();
    let _t = use_tree("grant");
    let target = "output/irreversible-draft.bin";
    let first = gate_authorize("deleteFile", target, GateActor::Agent);
    assert_eq!(first.decision, Decision::RequireConfirm);

    let id = first.request_id.clone().expect("request id");
    let resolved = resolve_impl(&id, Decision::Allowed, "user confirmed").expect("resolve");
    assert_eq!(resolved.decision, Decision::Allowed);

    let retry = gate_authorize("deleteFile", target, GateActor::Agent);
    assert_eq!(retry.decision, Decision::Allowed);
    assert!(retry.reason.contains("grant"));
}

/// ISS-20261029-005：本地 CLI 的门控键按请求区分。连续的不同请求不得触发熔断，
/// 也不得连带拒绝无关写入；完全相同的请求重复仍按原阈值熔断。
#[test]
fn distinct_cli_requests_do_not_trip_loop_breaker() {
    use crate::commands::local_cli_config::cli_gate_target;
    let _serial = serial();
    let _t = use_tree("cli-req");
    // 目标是固定标签，不含带用户名的绝对路径，不会命中受保护区子串判定。
    let probe = cli_gate_target("claude", "m", &[b"x"]);
    assert!(!protected_prefix(&probe), "{probe}");
    assert!(!is_protected_target(&probe), "{probe}");

    for i in 0..(LOOP_THRESHOLD * 2) {
        let prompt = format!("chapter review dimension {i}");
        let target = cli_gate_target("claude", "m", &[prompt.as_bytes()]);
        let out = gate_authorize("runCommand", &target, GateActor::Cli);
        assert!(
            out.may_proceed(),
            "distinct request {i} must proceed: {}",
            out.reason
        );
    }
    let write = gate_authorize("writeFile", "book/chapter-9.md", GateActor::User);
    assert!(
        write.may_proceed(),
        "unrelated user write must stay allowed"
    );

    let same = cli_gate_target("claude", "m", &[b"same prompt"]);
    for _ in 0..(LOOP_THRESHOLD - 1) {
        assert!(gate_authorize("runCommand", &same, GateActor::Cli).may_proceed());
    }
    let halting = gate_authorize("runCommand", &same, GateActor::Cli);
    assert_eq!(halting.decision, Decision::Denied);
    assert!(
        halting.reason.contains("loop threshold"),
        "{}",
        halting.reason
    );

    // 熔断态是进程级全局状态；不清理会让同进程后续用例（batch_replace、
    // snapshot_timemachine、mcp_remote 等）随执行顺序偶发失败。
    let halt_id = loop_state_impl().halt_request_id.expect("halt id");
    resolve_impl(&halt_id, Decision::ResumeAfterHalt, "test cleanup").expect("resume");
    assert!(
        !loop_state_impl().halted,
        "本用例必须清理熔断态，避免污染同进程其他用例"
    );
}

#[test]
fn protected_targets_are_case_insensitive_and_match_truth_surface() {
    let _serial = serial();
    let _t = use_tree("case-insensitive");

    for target in [
        ".novel/STATUS.JSON",
        ".NOVEL/Schema.MD",
        "qm/raw/a.md",
        "qm",
        "QM",
        "CANON",
        "Canon/entities.json",
        r"C:\proj\.NOVEL\STATUS.JSON",
        r"C:\proj\qm\raw\a.md",
        r"C:\proj\CANON\ch-01.md",
    ] {
        assert!(
            is_protected_target(target),
            "保护路径变体必须命中保护判定：{target}"
        );
        assert_eq!(
            classify_rebuild_class(target),
            RebuildClass::Irreversible,
            "保护路径变体必须为 Irreversible：{target}"
        );
        let del = gate_authorize("deleteFile", target, GateActor::Agent);
        assert_eq!(
            del.decision,
            Decision::Denied,
            "保护路径变体的破坏性操作必须硬拒绝：{target}"
        );
        let write_classified = classify_impl("writeFile", target, GateActor::Agent);
        assert_eq!(
            write_classified.decision,
            Decision::RequireConfirm,
            "非人类写保护路径变体必须要求人工确认：{target}"
        );
    }

    // 不得误报包含相似子串的非保护路径。
    for safe in [
        "book/my-canon-notes.md",
        ".novel/drafts/status.json",
        "book/qm-notes/chapter-1.md",
        "book/schema.md",
    ] {
        assert!(
            !is_protected_target(safe),
            "非保护路径不应误报受保护：{safe}"
        );
        let write_classified = classify_impl("writeFile", safe, GateActor::Agent);
        assert_eq!(
            write_classified.decision,
            Decision::Allowed,
            "非保护路径的常规写入不应被误拦：{safe}"
        );
    }
    assert_eq!(
        classify_rebuild_class(".novel/drafts/status.json"),
        RebuildClass::DerivedRebuildable
    );
}

#[test]
fn protected_targets_catch_traversal_and_keep_parent_dir_conservative() {
    let _serial = serial();
    let _t = use_tree("traversal");

    for sneaky in [
        ".novel/drafts/../status.json",
        r".novel\drafts\..\STATUS.JSON",
        "book/../qm/raw/a.md",
        "QM/../book/ok.md",
        "foo/bar/../../CANON/ch.md",
        ".novel/./SCHEMA.MD",
    ] {
        assert!(
            is_protected_target(sneaky),
            "穿越变体必须命中保护判定：{sneaky}"
        );
        assert_eq!(
            classify_rebuild_class(sneaky),
            RebuildClass::Irreversible,
            "穿越变体必须判为 Irreversible：{sneaky}"
        );
        let del = gate_authorize("deleteFile", sneaky, GateActor::Cli);
        assert_eq!(
            del.decision,
            Decision::Denied,
            "穿越变体的删除操作必须硬拒绝：{sneaky}"
        );
    }

    // 含 `..` 的非保护路径仍保守判为 Irreversible，禁止被归类为可重建而跳过确认。
    assert_eq!(
        classify_rebuild_class(".novel/snapshots/../other.md"),
        RebuildClass::Irreversible
    );
    assert_eq!(
        classify_rebuild_class("backups/../book/chapter-1.md"),
        RebuildClass::Irreversible
    );
    // 目录本体 `.novel` 包含 status.json/schema.md，不得归类为可重建。
    assert_eq!(classify_rebuild_class(".novel"), RebuildClass::Irreversible);
}

#[test]
fn fingerprint_normalizes_op_case_and_windows_target_case() {
    assert_eq!(
        fingerprint("deleteFile", "output/a.bin"),
        fingerprint("DELETEFILE", "output/a.bin")
    );
    #[cfg(windows)]
    {
        assert_eq!(
            fingerprint("deleteFile", r"C:\Proj\Output\A.BIN"),
            fingerprint("DELETEFILE", "c:/proj/output/a.bin")
        );
        assert_eq!(
            relative_to_root(Some(std::path::Path::new(r"C:\Proj")), r"c:\proj\book\a.md"),
            "book/a.md"
        );
        assert!(is_protected_target(r"C:\proj\.novel\status.json::$DATA"));
        assert!(is_protected_target(r".novel\STATUS.JSON."));
        assert!(is_protected_target(r"qm \raw\notes.md"));
    }
}

#[test]
fn resource_dir_hint_does_not_overwrite_gate_project_root() {
    let _serial = serial();
    let project = use_tree("resource-hint-proj");
    let resource = TempTree::new("resource-hint-res");

    crate::commands::fs_pdf::set_resource_dir_hint(resource.root.clone());

    {
        let g = state().lock().unwrap();
        assert_eq!(
            g.root.as_deref(),
            Some(project.root.as_path()),
            "set_resource_dir_hint 不得改写确认门的项目根"
        );
    }

    let out = gate_authorize("writeFile", "book/ch-1.md", GateActor::Agent);
    assert_eq!(out.decision, Decision::Allowed);
    assert!(
        project.path(GATE_AUDIT_FILE).is_file(),
        "审计日志仍应写入真实项目根"
    );
    assert!(
        !resource.path(GATE_AUDIT_FILE).exists(),
        "审计日志不得落盘到资源目录"
    );
}

#[test]
fn create_project_impl_binds_real_project_root() {
    let _serial = serial();
    let _old = use_tree("before-create-proj");
    let parent = TempTree::new("create-proj-parent");

    let created = crate::commands::project::create_project_impl(
        "bound-novel".to_string(),
        parent.root.to_string_lossy().to_string(),
    )
    .expect("create_project_impl 应成功");
    assert_eq!(created.name, "bound-novel");

    let created_root = parent.root.join("bound-novel");
    let expected_root =
        std::fs::canonicalize(&created_root).unwrap_or_else(|_| created_root.clone());
    {
        let g = state().lock().unwrap();
        assert_eq!(
            g.root.as_deref(),
            Some(expected_root.as_path()),
            "create_project_impl 必须将确认门绑定到新建项目的规范化根路径"
        );
    }

    let draft_abs = expected_root
        .join(".novel")
        .join("drafts")
        .join("ch1")
        .join("draft.json");
    let out = gate_authorize("deleteFile", &draft_abs.to_string_lossy(), GateActor::Agent);
    assert_eq!(out.class, RebuildClass::DerivedRebuildable);
    assert_eq!(out.decision, Decision::Allowed);
    assert!(
        created_root
            .join(".novel")
            .join("audit")
            .join("gate-audit.jsonl")
            .is_file(),
        "绑定后的审计日志应落盘到新建项目根下"
    );
}

#[test]
fn switching_project_root_clears_stale_grants_and_hydrates_new_disk_halt() {
    let _serial = serial();
    let _tree_a = use_tree("switch-root-a");

    // 项目 A：建立人工 grant、挂起 pending，并触发熔断。
    let grant_target = "output/secret-a.bin";
    let first = gate_authorize("deleteFile", grant_target, GateActor::Agent);
    assert_eq!(first.decision, Decision::RequireConfirm);
    let grant_req_id = first.request_id.expect("grant request id");
    assert_eq!(
        resolve_impl(&grant_req_id, Decision::Allowed, "ok")
            .expect("resolve grant")
            .decision,
        Decision::Allowed
    );
    let granted = gate_authorize("deleteFile", grant_target, GateActor::Agent);
    assert_eq!(granted.decision, Decision::Allowed);
    assert!(granted.reason.contains("grant"));

    let pending_req = gate_authorize("deleteFile", "output/pending-a.bin", GateActor::Agent);
    assert_eq!(pending_req.decision, Decision::RequireConfirm);
    assert!(!pending_impl().is_empty());

    let loop_target = "output/loop-a.bin";
    for _ in 0..(LOOP_THRESHOLD - 1) {
        let out = gate_authorize("deleteFile", loop_target, GateActor::Agent);
        assert_eq!(out.decision, Decision::RequireConfirm);
        let id = out.request_id.expect("loop req id");
        let _ = resolve_impl(&id, Decision::Denied, "no");
    }
    let halted = gate_authorize("deleteFile", loop_target, GateActor::Agent);
    assert_eq!(halted.decision, Decision::Denied);
    assert!(loop_state_impl().halted);

    // 切到干净项目 B：旧 grant / pending / halt 必须全部清空，不得跨项目泄漏。
    let tree_b = TempTree::new("switch-root-b");
    set_gate_project_root(tree_b.root.clone());
    assert!(!loop_state_impl().halted, "切根后旧项目熔断态不得残留");
    assert!(pending_impl().is_empty(), "切根后旧项目待确认队列必须清空");
    let after_switch = gate_authorize("deleteFile", grant_target, GateActor::Agent);
    assert_eq!(
        after_switch.decision,
        Decision::RequireConfirm,
        "项目 A 的 grant 不得泄漏到项目 B"
    );

    // 切到盘上已有熔断标记的项目 C：必须立即加载项目 C 的盘上 halt。
    let tree_c = TempTree::new("switch-root-c");
    let disk_halt = HaltRecord {
        fingerprint: "deletefile|output/c-loop.bin".to_string(),
        request_id: "halt-disk-c".to_string(),
        count: LOOP_THRESHOLD,
        ts: now_ms(),
        reason: "persisted halt on project C".to_string(),
    };
    std::fs::write(
        halt_path(&tree_c.root),
        serde_json::to_string(&disk_halt).expect("serialize halt"),
    )
    .expect("write project C halt");

    set_gate_project_root(tree_c.root.clone());
    let state_c = loop_state_impl();
    assert!(state_c.halted, "切到项目 C 后应立即加载其盘上熔断态");
    assert_eq!(state_c.halt_request_id.as_deref(), Some("halt-disk-c"));
    let blocked = gate_authorize("deleteFile", "book/ok.md", GateActor::Agent);
    assert_eq!(blocked.decision, Decision::Denied);

    // 收尾清理熔断态，避免影响同进程后续用例。
    resolve_impl("halt-disk-c", Decision::ResumeAfterHalt, "test cleanup").expect("resume C");
    assert!(!loop_state_impl().halted);
}

#[test]
fn bare_protected_roots_denied_and_agent_run_command_requires_confirm() {
    let _serial = serial();
    let _t = use_tree("bare-protected-roots");

    for target in ["QM", "qm", "Qm", "canon", "CANON", "Canon"] {
        for op in ["deleteFolder", "deleteFile", "runCommand"] {
            for actor in [
                GateActor::Agent,
                GateActor::Cli,
                GateActor::User,
                GateActor::External,
            ] {
                let out = gate_authorize(op, target, actor);
                assert_eq!(
                    out.decision,
                    Decision::Denied,
                    "无尾斜杠保护根与大小写变体必须硬拒绝：op={op} target={target} actor={actor:?}"
                );
                assert!(!out.may_proceed());
            }
        }
    }

    // 收紧策略：非 CLI actor 发起 runCommand 指向不可重建目标须走人工确认，CLI 仍放行。
    let agent_cmd = gate_authorize("runCommand", "book/chapter-1.md", GateActor::Agent);
    assert_eq!(agent_cmd.decision, Decision::RequireConfirm);
    let cli_cmd = gate_authorize("runCommand", "book/chapter-2.md", GateActor::Cli);
    assert_eq!(cli_cmd.decision, Decision::Allowed);
}

#[test]
fn rollback_tickets_evict_earliest_expire_and_clear_on_root_switch() {
    let _serial = serial();
    let _tree_a = use_tree("rollback-tickets-a");
    let digest = [0x42u8; 32];

    // 装满容量上限，并人为将 k-000 设为最早过期项。
    for i in 0..MAX_ROLLBACK_TICKETS {
        register_creation_rollback_ticket(&format!("k-{i:03}"), digest);
    }
    {
        let mut g = state().lock().unwrap();
        assert_eq!(g.rollback_tickets.len(), MAX_ROLLBACK_TICKETS);
        let oldest = g.rollback_tickets.get_mut("k-000").expect("k-000 present");
        oldest.expires_at_ms = now_ms().saturating_add(1_000);
    }

    // 第 65 条写入必须淘汰最早过期的 k-000。
    register_creation_rollback_ticket("k-extra", digest);
    {
        let g = state().lock().unwrap();
        assert_eq!(g.rollback_tickets.len(), MAX_ROLLBACK_TICKETS);
        assert!(!g.rollback_tickets.contains_key("k-000"));
        assert!(g.rollback_tickets.contains_key("k-extra"));
    }

    // 过期票据不得放行，必须回落至标准硬拒。
    {
        let mut g = state().lock().unwrap();
        let extra = g
            .rollback_tickets
            .get_mut("k-extra")
            .expect("k-extra present");
        extra.expires_at_ms = now_ms().saturating_sub(1);
    }
    let expired = gate_authorize_rollback_delete("QM/chapters/ch.md", "k-extra", &digest);
    assert_eq!(expired.decision, Decision::Denied);

    // 切根必须清空所有未消费回滚票据。
    register_creation_rollback_ticket("k-switch", digest);
    let tree_b = TempTree::new("rollback-tickets-b");
    set_gate_project_root(tree_b.root.clone());
    let after_switch = gate_authorize_rollback_delete("QM/chapters/ch.md", "k-switch", &digest);
    assert_eq!(after_switch.decision, Decision::Denied);
}

#[test]
fn snapshots_and_audit_surfaces_are_irreversible_and_audit_is_denied_for_non_human() {
    let _serial = serial();
    let _t = use_tree("r2-s07-audit-snapshots");

    // .novel/snapshots/* 归为 Irreversible，破坏性操作须人工确认，不得静默放行。
    for snap_target in [
        ".novel/snapshots/ch1/body.md",
        r".NOVEL\SNAPSHOTS\s1\status.json",
        ".novel/drafts/../snapshots/s1/body.md",
    ] {
        assert_eq!(
            classify_rebuild_class(snap_target),
            RebuildClass::Irreversible,
            "快照目录必须判为不可重建：{snap_target}"
        );
        let out = gate_authorize("deleteFile", snap_target, GateActor::Agent);
        assert_eq!(
            out.decision,
            Decision::RequireConfirm,
            "Agent 删除快照必须要求确认：{snap_target}"
        );
        assert!(!out.may_proceed());
    }

    // .novel/audit/* 归为 Irreversible，且对非 User 的任何写入或删除操作一律硬拒绝。
    for audit_target in [
        ".novel/audit/gate-halt.json",
        ".novel/audit/gate-audit.jsonl",
        ".novel/drafts/../audit/gate-halt.json",
        ".novel/AUDIT/gate-halt.json.",
        ".novel/audit/gate-halt.json::$DATA",
    ] {
        assert_eq!(
            classify_rebuild_class(audit_target),
            RebuildClass::Irreversible,
            "审计目录必须判为不可重建：{audit_target}"
        );
        for actor in [GateActor::Agent, GateActor::Cli, GateActor::External] {
            for op in ["deleteFile", "writeFile"] {
                let classified = classify_impl(op, audit_target, actor);
                assert_eq!(
                    classified.decision,
                    Decision::Denied,
                    "非人类对审计面的 {op} 分类必须硬拒绝：actor={actor:?} target={audit_target}"
                );
                let out = gate_authorize(op, audit_target, actor);
                assert_eq!(
                    out.decision,
                    Decision::Denied,
                    "非人类对审计面的 {op} 必须硬拒绝：actor={actor:?} target={audit_target}"
                );
                assert!(!out.may_proceed());
            }
        }
    }
}

#[test]
fn fingerprint_folds_traversal_dots_and_ads_to_prevent_loop_bypass() {
    let _serial = serial();
    let _t = use_tree("r2-s07-fingerprint");

    let base = fingerprint("deleteFile", "book/c1.md");
    for variant in [
        "book/./c1.md",
        "book/sub/../c1.md",
        "book/c1.md.",
        "book/c1.md::$DATA",
        r"BOOK\sub\..\c1.md",
        "book//./c1.md ",
    ] {
        assert_eq!(
            fingerprint("deleteFile", variant),
            base,
            "路径变体应折叠为同一指纹：{variant}"
        );
    }

    // 交替使用等价路径变体仍必须在第 3 次触发循环熔断。
    let first = gate_authorize("deleteFile", "book/./c1.md", GateActor::Agent);
    assert_eq!(first.decision, Decision::RequireConfirm);
    let second = gate_authorize("deleteFile", "book/sub/../c1.md", GateActor::Agent);
    assert_eq!(second.decision, Decision::RequireConfirm);
    let third = gate_authorize("deleteFile", "book/c1.md::$DATA", GateActor::Agent);
    assert_eq!(third.decision, Decision::Denied);
    assert!(
        loop_state_impl().halted,
        "等价路径变体不得绕过 3 次循环熔断"
    );

    // 清理全局熔断态，避免影响同进程其他测试。
    let halt_id = loop_state_impl().halt_request_id.expect("halt id");
    resolve_impl(&halt_id, Decision::ResumeAfterHalt, "test cleanup").expect("resume");
    assert!(!loop_state_impl().halted);
}

#[test]
fn path_guard_primitives_validate_segments_and_reject_symlinks() {
    use crate::agent_gate_policy::{assert_no_symlink_in_ancestors, validate_safe_single_segment};

    assert_eq!(
        validate_safe_single_segment("chapter-01_v2.md", "id").unwrap(),
        "chapter-01_v2.md"
    );
    assert_eq!(
        validate_safe_single_segment("1.2.3", "version").unwrap(),
        "1.2.3"
    );
    for bad in [
        "",
        "   ",
        " lead",
        "trail ",
        ".",
        "..",
        "a/b",
        r"a\b",
        "bad\0name",
        "bad\nname",
        "a<b",
        "a:b",
        "a|b",
        "a?b",
        "a*b",
        "trailing.",
        "CON",
        "con.txt",
        "PRN.md",
        "aux",
        "NUL.zip",
        "COM1",
        "com9.json",
        "LPT1",
        "lpt9.md",
    ] {
        assert!(
            validate_safe_single_segment(bad, "seg").is_err(),
            "非法单段名必须拒绝：{bad:?}"
        );
    }

    let tree = TempTree::new("guard-ancestors");
    let sub = tree.root.join("safe").join("nested.txt");
    assert!(assert_no_symlink_in_ancestors(&tree.root, &sub).is_ok());
    assert!(assert_no_symlink_in_ancestors(&tree.root, &tree.root.join("../escape")).is_err());
}

#[test]
fn gate_test_serial_sync_and_async_are_mutually_exclusive() {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    // 方向 1：同步锁持有期间，异步 gate_test_serial_async().await 必须阻塞且零重叠。
    let in_critical = Arc::new(AtomicBool::new(false));
    let async_entered = Arc::new(AtomicBool::new(false));
    let overlap = Arc::new(AtomicBool::new(false));

    let sync_guard = gate_test_serial();
    in_critical.store(true, Ordering::SeqCst);

    let in_c = Arc::clone(&in_critical);
    let entered_c = Arc::clone(&async_entered);
    let overlap_c = Arc::clone(&overlap);
    let handle = std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build current_thread runtime");
        rt.block_on(async move {
            let _async_guard = gate_test_serial_async().await;
            if in_c.swap(true, Ordering::SeqCst) {
                overlap_c.store(true, Ordering::SeqCst);
            }
            entered_c.store(true, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(15)).await;
            in_c.store(false, Ordering::SeqCst);
        });
    });

    std::thread::sleep(Duration::from_millis(30));
    assert!(
        !async_entered.load(Ordering::SeqCst),
        "async waiter must stay blocked while sync gate_test_serial guard is held"
    );
    in_critical.store(false, Ordering::SeqCst);
    drop(sync_guard);

    handle.join().expect("async thread should finish");
    assert!(async_entered.load(Ordering::SeqCst));
    assert!(
        !overlap.load(Ordering::SeqCst),
        "sync and async gate_test_serial guards must never overlap"
    );

    // 方向 2：异步锁跨 .await 持有期间，同步 gate_test_serial() 必须阻塞直至释放。
    let async_active = Arc::new(AtomicBool::new(false));
    let async_started = Arc::new(AtomicBool::new(false));
    let active_c = Arc::clone(&async_active);
    let started_c = Arc::clone(&async_started);
    let handle2 = std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build current_thread runtime");
        rt.block_on(async move {
            let _async_guard = gate_test_serial_async().await;
            active_c.store(true, Ordering::SeqCst);
            started_c.store(true, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(35)).await;
            active_c.store(false, Ordering::SeqCst);
        });
    });

    while !async_started.load(Ordering::SeqCst) {
        std::thread::sleep(Duration::from_millis(2));
    }
    let sync_guard2 = gate_test_serial();
    assert!(
        !async_active.load(Ordering::SeqCst),
        "sync gate_test_serial must not acquire lock while async guard is still active"
    );
    drop(sync_guard2);
    handle2.join().expect("second async thread should finish");
}

#[test]
fn clean_halt_probe_cache_populates_and_invalidates_on_root_switch_and_async_allowed_audit_flushes()
{
    let _serial = serial();
    struct RestoreAutoFlush;
    impl Drop for RestoreAutoFlush {
        fn drop(&mut self) {
            crate::agent_gate_policy::set_test_auto_flush_allowed_audit(true);
        }
    }

    let tree_a = TempTree::new("halt-cache-a");
    let tree_b = TempTree::new("halt-cache-b");
    set_gate_project_root(tree_a.root.clone());
    let epoch_a = HALT_EPOCH.load(Ordering::Acquire);
    assert!(
        has_fresh_clean_halt_probe(&tree_a.root, epoch_a),
        "切到无熔断项目根后应写入非熔断探针缓存"
    );

    // 关闭测试自动刷盘，验证后台有界写线程批量写入 Allowed 审计并在 flush_gate_audit 后可见。
    crate::agent_gate_policy::set_test_auto_flush_allowed_audit(false);
    let _restore = RestoreAutoFlush;
    for i in 0..4 {
        let out = gate_authorize("writeFile", &format!("notes/ch-{i}.md"), GateActor::Agent);
        assert!(out.may_proceed());
    }
    flush_gate_audit();
    let audit_raw = std::fs::read_to_string(tree_a.root.join(GATE_AUDIT_FILE))
        .expect("flushed allowed audit log must exist");
    let lines: Vec<&str> = audit_raw.lines().collect();
    assert_eq!(lines.len(), 4, "4 条 Allowed 审计应全部由后台写线程刷盘");

    // 在项目 B 预先写入熔断文件，切换项目根时必须同步读盘并使非熔断缓存失效。
    std::fs::create_dir_all(audit_dir_path(&tree_b.root)).unwrap();
    let halt_b = HaltRecord {
        fingerprint: "deletefile|b.md".to_string(),
        request_id: "halt-cache-b".to_string(),
        count: LOOP_THRESHOLD,
        ts: now_ms(),
        reason: "pre-existing halt".to_string(),
    };
    std::fs::write(
        halt_path(&tree_b.root),
        serde_json::to_string(&halt_b).unwrap(),
    )
    .unwrap();

    set_gate_project_root(tree_b.root.clone());
    let epoch_b = HALT_EPOCH.load(Ordering::Acquire);
    assert!(!has_fresh_clean_halt_probe(&tree_b.root, epoch_b));
    assert!(loop_state_impl().halted);
    resolve_impl("halt-cache-b", Decision::ResumeAfterHalt, "test cleanup").unwrap();
}

#[test]
fn strict_halt_probe_detects_external_halt_within_clean_ttl_for_high_risk_calls() {
    let _serial = serial();
    let tree = use_tree("rev003-strict-probe");
    let epoch = HALT_EPOCH.load(Ordering::Acquire);
    record_clean_halt_probe(tree.root.clone(), epoch);
    assert!(has_fresh_clean_halt_probe(&tree.root, epoch));

    let write_external_halt = |req_id: &str| {
        let rec = HaltRecord {
            fingerprint: "deletefile|external.md".to_string(),
            request_id: req_id.to_string(),
            count: LOOP_THRESHOLD,
            ts: now_ms(),
            reason: "externally written halt".to_string(),
        };
        std::fs::write(halt_path(&tree.root), serde_json::to_string(&rec).unwrap()).unwrap();
    };

    // 1) loop_state_impl 在 <2s 干净缓存窗口内必须立即发现外部写入的 gate-halt.json。
    write_external_halt("halt-ext-loop");
    let st = loop_state_impl();
    assert!(
        st.halted,
        "loop_state_impl 必须绕过 2s TTL 立即发现外部熔断"
    );
    assert_eq!(st.halt_request_id.as_deref(), Some("halt-ext-loop"));
    resolve_impl("halt-ext-loop", Decision::ResumeAfterHalt, "cleanup").unwrap();

    // 2) 破坏性操作在 <2s 干净缓存窗口内必须立即阻断。
    let epoch = HALT_EPOCH.load(Ordering::Acquire);
    record_clean_halt_probe(tree.root.clone(), epoch);
    write_external_halt("halt-ext-destructive");
    let destructive = gate_authorize("deleteFile", "notes/a.md", GateActor::Agent);
    assert_eq!(destructive.decision, Decision::Denied);
    assert_eq!(
        destructive.request_id.as_deref(),
        Some("halt-ext-destructive")
    );
    resolve_impl("halt-ext-destructive", Decision::ResumeAfterHalt, "cleanup").unwrap();

    // 3) 受保护区写入在 <2s 干净缓存窗口内也必须绕过 TTL 立即发现损坏/外部熔断文件。
    let epoch = HALT_EPOCH.load(Ordering::Acquire);
    record_clean_halt_probe(tree.root.clone(), epoch);
    std::fs::write(halt_path(&tree.root), "{corrupt-json").unwrap();
    let protected_write = gate_authorize("writeFile", "QM/chapters/ch-1.md", GateActor::User);
    assert_eq!(protected_write.decision, Decision::Denied);
    assert_eq!(
        protected_write.request_id.as_deref(),
        Some("halt-disk-corrupt")
    );
    resolve_impl("halt-disk-corrupt", Decision::ResumeAfterHalt, "cleanup").unwrap();

    // 4) gate_authorize_rollback_delete 即使持有有效回滚凭据也必须在 <2s 内立即拦截外部熔断。
    let digest = [0x5Au8; 32];
    register_creation_rollback_ticket("rev003-rb-key", digest);
    let epoch = HALT_EPOCH.load(Ordering::Acquire);
    record_clean_halt_probe(tree.root.clone(), epoch);
    write_external_halt("halt-ext-rollback");
    let rb = gate_authorize_rollback_delete("QM/chapters/new.md", "rev003-rb-key", &digest);
    assert_eq!(rb.decision, Decision::Denied);
    assert_eq!(rb.request_id.as_deref(), Some("halt-ext-rollback"));
    resolve_impl("halt-ext-rollback", Decision::ResumeAfterHalt, "cleanup").unwrap();
}

#[test]
fn resume_after_halt_blocks_stale_persist_resurrection_and_fails_closed_on_remove_error() {
    let _serial = serial();
    let tree = use_tree("rev004-resume");

    // 1) 触发熔断并捕获旧 epoch；ResumeAfterHalt 推进 epoch 后，旧 epoch 的 persist_halt_to_disk 不得复活文件。
    assert!(!detect_tool_loop("deletefile|x.md", now_ms()));
    assert!(!detect_tool_loop("deletefile|x.md", now_ms()));
    assert!(detect_tool_loop("deletefile|x.md", now_ms()));
    let stale_epoch = HALT_EPOCH.load(Ordering::Acquire);
    let halt_req_id = loop_state_impl()
        .halt_request_id
        .expect("halt request id must exist");
    let stale_rec = HaltRecord {
        fingerprint: "deletefile|x.md".to_string(),
        request_id: halt_req_id.clone(),
        count: LOOP_THRESHOLD,
        ts: now_ms(),
        reason: "stale persist attempt".to_string(),
    };

    resolve_impl(&halt_req_id, Decision::ResumeAfterHalt, "human resume").unwrap();
    assert!(!loop_state_impl().halted);
    assert!(!halt_path(&tree.root).exists());

    // 模拟并发迟到的旧 epoch persist_halt_to_disk：必须被已推进的 HALT_EPOCH 拦截。
    persist_halt_to_disk(&tree.root, &stale_rec, stale_epoch);
    assert!(
        !halt_path(&tree.root).exists(),
        "旧 epoch 的 persist_halt_to_disk 不得复活已解除的 gate-halt.json"
    );
    assert!(!loop_state_impl().halted);

    // 2) 磁盘删除失败（以同名目录模拟不可 remove_file）时必须返回 Err 且保持 fail-closed 熔断态。
    let hp = halt_path(&tree.root);
    std::fs::create_dir_all(&hp).unwrap();
    let st = loop_state_impl();
    assert!(st.halted);
    assert_eq!(st.halt_request_id.as_deref(), Some("halt-disk-corrupt"));

    let err = resolve_impl("halt-disk-corrupt", Decision::ResumeAfterHalt, "try resume")
        .expect_err("remove_file 失败时不得静默解除熔断");
    assert!(err.contains("failed to remove gate-halt.json"), "{err}");
    assert!(
        loop_state_impl().halted,
        "磁盘删除失败后内存熔断态必须 fail-closed 保留"
    );
    assert_eq!(
        gate_authorize("deleteFile", "notes/fail-closed.md", GateActor::Agent).decision,
        Decision::Denied
    );

    // 清理目录并解除熔断，确保测试收尾干净。
    std::fs::remove_dir_all(&hp).unwrap();
    resolve_impl("halt-disk-corrupt", Decision::ResumeAfterHalt, "cleanup").unwrap();
    assert!(!loop_state_impl().halted);
}

#[test]
fn set_gate_project_root_preserves_halt_on_equivalent_spelling_and_clears_remote_creds_on_switch() {
    let _serial = serial();
    let _vault_serial = crate::credential_vault::vault_test_serial();
    let tree_a = use_tree("rev004-canon-a");
    let tree_b = TempTree::new("rev004-canon-b");

    let srv_id = format!("gate-switch-srv-{}", now_ms());
    crate::mcp_remote_http::update_cached_remote_credential(
        &srv_id,
        Some(crate::mcp_remote_http::ZeroizingString::new(
            "tok-project-a".to_string(),
        )),
    );

    assert!(!detect_tool_loop("deletefile|keep.md", now_ms()));
    assert!(!detect_tool_loop("deletefile|keep.md", now_ms()));
    assert!(detect_tool_loop("deletefile|keep.md", now_ms()));
    let epoch_before = HALT_EPOCH.load(Ordering::Acquire);
    let req_before = loop_state_impl().halt_request_id.expect("halted");

    // 构造指向同一物理目录的等价路径写法（Windows 大小写/正斜杠/末尾 `.`）。
    #[cfg(windows)]
    let equivalent = PathBuf::from(
        tree_a
            .root
            .to_string_lossy()
            .replace('\\', "/")
            .to_ascii_uppercase(),
    )
    .join(".");
    #[cfg(not(windows))]
    let equivalent = tree_a.root.join(".");

    set_gate_project_root(equivalent);
    assert_eq!(
        HALT_EPOCH.load(Ordering::Acquire),
        epoch_before,
        "同一规范目录的等价写法不得推进 HALT_EPOCH"
    );
    let st_same = loop_state_impl();
    assert!(st_same.halted, "同一规范目录的等价写法不得清空熔断态");
    assert_eq!(
        st_same.halt_request_id.as_deref(),
        Some(req_before.as_str())
    );
    assert!(
        crate::mcp_remote_http::get_cached_remote_credential(&srv_id).is_some(),
        "未切换项目根时不得清空远程凭据缓存"
    );

    // 真正切换到不同项目根 B：必须推进 HALT_EPOCH、重置熔断态并清空远程凭据缓存。
    set_gate_project_root(tree_b.root.clone());
    assert_ne!(HALT_EPOCH.load(Ordering::Acquire), epoch_before);
    assert!(!loop_state_impl().halted);
    assert!(
        crate::mcp_remote_http::get_cached_remote_credential(&srv_id).is_none(),
        "切换不同项目根时必须清空远程凭据缓存"
    );
}

#[test]
fn gate_enums_error_formatting_and_resolve_edge_branches() {
    let _serial = serial();
    let _tree = use_tree("wave2a-gate-edges");

    assert_eq!(GateActor::User.as_str(), "user");
    assert_eq!(GateActor::Agent.as_str(), "agent");
    assert_eq!(GateActor::Cli.as_str(), "cli");
    assert_eq!(GateActor::External.as_str(), "external");
    assert_eq!(GateActor::parse("user"), GateActor::User);
    assert_eq!(GateActor::parse("cli"), GateActor::Cli);
    assert_eq!(GateActor::parse("external"), GateActor::External);
    assert_eq!(GateActor::parse("unknown"), GateActor::Agent);

    assert_eq!(Decision::Allowed.as_str(), "allowed");
    assert_eq!(Decision::RequireConfirm.as_str(), "require_confirm");
    assert_eq!(Decision::Denied.as_str(), "denied");
    assert_eq!(Decision::ResumeAfterHalt.as_str(), "resume_after_halt");

    let allowed_out = outcome(
        Decision::Allowed,
        RebuildClass::Rebuildable,
        vec![],
        None,
        "ok",
    );
    assert_eq!(gate_error(&allowed_out), "");
    let resume_out = outcome(
        Decision::ResumeAfterHalt,
        RebuildClass::Irreversible,
        vec![],
        None,
        "resume",
    );
    assert_eq!(gate_error(&resume_out), "");

    // 无熔断态下调用 ResumeAfterHalt 必须报错。
    let err_no_halt = resolve_impl("missing-halt", Decision::ResumeAfterHalt, "n")
        .expect_err("no halt must fail");
    assert!(err_no_halt.contains("no halted loop"), "{err_no_halt}");

    // 触发熔断后：classify_impl 返回 Denied，错误 id 解除熔断报错。
    assert!(!detect_tool_loop("op|target.md", now_ms()));
    assert!(!detect_tool_loop("op|target.md", now_ms()));
    assert!(detect_tool_loop("op|target.md", now_ms()));
    let halted_classify = classify_impl("write", "QM/ch1.md", GateActor::Agent);
    assert_eq!(halted_classify.decision, Decision::Denied);
    assert!(halted_classify.reason.contains("halted"));

    let err_mismatch = resolve_impl("wrong-halt-id", Decision::ResumeAfterHalt, "n")
        .expect_err("wrong halt id must fail");
    assert!(err_mismatch.contains("mismatch"), "{err_mismatch}");

    // 未知 request_id 与非法 decision（RequireConfirm）必须报错。
    let err_unknown =
        resolve_impl("no-such-req", Decision::Allowed, "n").expect_err("unknown id must fail");
    assert!(
        err_unknown.contains("unknown gate request"),
        "{err_unknown}"
    );

    let halt_id = loop_state_impl().halt_request_id.expect("halt id");
    resolve_impl(&halt_id, Decision::ResumeAfterHalt, "clear").expect("resume ok");

    let pending_out = gate_authorize("deleteFile", "chapters/ch1.md", GateActor::Agent);
    let req_id = pending_out.request_id.expect("pending request id");
    let err_bad_dec = resolve_impl(&req_id, Decision::RequireConfirm, "n")
        .expect_err("RequireConfirm invalid for resolve");
    assert!(
        err_bad_dec.contains("human confirm or reject"),
        "{err_bad_dec}"
    );
}

#[test]
fn confirm_gate_tauri_commands_roundtrip_unlocked_and_reject_locked() {
    let _serial = serial();
    let _tree = use_tree("wave2a-gate-ipc");
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build current_thread runtime");

    // 1) 锁定态必须拒绝全部 4 个 Tauri 命令（不与 vault_test_serial 嵌套）。
    rt.block_on(async {
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        assert!(confirm_gate_classify("write".into(), "a.md".into(), None)
            .await
            .is_err());
        assert!(confirm_gate_pending().await.is_err());
        assert!(confirm_gate_resolve("req".into(), Decision::Allowed, None)
            .await
            .is_err());
        assert!(confirm_gate_loop_state().await.is_err());
    });

    // 2) 解锁态正常调用全部 4 个 Tauri 命令。
    crate::app_lock::__set_unlocked_for_test(true);
    let dec = rt
        .block_on(confirm_gate_classify(
            "deleteFile".into(),
            "chapters/ch1.md".into(),
            Some("agent".into()),
        ))
        .expect("classify ok");
    assert_eq!(dec, Decision::RequireConfirm);

    let pending_list = rt.block_on(confirm_gate_pending()).expect("pending ok");
    let _ = pending_list;

    let loop_st = rt
        .block_on(confirm_gate_loop_state())
        .expect("loop state ok");
    assert!(!loop_st.halted);

    let auth = gate_authorize("deleteFile", "chapters/ch2.md", GateActor::Agent);
    let req_id = auth.request_id.expect("request id");
    let resolved = rt
        .block_on(confirm_gate_resolve(
            req_id,
            Decision::Denied,
            Some("rejected in test".into()),
        ))
        .expect("resolve ok");
    assert_eq!(resolved.decision, Decision::Denied);
}

#[test]
fn issue_183_pruning_snapshot_history_never_halts_while_primary_snapshot_stays_protected() {
    let _serial = serial();
    let t = use_tree("issue-183-prune-history");

    // 连续删除 5 个滚动历史快照，及对同一历史/暂存快照重复删除 5 次，均直接放行且绝不触发 gate-halt.json。
    for i in 1..=5 {
        let history_target =
            format!(".novel/snapshots/history/chapter-001/2026-12-29-0{i}.snapshot.json");
        let out = gate_authorize("deleteFile", &history_target, GateActor::Agent);
        assert_eq!(out.class, RebuildClass::DerivedRebuildable);
        assert_eq!(
            out.decision,
            Decision::Allowed,
            "history prune #{i} must proceed"
        );
    }
    for i in 1..=5 {
        let repeated = ".novel/snapshots/history/chapter-001/same-old.snapshot.json";
        let out = gate_authorize("deleteFile", repeated, GateActor::Agent);
        assert_eq!(
            out.decision,
            Decision::Allowed,
            "repeated history prune #{i} must not halt"
        );
        let staged = ".novel/staging/snapshots/ch-1.json";
        let st_out = gate_authorize("deleteFile", staged, GateActor::Agent);
        assert_eq!(st_out.class, RebuildClass::DerivedRebuildable);
        assert_eq!(
            st_out.decision,
            Decision::Allowed,
            "staging snapshot delete #{i} must not halt"
        );
    }
    assert!(
        !loop_state_impl().halted,
        "snapshot history/staging pruning must not halt"
    );
    assert!(
        !t.path(GATE_HALT_FILE).exists(),
        "gate-halt.json must not be created"
    );

    // 主快照 `.novel/snapshots/ch-1.json` 仍严格保持 Irreversible + RequireConfirm。
    let primary = gate_authorize("deleteFile", ".novel/snapshots/ch-1.json", GateActor::Agent);
    assert_eq!(primary.class, RebuildClass::Irreversible);
    assert_eq!(primary.decision, Decision::RequireConfirm);
    assert!(!primary.may_proceed());
}

#[test]
fn issue_183_legacy_wiki_matches_qm_gate_protection() {
    let _serial = serial();
    let _t = use_tree("issue-183-legacy-wiki");

    for target in [
        "wiki/chapters/ch-1.md",
        "WIKI/chapters/ch-1.md",
        "wiki",
        "book/../wiki/chapters/ch-1.md",
    ] {
        for actor in [
            GateActor::Agent,
            GateActor::Cli,
            GateActor::User,
            GateActor::External,
        ] {
            let del = gate_authorize("deleteFile", target, actor);
            assert_eq!(
                del.decision,
                Decision::Denied,
                "deleteFile must deny {target} for {actor:?}"
            );
        }
        let non_human_write = classify_impl("writeFile", target, GateActor::Agent);
        assert_eq!(non_human_write.decision, Decision::RequireConfirm);
        let human_write = gate_authorize("writeFile", target, GateActor::User);
        assert_eq!(human_write.decision, Decision::Allowed);
    }

    // 确认相似前缀不误伤。
    let safe = gate_authorize("writeFile", "book/wiki-notes/ch-1.md", GateActor::Agent);
    assert_eq!(safe.decision, Decision::Allowed);
}
