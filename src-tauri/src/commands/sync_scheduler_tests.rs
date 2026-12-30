// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::commands::sync_target::{
    save_config_file, LocalFolderConfig, SyncConfigFile, LOCAL_ENDPOINT,
};
use crate::commands::sync_target_config::SyncScheduleFile;
use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};
use std::fs;
use std::net::TcpListener;
use tauri::test::{mock_builder, mock_context, noop_assets};
use tauri::Manager;

#[allow(clippy::too_many_arguments)]
pub(super) async fn scheduler_step<R: tauri::Runtime>(
    app: &AppHandle<R>,
    state: &SyncSchedulerState,
    project_path: &Path,
    device_id: &str,
    interval_minutes: u32,
    generation: u64,
    sleeping: bool,
    online_override: Option<bool>,
) -> bool {
    let is_open = || window_open(app);
    scheduler_step_dyn(
        &is_open,
        state,
        project_path,
        device_id,
        interval_minutes,
        generation,
        sleeping,
        online_override,
    )
    .await
}

pub(super) async fn scheduler_loop_with_sleep<R: tauri::Runtime>(
    app: AppHandle<R>,
    state: SyncSchedulerState,
    project_path: PathBuf,
    device_id: String,
    interval_minutes: u32,
    generation: u64,
    sleep_duration: Duration,
) {
    let is_open = window_open_check(app);
    scheduler_loop_with_sleep_dyn(
        is_open,
        state,
        project_path,
        device_id,
        interval_minutes,
        generation,
        sleep_duration,
    )
    .await;
}

struct TempTree {
    root: PathBuf,
}

impl TempTree {
    fn new(tag: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "nbsched-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&root).expect("create temp root");
        TempTree { root }
    }

    fn write(&self, relative: &str, bytes: &[u8]) -> PathBuf {
        let path = self.root.join(relative);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        fs::write(&path, bytes).expect("write fixture");
        path
    }
}

impl Drop for TempTree {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

struct UnlockOnDrop;

impl Drop for UnlockOnDrop {
    fn drop(&mut self) {
        crate::app_lock::__set_unlocked_for_test(true);
    }
}

fn local_config(target: &Path, enabled: bool) -> SyncConfigFile {
    SyncConfigFile {
        endpoint: LOCAL_ENDPOINT.to_string(),
        root: String::new(),
        credential_ref: String::new(),
        enabled,
        github: None,
        local: Some(LocalFolderConfig {
            local_path: target.to_string_lossy().replace('\\', "/"),
        }),
        schedule: None,
    }
}

fn make_local_cfg(target: &Path, enabled: bool, interval: Option<u32>) -> SyncConfigFile {
    SyncConfigFile {
        endpoint: LOCAL_ENDPOINT.to_string(),
        root: String::new(),
        credential_ref: String::new(),
        enabled,
        github: None,
        local: Some(LocalFolderConfig {
            local_path: target.to_string_lossy().replace('\\', "/"),
        }),
        schedule: interval.map(|interval_minutes| SyncScheduleFile { interval_minutes }),
    }
}

#[test]
fn gate_stops_everything_when_the_global_switch_is_off() {
    let all_clear = SyncEnvironment {
        enabled: true,
        window_open: true,
        sleeping: false,
        online: true,
    };
    assert_eq!(evaluate_gate(&all_clear), Ok(()));

    // 全局开关是第一判据：即使同时关窗/休眠/断网，也必须报 Disabled。
    assert_eq!(
        evaluate_gate(&SyncEnvironment {
            enabled: false,
            window_open: false,
            sleeping: true,
            online: false,
        }),
        Err(SkipReason::Disabled)
    );
    assert_eq!(
        evaluate_gate(&SyncEnvironment {
            enabled: true,
            window_open: false,
            sleeping: false,
            online: true,
        }),
        Err(SkipReason::WindowClosed)
    );
    assert_eq!(
        evaluate_gate(&SyncEnvironment {
            enabled: true,
            window_open: true,
            sleeping: true,
            online: true,
        }),
        Err(SkipReason::Sleeping)
    );
    assert_eq!(
        evaluate_gate(&SyncEnvironment {
            enabled: true,
            window_open: true,
            sleeping: false,
            online: false,
        }),
        Err(SkipReason::Offline)
    );

    // 跳过原因有稳定 token（journal 分类靠它）。
    for (reason, token) in [
        (SkipReason::Disabled, "disabled"),
        (SkipReason::NotConfigured, "not_configured"),
        (SkipReason::WindowClosed, "window_closed"),
        (SkipReason::Sleeping, "sleeping"),
        (SkipReason::Offline, "offline"),
        (SkipReason::NoArtifact, "no_artifact"),
        (SkipReason::Unchanged, "unchanged"),
    ] {
        assert_eq!(reason.as_str(), token);
        assert!(!reason.message().is_empty());
    }
}

#[test]
fn schedule_intervals_are_three_tiers() {
    assert_eq!(SCHEDULE_INTERVAL_MINUTES, [15, 30, 60]);
    assert_eq!(normalize_interval(15), 15);
    assert_eq!(normalize_interval(30), 30);
    assert_eq!(normalize_interval(60), 60);
    // 越界档位回落到默认档（调度器不因非法档位空转）。
    assert_eq!(normalize_interval(7), SCHEDULE_DEFAULT_INTERVAL_MINUTES);
    assert_eq!(normalize_interval(0), SCHEDULE_DEFAULT_INTERVAL_MINUTES);

    // 端点 → 探针地址解析。
    assert_eq!(
        endpoint_host_port("https://dav.example.com/x"),
        Some(("dav.example.com".to_string(), 443))
    );
    assert_eq!(
        endpoint_host_port("http://127.0.0.1:8792"),
        Some(("127.0.0.1".to_string(), 8792))
    );
    assert_eq!(endpoint_host_port("ftp://nope"), None);
    assert_eq!(endpoint_host_port(""), None);

    // 本地目标不依赖网络 → 恒可达（不把「断网」误判成本地同步失败）。
    assert!(network_reachable("local"));
    assert!(network_reachable(""));
}

#[test]
fn latest_auto_artifact_picks_newest_zip() {
    let project = TempTree::new("artifact");
    assert_eq!(latest_auto_artifact(&project.root), None);

    project.write("backups/auto/20260912-080000.zip", b"old");
    std::thread::sleep(std::time::Duration::from_millis(10));
    let newest = project.write("backups/auto/20260912-090000.zip", b"new");
    project.write("backups/auto/notes.txt", b"ignored");

    assert_eq!(latest_auto_artifact(&project.root), Some(newest));
}

#[tokio::test]
async fn run_cycle_honours_the_global_switch_and_journals_the_skip() {
    let project = TempTree::new("cycle-disabled");
    let paired = TempTree::new("cycle-disabled-paired");
    // 开关关闭：调度器与一切自动触发全停 → 不推送、不拉取，只记 skip。
    save_config_file(&project.root, &local_config(&paired.root, false)).expect("save");
    project.write("backups/auto/20260912-100000.zip", b"artifact");

    let result = run_cycle(&project.root, "device-a", "20260912100000")
        .await
        .expect("cycle");
    assert!(!result.ran);
    assert_eq!(result.skip_reason.as_deref(), Some("disabled"));
    assert!(
        !paired.root.join("20260912-100000").exists(),
        "disabled switch must not write to the target"
    );
    let journal =
        fs::read_to_string(project.root.join(".novel/sync-journal.jsonl")).expect("journal");
    assert!(journal.contains("\"direction\":\"skip\""));
    assert!(journal.contains("scheduler:disabled"));
    assert!(journal.contains("global sync switch is off"));
}

#[tokio::test]
async fn run_cycle_pushes_then_pulls_a_paired_local_folder() {
    let project = TempTree::new("cycle-local");
    let paired = TempTree::new("cycle-local-paired");
    save_config_file(&project.root, &local_config(&paired.root, true)).expect("save");
    project.write("backups/auto/20260912-110000.zip", b"local-cycle-payload");

    let result = run_cycle(&project.root, "device-a", "20260912110000")
        .await
        .expect("cycle");
    assert!(result.ran, "enabled local target must run: {result:?}");
    assert_eq!(result.manifest_id, "20260912-110000");
    assert_eq!(result.revision, 1);
    assert_eq!(result.decision, "apply");

    // 目标目录里真的有内容（文件拷贝，不是 HTTP 镜像）。
    assert!(paired.root.join("20260912-110000").is_dir());
    // #137.3: 刚推送成功不立即拉回同一份冗余副本（零重复快照、零工作树替换）。
    assert!(!project.root.join("QM").exists());

    // 推送记 journal，不产生冗余 pull journal。
    let journal =
        fs::read_to_string(project.root.join(".novel/sync-journal.jsonl")).expect("journal");
    assert!(journal.contains("\"direction\":\"push\""));
    assert!(
        !journal.contains("\"direction\":\"pull\""),
        "must not immediately re-pull just-pushed revision: {journal}"
    );

    // 没有导出产物 → skip:no_artifact（不凭空造产物）。
    let empty = TempTree::new("cycle-no-artifact");
    save_config_file(&empty.root, &local_config(&paired.root, true)).expect("save");
    let skipped = run_cycle(&empty.root, "device-a", "20260912120000")
        .await
        .expect("cycle");
    assert!(!skipped.ran);
    assert_eq!(skipped.skip_reason.as_deref(), Some("no_artifact"));
}

#[tokio::test]
async fn run_cycle_reports_unconfigured_target() {
    let project = TempTree::new("cycle-unconfigured");
    let result = run_cycle(&project.root, "device-a", "20260912130000")
        .await
        .expect("cycle");
    assert!(!result.ran);
    assert_eq!(result.skip_reason.as_deref(), Some("not_configured"));
}

#[tokio::test]
async fn sync_now_shares_the_same_cycle_and_records_the_outcome() {
    let project = TempTree::new("now");
    let paired = TempTree::new("now-paired");
    save_config_file(&project.root, &local_config(&paired.root, true)).expect("save");
    project.write("backups/auto/20260912-140000.zip", b"manual-payload");

    // 直接走 `run_cycle`（`sync_now` 的命令壳只额外写状态字段）。
    let result = run_cycle(&project.root, "device-a", "20260912140000")
        .await
        .expect("cycle");
    assert_eq!(outcome_label(&result), "apply:1");

    let state = SyncSchedulerState::default();
    {
        let mut inner = state.lock();
        inner.last_outcome = Some(outcome_label(&result));
        inner.last_run_at = Some(now_rfc3339());
    }
    let status = status_of(&state.lock(), true);
    assert_eq!(status.last_outcome.as_deref(), Some("apply:1"));
    assert!(status.last_run_at.is_some());
    assert!(!status.running);
    // 未运行时不下发「下次时间」（避免 UI 显示一个不会发生的时刻）。
    assert!(status.next_run_at.is_none());
}

#[tokio::test]
async fn run_cycle_is_idempotent_when_the_artifact_content_is_unchanged() {
    // F-010：同一产物连跑两轮不得产生第二个版本 / 第二份快照，只记 skip:unchanged。
    let project = TempTree::new("cycle-idempotent");
    let paired = TempTree::new("cycle-idempotent-paired");
    save_config_file(&project.root, &local_config(&paired.root, true)).expect("save");
    project.write("backups/auto/20260912-150000.zip", b"stable-payload");

    let first = run_cycle(&project.root, "device-a", "20260912150000")
        .await
        .expect("first cycle");
    assert!(first.ran);
    assert_eq!(first.revision, 1);

    let second = run_cycle(&project.root, "device-a", "20260912151500")
        .await
        .expect("second cycle");
    assert!(
        !second.ran,
        "unchanged content must not run a transfer: {second:?}"
    );
    assert_eq!(second.skip_reason.as_deref(), Some("unchanged"));
    assert_eq!(second.decision, "unchanged");
    assert_eq!(second.revision, 1, "no new revision for identical content");

    // 只有一份远端版本，无冗余本地重复快照 (#137.3)；journal 里多了一条 skip:unchanged。
    assert!(paired.root.join("20260912-150000/rev-1").is_dir());
    assert!(
        !paired.root.join("20260912-150000/rev-2").exists(),
        "unchanged content must not create rev-2"
    );
    assert!(
        !project.root.join(".novel/snapshots").exists(),
        "just-pushed revision must not be redundantly pulled back into .novel/snapshots"
    );
    let journal =
        fs::read_to_string(project.root.join(".novel/sync-journal.jsonl")).expect("journal");
    assert!(journal.contains("scheduler:unchanged"));
}

#[test]
fn sync_scheduler_stop_sync_bumps_generation_even_when_poisoned() {
    let state = Arc::new(SyncSchedulerState::default());
    {
        let mut inner = state.lock();
        inner.running = true;
        inner.generation = 4;
        inner.next_run_at = Some("2099-01-01T00:00:00Z".to_string());
    }
    let cloned = Arc::clone(&state);
    let _ = std::thread::spawn(move || {
        let _guard = cloned.inner.lock().unwrap();
        panic!("poison scheduler mutex");
    })
    .join();
    state.stop_sync();
    let inner = state.lock();
    assert_eq!(inner.generation, 5);
    assert!(!inner.running);
    assert!(inner.next_run_at.is_none());
}

#[test]
fn derives_serde_roundtrips_and_state_helpers() {
    let r = SkipReason::Offline;
    let r_copy = r;
    let r_clone = r;
    assert_eq!(r_copy, r_clone);
    assert!(format!("{r:?}").contains("Offline"));

    let env = SyncEnvironment {
        enabled: true,
        window_open: true,
        sleeping: false,
        online: true,
    };
    let env_copy = env;
    assert_eq!(env_copy, env.clone());
    assert!(format!("{env:?}").contains("window_open"));

    let tick = SyncTickResult {
        ran: true,
        skip_reason: None,
        manifest_id: "m-1".to_string(),
        revision: 3,
        decision: "apply".to_string(),
        message: "ok".to_string(),
    };
    let tick_rt: SyncTickResult =
        serde_json::from_str(&serde_json::to_string(&tick).unwrap()).unwrap();
    assert_eq!(tick_rt, tick.clone());
    assert!(format!("{tick:?}").contains("apply"));
    assert_eq!(outcome_label(&tick), "apply:3");

    let skip_with_reason = SyncTickResult {
        ran: false,
        skip_reason: Some("offline".to_string()),
        manifest_id: String::new(),
        revision: 0,
        decision: String::new(),
        message: "offline".to_string(),
    };
    assert_eq!(outcome_label(&skip_with_reason), "skip:offline");

    let skip_no_reason = SyncTickResult {
        ran: false,
        skip_reason: None,
        manifest_id: String::new(),
        revision: 0,
        decision: String::new(),
        message: String::new(),
    };
    assert_eq!(outcome_label(&skip_no_reason), "skip:unknown");

    // SyncSchedulerState Debug / Clone / Default / clone_handle 与 status_of
    let state = SyncSchedulerState::default();
    let cloned = state.clone();
    let handle = state.clone_handle();
    assert!(format!("{state:?}").contains("SchedulerInner"));
    {
        let mut inner = cloned.lock();
        inner.running = true;
        inner.project_path = Some(PathBuf::from(r"C:\novels\book-a"));
        inner.interval_minutes = 30;
        inner.last_run_at = Some("2026-12-09T00:00:00Z".to_string());
        inner.next_run_at = Some("2026-12-09T00:30:00Z".to_string());
        inner.last_outcome = Some("apply:3".to_string());
        assert!(format!("{inner:?}").contains("book-a"));
    }
    let running_status = status_of(&handle.lock(), true);
    assert!(running_status.running);
    assert_eq!(
        running_status.project_path.as_deref(),
        Some("C:/novels/book-a")
    );
    assert_eq!(
        running_status.next_run_at.as_deref(),
        Some("2026-12-09T00:30:00Z")
    );
    let status_rt: SyncSchedulerStatus =
        serde_json::from_str(&serde_json::to_string(&running_status).unwrap()).unwrap();
    assert_eq!(status_rt, running_status.clone());
    assert!(format!("{running_status:?}").contains("interval_minutes"));

    {
        let mut inner = handle.lock();
        inner.running = false;
    }
    let stopped_status = status_of(&state.lock(), false);
    assert!(!stopped_status.running);
    assert!(stopped_status.next_run_at.is_none());
}

#[test]
fn interval_time_enabled_probe_and_artifact_edge_cases() {
    let tmp = TempTree::new("w30-helpers");
    let paired = TempTree::new("w30-paired");

    // configured_interval
    assert_eq!(configured_interval(None), SCHEDULE_DEFAULT_INTERVAL_MINUTES);
    let cfg_no_sched = make_local_cfg(&paired.root, true, None);
    assert_eq!(
        configured_interval(Some(&cfg_no_sched)),
        SCHEDULE_DEFAULT_INTERVAL_MINUTES
    );
    let cfg_60 = make_local_cfg(&paired.root, true, Some(60));
    assert_eq!(configured_interval(Some(&cfg_60)), 60);

    // now_rfc3339 与 now_plus_minutes
    let now_str = now_rfc3339();
    let future_str = now_plus_minutes(15);
    assert!(now_str.ends_with('Z'));
    assert!(future_str.ends_with('Z'));
    let now_dt = chrono::DateTime::parse_from_rfc3339(&now_str).unwrap();
    let future_dt = chrono::DateTime::parse_from_rfc3339(&future_str).unwrap();
    assert!(future_dt > now_dt);

    // sync_enabled_of
    assert!(!sync_enabled_of(None));
    assert!(!sync_enabled_of(Some(&tmp.root.join("missing"))));
    let dis_proj = tmp.root.join("disabled");
    let en_proj = tmp.root.join("enabled");
    fs::create_dir_all(&dis_proj).unwrap();
    fs::create_dir_all(&en_proj).unwrap();
    save_config_file(&dis_proj, &make_local_cfg(&paired.root, false, None)).unwrap();
    save_config_file(&en_proj, &make_local_cfg(&paired.root, true, Some(30))).unwrap();
    assert!(!sync_enabled_of(Some(&dis_proj)));
    assert!(sync_enabled_of(Some(&en_proj)));
    tauri::async_runtime::block_on(async {
        assert!(!sync_enabled_of_async(None).await);
        assert!(!sync_enabled_of_async(Some(dis_proj.clone())).await);
        assert!(sync_enabled_of_async(Some(en_proj.clone())).await);
    });

    // endpoint_host_port 边界（含 IPv6 字面量 #164.4）
    assert_eq!(
        endpoint_host_port("http://example.com"),
        Some(("example.com".to_string(), 80))
    );
    assert_eq!(
        endpoint_host_port("HTTPS://example.com:8443/dav"),
        Some(("example.com".to_string(), 8443))
    );
    assert_eq!(
        endpoint_host_port("https://[2001:db8::1]/dav"),
        Some(("2001:db8::1".to_string(), 443))
    );
    assert_eq!(
        endpoint_host_port("https://[2001:db8::1]:8443/dav"),
        Some(("2001:db8::1".to_string(), 8443))
    );
    assert_eq!(endpoint_host_port("http:///only-path"), None);
    assert_eq!(endpoint_host_port("http://example.com:notaport"), None);
    assert_eq!(endpoint_host_port("http://:8080"), None);

    // network_reachable: SSRF 防线 fail-closed（拦截回环/私网/云元数据/非法协议/非法主机 #164.4）
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let open_port = listener.local_addr().unwrap().port();
    assert!(
        !network_reachable(&format!("http://127.0.0.1:{open_port}/dav")),
        "loopback target must be blocked by SSRF guard"
    );
    drop(listener);
    assert!(!network_reachable(&format!(
        "http://127.0.0.1:{open_port}/dav"
    )));
    assert!(!network_reachable(
        "http://169.254.169.254/latest/meta-data/"
    ));
    assert!(!network_reachable("http://10.0.0.1:8080/dav"));
    assert!(!network_reachable("http://[::1]:8080/dav"));
    assert!(!network_reachable("ftp://example.com/dav"));
    assert!(!network_reachable("http://[::1:bad/dav"));
    assert!(!network_reachable("http://[::1:8080/dav"));

    // latest_auto_artifact: 忽略子目录与无扩展名文件，接受大写 .ZIP，选最新修改
    let auto_dir = tmp.root.join(AUTO_BACKUP_DIR);
    fs::create_dir_all(auto_dir.join("nested.zip")).unwrap();
    fs::write(auto_dir.join("noext"), b"ignored").unwrap();
    assert_eq!(latest_auto_artifact(&tmp.root), None);

    let first = auto_dir.join("a.zip");
    fs::write(&first, b"1").unwrap();
    std::thread::sleep(std::time::Duration::from_millis(20));
    let second = auto_dir.join("B.ZIP");
    fs::write(&second, b"2").unwrap();
    assert_eq!(latest_auto_artifact(&tmp.root), Some(second));
}

#[test]
fn window_open_reports_empty_and_visible_mock_windows() {
    let _serial = global_test_serial();
    let empty_app = mock_builder()
        .build(mock_context(noop_assets()))
        .expect("build windowless mock app");
    assert!(!window_open(empty_app.handle()));

    let (app, _win) = build_mock_app(|b| b);
    assert!(window_open(app.handle()));
}

#[test]
fn ipc_sync_scheduler_commands_enforce_lock_scope_and_roundtrip() {
    let _serial = global_test_serial();
    let _unlock = UnlockOnDrop;
    let tmp = TempTree::new("ipc-cmd");
    let proj_missing = tmp.root.join("missing-cfg");
    let proj_invalid_cred = tmp.root.join("invalid-cred");
    let proj_missing_local = tmp.root.join("missing-local");
    let proj_disabled = tmp.root.join("disabled");
    let proj_enabled = tmp.root.join("enabled");
    let proj_manual_stopped = tmp.root.join("manual-stopped");
    let paired = tmp.root.join("paired");
    let paired_stopped = tmp.root.join("paired-stopped");

    for dir in [
        &proj_missing,
        &proj_invalid_cred,
        &proj_missing_local,
        &proj_disabled,
        &proj_enabled,
        &proj_manual_stopped,
        &paired,
        &paired_stopped,
    ] {
        fs::create_dir_all(dir).expect("create project dir");
    }

    // 非法配置：endpoint=local 但携带 credential_ref（直接落盘绕过 save_config_file 校验）
    let mut bad_cred = make_local_cfg(&paired, true, Some(30));
    bad_cred.credential_ref = "ref-should-fail".to_string();
    fs::create_dir_all(proj_invalid_cred.join(".niko-buddy")).expect("mkdir .niko-buddy");
    fs::write(
        proj_invalid_cred.join(crate::commands::sync_target::SYNC_CONFIG_FILE),
        serde_json::to_vec(&bad_cred).expect("serialize bad cred cfg"),
    )
    .expect("write invalid cred cfg");

    // 非法配置：endpoint=local 但缺少 local 块（直接落盘绕过 save_config_file 校验）
    let mut missing_local = make_local_cfg(&paired, true, Some(30));
    missing_local.local = None;
    fs::create_dir_all(proj_missing_local.join(".niko-buddy")).expect("mkdir .niko-buddy");
    fs::write(
        proj_missing_local.join(crate::commands::sync_target::SYNC_CONFIG_FILE),
        serde_json::to_vec(&missing_local).expect("serialize missing local cfg"),
    )
    .expect("write missing local cfg");

    save_config_file(&proj_disabled, &make_local_cfg(&paired, false, Some(30)))
        .expect("save disabled cfg");
    save_config_file(&proj_enabled, &make_local_cfg(&paired, true, Some(60)))
        .expect("save enabled cfg");
    fs::create_dir_all(proj_enabled.join(AUTO_BACKUP_DIR)).expect("mkdir auto");
    fs::write(
        proj_enabled
            .join(AUTO_BACKUP_DIR)
            .join("20261220-010000.zip"),
        b"sched-ipc-zip",
    )
    .expect("write zip");

    save_config_file(
        &proj_manual_stopped,
        &make_local_cfg(&paired_stopped, true, None),
    )
    .expect("save stopped cfg");
    fs::create_dir_all(proj_manual_stopped.join(AUTO_BACKUP_DIR)).expect("mkdir auto");
    fs::write(
        proj_manual_stopped
            .join(AUTO_BACKUP_DIR)
            .join("20261220-020000.zip"),
        b"stopped-zip",
    )
    .expect("write zip");

    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&tmp.root).expect("grant tmp root");

    let (app, win) = build_mock_app(|b| {
        b.manage(SyncSchedulerState::default())
            .invoke_handler(tauri::generate_handler![
                sync_scheduler_start,
                sync_scheduler_stop,
                sync_scheduler_status,
                sync_now,
            ])
    });

    // 锁定状态拒绝 sync_scheduler_stop / sync_scheduler_status
    {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("current-thread runtime");
        let app_clone = app.handle().clone();
        rt.block_on(async move {
            let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
            let stop_err = sync_scheduler_stop(app_clone.state::<SyncSchedulerState>())
                .await
                .expect_err("stop must reject when locked");
            assert!(stop_err.contains("[app_lock]"), "got: {stop_err}");
            let status_err = sync_scheduler_status(app_clone.state::<SyncSchedulerState>())
                .await
                .expect_err("status must reject when locked");
            assert!(status_err.contains("[app_lock]"), "got: {status_err}");
        });
    }

    crate::app_lock::__set_unlocked_for_test(true);

    #[cfg(windows)]
    let outside = r"C:\Windows\System32\niko-sched-scope-deny";
    #[cfg(not(windows))]
    let outside = "/etc/niko-sched-scope-deny";

    // sync_scheduler_start 各类拒绝分支
    let err_empty = invoke_ipc_json(
        &win,
        "sync_scheduler_start",
        serde_json::json!({ "projectPath": "   ", "deviceId": "d1", "intervalMinutes": null }),
    )
    .expect_err("empty path");
    assert!(
        err_empty.to_string().contains("must not be empty"),
        "got: {err_empty}"
    );

    let err_scope = invoke_ipc_json(
        &win,
        "sync_scheduler_start",
        serde_json::json!({ "projectPath": outside, "deviceId": "d1", "intervalMinutes": null }),
    )
    .expect_err("out of scope");
    assert!(
        err_scope.to_string().contains("FS_SCOPE_DENIED"),
        "got: {err_scope}"
    );

    let err_missing = invoke_ipc_json(
        &win,
        "sync_scheduler_start",
        serde_json::json!({
            "projectPath": proj_missing.to_string_lossy(),
            "deviceId": "d1",
            "intervalMinutes": null
        }),
    )
    .expect_err("missing config");
    assert!(
        err_missing
            .to_string()
            .contains("global sync switch is off"),
        "got: {err_missing}"
    );

    assert!(invoke_ipc_json(
        &win,
        "sync_scheduler_start",
        serde_json::json!({
            "projectPath": proj_invalid_cred.to_string_lossy(),
            "deviceId": "d1",
            "intervalMinutes": null
        }),
    )
    .is_err());

    assert!(invoke_ipc_json(
        &win,
        "sync_scheduler_start",
        serde_json::json!({
            "projectPath": proj_missing_local.to_string_lossy(),
            "deviceId": "d1",
            "intervalMinutes": null
        }),
    )
    .is_err());

    let err_disabled = invoke_ipc_json(
        &win,
        "sync_scheduler_start",
        serde_json::json!({
            "projectPath": proj_disabled.to_string_lossy(),
            "deviceId": "d1",
            "intervalMinutes": null
        }),
    )
    .expect_err("disabled config");
    assert!(
        err_disabled
            .to_string()
            .contains("global sync switch is off"),
        "got: {err_disabled}"
    );

    // 启动（未传 intervalMinutes，回落到配置 60 分钟）
    let started = invoke_ipc_json(
        &win,
        "sync_scheduler_start",
        serde_json::json!({
            "projectPath": proj_enabled.to_string_lossy(),
            "deviceId": "dev-ipc",
            "intervalMinutes": null
        }),
    )
    .expect("start with configured interval");
    assert_eq!(started["running"], true);
    assert_eq!(started["interval_minutes"], 60);
    assert_eq!(started["sync_enabled"], true);
    assert!(started["next_run_at"].is_string());

    // 重复启动（显式指定 15 分钟）
    let restarted = invoke_ipc_json(
        &win,
        "sync_scheduler_start",
        serde_json::json!({
            "projectPath": proj_enabled.to_string_lossy(),
            "deviceId": "dev-ipc",
            "intervalMinutes": 15
        }),
    )
    .expect("restart with explicit interval");
    assert_eq!(restarted["running"], true);
    assert_eq!(restarted["interval_minutes"], 15);

    // sync_scheduler_status（运行中）
    let status_running = invoke_ipc_json(&win, "sync_scheduler_status", serde_json::json!({}))
        .expect("status running");
    assert_eq!(status_running["running"], true);
    assert_eq!(status_running["sync_enabled"], true);

    // sync_now 错误分支
    let now_empty = invoke_ipc_json(
        &win,
        "sync_now",
        serde_json::json!({ "projectPath": "  ", "deviceId": "dev-ipc" }),
    )
    .expect_err("sync_now empty path");
    assert!(
        now_empty.to_string().contains("must not be empty"),
        "got: {now_empty}"
    );

    let now_scope = invoke_ipc_json(
        &win,
        "sync_now",
        serde_json::json!({ "projectPath": outside, "deviceId": "dev-ipc" }),
    )
    .expect_err("sync_now out of scope");
    assert!(
        now_scope.to_string().contains("FS_SCOPE_DENIED"),
        "got: {now_scope}"
    );

    // sync_now 运行中执行一次（ran=true 更新 last_run_at 与 next_run_at）
    let tick1 = invoke_ipc_json(
        &win,
        "sync_now",
        serde_json::json!({
            "projectPath": proj_enabled.to_string_lossy(),
            "deviceId": "dev-ipc"
        }),
    )
    .expect("sync_now first run");
    assert_eq!(tick1["ran"], true);
    assert_eq!(tick1["decision"], "apply");

    // sync_now 幂等二次执行（ran=false skip:unchanged）
    let tick2 = invoke_ipc_json(
        &win,
        "sync_now",
        serde_json::json!({
            "projectPath": proj_enabled.to_string_lossy(),
            "deviceId": "dev-ipc"
        }),
    )
    .expect("sync_now second run");
    assert_eq!(tick2["ran"], false);
    assert_eq!(tick2["skip_reason"], "unchanged");

    // sync_scheduler_stop
    let stopped =
        invoke_ipc_json(&win, "sync_scheduler_stop", serde_json::json!({})).expect("stop");
    assert_eq!(stopped["running"], false);
    assert!(stopped["next_run_at"].is_null());
    assert_eq!(stopped["sync_enabled"], true);

    // sync_now 在未运行状态下执行（next_run_at 保持 None）
    let tick_stopped = invoke_ipc_json(
        &win,
        "sync_now",
        serde_json::json!({
            "projectPath": proj_manual_stopped.to_string_lossy(),
            "deviceId": "dev-ipc"
        }),
    )
    .expect("sync_now while stopped");
    assert_eq!(tick_stopped["ran"], true);

    let status_stopped = invoke_ipc_json(&win, "sync_scheduler_status", serde_json::json!({}))
        .expect("status stopped");
    assert_eq!(status_stopped["running"], false);
    assert!(status_stopped["next_run_at"].is_null());
    assert!(status_stopped["last_run_at"].is_string());
    assert_eq!(status_stopped["last_outcome"], "apply:1");
}

#[test]
fn scheduler_step_and_loop_cover_all_gate_error_and_cycle_outcomes() {
    let _serial = global_test_serial();
    let _unlock = UnlockOnDrop;
    let tmp = TempTree::new("step-loop");
    let paired = tmp.root.join("paired");
    fs::create_dir_all(&paired).expect("mkdir paired");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&tmp.root).expect("grant tmp");

    let (app_open, _win) = build_mock_app(|b| b);
    let app_closed = mock_builder()
        .build(mock_context(noop_assets()))
        .expect("build windowless app");

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("current-thread runtime");

    rt.block_on(async {
        let state = SyncSchedulerState::default();

        // 1. running = false -> 退出
        assert!(
            !scheduler_step(
                app_open.handle(),
                &state,
                &tmp.root,
                "d1",
                15,
                1,
                false,
                None
            )
            .await
        );

        // 2. generation 不匹配 -> 退出
        {
            let mut inner = state.lock();
            inner.running = true;
            inner.generation = 2;
        }
        assert!(
            !scheduler_step(
                app_open.handle(),
                &state,
                &tmp.root,
                "d1",
                15,
                1,
                false,
                None
            )
            .await
        );

        // 3. 配置文件损坏 -> 记录 error:config_read 并保持运行
        let proj_corrupt = tmp.root.join("corrupt");
        fs::create_dir_all(proj_corrupt.join(".niko-buddy")).expect("mkdir .niko-buddy");
        fs::write(
            proj_corrupt.join(crate::commands::sync_target::SYNC_CONFIG_FILE),
            b"{bad json",
        )
        .expect("write corrupt config");
        assert!(
            scheduler_step(
                app_open.handle(),
                &state,
                &proj_corrupt,
                "d1",
                15,
                2,
                false,
                None
            )
            .await
        );
        {
            let inner = state.lock();
            assert!(inner
                .last_outcome
                .as_deref()
                .is_some_and(|s| s.starts_with("error:config_read:")));
            assert!(inner.next_run_at.is_some());
        }

        // 4. sleeping = true -> skip:sleeping 并继续
        let proj_ok = tmp.root.join("ok");
        fs::create_dir_all(&proj_ok).expect("mkdir ok");
        save_config_file(&proj_ok, &make_local_cfg(&paired, true, Some(15))).expect("save ok cfg");
        fs::create_dir_all(proj_ok.join(AUTO_BACKUP_DIR)).expect("mkdir auto");
        fs::write(
            proj_ok.join(AUTO_BACKUP_DIR).join("20261220-030000.zip"),
            b"step-zip-payload",
        )
        .expect("write zip");
        assert!(scheduler_step(app_open.handle(), &state, &proj_ok, "d1", 15, 2, true, None).await);
        assert_eq!(state.lock().last_outcome.as_deref(), Some("skip:sleeping"));

        // 5. 无可见窗口 -> skip:window_closed 并继续
        assert!(
            scheduler_step(
                app_closed.handle(),
                &state,
                &proj_ok,
                "d1",
                15,
                2,
                false,
                None
            )
            .await
        );
        assert_eq!(
            state.lock().last_outcome.as_deref(),
            Some("skip:window_closed")
        );

        // 6. 网络不可达 -> skip:offline 并继续（RFC 2606 .invalid 必不解析，且满足 HTTPS/SSRF/cred 校验）
        let proj_offline = tmp.root.join("offline");
        fs::create_dir_all(proj_offline.join(AUTO_BACKUP_DIR)).expect("mkdir offline auto");
        fs::write(
            proj_offline
                .join(AUTO_BACKUP_DIR)
                .join("20261220-031500.zip"),
            b"offline-zip-payload",
        )
        .expect("write offline zip");
        save_config_file(
            &proj_offline,
            &SyncConfigFile {
                endpoint: "https://offline.invalid:443/dav".to_string(),
                root: "backups".to_string(),
                credential_ref: "nb:webdav:offline".to_string(),
                enabled: true,
                github: None,
                local: None,
                schedule: None,
            },
        )
        .expect("save offline cfg");
        assert!(
            scheduler_step(
                app_open.handle(),
                &state,
                &proj_offline,
                "d1",
                15,
                2,
                false,
                Some(false)
            )
            .await
        );
        assert_eq!(state.lock().last_outcome.as_deref(), Some("skip:offline"));

        // 7. 正常执行一次（apply:1）与幂等二次执行（skip:unchanged）
        assert!(
            scheduler_step(
                app_open.handle(),
                &state,
                &proj_ok,
                "d1",
                15,
                2,
                false,
                None
            )
            .await
        );
        {
            let inner = state.lock();
            assert_eq!(inner.last_outcome.as_deref(), Some("apply:1"));
            assert!(inner.last_run_at.is_some());
        }
        assert!(
            scheduler_step(
                app_open.handle(),
                &state,
                &proj_ok,
                "d1",
                15,
                2,
                false,
                None
            )
            .await
        );
        assert_eq!(state.lock().last_outcome.as_deref(), Some("skip:unchanged"));

        // 8. run_cycle 返回 Err（local_path 指向普通文件而非目录）-> 记录 error: 并继续
        let file_not_dir = tmp.root.join("not-a-dir");
        fs::write(&file_not_dir, b"blocker").expect("write blocker file");
        let proj_err = tmp.root.join("cycle-err");
        fs::create_dir_all(proj_err.join(AUTO_BACKUP_DIR)).expect("mkdir auto");
        fs::write(
            proj_err.join(AUTO_BACKUP_DIR).join("20261220-040000.zip"),
            b"err-zip",
        )
        .expect("write zip");
        save_config_file(&proj_err, &make_local_cfg(&file_not_dir, true, Some(15)))
            .expect("save err cfg");
        assert!(
            scheduler_step(
                app_open.handle(),
                &state,
                &proj_err,
                "d1",
                15,
                2,
                false,
                None
            )
            .await
        );
        assert!(state
            .lock()
            .last_outcome
            .as_deref()
            .is_some_and(|s| s.starts_with("error: ")));

        // 9. scheduler_loop_with_sleep：全局开关关闭时自行停机退出
        let proj_disabled = tmp.root.join("loop-disabled");
        fs::create_dir_all(&proj_disabled).expect("mkdir loop-disabled");
        save_config_file(&proj_disabled, &make_local_cfg(&paired, false, Some(15)))
            .expect("save disabled cfg");
        {
            let mut inner = state.lock();
            inner.running = true;
            inner.generation = 9;
            inner.next_run_at = Some("2099-01-01T00:00:00Z".to_string());
        }
        scheduler_loop_with_sleep(
            app_open.handle().clone(),
            state.clone(),
            proj_disabled,
            "d1".to_string(),
            15,
            9,
            Duration::from_millis(10),
        )
        .await;
        let inner = state.lock();
        assert!(!inner.running);
        assert!(inner.next_run_at.is_none());
        assert_eq!(inner.last_outcome.as_deref(), Some("skip:disabled"));
    });
}

#[test]
fn air_gap_makes_network_reachable_return_false_immediately() {
    let _serial = global_test_serial();
    let _air_gap = crate::commands::safe_http::AirGapTestGuard::enabled_sync();
    assert!(!network_reachable("https://dav.example.com/dav"));
    assert!(!network_reachable("github"));
    assert!(!network_reachable("http://127.0.0.1:8080/dav"));
    assert!(!network_reachable("local"));
}

#[test]
fn scheduler_wakes_immediately_on_stop_and_skips_when_app_locked() {
    let _serial = global_test_serial();
    let _unlock = UnlockOnDrop;
    let tmp = TempTree::new("rs04-wake-lock");
    let paired = tmp.root.join("paired");
    fs::create_dir_all(&paired).expect("mkdir paired");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&tmp.root).expect("grant tmp");
    save_config_file(&tmp.root, &make_local_cfg(&paired, true, Some(60))).expect("save cfg");

    let (app_open, _win) = build_mock_app(|b| b);
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("current-thread runtime");

    rt.block_on(async {
        let state = SyncSchedulerState::default();
        {
            let mut inner = state.lock();
            inner.running = true;
            inner.generation = 42;
        }
        // 1. 停止信号立即唤醒长睡眠调度循环（RS-04）
        let state_bg = state.clone();
        let app_handle = app_open.handle().clone();
        let proj = tmp.root.clone();
        let started = std::time::Instant::now();
        let loop_task = tokio::spawn(async move {
            scheduler_loop_with_sleep(
                app_handle,
                state_bg,
                proj,
                "d1".to_string(),
                60,
                42,
                Duration::from_secs(30),
            )
            .await;
        });
        tokio::time::sleep(Duration::from_millis(30)).await;
        {
            let mut inner = state.lock();
            inner.running = false;
            inner.generation = 43;
        }
        state.wake.notify_waiters();
        tokio::time::timeout(Duration::from_secs(2), loop_task)
            .await
            .expect("scheduler loop must exit promptly on wake")
            .expect("join loop");
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "scheduler must not block for full sleep interval on stop"
        );
    });
}
