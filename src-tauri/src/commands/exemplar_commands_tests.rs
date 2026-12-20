// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

fn tmp_project_dir(label: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "niko-buddy-exemplar-{}-{}",
        label,
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn validate_mark_type_accepts_known_types() {
    for kind in ["style", "voice", "pacing", "thrill", "pull", "consistency"] {
        assert!(
            validate_mark_type(kind).is_ok(),
            "expected {kind} to be valid"
        );
    }
}

#[test]
fn validate_mark_type_rejects_unknown_type() {
    let err = validate_mark_type("tone").unwrap_err();
    assert!(err.contains("invalid markType"));
    assert!(!err.contains("/.novel/")); // PAT-DC1: no path leak
}

#[test]
fn do_mark_style_exemplar_creates_file_when_missing() {
    let dir = tmp_project_dir("create");
    let mark = MarkStyleExemplarInput {
        chapter_id: "ch-1".to_string(),
        text: "风穿过竹林".to_string(),
        mark_type: "style".to_string(),
        note: Some("good imagery".to_string()),
    };
    do_mark_style_exemplar(dir.to_str().unwrap(), &mark).unwrap();

    let loaded = do_load_style_exemplars(dir.to_str().unwrap()).unwrap();
    assert_eq!(loaded.len(), 1);
    assert_eq!(loaded[0].chapter_id, "ch-1");
    assert_eq!(loaded[0].mark_type, "style");
    assert_eq!(loaded[0].text, "风穿过竹林");
    assert!(!loaded[0].exemplar_id.is_empty());
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn do_mark_style_exemplar_appends_to_existing() {
    let dir = tmp_project_dir("append");
    let mark1 = MarkStyleExemplarInput {
        chapter_id: "ch-1".to_string(),
        text: "第一段".to_string(),
        mark_type: "style".to_string(),
        note: None,
    };
    let mark2 = MarkStyleExemplarInput {
        chapter_id: "ch-2".to_string(),
        text: "第二段".to_string(),
        mark_type: "voice".to_string(),
        note: None,
    };
    do_mark_style_exemplar(dir.to_str().unwrap(), &mark1).unwrap();
    do_mark_style_exemplar(dir.to_str().unwrap(), &mark2).unwrap();

    let loaded = do_load_style_exemplars(dir.to_str().unwrap()).unwrap();
    assert_eq!(loaded.len(), 2);
    assert_eq!(loaded[1].chapter_id, "ch-2");
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn do_mark_style_exemplar_accepts_thrill_pull_consistency() {
    let dir = tmp_project_dir("six-types");
    let cases = [
        ("ch-1", "抑扬顿挫爽点", "thrill"),
        ("ch-2", "章末悬念钩子", "pull"),
        ("ch-3", "前后设定一致", "consistency"),
    ];
    for (chapter, text, mark_type) in cases {
        let mark = MarkStyleExemplarInput {
            chapter_id: chapter.to_string(),
            text: text.to_string(),
            mark_type: mark_type.to_string(),
            note: None,
        };
        do_mark_style_exemplar(dir.to_str().unwrap(), &mark).unwrap();
    }

    let loaded = do_load_style_exemplars(dir.to_str().unwrap()).unwrap();
    assert_eq!(loaded.len(), 3);
    let types: Vec<&str> = loaded.iter().map(|r| r.mark_type.as_str()).collect();
    assert_eq!(types, vec!["thrill", "pull", "consistency"]);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn do_mark_style_exemplar_rejects_invalid_mark_type() {
    let dir = tmp_project_dir("reject");
    let mark = MarkStyleExemplarInput {
        chapter_id: "ch-1".to_string(),
        text: "x".to_string(),
        mark_type: "tone".to_string(),
        note: None,
    };
    let err = do_mark_style_exemplar(dir.to_str().unwrap(), &mark).unwrap_err();
    assert!(err.contains("invalid markType"));
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn do_mark_style_exemplar_corrupt_returns_err_and_preserves_bytes() {
    let dir = tmp_project_dir("corrupt-mark");
    fs::create_dir_all(dir.join(".novel")).unwrap();
    let file_path = dir.join(".novel/style-exemplars.json");
    let original = b"{not json";
    fs::write(&file_path, original).unwrap();

    let mark = MarkStyleExemplarInput {
        chapter_id: "ch-1".to_string(),
        text: "x".to_string(),
        mark_type: "style".to_string(),
        note: None,
    };
    let err = do_mark_style_exemplar(dir.to_str().unwrap(), &mark).unwrap_err();
    assert_eq!(err, "style exemplars file is corrupt");
    assert!(!err.contains("{not"));
    assert!(!err.contains("/.novel/"));
    assert_eq!(fs::read(&file_path).unwrap(), original);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn do_load_style_exemplars_returns_empty_when_missing() {
    let dir = tmp_project_dir("empty");
    let loaded = do_load_style_exemplars(dir.to_str().unwrap()).unwrap();
    assert!(loaded.is_empty());
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn do_load_style_exemplars_corrupt_throws_sanitized_error() {
    let dir = tmp_project_dir("corrupt-load");
    fs::create_dir_all(dir.join(".novel")).unwrap();
    fs::write(dir.join(".novel/style-exemplars.json"), "{not json").unwrap();

    let err = do_load_style_exemplars(dir.to_str().unwrap()).unwrap_err();
    assert_eq!(err, "style exemplars file is corrupt");
    // PAT-DC1: no raw JSON / file path leak
    assert!(!err.contains("{not"));
    assert!(!err.contains("/.novel/"));
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn do_load_style_exemplars_unwraps_wrapped_object_with_aliases() {
    let dir = tmp_project_dir("wrapped-load");
    fs::create_dir_all(dir.join(".novel")).unwrap();
    fs::write(
        dir.join(".novel/style-exemplars.json"),
        r#"{"$schema":"https://example.test/style-exemplars.schema.json","exemplars":[
            {"id":"EX-001","chapterId":"ch1","text":"种子段落 1","markType":"style","note":"n","markedAt":"2026-07-10T00:00:00Z"},
            {"id":"EX-002","chapterId":"ch1","text":"种子段落 2","markType":"voice","markedAt":"2026-07-10T00:01:00Z"}
        ]}"#,
    )
    .unwrap();

    let loaded = do_load_style_exemplars(dir.to_str().unwrap()).unwrap();
    assert_eq!(loaded.len(), 2);
    // 字段别名映射：id→exemplar_id、markedAt→created_at
    assert_eq!(loaded[0].exemplar_id, "EX-001");
    assert_eq!(loaded[0].created_at, "2026-07-10T00:00:00Z");
    assert_eq!(loaded[1].exemplar_id, "EX-002");
    assert_eq!(loaded[1].created_at, "2026-07-10T00:01:00Z");
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn do_mark_style_exemplar_appends_to_wrapped_file_without_overwrite() {
    let dir = tmp_project_dir("wrapped-append");
    fs::create_dir_all(dir.join(".novel")).unwrap();
    fs::write(
        dir.join(".novel/style-exemplars.json"),
        r#"{"$schema":"https://example.test/style-exemplars.schema.json","exemplars":[
            {"id":"EX-001","chapterId":"ch1","text":"种子段落 1","markType":"style","markedAt":"2026-07-10T00:00:00Z"}
        ]}"#,
    )
    .unwrap();

    let mark = MarkStyleExemplarInput {
        chapter_id: "ch-2".to_string(),
        text: "新段落".to_string(),
        mark_type: "pacing".to_string(),
        note: None,
    };
    do_mark_style_exemplar(dir.to_str().unwrap(), &mark).unwrap();

    let loaded = do_load_style_exemplars(dir.to_str().unwrap()).unwrap();
    // 1 条种子 + 1 条新增 = 2，不得被重建覆盖为 1。
    assert_eq!(loaded.len(), 2);
    assert_eq!(loaded[0].exemplar_id, "EX-001");
    assert_eq!(loaded[1].mark_type, "pacing");
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn do_delete_style_exemplar_removes_target_only() {
    let dir = tmp_project_dir("delete");
    let mark1 = MarkStyleExemplarInput {
        chapter_id: "ch-1".to_string(),
        text: "第一段".to_string(),
        mark_type: "style".to_string(),
        note: None,
    };
    let mark2 = MarkStyleExemplarInput {
        chapter_id: "ch-2".to_string(),
        text: "第二段".to_string(),
        mark_type: "voice".to_string(),
        note: None,
    };
    do_mark_style_exemplar(dir.to_str().unwrap(), &mark1).unwrap();
    do_mark_style_exemplar(dir.to_str().unwrap(), &mark2).unwrap();

    let loaded = do_load_style_exemplars(dir.to_str().unwrap()).unwrap();
    let victim = loaded[0].exemplar_id.clone();
    let keeper = loaded[1].exemplar_id.clone();

    do_delete_style_exemplar(dir.to_str().unwrap(), &victim).unwrap();
    let after = do_load_style_exemplars(dir.to_str().unwrap()).unwrap();
    assert_eq!(after.len(), 1);
    assert_eq!(after[0].exemplar_id, keeper);
    assert_ne!(after[0].exemplar_id, victim);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn do_delete_style_exemplar_is_idempotent() {
    let dir = tmp_project_dir("delete-idempotent");
    let mark = MarkStyleExemplarInput {
        chapter_id: "ch-1".to_string(),
        text: "x".to_string(),
        mark_type: "style".to_string(),
        note: None,
    };
    do_mark_style_exemplar(dir.to_str().unwrap(), &mark).unwrap();
    let loaded = do_load_style_exemplars(dir.to_str().unwrap()).unwrap();
    let id = loaded[0].exemplar_id.clone();

    // 删不存在的 id → 幂等 Ok，文件内容不变。
    do_delete_style_exemplar(dir.to_str().unwrap(), "no-such-id").unwrap();
    let after = do_load_style_exemplars(dir.to_str().unwrap()).unwrap();
    assert_eq!(after.len(), 1);

    // 删除后再次删除同一 id → 仍然 Ok（目标已不存在）。
    do_delete_style_exemplar(dir.to_str().unwrap(), &id).unwrap();
    assert!(do_delete_style_exemplar(dir.to_str().unwrap(), &id).is_ok());
    assert!(do_load_style_exemplars(dir.to_str().unwrap())
        .unwrap()
        .is_empty());
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn do_delete_style_exemplar_missing_file_is_ok() {
    let dir = tmp_project_dir("delete-missing");
    assert!(do_delete_style_exemplar(dir.to_str().unwrap(), "x").is_ok());
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn do_delete_style_exemplar_corrupt_throws_sanitized_error() {
    let dir = tmp_project_dir("delete-corrupt");
    fs::create_dir_all(dir.join(".novel")).unwrap();
    let file_path = dir.join(".novel/style-exemplars.json");
    let original = b"{not json";
    fs::write(&file_path, original).unwrap();

    let err = do_delete_style_exemplar(dir.to_str().unwrap(), "x").unwrap_err();
    assert_eq!(err, "style exemplars file is corrupt");
    assert!(!err.contains("{not"));
    assert!(!err.contains("/.novel/"));
    assert_eq!(fs::read(&file_path).unwrap(), original);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn rejects_parent_traversal_across_all_entrypoints() {
    let dir = tmp_project_dir("traversal");
    let sub_dir = dir.join("sub");
    fs::create_dir_all(&sub_dir).unwrap();
    let escape_dir = dir.join("escape-target");
    let traversal_under_tmp = format!("{}/../escape-target", sub_dir.to_string_lossy());
    let mark = MarkStyleExemplarInput {
        chapter_id: "ch-1".to_string(),
        text: "x".to_string(),
        mark_type: "style".to_string(),
        note: None,
    };

    for bad_path in [traversal_under_tmp.as_str(), "../escape-target"] {
        assert!(
            do_load_style_exemplars(bad_path).is_err(),
            "load must reject traversal path: {bad_path}"
        );
        assert!(
            do_mark_style_exemplar(bad_path, &mark).is_err(),
            "mark must reject traversal path: {bad_path}"
        );
        assert!(
            do_delete_style_exemplar(bad_path, "EX-1").is_err(),
            "delete must reject traversal path: {bad_path}"
        );
    }

    assert!(
        !escape_dir.exists(),
        "rejected traversal must not create sibling directory"
    );
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn io_read_error_when_target_is_directory_returns_err_without_overwrite() {
    let dir = tmp_project_dir("dir-read-err");
    let target_as_dir = dir.join(".novel/style-exemplars.json");
    fs::create_dir_all(&target_as_dir).unwrap();
    let sentinel = target_as_dir.join("keep.txt");
    fs::write(&sentinel, "sentinel").unwrap();

    let mark = MarkStyleExemplarInput {
        chapter_id: "ch-1".to_string(),
        text: "x".to_string(),
        mark_type: "style".to_string(),
        note: None,
    };
    let pp = dir.to_str().unwrap();

    let load_err = do_load_style_exemplars(pp).unwrap_err();
    assert!(load_err.contains("style exemplars file read error"));

    let mark_err = do_mark_style_exemplar(pp, &mark).unwrap_err();
    assert!(mark_err.contains("style exemplars file read error"));

    let delete_err = do_delete_style_exemplar(pp, "EX-1").unwrap_err();
    assert!(delete_err.contains("style exemplars file read error"));

    assert!(target_as_dir.is_dir());
    assert_eq!(fs::read_to_string(&sentinel).unwrap(), "sentinel");
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn atomic_mark_load_delete_load_roundtrip() {
    let dir = tmp_project_dir("atomic-roundtrip");
    let pp = dir.to_str().unwrap();

    do_mark_style_exemplar(
        pp,
        &MarkStyleExemplarInput {
            chapter_id: "ch-1".to_string(),
            text: "起承转合".to_string(),
            mark_type: "pacing".to_string(),
            note: Some("note-1".to_string()),
        },
    )
    .unwrap();
    do_mark_style_exemplar(
        pp,
        &MarkStyleExemplarInput {
            chapter_id: "ch-2".to_string(),
            text: "留白余韵".to_string(),
            mark_type: "style".to_string(),
            note: None,
        },
    )
    .unwrap();

    let loaded = do_load_style_exemplars(pp).unwrap();
    assert_eq!(loaded.len(), 2);
    let first_id = loaded[0].exemplar_id.clone();
    let second_id = loaded[1].exemplar_id.clone();

    do_delete_style_exemplar(pp, &first_id).unwrap();
    let after_first_delete = do_load_style_exemplars(pp).unwrap();
    assert_eq!(after_first_delete.len(), 1);
    assert_eq!(after_first_delete[0].exemplar_id, second_id);

    do_delete_style_exemplar(pp, &second_id).unwrap();
    let after_second_delete = do_load_style_exemplars(pp).unwrap();
    assert!(after_second_delete.is_empty());

    let leftovers: Vec<String> = fs::read_dir(dir.join(".novel"))
        .unwrap()
        .filter_map(|e| e.ok())
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|name| name.contains(".tmp"))
        .collect();
    assert!(leftovers.is_empty(), "unexpected temp files: {leftovers:?}");

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn async_tauri_commands_mark_load_delete_roundtrip_and_errors() {
    let dir = tmp_project_dir("async-cmds");
    let pp = dir.to_str().unwrap().to_string();

    // empty project_path error
    assert!(load_style_exemplars("   ".to_string()).await.is_err());
    // invalid mark type rejected early in command
    let bad_mark = MarkStyleExemplarInput {
        chapter_id: "ch-1".to_string(),
        text: "x".to_string(),
        mark_type: "invalid".to_string(),
        note: None,
    };
    assert!(mark_style_exemplar(pp.clone(), bad_mark).await.is_err());

    // happy path: mark -> load -> delete -> load
    let mark = MarkStyleExemplarInput {
        chapter_id: "ch-1".to_string(),
        text: "月色如水".to_string(),
        mark_type: "style".to_string(),
        note: Some("async test".to_string()),
    };
    mark_style_exemplar(pp.clone(), mark)
        .await
        .expect("mark ok");
    let loaded = load_style_exemplars(pp.clone()).await.expect("load ok");
    assert_eq!(loaded.len(), 1);
    assert_eq!(loaded[0].text, "月色如水");

    let id = loaded[0].exemplar_id.clone();
    delete_style_exemplar(pp.clone(), id)
        .await
        .expect("delete ok");
    assert!(load_style_exemplars(pp)
        .await
        .expect("reload ok")
        .is_empty());

    // traversal denied across all async wrappers
    let bad_input = MarkStyleExemplarInput {
        chapter_id: "ch-1".to_string(),
        text: "x".to_string(),
        mark_type: "style".to_string(),
        note: None,
    };
    assert!(mark_style_exemplar("../escape".to_string(), bad_input)
        .await
        .is_err());
    assert!(load_style_exemplars("../escape".to_string()).await.is_err());
    assert!(
        delete_style_exemplar("../escape".to_string(), "id".to_string())
            .await
            .is_err()
    );
    let _ = fs::remove_dir_all(&dir);
}
