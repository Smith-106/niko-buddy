use super::*;

#[test]
fn fingerprint_is_consistent() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let fp1 = get_device_fingerprint();
    let fp2 = get_device_fingerprint();
    assert_eq!(fp1, fp2, "Device fingerprint must be stable across calls");
    assert_eq!(fp1.len(), 64, "Fingerprint must be 64 hex chars (32 bytes)");
}

#[test]
fn fingerprint_is_hex() {
    let fp = get_device_fingerprint();
    assert!(
        fp.chars().all(|c| c.is_ascii_hexdigit()),
        "Fingerprint must contain only ASCII hex digits"
    );
}

#[tokio::test]
async fn cmd_returns_64_hex_and_preserves_legacy_formula() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let fp = get_device_fingerprint_cmd()
        .await
        .expect("get_device_fingerprint_cmd should succeed");
    assert_eq!(fp.len(), 64);
    assert!(fp.chars().all(|c| c.is_ascii_hexdigit()));

    let hostname = resolve_device_hostname();
    let username = resolve_device_username();
    let expected = device_fingerprint_from_parts(&hostname, &username, std::env::consts::OS);
    assert_eq!(fp, expected);
}

#[test]
fn def_w2_055_gui_missing_hostname_and_user_matches_terminal_via_os_fallback() {
    let terminal_host = resolve_hostname_with(
        &|key| match key {
            "HOSTNAME" => Some("macbook-studio.local".to_string()),
            _ => None,
        },
        &|| Some("macbook-studio.local".to_string()),
    );
    let terminal_user = resolve_username_with(
        &|key| match key {
            "USER" => Some("alice".to_string()),
            _ => None,
        },
        &|| Some("alice".to_string()),
    );

    let gui_host = resolve_hostname_with(&|_| None, &|| Some("macbook-studio.local".to_string()));
    let gui_user = resolve_username_with(
        &|key| match key {
            "HOME" => Some("/Users/alice/".to_string()),
            _ => None,
        },
        &|| None,
    );

    assert_eq!(gui_host, terminal_host);
    assert_eq!(gui_user, terminal_user);
    assert_ne!(gui_host, "unknown-host");
    assert_ne!(gui_user, "unknown-user");

    let fp_terminal = device_fingerprint_from_parts(&terminal_host, &terminal_user, "macos");
    let fp_gui = device_fingerprint_from_parts(&gui_host, &gui_user, "macos");
    let fp_drifted = device_fingerprint_from_parts("unknown-host", "unknown-user", "macos");
    assert_eq!(fp_gui, fp_terminal);
    assert_ne!(fp_gui, fp_drifted);
}

#[test]
fn def_w2_055_empty_env_and_domain_prefixed_whoami_resolve_cleanly() {
    let host = resolve_hostname_with(
        &|key| match key {
            "COMPUTERNAME" => Some("   ".to_string()),
            "HOSTNAME" => Some("".to_string()),
            _ => None,
        },
        &|| Some("linux-workstation".to_string()),
    );
    assert_eq!(host, "linux-workstation");

    let user_from_logname = resolve_username_with(
        &|key| match key {
            "USER" => Some(" ".to_string()),
            "LOGNAME" => Some("bob".to_string()),
            _ => None,
        },
        &|| None,
    );
    assert_eq!(user_from_logname, "bob");

    assert_eq!(
        normalize_os_username("CORP\\alice\r\n").as_deref(),
        Some("alice")
    );
    assert_eq!(normalize_os_username("   "), None);
    assert_eq!(normalize_os_username("CORP\\   "), None);
    assert_eq!(
        username_from_home_dir("/home/carol/").as_deref(),
        Some("carol")
    );
    assert_eq!(username_from_home_dir("/"), None);
    assert_eq!(username_from_home_dir("C:\\Users"), None);
}

#[test]
fn v2_key_material_is_idempotent_and_isolated_per_install() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let base = std::env::temp_dir().join(format!("qmai-crypto-v2-{}", Uuid::new_v4()));
    let dir_a = base.join("install-a");
    let dir_b = base.join("install-b");

    let km_a1 = get_device_key_material_v2_in_dir(&dir_a).expect("dir_a first call");
    let km_a2 = get_device_key_material_v2_in_dir(&dir_a).expect("dir_a second call");
    let km_b = get_device_key_material_v2_in_dir(&dir_b).expect("dir_b first call");

    assert_eq!(
        km_a1, km_a2,
        "same install dir must yield identical v2 key material"
    );
    assert_ne!(
        km_a1, km_b,
        "different install dirs must isolate v2 keys via per-install salt"
    );
    assert_ne!(
        km_a1,
        get_device_fingerprint(),
        "v2 key must differ from v1 fingerprint"
    );
    assert_eq!(km_a1.len(), 64);
    assert!(km_a1.chars().all(|c| c.is_ascii_hexdigit()));

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn v2_key_material_rejects_corrupted_salt_file() {
    let base = std::env::temp_dir().join(format!("qmai-crypto-bad-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&base).unwrap();
    std::fs::write(base.join(INSTALL_SALT_FILE_NAME), "not-valid-hex").unwrap();

    let err =
        get_device_key_material_v2_in_dir(&base).expect_err("corrupted salt file must fail closed");
    assert!(err.contains("盐值"), "got: {err}");

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn load_or_create_install_salt_reports_dir_and_read_errors() {
    let base = std::env::temp_dir().join(format!("qmai-crypto-salt-err-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&base).unwrap();

    // 1) app_data_dir is an existing regular file -> create_dir_all error.
    let file_as_dir = base.join("not-a-dir");
    std::fs::write(&file_as_dir, b"blocker").unwrap();
    let err_dir =
        load_or_create_install_salt(&file_as_dir).expect_err("regular file app_data_dir must fail");
    assert!(err_dir.contains("创建应用数据目录失败"), "got: {err_dir}");

    // 2) salt path is an existing directory -> read_to_string error (non-NotFound).
    let dir_for_salt = base.join("dir-for-salt");
    std::fs::create_dir_all(dir_for_salt.join(INSTALL_SALT_FILE_NAME)).unwrap();
    let err_read =
        load_or_create_install_salt(&dir_for_salt).expect_err("directory salt path must fail read");
    assert!(err_read.contains("读取安装密钥盐值失败"), "got: {err_read}");

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn hostname_and_username_fallbacks_and_legacy_fingerprint() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    // Missing env + missing OS fallback -> sentinel values.
    assert_eq!(resolve_hostname_with(&|_| None, &|| None), "unknown-host");
    assert_eq!(resolve_username_with(&|_| None, &|| None), "unknown-user");

    // USERPROFILE fallback & OS fallback paths.
    let from_profile = resolve_username_with(
        &|key| match key {
            "USERPROFILE" => Some("C:\\Users\\dana\\".to_string()),
            _ => None,
        },
        &|| None,
    );
    assert_eq!(from_profile, "dana");

    let from_os = resolve_username_with(&|_| None, &|| Some("  eve  ".to_string()));
    assert_eq!(from_os, "eve");

    let legacy = legacy_env_device_fingerprint();
    assert_eq!(legacy.len(), 64);
    assert!(legacy.chars().all(|c| c.is_ascii_hexdigit()));

    // Direct OS probe execution (cached in OnceLock).
    let _ = probe_os_hostname_once();
    let _ = probe_os_username_once();
}

#[test]
fn run_quiet_command_stdout_handles_success_failure_empty_and_missing() {
    assert_eq!(
        run_quiet_command_stdout("qmai-definitely-nonexistent-bin-xyz", &[]),
        None
    );

    #[cfg(unix)]
    {
        assert_eq!(
            run_quiet_command_stdout("sh", &["-c", "printf '  hello\\nworld\\n'"]).as_deref(),
            Some("hello")
        );
        assert_eq!(run_quiet_command_stdout("sh", &["-c", "exit 7"]), None);
        assert_eq!(
            run_quiet_command_stdout("sh", &["-c", "printf '   \\n'"]),
            None
        );
    }

    #[cfg(windows)]
    {
        assert_eq!(
            run_quiet_command_stdout("cmd", &["/C", "echo hello"]).as_deref(),
            Some("hello")
        );
        assert_eq!(run_quiet_command_stdout("cmd", &["/C", "exit 7"]), None);
        assert_eq!(run_quiet_command_stdout("cmd", &["/C", "echo."]), None);
    }
}

#[cfg(unix)]
#[test]
fn read_first_non_comment_line_skips_comments_and_missing_files() {
    let base = std::env::temp_dir().join(format!("qmai-crypto-hostfile-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&base).unwrap();
    let missing = base.join("missing");
    assert_eq!(read_first_non_comment_line(&missing), None);

    let host_file = base.join("hostname");
    std::fs::write(
        &host_file,
        "\n# comment line\n   \n  my-host.local  \nignored\n",
    )
    .unwrap();
    assert_eq!(
        read_first_non_comment_line(&host_file).as_deref(),
        Some("my-host.local")
    );

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn get_device_key_material_v2_cmd_via_mock_ipc() {
    use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};

    let _serial = global_test_serial();
    let (_app, win) = build_mock_app(|b| {
        b.invoke_handler(tauri::generate_handler![get_device_key_material_v2_cmd])
    });
    let value = invoke_ipc_json(
        &win,
        "get_device_key_material_v2_cmd",
        serde_json::json!({}),
    )
    .expect("get_device_key_material_v2_cmd ipc should succeed");
    let km = value.as_str().expect("string key material");
    assert_eq!(km.len(), 64);
    assert!(km.chars().all(|c| c.is_ascii_hexdigit()));
}

#[test]
fn crypto_cmds_reject_when_app_locked() {
    use crate::tauri_test_harness::{build_mock_app, global_test_serial};

    let _serial = global_test_serial();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build current_thread runtime");
    rt.block_on(async {
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        let err_fp = get_device_fingerprint_cmd().await.unwrap_err();
        assert!(err_fp.contains("[app_lock]"), "got: {err_fp}");

        let (app, _win) = build_mock_app(|b| b);
        let err_v2 = get_device_key_material_v2_cmd(app.handle().clone())
            .await
            .unwrap_err();
        assert!(err_v2.contains("[app_lock]"), "got: {err_v2}");
    });
}

#[test]
fn w3c4_legacy_env_device_fingerprint_fallbacks() {
    struct EnvSnapshot(Vec<(&'static str, Option<std::ffi::OsString>)>);
    impl Drop for EnvSnapshot {
        fn drop(&mut self) {
            for (k, v) in self.0.drain(..) {
                match v {
                    Some(val) => std::env::set_var(k, val),
                    None => std::env::remove_var(k),
                }
            }
        }
    }

    let _serial = crate::tauri_test_harness::global_test_serial();
    let keys = ["COMPUTERNAME", "HOSTNAME", "USERNAME", "USER"];
    let _snap = EnvSnapshot(keys.iter().map(|&k| (k, std::env::var_os(k))).collect());

    for k in keys {
        std::env::remove_var(k);
    }
    let fp_unknown = legacy_env_device_fingerprint();
    assert_eq!(
        fp_unknown,
        device_fingerprint_from_parts("unknown-host", "unknown-user", std::env::consts::OS)
    );

    std::env::set_var("HOSTNAME", "w3c4-host");
    std::env::set_var("USER", "w3c4-user");
    let fp_fb = legacy_env_device_fingerprint();
    assert_eq!(
        fp_fb,
        device_fingerprint_from_parts("w3c4-host", "w3c4-user", std::env::consts::OS)
    );
}

#[cfg(unix)]
#[test]
fn w3c4_unix_run_quiet_command_and_readonly_salt_dir() {
    use std::os::unix::fs::PermissionsExt;

    struct ModeRestore {
        path: std::path::PathBuf,
        mode: u32,
    }
    impl Drop for ModeRestore {
        fn drop(&mut self) {
            let _ =
                std::fs::set_permissions(&self.path, std::fs::Permissions::from_mode(self.mode));
        }
    }

    // L104: invalid UTF-8 stdout returns None
    assert_eq!(
        run_quiet_command_stdout("sh", &["-c", "printf '\\377\\376'"]),
        None
    );
    // L105: empty stdout (no lines) returns None
    assert_eq!(run_quiet_command_stdout("sh", &["-c", "true"]), None);

    // L59: read-only app_data_dir causes create_restricted_file_exclusive error (non-root)
    let base = std::env::temp_dir().join(format!("qmai-crypto-ro-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&base).unwrap();
    let orig = std::fs::metadata(&base).unwrap().permissions().mode();
    std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o555)).unwrap();
    let _restore = ModeRestore {
        path: base.clone(),
        mode: orig,
    };
    if std::fs::write(base.join(".probe"), b"x").is_err() {
        assert!(load_or_create_install_salt(&base).is_err());
    } else {
        let _ = std::fs::remove_file(base.join(".probe"));
    }
    drop(_restore);
    let _ = std::fs::remove_dir_all(&base);
}

#[tokio::test]
async fn dpapi_is_supported_cmd_matches_target_platform() {
    let supported = dpapi_is_supported_cmd()
        .await
        .expect("dpapi_is_supported_cmd must succeed");
    assert_eq!(supported, cfg!(windows));
    assert_eq!(crypto_dpapi::is_dpapi_supported(), cfg!(windows));
}

#[tokio::test]
async fn dpapi_cmds_reject_when_app_locked() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;

    let supported = dpapi_is_supported_cmd()
        .await
        .expect("dpapi_is_supported_cmd probe works while locked");
    assert_eq!(supported, cfg!(windows));

    let err_enc = dpapi_encrypt_secret_cmd("sk-secret".to_string())
        .await
        .expect_err("locked app must reject dpapi_encrypt_secret_cmd");
    assert!(err_enc.contains("[app_lock]"), "got: {err_enc}");

    let err_dec = dpapi_decrypt_secret_cmd("enc::v3::AQID".to_string())
        .await
        .expect_err("locked app must reject dpapi_decrypt_secret_cmd");
    assert!(err_dec.contains("[app_lock]"), "got: {err_dec}");
}

#[cfg(windows)]
#[tokio::test]
async fn dpapi_roundtrip_tamper_and_prefix_validation() {
    use base64::Engine as _;

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    assert!(crypto_dpapi::is_dpapi_supported());

    // 空明文直接返回空串
    assert_eq!(
        crypto_dpapi::dpapi_encrypt_secret("").expect("empty plaintext ok"),
        ""
    );

    // ASCII 与 Unicode 密钥往返加解密，且每次加密带随机盐/IV
    let secret = "sk-niko-dpapi-测试-v3-secret-123456";
    let cipher1 = crypto_dpapi::dpapi_encrypt_secret(secret).expect("dpapi encrypt 1");
    let cipher2 = crypto_dpapi::dpapi_encrypt_secret(secret).expect("dpapi encrypt 2");
    assert!(
        cipher1.starts_with(crypto_dpapi::DPAPI_PREFIX_V3),
        "got: {cipher1}"
    );
    assert_ne!(cipher1, cipher2, "DPAPI ciphertexts must be randomized");
    assert_eq!(
        crypto_dpapi::dpapi_decrypt_secret(&cipher1).expect("dpapi decrypt 1"),
        secret
    );
    assert_eq!(
        crypto_dpapi::dpapi_decrypt_secret(&cipher2).expect("dpapi decrypt 2"),
        secret
    );

    // 篡改密文字节必须被 DPAPI 拒绝
    let b64_part = cipher1
        .strip_prefix(crypto_dpapi::DPAPI_PREFIX_V3)
        .expect("v3 prefix");
    let mut raw = base64::engine::general_purpose::STANDARD
        .decode(b64_part.as_bytes())
        .expect("valid base64");
    let flip_idx = raw.len() / 2;
    raw[flip_idx] ^= 0xff;
    let tampered = format!(
        "{}{}",
        crypto_dpapi::DPAPI_PREFIX_V3,
        base64::engine::general_purpose::STANDARD.encode(&raw)
    );
    let tamper_err = crypto_dpapi::dpapi_decrypt_secret(&tampered)
        .expect_err("tampered DPAPI ciphertext must be rejected");
    assert!(
        tamper_err.contains("dpapi_unprotect_failed"),
        "got: {tamper_err}"
    );

    // 非 v3 前缀、空载荷与非法 Base64 必须拒绝
    for bad_prefix in ["", "plain-text", "enc::v1::AAAA", "enc::v2::AAAA"] {
        let err = crypto_dpapi::dpapi_decrypt_secret(bad_prefix)
            .expect_err("non-v3 prefix must be rejected");
        assert!(err.contains("dpapi_invalid_prefix"), "got: {err}");
    }
    assert_eq!(
        crypto_dpapi::dpapi_decrypt_secret(crypto_dpapi::DPAPI_PREFIX_V3).unwrap_err(),
        "dpapi_empty_ciphertext"
    );
    assert_eq!(
        crypto_dpapi::dpapi_decrypt_secret("enc::v3::!!!not-base64!!!").unwrap_err(),
        "dpapi_invalid_base64"
    );

    // Tauri 命令往返校验
    let cmd_cipher = dpapi_encrypt_secret_cmd(secret.to_string())
        .await
        .expect("dpapi_encrypt_secret_cmd ok");
    assert!(cmd_cipher.starts_with(crypto_dpapi::DPAPI_PREFIX_V3));
    let cmd_plain = dpapi_decrypt_secret_cmd(cmd_cipher)
        .await
        .expect("dpapi_decrypt_secret_cmd ok");
    assert_eq!(cmd_plain, secret);
}

#[cfg(not(windows))]
#[tokio::test]
async fn dpapi_returns_unsupported_platform_on_non_windows() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    assert!(!crypto_dpapi::is_dpapi_supported());
    assert_eq!(
        crypto_dpapi::dpapi_encrypt_secret("sk-secret").unwrap_err(),
        "dpapi_unsupported_platform"
    );
    assert_eq!(
        crypto_dpapi::dpapi_decrypt_secret("enc::v3::AQID").unwrap_err(),
        "dpapi_unsupported_platform"
    );
    assert_eq!(
        dpapi_encrypt_secret_cmd("sk-secret".to_string())
            .await
            .unwrap_err(),
        "dpapi_unsupported_platform"
    );
    assert_eq!(
        dpapi_decrypt_secret_cmd("enc::v3::AQID".to_string())
            .await
            .unwrap_err(),
        "dpapi_unsupported_platform"
    );
}
