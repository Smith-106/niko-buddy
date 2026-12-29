use super::*;
use std::io::Read;

fn chapters_fixture() -> Vec<NovelChapter> {
    vec![
        NovelChapter {
            title: "第一章 开端".to_string(),
            body: "雨停了。\n\n他推开门。\n\n光透了进来。".to_string(),
        },
        NovelChapter {
            title: "第二章 真相".to_string(),
            body: "他看见了 <真相> & 秘密。".to_string(),
        },
    ]
}

#[test]
fn epub_export_writes_valid_zip_with_mimetype_first() {
    let dir = std::env::temp_dir().join(format!("niko-epub-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("out.epub");
    let result = build_and_write_epub(&chapters_fixture(), path.to_str().unwrap()).unwrap();
    assert!(result.success);
    assert_eq!(result.chapter_count, 2);

    let file = std::fs::File::open(&path).unwrap();
    let mut zip = zip::ZipArchive::new(file).unwrap();
    // #125.3b: 包含 OEBPS/styles/main.css，共 7 个条目（mimetype + container + opf + nav + css + 2 chapters）。
    assert_eq!(zip.len(), 7);
    let mut names: Vec<String> = zip
        .file_names()
        .map(|res| res.unwrap().into_owned())
        .collect();
    assert_eq!(names[0], "mimetype");
    assert_eq!(
        zip.by_index(0).unwrap().compression(),
        zip::CompressionMethod::Stored
    );
    let mut mt = String::new();
    zip.by_name("mimetype")
        .unwrap()
        .read_to_string(&mut mt)
        .unwrap();
    assert_eq!(mt, "application/epub+zip");

    let mut container = String::new();
    zip.by_name("META-INF/container.xml")
        .unwrap()
        .read_to_string(&mut container)
        .unwrap();
    assert!(container.contains("OEBPS/content.opf"));

    let mut nav = String::new();
    zip.by_name("OEBPS/nav.xhtml")
        .unwrap()
        .read_to_string(&mut nav)
        .unwrap();
    assert!(nav.contains("epub:type=\"toc\""));
    assert!(nav.contains("chapters/ch0.xhtml"));
    let mut opf = String::new();
    zip.by_name("OEBPS/content.opf")
        .unwrap()
        .read_to_string(&mut opf)
        .unwrap();
    assert!(opf.contains("properties=\"nav\""));

    let mut ch1 = String::new();
    zip.by_name("OEBPS/chapters/ch0.xhtml")
        .unwrap()
        .read_to_string(&mut ch1)
        .unwrap();
    assert!(ch1.contains("<h1>第一章 开端</h1>"));
    assert!(ch1.contains("<p>雨停了。</p>"));
    let mut ch2 = String::new();
    zip.by_name("OEBPS/chapters/ch1.xhtml")
        .unwrap()
        .read_to_string(&mut ch2)
        .unwrap();
    assert!(ch2.contains("&lt;真相&gt; &amp; 秘密"));
    names.clear();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn epub_export_rejects_empty_chapters_and_empty_path() {
    let err = build_and_write_epub(&[], "unused.epub").unwrap_err();
    assert!(err.contains("章节列表为空"));

    let err_path = build_and_write_epub(&chapters_fixture(), "   ").unwrap_err();
    assert!(err_path.contains("导出路径不能为空"));
}

#[test]
fn epub_export_fails_when_parent_is_file_or_target_is_dir() {
    let base = std::env::temp_dir().join(format!("niko-epub-fs-err-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&base).unwrap();

    let blocking = base.join("parent-is-file");
    std::fs::write(&blocking, b"x").unwrap();
    let blocked_target = blocking.join("book.epub");
    let err =
        build_and_write_epub(&chapters_fixture(), blocked_target.to_str().unwrap()).unwrap_err();
    assert!(
        err.contains("无法创建目录")
            || err.contains("无法写入文件")
            || err.contains("EPUB 导出失败"),
        "{err}"
    );

    let dir_target = base.join("dir-target.epub");
    std::fs::create_dir_all(&dir_target).unwrap();
    let err_dir =
        build_and_write_epub(&chapters_fixture(), dir_target.to_str().unwrap()).unwrap_err();
    assert!(err_dir.contains("EPUB 导出失败"), "{err_dir}");

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn epub_export_default_identifier_is_unique_per_run() {
    let dir = std::env::temp_dir().join(format!("niko-epub-uuid-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let p1 = dir.join("a.epub");
    let p2 = dir.join("b.epub");
    build_and_write_epub(&chapters_fixture(), p1.to_str().unwrap()).unwrap();
    build_and_write_epub(&chapters_fixture(), p2.to_str().unwrap()).unwrap();
    let read_opf = |p: &std::path::Path| -> String {
        let file = std::fs::File::open(p).unwrap();
        let mut zip = zip::ZipArchive::new(file).unwrap();
        let mut opf = String::new();
        zip.by_name("OEBPS/content.opf")
            .unwrap()
            .read_to_string(&mut opf)
            .unwrap();
        opf
    };
    let opf1 = read_opf(&p1);
    let opf2 = read_opf(&p2);
    assert!(!opf1.contains("niko-buddy-export"));
    assert_ne!(opf1, opf2);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn epub_export_reports_per_chapter_progress() {
    let dir = std::env::temp_dir().join(format!("niko-epub-progress-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("progress.epub");
    let meta = EpubMeta {
        title: None,
        author: None,
        language: None,
        identifier: None,
    };
    let seen = std::cell::RefCell::new(Vec::new());
    build_and_write_epub_with_meta(
        &chapters_fixture(),
        path.to_str().unwrap(),
        &meta,
        Some(&|current: usize, total: usize| {
            seen.borrow_mut().push((current, total));
        }),
    )
    .unwrap();
    let chapters = chapters_fixture();
    let expected: Vec<(usize, usize)> = (1..=chapters.len()).map(|i| (i, chapters.len())).collect();
    assert_eq!(*seen.borrow(), expected);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn epub_export_with_meta_injects_title_author_language() {
    let dir = std::env::temp_dir().join(format!("niko-epub-meta-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("meta.epub");
    let meta = EpubMeta {
        title: Some("测试书名".to_string()),
        author: Some("测试作者".to_string()),
        language: Some("zh-TW".to_string()),
        identifier: Some("urn:uuid:fixed-test-id".to_string()),
    };
    build_and_write_epub_with_meta(&chapters_fixture(), path.to_str().unwrap(), &meta, None)
        .unwrap();
    let file = std::fs::File::open(&path).unwrap();
    let mut zip = zip::ZipArchive::new(file).unwrap();
    let mut opf = String::new();
    zip.by_name("OEBPS/content.opf")
        .unwrap()
        .read_to_string(&mut opf)
        .unwrap();
    assert!(opf.contains("<dc:title>测试书名</dc:title>"));
    assert!(opf.contains("<dc:creator>测试作者</dc:creator>"));
    assert!(opf.contains("<dc:language>zh-TW</dc:language>"));
    assert!(opf.contains("urn:uuid:fixed-test-id"));
    let mut nav = String::new();
    zip.by_name("OEBPS/nav.xhtml")
        .unwrap()
        .read_to_string(&mut nav)
        .unwrap();
    assert!(nav.contains(r#"xml:lang="zh-TW""#));
    assert!(nav.contains("<title>目录</title>"));
    let mut ch0 = String::new();
    zip.by_name("OEBPS/chapters/ch0.xhtml")
        .unwrap()
        .read_to_string(&mut ch0)
        .unwrap();
    assert!(ch0.contains(r#"xml:lang="zh-TW""#));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn epub_export_localizes_non_zh_language_and_normalizes_crlf_paragraphs() {
    let dir = std::env::temp_dir().join(format!(
        "niko-epub-lang-crlf-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("en-crlf.epub");
    let chapters = vec![NovelChapter {
        title: "Chapter 1".to_string(),
        body: "First paragraph.\r\n\r\nSecond paragraph line1\r\nline2.\r\n\r\nThird paragraph."
            .to_string(),
    }];
    let meta = EpubMeta {
        title: Some("English Novel".to_string()),
        author: Some("Author".to_string()),
        language: Some("en-US".to_string()),
        identifier: Some("urn:uuid:en-crlf-test".to_string()),
    };
    build_and_write_epub_with_meta(&chapters, path.to_str().unwrap(), &meta, None).unwrap();

    let file = std::fs::File::open(&path).unwrap();
    let mut zip = zip::ZipArchive::new(file).unwrap();

    let mut nav = String::new();
    zip.by_name("OEBPS/nav.xhtml")
        .unwrap()
        .read_to_string(&mut nav)
        .unwrap();
    assert!(nav.contains(r#"xml:lang="en-US""#));
    assert!(nav.contains("<title>Table of Contents</title>"));
    assert!(nav.contains("<h1>Table of Contents</h1>"));
    assert!(!nav.contains("目录"));

    let mut ch0 = String::new();
    zip.by_name("OEBPS/chapters/ch0.xhtml")
        .unwrap()
        .read_to_string(&mut ch0)
        .unwrap();
    assert!(ch0.contains(r#"xml:lang="en-US""#));
    assert!(ch0.contains("<p>First paragraph.</p>"));
    assert!(ch0.contains("<p>Second paragraph line1 line2.</p>"));
    assert!(ch0.contains("<p>Third paragraph.</p>"));
    assert!(!ch0.contains('\r'));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn escape_xml_strips_illegal_xml10_control_chars_and_escapes_apostrophe() {
    let raw = "A\x00B\x08C\tD\nE\x0BF\x0CG\rH\x1FI\u{FFFE}J\u{FFFF}K 'single' & <tag> \"q\"";
    let escaped = escape_xml(raw);
    assert_eq!(
        escaped,
        "ABC\tD\nEFG\rHIJK &apos;single&apos; &amp; &lt;tag&gt; &quot;q&quot;"
    );
}

#[test]
fn epub_export_rejects_data_section_targets() {
    let base = std::env::temp_dir().join(format!("niko-epub-guard-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let project = base.join("book-proj");
    std::fs::create_dir_all(project.join(".novel")).unwrap();

    for bad in [
        project.join("QM/book.epub").to_string_lossy().to_string(),
        project.join("wiki/book.epub").to_string_lossy().to_string(),
        project
            .join("backups/book.epub")
            .to_string_lossy()
            .to_string(),
        ".novel/book.epub".to_string(),
        ".niko-buddy/book.epub".to_string(),
        "../escape.epub".to_string(),
    ] {
        assert!(
            build_and_write_epub(&chapters_fixture(), &bad).is_err(),
            "expected epub export to reject {bad:?}"
        );
    }

    let ext_wiki = base.join("wiki");
    std::fs::create_dir_all(&ext_wiki).unwrap();
    let ok_path = ext_wiki.join("book.epub");
    let res = build_and_write_epub(&chapters_fixture(), ok_path.to_str().unwrap())
        .expect("项目外 wiki/book.epub 应放行");
    assert!(res.success);
    assert!(ok_path.is_file());
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn epub_export_enforces_fs_scope() {
    let base = std::env::temp_dir().join(format!("niko-epub-scope-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&base).unwrap();
    let unscoped_target = base.join("unscoped.epub");

    let err = crate::fs_scope::with_test_scope_override(true, None, || {
        build_and_write_epub(&chapters_fixture(), &unscoped_target.to_string_lossy())
    })
    .expect_err("unscoped epub target must fail fs_scope");
    assert!(err.contains("FS_SCOPE_DENIED"), "got: {err}");
    assert!(!unscoped_target.exists());
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn ipc_export_novel_epub_succeeds_and_enforces_scope_and_app_lock() {
    use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};

    let _serial = global_test_serial();
    let base = std::env::temp_dir().join(format!("niko-epub-ipc-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&base).unwrap();
    let out_path = base.join("ipc-book.epub");

    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&base).expect("grant base");

    let (app, win) =
        build_mock_app(|b| b.invoke_handler(tauri::generate_handler![export_novel_epub]));

    let res = invoke_ipc_json(
        &win,
        "export_novel_epub",
        serde_json::json!({
            "chapters": [
                { "title": "第一章", "body": "段落一" },
                { "title": "第二章", "body": "段落二" },
                { "title": "第三章", "body": "段落三" }
            ],
            "exportPath": out_path.to_string_lossy(),
            "meta": null
        }),
    )
    .expect("export_novel_epub ipc ok");
    assert_eq!(res["success"], true);
    assert_eq!(res["chapterCount"], 3);
    assert!(out_path.is_file());

    // TrustedWorkspacesStore fail-closed 时，经由真实 IPC 调用必须触发 fs_scope 拒绝分支
    struct RestoreTrustedStore(
        Option<std::sync::Arc<crate::mcp_server::trusted_workspaces::TrustedWorkspacesStore>>,
    );
    impl Drop for RestoreTrustedStore {
        fn drop(&mut self) {
            crate::fs_scope::swap_global_trusted_store_for_test(self.0.take());
        }
    }
    let _restore_store = RestoreTrustedStore(crate::fs_scope::swap_global_trusted_store_for_test(
        Some(std::sync::Arc::new(
            crate::mcp_server::trusted_workspaces::TrustedWorkspacesStore::in_memory_fail_closed(
                "epub ipc deny test",
            ),
        )),
    ));
    let denied_path = base.join("denied.epub");
    let denied_res = invoke_ipc_json(
        &win,
        "export_novel_epub",
        serde_json::json!({
            "chapters": [{ "title": "c1", "body": "b1" }],
            "exportPath": denied_path.to_string_lossy(),
            "meta": null
        }),
    );
    assert!(denied_res.is_err());
    drop(_restore_store);

    // 锁态拒绝
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("current-thread runtime");
    let handle = app.handle().clone();
    rt.block_on(async move {
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        let err = export_novel_epub(
            handle,
            chapters_fixture(),
            out_path.to_string_lossy().to_string(),
            None,
        )
        .await
        .expect_err("must reject when locked");
        assert!(err.contains("[app_lock]"), "{err}");
    });

    let _ = std::fs::remove_dir_all(&base);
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
            return Err(std::io::Error::other(format!(
                "injected write failure {idx}"
            )));
        }
        self.inner.write(buf)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        if self.failed {
            return Err(std::io::Error::other("injected flush fail"));
        }
        self.inner.flush()
    }
}

impl Seek for FailingWriter {
    fn seek(&mut self, pos: std::io::SeekFrom) -> std::io::Result<u64> {
        if self.failed {
            return Err(std::io::Error::other("injected seek fail"));
        }
        self.inner.seek(pos)
    }
}

#[test]
fn build_epub_zip_into_propagates_every_write_failure() {
    let chapters = chapters_fixture();
    let meta = EpubMeta {
        title: Some("测试".to_string()),
        author: Some("作者".to_string()),
        language: Some("zh-CN".to_string()),
        identifier: Some("urn:uuid:w3c2-fail".to_string()),
    };

    let mut saw_err = false;
    let mut succeeded = false;
    for fail_at in 0..128 {
        let mut w = FailingWriter::new(fail_at);
        match build_epub_zip_into(&mut w, &chapters, &meta, None) {
            Err(err) => {
                saw_err = true;
                assert!(err.contains("EPUB 导出失败"), "unexpected err: {err}");
            }
            Ok(()) => {
                succeeded = true;
                break;
            }
        }
    }
    assert!(saw_err, "expected at least one injected failure");
    assert!(succeeded, "expected large fail_at to succeed");
}

#[test]
fn e4_9_epub_opf_emits_valid_epub3_dcterms_modified_timestamp() {
    let chapters = chapters_fixture();
    let meta = EpubMeta {
        title: Some("EPUB3 校验".to_string()),
        author: Some("作者".to_string()),
        language: Some("zh-CN".to_string()),
        identifier: Some("urn:uuid:e4-9-modified".to_string()),
    };
    let mut buf = Cursor::new(Vec::new());
    build_epub_zip_into(&mut buf, &chapters, &meta, None).expect("build epub in memory");
    buf.set_position(0);

    let mut zip = zip::ZipArchive::new(buf).expect("open zip");
    let mut opf = String::new();
    zip.by_name("OEBPS/content.opf")
        .unwrap()
        .read_to_string(&mut opf)
        .unwrap();

    let meta_start = opf.find("<metadata").expect("<metadata> start");
    let meta_end = opf.find("</metadata>").expect("</metadata> end");
    let metadata_section = &opf[meta_start..meta_end];

    let tag = r#"<meta property="dcterms:modified">"#;
    let tag_pos = metadata_section
        .find(tag)
        .expect("EPUB 3.0 dcterms:modified meta element required inside <metadata>");
    let rest = &metadata_section[tag_pos + tag.len()..];
    let end_pos = rest.find("</meta>").expect("closing </meta>");
    let ts = &rest[..end_pos];

    assert_eq!(ts.len(), 20, "expected YYYY-MM-DDTHH:MM:SSZ, got: {ts}");
    let bytes = ts.as_bytes();
    assert_eq!(bytes[4], b'-');
    assert_eq!(bytes[7], b'-');
    assert_eq!(bytes[10], b'T');
    assert_eq!(bytes[13], b':');
    assert_eq!(bytes[16], b':');
    assert_eq!(bytes[19], b'Z');
    for idx in [0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18] {
        assert!(
            bytes[idx].is_ascii_digit(),
            "non-digit at index {idx} in {ts}"
        );
    }
    chrono::DateTime::parse_from_rfc3339(ts).expect("valid UTC RFC3339 timestamp");
}
