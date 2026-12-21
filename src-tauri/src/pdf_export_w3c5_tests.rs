// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::global_test_serial;

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-pdf-w3c5-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

#[test]
fn w3c5_export_path_case_diff_and_whitespace_title_export() {
    let _serial = global_test_serial();
    let tmp = TempDirGuard::new("cases");
    let proj = tmp.path.join("ProjectRoot");
    std::fs::create_dir_all(proj.join("exports")).expect("mkdir exports");

    // Target equal to project root itself is rejected cleanly.
    let err_root = assert_export_path_outside_data_sections(&proj, &proj)
        .expect_err("project root target must be rejected");
    assert!(
        err_root.to_string().contains("project root"),
        "unexpected err: {err_root}"
    );

    // L796: export_pdf with whitespace-only title skips pushing title into text_slices.
    if !crate::commands::fs::pdfium_dynamic_library_present() {
        return;
    }
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("workspace root")
        .to_path_buf();
    let font_path = resolve_cjk_font(&repo_root, None).expect("repo CJK font");
    let target = proj.join("exports").join("no-title.pdf");
    let report = export_pdf(&PdfExportRequest {
        project_root: proj.clone(),
        target: target.to_string_lossy().to_string(),
        title: "   ".to_string(),
        paragraphs: vec!["Only body paragraph.".to_string()],
        font_path: Some(font_path),
    })
    .expect("whitespace-only title export succeeds");
    assert!(report.pages >= 1);
    assert!(target.is_file());
}

#[cfg(unix)]
struct ModeGuard {
    path: PathBuf,
    mode: u32,
}

#[cfg(unix)]
impl Drop for ModeGuard {
    fn drop(&mut self) {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&self.path, std::fs::Permissions::from_mode(self.mode));
    }
}

#[cfg(unix)]
#[test]
fn w3c5_unix_temp_guards_reject_readonly_dir() {
    use std::os::unix::fs::PermissionsExt;

    let tmp = TempDirGuard::new("unix-ro");
    let ro_dir = tmp.path.join("ro_dir");
    std::fs::create_dir_all(&ro_dir).expect("mkdir ro_dir");
    std::fs::set_permissions(&ro_dir, std::fs::Permissions::from_mode(0o555)).expect("chmod 0555");
    let _guard = ModeGuard {
        path: ro_dir.clone(),
        mode: 0o755,
    };
    let probe = ro_dir.join(".probe");
    if std::fs::write(&probe, b"x").is_ok() {
        let _ = std::fs::remove_file(&probe);
        return;
    }

    // L623: PdfTempGuard::new propagates allocation error in read-only dir.
    let target = ro_dir.join("out.pdf");
    assert!(PdfTempGuard::new(&target).is_err());

    // L677: SubsetFontTempGuard::new_in propagates allocation error in read-only dir.
    assert!(SubsetFontTempGuard::new_in(&ro_dir, b"font-bytes").is_err());
}

#[test]
fn w3c6_export_path_case_mismatch_and_enotdir_project_root() {
    let tmp = TempDirGuard::new("w3c6-path");

    // L440-441: ASCII case mismatch between project_root and target hits rel_folded fallback
    let proj_upper = tmp.path.join("ProjectRoot");
    let target_lower = tmp.path.join("projectroot").join("out.pdf");
    std::fs::create_dir_all(&proj_upper).expect("mkdir ProjectRoot");
    let _ = assert_export_path_outside_data_sections(&proj_upper, &target_lower)
        .expect("case-mismatched non-data path should succeed");

    // L462: target outside project_root where project_root = file/not-a-dir hits ENOTDIR canonicalize
    #[cfg(unix)]
    {
        let reg_file = tmp.path.join("blocker.file");
        std::fs::write(&reg_file, b"x").expect("write blocker");
        let bad_root = reg_file.join("not-a-dir");
        let outside_target = tmp.path.join("outside.pdf");
        let err_canon = assert_export_path_outside_data_sections(&bad_root, &outside_target)
            .expect_err("ENOTDIR project_root must fail canonicalize");
        assert!(
            err_canon
                .to_string()
                .contains("failed to canonicalize project root"),
            "{err_canon}"
        );
    }
}

#[cfg(unix)]
#[test]
fn w3c6_unix_project_marker_edges_and_readonly_subset_demote() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    let tmp = TempDirGuard::new("w3c6-unix");

    // L266: symlink proj/.novel/status.json rejected by is_project_root_dir
    let p_sym = tmp.path.join("p-sym");
    std::fs::create_dir_all(p_sym.join(".novel")).expect("mkdir .novel");
    symlink(
        tmp.path.join("target.json"),
        p_sym.join(".novel").join("status.json"),
    )
    .expect("symlink status.json");
    let err_sym = assert_standalone_export_path_safe(&p_sym.join("backups").join("out.docx"))
        .expect_err("symlink status.json must be refused");
    assert!(err_sym.contains("symlinked project marker"), "{err_sym}");

    // L275: regular file proj/.novel triggers ENOTDIR on proj/.novel/status.json
    let p_file = tmp.path.join("p-file");
    std::fs::create_dir_all(&p_file).expect("mkdir p-file");
    std::fs::write(p_file.join(".novel"), b"file").expect("write .novel file");
    assert!(assert_standalone_export_path_safe(&p_file.join("backups").join("out.docx")).is_ok());

    // L279: chmod 0o000 proj/.novel triggers EACCES on proj/.novel/status.json (non-root)
    let p_mode = tmp.path.join("p-mode");
    let novel_dir = p_mode.join(".novel");
    std::fs::create_dir_all(&novel_dir).expect("mkdir p-mode/.novel");
    std::fs::set_permissions(&novel_dir, std::fs::Permissions::from_mode(0o000))
        .expect("chmod 000");
    let _mode_guard = ModeGuard {
        path: novel_dir.clone(),
        mode: 0o755,
    };
    if std::fs::symlink_metadata(novel_dir.join("status.json")).is_err_and(|e| {
        e.kind() != std::io::ErrorKind::NotFound && e.kind() != std::io::ErrorKind::NotADirectory
    }) {
        let err_mode = assert_standalone_export_path_safe(&p_mode.join("backups").join("out.docx"))
            .expect_err("unreadable .novel must fail marker inspect");
        assert!(
            err_mode.contains("failed to inspect project marker"),
            "{err_mode}"
        );
    }

    // L720: prepare_subset_font_in with real TTF and 0o555 temp_dir demotes report (non-root)
    let ttf_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("assets")
        .join("fonts")
        .join("NotoSerifCJKsc-Regular.ttf");
    let ro_dir = tmp.path.join("ro-subset");
    std::fs::create_dir_all(&ro_dir).expect("mkdir ro-subset");
    std::fs::set_permissions(&ro_dir, std::fs::Permissions::from_mode(0o555)).expect("chmod 0555");
    let _ro_guard = ModeGuard {
        path: ro_dir.clone(),
        mode: 0o755,
    };
    let probe = ro_dir.join(".probe");
    if ttf_path.is_file() && std::fs::write(&probe, b"x").is_err() {
        let (rep_opt, guard_opt) = prepare_subset_font_in(&ttf_path, &["中文测试"], &ro_dir);
        assert!(guard_opt.is_none());
        if let Some(rep) = rep_opt {
            assert!(!rep.subset_applied);
            assert!(
                rep.fallback_reason
                    .as_deref()
                    .is_some_and(|r| r.contains("subset temp write failed")),
                "{:?}",
                rep.fallback_reason
            );
        }
    } else {
        let _ = std::fs::remove_file(&probe);
    }
}

struct CwdGuard {
    orig: PathBuf,
}

impl Drop for CwdGuard {
    fn drop(&mut self) {
        let _ = std::env::set_current_dir(&self.orig);
    }
}

#[test]
fn w3c7_standalone_export_canon_catch_and_symlink_novel_dir() {
    let _serial = global_test_serial();
    let tmp = TempDirGuard::new("w3c7-standalone");

    // L359: relative `./book.docx` passes lexical checks, then canonicalize_existing_prefix
    // resolves `<tmp>/proj/backups/book.docx` and trips check_standalone_path_components.
    let proj = tmp.path.join("proj");
    let backups = proj.join("backups");
    std::fs::create_dir_all(proj.join(".novel")).expect("mkdir .novel");
    std::fs::write(proj.join(".novel").join("status.json"), b"{}").expect("write status.json");
    std::fs::create_dir_all(&backups).expect("mkdir backups");

    let orig_cwd = std::env::current_dir().expect("get cwd");
    std::env::set_current_dir(&backups).expect("chdir backups");
    let _cwd_guard = CwdGuard { orig: orig_cwd };

    let err_rel = assert_standalone_export_path_safe(Path::new("./book.docx"))
        .expect_err("relative path inside project backups must be rejected after canonicalize");
    assert!(
        err_rel.contains("project data section 'backups'"),
        "unexpected err: {err_rel}"
    );
    drop(_cwd_guard);

    // L306: symlinked `.novel` directory makes is_project_root_dir return Err.
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;

        let outside = tmp.path.join("outside-novel");
        std::fs::create_dir_all(&outside).expect("mkdir outside-novel");
        let proj_sym = tmp.path.join("proj-sym-novel");
        std::fs::create_dir_all(&proj_sym).expect("mkdir proj-sym-novel");
        symlink(&outside, proj_sym.join(".novel")).expect("symlink .novel");

        let err_sym =
            assert_standalone_export_path_safe(&proj_sym.join("backups").join("out.docx"))
                .expect_err("symlinked .novel dir must be rejected");
        assert!(
            err_sym.contains("symlinked project marker"),
            "unexpected err: {err_sym}"
        );
    }
}

#[test]
fn w3c7_prepare_subset_font_in_skips_minimal_otf_cff() {
    let tmp = TempDirGuard::new("w3c7-otf");
    // Minimal valid SFNT `OTTO` (CFF/OTF) font with 2 tables: `cmap` (4B) and `maxp` (6B).
    let mut font = Vec::with_capacity(54);
    font.extend_from_slice(b"OTTO");
    font.extend_from_slice(&2u16.to_be_bytes());
    font.extend_from_slice(&32u16.to_be_bytes());
    font.extend_from_slice(&1u16.to_be_bytes());
    font.extend_from_slice(&0u16.to_be_bytes());
    // Directory entry 0: cmap @ 44 len 4
    font.extend_from_slice(b"cmap");
    font.extend_from_slice(&0u32.to_be_bytes());
    font.extend_from_slice(&44u32.to_be_bytes());
    font.extend_from_slice(&4u32.to_be_bytes());
    // Directory entry 1: maxp @ 48 len 6
    font.extend_from_slice(b"maxp");
    font.extend_from_slice(&0u32.to_be_bytes());
    font.extend_from_slice(&48u32.to_be_bytes());
    font.extend_from_slice(&6u32.to_be_bytes());
    // `cmap`: version=0, num_subtables=0
    font.extend_from_slice(&[0u8; 4]);
    // `maxp`: version=0x00005000, num_glyphs=2
    font.extend_from_slice(&[0x00, 0x00, 0x50, 0x00, 0x00, 0x02]);

    let otf_path = tmp.path.join("minimal.otf");
    std::fs::write(&otf_path, &font).expect("write minimal otf");

    // L724-734: subset_bytes_opt is None with Some(report) -> logs skip reason and returns None guard.
    let (report_opt, guard_opt) = prepare_subset_font_in(&otf_path, &["A"], &tmp.path);
    assert!(guard_opt.is_none());
    let report = report_opt.expect("minimal OTTO font must yield telemetry report");
    assert_eq!(report.outline_format, "cff_otf");
    assert!(!report.subset_applied);
    assert_eq!(report.total_glyphs, 2);
}
