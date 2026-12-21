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

#[test]
fn check_hard_rules_with_reports_every_violation_branch() {
    // Baseline passes.
    check_hard_rules_with(
        &decision_for,
        &requires_audit,
        &requires_snapshot,
        false,
        "credential_ref",
        false,
    )
    .expect("baseline hard rules pass");

    // Rule 1: SkillImport allowing StatusJson.
    let err1 = check_hard_rules_with(
        &|s, t| {
            if s == WriteSource::SkillImport && t == WriteTarget::StatusJson {
                WriteDecision::Allow
            } else {
                decision_for(s, t)
            }
        },
        &requires_audit,
        &requires_snapshot,
        false,
        "credential_ref",
        false,
    )
    .unwrap_err();
    assert!(err1.contains("hard rule 1 violated"), "{err1}");

    // Rule 2: ExternalFetch not denying Canon (RequireGate).
    let err2 = check_hard_rules_with(
        &|s, t| {
            if s == WriteSource::ExternalFetch && t == WriteTarget::Canon {
                WriteDecision::RequireGate
            } else {
                decision_for(s, t)
            }
        },
        &requires_audit,
        &requires_snapshot,
        false,
        "credential_ref",
        false,
    )
    .unwrap_err();
    assert!(err2.contains("hard rule 2 violated"), "{err2}");

    // Rule 3: AiSuggestion allowing UserAssetRef.
    let err3 = check_hard_rules_with(
        &|s, t| {
            if s == WriteSource::AiSuggestion && t == WriteTarget::UserAssetRef {
                WriteDecision::Allow
            } else {
                decision_for(s, t)
            }
        },
        &requires_audit,
        &requires_snapshot,
        false,
        "credential_ref",
        false,
    )
    .unwrap_err();
    assert!(err3.contains("hard rule 3 violated"), "{err3}");

    // Rule 4 (C-001): ExternalAgent not denying StatusJson.
    let err4a = check_hard_rules_with(
        &|s, t| {
            if s == WriteSource::ExternalAgent && t == WriteTarget::StatusJson {
                WriteDecision::RequireGate
            } else {
                decision_for(s, t)
            }
        },
        &requires_audit,
        &requires_snapshot,
        false,
        "credential_ref",
        false,
    )
    .unwrap_err();
    assert!(err4a.contains("hard rule 4 violated (C-001)"), "{err4a}");

    // Rule 4 (C-007): ExternalAgent not denying UserAssetBody.
    let err4b = check_hard_rules_with(
        &|s, t| {
            if s == WriteSource::ExternalAgent && t == WriteTarget::UserAssetBody {
                WriteDecision::RequireGate
            } else {
                decision_for(s, t)
            }
        },
        &requires_audit,
        &requires_snapshot,
        false,
        "credential_ref",
        false,
    )
    .unwrap_err();
    assert!(err4b.contains("hard rule 4 violated (C-007)"), "{err4b}");

    // Rule 5 (C-008): audit switchable.
    let err5a = check_hard_rules_with(
        &decision_for,
        &requires_audit,
        &requires_snapshot,
        true,
        "credential_ref",
        false,
    )
    .unwrap_err();
    assert!(err5a.contains("audit must not be switchable"), "{err5a}");

    // Rule 5 (C-008): permitted external write without audit.
    let err5b = check_hard_rules_with(
        &decision_for,
        &|_, _| false,
        &requires_snapshot,
        false,
        "credential_ref",
        false,
    )
    .unwrap_err();
    assert!(err5b.contains("without audit"), "{err5b}");

    // Rule 5 (C-002): snapshot required without audit (on non-external source so C-008 passes first).
    let err5c = check_hard_rules_with(
        &decision_for,
        &requires_audit,
        &|s, t| s == WriteSource::UserEdit && t == WriteTarget::Canon,
        false,
        "credential_ref",
        false,
    )
    .unwrap_err();
    assert!(err5c.contains("requires snapshot"), "{err5c}");

    // Rule 6 (C-009): wrong credential projection field.
    let err6a = check_hard_rules_with(
        &decision_for,
        &requires_audit,
        &requires_snapshot,
        false,
        "api_key",
        false,
    )
    .unwrap_err();
    assert!(err6a.contains("credential_ref"), "{err6a}");

    // Rule 6 (C-009): credential plaintext exposed.
    let err6b = check_hard_rules_with(
        &decision_for,
        &requires_audit,
        &requires_snapshot,
        false,
        "credential_ref",
        true,
    )
    .unwrap_err();
    assert!(err6b.contains("credential plaintext"), "{err6b}");

    // Rule 6 (C-009): external source allowing Other.
    let err6c = check_hard_rules_with(
        &|s, t| {
            if s == WriteSource::ExternalAgent && t == WriteTarget::Other {
                WriteDecision::Allow
            } else {
                decision_for(s, t)
            }
        },
        &requires_audit,
        &requires_snapshot,
        false,
        "credential_ref",
        false,
    )
    .unwrap_err();
    assert!(err6c.contains("arbitrary paths"), "{err6c}");
}
