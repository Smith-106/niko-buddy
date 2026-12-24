// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::panic::{catch_unwind, AssertUnwindSafe};

use super::*;

#[test]
fn session_remove_and_same_timestamp_eviction_tiebreak() {
    let reg = SessionRegistry::new();
    let mut ids = Vec::with_capacity(MAX_SESSIONS);
    for _ in 0..MAX_SESSIONS {
        ids.push(reg.create_at_with_client_profile_and_token(
            SessionScope::Read,
            50_000,
            None,
            None,
            ToolProfile::WriterSub,
            ToolProfile::WriterSub,
        ));
    }
    assert_eq!(reg.len(), MAX_SESSIONS);

    let extra = reg.create_at_with_client_profile_and_token(
        SessionScope::Project,
        50_000,
        None,
        None,
        ToolProfile::Architect,
        ToolProfile::Architect,
    );
    assert_eq!(reg.len(), MAX_SESSIONS);
    assert_eq!(reg.scope_of(&extra), Some(SessionScope::Project));

    assert!(reg.remove(&extra));
    assert!(!reg.remove(&extra));
    assert_eq!(reg.scope_of(&extra), None);
}

#[test]
fn session_project_binding_cache_and_alias_edge_cases() {
    let reg = SessionRegistry::new();
    let sid = reg.create(SessionScope::Project);

    assert_eq!(reg.bind_verified_project(&sid, "   "), None);
    assert_eq!(reg.bind_verified_project("missing-sid", "/proj/a"), None);
    let gen = reg
        .bind_verified_project(&sid, "/proj/a")
        .expect("bind verified project");
    assert!(reg.is_verified_bound_project(&sid, gen, "/proj/a"));
    assert!(!reg.is_verified_bound_project(&sid, gen + 1, "/proj/a"));

    assert_eq!(reg.bind_project_if_unbound(&sid, "   "), None);
    assert_eq!(reg.bind_project_if_unbound("missing-sid", "/proj/a"), None);

    let sid2 = reg.create(SessionScope::Project);
    let gen2 = reg.bind_project(&sid2, "/proj/b").expect("bind project");
    assert!(!reg.is_verified_bound_project(&sid2, gen2, "/proj/b"));
    reg.cache_verified_bound_project(&sid2, gen2 + 1, "/proj/b");
    assert!(!reg.is_verified_bound_project(&sid2, gen2, "/proj/b"));
    reg.cache_verified_bound_project(&sid2, gen2, "/proj/b");
    assert!(reg.is_verified_bound_project(&sid2, gen2, "/proj/b"));
    reg.cache_verified_bound_project("missing-sid", gen2, "/proj/b");

    reg.cache_frontend_project_alias(&sid2, "/proj/b", "   ");
    assert_eq!(
        reg.bound_project_and_alias_of(&sid2),
        Some(("/proj/b".to_string(), None))
    );
    reg.cache_frontend_project_alias(&sid2, "/proj/b", "/PROJ/B");
    assert_eq!(
        reg.bound_project_and_alias_of(&sid2),
        Some(("/proj/b".to_string(), Some("/PROJ/B".to_string())))
    );
    reg.cache_frontend_project_alias(&sid2, "/proj/b", "/proj/b");
    assert_eq!(
        reg.bound_project_and_alias_of(&sid2),
        Some(("/proj/b".to_string(), None))
    );
    reg.cache_frontend_project_alias("missing-sid", "/proj/b", "/PROJ/B");
    assert_eq!(reg.bound_project_and_alias_of("missing-sid"), None);
}

#[test]
fn session_registry_recovers_from_poisoned_mutex() {
    let reg = SessionRegistry::new();
    let sid = reg.create(SessionScope::Read);

    let poisoned = catch_unwind(AssertUnwindSafe(|| {
        let _guard = reg.table.lock().expect("acquire table lock");
        panic!("simulate mutex poison");
    }));
    assert!(poisoned.is_err());

    assert_eq!(reg.len(), 1);
    assert!(reg.remove(&sid));
    assert!(reg.is_empty());
}

#[test]
fn session_tool_naming_style_and_legacy_create_wrapper() {
    assert_eq!(ToolNamingStyle::parse("dot"), Some(ToolNamingStyle::Dot));
    assert_eq!(
        ToolNamingStyle::parse("underscore"),
        Some(ToolNamingStyle::Underscore)
    );
    assert_eq!(ToolNamingStyle::parse("unknown"), None);
    assert_eq!(ToolNamingStyle::Dot.as_str(), "dot");
    assert_eq!(ToolNamingStyle::Underscore.as_str(), "underscore");
    assert_eq!(
        ToolNamingStyle::Dot.format_tool_name("project.state"),
        "project.state"
    );
    assert_eq!(
        ToolNamingStyle::Underscore.format_tool_name("project.state"),
        "project_state"
    );

    let reg = SessionRegistry::new();
    let sid_dot = reg.create_with_client_profile_and_token(
        SessionScope::Project,
        Some("legacy-client".to_string()),
        Some("1.0".to_string()),
        ToolProfile::WriterSub,
        ToolProfile::FullLegacy,
    );
    assert_eq!(
        reg.validate_and_touch(
            &sid_dot,
            ToolProfile::FullLegacy,
            Some(ToolProfile::WriterSub)
        ),
        ValidateSessionOutcome::Valid {
            scope: SessionScope::Project,
            profile: ToolProfile::WriterSub,
            tool_naming: ToolNamingStyle::Dot,
            exposure_mode: ToolExposureMode::Full,
        }
    );

    let sid_under = reg.create_with_client_profile_token_and_naming(
        SessionScope::Read,
        Some("antigravity-client".to_string()),
        Some("1.6.1".to_string()),
        ToolProfile::Reviewer,
        ToolProfile::Reviewer,
        ToolNamingStyle::Underscore,
    );
    assert_eq!(
        reg.validate_and_touch(&sid_under, ToolProfile::Reviewer, None),
        ValidateSessionOutcome::Valid {
            scope: SessionScope::Read,
            profile: ToolProfile::Reviewer,
            tool_naming: ToolNamingStyle::Underscore,
            exposure_mode: ToolExposureMode::Full,
        }
    );
}
