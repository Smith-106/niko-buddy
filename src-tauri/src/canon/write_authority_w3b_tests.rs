// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[test]
fn write_target_as_str_and_truth_surface_cover_all_variants() {
    let expected = [
        (WriteTarget::StatusJson, "status_json", true),
        (WriteTarget::SchemaDoc, "schema_doc", true),
        (WriteTarget::Canon, "canon", true),
        (WriteTarget::Reference, "reference", true),
        (WriteTarget::Procedure, "procedure", false),
        (WriteTarget::Drafts, "drafts", false),
        (WriteTarget::MarketCache, "market_cache", false),
        (WriteTarget::UserAssetRef, "user_asset_ref", false),
        (WriteTarget::UserAssetBody, "user_asset_body", false),
        (WriteTarget::Other, "other", false),
    ];
    assert_eq!(expected.len(), ALL_WRITE_TARGETS.len());
    for (target, label, truth) in expected {
        assert_eq!(target.as_str(), label);
        assert_eq!(target.is_truth_surface(), truth);
    }
}

#[test]
fn write_decision_helpers_and_escape_json_cover_control_chars() {
    assert_eq!(WriteDecision::Allow.as_str(), "allow");
    assert_eq!(WriteDecision::RequireGate.as_str(), "require_gate");
    assert_eq!(WriteDecision::Deny.as_str(), "deny");
    assert!(WriteDecision::Allow.is_permitted());
    assert!(WriteDecision::RequireGate.is_permitted());
    assert!(!WriteDecision::Deny.is_permitted());

    assert_eq!(
        escape_json("\r\n\t\"\\\u{0007}ok"),
        "\\r\\n\\t\\\"\\\\\\u0007ok"
    );
    let rec = audit_record(
        WriteSource::ExternalAgent,
        Path::new("canon/ch1\r.md"),
        WriteDecision::Allow,
    );
    let line = audit_line(&rec);
    assert!(line.contains("\\r.md"), "{line}");
    assert!(line.contains("\"target\":\"canon\""), "{line}");
}
