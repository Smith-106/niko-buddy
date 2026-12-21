// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::io::Write;

#[cfg(unix)]
use sha2::{Digest, Sha256};
use zip::{AesMode, ZipArchive, ZipWriter};

use super::*;

fn w3c6_restore_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nb-w3c6-export-restore-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[cfg(unix)]
fn w3c6_build_valid_zip(
    zip_path: &Path,
    entry_name: &str,
    body: &[u8],
    components: ManifestComponents,
) -> String {
    let file_hex = super::super::export_fs::hex(&Sha256::digest(body));
    let mut digest = Sha256::new();
    for part in [
        entry_name.as_bytes(),
        b"\0",
        &(body.len() as u64).to_le_bytes(),
        b"\0",
        file_hex.as_bytes(),
        b"\n",
    ] {
        digest.update(part);
    }
    let manifest = serde_json::json!({
        "kind": MANIFEST_KIND,
        "format_version": FORMAT_VERSION,
        "created_at": "2026-12-21T00:00:00Z",
        "app_version": "2.49.0",
        "project_name": "p",
        "components": components,
        "file_count": 1,
        "content_sha256": super::super::export_fs::hex(&digest.finalize()),
    });
    let mut zw = ZipWriter::new(fs::File::create(zip_path).unwrap());
    let opts = super::super::export_fs::base_opts();
    zw.start_file(entry_name, opts).unwrap();
    zw.write_all(body).unwrap();
    zw.start_file(MANIFEST_ENTRY, opts).unwrap();
    zw.write_all(manifest.to_string().as_bytes()).unwrap();
    zw.finish().unwrap();
    stream_file_sha256(zip_path).unwrap()
}

#[test]
fn w3c6_sanitize_extract_and_stage_verified_archive_errors() {
    let base = w3c6_restore_dir("errs");

    // 1) sanitize_staged_canon_files: `status` is a regular file -> staged_roots ENOTDIR (L86).
    let st_file = base.join("st-status-file");
    fs::create_dir_all(&st_file).unwrap();
    fs::write(st_file.join("status"), b"blocker").unwrap();
    #[cfg(unix)]
    assert!(sanitize_staged_canon_files(&st_file).is_err());

    // 2) extract_entries_to_staging: encrypted entry with wrong password hits read_entry_bytes error (L248).
    let enc_zip = base.join("enc.zip");
    {
        let mut zw = ZipWriter::new(fs::File::create(&enc_zip).unwrap());
        let opts = super::super::export_fs::base_opts().with_aes_encryption(AesMode::Aes256, "pw");
        zw.start_file("wiki/secret.md", opts).unwrap();
        zw.write_all(b"secret").unwrap();
        zw.finish().unwrap();
    }
    let mut enc_arch = ZipArchive::new(fs::File::open(&enc_zip).unwrap()).unwrap();
    let enc_names = vec!["wiki/secret.md".to_string()];
    let mut warnings = Vec::new();
    let mut total = 0u64;
    let params_enc = StageArchiveParams {
        on_progress: None,
        zip_path: &enc_zip,
        staging_root: &base.join("st-enc"),
        expected_checksum: None,
        passphrase: Some("wrong"),
        allow_unverified_container: true,
    };
    assert!(extract_entries_to_staging(
        &mut enc_arch,
        &enc_names,
        &params_enc,
        &mut warnings,
        &mut total
    )
    .is_err());

    // 3) stage_verified_archive: pre-placed regular file at `staging/status` hits L324 staged_roots error.
    #[cfg(unix)]
    {
        let wiki_zip = base.join("wiki.zip");
        let wiki_hex = w3c6_build_valid_zip(
            &wiki_zip,
            "wiki/doc.md",
            b"hello",
            ManifestComponents {
                wiki: true,
                ..Default::default()
            },
        );
        let st_l324 = base.join("st-l324");
        fs::create_dir_all(&st_l324).unwrap();
        fs::write(st_l324.join("status"), b"blocker").unwrap();
        let mut verified = None;
        assert!(stage_verified_archive(
            &StageArchiveParams {
                on_progress: None,
                zip_path: &wiki_zip,
                staging_root: &st_l324,
                expected_checksum: Some(&wiki_hex),
                passphrase: None,
                allow_unverified_container: false,
            },
            &mut warnings,
            &mut verified,
        )
        .is_err());
    }

    let _ = fs::remove_dir_all(&base);
}

#[cfg(unix)]
#[test]
fn w3c6_unix_sanitize_stage_and_symlink_backups_root_errors() {
    use std::os::unix::fs::PermissionsExt;

    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
        }
    }

    let base = w3c6_restore_dir("unix-errs");

    // 1) sanitize_staged_canon_files: unreadable `drafts/` hits enumerate_entries error (L87).
    let st_drafts = base.join("st-drafts");
    let drafts_dir = st_drafts.join("drafts");
    fs::create_dir_all(&drafts_dir).unwrap();
    let dmode = fs::metadata(&drafts_dir).unwrap().permissions().mode();
    let dguard = RestoreMode(drafts_dir.clone(), dmode);
    fs::set_permissions(&drafts_dir, fs::Permissions::from_mode(0o000)).unwrap();
    if fs::read_dir(&drafts_dir).is_err() {
        assert!(sanitize_staged_canon_files(&st_drafts).is_err());
    }
    drop(dguard);

    // 2) stage_verified_archive: unreadable pre-existing `staging/drafts` hits enumerate_entries (L325).
    let wiki_zip = base.join("wiki.zip");
    let wiki_hex = w3c6_build_valid_zip(
        &wiki_zip,
        "wiki/doc.md",
        b"hello",
        ManifestComponents {
            wiki: true,
            ..Default::default()
        },
    );
    let st_325 = base.join("st-325");
    let d325 = st_325.join("drafts");
    fs::create_dir_all(&d325).unwrap();
    let m325 = fs::metadata(&d325).unwrap().permissions().mode();
    let g325 = RestoreMode(d325.clone(), m325);
    fs::set_permissions(&d325, fs::Permissions::from_mode(0o000)).unwrap();
    if fs::read_dir(&d325).is_err() {
        let mut warnings = Vec::new();
        let mut verified = None;
        assert!(stage_verified_archive(
            &StageArchiveParams {
                on_progress: None,
                zip_path: &wiki_zip,
                staging_root: &st_325,
                expected_checksum: Some(&wiki_hex),
                passphrase: None,
                allow_unverified_container: false,
            },
            &mut warnings,
            &mut verified,
        )
        .is_err());
    }
    drop(g325);

    // 3) stage_verified_archive: unreadable pre-existing `staging/wiki/locked.md` hits compute_content_digest_from_disk (L327).
    let st_327 = base.join("st-327");
    let locked_md = st_327.join("wiki/locked.md");
    fs::create_dir_all(locked_md.parent().unwrap()).unwrap();
    fs::write(&locked_md, b"secret").unwrap();
    let m327 = fs::metadata(&locked_md).unwrap().permissions().mode();
    let g327 = RestoreMode(locked_md.clone(), m327);
    fs::set_permissions(&locked_md, fs::Permissions::from_mode(0o000)).unwrap();
    if fs::read(&locked_md).is_err() {
        let status_zip = base.join("status.zip");
        let status_hex = w3c6_build_valid_zip(
            &status_zip,
            "status/status.json",
            br#"{"ok":1}"#,
            ManifestComponents {
                status: true,
                ..Default::default()
            },
        );
        let mut warnings = Vec::new();
        let mut verified = None;
        assert!(stage_verified_archive(
            &StageArchiveParams {
                on_progress: None,
                zip_path: &status_zip,
                staging_root: &st_327,
                expected_checksum: Some(&status_hex),
                passphrase: None,
                allow_unverified_container: false,
            },
            &mut warnings,
            &mut verified,
        )
        .is_err());
    }
    drop(g327);

    // 4) build_replace_plan: backups_root itself is a symlink -> ensure_not_symlink_dir error (L478).
    let proj = base.join("proj");
    let ext = base.join("ext");
    let staging = base.join("staging");
    fs::create_dir_all(&proj).unwrap();
    fs::create_dir_all(&ext).unwrap();
    fs::create_dir_all(staging.join("status")).unwrap();
    fs::write(staging.join("status/status.json"), b"{}").unwrap();
    let sym_backups = proj.join("backups");
    std::os::unix::fs::symlink(&ext, &sym_backups).unwrap();
    assert!(build_replace_plan(
        &ManifestComponents {
            status: true,
            ..Default::default()
        },
        &staging,
        &proj,
        &sym_backups,
        "w3c6",
    )
    .is_err());

    let _ = fs::remove_dir_all(&base);
}
