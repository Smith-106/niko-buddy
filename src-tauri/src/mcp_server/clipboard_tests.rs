// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::sync::{Arc, Mutex};

#[test]
fn rejects_empty_or_whitespace_secret() {
    assert!(write_secret_to_clipboard("").is_err());
    assert!(write_secret_to_clipboard("   \t\n").is_err());
}

#[test]
fn zeroize_helpers_wipe_buffers() {
    let mut u16_buf = vec![0x0041u16, 0x0042, 0x0043, 0x0000];
    zeroize_u16_slice(&mut u16_buf);
    assert!(u16_buf.iter().all(|&c| c == 0));

    let mut bytes = b"secret-token-value".to_vec();
    zeroize_bytes(&mut bytes);
    assert!(bytes.iter().all(|&b| b == 0));

    let mut s = "bearer-secret-12345".to_string();
    zeroize_string(&mut s);
    assert!(s.is_empty());
}

#[test]
fn test_hook_captures_secret_and_propagates_error_without_touching_os_clipboard() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let captured = Arc::new(Mutex::new(Vec::<String>::new()));
    let captured_clone = Arc::clone(&captured);
    {
        let _guard = TestClipboardGuard::install(move |secret| {
            captured_clone
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(secret.to_string());
            Ok(())
        });
        write_secret_to_clipboard("tok-abc-123").expect("hook capture succeeds");
    }
    assert_eq!(
        captured
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_slice(),
        &["tok-abc-123".to_string()]
    );

    {
        let _guard = TestClipboardGuard::install(|_| Err("simulated clipboard error".into()));
        let err = write_secret_to_clipboard("tok-xyz-789").expect_err("hook error must propagate");
        assert!(err.contains("simulated clipboard error"));
        assert!(!err.contains("tok-xyz-789"));
    }
}

#[cfg(target_os = "windows")]
#[test]
fn encode_utf16_nul_appends_null_terminator() {
    let encoded = encode_utf16_nul("ab");
    assert_eq!(encoded, vec![b'a' as u16, b'b' as u16, 0u16]);
}

#[test]
fn hash_guarded_clipboard_clear_respects_generation_and_non_matching_content() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let rec1 = record_last_clipboard_secret("secret-v1");
    let rec2 = record_last_clipboard_secret("secret-v2");

    // Stale timer generation must not touch clipboard or clear newer record.
    let stale_cleared = clear_if_matching_with(Some(rec1.generation), |_| true);
    assert!(!stale_cleared);

    // Current generation with non-matching clipboard text leaves clipboard intact and clears record.
    let mismatch = clear_if_matching_with(Some(rec2.generation), |expected| {
        bool::from(hash_secret("user-copied-something-else").ct_eq(&expected))
    });
    assert!(!mismatch);
    assert!(!clear_if_matching_with(None, |_| true));

    // Immediate clear (lock/exit) clears when hash matches.
    let _rec3 = record_last_clipboard_secret("secret-v3");
    let matched = clear_if_matching_with(None, |expected| {
        bool::from(hash_secret("secret-v3").ct_eq(&expected))
    });
    assert!(matched);
    // Second call is idempotent no-op.
    assert!(!clear_if_matching_with(None, |_| true));
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
#[test]
fn linux_clipboard_command_helpers_and_fallbacks_cover_all_paths() {
    use std::os::unix::fs::PermissionsExt;

    struct EnvRestore {
        path: Option<std::ffi::OsString>,
        wayland: Option<std::ffi::OsString>,
        dir: std::path::PathBuf,
    }
    impl Drop for EnvRestore {
        fn drop(&mut self) {
            match self.path.take() {
                Some(v) => std::env::set_var("PATH", v),
                None => std::env::remove_var("PATH"),
            }
            match self.wayland.take() {
                Some(v) => std::env::set_var("WAYLAND_DISPLAY", v),
                None => std::env::remove_var("WAYLAND_DISPLAY"),
            }
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    let _serial = crate::tauri_test_harness::global_test_serial();
    let bin_dir = std::env::temp_dir().join(format!(
        "nb-clip-linux-test-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&bin_dir).expect("create fake bin dir");
    let store_file = bin_dir.join("clipboard.txt");
    let _restore = EnvRestore {
        path: std::env::var_os("PATH"),
        wayland: std::env::var_os("WAYLAND_DISPLAY"),
        dir: bin_dir.clone(),
    };

    let write_script = |name: &str, body: &str| {
        let p = bin_dir.join(name);
        std::fs::write(&p, format!("#!/bin/sh\n{body}\n")).expect("write mock script");
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).expect("chmod +x");
    };

    // 1. Direct read_clipboard_from_command edge cases
    assert_eq!(
        read_clipboard_from_command("sh", &["-c", "printf 'hello-tok'"]).as_deref(),
        Some("hello-tok")
    );
    assert_eq!(read_clipboard_from_command("sh", &["-c", "exit 1"]), None);
    assert_eq!(
        read_clipboard_from_command("sh", &["-c", "printf '\\377\\376'"]),
        None
    );
    assert_eq!(
        read_clipboard_from_command(
            "sh",
            &[
                "-c",
                "dd if=/dev/zero bs=1024 count=260 2>/dev/null | tr '\\0' 'a'"
            ]
        ),
        None
    );
    assert_eq!(
        read_clipboard_from_command("nb-nonexistent-clipboard-helper-xyz", &[]),
        None
    );

    // 2. Direct pipe_secret_to_command edge cases (including EPIPE broken stdin)
    assert!(pipe_secret_to_command("sh", &["-c", "cat >/dev/null"], "tok-1").is_ok());
    assert!(pipe_secret_to_command("sh", &["-c", "exit 3"], "tok-1").is_err());
    let big_payload = "x".repeat(256 * 1024);
    assert!(pipe_secret_to_command("sh", &["-c", "exec <&-; exit 0"], &big_payload).is_err());
    assert!(pipe_secret_to_command("nb-nonexistent-clipboard-helper-xyz", &[], "tok").is_err());

    // 3. Empty PATH -> write_secret_to_os_clipboard fails and clear returns false
    std::env::set_var("PATH", bin_dir.to_string_lossy().as_ref());
    std::env::remove_var("WAYLAND_DISPLAY");
    assert!(write_secret_to_os_clipboard("tok-none").is_err());
    assert!(!clear_os_clipboard_if_hash_matches(hash_secret("tok-none")));

    // 4. xclip succeeds on write & clear (hash mismatch -> false, hash match -> true)
    write_script(
        "xclip",
        &format!(
            "for a in \"$@\"; do if [ \"$a\" = \"-o\" ]; then /bin/cat \"{}\"; exit 0; fi; done\n/bin/cat > \"{}\"",
            store_file.display(),
            store_file.display()
        ),
    );
    write_secret_to_os_clipboard("tok-xclip-1").expect("xclip write");
    assert_eq!(std::fs::read_to_string(&store_file).unwrap(), "tok-xclip-1");
    assert!(!clear_os_clipboard_if_hash_matches(hash_secret("other")));
    assert!(clear_os_clipboard_if_hash_matches(hash_secret(
        "tok-xclip-1"
    )));
    assert_eq!(std::fs::read_to_string(&store_file).unwrap(), "");

    // 5. Full write_secret_to_clipboard (no test hook) + clear_clipboard_if_matches_last_secret
    write_secret_to_clipboard("tok-e2e-linux").expect("e2e write");
    assert_eq!(
        std::fs::read_to_string(&store_file).unwrap(),
        "tok-e2e-linux"
    );
    clear_clipboard_if_matches_last_secret();
    assert_eq!(std::fs::read_to_string(&store_file).unwrap(), "");

    // 5b. Auto-clear worker thread with short TTL clears matching mock clipboard
    write_secret_to_os_clipboard("tok-auto-ttl").expect("xclip write for ttl");
    schedule_secret_auto_clear_with_ttl("tok-auto-ttl", Duration::from_millis(15));
    for _ in 0..50 {
        if std::fs::read_to_string(&store_file)
            .unwrap_or_default()
            .is_empty()
        {
            break;
        }
        std::thread::sleep(Duration::from_millis(15));
    }
    assert_eq!(std::fs::read_to_string(&store_file).unwrap(), "");

    // 6. xclip fails -> fallback to xsel
    write_script("xclip", "exit 1");
    write_script(
        "xsel",
        &format!(
            "for a in \"$@\"; do if [ \"$a\" = \"--output\" ]; then /bin/cat \"{}\"; exit 0; fi; done\n/bin/cat > \"{}\"",
            store_file.display(),
            store_file.display()
        ),
    );
    write_secret_to_os_clipboard("tok-xsel-2").expect("xsel fallback write");
    assert_eq!(std::fs::read_to_string(&store_file).unwrap(), "tok-xsel-2");
    assert!(clear_os_clipboard_if_hash_matches(hash_secret(
        "tok-xsel-2"
    )));
    assert_eq!(std::fs::read_to_string(&store_file).unwrap(), "");

    // 7. WAYLAND_DISPLAY set -> wl-copy / wl-paste + wl-copy --clear
    std::env::set_var("WAYLAND_DISPLAY", "wayland-0");
    write_script(
        "wl-copy",
        &format!(
            "if [ \"$1\" = \"--clear\" ]; then : > \"{}\"; exit 0; fi\n/bin/cat > \"{}\"",
            store_file.display(),
            store_file.display()
        ),
    );
    write_script(
        "wl-paste",
        &format!("/bin/cat \"{}\"", store_file.display()),
    );
    write_secret_to_os_clipboard("tok-wayland-3").expect("wl-copy write");
    assert_eq!(
        std::fs::read_to_string(&store_file).unwrap(),
        "tok-wayland-3"
    );
    assert!(clear_os_clipboard_if_hash_matches(hash_secret(
        "tok-wayland-3"
    )));
    assert_eq!(std::fs::read_to_string(&store_file).unwrap(), "");
}
