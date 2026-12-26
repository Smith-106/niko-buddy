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

#[test]
fn w3c8_allocate_unique_temp_file_with_edges_and_corrupt_ttf() {
    let tmp = TempDirGuard::new("w3c8-alloc");

    // L579-583: write_fn failure removes temp file and propagates prefixed error.
    let mut seq = 0usize;
    let mut fail_writer = |_: &mut std::fs::File| Err(std::io::Error::other("disk full"));
    let err_write = allocate_unique_temp_file_with(
        &tmp.path,
        4,
        &mut || {
            seq += 1;
            format!("w-{seq}.tmp")
        },
        "exhausted",
        Some("mk"),
        Some(&mut fail_writer),
        "write-fail",
    )
    .expect_err("write_fn error must propagate");
    assert!(err_write.contains("write-fail: disk full"), "{err_write}");
    assert!(!tmp.path.join("w-1.tmp").exists());

    // L597: max_attempts == 0 returns exhausted_msg immediately.
    let err_zero = allocate_unique_temp_file_with(
        &tmp.path,
        0,
        &mut || "unused.tmp".to_string(),
        "exhausted-zero",
        None,
        None,
        "",
    )
    .expect_err("zero attempts must exhaust");
    assert_eq!(err_zero, "exhausted-zero");

    // L590-594: create_err_prefix Some vs None on missing directory.
    let missing_dir = tmp.path.join("missing_sub");
    let err_pref = allocate_unique_temp_file_with(
        &missing_dir,
        2,
        &mut || "a.tmp".to_string(),
        "exhausted",
        Some("create-prefix"),
        None,
        "",
    )
    .expect_err("missing dir must fail with prefix");
    assert!(err_pref.starts_with("create-prefix: "), "{err_pref}");

    let err_raw = allocate_unique_temp_file_with(
        &missing_dir,
        2,
        &mut || "b.tmp".to_string(),
        "exhausted",
        None,
        None,
        "",
    )
    .expect_err("missing dir must fail without prefix");
    assert!(
        !err_raw.is_empty() && !err_raw.starts_with("create-prefix: "),
        "{err_raw}"
    );

    // L708-711: corrupt TTF triggers inspect_or_subset_font_file_with_bytes Err and returns (None, None).
    let corrupt_ttf = tmp.path.join("corrupt.ttf");
    std::fs::write(&corrupt_ttf, b"not-a-valid-ttf").expect("write corrupt ttf");
    let (rep, guard) = prepare_subset_font_in(&corrupt_ttf, &["hello"], &tmp.path);
    assert!(rep.is_none());
    assert!(guard.is_none());
}

#[cfg(unix)]
#[test]
fn w3c8_unix_symlink_ancestor_prefix_and_marker_errors() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    let tmp = TempDirGuard::new("w3c8-unix");
    let real_dir = tmp.path.join("real_dir");
    let sym_dir = tmp.path.join("sym_dir");
    std::fs::create_dir_all(&real_dir).expect("mkdir real_dir");
    symlink(&real_dir, &sym_dir).expect("symlink dir");

    // L161-167: symlink ancestor rejected by assert_no_symlink_in_path.
    let err_sym = assert_no_symlink_in_path(&sym_dir.join("out.pdf"))
        .expect_err("symlink ancestor must fail");
    assert!(err_sym.contains("symlink or reparse point"), "{err_sym}");

    // L194-198: file/child produces ENOTDIR in canonicalize_existing_prefix.
    let blocker = tmp.path.join("blocker.txt");
    std::fs::write(&blocker, b"file").expect("write blocker");
    let err_enotdir = canonicalize_existing_prefix(&blocker.join("child.pdf"))
        .expect_err("ENOTDIR prefix must fail");
    assert!(
        err_enotdir.contains("failed to inspect path prefix"),
        "{err_enotdir}"
    );

    // L194-198 & L255-260: chmod 0o000 parent triggers EACCES (skip if root).
    let locked = tmp.path.join("locked_dir");
    let nested_child = locked.join("child.pdf");
    std::fs::create_dir_all(&locked).expect("mkdir locked_dir");
    std::fs::write(&nested_child, b"x").expect("write child");
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).expect("chmod 000");
    let _guard = ModeGuard {
        path: locked.clone(),
        mode: 0o755,
    };
    if nested_child.try_exists().is_err() {
        let err_prefix = canonicalize_existing_prefix(&nested_child)
            .expect_err("unreadable parent must fail prefix inspect");
        assert!(
            err_prefix.contains("failed to inspect path prefix"),
            "{err_prefix}"
        );

        let err_marker = is_project_root_dir(&locked)
            .expect_err("unreadable dir must fail project marker inspect");
        assert!(
            err_marker.contains("failed to inspect project marker"),
            "{err_marker}"
        );
    }
}

#[test]
fn w3c8_load_export_font_and_export_pdf_dir_target() {
    let _serial = global_test_serial();
    if !crate::commands::fs::pdfium_dynamic_library_present() {
        return;
    }

    let tmp = TempDirGuard::new("w3c8-pdfium");
    let proj = tmp.path.join("proj");
    let dir_target = proj.join("exports").join("as_dir");
    std::fs::create_dir_all(&dir_target).expect("mkdir dir_target");
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("workspace root")
        .to_path_buf();
    let valid_font = resolve_cjk_font(&repo_root, None).expect("repo CJK font");

    // L758-778: corrupt subset font falls back to original; invalid font_path returns Render error.
    {
        let _guard = crate::commands::fs::lock_pdfium();
        let pdfium = crate::commands::fs::pdfium().expect("pdfium available");
        let mut doc = pdfium.create_new_pdf().expect("create pdf");
        let mut subset_guard =
            Some(SubsetFontTempGuard::new_in(&tmp.path, b"corrupt-subset").expect("write temp"));
        let mut font_subset = Some(crate::pdf_subset::PdfFontSubsetReport {
            outline_format: "truetype".to_string(),
            subset_applied: true,
            original_bytes: 100,
            subset_bytes: 50,
            bytes_saved: 50,
            reduction_ratio: 0.5,
            unique_codepoints: 1,
            mapped_glyphs: 1,
            retained_glyphs: 2,
            total_glyphs: 4,
            fallback_reason: None,
        });
        let _token = load_export_font(&mut doc, &valid_font, &mut subset_guard, &mut font_subset)
            .expect("fallback to original font succeeds");
        assert!(subset_guard.is_none());
        let rep = font_subset.expect("report kept");
        assert!(!rep.subset_applied);
        assert!(
            rep.fallback_reason
                .as_deref()
                .is_some_and(|r| r.contains("subset font load failed")),
            "{:?}",
            rep.fallback_reason
        );

        let mut no_subset = None;
        let mut no_report = None;
        let err_font = load_export_font(
            &mut doc,
            &tmp.path.join("nonexistent-font.ttf"),
            &mut no_subset,
            &mut no_report,
        )
        .expect_err("invalid font path must fail");
        assert!(
            err_font.to_string().contains("load font failed"),
            "{err_font}"
        );
    }

    // L890-904: exporting onto an existing directory fails atomic replace (EISDIR).
    let err_dir = export_pdf(&PdfExportRequest {
        project_root: proj,
        target: dir_target.to_string_lossy().into_owned(),
        title: "Title".to_string(),
        paragraphs: vec!["Body".to_string()],
        font_path: Some(valid_font),
    })
    .expect_err("exporting to directory must fail");
    assert!(
        err_dir.to_string().contains("atomic replace failed"),
        "{err_dir}"
    );
}

#[test]
fn w3c10_standalone_export_nonexistent_relative_path() {
    let _serial = global_test_serial();
    // L351: nonexistent relative path takes the canonicalize_existing_prefix fallback cleanly.
    assert_standalone_export_path_safe(Path::new("nonexistent-rel-w3c10.pdf"))
        .expect("nonexistent relative path should be safe");

    // PdfTempGuard with bare filename (parent == "") falls back to "." and removes temp on drop.
    let guard = PdfTempGuard::new(Path::new("w4-bare-temp.pdf")).expect("bare temp guard");
    assert!(guard.path.exists());
    let temp_path = guard.path.clone();
    drop(guard);
    assert!(!temp_path.exists());

    // Symlinked project_root aliasing real_root catches canonical data-section export (QM/out.pdf).
    #[cfg(unix)]
    {
        let tmp = TempDirGuard::new("w4-canon-root-alias");
        let real_root = tmp.path.join("real-root");
        std::fs::create_dir_all(real_root.join("QM")).expect("mkdir QM");
        let link_root = tmp.path.join("link-root");
        std::os::unix::fs::symlink(&real_root, &link_root).expect("symlink root");
        let target_in_real_qm = real_root.join("QM").join("out.pdf");
        let err = assert_export_path_outside_data_sections(&link_root, &target_in_real_qm)
            .expect_err("canonical alias into QM must be rejected");
        assert!(
            matches!(err, PdfExportError::PathInsideDataSection(_)),
            "unexpected err: {err}"
        );
    }
}
