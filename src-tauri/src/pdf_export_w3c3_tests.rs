// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::global_test_serial;

struct TempDirGuard {
    path: PathBuf,
    links: Vec<PathBuf>,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-pdf-w3c3-{tag}-{}-{}",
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

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("workspace root")
        .to_path_buf()
}

fn pdfium_available() -> bool {
    crate::commands::fs::pdfium_dynamic_library_present()
}

fn build_minimal_subsettable_ttf() -> Vec<u8> {
    fn sfnt_checksum(data: &[u8]) -> u32 {
        let mut sum = 0u32;
        let (chunks, rem) = data.as_chunks::<4>();
        for c in chunks {
            sum = sum.wrapping_add(u32::from_be_bytes(*c));
        }
        if !rem.is_empty() {
            let mut tail = [0u8; 4];
            tail[..rem.len()].copy_from_slice(rem);
            sum = sum.wrapping_add(u32::from_be_bytes(tail));
        }
        sum
    }

    let simple_box = |pad_bytes: usize| -> Vec<u8> {
        let mut g = Vec::new();
        for v in [1i16, 0, 0, 500, 700] {
            g.extend_from_slice(&v.to_be_bytes());
        }
        g.extend_from_slice(&3u16.to_be_bytes());
        g.extend_from_slice(&(pad_bytes as u16).to_be_bytes());
        g.resize(g.len() + pad_bytes, 0x00);
        g.extend(std::iter::repeat_n(0x01u8, 4));
        for dx in [0i16, 500, 0, -500] {
            g.extend_from_slice(&dx.to_be_bytes());
        }
        for dy in [0i16, 0, 700, 0] {
            g.extend_from_slice(&dy.to_be_bytes());
        }
        while g.len() % 4 != 0 {
            g.push(0);
        }
        g
    };

    let mut glyphs = vec![simple_box(0), simple_box(0)];
    for _ in 2..16 {
        glyphs.push(simple_box(1024));
    }
    let num_glyphs = glyphs.len() as u16;
    let mut glyf = Vec::new();
    let mut offsets = Vec::new();
    for g in &glyphs {
        offsets.push(glyf.len());
        glyf.extend_from_slice(g);
    }
    offsets.push(glyf.len());

    let mut loca = Vec::new();
    for off in &offsets {
        loca.extend_from_slice(&(*off as u32).to_be_bytes());
    }

    let mut head = vec![0u8; 54];
    head[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
    head[12..16].copy_from_slice(&0x5F0F_3CF5u32.to_be_bytes());
    head[18..20].copy_from_slice(&1000u16.to_be_bytes());
    head[40..42].copy_from_slice(&700i16.to_be_bytes());
    head[50..52].copy_from_slice(&1i16.to_be_bytes());

    let mut maxp = vec![0u8; 32];
    maxp[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
    maxp[4..6].copy_from_slice(&num_glyphs.to_be_bytes());
    maxp[6..8].copy_from_slice(&4u16.to_be_bytes());
    maxp[8..10].copy_from_slice(&1u16.to_be_bytes());
    maxp[26..28].copy_from_slice(&1024u16.to_be_bytes());

    let mut hhea = vec![0u8; 36];
    hhea[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
    hhea[4..6].copy_from_slice(&800i16.to_be_bytes());
    hhea[6..8].copy_from_slice(&(-200i16).to_be_bytes());
    hhea[10..12].copy_from_slice(&600u16.to_be_bytes());
    hhea[34..36].copy_from_slice(&num_glyphs.to_be_bytes());

    let mut hmtx = Vec::with_capacity(num_glyphs as usize * 4);
    for _ in 0..num_glyphs {
        hmtx.extend_from_slice(&600u16.to_be_bytes());
        hmtx.extend_from_slice(&0i16.to_be_bytes());
    }

    let mut post = vec![0u8; 32];
    post[0..4].copy_from_slice(&0x0003_0000u32.to_be_bytes());

    let mut sub_f4 = Vec::new();
    let seg_count = 3u16;
    for w in [4u16, 0, 0, seg_count * 2, 4, 1, 0] {
        sub_f4.extend_from_slice(&w.to_be_bytes());
    }
    for cp in [0x0041u16, 0x0042, 0xFFFF] {
        sub_f4.extend_from_slice(&cp.to_be_bytes());
    }
    sub_f4.extend_from_slice(&0u16.to_be_bytes());
    for cp in [0x0041u16, 0x0042, 0xFFFF] {
        sub_f4.extend_from_slice(&cp.to_be_bytes());
    }
    for delta in [1i16 - 0x0041, 2i16 - 0x0042, 1i16] {
        sub_f4.extend_from_slice(&delta.to_be_bytes());
    }
    sub_f4.resize(sub_f4.len() + seg_count as usize * 2, 0);
    let f4_len = sub_f4.len() as u16;
    sub_f4[2..4].copy_from_slice(&f4_len.to_be_bytes());

    let mut cmap = Vec::new();
    cmap.extend_from_slice(&0u16.to_be_bytes());
    cmap.extend_from_slice(&1u16.to_be_bytes());
    cmap.extend_from_slice(&3u16.to_be_bytes());
    cmap.extend_from_slice(&1u16.to_be_bytes());
    cmap.extend_from_slice(&12u32.to_be_bytes());
    cmap.extend_from_slice(&sub_f4);

    let mut tables = vec![
        (*b"cmap", cmap),
        (*b"glyf", glyf),
        (*b"head", head),
        (*b"hhea", hhea),
        (*b"hmtx", hmtx),
        (*b"loca", loca),
        (*b"maxp", maxp),
        (*b"post", post),
    ];
    tables.sort_by_key(|t| t.0);
    let num_tables = tables.len() as u16;
    let entry_selector = num_tables.ilog2() as u16;
    let search_range = (1u16 << entry_selector) * 16;
    let range_shift = num_tables * 16 - search_range;
    let mut out = Vec::new();
    out.extend_from_slice(&0x0001_0000u32.to_be_bytes());
    for w in [num_tables, search_range, entry_selector, range_shift] {
        out.extend_from_slice(&w.to_be_bytes());
    }
    let dir_base = out.len();
    out.resize(dir_base + tables.len() * 16, 0);
    let mut head_off = 0usize;
    for (idx, (tag, data)) in tables.into_iter().enumerate() {
        let off = out.len();
        if &tag == b"head" {
            head_off = off;
        }
        let csum = sfnt_checksum(&data);
        let len = data.len() as u32;
        out.extend_from_slice(&data);
        while out.len() % 4 != 0 {
            out.push(0);
        }
        let rec = dir_base + idx * 16;
        out[rec..rec + 4].copy_from_slice(&tag);
        out[rec + 4..rec + 8].copy_from_slice(&csum.to_be_bytes());
        out[rec + 8..rec + 12].copy_from_slice(&(off as u32).to_be_bytes());
        out[rec + 12..rec + 16].copy_from_slice(&len.to_be_bytes());
    }
    let adj = 0xB1B0_AFBAu32.wrapping_sub(sfnt_checksum(&out));
    out[head_off + 8..head_off + 12].copy_from_slice(&adj.to_be_bytes());
    out
}

#[test]
fn w3c3_allocate_unique_temp_file_with_covers_retry_exhaustion_create_and_write_err() {
    let tmp = TempDirGuard::new("alloc-tmp");
    let collision = tmp.path.join("collision.tmp");
    std::fs::write(&collision, b"busy").expect("write collision");

    // 1) Retries on AlreadyExists and succeeds with second candidate.
    let mut seq = 0usize;
    let allocated = allocate_unique_temp_file_with(
        &tmp.path,
        4,
        &mut || {
            seq += 1;
            if seq == 1 {
                "collision.tmp".to_string()
            } else {
                "fresh.tmp".to_string()
            }
        },
        "exhausted",
        Some("create"),
        None,
        "write",
    )
    .expect("should allocate after collision");
    assert_eq!(allocated, tmp.path.join("fresh.tmp"));
    assert!(allocated.is_file());

    // 2) Exhausts max_attempts when every candidate exists.
    let err_exhaust = allocate_unique_temp_file_with(
        &tmp.path,
        2,
        &mut || "collision.tmp".to_string(),
        "exhausted-msg",
        None,
        None,
        "",
    )
    .expect_err("exhaustion must error");
    assert_eq!(err_exhaust, "exhausted-msg");

    // 3) Create error formats with and without prefix.
    let err_prefixed = allocate_unique_temp_file_with(
        &collision,
        2,
        &mut || "child.tmp".to_string(),
        "exhausted",
        Some("create subset temp font"),
        None,
        "",
    )
    .expect_err("file-as-dir must error");
    assert!(
        err_prefixed.starts_with("create subset temp font: "),
        "{err_prefixed}"
    );

    let err_raw = allocate_unique_temp_file_with(
        &collision,
        2,
        &mut || "child.tmp".to_string(),
        "exhausted",
        None,
        None,
        "",
    )
    .expect_err("file-as-dir must error");
    assert!(!err_raw.is_empty());

    // 4) Write failure deletes partially created temp file.
    let partial = tmp.path.join("partial.tmp");
    let mut failing_write =
        |_f: &mut std::fs::File| -> std::io::Result<()> { Err(std::io::Error::other("disk full")) };
    let err_write = allocate_unique_temp_file_with(
        &tmp.path,
        2,
        &mut || "partial.tmp".to_string(),
        "exhausted",
        Some("create"),
        Some(&mut failing_write),
        "write subset temp font",
    )
    .expect_err("write failure must error");
    assert!(err_write.contains("disk full"), "{err_write}");
    assert!(!partial.exists(), "partial temp file must be removed");
}

#[test]
fn w3c3_prepare_subset_font_in_demotes_report_when_temp_dir_is_file() {
    let tmp = TempDirGuard::new("subset-demote");
    let ttf_path = tmp.path.join("mini.ttf");
    std::fs::write(&ttf_path, build_minimal_subsettable_ttf()).expect("write mini ttf");
    let blocker = tmp.path.join("not-a-dir");
    std::fs::write(&blocker, b"x").expect("write blocker");

    let (report, guard) = prepare_subset_font_in(&ttf_path, &["A"], &blocker);
    let rep = report.expect("subset report should still be returned");
    assert!(guard.is_none());
    assert!(!rep.subset_applied);
    assert_eq!(rep.bytes_saved, 0);
    assert!(
        rep.fallback_reason
            .as_deref()
            .is_some_and(|r| r.contains("subset temp write failed")),
        "unexpected fallback reason: {:?}",
        rep.fallback_reason
    );
}

#[test]
fn w3c3_export_pdf_case_folded_ok_multipage_corrupt_subset_fallback_and_dir_replace_err() {
    let _serial = global_test_serial();
    let tmp = TempDirGuard::new("export-cases");
    let proj = tmp.path.join("MixedCaseProj");
    std::fs::create_dir_all(proj.join("exports")).expect("mkdir exports");

    // Safe path outside data sections with folded ASCII case is accepted.
    let lower_proj = tmp.path.join("mixedcaseproj");
    assert!(
        assert_export_path_outside_data_sections(&proj, &lower_proj.join("exports/ok.pdf")).is_ok()
    );

    if !pdfium_available() {
        eprintln!("skip: pdfium unavailable");
        return;
    }

    let font_path = resolve_cjk_font(&repo_root(), None).expect("repo CJK font");

    // 1) `load_export_font` falls back to original font when subset temp font is corrupt.
    {
        let _guard = crate::commands::fs::lock_pdfium();
        let pdfium = crate::commands::fs::pdfium().expect("pdfium instance");
        let mut doc = pdfium.create_new_pdf().expect("create doc");
        let bad_subset = SubsetFontTempGuard::new_in(&tmp.path, b"corrupt-subset-ttf")
            .expect("write corrupt subset");
        let mut subset_opt = Some(bad_subset);
        let mut report_opt = Some(crate::pdf_subset::PdfFontSubsetReport {
            outline_format: "truetype".to_string(),
            subset_applied: true,
            original_bytes: 1000,
            subset_bytes: 200,
            bytes_saved: 800,
            reduction_ratio: 0.8,
            unique_codepoints: 2,
            mapped_glyphs: 2,
            retained_glyphs: 3,
            total_glyphs: 10,
            fallback_reason: None,
        });
        let _token = load_export_font(&mut doc, &font_path, &mut subset_opt, &mut report_opt)
            .expect("fallback to original font should succeed");
        assert!(subset_opt.is_none());
        let rep = report_opt.expect("report kept");
        assert!(!rep.subset_applied);
        assert!(rep
            .fallback_reason
            .as_deref()
            .is_some_and(|r| r.contains("subset font load failed")));
    }

    // 2) Multi-page pagination produces pages >= 2.
    let multi_target = proj.join("exports").join("multi.pdf");
    let paragraphs: Vec<String> = (0..80)
        .map(|i| format!("第{i}段：夜风穿过长廊，纸页翻动出轻微的沙沙声。"))
        .collect();
    let multi_report = export_pdf(&PdfExportRequest {
        project_root: proj.clone(),
        target: multi_target.to_string_lossy().to_string(),
        title: "分页测试".to_string(),
        paragraphs,
        font_path: Some(font_path.clone()),
    })
    .expect("multipage export should succeed");
    assert!(
        multi_report.pages >= 2,
        "expected >=2 pages, got {}",
        multi_report.pages
    );
    assert!(multi_report.bytes_written > 0);

    // 3) Replacing an existing directory fails cleanly with `atomic replace failed`.
    let dir_target = proj.join("exports").join("existing_dir.pdf");
    std::fs::create_dir_all(&dir_target).expect("mkdir existing_dir.pdf");
    let replace_err = export_pdf(&PdfExportRequest {
        project_root: proj.clone(),
        target: dir_target.to_string_lossy().to_string(),
        title: "替换失败".to_string(),
        paragraphs: vec!["正文".to_string()],
        font_path: Some(font_path),
    })
    .expect_err("renaming temp pdf onto directory must fail");
    assert!(
        matches!(&replace_err, PdfExportError::Io(msg) if msg.contains("atomic replace failed")),
        "unexpected error: {replace_err}"
    );
}

#[test]
fn w3c3_api_export_pdf_rejects_when_app_locked() {
    let _serial = global_test_serial();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build runtime");
    rt.block_on(async {
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        let err = api::export_pdf(
            "/tmp/proj".to_string(),
            "exports/out.pdf".to_string(),
            "t".to_string(),
            vec!["p".to_string()],
        )
        .await
        .expect_err("export_pdf API must reject when locked");
        assert!(err.contains(crate::app_lock::APP_LOCK_LOCKED_ERR), "{err}");
    });
}

#[cfg(unix)]
#[test]
fn w3c3_unix_standalone_symlink_markers_and_unreadable_novel_dir() {
    use std::os::unix::fs::PermissionsExt;

    struct ModeRestore {
        path: PathBuf,
        mode: u32,
    }
    impl Drop for ModeRestore {
        fn drop(&mut self) {
            let _ =
                std::fs::set_permissions(&self.path, std::fs::Permissions::from_mode(self.mode));
        }
    }

    let mut tmp = TempDirGuard::new("unix-markers");

    // Symlinked `.novel` marker under `backups/out.pdf`.
    let sym_marker_proj = tmp.path.join("sym-marker");
    std::fs::create_dir_all(&sym_marker_proj).expect("mkdir sym-marker");
    let real_novel = tmp.path.join("real-novel");
    std::fs::create_dir_all(&real_novel).expect("mkdir real-novel");
    let link_novel = sym_marker_proj.join(".novel");
    std::os::unix::fs::symlink(&real_novel, &link_novel).expect("symlink .novel");
    tmp.register_link(link_novel);
    let err = assert_standalone_export_path_safe(&sym_marker_proj.join("backups/out.pdf"))
        .expect_err("symlinked .novel marker must be rejected");
    assert!(
        err.contains("refusing to trust symlinked project marker"),
        "{err}"
    );

    // Symlinked `backups` directory itself is rejected by `assert_no_symlink_in_path`.
    let sym_backup_proj = tmp.path.join("sym-backup");
    std::fs::create_dir_all(&sym_backup_proj).expect("mkdir sym-backup");
    let real_backup = tmp.path.join("real-backup");
    std::fs::create_dir_all(&real_backup).expect("mkdir real-backup");
    let link_backup = sym_backup_proj.join("backups");
    std::os::unix::fs::symlink(&real_backup, &link_backup).expect("symlink backups");
    tmp.register_link(link_backup.clone());
    let err2 = assert_standalone_export_path_safe(&link_backup.join("out.pdf"))
        .expect_err("symlinked backups dir must be rejected");
    assert!(err2.contains("traverses symlink"), "{err2}");

    // Unreadable `.novel` directory exercises non-NotFound error on non-root and stays safe on root.
    let perm_proj = tmp.path.join("perm-proj");
    let perm_novel = perm_proj.join(".novel");
    std::fs::create_dir_all(&perm_novel).expect("mkdir perm .novel");
    std::fs::set_permissions(&perm_novel, std::fs::Permissions::from_mode(0o000))
        .expect("chmod 000");
    let _restore = ModeRestore {
        path: perm_novel,
        mode: 0o755,
    };
    let res = is_project_root_dir(&perm_proj);
    if let Err(e) = res {
        assert!(e.contains("failed to inspect project marker"), "{e}");
    }
}

#[test]
fn w3c4_prefix_and_project_root_error_branches() {
    let nul = Path::new("bad\0path");
    let err_prefix = canonicalize_existing_prefix(nul).expect_err("NUL prefix must fail");
    assert!(
        err_prefix.contains("failed to inspect path prefix"),
        "{err_prefix}"
    );

    let err_marker = is_project_root_dir(nul).expect_err("NUL marker must fail");
    assert!(
        err_marker.contains("failed to inspect project marker"),
        "{err_marker}"
    );

    let err_root_canon =
        assert_export_path_outside_data_sections(Path::new("bad\0root"), Path::new("out.pdf"))
            .expect_err("NUL project root must fail");
    assert!(
        matches!(err_root_canon, PdfExportError::PathInsideDataSection(_)),
        "unexpected: {err_root_canon}"
    );
}

#[cfg(unix)]
#[test]
fn w3c4_unix_novel_file_symlink_status_folded_root_and_readonly_subset_dir() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    struct ModeRestore {
        path: PathBuf,
        mode: u32,
    }
    impl Drop for ModeRestore {
        fn drop(&mut self) {
            let _ =
                std::fs::set_permissions(&self.path, std::fs::Permissions::from_mode(self.mode));
        }
    }

    let mut tmp = TempDirGuard::new("w3c4-unix");

    // `.novel` as regular file triggers ENOTDIR on `.novel/status.json` -> Ok(false).
    let file_marker = tmp.path.join("file-marker");
    std::fs::create_dir_all(&file_marker).expect("mkdir file-marker");
    std::fs::write(file_marker.join(".novel"), b"not-dir").expect("write .novel file");
    assert!(!is_project_root_dir(&file_marker).expect("ENOTDIR on status.json returns Ok(false)"));

    // Symlinked `.novel/status.json` must be rejected.
    let sym_status_proj = tmp.path.join("sym-status");
    std::fs::create_dir_all(sym_status_proj.join(".novel")).expect("mkdir .novel");
    let real_status = tmp.path.join("real-status.json");
    std::fs::write(&real_status, b"{}").expect("write real status");
    let link_status = sym_status_proj.join(".novel").join("status.json");
    symlink(&real_status, &link_status).expect("symlink status.json");
    tmp.register_link(link_status);
    let err_status =
        is_project_root_dir(&sym_status_proj).expect_err("symlinked status.json must be rejected");
    assert!(
        err_status.contains("refusing to trust symlinked project marker"),
        "{err_status}"
    );

    // Trailing-dot folded root exercises `rel_folded` branch when `res_raw` != `root_raw`.
    let dot_root = tmp.path.join("proj.");
    std::fs::create_dir_all(&dot_root).expect("mkdir proj.");
    let folded_target = tmp.path.join("proj").join("exports").join("ok.pdf");
    assert!(assert_export_path_outside_data_sections(&dot_root, &folded_target).is_ok());

    // Read-only existing dir triggers `allocate_unique_temp_file_with` error inside `SubsetFontTempGuard::new_in`.
    let ro_dir = tmp.path.join("ro_subset");
    std::fs::create_dir_all(&ro_dir).expect("mkdir ro_subset");
    std::fs::set_permissions(&ro_dir, std::fs::Permissions::from_mode(0o555)).expect("chmod 0555");
    let _restore = ModeRestore {
        path: ro_dir.clone(),
        mode: 0o755,
    };
    if std::fs::File::create(ro_dir.join("probe")).is_err() {
        assert!(SubsetFontTempGuard::new_in(&ro_dir, b"ttf").is_err());
    }

    // Unreadable `.novel` directory (`chmod 000`) exercises non-NotFound error on `status.json` (skip if root).
    let locked_proj = tmp.path.join("locked-novel");
    let locked_novel = locked_proj.join(".novel");
    std::fs::create_dir_all(&locked_novel).expect("mkdir locked .novel");
    std::fs::set_permissions(&locked_novel, std::fs::Permissions::from_mode(0o000))
        .expect("chmod 000");
    let _restore_novel = ModeRestore {
        path: locked_novel,
        mode: 0o755,
    };
    if let Err(e) = is_project_root_dir(&locked_proj) {
        assert!(e.contains("failed to inspect project marker"), "{e}");
    }
}
