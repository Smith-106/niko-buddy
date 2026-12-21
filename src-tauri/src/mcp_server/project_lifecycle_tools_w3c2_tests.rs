// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-proj-life-w3c2-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");
        Self(dir)
    }
    fn path(&self) -> &std::path::Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c2_validate_project_name_and_untrusted_lifecycle_errors() {
    assert!(validate_project_name(" lead").is_err());
    assert!(validate_project_name("bad*name").is_err());
    assert!(validate_project_name("trail.").is_err());
    assert!(validate_project_name("CON").is_err());
    assert_eq!(validate_project_name("valid-book").unwrap(), "valid-book");

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("rt");
    rt.block_on(async {
        let tmp = TempDirGuard::new("untrusted");
        let trusted = tmp.path().join("trusted");
        let untrusted = tmp.path().join("untrusted");
        std::fs::create_dir_all(&trusted).unwrap();
        std::fs::create_dir_all(&untrusted).unwrap();

        let store = Arc::new(TrustedWorkspacesStore::in_memory());
        store.add_root(&trusted.to_string_lossy()).unwrap();
        let ctx = ToolContext::for_test().for_caller_with_request_context(
            SessionScope::Project,
            crate::mcp_server::session::ToolProfile::WriterSub,
            None,
            None,
            Some(store),
        );

        let create_err = execute_create_with(
            &ctx,
            &json!({ "name": "book1", "parentDir": untrusted.to_string_lossy() }),
            None,
            Box::new(|| Ok(())),
            Box::new(|_| Box::pin(async { Ok(json!({})) })),
        )
        .await
        .unwrap_err();
        assert!(create_err.message.contains("受信任工作区"));

        let missing = trusted.join("does-not-exist");
        let open_missing = execute_open_or_switch_with(
            &ctx,
            &json!({ "path": missing.to_string_lossy() }),
            "open",
            None,
            Box::new(|| Ok(())),
            Box::new(|_| Box::pin(async { Ok(json!({})) })),
        )
        .await
        .unwrap_err();
        assert!(open_missing.message.contains("不存在"));

        let plain_file = trusted.join("not-a-dir.txt");
        std::fs::write(&plain_file, b"x").unwrap();
        let open_file = execute_open_or_switch_with(
            &ctx,
            &json!({ "path": plain_file.to_string_lossy() }),
            "switch",
            None,
            Box::new(|| Ok(())),
            Box::new(|_| Box::pin(async { Ok(json!({})) })),
        )
        .await
        .unwrap_err();
        assert!(
            open_file.message.contains("不是目录") || open_file.message.contains("not a directory")
        );
    });
}
