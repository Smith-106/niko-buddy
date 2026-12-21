// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::{build_mock_app, global_test_serial};

#[test]
fn w3c5_windowless_reopen_and_repeated_dyn_focus_callback() {
    let _serial = global_test_serial();
    let windowless = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .expect("build windowless mock app");
    handle_reopen_visibility(windowless.handle(), true);
    handle_reopen_visibility(windowless.handle(), false);

    let (app, _win) = build_mock_app(|b| b);
    let mut focus_count = 0usize;
    let mut on_focus = |_w: &tauri::WebviewWindow<tauri::test::MockRuntime>| {
        focus_count += 1;
    };
    focus_existing_main_window(app.handle(), &mut on_focus);
    handle_run_event_inner(app.handle(), tauri::RunEvent::Ready, &mut on_focus);
    assert_eq!(focus_count, 2);
}
