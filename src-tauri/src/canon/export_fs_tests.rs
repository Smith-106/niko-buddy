// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::collections::HashMap;
use zip::AesMode;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let p = std::env::temp_dir().join(format!(
            "niko-export-fs-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&p).unwrap();
        Self(p)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn component_roots_from_project_with_probe_covers_all_fallback_and_has_any_arms() {
    let project = Path::new("/virtual-project");

    // 1) Root itself is symlink -> empty()
    let empty = ComponentRoots::from_project_with_probe(project, |_| Ok(EntryProbe::Symlink))
        .expect("symlink root returns empty");
    assert!(!empty.has_any());

    // 2) All components missing -> has_any() == false
    let none = ComponentRoots::from_project_with_probe(project, |_| Ok(EntryProbe::Missing))
        .expect("all missing");
    assert!(!none.has_any());

    // 3) QM is Symlink -> safely skipped without falling back to legacy wiki/
    {
        let mut map = HashMap::new();
        map.insert(project.join(QM_REL), EntryProbe::Symlink);
        map.insert(project.join(LEGACY_WIKI_REL), EntryProbe::Dir);
        let roots = ComponentRoots::from_project_with_probe(project, |p| {
            Ok(map.get(p).copied().unwrap_or(EntryProbe::Missing))
        })
        .expect("symlink QM must not fall back");
        assert!(roots.wiki.is_none());
    }

    // 3b) Issue #96: QM is regular File or Other -> explicit descriptive Err (never silently skip)
    for bad_qm in [EntryProbe::File, EntryProbe::Other] {
        let mut map = HashMap::new();
        map.insert(project.join(QM_REL), bad_qm);
        map.insert(project.join(LEGACY_WIKI_REL), EntryProbe::Dir);
        let err = match ComponentRoots::from_project_with_probe(project, |p| {
            Ok(map.get(p).copied().unwrap_or(EntryProbe::Missing))
        }) {
            Ok(_) => panic!("non-dir QM ({bad_qm:?}) must return explicit Err"),
            Err(e) => e,
        };
        assert!(
            err.contains("不是目录") && err.contains(QM_REL),
            "unexpected err for non-dir QM: {err}"
        );
    }

    // 4) QM missing + legacy wiki is Dir -> selects legacy wiki; Symlink -> None; File/Other -> Err
    let mut legacy_map = HashMap::new();
    legacy_map.insert(project.join(LEGACY_WIKI_REL), EntryProbe::Dir);
    let legacy_roots = ComponentRoots::from_project_with_probe(project, |p| {
        Ok(legacy_map.get(p).copied().unwrap_or(EntryProbe::Missing))
    })
    .expect("legacy wiki fallback");
    assert_eq!(legacy_roots.wiki, Some(project.join(LEGACY_WIKI_REL)));
    assert!(legacy_roots.has_any());

    {
        let mut sym_map = HashMap::new();
        sym_map.insert(project.join(LEGACY_WIKI_REL), EntryProbe::Symlink);
        let r = ComponentRoots::from_project_with_probe(project, |p| {
            Ok(sym_map.get(p).copied().unwrap_or(EntryProbe::Missing))
        })
        .expect("symlink legacy wiki ignored");
        assert!(r.wiki.is_none());
    }

    for bad_wiki in [EntryProbe::File, EntryProbe::Other] {
        let mut bad_map = HashMap::new();
        bad_map.insert(project.join(LEGACY_WIKI_REL), bad_wiki);
        let err = match ComponentRoots::from_project_with_probe(project, |p| {
            Ok(bad_map.get(p).copied().unwrap_or(EntryProbe::Missing))
        }) {
            Ok(_) => panic!("non-dir legacy wiki ({bad_wiki:?}) must return explicit Err"),
            Err(e) => e,
        };
        assert!(
            err.contains("不是目录") && err.contains(LEGACY_WIKI_REL),
            "unexpected err for non-dir legacy wiki: {err}"
        );
    }

    // 5) Individual has_any() checks for every single component
    let mut all_map = HashMap::new();
    all_map.insert(project.join(".novel"), EntryProbe::Dir);
    all_map.insert(project.join(".niko-buddy"), EntryProbe::Dir);
    all_map.insert(project.join(STATUS_REL), EntryProbe::File);
    all_map.insert(project.join(DRAFTS_REL), EntryProbe::Dir);
    all_map.insert(project.join(LANCEDB_REL), EntryProbe::Dir);
    all_map.insert(project.join(QM_REL), EntryProbe::Dir);
    all_map.insert(project.join(SNAPSHOTS_REL), EntryProbe::Dir);
    all_map.insert(project.join(QM_DRAFTS_REL), EntryProbe::Dir);
    all_map.insert(project.join("soul.md"), EntryProbe::File);
    all_map.insert(project.join("schema.md"), EntryProbe::File);
    all_map.insert(project.join("purpose.md"), EntryProbe::File);

    let full = ComponentRoots::from_project_with_probe(project, |p| {
        Ok(all_map.get(p).copied().unwrap_or(EntryProbe::Missing))
    })
    .expect("all components");
    assert!(full.has_any());
    assert_eq!(
        full.root_docs
            .iter()
            .map(|(n, _)| n.as_str())
            .collect::<Vec<_>>(),
        vec!["purpose.md", "schema.md", "soul.md"]
    );

    // 6) Probe error bubbles fail-closed
    let err = match ComponentRoots::from_project_with_probe(project, |p| {
        if p == project.join(QM_REL) {
            Err("permission denied".to_string())
        } else {
            Ok(EntryProbe::Missing)
        }
    }) {
        Ok(_) => panic!("probe error must fail closed"),
        Err(e) => e,
    };
    assert!(err.contains("permission denied"));

    // 7) has_any() individually for each field
    let mut only_drafts = ComponentRoots::empty();
    only_drafts.drafts = Some(PathBuf::from("d"));
    assert!(only_drafts.has_any());
    let mut only_lance = ComponentRoots::empty();
    only_lance.lancedb = Some(PathBuf::from("l"));
    assert!(only_lance.has_any());
    let mut only_snap = ComponentRoots::empty();
    only_snap.snapshots = Some(PathBuf::from("s"));
    assert!(only_snap.has_any());
    let mut only_qd = ComponentRoots::empty();
    only_qd.qm_drafts = Some(PathBuf::from("q"));
    assert!(only_qd.has_any());
    let mut only_doc = ComponentRoots::empty();
    only_doc
        .root_docs
        .push(("soul.md".into(), PathBuf::from("soul.md")));
    assert!(only_doc.has_any());
}

#[test]
fn probe_entry_and_enumerate_dir_cover_missing_file_dir_exclusions_and_errors() {
    let dir = TempDirGuard::new("probe");
    let root = dir.path();

    assert_eq!(
        probe_entry(&root.join("missing")).unwrap(),
        EntryProbe::Missing
    );
    let f = root.join("note.md");
    fs::write(&f, "hello").unwrap();
    assert_eq!(probe_entry(&f).unwrap(), EntryProbe::File);
    let sub = root.join("sub");
    fs::create_dir_all(&sub).unwrap();
    assert_eq!(probe_entry(&sub).unwrap(), EntryProbe::Dir);
    assert!(probe_entry(Path::new("bad\0path")).is_err());

    // Excluded entries: backups/ and .t34c-* (case-insensitive)
    fs::create_dir_all(root.join("Backups")).unwrap();
    fs::write(root.join("Backups").join("old.zip"), "skip").unwrap();
    fs::create_dir_all(root.join(".T34C-staging")).unwrap();
    fs::write(root.join(".T34C-staging").join("tmp"), "skip").unwrap();
    fs::write(sub.join("a.md"), "a").unwrap();

    let entries = enumerate_dir(root, DRAFTS_PREFIX).expect("enumerate");
    let names: Vec<&str> = entries.iter().map(|(n, _)| n.as_str()).collect();
    assert_eq!(names, vec!["drafts/note.md", "drafts/sub/a.md"]);

    // Non-existent dir fails closed via WalkDir error
    assert!(enumerate_dir(&root.join("does-not-exist"), DRAFTS_PREFIX).is_err());

    // enumerate_entries with all 7 components present
    let novel = root.join(".novel");
    let drafts = novel.join("drafts");
    let snapshots = novel.join("snapshots");
    let lancedb = root.join(".niko-buddy").join("lancedb");
    let qm = root.join("QM");
    let qm_drafts = root.join(".qm-drafts");
    for d in [&drafts, &snapshots, &lancedb, &qm, &qm_drafts] {
        fs::create_dir_all(d).unwrap();
        fs::write(d.join("item.txt"), "data").unwrap();
    }
    fs::write(novel.join("status.json"), "{}").unwrap();
    fs::write(root.join("soul.md"), "soul").unwrap();

    let roots = ComponentRoots::from_project(root).expect("from_project");
    let all = enumerate_entries(&roots).expect("enumerate_entries");
    assert_eq!(all.len(), 7);
    assert!(all.iter().any(|(n, _)| n == "status/status.json"));
    assert!(all.iter().any(|(n, _)| n == "drafts/item.txt"));
    assert!(all.iter().any(|(n, _)| n == "canon-lancedb/item.txt"));
    assert!(all.iter().any(|(n, _)| n == "wiki/item.txt"));
    assert!(all.iter().any(|(n, _)| n == "snapshots/item.txt"));
    assert!(all.iter().any(|(n, _)| n == "qm-drafts/item.txt"));
    assert!(all.iter().any(|(n, _)| n == "root-docs/soul.md"));

    // staged_roots with all 7 components
    let staging = TempDirGuard::new("staging");
    for (rel, body) in [
        ("status/status.json", "{}"),
        ("drafts/d.md", "d"),
        ("canon-lancedb/x", "x"),
        ("wiki/w.md", "w"),
        ("snapshots/s.json", "{}"),
        ("qm-drafts/q.md", "q"),
        ("root-docs/soul.md", "soul"),
    ] {
        let p = staging.path().join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, body).unwrap();
    }
    let staged = staged_roots(staging.path()).expect("staged_roots");
    assert!(staged.has_any());
    assert!(staged.status.is_some());
    assert!(staged.drafts.is_some());
    assert!(staged.lancedb.is_some());
    assert!(staged.wiki.is_some());
    assert!(staged.snapshots.is_some());
    assert!(staged.qm_drafts.is_some());
    assert_eq!(staged.root_docs.len(), 1);
}

#[cfg(unix)]
#[test]
fn unix_probe_and_enumerate_dir_skip_symlinks_and_fail_on_invalid_root() {
    use std::os::unix::fs::symlink;

    let dir = TempDirGuard::new("unix-sym");
    let root = dir.path().join("proj");
    let outside = dir.path().join("outside");
    fs::create_dir_all(&root).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("secret.md"), "secret").unwrap();
    fs::write(root.join("ok.md"), "ok").unwrap();
    symlink(outside.join("secret.md"), root.join("link.md")).unwrap();
    symlink(&outside, root.join("link-dir")).unwrap();

    assert_eq!(
        probe_entry(&root.join("link.md")).unwrap(),
        EntryProbe::Symlink
    );
    assert!(enumerate_dir(&root.join("link-dir"), DRAFTS_PREFIX)
        .unwrap()
        .is_empty());

    let listed = enumerate_dir(&root, DRAFTS_PREFIX).expect("enumerate");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].0, "drafts/ok.md");

    // ENOTDIR via file as directory
    let file_as_dir = root.join("ok.md").join("child");
    assert!(probe_entry(&file_as_dir).is_err());
    assert!(enumerate_dir(&file_as_dir, DRAFTS_PREFIX).is_err());
}

#[test]
fn hash_copy_stream_and_zip_read_errors_cover_all_branches() {
    let dir = TempDirGuard::new("hash");
    let missing = dir.path().join("nope.bin");
    assert!(hash_file(&missing).is_err());
    assert!(stream_file_sha256(&missing).is_err());
    assert!(compute_content_digest_from_disk(&[("a".into(), missing)]).is_err());

    let src_path = dir.path().join("src.bin");
    fs::write(&src_path, b"hello world").unwrap();
    let (len, digest) = hash_file(&src_path).expect("hash_file");
    assert_eq!(len, 11);
    assert_eq!(stream_file_sha256(&src_path).expect("stream"), digest);

    let content_digest =
        compute_content_digest_from_disk(&[("status/status.json".into(), src_path.clone())])
            .expect("content digest");
    assert_eq!(content_digest.len(), 64);

    // copy_and_hash cancelled immediately
    let zip_path = dir.path().join("out.zip");
    let zip_file = fs::File::create(&zip_path).unwrap();
    let mut zw = ZipWriter::new(zip_file);
    zw.start_file("a.bin", base_opts()).unwrap();
    let mut src_f = fs::File::open(&src_path).unwrap();
    let cancel = AtomicBool::new(true);
    let err = copy_and_hash(&mut src_f, &mut zw, Some(&cancel))
        .expect_err("cancelled copy must return error");
    assert_eq!(err, BACKUP_CANCELLED_ERR);
    drop(zw);

    // Encrypted zip read with wrong password + size guard checks
    let enc_zip = dir.path().join("enc.zip");
    {
        let f = fs::File::create(&enc_zip).unwrap();
        let mut w = ZipWriter::new(f);
        let opts = base_opts().with_aes_encryption(AesMode::Aes256, "right-pass");
        w.start_file("secret.txt", opts).unwrap();
        w.write_all(b"0123456789").unwrap();
        w.finish().unwrap();
    }
    let mut archive = ZipArchive::new(fs::File::open(&enc_zip).unwrap()).unwrap();
    let mut total = 0u64;
    let pw_err = read_entry_bytes(&mut archive, 0, Some("wrong-pass"), 1024, &mut total, 4096)
        .expect_err("wrong password");
    assert_eq!(pw_err, "密码错误或文件损坏");

    let entry_err = read_entry_bytes(&mut archive, 0, Some("right-pass"), 4, &mut total, 4096)
        .expect_err("exceeds entry cap");
    assert!(entry_err.contains("单条目上限"));

    let total_err = read_entry_bytes(&mut archive, 0, Some("right-pass"), 1024, &mut total, 5)
        .expect_err("exceeds total cap");
    assert!(total_err.contains("总上限"));

    let data = read_entry_bytes(&mut archive, 0, Some("right-pass"), 1024, &mut total, 1024)
        .expect("decrypt ok");
    assert_eq!(data, b"0123456789");
    assert_eq!(total, 10);

    assert_eq!(
        map_zip_read_err(ZipError::InvalidPassword),
        "密码错误或文件损坏"
    );
    assert!(map_zip_read_err(ZipError::FileNotFound).starts_with("读取 zip 失败:"));
}

#[test]
fn safe_staging_target_covers_all_seven_prefixes_and_rejects_traversal() {
    let dir = TempDirGuard::new("safe-target");
    let root = dir.path().canonicalize().unwrap();

    for (entry, expected_rel) in [
        ("status/status.json", "status/status.json"),
        ("drafts/ch1.md", "drafts/ch1.md"),
        (
            "canon-lancedb/tbl/data.lance",
            "canon-lancedb/tbl/data.lance",
        ),
        ("wiki/note.md", "wiki/note.md"),
        ("snapshots/s1.json", "snapshots/s1.json"),
        ("qm-drafts/q1.md", "qm-drafts/q1.md"),
        ("root-docs/soul.md", "root-docs/soul.md"),
        ("drafts/./sub/a.md", "drafts/sub/a.md"),
    ] {
        let got = safe_staging_target(&root, entry)
            .expect("valid target")
            .expect("Some(path)");
        assert_eq!(got, root.join(expected_rel));
    }

    assert_eq!(safe_staging_target(&root, "unknown/x.txt").unwrap(), None);
    assert_eq!(safe_staging_target(&root, "drafts/").unwrap(), None);
    assert!(safe_staging_target(&root, "drafts/.")
        .expect_err("dot entry must be rejected")
        .contains("试图写入组件目录之外"));

    for bad in [
        "drafts/a\\b.md",
        "drafts/a:stream",
        "drafts/a\nb.md",
        "drafts/../status/status.json",
        "root-docs/evil.md",
    ] {
        assert!(
            safe_staging_target(&root, bad).is_err(),
            "expected rejection for {bad}"
        );
    }
}

#[test]
fn w3b_probe_errors_missing_enumerate_dirs_and_copy_happy_path() {
    let project = Path::new("/virtual-project");
    let fail_paths = [
        project.to_path_buf(),
        project.join(".novel"),
        project.join(".niko-buddy"),
        project.join(QM_REL),
        project.join(LEGACY_WIKI_REL),
        project.join(STATUS_REL),
        project.join(DRAFTS_REL),
        project.join(LANCEDB_REL),
        project.join(SNAPSHOTS_REL),
        project.join(QM_DRAFTS_REL),
        project.join("soul.md"),
    ];
    for target in fail_paths {
        let res = ComponentRoots::from_project_with_probe(project, |p| {
            if p == target {
                Err("probe boom".to_string())
            } else if target == project.join(LEGACY_WIKI_REL) && p == project.join(QM_REL) {
                Ok(EntryProbe::Missing)
            } else {
                Ok(EntryProbe::Dir)
            }
        });
        assert!(res.is_err(), "expected err for {}", target.display());
    }

    // enumerate_entries 对每个缺失目录 fail-closed 返回 Err
    let dir = TempDirGuard::new("enum-miss");
    let missing = dir.path().join("absent");
    for setter in [
        |r: &mut ComponentRoots, p: PathBuf| r.drafts = Some(p),
        |r: &mut ComponentRoots, p: PathBuf| r.lancedb = Some(p),
        |r: &mut ComponentRoots, p: PathBuf| r.wiki = Some(p),
        |r: &mut ComponentRoots, p: PathBuf| r.snapshots = Some(p),
        |r: &mut ComponentRoots, p: PathBuf| r.qm_drafts = Some(p),
    ] {
        let mut roots = ComponentRoots::empty();
        setter(&mut roots, missing.clone());
        assert!(enumerate_entries(&roots).is_err());
    }

    // copy_and_hash 正常路径（cancel = None 与 Some(false)）
    let src_path = dir.path().join("payload.bin");
    fs::write(&src_path, b"payload-data-123").unwrap();
    let zip_path = dir.path().join("happy.zip");
    let mut zw = ZipWriter::new(fs::File::create(&zip_path).unwrap());
    zw.start_file("p1.bin", base_opts()).unwrap();
    let mut f1 = fs::File::open(&src_path).unwrap();
    let (len1, h1) = copy_and_hash(&mut f1, &mut zw, None).expect("copy None");
    assert_eq!(len1, 16);
    zw.start_file("p2.bin", base_opts()).unwrap();
    let mut f2 = fs::File::open(&src_path).unwrap();
    let flag = AtomicBool::new(false);
    let (len2, h2) = copy_and_hash(&mut f2, &mut zw, Some(&flag)).expect("copy false");
    assert_eq!(len2, 16);
    assert_eq!(h1, h2);
    zw.finish().unwrap();
}

#[cfg(unix)]
#[test]
fn w3b_unix_staged_roots_rejects_regular_file_as_staging_dir() {
    let dir = TempDirGuard::new("unix-staged-file");
    let file_path = dir.path().join("not-a-dir");
    fs::write(&file_path, b"x").unwrap();
    assert!(staged_roots(&file_path).is_err());
}

#[cfg(unix)]
#[test]
fn w3c4_unix_hash_stream_and_enumerate_dir_errors() {
    use std::os::unix::fs::PermissionsExt;

    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(self.1));
        }
    }

    let dir = TempDirGuard::new("unix-io-errs");
    let sub = dir.path().join("sub");
    std::fs::create_dir_all(&sub).unwrap();
    assert!(crate::canon::export_fs::stream_file_sha256(&sub).is_err());
    assert!(crate::canon::export_fs::hash_file(&sub).is_err());

    let locked = dir.path().join("locked");
    std::fs::create_dir_all(&locked).unwrap();
    let orig = std::fs::metadata(&locked).unwrap().permissions().mode();
    let _guard = RestoreMode(locked.clone(), orig);
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
    if std::fs::read_dir(&locked).is_err() {
        let res = crate::canon::export_fs::enumerate_dir(&locked, "drafts/");
        assert!(res.is_err());
    }
    drop(_guard);
}

#[cfg(windows)]
#[test]
fn w3c5_win_enumerate_dir_skips_junction_root_and_child() {
    let dir = TempDirGuard::new("w3c5-win-junc");
    let root = dir.path().join("proj");
    let outside = dir.path().join("outside");
    fs::create_dir_all(&root).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("secret.md"), "secret").unwrap();
    fs::write(root.join("ok.md"), "ok").unwrap();

    let child_link = root.join("link-dir");
    let mk_child = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&child_link)
        .arg(&outside)
        .status();
    if mk_child.is_ok_and(|s| s.success()) {
        assert!(enumerate_dir(&child_link, DRAFTS_PREFIX)
            .unwrap()
            .is_empty());
        let listed = enumerate_dir(&root, DRAFTS_PREFIX).expect("enumerate");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].0, "drafts/ok.md");
        let _ = fs::remove_dir(&child_link);
    }
}

#[test]
fn issue_182_component_roots_and_safe_staging_target_cover_novel_and_niko_buddy_configs() {
    let dir = TempDirGuard::new("issue182-cfg");
    let root = dir.path();

    // .novel/：保留账本与配置，排除 status.json、drafts/、snapshots/ 及运行态目录
    fs::create_dir_all(root.join(".novel/drafts")).unwrap();
    fs::create_dir_all(root.join(".novel/snapshots")).unwrap();
    fs::create_dir_all(root.join(".novel/audit")).unwrap();
    fs::create_dir_all(root.join(".novel/backups")).unwrap();
    fs::create_dir_all(root.join(".novel/ledgers")).unwrap();
    fs::write(root.join(".novel/status.json"), r#"{"chapter":3}"#).unwrap();
    fs::write(root.join(".novel/book-rules.json"), r#"{"rules":["r1"]}"#).unwrap();
    fs::write(root.join(".novel/story-compass.json"), r#"{"arc":1}"#).unwrap();
    fs::write(root.join(".novel/ledgers/subplot-board.json"), r#"{"s":1}"#).unwrap();
    fs::write(root.join(".novel/audit/trace.json"), r#"{"skip":true}"#).unwrap();
    fs::write(root.join(".novel/backups/old.json"), r#"{"skip":true}"#).unwrap();
    fs::write(root.join(".novel/drafts/d1.md"), "draft").unwrap();
    fs::write(root.join(".novel/snapshots/s1.json"), "{}").unwrap();
    fs::write(root.join(".novel/temp.bin"), b"binary").unwrap();

    // .niko-buddy/：保留用户配置与小型分析目录，排除 lancedb/、owner.json、project.json 与缓存目录
    fs::create_dir_all(root.join(".niko-buddy/lancedb")).unwrap();
    fs::create_dir_all(root.join(".niko-buddy/cache")).unwrap();
    fs::create_dir_all(root.join(".niko-buddy/book-analysis")).unwrap();
    fs::write(
        root.join(".niko-buddy/novel-config.json"),
        r#"{"pov":"3rd"}"#,
    )
    .unwrap();
    fs::write(
        root.join(".niko-buddy/writing-style.json"),
        r#"{"tone":"noir"}"#,
    )
    .unwrap();
    fs::write(
        root.join(".niko-buddy/book-analysis/ch1.json"),
        r#"{"score":9}"#,
    )
    .unwrap();
    fs::write(root.join(".niko-buddy/owner.json"), r#"{"pid":1}"#).unwrap();
    fs::write(root.join(".niko-buddy/project.json"), r#"{"id":"u1"}"#).unwrap();
    fs::write(root.join(".niko-buddy/fts-index.json"), r#"{"v":1}"#).unwrap();
    fs::write(root.join(".niko-buddy/cache/tmp.json"), r#"{"skip":true}"#).unwrap();
    fs::write(root.join(".niko-buddy/lancedb/data.bin"), b"lance").unwrap();

    let roots = ComponentRoots::from_project(root).expect("from_project");
    let entries = enumerate_entries(&roots).expect("enumerate_entries");
    let names: Vec<&str> = entries.iter().map(|(n, _)| n.as_str()).collect();

    assert!(names.contains(&"novel-configs/book-rules.json"));
    assert!(names.contains(&"novel-configs/story-compass.json"));
    assert!(names.contains(&"novel-configs/ledgers/subplot-board.json"));
    assert!(names.contains(&"niko-buddy-configs/novel-config.json"));
    assert!(names.contains(&"niko-buddy-configs/writing-style.json"));
    assert!(names.contains(&"niko-buddy-configs/book-analysis/ch1.json"));

    assert!(!names.contains(&"novel-configs/status.json"));
    assert!(!names.iter().any(|n| n.starts_with("novel-configs/audit/")));
    assert!(!names
        .iter()
        .any(|n| n.starts_with("novel-configs/backups/")));
    assert!(!names.iter().any(|n| n.starts_with("novel-configs/drafts/")));
    assert!(!names.contains(&"novel-configs/temp.bin"));
    assert!(!names.contains(&"niko-buddy-configs/owner.json"));
    assert!(!names.contains(&"niko-buddy-configs/project.json"));
    assert!(!names.contains(&"niko-buddy-configs/fts-index.json"));
    assert!(!names
        .iter()
        .any(|n| n.starts_with("niko-buddy-configs/cache/")));
    assert!(!names
        .iter()
        .any(|n| n.starts_with("niko-buddy-configs/lancedb/")));

    // has_any() 对仅含配置的根也返回 true
    let mut only_novel_cfg = ComponentRoots::empty();
    only_novel_cfg
        .novel_configs
        .push(("book-rules.json".into(), PathBuf::from("book-rules.json")));
    assert!(only_novel_cfg.has_any());

    let mut only_nb_cfg = ComponentRoots::empty();
    only_nb_cfg.niko_buddy_configs.push((
        "novel-config.json".into(),
        PathBuf::from("novel-config.json"),
    ));
    assert!(only_nb_cfg.has_any());

    // safe_staging_target 白名单放行与安全拦截校验
    let staging_canon = dir.path().canonicalize().unwrap();
    assert_eq!(
        safe_staging_target(&staging_canon, "novel-configs/book-rules.json")
            .unwrap()
            .unwrap(),
        staging_canon.join("novel-configs/book-rules.json")
    );
    assert_eq!(
        safe_staging_target(&staging_canon, "niko-buddy-configs/book-analysis/ch1.json")
            .unwrap()
            .unwrap(),
        staging_canon.join("niko-buddy-configs/book-analysis/ch1.json")
    );
    for forbidden in [
        "novel-configs/status.json",
        "novel-configs/./status.json",
        "novel-configs/drafts/a.md",
        "novel-configs/snapshots/s1.json",
        "novel-configs/audit/a.json",
        "novel-configs/evil.exe",
        "novel-configs/../status/status.json",
        "niko-buddy-configs/owner.json",
        "niko-buddy-configs/project.json",
        "niko-buddy-configs/lancedb/a.json",
        "niko-buddy-configs/.git/config.json",
    ] {
        assert!(
            safe_staging_target(&staging_canon, forbidden).is_err(),
            "must reject forbidden config entry: {forbidden}"
        );
    }
}
