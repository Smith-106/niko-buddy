// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::sync::atomic::Ordering;

#[tokio::test]
async fn w3c7_parse_log_level_and_log_diagnostic_cover_info_warning_and_trace() {
    assert_eq!(parse_log_level(Some("warning")), log::Level::Warn);
    assert_eq!(parse_log_level(Some("info")), log::Level::Info);
    assert_eq!(parse_log_level(Some("trace")), log::Level::Debug);
    assert_eq!(parse_log_level(Some("other")), log::Level::Debug);
    assert_eq!(parse_log_level(Some("  ERROR  ")), log::Level::Error);

    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    crate::app_lock::__set_unlocked_for_test(true);
    let before = TEST_LOGGED_COUNT.load(Ordering::SeqCst);

    log_diagnostic("info message".into(), Some("info".into())).await;
    log_diagnostic("warning message".into(), Some("warning".into())).await;
    log_diagnostic("trace message".into(), Some("trace".into())).await;

    assert_eq!(TEST_LOGGED_COUNT.load(Ordering::SeqCst), before + 3);
}
