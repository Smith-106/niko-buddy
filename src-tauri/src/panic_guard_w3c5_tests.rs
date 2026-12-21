// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[test]
fn w3c5_format_panic_location_handles_none_and_some() {
    assert_eq!(format_panic_location(None), "<unknown>");
    let loc = std::panic::Location::caller();
    let formatted = format_panic_location(Some(loc));
    assert!(
        formatted.contains("panic_guard_w3c5_tests.rs"),
        "{formatted}"
    );
    assert!(formatted.contains(':'), "{formatted}");
}

#[test]
fn w3c5_format_blocking_join_err_and_map_result_variants() {
    assert_eq!(
        format_blocking_join_err("demo_cmd", &"cancelled"),
        "Task join error in demo_cmd: cancelled"
    );
    assert_eq!(
        map_blocking_join_result::<i32, &str>("demo_cmd", Ok(Ok(9))),
        Ok(9)
    );
    assert_eq!(
        map_blocking_join_result::<i32, &str>("demo_cmd", Ok(Err("inner".to_string()))),
        Err("inner".to_string())
    );
    assert_eq!(
        map_blocking_join_result::<i32, &str>("demo_cmd", Err("join boom")),
        Err("Task join error in demo_cmd: join boom".to_string())
    );
}

#[tokio::test]
async fn w3c5_run_guarded_async_passes_through_ok_and_err() {
    let ok_val = run_guarded_async("async_ok", async { Ok::<i32, String>(42) }).await;
    assert_eq!(ok_val, Ok(42));

    let err_val = run_guarded_async("async_err", async {
        Err::<i32, String>("boom".to_string())
    })
    .await;
    assert_eq!(err_val, Err("boom".to_string()));
}

#[test]
fn w3c8_dynamic_string_panic_payload_and_non_ascii_truncate_boundaries() {
    let secret_tok = "sk-proj-1234567890abcdef";
    let dynamic_msg = format!("dynamic boom token={secret_tok}");
    let n = 42;
    let dynamic_msg_async = format!("async dynamic boom {n}");

    let sync_err = run_guarded::<(), _>("dyn_sync", || {
        panic!("{}", dynamic_msg);
    })
    .expect_err("dynamic String panic must be caught");
    assert!(sync_err.contains("dynamic boom token="), "{sync_err}");
    assert!(!sync_err.contains("sk-proj-1234567890abcdef"), "{sync_err}");

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build runtime");
    let async_err = rt
        .block_on(run_guarded_async::<(), _>("dyn_async", async move {
            panic!("{}", dynamic_msg_async);
        }))
        .expect_err("async dynamic String panic must be caught");
    assert!(async_err.contains("async dynamic boom 42"), "{async_err}");

    // Non-ASCII UTF-8 boundaries: 3-byte CJK and 4-byte emoji.
    let cjk = "你好";
    assert_eq!(truncate_utf8_bytes(cjk, 6), "你好");
    assert_eq!(truncate_utf8_bytes(cjk, 0), "...(truncated)");
    assert_eq!(truncate_utf8_bytes(cjk, 1), "...(truncated)");
    assert_eq!(truncate_utf8_bytes(cjk, 2), "...(truncated)");
    assert_eq!(truncate_utf8_bytes(cjk, 3), "你...(truncated)");
    assert_eq!(truncate_utf8_bytes(cjk, 4), "你...(truncated)");
    assert_eq!(truncate_utf8_bytes(cjk, 5), "你...(truncated)");

    let emoji = "🚀✨";
    assert_eq!(truncate_utf8_bytes(emoji, 8), "🚀✨");
    assert_eq!(truncate_utf8_bytes(emoji, 3), "...(truncated)");
    assert_eq!(truncate_utf8_bytes(emoji, 5), "🚀...(truncated)");
}

#[tokio::test]
async fn w3c9_run_scope_guarded_blocking_pool_paths() {
    assert!(!crate::fs_scope::has_test_scope_override());
    assert_eq!(
        run_scope_guarded_blocking("scope_blk_ok", || Ok::<i32, String>(21)).await,
        Ok(21)
    );
    assert_eq!(
        run_scope_guarded_blocking::<i32, _>("scope_blk_err", || Err("scope err".to_string()))
            .await,
        Err("scope err".to_string())
    );
    let err = run_scope_guarded_blocking::<(), _>("scope_blk_panic", || {
        panic!("scope boom with sk-proj-1234567890abcdef");
    })
    .await
    .expect_err("blocking panic must become Err");
    assert!(
        err.contains("Internal error in scope_blk_panic"),
        "got: {err}"
    );
    assert!(
        !err.contains("sk-proj-1234567890abcdef"),
        "secret leaked: {err}"
    );
}

#[test]
fn w3c9_run_scope_guarded_blocking_inline_when_override_active() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build runtime");
    let (ok_res, err_res) = crate::fs_scope::with_test_scope_override(true, None, || {
        assert!(crate::fs_scope::has_test_scope_override());
        let ok = rt.block_on(run_scope_guarded_blocking("scope_inline_ok", || {
            assert!(crate::fs_scope::has_test_scope_override());
            Ok::<i32, String>(99)
        }));
        let err = rt.block_on(run_scope_guarded_blocking::<i32, _>(
            "scope_inline_err",
            || {
                assert!(crate::fs_scope::has_test_scope_override());
                Err("inline err".to_string())
            },
        ));
        (ok, err)
    });
    assert_eq!(ok_res, Ok(99));
    assert_eq!(err_res, Err("inline err".to_string()));
}
