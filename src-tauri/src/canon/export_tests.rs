use zip::ZipArchive;

use super::super::export_fs::*;
use super::super::export_types::*;
use super::*;

async fn canon_export_with_state(
    app: Option<&AppHandle>,
    state: Option<&CanonCommandState>,
    request: CanonExportRequest,
) -> Result<CanonExportResult, String> {
    canon_export_with_state_for(app, state, request).await
}

async fn canon_restore_with_state(
    app: Option<&AppHandle>,
    state: Option<&CanonCommandState>,
    request: CanonRestoreRequest,
) -> Result<CanonRestoreResult, String> {
    canon_restore_with_state_for(app, state, request).await
}

async fn canon_auto_backup_with_state(
    app: Option<&AppHandle>,
    state: Option<&CanonCommandState>,
    request: CanonAutoBackupRequest,
) -> Result<CanonAutoBackupResult, String> {
    canon_auto_backup_with_state_for(app, state, request).await
}

fn sha256_hex(data: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(data);
    hex(&h.finalize())
}

/// 唯一临时目录（沿用 `canon::commands` 测试模式：计数器 + 时间戳，不主动清理）。
fn tmp_dir(tag: &str) -> PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let id = COUNTER.fetch_add(1, Ordering::SeqCst);
    let p = std::env::temp_dir().join(format!("t34c-{tag}-{}-{}", ts, id));
    fs::create_dir_all(&p).unwrap();
    p
}

/// 构造一个假项目树：status.json + drafts 若干 + lancedb 若干（纯文件，无需 LanceDB）。
fn seed_project(tag: &str) -> PathBuf {
    let p = tmp_dir(tag);
    fs::create_dir_all(p.join(".novel/drafts")).unwrap();
    fs::create_dir_all(p.join(".niko-buddy/lancedb")).unwrap();
    fs::write(
        p.join(".novel/status.json"),
        r#"{"step":"ch-3","chapter":3}"#,
    )
    .unwrap();
    fs::write(p.join(".novel/drafts/conv_1.json"), r#"{"draft":1}"#).unwrap();
    fs::write(
        p.join(".novel/drafts/conv_2.superseded.1.json"),
        r#"{"draft":2-old}"#,
    )
    .unwrap();
    fs::create_dir_all(p.join(".niko-buddy/lancedb/entities.lance")).unwrap();
    fs::create_dir_all(p.join(".niko-buddy/lancedb/_versions")).unwrap();
    fs::write(
        p.join(".niko-buddy/lancedb/entities.lance/data.lance"),
        b"lance-bytes-1",
    )
    .unwrap();
    fs::write(
        p.join(".niko-buddy/lancedb/_versions/manifest-0"),
        b"lance-manifest",
    )
    .unwrap();
    p
}

fn export_req(project: &Path, zip: &Path) -> CanonExportRequest {
    CanonExportRequest {
        project_path: project.to_string_lossy().to_string(),
        output_zip_path: zip.to_string_lossy().to_string(),
        passphrase: None,
    }
}

// ── sha256 已知向量 ──

#[test]
fn sha256_hex_known_vector() {
    assert_eq!(
        sha256_hex(b"abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    assert_eq!(
        sha256_hex(b""),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
}

// ── 导出 → 篡改现场 → 恢复：内容还原 + 自动备份存在 ──

#[test]
fn export_roundtrip_restores_status_drafts_and_lancedb() {
    let project = seed_project("roundtrip");
    let out_dir = tmp_dir("roundtrip-out");
    let zip = out_dir.join("proj-backup.zip");

    let result = export_project_impl_with_progress(&export_req(&project, &zip), None).unwrap();
    assert!(result.success, "导出应成功: {:?}", result.error);
    assert_eq!(result.file_count, 5, "status+2drafts+2lance 文件");
    assert!(result
        .checksum_sha256
        .as_ref()
        .is_some_and(|c| c.len() == 64));
    assert!(sidecar_path(&zip).is_file(), "sidecar 应存在");

    // 破坏现场：改 status、删一个 draft、污染 lancedb
    fs::write(
        project.join(".novel/status.json"),
        r#"{"step":"corrupted"}"#,
    )
    .unwrap();
    fs::remove_file(project.join(".novel/drafts/conv_1.json")).unwrap();
    fs::write(
        project.join(".niko-buddy/lancedb/_versions/manifest-0"),
        b"tampered",
    )
    .unwrap();

    let restore = restore_project_impl_with_progress(
        &CanonRestoreRequest {
            project_path: project.to_string_lossy().to_string(),
            zip_path: zip.to_string_lossy().to_string(),
            expected_checksum: None,
            passphrase: None,
            allow_unverified_container: false,
        },
        None,
    )
    .unwrap();
    assert!(restore.success, "恢复应成功: {:?}", restore.error);
    assert!(restore.restored_status && restore.restored_drafts && restore.restored_canon_lancedb);
    assert_eq!(restore.restored_files, 5);
    assert_eq!(
        restore.checksum_verified,
        Some(true),
        "sidecar 存在时应通过容器校验"
    );
    assert!(
        restore
            .auto_backup_path
            .as_ref()
            .is_some_and(|p| Path::new(p).is_file()),
        "替换前应有自动备份"
    );

    // 现场已还原
    assert_eq!(
        fs::read_to_string(project.join(".novel/status.json")).unwrap(),
        r#"{"step":"ch-3","chapter":3}"#
    );
    assert!(project.join(".novel/drafts/conv_1.json").is_file());
    assert_eq!(
        fs::read(project.join(".niko-buddy/lancedb/_versions/manifest-0")).unwrap(),
        b"lance-manifest"
    );

    // 自动备份本身也应能过 verify
    let ab_path = restore.auto_backup_path.unwrap();
    let ab = Path::new(&ab_path);
    let v = verify_export_impl(&CanonVerifyRequest {
        zip_path: ab.to_string_lossy().to_string(),
        expected_checksum: None,
        passphrase: None,
    })
    .unwrap();
    assert!(v.success, "自动备份包应通过校验: {:?}", v.error);
}

// ── 容器篡改检测 ──

#[test]
fn verify_detects_tampered_container() {
    let project = seed_project("tamper");
    let zip = tmp_dir("tamper-out").join("t.zip");
    export_project_impl_with_progress(&export_req(&project, &zip), None).unwrap();

    // 翻转压缩数据区一个字节（远离头尾 central directory）
    let mut bytes = fs::read(&zip).unwrap();
    let mid = bytes.len() / 2;
    bytes[mid] ^= 0xFF;
    fs::write(&zip, &bytes).unwrap();

    let v = verify_export_impl(&CanonVerifyRequest {
        zip_path: zip.to_string_lossy().to_string(),
        expected_checksum: None,
        passphrase: None,
    })
    .unwrap();
    assert!(!v.success, "篡改后校验应失败");
    let err = v.error.unwrap();
    assert!(
        err.contains("校验和") || err.contains("损坏") || err.contains("摘要"),
        "错误应指向校验失败: {err}"
    );
}

// ── 期望值比对：正确/错误 ──

#[test]
fn expected_checksum_mismatch_rejects_restore() {
    let project = seed_project("mismatch");
    let zip = tmp_dir("mismatch-out").join("t.zip");
    let exported = export_project_impl_with_progress(&export_req(&project, &zip), None).unwrap();

    let v = verify_export_impl(&CanonVerifyRequest {
        zip_path: zip.to_string_lossy().to_string(),
        expected_checksum: Some("deadbeef".to_string()),
        passphrase: None,
    })
    .unwrap();
    assert!(!v.success);
    assert_eq!(v.container_checksum_matches, Some(false));

    // 正确期望值 → 通过
    let v2 = verify_export_impl(&CanonVerifyRequest {
        zip_path: zip.to_string_lossy().to_string(),
        expected_checksum: exported.checksum_sha256.clone(),
        passphrase: None,
    })
    .unwrap();
    assert!(v2.success, "正确期望值应通过: {:?}", v2.error);
    assert_eq!(v2.container_checksum_matches, Some(true));
}

// ── 缺 manifest / 错误类型 ──

#[test]
fn non_project_zip_is_rejected() {
    let dir = tmp_dir("nomanifest");
    let zip = dir.join("plain.zip");
    let f = fs::File::create(&zip).unwrap();
    let mut zw = ZipWriter::new(f);
    zw.start_file("random.txt", base_opts()).unwrap();
    zw.write_all(b"not a project backup").unwrap();
    zw.finish().unwrap();

    let v = verify_export_impl(&CanonVerifyRequest {
        zip_path: zip.to_string_lossy().to_string(),
        expected_checksum: None,
        passphrase: None,
    })
    .unwrap();
    assert!(!v.success);
    assert!(v.error.unwrap().contains("manifest"), "应报缺 manifest");
}

// ── 口令：正确口令 roundtrip；错误口令被拒 ──

#[test]
fn passphrase_roundtrip_ok_and_wrong_password_rejected() {
    let project = seed_project("passphrase");
    let out = tmp_dir("passphrase-out");
    let zip = out.join("enc.zip");

    let exported = export_project_impl_with_progress(
        &CanonExportRequest {
            project_path: project.to_string_lossy().to_string(),
            output_zip_path: zip.to_string_lossy().to_string(),
            passphrase: Some("本地口令-local-pass".to_string()),
        },
        None,
    )
    .unwrap();
    assert!(exported.success);

    // 正确口令：verify 通过
    let ok = verify_export_impl(&CanonVerifyRequest {
        zip_path: zip.to_string_lossy().to_string(),
        expected_checksum: None,
        passphrase: Some("本地口令-local-pass".to_string()),
    })
    .unwrap();
    assert!(ok.success, "正确口令应通过: {:?}", ok.error);

    // 错误口令：verify 失败（密码错 或 内容摘要不一致）
    let bad = verify_export_impl(&CanonVerifyRequest {
        zip_path: zip.to_string_lossy().to_string(),
        expected_checksum: None,
        passphrase: Some("wrong-password".to_string()),
    })
    .unwrap();
    assert!(!bad.success, "错误口令不应通过");
    let msg = bad.error.unwrap_or_default();
    assert!(
        msg.contains("密码") || msg.contains("摘要") || msg.contains("损坏"),
        "错误应指向口令/内容问题: {msg}"
    );

    // 无口令读加密包同样失败
    let none = verify_export_impl(&CanonVerifyRequest {
        zip_path: zip.to_string_lossy().to_string(),
        expected_checksum: None,
        passphrase: None,
    })
    .unwrap();
    assert!(!none.success, "缺口令不应通过");
}

// ── 空/空白口令等价无口令（明文可读）──

#[test]
fn blank_passphrase_means_plain() {
    let project = seed_project("blankpass");
    let zip = tmp_dir("blankpass-out").join("t.zip");
    let exported = export_project_impl_with_progress(
        &CanonExportRequest {
            project_path: project.to_string_lossy().to_string(),
            output_zip_path: zip.to_string_lossy().to_string(),
            passphrase: Some("   ".to_string()),
        },
        None,
    )
    .unwrap();
    assert!(exported.success);

    let v = verify_export_impl(&CanonVerifyRequest {
        zip_path: zip.to_string_lossy().to_string(),
        expected_checksum: None,
        passphrase: None,
    })
    .unwrap();
    assert!(v.success, "空白口令应等价明文: {:?}", v.error);
}

// ── Zip-Slip 防护 ──

#[test]
fn zip_slip_entry_is_rejected_on_restore() {
    let project = seed_project("zipslip-target");
    let evil_dir = tmp_dir("zipslip-src");
    let evil_zip = evil_dir.join("evil.zip");

    // 手工造带 traversal 条目的包：manifest 合法（kind/版本对），
    // 数据区夹带 ../ 逃逸条目 → 解压阶段应被拦截。
    let f = fs::File::create(&evil_zip).unwrap();
    let mut zw = ZipWriter::new(f);
    let manifest_json = serde_json::json!({
        "kind": MANIFEST_KIND,
        "format_version": FORMAT_VERSION,
        "created_at": "2026-01-01T00:00:00Z",
        "app_version": "0",
        "project_name": "evil",
        "components": { "status": false, "drafts": true, "canon_lancedb": false },
        "file_count": 1,
        "content_sha256": "00"
    })
    .to_string();
    zw.start_file(MANIFEST_ENTRY, base_opts()).unwrap();
    zw.write_all(manifest_json.as_bytes()).unwrap();
    zw.start_file("drafts/../../evil.txt", base_opts()).unwrap();
    zw.write_all(b"malicious").unwrap();
    zw.finish().unwrap();

    let restore = restore_project_impl_with_progress(
        &CanonRestoreRequest {
            project_path: project.to_string_lossy().to_string(),
            zip_path: evil_zip.to_string_lossy().to_string(),
            expected_checksum: None,
            passphrase: None,
            allow_unverified_container: true,
        },
        None,
    )
    .unwrap();
    assert!(!restore.success, "traversal 条目应被拒");
    assert!(restore.error.unwrap().contains("安全拦截"));
    assert!(!evil_dir.join("evil.txt").exists(), "恶意文件不应落到包外");
}

// ── 自动备份命令核心 ──

#[test]
fn auto_backup_creates_timestamped_zip_with_sidecar() {
    let project = seed_project("autobackup");
    let r = auto_backup_impl_with_progress(
        &CanonAutoBackupRequest {
            project_path: project.to_string_lossy().to_string(),
            reason: "pre supersede/迁移!".to_string(),
            include_drafts: None,
        },
        None,
    )
    .unwrap();
    assert!(r.success, "{:?}", r.error);
    let path = Path::new(r.backup_path.as_ref().unwrap());
    assert!(path.is_file());
    assert!(
        path.file_name()
            .unwrap()
            .to_string_lossy()
            .contains("pre-supersede"),
        "reason 应被清洗进文件名: {}",
        path.display()
    );
    assert!(r.checksum_sha256.as_ref().is_some_and(|c| c.len() == 64));
    assert!(sidecar_path(path).is_file(), "自动备份也应有 sidecar");

    // 空项目 → 报无可备份
    let empty = tmp_dir("autobackup-empty");
    let r2 = auto_backup_impl_with_progress(
        &CanonAutoBackupRequest {
            project_path: empty.to_string_lossy().to_string(),
            reason: "pre-migration".to_string(),
            include_drafts: None,
        },
        None,
    )
    .unwrap();
    assert!(!r2.success);
    assert!(r2.error.unwrap().contains("没有"));
}

// ── 缺组件降级：只有 status 的项目也能导出/恢复 ──

#[test]
fn export_with_partial_components_warns_but_succeeds() {
    let project = tmp_dir("partial");
    fs::create_dir_all(project.join(".novel")).unwrap();
    fs::write(project.join(".novel/status.json"), r#"{"only":"status"}"#).unwrap();

    let out = tmp_dir("partial-out");
    let zip = out.join("t.zip");
    let exported = export_project_impl_with_progress(&export_req(&project, &zip), None).unwrap();
    assert!(exported.success, "{:?}", exported.error);
    assert_eq!(exported.file_count, 1);
    assert!(
        exported
            .warnings
            .iter()
            .any(|w| w.contains("drafts") || w.contains("lancedb")),
        "缺失组件应产生 warning: {:?}",
        exported.warnings
    );

    // 恢复到全新目录：只建 status
    let target = tmp_dir("partial-target");
    let restore = restore_project_impl_with_progress(
        &CanonRestoreRequest {
            project_path: target.to_string_lossy().to_string(),
            zip_path: zip.to_string_lossy().to_string(),
            expected_checksum: None,
            passphrase: None,
            allow_unverified_container: false,
        },
        None,
    )
    .unwrap();
    assert!(restore.success, "{:?}", restore.error);
    assert!(restore.restored_status);
    assert!(!restore.restored_drafts && !restore.restored_canon_lancedb);
    assert_eq!(
        fs::read_to_string(target.join(".novel/status.json")).unwrap(),
        r#"{"only":"status"}"#
    );
}

// ── sidecar 格式解析 ──

#[test]
fn sidecar_parse_reads_first_token() {
    let dir = tmp_dir("sidecar");
    let zip = dir.join("x.zip");
    fs::write(&zip, b"data").unwrap();
    let valid_upper = "ABCDEF0123456789".repeat(4);
    let valid_lower = valid_upper.to_ascii_lowercase();
    write_checksum_sidecar(&zip, &valid_upper).unwrap();
    assert_eq!(
        parse_sidecar_checksum_strict(&zip).unwrap().as_deref(),
        Some(valid_lower.as_str()),
        "首 token 且小写归一"
    );
    assert_eq!(
        parse_sidecar_checksum(&zip).as_deref(),
        Some(valid_lower.as_str()),
        "兼容包装亦返回 64 位小写 hex"
    );
    assert_eq!(
        parse_sidecar_checksum_strict(&dir.join("ghost.zip")).unwrap(),
        None
    );
    assert_eq!(parse_sidecar_checksum(&dir.join("ghost.zip")), None);
}

// ── reason 清洗 ──

#[test]
fn sanitize_reason_normalizes_unsafe_chars() {
    assert_eq!(sanitize_reason("pre-supersede"), "pre-supersede");
    assert_eq!(sanitize_reason("a b/c\\d:e*?"), "a-b-c-d-e");
    assert_eq!(sanitize_reason("///"), "unspecified");
}

// ── TASK-004 薄适配：块寻址原语（既有导出路径行为不变）──

#[test]
fn archive_adapter_forwards_to_block_addressing_primitives() {
    let project = seed_project("archive-adapter");
    let via_adapter = archive_manifest_for_project(&project).unwrap();
    let direct = crate::canon::archive::build_manifest(&project).unwrap();

    // 薄适配 = 纯转发（除 created_at 外逐字段一致）。
    assert_eq!(via_adapter.blocks, direct.blocks);
    assert_eq!(via_adapter.content_digest, direct.content_digest);
    assert_eq!(via_adapter.id, direct.id);
    assert_eq!(
        via_adapter.schema_version,
        crate::canon::archive::ARCHIVE_SCHEMA_VERSION
    );

    // 既有 zip 容器内容层摘要仍可用且行为不变（回归）。
    let roots = ComponentRoots::from_project(&project).unwrap();
    let entries = enumerate_entries(&roots).unwrap();
    let legacy = compute_content_digest_from_disk(&entries).unwrap();
    assert_eq!(legacy.len(), 64, "既有内容层摘要仍为 sha256 hex");

    // 两层指纹层次不同（块集合层 vs zip 条目层），不互为替代。
    assert_ne!(legacy, via_adapter.content_digest);
}

// ── M2-04 #1：跨组件路径穿越 drafts/../status/status.json 与非法路径字符拦截 ──

#[test]
fn zip_slip_cross_component_traversal_is_rejected() {
    let staging = tmp_dir("zipslip-cross-stage").canonicalize().unwrap();
    for evil_entry in [
        "drafts/../status/status.json",
        "drafts/..\\status\\status.json",
        "drafts/foo.json:evil_ads",
        "drafts/foo\0bar.json",
        "drafts//etc/passwd",
        "drafts/.",
    ] {
        let res = safe_staging_target(&staging, evil_entry);
        assert!(
            res.is_err(),
            "恶意条目 {evil_entry:?} 应被 safe_staging_target 拦截"
        );
        assert!(
            res.unwrap_err().contains("安全拦截"),
            "错误应含安全拦截标记"
        );
    }

    // 端到端恢复拦截：恶意包试图从 drafts 跨组件覆写 status/status.json
    let project = seed_project("zipslip-cross-target");
    let evil_zip = tmp_dir("zipslip-cross-src").join("cross.zip");
    let f = fs::File::create(&evil_zip).unwrap();
    let mut zw = ZipWriter::new(f);
    let manifest_json = serde_json::json!({
        "kind": MANIFEST_KIND,
        "format_version": FORMAT_VERSION,
        "created_at": "2026-01-01T00:00:00Z",
        "app_version": "0",
        "project_name": "evil-cross",
        "components": { "status": true, "drafts": true, "canon_lancedb": false },
        "file_count": 1,
        "content_sha256": "00"
    })
    .to_string();
    zw.start_file(MANIFEST_ENTRY, base_opts()).unwrap();
    zw.write_all(manifest_json.as_bytes()).unwrap();
    zw.start_file("drafts/../status/status.json", base_opts())
        .unwrap();
    zw.write_all(br#"{"pwned":true}"#).unwrap();
    zw.finish().unwrap();

    let restore = restore_project_impl_with_progress(
        &CanonRestoreRequest {
            project_path: project.to_string_lossy().to_string(),
            zip_path: evil_zip.to_string_lossy().to_string(),
            expected_checksum: None,
            passphrase: None,
            allow_unverified_container: true,
        },
        None,
    )
    .unwrap();
    assert!(!restore.success, "跨组件穿越包必须被拒");
    assert!(restore.error.unwrap().contains("安全拦截"));
    assert_eq!(
        fs::read_to_string(project.join(".novel/status.json")).unwrap(),
        r#"{"step":"ch-3","chapter":3}"#,
        "目标 status.json 必须保持原样"
    );
}

// ── M2-04 #2：zip 炸弹单条目、总上限与伪造 header size 流式封顶 ──

#[test]
fn read_entry_bytes_enforces_entry_and_total_zip_bomb_limits() {
    assert_eq!(MAX_MANIFEST_ENTRY_BYTES, 1024 * 1024);
    assert_eq!(MAX_ENTRY_UNCOMPRESSED_BYTES, 256 * 1024 * 1024);
    assert_eq!(MAX_TOTAL_UNCOMPRESSED_BYTES, 1024 * 1024 * 1024);
    assert_eq!(MAX_ARCHIVE_ENTRIES, 65_536);

    // 1) 单条目快拒与累计总上限
    let dir = tmp_dir("zipbomb");
    let zip_path = dir.join("two.zip");
    {
        let f = fs::File::create(&zip_path).unwrap();
        let mut zw = ZipWriter::new(f);
        zw.start_file("drafts/a.txt", base_opts()).unwrap();
        zw.write_all(&vec![b'A'; 256]).unwrap();
        zw.start_file("drafts/b.txt", base_opts()).unwrap();
        zw.write_all(&vec![b'B'; 256]).unwrap();
        zw.finish().unwrap();
    }
    {
        let mut archive = ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
        let mut total = 0u64;
        let err = read_entry_bytes(&mut archive, 0, None, 100, &mut total, 1024).unwrap_err();
        assert!(err.contains("单条目上限"), "应触发单条目上限: {err}");
        assert_eq!(total, 0);

        let ok = read_entry_bytes(&mut archive, 0, None, 300, &mut total, 400).unwrap();
        assert_eq!(ok.len(), 256);
        assert_eq!(total, 256);

        let err2 = read_entry_bytes(&mut archive, 1, None, 300, &mut total, 400).unwrap_err();
        assert!(err2.contains("总上限"), "第二条目应触发总上限: {err2}");
        assert_eq!(total, 256);
    }

    // 2) 伪造 header uncompressed_size 炸弹：实际 512 字节但头声明 10 字节，靠 take(limit+1) 流式拦截
    let spoof_zip = dir.join("spoofed.zip");
    {
        let f = fs::File::create(&spoof_zip).unwrap();
        let mut zw = ZipWriter::new(f);
        zw.start_file("drafts/bomb.bin", base_opts()).unwrap();
        zw.write_all(&vec![0u8; 512]).unwrap();
        zw.finish().unwrap();
    }
    let mut raw = fs::read(&spoof_zip).unwrap();
    let lfh = raw
        .windows(4)
        .position(|w| w == b"PK\x03\x04")
        .expect("local file header");
    let cdh = raw
        .windows(4)
        .position(|w| w == b"PK\x01\x02")
        .expect("central directory header");
    assert_eq!(&raw[lfh + 22..lfh + 26], &512u32.to_le_bytes());
    assert_eq!(&raw[cdh + 24..cdh + 28], &512u32.to_le_bytes());
    raw[lfh + 22..lfh + 26].copy_from_slice(&10u32.to_le_bytes());
    raw[cdh + 24..cdh + 28].copy_from_slice(&10u32.to_le_bytes());
    fs::write(&spoof_zip, &raw).unwrap();

    let mut spoof_archive = ZipArchive::new(fs::File::open(&spoof_zip).unwrap()).unwrap();
    assert_eq!(
        spoof_archive.by_index(0).unwrap().size(),
        10,
        "伪造后头声明尺寸应为 10 字节"
    );
    let mut total_entry = 0u64;
    let err_entry =
        read_entry_bytes(&mut spoof_archive, 0, None, 100, &mut total_entry, 1024).unwrap_err();
    assert!(
        err_entry.contains("实际解压体积超过单条目上限")
            || err_entry.contains("larger than its declared uncompressed size"),
        "流式封顶或 zip 解析层应拦截伪造头单条目炸弹: {err_entry}"
    );
    assert_eq!(total_entry, 0);

    let mut total_budget = 0u64;
    let err_total =
        read_entry_bytes(&mut spoof_archive, 0, None, 1024, &mut total_budget, 100).unwrap_err();
    assert!(
        err_total.contains("总上限")
            || err_total.contains("larger than its declared uncompressed size"),
        "流式封顶或 zip 解析层应拦截伪造头累计总上限炸弹: {err_total}"
    );
    assert_eq!(total_budget, 0);
}

// ── M2-04 #3：无 sidecar 时 checksum_verified 如实返回 None 并保留 warnings ──

#[test]
fn restore_without_sidecar_reports_checksum_verified_none_and_keeps_warnings() {
    let project = seed_project("nosidecar-src");
    let out = tmp_dir("nosidecar-out");
    let zip = out.join("backup.zip");
    let exported = export_project_impl_with_progress(&export_req(&project, &zip), None).unwrap();
    assert!(exported.success);
    // 删除 .sha256 sidecar
    fs::remove_file(sidecar_path(&zip)).unwrap();
    assert!(!sidecar_path(&zip).exists());

    let target = tmp_dir("nosidecar-target");
    // 默认 fail-closed：缺 .sha256 sidecar 且未提供 expected_checksum 时拒绝恢复。
    let blocked = restore_project_impl_with_progress(
        &CanonRestoreRequest {
            project_path: target.to_string_lossy().to_string(),
            zip_path: zip.to_string_lossy().to_string(),
            expected_checksum: None,
            passphrase: None,
            allow_unverified_container: false,
        },
        None,
    )
    .unwrap();
    assert!(!blocked.success, "默认缺 sidecar 必须 fail-closed 拦截");
    assert!(
        blocked
            .error
            .as_deref()
            .unwrap_or_default()
            .contains("缺少 .sha256"),
        "{:?}",
        blocked.error
    );

    // 显式开启 allow_unverified_container 后才允许仅凭包内内容摘要降级恢复。
    let restored = restore_project_impl_with_progress(
        &CanonRestoreRequest {
            project_path: target.to_string_lossy().to_string(),
            zip_path: zip.to_string_lossy().to_string(),
            expected_checksum: None,
            passphrase: None,
            allow_unverified_container: true,
        },
        None,
    )
    .unwrap();
    assert!(restored.success, "{:?}", restored.error);
    assert_eq!(
        restored.checksum_verified, None,
        "无 sidecar 且无 expected_checksum 时绝不可伪造成 Some(true)"
    );
    assert!(
        restored.warnings.iter().any(|w| w.contains(".sha256")),
        "应保留缺 sidecar 告警: {:?}",
        restored.warnings
    );

    // 失败路径（提供错误期望校验和）如实回报 Some(false)
    let bad = restore_project_impl_with_progress(
        &CanonRestoreRequest {
            project_path: target.to_string_lossy().to_string(),
            zip_path: zip.to_string_lossy().to_string(),
            expected_checksum: Some("0000deadbeef".to_string()),
            passphrase: None,
            allow_unverified_container: false,
        },
        None,
    )
    .unwrap();
    assert!(!bad.success);
    assert_eq!(bad.checksum_verified, Some(false));

    // 失败路径（无 sidecar + 错误口令）如实回报 None 且保留 warnings
    let enc_zip = out.join("enc.zip");
    export_project_impl_with_progress(
        &CanonExportRequest {
            project_path: project.to_string_lossy().to_string(),
            output_zip_path: enc_zip.to_string_lossy().to_string(),
            passphrase: Some("secret-pass".to_string()),
        },
        None,
    )
    .unwrap();
    fs::remove_file(sidecar_path(&enc_zip)).unwrap();
    let bad_pass = restore_project_impl_with_progress(
        &CanonRestoreRequest {
            project_path: target.to_string_lossy().to_string(),
            zip_path: enc_zip.to_string_lossy().to_string(),
            expected_checksum: None,
            passphrase: Some("wrong-pass".to_string()),
            allow_unverified_container: true,
        },
        None,
    )
    .unwrap();
    assert!(!bad_pass.success);
    assert_eq!(bad_pass.checksum_verified, None);
    assert!(
        bad_pass.warnings.iter().any(|w| w.contains(".sha256")),
        "失败路径也应保留缺 sidecar 告警"
    );
}

// ── M2-04 #4：半程失败逆序回滚 + 二次回滚失败如实上报 restored_* ──

#[test]
fn replace_staged_components_rolls_back_in_reverse_and_reports_rollback_failure() {
    fn seed_swap_pair(tag: &str) -> (PathBuf, PathBuf, PathBuf) {
        let project = tmp_dir(&format!("{tag}-proj"));
        let backups = project.join("backups");
        let staging = backups.join(".t34c-staging-test");
        fs::create_dir_all(project.join(".novel/drafts")).unwrap();
        fs::create_dir_all(project.join(".niko-buddy/lancedb")).unwrap();
        fs::write(project.join(STATUS_REL), "old-status").unwrap();
        fs::write(project.join(".novel/drafts/d.txt"), "old-draft").unwrap();
        fs::write(project.join(".niko-buddy/lancedb/l.bin"), "old-lance").unwrap();

        fs::create_dir_all(staging.join("status")).unwrap();
        fs::create_dir_all(staging.join("drafts")).unwrap();
        fs::create_dir_all(staging.join("canon-lancedb")).unwrap();
        fs::write(staging.join("status/status.json"), "new-status").unwrap();
        fs::write(staging.join("drafts/d.txt"), "new-draft").unwrap();
        fs::write(staging.join("canon-lancedb/l.bin"), "new-lance").unwrap();
        (project, backups, staging)
    }

    let all_components = ManifestComponents {
        status: true,
        drafts: true,
        canon_lancedb: true,
        ..Default::default()
    };

    // 1) canon-lancedb 失败 → 按 drafts → status 逆序完整回滚
    let (project, backups, staging) = seed_swap_pair("rb-clean");
    let lancedb_target = project.join(LANCEDB_REL);
    let mut rename_log: Vec<(PathBuf, PathBuf)> = Vec::new();
    let mut warnings = Vec::new();
    let outcome = replace_staged_components_with_rename(
        &all_components,
        &staging,
        &project,
        &backups,
        "s1",
        &mut warnings,
        &mut |from: &Path, to: &Path| {
            rename_log.push((from.to_path_buf(), to.to_path_buf()));
            if from == lancedb_target.as_path() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "lancedb locked",
                ));
            }
            fs::rename(from, to)
        },
    );
    assert!(outcome.error.is_some());
    assert!(!outcome.restored_status);
    assert!(!outcome.restored_drafts);
    assert!(!outcome.restored_canon_lancedb);
    assert_eq!(
        fs::read_to_string(project.join(STATUS_REL)).unwrap(),
        "old-status"
    );
    assert_eq!(
        fs::read_to_string(project.join(".novel/drafts/d.txt")).unwrap(),
        "old-draft"
    );
    assert_eq!(
        fs::read_to_string(project.join(".niko-buddy/lancedb/l.bin")).unwrap(),
        "old-lance"
    );
    // 核验逆序回滚：回滚 drafts 早于回滚 status
    let fail_idx = rename_log
        .iter()
        .position(|(from, _)| from == &lancedb_target)
        .unwrap();
    let rb_drafts_idx = rename_log[fail_idx + 1..]
        .iter()
        .position(|(from, _)| from == &project.join(DRAFTS_REL))
        .expect("应回滚 drafts");
    let rb_status_idx = rename_log[fail_idx + 1..]
        .iter()
        .position(|(from, _)| from == &project.join(STATUS_REL))
        .expect("应回滚 status");
    assert!(
        rb_drafts_idx < rb_status_idx,
        "阶段 2B 必须按逆序先回滚 drafts 再回滚 status"
    );

    // 2) 二次回滚失败：lancedb 换位失败后，drafts 回滚成功但 status 回滚失败 →
    //    restored_status 如实保持 true，restored_drafts 为 false，warnings/error 如实上报
    let (project2, backups2, staging2) = seed_swap_pair("rb-partial-fail");
    let lancedb_target2 = project2.join(LANCEDB_REL);
    let status_target2 = project2.join(STATUS_REL);
    let mut status_moves = 0usize;
    let mut warnings2 = Vec::new();
    let outcome2 = replace_staged_components_with_rename(
        &all_components,
        &staging2,
        &project2,
        &backups2,
        "s2",
        &mut warnings2,
        &mut |from: &Path, to: &Path| {
            if from == lancedb_target2.as_path() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "lancedb locked",
                ));
            }
            if from == status_target2.as_path() {
                status_moves += 1;
                // 第 1 次为阶段 1 移开旧 status；第 2 次为阶段 2B 回滚移出新 status → 注入失败
                if status_moves == 2 {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "status rollback denied",
                    ));
                }
            }
            fs::rename(from, to)
        },
    );
    let err2 = outcome2.error.expect("应返回复合错误");
    assert!(
        outcome2.restored_status,
        "status 回滚失败时 restored_status 须如实保持 true"
    );
    assert!(
        !outcome2.restored_drafts,
        "drafts 已成功回滚，restored_drafts 应为 false"
    );
    assert!(!outcome2.restored_canon_lancedb);
    assert!(
        err2.contains("status.json"),
        "错误应点名回滚失败组件: {err2}"
    );
    assert!(
        warnings2.iter().any(|w| w.contains("status.json")),
        "warnings 应记录回滚失败详情: {:?}",
        warnings2
    );
    assert_eq!(
        fs::read_to_string(project2.join(STATUS_REL)).unwrap(),
        "new-status"
    );
    assert_eq!(
        fs::read_to_string(project2.join(".novel/drafts/d.txt")).unwrap(),
        "old-draft"
    );
}

// ── M2-04 #5：canon_restore_with_state 写锁串行化与 revision 缓存失效 ──

#[tokio::test]
async fn canon_restore_with_state_serializes_write_lock_and_invalidates_revision() {
    use std::sync::Arc;

    use crate::canon::commands_core::{canon_get_revision_impl, canon_ingest_episode_impl};
    use crate::canon::types::CanonEpisode;

    let _serial = crate::agent_gate::gate_test_serial_async().await;
    let project = tmp_dir("restore-state-lock");
    crate::agent_gate::set_gate_project_root(project.clone());
    crate::agent_gate::__reset_state_for_test();
    let pid = project.to_string_lossy().to_string();
    fs::create_dir_all(project.join(".novel/drafts")).unwrap();
    fs::write(project.join(STATUS_REL), r#"{"chapter":2}"#).unwrap();
    fs::write(project.join(".novel/drafts/ch2.json"), r#"{"v":2}"#).unwrap();

    let state = Arc::new(CanonCommandState::default());
    // 写入 2 条 episode → 持久化 revision = 2
    let r1 = canon_ingest_episode_impl(
        &state,
        pid.clone(),
        CanonEpisode::new("ep1", 1, "alice", "d1"),
    )
    .await
    .unwrap();
    assert_eq!(r1.max_revision, 1);
    let r2 = canon_ingest_episode_impl(
        &state,
        pid.clone(),
        CanonEpisode::new("ep2", 2, "alice", "d2"),
    )
    .await
    .unwrap();
    assert_eq!(r2.max_revision, 2);

    // 在 rev=2 时导出备份包
    let zip = tmp_dir("restore-state-out").join("rev2.zip");
    let exp = export_project_impl_with_progress(&export_req(&project, &zip), None).unwrap();
    assert!(exp.success, "{:?}", exp.error);

    // 继续推进到 rev=5（内存与磁盘均为 5）
    for ch in 3..=5 {
        canon_ingest_episode_impl(
            &state,
            pid.clone(),
            CanonEpisode::new(format!("ep{ch}"), ch, "alice", format!("d{ch}")),
        )
        .await
        .unwrap();
    }
    assert_eq!(state.current_revision(&pid), 5);
    assert!(state.is_loaded(&pid));

    // 持同项目 write_lock，验证 canon_restore_with_state 会被写锁串行阻塞
    let lock = state.write_lock(&pid);
    let guard = lock.lock().await;
    let state_bg = Arc::clone(&state);
    let req = CanonRestoreRequest {
        project_path: pid.clone(),
        zip_path: zip.to_string_lossy().to_string(),
        expected_checksum: None,
        passphrase: None,
        allow_unverified_container: false,
    };
    let handle =
        tokio::spawn(
            async move { canon_restore_with_state(None, Some(state_bg.as_ref()), req).await },
        );

    tokio::time::sleep(std::time::Duration::from_millis(40)).await;
    assert!(
        !handle.is_finished(),
        "持有 write_lock 时 canon_restore_with_state 必须等待写锁释放"
    );

    // 释放写锁后恢复完成，并在释放写锁前已使 CanonCommandState 缓存失效
    drop(guard);
    let res = handle.await.unwrap().unwrap();
    assert!(res.success, "{:?}", res.error);
    assert!(res.restored_canon_lancedb);
    assert!(
        !state.is_loaded(&pid),
        "恢复 lancedb 后 loaded 标记必须被 invalidate_project 清除"
    );
    assert_eq!(
        state.current_revision(&pid),
        0,
        "恢复 lancedb 后内存 revision 缓存必须被清空"
    );

    // 后续查询重新从恢复后的磁盘库加载真实 revision = 2（而非陈旧缓存 5）
    let reloaded = canon_get_revision_impl(&state, pid).await.unwrap();
    assert_eq!(reloaded.max_revision, 2, "重新加载后应读到备份时点 rev=2");
}

// ── M2-04 #6（BLOCKING-3 回归）：空 .novel/drafts/ 目录导出恢复不报 ENOENT 且还原为空目录 ──

#[test]
fn restore_empty_drafts_directory_succeeds_and_clears_target_drafts() {
    let project = tmp_dir("empty-drafts-proj");
    fs::create_dir_all(project.join(DRAFTS_REL)).unwrap();
    fs::write(project.join(STATUS_REL), r#"{"chapter":1}"#).unwrap();
    assert_eq!(fs::read_dir(project.join(DRAFTS_REL)).unwrap().count(), 0);

    let zip = tmp_dir("empty-drafts-out").join("empty-drafts.zip");
    let exported = export_project_impl_with_progress(&export_req(&project, &zip), None).unwrap();
    assert!(exported.success, "{:?}", exported.error);
    assert_eq!(exported.file_count, 1, "仅含 status.json，drafts 目录为空");

    // 备份后在目标项目写入新草稿并改写 status.json
    fs::write(
        project.join(".novel/drafts/new_draft.json"),
        r#"{"draft":"after-backup"}"#,
    )
    .unwrap();
    fs::write(project.join(STATUS_REL), r#"{"chapter":9}"#).unwrap();
    assert_eq!(fs::read_dir(project.join(DRAFTS_REL)).unwrap().count(), 1);

    // 恢复备份：空 drafts 目录须先物化暂存目录，成功还原为空目录而不报 ENOENT
    let restored = restore_project_impl_with_progress(
        &CanonRestoreRequest {
            project_path: project.to_string_lossy().to_string(),
            zip_path: zip.to_string_lossy().to_string(),
            expected_checksum: None,
            passphrase: None,
            allow_unverified_container: false,
        },
        None,
    )
    .unwrap();
    assert!(restored.success, "空目录恢复应成功: {:?}", restored.error);
    assert!(restored.restored_status);
    assert!(restored.restored_drafts);
    assert!(project.join(DRAFTS_REL).is_dir());
    assert_eq!(
        fs::read_dir(project.join(DRAFTS_REL)).unwrap().count(),
        0,
        "恢复后 .novel/drafts/ 必须被还原为空目录"
    );
    assert_eq!(
        fs::read_to_string(project.join(STATUS_REL)).unwrap(),
        r#"{"chapter":1}"#
    );

    // 补充验证：manifest 宣称含 status 但 staging 缺 status.json 时，须在动真身前提前中止
    let guard_staging = project.join("backups/.t34c-staging-missing-status");
    fs::create_dir_all(&guard_staging).unwrap();
    let mut rename_called = false;
    let mut guard_warnings = Vec::new();
    let guard_outcome = replace_staged_components_with_rename(
        &ManifestComponents {
            status: true,
            drafts: true,
            canon_lancedb: false,
            ..Default::default()
        },
        &guard_staging,
        &project,
        &project.join("backups"),
        "missing-status",
        &mut guard_warnings,
        &mut |from: &Path, to: &Path| {
            rename_called = true;
            fs::rename(from, to)
        },
    );
    assert!(guard_outcome.error.is_some());
    assert!(!rename_called, "缺 status.json 时不得动任何现有组件");
    assert!(!guard_outcome.restored_status && !guard_outcome.restored_drafts);
}

// ── R-3v2：异步导出 / 校验 / 自动备份通过 spawn_blocking 执行且保持锁序与契约不变 ──

#[tokio::test]
async fn async_export_verify_and_auto_backup_run_via_spawn_blocking() {
    let _serial = crate::agent_gate::gate_test_serial_async().await;
    let project = seed_project("async-offload");
    crate::agent_gate::set_gate_project_root(project.clone());
    crate::agent_gate::__reset_state_for_test();

    let state = CanonCommandState::default();
    let out_dir = tmp_dir("async-offload-out");
    let zip = out_dir.join("offloaded.zip");

    let exported = canon_export_with_state(None, Some(&state), export_req(&project, &zip))
        .await
        .unwrap();
    assert!(exported.success, "{:?}", exported.error);
    assert_eq!(exported.file_count, 5);

    let verified = canon_verify_export(CanonVerifyRequest {
        zip_path: zip.to_string_lossy().to_string(),
        expected_checksum: exported.checksum_sha256.clone(),
        passphrase: None,
    })
    .await
    .unwrap();
    assert!(verified.success, "{:?}", verified.error);
    assert_eq!(verified.container_checksum_matches, Some(true));
    assert!(verified.content_digest_verified);

    let auto = canon_auto_backup_with_state(
        None,
        Some(&state),
        CanonAutoBackupRequest {
            project_path: project.to_string_lossy().to_string(),
            reason: "pre-spawn-blocking-check".to_string(),
            include_drafts: None,
        },
    )
    .await
    .unwrap();
    assert!(auto.success, "{:?}", auto.error);
    assert!(auto
        .backup_path
        .as_ref()
        .is_some_and(|p| Path::new(p).is_file()));
}

// ── P0-03：v2 全量 7 组件打包与恢复 + QM/ 优先于 wiki/ + backups/.t34c-* 硬排除 ──

#[test]
fn v2_full_export_verify_and_restore_covers_all_seven_components_and_qm_priority() {
    let project = seed_project("v2-full");
    // 同时准备 QM/ 与 legacy wiki/：BLOCKING-1 铁律要求 QM/ 优先于 wiki/
    fs::create_dir_all(project.join("QM/chapters")).unwrap();
    fs::create_dir_all(project.join("QM/backups")).unwrap();
    fs::create_dir_all(project.join("QM/.t34c-temp")).unwrap();
    fs::write(project.join("QM/chapters/ch1.md"), "正文来自 QM").unwrap();
    fs::write(project.join("QM/backups/skip.zip"), b"must-not-pack").unwrap();
    fs::write(project.join("QM/.t34c-temp/skip.tmp"), b"must-not-pack").unwrap();
    fs::create_dir_all(project.join("wiki/chapters")).unwrap();
    fs::write(project.join("wiki/chapters/ch1.md"), "旧 wiki 不应被打包").unwrap();

    // snapshots / .qm-drafts / 顶层白名单书魂文档 + 非白名单顶层文件
    fs::create_dir_all(project.join(".novel/snapshots/snap-1")).unwrap();
    fs::write(
        project.join(".novel/snapshots/snap-1/meta.json"),
        r#"{"id":"snap-1"}"#,
    )
    .unwrap();
    fs::create_dir_all(project.join(".qm-drafts")).unwrap();
    fs::write(project.join(".qm-drafts/ch2-draft.md"), "草稿箱内容").unwrap();
    fs::write(project.join("soul.md"), "# Soul").unwrap();
    fs::write(project.join("schema.md"), "# Schema").unwrap();
    fs::write(project.join("purpose.md"), "# Purpose").unwrap();
    fs::write(project.join("secret-ignored.md"), "not in whitelist").unwrap();

    let out_dir = tmp_dir("v2-full-out");
    let zip = out_dir.join("v2-full.zip");
    let exported = export_project_impl_with_progress(&export_req(&project, &zip), None).unwrap();
    assert!(exported.success, "{:?}", exported.error);
    // 5 (status+2drafts+2lance) + 1 (QM/chapters/ch1.md) + 1 (snapshot) + 1 (qm-draft) + 3 (root-docs) = 11
    assert_eq!(exported.file_count, 11);

    // verify 返回完整 v2 盘点字段（含 camelCase 序列化核验）
    let verified = verify_export_impl(&CanonVerifyRequest {
        zip_path: zip.to_string_lossy().to_string(),
        expected_checksum: None,
        passphrase: None,
    })
    .unwrap();
    assert!(verified.success, "{:?}", verified.error);
    assert_eq!(verified.format_version, 2);
    assert_eq!(verified.component_counts.status, 1);
    assert_eq!(verified.component_counts.drafts, 2);
    assert_eq!(verified.component_counts.canon_lancedb, 2);
    assert_eq!(verified.component_counts.wiki, 1);
    assert_eq!(verified.component_counts.snapshots, 1);
    assert_eq!(verified.component_counts.qm_drafts, 1);
    assert_eq!(verified.component_counts.root_docs, 3);
    assert!(verified
        .created_at
        .as_deref()
        .is_some_and(|s| !s.is_empty()));
    assert!(verified
        .project_name
        .as_deref()
        .is_some_and(|s| !s.is_empty()));

    let v_json = serde_json::to_value(&verified).unwrap();
    assert_eq!(v_json["formatVersion"], 2);
    assert_eq!(v_json["componentCounts"]["canonLancedb"], 2);
    assert_eq!(v_json["componentCounts"]["qmDrafts"], 1);
    assert_eq!(v_json["componentCounts"]["rootDocs"], 3);

    // 恢复到空目标目录 → 默认落位到 QM/，全部 7 组件还原且非白名单文件不存在
    let fresh_target = tmp_dir("v2-fresh-target");
    let restored = restore_project_impl_with_progress(
        &CanonRestoreRequest {
            project_path: fresh_target.to_string_lossy().to_string(),
            zip_path: zip.to_string_lossy().to_string(),
            expected_checksum: None,
            passphrase: None,
            allow_unverified_container: false,
        },
        None,
    )
    .unwrap();
    assert!(restored.success, "{:?}", restored.error);
    assert_eq!(restored.format_version, 2);
    assert!(restored.restored_status);
    assert!(restored.restored_drafts);
    assert!(restored.restored_canon_lancedb);
    assert!(restored.restored_wiki);
    assert!(restored.restored_snapshots);
    assert!(restored.restored_qm_drafts);
    assert!(restored.restored_root_docs);
    assert_eq!(
        fs::read_to_string(fresh_target.join("QM/chapters/ch1.md")).unwrap(),
        "正文来自 QM"
    );
    assert!(!fresh_target.join("QM/backups/skip.zip").exists());
    assert!(!fresh_target.join("QM/.t34c-temp/skip.tmp").exists());
    assert_eq!(
        fs::read_to_string(fresh_target.join(".novel/snapshots/snap-1/meta.json")).unwrap(),
        r#"{"id":"snap-1"}"#
    );
    assert_eq!(
        fs::read_to_string(fresh_target.join(".qm-drafts/ch2-draft.md")).unwrap(),
        "草稿箱内容"
    );
    assert_eq!(
        fs::read_to_string(fresh_target.join("soul.md")).unwrap(),
        "# Soul"
    );
    assert_eq!(
        fs::read_to_string(fresh_target.join("schema.md")).unwrap(),
        "# Schema"
    );
    assert_eq!(
        fs::read_to_string(fresh_target.join("purpose.md")).unwrap(),
        "# Purpose"
    );
    assert!(!fresh_target.join("secret-ignored.md").exists());

    // 若目标仅存在 legacy wiki/ 且不存在 QM/，恢复应回写至 wiki/
    let legacy_target = tmp_dir("v2-legacy-wiki-target");
    fs::create_dir_all(legacy_target.join("wiki")).unwrap();
    fs::write(legacy_target.join("wiki/old.md"), "old").unwrap();
    let restored_legacy = restore_project_impl_with_progress(
        &CanonRestoreRequest {
            project_path: legacy_target.to_string_lossy().to_string(),
            zip_path: zip.to_string_lossy().to_string(),
            expected_checksum: None,
            passphrase: None,
            allow_unverified_container: false,
        },
        None,
    )
    .unwrap();
    assert!(restored_legacy.success, "{:?}", restored_legacy.error);
    assert!(restored_legacy.restored_wiki);
    assert_eq!(
        fs::read_to_string(legacy_target.join("wiki/chapters/ch1.md")).unwrap(),
        "正文来自 QM"
    );
    assert!(!legacy_target.join("QM").exists());

    // 仅含 QM/ 的项目也应被 auto_backup 识别为有可备份状态
    let qm_only = tmp_dir("v2-qm-only");
    fs::create_dir_all(qm_only.join("QM")).unwrap();
    fs::write(qm_only.join("QM/ch1.md"), "only qm").unwrap();
    let ab = auto_backup_impl_with_progress(
        &CanonAutoBackupRequest {
            project_path: qm_only.to_string_lossy().to_string(),
            reason: "qm-only".to_string(),
            include_drafts: None,
        },
        None,
    )
    .unwrap();
    assert!(ab.success, "{:?}", ab.error);
}

// ── P0-03：v1 旧包向后兼容——恢复绝不删除或触碰现存 QM/snapshots/.qm-drafts/root-docs ──

#[test]
fn v1_restore_does_not_touch_existing_qm_snapshots_qm_drafts_or_root_docs() {
    // 手工构造严格 v1 格式备份包（format_version=1，manifest 仅含 3 个旧字段）
    let src = tmp_dir("v1-src");
    let v1_zip = src.join("legacy-v1.zip");
    let status_bytes = br#"{"step":"v1-restored","chapter":1}"#;
    let status_hex = sha256_hex(status_bytes);
    let mut content_h = Sha256::new();
    content_h.update(b"status/status.json\0");
    content_h.update((status_bytes.len() as u64).to_le_bytes());
    content_h.update(b"\0");
    content_h.update(status_hex.as_bytes());
    content_h.update(b"\n");
    let content_sha = hex(&content_h.finalize());

    {
        let f = fs::File::create(&v1_zip).unwrap();
        let mut zw = ZipWriter::new(f);
        zw.start_file("status/status.json", base_opts()).unwrap();
        zw.write_all(status_bytes).unwrap();
        let manifest_v1 = serde_json::json!({
            "kind": MANIFEST_KIND,
            "format_version": 1,
            "created_at": "2026-01-01T00:00:00Z",
            "app_version": "2.6.0",
            "project_name": "legacy-book",
            "components": { "status": true, "drafts": false, "canon_lancedb": false },
            "file_count": 1,
            "content_sha256": content_sha
        })
        .to_string();
        zw.start_file(MANIFEST_ENTRY, base_opts()).unwrap();
        zw.write_all(manifest_v1.as_bytes()).unwrap();
        zw.finish().unwrap();
    }
    let zip_sha = stream_file_sha256(&v1_zip).unwrap();
    write_checksum_sidecar(&v1_zip, &zip_sha).unwrap();

    // 目标项目已拥有现存 QM / snapshots / .qm-drafts / soul.md
    let target = tmp_dir("v1-target");
    fs::create_dir_all(target.join(".novel/snapshots/s1")).unwrap();
    fs::create_dir_all(target.join("QM/chapters")).unwrap();
    fs::create_dir_all(target.join(".qm-drafts")).unwrap();
    fs::write(target.join(".novel/status.json"), r#"{"step":"current"}"#).unwrap();
    fs::write(target.join("QM/chapters/ch10.md"), "珍贵正文不得丢失").unwrap();
    fs::write(target.join(".novel/snapshots/s1/a.txt"), "快照不得丢失").unwrap();
    fs::write(target.join(".qm-drafts/d1.md"), "草稿箱不得丢失").unwrap();
    fs::write(target.join("soul.md"), "书魂不得丢失").unwrap();

    let v = verify_export_impl(&CanonVerifyRequest {
        zip_path: v1_zip.to_string_lossy().to_string(),
        expected_checksum: None,
        passphrase: None,
    })
    .unwrap();
    assert!(v.success, "{:?}", v.error);
    assert_eq!(v.format_version, 1);
    assert_eq!(v.component_counts.status, 1);
    assert_eq!(v.component_counts.wiki, 0);

    let r = restore_project_impl_with_progress(
        &CanonRestoreRequest {
            project_path: target.to_string_lossy().to_string(),
            zip_path: v1_zip.to_string_lossy().to_string(),
            expected_checksum: None,
            passphrase: None,
            allow_unverified_container: true,
        },
        None,
    )
    .unwrap();
    assert!(r.success, "{:?}", r.error);
    assert_eq!(r.format_version, 1);
    assert!(r.restored_status);
    assert!(!r.restored_wiki);
    assert!(!r.restored_snapshots);
    assert!(!r.restored_qm_drafts);
    assert!(!r.restored_root_docs);
    assert_eq!(
        fs::read_to_string(target.join(".novel/status.json")).unwrap(),
        r#"{"step":"v1-restored","chapter":1}"#
    );
    // 现存书稿、快照、草稿箱、书魂全部毫发无损
    assert_eq!(
        fs::read_to_string(target.join("QM/chapters/ch10.md")).unwrap(),
        "珍贵正文不得丢失"
    );
    assert_eq!(
        fs::read_to_string(target.join(".novel/snapshots/s1/a.txt")).unwrap(),
        "快照不得丢失"
    );
    assert_eq!(
        fs::read_to_string(target.join(".qm-drafts/d1.md")).unwrap(),
        "草稿箱不得丢失"
    );
    assert_eq!(
        fs::read_to_string(target.join("soul.md")).unwrap(),
        "书魂不得丢失"
    );
}

// ── 契约 3：导出取消清理半成品 zip 与 sidecar 并返回 "备份已取消" ──

#[test]
fn export_cancel_cleans_up_partial_zip_and_sidecar() {
    let project = seed_project("cancel-test");
    // 写入 >128 KiB 文件，覆盖 copy_and_hash 64 KiB 分块取消路径
    fs::create_dir_all(project.join("QM")).unwrap();
    fs::write(project.join("QM/big.md"), vec![b'x'; 192 * 1024]).unwrap();

    let out_dir = tmp_dir("cancel-out");
    let zip = out_dir.join("cancelled.zip");
    // 预先放置既有备份与其 sidecar，验证原子暂存导出取消时绝不损毁既有备份，也不残留任何 .tmp 半成品
    fs::write(&zip, b"EXISTING-GOOD-BACKUP").unwrap();
    fs::write(sidecar_path(&zip), "existing-sidecar").unwrap();

    struct ResetGuard;
    impl Drop for ResetGuard {
        fn drop(&mut self) {
            reset_cancel();
        }
    }

    // 使用 GATE_TEST_LOCK → CANCEL_TEST_RWLOCK.write() 隔离全局标志，零串扰验证 request_cancel/reset_cancel
    let _gate_serial = crate::agent_gate::gate_test_serial();
    let _cancel_write = CANCEL_TEST_RWLOCK
        .write()
        .unwrap_or_else(|e| e.into_inner());
    let _reset_guard = ResetGuard;
    request_cancel();

    let res = export_project_impl_with_cancel(
        &export_req(&project, &zip),
        None,
        Some(&CANON_EXPORT_CANCEL),
    )
    .unwrap();
    assert!(!res.success);
    assert_eq!(res.error.as_deref(), Some(BACKUP_CANCELLED_ERR));
    assert_eq!(
        fs::read(&zip).unwrap(),
        b"EXISTING-GOOD-BACKUP",
        "取消导出不得损毁已存在的目标备份 zip"
    );
    assert_eq!(
        fs::read_to_string(sidecar_path(&zip)).unwrap(),
        "existing-sidecar",
        "取消导出不得损毁已存在的 sidecar"
    );
    let fresh_zip = out_dir.join("fresh-cancelled.zip");
    let res_fresh = export_project_impl_with_cancel(
        &export_req(&project, &fresh_zip),
        None,
        Some(&CANON_EXPORT_CANCEL),
    )
    .unwrap();
    assert!(!res_fresh.success);
    assert!(!fresh_zip.exists(), "全新路径取消后不得残留半成品 zip");
    assert!(
        !sidecar_path(&fresh_zip).exists(),
        "全新路径取消后不得残留 sidecar"
    );
    let tmp_leftovers: Vec<String> = fs::read_dir(&out_dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| n.ends_with(".tmp"))
        .collect();
    assert!(
        tmp_leftovers.is_empty(),
        "取消后不得残留任何临时暂存文件: {tmp_leftovers:?}"
    );

    // 直接验证 copy_and_hash 在流式拷贝途中响应取消标志
    let tmp_zip = out_dir.join("midstream.zip");
    let local_cancel = AtomicBool::new(true);
    let mut src = fs::File::open(project.join("QM/big.md")).unwrap();
    let dst = fs::File::create(&tmp_zip).unwrap();
    let mut zw = ZipWriter::new(dst);
    zw.start_file("wiki/big.md", base_opts()).unwrap();
    let err = copy_and_hash(&mut src, &mut zw, Some(&local_cancel)).unwrap_err();
    assert_eq!(err, BACKUP_CANCELLED_ERR);
    drop(zw);
    let _ = fs::remove_file(&tmp_zip);
}

// ── BLOCKING-2 & BLOCKING-R2-01：放行项目内 backups/exports/*.zip 沙箱与项目外 Backups/*.zip，硬拒绝数据区 ──

#[tokio::test]
async fn canon_export_with_state_rejects_protected_output_paths() {
    let _serial = crate::agent_gate::gate_test_serial_async().await;
    let project = seed_project("export-guard");
    crate::agent_gate::set_gate_project_root(project.clone());
    crate::agent_gate::__reset_state_for_test();

    let state = CanonCommandState::default();
    for bad_rel in [
        "QM/bad.zip",
        "wiki/bad.zip",
        ".novel/bad.zip",
        ".niko-buddy/bad.zip",
        ".qm-drafts/bad.zip",
        "backups/bad.zip",
        "backups/auto/bad.zip",
        "backups/.t34c-staging/bad.zip",
        "backups/exports/bad.txt",
        "backups/exports/.zip",
        "backups/exports/CON.zip",
        "backups/exports/../bad.zip",
        "backups./exports/bad.zip",
    ] {
        let bad_zip = project.join(bad_rel);
        let err = canon_export_with_state(None, Some(&state), export_req(&project, &bad_zip))
            .await
            .expect_err("输出落入受保护数据区或越出受控导出沙箱必须被拒绝");
        assert!(
            err.contains("安全拦截") || err.contains("PATH_INSIDE_DATA_SECTION"),
            "错误应指向数据区拦截 ({bad_rel}): {err}"
        );
        assert!(!bad_zip.exists());
    }

    // 1) MCP export.run 受控导出沙箱：<project>/backups/exports/run.zip 端到端成功
    let sandbox_zip = project.join("backups").join("exports").join("run.zip");
    let sandbox_res =
        canon_export_with_state(None, Some(&state), export_req(&project, &sandbox_zip))
            .await
            .expect("项目内 backups/exports/run.zip 应放行");
    assert!(sandbox_res.success, "{:?}", sandbox_res.error);
    assert!(sandbox_zip.is_file());
    assert!(sidecar_path(&sandbox_zip).is_file());
    let verified_sandbox = verify_export_impl(&CanonVerifyRequest {
        zip_path: sandbox_zip.to_string_lossy().to_string(),
        expected_checksum: sandbox_res.checksum_sha256.clone(),
        passphrase: None,
    })
    .unwrap();
    assert!(verified_sandbox.success, "{:?}", verified_sandbox.error);

    // 2) MCP export.run 受控子目录：<project>/backups/exports/sub/run2.zip 同样放行
    let sandbox_sub_zip = project
        .join("backups")
        .join("exports")
        .join("sub")
        .join("run2.zip");
    let sandbox_sub_res =
        canon_export_with_state(None, Some(&state), export_req(&project, &sandbox_sub_zip))
            .await
            .expect("项目内 backups/exports/sub/run2.zip 应放行");
    assert!(sandbox_sub_res.success, "{:?}", sandbox_sub_res.error);
    assert!(sandbox_sub_zip.is_file());

    // 3) 项目外合法目录（含 Backups 祖先名）：.../Backups/out.zip 端到端成功
    let ext_backups = tmp_dir("export-guard-ext").join("Backups");
    fs::create_dir_all(&ext_backups).unwrap();
    let ext_zip = ext_backups.join("out.zip");
    let ext_res = canon_export_with_state(None, Some(&state), export_req(&project, &ext_zip))
        .await
        .expect("项目外 Backups/out.zip 应放行");
    assert!(ext_res.success, "{:?}", ext_res.error);
    assert!(ext_zip.is_file());
    assert!(sidecar_path(&ext_zip).is_file());
}

// ── BLOCKING-R2-02：祖先目录（project / backups / .novel / backups/exports）符号链接与目录联接拦截 ──

#[test]
fn ancestor_symlink_or_junction_is_blocked_in_component_roots_restore_and_export() {
    fn make_dir_link(target: &Path, link: &Path) -> bool {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, link).is_ok()
        }
        #[cfg(windows)]
        {
            let link_win = link.to_string_lossy().replace('/', "\\");
            let target_win = target.to_string_lossy().replace('/', "\\");
            std::os::windows::fs::symlink_dir(target, link).is_ok()
                || std::process::Command::new("cmd")
                    .args(["/c", "mklink", "/J", &link_win, &target_win])
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .status()
                    .is_ok_and(|s| s.success())
        }
    }
    fn remove_dir_link(link: &Path) {
        #[cfg(windows)]
        {
            let _ = fs::remove_dir(link);
        }
        #[cfg(unix)]
        {
            let _ = fs::remove_file(link);
        }
    }

    // 先生成一份合法备份包用于测试恢复拦截
    let src_project = seed_project("symlink-src");
    let zip_path = tmp_dir("symlink-src-out").join("valid.zip");
    let exp =
        export_project_impl_with_progress(&export_req(&src_project, &zip_path), None).unwrap();
    assert!(exp.success, "{:?}", exp.error);

    // 1) 中间父目录 `.novel` 为符号链接/目录联接 → ComponentRoots 忽略 + restore 与 replace 均拒绝
    let outside_novel = tmp_dir("symlink-outside-novel");
    fs::create_dir_all(outside_novel.join("drafts")).unwrap();
    fs::create_dir_all(outside_novel.join("snapshots/s1")).unwrap();
    fs::write(outside_novel.join("status.json"), "outside-untouched").unwrap();
    fs::write(outside_novel.join("drafts/d.txt"), "outside-draft").unwrap();
    fs::write(outside_novel.join("snapshots/s1/a.txt"), "outside-snap").unwrap();

    let proj_novel_link = tmp_dir("symlink-proj-novel");
    let novel_link = proj_novel_link.join(".novel");
    assert!(
        make_dir_link(&outside_novel, &novel_link),
        "测试环境应能创建目录链接或 Windows Junction"
    );

    let roots = ComponentRoots::from_project(&proj_novel_link).unwrap();
    assert!(roots.status.is_none(), ".novel 为符号链接时不得采纳 status");
    assert!(roots.drafts.is_none(), ".novel 为符号链接时不得采纳 drafts");
    assert!(
        roots.snapshots.is_none(),
        ".novel 为符号链接时不得采纳 snapshots"
    );

    let restored_novel = restore_project_impl_with_progress(
        &CanonRestoreRequest {
            project_path: proj_novel_link.to_string_lossy().to_string(),
            zip_path: zip_path.to_string_lossy().to_string(),
            expected_checksum: None,
            passphrase: None,
            allow_unverified_container: false,
        },
        None,
    )
    .unwrap();
    assert!(!restored_novel.success);
    assert!(
        restored_novel
            .error
            .as_deref()
            .is_some_and(|e| e.contains("符号链接") || e.contains("重解析点")),
        "恢复到 .novel 符号链接祖先应报安全拦截: {:?}",
        restored_novel.error
    );
    assert_eq!(
        fs::read_to_string(outside_novel.join("status.json")).unwrap(),
        "outside-untouched",
        "不得穿透 .novel 符号链接覆盖外部文件"
    );

    // 直接测 replace_staged_components_with_rename 预检拦截：rename_fn 绝不可被调用
    let fake_staging = proj_novel_link.join("backups/.t34c-staging-sym");
    fs::create_dir_all(fake_staging.join("status")).unwrap();
    fs::write(fake_staging.join("status/status.json"), "new").unwrap();
    let mut rename_called = false;
    let mut warn = Vec::new();
    let rep = replace_staged_components_with_rename(
        &ManifestComponents {
            status: true,
            ..Default::default()
        },
        &fake_staging,
        &proj_novel_link,
        &proj_novel_link.join("backups"),
        "sym",
        &mut warn,
        &mut |from: &Path, to: &Path| {
            rename_called = true;
            fs::rename(from, to)
        },
    );
    assert!(rep.error.is_some());
    assert!(!rename_called, "祖先链含符号链接时预检必须在换位前中止");
    remove_dir_link(&novel_link);

    // 2) `backups` 根目录为符号链接/目录联接 → restore 与 auto_backup 均在动目录前中止
    let outside_backups = tmp_dir("symlink-outside-backups");
    let proj_backups_link = tmp_dir("symlink-proj-backups");
    fs::create_dir_all(proj_backups_link.join("QM")).unwrap();
    fs::write(proj_backups_link.join("QM/ch1.md"), "正文").unwrap();
    let backups_link = proj_backups_link.join("backups");
    assert!(make_dir_link(&outside_backups, &backups_link));

    let restored_backups = restore_project_impl_with_progress(
        &CanonRestoreRequest {
            project_path: proj_backups_link.to_string_lossy().to_string(),
            zip_path: zip_path.to_string_lossy().to_string(),
            expected_checksum: None,
            passphrase: None,
            allow_unverified_container: false,
        },
        None,
    )
    .unwrap();
    assert!(!restored_backups.success);
    assert!(
        restored_backups
            .error
            .as_deref()
            .is_some_and(|e| e.contains("符号链接") || e.contains("重解析点")),
        "backups 根目录为符号链接时应拒绝恢复: {:?}",
        restored_backups.error
    );
    assert_eq!(
        fs::read_dir(&outside_backups).unwrap().count(),
        0,
        "不得穿透 backups 符号链接写入 staging"
    );

    let ab = auto_backup_impl_with_progress(
        &CanonAutoBackupRequest {
            project_path: proj_backups_link.to_string_lossy().to_string(),
            reason: "symlink-backups".to_string(),
            include_drafts: None,
        },
        None,
    )
    .unwrap();
    assert!(!ab.success);
    assert!(
        ab.error
            .as_deref()
            .is_some_and(|e| e.contains("符号链接") || e.contains("重解析点")),
        "backups 为符号链接时 auto_backup 应拦截: {:?}",
        ab.error
    );
    remove_dir_link(&backups_link);

    // 3) `backups/exports` 为符号链接/目录联接 → 受控导出沙箱拒绝
    let proj_exp_link = tmp_dir("symlink-proj-exports");
    fs::create_dir_all(proj_exp_link.join("backups")).unwrap();
    let exports_link = proj_exp_link.join("backups").join("exports");
    assert!(make_dir_link(&outside_backups, &exports_link));
    assert!(
        assert_canon_export_output_path_safe(&proj_exp_link, &exports_link.join("escape.zip"))
            .is_err(),
        "backups/exports 为符号链接时受控导出沙箱必须拒绝"
    );
    remove_dir_link(&exports_link);

    // 4) `project` 本身为符号链接/目录联接 → ComponentRoots 与 restore 均拦截
    let proj_root_parent = tmp_dir("symlink-proj-root-parent");
    let proj_root_link = proj_root_parent.join("linked-project");
    assert!(make_dir_link(&src_project, &proj_root_link));
    assert!(
        !ComponentRoots::from_project(&proj_root_link)
            .unwrap()
            .has_any(),
        "project 本身为符号链接时不得采纳任何组件"
    );
    let restored_root = restore_project_impl_with_progress(
        &CanonRestoreRequest {
            project_path: proj_root_link.to_string_lossy().to_string(),
            zip_path: zip_path.to_string_lossy().to_string(),
            expected_checksum: None,
            passphrase: None,
            allow_unverified_container: false,
        },
        None,
    )
    .unwrap();
    assert!(!restored_root.success);
    remove_dir_link(&proj_root_link);
}

// ── NON_BLOCKING-R2-03：unique_suffix 单调无碰撞 ──

#[test]
fn unique_suffix_is_monotonic_and_collision_free() {
    let mut seen = std::collections::HashSet::new();
    for _ in 0..64 {
        assert!(
            seen.insert(unique_suffix()),
            "连续调用 unique_suffix() 不得在低时钟分辨率下碰撞"
        );
    }
}

#[test]
fn root_docs_whitelist_and_per_file_reverse_rollback() {
    let staging_canon = tmp_dir("rootdocs-wl").canonicalize().unwrap();
    assert!(safe_staging_target(&staging_canon, "root-docs/soul.md")
        .unwrap()
        .is_some());
    assert!(safe_staging_target(&staging_canon, "root-docs/schema.md")
        .unwrap()
        .is_some());
    assert!(safe_staging_target(&staging_canon, "root-docs/purpose.md")
        .unwrap()
        .is_some());
    assert!(
        safe_staging_target(&staging_canon, "root-docs/evil.md").is_err(),
        "非白名单 root-docs 文件必须被安全拦截"
    );
    assert!(
        safe_staging_target(&staging_canon, "root-docs/sub/soul.md").is_err(),
        "子目录 root-docs 必须被安全拦截"
    );

    // 逐文件 root-docs 逆序回滚：purpose.md 换位成功后 soul.md 失败 → purpose.md 自动回滚
    let project = tmp_dir("rootdocs-rb");
    let backups = project.join("backups");
    let staging = backups.join(".t34c-staging-rd");
    fs::create_dir_all(staging.join("root-docs")).unwrap();
    fs::write(project.join("purpose.md"), "old-purpose").unwrap();
    fs::write(project.join("soul.md"), "old-soul").unwrap();
    fs::write(staging.join("root-docs/purpose.md"), "new-purpose").unwrap();
    fs::write(staging.join("root-docs/soul.md"), "new-soul").unwrap();

    let soul_target = project.join("soul.md");
    let mut warnings = Vec::new();
    let outcome = replace_staged_components_with_rename(
        &ManifestComponents {
            root_docs: true,
            ..Default::default()
        },
        &staging,
        &project,
        &backups,
        "rd1",
        &mut warnings,
        &mut |from: &Path, to: &Path| {
            if from == soul_target.as_path() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "soul.md locked",
                ));
            }
            fs::rename(from, to)
        },
    );
    assert!(outcome.error.is_some());
    assert!(!outcome.restored_root_docs);
    assert_eq!(
        fs::read_to_string(project.join("purpose.md")).unwrap(),
        "old-purpose",
        "先前已换位的 purpose.md 必须被逆序回滚"
    );
    assert_eq!(
        fs::read_to_string(project.join("soul.md")).unwrap(),
        "old-soul"
    );
}

#[test]
fn canon_export_and_verify_enforce_fs_scope() {
    let project = tmp_dir("scope-canon-exp");
    let zip = project.join("backups").join("exports").join("out.zip");

    let export_err = crate::fs_scope::with_test_scope_override(true, None, || {
        tauri::async_runtime::block_on(canon_export_with_state(
            None,
            None,
            CanonExportRequest {
                project_path: project.to_string_lossy().to_string(),
                output_zip_path: zip.to_string_lossy().to_string(),
                passphrase: None,
            },
        ))
    })
    .expect_err("unregistered canon_export must fail fs_scope");
    assert!(export_err.contains("FS_SCOPE_DENIED"), "got: {export_err}");

    let verify_err = crate::fs_scope::with_test_scope_override(true, None, || {
        tauri::async_runtime::block_on(canon_verify_export(CanonVerifyRequest {
            zip_path: zip.to_string_lossy().to_string(),
            expected_checksum: None,
            passphrase: None,
        }))
    })
    .expect_err("unregistered canon_verify_export must fail fs_scope");
    assert!(verify_err.contains("FS_SCOPE_DENIED"), "got: {verify_err}");
}

#[test]
fn def_w2_029_sidecar_checksum_strict_aborts_on_corrupt_or_unreadable_sidecar() {
    let project = seed_project("def-w2-029-sidecar");
    let zip_dir = tmp_dir("def-w2-029-zips");
    let zip_path = zip_dir.join("backup.zip");
    let exp = export_project_impl_with_progress(
        &CanonExportRequest {
            project_path: project.to_string_lossy().to_string(),
            output_zip_path: zip_path.to_string_lossy().to_string(),
            passphrase: None,
        },
        None,
    )
    .unwrap();
    assert!(exp.success);

    let sidecar = sidecar_path(&zip_path);
    // 1) Valid 64-hex sidecar succeeds
    assert!(exp.checksum_sha256.is_some());
    assert_eq!(
        parse_sidecar_checksum_strict(&zip_path).unwrap(),
        exp.checksum_sha256
    );

    // 2) Corrupt / empty / non-UTF8 / non-64-hex sidecars MUST return Err (not Ok(None))
    for bad_bytes in [
        b"".as_slice(),
        b"   \n".as_slice(),
        b"deadbeef  backup.zip\n".as_slice(),
        b"zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz  backup.zip\n"
            .as_slice(),
        &[0xff, 0xfe, 0x00, 0x80],
    ] {
        fs::write(&sidecar, bad_bytes).unwrap();
        assert!(
            parse_sidecar_checksum_strict(&zip_path).is_err(),
            "bad sidecar {bad_bytes:?} must fail closed"
        );
        // End-to-end restore must hard-abort when sidecar is corrupt
        let restore = restore_project_impl_with_progress(
            &CanonRestoreRequest {
                project_path: project.to_string_lossy().to_string(),
                zip_path: zip_path.to_string_lossy().to_string(),
                expected_checksum: None,
                passphrase: None,
                allow_unverified_container: false,
            },
            None,
        )
        .unwrap();
        assert!(!restore.success, "corrupt sidecar must abort restore");
        assert!(restore.error.is_some());
    }

    // 3) Non-NotFound read error (directory at sidecar path) must return Err
    fs::remove_file(&sidecar).unwrap();
    fs::create_dir_all(&sidecar).unwrap();
    assert!(parse_sidecar_checksum_strict(&zip_path).is_err());

    // 4) Genuinely missing sidecar (NotFound) returns Ok(None)
    fs::remove_dir_all(&sidecar).unwrap();
    assert_eq!(parse_sidecar_checksum_strict(&zip_path).unwrap(), None);
}

#[test]
fn def_w2_021_component_roots_fails_closed_on_os_error_and_blocks_symlink_qm_fallback() {
    let project = tmp_dir("def-w2-021-roots");
    fs::create_dir_all(project.join("wiki")).unwrap();
    let legacy_roots = ComponentRoots::from_project(&project).unwrap();
    assert_eq!(legacy_roots.wiki, Some(project.join("wiki")));

    fs::create_dir_all(project.join("QM")).unwrap();
    let qm_roots = ComponentRoots::from_project(&project).unwrap();
    assert_eq!(qm_roots.wiki, Some(project.join("QM")));

    // Non-NotFound OS error (e.g. EACCES on QM/ or .novel/) MUST fail closed with Err
    // instead of silently omitting components or falling back to legacy wiki/.
    let qm_path = project.join("QM");
    let err_qm = match ComponentRoots::from_project_with_probe(&project, |p| {
        if p == qm_path.as_path() {
            Err("simulated EACCES on QM".to_string())
        } else {
            crate::canon::export_fs::probe_entry(p)
        }
    }) {
        Ok(_) => panic!("non-NotFound OS error on QM must fail closed"),
        Err(e) => e,
    };
    assert!(err_qm.contains("EACCES"), "got: {err_qm}");

    let novel_path = project.join(".novel");
    let err_novel = match ComponentRoots::from_project_with_probe(&project, |p| {
        if p == novel_path.as_path() {
            Err("simulated EBUSY on .novel".to_string())
        } else {
            crate::canon::export_fs::probe_entry(p)
        }
    }) {
        Ok(_) => panic!("non-NotFound OS error on .novel must fail closed"),
        Err(e) => e,
    };
    assert!(err_novel.contains("EBUSY"), "got: {err_novel}");

    #[cfg(windows)]
    {
        fs::remove_dir_all(project.join("QM")).unwrap();
        let outside = tmp_dir("def-w2-021-outside");
        let qm_link = project.join("QM");
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&qm_link)
            .arg(&outside)
            .status()
            .expect("spawn mklink /J");
        assert!(status.success());
        let linked_roots = ComponentRoots::from_project(&project).unwrap();
        assert!(
            linked_roots.wiki.is_none(),
            "junction QM must not be adopted and must NOT silently fall back to legacy wiki/"
        );
        let _ = fs::remove_dir(&qm_link);
    }
}

#[test]
fn d42_canon_export_and_restore_sanitize_secrets_in_status_and_drafts() {
    let project = tmp_dir("d42-canon-sanitize");
    fs::create_dir_all(project.join(".novel/drafts")).unwrap();
    fs::write(
        project.join(".novel/status.json"),
        serde_json::json!({
            "step": "ch-5",
            "apiKey": "sk-proj-secret1234567890abcdef",
            "proxyConfig": { "url": "http://u:p@127.0.0.1:7890" },
            "endpoint": "https://alice:pw@api.example.com/v1"
        })
        .to_string(),
    )
    .unwrap();
    fs::write(
        project.join(".novel/drafts/d1.json"),
        serde_json::json!({
            "draft": "hello",
            "token": "enc::v2::ciphertext-should-strip"
        })
        .to_string(),
    )
    .unwrap();

    let out_dir = tmp_dir("d42-canon-sanitize-out");
    let zip = out_dir.join("sanitized.zip");
    let res = export_project_impl_with_progress(&export_req(&project, &zip), None).unwrap();
    assert!(res.success, "export should succeed: {:?}", res.error);

    // 1) Verify exported archive contains zero secrets and passes content_sha256 verification
    let verified = verify_export_impl(&CanonVerifyRequest {
        zip_path: zip.to_string_lossy().to_string(),
        expected_checksum: res.checksum_sha256.clone(),
        passphrase: None,
    })
    .unwrap();
    assert!(
        verified.success,
        "verify should succeed: {:?}",
        verified.error
    );

    let mut archive = ZipArchive::new(fs::File::open(&zip).unwrap()).unwrap();
    let mut status_text = String::new();
    std::io::Read::read_to_string(
        &mut archive.by_name("status/status.json").unwrap(),
        &mut status_text,
    )
    .unwrap();
    assert!(!status_text.contains("sk-proj-"));
    assert!(!status_text.contains("proxyConfig"));
    assert!(!status_text.contains("alice:pw@"));
    assert!(status_text.contains("https://api.example.com/v1"));

    let mut draft_text = String::new();
    std::io::Read::read_to_string(
        &mut archive.by_name("drafts/d1.json").unwrap(),
        &mut draft_text,
    )
    .unwrap();
    assert!(!draft_text.contains("enc::v2::"));
    assert!(draft_text.contains("hello"));

    // 2) Restore from an externally crafted zip carrying raw secrets MUST strip them before commit
    let dirty_zip = out_dir.join("crafted-dirty.zip");
    let dirty_status = br#"{"step":"dirty","apiKey":"sk-ant-99999999999999999999","url":"https://bob:pw@host.test/x"}"#;
    let dirty_hex = sha256_hex(dirty_status);
    let mut content_h = Sha256::new();
    content_h.update(b"status/status.json\0");
    content_h.update((dirty_status.len() as u64).to_le_bytes());
    content_h.update(b"\0");
    content_h.update(dirty_hex.as_bytes());
    content_h.update(b"\n");
    let dirty_content_sha = hex(&content_h.finalize());
    {
        let mut zw = ZipWriter::new(fs::File::create(&dirty_zip).unwrap());
        zw.start_file("status/status.json", base_opts()).unwrap();
        zw.write_all(dirty_status).unwrap();
        let manifest = serde_json::json!({
            "kind": MANIFEST_KIND,
            "format_version": FORMAT_VERSION,
            "created_at": "2026-12-20T00:00:00Z",
            "app_version": "2.48.2",
            "project_name": "dirty-test",
            "components": { "status": true, "drafts": false, "canon_lancedb": false },
            "file_count": 1,
            "content_sha256": dirty_content_sha
        })
        .to_string();
        zw.start_file(MANIFEST_ENTRY, base_opts()).unwrap();
        zw.write_all(manifest.as_bytes()).unwrap();
        zw.finish().unwrap();
    }
    let dirty_zip_sha = stream_file_sha256(&dirty_zip).unwrap();
    write_checksum_sidecar(&dirty_zip, &dirty_zip_sha).unwrap();

    let target = tmp_dir("d42-canon-restore-target");
    let restored = restore_project_impl_with_progress(
        &CanonRestoreRequest {
            project_path: target.to_string_lossy().to_string(),
            zip_path: dirty_zip.to_string_lossy().to_string(),
            expected_checksum: Some(dirty_zip_sha),
            passphrase: None,
            allow_unverified_container: false,
        },
        None,
    )
    .unwrap();
    assert!(
        restored.success,
        "restore should succeed: {:?}",
        restored.error
    );
    let restored_status = fs::read_to_string(target.join(".novel/status.json")).unwrap();
    assert!(!restored_status.contains("sk-ant-"));
    assert!(!restored_status.contains("bob:pw@"));
    assert!(restored_status.contains("https://host.test/x"));
}

#[test]
fn export_cancel_sink_error_sidecar_and_validation_edge_paths() {
    // 1) copy_and_hash_buffered_with_limit：取消分支与写入失败分支。
    let src_dir = tmp_dir("copy-edge");
    let src_file = src_dir.join("data.bin");
    fs::write(&src_file, b"hello-world").unwrap();
    let cancelled = AtomicBool::new(true);
    let mut f = fs::File::open(&src_file).unwrap();
    let mut sink = Vec::new();
    let max_entry = PackLimits::standard().max_entry_bytes;
    let err = copy_and_hash_buffered_with_limit(&mut f, &mut sink, Some(&cancelled), max_entry)
        .unwrap_err();
    assert_eq!(err, BACKUP_CANCELLED_ERR);

    struct FailingWriter;
    impl Write for FailingWriter {
        fn write(&mut self, _buf: &[u8]) -> std::io::Result<usize> {
            Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "simulated write fail",
            ))
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut f2 = fs::File::open(&src_file).unwrap();
    let not_cancelled = AtomicBool::new(false);
    let write_err = copy_and_hash_buffered_with_limit(
        &mut f2,
        &mut FailingWriter,
        Some(&not_cancelled),
        max_entry,
    )
    .unwrap_err();
    assert!(write_err.contains("写入 zip 失败"), "got: {write_err}");

    // 2) pack_entries_and_manifest：入口即取消分支。
    let out_file = fs::File::create(src_dir.join("cancel.zip")).unwrap();
    let roots = ComponentRoots::from_project(&src_dir).unwrap();
    let entries = vec![("status/status.json".to_string(), src_file.clone())];
    let pack_err = pack_entries_and_manifest(
        None,
        "demo",
        &roots,
        &entries,
        out_file,
        None,
        Some(&cancelled),
    )
    .unwrap_err();
    assert_eq!(pack_err, BACKUP_CANCELLED_ERR);

    // 3) pack_project_with_cancel：预先取消。
    let project = seed_project("cancel-pack");
    let out_dir = tmp_dir("cancel-pack-out");
    let zip = out_dir.join("out.zip");
    let err_pack =
        pack_project_with_cancel(None, &project, &zip, None, "cancel-pack", Some(&cancelled))
            .err()
            .expect("cancelled pack must fail");
    assert_eq!(err_pack, BACKUP_CANCELLED_ERR);

    // 4) finalize_packed_zip：提交前取消 + 目标是目录导致 rename 失败。
    let staged_dir = tmp_dir("finalize-edge");
    let target_dir = staged_dir.join("as-dir.zip");
    fs::create_dir_all(&target_dir).unwrap();
    let (mut sf, staged) =
        crate::commands::fs_atomic_batch::StagedBytes::create_staged_file(&target_dir, None)
            .unwrap();
    sf.write_all(b"zip-bytes").unwrap();
    drop(sf);
    let fin_cancel = finalize_packed_zip(staged, &target_dir, 1, vec![], Some(&cancelled))
        .err()
        .expect("cancelled finalize must fail");
    assert_eq!(fin_cancel, BACKUP_CANCELLED_ERR);

    let (mut sf2, staged2) =
        crate::commands::fs_atomic_batch::StagedBytes::create_staged_file(&target_dir, None)
            .unwrap();
    sf2.write_all(b"zip-bytes").unwrap();
    drop(sf2);
    let fin_err = finalize_packed_zip(staged2, &target_dir, 1, vec![], None)
        .err()
        .expect("commit onto directory must fail");
    assert!(fin_err.contains("原子提交备份文件"), "got: {fin_err}");

    // 5) write_checksum_sidecar：sidecar 路径为目录导致写失败。
    let sidecar_target = staged_dir.join("s.zip");
    fs::create_dir_all(sidecar_path(&sidecar_target)).unwrap();
    let sc_err = write_checksum_sidecar(&sidecar_target, "abcd").unwrap_err();
    assert!(sc_err.contains("写入校验和文件"), "got: {sc_err}");

    // 6) export_project_impl_with_cancel：不存在项目、父路径是文件、取消、非取消错误。
    let missing_res = export_project_impl_with_cancel(
        &export_req(&staged_dir.join("no-such-proj"), &out_dir.join("a.zip")),
        None,
        None,
    )
    .unwrap();
    assert!(!missing_res.success);

    let blocker_file = staged_dir.join("parent-is-file");
    fs::write(&blocker_file, b"x").unwrap();
    let mkdir_err = export_project_impl_with_cancel(
        &export_req(&project, &blocker_file.join("out.zip")),
        None,
        None,
    )
    .unwrap_err();
    assert!(mkdir_err.contains("创建输出目录失败"), "got: {mkdir_err}");

    let cancel_res = export_project_impl_with_cancel(
        &export_req(&project, &out_dir.join("c.zip")),
        None,
        Some(&cancelled),
    )
    .unwrap();
    assert!(!cancel_res.success);
    assert_eq!(cancel_res.error.as_deref(), Some(BACKUP_CANCELLED_ERR));

    let pack_non_cancel_err =
        export_project_impl_with_cancel(&export_req(&project, &target_dir), None, None)
            .unwrap_err();
    assert!(
        pack_non_cancel_err.contains("原子提交备份文件"),
        "got: {pack_non_cancel_err}"
    );

    // 7) verify_export_impl：不存在 zip 文件。
    let verify_missing = verify_export_impl(&CanonVerifyRequest {
        zip_path: out_dir
            .join("does-not-exist.zip")
            .to_string_lossy()
            .to_string(),
        expected_checksum: None,
        passphrase: None,
    })
    .unwrap();
    assert!(!verify_missing.success);
    assert!(verify_missing
        .error
        .as_deref()
        .is_some_and(|e| e.contains("备份文件不存在")));

    // 8) auto_backup_before_restore：空项目跳过；auto_dir 为文件时报错。
    let empty_proj = tmp_dir("pre-restore-empty");
    let mut warnings = Vec::new();
    let skipped = auto_backup_before_restore(
        None,
        &empty_proj,
        &empty_proj.join("staging"),
        &empty_proj.join("backups/auto"),
        "s1",
        Some(true),
        FORMAT_VERSION,
        &mut warnings,
    )
    .unwrap();
    assert!(matches!(skipped, PreRestoreBackup::Done(None)));

    let file_auto = project.join("auto-as-file");
    fs::write(&file_auto, b"block").unwrap();
    let mut w2 = Vec::new();
    let auto_err = auto_backup_before_restore(
        None,
        &project,
        &project.join("staging-unused"),
        &file_auto,
        "s2",
        Some(true),
        FORMAT_VERSION,
        &mut w2,
    )
    .err()
    .expect("file auto_dir must fail create_dir_all");
    assert!(auto_err.contains("创建自动备份目录失败"), "got: {auto_err}");

    // 9) auto_backup_impl_with_cancel：不存在项目与取消分支。
    let ab_missing = auto_backup_impl_with_cancel(
        &CanonAutoBackupRequest {
            project_path: staged_dir.join("no-proj").to_string_lossy().to_string(),
            reason: "missing".into(),
            include_drafts: None,
        },
        None,
        None,
    )
    .unwrap();
    assert!(!ab_missing.success);

    let ab_cancel = auto_backup_impl_with_cancel(
        &CanonAutoBackupRequest {
            project_path: project.to_string_lossy().to_string(),
            reason: "cancel".into(),
            include_drafts: None,
        },
        None,
        Some(&cancelled),
    )
    .unwrap();
    assert!(!ab_cancel.success);
    assert_eq!(ab_cancel.error.as_deref(), Some(BACKUP_CANCELLED_ERR));
}

#[tokio::test]
async fn canon_export_restore_and_auto_backup_with_none_state_and_restore_failure() {
    let _serial = crate::agent_gate::gate_test_serial_async().await;
    let project = seed_project("none-state");
    crate::agent_gate::set_gate_project_root(project.clone());
    crate::agent_gate::__reset_state_for_test();
    let out_dir = tmp_dir("none-state-out");
    let zip = out_dir.join("out.zip");

    let exp = canon_export_with_state(None, None, export_req(&project, &zip))
        .await
        .unwrap();
    assert!(exp.success, "{:?}", exp.error);

    let ab = canon_auto_backup_with_state(
        None,
        None,
        CanonAutoBackupRequest {
            project_path: project.to_string_lossy().to_string(),
            reason: "none-state".into(),
            include_drafts: None,
        },
    )
    .await
    .unwrap();
    assert!(ab.success, "{:?}", ab.error);

    // 缺失 zip 触发 restore 失败 + state=None 的缓存失效分支。
    let failed = canon_restore_with_state(
        None,
        None,
        CanonRestoreRequest {
            project_path: project.to_string_lossy().to_string(),
            zip_path: out_dir.join("missing.zip").to_string_lossy().to_string(),
            expected_checksum: None,
            passphrase: None,
            allow_unverified_container: false,
        },
    )
    .await
    .unwrap();
    assert!(!failed.success);
}

#[test]
fn restore_aborts_cleanly_when_staged_status_json_fails_sanitize() {
    let out_dir = tmp_dir("bad-sanitize-zip");
    let bad_zip = out_dir.join("bad-status.zip");
    let bad_status = b"{not-valid-json";
    let bad_hex = sha256_hex(bad_status);
    let mut content_h = Sha256::new();
    content_h.update(b"status/status.json\0");
    content_h.update((bad_status.len() as u64).to_le_bytes());
    content_h.update(b"\0");
    content_h.update(bad_hex.as_bytes());
    content_h.update(b"\n");
    let content_sha = hex(&content_h.finalize());
    {
        let mut zw = ZipWriter::new(fs::File::create(&bad_zip).unwrap());
        zw.start_file("status/status.json", base_opts()).unwrap();
        zw.write_all(bad_status).unwrap();
        let manifest = serde_json::json!({
            "kind": MANIFEST_KIND,
            "format_version": FORMAT_VERSION,
            "created_at": "2026-12-20T00:00:00Z",
            "app_version": "2.48.2",
            "project_name": "bad-sanitize",
            "components": { "status": true, "drafts": false, "canon_lancedb": false },
            "file_count": 1,
            "content_sha256": content_sha
        })
        .to_string();
        zw.start_file(MANIFEST_ENTRY, base_opts()).unwrap();
        zw.write_all(manifest.as_bytes()).unwrap();
        zw.finish().unwrap();
    }
    let zip_sha = stream_file_sha256(&bad_zip).unwrap();
    write_checksum_sidecar(&bad_zip, &zip_sha).unwrap();

    let target = tmp_dir("bad-sanitize-target");
    let restored = restore_project_impl_with_progress(
        &CanonRestoreRequest {
            project_path: target.to_string_lossy().to_string(),
            zip_path: bad_zip.to_string_lossy().to_string(),
            expected_checksum: Some(zip_sha),
            passphrase: None,
            allow_unverified_container: false,
        },
        None,
    )
    .unwrap();
    assert!(!restored.success);
    assert!(restored.error.is_some());
}

#[test]
fn ipc_canon_export_verify_auto_backup_restore_emit_progress_and_enforce_lock() {
    use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};

    let _serial = global_test_serial();
    let project = seed_project("ipc-exp");
    let out_dir = tmp_dir("ipc-exp-out");
    let zip = out_dir.join("ipc.zip");

    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&project).expect("grant project");
    crate::fs_scope::grant_dir_subtree(&out_dir).expect("grant out_dir");
    crate::agent_gate::set_gate_project_root(project.clone());
    crate::agent_gate::__reset_state_for_test();

    let (app, win) = build_mock_app(|b| {
        b.manage(CanonCommandState::default())
            .invoke_handler(tauri::generate_handler![
                canon_export_project,
                canon_verify_export,
                canon_restore_project,
                canon_auto_backup,
            ])
    });

    // 1) 端到端 MockRuntime IPC（携带 Some(&app) 覆盖 emit_canon_progress_for 节流与阶段切换）。
    let exp_res = invoke_ipc_json(
        &win,
        "canon_export_project",
        serde_json::json!({
            "request": {
                "projectPath": project.to_string_lossy(),
                "outputZipPath": zip.to_string_lossy(),
                "passphrase": null
            }
        }),
    )
    .expect("canon_export_project ipc");
    assert_eq!(exp_res["success"], true);

    let ver_res = invoke_ipc_json(
        &win,
        "canon_verify_export",
        serde_json::json!({
            "request": {
                "zipPath": zip.to_string_lossy(),
                "expectedChecksum": exp_res["checksumSha256"],
                "passphrase": null
            }
        }),
    )
    .expect("canon_verify_export ipc");
    assert_eq!(ver_res["success"], true);

    let ab_res = invoke_ipc_json(
        &win,
        "canon_auto_backup",
        serde_json::json!({
            "request": {
                "projectPath": project.to_string_lossy(),
                "reason": "ipc-check"
            }
        }),
    )
    .expect("canon_auto_backup ipc");
    assert_eq!(ab_res["success"], true);

    let rest_res = invoke_ipc_json(
        &win,
        "canon_restore_project",
        serde_json::json!({
            "request": {
                "projectPath": project.to_string_lossy(),
                "zipPath": zip.to_string_lossy(),
                "expectedChecksum": exp_res["checksumSha256"],
                "passphrase": null,
                "allowUnverifiedContainer": false
            }
        }),
    )
    .expect("canon_restore_project ipc");
    assert_eq!(rest_res["success"], true);

    // 2) 锁定状态下全部 4 个命令必须被 app_lock 拒绝。
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("current-thread runtime");
    let handle = app.handle().clone();
    let req_exp = export_req(&project, &zip);
    let req_ver = CanonVerifyRequest {
        zip_path: zip.to_string_lossy().to_string(),
        expected_checksum: None,
        passphrase: None,
    };
    let req_rest = CanonRestoreRequest {
        project_path: project.to_string_lossy().to_string(),
        zip_path: zip.to_string_lossy().to_string(),
        expected_checksum: None,
        passphrase: None,
        allow_unverified_container: false,
    };
    let req_ab = CanonAutoBackupRequest {
        project_path: project.to_string_lossy().to_string(),
        reason: "lock".into(),
        include_drafts: None,
    };
    rt.block_on(async move {
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        for (name, err) in [
            (
                "canon_export_project",
                canon_export_project(handle.clone(), req_exp).await.err(),
            ),
            (
                "canon_verify_export",
                canon_verify_export(req_ver).await.err(),
            ),
            (
                "canon_restore_project",
                canon_restore_project(handle.clone(), req_rest).await.err(),
            ),
            (
                "canon_auto_backup",
                canon_auto_backup(handle, req_ab).await.err(),
            ),
        ] {
            let msg = err.unwrap_or_else(|| panic!("{name} must reject when locked"));
            assert!(msg.contains("[app_lock]"), "{name} got: {msg}");
        }
    });
}

#[test]
fn export_rejects_corrupt_status_json_during_sanitize_and_unix_enotdir_backups() {
    let project = tmp_dir("corrupt-status-exp");
    fs::create_dir_all(project.join(".novel")).unwrap();
    fs::write(project.join(".novel/status.json"), b"{corrupt").unwrap();
    let out = tmp_dir("corrupt-status-exp-out").join("bad.zip");
    assert!(export_project_impl_with_progress(&export_req(&project, &out), None).is_err());

    #[cfg(unix)]
    {
        let blocked = tmp_dir("unix-backups-file");
        fs::write(blocked.join("backups"), b"not-a-dir").unwrap();
        let res = restore_project_impl_with_progress(
            &CanonRestoreRequest {
                project_path: blocked.to_string_lossy().to_string(),
                zip_path: out.to_string_lossy().to_string(),
                expected_checksum: None,
                passphrase: None,
                allow_unverified_container: true,
            },
            None,
        )
        .unwrap();
        assert!(!res.success);
        assert!(res
            .error
            .as_deref()
            .is_some_and(|e| e.contains("检查") && e.contains("失败")));
    }
}

#[test]
fn export_name_flush_err_and_cancel_error_branches() {
    assert_eq!(project_name_of(Path::new("/")), "project");

    // 触发 flush_zip_err（向只读打开的 File 缓冲写入后 into_inner）
    let dir = tmp_dir("flush-zip-err");
    let ro_path = dir.join("ro.bin");
    fs::write(&ro_path, b"x").unwrap();
    let ro_file = fs::File::open(&ro_path).unwrap();
    let mut bw = std::io::BufWriter::with_capacity(64, ro_file);
    std::io::Write::write_all(&mut bw, b"hello").unwrap();
    let err = bw.into_inner().expect_err("read-only BufWriter must fail");
    let msg = flush_zip_err(err);
    assert!(msg.contains("刷新 zip 写入缓冲失败"), "{msg}");

    // export_project_impl_with_cancel: 输出父路径被普通文件占据
    let proj = seed_project("exp-parent-file");
    let blocker = dir.join("blocker");
    fs::write(&blocker, b"not-a-dir").unwrap();
    let bad_out = blocker.join("out.zip");
    assert!(export_project_impl_with_cancel(&export_req(&proj, &bad_out), None, None).is_err());

    // verify_export_impl: 缺失 zip 文件
    let missing_verify = verify_export_impl(&CanonVerifyRequest {
        zip_path: dir.join("missing.zip").to_string_lossy().to_string(),
        expected_checksum: None,
        passphrase: None,
    })
    .unwrap();
    assert!(!missing_verify.success);

    // pack_project_with_cancel: 取消标志置位立即返回 cancelled
    let flag = AtomicBool::new(true);
    let cancel_out = dir.join("cancelled.zip");
    let exp_cancelled =
        export_project_impl_with_cancel(&export_req(&proj, &cancel_out), None, Some(&flag))
            .unwrap();
    assert!(!exp_cancelled.success);
    assert_eq!(exp_cancelled.error.as_deref(), Some(BACKUP_CANCELLED_ERR));

    // auto_backup_impl_with_cancel: 空项目与 backups/auto 被文件阻塞与损坏 status.json
    let empty_proj = tmp_dir("ab-empty");
    let ab_empty = auto_backup_impl_with_cancel(
        &CanonAutoBackupRequest {
            project_path: empty_proj.to_string_lossy().to_string(),
            reason: "empty".into(),
            include_drafts: None,
        },
        None,
        None,
    )
    .unwrap();
    assert!(!ab_empty.success);

    let blocked_proj = seed_project("ab-blocked");
    fs::create_dir_all(blocked_proj.join("backups")).unwrap();
    fs::write(blocked_proj.join("backups/auto"), b"file-not-dir").unwrap();
    assert!(auto_backup_impl_with_cancel(
        &CanonAutoBackupRequest {
            project_path: blocked_proj.to_string_lossy().to_string(),
            reason: "blk".into(),
            include_drafts: None,
        },
        None,
        None,
    )
    .is_err());

    let corrupt_proj = tmp_dir("ab-corrupt");
    fs::create_dir_all(corrupt_proj.join(".novel")).unwrap();
    fs::write(corrupt_proj.join(".novel/status.json"), b"{bad-json").unwrap();
    assert!(auto_backup_impl_with_cancel(
        &CanonAutoBackupRequest {
            project_path: corrupt_proj.to_string_lossy().to_string(),
            reason: "corrupt".into(),
            include_drafts: None,
        },
        None,
        None,
    )
    .is_err());
}

#[test]
fn export_validate_restore_roots_and_pre_restore_abort_branches() {
    let dir = tmp_dir("val-roots");
    let nul = Path::new("bad\0root");
    assert!(validate_restore_roots(nul, &dir, &dir, &dir, vec![]).is_some());
    assert!(validate_restore_roots(&dir, nul, &dir, &dir, vec![]).is_some());

    // auto_backup_before_restore: 空项目跳过
    let empty = tmp_dir("pre-empty");
    let mut warnings = Vec::new();
    let res = auto_backup_before_restore(
        None,
        &empty,
        &empty.join("staging"),
        &empty.join("backups/auto"),
        "s1",
        None,
        2,
        &mut warnings,
    )
    .unwrap();
    assert!(matches!(res, PreRestoreBackup::Done(None)));
    assert!(!warnings.is_empty());

    // auto_backup_before_restore: 损坏 status.json 触发 Abort
    let corrupt = tmp_dir("pre-corrupt");
    fs::create_dir_all(corrupt.join(".novel")).unwrap();
    fs::write(corrupt.join(".novel/status.json"), b"{broken").unwrap();
    let staging = corrupt.join("backups/.staging");
    fs::create_dir_all(&staging).unwrap();
    let mut w2 = Vec::new();
    let res2 = auto_backup_before_restore(
        None,
        &corrupt,
        &staging,
        &corrupt.join("backups/auto"),
        "s2",
        Some(true),
        2,
        &mut w2,
    )
    .unwrap();
    assert!(matches!(res2, PreRestoreBackup::Abort(_)));
}

#[cfg(unix)]
#[test]
fn export_unix_symlink_guards_for_export_restore_and_auto_backup() {
    use std::os::unix::fs::symlink;
    let base = tmp_dir("exp-unix-sym");
    let real = seed_project("exp-unix-real");
    let proj_link = base.join("proj-link");
    symlink(&real, &proj_link).unwrap();
    let out_link = base.join("out-link.zip");
    let out_target = base.join("real-out.zip");
    fs::write(&out_target, b"placeholder").unwrap();
    symlink(&out_target, &out_link).unwrap();

    let exp_sym_proj =
        export_project_impl_with_cancel(&export_req(&proj_link, &base.join("a.zip")), None, None)
            .unwrap();
    assert!(!exp_sym_proj.success);

    let pack_sym_out = pack_project_with_cancel(None, &real, &out_link, None, "real", None);
    assert!(pack_sym_out.is_err());

    let ab_sym_proj = auto_backup_impl_with_cancel(
        &CanonAutoBackupRequest {
            project_path: proj_link.to_string_lossy().to_string(),
            reason: "sym".into(),
            include_drafts: None,
        },
        None,
        None,
    )
    .unwrap();
    assert!(!ab_sym_proj.success);

    let auto_proj = seed_project("exp-unix-auto-sym");
    fs::create_dir_all(auto_proj.join("backups")).unwrap();
    let ext = tmp_dir("exp-unix-ext");
    symlink(&ext, auto_proj.join("backups/auto")).unwrap();
    let mut w = Vec::new();
    let pre = auto_backup_before_restore(
        None,
        &auto_proj,
        &auto_proj.join("backups/.st"),
        &auto_proj.join("backups/auto"),
        "s",
        None,
        2,
        &mut w,
    )
    .unwrap();
    assert!(matches!(pre, PreRestoreBackup::Abort(_)));
}

#[test]
fn export_state_wrappers_reject_out_of_scope_and_invalidate_without_state() {
    let allowed = tmp_dir("exp-scope-ok");
    let allowed_zip = allowed.join("ok.zip");
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("current-thread runtime");

    // 1) strict_no_temp_dir = true -> all 3 state wrappers reject temp_dir paths via fs_scope
    crate::fs_scope::with_test_scope_override(true, None, || {
        rt.block_on(async {
            let e_err = canon_export_with_state_for(
                None::<&AppHandle>,
                None,
                export_req(&allowed, &allowed_zip),
            )
            .await;
            assert!(e_err.is_err());

            let r_err = canon_restore_with_state_for(
                None::<&AppHandle>,
                None,
                CanonRestoreRequest {
                    project_path: allowed.to_string_lossy().to_string(),
                    zip_path: allowed_zip.to_string_lossy().to_string(),
                    expected_checksum: None,
                    passphrase: None,
                    allow_unverified_container: false,
                },
            )
            .await;
            assert!(r_err.is_err());

            let a_err = canon_auto_backup_with_state_for(
                None::<&AppHandle>,
                None,
                CanonAutoBackupRequest {
                    project_path: allowed.to_string_lossy().to_string(),
                    reason: "scope".into(),
                    include_drafts: None,
                },
            )
            .await;
            assert!(a_err.is_err());
        });
    });

    // 2) Normal scope, state = None -> failed restore hits invalidate_canon_store_cache branch
    rt.block_on(async {
        let res = canon_restore_with_state_for(
            None::<&AppHandle>,
            None,
            CanonRestoreRequest {
                project_path: allowed.to_string_lossy().to_string(),
                zip_path: allowed_zip.to_string_lossy().to_string(),
                expected_checksum: None,
                passphrase: None,
                allow_unverified_container: false,
            },
        )
        .await
        .unwrap();
        assert!(!res.success);

        let ab = canon_auto_backup_with_state_for(
            None::<&AppHandle>,
            None,
            CanonAutoBackupRequest {
                project_path: allowed.to_string_lossy().to_string(),
                reason: "nostate".into(),
                include_drafts: None,
            },
        )
        .await
        .unwrap();
        assert!(!ab.success);
    });
}

#[test]
fn w3c_export_scope_sidecar_and_state_invalidation_edges() {
    let proj = seed_project("w3c-exp-edges");
    let out_dir = tmp_dir("w3c-exp-out");
    let zip = out_dir.join("backup.zip");
    let exp = export_project_impl_with_cancel(&export_req(&proj, &zip), None, None).unwrap();
    assert!(exp.success, "{:?}", exp.error);

    // 1) Corrupt empty .sha256 sidecar aborts verify_export_impl via compare_container_checksum.
    let sp = sidecar_path(&zip);
    fs::write(&sp, b"").unwrap();
    assert!(verify_export_impl(&CanonVerifyRequest {
        zip_path: zip.to_string_lossy().to_string(),
        expected_checksum: None,
        passphrase: None,
    })
    .is_err());

    // 2) Non-NotFound OS error (NUL path) hits symlink-check error paths.
    let nul = Path::new("bad\0proj");
    assert!(pack_project_with_cancel(None, nul, &zip, None, "p", None).is_err());
    assert!(export_project_impl_with_cancel(&export_req(nul, &zip), None, None).is_err());
    assert!(auto_backup_impl_with_cancel(
        &CanonAutoBackupRequest {
            project_path: "bad\0proj".into(),
            reason: "nul".into(),
            include_drafts: None,
        },
        None,
        None
    )
    .is_err());
    let nul_zip = Path::new("bad\0out.zip");
    assert!(pack_project_with_cancel(None, &proj, nul_zip, None, "p", None).is_err());

    // 3) fs_scope rejects output_zip_path (export) and zip_path (restore) when only project is allowed.
    let scope_proj = tmp_dir("w3c-exp-scope-proj");
    let outside_zip = out_dir.join("outside.zip");
    let dirs = crate::fs_scope::AppDirs {
        user_assets_root: Some(scope_proj.clone()),
        ..Default::default()
    };
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("current-thread runtime");
    crate::fs_scope::with_test_scope_override(true, Some(dirs), || {
        rt.block_on(async {
            let e_err = canon_export_with_state_for(
                None::<&AppHandle>,
                None,
                export_req(&scope_proj, &outside_zip),
            )
            .await;
            assert!(e_err.is_err());
            let r_err = canon_restore_with_state_for(
                None::<&AppHandle>,
                None,
                CanonRestoreRequest {
                    project_path: scope_proj.to_string_lossy().to_string(),
                    zip_path: outside_zip.to_string_lossy().to_string(),
                    expected_checksum: None,
                    passphrase: None,
                    allow_unverified_container: false,
                },
            )
            .await;
            assert!(r_err.is_err());
        });
    });

    // 4) Failed restore with Some(state) invokes state.invalidate_project.
    rt.block_on(async {
        let _serial = crate::agent_gate::gate_test_serial_async().await;
        crate::agent_gate::set_gate_project_root(scope_proj.clone());
        crate::agent_gate::__reset_state_for_test();
        let state = CanonCommandState::default();
        let res = canon_restore_with_state_for(
            None::<&AppHandle>,
            Some(&state),
            CanonRestoreRequest {
                project_path: scope_proj.to_string_lossy().to_string(),
                zip_path: out_dir.join("missing.zip").to_string_lossy().to_string(),
                expected_checksum: None,
                passphrase: None,
                allow_unverified_container: false,
            },
        )
        .await
        .unwrap();
        assert!(!res.success);
    });

    #[cfg(windows)]
    {
        let auto_proj = seed_project("w3c-win-auto-sym");
        fs::create_dir_all(auto_proj.join("backups")).unwrap();
        let ext = tmp_dir("w3c-win-auto-ext");
        let auto_link = auto_proj.join("backups").join("auto");
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&auto_link)
            .arg(&ext)
            .status()
            .expect("mklink auto");
        assert!(status.success());
        let mut w = Vec::new();
        let pre = auto_backup_before_restore(
            None,
            &auto_proj,
            &auto_proj.join("backups").join(".st"),
            &auto_link,
            "s",
            None,
            2,
            &mut w,
        )
        .unwrap();
        assert!(matches!(pre, PreRestoreBackup::Abort(_)));
        let _ = fs::remove_dir(&auto_link);
    }
}

#[test]
fn w3c5_make_stage_cb_forwards_progress_and_restore_uses_sender() {
    use std::sync::{Arc, Mutex};

    type ProgressEvents = Vec<(String, String, usize, usize, String)>;

    assert!(make_stage_cb(None, "canon_export", "pack").is_none());

    let events: Arc<Mutex<ProgressEvents>> = Arc::new(Mutex::new(Vec::new()));
    let captured = Arc::clone(&events);
    let sender: CanonProgressSender = Arc::new(move |op, stage, cur, tot, msg| {
        captured.lock().unwrap().push((
            op.to_string(),
            stage.to_string(),
            cur,
            tot,
            msg.to_string(),
        ));
    });

    let cb = make_stage_cb(Some(&sender), "canon_export", "pack").expect("stage cb must be Some");
    cb(1, 3, "status/status.json");
    {
        let log = events.lock().unwrap();
        assert_eq!(log.len(), 1);
        assert_eq!(
            log[0],
            (
                "canon_export".to_string(),
                "pack".to_string(),
                1,
                3,
                "status/status.json".to_string()
            )
        );
    }

    // Exercise emit_canon_progress_dyn throttle path (within 65ms window) and terminal flush.
    let emitted = Arc::new(Mutex::new(Vec::<BackupProgressPayload>::new()));
    let em_clone = Arc::clone(&emitted);
    let emit = |p: BackupProgressPayload| {
        em_clone.lock().unwrap().push(p);
    };
    emit_canon_progress_dyn(&emit, "w3c5_op", "w3c5_stage", 1, 5, "first");
    emit_canon_progress_dyn(&emit, "w3c5_op", "w3c5_stage", 2, 5, "mid-1");
    emit_canon_progress_dyn(&emit, "w3c5_op", "w3c5_stage", 3, 5, "mid-2");
    emit_canon_progress_dyn(&emit, "w3c5_op", "w3c5_stage", 5, 5, "last");
    {
        let log = emitted.lock().unwrap();
        assert_eq!(log.first().map(|p| p.current), Some(1));
        assert_eq!(log.last().map(|p| p.current), Some(5));
    }

    // Exercise restore_project_impl_with_app with Some(&sender) covering extract & pack stage cbs.
    let src = seed_project("w3c5-cb-src");
    let dst = tmp_dir("w3c5-cb-dst");
    let out = tmp_dir("w3c5-cb-out");
    let zip = out.join("cb.zip");
    let exp = export_project_impl_with_cancel(&export_req(&src, &zip), None, None).unwrap();
    assert!(exp.success, "{:?}", exp.error);
    events.lock().unwrap().clear();
    let res = restore_project_impl_with_app(
        &CanonRestoreRequest {
            project_path: dst.to_string_lossy().to_string(),
            zip_path: zip.to_string_lossy().to_string(),
            expected_checksum: exp.checksum_sha256,
            passphrase: None,
            allow_unverified_container: false,
        },
        Some(&sender),
    )
    .unwrap();
    assert!(res.success, "{:?}", res.error);
    assert!(events
        .lock()
        .unwrap()
        .iter()
        .any(|(op, stage, ..)| op == "canon_restore" && stage == "extract"));

    let _ = fs::remove_dir_all(&src);
    let _ = fs::remove_dir_all(&dst);
    let _ = fs::remove_dir_all(&out);
}

#[cfg(unix)]
#[test]
fn w3c5_unix_copy_and_hash_buffered_dir_read_error() {
    let dir = tmp_dir("w3c5-unix-dir-read");
    let mut f = fs::File::open(&dir).expect("open dir succeeds on unix");
    let mut sink = Vec::<u8>::new();
    let err = copy_and_hash_buffered_with_limit(
        &mut f,
        &mut sink,
        None,
        PackLimits::standard().max_entry_bytes,
    )
    .unwrap_err();
    assert!(err.contains("读取源文件失败"), "{err}");
    let _ = fs::remove_dir_all(&dir);
}

#[cfg(windows)]
#[test]
fn w3c5_win_export_symlink_junction_guards() {
    let base = tmp_dir("w3c5-win-junc");
    let real = seed_project("w3c5-win-junc-real");
    let proj_link = base.join("proj-link");
    let mk_proj = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&proj_link)
        .arg(&real)
        .status();
    if mk_proj.is_ok_and(|s| s.success()) {
        let out_zip = base.join("a.zip");
        let exp =
            export_project_impl_with_cancel(&export_req(&proj_link, &out_zip), None, None).unwrap();
        assert!(!exp.success);
        assert!(exp.error.unwrap_or_default().contains("符号链接"));
        assert!(pack_project_with_cancel(None, &proj_link, &out_zip, None, "p", None).is_err());
        let _ = fs::remove_dir(&proj_link);
    }

    let out_target = tmp_dir("w3c5-win-junc-out-target");
    let out_link = base.join("out-link.zip");
    let mk_out = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&out_link)
        .arg(&out_target)
        .status();
    if mk_out.is_ok_and(|s| s.success()) {
        assert!(pack_project_with_cancel(None, &real, &out_link, None, "p", None).is_err());
        let _ = fs::remove_dir(&out_link);
    }

    let _ = fs::remove_dir_all(&out_target);
    let _ = fs::remove_dir_all(&real);
    let _ = fs::remove_dir_all(&base);
}

#[test]
fn issue_96_auto_backup_unique_filenames_drafts_exclusion_and_retention_pruning() {
    let project = seed_project("issue96-auto");
    fs::create_dir_all(project.join(".qm-drafts/pending")).unwrap();
    fs::create_dir_all(project.join(".qm-drafts/archived")).unwrap();
    fs::create_dir_all(project.join("QM/chapters")).unwrap();
    fs::create_dir_all(project.join("QM/.cache")).unwrap();
    fs::write(project.join(".qm-drafts/pending/ch01.md"), "active draft").unwrap();
    fs::write(
        project.join(".qm-drafts/archived/old-draft-1.md"),
        "heavy archived draft",
    )
    .unwrap();
    fs::write(project.join("QM/chapters/chapter-001.md"), "chapter body").unwrap();
    fs::write(
        project.join("QM/.cache/extract.v2.txt"),
        "rebuildable cache",
    )
    .unwrap();

    // 1. 同秒连续触发自动备份不会覆盖碰撞；默认排除 .qm-drafts/archived 与 .cache
    let r1 = auto_backup_impl_with_progress(
        &CanonAutoBackupRequest {
            project_path: project.to_string_lossy().to_string(),
            reason: "burst".into(),
            include_drafts: None,
        },
        None,
    )
    .expect("backup 1");
    let r2 = auto_backup_impl_with_progress(
        &CanonAutoBackupRequest {
            project_path: project.to_string_lossy().to_string(),
            reason: "burst".into(),
            include_drafts: None,
        },
        None,
    )
    .expect("backup 2");
    assert!(r1.success && r2.success);
    let p1 = PathBuf::from(r1.backup_path.as_ref().unwrap());
    let p2 = PathBuf::from(r2.backup_path.as_ref().unwrap());
    assert_ne!(p1, p2, "same-second auto backups must never collide");
    assert!(p1.is_file() && p2.is_file());
    assert!(sidecar_path(&p1).is_file() && sidecar_path(&p2).is_file());

    // 检查默认自动备份 ZIP 内容并验证其通过完整校验
    {
        let archive = ZipArchive::new(fs::File::open(&p1).unwrap()).unwrap();
        let names: Vec<String> = archive
            .file_names()
            .map(|r| r.unwrap().into_owned())
            .collect();
        assert!(names.iter().any(|n| n == "qm-drafts/pending/ch01.md"));
        assert!(names.iter().any(|n| n == "wiki/chapters/chapter-001.md"));
        assert!(
            !names.iter().any(|n| n.starts_with("qm-drafts/archived/")),
            "default auto-backup must exclude .qm-drafts/archived: {names:?}"
        );
        assert!(
            !names.iter().any(|n| n.contains("/.cache/")),
            "default auto-backup must exclude rebuildable .cache: {names:?}"
        );
    }
    let verified_default = verify_export_impl(&CanonVerifyRequest {
        zip_path: p1.to_string_lossy().to_string(),
        expected_checksum: None,
        passphrase: None,
    })
    .expect("verify default auto-backup");
    assert!(verified_default.success, "{:?}", verified_default.error);

    // 2. include_drafts = Some(true) 时包含 .qm-drafts/archived 与 .cache
    let r_full = auto_backup_impl_with_progress(
        &CanonAutoBackupRequest {
            project_path: project.to_string_lossy().to_string(),
            reason: "arc-1-milestone".into(),
            include_drafts: Some(true),
        },
        None,
    )
    .expect("milestone backup with drafts");
    assert!(r_full.success);
    let p_milestone = PathBuf::from(r_full.backup_path.as_ref().unwrap());
    {
        let archive = ZipArchive::new(fs::File::open(&p_milestone).unwrap()).unwrap();
        let names: Vec<String> = archive
            .file_names()
            .map(|r| r.unwrap().into_owned())
            .collect();
        assert!(names
            .iter()
            .any(|n| n == "qm-drafts/archived/old-draft-1.md"));
        assert!(names.iter().any(|n| n == "wiki/.cache/extract.v2.txt"));
    }

    // 3. 保留上限：再写入 1 份 arc-settle 备份 + 22 份常规备份（共 24 份常规 + 2 份里程碑）
    //    常规备份必须裁剪至最新 20 份且同步清理配对 .sha256 sidecar，里程碑/卷结算备份原样保留
    let r_settle = auto_backup_impl_with_progress(
        &CanonAutoBackupRequest {
            project_path: project.to_string_lossy().to_string(),
            reason: "arc-settle-v1".into(),
            include_drafts: None,
        },
        None,
    )
    .expect("arc-settle backup");
    let p_settle = PathBuf::from(r_settle.backup_path.as_ref().unwrap());

    for i in 0..22 {
        let r = auto_backup_impl_with_progress(
            &CanonAutoBackupRequest {
                project_path: project.to_string_lossy().to_string(),
                reason: format!("regular-{i:02}"),
                include_drafts: None,
            },
            None,
        )
        .expect("regular backup");
        assert!(r.success);
    }

    let auto_dir = project.join(AUTO_BACKUP_DIR);
    let mut regular_count = 0usize;
    let mut sidecar_count = 0usize;
    for entry in fs::read_dir(&auto_dir).unwrap().flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.ends_with(".zip") {
            if !is_preserved_milestone_backup(&name) {
                regular_count += 1;
            }
        } else if name.ends_with(".zip.sha256") {
            sidecar_count += 1;
        }
    }
    assert_eq!(regular_count, AUTO_BACKUP_MAX_RETAIN);
    assert!(p_milestone.is_file(), "milestone backup must be preserved");
    assert!(p_settle.is_file(), "arc-settle backup must be preserved");
    assert!(
        !p1.exists() && !sidecar_path(&p1).exists(),
        "oldest regular backup and its .sha256 sidecar must be pruned"
    );
    assert_eq!(
        sidecar_count,
        AUTO_BACKUP_MAX_RETAIN + 2,
        "every kept zip (20 regular + 2 milestone) must have its paired sidecar and no orphans"
    );

    // 4. 当 QM 是非目录普通文件时，自动备份必须显式返回 Err 而非静默跳过
    let bad_qm_proj = tmp_dir("issue96-bad-qm");
    fs::write(bad_qm_proj.join("QM"), b"not-a-dir").unwrap();
    let err = auto_backup_impl_with_progress(
        &CanonAutoBackupRequest {
            project_path: bad_qm_proj.to_string_lossy().to_string(),
            reason: "bad-qm".into(),
            include_drafts: None,
        },
        None,
    )
    .expect_err("non-dir QM must return explicit error");
    assert!(err.contains("不是目录"), "{err}");

    let _ = fs::remove_dir_all(&project);
    let _ = fs::remove_dir_all(&bad_qm_proj);
}

#[test]
fn issue_105_export_and_restore_roundtrip_with_local_index_lancedb_and_ts_numeric_created_at() {
    let project = tmp_dir("issue105-proj");
    let local_base = tmp_dir("issue105-local");
    let out_dir = tmp_dir("issue105-out");
    fs::create_dir_all(project.join(".novel")).unwrap();
    fs::create_dir_all(project.join(".niko-buddy")).unwrap();
    fs::write(project.join(".novel/status.json"), r#"{"chapter":7}"#).unwrap();
    // TS-written project.json with numeric createdAt; no legacy .niko-buddy/lancedb
    fs::write(
        project.join(".niko-buddy/project.json"),
        r#"{"id":"66667777-8888-9999-aaaa-bbbbccccdddd","createdAt":1798139927134}"#,
    )
    .unwrap();

    // Pre-fix LanceDB was stuck in proj-<hash> dir
    let fallback_id = crate::local_index_store::deterministic_project_fallback_id(&project);
    let fb_lance = local_base
        .join("project-indexes")
        .join(&fallback_id)
        .join("lancedb/entities.lance");
    fs::create_dir_all(&fb_lance).unwrap();
    fs::write(fb_lance.join("data.bin"), b"real-local-lance").unwrap();

    let _guard = crate::local_index_store::set_local_index_root_override_for_project(
        &project,
        local_base.clone(),
    );

    let zip = out_dir.join("local-lance-backup.zip");
    let exported = export_project_impl_with_progress(&export_req(&project, &zip), None).unwrap();
    assert!(exported.success, "{:?}", exported.error);
    assert!(
        !exported.warnings.iter().any(|w| w.contains("LanceDB")),
        "should find local index LanceDB without warning: {:?}",
        exported.warnings
    );
    {
        let archive = ZipArchive::new(fs::File::open(&zip).unwrap()).unwrap();
        let names: Vec<String> = archive
            .file_names()
            .map(|r| r.unwrap().into_owned())
            .collect();
        assert!(
            names
                .iter()
                .any(|n| n == "canon-lancedb/entities.lance/data.bin"),
            "archive must pack real local index LanceDB: {names:?}"
        );
    }

    // Tamper local index LanceDB and restore -> restores directly into local index dir
    let local_lance = crate::local_index_store::resolve_lancedb_dir(&project);
    fs::write(local_lance.join("entities.lance/data.bin"), b"tampered").unwrap();

    let restored = restore_project_impl_with_progress(
        &CanonRestoreRequest {
            project_path: project.to_string_lossy().to_string(),
            zip_path: zip.to_string_lossy().to_string(),
            expected_checksum: None,
            passphrase: None,
            allow_unverified_container: false,
        },
        None,
    )
    .unwrap();
    assert!(restored.success, "{:?}", restored.error);
    assert!(restored.restored_canon_lancedb);
    assert_eq!(
        fs::read(local_lance.join("entities.lance/data.bin")).unwrap(),
        b"real-local-lance"
    );
    assert!(!project.join(LANCEDB_REL).exists());

    // Fallback to legacy .niko-buddy/lancedb when local index lancedb (both UUID and fallback hash) is absent
    fs::remove_dir_all(&local_lance).unwrap();
    let _ = fs::remove_dir_all(
        local_base
            .join("project-indexes")
            .join(&fallback_id)
            .join("lancedb"),
    );
    fs::create_dir_all(project.join(".niko-buddy/lancedb/legacy.lance")).unwrap();
    fs::write(
        project.join(".niko-buddy/lancedb/legacy.lance/data.bin"),
        b"legacy-fallback",
    )
    .unwrap();
    let roots_legacy = ComponentRoots::from_project(&project).unwrap();
    assert_eq!(roots_legacy.lancedb, Some(project.join(LANCEDB_REL)));

    let _ = fs::remove_dir_all(&project);
    let _ = fs::remove_dir_all(&local_base);
    let _ = fs::remove_dir_all(&out_dir);
}

#[test]
fn issue_106_flat_qm_drafts_frontmatter_exclusion_and_bounded_bucket_retention() {
    let project = seed_project("issue106-drafts");
    let qd = project.join(".qm-drafts");
    fs::create_dir_all(&qd).unwrap();
    fs::write(
        qd.join("d_failed.md"),
        "---\ndraft_id: d_failed\nstatus: failed\n---\n\nbody",
    )
    .unwrap();
    fs::write(
        qd.join("d_saved.md"),
        "\u{feff}---\r\ndraft_id: d_saved\r\nstatus: \"saved\"\r\n---\r\n\r\nbody",
    )
    .unwrap();
    fs::write(
        qd.join("d_archived.md"),
        "---\ndraft_id: d_archived\nstatus: 'archived' # settled\n---\n\nbody",
    )
    .unwrap();
    fs::write(
        qd.join("d_draft.md"),
        "---\ndraft_id: d_draft\nstatus: draft\n---\n\nactive",
    )
    .unwrap();
    fs::write(
        qd.join("d_confirming.md"),
        "---\ndraft_id: d_confirming\nstatus: confirming\n---\n\nconfirming",
    )
    .unwrap();
    fs::write(
        qd.join("d_saving.md"),
        "---\ndraft_id: d_saving\nstatus: saving\n---\n\nsaving",
    )
    .unwrap();
    fs::write(qd.join("d_plain.md"), "no frontmatter at all").unwrap();
    fs::write(
        qd.join("d_unclosed.md"),
        "---\nstatus: failed\nmissing close",
    )
    .unwrap();

    // 1) Default auto-backup (include_drafts = false) excludes failed/saved/archived, keeps active & fail-safe
    let r_def = auto_backup_impl_with_progress(
        &CanonAutoBackupRequest {
            project_path: project.to_string_lossy().to_string(),
            reason: "check-fm".into(),
            include_drafts: None,
        },
        None,
    )
    .unwrap();
    assert!(r_def.success, "{:?}", r_def.error);
    let p_def = PathBuf::from(r_def.backup_path.unwrap());
    {
        let archive = ZipArchive::new(fs::File::open(&p_def).unwrap()).unwrap();
        let names: Vec<String> = archive
            .file_names()
            .map(|r| r.unwrap().into_owned())
            .collect();
        for excluded in [
            "qm-drafts/d_failed.md",
            "qm-drafts/d_saved.md",
            "qm-drafts/d_archived.md",
        ] {
            assert!(
                !names.iter().any(|n| n == excluded),
                "{excluded} must be excluded: {names:?}"
            );
        }
        for kept in [
            "qm-drafts/d_draft.md",
            "qm-drafts/d_confirming.md",
            "qm-drafts/d_saving.md",
            "qm-drafts/d_plain.md",
            "qm-drafts/d_unclosed.md",
        ] {
            assert!(
                names.iter().any(|n| n == kept),
                "{kept} must be kept: {names:?}"
            );
        }
    }

    // 2) include_drafts = true retains all flat drafts
    let r_inc = auto_backup_impl_with_progress(
        &CanonAutoBackupRequest {
            project_path: project.to_string_lossy().to_string(),
            reason: "check-fm-full".into(),
            include_drafts: Some(true),
        },
        None,
    )
    .unwrap();
    assert!(r_inc.success);
    {
        let archive = ZipArchive::new(fs::File::open(r_inc.backup_path.unwrap()).unwrap()).unwrap();
        let names: Vec<String> = archive
            .file_names()
            .map(|r| r.unwrap().into_owned())
            .collect();
        assert!(names.iter().any(|n| n == "qm-drafts/d_failed.md"));
        assert!(names.iter().any(|n| n == "qm-drafts/d_saved.md"));
        assert!(names.iter().any(|n| n == "qm-drafts/d_archived.md"));
    }

    // 3) Pre-restore backup also runs with include_drafts = false
    let export_zip = tmp_dir("issue106-restore-src").join("exp.zip");
    let exp = export_project_impl_with_progress(&export_req(&project, &export_zip), None).unwrap();
    assert!(exp.success);
    let restored = restore_project_impl_with_progress(
        &CanonRestoreRequest {
            project_path: project.to_string_lossy().to_string(),
            zip_path: export_zip.to_string_lossy().to_string(),
            expected_checksum: None,
            passphrase: None,
            allow_unverified_container: false,
        },
        None,
    )
    .unwrap();
    assert!(restored.success, "{:?}", restored.error);
    let pre_zip = PathBuf::from(restored.auto_backup_path.unwrap());
    {
        let archive = ZipArchive::new(fs::File::open(&pre_zip).unwrap()).unwrap();
        let names: Vec<String> = archive
            .file_names()
            .map(|r| r.unwrap().into_owned())
            .collect();
        assert!(!names.iter().any(|n| n == "qm-drafts/d_failed.md"));
        assert!(!names.iter().any(|n| n == "qm-drafts/d_saved.md"));
        assert!(names.iter().any(|n| n == "qm-drafts/d_draft.md"));
    }

    // 4) Bounded rolling retention for pre-restore (10), milestone (30), arc-settle (30) + paired sidecars
    let auto_dir = project.join(AUTO_BACKUP_DIR);
    let seed_dummy = |name: &str| {
        let zp = auto_dir.join(name);
        fs::write(&zp, b"dummy").unwrap();
        write_checksum_sidecar(&zp, &"a".repeat(64)).unwrap();
    };
    for i in 0..14 {
        seed_dummy(&format!("pre-restore-20260101-{i:06}.zip"));
    }
    for i in 0..33 {
        seed_dummy(&format!("20260101-{i:06}-milestone.zip"));
        seed_dummy(&format!("20260101-{i:06}-arc-settle.zip"));
    }
    let r_prune = auto_backup_impl_with_progress(
        &CanonAutoBackupRequest {
            project_path: project.to_string_lossy().to_string(),
            reason: "trigger-prune".into(),
            include_drafts: None,
        },
        None,
    )
    .unwrap();
    assert!(r_prune.success);

    let (mut pre_cnt, mut ms_cnt, mut arc_cnt, mut zip_cnt, mut sidecar_cnt) = (0, 0, 0, 0, 0);
    for entry in fs::read_dir(&auto_dir).unwrap().flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.ends_with(".zip") {
            zip_cnt += 1;
            if name.contains("pre-restore") {
                pre_cnt += 1;
            } else if name.contains("milestone") {
                ms_cnt += 1;
            } else if name.contains("arc-settle") {
                arc_cnt += 1;
            }
        } else if name.ends_with(".zip.sha256") {
            sidecar_cnt += 1;
        }
    }
    assert_eq!(
        pre_cnt,
        super::super::export_retention::PRE_RESTORE_MAX_RETAIN
    );
    assert_eq!(ms_cnt, super::super::export_retention::MILESTONE_MAX_RETAIN);
    assert_eq!(
        arc_cnt,
        super::super::export_retention::ARC_SETTLE_MAX_RETAIN
    );
    assert_eq!(zip_cnt, sidecar_cnt, "no orphan .sha256 sidecars");

    let _ = fs::remove_dir_all(&project);
    let _ = fs::remove_dir_all(export_zip.parent().unwrap());
}
