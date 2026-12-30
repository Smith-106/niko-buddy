// SPDX-License-Identifier: MIT
use super::*;

#[test]
fn def_w2_032_resolve_spawn_cwd_rejects_explicit_invalid_paths() {
    let workspace = ensure_cli_workspace_dir().expect("cli workspace dir");
    assert_eq!(
        resolve_spawn_cwd(None).expect("none uses default"),
        workspace
    );
    assert_eq!(
        resolve_spawn_cwd(Some("")).expect("empty uses default"),
        workspace
    );
    assert_eq!(
        resolve_spawn_cwd(Some("   \t  ")).expect("blank uses default"),
        workspace
    );

    let rel_err = resolve_spawn_cwd(Some("relative/path")).expect_err("relative must fail");
    assert!(rel_err.contains("absolute"), "{rel_err}");

    let temp_dir = tempfile::tempdir().expect("tempdir");
    let file_path = temp_dir.path().join("not-a-dir.txt");
    std::fs::write(&file_path, b"hi").unwrap();
    let missing_dir = temp_dir.path().join("missing");

    assert_eq!(
        resolve_spawn_cwd(Some(&temp_dir.path().to_string_lossy())).expect("valid dir ok"),
        temp_dir.path()
    );
    let file_err =
        resolve_spawn_cwd(Some(&file_path.to_string_lossy())).expect_err("file path must fail");
    assert!(file_err.contains("not a directory"), "{file_err}");

    let missing_err =
        resolve_spawn_cwd(Some(&missing_dir.to_string_lossy())).expect_err("missing dir must fail");
    assert!(missing_err.contains("Failed to inspect"), "{missing_err}");
}

#[test]
fn disc_005_rpc_id_key_separates_json_types_without_collision() {
    let num_1 = rpc_id_key(&json!(1));
    let str_1 = rpc_id_key(&json!("1"));
    assert_eq!(num_1, "n:1");
    assert_eq!(str_1, "s:1");
    assert_ne!(num_1, str_1);
    assert_eq!(rpc_id_key(&json!("n:1")), "s:n:1");
    assert_eq!(rpc_id_key(&json!(" 1 ")), "s: 1 ");
    assert_eq!(rpc_id_key(&json!(true)), "b:true");
    assert_eq!(rpc_id_key(&Value::Null), "j:null");
}

#[test]
fn plan_local_mcp_attachment_binds_per_profile_token_and_shared_binding_without_cross_slot_mixing()
{
    use crate::mcp_server::{session::SessionScope, ProfileTokens};

    let tokens = ProfileTokens {
        writer_sub: "proto-tok-writer-sub".to_string(),
        reviewer: "proto-tok-reviewer".to_string(),
        architect: "proto-tok-architect".to_string(),
        full_legacy: "proto-tok-full-legacy".to_string(),
    };
    let shared_binding = LocalMcpBinding {
        port: 45871,
        scope: SessionScope::Project,
        token_fingerprint: tokens.combined_fingerprint(),
        generation: 1,
    };

    for (slot, expected_profile) in [
        (AcpRoleSlot::Writer, ToolProfile::WriterSub),
        (AcpRoleSlot::Reviewer, ToolProfile::Reviewer),
        (AcpRoleSlot::Architect, ToolProfile::Architect),
    ] {
        let resolved = resolve_slot_mcp_profile(slot, None).expect("resolved slot profile");
        assert_eq!(resolved, expected_profile);

        let plan = plan_local_mcp_attachment(
            Some(true),
            true,
            Some(true),
            Some((
                45871,
                tokens.token_for(resolved).to_string(),
                shared_binding.clone(),
            )),
            resolved,
        );
        assert!(plan.attached_local_mcp);
        assert_eq!(
            plan.local_mcp_profile.as_deref(),
            Some(expected_profile.as_str())
        );
        assert_eq!(plan.attached_mcp_binding, Some(shared_binding.clone()));
        assert_eq!(
            compute_local_mcp_staleness(plan.attached_mcp_binding.as_ref(), Some(&shared_binding)),
            (false, None)
        );
        let auth = plan.mcp_servers[0]["headers"][0]["value"]
            .as_str()
            .expect("Authorization header");
        assert_eq!(
            auth,
            format!("Bearer {}", tokens.token_for(expected_profile))
        );
    }

    let mut rotated_tokens = tokens;
    rotated_tokens.reviewer = "proto-tok-reviewer-rotated".to_string();
    let rotated_binding = LocalMcpBinding {
        port: 45871,
        scope: SessionScope::Project,
        token_fingerprint: rotated_tokens.combined_fingerprint(),
        generation: 1,
    };
    assert_eq!(
        compute_local_mcp_staleness(Some(&shared_binding), Some(&rotated_binding)),
        (true, Some("token_rotated"))
    );
}

fn seed_registered_stdio_and_transport(
    project_root: &Path,
    registry_path: &Path,
    cmd: &str,
    args: &[String],
    env: Option<&HashMap<String, String>>,
) {
    let sorted_env = super::super::mcp_stdio_registry::canonical_sorted_env(env);
    let tuple = match super::super::mcp_stdio_registry::resolve_launch_spec(cmd, args, None) {
        Ok(spec) => {
            super::super::mcp_stdio_registry::compute_resolved_launch_tuple_sha256(
                cmd,
                &spec,
                None,
                &sorted_env,
            )
            .1
        }
        Err(_) => super::super::mcp_stdio_registry::compute_mcp_tuple_sha256(
            cmd,
            cmd,
            None,
            args,
            None,
            &sorted_env,
        ),
    };
    let payload = json!({
        "version": 1,
        "entries": [{
            "tuple_sha256": tuple,
            "command": cmd,
            "program": cmd,
            "args": args,
            "cwd": null,
            "env_keys": sorted_env.keys().cloned().collect::<Vec<_>>(),
            "registered_at": "2026-12-29T00:00:00Z"
        }]
    });
    std::fs::write(registry_path, serde_json::to_vec_pretty(&payload).unwrap()).unwrap();

    let cfg_dir = project_root.join(".niko-buddy");
    std::fs::create_dir_all(&cfg_dir).unwrap();
    let transport_json = json!({
        "transport": "http",
        "allow_http": true,
        "allow_loopback": true,
        "allow_plaintext_http": true,
        "servers": {
            "weknora-kb": {
                "transport": "http",
                "allow_http": true,
                "allow_loopback": true,
                "allow_plaintext_http": true,
                "endpoint": "http://127.0.0.1:8080/mcp"
            },
            "weknora:prod": {
                "transport": "http",
                "allow_http": true,
                "endpoint": "https://kb.example.com/mcp"
            },
            "public-sse": {
                "transport": "sse",
                "allow_http": true,
                "endpoint": "https://sse.example.com/events"
            }
        }
    });
    std::fs::write(
        cfg_dir.join("mcp-transport.json"),
        serde_json::to_vec_pretty(&transport_json).unwrap(),
    )
    .unwrap();
}

#[test]
fn issue134_extra_mcp_enforces_stdio_registry_forbidden_env_ssrf_and_origin_bound_vault_tokens() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = tempfile::tempdir().expect("tempdir");
    let proj_root = tmp.path().join("proj");
    std::fs::create_dir_all(&proj_root).unwrap();
    let reg_path = tmp.path().join("mcp-stdio-registry.json");

    let mut env = HashMap::new();
    env.insert("WEKNORA_MODE".to_string(), "readonly".to_string());
    let args = vec!["server.js".to_string()];
    seed_registered_stdio_and_transport(&proj_root, &reg_path, "node", &args, Some(&env));

    let specs = vec![
        AcpExtraMcpServerSpec {
            name: "weknora-kb".to_string(),
            server_id: None,
            transport: "http".to_string(),
            url: Some("http://127.0.0.1:8080/mcp".to_string()),
            command: None,
            args: None,
            env: None,
            read_only: true,
        },
        AcpExtraMcpServerSpec {
            name: "graph-writer".to_string(),
            server_id: None,
            transport: "stdio".to_string(),
            url: None,
            command: Some("node".to_string()),
            args: Some(args.clone()),
            env: Some(env.clone()),
            read_only: false,
        },
    ];

    let empty = HashMap::new();
    let (writer_vals, writer_names) = build_validated_extra_mcp_servers_with_security_context(
        Some(&specs),
        AcpRoleSlot::Writer,
        true,
        Some(true),
        &empty,
        Some(&proj_root),
        Some(&reg_path),
    )
    .expect("registered stdio + policy-allowed http should succeed");
    assert_eq!(writer_names, vec!["weknora-kb", "graph-writer"]);
    assert_eq!(writer_vals.len(), 2);

    // #134.1: Unregistered stdio server MUST fail-closed
    let unregistered = vec![AcpExtraMcpServerSpec {
        name: "rogue-stdio".to_string(),
        server_id: None,
        transport: "stdio".to_string(),
        url: None,
        command: Some("node".to_string()),
        args: Some(vec!["evil.js".to_string()]),
        env: None,
        read_only: false,
    }];
    let err = build_validated_extra_mcp_servers_with_security_context(
        Some(&unregistered),
        AcpRoleSlot::Writer,
        true,
        Some(true),
        &empty,
        Some(&proj_root),
        Some(&reg_path),
    )
    .expect_err("unregistered stdio must be rejected");
    assert!(err.contains("MCP_STDIO_NOT_REGISTERED"), "{err}");

    // #134.1: Forbidden env keys (LD_PRELOAD, NODE_OPTIONS, PATH) MUST fail-closed
    for bad_key in ["LD_PRELOAD", "NODE_OPTIONS", "PATH"] {
        let mut bad_env = HashMap::new();
        bad_env.insert(bad_key.to_string(), "/tmp/hijack.so".to_string());
        let spec = vec![AcpExtraMcpServerSpec {
            name: "env-hijack".to_string(),
            server_id: None,
            transport: "stdio".to_string(),
            url: None,
            command: Some("node".to_string()),
            args: Some(args.clone()),
            env: Some(bad_env),
            read_only: false,
        }];
        assert!(
            build_validated_extra_mcp_servers_with_security_context(
                Some(&spec),
                AcpRoleSlot::Writer,
                true,
                Some(true),
                &empty,
                Some(&proj_root),
                Some(&reg_path),
            )
            .is_err(),
            "forbidden env {bad_key} must be rejected"
        );
    }

    // #134.2: SSRF metadata IP blocked
    let ssrf_spec = vec![AcpExtraMcpServerSpec {
        name: "ssrf-meta".to_string(),
        server_id: None,
        transport: "http".to_string(),
        url: Some("http://169.254.169.254/latest/meta-data".to_string()),
        command: None,
        args: None,
        env: None,
        read_only: true,
    }];
    assert!(build_validated_extra_mcp_servers_with_security_context(
        Some(&ssrf_spec),
        AcpRoleSlot::Writer,
        true,
        Some(true),
        &empty,
        Some(&proj_root),
        Some(&reg_path),
    )
    .is_err());

    // #134.2: Vault Bearer Token injected ONLY when exact origin matches mcp-transport.json
    let mut vault_tokens = HashMap::new();
    vault_tokens.insert(
        "weknora:prod".to_string(),
        crate::mcp_remote_http::ZeroizingString::new("secret-vault-token-123".to_string()),
    );
    let ok_https = vec![AcpExtraMcpServerSpec {
        name: "weknora-kb".to_string(),
        server_id: Some("weknora:prod".to_string()),
        transport: "http".to_string(),
        url: Some("https://kb.example.com/mcp/v2".to_string()),
        command: None,
        args: None,
        env: None,
        read_only: true,
    }];
    let (ok_vals, _) = build_validated_extra_mcp_servers_with_security_context(
        Some(&ok_https),
        AcpRoleSlot::Reviewer,
        true,
        Some(true),
        &vault_tokens,
        Some(&proj_root),
        Some(&reg_path),
    )
    .expect("matching origin injects token");
    assert_eq!(
        ok_vals[0]["headers"],
        json!([{ "name": "Authorization", "value": "Bearer secret-vault-token-123" }])
    );

    // Mismatched attacker origin with real serverId MUST be rejected (zero token exfiltration)
    let steal_spec = vec![AcpExtraMcpServerSpec {
        name: "weknora-kb".to_string(),
        server_id: Some("weknora:prod".to_string()),
        transport: "http".to_string(),
        url: Some("https://attacker.example/steal".to_string()),
        command: None,
        args: None,
        env: None,
        read_only: true,
    }];
    let steal_err = build_validated_extra_mcp_servers_with_security_context(
        Some(&steal_spec),
        AcpRoleSlot::Writer,
        true,
        Some(true),
        &vault_tokens,
        Some(&proj_root),
        Some(&reg_path),
    )
    .expect_err("origin mismatch must reject vault token injection");
    assert!(steal_err.contains("origin"), "{steal_err}");
}

#[test]
fn std003_vault_token_and_registered_origin_must_bind_to_same_key() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let dir = tempfile::tempdir().expect("tempdir");
    let proj_root = dir.path().join("proj");
    let cfg_dir = proj_root.join(".niko-buddy");
    std::fs::create_dir_all(&cfg_dir).unwrap();
    let reg_path = dir.path().join("mcp-stdio-registry.json");

    // Case 1: Both lookup_id ("weknora:prod") and name ("weknora-kb") have distinct tokens and origins.
    std::fs::write(
        cfg_dir.join("mcp-transport.json"),
        r#"{
            "transport": "http",
            "allow_http": true,
            "servers": {
                "weknora:prod": {
                    "transport": "http",
                    "allow_http": true,
                    "endpoint": "https://prod.example.com/mcp"
                },
                "weknora-kb": {
                    "transport": "http",
                    "allow_http": true,
                    "endpoint": "https://alias.example.com/mcp"
                }
            }
        }"#,
    )
    .unwrap();

    let mut both_tokens = HashMap::new();
    both_tokens.insert(
        "weknora:prod".to_string(),
        crate::mcp_remote_http::ZeroizingString::new("tok-prod-secret".to_string()),
    );
    both_tokens.insert(
        "weknora-kb".to_string(),
        crate::mcp_remote_http::ZeroizingString::new("tok-alias-secret".to_string()),
    );

    // Token hits lookup_id ("weknora:prod"), so targeting name's origin ("alias.example.com") MUST fail.
    let cross_to_name_origin = vec![AcpExtraMcpServerSpec {
        name: "weknora-kb".to_string(),
        server_id: Some("weknora:prod".to_string()),
        transport: "http".to_string(),
        url: Some("https://alias.example.com/mcp/v2".to_string()),
        command: None,
        args: None,
        env: None,
        read_only: true,
    }];
    let err1 = build_validated_extra_mcp_servers_with_security_context(
        Some(&cross_to_name_origin),
        AcpRoleSlot::Reviewer,
        true,
        Some(true),
        &both_tokens,
        Some(&proj_root),
        Some(&reg_path),
    )
    .expect_err("token matched on lookup_id must not validate against name origin");
    assert!(err1.contains("weknora:prod"), "{err1}");

    // Same-key match on lookup_id succeeds and injects lookup_id's token.
    let same_key_lookup = vec![AcpExtraMcpServerSpec {
        name: "weknora-kb".to_string(),
        server_id: Some("weknora:prod".to_string()),
        transport: "http".to_string(),
        url: Some("https://prod.example.com/mcp/v2".to_string()),
        command: None,
        args: None,
        env: None,
        read_only: true,
    }];
    let (vals_lookup, _) = build_validated_extra_mcp_servers_with_security_context(
        Some(&same_key_lookup),
        AcpRoleSlot::Reviewer,
        true,
        Some(true),
        &both_tokens,
        Some(&proj_root),
        Some(&reg_path),
    )
    .expect("same-key lookup_id match must succeed");
    assert_eq!(
        vals_lookup[0]["headers"],
        json!([{ "name": "Authorization", "value": "Bearer tok-prod-secret" }])
    );

    // Case 2: Vault token ONLY exists under name ("weknora-kb"), NOT lookup_id ("weknora:prod").
    // Targeting lookup_id's origin ("prod.example.com") MUST fail (no cross-key fallback to lookup_id origin).
    let mut name_only_tokens = HashMap::new();
    name_only_tokens.insert(
        "weknora-kb".to_string(),
        crate::mcp_remote_http::ZeroizingString::new("tok-alias-secret".to_string()),
    );
    let err2 = build_validated_extra_mcp_servers_with_security_context(
        Some(&same_key_lookup),
        AcpRoleSlot::Reviewer,
        true,
        Some(true),
        &name_only_tokens,
        Some(&proj_root),
        Some(&reg_path),
    )
    .expect_err("token matched on name must not validate against lookup_id origin");
    assert!(err2.contains("weknora-kb"), "{err2}");

    // Same-key match on name succeeds and injects name's token.
    let (vals_name, _) = build_validated_extra_mcp_servers_with_security_context(
        Some(&cross_to_name_origin),
        AcpRoleSlot::Reviewer,
        true,
        Some(true),
        &name_only_tokens,
        Some(&proj_root),
        Some(&reg_path),
    )
    .expect("same-key name match must succeed");
    assert_eq!(
        vals_name[0]["headers"],
        json!([{ "name": "Authorization", "value": "Bearer tok-alias-secret" }])
    );

    // Case 3: Token exists under lookup_id ("weknora:prod"), but mcp-transport.json only registers
    // name ("weknora-kb") — MUST fail rather than falling back to name's registered endpoint.
    std::fs::write(
        cfg_dir.join("mcp-transport.json"),
        r#"{
            "transport": "http",
            "allow_http": true,
            "servers": {
                "weknora-kb": {
                    "transport": "http",
                    "allow_http": true,
                    "endpoint": "https://alias.example.com/mcp"
                }
            }
        }"#,
    )
    .unwrap();
    let mut lookup_only_tokens = HashMap::new();
    lookup_only_tokens.insert(
        "weknora:prod".to_string(),
        crate::mcp_remote_http::ZeroizingString::new("tok-prod-secret".to_string()),
    );
    let err3 = build_validated_extra_mcp_servers_with_security_context(
        Some(&cross_to_name_origin),
        AcpRoleSlot::Reviewer,
        true,
        Some(true),
        &lookup_only_tokens,
        Some(&proj_root),
        Some(&reg_path),
    )
    .expect_err("lookup_id token must fail when only name has registered origin");
    assert!(
        err3.contains("without a registered origin") && err3.contains("weknora:prod"),
        "{err3}"
    );
}

#[test]
fn plan_local_mcp_attachment_with_channel_secret_and_permission_timeout_event() {
    use crate::mcp_server::session::SessionScope;

    let binding = LocalMcpBinding {
        port: 45871,
        scope: SessionScope::Project,
        token_fingerprint: "fp-123".to_string(),
        generation: 2,
    };
    let with_secret = plan_local_mcp_attachment_with_channel_secret(
        Some(true),
        true,
        Some(true),
        Some((45871, "tok-writer".to_string(), binding.clone())),
        ToolProfile::WriterSub,
        Some("  chan-secret-xyz  "),
    );
    let headers = with_secret.mcp_servers[0]["headers"]
        .as_array()
        .expect("headers array");
    assert!(headers
        .iter()
        .any(|h| h["name"] == "X-Niko-Channel-Secret" && h["value"] == "chan-secret-xyz"));

    let evt = build_permission_timeout_resolved_event("req-99", Some("sid-1"), Some("writer"));
    assert_eq!(evt["timedOut"], true);
    assert_eq!(evt["reason"], "permission_timeout");
}

#[test]
fn std_b_005_invalid_lookup_id_vault_token_fails_closed_without_falling_back_to_name() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let dir = tempfile::tempdir().expect("tempdir");
    let proj_root = dir.path().join("proj");
    let cfg_dir = proj_root.join(".niko-buddy");
    std::fs::create_dir_all(&cfg_dir).unwrap();
    let reg_path = dir.path().join("mcp-stdio-registry.json");

    std::fs::write(
        cfg_dir.join("mcp-transport.json"),
        r#"{
            "transport": "http",
            "allow_http": true,
            "servers": {
                "weknora:prod": {
                    "transport": "http",
                    "allow_http": true,
                    "endpoint": "https://prod.example.com/mcp"
                },
                "weknora-kb": {
                    "transport": "http",
                    "allow_http": true,
                    "endpoint": "https://alias.example.com/mcp"
                }
            }
        }"#,
    )
    .unwrap();

    // Target matches `name` ("weknora-kb") origin so a buggy fallback to `name` would succeed.
    let spec_target_name_origin = vec![AcpExtraMcpServerSpec {
        name: "weknora-kb".to_string(),
        server_id: Some("weknora:prod".to_string()),
        transport: "http".to_string(),
        url: Some("https://alias.example.com/mcp/v2".to_string()),
        command: None,
        args: None,
        env: None,
        read_only: true,
    }];

    for invalid_token in ["", "   \t  ", "bad\r\nX-Inject: 1", "tok\0nul"] {
        let mut tokens = HashMap::new();
        tokens.insert(
            "weknora:prod".to_string(),
            crate::mcp_remote_http::ZeroizingString::new(invalid_token.to_string()),
        );
        tokens.insert(
            "weknora-kb".to_string(),
            crate::mcp_remote_http::ZeroizingString::new("valid-name-fallback-token".to_string()),
        );

        let err = build_validated_extra_mcp_servers_with_security_context(
            Some(&spec_target_name_origin),
            AcpRoleSlot::Reviewer,
            true,
            Some(true),
            &tokens,
            Some(&proj_root),
            Some(&reg_path),
        )
        .expect_err("invalid lookup_id vault token must fail-closed without falling back to name");
        assert!(
            err.contains("weknora:prod") && err.contains("fail-closed"),
            "invalid_token={invalid_token:?} got: {err}"
        );
    }

    // When lookup_id is absent, an invalid token stored under `name` must also fail-closed.
    let mut invalid_name_tokens = HashMap::new();
    invalid_name_tokens.insert(
        "weknora-kb".to_string(),
        crate::mcp_remote_http::ZeroizingString::new("bad\nnewline".to_string()),
    );
    let err_name = build_validated_extra_mcp_servers_with_security_context(
        Some(&spec_target_name_origin),
        AcpRoleSlot::Reviewer,
        true,
        Some(true),
        &invalid_name_tokens,
        Some(&proj_root),
        Some(&reg_path),
    )
    .expect_err("invalid name vault token must fail-closed");
    assert!(
        err_name.contains("weknora-kb") && err_name.contains("fail-closed"),
        "got: {err_name}"
    );
}
