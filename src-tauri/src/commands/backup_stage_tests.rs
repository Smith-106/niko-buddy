// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::io::Write;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(tag: &str) -> Self {
        let short_id = &uuid::Uuid::new_v4().simple().to_string()[..8];
        let raw =
            std::env::temp_dir().join(format!("nb-bs-{tag}-{}-{short_id}", std::process::id()));
        fs::create_dir_all(&raw).expect("create temp test dir");
        let path = fs::canonicalize(&raw).unwrap_or(raw);
        Self { path }
    }

    fn join(&self, rel: &str) -> PathBuf {
        self.path.join(rel)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn create_zip(zip_path: &Path, dirs: &[&str], files: &[(&str, &[u8])]) {
    let file = fs::File::create(zip_path).expect("create zip file");
    let mut zip = ZipWriter::new(file);
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    for dir in dirs {
        zip.add_directory(*dir, opts).expect("add zip directory");
    }
    for (name, payload) in files {
        zip.start_file(*name, opts).expect("start zip file");
        zip.write_all(payload).expect("write zip payload");
    }
    zip.finish().expect("finish zip");
}

fn open_zip(zip_path: &Path) -> ZipArchive<fs::File> {
    ZipArchive::new(fs::File::open(zip_path).expect("open zip")).expect("parse zip archive")
}

#[test]
fn stage_zip_entries_handles_empty_plan() {
    let dir = TempDir::new("stage-empty");
    let zip_path = dir.join("empty.zip");
    create_zip(&zip_path, &[], &[]);

    let target = dir.join("live");
    fs::create_dir_all(&target).expect("create live dir");
    let staging = dir.join("staging");

    let mut archive = open_zip(&zip_path);
    let staged = stage_zip_entries_to_dir(&mut archive, &[], &target, &staging, 1024, 4096)
        .expect("empty plan should succeed");
    assert!(staged.is_empty());
    assert!(staging.is_dir());
}

#[test]
fn stage_zip_entries_stages_nested_dirs_and_files_without_touching_live() {
    let dir = TempDir::new("stage-nested");
    let zip_path = dir.join("nested.zip");
    let bin_bytes: [u8; 6] = [0x00, 0x01, 0xfe, 0xff, 0x7f, 0x80];
    create_zip(
        &zip_path,
        &["sub/", "sub/empty/"],
        &[
            ("root.md", b"# Root"),
            ("sub/chapter1.md", "第一章内容".as_bytes()),
            ("sub/empty/zero.bin", b""),
            ("preexisting/doc.md", b"under-existing-parent"),
            ("deep/bin.dat", &bin_bytes),
        ],
    );

    let target = dir.join("live");
    fs::create_dir_all(target.join("preexisting")).expect("create preexisting live parent");
    let staging = dir.join("staging");

    let planned = [
        ("sub/".to_string(), target.join("sub"), true),
        (
            "sub/empty/".to_string(),
            target.join("sub").join("empty"),
            true,
        ),
        ("root.md".to_string(), target.join("root.md"), false),
        (
            "sub/chapter1.md".to_string(),
            target.join("sub").join("chapter1.md"),
            false,
        ),
        (
            "sub/empty/zero.bin".to_string(),
            target.join("sub").join("empty").join("zero.bin"),
            false,
        ),
        (
            "preexisting/doc.md".to_string(),
            target.join("preexisting").join("doc.md"),
            false,
        ),
        (
            "deep/bin.dat".to_string(),
            target.join("deep").join("bin.dat"),
            false,
        ),
    ];

    let mut archive = open_zip(&zip_path);
    let staged = stage_zip_entries_to_dir(&mut archive, &planned, &target, &staging, 1024, 4096)
        .expect("staging multi-level archive should succeed");

    assert_eq!(staged.len(), 7);
    assert!(staged[0].2);
    assert!(staged[1].2);
    assert!(!staged[2].2);
    assert_eq!(fs::read(&staged[2].0).expect("read staged root"), b"# Root");
    assert_eq!(
        fs::read_to_string(&staged[3].0).expect("read staged ch1"),
        "第一章内容"
    );
    assert!(fs::read(&staged[4].0).expect("read staged zero").is_empty());
    assert_eq!(
        fs::read(&staged[5].0).expect("read staged preexisting"),
        b"under-existing-parent"
    );
    assert_eq!(
        fs::read(&staged[6].0).expect("read staged binary"),
        bin_bytes
    );

    // 暂存阶段绝不得污染现役目标目录。
    assert!(!target.join("root.md").exists());
    assert!(!target.join("sub").exists());
    assert!(!target.join("preexisting").join("doc.md").exists());
    assert!(!target.join("deep").exists());
}

#[test]
fn stage_zip_entries_enforces_entry_and_total_byte_limits() {
    let dir = TempDir::new("stage-limits");
    let zip_path = dir.join("limits.zip");
    create_zip(&zip_path, &[], &[("a.txt", b"12345"), ("b.txt", b"67890")]);

    let target = dir.join("live");
    fs::create_dir_all(&target).expect("create live dir");
    let planned = [
        ("a.txt".to_string(), target.join("a.txt"), false),
        ("b.txt".to_string(), target.join("b.txt"), false),
    ];

    // 精确等于上限（单条目 5 字节、总计 10 字节）应放行。
    let staging_exact = dir.join("staging-exact");
    let mut archive_exact = open_zip(&zip_path);
    let ok = stage_zip_entries_to_dir(&mut archive_exact, &planned, &target, &staging_exact, 5, 10)
        .expect("exact boundary should pass");
    assert_eq!(ok.len(), 2);

    // 单条目超出 max_entry_bytes -> 拦截并清理暂存文件。
    let staging_entry = dir.join("staging-entry-over");
    let mut archive_entry = open_zip(&zip_path);
    let err_entry = stage_zip_entries_to_dir(
        &mut archive_entry,
        &planned,
        &target,
        &staging_entry,
        4,
        100,
    )
    .expect_err("entry over max_entry_bytes must fail");
    assert!(
        err_entry.contains("解压体积超过安全上限"),
        "unexpected error: {err_entry}"
    );
    assert!(
        !staging_entry.join("a.txt").exists(),
        "超限条目暂存文件必须被清理"
    );

    // 单条目合法但累计超出 max_total_bytes -> 第 2 个条目触发上限并清理自身暂存文件。
    let staging_total = dir.join("staging-total-over");
    let mut archive_total = open_zip(&zip_path);
    let err_total =
        stage_zip_entries_to_dir(&mut archive_total, &planned, &target, &staging_total, 10, 8)
            .expect_err("cumulative total over max_total_bytes must fail");
    assert!(
        err_total.contains("解压体积超过安全上限"),
        "unexpected error: {err_total}"
    );
    assert!(
        !staging_total.join("b.txt").exists(),
        "超总限条目暂存文件必须被清理"
    );
}

#[test]
fn stage_zip_entries_rejects_invalid_paths_missing_entries_and_staging_conflicts() {
    let dir = TempDir::new("stage-errors");
    let zip_path = dir.join("sample.zip");
    create_zip(
        &zip_path,
        &["a/sub/", "slot/"],
        &[("a", b"file-a"), ("a/child.txt", b"child"), ("slot", b"s")],
    );

    let target = dir.join("live");
    fs::create_dir_all(&target).expect("create live");

    // 1. staging_files_root 被普通文件阻塞 -> 创建导入暂存目录失败。
    let blocker = dir.join("blocker-file");
    fs::write(&blocker, "block").expect("write blocker");
    let mut archive = open_zip(&zip_path);
    let err_root = stage_zip_entries_to_dir(
        &mut archive,
        &[],
        &target,
        &blocker.join("staging"),
        1024,
        4096,
    )
    .expect_err("blocked staging root must fail");
    assert!(err_root.contains("创建导入暂存目录失败"), "{err_root}");

    // 2. live_dest 位于 canonical_target 之外 -> 安全拦截。
    let outside = dir.join("outside.txt");
    let err_outside = stage_zip_entries_to_dir(
        &mut archive,
        &[("a".to_string(), outside, false)],
        &target,
        &dir.join("st-outside"),
        1024,
        4096,
    )
    .expect_err("live_dest outside target must fail");
    assert!(err_outside.contains("安全拦截"), "{err_outside}");

    // 3. live_dest 含 `..` 路径遍历 -> 安全拦截。
    let err_trav = stage_zip_entries_to_dir(
        &mut archive,
        &[("a".to_string(), target.join("..").join("escape.txt"), false)],
        &target,
        &dir.join("st-trav"),
        1024,
        4096,
    )
    .expect_err("traversal live_dest must fail");
    assert!(err_trav.contains("安全拦截"), "{err_trav}");

    // 4. 相对 live_dest 搭配绝对 canonical_target -> 命中 strip_prefix 失败分支。
    let err_rel = stage_zip_entries_to_dir(
        &mut archive,
        &[("a".to_string(), PathBuf::from("relative/file.txt"), false)],
        &target,
        &dir.join("st-rel"),
        1024,
        4096,
    )
    .expect_err("relative live_dest must fail strip_prefix");
    assert!(err_rel.contains("无法计算目标相对路径"), "{err_rel}");

    // 5. zip 中缺失的条目名 -> 打开 zip 内文件失败。
    let err_missing = stage_zip_entries_to_dir(
        &mut archive,
        &[("no-such-entry.md".to_string(), target.join("x.md"), false)],
        &target,
        &dir.join("st-missing"),
        1024,
        4096,
    )
    .expect_err("missing zip entry must fail");
    assert!(err_missing.contains("打开 zip 内文件"), "{err_missing}");

    // 6. 先暂存文件 a，再暂存目录 a/sub -> 创建暂存目录失败。
    let err_dir_conflict = stage_zip_entries_to_dir(
        &mut archive,
        &[
            ("a".to_string(), target.join("a"), false),
            ("a/sub/".to_string(), target.join("a").join("sub"), true),
        ],
        &target,
        &dir.join("st-dir-conflict"),
        1024,
        4096,
    )
    .expect_err("dir entry under staged regular file must fail");
    assert!(
        err_dir_conflict.contains("创建暂存目录失败"),
        "{err_dir_conflict}"
    );

    // 7. 先暂存文件 a，再暂存文件 a/child.txt -> 创建暂存父目录失败。
    let err_parent_conflict = stage_zip_entries_to_dir(
        &mut archive,
        &[
            ("a".to_string(), target.join("a"), false),
            (
                "a/child.txt".to_string(),
                target.join("a").join("child.txt"),
                false,
            ),
        ],
        &target,
        &dir.join("st-parent-conflict"),
        1024,
        4096,
    )
    .expect_err("file entry whose staged parent is a file must fail");
    assert!(
        err_parent_conflict.contains("创建暂存父目录失败"),
        "{err_parent_conflict}"
    );

    // 8. 先暂存目录 slot/，再暂存同名文件 slot -> 创建暂存文件失败。
    let err_file_conflict = stage_zip_entries_to_dir(
        &mut archive,
        &[
            ("slot/".to_string(), target.join("slot"), true),
            ("slot".to_string(), target.join("slot"), false),
        ],
        &target,
        &dir.join("st-file-conflict"),
        1024,
        4096,
    )
    .expect_err("file entry colliding with staged dir must fail");
    assert!(
        err_file_conflict.contains("创建暂存文件失败"),
        "{err_file_conflict}"
    );
}

#[test]
fn stage_zip_entries_cleans_up_partial_file_on_corrupted_zip_crc() {
    let dir = TempDir::new("stage-crc");
    let zip_path = dir.join("corrupt.zip");
    let sentinel = b"STAGE-CRC-CORRUPT-SENTINEL-PAYLOAD";
    create_zip(&zip_path, &[], &[("bad.txt", sentinel)]);

    let mut raw = fs::read(&zip_path).expect("read zip bytes");
    let pos = raw
        .windows(sentinel.len())
        .position(|w| w == sentinel)
        .expect("locate sentinel payload in stored zip");
    raw[pos] ^= 0xFF;
    fs::write(&zip_path, raw).expect("write corrupted zip");

    let target = dir.join("live");
    fs::create_dir_all(&target).expect("create live");
    let staging = dir.join("staging");

    let mut archive = open_zip(&zip_path);
    let err = stage_zip_entries_to_dir(
        &mut archive,
        &[("bad.txt".to_string(), target.join("bad.txt"), false)],
        &target,
        &staging,
        1024,
        4096,
    )
    .expect_err("corrupted CRC payload must fail staging");
    assert!(err.contains("解压写入文件失败"), "{err}");
    assert!(
        !staging.join("bad.txt").exists(),
        "损坏条目暂存残留必须被清理"
    );
}

#[cfg(unix)]
#[test]
fn stage_zip_entries_rejects_symlink_target_and_symlink_ancestor() {
    use std::os::unix::fs::symlink;

    let dir = TempDir::new("stage-sym");
    let zip_path = dir.join("sym.zip");
    create_zip(
        &zip_path,
        &[],
        &[("link_dir/pwn.txt", b"x"), ("link_file.txt", b"y")],
    );

    let outside = dir.join("outside");
    fs::create_dir_all(&outside).expect("create outside");
    let outside_file = outside.join("secret.txt");
    fs::write(&outside_file, "keep").expect("write outside secret");

    let target = dir.join("live");
    fs::create_dir_all(&target).expect("create live");
    symlink(&outside, target.join("link_dir")).expect("create dir symlink");
    symlink(&outside_file, target.join("link_file.txt")).expect("create file symlink");

    let mut archive = open_zip(&zip_path);
    let err_dir = stage_zip_entries_to_dir(
        &mut archive,
        &[(
            "link_dir/pwn.txt".to_string(),
            target.join("link_dir").join("pwn.txt"),
            false,
        )],
        &target,
        &dir.join("st-1"),
        1024,
        4096,
    )
    .expect_err("symlink ancestor must be blocked");
    assert!(err_dir.contains("安全拦截"), "{err_dir}");
    assert!(!outside.join("pwn.txt").exists());

    let err_file = stage_zip_entries_to_dir(
        &mut archive,
        &[(
            "link_file.txt".to_string(),
            target.join("link_file.txt"),
            false,
        )],
        &target,
        &dir.join("st-2"),
        1024,
        4096,
    )
    .expect_err("symlink target file must be blocked");
    assert!(err_file.contains("安全拦截"), "{err_file}");
    assert_eq!(fs::read_to_string(&outside_file).unwrap(), "keep");
}

#[test]
fn commit_staged_entries_handles_empty_new_and_overwrite_batches() {
    let dir = TempDir::new("commit-ok");
    let target = dir.join("live");
    fs::create_dir_all(&target).expect("create live");
    let backup_root = dir.join("backups");

    // 1. 空列表提交 -> Ok(0)。
    let count_empty = commit_staged_entries_with_rollback(&target, &backup_root, &[])
        .expect("empty commit succeeds");
    assert_eq!(count_empty, 0);

    // 2. 既有文件覆写 + 全新目录与全新嵌套文件。
    let existing = target.join("existing.md");
    fs::write(&existing, "old-version").expect("write existing");

    let staging = dir.join("staged");
    fs::create_dir_all(staging.join("empty_dir")).expect("create staged dir");
    let s_existing = staging.join("existing.md");
    let s_new = staging.join("new.md");
    fs::write(&s_existing, "new-version").expect("write staged existing");
    fs::write(&s_new, "brand-new").expect("write staged new");

    let entries = [
        (
            staging.join("empty_dir"),
            target.join("sub").join("empty_dir"),
            true,
        ),
        (s_existing.clone(), existing.clone(), false),
        (
            s_new.clone(),
            target.join("sub").join("nested").join("new.md"),
            false,
        ),
    ];

    let written = commit_staged_entries_with_rollback(&target, &backup_root, &entries)
        .expect("mixed commit should succeed");
    assert_eq!(written, 2, "目录条目不计入 written 文件数");
    assert!(target.join("sub").join("empty_dir").is_dir());
    assert_eq!(fs::read_to_string(&existing).unwrap(), "new-version");
    assert_eq!(
        fs::read_to_string(target.join("sub").join("nested").join("new.md")).unwrap(),
        "brand-new"
    );
    assert!(!s_existing.exists());
    assert!(!s_new.exists());
    assert_eq!(
        fs::read_to_string(backup_root.join("orig-1.bak")).unwrap(),
        "old-version"
    );
}

#[test]
fn commit_staged_entries_rolls_back_created_and_overwritten_files_on_failure() {
    let dir = TempDir::new("commit-rollback");
    let target = dir.join("live");
    fs::create_dir_all(&target).expect("create live");
    let backup_root = dir.join("backups");
    let staging = dir.join("staged");
    fs::create_dir_all(&staging).expect("create staging");

    let existing = target.join("existing.md");
    fs::write(&existing, "ORIGINAL-KEEP").expect("write existing");

    let s_new = staging.join("new.md");
    let s_over = staging.join("existing.md");
    fs::write(&s_new, "CREATED-SHOULD-BE-REMOVED").expect("write staged new");
    fs::write(&s_over, "OVERWRITTEN-SHOULD-ROLLBACK").expect("write staged overwrite");

    let entries = [
        (staging.join("dir_slot"), target.join("fresh_dir"), true),
        (s_new, target.join("fresh_dir").join("new.md"), false),
        (s_over, existing.clone(), false),
        (
            staging.join("does-not-exist.md"),
            target.join("boom.md"),
            false,
        ),
    ];

    let (err_msg, preserved) = commit_staged_entries_with_rollback(&target, &backup_root, &entries)
        .expect_err("missing staged source must trigger rollback");
    assert!(err_msg.contains("创建目标文件失败"), "{err_msg}");
    assert!(
        preserved.is_empty(),
        "完整回滚不应留下未恢复备份: {preserved:?}"
    );
    assert!(
        !target.join("fresh_dir").join("new.md").exists(),
        "新建文件必须在回滚中删除"
    );
    assert_eq!(
        fs::read_to_string(&existing).unwrap(),
        "ORIGINAL-KEEP",
        "被覆写文件必须恢复原内容"
    );
    assert!(
        !backup_root.join("orig-2.bak").exists(),
        "成功恢复后的备份文件应已被清理"
    );
}

#[test]
fn commit_staged_entries_covers_backup_dir_parent_dir_and_live_conflicts() {
    let dir = TempDir::new("commit-conflicts");
    let target = dir.join("live");
    fs::create_dir_all(&target).expect("create live");
    let staging = dir.join("staged");
    fs::create_dir_all(&staging).expect("create staging");

    // 1. backup_root 被普通文件阻塞 -> 创建回滚备份目录失败。
    let blocker = dir.join("backup-blocker");
    fs::write(&blocker, "x").expect("write blocker");
    let (err_bak_dir, preserved_bak) =
        commit_staged_entries_with_rollback(&target, &blocker.join("bak"), &[])
            .expect_err("blocked backup_root must fail");
    assert!(
        err_bak_dir.contains("创建回滚备份目录失败"),
        "{err_bak_dir}"
    );
    assert!(preserved_bak.is_empty());

    // 2. 目录条目目标被普通文件占用 -> 创建目录失败并回滚前序新建文件。
    let live_blocker = target.join("file-blocker");
    fs::write(&live_blocker, "blocker").expect("write live_blocker");
    let s1 = staging.join("s1.md");
    fs::write(&s1, "temp1").expect("write s1");
    let (err_dir, _) = commit_staged_entries_with_rollback(
        &target,
        &dir.join("bak-dir"),
        &[
            (s1, target.join("rolled-1.md"), false),
            (staging.join("unused"), live_blocker.clone(), true),
        ],
    )
    .expect_err("dir entry colliding with regular file must fail");
    assert!(err_dir.contains("创建目录失败"), "{err_dir}");
    assert!(!target.join("rolled-1.md").exists());

    // 3. 文件条目父路径被普通文件占用 -> 创建父目录失败并回滚。
    let s2 = staging.join("s2.md");
    let s2_child = staging.join("s2_child.md");
    fs::write(&s2, "temp2").expect("write s2");
    fs::write(&s2_child, "child").expect("write s2_child");
    let (err_parent, _) = commit_staged_entries_with_rollback(
        &target,
        &dir.join("bak-parent"),
        &[
            (s2, target.join("rolled-2.md"), false),
            (s2_child, live_blocker.join("child.md"), false),
        ],
    )
    .expect_err("file entry with regular-file parent must fail");
    assert!(err_parent.contains("创建父目录失败"), "{err_parent}");
    assert!(!target.join("rolled-2.md").exists());

    // 4. 文件条目目标为已存在目录 -> 创建目标文件失败并回滚。
    let live_dir = target.join("already-a-dir");
    fs::create_dir_all(&live_dir).expect("create live_dir");
    let s3 = staging.join("s3.md");
    let s3_bad = staging.join("s3_bad.md");
    fs::write(&s3, "temp3").expect("write s3");
    fs::write(&s3_bad, "cannot-replace-dir").expect("write s3_bad");
    let (err_live_dir, _) = commit_staged_entries_with_rollback(
        &target,
        &dir.join("bak-livedir"),
        &[
            (s3, target.join("rolled-3.md"), false),
            (s3_bad, live_dir, false),
        ],
    )
    .expect_err("renaming file over existing directory must fail");
    assert!(err_live_dir.contains("创建目标文件失败"), "{err_live_dir}");
    assert!(!target.join("rolled-3.md").exists());

    // 5. 备份目标 orig-1.bak 被目录占用 -> 备份现有文件失败并回滚前序条目。
    let existing_f = target.join("exist-bak-fail.md");
    fs::write(&existing_f, "keep-me").expect("write existing_f");
    let bak_conflict_root = dir.join("bak-rename-fail");
    fs::create_dir_all(bak_conflict_root.join("orig-1.bak"))
        .expect("pre-create dir blocking orig-1.bak");
    let s4 = staging.join("s4.md");
    let s4_over = staging.join("s4_over.md");
    fs::write(&s4, "temp4").expect("write s4");
    fs::write(&s4_over, "new4").expect("write s4_over");
    let (err_bak_fail, _) = commit_staged_entries_with_rollback(
        &target,
        &bak_conflict_root,
        &[
            (s4, target.join("rolled-4.md"), false),
            (s4_over, existing_f.clone(), false),
        ],
    )
    .expect_err("rename to blocked backup path must fail");
    assert!(err_bak_fail.contains("备份现有文件失败"), "{err_bak_fail}");
    assert!(!target.join("rolled-4.md").exists());
    assert_eq!(fs::read_to_string(&existing_f).unwrap(), "keep-me");

    // 6. live_dest 越出 canonical_target -> 安全拦截并回滚。
    let s5 = staging.join("s5.md");
    let s5_out = staging.join("s5_out.md");
    fs::write(&s5, "temp5").expect("write s5");
    fs::write(&s5_out, "escape").expect("write s5_out");
    let (err_escape, _) = commit_staged_entries_with_rollback(
        &target,
        &dir.join("bak-escape"),
        &[
            (s5, target.join("rolled-5.md"), false),
            (s5_out, dir.join("escaped.md"), false),
        ],
    )
    .expect_err("live_dest outside canonical_target must fail");
    assert!(err_escape.contains("安全拦截"), "{err_escape}");
    assert!(!target.join("rolled-5.md").exists());
    assert!(!dir.join("escaped.md").exists());
}

#[test]
fn commit_staged_entries_preserves_unrestorable_backup_and_handles_missing_created() {
    let dir = TempDir::new("commit-preserved");
    let target = dir.join("live");
    fs::create_dir_all(&target).expect("create live");
    let staging = dir.join("staged");
    fs::create_dir_all(&staging).expect("create staging");

    // A. 回滚恢复备份失败时必须把无法恢复的备份路径写入 preserved 返回。
    let backup_root_a = dir.join("backups-a");
    let existing = target.join("existing.md");
    fs::write(&existing, "ORIG-A").expect("write existing");
    let s0 = staging.join("s0.md");
    fs::write(&s0, "NEW-A").expect("write s0");
    let orig_0_bak = backup_root_a.join("orig-0.bak");

    let (err_a, preserved_a) = commit_staged_entries_with_rollback(
        &target,
        &backup_root_a,
        &[
            (s0, existing, false),
            // 故意将 orig-0.bak 移走，触发回滚阶段 fs::rename(bak, live_dest) 失败分支。
            (orig_0_bak.clone(), target.join("stolen.md"), false),
            (staging.join("missing.md"), target.join("fail.md"), false),
        ],
    )
    .expect_err("stolen backup should trigger rollback restore error");
    assert!(err_a.contains("创建目标文件失败"), "{err_a}");
    assert_eq!(preserved_a, [orig_0_bak]);
    assert!(!target.join("stolen.md").exists());

    // B. 重复（含大小写冲突）目标条目必须在落盘前 fail-closed 拦截，杜绝回滚阶段复活新建文件。
    let backup_root_b = dir.join("backups-b");
    let s_dup = staging.join("s_dup.md");
    fs::write(&s_dup, "FIRST").expect("write s_dup");
    let dup_target = target.join("dup.md");
    let (err_b, preserved_b) = commit_staged_entries_with_rollback(
        &target,
        &backup_root_b,
        &[
            (s_dup, dup_target.clone(), false),
            (staging.join("missing2.md"), dup_target.clone(), false),
        ],
    )
    .expect_err("duplicate live_dest must be rejected fail-closed");
    assert!(err_b.contains("重复或大小写冲突"), "{err_b}");
    assert!(preserved_b.is_empty());
    assert!(
        !dup_target.exists(),
        "duplicate rejection must not create or resurrect target"
    );
}

#[cfg(unix)]
#[test]
fn commit_staged_entries_rejects_symlink_and_rolls_back_previous_entries() {
    use std::os::unix::fs::symlink;

    let dir = TempDir::new("commit-sym");
    let outside = dir.join("outside");
    fs::create_dir_all(&outside).expect("create outside");
    let outside_secret = outside.join("secret.md");
    fs::write(&outside_secret, "SECRET-STAY").expect("write secret");

    let target = dir.join("live");
    fs::create_dir_all(&target).expect("create live");
    let keep = target.join("keep.md");
    fs::write(&keep, "KEEP-ORIG").expect("write keep");
    let sym_dest = target.join("sym.md");
    symlink(&outside_secret, &sym_dest).expect("create symlink in live");

    let staging = dir.join("staged");
    fs::create_dir_all(&staging).expect("create staging");
    let s_keep = staging.join("keep.md");
    let s_sym = staging.join("sym.md");
    fs::write(&s_keep, "KEEP-NEW").expect("write s_keep");
    fs::write(&s_sym, "PWN").expect("write s_sym");

    let (err, preserved) = commit_staged_entries_with_rollback(
        &target,
        &dir.join("backups"),
        &[(s_keep, keep.clone(), false), (s_sym, sym_dest, false)],
    )
    .expect_err("symlink destination must fail commit and roll back");
    assert!(err.contains("安全拦截"), "{err}");
    assert!(preserved.is_empty());
    assert_eq!(fs::read_to_string(&keep).unwrap(), "KEEP-ORIG");
    assert_eq!(fs::read_to_string(&outside_secret).unwrap(), "SECRET-STAY");
}

#[test]
fn stage_and_commit_end_to_end_roundtrip() {
    let dir = TempDir::new("e2e-roundtrip");
    let zip_path = dir.join("backup.zip");
    create_zip(
        &zip_path,
        &["QM/", "QM/chapters/"],
        &[
            ("QM/chapters/ch1.md", "# Chapter 1\nBody".as_bytes()),
            ("QM/meta.json", br#"{"version":1}"#),
        ],
    );

    let target = dir.join("live-project");
    fs::create_dir_all(target.join("QM")).expect("create live QM");
    fs::write(target.join("QM").join("meta.json"), br#"{"version":0}"#).expect("seed old meta");

    let planned = [
        ("QM/".to_string(), target.join("QM"), true),
        (
            "QM/chapters/".to_string(),
            target.join("QM").join("chapters"),
            true,
        ),
        (
            "QM/chapters/ch1.md".to_string(),
            target.join("QM").join("chapters").join("ch1.md"),
            false,
        ),
        (
            "QM/meta.json".to_string(),
            target.join("QM").join("meta.json"),
            false,
        ),
    ];

    let staging_files = dir.join("staging-files");
    let backup_root = dir.join("staging-backups");
    let mut archive = open_zip(&zip_path);
    let staged = stage_zip_entries_to_dir(
        &mut archive,
        &planned,
        &target,
        &staging_files,
        1024 * 1024,
        4 * 1024 * 1024,
    )
    .expect("stage archive");

    let written = commit_staged_entries_with_rollback(&target, &backup_root, &staged)
        .expect("commit staged archive");
    assert_eq!(written, 2);
    assert_eq!(
        fs::read_to_string(target.join("QM").join("chapters").join("ch1.md")).unwrap(),
        "# Chapter 1\nBody"
    );
    assert_eq!(
        fs::read_to_string(target.join("QM").join("meta.json")).unwrap(),
        r#"{"version":1}"#
    );
}

#[test]
fn stage_zip_entries_rejects_case_colliding_duplicates() {
    let dir = TempDir::new("stage-case-dup");
    let target = dir.join("live");
    fs::create_dir_all(&target).expect("create live");
    let zip_path = dir.join("dup.zip");
    create_zip(
        &zip_path,
        &[],
        &[
            ("QM/ch1.md", b"FIRST" as &[u8]),
            ("QM/CH1.MD", b"SECOND" as &[u8]),
        ],
    );
    let planned = vec![
        (
            "QM/ch1.md".to_string(),
            target.join("QM").join("ch1.md"),
            false,
        ),
        (
            "QM/CH1.MD".to_string(),
            target.join("QM").join("CH1.MD"),
            false,
        ),
    ];
    let staging_files = dir.join("staging-files");
    let mut archive = open_zip(&zip_path);
    let err = stage_zip_entries_to_dir(
        &mut archive,
        &planned,
        &target,
        &staging_files,
        1024 * 1024,
        4 * 1024 * 1024,
    )
    .expect_err("case-colliding duplicate must be rejected");
    assert!(err.contains("重复或大小写冲突"), "{err}");
}

#[test]
fn full_import_rolls_back_committed_projects_when_global_commit_fails() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    use super::super::backup::{
        do_export_backup, do_import_backup, ExportParams, ImportParams, ImportStrategy,
        ProjectBackupInfo,
    };

    let dir = TempDir::new("full-global-fail-rb");
    let src_proj = dir.join("src-proj");
    fs::create_dir_all(src_proj.join("QM")).expect("mkdir src QM");
    fs::write(src_proj.join("QM").join("ch1.md"), "FROM-BACKUP").expect("write src ch1");
    fs::write(src_proj.join("QM").join("ch2.md"), "EXTRA-FROM-BACKUP").expect("write src ch2");

    let app_state_src = dir.join("app-state-src.json");
    fs::write(&app_state_src, r#"{"theme":"dark"}"#).expect("write app-state");

    let zip_path = dir.join("full.zip");

    let exported = do_export_backup(
        ExportParams {
            save_path: zip_path.to_string_lossy().to_string(),
            projects: vec![ProjectBackupInfo {
                id: "p1".to_string(),
                path: src_proj.to_string_lossy().to_string(),
                name: "Book 1".to_string(),
            }],
            local_storage_data: serde_json::json!({}),
            passphrase: None,
        },
        &app_state_src,
        |_| {},
    )
    .expect("export ok");
    assert!(exported.success);

    // Full 策略恢复到 manifest 记录的原路径 `src_proj`；修改现役内容并删除 ch2，
    // 确保 Phase 2 真正覆写/新增后，Phase 3 失败能把 `src_proj` 完整原子回滚。
    fs::write(src_proj.join("QM").join("ch1.md"), "ORIGINAL-LIVE").expect("mutate live ch1");
    fs::remove_file(src_proj.join("QM").join("ch2.md")).expect("remove live ch2");

    // 故意用普通文件占位 app_state_dir，令 Phase 3 写入 global/app-state.json 失败，验证已提交项目被原子回滚。
    let blocked_app_state_dir = dir.join("blocked-state-dir");
    fs::write(&blocked_app_state_dir, "blocking-file").expect("write blocking file");

    let err = do_import_backup(
        ImportParams {
            zip_path: zip_path.to_string_lossy().to_string(),
            strategy: ImportStrategy::Full,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &blocked_app_state_dir,
        |_| {},
    )
    .expect_err("global commit failure must error");
    assert!(
        err.contains("创建数据目录失败") || err.contains("写入 app-state.json 失败"),
        "{err}"
    );
    assert_eq!(
        fs::read_to_string(src_proj.join("QM").join("ch1.md")).expect("read live ch1"),
        "ORIGINAL-LIVE",
        "global commit failure must roll back overwritten project files"
    );
    assert!(
        !src_proj.join("QM").join("ch2.md").exists(),
        "global commit failure must remove newly extracted project files"
    );
}

#[test]
fn covers_tap_verify_stream_peek_collect_and_parse_manifest_branches() {
    use super::super::backup::{
        BackupManifest, ImportParams, ImportStrategy, ProjectBackupInfo, ProjectRestoreInfo,
    };

    // Sha256WriteTap write + flush + finish_hex
    let mut out = Vec::new();
    let hex_digest = {
        let mut tap = Sha256WriteTap::new(&mut out);
        tap.write_all(b"hello-tap").unwrap();
        tap.flush().unwrap();
        tap.finish_hex()
    };
    assert_eq!(out, b"hello-tap");
    assert_eq!(hex_digest, sha256_hex(b"hello-tap"));

    // verify_entry_sha256: None / missing / mismatch / case-insensitive match
    verify_entry_sha256(None, "a", "x").unwrap();
    let mut hashes = BTreeMap::new();
    hashes.insert("a".to_string(), hex_digest.to_ascii_uppercase());
    verify_entry_sha256(Some(&hashes), "a", &hex_digest).unwrap();
    assert!(verify_entry_sha256(Some(&hashes), "missing", &hex_digest)
        .unwrap_err()
        .contains("未在 manifest.entry_sha256 中声明"));
    assert!(verify_entry_sha256(Some(&hashes), "a", &"0".repeat(64))
        .unwrap_err()
        .contains("完整性校验失败"));

    // stream_file_to_zip_bounded: missing / ok / total limit
    let dir = TempDir::new("stream-bounded");
    let src_file = dir.join("item.txt");
    fs::write(&src_file, b"payload").unwrap();
    let zip_path = dir.join("out.zip");
    let mut file = fs::File::create(&zip_path).unwrap();
    let mut zw = ZipWriter::new(DynWriteSeek(&mut file));
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    let mut total = 0u64;
    let mut map = BTreeMap::new();
    assert!(stream_file_to_zip_bounded(
        &mut zw,
        opts,
        &dir.join("nope"),
        "n",
        &mut total,
        &mut map
    )
    .unwrap_err()
    .contains("打开文件失败"));
    stream_file_to_zip_bounded(&mut zw, opts, &src_file, "ok.txt", &mut total, &mut map).unwrap();
    assert_eq!(
        map.get("ok.txt").map(String::as_str),
        Some(sha256_hex(b"payload").as_str())
    );
    let mut full_total = super::super::backup::MAX_BACKUP_TOTAL_BYTES;
    assert!(stream_file_to_zip_bounded(
        &mut zw,
        opts,
        &src_file,
        "big.txt",
        &mut full_total,
        &mut map
    )
    .unwrap_err()
    .contains("总大小超过安全上限"));
    zw.finish().unwrap();

    // peek_import_target_paths + collect_restore_targets + parse_import_manifest
    let manifest_zip = dir.join("manifest.zip");
    let m_json = serde_json::json!({
        "backup_version": 2,
        "credentials_included": false,
        "app_version": "2.49.0",
        "created_at": "2026-12-20T00:00:00Z",
        "projects": [
            { "id": "p1", "path": "/tmp/p1", "name": "One" },
            { "id": "p2", "path": "/tmp/p2", "name": "Two" }
        ]
    })
    .to_string();
    create_zip(&manifest_zip, &[], &[("manifest.json", m_json.as_bytes())]);

    let full_params = ImportParams {
        zip_path: manifest_zip.to_string_lossy().to_string(),
        strategy: ImportStrategy::Full,
        projects: Some(vec![
            ProjectRestoreInfo {
                id: "p1".into(),
                target_path: "  /tmp/p1  ".into(),
            },
            ProjectRestoreInfo {
                id: "blank".into(),
                target_path: "   ".into(),
            },
        ]),
        allow_legacy_unverified: false,
        passphrase: None,
    };
    assert_eq!(
        peek_import_target_paths(&full_params),
        vec!["/tmp/p1", "/tmp/p2"]
    );

    let m_projects = vec![ProjectBackupInfo {
        id: "p1".into(),
        path: "/m/p1".into(),
        name: "ManifestOne".into(),
    }];
    assert_eq!(collect_restore_targets(&full_params, &m_projects).len(), 1);
    let sel_params = ImportParams {
        zip_path: String::new(),
        strategy: ImportStrategy::Selective,
        projects: Some(vec![
            ProjectRestoreInfo {
                id: "p1".into(),
                target_path: "/t/p1".into(),
            },
            ProjectRestoreInfo {
                id: "unknown".into(),
                target_path: "/t/u".into(),
            },
        ]),
        allow_legacy_unverified: false,
        passphrase: None,
    };
    let sel = collect_restore_targets(&sel_params, &m_projects);
    assert_eq!(sel[0].2, "ManifestOne");
    assert_eq!(sel[1].2, "已恢复项目");
    let global_params = ImportParams {
        zip_path: String::new(),
        strategy: ImportStrategy::GlobalOnly,
        projects: None,
        allow_legacy_unverified: false,
        passphrase: None,
    };
    assert!(collect_restore_targets(&global_params, &m_projects).is_empty());

    let mut warns = Vec::new();
    assert!(parse_import_manifest(None, &mut warns).is_err());
    assert!(parse_import_manifest(Some(b"{bad".to_vec()), &mut warns).is_err());
    let parsed: BackupManifest =
        parse_import_manifest(Some(m_json.into_bytes()), &mut warns).unwrap();
    assert_eq!(parsed.backup_version, 2);
    assert!(warns.iter().any(|w| w.contains("可能不兼容")));
}

#[test]
fn covers_integrity_sanitize_global_backup_journal_and_two_phase_rollback() {
    let dir = TempDir::new("stage-cov-2");
    let live = dir.join("live");
    fs::create_dir_all(&live).unwrap();

    // 1. stage_zip_entries_to_dir_with_integrity: 缺声明、sha 不匹配、jsonl 脱敏、非法 json 清理
    let zip_path = dir.join("integrity.zip");
    let good_jsonl = b"{\"ok\":1}\n";
    let bad_json = b"{broken";
    create_zip(
        &zip_path,
        &[],
        &[
            ("a.txt", b"aaa"),
            ("projects/p1/.novel/events.jsonl", good_jsonl),
            ("projects/p1/.novel/status.json", bad_json),
        ],
    );
    let mut archive = open_zip(&zip_path);
    let empty_hashes = BTreeMap::new();
    let err_undecl = stage_zip_entries_to_dir_with_integrity(
        &mut archive,
        &[("a.txt".into(), live.join("a.txt"), false)],
        &live,
        &dir.join("st-undecl"),
        1024,
        4096,
        Some(&empty_hashes),
    )
    .unwrap_err();
    assert!(err_undecl.contains("未在 manifest.entry_sha256 中声明"));

    let mut wrong_hashes = BTreeMap::new();
    wrong_hashes.insert("a.txt".into(), "0".repeat(64));
    let err_mismatch = stage_zip_entries_to_dir_with_integrity(
        &mut archive,
        &[("a.txt".into(), live.join("a.txt"), false)],
        &live,
        &dir.join("st-mm"),
        1024,
        4096,
        Some(&wrong_hashes),
    )
    .unwrap_err();
    assert!(err_mismatch.contains("完整性校验失败"));

    let staged_jsonl = stage_zip_entries_to_dir_with_integrity(
        &mut archive,
        &[(
            "projects/p1/.novel/events.jsonl".into(),
            live.join(".novel/events.jsonl"),
            false,
        )],
        &live,
        &dir.join("st-jsonl"),
        1024,
        4096,
        None,
    )
    .expect("valid jsonl sanitized");
    assert_eq!(staged_jsonl.len(), 1);

    let err_bad_json = stage_zip_entries_to_dir_with_integrity(
        &mut archive,
        &[(
            "projects/p1/.novel/status.json".into(),
            live.join(".novel/status.json"),
            false,
        )],
        &live,
        &dir.join("st-bad-json"),
        1024,
        4096,
        None,
    )
    .unwrap_err();
    assert!(!dir.join("st-bad-json/.novel/status.json").exists());
    assert!(!err_bad_json.is_empty());

    // 2. stage_global_backup_data_with_integrity: 非对象/非法 JSON/剥离 proxyConfig
    let g_bad_type = dir.join("g-bad-type.zip");
    create_zip(&g_bad_type, &[], &[("global/app-state.json", b"[1,2]")]);
    let mut ag = open_zip(&g_bad_type);
    assert!(stage_global_backup_data_with_integrity(&mut ag, None)
        .err()
        .expect("non-object app-state must fail")
        .contains("应为 JSON 对象"));

    let g_bad_json = dir.join("g-bad-json.zip");
    create_zip(
        &g_bad_json,
        &[],
        &[("global/local-storage.json", b"{not-json")],
    );
    let mut ag2 = open_zip(&g_bad_json);
    assert!(stage_global_backup_data_with_integrity(&mut ag2, None)
        .err()
        .expect("invalid local-storage json must fail")
        .contains("解析 local-storage.json 失败"));

    let g_ok = dir.join("g-ok.zip");
    create_zip(
        &g_ok,
        &[],
        &[
            (
                "global/app-state.json",
                br#"{"proxyConfig":{"x":1},"proxy_config":{"y":2},"k":"v"}"#,
            ),
            (
                "global/local-storage.json",
                br#"{"proxyConfig":1,"proxy_config":2,"ui":"light"}"#,
            ),
        ],
    );
    let mut ag3 = open_zip(&g_ok);
    let prepared = stage_global_backup_data_with_integrity(&mut ag3, None).unwrap();
    assert!(prepared.app_state.unwrap().get("proxyConfig").is_none());
    assert!(prepared
        .local_storage_data
        .unwrap()
        .get("proxy_config")
        .is_none());

    // 3. CommittedProjectJournal::rollback_and_cleanup 错误分支与保留路径
    let j_root = dir.join("j-root");
    let j_dir_as_file = dir.join("dir-cannot-unlink");
    fs::create_dir_all(&j_root).unwrap();
    fs::create_dir_all(&j_dir_as_file).unwrap();
    let j_missing_bak = dir.join("missing.bak");
    let failing_journal = CommittedProjectJournal {
        staging_root: j_root.clone(),
        backups: vec![(dir.join("live-dest"), j_missing_bak.clone())],
        created_files: vec![j_dir_as_file.clone(), dir.join("already-gone")],
    };
    let preserved = failing_journal.rollback_and_cleanup().unwrap_err();
    assert!(preserved.contains(&j_dir_as_file));
    assert!(preserved.contains(&j_missing_bak));

    // 4. restore_projects_from_zip (非原子 + 两阶段原子暂存失败/提交失败/回滚)
    let multi_zip = dir.join("multi.zip");
    create_zip(
        &multi_zip,
        &[],
        &[
            ("projects/p1/QM/ch1.md", b"NEW-P1"),
            ("projects/p2/QM/ch1.md", b"NEW-P2"),
            ("projects/p3/QM/ch1.md", b"NEW-P3"),
        ],
    );
    let p1 = dir.join("p1");
    let p2 = dir.join("p2");
    let p3 = dir.join("p3");
    fs::create_dir_all(p1.join("QM")).unwrap();
    fs::create_dir_all(p2.join("QM")).unwrap();
    fs::create_dir_all(p3.join("QM")).unwrap();
    fs::write(p1.join("QM/ch1.md"), b"ORIG-P1").unwrap();
    // p2/QM/ch1.md 为目录，触发 Phase 2 提交失败与 p1 回滚
    fs::create_dir_all(p2.join("QM/ch1.md")).unwrap();

    let targets = vec![
        ("p1".into(), p1.to_string_lossy().to_string(), "P1".into()),
        ("p2".into(), p2.to_string_lossy().to_string(), "P2".into()),
        ("p3".into(), p3.to_string_lossy().to_string(), "P3".into()),
    ];
    let mut am = open_zip(&multi_zip);
    let (rb_results, _, rb_journals) = restore_projects_from_zip(
        &mut am,
        &targets,
        None,
        true,
        &|_: &super::super::backup::BackupProgressPayload| {},
    )
    .unwrap();
    assert!(rb_journals.is_empty());
    assert!(rb_results.iter().all(|r| !r.success));
    assert_eq!(fs::read_to_string(p1.join("QM/ch1.md")).unwrap(), "ORIG-P1");

    // 非原子模式：p2 失败但 p1 成功
    let (non_atomic, _, _) = restore_projects_from_zip(
        &mut am,
        &targets[..2],
        None,
        false,
        &|_: &super::super::backup::BackupProgressPayload| {},
    )
    .unwrap();
    assert!(non_atomic[0].success);
    assert!(!non_atomic[1].success);

    // Phase 1 校验失败分支（expected_hashes 不匹配）
    let (stage_fail, _, _) = restore_projects_from_zip(
        &mut am,
        &targets[..2],
        Some(&empty_hashes),
        true,
        &|_: &super::super::backup::BackupProgressPayload| {},
    )
    .unwrap();
    assert!(stage_fail.iter().all(|r| !r.success));
    assert!(stage_fail[1]
        .error
        .as_deref()
        .unwrap_or("")
        .contains("整体中止"));

    // prepare_project_staging_from_zip: 无匹配前缀 -> Ok(None)
    assert!(
        prepare_project_staging_from_zip(&mut am, "projects/none/", &p1, None)
            .unwrap()
            .is_none()
    );

    // rollback_failed_commit_batch: 含 failed_preserved 与失败 journal
    let j_fail2 = CommittedProjectJournal {
        staging_root: dir.join("j2"),
        backups: vec![(dir.join("l2"), dir.join("m2.bak"))],
        created_files: vec![],
    };
    let batch_res = rollback_failed_commit_batch(
        &targets[..2],
        &[],
        &[j_fail2],
        1,
        "boom".into(),
        &[dir.join("kept.bak")],
    );
    assert!(batch_res[0]
        .error
        .as_deref()
        .unwrap()
        .contains("部分备份保留于"));
    assert!(batch_res[1]
        .error
        .as_deref()
        .unwrap()
        .contains("保留备份路径"));
}

#[test]
fn backup_stage_covers_entry_limit_peek_edges_global_hashes_and_empty_project() {
    use super::super::backup::{ImportParams, ImportStrategy};

    let dir = TempDir::new("stage-edges-w3b");
    let src_file = dir.join("ten.txt");
    fs::write(&src_file, b"0123456789").expect("write 10 bytes");
    let zip_path = dir.join("lim.zip");
    let mut file = fs::File::create(&zip_path).expect("create zip");
    let mut zw = ZipWriter::new(DynWriteSeek(&mut file));
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    let mut total = 0u64;
    let mut map = BTreeMap::new();
    let entry_err = stream_file_to_zip_bounded_with_limit(
        &mut zw, opts, &src_file, "ten.txt", &mut total, &mut map, 5,
    )
    .expect_err("entry over max_entry_bytes must error");
    assert!(entry_err.contains("超过单文件大小上限"), "{entry_err}");
    zw.finish().expect("finish zip");

    // peek_import_target_paths: missing zip, corrupt zip, missing manifest, invalid manifest
    let missing = ImportParams {
        zip_path: dir.join("nope.zip").to_string_lossy().to_string(),
        strategy: ImportStrategy::Full,
        projects: None,
        allow_legacy_unverified: false,
        passphrase: None,
    };
    assert!(peek_import_target_paths(&missing).is_empty());

    let corrupt_zip = dir.join("corrupt.zip");
    fs::write(&corrupt_zip, b"not-a-zip").expect("write corrupt");
    let corrupt = ImportParams {
        zip_path: corrupt_zip.to_string_lossy().to_string(),
        strategy: ImportStrategy::Full,
        projects: None,
        allow_legacy_unverified: false,
        passphrase: None,
    };
    assert!(peek_import_target_paths(&corrupt).is_empty());

    let no_manifest_zip = dir.join("no-manifest.zip");
    create_zip(&no_manifest_zip, &[], &[("other.txt", b"x")]);
    assert!(peek_import_target_paths(&ImportParams {
        zip_path: no_manifest_zip.to_string_lossy().to_string(),
        strategy: ImportStrategy::Full,
        projects: None,
        allow_legacy_unverified: false,
        passphrase: None,
    })
    .is_empty());

    let bad_manifest_zip = dir.join("bad-manifest.zip");
    create_zip(&bad_manifest_zip, &[], &[("manifest.json", b"{broken")]);
    assert!(peek_import_target_paths(&ImportParams {
        zip_path: bad_manifest_zip.to_string_lossy().to_string(),
        strategy: ImportStrategy::Full,
        projects: None,
        allow_legacy_unverified: false,
        passphrase: None,
    })
    .is_empty());

    // stage_global_backup_data_with_integrity: hash mismatch & non-object local-storage
    let g_zip = dir.join("g-hash.zip");
    create_zip(
        &g_zip,
        &[],
        &[
            ("global/app-state.json", br#"{"ok":1}"#),
            ("global/local-storage.json", br#"[1,2,3]"#),
        ],
    );
    let mut ag = open_zip(&g_zip);
    let bad_hashes = BTreeMap::from([("global/app-state.json".to_string(), "0".repeat(64))]);
    assert!(stage_global_backup_data_with_integrity(&mut ag, Some(&bad_hashes)).is_err());

    let ls_bad_hashes = BTreeMap::from([
        (
            "global/app-state.json".to_string(),
            sha256_hex(br#"{"ok":1}"#),
        ),
        ("global/local-storage.json".to_string(), "f".repeat(64)),
    ]);
    assert!(stage_global_backup_data_with_integrity(&mut ag, Some(&ls_bad_hashes)).is_err());

    let prepared = stage_global_backup_data_with_integrity(&mut ag, None).expect("array ls ok");
    assert!(prepared.local_storage_data.is_some());

    // restore_projects_from_zip: empty staged project None in Phase 2 + invalid target cleanup
    let multi = dir.join("multi-empty.zip");
    create_zip(&multi, &[], &[("projects/p1/QM/ch1.md", b"OK-P1")]);
    let p1 = dir.join("p1");
    let p_empty = dir.join("p-empty");
    fs::create_dir_all(&p1).expect("mkdir p1");
    fs::create_dir_all(&p_empty).expect("mkdir p_empty");
    let mut am = open_zip(&multi);
    let (res, _, journals) = restore_projects_from_zip(
        &mut am,
        &[
            ("p1".into(), p1.to_string_lossy().to_string(), "P1".into()),
            (
                "empty".into(),
                p_empty.to_string_lossy().to_string(),
                "Empty".into(),
            ),
        ],
        None,
        true,
        &|_: &super::super::backup::BackupProgressPayload| {},
    )
    .expect("two-phase with empty project ok");
    assert!(res.iter().all(|r| r.success));
    for j in journals {
        j.finalize_cleanup();
    }

    // Invalid second target triggers cleanup_staged_batch
    let invalid_res = restore_projects_from_zip(
        &mut am,
        &[
            ("p1".into(), p1.to_string_lossy().to_string(), "P1".into()),
            ("bad".into(), String::new(), "Bad".into()),
        ],
        None,
        true,
        &|_: &super::super::backup::BackupProgressPayload| {},
    );
    assert!(invalid_res.is_err());

    // Non-atomic with invalid target propagates error
    let non_atomic_err = restore_projects_from_zip(
        &mut am,
        &[("bad".into(), String::new(), "Bad".into())],
        None,
        false,
        &|_: &super::super::backup::BackupProgressPayload| {},
    );
    assert!(non_atomic_err.is_err());
}

#[cfg(unix)]
#[test]
fn backup_stage_rejects_symlink_targets_and_parents() {
    let dir = TempDir::new("stage-symlink-w3b");
    let live = dir.join("live");
    let outside = dir.join("outside");
    fs::create_dir_all(&live).expect("mkdir live");
    fs::create_dir_all(&outside).expect("mkdir outside");
    let target_file = outside.join("secret.md");
    fs::write(&target_file, b"secret").expect("write secret");
    std::os::unix::fs::symlink(&target_file, live.join("link.md")).expect("symlink file");
    std::os::unix::fs::symlink(&outside, live.join("linkdir")).expect("symlink dir");

    let zip_path = dir.join("sym.zip");
    create_zip(
        &zip_path,
        &[],
        &[("link.md", b"overwrite"), ("linkdir/sub.md", b"escape")],
    );
    let mut archive = open_zip(&zip_path);
    let err_file = stage_zip_entries_to_dir_with_integrity(
        &mut archive,
        &[("link.md".into(), live.join("link.md"), false)],
        &live,
        &dir.join("st1"),
        1024,
        4096,
        None,
    )
    .expect_err("symlink dest must fail");
    assert!(err_file.contains("符号链接"), "{err_file}");

    let err_parent = stage_zip_entries_to_dir_with_integrity(
        &mut archive,
        &[("linkdir/sub.md".into(), live.join("linkdir/sub.md"), false)],
        &live,
        &dir.join("st2"),
        1024,
        4096,
        None,
    )
    .expect_err("symlink parent must fail");
    assert!(err_parent.contains("符号链接"), "{err_parent}");

    let staged_src = dir.join("src.tmp");
    fs::write(&staged_src, b"payload").expect("write tmp");
    let commit_err = commit_staged_entries_with_journal(
        &live,
        &dir.join("c-stage"),
        &dir.join("c-stage/bak"),
        &[(staged_src, live.join("link.md"), false)],
    );
    assert!(commit_err.is_err());

    // commit_global_backup_data rejects symlinked app-state.json
    let g_zip = dir.join("g-sym.zip");
    create_zip(&g_zip, &[], &[("global/app-state.json", br#"{"a":1}"#)]);
    let mut ga = open_zip(&g_zip);
    let prepared = stage_global_backup_data_with_integrity(&mut ga, None).expect("stage global");
    let state_dir = dir.join("state-sym");
    fs::create_dir_all(&state_dir).expect("mkdir state-sym");
    std::os::unix::fs::symlink(&target_file, state_dir.join("app-state.json"))
        .expect("symlink app-state.json");
    let g_err = commit_global_backup_data(
        prepared,
        &state_dir,
        &|_: &super::super::backup::BackupProgressPayload| {},
    )
    .expect_err("symlink app-state.json must fail");
    assert!(g_err.contains("符号链接"), "{g_err}");
}

#[test]
fn wave3c_backup_stage_sanitize_size_limit_and_rollback_cleanup() {
    let dir = TempDir::new("stage-w3c");
    let live = dir.join("live");
    fs::create_dir_all(&live).expect("mkdir live");

    // 1. Oversized .niko-buddy/*.json triggers import-time fail-closed sanitization cap
    let big_bytes = vec![b' '; super::super::backup::MAX_SANITIZED_PROJECT_JSON_BYTES as usize + 1];
    let big_zip = dir.join("big-cfg.zip");
    {
        let mut zw = ZipWriter::new(fs::File::create(&big_zip).expect("create big zip"));
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        zw.start_file("projects/p1/.niko-buddy/big.json", opts)
            .expect("start big.json");
        std::io::Write::write_all(&mut zw, &big_bytes).expect("write big.json");
        zw.finish().expect("finish big zip");
    }
    let mut big_archive = open_zip(&big_zip);
    let staged_root = dir.join("st-big");
    let err = stage_zip_entries_to_dir_with_integrity(
        &mut big_archive,
        &[(
            "projects/p1/.niko-buddy/big.json".into(),
            live.join(".niko-buddy/big.json"),
            false,
        )],
        &live,
        &staged_root,
        super::super::backup::MAX_BACKUP_ENTRY_BYTES,
        super::super::backup::MAX_BACKUP_TOTAL_BYTES,
        None,
    )
    .expect_err("oversized config json must fail sanitization cap");
    assert!(err.contains("超过脱敏体积上限"), "{err}");
    assert!(!staged_root.join(".niko-buddy/big.json").exists());

    // 2. rollback_failed_commit_batch cleans failed idx staging (when failed_preserved empty) & later idx staging
    let prep_zip = dir.join("prep.zip");
    create_zip(
        &prep_zip,
        &[],
        &[("projects/p1/a.md", b"A"), ("projects/p2/b.md", b"B")],
    );
    let mut pa = open_zip(&prep_zip);
    let p1 = dir.join("p1");
    let p2 = dir.join("p2");
    fs::create_dir_all(&p1).expect("mkdir p1");
    fs::create_dir_all(&p2).expect("mkdir p2");
    let prep1 = prepare_project_staging_from_zip(&mut pa, "projects/p1/", &p1, None)
        .expect("prep1 ok")
        .expect("prep1 some");
    let prep2 = prepare_project_staging_from_zip(&mut pa, "projects/p2/", &p2, None)
        .expect("prep2 ok")
        .expect("prep2 some");
    let sr1 = prep1.staging_root.clone();
    let sr2 = prep2.staging_root.clone();
    let targets = vec![
        ("p1".into(), p1.to_string_lossy().to_string(), "P1".into()),
        ("p2".into(), p2.to_string_lossy().to_string(), "P2".into()),
    ];
    let res = rollback_failed_commit_batch(
        &targets,
        &[(0, p1, Some(prep1)), (1, p2, Some(prep2))],
        &[],
        0,
        "fail0".into(),
        &[],
    );
    assert!(res.iter().all(|r| !r.success));
    assert!(!sr1.exists());
    assert!(!sr2.exists());

    // 3. Unix ENOTDIR in commit_staged_entries_with_journal symlink_metadata check
    #[cfg(unix)]
    {
        let blocker = live.join("blocker");
        fs::write(&blocker, b"x").expect("write blocker");
        let tmp_src = dir.join("tmp.md");
        fs::write(&tmp_src, b"data").expect("write tmp");
        let enotdir_res = commit_staged_entries_with_journal(
            &live,
            &dir.join("st-e"),
            &dir.join("st-e/bak"),
            &[(tmp_src, blocker.join("child.md"), false)],
        );
        assert!(enotdir_res.is_err());
    }
}

#[test]
fn issue_182_peek_import_target_paths_decrypts_nbenc001_and_handles_wrong_passphrase() {
    use super::super::backup::{
        do_export_backup, reset_backup_cancel_for_test, ExportParams, ImportParams, ImportStrategy,
        ProjectBackupInfo,
    };
    use super::super::backup_crypto::is_encrypted_backup_file;

    let _serial = crate::tauri_test_harness::global_test_serial();
    reset_backup_cancel_for_test();

    let dir = TempDir::new("issue182-peek-enc");
    let proj = dir.join("enc-book");
    fs::create_dir_all(proj.join("QM")).unwrap();
    fs::write(proj.join("QM/ch1.md"), "secret chapter").unwrap();
    let app_state = dir.join("app-state.json");
    fs::write(&app_state, r#"{"theme":"light"}"#).unwrap();

    let enc_zip = dir.join("encrypted.nbenc");
    let exported = do_export_backup(
        ExportParams {
            save_path: enc_zip.to_string_lossy().to_string(),
            local_storage_data: serde_json::json!({}),
            projects: vec![ProjectBackupInfo {
                id: "p1".into(),
                path: proj.to_string_lossy().to_string(),
                name: "EncBook".into(),
            }],
            passphrase: Some("enc-peek-pass-123".into()),
        },
        &app_state,
        |_| {},
    )
    .expect("encrypted export ok");
    assert!(exported.success);
    assert!(is_encrypted_backup_file(&enc_zip).unwrap());

    // 正确口令：peek_import_target_paths 必须解密 NBENC001 并提取 manifest 项目路径
    let ok_targets = peek_import_target_paths(&ImportParams {
        zip_path: enc_zip.to_string_lossy().to_string(),
        strategy: ImportStrategy::Full,
        projects: None,
        allow_legacy_unverified: false,
        passphrase: Some("enc-peek-pass-123".into()),
    });
    assert_eq!(ok_targets, vec![proj.to_string_lossy().to_string()]);

    // 缺失或错误口令：fail-safe 返回空列表而非 panic
    for bad_pass in [None, Some("wrong-pass".to_string())] {
        let bad_targets = peek_import_target_paths(&ImportParams {
            zip_path: enc_zip.to_string_lossy().to_string(),
            strategy: ImportStrategy::Full,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: bad_pass,
        });
        assert!(bad_targets.is_empty());
    }
}
