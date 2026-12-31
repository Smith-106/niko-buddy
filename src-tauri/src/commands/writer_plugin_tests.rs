use super::*;
use crate::commands::writer_plugin_templates::{
    build_tri_profile_antigravity_mcp_config, ARCHITECT_PROFILE_MCP_SERVER_NAME,
};

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-writer-plugin-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn embedded_bundle_is_strictly_declarative_and_within_budget() {
    let bundle = build_plugin_bundle(None);
    assert_eq!(
        bundle.len(),
        14,
        "plugin bundle must contain exactly 14 declarative files"
    );
    assert!(
        RULES_AGENTS_MD.len() <= 1800,
        "rules/AGENTS.md must be <= 1800 bytes, got {}",
        RULES_AGENTS_MD.len()
    );
    assert!(
        PROJECT_AGENTS_MD_BLOCK.len() <= 600,
        "project AGENTS.md block must be <= 600 bytes, got {}",
        PROJECT_AGENTS_MD_BLOCK.len()
    );

    let mut skill_count = 0usize;
    let mut agent_count = 0usize;
    let mut total_frontmatter_words = 0usize;

    for (block_name, block_content) in [
        ("PROJECT_AGENTS_MD_BLOCK", PROJECT_AGENTS_MD_BLOCK),
        ("PROJECT_CLAUDE_MD_BLOCK", PROJECT_CLAUDE_MD_BLOCK),
    ] {
        for forbidden in [
            "agy -p",
            "--dangerously-skip-permissions",
            "--override_user_agent_name",
            "--yolo",
            "draft.accept",
        ] {
            assert!(
                !block_content.contains(forbidden),
                "{block_name} contains forbidden string `{forbidden}`"
            );
        }
    }

    for (rel_path, content) in &bundle {
        // C-007: strictly ONLY .json and .md, ZERO hooks.json, ZERO scripts!
        assert!(
            rel_path.ends_with(".json") || rel_path.ends_with(".md"),
            "non-declarative file extension rejected: {rel_path}"
        );
        assert!(
            !rel_path.contains("hooks"),
            "hooks artifacts are strictly forbidden: {rel_path}"
        );
        assert!(
            !rel_path.starts_with("agents/"),
            "declarative role playbooks must live under playbooks/ rather than host custom-agent agents/ directory: {rel_path}"
        );
        // Zero forbidden ToS flags or non-existent acceptance tool names anywhere in embedded content.
        for forbidden in [
            "agy -p",
            "--dangerously-skip-permissions",
            "--override_user_agent_name",
            "--yolo",
            "draft.accept",
        ] {
            assert!(
                !content.contains(forbidden),
                "{rel_path} contains forbidden string `{forbidden}`"
            );
        }

        if rel_path.starts_with("skills/") && rel_path.ends_with("/SKILL.md") {
            skill_count += 1;
            let dir_id = rel_path
                .strip_prefix("skills/")
                .and_then(|s| s.strip_suffix("/SKILL.md"))
                .expect("skill id");
            let mut lines = content.lines();
            assert_eq!(
                lines.next(),
                Some("---"),
                "{rel_path} must start with YAML frontmatter"
            );
            let mut keys = Vec::new();
            let mut parsed_name = None;
            let mut fm_text = String::new();
            for line in lines {
                if line == "---" {
                    break;
                }
                fm_text.push_str(line);
                fm_text.push(' ');
                let (k, v) = line
                    .split_once(':')
                    .unwrap_or_else(|| panic!("{rel_path} malformed frontmatter line: {line}"));
                let key = k.trim();
                keys.push(key.to_string());
                if key == "name" {
                    parsed_name = Some(v.trim().to_string());
                }
            }
            assert_eq!(
                keys,
                vec!["name".to_string(), "description".to_string()],
                "{rel_path} frontmatter must strictly contain ONLY `name` and `description`"
            );
            assert_eq!(parsed_name.as_deref(), Some(dir_id));
            total_frontmatter_words += fm_text.split_whitespace().count();
        } else if rel_path.starts_with("playbooks/") && rel_path.ends_with(".md") {
            agent_count += 1;
        }
    }

    assert_eq!(skill_count, SKILL_COUNT);
    assert_eq!(agent_count, AGENT_COUNT);
    // Conservative token estimate (~1.5 tokens/word) must stay strictly < 450 idle tokens.
    let estimated_tokens = (total_frontmatter_words * 3).div_ceil(2);
    assert!(
        estimated_tokens < 450,
        "idle frontmatter tokens too high: ~{estimated_tokens} ({total_frontmatter_words} words)"
    );

    // Isolated manifest omits `disabled`; global manifest sets `"disabled": !enable`.
    let isolated_manifest: Value =
        serde_json::from_str(&render_plugin_manifest(None)).expect("manifest json");
    assert_eq!(isolated_manifest["name"], WRITER_PLUGIN_NAME);
    assert_eq!(isolated_manifest["version"], WRITER_PLUGIN_VERSION);
    assert!(isolated_manifest.get("disabled").is_none());

    let global_disabled: Value =
        serde_json::from_str(&render_plugin_manifest(Some(true))).expect("manifest json");
    assert_eq!(global_disabled["disabled"], json!(true));
    let global_enabled: Value =
        serde_json::from_str(&render_plugin_manifest(Some(false))).expect("manifest json");
    assert_eq!(global_enabled["disabled"], json!(false));

    // rules/AGENTS.md must explicitly mention [RO] enforcement comes from MCP reviewer profile + Read scope,
    // plus Project scope for draft.record_review and writer/architect role separation (#217-6).
    assert!(RULES_AGENTS_MD.contains("reviewer"));
    assert!(RULES_AGENTS_MD.contains("SessionScope::Read"));
    assert!(RULES_AGENTS_MD.contains("SessionScope::Project"));
    assert!(RULES_AGENTS_MD.contains("niko-buddy-writer"));
    assert!(RULES_AGENTS_MD.contains("offset"));
    assert!(RULES_AGENTS_MD.contains("`acquire`/`renew`/`release`/`list`"));
    assert!(RULES_AGENTS_MD.contains("Consistency(P0) > Anti-AI(P1) > Quality(P2)"));

    // Phase 3/4: 54 consolidated domain tools, Swarm sharding, and interactive ChapterSnapshot ingest prep must be taught;
    // zero deleted ghost tools may appear anywhere in embedded bundle.
    assert_eq!(WRITER_PLUGIN_VERSION, "1.8.0");
    for (rel_path, content) in &bundle {
        for ghost in [
            "pipeline.run_chapter",
            "pipeline.status",
            "gate.run",
            "chapter.batch",
            "director.advance",
            "outline.generate",
            "export.run",
            "chapter.write_direct",
            "memory.write",
            "undo_last",
            "creative.inspect_hub",
            "creative.list_simulations",
            "creative.get_simulation_detail",
            "creative.upsert_simulation",
            "creative.inspect_style_engine",
            "creative.upsert_style_engine",
            "world.list_genres",
            "world.set_genre",
            "ops.status_dashboard",
            "context.inspect",
        ] {
            assert!(
                !content.contains(ghost),
                "{rel_path} must not reference physically deleted ghost tool `{ghost}`"
            );
        }
    }
    for needle in [
        "workflow.next",
        "prepareId",
        "page",
        "draft.patch",
        "expectedSha256",
        "HARD_FUSE_LIMIT=5",
        "draft.record_review",
        "planning.read",
        "character.read",
        "outline.read",
        "world.read",
        "chapter.read",
        "audit.read",
        "skills.read",
        "canon.query",
        "gate.check",
        "review.analyze",
        "mcp_config.dual-profile.example.json",
        "planning.upsert",
        "world.upsert",
        "character.upsert",
        "rules.upsert",
        "ui.navigate",
        "knowledge.query",
        "web.fetch",
    ] {
        assert!(
            RULES_AGENTS_MD.contains(needle),
            "rules/AGENTS.md missing canonical token `{needle}`"
        );
    }
    for planning_write in [
        "world.upsert",
        "rules.upsert",
        "planning.upsert",
        "character.upsert",
        "outline.write",
    ] {
        assert!(
            SKILL_BOOK_ARCHITECT.contains(planning_write),
            "nb-book-architect missing `{planning_write}`"
        );
        assert!(
            AGENT_NOVEL_ARCHITECT.contains(planning_write),
            "novel-architect missing `{planning_write}`"
        );
    }
    // [RO] agent playbooks must NEVER mention prose/plan/accept write tools, while teaching draft.record_review.
    for ro_agent in [
        ("canon-auditor", AGENT_CANON_AUDITOR),
        ("literary-critic", AGENT_LITERARY_CRITIC),
    ] {
        for write_tool in [
            "chapter.write",
            "draft.write",
            "draft.patch",
            "draft.accept",
            "outline.write",
            "character.upsert",
            "planning.upsert",
            "world.upsert",
            "rules.upsert",
            "settings.manage",
            "mcp.admin",
            "review.update_anti_ai_rule",
            "ops.export_book",
            "ui.navigate",
            "draft.rollback_if_regressed",
            "snapshot.stage_candidate",
            "ops.lease",
            "editorial.compile_patch_plan",
        ] {
            assert!(
                !ro_agent.1.contains(write_tool),
                "[RO] agent `{}` must NEVER mention write tool `{write_tool}`",
                ro_agent.0
            );
        }
        for ro_read_tool in [
            "canon.query",
            "skills.read",
            "gate.check",
            "review.analyze",
            "niko-buddy-reviewer",
            "draft.record_review",
        ] {
            assert!(
                ro_agent.1.contains(ro_read_tool),
                "[RO] agent `{}` must teach `{ro_read_tool}`",
                ro_agent.0
            );
        }
    }
    assert!(SKILL_DE_AI_POLISH.contains("draft.read(action: \"diff\")"));
    assert!(SKILL_SIX_DIM_REVIEW.contains("draft.read(action: \"diff\")"));
    assert!(AGENT_NOVEL_WRITER.contains("draft.read(action: \"diff\")"));
    assert!(AGENT_DE_AI_STYLIST.contains("draft.read(action: \"diff\")"));
    assert!(AGENT_LITERARY_CRITIC.contains("draft.read(action: \"diff\")"));
    assert!(
        !AGENT_NOVEL_ARCHITECT.contains("draft.diff"),
        "novel-architect playbook must NEVER recommend hidden tool draft.diff"
    );
    assert!(SKILL_STORY_OPS.contains("audit.read"));
    assert!(SKILL_BOOK_ARCHITECT.contains("audit.read"));
    assert!(AGENT_NOVEL_ARCHITECT.contains("audit.read"));
    assert!(SKILL_STORY_OPS.contains("ChapterSnapshot"));
    assert!(SKILL_STORY_OPS.contains("commitPreparedChapterIngest"));
    assert!(SKILL_CHAPTER_DRAFT.contains("review.analyze"));
    assert!(SKILL_CHAPTER_DRAFT.contains("planning.read"));
    assert!(SKILL_CHAPTER_DRAFT.contains("character.read"));
    assert!(SKILL_CHAPTER_DRAFT.contains("ui.navigate"));
    assert!(SKILL_BOOK_ARCHITECT.contains("planning.upsert"));
    assert!(SKILL_BOOK_ARCHITECT.contains("world.upsert"));
    assert!(SKILL_BOOK_ARCHITECT.contains("character.upsert"));
    assert!(SKILL_DE_AI_POLISH.contains("rules.get"));
    assert!(SKILL_DE_AI_POLISH.contains("review.update_anti_ai_rule"));
    assert!(SKILL_STORY_OPS.contains("ops.read"));
    assert!(SKILL_STORY_OPS.contains("ops.export_book"));
    assert!(SKILL_STORY_OPS.contains("ui.navigate"));
    assert!(AGENT_NOVEL_WRITER.contains("review.analyze"));
    assert!(AGENT_NOVEL_WRITER.contains("ui.navigate"));
    assert!(AGENT_CANON_AUDITOR.contains("review.analyze"));
    assert!(AGENT_LITERARY_CRITIC.contains("review.analyze"));
    assert!(SKILL_BOOK_ARCHITECT.contains("reference.query"));
    assert!(SKILL_CHAPTER_DRAFT.contains("reference.query"));
    assert!(SKILL_STORY_OPS.contains("reference.query"));
    assert!(PROJECT_AGENTS_MD_BLOCK.contains("version=1.8.0"));
    assert!(PROJECT_CLAUDE_MD_BLOCK.contains("version=1.8.0"));
    assert!(PROJECT_AGENTS_MD_BLOCK.contains("niko-buddy-architect"));
    assert!(PROJECT_AGENTS_MD_BLOCK.contains("ops.lease"));
    assert!(RULES_AGENTS_MD.contains("Swarm Sharding"));
    assert!(RULES_AGENTS_MD.contains("mcp(niko-buddy-reviewer/*)"));
    assert!(RULES_AGENTS_MD.contains("niko-buddy-architect"));
    assert!(RULES_AGENTS_MD.contains("ops.lease"));
    assert!(RULES_AGENTS_MD.contains("novel://project/status"));
    assert!(SKILL_BOOK_ARCHITECT.contains("niko-buddy-architect"));
    assert!(SKILL_BOOK_ARCHITECT.contains("reanchor_outline"));
    assert!(SKILL_BOOK_ARCHITECT.contains("link_causal_chain"));
    assert!(SKILL_BOOK_ARCHITECT.contains("ops.lease"));
    assert!(SKILL_CHAPTER_DRAFT.contains("Parallel Swarm Sharding"));
    assert!(SKILL_CHAPTER_DRAFT.contains("ops.lease"));
    assert!(SKILL_CHAPTER_DRAFT.contains("editorial.compile_patch_plan"));
    assert!(SKILL_CHAPTER_DRAFT.contains("spatiotemporal"));
    assert!(SKILL_CHAPTER_DRAFT.contains("compliance_and_originality"));
    assert!(SKILL_SIX_DIM_REVIEW.contains("Parallel Review Fan-Out"));
    assert!(SKILL_SIX_DIM_REVIEW.contains("batch_unit_record_scorecard"));
    assert!(SKILL_SIX_DIM_REVIEW.contains("editorial.list_annotations"));
    assert!(SKILL_STORY_OPS.contains("pipeline_telemetry"));
    assert!(SKILL_STORY_OPS.contains("backfill_legacy_facts"));
    assert!(AGENT_NOVEL_ARCHITECT.contains("niko-buddy-architect"));
    assert!(AGENT_NOVEL_ARCHITECT.contains("ops.lease"));
    assert!(AGENT_NOVEL_WRITER.contains("ops.lease"));
    for lease_doc in [
        SKILL_BOOK_ARCHITECT,
        SKILL_CHAPTER_DRAFT,
        SKILL_STORY_OPS,
        AGENT_NOVEL_ARCHITECT,
        AGENT_NOVEL_WRITER,
    ] {
        assert!(
            lease_doc.contains("\"acquire\" | \"renew\" | \"release\" | \"list\""),
            "writer/architect/ops templates must document full ops.lease lifecycle (acquire/renew/release/list)"
        );
    }
    assert!(AGENT_NOVEL_WRITER.contains("editorial.compile_patch_plan"));
    assert!(AGENT_CANON_AUDITOR.contains("detect_contradictions"));
    assert!(AGENT_CANON_AUDITOR.contains("editorial.list_annotations"));
    assert!(AGENT_DE_AI_STYLIST.contains("editorial.compile_patch_plan"));
    assert!(AGENT_LITERARY_CRITIC.contains("batch_unit_record_scorecard"));

    let tri_cfg =
        build_tri_profile_antigravity_mcp_config("http://127.0.0.1:45871/mcp", Some("tok-tri"));
    let tri_servers = tri_cfg["mcpServers"].as_object().expect("tri mcpServers");
    assert_eq!(tri_servers.len(), 3);
    assert_eq!(
        tri_servers[ARCHITECT_PROFILE_MCP_SERVER_NAME]["serverUrl"],
        json!("http://127.0.0.1:45871/mcp?profile=architect&compact=1")
    );
    assert_eq!(
        tri_servers[ARCHITECT_PROFILE_MCP_SERVER_NAME]["headers"]["Authorization"],
        json!("Bearer tok-tri")
    );
    for ro_playbook in [AGENT_CANON_AUDITOR, AGENT_LITERARY_CRITIC] {
        assert!(!ro_playbook.contains("79 read-only tools"));
        assert!(!ro_playbook.contains("80 read-only tools"));
        assert!(ro_playbook.contains("26 read-only tools"));
    }
    assert!(RULES_AGENTS_MD.contains("knowledge.query"));
    assert!(RULES_AGENTS_MD.contains("web.fetch"));
    for handoff_doc in [
        RULES_AGENTS_MD,
        SKILL_CHAPTER_DRAFT,
        SKILL_DE_AI_POLISH,
        AGENT_NOVEL_WRITER,
        AGENT_DE_AI_STYLIST,
        PROJECT_AGENTS_MD_BLOCK,
    ] {
        assert!(handoff_doc.contains("niko-buddy-reviewer"));
        assert!(handoff_doc.contains("reviewer"));
    }

    // Declarative dual-profile MCP template must exist in bundle and strictly use placeholder token.
    let (_, dual_tpl) = bundle
        .iter()
        .find(|(rel, _)| rel == DUAL_PROFILE_MCP_EXAMPLE_FILENAME)
        .expect("bundle must contain mcp_config.dual-profile.example.json");
    let dual_json: Value = serde_json::from_str(dual_tpl).expect("valid dual-profile json");
    let writer_entry = &dual_json["mcpServers"][DUAL_PROFILE_MCP_WRITER_SERVER_NAME];
    let reviewer_entry = &dual_json["mcpServers"][DUAL_PROFILE_MCP_REVIEWER_SERVER_NAME];
    assert_eq!(
        writer_entry["serverUrl"],
        json!("http://127.0.0.1:45871/mcp?profile=writer-sub&compact=1")
    );
    assert_eq!(
        reviewer_entry["serverUrl"],
        json!("http://127.0.0.1:45871/mcp?profile=reviewer&compact=1")
    );
    assert_eq!(
        writer_entry["headers"]["Authorization"],
        json!("Bearer <YOUR_BEARER_TOKEN>")
    );
    assert_eq!(
        reviewer_entry["headers"]["Authorization"],
        json!("Bearer <YOUR_BEARER_TOKEN>")
    );
    assert_eq!(writer_entry["timeoutSeconds"], json!(600));
    assert_eq!(reviewer_entry["timeoutSeconds"], json!(600));
}

#[test]
fn sync_project_is_idempotent_preserves_user_content_and_keeps_global_untouched() {
    let home = TempDirGuard::new("home");
    let project = TempDirGuard::new("novel");

    // Pre-seed user `.agents/plugins.json` and `AGENTS.md` with custom entries & notes.
    fs::create_dir_all(project.0.join(".agents")).unwrap();
    fs::write(
        project.0.join(".agents").join("plugins.json"),
        r#"{"entries":[{"path":"~/my-custom-plugin"}],"extraFlag":true}"#,
    )
    .unwrap();
    fs::write(
        project.0.join("AGENTS.md"),
        "# My Novel World Notes\nKeep magic system grounded.\n",
    )
    .unwrap();

    let before = status_in(&home.0, Some(&project.0.to_string_lossy())).expect("status");
    assert_eq!(before.project_state, "not_synced");
    assert!(!before.isolated_plugin_up_to_date);
    assert!(!before.global_installed);
    assert!(!before.project_has_claude_md);

    // First sync (include_claude_md = false): writes 14 isolated + 2 project = 16 files.
    let sync1 = sync_project_in(&home.0, &project.0.to_string_lossy(), false).expect("sync1");
    assert!(sync1.ok);
    assert_eq!(sync1.written_files.len(), 16);
    assert!(sync1.unchanged_files.is_empty());
    assert!(sync1.agents_md_preserved_user_content);
    assert_eq!(sync1.status.project_state, "synced");
    assert_eq!(
        sync1.status.project_version.as_deref(),
        Some(WRITER_PLUGIN_VERSION)
    );
    assert!(sync1.status.isolated_plugin_up_to_date);
    assert!(!sync1.status.project_has_claude_md);
    assert!(!project.0.join("CLAUDE.md").exists());

    // Global plugins dir and `~/.gemini/config/config.json` must NEVER be created/touched!
    assert!(!home.0.join(".gemini").exists());

    // Verify user entries in `.agents/plugins.json` were preserved.
    let plugins_doc: Value = serde_json::from_str(
        &fs::read_to_string(project.0.join(".agents").join("plugins.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(plugins_doc["extraFlag"], json!(true));
    let entries = plugins_doc["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0]["path"], json!("~/my-custom-plugin"));
    assert_eq!(entries[1]["path"], json!(ISOLATED_PLUGIN_ROOT_REF));

    // Verify user content in `AGENTS.md` was preserved before marker block.
    let agents_text = fs::read_to_string(project.0.join("AGENTS.md")).unwrap();
    assert!(agents_text.contains("# My Novel World Notes"));
    assert!(agents_text.contains("Keep magic system grounded."));
    assert!(agents_text.contains(MARKER_START));
    assert!(agents_text.contains(MARKER_END));

    // Second sync is 100% idempotent: 0 written, 16 unchanged!
    let sync2 = sync_project_in(&home.0, &project.0.to_string_lossy(), false).expect("sync2");
    assert!(sync2.written_files.is_empty());
    assert_eq!(sync2.unchanged_files.len(), 16);
    assert!(sync2.agents_md_preserved_user_content);
    assert_eq!(sync2.status.project_state, "synced");

    // Sync with `include_claude_md = true` writes only `CLAUDE.md` with `@AGENTS.md`.
    let sync3 = sync_project_in(&home.0, &project.0.to_string_lossy(), true).expect("sync3");
    assert_eq!(sync3.written_files.len(), 1);
    assert_eq!(sync3.unchanged_files.len(), 16);
    assert!(sync3.status.project_has_claude_md);
    let claude_text = fs::read_to_string(project.0.join("CLAUDE.md")).unwrap();
    assert!(claude_text.contains("@AGENTS.md"));
    assert!(claude_text.contains(MARKER_START));
    assert!(claude_text.contains(MARKER_END));

    // Outdated version marker (v1.1.0 -> v1.2.0) in AGENTS.md triggers `needs_update` and upgrades cleanly.
    let current_marker = format!("version={WRITER_PLUGIN_VERSION}");
    assert!(agents_text.contains(&current_marker));
    let stale_agents = agents_text.replace(&current_marker, "version=1.1.0");
    fs::write(project.0.join("AGENTS.md"), stale_agents).unwrap();
    let stale_status = status_in(&home.0, Some(&project.0.to_string_lossy())).expect("stale");
    assert_eq!(stale_status.project_state, "needs_update");
    assert_eq!(stale_status.project_version.as_deref(), Some("1.1.0"));

    let upgraded = sync_project_in(&home.0, &project.0.to_string_lossy(), false).expect("upgrade");
    assert_eq!(upgraded.status.project_state, "synced");
    assert_eq!(
        upgraded.status.project_version.as_deref(),
        Some(WRITER_PLUGIN_VERSION)
    );
}

#[test]
fn sync_project_fails_closed_on_malformed_json_or_markers_and_bad_paths() {
    let home = TempDirGuard::new("home-fail");
    let project = TempDirGuard::new("novel-fail");

    // 1) Malformed `.agents/plugins.json` fails closed without writing anything.
    fs::create_dir_all(project.0.join(".agents")).unwrap();
    fs::write(project.0.join(".agents").join("plugins.json"), "{bad json").unwrap();
    assert!(sync_project_in(&home.0, &project.0.to_string_lossy(), false).is_err());
    assert!(
        !home.0.join(".niko-buddy").exists(),
        "fail-closed pre-check must prevent partial isolated writes"
    );

    // Non-array `entries` also fails closed.
    fs::write(
        project.0.join(".agents").join("plugins.json"),
        r#"{"entries":"not-an-array"}"#,
    )
    .unwrap();
    assert!(sync_project_in(&home.0, &project.0.to_string_lossy(), false).is_err());
    fs::remove_file(project.0.join(".agents").join("plugins.json")).unwrap();

    // 2) Mismatched / duplicate / reversed markers in `AGENTS.md` fail closed.
    for bad_agents in [
        format!("hello\n{MARKER_START}\nmissing end"),
        format!("hello\n{MARKER_END}\nmissing start"),
        format!("{MARKER_END}\n{MARKER_START}"),
        format!("{MARKER_START}\na\n{MARKER_END}\n{MARKER_START}\nb\n{MARKER_END}"),
    ] {
        fs::write(project.0.join("AGENTS.md"), &bad_agents).unwrap();
        assert!(
            sync_project_in(&home.0, &project.0.to_string_lossy(), false).is_err(),
            "malformed markers must fail closed: {bad_agents}"
        );
    }

    // 3) Bad paths (empty, relative, traversal, control bytes, non-existent) fail closed.
    for bad_path in [
        "",
        "   ",
        "relative/novel",
        "C:\\a\\..\\b",
        "C:\\bad\0path",
        "C:\\bad\npath",
        &project.0.join("does-not-exist").to_string_lossy(),
    ] {
        assert!(
            sync_project_in(&home.0, bad_path, false).is_err(),
            "bad path must fail closed: {bad_path:?}"
        );
    }
}

#[test]
fn install_global_defaults_disabled_toggles_cleanly_and_never_touches_config_json() {
    let home = TempDirGuard::new("home-global");

    // Default install (`enable = false`) writes 14 files with `"disabled": true`.
    let res1 = install_global_in(&home.0, false).expect("install global disabled");
    assert!(res1.ok);
    assert!(!res1.enabled);
    assert!(res1.disabled);
    assert_eq!(res1.written_files.len(), 14);
    assert!(res1.unchanged_files.is_empty());
    assert!(!res1.enable_command.is_empty());
    assert!(!res1.disable_command.is_empty());
    assert!(
        !home
            .0
            .join(".gemini")
            .join("config")
            .join("config.json")
            .exists(),
        "MUST NEVER create or touch ~/.gemini/config/config.json"
    );

    let st1 = status_in(&home.0, None).expect("status after disabled global");
    assert!(st1.global_installed);
    assert!(!st1.global_enabled);
    assert!(st1.global_up_to_date);
    assert_eq!(st1.global_path.as_deref(), Some(res1.install_path.as_str()));

    // Toggle to `enable = true`: updates ONLY `plugin.json`, leaves 13 static declarative files unchanged!
    let res2 = install_global_in(&home.0, true).expect("install global enabled");
    assert!(res2.enabled);
    assert!(!res2.disabled);
    assert_eq!(res2.written_files.len(), 1);
    assert_eq!(res2.unchanged_files.len(), 13);

    let st2 = status_in(&home.0, None).expect("status after enabled global");
    assert!(st2.global_installed);
    assert!(st2.global_enabled);
    assert!(st2.global_up_to_date);
}

#[test]
fn return_structs_serialize_exact_locked_camel_case_contracts() {
    let home = TempDirGuard::new("home-contract");
    let project = TempDirGuard::new("novel-contract");

    let sync = sync_project_in(&home.0, &project.0.to_string_lossy(), true).expect("sync");
    let sync_json = serde_json::to_value(&sync).expect("serialize sync");
    for key in [
        "ok",
        "pluginName",
        "pluginVersion",
        "projectPath",
        "includeClaudeMd",
        "writtenFiles",
        "unchangedFiles",
        "agentsMdPreservedUserContent",
        "parentCodeRepoWarning",
        "status",
    ] {
        assert!(
            sync_json.get(key).is_some(),
            "WriterPluginSyncResult missing key `{key}`: {sync_json}"
        );
    }

    let status_json = &sync_json["status"];
    for key in [
        "pluginName",
        "pluginVersion",
        "declarativeOnly",
        "skillCount",
        "agentCount",
        "isolatedPluginPath",
        "isolatedPluginUpToDate",
        "projectPath",
        "projectState",
        "projectVersion",
        "projectHasClaudeMd",
        "globalInstalled",
        "globalEnabled",
        "globalUpToDate",
        "globalPath",
        "parentCodeRepoWarning",
    ] {
        assert!(
            status_json.get(key).is_some(),
            "WriterPluginStatus missing key `{key}`: {status_json}"
        );
    }

    let global = install_global_in(&home.0, false).expect("global");
    let global_json = serde_json::to_value(&global).expect("serialize global");
    for key in [
        "ok",
        "pluginName",
        "pluginVersion",
        "installPath",
        "enabled",
        "disabled",
        "writtenFiles",
        "unchangedFiles",
        "enableCommand",
        "disableCommand",
    ] {
        assert!(
            global_json.get(key).is_some(),
            "WriterPluginGlobalResult missing key `{key}`: {global_json}"
        );
    }
}

#[test]
fn sync_project_rejects_symlink_or_junction_root_and_subdir_escape() {
    let home = TempDirGuard::new("home-sym");
    let real_project = TempDirGuard::new("real-proj");
    let outside = TempDirGuard::new("outside");
    let link_parent = TempDirGuard::new("link-parent");

    #[cfg(windows)]
    let make_dir_link = |target: &Path, link: &Path| -> bool {
        std::os::windows::fs::symlink_dir(target, link).is_ok()
            || std::process::Command::new("cmd")
                .args([
                    "/c",
                    "mklink",
                    "/J",
                    &link.to_string_lossy(),
                    &target.to_string_lossy(),
                ])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|s| s.success())
    };

    #[cfg(unix)]
    let make_dir_link =
        |target: &Path, link: &Path| -> bool { std::os::unix::fs::symlink(target, link).is_ok() };

    // 1) Project root itself is a symlink/junction (with or without trailing separator) -> rejected!
    let linked_root = link_parent.0.join("linked-novel");
    assert!(make_dir_link(&real_project.0, &linked_root));
    let linked_str = linked_root.to_string_lossy().to_string();
    for candidate in [
        linked_str.clone(),
        format!("{linked_str}/"),
        format!("{linked_str}\\"),
        format!("  {linked_str}/  "),
    ] {
        assert!(
            sync_project_in(&home.0, &candidate, false).is_err(),
            "symlink/junction project root must be rejected (even with trailing separator): {candidate:?}"
        );
        assert!(
            status_in(&home.0, Some(&candidate)).is_err(),
            "status_in must reject symlink/junction project root: {candidate:?}"
        );
    }
    let _ = fs::remove_dir(&linked_root);

    // Trimmed real project path with trailing separator succeeds consistently in sync_project_in & status_in.
    let padded_real = format!("  {}/  ", real_project.0.to_string_lossy());
    let synced = sync_project_in(&home.0, &padded_real, false)
        .expect("trimmed real directory with trailing separator must sync cleanly");
    assert_eq!(synced.status.project_state, "synced");

    // 2) `.agents` inside project is a symlink/junction pointing outside -> rejected!
    let linked_agents = real_project.0.join(".agents");
    let _ = fs::remove_dir_all(&linked_agents);
    assert!(make_dir_link(&outside.0, &linked_agents));
    assert!(
        sync_project_in(&home.0, &real_project.0.to_string_lossy(), false).is_err(),
        "symlink/junction `.agents` subdir must be rejected"
    );
    assert!(
        !outside.0.join("plugins.json").exists(),
        "escape write must never land outside project"
    );
    let _ = fs::remove_dir(&linked_agents);
}

#[test]
fn dual_profile_antigravity_mcp_config_helper_strips_duplicate_profile_and_uses_placeholder() {
    // 1) Default placeholder token + strips existing profile query
    let cfg = build_dual_profile_antigravity_mcp_config(
        "http://127.0.0.1:49999/mcp?profile=full-legacy",
        None,
    );
    let servers = cfg["mcpServers"].as_object().expect("mcpServers object");
    assert_eq!(servers.len(), 2);
    assert_eq!(
        servers[DUAL_PROFILE_MCP_WRITER_SERVER_NAME]["serverUrl"],
        json!("http://127.0.0.1:49999/mcp?profile=writer-sub&compact=1")
    );
    assert_eq!(
        servers[DUAL_PROFILE_MCP_REVIEWER_SERVER_NAME]["serverUrl"],
        json!("http://127.0.0.1:49999/mcp?profile=reviewer&compact=1")
    );
    assert_eq!(
        servers[DUAL_PROFILE_MCP_WRITER_SERVER_NAME]["headers"]["Authorization"],
        json!(format!("Bearer {DUAL_PROFILE_MCP_TOKEN_PLACEHOLDER}"))
    );
    assert_eq!(
        servers[DUAL_PROFILE_MCP_REVIEWER_SERVER_NAME]["headers"]["Authorization"],
        json!(format!("Bearer {DUAL_PROFILE_MCP_TOKEN_PLACEHOLDER}"))
    );
    assert_eq!(
        servers[DUAL_PROFILE_MCP_WRITER_SERVER_NAME]["timeoutSeconds"],
        json!(DUAL_PROFILE_MCP_TIMEOUT_SECONDS)
    );
    assert_eq!(
        servers[DUAL_PROFILE_MCP_REVIEWER_SERVER_NAME]["timeoutSeconds"],
        json!(DUAL_PROFILE_MCP_TIMEOUT_SECONDS)
    );

    // 2) Preserves unrelated query params and strips duplicate/case-insensitive profile params
    let preserved = build_dual_profile_antigravity_mcp_config(
        "http://127.0.0.1:45871/mcp?foo=bar&profile=architect&Profile=reviewer&baz=1",
        Some("  tok-abc-123  "),
    );
    assert_eq!(
        preserved["mcpServers"][DUAL_PROFILE_MCP_WRITER_SERVER_NAME]["serverUrl"],
        json!("http://127.0.0.1:45871/mcp?foo=bar&baz=1&profile=writer-sub&compact=1")
    );
    assert_eq!(
        preserved["mcpServers"][DUAL_PROFILE_MCP_REVIEWER_SERVER_NAME]["serverUrl"],
        json!("http://127.0.0.1:45871/mcp?foo=bar&baz=1&profile=reviewer&compact=1")
    );
    assert_eq!(
        preserved["mcpServers"][DUAL_PROFILE_MCP_WRITER_SERVER_NAME]["headers"]["Authorization"],
        json!("Bearer tok-abc-123")
    );
    assert_eq!(
        preserved["mcpServers"][DUAL_PROFILE_MCP_REVIEWER_SERVER_NAME]["headers"]["Authorization"],
        json!("Bearer tok-abc-123")
    );

    // 3) Blank endpoint falls back to default loopback endpoint; blank token falls back to placeholder
    let fallback_json = render_dual_profile_antigravity_mcp_config_json("   ", Some("   "));
    assert!(fallback_json.ends_with('\n'));
    let parsed: Value = serde_json::from_str(&fallback_json).expect("valid rendered json");
    assert_eq!(
        parsed["mcpServers"][DUAL_PROFILE_MCP_WRITER_SERVER_NAME]["serverUrl"],
        json!("http://127.0.0.1:45871/mcp?profile=writer-sub&compact=1")
    );
    assert_eq!(
        parsed["mcpServers"][DUAL_PROFILE_MCP_REVIEWER_SERVER_NAME]["serverUrl"],
        json!("http://127.0.0.1:45871/mcp?profile=reviewer&compact=1")
    );
    assert_eq!(
        parsed["mcpServers"][DUAL_PROFILE_MCP_REVIEWER_SERVER_NAME]["headers"]["Authorization"],
        json!("Bearer <YOUR_BEARER_TOKEN>")
    );
}

#[test]
fn sync_prunes_legacy_agents_directory_and_reports_stale_before_sync() {
    let home = TempDirGuard::new("nb_writer_legacy_home");
    let project = TempDirGuard::new("nb_writer_legacy_proj");

    // Pre-seed legacy v1.4.0 layout with `agents/novel-writer.md` inside isolated plugin dir.
    let legacy_agents_dir = isolated_plugin_dir(&home.0).join("agents");
    fs::create_dir_all(&legacy_agents_dir).expect("create legacy agents dir");
    let legacy_file = legacy_agents_dir.join("novel-writer.md");
    fs::write(&legacy_file, "legacy agent").expect("write legacy agent");

    // Pre-seed up-to-date playbooks and manifests so only legacy file triggers staleness.
    let mut w = Vec::new();
    let mut u = Vec::new();
    for (rel_path, body) in build_plugin_bundle(None) {
        let mut target = isolated_plugin_dir(&home.0);
        for seg in rel_path.split('/') {
            target.push(seg);
        }
        write_managed_file(&home.0, &target, body.as_bytes(), &mut w, &mut u)
            .expect("write bundle file");
    }
    assert!(
        !is_plugin_bundle_up_to_date(&home.0, &isolated_plugin_dir(&home.0), None),
        "legacy agents/*.md must mark bundle stale for 1.4.1 upgrade"
    );

    let res = sync_project_in(&home.0, &project.0.to_string_lossy(), false)
        .expect("sync over legacy bundle");
    assert!(res.ok);
    assert!(
        !legacy_file.exists(),
        "legacy agents/novel-writer.md must be pruned"
    );
    assert!(
        !legacy_agents_dir.exists(),
        "empty legacy agents/ directory must be removed"
    );
    assert!(
        isolated_plugin_dir(&home.0)
            .join("playbooks")
            .join("novel-writer.md")
            .is_file(),
        "playbooks/novel-writer.md must exist"
    );
    assert!(is_plugin_bundle_up_to_date(
        &home.0,
        &isolated_plugin_dir(&home.0),
        None
    ));
}

fn extract_quoted_actions(segment: &str) -> Vec<String> {
    let mut actions = Vec::new();
    let mut rest = segment;
    while let Some(start) = rest.find('"') {
        let after = &rest[start + 1..];
        let Some(end) = after.find('"') else {
            break;
        };
        actions.push(after[..end].to_string());
        rest = &after[end + 1..];
    }
    actions
}

fn is_snake_case_action_token(tok: &str) -> bool {
    !tok.is_empty()
        && tok
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

/// 从模板 Markdown 片段提取形如 `` `tool.name(action: "a" | "b")` ``、
/// `` `tool.name` (`action: "a" | "b"`) ``、`` `tool.name` (`a`/`b`) ``、`` `tool.name` [`a`/`b`] `` 的动作引用。
fn extract_template_tool_action_refs(
    content: &str,
    registry: &crate::mcp_server::registry::ToolRegistry,
) -> Vec<(String, String)> {
    let mut refs = Vec::new();
    let bytes = content.as_bytes();
    let mut i = 0usize;

    while i < bytes.len() {
        if bytes[i] != b'`' {
            i += 1;
            continue;
        }
        let Some(close_rel) = content[i + 1..].find('`') else {
            break;
        };
        let close = i + 1 + close_rel;
        let span = &content[i + 1..close];
        i = close + 1;

        // 1) 行内调用：`tool.name(action: "a" | "b", ...)`
        if let Some((head, tail)) = span.split_once('(') {
            let tool_name = head.trim();
            if let Some(tool) = registry.resolve_tool(tool_name) {
                if tool.action_names().is_some() {
                    if let Some((_, after_action)) = tail.split_once("action:") {
                        let action_part = after_action
                            .split([',', ')'])
                            .next()
                            .unwrap_or(after_action);
                        for act in extract_quoted_actions(action_part) {
                            refs.push((tool.name().to_string(), act));
                        }
                    }
                }
            }
            continue;
        }

        // 2) 紧随反引号工具名后的 `(...)` 或 `[...]` 动作清单
        let tool_name = span.trim();
        let Some(tool) = registry.resolve_tool(tool_name) else {
            continue;
        };
        if tool.action_names().is_none() {
            continue;
        }
        let rest = &content[i..];
        let trimmed_rest = rest.trim_start_matches(' ');
        let (open_ch, close_ch) = if trimmed_rest.starts_with('(') {
            ('(', ')')
        } else if trimmed_rest.starts_with('[') {
            ('[', ']')
        } else {
            continue;
        };
        let Some(group_end) = trimmed_rest.find(close_ch) else {
            continue;
        };
        let group = &trimmed_rest[open_ch.len_utf8()..group_end];

        // 2a) `tool.name` (`action: "a" | "b"`, ...)
        if let Some((_, after_action)) = group.split_once("action:") {
            let action_part = after_action
                .split(['`', ','])
                .next()
                .unwrap_or(after_action);
            for act in extract_quoted_actions(action_part) {
                refs.push((tool.name().to_string(), act));
            }
            continue;
        }

        // 2b) `tool.name` (`a`/`b`/`c`, ...) 或 `tool.name` [`a`/`b`]
        let lead = group.split(',').next().unwrap_or(group).trim();
        if lead.starts_with('`') && !lead.contains('+') {
            let mut cursor = lead;
            while let Some(after_open) = cursor.strip_prefix('`') {
                let Some(end_tick) = after_open.find('`') else {
                    break;
                };
                let tok = after_open[..end_tick].trim();
                if is_snake_case_action_token(tok) {
                    refs.push((tool.name().to_string(), tok.to_string()));
                }
                let next = after_open[end_tick + 1..].trim_start();
                if let Some(after_slash) = next.strip_prefix('/') {
                    cursor = after_slash.trim_start();
                } else {
                    break;
                }
            }
        }
    }

    refs
}

#[test]
fn embedded_templates_tool_actions_match_consolidated_registry() {
    let registry = crate::mcp_server::tools::build_registry();
    let mut checked = 0usize;
    let mut errors = Vec::new();

    for (rel_path, content) in STATIC_PLUGIN_MARKDOWN_FILES
        .iter()
        .copied()
        .chain(std::iter::once((
            "PROJECT_AGENTS_MD_BLOCK",
            PROJECT_AGENTS_MD_BLOCK,
        )))
    {
        let pairs = extract_template_tool_action_refs(content, &registry);
        for (tool_name, action) in pairs {
            checked += 1;
            let tool = registry
                .resolve_tool(&tool_name)
                .unwrap_or_else(|| panic!("{rel_path}: unregistered tool `{tool_name}`"));
            if tool.describe_action(&action).is_none() {
                let valid = tool
                    .action_names()
                    .map(|(acts, _)| acts.join(" | "))
                    .unwrap_or_default();
                errors.push(format!(
                    "{rel_path}: `{tool_name}(action: \"{action}\")` not in registry (valid: {valid})"
                ));
            }
        }
    }

    assert!(
        errors.is_empty(),
        "writer_plugin_templates.rs action drift detected:\n{}",
        errors.join("\n")
    );
    assert!(
        checked >= 80,
        "expected >= 80 template tool(action) references checked, got {checked}"
    );
}

#[test]
fn same_version_template_or_marker_content_edit_triggers_needs_update_via_sha256() {
    let home = TempDirGuard::new("home-sha256");
    let project = TempDirGuard::new("novel-sha256");

    let synced = sync_project_in(&home.0, &project.0.to_string_lossy(), true).expect("sync");
    assert_eq!(synced.status.project_state, "synced");
    assert!(synced.status.isolated_plugin_up_to_date);

    // plugin.json 必须包含 64 位小写 hex 的 contentSha256
    let manifest_raw =
        fs::read_to_string(isolated_plugin_dir(&home.0).join("plugin.json")).expect("manifest");
    let manifest: Value = serde_json::from_str(&manifest_raw).expect("manifest json");
    let hash = manifest["contentSha256"]
        .as_str()
        .expect("contentSha256 string");
    assert_eq!(hash.len(), 64);
    assert!(hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));

    // 1) 同版本号下仅篡改渲染模板文件内容 -> SHA-256 校验必检出 needs_update
    let skill_path = isolated_plugin_dir(&home.0)
        .join("skills")
        .join("nb-book-architect")
        .join("SKILL.md");
    let orig_skill = fs::read_to_string(&skill_path).expect("read skill");
    fs::write(&skill_path, format!("{orig_skill}\n<!-- drifted -->\n")).expect("mutate skill");

    let after_tpl_drift =
        status_in(&home.0, Some(&project.0.to_string_lossy())).expect("status after tpl drift");
    assert!(!after_tpl_drift.isolated_plugin_up_to_date);
    assert_eq!(after_tpl_drift.project_state, "needs_update");
    assert_eq!(
        after_tpl_drift.project_version.as_deref(),
        Some(WRITER_PLUGIN_VERSION)
    );

    // 重新 sync 恢复 synced
    let healed1 = sync_project_in(&home.0, &project.0.to_string_lossy(), true).expect("heal1");
    assert_eq!(healed1.status.project_state, "synced");

    // 2) 同版本号下仅篡改 AGENTS.md 托管块内正文（保留 version=1.8.0 标记） -> SHA-256 必检出 needs_update
    let agents_path = project.0.join("AGENTS.md");
    let orig_agents = fs::read_to_string(&agents_path).expect("read agents");
    let drifted_agents = orig_agents.replace("shard by `targetChapter`", "shard by `chapter`");
    assert_ne!(orig_agents, drifted_agents);
    fs::write(&agents_path, drifted_agents).expect("mutate agents");

    let after_marker_drift =
        status_in(&home.0, Some(&project.0.to_string_lossy())).expect("status after marker drift");
    assert_eq!(after_marker_drift.project_state, "needs_update");
    assert_eq!(
        after_marker_drift.project_version.as_deref(),
        Some(WRITER_PLUGIN_VERSION)
    );

    let healed2 = sync_project_in(&home.0, &project.0.to_string_lossy(), true).expect("heal2");
    assert_eq!(healed2.status.project_state, "synced");
}

#[test]
fn issue_210_8_detects_writer_plugin_version_drift_below_bundled_version() {
    assert!(is_semver_older("1.6.0", WRITER_PLUGIN_VERSION));
    assert!(is_semver_older("v1.7.9", "1.8.0"));
    assert!(!is_semver_older(
        WRITER_PLUGIN_VERSION,
        WRITER_PLUGIN_VERSION
    ));
    assert!(!is_semver_older("2.0.0", WRITER_PLUGIN_VERSION));
    assert!(!is_semver_older("not-a-semver", WRITER_PLUGIN_VERSION));

    let base_status = WriterPluginStatus {
        plugin_name: WRITER_PLUGIN_NAME.to_string(),
        plugin_version: WRITER_PLUGIN_VERSION.to_string(),
        declarative_only: true,
        skill_count: SKILL_COUNT,
        agent_count: AGENT_COUNT,
        isolated_plugin_path: "C:/home/.niko-buddy/agy-plugin/niko-buddy-writer".to_string(),
        isolated_plugin_up_to_date: true,
        project_path: Some("C:/book".to_string()),
        project_state: "synced".to_string(),
        project_version: Some(WRITER_PLUGIN_VERSION.to_string()),
        project_has_claude_md: false,
        global_installed: false,
        global_enabled: false,
        global_up_to_date: false,
        global_path: None,
        parent_code_repo_warning: None,
    };
    assert!(detect_writer_plugin_version_drift(&base_status).is_none());

    // 未同步项目不误报漂移
    let mut not_synced = base_status.clone();
    not_synced.project_state = "not_synced".to_string();
    not_synced.project_version = None;
    assert!(detect_writer_plugin_version_drift(&not_synced).is_none());

    // 工作区插件滞留在 v1.6.0 (< 1.8.0) -> 必须检出漂移并携带版本差
    let mut stale = base_status;
    stale.project_state = "needs_update".to_string();
    stale.project_version = Some("1.6.0".to_string());
    let drift =
        detect_writer_plugin_version_drift(&stale).expect("v1.6.0 must trigger version drift");
    assert_eq!(drift.installed_version.as_deref(), Some("1.6.0"));
    assert_eq!(drift.expected_version, WRITER_PLUGIN_VERSION);
    assert!(drift.reason.contains("1.6.0"), "{}", drift.reason);
}
