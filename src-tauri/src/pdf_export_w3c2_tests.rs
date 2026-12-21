// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard {
    path: PathBuf,
    links: Vec<PathBuf>,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-pdf-w3c2-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self {
            path,
            links: Vec::new(),
        }
    }

    #[cfg(unix)]
    fn register_link(&mut self, link: PathBuf) {
        self.links.push(link);
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        for link in self.links.drain(..).rev() {
            let _ = std::fs::remove_file(&link);
        }
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

#[test]
fn w3c2_pdf_export_error_display_and_demote_report() {
    let cases = [
        (
            PdfExportError::PathInsideDataSection("sec".to_string()),
            "PDF_EXPORT_PATH_INSIDE_DATA_SECTION: sec",
        ),
        (PdfExportError::Io("io".to_string()), "PDF_EXPORT_IO: io"),
        (
            PdfExportError::Render("rnd".to_string()),
            "PDF_EXPORT_RENDER: rnd",
        ),
        (
            PdfExportError::FontMissing("fnt".to_string()),
            "PDF_EXPORT_FONT_MISSING: fnt",
        ),
    ];
    for (err, expected) in cases {
        assert_eq!(err.to_string(), expected);
    }

    let mut report = crate::pdf_subset::PdfFontSubsetReport {
        outline_format: "truetype".to_string(),
        subset_applied: true,
        original_bytes: 4096,
        subset_bytes: 1024,
        bytes_saved: 3072,
        reduction_ratio: 0.75,
        unique_codepoints: 12,
        mapped_glyphs: 12,
        retained_glyphs: 14,
        total_glyphs: 500,
        fallback_reason: None,
    };
    demote_font_subset_report(&mut report, "temp write failed".to_string());
    assert!(!report.subset_applied);
    assert_eq!(report.subset_bytes, 4096);
    assert_eq!(report.bytes_saved, 0);
    assert_eq!(report.reduction_ratio, 0.0);
    assert_eq!(report.retained_glyphs, 500);
    assert_eq!(report.fallback_reason.as_deref(), Some("temp write failed"));
}

#[test]
fn w3c2_canonicalize_prefix_and_is_project_root_dir_branches() {
    // Non-existent relative single-segment path returns Ok(None).
    let rel_missing = format!("nb-nonexistent-w3c2-{}", uuid::Uuid::new_v4().simple());
    assert_eq!(
        canonicalize_existing_prefix(Path::new(&rel_missing)),
        Ok(None)
    );

    let tmp = TempDirGuard::new("markers");
    let proj = tmp.path.join("proj");
    std::fs::create_dir_all(&proj).expect("mkdir proj");
    assert_eq!(is_project_root_dir(&proj), Ok(false));

    // `.novel` as directory without `status.json` still marks project root.
    let novel_dir = proj.join(".novel");
    std::fs::create_dir_all(&novel_dir).expect("mkdir .novel");
    assert_eq!(is_project_root_dir(&proj), Ok(true));

    // `.novel` as a regular file triggers NotADirectory on `.novel/status.json` (Unix).
    let file_marker_dir = tmp.path.join("file-marker");
    std::fs::create_dir_all(&file_marker_dir).expect("mkdir file-marker");
    std::fs::write(file_marker_dir.join(".novel"), b"not-a-dir").expect("write .novel file");
    assert_eq!(is_project_root_dir(&file_marker_dir), Ok(false));

    #[cfg(unix)]
    {
        let mut tmp_unix = TempDirGuard::new("unix-markers");
        let regular = tmp_unix.path.join("regular");
        std::fs::write(&regular, b"file").expect("write regular");

        // `try_exists()` under a regular file yields ENOTDIR.
        assert!(canonicalize_existing_prefix(&regular.join("child.pdf")).is_err());
        assert!(is_project_root_dir(&regular).is_err());

        // Symlinked `.novel/status.json` is rejected.
        let sym_status_proj = tmp_unix.path.join("sym-status-proj");
        std::fs::create_dir_all(sym_status_proj.join(".novel")).expect("mkdir .novel");
        let target_status = tmp_unix.path.join("outside-status.json");
        std::fs::write(&target_status, b"{}").expect("write outside status");
        let link_status = sym_status_proj.join(".novel").join("status.json");
        std::os::unix::fs::symlink(&target_status, &link_status).expect("symlink status.json");
        tmp_unix.register_link(link_status);
        let err = is_project_root_dir(&sym_status_proj).expect_err("symlink status rejected");
        assert!(err.contains("refusing to trust symlinked project marker"));

        // Propagates `is_project_root_dir` error through `check_standalone_path_components`.
        let err2 = check_standalone_path_components(
            &sym_status_proj.join("backups").join("out.pdf"),
            "sym-status-proj/backups/out.pdf",
        )
        .expect_err("propagate marker error");
        assert!(err2.contains("refusing to trust symlinked project marker"));

        // Symlinked `.novel` directory is rejected.
        let sym_novel_proj = tmp_unix.path.join("sym-novel-proj");
        std::fs::create_dir_all(&sym_novel_proj).expect("mkdir sym-novel-proj");
        let real_novel = tmp_unix.path.join("real-novel");
        std::fs::create_dir_all(&real_novel).expect("mkdir real-novel");
        let link_novel = sym_novel_proj.join(".novel");
        std::os::unix::fs::symlink(&real_novel, &link_novel).expect("symlink .novel");
        tmp_unix.register_link(link_novel);
        assert!(is_project_root_dir(&sym_novel_proj).is_err());
    }
}

#[test]
fn w3c2_standalone_and_export_path_guards_cover_edge_arms() {
    let tmp = TempDirGuard::new("guards");
    let proj = tmp.path.join("MixedCaseProj");
    std::fs::create_dir_all(proj.join(".novel")).expect("mkdir .novel");

    // Standalone validation arms.
    assert!(assert_standalone_export_path_safe(Path::new("")).is_err());
    assert!(assert_standalone_export_path_safe(Path::new("bad\x01.pdf")).is_err());
    assert!(assert_standalone_export_path_safe(Path::new("dir/..")).is_err());
    assert!(assert_standalone_export_path_safe(Path::new("dir/out.pdf:ads")).is_err());
    assert!(assert_standalone_export_path_safe(&proj.join(".novel").join("a.pdf")).is_err());
    assert!(assert_standalone_export_path_safe(&proj.join("backups").join("a.pdf")).is_err());
    // Outside a project root, generic segment `backups` is allowed.
    let outside = tmp.path.join("backups").join("book.pdf");
    assert!(assert_standalone_export_path_safe(&outside).is_ok());

    // `assert_export_path_outside_data_sections` validation arms.
    assert!(assert_export_path_outside_data_sections(&proj, Path::new("  ")).is_err());
    assert!(assert_export_path_outside_data_sections(&proj, Path::new("a\nb.pdf")).is_err());
    assert!(assert_export_path_outside_data_sections(&proj, Path::new("a.pdf:stream")).is_err());
    assert!(assert_export_path_outside_data_sections(&proj, Path::new("../out.pdf")).is_err());
    assert!(assert_export_path_outside_data_sections(&proj, Path::new(".")).is_err());
    assert!(assert_export_path_outside_data_sections(&proj, &proj).is_err());

    // Mixed-case target inside lexical project root hits `res_folded.starts_with(&root_folded)`.
    let lower_proj = tmp.path.join("mixedcaseproj");
    let err = assert_export_path_outside_data_sections(&proj, &lower_proj.join("QM/book.pdf"));
    if cfg!(windows) || cfg!(target_os = "macos") {
        assert!(matches!(err, Err(PdfExportError::PathInsideDataSection(_))));
    } else {
        // Case-sensitive filesystems treat them as distinct directories.
        assert!(err.is_ok());
    }

    // Outside project root with `backups/` segment is allowed.
    assert!(assert_export_path_outside_data_sections(&proj, &outside).is_ok());

    #[cfg(unix)]
    {
        let mut tmp_unix = TempDirGuard::new("unix-export-guards");
        let real_root = tmp_unix.path.join("real-root");
        std::fs::create_dir_all(&real_root).expect("mkdir real-root");
        let link_root = tmp_unix.path.join("link-root");
        std::os::unix::fs::symlink(&real_root, &link_root).expect("symlink root");
        tmp_unix.register_link(link_root.clone());

        // `project_root` is a symlink pointing to `real_root`, target is `real_root` directly
        // -> lexical comparison differs, canonical comparison matches `c_folded == cr_folded`.
        let err = assert_export_path_outside_data_sections(&link_root, &real_root)
            .expect_err("canonical root match rejected");
        assert!(matches!(err, PdfExportError::PathInsideDataSection(_)));

        // `canonicalize(project_root)` non-NotFound error (ENOTDIR via file/sub).
        let regular = tmp_unix.path.join("regular-file");
        std::fs::write(&regular, b"x").expect("write regular");
        let bad_root = regular.join("sub");
        let err2 =
            assert_export_path_outside_data_sections(&bad_root, &tmp_unix.path.join("outside.pdf"))
                .expect_err("ENOTDIR on project_root canonicalize");
        assert!(matches!(err2, PdfExportError::PathInsideDataSection(_)));

        // `canonicalize_existing_prefix` error on standalone path under regular file.
        let bad_standalone = regular.join("child.pdf");
        assert!(assert_standalone_export_path_safe(&bad_standalone).is_err());
    }
}

#[test]
fn w3c2_temp_guards_subset_fallback_and_font_resolution() {
    let tmp = TempDirGuard::new("guards-font");

    // `PdfTempGuard::new` normal create + disarm/drop cleanup.
    let target = tmp.path.join("out.pdf");
    {
        let mut guard = PdfTempGuard::new(&target).expect("alloc pdf temp");
        assert!(guard.path.is_file());
        guard.disarm();
        let path_copy = guard.path.clone();
        drop(guard);
        assert!(path_copy.is_file());
        let _ = std::fs::remove_file(path_copy);
    }
    {
        let guard = PdfTempGuard::new(&target).expect("alloc pdf temp armed");
        let path_copy = guard.path.clone();
        assert!(path_copy.is_file());
        drop(guard);
        assert!(!path_copy.exists());
    }

    // `PdfTempGuard::new` when parent is a regular file fails with Io error.
    let blocker = tmp.path.join("blocker");
    std::fs::write(&blocker, b"not-a-dir").expect("write blocker");
    let err = PdfTempGuard::new(&blocker.join("out.pdf"))
        .err()
        .expect("file parent must fail");
    assert!(matches!(err, PdfExportError::Io(_)));

    // `SubsetFontTempGuard::new_in` normal create + drop cleanup, and file-as-dir failure.
    {
        let guard = SubsetFontTempGuard::new_in(&tmp.path, b"TTF-BYTES").expect("subset temp");
        assert_eq!(std::fs::read(&guard.path).expect("read"), b"TTF-BYTES");
        let path_copy = guard.path.clone();
        drop(guard);
        assert!(!path_copy.exists());
    }
    assert!(SubsetFontTempGuard::new_in(&blocker, b"TTF-BYTES").is_err());

    // `prepare_subset_font` returns (None, None) on missing or corrupt font file.
    let missing_font = tmp.path.join("missing.ttf");
    let (rep, guard) = prepare_subset_font(&missing_font, &["hello"]);
    assert!(rep.is_none());
    assert!(guard.is_none());

    let corrupt_font = tmp.path.join("corrupt.ttf");
    std::fs::write(&corrupt_font, b"not-a-real-font").expect("write corrupt");
    let (rep2, guard2) = prepare_subset_font(&corrupt_font, &["hello"]);
    assert!(rep2.is_none());
    assert!(guard2.is_none());

    // `resolve_cjk_font`: explicit existing override wins.
    let resolved = resolve_cjk_font(&tmp.path, Some(&corrupt_font)).expect("explicit font");
    assert_eq!(resolved, corrupt_font);

    // `resolve_cjk_font`: missing override falls back to search (may succeed if repo font exists
    // near exe, or return FontMissing otherwise).
    let res = resolve_cjk_font(&tmp.path, Some(&missing_font));
    if let Err(e) = res {
        assert!(matches!(e, PdfExportError::FontMissing(_)));
    }
}
