// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[test]
fn w3c6_manifest_slug_frontmatter_prose_semver_and_entry_errors() {
    // L522: sanitize_skill_slug rejects disallowed characters and invalid length/prefix.
    assert!(sanitize_skill_slug("bad.slug").is_err());
    assert!(sanitize_skill_slug("a!").is_err());
    assert!(sanitize_skill_slug("-lead").is_err());
    assert!(sanitize_skill_slug("").is_err());
    assert!(sanitize_skill_slug(&"a".repeat(65)).is_err());

    // L629-630: extract_frontmatter_description with unrelated keys and empty/block scalar fallback.
    assert_eq!(
        extract_frontmatter_description(&["name: demo", "  indented: val", "description: |", "  "]),
        None
    );
    assert_eq!(
        extract_frontmatter_description(&["name: demo", "description: 'quoted desc'"]).as_deref(),
        Some("quoted desc")
    );

    // L659: extract_first_prose_line skips headings, comments, fences, rules, and picks prose.
    assert_eq!(
        extract_first_prose_line("# Title\n<!-- note -->\n---\n```\ncode\n```\n"),
        None
    );
    assert_eq!(
        extract_first_prose_line("# Title\n>\n- actual prose line\n").as_deref(),
        Some("actual prose line")
    );

    // L979: version_at_least fails closed when `current` is invalid semver.
    assert!(version_at_least("not-semver", "1.0.0").is_err());

    // L1023: validate_manifest rejects invalid entry names before prefix/extension checks.
    let manifest = SkillBundleManifest {
        schema: SKILL_BUNDLE_SCHEMA.to_string(),
        schema_version: SKILL_BUNDLE_SCHEMA_VERSION,
        id: "demo-w3c6".to_string(),
        name: "Demo".to_string(),
        version: "1.0.0".to_string(),
        content_hash: "a".repeat(64),
        source: "local".to_string(),
        trust_level: SKILL_BUNDLE_TRUST_UNTRUSTED.to_string(),
        min_nb_version: "1.0.0".to_string(),
        deps: vec![],
        allowlist: SkillBundleAllowlist {
            readable_state: vec![],
            writable_artifacts: vec![],
        },
        files: vec![BundleFileRef {
            path: "skills/../escape.md".to_string(),
            hash: "b".repeat(64),
            size: 1,
        }],
    };
    let err = validate_manifest(&manifest).expect_err("traversal entry must fail");
    assert!(err.contains("traversal"), "{err}");
}
