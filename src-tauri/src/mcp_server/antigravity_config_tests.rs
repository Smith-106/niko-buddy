use super::*;

fn new_temp_home(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nb-agy-cfg-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn sample_tokens(prefix: &str) -> auth::ProfileTokens {
    auth::ProfileTokens {
        writer_sub: format!("{prefix}_writer_sub_0123456789"),
        reviewer: format!("{prefix}_reviewer_0123456789"),
        architect: format!("{prefix}_architect_0123456789"),
        full_legacy: format!("{prefix}_full_legacy_0123456789"),
    }
}

#[test]
fn sync_existing_mcp_config_token_skips_when_file_missing() {
    let home = new_temp_home("missing");
    let cfg = home.join(".gemini").join("config").join("mcp_config.json");
    let tokens = sample_tokens("new_tok");

    let synced = sync_existing_mcp_config_token(&home, &cfg, 45871, &tokens)
        .expect("missing file should not error");
    assert!(!synced);
    assert!(!cfg.exists());

    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn sync_existing_mcp_config_token_skips_when_niko_buddy_absent() {
    let home = new_temp_home("no-entry");
    let cfg = home.join(".gemini").join("config").join("mcp_config.json");
    std::fs::create_dir_all(cfg.parent().unwrap()).unwrap();
    let initial = r#"{"mcpServers":{"other":{"command":"npx"}}}"#;
    std::fs::write(&cfg, initial).unwrap();
    let tokens = sample_tokens("new_tok");

    let synced = sync_existing_mcp_config_token(&home, &cfg, 45871, &tokens)
        .expect("missing entry should return Ok(false)");
    assert!(!synced);
    assert_eq!(std::fs::read_to_string(&cfg).unwrap(), initial);

    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn sync_existing_mcp_config_token_updates_token_preserving_profile_and_peers() {
    let home = new_temp_home("update");
    let cfg = home.join(".gemini").join("config").join("mcp_config.json");
    std::fs::create_dir_all(cfg.parent().unwrap()).unwrap();
    std::fs::write(
        &cfg,
        serde_json::to_string_pretty(&json!({
            "theme": "dark",
            "mcpServers": {
                "other": { "command": "npx" },
                "niko-buddy": {
                    "serverUrl": "http://127.0.0.1:45871/mcp?profile=reviewer",
                    "headers": { "Authorization": "Bearer old_tok_000000" },
                    "timeoutSeconds": 600
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let tokens = sample_tokens("rotated_987654");
    let synced = sync_existing_mcp_config_token(&home, &cfg, 45871, &tokens)
        .expect("sync should update existing entry");
    assert!(synced);

    let disk: Value = serde_json::from_str(&std::fs::read_to_string(&cfg).unwrap()).unwrap();
    assert_eq!(disk["theme"], "dark");
    assert_eq!(disk["mcpServers"]["other"]["command"], "npx");
    assert_eq!(
        disk["mcpServers"]["niko-buddy"]["serverUrl"],
        "http://127.0.0.1:45871/mcp?profile=reviewer"
    );
    assert_eq!(
        disk["mcpServers"]["niko-buddy"]["headers"]["Authorization"],
        format!("Bearer {}", tokens.reviewer)
    );
    assert_ne!(
        disk["mcpServers"]["niko-buddy"]["headers"]["Authorization"],
        format!("Bearer {}", tokens.writer_sub)
    );

    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn def_w2_006_sync_prefers_x_niko_profile_header_and_strips_url_fragment() {
    let home = new_temp_home("def-w2-006-header-fragment");
    let cfg = home.join(".gemini").join("config").join("mcp_config.json");
    std::fs::create_dir_all(cfg.parent().unwrap()).unwrap();

    // 场景 1：仅在 headers["X-Niko-Profile"] 指定只读 reviewer（URL 无 ?profile=）
    std::fs::write(
        &cfg,
        serde_json::to_string_pretty(&json!({
            "mcpServers": {
                "niko-buddy": {
                    "serverUrl": "http://127.0.0.1:45871/mcp",
                    "headers": {
                        "Authorization": "Bearer old_tok_000000",
                        "X-Niko-Profile": "reviewer"
                    }
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let tokens_1 = sample_tokens("new_111111");
    let synced = sync_existing_mcp_config_token(&home, &cfg, 45871, &tokens_1)
        .expect("header-only reviewer profile should sync without escalation");
    assert!(synced);
    let disk: Value = serde_json::from_str(&std::fs::read_to_string(&cfg).unwrap()).unwrap();
    assert_eq!(
        disk["mcpServers"]["niko-buddy"]["serverUrl"],
        "http://127.0.0.1:45871/mcp?profile=reviewer"
    );
    assert_eq!(
        disk["mcpServers"]["niko-buddy"]["headers"]["Authorization"],
        format!("Bearer {}", tokens_1.reviewer)
    );

    // 场景 2：serverUrl 带 #fragment 时剥离 fragment 后解析 reviewer，不回落 writer-sub
    std::fs::write(
        &cfg,
        serde_json::to_string_pretty(&json!({
            "mcpServers": {
                "niko-buddy": {
                    "serverUrl": "http://127.0.0.1:45871/mcp?profile=reviewer#section",
                    "headers": { "Authorization": "Bearer old_tok_000000" }
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let tokens_2 = sample_tokens("new_222222");
    let synced = sync_existing_mcp_config_token(&home, &cfg, 45871, &tokens_2)
        .expect("fragment-bearing reviewer URL should parse cleanly");
    assert!(synced);
    let disk: Value = serde_json::from_str(&std::fs::read_to_string(&cfg).unwrap()).unwrap();
    assert_eq!(
        disk["mcpServers"]["niko-buddy"]["serverUrl"],
        "http://127.0.0.1:45871/mcp?profile=reviewer"
    );
    assert_eq!(
        disk["mcpServers"]["niko-buddy"]["headers"]["Authorization"],
        format!("Bearer {}", tokens_2.reviewer)
    );

    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn def_w2_006_sync_fails_closed_on_missing_unknown_or_conflicting_profile() {
    let home = new_temp_home("def-w2-006-fail-closed");
    let cfg = home.join(".gemini").join("config").join("mcp_config.json");
    std::fs::create_dir_all(cfg.parent().unwrap()).unwrap();
    let tokens = sample_tokens("rotated_secret_xyz");

    let cases = [
        // 缺失 profile
        json!({
            "mcpServers": {
                "niko-buddy": {
                    "serverUrl": "http://127.0.0.1:45871/mcp",
                    "headers": { "Authorization": "Bearer old_tok_000000" }
                }
            }
        }),
        // 未知 profile
        json!({
            "mcpServers": {
                "niko-buddy": {
                    "serverUrl": "http://127.0.0.1:45871/mcp?profile=unknown-role",
                    "headers": { "Authorization": "Bearer old_tok_000000" }
                }
            }
        }),
        // header 与 URL 冲突（reviewer vs writer-sub）
        json!({
            "mcpServers": {
                "niko-buddy": {
                    "serverUrl": "http://127.0.0.1:45871/mcp?profile=writer-sub",
                    "headers": {
                        "Authorization": "Bearer old_tok_000000",
                        "X-Niko-Profile": "reviewer"
                    }
                }
            }
        }),
        // 重复 profile 参数
        json!({
            "mcpServers": {
                "niko-buddy": {
                    "serverUrl": "http://127.0.0.1:45871/mcp?profile=reviewer&profile=writer-sub",
                    "headers": { "Authorization": "Bearer old_tok_000000" }
                }
            }
        }),
    ];

    for doc in cases {
        let serialized = serde_json::to_string_pretty(&doc).unwrap();
        std::fs::write(&cfg, &serialized).unwrap();
        let err = sync_existing_mcp_config_token(&home, &cfg, 45871, &tokens)
            .expect_err("ambiguous or invalid profile must fail closed");
        for (_, tok) in tokens.entries() {
            assert!(
                !err.contains(tok),
                "error message must never leak bearer token"
            );
        }
        assert_eq!(
            std::fs::read_to_string(&cfg).unwrap(),
            serialized,
            "failed sync must leave existing config untouched"
        );
    }

    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn def_w2_076_sync_returns_error_on_malformed_config_without_leaking_token() {
    let home = new_temp_home("def-w2-076-corrupt");
    let cfg = home.join(".gemini").join("config").join("mcp_config.json");
    std::fs::create_dir_all(cfg.parent().unwrap()).unwrap();
    std::fs::write(&cfg, "{corrupt json").unwrap();
    let tokens = sample_tokens("super_secret_token_999");

    let err = sync_existing_mcp_config_token(&home, &cfg, 45871, &tokens)
        .expect_err("malformed mcp_config.json must return Err");
    assert!(err.contains("malformed JSON"));
    for (_, tok) in tokens.entries() {
        assert!(!err.contains(tok));
    }

    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn write_dual_profile_antigravity_mcp_config_writes_distinct_writer_and_reviewer_tokens_and_preserves_other_servers(
) {
    let home = new_temp_home("dual-profile-write");
    let cfg = home.join(".gemini").join("config").join("mcp_config.json");
    std::fs::create_dir_all(cfg.parent().unwrap()).unwrap();
    std::fs::write(
        &cfg,
        r#"{"theme":"dark","mcpServers":{"other":{"command":"npx"},"niko-buddy":{"serverUrl":"http://127.0.0.1:45871/mcp"}}}"#,
    )
    .unwrap();

    let dual_tokens = sample_tokens("dual_abcdef");
    let res = write_dual_profile_antigravity_mcp_config_to_path(&home, &cfg, 45871, &dual_tokens)
        .expect("dual profile write should succeed");
    assert_eq!(res.profile, "dual-writer-reviewer");
    assert_eq!(res.server_name, "niko-buddy-writer + niko-buddy-reviewer");
    assert_eq!(
        res.endpoint,
        "http://127.0.0.1:45871/mcp?profile=writer-sub"
    );
    // 绝不在序列化返回体中泄露任何一档明文 Token
    let res_json = serde_json::to_string(&res).unwrap();
    for (_, tok) in dual_tokens.entries() {
        assert!(!res_json.contains(tok));
    }
    assert!(res.token_status.profiles.is_some());

    let parsed: Value = serde_json::from_str(&std::fs::read_to_string(&cfg).unwrap()).unwrap();
    assert_eq!(parsed["theme"], "dark");
    assert_eq!(parsed["mcpServers"]["other"]["command"], "npx");
    // 旧单配置受管条目 `niko-buddy` 必须被清理，防止重复挂载或后续轮换被损坏条目阻断
    assert!(parsed["mcpServers"].get("niko-buddy").is_none());
    assert_eq!(
        parsed["mcpServers"]["niko-buddy-writer"]["serverUrl"],
        "http://127.0.0.1:45871/mcp?profile=writer-sub"
    );
    assert_eq!(
        parsed["mcpServers"]["niko-buddy-reviewer"]["serverUrl"],
        "http://127.0.0.1:45871/mcp?profile=reviewer"
    );
    assert_eq!(
        parsed["mcpServers"]["niko-buddy-writer"]["headers"]["Authorization"],
        format!("Bearer {}", dual_tokens.writer_sub)
    );
    assert_eq!(
        parsed["mcpServers"]["niko-buddy-reviewer"]["headers"]["Authorization"],
        format!("Bearer {}", dual_tokens.reviewer)
    );
    assert_ne!(
        parsed["mcpServers"]["niko-buddy-writer"]["headers"]["Authorization"],
        parsed["mcpServers"]["niko-buddy-reviewer"]["headers"]["Authorization"],
        "writer and reviewer configs MUST receive distinct per-profile tokens"
    );

    // 切回单配置时应自动清理双配置条目、写入对应 profile 独立 token，并继续保留第三方服务
    let single_tokens = sample_tokens("single_xyz987");
    write_antigravity_mcp_config_to_path(
        &home,
        &cfg,
        45871,
        session::ToolProfile::Reviewer,
        &single_tokens,
    )
    .expect("switch back to single profile should succeed");
    let switched: Value = serde_json::from_str(&std::fs::read_to_string(&cfg).unwrap()).unwrap();
    assert_eq!(switched["mcpServers"]["other"]["command"], "npx");
    assert!(switched["mcpServers"].get("niko-buddy-writer").is_none());
    assert!(switched["mcpServers"].get("niko-buddy-reviewer").is_none());
    assert_eq!(
        switched["mcpServers"]["niko-buddy"]["serverUrl"],
        "http://127.0.0.1:45871/mcp?profile=reviewer"
    );
    assert_eq!(
        switched["mcpServers"]["niko-buddy"]["headers"]["Authorization"],
        format!("Bearer {}", single_tokens.reviewer)
    );

    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn sync_existing_mcp_config_token_fails_closed_on_invalid_dual_entry_and_names_offending_key() {
    let home = new_temp_home("dual-profile-fail-closed");
    let cfg = home.join(".gemini").join("config").join("mcp_config.json");
    std::fs::create_dir_all(cfg.parent().unwrap()).unwrap();
    let original = r#"{
  "mcpServers": {
    "niko-buddy-writer": {
      "serverUrl": "http://127.0.0.1:45871/mcp?profile=writer-sub",
      "headers": { "Authorization": "Bearer old_tok_111" }
    },
    "niko-buddy-reviewer": {
      "serverUrl": "http://127.0.0.1:45871/mcp",
      "headers": { "Authorization": "Bearer old_tok_111" }
    }
  }
}"#;
    std::fs::write(&cfg, original).unwrap();
    let tokens_1 = sample_tokens("secret_new_tok_777");

    let err = sync_existing_mcp_config_token(&home, &cfg, 45872, &tokens_1)
        .expect_err("missing profile on reviewer entry must fail closed");
    assert!(err.contains("mcpServers.niko-buddy-reviewer"));
    for (_, tok) in tokens_1.entries() {
        assert!(!err.contains(tok));
    }
    // 整文件原子 fail-closed：未发生部分写入
    assert_eq!(std::fs::read_to_string(&cfg).unwrap(), original);

    // 非对象条目同样准确报键名且不覆写
    let non_obj = r#"{
  "mcpServers": {
    "niko-buddy-writer": {
      "serverUrl": "http://127.0.0.1:45871/mcp?profile=writer-sub"
    },
    "niko-buddy-reviewer": "corrupt-string"
  }
}"#;
    std::fs::write(&cfg, non_obj).unwrap();
    let tokens_2 = sample_tokens("secret_new_tok_888");
    let err2 = sync_existing_mcp_config_token(&home, &cfg, 45872, &tokens_2)
        .expect_err("non-object reviewer entry must fail closed");
    assert!(err2.contains("mcpServers.niko-buddy-reviewer"));
    for (_, tok) in tokens_2.entries() {
        assert!(!err2.contains(tok));
    }
    assert_eq!(std::fs::read_to_string(&cfg).unwrap(), non_obj);

    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn sync_existing_mcp_config_token_rotates_dual_profile_entries_in_place_with_distinct_tokens() {
    let home = new_temp_home("dual-profile-rotate");
    let cfg = home.join(".gemini").join("config").join("mcp_config.json");
    let old_tokens = sample_tokens("old_dual_000");
    write_dual_profile_antigravity_mcp_config_to_path(&home, &cfg, 45871, &old_tokens).unwrap();

    let new_tokens = sample_tokens("new_dual_999");
    let synced = sync_existing_mcp_config_token(&home, &cfg, 45872, &new_tokens)
        .expect("dual profile token rotation sync should succeed");
    assert!(synced);

    let parsed: Value = serde_json::from_str(&std::fs::read_to_string(&cfg).unwrap()).unwrap();
    assert_eq!(
        parsed["mcpServers"]["niko-buddy-writer"]["serverUrl"],
        "http://127.0.0.1:45872/mcp?profile=writer-sub"
    );
    assert_eq!(
        parsed["mcpServers"]["niko-buddy-reviewer"]["serverUrl"],
        "http://127.0.0.1:45872/mcp?profile=reviewer"
    );
    assert_eq!(
        parsed["mcpServers"]["niko-buddy-writer"]["headers"]["Authorization"],
        format!("Bearer {}", new_tokens.writer_sub)
    );
    assert_eq!(
        parsed["mcpServers"]["niko-buddy-reviewer"]["headers"]["Authorization"],
        format!("Bearer {}", new_tokens.reviewer)
    );
    assert_ne!(
        parsed["mcpServers"]["niko-buddy-writer"]["headers"]["Authorization"],
        parsed["mcpServers"]["niko-buddy-reviewer"]["headers"]["Authorization"]
    );

    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn antigravity_config_edge_cases_cover_shape_guards_empty_file_and_profile_parsing() {
    let home = new_temp_home("edge-cases");
    let tokens = sample_tokens("edge_tok_123456");

    // 1) Invalid tokens rejected before touching disk
    let mut bad_tokens = tokens.clone();
    bad_tokens.reviewer = "   ".to_string();
    let cfg = home.join(".gemini").join("config").join("mcp_config.json");
    assert!(write_antigravity_mcp_config_to_path(
        &home,
        &cfg,
        45871,
        session::ToolProfile::Reviewer,
        &bad_tokens,
    )
    .is_err());

    // 2) Parent path occupied by regular file -> create_dir_all error
    let blocker = home.join("blocker-file");
    std::fs::write(&blocker, b"x").unwrap();
    let err_parent = write_antigravity_mcp_config_to_path(
        &home,
        &blocker.join("mcp_config.json"),
        45871,
        session::ToolProfile::Reviewer,
        &tokens,
    )
    .expect_err("regular file parent must fail");
    assert!(err_parent.contains("Failed to create Antigravity config directory"));

    // 3) Root not object / mcpServers not object
    std::fs::create_dir_all(cfg.parent().unwrap()).unwrap();
    std::fs::write(&cfg, "[]").unwrap();
    assert!(write_antigravity_mcp_config_to_path(
        &home,
        &cfg,
        45871,
        session::ToolProfile::Reviewer,
        &tokens,
    )
    .expect_err("array root must fail")
    .contains("root must be a JSON object"));

    std::fs::write(&cfg, r#"{"mcpServers":"bad"}"#).unwrap();
    assert!(write_antigravity_mcp_config_to_path(
        &home,
        &cfg,
        45871,
        session::ToolProfile::Reviewer,
        &tokens,
    )
    .expect_err("non-object mcpServers must fail")
    .contains("`mcpServers` field must be a JSON object"));
    assert!(!sync_existing_mcp_config_token(&home, &cfg, 45871, &tokens)
        .expect("non-object mcpServers skips sync"));

    // 4) Whitespace-only existing config treated as empty object
    std::fs::write(&cfg, "   \n\t  ").unwrap();
    assert_eq!(read_existing_config_or_empty(&cfg).unwrap(), json!({}));

    // 5) Directory at config_path rejected by both sync and read_existing_config_or_empty
    let dir_cfg = home.join("dir_config.json");
    std::fs::create_dir_all(&dir_cfg).unwrap();
    assert!(
        sync_existing_mcp_config_token(&home, &dir_cfg, 45871, &tokens)
            .expect_err("dir config_path rejected by sync")
            .contains("Expected regular file")
    );
    assert!(read_existing_config_or_empty(&dir_cfg)
        .expect_err("dir config_path rejected by read")
        .contains("Expected regular file"));

    // 6) Header extraction edge cases
    assert_eq!(
        extract_profile_from_headers("niko-buddy", &json!({ "headers": null })).unwrap(),
        None
    );
    assert!(
        extract_profile_from_headers("niko-buddy", &json!({ "headers": [] }))
            .expect_err("non-object headers")
            .contains("must be a JSON object")
    );
    assert!(extract_profile_from_headers(
        "niko-buddy",
        &json!({ "headers": { "X-Niko-Profile": "reviewer", "x-niko-profile": "reviewer" } })
    )
    .expect_err("duplicate header")
    .contains("Duplicate `X-Niko-Profile`"));
    assert!(extract_profile_from_headers(
        "niko-buddy",
        &json!({ "headers": { "X-Niko-Profile": 42 } })
    )
    .expect_err("non-string header")
    .contains("Non-string `X-Niko-Profile`"));
    assert!(extract_profile_from_headers(
        "niko-buddy",
        &json!({ "headers": { "X-Niko-Profile": "bogus" } })
    )
    .expect_err("unknown header profile")
    .contains("Unknown MCP tool profile"));

    // 7) serverUrl extraction edge cases (empty pair, valueless flag, no query, null/non-string)
    assert_eq!(
        extract_profile_from_server_url("niko-buddy", "http://127.0.0.1:1/mcp").unwrap(),
        None
    );
    assert_eq!(
        extract_profile_from_server_url(
            "niko-buddy",
            "http://127.0.0.1:1/mcp?&flag&profile=architect#frag"
        )
        .unwrap(),
        Some(session::ToolProfile::Architect)
    );
    assert!(
        extract_profile_from_server_url("niko-buddy", "http://127.0.0.1:1/mcp?profile")
            .expect_err("empty profile query param")
            .contains("Unknown MCP tool profile")
    );
    assert_eq!(
        resolve_existing_entry_profile(
            "niko-buddy",
            &json!({
                "serverUrl": null,
                "headers": { "X-Niko-Profile": "reviewer" }
            })
        )
        .unwrap(),
        session::ToolProfile::Reviewer
    );
    assert!(
        resolve_existing_entry_profile("niko-buddy", &json!({ "serverUrl": 12345 }))
            .expect_err("non-string serverUrl")
            .contains("must be a string")
    );

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let real_cfg = home.join("real.json");
        std::fs::write(&real_cfg, "{}").unwrap();
        let sym_cfg = home.join("sym.json");
        symlink(&real_cfg, &sym_cfg).unwrap();
        assert!(
            sync_existing_mcp_config_token(&home, &sym_cfg, 45871, &tokens)
                .expect_err("symlink config rejected by sync")
                .contains("symlink or reparse point rejected")
        );
        assert!(read_existing_config_or_empty(&sym_cfg)
            .expect_err("symlink config rejected by read")
            .contains("Symlink or reparse point rejected"));
    }

    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn w3c4_antigravity_config_enotdir_invalid_utf8_and_header_err() {
    let home = new_temp_home("w3c4-extra");
    let tokens = sample_tokens("w3c4_tok_123456");

    // 1) Regular file as parent triggers ENOTDIR on Unix (L172 & L259).
    let file_parent = home.join("file-parent");
    std::fs::write(&file_parent, b"x").expect("write file parent");
    let under_file = file_parent.join("mcp_config.json");
    let _ = sync_existing_mcp_config_token(&home, &under_file, 45871, &tokens);
    let _ = read_existing_config_or_empty(&under_file);

    // 2) Invalid UTF-8 bytes fail read_to_string cross-platform (L248).
    let bad_utf8 = home.join("bad_utf8.json");
    std::fs::write(&bad_utf8, [0xff, 0xfe, 0xfd]).expect("write bad utf8");
    assert!(read_existing_config_or_empty(&bad_utf8).is_err());

    // 3) resolve_existing_entry_profile propagates extract_profile_from_headers Err (L344).
    assert!(resolve_existing_entry_profile(
        "niko-buddy",
        &json!({ "headers": { "X-Niko-Profile": "invalid-role" } })
    )
    .is_err());

    // 4) Symlinked parent directory rejected before write (L41/L43).
    #[cfg(unix)]
    {
        let real_dir = home.join("real-cfg-dir");
        std::fs::create_dir_all(&real_dir).expect("mkdir real");
        let sym_dir = home.join("sym-cfg-dir");
        std::os::unix::fs::symlink(&real_dir, &sym_dir).expect("symlink dir");
        assert!(write_antigravity_mcp_config_to_path(
            &home,
            &sym_dir.join("mcp_config.json"),
            45871,
            session::ToolProfile::Reviewer,
            &tokens,
        )
        .is_err());
    }

    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn issue_71_inspect_antigravity_mcp_config_detects_missing_single_and_dual_without_exposing_tokens() {
    let home = new_temp_home("inspect-dual");
    let cfg = home.join(".gemini").join("config").join("mcp_config.json");

    // 1. 文件不存在返回 exists=false 且不报错
    let missing = inspect_antigravity_mcp_config_at_path(&home, &cfg).expect("missing ok");
    assert!(!missing.exists);
    assert!(!missing.is_dual_profile);
    assert!(!missing.has_reviewer_entry);
    assert_eq!(missing.compact, None);

    // 2. 双配置 + compact=1 被准确识别且序列化结果绝不含明文 Token
    let tokens = sample_tokens("secret_inspect_999");
    write_dual_profile_antigravity_mcp_config_to_path_with_options(
        &home, &cfg, 45871, &tokens, true,
    )
    .expect("write dual");
    let dual = inspect_antigravity_mcp_config_at_path(&home, &cfg).expect("inspect dual");
    assert!(dual.exists);
    assert!(dual.is_dual_profile);
    assert!(dual.has_writer_entry);
    assert!(dual.has_reviewer_entry);
    assert!(!dual.has_single_entry);
    assert_eq!(dual.compact, Some(true));
    let serialized = serde_json::to_string(&dual).expect("serialize");
    for (_, tok) in tokens.entries() {
        assert!(
            !serialized.contains(tok),
            "inspection payload must never leak token"
        );
    }

    // 3. 切回单配置 + compact=false 后准确反映
    write_antigravity_mcp_config_to_path_with_options(
        &home,
        &cfg,
        45871,
        session::ToolProfile::WriterSub,
        &tokens,
        false,
    )
    .expect("write single");
    let single = inspect_antigravity_mcp_config_at_path(&home, &cfg).expect("inspect single");
    assert!(single.exists);
    assert!(!single.is_dual_profile);
    assert!(single.has_single_entry);
    assert!(!single.has_reviewer_entry);
    assert_eq!(single.compact, Some(false));

    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn issue_89_detect_drift_and_reconcile_recovers_single_profile_rebuild_without_leaking_tokens() {
    let home = new_temp_home("issue-89-drift");
    let cfg = home.join(".gemini").join("config").join("mcp_config.json");
    let initial_tokens = sample_tokens("init_secret_89");

    // 1. 写入双 Profile 配置后，与当前生效 Token/端口完全一致 -> 无漂移，reconcile 不重复落盘
    write_dual_profile_antigravity_mcp_config_to_path_with_options(
        &home,
        &cfg,
        45871,
        &initial_tokens,
        true,
    )
    .expect("write initial dual config");

    let clean_report =
        detect_antigravity_config_drift_at_path(&home, &cfg, 45871, &initial_tokens)
            .expect("detect clean");
    assert!(clean_report.exists);
    assert!(clean_report.has_managed_entries);
    assert!(!clean_report.has_drift);
    assert_eq!(clean_report.entries.len(), 2);
    assert!(clean_report
        .entries
        .iter()
        .all(|e| !e.token_drifted && !e.port_drifted && e.active_token_fingerprint_prefix.len() == 8));

    let synced_when_clean =
        reconcile_antigravity_config_if_drifted_at_path(&home, &cfg, 45871, &initial_tokens, false)
            .expect("reconcile clean");
    assert!(
        !synced_when_clean,
        "when no drift and force_sync=false, reconcile must not rewrite config"
    );

    // 2. 模拟单 Profile（reviewer）密钥在 OS 凭据库重建（migrated_from_legacy == false）
    let mut rebuilt_tokens = initial_tokens.clone();
    rebuilt_tokens.reviewer = "rebuilt_reviewer_secret_999999".to_string();

    let drift_report =
        detect_antigravity_config_drift_at_path(&home, &cfg, 45871, &rebuilt_tokens)
            .expect("detect drift");
    assert!(drift_report.has_drift);
    let writer_entry = drift_report
        .entries
        .iter()
        .find(|e| e.server_name == "niko-buddy-writer")
        .expect("writer entry");
    let reviewer_entry = drift_report
        .entries
        .iter()
        .find(|e| e.server_name == "niko-buddy-reviewer")
        .expect("reviewer entry");
    assert!(!writer_entry.token_drifted);
    assert!(reviewer_entry.token_drifted);
    assert_ne!(
        reviewer_entry.config_token_fingerprint_prefix,
        reviewer_entry.active_token_fingerprint_prefix
    );

    // 序列化诊断报告绝不泄露任何明文 Token
    let report_json = serde_json::to_string(&drift_report).expect("serialize drift report");
    for (_, tok) in initial_tokens.entries().into_iter().chain(rebuilt_tokens.entries()) {
        assert!(
            !report_json.contains(tok),
            "drift report must never expose plaintext token"
        );
    }

    // 3. 自动对账（即使 force_sync=false）应原子修复漂移的配置，且保留 compact=1 与双 Profile 布局
    let reconciled =
        reconcile_antigravity_config_if_drifted_at_path(&home, &cfg, 45871, &rebuilt_tokens, false)
            .expect("reconcile drift");
    assert!(reconciled, "drifted config must be reconciled");

    let after_report =
        detect_antigravity_config_drift_at_path(&home, &cfg, 45871, &rebuilt_tokens)
            .expect("detect after reconcile");
    assert!(!after_report.has_drift);
    let disk: Value = serde_json::from_str(&std::fs::read_to_string(&cfg).unwrap()).unwrap();
    assert_eq!(
        disk["mcpServers"]["niko-buddy-reviewer"]["headers"]["Authorization"],
        format!("Bearer {}", rebuilt_tokens.reviewer)
    );
    assert!(
        disk["mcpServers"]["niko-buddy-reviewer"]["serverUrl"]
            .as_str()
            .unwrap()
            .contains("compact=1")
    );

    // 4. 端口变更同样触发漂移检测与自愈
    let port_drift =
        detect_antigravity_config_drift_at_path(&home, &cfg, 46123, &rebuilt_tokens)
            .expect("detect port drift");
    assert!(port_drift.has_drift);
    assert!(port_drift.entries.iter().all(|e| e.port_drifted));
    assert!(reconcile_antigravity_config_if_drifted_at_path(
        &home,
        &cfg,
        46123,
        &rebuilt_tokens,
        false
    )
    .expect("reconcile port drift"));
    assert!(
        !detect_antigravity_config_drift_at_path(&home, &cfg, 46123, &rebuilt_tokens)
            .expect("post port reconcile")
            .has_drift
    );

    let _ = std::fs::remove_dir_all(&home);
}
