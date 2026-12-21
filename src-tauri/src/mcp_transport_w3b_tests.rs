use std::path::PathBuf;
use std::time::SystemTime;

use super::*;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir =
            std::env::temp_dir().join(format!("niko-mcp-tr-w3b-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn cache_evicts_when_exceeding_capacity_and_effective_policy_flags_work() {
    let prefix = format!("w3b-cap-{}-", uuid::Uuid::new_v4());
    let now = Some(SystemTime::now());
    let mut keys = Vec::new();
    for i in 0..=TRANSPORT_CONFIG_CACHE_MAX_ENTRIES + 1 {
        let key = format!("{prefix}{i}");
        store_cached_transport_config(key.clone(), now, i as u64, TransportConfig::default());
        keys.push(key);
    }
    let len_after = lock_recover(transport_config_cache()).len();
    assert!(len_after <= TRANSPORT_CONFIG_CACHE_MAX_ENTRIES);
    for key in &keys {
        evict_cached_transport_config(key);
    }

    let stdio_policy = EffectiveTransportPolicy {
        transport: "stdio".to_string(),
        allow_http: false,
        allow_loopback: false,
        allow_plaintext_http: false,
        endpoint: None,
    };
    assert!(!stdio_policy.is_remote());
    assert!(stdio_policy.may_connect_remote());

    let http_denied = EffectiveTransportPolicy {
        transport: "http".to_string(),
        allow_http: false,
        allow_loopback: false,
        allow_plaintext_http: false,
        endpoint: None,
    };
    assert!(http_denied.is_remote());
    assert!(!http_denied.may_connect_remote());

    let sse_allowed = EffectiveTransportPolicy {
        transport: "sse".to_string(),
        allow_http: true,
        allow_loopback: false,
        allow_plaintext_http: false,
        endpoint: Some("https://example.com/sse".to_string()),
    };
    assert!(sse_allowed.is_remote());
    assert!(sse_allowed.may_connect_remote());
}

#[test]
fn resolve_for_server_rejects_invalid_global_and_override_transports() {
    let bad_global = TransportConfig {
        transport: "grpc".to_string(),
        ..TransportConfig::default()
    };
    assert!(bad_global.resolve_for_server("any").is_err());

    let mut cfg = TransportConfig {
        transport: "http".to_string(),
        allow_http: true,
        ..TransportConfig::default()
    };
    cfg.servers.insert(
        "inherit".to_string(),
        ServerTransportOverride {
            transport: None,
            allow_http: None,
            allow_loopback: Some(true),
            allow_plaintext_http: None,
            endpoint: Some("  https://example.com/mcp  ".to_string()),
        },
    );
    let inherited = cfg.resolve_for_server("inherit").expect("inherit base");
    assert_eq!(inherited.transport, "http");
    assert!(inherited.allow_http);
    assert!(inherited.allow_loopback);
    assert_eq!(
        inherited.endpoint.as_deref(),
        Some("https://example.com/mcp")
    );

    cfg.servers.insert(
        "bad-ov".to_string(),
        ServerTransportOverride {
            transport: Some("carrier".to_string()),
            ..ServerTransportOverride::default()
        },
    );
    assert!(cfg.resolve_for_server("bad-ov").is_err());
}

#[test]
fn load_save_and_override_cover_corruption_and_io_error_paths() {
    let temp = TempDirGuard::new("corrupt-io");
    let cfg_path = transport_config_path(&temp.0);
    let key = format!("w3b-key-{}", uuid::Uuid::new_v4());

    // Valid save -> cached read hit -> invalidation on corrupt overwrite.
    let saved = set_mode(&temp.0, "http", true).expect("save valid");
    let first = load_config_strict_with_key(&temp.0, Some(&key)).expect("first load");
    let second = load_config_strict_with_key(&temp.0, Some(&key)).expect("cached load");
    assert_eq!(first, saved);
    assert_eq!(second, saved);

    std::fs::write(&cfg_path, "{broken json").expect("write corrupt config");
    let err = load_config_strict_with_key(&temp.0, Some(&key))
        .expect_err("corrupt json must fail strict load");
    assert!(err.contains("parse config"), "{err}");
    assert!(!lock_recover(transport_config_cache()).contains_key(&key));

    let fallback = load_config_with_key(&temp.0, Some(&key));
    assert_eq!(fallback, TransportConfig::default());

    let mode_err = set_mode_with_policy(&temp.0, "http", true, false, false)
        .expect_err("corrupt config blocks set_mode_with_policy");
    assert!(mode_err.contains("parse config"), "{mode_err}");

    let empty_id_err = set_server_override(&temp.0, "   ", None).expect_err("empty server_id");
    assert!(empty_id_err.contains("must not be empty"), "{empty_id_err}");

    let ov_corrupt_err = set_server_override(&temp.0, "srv", None)
        .expect_err("corrupt config blocks set_server_override");
    assert!(ov_corrupt_err.contains("parse config"), "{ov_corrupt_err}");

    // Valid file: override rejects unknown transport and missing allow_http.
    let _ = std::fs::remove_file(&cfg_path);
    set_mode(&temp.0, "stdio", false).expect("reset stdio");
    assert!(set_server_override(
        &temp.0,
        "srv",
        Some(ServerTransportOverride {
            transport: Some("bogus".to_string()),
            ..ServerTransportOverride::default()
        }),
    )
    .is_err());
    let no_optin = set_server_override(
        &temp.0,
        "srv",
        Some(ServerTransportOverride {
            transport: Some("http".to_string()),
            allow_http: None,
            ..ServerTransportOverride::default()
        }),
    )
    .expect_err("remote override without allow_http must fail");
    assert!(no_optin.contains("allow_http"), "{no_optin}");

    // Replace config file with a directory to force read_to_string non-NotFound error.
    let _ = std::fs::remove_file(&cfg_path);
    std::fs::create_dir_all(&cfg_path).expect("create dir at config path");
    let read_err = load_config_strict_with_key(&temp.0, Some(&key))
        .expect_err("directory at config path must fail read_to_string");
    assert!(read_err.contains("read config"), "{read_err}");
    evict_cached_transport_config(&key);
}

#[test]
fn save_config_fails_when_parent_is_regular_file() {
    let temp = TempDirGuard::new("parent-file");
    let parent_file = temp.0.join(".niko-buddy");
    std::fs::write(&parent_file, b"not a dir").expect("write blocking file");

    let err = save_config(&temp.0, &TransportConfig::default())
        .expect_err("create_dir_all must fail when .niko-buddy is a file");
    assert!(err.contains("create config dir failed"), "{err}");

    #[cfg(unix)]
    {
        let key = format!("w3b-enotdir-{}", uuid::Uuid::new_v4());
        let meta_err = load_config_strict_with_key(&temp.0, Some(&key))
            .expect_err("ENOTDIR metadata error must fail closed");
        assert!(meta_err.contains("read config"), "{meta_err}");
        evict_cached_transport_config(&key);
    }

    // L351/L396: set_mode_with_policy and set_server_override propagate save_config errors.
    assert!(set_mode_with_policy(&temp.0, "http", true, false, false).is_err());
    assert!(set_server_override(&temp.0, "srv-fail", None).is_err());
}

#[test]
fn w3c5_cache_miss_on_change_and_write_error_on_dir_target() {
    let temp = TempDirGuard::new("w3c5-cache-write");
    let cfg_path = transport_config_path(&temp.0);
    let key = format!("w3c5-key-{}", uuid::Uuid::new_v4());

    let saved = set_mode(&temp.0, "stdio", false).expect("save stdio");
    assert_eq!(
        load_config_strict_with_key(&temp.0, Some(&key)).expect("prime cache"),
        saved
    );
    // Overwrite with different length to hit cache mismatch branch (L238).
    std::fs::write(
        &cfg_path,
        r#"{"transport":"http","allow_http":true,"allow_loopback":true,"allow_plaintext_http":false}"#,
    )
    .expect("overwrite config");
    let reloaded = load_config_strict_with_key(&temp.0, Some(&key)).expect("reload changed");
    assert_eq!(reloaded.transport, "http");
    assert!(reloaded.allow_http);

    // Replace config file with a directory so save_config fails at atomic write (L300).
    let _ = std::fs::remove_file(&cfg_path);
    std::fs::create_dir_all(&cfg_path).expect("dir at config path");
    assert!(save_config(&temp.0, &TransportConfig::default()).is_err());
    evict_cached_transport_config(&key);
}

#[test]
fn w3c7_cache_update_at_capacity_and_mtime_mismatch_paths() {
    let prefix = format!("w3c7-cap-{}-", uuid::Uuid::new_v4());
    let now = Some(SystemTime::now());
    let mut keys = Vec::with_capacity(TRANSPORT_CONFIG_CACHE_MAX_ENTRIES + 1);
    for i in 0..TRANSPORT_CONFIG_CACHE_MAX_ENTRIES {
        let k = format!("{prefix}{i}");
        store_cached_transport_config(k.clone(), now, i as u64, TransportConfig::default());
        keys.push(k);
    }
    // Updating an existing key at capacity skips victim eviction.
    store_cached_transport_config(
        keys[0].clone(),
        now,
        999,
        TransportConfig {
            allow_http: true,
            ..TransportConfig::default()
        },
    );
    // Inserting a new key at capacity triggers victim eviction (L47).
    let extra = format!("{prefix}extra");
    store_cached_transport_config(extra.clone(), now, 1, TransportConfig::default());
    keys.push(extra);
    assert!(lock_recover(transport_config_cache()).len() <= TRANSPORT_CONFIG_CACHE_MAX_ENTRIES);
    for k in &keys {
        evict_cached_transport_config(k);
    }

    // Same-length overwrite with bumped mtime exercises cache mtime mismatch branch (L238).
    let temp = TempDirGuard::new("w3c7-mtime");
    let cfg_path = transport_config_path(&temp.0);
    let key = format!("w3c7-mtime-{}", uuid::Uuid::new_v4());
    let body_a = r#"{"transport":"http","allow_http":true,"allow_loopback":true ,"allow_plaintext_http":false}"#;
    let body_b = r#"{"transport":"http","allow_http":true,"allow_loopback":false,"allow_plaintext_http":true }"#;
    assert_eq!(body_a.len(), body_b.len());
    std::fs::create_dir_all(cfg_path.parent().expect("config parent")).expect("mkdir");
    std::fs::write(&cfg_path, body_a).expect("write body_a");
    let first = load_config_strict_with_key(&temp.0, Some(&key)).expect("load body_a");
    assert!(first.allow_loopback);
    assert!(!first.allow_plaintext_http);
    let mtime_a = std::fs::metadata(&cfg_path)
        .expect("meta a")
        .modified()
        .expect("mtime a");

    std::fs::write(&cfg_path, body_b).expect("write body_b");
    let f = std::fs::OpenOptions::new()
        .write(true)
        .open(&cfg_path)
        .expect("open body_b");
    f.set_modified(mtime_a + std::time::Duration::from_secs(2))
        .expect("bump mtime");
    drop(f);

    let second = load_config_strict_with_key(&temp.0, Some(&key)).expect("reload body_b");
    assert!(!second.allow_loopback);
    assert!(second.allow_plaintext_http);
    evict_cached_transport_config(&key);
}

#[test]
fn w3c9_load_config_strict_non_not_found_error() {
    let temp = TempDirGuard::new("w3c9-meta-err");
    let invalid_root = temp.0.join("bad\0root");
    let key = format!("w3c9-meta-{}", uuid::Uuid::new_v4());
    store_cached_transport_config(
        key.clone(),
        Some(SystemTime::now()),
        1,
        TransportConfig::default(),
    );

    let err = load_config_strict_with_key(&invalid_root, Some(&key))
        .expect_err("NUL path metadata error must fail closed (L222-223)");
    assert!(err.contains("read config"), "{err}");
    assert!(!lock_recover(transport_config_cache()).contains_key(&key));
}
