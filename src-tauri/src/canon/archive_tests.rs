use super::*;

struct TempTree {
    root: PathBuf,
}

static TEMP_TREE_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

impl TempTree {
    fn new(tag: &str) -> Self {
        let seq = TEMP_TREE_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let unique = format!(
            "niko-archive-{}-{}-{}-{}",
            tag,
            seq,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        );
        let root = std::env::temp_dir().join(unique);
        fs::create_dir_all(&root).expect("create temp root");
        TempTree { root }
    }

    fn write(&self, relative: &str, contents: &[u8]) -> PathBuf {
        let path = self.root.join(relative);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        fs::write(&path, contents).expect("write fixture");
        path
    }
}

impl Drop for TempTree {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

#[test]
fn manifest_roundtrip() {
    let source = TempTree::new("src");
    let dest = TempTree::new("dst");
    source.write("a.md", b"alpha");
    source.write("nested/b.md", b"beta");

    let manifest = build_manifest(&source.root).expect("build manifest");
    assert_eq!(manifest.schema_version, ARCHIVE_SCHEMA_VERSION);
    assert_eq!(manifest.blocks.len(), 2);
    assert_eq!(manifest.id, manifest.content_digest);
    validate_manifest(&manifest).expect("manifest must be internally consistent");

    pack_blocks(&source.root, &manifest, &dest.root).expect("pack blocks");
    assert!(dest.root.join(ARCHIVE_MANIFEST_FILE).is_file());
    assert!(dest.root.join(ARCHIVE_BLOCKS_DIR).is_dir());

    let reloaded = load_manifest(&dest.root).expect("reload manifest");
    assert_eq!(reloaded, manifest);
    assert_eq!(reloaded.blocks, manifest.blocks);

    let mismatched = verify_manifest(&dest.root, &manifest).expect("verify");
    assert!(
        mismatched.is_empty(),
        "expected clean verify, got {mismatched:?}"
    );

    pack_blocks(&source.root, &manifest, &dest.root).expect("re-pack must be idempotent");
    assert!(verify_manifest(&dest.root, &manifest)
        .expect("verify again")
        .is_empty());
}

#[test]
fn detects_corrupt_block() {
    let source = TempTree::new("src");
    let dest = TempTree::new("dst");
    source.write("only.md", b"genuine content");
    let manifest = build_manifest(&source.root).expect("build manifest");
    pack_blocks(&source.root, &manifest, &dest.root).expect("pack blocks");
    assert!(verify_manifest(&dest.root, &manifest)
        .expect("verify clean")
        .is_empty());

    let victim = manifest.blocks[0].hash.clone();
    fs::write(
        dest.root.join(ARCHIVE_BLOCKS_DIR).join(&victim),
        b"tampered!",
    )
    .expect("corrupt block");
    let mismatched = verify_manifest(&dest.root, &manifest).expect("verify corrupt");
    assert_eq!(mismatched, vec![victim.clone()]);

    fs::remove_file(dest.root.join(ARCHIVE_BLOCKS_DIR).join(&victim)).expect("remove block");
    let missing = verify_manifest(&dest.root, &manifest).expect("verify missing");
    assert_eq!(missing, vec![victim]);

    let intact = TempTree::new("dst-intact");
    pack_blocks(&source.root, &manifest, &intact.root).expect("pack intact blocks");
    let extra = intact
        .root
        .join(ARCHIVE_BLOCKS_DIR)
        .join(block_hash(b"extra"));
    fs::write(&extra, b"extra").expect("write extra block");
    let drifted = verify_manifest(&intact.root, &manifest).expect("verify drift");
    assert_eq!(drifted.len(), 1, "digest drift reported once: {drifted:?}");
    assert!(drifted[0].starts_with("content_digest:"));
}

#[test]
fn dedupes_identical_blocks() {
    let source = TempTree::new("src");
    let dest = TempTree::new("dst");
    source.write("one.md", b"same bytes");
    source.write("two.md", b"same bytes");
    source.write("three.md", b"different");

    let manifest = build_manifest(&source.root).expect("build manifest");
    assert_eq!(manifest.blocks.len(), 2);

    pack_blocks(&source.root, &manifest, &dest.root).expect("pack blocks");
    let written: Vec<(String, u64)> = fs::read_dir(dest.root.join(ARCHIVE_BLOCKS_DIR))
        .expect("read blocks dir")
        .filter_map(|entry| {
            let entry = entry.ok()?;
            let meta = entry.metadata().ok()?;
            meta.is_file()
                .then(|| (entry.file_name().to_string_lossy().into_owned(), meta.len()))
        })
        .collect();
    assert_eq!(
        written.len(),
        2,
        "only unique blocks are written; on-disk={written:#?}"
    );

    let empty = TempTree::new("empty");
    let empty_manifest = build_manifest(&empty.root).expect("build empty manifest");
    assert!(empty_manifest.blocks.is_empty());
    validate_manifest(&empty_manifest).expect("empty manifest must validate");
}

#[test]
fn excludes_hidden_files() {
    let source = TempTree::new("hidden");
    let dest = TempTree::new("hidden-dst");
    source.write("chapter.md", b"visible content");
    source.write(".DS_Store", b"macos runner junk");
    source.write("sub/._resource", b"resource fork junk");

    let manifest = build_manifest(&source.root).expect("build manifest");
    assert_eq!(manifest.blocks.len(), 1);

    pack_blocks(&source.root, &manifest, &dest.root).expect("pack blocks");
    let written: Vec<(String, u64)> = fs::read_dir(dest.root.join(ARCHIVE_BLOCKS_DIR))
        .expect("read blocks dir")
        .filter_map(|entry| {
            let entry = entry.ok()?;
            let meta = entry.metadata().ok()?;
            meta.is_file()
                .then(|| (entry.file_name().to_string_lossy().into_owned(), meta.len()))
        })
        .collect();
    assert_eq!(written.len(), 1);
}

#[test]
fn rejects_unknown_schema_major() {
    let source = TempTree::new("src");
    source.write("a.md", b"alpha");
    let mut manifest = build_manifest(&source.root).expect("build manifest");
    manifest.schema_version = ARCHIVE_SCHEMA_VERSION + 1;
    assert!(validate_manifest(&manifest).is_err());
}

#[test]
fn covers_manifest_validation_pack_load_and_verify_error_branches() {
    let source = TempTree::new("err-src");
    let file_not_dir = source.write("only.txt", b"hello");

    // enumerate_files / build_manifest 对非目录返回 Err
    assert!(build_manifest(&file_not_dir)
        .unwrap_err()
        .contains("not a directory"));
    assert!(block_hash_of_file(&source.root.join("missing.txt")).is_err());

    let valid = build_manifest(&source.root).unwrap();

    // validate_manifest 各错误分支
    let mut bad_id = valid.clone();
    bad_id.id = "0".repeat(64);
    assert!(validate_manifest(&bad_id)
        .unwrap_err()
        .contains("id does not match"));

    let mut bad_hash = valid.clone();
    bad_hash.blocks[0].hash = "not-hex".to_string();
    assert!(validate_manifest(&bad_hash)
        .unwrap_err()
        .contains("malformed block hash"));

    let mut dup_block = valid.clone();
    let dup = dup_block.blocks[0].clone();
    dup_block.blocks.push(dup);
    assert!(validate_manifest(&dup_block)
        .unwrap_err()
        .contains("duplicate block"));

    let mut bad_digest = valid.clone();
    bad_digest.blocks[0].size += 1;
    assert!(validate_manifest(&bad_digest)
        .unwrap_err()
        .contains("content_digest mismatch"));

    // pack_blocks: 缺源文件、dest 被文件占据、已存在损坏块被覆盖、manifest 被目录占据
    let empty_src = TempTree::new("empty-src");
    let dst = TempTree::new("err-dst");
    assert!(pack_blocks(&empty_src.root, &valid, &dst.root)
        .unwrap_err()
        .contains("no matching source file"));

    let file_dest = dst.write("dest-file", b"blocker");
    assert!(pack_blocks(&source.root, &valid, &file_dest).is_err());

    let corrupt_dst = TempTree::new("corrupt-dst");
    let bpath = corrupt_dst
        .root
        .join(ARCHIVE_BLOCKS_DIR)
        .join(&valid.blocks[0].hash);
    fs::create_dir_all(bpath.parent().unwrap()).unwrap();
    fs::write(&bpath, b"corrupt").unwrap();
    pack_blocks(&source.root, &valid, &corrupt_dst.root).expect("overwrites corrupt block");
    assert!(verify_manifest(&corrupt_dst.root, &valid)
        .unwrap()
        .is_empty());

    // verify_manifest: blocks 目录内含子目录被跳过不误报
    fs::create_dir_all(corrupt_dst.root.join(ARCHIVE_BLOCKS_DIR).join("subdir")).unwrap();
    assert!(verify_manifest(&corrupt_dst.root, &valid)
        .unwrap()
        .is_empty());

    // load_manifest: 缺失、非法 JSON、schema 校验失败
    let empty_dst = TempTree::new("load-empty");
    assert!(load_manifest(&empty_dst.root).is_err());
    empty_dst.write(ARCHIVE_MANIFEST_FILE, b"{broken json");
    assert!(load_manifest(&empty_dst.root).is_err());
    let mut bad_schema = valid.clone();
    bad_schema.schema_version = 99;
    empty_dst.write(
        ARCHIVE_MANIFEST_FILE,
        serde_json::to_string(&bad_schema).unwrap().as_bytes(),
    );
    assert!(load_manifest(&empty_dst.root).is_err());

    // pack_blocks: manifest.json 位置被目录占据导致 File::create 失败
    let manifest_blocked = TempTree::new("manifest-blocked");
    fs::create_dir_all(manifest_blocked.root.join(ARCHIVE_MANIFEST_FILE)).unwrap();
    assert!(pack_blocks(&source.root, &valid, &manifest_blocked.root).is_err());

    // verify_manifest: 空 manifest 且 blocks 目录不存在 -> 干净通过
    let empty_manifest = build_manifest(&empty_src.root).unwrap();
    let no_blocks_dir = TempTree::new("no-blocks-dir");
    assert!(verify_manifest(&no_blocks_dir.root, &empty_manifest)
        .unwrap()
        .is_empty());

    // verify_manifest / pack_blocks 对非法 manifest fail-closed
    assert!(verify_manifest(&no_blocks_dir.root, &bad_id).is_err());
    assert!(pack_blocks(&source.root, &bad_id, &no_blocks_dir.root).is_err());

    // write_file_synced: 目标路径被目录占据时失败
    let dir_target = TempTree::new("write-synced-dir");
    let err_ws = write_file_synced(&dir_target.root, b"data", "test-dir").unwrap_err();
    assert!(err_ws.contains("create test-dir failed"), "{err_ws}");
}

#[cfg(unix)]
#[test]
fn pack_and_verify_fail_cleanly_on_unreadable_source_or_block_unix() {
    use std::os::unix::fs::PermissionsExt;

    let src = TempTree::new("unix-src");
    let file = src.write("a.md", b"secret");
    let manifest = build_manifest(&src.root).unwrap();
    let dst = TempTree::new("unix-dst");
    pack_blocks(&src.root, &manifest, &dst.root).unwrap();

    let bpath = dst
        .root
        .join(ARCHIVE_BLOCKS_DIR)
        .join(&manifest.blocks[0].hash);
    let orig_blk_perm = fs::metadata(&bpath).unwrap().permissions();
    fs::set_permissions(&bpath, fs::Permissions::from_mode(0o000)).unwrap();
    // Skip cleanly when running as root (chmod 000 remains readable).
    if fs::read(&bpath).is_ok() {
        fs::set_permissions(&bpath, orig_blk_perm).unwrap();
        return;
    }
    let verify_err = verify_manifest(&dst.root, &manifest);
    fs::set_permissions(&bpath, orig_blk_perm).unwrap();
    assert!(verify_err.is_err());

    let orig_src_perm = fs::metadata(&file).unwrap().permissions();
    fs::set_permissions(&file, fs::Permissions::from_mode(0o000)).unwrap();
    let build_err = build_manifest(&src.root);
    fs::set_permissions(&file, orig_src_perm).unwrap();
    assert!(build_err.is_err());
}
