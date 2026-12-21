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
