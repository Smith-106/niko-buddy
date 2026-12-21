// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::mcp_server::protocol::INVALID_PARAMS;

#[test]
fn drafts_gate_check_and_diff_reject_non_string_ids_and_accept_text() {
    for bad in [
        json!({ "draftId": 123 }),
        json!({ "chapter": 123 }),
        json!({ "text": "   " }),
    ] {
        let res = build_gate_check_mechanical_query(&bad);
        assert!(res.is_err(), "expected error for {bad}");
        if let Err(err) = res {
            assert_eq!(err.code, INVALID_PARAMS);
        }
    }

    let ok_text = build_gate_check_mechanical_query(&json!({ "text": "第一章 正文内容" }))
        .expect("valid text query");
    assert_eq!(ok_text.op, "gate-check-mechanical");

    for bad in [
        json!({ "baseDraftId": 123, "targetDraftId": "d-2" }),
        json!({ "baseDraftId": "d-1", "targetDraftId": 123 }),
        json!({ "draftId": 123 }),
    ] {
        let res = build_draft_diff_query(&bad);
        assert!(res.is_err(), "expected error for {bad}");
        if let Err(err) = res {
            assert_eq!(err.code, INVALID_PARAMS);
        }
    }
}
