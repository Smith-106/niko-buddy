// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::mcp_server::{RateLimiter, ServerState};

fn make_state() -> ServerState {
    ServerState {
        tokens: auth::ProfileTokens {
            writer_sub: "writer-tok-0001".to_string(),
            reviewer: "reviewer-tok-0002".to_string(),
            architect: "architect-tok-0003".to_string(),
            full_legacy: "full-tok-0004".to_string(),
        },
        port: 0,
        registry: Arc::new(crate::mcp_server::tools::build_registry()),
        ctx: Arc::new(crate::mcp_server::tools::ToolContext::for_test()),
        sessions: Arc::new(crate::mcp_server::session::SessionRegistry::new()),
        trusted_workspaces: Arc::new(
            crate::mcp_server::trusted_workspaces::TrustedWorkspacesStore::in_memory(),
        ),
        granted_scope: crate::mcp_server::session::SessionScope::Read,
        previous_tokens: None,
        live_tokens: RwLock::new(None),
        embedded_channel_secret: String::new(),
        revoked: std::sync::atomic::AtomicBool::new(false),
        rate_limiter: RateLimiter::default_policy(),
    }
}

#[test]
fn extension_id_and_origin_validation_and_allowlist_in_memory_ops() {
    assert!(!is_valid_extension_id("short"));
    assert!(!is_valid_extension_id("bad/extension/id/1234"));
    assert!(is_valid_extension_id("abcdefghijklmnop"));
    assert_eq!(
        normalize_extension_id("  AbCdEfGhIjKlMnOp  ").unwrap(),
        "abcdefghijklmnop"
    );
    assert!(normalize_extension_id("bad!").is_err());

    assert_eq!(
        parse_browser_extension_origin("chrome-extension://abcdefghijklmnop"),
        Some("abcdefghijklmnop")
    );
    assert_eq!(
        parse_browser_extension_origin("MOZ-EXTENSION://1234567890abcdef"),
        Some("1234567890abcdef")
    );
    assert_eq!(
        parse_browser_extension_origin("safari-web-extension://fedcba0987654321"),
        Some("fedcba0987654321")
    );
    assert_eq!(
        parse_browser_extension_origin("https://abcdefghijklmnop"),
        None
    );
    assert_eq!(
        parse_browser_extension_origin("chrome-extension://abcdefghijklmnop/path"),
        None
    );
    assert_eq!(parse_browser_extension_origin("no-scheme"), None);

    let empty = ClipperExtensionAllowlist::in_memory();
    assert!(!empty.is_load_failed());
    assert!(empty.list().is_empty());
    assert!(!empty.is_allowed_id("short"));
    assert!(!empty.is_allowed_origin("chrome-extension://abcdefghijklmnop"));
    assert!(format!("{empty:?}").contains("ClipperExtensionAllowlist"));

    let seeded = ClipperExtensionAllowlist::in_memory_with_ids([
        "BBBBBBBBBBBBBBBB",
        "aaaaaaaaaaaaaaaa",
        "aaaaaaaaaaaaaaaa",
        "invalid!",
    ]);
    assert_eq!(
        seeded.list(),
        vec![
            "aaaaaaaaaaaaaaaa".to_string(),
            "bbbbbbbbbbbbbbbb".to_string()
        ]
    );
    assert!(seeded.is_allowed_id("AAAAAAAAAAAAAAAA"));
    assert!(seeded.is_allowed_origin("chrome-extension://BBBBBBBBBBBBBBBB"));

    seeded.replace_ids(vec![
        "cccccccccccccccc".to_string(),
        "bad".to_string(),
        "cccccccccccccccc".to_string(),
    ]);
    assert_eq!(seeded.list(), vec!["cccccccccccccccc".to_string()]);

    // Cap enforcement at MAX_ALLOWED_CLIPPER_EXTENSIONS (64)
    let capped = ClipperExtensionAllowlist::in_memory();
    for i in 0..MAX_ALLOWED_CLIPPER_EXTENSIONS {
        let id = format!("ext-item-{i:08x}-ok");
        capped.add_id(&id).expect("add within cap");
    }
    // Duplicate existing ID stays idempotent even at cap
    capped
        .add_id("ext-item-00000000-ok")
        .expect("dup idempotent");
    let cap_err = capped
        .add_id("ext-item-overflow-ok")
        .expect_err("65th distinct ID must fail");
    assert!(cap_err.contains("limit reached"));
    let after_rm = capped.remove_id("ext-item-00000000-ok").expect("remove ok");
    assert_eq!(after_rm.len(), MAX_ALLOWED_CLIPPER_EXTENSIONS - 1);
}

#[test]
fn allowlist_disk_persistence_corrupt_fail_closed_and_symlink_guards() {
    let base = std::env::temp_dir().join(format!(
        "nb-clipper-auth-test-{}",
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&base).expect("create temp dir");

    // 1. Fresh load -> empty & healthy, add/remove persists atomically
    let store = ClipperExtensionAllowlist::load_from_app_data_dir(&base);
    assert!(!store.is_load_failed());
    let added = store.add_id("AAAABBBBCCCCDDDD").expect("add persisted");
    assert_eq!(added, vec!["aaaabbbbccccdddd".to_string()]);
    let reloaded = ClipperExtensionAllowlist::load_from_app_data_dir(&base);
    assert!(!reloaded.is_load_failed());
    assert_eq!(reloaded.list(), vec!["aaaabbbbccccdddd".to_string()]);
    let removed = reloaded.remove_id("aaaabbbbccccdddd").expect("remove");
    assert!(removed.is_empty());

    // 1b. Nested parent creation & deduplicating/filtering invalid entries on load
    let nested = base.join("nested").join("sub").join("allowlist.json");
    persist_ids_atomic(&nested, &["ddddccccbbbbaaaa".to_string()]).expect("nested persist");
    fs::write(
        &nested,
        r#"{"version":1,"allowedExtensionIds":["bad!","DDDDCCCCBBBBAAAA","ddddccccbbbbaaaa"]}"#,
    )
    .expect("write mixed allowlist");
    assert_eq!(
        read_persisted_ids(&nested).expect("read mixed"),
        vec!["ddddccccbbbbaaaa".to_string()]
    );

    // 2. Corrupt JSON -> fail-closed & refuses add/remove
    let corrupt_file = base.join("corrupt.json");
    fs::write(&corrupt_file, "{not-valid-json").expect("write corrupt");
    let corrupt = ClipperExtensionAllowlist::load_from_file(corrupt_file);
    assert!(corrupt.is_load_failed());
    assert!(corrupt.list().is_empty());
    assert!(corrupt.add_id("1111222233334444").is_err());
    assert!(corrupt.remove_id("1111222233334444").is_err());

    // 3. Directory at target path -> fail-closed
    let dir_target = base.join("dir-as-file.json");
    fs::create_dir_all(&dir_target).expect("dir target");
    let bad_dir = ClipperExtensionAllowlist::load_from_file(dir_target);
    assert!(bad_dir.is_load_failed());

    // 4. Symlink target & parent rejected on Unix
    #[cfg(unix)]
    {
        let real = base.join("real.json");
        fs::write(&real, r#"{"version":1,"allowedExtensionIds":[]}"#).unwrap();
        let sym_file = base.join("sym.json");
        std::os::unix::fs::symlink(&real, &sym_file).unwrap();
        let sym_store = ClipperExtensionAllowlist::load_from_file(sym_file);
        assert!(sym_store.is_load_failed());

        let real_dir = base.join("real-dir");
        fs::create_dir_all(&real_dir).unwrap();
        let sym_dir = base.join("sym-dir");
        std::os::unix::fs::symlink(&real_dir, &sym_dir).unwrap();
        assert!(persist_ids_atomic(&sym_dir.join("out.json"), &[]).is_err());
        assert!(check_no_symlink_target(&sym_dir.join("out.json")).is_err());
    }

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn clipper_live_auth_and_server_state_rotation_grace_and_sync() {
    let allowlist = Arc::new(ClipperExtensionAllowlist::in_memory_with_ids([
        "1111222233334444",
    ]));
    let mut live = ClipperLiveAuth::new("clip-tok-v1".to_string(), Arc::clone(&allowlist));
    let live_clone = live.clone();
    assert!(live_clone.is_origin_allowed("chrome-extension://1111222233334444"));
    let dbg = format!("{live:?}");
    assert!(dbg.contains("<redacted>"));
    assert!(!dbg.contains("clip-tok-v1"));

    let now = Instant::now();
    assert_eq!(
        live.verify_authorization(Some("Bearer clip-tok-v1"), now),
        Some(false)
    );
    assert_eq!(live.verify_authorization(Some("Bearer wrong"), now), None);
    assert!(live.is_origin_allowed("chrome-extension://1111222233334444"));

    // Rotate with grace window
    live.rotate_token("clip-tok-v2".to_string(), 60);
    let now2 = Instant::now();
    assert_eq!(
        live.verify_authorization(Some("Bearer clip-tok-v2"), now2),
        Some(false)
    );
    assert_eq!(
        live.verify_authorization(Some("Bearer clip-tok-v1"), now2),
        Some(true)
    );
    assert_eq!(
        live.verify_authorization(Some("Bearer clip-tok-v1"), now2 + Duration::from_secs(120)),
        None
    );
    live.clear_grace();
    assert_eq!(
        live.verify_authorization(Some("Bearer clip-tok-v1"), Instant::now()),
        None
    );
    live.replace_allowed_extensions(vec!["5555666677778888".to_string()]);
    assert!(live.is_origin_allowed("chrome-extension://5555666677778888"));
    assert!(!live.is_origin_allowed("chrome-extension://1111222233334444"));

    // ServerState integration (None -> Some overlay branches)
    let state = make_state();
    assert_eq!(
        state.authenticate_clipper(Some("Bearer clip-tok-a"), Instant::now()),
        None
    );
    assert!(!state.is_clipper_extension_origin_allowed("chrome-extension://1111222233334444"));
    state.sync_clipper_allowed_extensions(vec!["1111222233334444".to_string()]);

    // rotate when live_tokens is None -> initializes overlay
    state.rotate_clipper_token_in_place("clip-init-1".to_string(), 30);
    assert_eq!(
        state.authenticate_clipper(Some("Bearer clip-init-1"), Instant::now()),
        Some(false)
    );

    // configure_clipper_auth when overlay already exists
    state.configure_clipper_auth("clip-cfg-2".to_string(), Arc::clone(&allowlist));
    assert_eq!(
        state.authenticate_clipper(Some("Bearer clip-cfg-2"), Instant::now()),
        Some(false)
    );
    state.sync_clipper_allowed_extensions(vec!["9999aaaabbbbcccc".to_string()]);
    assert!(state.is_clipper_extension_origin_allowed("chrome-extension://9999aaaabbbbcccc"));

    // rotate when overlay exists with clipper=Some
    state.rotate_clipper_token_in_place("clip-cfg-3".to_string(), 30);
    assert_eq!(
        state.authenticate_clipper(Some("Bearer clip-cfg-3"), Instant::now()),
        Some(false)
    );
    assert_eq!(
        state.authenticate_clipper(Some("Bearer clip-cfg-2"), Instant::now()),
        Some(true)
    );

    // rotate when overlay exists with clipper=None
    let state2 = make_state();
    state2.configure_clipper_auth("clip-first".to_string(), Arc::clone(&allowlist));
    state2
        .live_tokens
        .write()
        .unwrap()
        .as_mut()
        .unwrap()
        .clipper = None;
    assert_eq!(
        state2.authenticate_clipper(Some("Bearer clip-first"), Instant::now()),
        None
    );
    assert!(!state2.is_clipper_extension_origin_allowed("chrome-extension://1111222233334444"));
    state2.sync_clipper_allowed_extensions(vec!["1111222233334444".to_string()]);
    state2.rotate_clipper_token_in_place("clip-second".to_string(), 0);
    assert_eq!(
        state2.authenticate_clipper(Some("Bearer clip-second"), Instant::now()),
        Some(false)
    );

    // rotate_token with whitespace previous token and grace_secs > 0 sets previous_token = None
    let mut blank_live = ClipperLiveAuth::new("   ".to_string(), Arc::clone(&allowlist));
    blank_live.rotate_token("clip-nonblank".to_string(), 60);
    assert_eq!(
        blank_live.verify_authorization(Some("Bearer    "), Instant::now()),
        None
    );
    assert_eq!(
        blank_live.verify_authorization(Some("Bearer clip-nonblank"), Instant::now()),
        Some(false)
    );

    // Builtin allowlist helper covers match & mismatch branches
    let empty_al = ClipperExtensionAllowlist::in_memory();
    assert!(empty_al.is_allowed_id_with_builtins("aaaabbbbccccdddd", &["AAAABBBBCCCCDDDD"]));
    assert!(!empty_al.is_allowed_id_with_builtins("eeeeffff00001111", &["AAAABBBBCCCCDDDD"]));

    // persist_ids_atomic / add_id / remove_id propagate create_dir_all ENOTDIR failure
    let tmp_err_dir = std::env::temp_dir().join(format!(
        "nb-clipper-auth-enotdir-{}",
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&tmp_err_dir).expect("create tmp dir");
    let blocker = tmp_err_dir.join("plain-file");
    fs::write(&blocker, b"x").expect("write blocker");
    let blocked_allowlist =
        ClipperExtensionAllowlist::load_from_file(blocker.join("allowlist.json"));
    assert!(!blocked_allowlist.is_load_failed());
    assert!(blocked_allowlist.add_id("aaaabbbbccccdddd").is_err());
    assert!(blocked_allowlist.remove_id("aaaabbbbccccdddd").is_err());
    let _ = fs::remove_dir_all(&tmp_err_dir);
}
