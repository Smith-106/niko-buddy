// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct W3c6TempDir(PathBuf);

impl W3c6TempDir {
    fn new(tag: &str) -> Self {
        let p = std::env::temp_dir().join(format!(
            "nb-w3c6-export-fs-{tag}-{}-{}",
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

impl Drop for W3c6TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c6_read_entry_bytes_catches_spoofed_uncompressed_size() {
    let dir = W3c6TempDir::new("spoofed-zip");
    let zip_path = dir.path().join("spoofed.zip");
    {
        let f = fs::File::create(&zip_path).unwrap();
        let mut zw = ZipWriter::new(f);
        zw.start_file("bomb.txt", base_opts()).unwrap();
        // Highly compressible 200 bytes (Deflated stream emits 200 bytes regardless of header size).
        zw.write_all(&[b'A'; 200]).unwrap();
        zw.finish().unwrap();
    }

    // Rewrite uncompressed_size to 1 in both Local File Header (offset 22) and Central Directory (offset 24).
    let mut raw = fs::read(&zip_path).unwrap();
    let one = 1u32.to_le_bytes();
    let mut patched_lfh = false;
    let mut patched_cd = false;
    for i in 0..raw.len().saturating_sub(28) {
        if !patched_lfh && raw[i..i + 4] == [0x50, 0x4b, 0x03, 0x04] {
            raw[i + 22..i + 26].copy_from_slice(&one);
            patched_lfh = true;
        }
        if !patched_cd && raw[i..i + 4] == [0x50, 0x4b, 0x01, 0x02] {
            raw[i + 24..i + 28].copy_from_slice(&one);
            patched_cd = true;
        }
    }
    assert!(patched_lfh && patched_cd);
    fs::write(&zip_path, &raw).unwrap();

    // Case 1: actual_len > max_entry_bytes (L545).
    let mut archive1 = ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
    let mut total1 = 0u64;
    let err1 = read_entry_bytes(&mut archive1, 0, None, 5, &mut total1, 100)
        .expect_err("spoofed entry must trip actual entry limit");
    assert!(
        err1.contains("实际解压体积超过单条目上限") || err1.contains("解压读取失败"),
        "{err1}"
    );

    // Case 2: actual_len > remaining_total (L550).
    let mut archive2 = ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
    let mut total2 = 0u64;
    let err2 = read_entry_bytes(&mut archive2, 0, None, 100, &mut total2, 5)
        .expect_err("spoofed entry must trip actual total limit");
    assert!(
        err2.contains("累计实际解压体积超过总上限") || err2.contains("解压读取失败"),
        "{err2}"
    );
}

#[test]
fn w3c9_read_entry_bytes_zero_header_size_hits_streaming_caps() {
    let dir = W3c6TempDir::new("w3c9-zero-zip");
    let zip_path = dir.path().join("zero.zip");
    {
        let mut zw = ZipWriter::new(fs::File::create(&zip_path).unwrap());
        zw.start_file("bomb.txt", base_opts()).unwrap();
        zw.write_all(&[b'B'; 200]).unwrap();
        zw.finish().unwrap();
    }
    let mut raw = fs::read(&zip_path).unwrap();
    let zero = 0u32.to_le_bytes();
    let mut patched_lfh = false;
    let mut patched_cd = false;
    for i in 0..raw.len().saturating_sub(28) {
        if !patched_lfh && raw[i..i + 4] == [0x50, 0x4b, 0x03, 0x04] {
            raw[i + 22..i + 26].copy_from_slice(&zero);
            patched_lfh = true;
        }
        if !patched_cd && raw[i..i + 4] == [0x50, 0x4b, 0x01, 0x02] {
            raw[i + 24..i + 28].copy_from_slice(&zero);
            patched_cd = true;
        }
    }
    assert!(patched_lfh && patched_cd);
    fs::write(&zip_path, &raw).unwrap();

    // L545: streaming actual_len > max_entry_bytes when header uncompressed_size is 0.
    let mut arch1 = ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
    let mut total1 = 0u64;
    let err1 = read_entry_bytes(&mut arch1, 0, None, 5, &mut total1, 100)
        .expect_err("zero header must trip streaming max_entry_bytes");
    assert!(
        err1.contains("实际解压体积超过单条目上限") || err1.contains("解压读取失败"),
        "{err1}"
    );

    // L550: streaming actual_len > remaining_total when header uncompressed_size is 0.
    let mut arch2 = ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
    let mut total2 = 0u64;
    let err2 = read_entry_bytes(&mut arch2, 0, None, 100, &mut total2, 5)
        .expect_err("zero header must trip streaming remaining_total");
    assert!(
        err2.contains("累计实际解压体积超过总上限") || err2.contains("解压读取失败"),
        "{err2}"
    );
}

#[cfg(unix)]
#[test]
fn w3c6_unix_fifo_probe_copy_eisdir_and_staged_roots_enotdir_eacces() {
    use std::os::unix::fs::PermissionsExt;

    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
        }
    }

    let dir = W3c6TempDir::new("unix-fs");

    // 1) FIFO yields EntryProbe::Other (L185).
    let fifo = dir.path().join("pipe.fifo");
    let mk = std::process::Command::new("mkfifo").arg(&fifo).status();
    if mk.is_ok_and(|s| s.success()) {
        assert_eq!(probe_entry(&fifo).unwrap(), EntryProbe::Other);
    }

    // 2) Directory opened as File passed to copy_and_hash hits read() EISDIR (L428).
    let sub = dir.path().join("sub-dir");
    fs::create_dir_all(&sub).unwrap();
    let mut dir_f = fs::File::open(&sub).unwrap();
    let zp = dir.path().join("c.zip");
    let mut zw = ZipWriter::new(fs::File::create(&zp).unwrap());
    zw.start_file("a.bin", base_opts()).unwrap();
    assert!(copy_and_hash(&mut dir_f, &mut zw, None).is_err());
    drop(zw);

    // 3) hash_file / stream_file_sha256 on directory (L446, L486).
    assert!(hash_file(&sub).is_err());
    assert!(stream_file_sha256(&sub).is_err());

    // 4) staged_roots with regular file replacing `root-docs` / `status` hits ENOTDIR (L578, L585).
    let st1 = dir.path().join("st-root-docs-file");
    fs::create_dir_all(&st1).unwrap();
    fs::write(st1.join("root-docs"), b"blocker").unwrap();
    assert!(staged_roots(&st1).is_err());

    let st2 = dir.path().join("st-status-file");
    fs::create_dir_all(&st2).unwrap();
    fs::write(st2.join("status"), b"blocker").unwrap();
    assert!(staged_roots(&st2).is_err());

    // 5) Non-executable staging dir (chmod 0o600) hits probe_entry EACCES on staged_roots (L578, L585-L590).
    let st3 = dir.path().join("st-nox");
    fs::create_dir_all(st3.join("drafts")).unwrap();
    let orig = fs::metadata(&st3).unwrap().permissions().mode();
    let guard = RestoreMode(st3.clone(), orig);
    fs::set_permissions(&st3, fs::Permissions::from_mode(0o600)).unwrap();
    if fs::symlink_metadata(st3.join("drafts")).is_err() {
        assert!(staged_roots(&st3).is_err());
    }
    drop(guard);

    // 6) Non-executable parent dir on enumerate_dir root hits L319 check_symlink_or_reparse_point error.
    let parent_nox = dir.path().join("parent-nox");
    let child_dir = parent_nox.join("child");
    fs::create_dir_all(&child_dir).unwrap();
    let pmode = fs::metadata(&parent_nox).unwrap().permissions().mode();
    let pguard = RestoreMode(parent_nox.clone(), pmode);
    fs::set_permissions(&parent_nox, fs::Permissions::from_mode(0o600)).unwrap();
    if fs::symlink_metadata(&child_dir).is_err() {
        assert!(enumerate_dir(&child_dir, DRAFTS_PREFIX).is_err());
    }
    drop(pguard);
}

#[test]
fn w3c8_component_roots_probe_matrix_and_corrupt_zip_stream() {
    let project = Path::new("/virtual-w3c8-proj");

    // 1) L237-298: root probe variations (Symlink, File, Other, Missing, Err).
    for kind in [EntryProbe::File, EntryProbe::Other, EntryProbe::Missing] {
        let mut map = std::collections::HashMap::new();
        map.insert(project.to_path_buf(), kind);
        map.insert(project.join(QM_REL), EntryProbe::Dir);
        let roots = ComponentRoots::from_project_with_probe(project, |p| {
            Ok(map.get(p).copied().unwrap_or(EntryProbe::Missing))
        })
        .unwrap();
        assert_eq!(roots.wiki, Some(project.join(QM_REL)));
    }
    let sym_root = ComponentRoots::from_project_with_probe(project, |p| {
        if p == project {
            Ok(EntryProbe::Symlink)
        } else {
            Ok(EntryProbe::Dir)
        }
    })
    .unwrap();
    assert!(!sym_root.has_any());

    // 2) novel_dir_ok / niko_dir_ok false blocks child File/Dir components.
    for non_dir in [
        EntryProbe::Missing,
        EntryProbe::File,
        EntryProbe::Symlink,
        EntryProbe::Other,
    ] {
        let mut map = std::collections::HashMap::new();
        map.insert(project.to_path_buf(), EntryProbe::Dir);
        map.insert(project.join(".novel"), non_dir);
        map.insert(project.join(".niko-buddy"), non_dir);
        map.insert(project.join(STATUS_REL), EntryProbe::File);
        map.insert(project.join(DRAFTS_REL), EntryProbe::Dir);
        map.insert(project.join(LANCEDB_REL), EntryProbe::Dir);
        map.insert(project.join(SNAPSHOTS_REL), EntryProbe::Dir);
        map.insert(project.join(QM_DRAFTS_REL), non_dir);
        map.insert(
            project.join(QM_REL),
            if matches!(non_dir, EntryProbe::File | EntryProbe::Other) {
                EntryProbe::Symlink
            } else {
                non_dir
            },
        );
        map.insert(project.join(LEGACY_WIKI_REL), EntryProbe::Dir);
        map.insert(project.join("soul.md"), non_dir);
        let roots = ComponentRoots::from_project_with_probe(project, |p| {
            Ok(map.get(p).copied().unwrap_or(EntryProbe::Missing))
        })
        .unwrap();
        assert!(roots.status.is_none());
        assert!(roots.drafts.is_none());
        assert!(roots.lancedb.is_none());
        assert!(roots.snapshots.is_none());
        assert!(roots.qm_drafts.is_none());
        if non_dir == EntryProbe::Missing {
            assert_eq!(roots.wiki, Some(project.join(LEGACY_WIKI_REL)));
        } else {
            assert!(roots.wiki.is_none());
        }
        if non_dir == EntryProbe::File {
            assert_eq!(roots.root_docs.len(), 1);
        } else {
            assert!(roots.root_docs.is_empty());
        }
    }

    // 3) Legacy wiki non-Dir variants: Missing/Symlink -> Ok(None); File/Other -> Err (Issue #96).
    for non_dir in [EntryProbe::Missing, EntryProbe::Symlink] {
        let mut map = std::collections::HashMap::new();
        map.insert(project.to_path_buf(), EntryProbe::Dir);
        map.insert(project.join(QM_REL), EntryProbe::Missing);
        map.insert(project.join(LEGACY_WIKI_REL), non_dir);
        let roots = ComponentRoots::from_project_with_probe(project, |p| {
            Ok(map.get(p).copied().unwrap_or(EntryProbe::Missing))
        })
        .unwrap();
        assert!(roots.wiki.is_none());
    }
    for bad_kind in [EntryProbe::File, EntryProbe::Other] {
        let mut map = std::collections::HashMap::new();
        map.insert(project.to_path_buf(), EntryProbe::Dir);
        map.insert(project.join(QM_REL), EntryProbe::Missing);
        map.insert(project.join(LEGACY_WIKI_REL), bad_kind);
        assert!(ComponentRoots::from_project_with_probe(project, |p| {
            Ok(map.get(p).copied().unwrap_or(EntryProbe::Missing))
        })
        .is_err());
    }

    // 4) Err propagation on every probed path including schema.md and purpose.md.
    for fail_path in [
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
        project.join("schema.md"),
        project.join("purpose.md"),
    ] {
        let res = ComponentRoots::from_project_with_probe(project, |p| {
            if p == fail_path {
                Err("w3c8 probe err".to_string())
            } else if fail_path == project.join(LEGACY_WIKI_REL) && p == project.join(QM_REL) {
                Ok(EntryProbe::Missing)
            } else {
                Ok(EntryProbe::Dir)
            }
        });
        assert!(res.is_err(), "expected error for {}", fail_path.display());
    }

    // 5) L189: probe_entry non-NotFound error via interior NUL byte.
    assert!(probe_entry(Path::new("w3c8\0bad")).is_err());

    // 6) L391-405: enumerate_entries fails closed on missing dir for each dir component.
    let dir = W3c6TempDir::new("w3c8-enum");
    let absent = dir.path().join("absent");
    for idx in 0..5 {
        let mut roots = ComponentRoots::empty();
        match idx {
            0 => roots.drafts = Some(absent.clone()),
            1 => roots.lancedb = Some(absent.clone()),
            2 => roots.wiki = Some(absent.clone()),
            3 => roots.snapshots = Some(absent.clone()),
            _ => roots.qm_drafts = Some(absent.clone()),
        }
        assert!(enumerate_entries(&roots).is_err());
    }

    // 7) L540-541: corrupted Deflate payload inside zip triggers read_to_end error.
    let zip_path = dir.path().join("corrupt-deflate.zip");
    {
        let mut zw = ZipWriter::new(fs::File::create(&zip_path).unwrap());
        zw.start_file("data.txt", base_opts()).unwrap();
        let payload = b"The quick brown fox jumps over the lazy dog 0123456789abcdef".repeat(4);
        zw.write_all(&payload).unwrap();
        zw.finish().unwrap();
    }
    let mut raw = fs::read(&zip_path).unwrap();
    let fname_len = u16::from_le_bytes([raw[26], raw[27]]) as usize;
    let extra_len = u16::from_le_bytes([raw[28], raw[29]]) as usize;
    let data_offset = 30 + fname_len + extra_len;
    assert!(data_offset < raw.len());
    raw[data_offset] ^= 0xFF;
    fs::write(&zip_path, &raw).unwrap();
    let mut archive = ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
    let mut total = 0u64;
    assert!(read_entry_bytes(&mut archive, 0, None, 1024, &mut total, 4096).is_err());
}

#[cfg(unix)]
#[test]
fn w3c8_unix_enumerate_dir_non_exec_subdir_and_probe_eacces() {
    use std::os::unix::fs::PermissionsExt;

    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
        }
    }

    let dir = W3c6TempDir::new("w3c8-unix-enum");

    // 1) Subdir with mode 0o400 (readable, non-executable): WalkDir yields child name,
    //    then symlink_metadata fails with EACCES inside filter_entry (L338-344, L350-355).
    let root_r = dir.path().join("root-r");
    let sub_r = root_r.join("sub");
    fs::create_dir_all(&sub_r).unwrap();
    fs::write(sub_r.join("secret.md"), b"secret").unwrap();
    let orig_r = fs::metadata(&sub_r).unwrap().permissions().mode();
    let guard_r = RestoreMode(sub_r.clone(), orig_r);
    fs::set_permissions(&sub_r, fs::Permissions::from_mode(0o400)).unwrap();
    if fs::symlink_metadata(sub_r.join("secret.md")).is_err() {
        assert!(enumerate_dir(&root_r, DRAFTS_PREFIX).is_err());
    }
    drop(guard_r);

    // 2) Subdir with mode 0o000: WalkDir read_dir fails (L356).
    let root_0 = dir.path().join("root-0");
    let sub_0 = root_0.join("sub");
    fs::create_dir_all(&sub_0).unwrap();
    let orig_0 = fs::metadata(&sub_0).unwrap().permissions().mode();
    let guard_0 = RestoreMode(sub_0.clone(), orig_0);
    fs::set_permissions(&sub_0, fs::Permissions::from_mode(0o000)).unwrap();
    if fs::read_dir(&sub_0).is_err() {
        assert!(enumerate_dir(&root_0, DRAFTS_PREFIX).is_err());
    }
    drop(guard_0);

    // 3) Parent dir with mode 0o600: probe_entry on child hits non-NotFound EACCES (L189).
    let p_nox = dir.path().join("p-nox");
    let child = p_nox.join("child");
    fs::create_dir_all(&child).unwrap();
    let orig_p = fs::metadata(&p_nox).unwrap().permissions().mode();
    let guard_p = RestoreMode(p_nox.clone(), orig_p);
    fs::set_permissions(&p_nox, fs::Permissions::from_mode(0o600)).unwrap();
    if fs::symlink_metadata(&child).is_err() {
        assert!(probe_entry(&child).is_err());
    }
    drop(guard_p);
}

#[test]
fn w3c10_enumerate_dir_with_check_and_copy_write_err() {
    use std::cell::Cell;

    let dir = W3c6TempDir::new("w3c10-enum-check");

    // 1) Root check returning Err (L319).
    let root = dir.path().join("root-err");
    fs::create_dir_all(&root).unwrap();
    let err_root = enumerate_dir_with_check(&root, DRAFTS_PREFIX, &|_| Err("root err".into()))
        .expect_err("root check err must fail");
    assert!(err_root.contains("root err"), "{err_root}");

    // 2) Child entry returning Ok(true) is skipped (L339).
    let root_skip = dir.path().join("root-skip");
    fs::create_dir_all(&root_skip).unwrap();
    let keep = root_skip.join("keep.md");
    let skip = root_skip.join("skip.md");
    fs::write(&keep, b"keep").unwrap();
    fs::write(&skip, b"skip").unwrap();
    let listed = enumerate_dir_with_check(&root_skip, DRAFTS_PREFIX, &|p| Ok(p == skip)).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].0, "drafts/keep.md");

    // 3) 2-file dir where 1st non-root check returns Err (hits L342-343, L330, L350-355/L374-379).
    let calls2 = Cell::new(0usize);
    let err2 = enumerate_dir_with_check(&root_skip, DRAFTS_PREFIX, &|_| {
        let n = calls2.get() + 1;
        calls2.set(n);
        if n == 2 {
            Err("first child err".into())
        } else {
            Ok(false)
        }
    })
    .expect_err("first child err must fail");
    assert!(err2.contains("first child err"), "{err2}");

    // 4) 1-file dir where that entry returns Err (hits L374-379).
    let root_one = dir.path().join("root-one");
    fs::create_dir_all(&root_one).unwrap();
    fs::write(root_one.join("only.md"), b"only").unwrap();
    let calls1 = Cell::new(0usize);
    let err1 = enumerate_dir_with_check(&root_one, DRAFTS_PREFIX, &|_| {
        let n = calls1.get() + 1;
        calls1.set(n);
        if n == 2 {
            Err("only child err".into())
        } else {
            Ok(false)
        }
    })
    .expect_err("only child err must fail");
    assert!(err1.contains("only child err"), "{err1}");

    // 5) Loop re-check (3rd check: root -> filter_entry -> loop) returning Ok(true) (L363-364).
    let calls_skip = Cell::new(0usize);
    let rechecked_skip = enumerate_dir_with_check(&root_one, DRAFTS_PREFIX, &|_| {
        let n = calls_skip.get() + 1;
        calls_skip.set(n);
        Ok(n == 3)
    })
    .unwrap();
    assert!(rechecked_skip.is_empty());

    // 6) Loop re-check (3rd check) returning Err (L363).
    let calls_err = Cell::new(0usize);
    let rechecked_err = enumerate_dir_with_check(&root_one, DRAFTS_PREFIX, &|_| {
        let n = calls_err.get() + 1;
        calls_err.set(n);
        if n == 3 {
            Err("recheck err".into())
        } else {
            Ok(false)
        }
    })
    .expect_err("recheck err must fail");
    assert!(rechecked_err.contains("recheck err"), "{rechecked_err}");

    // 7) copy_and_hash hitting L433 write_all Err via ZipWriter without start_file.
    let src_path = dir.path().join("payload.bin");
    fs::write(&src_path, b"hello copy_and_hash").unwrap();
    let mut src_file = fs::File::open(&src_path).unwrap();
    let mut zw = ZipWriter::new(fs::File::create(dir.path().join("no-entry.zip")).unwrap());
    let write_err = copy_and_hash(&mut src_file, &mut zw, None)
        .expect_err("write without start_file must fail");
    assert!(write_err.contains("写入 zip 失败"), "{write_err}");
}
