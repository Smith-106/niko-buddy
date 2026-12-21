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
}
