// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempRoot(PathBuf);

impl TempRoot {
    fn new(tag: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "nb-batch-replace-w3c6-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(root.join("book")).expect("mkdir book");
        Self(root)
    }
}

impl Drop for TempRoot {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c6_apply_inner_propagates_rescan_error_after_gate_removes_target() {
    let tmp = TempRoot::new("rescan-err");
    let target = tmp.0.join("book/c1.md");
    std::fs::write(&target, "alpha beta\n").expect("seed c1.md");

    let remove_in_gate = |path: &Path, _actor: GateActor| -> Result<(), BatchReplaceError> {
        let _ = std::fs::remove_file(path);
        Ok(())
    };
    let rule = ReplaceRule {
        find: "alpha".to_string(),
        replace: "omega".to_string(),
        case_sensitive: false,
    };

    // L370: preview succeeds, gate removes the file, step 2 rescan returns BatchReplaceError::Io.
    let err = batch_replace_apply_inner(
        &tmp.0,
        &["book/c1.md".to_string()],
        &rule,
        GateActor::Agent,
        &remove_in_gate,
        &commit_batch_file,
    )
    .expect_err("removed target before stage rescan must fail");
    assert!(matches!(err, BatchReplaceError::Io(_)), "got {err:?}");
}

#[cfg(unix)]
#[test]
fn w3c7_unix_apply_and_projection_reject_symlink_ancestors() {
    use std::os::unix::fs::symlink;

    let tmp = TempRoot::new("unix-symlinks");
    let noop_gate = |_path: &Path, _actor: GateActor| -> Result<(), BatchReplaceError> { Ok(()) };
    let rule = ReplaceRule {
        find: "alpha".to_string(),
        replace: "omega".to_string(),
        case_sensitive: false,
    };

    // L342: target ancestor is a symlink; preview follows it, apply rejects it.
    let proj1 = tmp.0.join("proj1");
    let outside1 = tmp.0.join("outside1");
    std::fs::create_dir_all(&proj1).expect("mkdir proj1");
    std::fs::create_dir_all(&outside1).expect("mkdir outside1");
    std::fs::write(outside1.join("c1.md"), "alpha beta\n").expect("seed outside1/c1.md");
    symlink(&outside1, proj1.join("sub")).expect("symlink proj1/sub");
    let err1 = batch_replace_apply_inner(
        &proj1,
        &["sub/c1.md".to_string()],
        &rule,
        GateActor::User,
        &noop_gate,
        &commit_batch_file,
    )
    .expect_err("symlinked target ancestor must fail");
    assert!(
        matches!(err1, BatchReplaceError::InvalidTarget(_)),
        "got {err1:?}"
    );

    // L360: .novel/drafts is a symlink; backup_root ancestor guard rejects it.
    let proj2 = tmp.0.join("proj2");
    let outside2 = tmp.0.join("outside2");
    std::fs::create_dir_all(proj2.join("book")).expect("mkdir proj2/book");
    std::fs::create_dir_all(proj2.join(".novel")).expect("mkdir proj2/.novel");
    std::fs::create_dir_all(&outside2).expect("mkdir outside2");
    std::fs::write(proj2.join("book/c1.md"), "alpha beta\n").expect("seed proj2/book/c1.md");
    symlink(&outside2, proj2.join(".novel/drafts")).expect("symlink .novel/drafts");
    let err2 = batch_replace_apply_inner(
        &proj2,
        &["book/c1.md".to_string()],
        &rule,
        GateActor::User,
        &noop_gate,
        &commit_batch_file,
    )
    .expect_err("symlinked drafts root must fail");
    assert!(
        matches!(err2, BatchReplaceError::InvalidTarget(_)),
        "got {err2:?}"
    );

    // L458: .novel is a symlink; mark_projection_status ancestor guard rejects it.
    let proj3 = tmp.0.join("proj3");
    let outside3 = tmp.0.join("outside3");
    std::fs::create_dir_all(&proj3).expect("mkdir proj3");
    std::fs::create_dir_all(&outside3).expect("mkdir outside3");
    symlink(&outside3, proj3.join(".novel")).expect("symlink proj3/.novel");
    let err3 = mark_projection_status(&proj3, 123, 1)
        .expect_err("symlinked projection status ancestor must fail");
    assert!(!err3.is_empty());
}
