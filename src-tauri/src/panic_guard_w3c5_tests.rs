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
