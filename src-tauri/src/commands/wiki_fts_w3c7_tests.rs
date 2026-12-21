// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::fs_scope::with_test_scope_override;

struct TempWikiDir(PathBuf);

impl TempWikiDir {
    fn new(tag: &str) -> Self {
        let dir =
            std::env::temp_dir().join(format!("qmai_wiki_fts_w3c7_{tag}_{}", uuid::Uuid::new_v4()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("mkdir temp");
        Self(dir)
    }
}

impl Drop for TempWikiDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c7_non_md_file_skipped_and_meta_trigger_blocks_upsert() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempWikiDir::new("non_md_trigger");
    let note = tmp.0.join("QM/notes/doc.md");
    let txt = tmp.0.join("QM/notes/ignore.txt");
    fs::create_dir_all(note.parent().unwrap()).unwrap();
    fs::write(&note, "# 标题\n\nAlphaBody").unwrap();
    fs::write(&txt, "not markdown").unwrap();
    let proj = tmp.0.to_string_lossy().to_string();

    with_test_scope_override(false, None, || {
        // L506: non-.md file is skipped during wiki collection.
        let rebuilt = wiki_fts_rebuild_sync(&proj).expect("rebuild");
        assert_eq!(rebuilt.indexed, 1);

        let root = resolve_wiki_root(&proj).unwrap();
        let db_path = wiki_fts_db_path_from_root(&root.project_root, Access::Write).unwrap();
        {
            let conn = init_write_connection(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TRIGGER w3c7_block_meta BEFORE INSERT ON meta
                 BEGIN SELECT RAISE(ABORT, 'meta blocked'); END;",
            )
            .unwrap();
        }
        let err = wiki_fts_upsert_sync(&proj, "QM/notes/doc.md")
            .expect_err("meta trigger must abort upsert");
        assert!(err.contains("更新 wiki-fts 时间戳失败"), "{err}");
    });
}

#[test]
fn w3c8_delete_doc_partial_null_tokens_and_triggers() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempWikiDir::new("w3c8_partial_null_triggers");
    let notes = tmp.0.join("QM/notes");
    fs::create_dir_all(&notes).unwrap();
    fs::write(notes.join("p1.md"), "# P1\n\nBody1").unwrap();
    fs::write(notes.join("p2.md"), "# P2\n\nBody2").unwrap();
    fs::write(notes.join("p3.md"), "# P3\n\nBody3").unwrap();
    fs::write(notes.join("trig_doc.md"), "# TD\n\nBodyTD").unwrap();
    fs::write(notes.join("trig_tok.md"), "# TT\n\nBodyTT").unwrap();
    fs::write(notes.join("del_target.md"), "# DT\n\nBodyDT").unwrap();
    let proj = tmp.0.to_string_lossy().to_string();

    with_test_scope_override(false, None, || {
        // 先重建基础表（注意：rebuild 会 DROP TABLE，触发器只用于 upsert/delete）。
        let rebuilt = wiki_fts_rebuild_sync(&proj).expect("rebuild");
        assert_eq!(rebuilt.indexed, 6);

        let root = resolve_wiki_root(&proj).unwrap();
        let db_path = wiki_fts_db_path_from_root(&root.project_root, Access::Write).unwrap();
        {
            let conn = init_write_connection(&db_path).unwrap();
            let id_p1: i64 = conn
                .query_row(
                    "SELECT id FROM wiki_docs WHERE rel_path = 'notes/p1.md'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            let id_p2: i64 = conn
                .query_row(
                    "SELECT id FROM wiki_docs WHERE rel_path = 'notes/p2.md'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            let id_p3: i64 = conn
                .query_row(
                    "SELECT id FROM wiki_docs WHERE rel_path = 'notes/p3.md'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            // 重建无 NOT NULL 约束的 wiki_docs_tokens 以覆盖 LEFT JOIN 部分 NULL（L357）。
            conn.execute_batch(
                "DROP TABLE wiki_docs_tokens;
                 CREATE TABLE wiki_docs_tokens (
                    rowid_id INTEGER PRIMARY KEY,
                    title_tokens TEXT,
                    content_tokens TEXT
                 );",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO wiki_docs_tokens(rowid_id, title_tokens, content_tokens) VALUES (?1, 'title_only', NULL)",
                params![id_p1],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO wiki_docs_tokens(rowid_id, title_tokens, content_tokens) VALUES (?1, NULL, 'body_only')",
                params![id_p2],
            )
            .unwrap();
            // p3 无 tokens 行，覆盖 (None, None) 分支。
            let _ = id_p3;
        }

        assert!(
            wiki_fts_delete_sync(&proj, "QM/notes/p1.md")
                .unwrap()
                .deleted
        );
        assert!(
            wiki_fts_delete_sync(&proj, "QM/notes/p2.md")
                .unwrap()
                .deleted
        );
        assert!(
            wiki_fts_delete_sync(&proj, "QM/notes/p3.md")
                .unwrap()
                .deleted
        );
        assert!(
            !wiki_fts_delete_sync(&proj, "QM/notes/missing.md")
                .unwrap()
                .deleted
        );

        // 先删除目标以便后续 upsert 走 insert_doc_fresh_in_tx 路径。
        assert!(
            wiki_fts_delete_sync(&proj, "QM/notes/trig_doc.md")
                .unwrap()
                .deleted
        );
        assert!(
            wiki_fts_delete_sync(&proj, "QM/notes/trig_tok.md")
                .unwrap()
                .deleted
        );

        {
            let conn = init_write_connection(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TRIGGER w3c8_block_doc_ins BEFORE INSERT ON wiki_docs
                 BEGIN SELECT RAISE(ABORT, 'doc insert blocked'); END;",
            )
            .unwrap();
        }
        let err_doc = wiki_fts_upsert_sync(&proj, "QM/notes/trig_doc.md")
            .expect_err("doc insert trigger must fail upsert");
        assert!(err_doc.contains("写入 wiki_docs 失败"), "{err_doc}");

        {
            let conn = init_write_connection(&db_path).unwrap();
            conn.execute_batch(
                "DROP TRIGGER w3c8_block_doc_ins;
                 CREATE TRIGGER w3c8_block_tok_ins BEFORE INSERT ON wiki_docs_tokens
                 BEGIN SELECT RAISE(ABORT, 'tok insert blocked'); END;",
            )
            .unwrap();
        }
        let err_tok = wiki_fts_upsert_sync(&proj, "QM/notes/trig_tok.md")
            .expect_err("tokens insert trigger must fail upsert");
        assert!(err_tok.contains("写入 wiki_docs_tokens 失败"), "{err_tok}");

        {
            let conn = init_write_connection(&db_path).unwrap();
            conn.execute_batch("DROP TRIGGER w3c8_block_tok_ins;")
                .unwrap();
        }
        wiki_fts_upsert_sync(&proj, "QM/notes/del_target.md").expect("re-seed del_target tokens");
        {
            let conn = init_write_connection(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TRIGGER w3c8_block_tok_del BEFORE DELETE ON wiki_docs_tokens
                 BEGIN SELECT RAISE(ABORT, 'tok delete blocked'); END;",
            )
            .unwrap();
        }
        let err_del_tok = wiki_fts_delete_sync(&proj, "QM/notes/del_target.md")
            .expect_err("tokens delete trigger must fail delete");
        assert!(err_del_tok.contains("删除分词表记录失败"), "{err_del_tok}");

        {
            let conn = init_write_connection(&db_path).unwrap();
            conn.execute_batch(
                "DROP TRIGGER w3c8_block_tok_del;
                 CREATE TRIGGER w3c8_block_doc_del BEFORE DELETE ON wiki_docs
                 BEGIN SELECT RAISE(ABORT, 'doc delete blocked'); END;",
            )
            .unwrap();
        }
        let err_del_doc = wiki_fts_delete_sync(&proj, "QM/notes/del_target.md")
            .expect_err("doc delete trigger must fail delete");
        assert!(err_del_doc.contains("删除文档记录失败"), "{err_del_doc}");
    });
}

#[cfg(unix)]
mod unix_tests {
    use super::super::*;
    use super::TempWikiDir;
    use crate::fs_scope::with_test_scope_override;
    use std::os::unix::fs::PermissionsExt;

    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
        }
    }

    #[test]
    fn w3c7_unix_readonly_db_file_with_writable_dir_fails_transactions() {
        let _serial = crate::tauri_test_harness::global_test_serial();
        let tmp = TempWikiDir::new("unix_ro_file");
        let note = tmp.0.join("QM/doc.md");
        fs::create_dir_all(note.parent().unwrap()).unwrap();
        fs::write(&note, "# RO\n\ncontent").unwrap();
        let proj = tmp.0.to_string_lossy().to_string();

        with_test_scope_override(false, None, || {
            let seeded = wiki_fts_rebuild_sync(&proj).expect("seed");
            assert_eq!(seeded.indexed, 1);
            let root = resolve_wiki_root(&proj).unwrap();
            let db_path = wiki_fts_db_path_from_root(&root.project_root, Access::Write).unwrap();

            let orig_file = fs::metadata(&db_path).unwrap().permissions().mode();
            let restore = RestoreMode(db_path.clone(), orig_file);
            fs::set_permissions(&db_path, fs::Permissions::from_mode(0o444)).unwrap();

            if fs::OpenOptions::new().write(true).open(&db_path).is_ok() {
                drop(restore);
                return;
            }

            // Targets L763 / L840 / L891 (BEGIN IMMEDIATE on readonly WAL file with writable dir).
            assert!(wiki_fts_rebuild_sync(&proj).is_err());
            assert!(wiki_fts_upsert_sync(&proj, "QM/doc.md").is_err());
            assert!(wiki_fts_delete_sync(&proj, "QM/doc.md").is_err());
            drop(restore);
        });
    }

    #[test]
    fn w3c8_unix_collect_wiki_markdown_files_non_notfound_errors() {
        let tmp = TempWikiDir::new("w3c8_unix_collect");
        let wiki_root = tmp.0.join("QM");
        let locked_sub = wiki_root.join("locked");
        let unexec_sub = wiki_root.join("unexec");
        fs::create_dir_all(&locked_sub).unwrap();
        fs::create_dir_all(&unexec_sub).unwrap();
        fs::write(wiki_root.join("ok.md"), "# OK\n\nbody").unwrap();
        fs::write(unexec_sub.join("hidden.md"), "# Hidden\n\nbody").unwrap();

        // L463-466: unreadable subdir records read_dir error while keeping readable files.
        {
            let orig_locked = fs::metadata(&locked_sub).unwrap().permissions().mode();
            let _locked_guard = RestoreMode(locked_sub.clone(), orig_locked);
            fs::set_permissions(&locked_sub, fs::Permissions::from_mode(0o000)).unwrap();
            if fs::read_dir(&locked_sub).is_err() {
                let collected = collect_wiki_markdown_files(&wiki_root);
                assert!(
                    collected.errors.iter().any(|e| e.contains("读取目录失败")),
                    "{:?}",
                    collected.errors
                );
                assert!(collected.files.iter().any(|(rel, _)| rel == "ok.md"));
            }
        }

        // Best-effort non-exec dir (hits L484 on filesystems without d_type).
        {
            let orig_unexec = fs::metadata(&unexec_sub).unwrap().permissions().mode();
            let _unexec_guard = RestoreMode(unexec_sub.clone(), orig_unexec);
            fs::set_permissions(&unexec_sub, fs::Permissions::from_mode(0o444)).unwrap();
            let _ = collect_wiki_markdown_files(&wiki_root);
        }

        // L449-456: non-NotFound metadata error when parent dir has 0o000 mode.
        {
            let orig_parent = fs::metadata(&tmp.0).unwrap().permissions().mode();
            let _parent_guard = RestoreMode(tmp.0.clone(), orig_parent);
            fs::set_permissions(&tmp.0, fs::Permissions::from_mode(0o000)).unwrap();
            if fs::metadata(&wiki_root).is_err() {
                let collected = collect_wiki_markdown_files(&wiki_root);
                assert!(
                    collected.errors.iter().any(|e| e.contains("访问目录失败")),
                    "{:?}",
                    collected.errors
                );
            }
        }
    }

    #[test]
    fn w3c10_unix_collect_skips_fifo_in_wiki_root() {
        let tmp = TempWikiDir::new("w3c10_unix_fifo");
        let wiki_root = tmp.0.join("QM");
        fs::create_dir_all(&wiki_root).unwrap();
        fs::write(wiki_root.join("ok.md"), "# OK\n\nbody").unwrap();
        let fifo = wiki_root.join("pipe.md");
        let ok = std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .is_ok_and(|s| s.success());
        if !ok {
            return;
        }
        // FIFO is neither dir nor regular file nor symlink (hits non-file branch at L498/L506).
        let collected = collect_wiki_markdown_files(&wiki_root);
        assert!(collected.files.iter().any(|(rel, _)| rel == "ok.md"));
        assert!(!collected.files.iter().any(|(rel, _)| rel == "pipe.md"));
    }
}

#[test]
fn w3c10_extract_markdown_title_fallback_and_collect_seam_errors() {
    // L254: empty rel_path has no file_stem, falling back to rel_path.
    assert_eq!(extract_markdown_title("", "plain"), "");

    let tmp = TempWikiDir::new("w3c10_collect_seam");
    let wiki_root = tmp.0.join("QM");
    fs::create_dir_all(&wiki_root).unwrap();
    let bad_path = wiki_root.join("bad.md");
    let collected = collect_wiki_markdown_files_with(&wiki_root, &|_| {
        Ok(vec![
            Err(std::io::Error::other("simulated readdir error")),
            Ok((
                bad_path.clone(),
                "bad.md".to_string(),
                Err(std::io::Error::other("simulated file_type error")),
            )),
        ])
    });
    assert!(
        collected
            .errors
            .iter()
            .any(|e| e.contains("遍历目录项失败")),
        "{:?}",
        collected.errors
    );
    assert!(
        collected
            .errors
            .iter()
            .any(|e| e.contains("读取元数据失败")),
        "{:?}",
        collected.errors
    );
}

#[test]
fn w3c10_rebuild_sync_with_triggers_and_commit_err() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp_two = TempWikiDir::new("w3c10_rebuild_two");
    let notes = tmp_two.0.join("QM/notes");
    fs::create_dir_all(&notes).unwrap();
    fs::write(notes.join("a.md"), "# A\n\nBodyA").unwrap();
    fs::write(notes.join("b.md"), "# B\n\nBodyB").unwrap();
    let proj_two = tmp_two.0.to_string_lossy().to_string();

    let tmp_empty = TempWikiDir::new("w3c10_rebuild_empty");
    fs::create_dir_all(tmp_empty.0.join("QM")).unwrap();
    let proj_empty = tmp_empty.0.to_string_lossy().to_string();

    with_test_scope_override(false, None, || {
        // L776: first_doc insert fails under BEFORE INSERT trigger.
        let err_first = wiki_fts_rebuild_sync_with(&proj_two, &|tx| {
            tx.execute_batch(
                "CREATE TRIGGER w3c10_blk_first BEFORE INSERT ON wiki_docs
                 BEGIN SELECT RAISE(ABORT, 'first doc blocked'); END;",
            )
            .ctx("install trigger")
        })
        .expect_err("first doc trigger must abort rebuild");
        assert!(err_first.contains("写入 wiki_docs 失败"), "{err_first}");

        // L788: second doc insert fails while first_doc succeeds.
        let err_second = wiki_fts_rebuild_sync_with(&proj_two, &|tx| {
            tx.execute_batch(
                "CREATE TRIGGER w3c10_blk_second BEFORE INSERT ON wiki_docs
                 WHEN NEW.rel_path = 'notes/b.md'
                 BEGIN SELECT RAISE(ABORT, 'second doc blocked'); END;",
            )
            .ctx("install trigger")
        })
        .expect_err("second doc trigger must abort rebuild");
        assert!(err_second.contains("写入 wiki_docs 失败"), "{err_second}");

        // L799: meta insert fails under BEFORE INSERT trigger.
        let err_meta = wiki_fts_rebuild_sync_with(&proj_two, &|tx| {
            tx.execute_batch(
                "CREATE TRIGGER w3c10_blk_meta BEFORE INSERT ON meta
                 BEGIN SELECT RAISE(ABORT, 'meta blocked'); END;",
            )
            .ctx("install trigger")
        })
        .expect_err("meta trigger must abort rebuild");
        assert!(err_meta.contains("写入 wiki-fts 元数据失败"), "{err_meta}");

        // L800: rolling back before commit leaves meta writable and forces tx.commit() error.
        let err_commit = wiki_fts_rebuild_sync_with(&proj_empty, &|tx| {
            tx.execute_batch(
                "ROLLBACK;
                 CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
            )
            .ctx("end tx")
        })
        .expect_err("commit without active tx must fail");
        assert!(
            err_commit.contains("提交 wiki-fts 重建事务失败"),
            "{err_commit}"
        );
    });
}
