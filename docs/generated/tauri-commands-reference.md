# Tauri 命令参考（自动生成）

> 生成时间：2026-12-06（脚本 `scripts/gen-tauri-commands-doc.mjs`，68 号 P2-12 / C2）
> 注册数：**172**（`generate_handler!` 块）；未注册声明（死命令）：**2**

## 注册命令（172）

| 命令 | 模块 | 注册 |
|------|------|------|
| `confirm_gate_classify` | agent_gate | ✓ |
| `confirm_gate_loop_state` | agent_gate | ✓ |
| `confirm_gate_pending` | agent_gate | ✓ |
| `confirm_gate_resolve` | agent_gate | ✓ |
| `antigravity_acp_authenticate` | antigravity_acp | ✓ |
| `antigravity_acp_cancel` | antigravity_acp | ✓ |
| `antigravity_acp_connect` | antigravity_acp | ✓ |
| `antigravity_acp_disconnect` | antigravity_acp | ✓ |
| `antigravity_acp_load_session` | antigravity_acp | ✓ |
| `antigravity_acp_new_session` | antigravity_acp | ✓ |
| `antigravity_acp_prompt` | antigravity_acp | ✓ |
| `antigravity_acp_respond_permission` | antigravity_acp | ✓ |
| `antigravity_acp_set_config_option` | antigravity_acp | ✓ |
| `antigravity_acp_status` | antigravity_acp | ✓ |
| `antigravity_acp_switch_slot` | antigravity_acp | ✓ |
| `antigravity_cli_detect` | antigravity_cli | ✓ |
| `antigravity_subagent_cancel` | antigravity_subagent | ✓ |
| `antigravity_subagent_run` | antigravity_subagent | ✓ |
| `app_lock_set_passphrase` | app_lock::api | ✓ |
| `app_lock_state` | app_lock::api | ✓ |
| `app_lock_verify` | app_lock::api | ✓ |
| `cancel_backup` | backup | ✓ |
| `export_backup` | backup | ✓ |
| `import_backup` | backup | ✓ |
| `batch_replace_apply` | batch_replace::api | ✓ |
| `batch_replace_preview` | batch_replace::api | ✓ |
| `canon_facts_known_by` | canon::commands | ✓ |
| `canon_get_revision` | canon::commands | ✓ |
| `canon_ingest_episode` | canon::commands | ✓ |
| `canon_load_divergence_trace` | canon::commands | ✓ |
| `canon_query` | canon::commands | ✓ |
| `canon_query_batch` | canon::commands | ✓ |
| `canon_query_episodes` | canon::commands | ✓ |
| `canon_rerank_local` | canon::commands | ✓ |
| `canon_save_divergence_trace` | canon::commands | ✓ |
| `canon_search` | canon::commands | ✓ |
| `canon_supersede_edges` | canon::commands | ✓ |
| `canon_upsert_entities` | canon::commands | ✓ |
| `canon_auto_backup` | canon::export | ✓ |
| `canon_export_project` | canon::export | ✓ |
| `canon_restore_project` | canon::export | ✓ |
| `canon_verify_export` | canon::export | ✓ |
| `claude_cli_detect` | claude_cli | ✓ |
| `claude_cli_kill` | claude_cli | ✓ |
| `claude_cli_spawn` | claude_cli | ✓ |
| `claude_cli_terminate` | claude_cli | ✓ |
| `codex_cli_detect` | codex_cli | ✓ |
| `codex_cli_kill` | codex_cli | ✓ |
| `codex_cli_spawn` | codex_cli | ✓ |
| `vault_delete_secret` | credential_vault::api | ✓ |
| `vault_get_secret` | credential_vault::api | ✓ |
| `vault_has_secret` | credential_vault::api | ✓ |
| `vault_put_secret` | credential_vault::api | ✓ |
| `vault_status` | credential_vault::api | ✓ |
| `get_device_fingerprint_cmd` | crypto | ✓ |
| `get_device_key_material_v2_cmd` | crypto | ✓ |
| `cursor_cli_detect` | cursor_cli | ✓ |
| `cursor_proxy_ensure` | cursor_cli | ✓ |
| `cursor_proxy_status` | cursor_cli | ✓ |
| `cursor_proxy_stop` | cursor_cli | ✓ |
| `export_novel_docx` | docx_export | ✓ |
| `export_novel_epub` | epub_export | ✓ |
| `delete_style_exemplar` | exemplar_commands | ✓ |
| `load_style_exemplars` | exemplar_commands | ✓ |
| `mark_style_exemplar` | exemplar_commands | ✓ |
| `extract_and_save_office_images_cmd` | extract_images | ✓ |
| `extract_and_save_pdf_images_cmd` | extract_images | ✓ |
| `ignore_file_change_task` | file_sync | ✓ |
| `rescan_project_files` | file_sync | ✓ |
| `retry_file_change_task` | file_sync | ✓ |
| `start_project_file_watcher` | file_sync | ✓ |
| `stop_project_file_watcher` | file_sync | ✓ |
| `copy_directory` | fs | ✓ |
| `copy_file` | fs | ✓ |
| `create_directory` | fs | ✓ |
| `delete_file` | fs | ✓ |
| `file_exists` | fs | ✓ |
| `find_related_wiki_pages` | fs | ✓ |
| `fs_pick_open` | fs | ✓ |
| `fs_pick_save` | fs | ✓ |
| `get_executable_dir` | fs | ✓ |
| `get_file_md5` | fs | ✓ |
| `get_file_modified_time` | fs | ✓ |
| `get_file_size` | fs | ✓ |
| `get_resource_dir` | fs | ✓ |
| `list_directory` | fs | ✓ |
| `path_is_directory` | fs | ✓ |
| `preprocess_file` | fs | ✓ |
| `read_file` | fs | ✓ |
| `read_file_as_base64` | fs | ✓ |
| `write_file` | fs | ✓ |
| `write_file_atomic` | fs | ✓ |
| `write_files_atomic` | fs | ✓ |
| `set_proxy_env` | lib | ✓ |
| `log_diagnostic` | log_diagnostic | ✓ |
| `mcp_remote_close` | mcp_remote::api | ✓ |
| `mcp_remote_connect` | mcp_remote::api | ✓ |
| `mcp_remote_request` | mcp_remote::api | ✓ |
| `mcp_server_rotate_token` | mcp_server | ✓ |
| `mcp_server_start` | mcp_server | ✓ |
| `mcp_server_status` | mcp_server | ✓ |
| `mcp_server_stop` | mcp_server | ✓ |
| `mcp_server_token_status` | mcp_server | ✓ |
| `mcp_server_write_antigravity_config` | mcp_server | ✓ |
| `mcp_session_grant_auto` | mcp_server | ✓ |
| `mcp_session_grant_full` | mcp_server | ✓ |
| `mcp_session_revoke_auto` | mcp_server | ✓ |
| `mcp_session_revoke_full` | mcp_server | ✓ |
| `trusted_workspace_is_trusted` | mcp_server | ✓ |
| `trusted_workspace_roots_add` | mcp_server | ✓ |
| `trusted_workspace_roots_get` | mcp_server | ✓ |
| `trusted_workspace_roots_remove` | mcp_server | ✓ |
| `mcp_state_respond` | mcp_server::state_bridge | ✓ |
| `mcp_stdio_kill` | mcp_stdio | ✓ |
| `mcp_stdio_list_registered` | mcp_stdio | ✓ |
| `mcp_stdio_read` | mcp_stdio | ✓ |
| `mcp_stdio_register` | mcp_stdio | ✓ |
| `mcp_stdio_spawn` | mcp_stdio | ✓ |
| `mcp_stdio_unregister` | mcp_stdio | ✓ |
| `mcp_stdio_write` | mcp_stdio | ✓ |
| `export_pdf` | pdf_export::api | ✓ |
| `acquire_wake_lock` | power | ✓ |
| `release_wake_lock` | power | ✓ |
| `create_project` | project | ✓ |
| `open_file_location` | project | ✓ |
| `open_project` | project | ✓ |
| `open_project_folder` | project | ✓ |
| `reference_pack_inspect` | reference_pack | ✓ |
| `reference_pack_search` | reference_pack | ✓ |
| `secret_available` | secret_store | ✓ |
| `secret_delete` | secret_store | ✓ |
| `secret_put` | secret_store | ✓ |
| `skill_bundle_export` | skill_bundle | ✓ |
| `skill_bundle_export_declarative_skill_md` | skill_bundle | ✓ |
| `skill_bundle_import` | skill_bundle | ✓ |
| `skill_bundle_list_installed` | skill_bundle | ✓ |
| `skill_bundle_mark_reviewed` | skill_bundle | ✓ |
| `skill_bundle_verify` | skill_bundle | ✓ |
| `snapshot_list_chain` | snapshot_timemachine | ✓ |
| `snapshot_preview_point` | snapshot_timemachine | ✓ |
| `snapshot_restore_atomic` | snapshot_timemachine | ✓ |
| `sync_now` | sync_scheduler | ✓ |
| `sync_scheduler_start` | sync_scheduler | ✓ |
| `sync_scheduler_status` | sync_scheduler | ✓ |
| `sync_scheduler_stop` | sync_scheduler | ✓ |
| `sync_apply_per_item_decision` | sync_target | ✓ |
| `sync_batches` | sync_target | ✓ |
| `sync_config_read` | sync_target | ✓ |
| `sync_configure` | sync_target | ✓ |
| `sync_conflicts` | sync_target | ✓ |
| `sync_pull` | sync_target | ✓ |
| `sync_push` | sync_target | ✓ |
| `sync_status` | sync_target | ✓ |
| `sync_test` | sync_target | ✓ |
| `vector_count_chunks` | vectorstore | ✓ |
| `vector_delete_page` | vectorstore | ✓ |
| `vector_drop_legacy` | vectorstore | ✓ |
| `vector_legacy_row_count` | vectorstore | ✓ |
| `vector_reconcile_pages` | vectorstore | ✓ |
| `vector_run_startup_reconcile` | vectorstore | ✓ |
| `vector_search_chunks` | vectorstore | ✓ |
| `vector_trigger_idle_compaction` | vectorstore | ✓ |
| `vector_upsert_chunks` | vectorstore | ✓ |
| `safe_fetch_web_page` | web_fetch | ✓ |
| `wiki_fts_delete` | wiki_fts | ✓ |
| `wiki_fts_rebuild` | wiki_fts | ✓ |
| `wiki_fts_search` | wiki_fts | ✓ |
| `wiki_fts_stats` | wiki_fts | ✓ |
| `wiki_fts_upsert` | wiki_fts | ✓ |
| `writer_plugin_install_global` | writer_plugin | ✓ |
| `writer_plugin_status` | writer_plugin | ✓ |
| `writer_plugin_sync_project` | writer_plugin | ✓ |

## 死命令审计（声明未注册，2）

- `mcp_transport_get_mode` — src-tauri/src/mcp_remote.rs
- `mcp_transport_set_mode` — src-tauri/src/mcp_remote.rs

## 再生成

```bash
node scripts/gen-tauri-commands-doc.mjs
node scripts/gen-tauri-commands-doc.mjs --check
```
