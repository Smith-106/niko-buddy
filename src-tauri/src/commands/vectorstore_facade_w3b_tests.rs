// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::path::PathBuf;

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-w3b2c-vecfacade-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

#[test]
fn w3b2c_facade_reconcile_pages_and_idle_compaction_dispatch() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build current_thread runtime");
    let tmp = TempDirGuard::new("dispatch");
    let proj = tmp.path.to_string_lossy().into_owned();

    crate::fs_scope::with_test_scope_override(false, None, || {
        rt.block_on(async {
            let skipped = vector_reconcile_pages(proj.clone(), vec![], None)
                .await
                .expect("empty reconcile skipped");
            assert!(skipped.skipped);

            let report = vector_reconcile_pages(proj.clone(), vec!["p-miss".into()], Some(false))
                .await
                .expect("read-only reconcile");
            assert_eq!(report.missing_pages, vec!["p-miss".to_string()]);

            let idle = vector_trigger_idle_compaction(proj.clone())
                .await
                .expect("idle compaction no-op");
            assert!(idle.is_none());
        });
    });

    crate::fs_scope::with_test_scope_override(true, None, || {
        rt.block_on(async {
            let err_rec = vector_reconcile_pages(proj.clone(), vec!["p1".into()], Some(true)).await;
            assert!(err_rec.is_err());
            let err_idle = vector_trigger_idle_compaction(proj.clone()).await;
            assert!(err_idle.is_err());
        });
    });
}

#[tokio::test]
async fn e4_2_all_9_vectorstore_commands_reject_when_app_locked() {
    fn assert_locked_err<T>(res: Result<T, String>, cmd: &str) {
        let err = match res {
            Ok(_) => panic!("{cmd} must reject when app is locked"),
            Err(err) => err,
        };
        assert!(
            err.contains(crate::app_lock::APP_LOCK_LOCKED_ERR),
            "{cmd} unexpected error: {err}"
        );
    }

    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    let p = "dummy-proj".to_string();
    assert_locked_err(
        vector_upsert_chunks(p.clone(), "p1".into(), vec![]).await,
        "vector_upsert_chunks",
    );
    assert_locked_err(
        vector_search_chunks(p.clone(), vec![0.1], 5).await,
        "vector_search_chunks",
    );
    assert_locked_err(
        vector_delete_page(p.clone(), "p1".into()).await,
        "vector_delete_page",
    );
    assert_locked_err(vector_count_chunks(p.clone()).await, "vector_count_chunks");
    assert_locked_err(
        vector_legacy_row_count(p.clone()).await,
        "vector_legacy_row_count",
    );
    assert_locked_err(vector_drop_legacy(p.clone()).await, "vector_drop_legacy");
    assert_locked_err(
        vector_run_startup_reconcile(p.clone(), vec![]).await,
        "vector_run_startup_reconcile",
    );
    assert_locked_err(
        vector_reconcile_pages(p.clone(), vec![], None).await,
        "vector_reconcile_pages",
    );
    assert_locked_err(
        vector_trigger_idle_compaction(p).await,
        "vector_trigger_idle_compaction",
    );
}
