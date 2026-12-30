use super::*;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("repo root")
        .to_path_buf()
}

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nb-pdf-export-{}-{}-{}",
        tag,
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    dir
}

#[test]
fn rejects_path_inside_novel() {
    let root = repo_root();
    let err = assert_export_path_outside_data_sections(&root, Path::new(".novel/exports/book.pdf"))
        .expect_err("数据区必须拒绝");
    assert!(
        matches!(err, PdfExportError::PathInsideDataSection(_)),
        "got {err:?}"
    );
    assert!(err.to_string().contains("PATH_INSIDE_DATA_SECTION"));

    // 绝对路径落在数据区同样拒绝。
    assert!(
        assert_export_path_outside_data_sections(&root, &root.join(".novel").join("book.pdf"))
            .is_err()
    );
}

#[test]
fn rejects_path_inside_qm() {
    let root = repo_root();
    let err = assert_export_path_outside_data_sections(&root, Path::new("QM/exports/book.pdf"))
        .expect_err("QM 必须拒绝");
    assert!(matches!(err, PdfExportError::PathInsideDataSection(_)));
    assert!(
        assert_export_path_outside_data_sections(&root, Path::new(".niko-buddy/book.pdf")).is_err()
    );
    assert!(assert_export_path_outside_data_sections(&root, Path::new("backups/a/b.pdf")).is_err());
    // 越界同样拒绝。
    assert!(assert_export_path_outside_data_sections(&root, Path::new("../escape.pdf")).is_err());
}

#[test]
fn accepts_export_target_outside_data_sections() {
    let root = repo_root();
    let ok = assert_export_path_outside_data_sections(&root, Path::new("exports/book.pdf"))
        .expect("数据区之外应通过");
    assert!(
        ok.to_string_lossy().ends_with("exports/book.pdf")
            || ok.to_string_lossy().ends_with("exports\\book.pdf")
    );
    // 长得像数据区但路径段不同的目录不受影响。
    assert!(
        assert_export_path_outside_data_sections(&root, Path::new("book/.novelish/notes.pdf"))
            .is_ok()
    );
}

#[test]
fn rejects_case_variants_ads_trailing_dots_and_extra_data_sections() {
    let root = repo_root();
    for bad in [
        "qm/out.pdf",
        "Qm./out.pdf",
        "QM:ads/out.pdf",
        "exports/book.pdf:stream",
        "wiki/out.pdf",
        "WiKi/out.pdf",
        "canon/out.pdf",
        ".qm-drafts/out.pdf",
        ".NOVEL/out.pdf",
        "exports/../QM/out.pdf",
    ] {
        assert!(
            assert_export_path_outside_data_sections(&root, Path::new(bad)).is_err(),
            "expected project export guard to reject {bad:?}"
        );
    }
    // 独立导出对强特征目录、ADS 与 `..` 始终无条件拒绝。
    for always_bad in [
        "QM:ads/out.docx",
        "exports/book.docx:stream",
        ".qm-drafts/out.docx",
        ".NOVEL/out.docx",
        ".niko-buddy/out.epub",
        ".git/config",
        ".GIT/hooks/pre-commit.pdf",
        "exports/../QM/out.docx",
    ] {
        assert!(
            assert_standalone_export_path_safe(Path::new(always_bad)).is_err(),
            "expected standalone export guard to reject {always_bad:?}"
        );
    }
    assert!(assert_standalone_export_path_safe(Path::new("exports/book.docx")).is_ok());
}

#[test]
fn allows_external_backups_and_wiki_while_blocking_real_project_data_sections() {
    let base = std::env::temp_dir().join(format!("niko-pdf-guard-r2-01-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let project = base.join("my-novel");
    std::fs::create_dir_all(project.join(".novel")).expect("mkdir .novel");
    let external_backups = base.join("Backups");
    let external_wiki = base.join("wiki");
    std::fs::create_dir_all(&external_backups).expect("mkdir Backups");
    std::fs::create_dir_all(&external_wiki).expect("mkdir wiki");

    // 1) 项目外合法目录（Backups/wiki）放行 PDF / DOCX / EPUB
    assert!(
        assert_export_path_outside_data_sections(&project, &external_backups.join("book.pdf"))
            .is_ok(),
        "项目外 Backups/book.pdf 不应被误杀"
    );
    assert!(
        assert_export_path_outside_data_sections(&project, &external_wiki.join("book.pdf")).is_ok(),
        "项目外 wiki/book.pdf 不应被误杀"
    );
    assert!(
        assert_standalone_export_path_safe(&external_backups.join("book.docx")).is_ok(),
        "独立导出到非项目根下的 Backups/book.docx 应放行"
    );
    assert!(
        assert_standalone_export_path_safe(&external_wiki.join("book.epub")).is_ok(),
        "独立导出到非项目根下的 wiki/book.epub 应放行"
    );

    // 2) 真实项目根（含 .novel/）下的数据区目录仍严格拒绝
    for bad_rel in [
        "QM/book.docx",
        "Qm./book.docx",
        "backups/book.epub",
        "wiki/book.docx",
        "canon/book.epub",
        ".novel/book.docx",
        ".niko-buddy/book.epub",
        ".qm-drafts/book.docx",
        ".git/config",
        ".git/hooks/pre-commit",
    ] {
        let bad_path = project.join(bad_rel);
        assert!(
            assert_standalone_export_path_safe(&bad_path).is_err(),
            "真实项目根下的 {bad_rel} 必须被独立导出拦截"
        );
        assert!(
            assert_export_path_outside_data_sections(&project, &bad_path).is_err(),
            "真实项目根下的 {bad_rel} 必须被项目导出拦截"
        );
    }

    // 3) 若项目本身位于名为 Backups 的外层目录下，项目内 exports/ 仍放行，而项目内 backups/ 仍拦截
    let nested_project = external_backups.join("nested-novel");
    std::fs::create_dir_all(nested_project.join(".novel")).expect("mkdir nested .novel");
    assert!(assert_export_path_outside_data_sections(
        &nested_project,
        &nested_project.join("exports").join("book.pdf")
    )
    .is_ok());
    assert!(
        assert_standalone_export_path_safe(&nested_project.join("exports").join("book.docx"))
            .is_ok()
    );
    assert!(assert_export_path_outside_data_sections(
        &nested_project,
        &nested_project.join("backups").join("book.pdf")
    )
    .is_err());
    assert!(
        assert_standalone_export_path_safe(&nested_project.join("backups").join("book.epub"))
            .is_err()
    );

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn line_spacing_is_fixed_at_one_point_five() {
    assert_eq!(LINE_HEIGHT_RATIO, 1.5);
    let advance = DEFAULT_FONT_SIZE_PT * LINE_HEIGHT_RATIO;
    assert_eq!(advance, 16.5);
    // 折行是确定性的且不丢字。
    let lines = wrap_paragraph("中文字符测试内容", 4);
    assert_eq!(lines, vec!["中文字符", "测试内容"]);
    assert_eq!(wrap_paragraph("", 10), vec![String::new()]);
}

#[test]
fn embedded_cjk_font_asset_exists() {
    let font = resolve_cjk_font(&repo_root(), None).expect("字体资产必须存在");
    let size = std::fs::metadata(&font).expect("font metadata").len();
    assert!(size > 1_000_000, "字体资产过小：{size} bytes");
    assert!(font.to_string_lossy().contains(CJK_FONT_TTF_FILE));
}

/// pdfium 动态库可用性：本地极简环境缺失时可跳过，但 CI 环境默认 fail-fast（#203.12），
/// 除非显式声明 `NICO_ALLOW_SKIP_PDFIUM_TESTS=1`。
fn pdfium_available() -> bool {
    crate::commands::fs::pdfium_dynamic_library_present()
}

fn require_pdfium_or_skip(case_name: &str) -> bool {
    if pdfium_available() {
        return true;
    }
    let in_ci = std::env::var("CI")
        .map(|v| {
            let trimmed = v.trim();
            trimmed == "1" || trimmed.eq_ignore_ascii_case("true")
        })
        .unwrap_or(false);
    let allow_skip = std::env::var("NICO_ALLOW_SKIP_PDFIUM_TESTS")
        .map(|v| v.trim() == "1")
        .unwrap_or(false);
    if in_ci && !allow_skip {
        panic!(
            "PDFium dynamic library missing in CI for test `{case_name}` \
             (set NICO_ALLOW_SKIP_PDFIUM_TESTS=1 only when intentionally skipping PDFium tests)"
        );
    }
    eprintln!("skip: pdfium 动态库不可用，跳过 {case_name}");
    false
}

/// 生成 F-008 交付样本 docs/p5/f008-sample.pdf（返回报告与段落，供断言复用）。
fn write_f008_sample(root: &std::path::Path) -> (PdfExportReport, Vec<String>) {
    let out_dir = root.join("docs").join("p5");
    std::fs::create_dir_all(&out_dir).expect("mkdir docs/p5");
    let target = out_dir.join("f008-sample.pdf");
    let paragraphs: Vec<String> = (0..3)
        .map(|i| {
            format!(
                "第{}段：林舟推开门，屋里的灯还亮着。夜色从窗缝里渗进来。",
                i + 1
            )
        })
        .collect();
    let report = export_pdf(&PdfExportRequest {
        project_root: root.to_path_buf(),
        target: target.to_string_lossy().to_string(),
        title: "F-008 样本".to_string(),
        paragraphs: paragraphs.clone(),
        font_path: None,
    })
    .expect("导出应成功");
    (report, paragraphs)
}

/// 真实生成一份中文 PDF 并做机械核验：字体已嵌入 + 中文可回读 + 页数一致。
#[test]
fn exports_cjk_sample_with_embedded_font() {
    if !require_pdfium_or_skip("exports_cjk_sample_with_embedded_font") {
        return;
    }
    // pdfium 动态库由 `commands::fs::pdfium_candidate_paths()` 在源码树内自动发现
    // （仓库自带 `src-tauri/pdfium/pdfium.dll` / `libpdfium.dylib` / `libpdfium.so`），
    // 无需测试注入环境变量。
    let root = repo_root();
    let (report, paragraphs) = write_f008_sample(&root);
    let target = root.join("docs").join("p5").join("f008-sample.pdf");

    assert!(
        report.bytes_written > 10_000,
        "产物过小：{}",
        report.bytes_written
    );
    assert!(report.pages >= 1);
    assert_eq!(report.font, CJK_FONT_TTF_FILE);
    assert_eq!(report.line_height_ratio, 1.5);
    assert!(
        report.bytes_written < 1_500_000,
        "TrueType 子集化后单章样本 PDF 应小于 1.5 MB，实际：{} bytes",
        report.bytes_written
    );
    let sub = report
        .font_subset
        .as_ref()
        .expect("bundled TrueType font must emit subset report");
    assert_eq!(sub.outline_format, "truetype_glyf");
    assert!(
        sub.subset_applied,
        "bundled TrueType font must apply real subsetting, got fallback: {:?}",
        sub.fallback_reason
    );
    assert!(sub.bytes_saved > 20_000_000);

    let bytes = std::fs::read(&target).expect("read pdf");
    let text = String::from_utf8_lossy(&bytes);
    assert!(
        text.contains("NotoSerifCJKsc"),
        "PDF 内未出现嵌入字体名（字体未嵌入？）"
    );

    // 回读：页数与中文内容一致 → 文本对象确实带着 CJK 内容写入。
    {
        let _guard = crate::commands::fs::lock_pdfium();
        let pdfium = crate::commands::fs::pdfium().expect("pdfium");
        let doc = pdfium
            .load_pdf_from_file(&target, None)
            .expect("reload exported pdf");
        assert_eq!(doc.pages().len() as usize, report.pages);
        let first = doc.pages().get(0).expect("page 0");
        let extracted = first.text().expect("page text").all();
        // 注意：pdfium + Noto Serif CJK 会把部分汉字回读为康熙部首等价字符
        // （舟 -> U+2F88、门 -> U+2ED4、色 -> U+2F8A、里 -> U+2F8B 等），字形本身正确。
        // 因此这里断言未受影响的字形 + 长度量级，而不是逐字相等。
        assert!(extracted.contains("推开"), "回读文本缺少中文：{extracted}");
        assert!(extracted.contains("亮着"), "回读文本缺少中文：{extracted}");
        assert!(
            extracted.chars().count() >= paragraphs[0].chars().count(),
            "回读文本长度异常：{extracted}"
        );
    }
}

/// 空段（空行）导出探针：wrap_paragraph 对空段返回 [""]，空串直接进
/// PdfPageTextObject::new —— 若 pdfium 拒绝空串，含空行章节的导出会整体失败。
#[test]
fn exports_with_empty_paragraphs() {
    if !require_pdfium_or_skip("exports_with_empty_paragraphs") {
        return;
    }
    let root = repo_root();
    let out_dir = root.join("docs").join("p5");
    std::fs::create_dir_all(&out_dir).expect("mkdir docs/p5");
    let target = out_dir.join("empty-paragraph-probe.pdf");
    let report = export_pdf(&PdfExportRequest {
        project_root: root.clone(),
        target: target.to_string_lossy().to_string(),
        title: "空段探针".to_string(),
        paragraphs: vec![
            "首段内容".to_string(),
            String::new(),
            "空行之后的内容".to_string(),
        ],
        font_path: None,
    })
    .expect("含空行导出应成功");
    assert!(report.pages >= 1);
    let _ = std::fs::remove_file(&target);
}

/// 渲染 PDF 第 1 页并量测文本行带：返回 (行带质心 px, 页高 pt, 图像高 px)。
/// 量测对象是**渲染像素**而非生成代码里的常量，因此能独立验证声明的行距。
fn render_and_measure(
    pdf_path: &std::path::Path,
    png_path: Option<&std::path::Path>,
    scale: f32,
) -> (Vec<(f64, u32)>, f64, u32) {
    use pdfium_render::prelude::*;
    let _guard = crate::commands::fs::lock_pdfium();
    let pdfium = crate::commands::fs::pdfium().expect("pdfium");
    let doc = pdfium.load_pdf_from_file(pdf_path, None).expect("load pdf");
    assert!(!doc.pages().is_empty(), "PDF 至少一页");
    let page = doc.pages().get(0).expect("page 0");
    let page_h_pt = page.height().value as f64;

    let cfg = PdfRenderConfig::new().scale_page_by_factor(scale);
    let img = page
        .render_with_config(&cfg)
        .expect("render page 0")
        .as_image()
        .expect("bitmap -> image")
        .to_luma8();
    if let Some(p) = png_path {
        img.save_with_format(p, image::ImageFormat::Png)
            .expect("save png");
    }

    let (w, h) = img.dimensions();
    // 背景 = 出现次数最多的灰度（不假定页面色极性）。
    let mut hist = [0u32; 256];
    for p in img.pixels() {
        hist[p.0[0] as usize] += 1;
    }
    let bg = hist
        .iter()
        .enumerate()
        .max_by_key(|(_, c)| **c)
        .map(|(i, _)| i as i32)
        .expect("histogram non-empty");

    // 逐行墨迹量 → 文本行带 → 带质心（行位置的稳健代理）。
    let mut rows = vec![0u32; h as usize];
    for (i, p) in img.pixels().enumerate() {
        if (p.0[0] as i32 - bg).abs() > 64 {
            rows[i / w as usize] += 1;
        }
    }
    let mut bands: Vec<(f64, u32)> = Vec::new();
    let mut cur: Option<(usize, u32, f64)> = None; // last_row, ink, weighted
    for (y, ink) in rows.iter().enumerate() {
        if *ink == 0 {
            continue;
        }
        match cur.as_mut() {
            Some((last, total, weighted)) if y - *last <= 2 => {
                *last = y;
                *total += ink;
                *weighted += (y as f64) * (*ink as f64);
            }
            Some((last, total, weighted)) => {
                bands.push((*weighted / *total as f64, *total));
                *last = y;
                *total = *ink;
                *weighted = (y as f64) * (*ink as f64);
            }
            None => cur = Some((y, *ink, (y as f64) * (*ink as f64))),
        }
    }
    if let Some((_, total, weighted)) = cur {
        bands.push((weighted / total as f64, total));
    }
    // 噪声带（几乎无墨迹）剔除。
    let bands: Vec<(f64, u32)> = bands.into_iter().filter(|(_, t)| *t >= 50).collect();
    (bands, page_h_pt, h)
}

fn deltas_pt(bands: &[(f64, u32)], page_h_pt: f64, px_h: u32) -> Vec<f64> {
    let pt_per_px = page_h_pt / px_h as f64;
    bands
        .windows(2)
        .map(|w| (w[1].0 - w[0].0) * pt_per_px)
        .collect()
}

/// F-008 目视证据链：把交付样本第 1 页用 pdfium **渲染**成 PNG，并从渲染像素量测行距。
/// 边界声明：本用例产出的是客观渲染证据 + 机械量测，**不构成人工目视结论**；
/// 人工目视仍需用户用系统阅读器确认。
#[test]
fn renders_sample_page_and_measures_line_spacing() {
    if !require_pdfium_or_skip("renders_sample_page_and_measures_line_spacing") {
        return;
    }
    let root = repo_root();
    let pdf_path = root.join("docs").join("p5").join("f008-sample.pdf");
    if !pdf_path.exists() {
        // 交付样本由 exports_cjk_sample_with_embedded_font 生成，但 cargo test 并行
        // 不保证其先落地（CI 全新 checkout 必缺失）——缺失时就地补生成，消除顺序依赖。
        let _ = write_f008_sample(&root);
    }
    let png_path = root.join("docs").join("p5").join("f008-sample-p1.png");

    let (bands, page_h_pt, px_h) = render_and_measure(&pdf_path, Some(&png_path), 2.0);
    let deltas = deltas_pt(&bands, page_h_pt, px_h);
    let png_bytes = std::fs::metadata(&png_path).map(|m| m.len()).unwrap_or(0);

    // 客观灰度统计 + 首行放大裁剪：给人工/多模态目视提供不需要缩放就能看清的素材。
    let (min_luma, dark_px, bg_luma, crop_path, crop_size) = {
        let img = image::open(&png_path).expect("open png").to_luma8();
        let mut min_luma = 255u8;
        let mut dark_px = 0usize;
        let mut hist = [0u32; 256];
        for p in img.pixels() {
            let v = p.0[0];
            hist[v as usize] += 1;
            if v < min_luma {
                min_luma = v;
            }
            if v < 128 {
                dark_px += 1;
            }
        }
        let bg_luma = hist
            .iter()
            .enumerate()
            .max_by_key(|(_, c)| **c)
            .map(|(i, _)| i as u8)
            .unwrap_or(255);
        let (w, h) = img.dimensions();
        let cy = bands[0].0.round() as u32;
        let top = cy.saturating_sub(24).min(h.saturating_sub(1));
        let bottom = (cy + 24).min(h);
        let crop = image::imageops::crop_imm(&img, 0, top, w, bottom - top).to_image();
        let crop_path = pdf_path.with_file_name("f008-sample-p1-line1.png");
        crop.save_with_format(&crop_path, image::ImageFormat::Png)
            .expect("save crop");
        let crop_size = std::fs::metadata(&crop_path).map(|m| m.len()).unwrap_or(0);
        (min_luma, dark_px, bg_luma, crop_path, crop_size)
    };
    println!(
        "[F-008] 灰度：背景={bg_luma}, 最暗={min_luma}, 深色像素={dark_px}, 首行裁剪={} ({} bytes)",
        crop_path.display(),
        crop_size
    );

    println!(
        "[F-008] PNG={} ({} bytes), 图像高 {} px, 页高 {:.0}pt",
        png_path.display(),
        png_bytes,
        px_h,
        page_h_pt
    );
    for (i, (y, ink)) in bands.iter().enumerate() {
        println!("[F-008] 行带{i}: 质心 y={y:.1}px 墨迹={ink}");
    }
    let shown: Vec<String> = deltas.iter().map(|d| format!("{d:.2}")).collect();
    println!("[F-008] 相邻行带间距(pt): {}", shown.join(", "));

    assert!(
        png_bytes > 10_000,
        "PNG 过小，渲染可能失败：{png_bytes} bytes"
    );
    assert!(
        dark_px > 5_000,
        "渲染结果深色像素过少（{dark_px}），文字可能未真正绘制"
    );
    // 样本 = 1 行标题（#137.4e）+ 3 个单行段落，无折行：
    // 标题 -> 首段 = 1 × 1.5 × 11 = 16.5pt；段间空一行 = 2 × 1.5 × 11 = 33pt。
    assert_eq!(
        bands.len(),
        4,
        "样本应恰好 4 个文本行带（1 行标题 + 3 个单行段落）"
    );
    let expected_line = (DEFAULT_FONT_SIZE_PT * LINE_HEIGHT_RATIO) as f64;
    let expected_para = (DEFAULT_FONT_SIZE_PT * LINE_HEIGHT_RATIO * 2.0) as f64;
    assert!(
        (deltas[0] - expected_line).abs() <= 0.8,
        "标题到首段行距应为 {expected_line}pt（1.5 行距），实测 {:.2}pt，全部：{deltas:?}",
        deltas[0]
    );
    for d in &deltas[1..] {
        assert!(
            (*d - expected_para).abs() <= 0.8,
            "段间距应为 {expected_para}pt（1.5 行距 + 段间空一行），实测 {d:.2}pt，全部：{deltas:?}"
        );
    }
}

/// 折行段落的**段内行距**硬判据：量测对象是临时生成的多行 PDF
/// （不入库，避免把测量用例污染到交付样本），确认 11pt 字号的行基线差 = 16.5pt。
#[test]
fn wrapped_lines_keep_one_point_five_leading() {
    if !require_pdfium_or_skip("wrapped_lines_keep_one_point_five_leading") {
        return;
    }
    let root = repo_root();
    let tmp = temp_dir("lead");
    let target = tmp.join("wrap.pdf");
    let font = resolve_cjk_font(&root, None).expect("字体资产");
    // 130 字 -> 按 43 字/行折成 4 行，足以量测段内行距。
    let long: String =
        "林舟推开门，屋里的灯还亮着。夜色从窗缝里渗进来，落在桌角的信纸上。".repeat(4);
    let report = export_pdf(&PdfExportRequest {
        project_root: tmp.clone(),
        target: target.to_string_lossy().to_string(),
        title: "折行量测".to_string(),
        paragraphs: vec![long.clone()],
        font_path: Some(font.clone()),
    })
    .expect("导出折行样本");
    assert!(report.bytes_written > 10_000);

    let (bands, page_h_pt, px_h) = render_and_measure(&target, None, 2.0);
    let deltas = deltas_pt(&bands, page_h_pt, px_h);
    println!(
        "[F-008] 折行段落：{} 字 -> {} 行带，段内行距(pt) {:?}",
        long.chars().count(),
        bands.len(),
        deltas.iter().map(|d| format!("{d:.2}")).collect::<Vec<_>>()
    );
    assert!(
        bands.len() >= 3,
        "折行样本行带过少（{}），无法量测段内行距",
        bands.len()
    );
    let expected = (DEFAULT_FONT_SIZE_PT * LINE_HEIGHT_RATIO) as f64;
    for d in &deltas {
        assert!(
            (*d - expected).abs() <= 0.8,
            "段内行距应为 {expected}pt（11pt × 1.5），实测 {d:.2}pt，全部：{deltas:?}"
        );
    }
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn api_export_pdf_enforces_fs_scope_and_blocks_git_directory() {
    let base = temp_dir("api-scope");
    let project = base.join("unregistered-proj");
    std::fs::create_dir_all(&project).expect("mkdir proj");
    let target = project.join("exports").join("out.pdf");

    let scope_err = crate::fs_scope::with_test_scope_override(true, None, || {
        tauri::async_runtime::block_on(api::export_pdf(
            project.to_string_lossy().to_string(),
            target.to_string_lossy().to_string(),
            "test".to_string(),
            vec!["line".to_string()],
        ))
    })
    .expect_err("unregistered project must fail fs_scope");
    assert!(scope_err.contains("FS_SCOPE_DENIED"), "got: {scope_err}");

    let data_err = crate::fs_scope::with_test_scope_override(false, None, || {
        tauri::async_runtime::block_on(api::export_pdf(
            project.to_string_lossy().to_string(),
            ".novel/out.pdf".to_string(),
            "test".to_string(),
            vec!["line".to_string()],
        ))
    })
    .expect_err("data section target must fail");
    assert!(
        data_err.contains("PDF_EXPORT_PATH_INSIDE_DATA_SECTION"),
        "got: {data_err}"
    );

    assert!(assert_export_path_outside_data_sections(&project, Path::new(".git/config")).is_err());
    assert!(assert_standalone_export_path_safe(Path::new(".git/out.docx")).is_err());

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn collects_otf_font_subset_telemetry_and_deserializes_legacy_report_compatibly() {
    let legacy_json = serde_json::json!({
        "target": "exports/book.pdf",
        "pages": 2,
        "paragraphs": 3,
        "font": CJK_FONT_FILE,
        "line_height_ratio": 1.5,
        "bytes_written": 2048
    });
    let decoded: PdfExportReport = serde_json::from_value(legacy_json).expect("legacy serde");
    assert!(decoded.font_subset.is_none());

    // DEF-05: 仓库默认内嵌字体已切换为 TrueType (glyf) 版本，默认中文导出真实触发子集化
    let root = repo_root();
    let font = resolve_cjk_font(&root, None).expect("embedded NotoSerifCJKsc-Regular.ttf");
    let report = crate::pdf_subset::inspect_or_subset_font_file(
        &font,
        &["第一章 林舟推开门", "夜色从窗缝里渗进来"],
    )
    .expect("TrueType subsetting telemetry from embedded CJK font");
    assert_eq!(report.outline_format, "truetype_glyf");
    assert!(report.subset_applied);
    assert!(report.original_bytes > 1_000_000);
    assert!(report.bytes_saved > 20_000_000);
    assert!(report.unique_codepoints >= 10);
    assert!(report.mapped_glyphs >= 10);
    assert!(report.total_glyphs > 10_000);
}

#[test]
fn exports_3000_char_cjk_chapter_under_1_5_mb_with_ttf_subsetting() {
    if !require_pdfium_or_skip("exports_3000_char_cjk_chapter_under_1_5_mb_with_ttf_subsetting") {
        return;
    }
    let base = std::env::temp_dir().join(format!("nb-pdf-3k-chapter-{}", uuid::Uuid::new_v4()));
    let exports_dir = base.join("exports");
    std::fs::create_dir_all(&exports_dir).expect("mkdir exports");
    let target = exports_dir.join("ch-3000.pdf");

    let seed = "林舟推开老宅沉重的木门，雨丝顺着瓦檐滴落在青石板上。屋里的油灯微微晃动，桌案上摊着三年前留下的残页与铜钥匙，窗外远处隐约传来钟声。苏未晞低声提醒他留意墙壁上的刻痕，白砚则蹲下身检查地板缝隙里的灰烬，确认刚才有人匆忙穿过走廊却没有带走信封。";
    let paragraphs: Vec<String> = (1..=26).map(|i| format!("第{i}段：{seed}")).collect();
    let total_chars: usize = paragraphs.iter().map(|p| p.chars().count()).sum();
    assert!(
        total_chars >= 3_000,
        "sample chars too small: {total_chars}"
    );

    let root = repo_root();
    let font = resolve_cjk_font(&root, None).expect("bundled TrueType font");
    let report = export_pdf(&PdfExportRequest {
        project_root: base.clone(),
        target: target.to_string_lossy().to_string(),
        title: "第三章 夜雨老宅".to_string(),
        paragraphs,
        font_path: Some(font),
    })
    .expect("3000-char chapter export must succeed");

    assert!(
        report.bytes_written < 1_500_000,
        "3000 字中文单章 PDF 导出体积必须 < 1.5 MB，实际：{} bytes",
        report.bytes_written
    );
    let sub = report.font_subset.expect("font_subset present");
    assert_eq!(sub.outline_format, "truetype_glyf");
    assert!(sub.subset_applied);
    assert!(sub.bytes_saved > 20_000_000);

    let _ = std::fs::remove_dir_all(&base);
}

fn build_valid_minimal_ttf_for_export() -> Vec<u8> {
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

    // 构造带合法轮廓 + hhea/hmtx/name/post 的最小 TrueType 字体（16 个字形，其中 1..15 冗余以验证真实子集缩减）
    let simple_box = |pad_bytes: usize| -> Vec<u8> {
        let mut g = Vec::new();
        // numberOfContours=1, xMin=0, yMin=0, xMax=500, yMax=700
        for v in [1i16, 0, 0, 500, 700] {
            g.extend_from_slice(&v.to_be_bytes());
        }
        g.extend_from_slice(&3u16.to_be_bytes()); // endPtsOfContours[0] = 3
        g.extend_from_slice(&(pad_bytes as u16).to_be_bytes()); // instructionLength
        g.resize(g.len() + pad_bytes, 0x00); // 0x00 = SVTCA[y] no-op instructions
        g.extend(std::iter::repeat_n(0x01u8, 4));
        // x deltas (i16): 0, +500, 0, -500
        for dx in [0i16, 500, 0, -500] {
            g.extend_from_slice(&dx.to_be_bytes());
        }
        // y deltas (i16): 0, 0, +700, 0
        for dy in [0i16, 0, 700, 0] {
            g.extend_from_slice(&dy.to_be_bytes());
        }
        while g.len() % 4 != 0 {
            g.push(0);
        }
        g
    };

    let mut glyphs = vec![simple_box(0), simple_box(0)]; // gid 0 (.notdef), gid 1 ('A')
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
    head[18..20].copy_from_slice(&1000u16.to_be_bytes()); // unitsPerEm
    head[40..42].copy_from_slice(&700i16.to_be_bytes());
    head[50..52].copy_from_slice(&1i16.to_be_bytes()); // long loca

    let mut maxp = vec![0u8; 32];
    maxp[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
    maxp[4..6].copy_from_slice(&num_glyphs.to_be_bytes());
    maxp[6..8].copy_from_slice(&4u16.to_be_bytes()); // maxPoints
    maxp[8..10].copy_from_slice(&1u16.to_be_bytes()); // maxContours
    maxp[26..28].copy_from_slice(&1024u16.to_be_bytes()); // maxSizeOfInstructions

    let mut hhea = vec![0u8; 36];
    hhea[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
    hhea[4..6].copy_from_slice(&800i16.to_be_bytes()); // ascender
    hhea[6..8].copy_from_slice(&(-200i16).to_be_bytes()); // descender
    hhea[10..12].copy_from_slice(&600u16.to_be_bytes()); // advanceWidthMax
    hhea[34..36].copy_from_slice(&num_glyphs.to_be_bytes()); // numberOfHMetrics

    let mut hmtx = Vec::with_capacity(num_glyphs as usize * 4);
    for _ in 0..num_glyphs {
        hmtx.extend_from_slice(&600u16.to_be_bytes());
        hmtx.extend_from_slice(&0i16.to_be_bytes());
    }

    let mut post = vec![0u8; 32];
    post[0..4].copy_from_slice(&0x0003_0000u32.to_be_bytes());

    // Minimal format 4 cmap mapping U+0041 ('A') -> GID 1 and U+0042 ('B') -> GID 2
    let mut sub_f4 = Vec::new();
    let seg_count = 3u16;
    let seg_x2 = seg_count * 2;
    for w in [4u16, 0, 0, seg_x2, 4, 1, 0] {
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
fn subset_font_temp_guard_cleans_up_and_ttf_export_leaves_zero_temp_files() {
    let dir = temp_dir("ttf-subset-raii");
    let guard_dir = dir.join("guard");
    let ttf_bytes = build_valid_minimal_ttf_for_export();
    let ttf_path = dir.join("input-test.ttf");
    std::fs::write(&ttf_path, &ttf_bytes).expect("write synthetic ttf");

    // 1) 验证 inspect_or_subset_font_file_with_bytes 产出真实缩小的 Some(subset_bytes)
    let (report, payload) =
        crate::pdf_subset::inspect_or_subset_font_file_with_bytes(&ttf_path, &["A"])
            .expect("subset synthetic ttf");
    assert!(report.subset_applied);
    assert!(report.bytes_saved > 10_000);
    let subset_bytes = payload.expect("expected Some(subset_bytes) for synthetic ttf");
    assert!(!subset_bytes.is_empty());

    // 2) 验证 SubsetFontTempGuard 写入独立临时 .ttf 并于 Drop 时零残留清理
    let leaked_path = {
        let guard = SubsetFontTempGuard::new_in(&guard_dir, &subset_bytes)
            .expect("create subset temp guard");
        assert!(guard.path.is_file());
        assert_eq!(guard.path.extension().and_then(|s| s.to_str()), Some("ttf"));
        guard.path.clone()
    };
    assert!(
        !leaked_path.exists(),
        "SubsetFontTempGuard dropped without removing {}",
        leaked_path.display()
    );

    // 3) 若 pdfium 可用，验证真实 export_pdf 消费 .ttf 子集（或诚实回退）后本线程临时 .ttf 零残留
    if pdfium_available() {
        let prefix = subset_temp_thread_prefix();
        let before_count = std::fs::read_dir(std::env::temp_dir())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().starts_with(&prefix))
            .count();
        let target = dir.join("exports").join("ttf-export.pdf");
        let pdf_report = export_pdf(&PdfExportRequest {
            project_root: dir.clone(),
            target: target.to_string_lossy().to_string(),
            title: "A".to_string(),
            paragraphs: vec!["A".to_string()],
            font_path: Some(ttf_path.clone()),
        })
        .expect("export_pdf with synthetic ttf must succeed");
        assert!(pdf_report.bytes_written > 0);
        let sub = pdf_report.font_subset.expect("font_subset present");
        assert_eq!(sub.outline_format, "truetype_glyf");
        assert!(
            sub.subset_applied,
            "expected subset_applied=true for valid synthetic ttf, got fallback: {:?}",
            sub.fallback_reason
        );
        assert!(sub.bytes_saved > 10_000);
        let after_count = std::fs::read_dir(std::env::temp_dir())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().starts_with(&prefix))
            .count();
        assert_eq!(
            after_count, before_count,
            "export_pdf left temporary .ttf files behind"
        );
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn def_w2_009_canonicalize_prefix_and_is_project_root_fail_closed() {
    let base = std::env::temp_dir().join(format!("niko-def-w2-009-pdf-{}", uuid::Uuid::new_v4()));
    let real_proj = base.join("real_proj");
    std::fs::create_dir_all(real_proj.join(".novel")).unwrap();
    std::fs::write(real_proj.join(".novel").join("status.json"), "{}").unwrap();
    assert!(is_project_root_dir(&real_proj).unwrap());

    let empty_dir = base.join("empty");
    std::fs::create_dir_all(&empty_dir).unwrap();
    assert!(!is_project_root_dir(&empty_dir).unwrap());

    // `.novel` 为普通文件时应兼容 Unix ENOTDIR 并返回 Ok(false)
    let file_novel_proj = base.join("file_novel_proj");
    std::fs::create_dir_all(&file_novel_proj).unwrap();
    std::fs::write(file_novel_proj.join(".novel"), b"not a dir").unwrap();
    assert!(!is_project_root_dir(&file_novel_proj).unwrap());

    let prefix = canonicalize_existing_prefix(&empty_dir.join("future").join("out.pdf"))
        .expect("existing ancestor canonicalizes");
    assert!(prefix.is_some());

    // 不存在的相对路径没有任何现存前缀时应返回 Ok(None)
    assert_eq!(
        canonicalize_existing_prefix(Path::new("nonexistent-w2c2-rel-xyz")).unwrap(),
        None
    );

    #[cfg(windows)]
    {
        let link_proj = base.join("link_proj");
        let outside_novel = base.join("outside_novel");
        std::fs::create_dir_all(&link_proj).unwrap();
        std::fs::create_dir_all(&outside_novel).unwrap();
        std::fs::write(outside_novel.join("status.json"), "{}").unwrap();
        let link_novel = link_proj.join(".novel");
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link_novel)
            .arg(&outside_novel)
            .status()
            .expect("spawn mklink /J");
        assert!(status.success());
        assert!(
            is_project_root_dir(&link_proj).is_err(),
            "symlinked .novel must fail closed in is_project_root_dir"
        );
        let _ = std::fs::remove_dir(&link_novel);
    }

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn resolve_cjk_font_prefers_ttf_for_subsetting_before_otf_fallback() {
    let base = std::env::temp_dir().join(format!("nb-pdf-font-pref-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let fonts_dir = base.join(FONT_ASSET_DIR);
    std::fs::create_dir_all(&fonts_dir).unwrap();
    let otf_path = fonts_dir.join(CJK_FONT_FILE);
    std::fs::write(&otf_path, b"OTTO").unwrap();

    let only_otf = resolve_cjk_font(&base, None).expect("falls back to otf");
    assert_eq!(only_otf, otf_path);

    let ttf_path = fonts_dir.join(CJK_FONT_TTF_FILE);
    std::fs::write(&ttf_path, b"\x00\x01\x00\x00").unwrap();
    let prefers_ttf = resolve_cjk_font(&base, None).expect("prefers ttf when present");
    assert_eq!(prefers_ttf, ttf_path);

    let override_path = base.join("custom.ttf");
    std::fs::write(&override_path, b"\x00\x01\x00\x00").unwrap();
    let overridden = resolve_cjk_font(&base, Some(&override_path)).expect("override wins");
    assert_eq!(overridden, override_path);

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn pdf_export_error_display_and_subset_fallback_helpers_cover_all_branches() {
    assert!(PdfExportError::Io("disk full".into())
        .to_string()
        .contains("PDF_EXPORT_IO: disk full"));
    assert!(PdfExportError::Render("bad glyph".into())
        .to_string()
        .contains("PDF_EXPORT_RENDER: bad glyph"));
    assert!(PdfExportError::FontMissing("no font".into())
        .to_string()
        .contains("PDF_EXPORT_FONT_MISSING: no font"));

    let mut report = crate::pdf_subset::PdfFontSubsetReport {
        outline_format: "truetype".into(),
        subset_applied: true,
        original_bytes: 1000,
        subset_bytes: 200,
        bytes_saved: 800,
        reduction_ratio: 0.8,
        unique_codepoints: 10,
        mapped_glyphs: 10,
        retained_glyphs: 11,
        total_glyphs: 500,
        fallback_reason: None,
    };
    demote_font_subset_report(&mut report, "simulated fallback".into());
    assert!(!report.subset_applied);
    assert_eq!(report.subset_bytes, 1000);
    assert_eq!(report.bytes_saved, 0);
    assert_eq!(report.retained_glyphs, 500);
    assert_eq!(
        report.fallback_reason.as_deref(),
        Some("simulated fallback")
    );

    let dir = temp_dir("subset-helpers");
    // 1) 缺失字体文件走 inspect Err 分支
    let (rep_missing, guard_missing) = prepare_subset_font(&dir.join("missing.ttf"), &["测试"]);
    assert!(rep_missing.is_none());
    assert!(guard_missing.is_none());

    // 2) 非 TrueType 最小 CFF/OTTO 文件走 None 分支（跳过子集化）
    let otf_stub = dir.join("stub.otf");
    let mut otf_bytes = vec![0u8; 64];
    otf_bytes[0..4].copy_from_slice(b"OTTO");
    std::fs::write(&otf_stub, &otf_bytes).expect("write otf stub");
    let (rep_otf, guard_otf) = prepare_subset_font(&otf_stub, &["测试"]);
    assert!(guard_otf.is_none());
    if let Some(r) = rep_otf {
        assert!(!r.subset_applied);
    }

    // 3) SubsetFontTempGuard::new_in 在父路径被普通文件占据时返回错误，正常目录创建并在 drop 时自动清理
    let file_as_dir = dir.join("file-blocks-dir");
    std::fs::write(&file_as_dir, b"x").expect("write blocking file");
    assert!(SubsetFontTempGuard::new_in(&file_as_dir, b"abc").is_err());
    let created_path = {
        let guard = SubsetFontTempGuard::new_in(&dir, b"ttf-bytes").expect("create guard");
        assert!(guard.path.exists());
        guard.path.clone()
    };
    assert!(!created_path.exists());

    // 4) PdfTempGuard::new 在父路径被普通文件占据时返回 Io 错误，armed Drop 自动删除
    assert!(matches!(
        PdfTempGuard::new(&file_as_dir.join("out.pdf")),
        Err(PdfExportError::Io(_))
    ));
    let pdf_tmp_path = {
        let guard = PdfTempGuard::new(&dir.join("out.pdf")).expect("create pdf temp guard");
        assert!(guard.path.exists());
        guard.path.clone()
    };
    assert!(!pdf_tmp_path.exists());

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn path_guard_edge_cases_cover_verbatim_empty_control_and_root_targets() {
    assert_eq!(
        strip_windows_verbatim_prefix("//?/UNC/server/share"),
        "server/share"
    );
    assert_eq!(strip_windows_verbatim_prefix("//?/C:/foo"), "C:/foo");
    assert_eq!(strip_windows_verbatim_prefix("/tmp/foo"), "/tmp/foo");

    assert!(assert_standalone_export_path_safe(Path::new("")).is_err());
    assert!(assert_standalone_export_path_safe(Path::new("   ")).is_err());
    assert!(assert_standalone_export_path_safe(Path::new("bad\x07.pdf")).is_err());
    assert!(assert_standalone_export_path_safe(Path::new("/")).is_err());
    assert!(assert_standalone_export_path_safe(Path::new("a/../b.pdf")).is_err());

    let base = temp_dir("path-edges");
    assert!(assert_export_path_outside_data_sections(&base, Path::new("")).is_err());
    assert!(assert_export_path_outside_data_sections(&base, Path::new("  ")).is_err());
    assert!(assert_export_path_outside_data_sections(&base, Path::new("bad\x07.pdf")).is_err());
    assert!(assert_export_path_outside_data_sections(&base, Path::new("/")).is_err());
    assert!(assert_export_path_outside_data_sections(&base, &base).is_err());
    assert!(assert_export_path_outside_data_sections(
        &base.join("..").join("root"),
        Path::new("exports/a.pdf")
    )
    .is_err());

    // 未存在的项目根与合法相对目标应放行（走 canonicalize NotFound 分支）
    let absent_root = base.join("absent-root");
    assert!(
        assert_export_path_outside_data_sections(&absent_root, Path::new("exports/a.pdf")).is_ok()
    );

    // export_pdf 拒绝数据区路径（不依赖 pdfium）
    let err = export_pdf(&PdfExportRequest {
        project_root: base.clone(),
        target: ".novel/bad.pdf".to_string(),
        title: "t".to_string(),
        paragraphs: vec!["p".to_string()],
        font_path: None,
    })
    .unwrap_err();
    assert!(matches!(err, PdfExportError::PathInsideDataSection(_)));

    let _ = std::fs::remove_dir_all(&base);
}

#[cfg(unix)]
#[test]
fn unix_symlink_checks_reject_symlinked_paths_and_project_markers() {
    use std::os::unix::fs::symlink;

    let base = temp_dir("unix-symlinks");
    let external = base.join("external");
    std::fs::create_dir_all(&external).unwrap();
    let real_status = external.join("status.json");
    std::fs::write(&real_status, "{}").unwrap();

    // assert_no_symlink_in_path 拒绝符号链接目录
    let link_dir = base.join("link-dir");
    symlink(&external, &link_dir).unwrap();
    assert!(assert_no_symlink_in_path(&link_dir.join("out.pdf")).is_err());

    // is_project_root_dir 拒绝符号链接 .novel 目录
    let proj_sym_novel = base.join("proj-sym-novel");
    std::fs::create_dir_all(&proj_sym_novel).unwrap();
    symlink(&external, proj_sym_novel.join(".novel")).unwrap();
    assert!(is_project_root_dir(&proj_sym_novel).is_err());

    // is_project_root_dir 拒绝符号链接 .novel/status.json
    let proj_sym_status = base.join("proj-sym-status");
    std::fs::create_dir_all(proj_sym_status.join(".novel")).unwrap();
    symlink(&real_status, proj_sym_status.join(".novel/status.json")).unwrap();
    assert!(is_project_root_dir(&proj_sym_status).is_err());

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn wave3_pdf_export_edge_branches_and_api_path() {
    // 1) canonicalize_existing_prefix on empty relative path
    assert_eq!(canonicalize_existing_prefix(Path::new("")).unwrap(), None);

    // 2) check_segments_outside_data_sections: `..` rejection and Windows drive segment skip
    assert!(check_segments_outside_data_sections(&["..".to_string()], &[], "s").is_err());
    assert!(check_segments_outside_data_sections(&["C:".to_string()], &[], "s").is_ok());

    // 3) is_project_root_dir on empty path probes `.`
    assert!(is_project_root_dir(Path::new("")).is_ok());

    // 4) check_standalone_path_components rejects ParentDir directly
    assert!(check_standalone_path_components(Path::new("a/../b.pdf"), "s").is_err());

    // 5) assert_export_path_outside_data_sections with empty project_root
    assert!(
        assert_export_path_outside_data_sections(Path::new(""), Path::new("exports/a.pdf")).is_ok()
    );

    // 6) api::export_pdf blocking path (succeeds when pdfium is present, otherwise returns Render/Io error)
    let base = temp_dir("api-w3");
    let target = base.join("exports").join("api-w3.pdf");
    let res = crate::fs_scope::with_test_scope_override(false, None, || {
        tauri::async_runtime::block_on(api::export_pdf(
            base.to_string_lossy().to_string(),
            target.to_string_lossy().to_string(),
            "Wave3".to_string(),
            vec!["测试段落".to_string()],
        ))
    });
    if pdfium_available() {
        match res {
            Ok(_) => {}
            Err(err) => assert!(
                err.contains("PDF_EXPORT_FONT_MISSING"),
                "unexpected api::export_pdf err: {err}"
            ),
        }
    } else {
        assert!(res.is_err());
    }
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn wave3b_pdf_export_subset_fallback_and_path_edge_cases() {
    let base = temp_dir("w3b-edges");

    // 1) target == project_root hits root-equality rejection.
    let err = assert_export_path_outside_data_sections(&base, &base).unwrap_err();
    assert!(matches!(err, PdfExportError::PathInsideDataSection(_)));

    // 2) assert_standalone_export_path_safe on a valid absolute target.
    let standalone = base.join("standalone").join("out.pdf");
    std::fs::create_dir_all(standalone.parent().unwrap()).unwrap();
    assert!(assert_standalone_export_path_safe(&standalone).is_ok());

    // 3) prepare_subset_font: corrupt font and missing font fall back to (None, None).
    let bad_font = base.join("bad.ttf");
    std::fs::write(&bad_font, b"not-a-valid-sfnt").unwrap();
    let (rep_bad, guard_bad) = prepare_subset_font(&bad_font, &["hello"]);
    assert!(rep_bad.is_none());
    assert!(guard_bad.is_none());

    let (rep_missing, guard_missing) = prepare_subset_font(&base.join("nope.ttf"), &["hello"]);
    assert!(rep_missing.is_none());
    assert!(guard_missing.is_none());

    // 4) SubsetFontTempGuard::new_in fails cleanly when dir is a regular file.
    assert!(SubsetFontTempGuard::new_in(&bad_font, b"abc").is_err());

    // 5) demote_font_subset_report resets subset fields deterministically.
    let mut rep = crate::pdf_subset::PdfFontSubsetReport {
        outline_format: "truetype_glyf".to_string(),
        subset_applied: true,
        original_bytes: 1000,
        subset_bytes: 400,
        bytes_saved: 600,
        reduction_ratio: 0.6,
        unique_codepoints: 2,
        mapped_glyphs: 2,
        retained_glyphs: 3,
        total_glyphs: 10,
        fallback_reason: None,
    };
    demote_font_subset_report(&mut rep, "fallback-reason".to_string());
    assert!(!rep.subset_applied);
    assert_eq!(rep.subset_bytes, 1000);
    assert_eq!(rep.bytes_saved, 0);
    assert_eq!(rep.reduction_ratio, 0.0);
    assert_eq!(rep.retained_glyphs, 10);
    assert_eq!(rep.fallback_reason.as_deref(), Some("fallback-reason"));

    // 6) Tiny non-shrinking TTF hits the skipped-subset log branch in prepare_subset_font.
    let mut g = vec![0u8; 16];
    g[0..2].copy_from_slice(&1i16.to_be_bytes());
    let mut head = vec![0u8; 54];
    head[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
    let mut maxp = vec![0u8; 6];
    maxp[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
    maxp[4..6].copy_from_slice(&1u16.to_be_bytes());
    let mut loca = Vec::new();
    for off in [0u16, 8] {
        loca.extend_from_slice(&off.to_be_bytes());
    }
    let cmap = vec![0u8; 4];
    let mut tiny_ttf = Vec::new();
    tiny_ttf.extend_from_slice(&0x0001_0000u32.to_be_bytes());
    for v in [5u16, 64, 2, 16] {
        tiny_ttf.extend_from_slice(&v.to_be_bytes());
    }
    let mut tables: Vec<([u8; 4], Vec<u8>)> = vec![
        (*b"cmap", cmap),
        (*b"glyf", g),
        (*b"head", head),
        (*b"loca", loca),
        (*b"maxp", maxp),
    ];
    tables.sort_by_key(|t| t.0);
    let dir_base = tiny_ttf.len();
    tiny_ttf.resize(dir_base + tables.len() * 16, 0);
    for (idx, (tag, data)) in tables.into_iter().enumerate() {
        let off = tiny_ttf.len();
        let len = data.len() as u32;
        tiny_ttf.extend_from_slice(&data);
        while tiny_ttf.len() % 4 != 0 {
            tiny_ttf.push(0);
        }
        let rec = dir_base + idx * 16;
        tiny_ttf[rec..rec + 4].copy_from_slice(&tag);
        tiny_ttf[rec + 8..rec + 12].copy_from_slice(&(off as u32).to_be_bytes());
        tiny_ttf[rec + 12..rec + 16].copy_from_slice(&len.to_be_bytes());
    }
    let tiny_font_path = base.join("tiny.ttf");
    std::fs::write(&tiny_font_path, &tiny_ttf).unwrap();
    let (tiny_rep, tiny_guard) = prepare_subset_font(&tiny_font_path, &["A"]);
    assert!(tiny_rep.is_some());
    assert!(!tiny_rep.unwrap().subset_applied);
    assert!(tiny_guard.is_none());

    // 7) export_pdf with empty title exercises title-skip branch when pdfium is available.
    if pdfium_available() {
        let empty_title_target = base.join("exports").join("no-title.pdf");
        let res = export_pdf(&PdfExportRequest {
            project_root: base.clone(),
            target: empty_title_target.to_string_lossy().into_owned(),
            title: String::new(),
            paragraphs: vec!["a".repeat(200), "second paragraph".to_string()],
            font_path: None,
        });
        if let Err(err) = res {
            assert!(
                matches!(err, PdfExportError::FontMissing(_)),
                "unexpected export_pdf error: {err:?}"
            );
        }
    }

    let _ = std::fs::remove_dir_all(&base);
}

#[cfg(unix)]
#[test]
fn wave3b_unix_pdf_export_symlink_and_enotdir_edges() {
    use std::os::unix::fs::symlink;

    let base = temp_dir("w3b-unix");
    let regular = base.join("regular");
    std::fs::write(&regular, "x").unwrap();

    // assert_standalone_export_path_safe rejects symlinked parent.
    let link_dir = base.join("sym-dir");
    symlink(&base, &link_dir).unwrap();
    assert!(assert_standalone_export_path_safe(&link_dir.join("out.pdf")).is_err());

    // ENOTDIR under regular file hits non-NotFound canonicalize and metadata error branches.
    assert!(canonicalize_existing_prefix(&regular.join("child.pdf")).is_err());
    assert!(is_project_root_dir(&regular).is_err());

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn w3c_pdf_export_error_paths_and_api_guards() {
    let base = temp_dir("w3c-pdf");
    let proj = base.join("proj");
    let outside = base.join("outside");
    std::fs::create_dir_all(proj.join(".novel")).expect("mkdir .novel");
    std::fs::create_dir_all(&outside).expect("mkdir outside");
    let proj_target = proj.join("exports").join("book.pdf");
    let out_target = outside.join("book.pdf");

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("rt");

    // 1) api::export_pdf rejects while app is locked.
    rt.block_on(async {
        let _serial = crate::tauri_test_harness::global_test_serial_async().await;
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        let locked_err = api::export_pdf(
            proj.to_string_lossy().into_owned(),
            proj_target.to_string_lossy().into_owned(),
            "T".to_string(),
            vec!["p".to_string()],
        )
        .await
        .expect_err("locked app must reject export_pdf");
        assert!(
            locked_err.contains(crate::app_lock::APP_LOCK_LOCKED_ERR),
            "got: {locked_err}"
        );
    });

    // 2) api::export_pdf enforces Write scope on target outside user_assets_root.
    {
        let _serial = crate::tauri_test_harness::global_test_serial();
        let dirs = crate::fs_scope::AppDirs {
            user_assets_root: Some(proj.clone()),
            ..Default::default()
        };
        let write_err = crate::fs_scope::with_test_scope_override(true, Some(dirs), || {
            rt.block_on(api::export_pdf(
                proj.to_string_lossy().into_owned(),
                out_target.to_string_lossy().into_owned(),
                "T".to_string(),
                vec!["p".to_string()],
            ))
        })
        .expect_err("target outside user_assets_root must be denied");
        assert!(write_err.contains("FS_SCOPE_DENIED"), "got: {write_err}");
    }

    // 3) assert_export_path_outside_data_sections: case mismatch + NUL canonicalize error.
    let alt_root = if cfg!(windows) {
        PathBuf::from(proj.to_string_lossy().to_ascii_uppercase())
    } else {
        proj.clone()
    };
    let ok_case =
        assert_export_path_outside_data_sections(&alt_root, &proj.join("exports").join("ok.pdf"));
    assert!(ok_case.is_ok(), "unexpected case-mismatch err: {ok_case:?}");
    let nul_err =
        assert_export_path_outside_data_sections(Path::new("bad\0root"), Path::new("a.pdf"))
            .expect_err("NUL project_root must fail canonicalize");
    assert!(matches!(nul_err, PdfExportError::PathInsideDataSection(_)));

    // 4) check_standalone_path_components blocks project data section under real project root.
    let backups_err = check_standalone_path_components(
        &proj.join("backups").join("book.pdf"),
        "backups/book.pdf",
    )
    .expect_err("backups under real project root must be blocked");
    assert!(
        backups_err.contains("project data section"),
        "got: {backups_err}"
    );

    // 5) export_pdf with regular-file parent triggers PdfTempGuard::new failure before pdfium.
    let bad_font = base.join("corrupt.ttf");
    std::fs::write(&bad_font, b"not-a-valid-ttf").expect("write bad font");
    let blocker = base.join("file-parent");
    std::fs::write(&blocker, b"x").expect("write blocker");
    let tmp_err = export_pdf(&PdfExportRequest {
        project_root: proj.clone(),
        target: blocker.join("out.pdf").to_string_lossy().into_owned(),
        title: "Title".to_string(),
        paragraphs: vec!["line".to_string()],
        font_path: Some(bad_font.clone()),
    })
    .expect_err("regular-file parent must fail temp allocation");
    #[cfg(unix)]
    assert!(
        matches!(tmp_err, PdfExportError::PathInsideDataSection(_)),
        "got: {tmp_err:?}"
    );
    #[cfg(not(unix))]
    assert!(matches!(tmp_err, PdfExportError::Io(_)), "got: {tmp_err:?}");

    // 6) With pdfium available, corrupt font + non-empty title hits load_export_font fallback error.
    if pdfium_available() {
        let render_err = export_pdf(&PdfExportRequest {
            project_root: proj.clone(),
            target: proj_target.to_string_lossy().into_owned(),
            title: "Title".to_string(),
            paragraphs: vec!["line".to_string()],
            font_path: Some(bad_font.clone()),
        })
        .expect_err("corrupt font must fail rendering");
        assert!(
            matches!(render_err, PdfExportError::Render(_)),
            "got: {render_err:?}"
        );
    }

    // 7) Windows junction tests for symlink/reparse guards.
    #[cfg(windows)]
    {
        let junc = base.join("junc-out");
        let st = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&junc)
            .arg(&outside)
            .status()
            .expect("mklink /J");
        assert!(st.success());
        let junc_pdf = junc.join("book.pdf");
        assert!(assert_no_symlink_in_path(&junc_pdf).is_err());
        assert!(assert_standalone_export_path_safe(&junc_pdf).is_err());
        assert!(assert_export_path_outside_data_sections(&proj, &junc_pdf).is_err());
        let _ = std::fs::remove_dir(&junc);
    }

    let _ = std::fs::remove_dir_all(&base);
}
