use super::*;

fn sample_manifest(min_nb_version: &str) -> SkillBundleManifest {
    SkillBundleManifest {
        schema: SKILL_BUNDLE_SCHEMA.to_string(),
        schema_version: SKILL_BUNDLE_SCHEMA_VERSION,
        id: "demo-skill".to_string(),
        name: "Demo Skill".to_string(),
        version: "1.0.0".to_string(),
        content_hash: "a".repeat(64),
        source: "local".to_string(),
        trust_level: SKILL_BUNDLE_TRUST_UNTRUSTED.to_string(),
        min_nb_version: min_nb_version.to_string(),
        deps: vec![],
        allowlist: SkillBundleAllowlist {
            readable_state: vec![],
            writable_artifacts: vec![],
        },
        files: vec![BundleFileRef {
            path: "skills/demo-skill/SKILL.md".to_string(),
            hash: "b".repeat(64),
            size: 16,
        }],
    }
}

#[test]
fn def_w2_024_strict_semver_rejects_malformed_and_overflow_versions() {
    assert_eq!(parse_strict_semver("2.8.2").unwrap(), (2, 8, 2));
    assert_eq!(
        parse_strict_semver("2.10.0-rc.1+build.42").unwrap(),
        (2, 10, 0)
    );
    assert!(version_at_least("2.10.0", "2.9.9").unwrap());
    assert!(!version_at_least("2.8.2", "3.0.0").unwrap());

    for bad in [
        "v9.0.0",
        ">=9.0.0",
        " 9.0.0",
        "9.0.0 ",
        "99999999999999999999999999.0.0",
        "1.2",
        "1.2.3.4",
        "1.2.3-",
        "1.2.3+",
        "1.2.3-rc..1",
        "1.two.3",
        "",
    ] {
        assert!(
            parse_strict_semver(bad).is_err(),
            "malformed semver must be rejected: {bad:?}"
        );
        assert!(
            version_at_least("2.43.0", bad).is_err(),
            "version_at_least must fail closed on malformed required version: {bad:?}"
        );
        assert!(
            validate_manifest(&sample_manifest(bad)).is_err(),
            "validate_manifest must fail closed on malformed min_nb_version: {bad:?}"
        );
    }
}

#[test]
fn def_w2_035_shared_c007_contract_blocks_full_cross_platform_union() {
    let exts = executable_extensions();
    assert_eq!(exts.len(), 50, "expected full 50-extension C-007 union");
    for ext in [
        "wasm", "ts", "tsx", "msi", "vbe", "jse", "wsf", "wsh", "command", "psm1", "vbs", "hta",
        "jar", "lua", "scpt", "lnk", "bin", "ps1", "exe", "sh", "py", "dmg", "pkg", "appimage",
        "workflow", "reg", "inf", "sys", "drv",
    ] {
        let candidate = format!("skills/demo/payload.{ext}");
        assert!(
            is_executable_name(&candidate),
            "C-007 contract must block .{ext}"
        );
        assert!(
            is_forbidden_declarative_entry(&candidate),
            "declarative export must also block .{ext}"
        );
    }
    for allowed in ALLOWED_EXTENSIONS {
        assert!(
            !is_executable_name(&format!("skills/demo/doc.{allowed}")),
            "allowlist extension .{allowed} must not collide with denylist"
        );
    }
}

#[test]
fn wave5_ed25519_publisher_signature_verifies_and_fails_closed() {
    use ring::signature::{Ed25519KeyPair, KeyPair};

    let seed = [42u8; 32];
    let key_pair = Ed25519KeyPair::from_seed_unchecked(&seed).expect("ed25519 seed");
    let pk_b64 = BASE64_STANDARD.encode(key_pair.public_key().as_ref());

    let manifest = sample_manifest("2.48.0");
    let raw_manifest = serde_json::to_vec(&manifest).unwrap();
    let manifest_sha = manifest_sha256_of(&raw_manifest);
    let msg = build_publisher_signing_message(&manifest, &manifest_sha);
    let sig_bytes = key_pair.sign(&msg);
    let sig_envelope = SkillBundlePublisherSignature {
        schema: SKILL_BUNDLE_SIGNATURE_SCHEMA.to_string(),
        algorithm: "ed25519".to_string(),
        publisher_id: "niko-official".to_string(),
        key_id: "release-2026".to_string(),
        public_key_base64: pk_b64.clone(),
        signature_base64: BASE64_STANDARD.encode(sig_bytes.as_ref()),
        manifest_sha256: manifest_sha.clone(),
        signed_at: "2026-12-18T00:00:00Z".to_string(),
    };
    let raw_sig = serde_json::to_vec(&sig_envelope).unwrap();

    // 1. 受信任发布者公钥：通过验签并标记 verified_trusted
    let trusted = vec![TrustedPublisherKey {
        publisher_id: "niko-official".to_string(),
        key_id: "release-2026".to_string(),
        public_key_base64: pk_b64.clone(),
        revoked: false,
    }];
    let ok_trusted =
        verify_publisher_signature_bytes(&raw_sig, &manifest, &manifest_sha, &trusted).unwrap();
    assert!(ok_trusted.publisher_verified);
    assert_eq!(ok_trusted.signature_status, "verified_trusted");
    assert_eq!(ok_trusted.publisher_id.as_deref(), Some("niko-official"));

    // 2. 合法签名但不在本地信任注册表：标记 verified_untrusted_key（不提升为 verified）
    let ok_untrusted =
        verify_publisher_signature_bytes(&raw_sig, &manifest, &manifest_sha, &[]).unwrap();
    assert!(!ok_untrusted.publisher_verified);
    assert_eq!(ok_untrusted.signature_status, "verified_untrusted_key");

    // 3. 公钥已吊销：fail-closed 拒收
    let revoked = vec![TrustedPublisherKey {
        publisher_id: "niko-official".to_string(),
        key_id: "release-2026".to_string(),
        public_key_base64: pk_b64.clone(),
        revoked: true,
    }];
    let revoked_err =
        verify_publisher_signature_bytes(&raw_sig, &manifest, &manifest_sha, &revoked).unwrap_err();
    assert!(revoked_err.contains("revoked"));

    // 3b. D9.2：即使前序低优先级注册表存在未吊销副本，后续任意吊销记录（含仅匹配公钥）均 fail-closed 拒收
    let shadowed_by_id = vec![
        TrustedPublisherKey {
            publisher_id: "niko-official".to_string(),
            key_id: "release-2026".to_string(),
            public_key_base64: pk_b64.clone(),
            revoked: false,
        },
        TrustedPublisherKey {
            publisher_id: "niko-official".to_string(),
            key_id: "release-2026".to_string(),
            public_key_base64: pk_b64.clone(),
            revoked: true,
        },
    ];
    assert!(
        verify_publisher_signature_bytes(&raw_sig, &manifest, &manifest_sha, &shadowed_by_id)
            .unwrap_err()
            .contains("revoked")
    );
    let shadowed_by_pubkey = vec![
        TrustedPublisherKey {
            publisher_id: "niko-official".to_string(),
            key_id: "release-2026".to_string(),
            public_key_base64: pk_b64.clone(),
            revoked: false,
        },
        TrustedPublisherKey {
            publisher_id: "compromised-alias".to_string(),
            key_id: "other-id".to_string(),
            public_key_base64: pk_b64,
            revoked: true,
        },
    ];
    assert!(verify_publisher_signature_bytes(
        &raw_sig,
        &manifest,
        &manifest_sha,
        &shadowed_by_pubkey
    )
    .unwrap_err()
    .contains("revoked"));

    // 4. 篡改清单内容哈希：密码学验签失败
    let mut tampered_manifest = manifest.clone();
    tampered_manifest.content_hash = "f".repeat(64);
    assert!(verify_publisher_signature_bytes(
        &raw_sig,
        &tampered_manifest,
        &manifest_sha,
        &trusted
    )
    .is_err());

    // 5. 篡改签名字节：密码学验签失败
    let mut bad_sig = sig_envelope.clone();
    let mut bad_bytes = sig_bytes.as_ref().to_vec();
    bad_bytes[0] ^= 0xff;
    bad_sig.signature_base64 = BASE64_STANDARD.encode(&bad_bytes);
    assert!(verify_publisher_signature_bytes(
        &serde_json::to_vec(&bad_sig).unwrap(),
        &manifest,
        &manifest_sha,
        &trusted
    )
    .is_err());

    // 6. D9.2: publisher_id / key_id 携带前后空白必须 fail-closed 拒收（禁止空白绕过吊销表）
    let mut padded_sig = sig_envelope.clone();
    padded_sig.publisher_id = " niko-official ".to_string();
    assert!(verify_publisher_signature_bytes(
        &serde_json::to_vec(&padded_sig).unwrap(),
        &manifest,
        &manifest_sha,
        &trusted
    )
    .unwrap_err()
    .contains("whitespace"));

    // 7. D9.2: 吊销表条目含前后空白时同样通过 trim 归一化拦截
    let padded_revoked = vec![TrustedPublisherKey {
        publisher_id: " niko-official ".to_string(),
        key_id: " release-2026 ".to_string(),
        public_key_base64: "different-key".to_string(),
        revoked: true,
    }];
    assert!(
        verify_publisher_signature_bytes(&raw_sig, &manifest, &manifest_sha, &padded_revoked)
            .unwrap_err()
            .contains("revoked")
    );
}

#[test]
fn verify_publisher_signature_rejects_malformed_envelopes_and_keys() {
    let manifest = sample_manifest("2.48.0");
    let raw_manifest = serde_json::to_vec(&manifest).unwrap();
    let manifest_sha = manifest_sha256_of(&raw_manifest);

    let err_json =
        verify_publisher_signature_bytes(b"{not-json", &manifest, &manifest_sha, &[]).unwrap_err();
    assert!(err_json.contains("signature.json parse failed"));

    let base = SkillBundlePublisherSignature {
        schema: SKILL_BUNDLE_SIGNATURE_SCHEMA.to_string(),
        algorithm: "ed25519".to_string(),
        publisher_id: "pub".to_string(),
        key_id: "k1".to_string(),
        public_key_base64: BASE64_STANDARD.encode([1u8; 32]),
        signature_base64: BASE64_STANDARD.encode([2u8; 64]),
        manifest_sha256: manifest_sha.clone(),
        signed_at: "2026-12-20T00:00:00Z".to_string(),
    };

    let mut wrong_schema = base.clone();
    wrong_schema.schema = "nbskill-sig/99".to_string();
    assert!(verify_publisher_signature_bytes(
        &serde_json::to_vec(&wrong_schema).unwrap(),
        &manifest,
        &manifest_sha,
        &[]
    )
    .unwrap_err()
    .contains("unsupported signature schema"));

    let mut wrong_alg = base.clone();
    wrong_alg.algorithm = "rsa".to_string();
    assert!(verify_publisher_signature_bytes(
        &serde_json::to_vec(&wrong_alg).unwrap(),
        &manifest,
        &manifest_sha,
        &[]
    )
    .unwrap_err()
    .contains("unsupported signature algorithm"));

    let mut wrong_sha = base.clone();
    wrong_sha.manifest_sha256 = "0".repeat(64);
    assert!(verify_publisher_signature_bytes(
        &serde_json::to_vec(&wrong_sha).unwrap(),
        &manifest,
        &manifest_sha,
        &[]
    )
    .unwrap_err()
    .contains("manifest_sha256 mismatch"));

    let mut bad_pk_b64 = base.clone();
    bad_pk_b64.public_key_base64 = "%%%not-b64%%%".to_string();
    assert!(verify_publisher_signature_bytes(
        &serde_json::to_vec(&bad_pk_b64).unwrap(),
        &manifest,
        &manifest_sha,
        &[]
    )
    .unwrap_err()
    .contains("invalid base64 public_key"));

    let mut short_pk = base.clone();
    short_pk.public_key_base64 = BASE64_STANDARD.encode([1u8; 16]);
    assert!(verify_publisher_signature_bytes(
        &serde_json::to_vec(&short_pk).unwrap(),
        &manifest,
        &manifest_sha,
        &[]
    )
    .unwrap_err()
    .contains("invalid Ed25519 public key length"));

    let mut bad_sig_b64 = base.clone();
    bad_sig_b64.signature_base64 = "%%%not-b64%%%".to_string();
    assert!(verify_publisher_signature_bytes(
        &serde_json::to_vec(&bad_sig_b64).unwrap(),
        &manifest,
        &manifest_sha,
        &[]
    )
    .unwrap_err()
    .contains("invalid base64 signature"));

    let mut short_sig = base;
    short_sig.signature_base64 = BASE64_STANDARD.encode([2u8; 16]);
    assert!(verify_publisher_signature_bytes(
        &serde_json::to_vec(&short_sig).unwrap(),
        &manifest,
        &manifest_sha,
        &[]
    )
    .unwrap_err()
    .contains("invalid Ed25519 signature length"));
}

#[test]
fn markdown_sanitization_and_frontmatter_helpers_cover_edge_branches() {
    assert_eq!(unquote_yaml_scalar(r#""hello\nworld""#), "hello\nworld");
    assert_eq!(unquote_yaml_scalar(r#""bad\xescape""#), r"bad\xescape");
    assert_eq!(unquote_yaml_scalar("'it''s ok'"), "it's ok");
    assert_eq!(unquote_yaml_scalar("plain"), "plain");

    assert!(looks_like_yaml_frontmatter_lines(&[
        "",
        "# comment",
        "  indented: 1",
        "- item",
        "name: demo",
    ]));
    assert!(!looks_like_yaml_frontmatter_lines(&["not yaml line"]));
    assert!(!looks_like_yaml_frontmatter_lines(&["bad key: val"]));
    assert!(!looks_like_yaml_frontmatter_lines(&["# only comment"]));

    assert_eq!(
        extract_frontmatter_description(&[
            "name: demo",
            "description: |-",
            "  first line",
            "",
            "  second line",
            "other: val",
        ])
        .as_deref(),
        Some("first line second line")
    );
    assert_eq!(
        extract_frontmatter_description(&["description: >", "  folded"]).as_deref(),
        Some("folded")
    );
    assert_eq!(
        extract_frontmatter_description(&["description: \"quoted desc\""]).as_deref(),
        Some("quoted desc")
    );
    assert_eq!(extract_frontmatter_description(&["description: |"]), None);

    assert_eq!(
        extract_first_prose_line(
            "```sh\necho hi\n```\n# Heading\n<!-- comment -->\n---\n> *Hello* world"
        )
        .as_deref(),
        Some("*Hello* world")
    );
    assert_eq!(extract_first_prose_line("~~~md\ninside\n~~~\n# only"), None);

    assert_eq!(sanitize_comment_token("a--b<c>d\x07----e"), "a-bcd-e");

    // NUL byte rejected
    assert!(
        render_sanitized_skill_md("demo", "abc\0def", "", "b", "1.0.0", "h")
            .unwrap_err()
            .contains("NUL")
    );
    // Unclosed frontmatter stays in body and keeps prose extraction behavior
    let out_unclosed = render_sanitized_skill_md(
        "demo",
        "---\nname: unclosed",
        "  My Fallback ",
        "b",
        "1.0.0",
        "h",
    )
    .unwrap();
    assert!(out_unclosed.contains("name: unclosed"));
    assert!(out_unclosed.ends_with('\n'));
    // Closed frontmatter with no description and empty body falls back to fallback_desc
    let out_fb = render_sanitized_skill_md(
        "demo",
        "---\nname: empty\n---\n",
        "  My Fallback ",
        "b",
        "1.0.0",
        "h",
    )
    .unwrap();
    assert!(out_fb.contains("description: \"My Fallback\""));
    assert!(out_fb.ends_with('\n'));
    // Stacked frontmatter stops when second block is not YAML
    let out_stacked = render_sanitized_skill_md(
        "demo",
        "---\nname: x\n---\n\n---\nnot yaml\n---\n",
        "   ",
        "bid",
        "1.0.0",
        "h",
    )
    .unwrap();
    assert!(out_stacked.contains("not yaml"));
    // Blank body and blank fallback use default description
    let out_def =
        render_sanitized_skill_md("demo", "---\nname: x\n---\n", "   ", "bid", "1.0.0", "h")
            .unwrap();
    assert!(out_def.contains("description: \"Declarative skill exported from bid\""));
}

#[test]
fn validate_review_receipt_slug_entry_and_manifest_cover_all_guards() {
    // sanitize_skill_slug extra branches
    assert!(sanitize_skill_slug("").is_err());
    assert!(sanitize_skill_slug("bad skill").is_err());
    assert!(sanitize_skill_slug(&"a".repeat(65)).is_err());
    assert!(sanitize_skill_slug("-lead").is_err());
    assert!(sanitize_skill_slug("CON").is_err());
    assert_eq!(sanitize_skill_slug("Demo_Skill_1").unwrap(), "demo-skill-1");

    // validate_review_receipt
    let hash_a = "a".repeat(64);
    let hash_b = "b".repeat(64);
    let valid_rcpt = SkillBundleReviewReceipt {
        schema: SKILL_BUNDLE_REVIEW_SCHEMA.to_string(),
        schema_version: SKILL_BUNDLE_REVIEW_SCHEMA_VERSION,
        bundle_id: "demo-skill".to_string(),
        bundle_version: "1.0.0".to_string(),
        trust_level: SKILL_BUNDLE_TRUST_REVIEWED.to_string(),
        content_hash: hash_a.clone(),
        manifest_sha256: hash_b.clone(),
        reviewed_at: "2026-12-20T00:00:00Z".to_string(),
        reviewer_note: Some("ok".to_string()),
    };
    validate_review_receipt(&valid_rcpt, "demo-skill", "1.0.0", &hash_a, &hash_b).unwrap();

    let mut r = valid_rcpt.clone();
    r.schema = "bad".to_string();
    assert!(validate_review_receipt(&r, "demo-skill", "1.0.0", &hash_a, &hash_b).is_err());
    let mut r = valid_rcpt.clone();
    r.schema_version = 99;
    assert!(validate_review_receipt(&r, "demo-skill", "1.0.0", &hash_a, &hash_b).is_err());
    let mut r = valid_rcpt.clone();
    r.trust_level = "untrusted".to_string();
    assert!(validate_review_receipt(&r, "demo-skill", "1.0.0", &hash_a, &hash_b).is_err());
    let mut r = valid_rcpt.clone();
    r.bundle_id = "other".to_string();
    assert!(validate_review_receipt(&r, "demo-skill", "1.0.0", &hash_a, &hash_b).is_err());
    let mut r = valid_rcpt.clone();
    r.bundle_version = "2.0.0".to_string();
    assert!(validate_review_receipt(&r, "demo-skill", "1.0.0", &hash_a, &hash_b).is_err());
    let mut r = valid_rcpt.clone();
    r.content_hash = "short".to_string();
    assert!(validate_review_receipt(&r, "demo-skill", "1.0.0", &hash_a, &hash_b).is_err());
    let mut r = valid_rcpt.clone();
    r.manifest_sha256 = "c".repeat(64);
    assert!(validate_review_receipt(&r, "demo-skill", "1.0.0", &hash_a, &hash_b).is_err());
    let mut r = valid_rcpt.clone();
    r.reviewed_at = "   ".to_string();
    assert!(validate_review_receipt(&r, "demo-skill", "1.0.0", &hash_a, &hash_b).is_err());
    let mut r = valid_rcpt.clone();
    r.reviewer_note = Some("bad\nnote".to_string());
    assert!(validate_review_receipt(&r, "demo-skill", "1.0.0", &hash_a, &hash_b).is_err());
    let mut r = valid_rcpt;
    r.reviewer_note = Some("x".repeat(MAX_REVIEWER_NOTE_CHARS + 1));
    assert!(validate_review_receipt(&r, "demo-skill", "1.0.0", &hash_a, &hash_b).is_err());

    // validate_entry_name edge cases
    assert!(validate_entry_name("").is_err());
    assert!(validate_entry_name("a\x01b").is_err());
    assert!(validate_entry_name("a\\b").is_err());
    assert!(validate_entry_name("/abs").is_err());
    assert!(validate_entry_name("C:/foo").is_err());
    assert!(validate_entry_name("skills/../evil").is_err());
    assert!(validate_entry_name("skills/./a.md").is_err());
    assert!(validate_entry_name("skills/bad./a.md").is_err());
    assert!(validate_entry_name("skills/a*b/c.md").is_err());
    assert!(validate_entry_name("skills/nul/a.md").is_err());

    assert!(!looks_like_sha256_hex("xyz"));
    assert!(!looks_like_sha256_hex(&"z".repeat(64)));

    // validate_manifest edge cases
    let mut m = sample_manifest("1.0.0");
    m.schema = "bad".to_string();
    assert!(validate_manifest(&m).is_err());
    let mut m = sample_manifest("1.0.0");
    m.schema_version = 2;
    assert!(validate_manifest(&m).is_err());
    let mut m = sample_manifest("1.0.0");
    m.name = "  ".to_string();
    assert!(validate_manifest(&m).is_err());
    let mut m = sample_manifest("1.0.0");
    m.content_hash = "not-hex".to_string();
    assert!(validate_manifest(&m).is_err());
    let mut m = sample_manifest("1.0.0");
    m.files.clear();
    assert!(validate_manifest(&m).is_err());
    let mut m = sample_manifest("1.0.0");
    m.files[0].path = "other/SKILL.md".to_string();
    assert!(validate_manifest(&m).is_err());
    let mut m = sample_manifest("1.0.0");
    m.files[0].hash = "bad".to_string();
    assert!(validate_manifest(&m).is_err());
    let mut m = sample_manifest("1.0.0");
    m.files[0].path = format!("skills/demo/{SKILL_BUNDLE_REVIEW_RECEIPT_FILE}");
    assert!(validate_manifest(&m).is_err());
    let mut m = sample_manifest("1.0.0");
    m.files[0].path = "skills/demo/run.sh".to_string();
    assert!(validate_manifest(&m).is_err());
    let mut m = sample_manifest("1.0.0");
    m.files[0].path = "skills/demo/blob.xyz".to_string();
    assert!(validate_manifest(&m).is_err());
    let mut m = sample_manifest("1.0.0");
    let dup = m.files[0].clone();
    m.files.push(dup);
    assert!(validate_manifest(&m).is_err());
    let mut m = sample_manifest("1.0.0");
    m.allowlist.writable_artifacts = vec!["../escape".to_string()];
    assert!(validate_manifest(&m).is_err());
}
