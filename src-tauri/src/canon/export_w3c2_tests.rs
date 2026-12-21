// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::fs;
use std::io::{Cursor, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;

use super::*;

fn w3c2_export_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nb-w3c2-export-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

struct FailingWriter {
    inner: Cursor<Vec<u8>>,
    writes: usize,
    fail_at: usize,
    failed: bool,
}

impl FailingWriter {
    fn new(fail_at: usize) -> Self {
        Self {
            inner: Cursor::new(Vec::new()),
            writes: 0,
            fail_at,
            failed: false,
        }
    }
}

impl Write for FailingWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let idx = self.writes;
        self.writes += 1;
        if self.failed || idx >= self.fail_at {
            self.failed = true;
            return Err(std::io::Error::other(format!("injected write fail #{idx}")));
        }
        self.inner.write(buf)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        if self.failed || self.writes >= self.fail_at {
            self.failed = true;
            return Err(std::io::Error::other("injected flush fail"));
        }
        self.inner.flush()
    }
}

impl Seek for FailingWriter {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        if self.failed {
            return Err(std::io::Error::other("injected seek fail"));
        }
        self.inner.seek(pos)
    }
}

#[test]
fn w3c2_pack_entries_and_manifest_into_propagates_write_errors_and_missing_src() {
    let proj = w3c2_export_dir("pack-errs");
    let status_file = proj.join(".novel/status.json");
    let wiki_file = proj.join("QM/doc.md");
    fs::create_dir_all(status_file.parent().unwrap()).unwrap();
    fs::create_dir_all(wiki_file.parent().unwrap()).unwrap();
    // Pseudo-random ASCII payload so Deflate emits chunks during streaming writes.
    let mut rng: u64 = 0x9E37_79B9_7F4A_7C15;
    let mut rand_ascii = |len: usize| -> String {
        let mut s = String::with_capacity(len);
        for _ in 0..len {
            rng = rng.wrapping_mul(6364136223846793005).wrapping_add(1);
            let ch = b'a' + ((rng >> 33) as u8 % 26);
            s.push(ch as char);
        }
        s
    };
    let status_payload = format!(r#"{{"chapter":1,"blob":"{}"}}"#, rand_ascii(48 * 1024));
    fs::write(&status_file, status_payload.as_bytes()).unwrap();
    fs::write(&wiki_file, rand_ascii(96 * 1024).as_bytes()).unwrap();

    let roots = ComponentRoots::from_project(&proj).unwrap();
    let entries = vec![
        ("status/status.json".to_string(), status_file.clone()),
        ("wiki/doc.md".to_string(), wiki_file.clone()),
    ];

    // Baseline succeeds and tells us exact write count.
    let (packed, ok_writer) = pack_entries_and_manifest_into(
        None::<&AppHandle>,
        "canon_export",
        "proj",
        &roots,
        &entries,
        FailingWriter::new(usize::MAX),
        None,
        None,
    )
    .unwrap();
    assert_eq!(packed, 2);
    let total_writes = ok_writer.writes;
    assert!(
        total_writes >= 3,
        "expected multiple writes, got {total_writes}"
    );

    // Sweep every write failure point to cover start_file / write_all / copy / manifest / finish.
    let mut saw_err = 0usize;
    for fail_at in 0..total_writes {
        let res = pack_entries_and_manifest_into(
            None::<&AppHandle>,
            "canon_export",
            "proj",
            &roots,
            &entries,
            FailingWriter::new(fail_at),
            None,
            None,
        );
        if res.is_err() {
            saw_err += 1;
        }
    }
    assert_eq!(saw_err, total_writes);

    // Missing raw source file fails cleanly.
    let missing_entries = vec![("wiki/missing.md".to_string(), proj.join("QM/missing.md"))];
    let miss_err = pack_entries_and_manifest_into(
        None::<&AppHandle>,
        "canon_export",
        "proj",
        &roots,
        &missing_entries,
        FailingWriter::new(usize::MAX),
        None,
        None,
    )
    .err()
    .expect("expected missing entry error");
    assert!(miss_err.contains("打开"), "{miss_err}");

    // Pre-set cancel flag short-circuits both pack_entries_and_manifest_into and pack_project_with_cancel.
    let cancelled = AtomicBool::new(true);
    let cancel_err = pack_project_with_cancel(
        None::<&AppHandle>,
        "canon_export",
        &proj,
        &proj.join("out.zip"),
        None,
        "proj",
        Some(&cancelled),
    )
    .err()
    .expect("expected cancel error");
    assert_eq!(cancel_err, BACKUP_CANCELLED_ERR);

    let _ = fs::remove_dir_all(&proj);
}

#[test]
fn w3c2_state_wrappers_propagate_agent_gate_halt_denials() {
    let proj = w3c2_export_dir("gate-halt");
    fs::create_dir_all(proj.join(".novel")).unwrap();
    fs::write(proj.join(".novel/status.json"), br#"{"chapter":1}"#).unwrap();
    let out_zip = proj.join("out.zip");

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("current-thread runtime");

    rt.block_on(async {
        let _serial = crate::agent_gate::gate_test_serial_async().await;
        crate::agent_gate::set_gate_project_root(proj.clone());
        crate::agent_gate::__reset_state_for_test();

        // Trigger the loop-detector halt via public API so both Agent and User gate checks deny.
        let mut halted = false;
        let now = 1_700_000_000_000u64;
        for step in 0..32u64 {
            if crate::agent_gate::detect_tool_loop("w3c2-export-halt", now + step) {
                halted = true;
                break;
            }
        }
        assert!(halted, "loop detector should halt within 32 calls");

        let state = CanonCommandState::default();
        let exp_err = canon_export_with_state_for(
            None::<&AppHandle>,
            Some(&state),
            CanonExportRequest {
                project_path: proj.to_string_lossy().to_string(),
                output_zip_path: out_zip.to_string_lossy().to_string(),
                passphrase: None,
            },
        )
        .await
        .unwrap_err();
        assert!(!exp_err.is_empty());

        let rest_err = canon_restore_with_state_for(
            None::<&AppHandle>,
            Some(&state),
            CanonRestoreRequest {
                project_path: proj.to_string_lossy().to_string(),
                zip_path: out_zip.to_string_lossy().to_string(),
                expected_checksum: None,
                passphrase: None,
                allow_unverified_container: false,
            },
        )
        .await
        .unwrap_err();
        assert!(!rest_err.is_empty());

        crate::agent_gate::__reset_state_for_test();
    });

    let _ = fs::remove_dir_all(&proj);
}

#[cfg(unix)]
#[test]
fn w3c2_unix_symlink_project_root_and_output_zip_are_rejected() {
    let base = w3c2_export_dir("sym-root");
    let real_proj = base.join("real");
    fs::create_dir_all(real_proj.join(".novel")).unwrap();
    fs::write(real_proj.join(".novel/status.json"), br#"{"chapter":1}"#).unwrap();
    let link_proj = base.join("link-proj");
    std::os::unix::fs::symlink(&real_proj, &link_proj).unwrap();

    let out_zip = base.join("out.zip");
    let exp_res = export_project_impl_with_cancel(
        &CanonExportRequest {
            project_path: link_proj.to_string_lossy().to_string(),
            output_zip_path: out_zip.to_string_lossy().to_string(),
            passphrase: None,
        },
        None::<&AppHandle>,
        None,
    )
    .unwrap();
    assert!(!exp_res.success);

    let auto_res = auto_backup_impl_with_cancel(
        &CanonAutoBackupRequest {
            project_path: link_proj.to_string_lossy().to_string(),
            reason: "sym".to_string(),
        },
        None::<&AppHandle>,
        None,
    )
    .unwrap();
    assert!(!auto_res.success);

    // Symlinked output zip path is rejected by pack_project_with_cancel.
    let real_target = base.join("real.zip");
    fs::write(&real_target, b"x").unwrap();
    let sym_zip = base.join("sym.zip");
    std::os::unix::fs::symlink(&real_target, &sym_zip).unwrap();
    let pack_err = pack_project_with_cancel(
        None::<&AppHandle>,
        "canon_export",
        &real_proj,
        &sym_zip,
        None,
        "real",
        None,
    )
    .err()
    .expect("symlink zip must fail");
    assert!(pack_err.contains("符号链接"), "{pack_err}");

    // Symlinked sidecar path is also rejected by pack_project_with_cancel.
    let zip2 = base.join("ok-target.zip");
    let sym_sidecar = sidecar_path(&zip2);
    std::os::unix::fs::symlink(&real_target, &sym_sidecar).unwrap();
    let sc_err = pack_project_with_cancel(
        None::<&AppHandle>,
        "canon_export",
        &real_proj,
        &zip2,
        None,
        "real",
        None,
    )
    .err()
    .expect("symlink sidecar must fail");
    assert!(sc_err.contains("符号链接"), "{sc_err}");

    // Symlinked project root is also rejected directly by pack_project_with_cancel.
    let root_err = pack_project_with_cancel(
        None::<&AppHandle>,
        "canon_export",
        &link_proj,
        &base.join("never.zip"),
        None,
        "link",
        None,
    )
    .err()
    .expect("symlink project root must fail");
    assert!(root_err.contains("符号链接"), "{root_err}");

    let _ = fs::remove_dir_all(&base);
}
