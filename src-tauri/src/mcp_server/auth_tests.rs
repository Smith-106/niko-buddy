use super::*;

#[test]
fn generated_token_is_64_hex_chars() {
    let t = generate_token();
    assert_eq!(t.len(), 64, "两次 uuid v4 simple 拼起来应为 64 字符");
    assert!(t.chars().all(|c| c.is_ascii_hexdigit()));
}

#[test]
fn generated_tokens_differ() {
    assert_ne!(generate_token(), generate_token());
}

#[test]
fn parse_bearer_accepts_canonical_form() {
    assert_eq!(parse_bearer(Some("Bearer abc123")), Some("abc123"));
    assert_eq!(parse_bearer(Some("bearer abc123")), Some("abc123"));
    assert_eq!(parse_bearer(Some("BEARER  abc123 ")), Some("abc123"));
}

#[test]
fn parse_bearer_rejects_other_schemes_and_junk() {
    assert_eq!(parse_bearer(Some("Basic abc")), None);
    assert_eq!(parse_bearer(Some("Bearer")), None);
    assert_eq!(parse_bearer(Some("Bearer ")), None);
    assert_eq!(parse_bearer(Some("abc123")), None);
    assert_eq!(parse_bearer(None), None);
}

#[test]
fn tokens_match_is_exact() {
    assert!(tokens_match("abc", "abc"));
    assert!(!tokens_match("abc", "abd"));
    assert!(!tokens_match("abc", "abcd"));
    assert!(!tokens_match("", "abc"));
}

#[test]
fn verify_rejects_empty_expected_token() {
    // fail-closed：没有配置 token 时不能变成"人人可进"。
    assert!(!verify_authorization(Some("Bearer anything"), ""));
}

#[test]
fn verify_end_to_end() {
    let expected = generate_token();
    let header = format!("Bearer {expected}");
    assert!(verify_authorization(Some(&header), &expected));
    assert!(!verify_authorization(Some("Bearer deadbeef"), &expected));
    assert!(!verify_authorization(None, &expected));
}

#[test]
fn token_lock_serializes_concurrent_ensure_rotate_and_read() {
    use std::collections::HashMap;
    use std::sync::{Arc, Barrier, Mutex};
    let store = Arc::new(Mutex::new(HashMap::<String, String>::new()));
    let put_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let barrier = Arc::new(Barrier::new(4));

    let mut handles = Vec::new();
    for _ in 0..4 {
        let store_c = Arc::clone(&store);
        let count_c = Arc::clone(&put_count);
        let barrier_c = Arc::clone(&barrier);
        handles.push(std::thread::spawn(move || {
            barrier_c.wait();
            ensure_profile_tokens_with(
                |k| Ok(store_c.lock().unwrap().get(&k).cloned()),
                |k, v| {
                    std::thread::sleep(std::time::Duration::from_millis(5));
                    count_c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    store_c.lock().unwrap().insert(k, v);
                    Ok(String::new())
                },
                |k| Ok(store_c.lock().unwrap().remove(&k).is_some()),
            )
            .unwrap()
        }));
    }

    let results: Vec<(ProfileTokens, bool)> =
        handles.into_iter().map(|h| h.join().unwrap()).collect();
    // 4 个并发线程只应写入 1 轮（共 4 个 profile 键），绝不重复覆盖。
    assert_eq!(put_count.load(std::sync::atomic::Ordering::SeqCst), 4);
    for (tokens, migrated) in &results {
        assert_eq!(tokens, &results[0].0);
        assert!(!migrated);
    }

    let rotated = rotate_profile_tokens_with(
        |k, v| {
            store.lock().unwrap().insert(k, v);
            Ok(String::new())
        },
        |k| Ok(store.lock().unwrap().remove(&k).is_some()),
    )
    .unwrap();
    assert_ne!(rotated.writer_sub, results[0].0.writer_sub);
    assert_ne!(rotated.reviewer, results[0].0.reviewer);
    assert_ne!(rotated.architect, results[0].0.architect);
    assert_ne!(rotated.full_legacy, results[0].0.full_legacy);

    let snapshot =
        read_profile_tokens_locked_with(|k| Ok(store.lock().unwrap().get(&k).cloned())).unwrap();
    assert_eq!(
        snapshot.writer_sub.as_deref(),
        Some(rotated.writer_sub.as_str())
    );
    assert_eq!(
        snapshot.reviewer.as_deref(),
        Some(rotated.reviewer.as_str())
    );
    assert_eq!(
        snapshot.architect.as_deref(),
        Some(rotated.architect.as_str())
    );
    assert_eq!(
        snapshot.full_legacy.as_deref(),
        Some(rotated.full_legacy.as_str())
    );
}

#[test]
fn ensure_profile_tokens_retires_legacy_key_without_reusing_as_full_legacy() {
    use std::cell::RefCell;
    use std::collections::{HashMap, HashSet};
    let store = RefCell::new(HashMap::<String, String>::new());
    let legacy_val = "legacy_shared_token_0123456789abcdef0123456789abcdef0123456789ab";
    store
        .borrow_mut()
        .insert(LEGACY_TOKEN_VAULT_KEY.to_string(), legacy_val.to_string());

    let (tokens, migrated) = ensure_profile_tokens_with(
        |k| Ok(store.borrow().get(&k).cloned()),
        |k, v| {
            store.borrow_mut().insert(k, v);
            Ok(String::new())
        },
        |k| Ok(store.borrow_mut().remove(&k).is_some()),
    )
    .expect("migration from legacy key should succeed");

    assert!(
        migrated,
        "first upgrade off legacy key must signal migration"
    );
    assert!(
        !store.borrow().contains_key(LEGACY_TOKEN_VAULT_KEY),
        "legacy shared key must be deleted after migration"
    );
    let mut seen = HashSet::new();
    for (profile, tok) in tokens.entries() {
        assert_eq!(tok.len(), 64, "{profile:?} token must be 64-hex CSPRNG");
        assert!(tok.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(
            tok, legacy_val,
            "{profile:?} must NEVER reuse retired legacy token"
        );
        assert!(seen.insert(tok), "all 4 profile tokens must be distinct");
        assert_eq!(
            store
                .borrow()
                .get(vault_key_for_profile(profile))
                .map(String::as_str),
            Some(tok)
        );
    }

    // 第二次调用幂等返回同一组 4 档 token，且 migrated_from_legacy = false。
    let (again, migrated_again) = ensure_profile_tokens_with(
        |k| Ok(store.borrow().get(&k).cloned()),
        |k, v| {
            store.borrow_mut().insert(k, v);
            Ok(String::new())
        },
        |k| Ok(store.borrow_mut().remove(&k).is_some()),
    )
    .expect("idempotent ensure");
    assert!(!migrated_again);
    assert_eq!(again, tokens);
}

#[test]
fn ensure_profile_tokens_fails_closed_on_duplicate_vault_tokens() {
    use std::cell::RefCell;
    use std::collections::HashMap;
    let store = RefCell::new(HashMap::<String, String>::new());
    let dup = generate_token();
    store
        .borrow_mut()
        .insert(WRITER_SUB_TOKEN_VAULT_KEY.to_string(), dup.clone());
    store
        .borrow_mut()
        .insert(REVIEWER_TOKEN_VAULT_KEY.to_string(), dup.clone());

    let err = ensure_profile_tokens_with(
        |k| Ok(store.borrow().get(&k).cloned()),
        |k, v| {
            store.borrow_mut().insert(k, v);
            Ok(String::new())
        },
        |k| Ok(store.borrow_mut().remove(&k).is_some()),
    )
    .expect_err("duplicate tokens in vault must fail closed");
    assert!(!err.contains(&dup), "error must never leak raw token");
}

#[test]
fn authenticate_authorization_resolves_all_four_profiles_and_fails_closed_on_duplicates_or_empty() {
    let tokens = ProfileTokens {
        writer_sub: generate_token(),
        reviewer: generate_token(),
        architect: generate_token(),
        full_legacy: generate_token(),
    };

    for (profile, tok) in tokens.entries() {
        let hdr = format!("Bearer {tok}");
        assert_eq!(
            authenticate_authorization(Some(&hdr), &tokens),
            Some(profile)
        );
    }
    assert_eq!(
        authenticate_authorization(Some("Bearer wrong"), &tokens),
        None
    );
    assert_eq!(authenticate_authorization(None, &tokens), None);

    // 空 token 必须 fail-closed
    let empty = ProfileTokens {
        writer_sub: String::new(),
        reviewer: String::new(),
        architect: String::new(),
        full_legacy: String::new(),
    };
    assert_eq!(
        authenticate_authorization(Some("Bearer anything"), &empty),
        None
    );

    // 重复 token 必须 fail-closed 返回 None（绝不静默归属任一档位）
    let dup = generate_token();
    let collided = ProfileTokens {
        writer_sub: dup.clone(),
        reviewer: dup.clone(),
        architect: generate_token(),
        full_legacy: generate_token(),
    };
    assert!(collided.validate().is_err());
    assert_eq!(
        authenticate_authorization(Some(&format!("Bearer {dup}")), &collided),
        None
    );

    // Debug 输出不得泄露明文，combined_fingerprint 任一档变动即变化
    let dbg_str = format!("{tokens:?}");
    for (_, tok) in tokens.entries() {
        assert!(!dbg_str.contains(tok), "ProfileTokens Debug leaked token");
    }
    let fp1 = tokens.combined_fingerprint();
    assert_eq!(fp1.len(), 64);
    let mut modified = tokens.clone();
    modified.reviewer = generate_token();
    assert_ne!(fp1, modified.combined_fingerprint());
    // 交换两个档位的 token 也必须改变联合指纹（域分离顺序敏感）
    let mut swapped = tokens.clone();
    std::mem::swap(&mut swapped.writer_sub, &mut swapped.reviewer);
    assert_ne!(fp1, swapped.combined_fingerprint());
}

#[test]
fn profile_token_slots_debug_redacts_secrets_and_token_for_covers_all_profiles() {
    let tokens = ProfileTokens {
        writer_sub: "secret-writer-123".to_string(),
        reviewer: "secret-reviewer-456".to_string(),
        architect: "   ".to_string(),
        full_legacy: "secret-legacy-789".to_string(),
    };
    let slots = tokens.to_slots();
    assert_eq!(
        slots.token_for(ToolProfile::WriterSub),
        Some("secret-writer-123")
    );
    assert_eq!(
        slots.token_for(ToolProfile::Reviewer),
        Some("secret-reviewer-456")
    );
    assert_eq!(slots.token_for(ToolProfile::Architect), None);
    assert_eq!(
        slots.token_for(ToolProfile::FullLegacy),
        Some("secret-legacy-789")
    );

    let dbg = format!("{slots:?}");
    assert!(dbg.contains("<redacted>"));
    assert!(!dbg.contains("secret-writer-123"));
    assert!(!dbg.contains("secret-reviewer-456"));
    assert!(!dbg.contains("secret-legacy-789"));

    assert_eq!(
        ProfileTokenSlots::default().token_for(ToolProfile::Reviewer),
        None
    );
}

#[test]
fn generate_distinct_and_ensure_cover_collision_retry_exhaustion_and_vault_errors() {
    use std::cell::RefCell;
    use std::collections::HashMap;

    // 1) generate_distinct_profile_tokens_with: retries past forbidden value, then succeeds
    let mut seq = ["forbidden", "a1", "a1", "b2", "c3", "d4"].into_iter();
    let distinct = generate_distinct_profile_tokens_with(Some("forbidden"), || {
        seq.next().unwrap_or("fallback").to_string()
    })
    .expect("retry past forbidden/duplicate succeeds");
    assert_eq!(distinct.writer_sub, "a1");
    assert_eq!(distinct.reviewer, "b2");
    assert_eq!(distinct.architect, "c3");
    assert_eq!(distinct.full_legacy, "d4");

    // 2) generate_distinct_profile_tokens_with: exhausts 8 retries and fails closed
    let err_exhaust = generate_distinct_profile_tokens_with(Some("same"), || "same".to_string())
        .expect_err("stuck generator must fail closed");
    assert!(err_exhaust.contains("failed to generate distinct profile bearer tokens"));

    // 3) ensure_profile_tokens_with: collision with retired legacy secret fails closed
    let store = RefCell::new(HashMap::<String, String>::new());
    let shared = "legacy-colliding-secret-value";
    store
        .borrow_mut()
        .insert(LEGACY_TOKEN_VAULT_KEY.to_string(), shared.to_string());
    store
        .borrow_mut()
        .insert(ARCHITECT_TOKEN_VAULT_KEY.to_string(), shared.to_string());
    let err_legacy_hit = ensure_profile_tokens_with(
        |k| Ok(store.borrow().get(&k).cloned()),
        |k, v| {
            store.borrow_mut().insert(k, v);
            Ok(String::new())
        },
        |k| Ok(store.borrow_mut().remove(&k).is_some()),
    )
    .expect_err("profile token colliding with legacy secret must fail closed");
    assert!(err_legacy_hit.contains("collides with retired legacy token"));
    assert!(!err_legacy_hit.contains(shared));

    // 4) ensure_profile_tokens_with_gen: retries past existing later slot, and exhausts on stuck gen
    let store_partial = RefCell::new(HashMap::<String, String>::new());
    store_partial.borrow_mut().insert(
        FULL_LEGACY_TOKEN_VAULT_KEY.to_string(),
        "keep-full".to_string(),
    );
    let mut seq2 = ["keep-full", "w1", "r1", "a1"].into_iter();
    let (resolved, migrated) = ensure_profile_tokens_with_gen(
        |k| Ok(store_partial.borrow().get(&k).cloned()),
        |k, v| {
            store_partial.borrow_mut().insert(k, v);
            Ok(String::new())
        },
        |k| Ok(store_partial.borrow_mut().remove(&k).is_some()),
        || seq2.next().unwrap_or("x").to_string(),
    )
    .expect("partial vault fills missing slots avoiding existing full_legacy");
    assert!(!migrated);
    assert_eq!(resolved.full_legacy, "keep-full");
    assert_eq!(resolved.writer_sub, "w1");

    let err_gen = ensure_profile_tokens_with_gen(
        |k| Ok((k == FULL_LEGACY_TOKEN_VAULT_KEY).then(|| "stuck".to_string())),
        |_, _| Ok(String::new()),
        |_| Ok(false),
        || "stuck".to_string(),
    )
    .expect_err("stuck generator in ensure must fail closed");
    assert!(err_gen.contains("failed to generate distinct profile bearer token"));

    // 5) Vault read/put/delete error propagation across ensure/rotate/read
    assert!(ensure_profile_tokens_with(
        |_| Err("get failed".to_string()),
        |_, _| Ok(String::new()),
        |_| Ok(false),
    )
    .is_err());
    assert!(ensure_profile_tokens_with(
        |_| Ok(None),
        |_, _| Err("put failed".to_string()),
        |_| Ok(false),
    )
    .is_err());
    assert!(ensure_profile_tokens_with(
        |k| Ok((k == LEGACY_TOKEN_VAULT_KEY).then(|| "old".to_string())),
        |_, _| Ok(String::new()),
        |_| Err("delete failed".to_string()),
    )
    .is_err());
    assert!(
        rotate_profile_tokens_with(|_, _| Err("rotate put failed".to_string()), |_| Ok(false),)
            .is_err()
    );
    assert!(read_profile_tokens_locked_with(|_| Err("read failed".to_string())).is_err());
    let blank_slots = read_profile_tokens_locked_with(|_| Ok(Some("   ".to_string())))
        .expect("blank vault values filter to None");
    assert_eq!(blank_slots, ProfileTokenSlots::default());
}

#[test]
fn w3c7_auth_validation_and_selective_vault_read_errors() {
    // L306: generate_distinct_profile_tokens_with_dyn rejects blank generated token via validate()?
    let mut seq_blank_gen = ["   ", "a1", "b2", "c3"].into_iter();
    assert!(generate_distinct_profile_tokens_with(None, || {
        seq_blank_gen.next().unwrap_or("z").to_string()
    })
    .is_err());

    // L421: ensure_profile_tokens_with_gen_dyn rejects blank generated token via validate()?
    let mut seq_blank_ensure = ["   ", "a1", "b2", "c3"].into_iter();
    assert!(ensure_profile_tokens_with_gen(
        |_| Ok(None),
        |_, _| Ok(String::new()),
        |_| Ok(false),
        || seq_blank_ensure.next().unwrap_or("z").to_string(),
    )
    .is_err());

    // L363: error reading per-profile slot in ensure_profile_tokens_with_gen_dyn
    assert!(ensure_profile_tokens_with(
        |k| {
            if k == WRITER_SUB_TOKEN_VAULT_KEY {
                Err("writer-sub read failed".to_string())
            } else {
                Ok(None)
            }
        },
        |_, _| Ok(String::new()),
        |_| Ok(false),
    )
    .is_err());

    // L470-472: selective errors reading Reviewer / Architect / FullLegacy slots
    for fail_key in [
        REVIEWER_TOKEN_VAULT_KEY,
        ARCHITECT_TOKEN_VAULT_KEY,
        FULL_LEGACY_TOKEN_VAULT_KEY,
    ] {
        assert!(
            read_profile_tokens_locked_with(|k| {
                if k == fail_key {
                    Err("slot read failed".to_string())
                } else {
                    Ok(None)
                }
            })
            .is_err(),
            "expected error for {fail_key}"
        );
    }
}

#[test]
fn p2_tokens_match_constant_time_handles_equal_mismatch_and_varying_lengths() {
    assert!(tokens_match("", ""));
    assert!(tokens_match("tok-alpha-1234", "tok-alpha-1234"));
    assert!(tokens_match("令牌-utf8-✓", "令牌-utf8-✓"));

    assert!(!tokens_match("tok-alpha-1234", "tok-alpha-1235"));
    assert!(!tokens_match("tok-alpha-1234", "tok-alpha-123"));
    assert!(!tokens_match("tok-alpha-123", "tok-alpha-1234"));
    assert!(!tokens_match("", "non-empty"));
    assert!(!tokens_match("non-empty", ""));
}

#[test]
fn g23_clipper_token_verify_load_rotate_and_mcp_collision_isolation() {
    use std::cell::RefCell;
    use std::collections::HashMap;

    assert_eq!(CLIPPER_TOKEN_VAULT_KEY, "mcp-server:bearer-token:clipper");

    // 1. verify_clipper_authorization: fail-closed on empty/whitespace, exact constant-time match
    assert!(!verify_clipper_authorization(Some("Bearer anything"), ""));
    assert!(!verify_clipper_authorization(
        Some("Bearer anything"),
        "   \t  "
    ));
    let clip_tok = generate_token();
    assert!(verify_clipper_authorization(
        Some(&format!("Bearer {clip_tok}")),
        &clip_tok
    ));
    assert!(verify_clipper_authorization(
        Some(&format!("bearer {clip_tok}")),
        &format!("  {clip_tok}  ")
    ));
    assert!(!verify_clipper_authorization(
        Some("Basic wrong"),
        &clip_tok
    ));
    assert!(!verify_clipper_authorization(
        Some("Bearer wrong-token"),
        &clip_tok
    ));
    assert!(!verify_clipper_authorization(None, &clip_tok));

    // 2. read_clipper_token_with: empty / blank -> None, value -> Some
    let store = RefCell::new(HashMap::<String, String>::new());
    assert_eq!(
        read_clipper_token_with(|k| Ok(store.borrow().get(&k).cloned())).unwrap(),
        None
    );
    store
        .borrow_mut()
        .insert(CLIPPER_TOKEN_VAULT_KEY.to_string(), "   ".to_string());
    assert_eq!(
        read_clipper_token_with(|k| Ok(store.borrow().get(&k).cloned())).unwrap(),
        None
    );
    store.borrow_mut().clear();

    // 3. load_or_create_clipper_token_with_gen avoids MCP profile & legacy tokens and is idempotent
    store
        .borrow_mut()
        .insert(WRITER_SUB_TOKEN_VAULT_KEY.to_string(), "mcp-w".to_string());
    store
        .borrow_mut()
        .insert(REVIEWER_TOKEN_VAULT_KEY.to_string(), "mcp-r".to_string());
    store
        .borrow_mut()
        .insert(ARCHITECT_TOKEN_VAULT_KEY.to_string(), "mcp-a".to_string());
    store
        .borrow_mut()
        .insert(FULL_LEGACY_TOKEN_VAULT_KEY.to_string(), "mcp-f".to_string());
    store
        .borrow_mut()
        .insert(LEGACY_TOKEN_VAULT_KEY.to_string(), "mcp-old".to_string());

    let mut seq = ["  ", "mcp-w", "mcp-old", "clipper-tok-v1"].into_iter();
    let created = load_or_create_clipper_token_with_gen(
        |k| Ok(store.borrow().get(&k).cloned()),
        |k, v| {
            store.borrow_mut().insert(k, v);
            Ok(String::new())
        },
        || seq.next().unwrap_or("fallback").to_string(),
    )
    .expect("clipper token created distinct from all MCP tokens");
    assert_eq!(created, "clipper-tok-v1");
    assert_eq!(
        read_clipper_token_with(|k| Ok(store.borrow().get(&k).cloned())).unwrap(),
        Some("clipper-tok-v1".to_string())
    );

    // 幂等读取
    let again = load_or_create_clipper_token_with_gen(
        |k| Ok(store.borrow().get(&k).cloned()),
        |_, _| panic!("should not rewrite existing clipper token"),
        || panic!("should not regenerate existing clipper token"),
    )
    .expect("idempotent load");
    assert_eq!(again, "clipper-tok-v1");

    // 4. rotate_clipper_token_with_gen skips old clipper token and MCP tokens
    let mut rot_seq = ["clipper-tok-v1", "mcp-a", "clipper-tok-v2"].into_iter();
    let rotated = rotate_clipper_token_with_gen(
        |k| Ok(store.borrow().get(&k).cloned()),
        |k, v| {
            store.borrow_mut().insert(k, v);
            Ok(String::new())
        },
        || rot_seq.next().unwrap_or("fallback").to_string(),
    )
    .expect("rotate clipper token succeeds");
    assert_eq!(rotated, "clipper-tok-v2");
    assert_eq!(
        store
            .borrow()
            .get(CLIPPER_TOKEN_VAULT_KEY)
            .map(String::as_str),
        Some("clipper-tok-v2")
    );

    // 5. 若凭据库中已存 clipper token 与 MCP profile token 碰撞，load 必须 fail-closed 报错且不泄露明文
    store
        .borrow_mut()
        .insert(CLIPPER_TOKEN_VAULT_KEY.to_string(), "mcp-a".to_string());
    let collision_err = load_or_create_clipper_token_with_gen(
        |k| Ok(store.borrow().get(&k).cloned()),
        |k, v| {
            store.borrow_mut().insert(k, v);
            Ok(String::new())
        },
        generate_token,
    )
    .expect_err("colliding clipper token must fail closed");
    assert!(collision_err.contains("collides with MCP profile token"));
    assert!(!collision_err.contains("mcp-a"));

    // 6. 卡死生成器（连续 8 次碰撞）必须 fail-closed，且 vault 读/写错误向上透传
    let exhaust_err = rotate_clipper_token_with_gen(
        |k| Ok(store.borrow().get(&k).cloned()),
        |_, _| Ok(String::new()),
        || "mcp-w".to_string(),
    )
    .expect_err("stuck clipper token generator must fail closed");
    assert!(exhaust_err.contains("failed to generate distinct clipper bearer token"));

    assert!(read_clipper_token_with(|_| Err("vault read err".into())).is_err());
    assert!(load_or_create_clipper_token_with_gen(
        |_| Err("vault read err".into()),
        |_, _| Ok(String::new()),
        generate_token,
    )
    .is_err());
    assert!(load_or_create_clipper_token_with_gen(
        |_| Ok(None),
        |_, _| Err("vault put err".into()),
        generate_token,
    )
    .is_err());
    assert!(rotate_clipper_token_with_gen(
        |_| Ok(None),
        |_, _| Err("vault rotate put err".into()),
        generate_token,
    )
    .is_err());
}
