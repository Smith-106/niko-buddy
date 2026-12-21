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
