# 上游 GPL-3.0 溯源台账与重许可 / 净室边界说明（MOD-08）

> **用途**：为 `Niko Buddy`（`Smith-106/niko-buddy`）建立可审计的上游许可证溯源与 GPL-3.0 正式开源闭环记录，完整记载 `nashsu/llm_wiki` → `Mochocyang/QMAI (GPL-3.0)` → `Smith-106/niko-buddy`（`e3c8c080` 历史 MIT 声明 → 2026-12-16 `ADR-005` 正式回归 `GPL-3.0-only`）的真实 Git 分叉链、可复现全仓文件溯源统计、安全配置审计结论与全栈传递依赖兼容门禁。  
> **关联文件**：[LICENSE](../../LICENSE)、[CLAUDE.md](../../CLAUDE.md)、[2026-09-07-adr46-recentwindow-repo-copy.md](../decision-log/2026-09-07-adr46-recentwindow-repo-copy.md)、[tauri.conf.json](../../src-tauri/tauri.conf.json)、[default.json](../../src-tauri/capabilities/default.json)。

---

## 1. 核查确认的上游谱系与 Git 事实链

以下全部 commit 哈希、日期与文件内容均通过只读 `git` 核验与仓内文档实测确认：

| 阶段 / 节点 | 真实依据（Commit / 路径） | 日期 | 事实记录 |
|---|---|---|---|
| **初代界面与框架源头** | `README.md`、`../reference/QMAI-upstream` (`HEAD:LICENSE`) | 2024–2026 | `README.md` 载明「项目框架 UI 设计依托 LLM WIKI：`https://github.com/nashsu/llm_wiki`」；`reference/QMAI-upstream` `HEAD:LICENSE` 载明 `Based on LLM Wiki — Copyright (C) 2024-2026 Yong Su`。 |
| **直接分叉上游（GPL-3.0）** | `../reference/QMAI-upstream` (`HEAD d853f64d`, `HEAD:LICENSE`) | 2024–2026 | `QMAI (青幕AI写作) — Copyright (C) 2024-2026 Mochocyang`，授权文本为 `GNU GENERAL PUBLIC LICENSE Version 3, 29 June 2007`（`GPL-3.0`）。 |
| **共享根提交与分叉基点** | `bd8a7b6f509ded3c2db2529c7350af551108f3ce` / `1fcac3acb20adbda4825525996f7784d154c857a` | 2026-06-26 | `bd8a7b6f`（`v2.2.24`）与分叉基点 `1fcac3ac`（`Delete reasonix.toml`）均继承自 `Mochocyang/QMAI`；经 `git ls-tree --name-only 1fcac3ac` 实测，**分叉时仓库根目录尚无 `LICENSE` 文件**。 |
| **MIT 声明落库** | `e3c8c080723f454e82e6390ffefa6a2bc010337c`（`LICENSE`） | 2026-07-24 | Smith-106 新增 `LICENSE`（`MIT License, Copyright (c) 2026 Smith-106`），提交说明显式记录：`license origin 链 nashsu/llm_wiki→Mochocyang/QMAI(GPL-3.0)→smith，MIT 声明经用户确认上游授权允许。` |
| **移除 LGPL 传递依赖** | `25e1b017083a005f1611e871ea4480a486739993` | 2026-08-02 | 移除 `package.json` 中的 `opencc-js@1.3.1`（`LGPL-2.1`），并在 `src/lib/novel/character-aura-utils.ts` 中改用原生 MIT 繁简映射实现。 |
| **品牌独立与更新源隔离** | `src/lib/changelog.ts`（v2.4.2 / v2.4.3） | 2026-07-25 ~ 07-31 | 更名为 `niko-buddy`（Niko Buddy），Tauri updater 与 release 链接从 `Mochocyang/QMAI` 切换至 `Smith-106/niko-hub` / `Smith-106/niko-buddy`。 |
| **v3.x 分叉后只读对照与定向回流登记** | `CLAUDE.md`、`docs/decision-log/2026-09-07-adr46-recentwindow-repo-copy.md`、`src/lib/novel/kernel/vector-relevance.ts` | 2026-08-23 ~ 12-22 | `origin`（`Mochocyang/QMAI`）保持只读对照；v3.x（`cb42dc4f` / `v3.2.6`）为 smith off-master side-tag，禁止 track/merge；`1fcac3ac` 之后仅定向 backport 单文件 `src/lib/novel/kernel/vector-relevance.ts`（源自上游 `Mochocyang/QMAI v3.0.1` `xiangliangzaoyinzhili` 向量检索相关性门控，在 `ADR-005` `GPL-3.0-only` 下完全合法），其余未合入任何上游分支。 |
| **正式回归 `GPL-3.0-only` 开源闭环** | `LICENSE`、`package.json`、`src-tauri/Cargo.toml`、`../docs/decisions/ADR-005-return-to-qmai-gpl3-open-source.md` | 2026-12-16 | 项目所有者确认 Niko Buddy 面向免费开源分发、无闭源商业重许可诉求，正式拍板路线 A（`ADR-005`）：将 `LICENSE`、`package.json`、`Cargo.toml` 与 `README.md` 诚实对齐为 `GPL-3.0-only`，完整保留三层版权归属（`Smith-106` / `Mochocyang` / `Yong Su`），彻底闭合 `e3c8c080` 历史许可证冲突。 |

---

## 2. `1fcac3ac` → `02a3ddc4` 可复现全仓溯源与 SPDX 覆盖审计（D8）

以下指标均可在仓库内通过只读 `git` 命令独立复现（基线快照：`1fcac3acb20adbda4825525996f7784d154c857a` → `02a3ddc4`）：

| 审计维度 | 复现命令 / 范围 | 实测计数 | 占比 / 备注 |
|---|---|---|---|
| **分叉前基线跟踪文件数（`1fcac3ac`）** | `git ls-tree -r --name-only 1fcac3ac` | **1,015** | 其中 `src/` 442 个、`src-tauri/src/` 20 个 |
| **统合基线跟踪文件数（`02a3ddc4`）** | `git ls-tree -r --name-only 02a3ddc4` | **3,969** | 其中 `src/` 2,459 个（含 2,425 个 `.ts/.tsx/.mts`）、`src-tauri/src/` 108 个 `.rs` |
| **分叉后累计演化提交数** | `git rev-list --count 1fcac3ac..02a3ddc4` | **1,990** | 全部为 `Smith-106/niko-buddy` 分叉后独立演进 |
| **分叉后新增原创文件（`A`）** | `git diff --name-only --diff-filter=A 1fcac3ac 02a3ddc4` | **3,022** | 占当前基线总文件数 **76.14%**（3,022 / 3,969） |
| **分叉后同路径改写文件（`M`）** | `git diff --name-only --diff-filter=M 1fcac3ac 02a3ddc4` | **397** | 占原 1,015 个基线文件的 39.11% |
| **分叉后已删除基线文件（`D`）** | `git diff --name-only --diff-filter=D 1fcac3ac 02a3ddc4` | **68** | 已从当前树移除 |
| **分叉后重命名基线文件（`R`）** | `git diff --name-only --diff-filter=R 1fcac3ac 02a3ddc4` | **3** | 路径迁移留存 |
| **分叉前同路径留存文件合计** | `1,015 - 68 - 3`（`547` 未改 + `397` 已改） | **944** | 恒等校验：`944 + 3 (R) + 3,022 (A) = 3,969` |
| **Rust 源码 SPDX 声明覆盖** | `src-tauri/src/**/*.rs` 扫描 `SPDX-License-Identifier: MIT` | **59 / 108**（Track B 新增 `pdf_subset.rs` 后为 **60 / 109**） | 54.63%（基线）/ 55.05%（含 `pdf_subset.rs`），其余受根目录 `LICENSE`（`GPL-3.0-only`，ADR-005）统辖 |
| **前端源码 SPDX 声明覆盖** | `src/**/*.{ts,tsx,mts}` 扫描 `SPDX-License-Identifier` | **289 / 2,425**（Track B 新增 `skill-md-exporter.ts` 后为 **290 / 2,426**） | 11.92%（基线），其余受根目录 `LICENSE`（`GPL-3.0-only`，ADR-005）统辖 |

> **说明**：`git diff` 按路径标识跟踪；上述 **944** 个同路径继承文件（含 **547** 个未改动文件）及 **3** 个重命名文件共同构成 **路径 A** 外部书面授权或后续逐文件溯源核查的目标全集；严禁未经核查将分叉前历史文件伪称为「已重许可」或事后篡改历史提交作者信息。

---

## 3. 前端与 Tauri 安全配置审计摘要

| 检查项 | 依据文件与字段 | 审计结论 |
|---|---|---|
| **全局 Tauri 对象隔离** | `src-tauri/tauri.conf.json` → `app.withGlobalTauri` | **PASS**：生产配置显式设为 `false`（`scripts/tauri.mcp-test.conf.json` 中的 `withGlobalTauri: true` 仅用于 `mcp-test` 受控测试叠层，不进入发布包） |
| **内容安全策略（CSP）与代码执行面** | `src-tauri/tauri.conf.json` → `app.security.csp` 与全仓 `src/`、`src-tauri/` 扫描 | **PASS**：CSP 为 `default-src 'self'; script-src 'self'; connect-src 'self' ipc: http://ipc.localhost https://ipc.localhost; img-src 'self' asset: https://asset.localhost; media-src 'self' asset: https://asset.localhost; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`（`connect-src` 已收紧至仅允许自身与 Tauri IPC，全部外部出站 HTTP 经 Rust `safe_http_fetch` 统一治理）；全仓 `src-tauri/*.json` 与 `src/` 含 **0** 处 `'unsafe-eval'`、**0** 处生产 `eval(` 或 `new Function(` |
| **Capabilities 最小权限边界** | `src-tauri/capabilities/default.json` | **PASS**：仅绑定 `windows: ["main"]` 窗口，显式声明 `core`/`opener`/`dialog`/`store`/`updater`（已彻底移除 `http` 插件权限，消除前端绕过 Rust SSRF 守卫的可能） |
| **单源 OTA 更新与签名校验** | `src-tauri/tauri.conf.json` → `plugins.updater` | **PASS**：配置单一官方 GitHub Releases 端点（`https://github.com/Smith-106/niko-buddy/releases/latest/download/latest.json`），并强制通过内置 Minisign `pubkey` 验签 |

---

## 4. 合规现状与 `GPL-3.0-only` 开源闭环声明（2026-12-16 `ADR-005` 更新）

1. **历史 MIT 声明冲突已正式闭环**：提交 `e3c8c080`（2026-07-24）曾将根目录 `LICENSE` 声明为 `MIT`，但仓内始终未归档 `Yong Su`（`nashsu/llm_wiki`）或 `Mochocyang`（`Mochocyang/QMAI`）签署的书面 MIT 重许可原件。2026-12-16 项目所有者经 `ADR-005` 明确本产品面向免费开源分发，正式将 `LICENSE`、`package.json`、`src-tauri/Cargo.toml` 与 `README.md` 诚实回归为 **`GNU General Public License v3.0`（`GPL-3.0-only`）**，在根目录 `LICENSE` 顶部完整保留三层版权归属（`Smith-106` / `Mochocyang` / `Yong Su`），彻底消除许可证冲突且不伪造任何上游书面豁免。
2. **分叉后原创 `MIT` 源码头的单向兼容性**：`1fcac3ac`（2026-06-26）之后由 `Smith-106` 独立新增、带有 `SPDX-License-Identifier: MIT` 文件头的源码（及按 `ADR-005 DEC-R4` 从洁净室单向回流的原创 MIT 工程改进）均为宽松许可，单向兼容并入整体 `GPL-3.0-only` 发行作品，保留原文件头无任何法律冲突。
3. **全栈第三方传递依赖 GPL-3.0 兼容性**：`QMAI/` 接入 `scripts/audit-licenses.mjs`（`npm run sca:licenses`）与 `src-tauri/deny.toml`（`npm run sca:cargo-deny`），对前端 `package-lock.json`、`analytics-worker/package-lock.json`、`docs-site/package-lock.json` 与 `src-tauri/Cargo.lock` 全量传递依赖执行自动化 GPL-3.0 兼容性门禁，确保零 GPL-3.0 不兼容依赖。
4. **分叉前历史文件头清洗与永久防回归 CI 守卫（2026-12-22）**：完成全仓 **102** 个 `1fcac3ac` 分叉前历史继承文件及分叉前拆分衍生文件的误标 `MIT` / 伪造版权头清洗，统一回归 `SPDX-License-Identifier: GPL-3.0-only`（仅保留经洁净室整文件重写的白名单 `extension/popup.js` 为 `MIT`，全仓清除 `2024 Niko-hub` / `Niko Studio Contributors` 历史误标版权头）；同步落地永久防回归守卫 `scripts/check-license-headers.mjs`（附 `scripts/check-license-headers.spec.mjs` 单测），并接入 `npm run consistency` 与 `npm run check:license-headers` 强制阻断回归。

---

## 4.1 Option C `MIT → GPL-3.0-only` 单向合法回流台账（Goal C-2B，基线 `7cbe415`）

依据 `ADR-005`、`ADR-007` 与 `DEC-OPT-C-BIZ = TRACK-B`，本次自独立洁净室仓库 `Smith-106/niko-buddy-clean`（`MIT`，基线提交 `7cbe415`）向 `QMAI`（`GPL-3.0-only`）单向回流以下通用安全与持久化工程模块；所有回流文件**完整保留原始 `// SPDX-License-Identifier: MIT` 文件头**（兼容并入整体 `GPL-3.0-only` 发行作品），不触碰任何上游 `origin` 仓库：

| 回流文件（`QMAI/` 内路径） | 来源提交（`clean_dev`） | 保留 SPDX 头 | 用途说明 |
|---|---|---|---|
| `src-tauri/src/air_gap.rs` | `7cbe415` | `MIT` | Fail-closed 离线气隙模式守卫（环境变量 `NIKO_BUDDY_AIR_GAP` + `air-gap.json` 持久化、活跃连接中止与出站域名/IP 阻断） |
| `src-tauri/src/commands/backup_crypto.rs` | `7cbe415` | `MIT` | 可选 Argon2id + AES-256-GCM（`NBENC001`）备份加密封包与 AAD 完整性校验（保持 `credentials_included: false`） |
| `src-tauri/src/commands/clipboard_guard.rs` | `7cbe415` | `MIT` | 敏感内容 30 秒 TTL SHA-256 指纹校验剪贴板自动清除与退出清理 |
| `src-tauri/src/local_index_store.rs` | `7cbe415` | `MIT` | 按项目 UUID 隔离派生索引（SQLite FTS5 / LanceDB / Intent WAL）至本机 `app_local_data_dir`，规避云盘撕裂 |
| `src-tauri/src/storage_wal_process.rs` | `7cbe415` | `MIT` | `boot_uuid` + `pid` + OS `process_start_time_ns` 进程存活校验，防 PID 复用误判 |
| `src-tauri/src/storage_wal.rs` | `7cbe415` | `MIT` | 跨 FS + SQLite FTS5 + LanceDB 的自校验 Intent WAL 事务封装 |
| `src-tauri/src/storage_wal_recovery.rs` | `7cbe415` | `MIT` | 启动确定性崩溃恢复引擎（死锁回滚 / 全量落盘前向对账 / 损坏 WAL 隔离 / `storage_wal_recover_project` IPC） |
| `src-tauri/src/storage_wal_fault_tests.rs` | `7cbe415` | `MIT` | 520 轮跨存储崩溃注入 `RPO = 0` 与加密备份防篡改回归测试 |

同步在本仓原生代码内完成：`credential_vault.rs` 清空 `WEBVIEW_ALLOWED_PREFIXES = &[]`（禁止 WebView 明文读密钥）、`safe_http.rs` 内联 `vault::llm-key:...` Rust 侧注入与 `final_url` 密钥脱敏（完整保留 `Channel<SafeHttpStreamEvent>` 真流式 SSE 与 `safe_http_cancel`）、`Cargo.toml` 启用 `split-debuginfo = "packed"` 与发布产物零 `.pdb`/`.dwp` 泄露校验。

---

## 5. 未来若变更为闭源商业分发的前置边界与恒常纪律

### 5.1 历史归档条款（仅在未来改变开源定位时适用）

- **当前免费开源分发（`GPL-3.0-only`）无外部法务阻断**：在遵守 `GPL-3.0-only` 完整源码公开、版权与修改声明保留义务的前提下，本仓库可合法免费公开发布。
- **若未来重新启用闭源商业重许可**：仍须二选一满足：(a) 取得 **`Yong Su`** 与 **`Mochocyang`** 对 `1fcac3ac` 历史继承文件的书面重许可/双协议授权原件并归档至 `docs/legal/`；或 (b) 启用已冷归档的独立洁净室仓（`ADR-004`）并在完成功能对齐与外部法律审阅后切换许可。绝不伪造书面授权，也不对 `1fcac3ac` 历史文件做无授权清洗宣称。

### 5.2 恒常工程红线（持续执行）

1. **禁止未经审计逆向合入上游代码**：`origin`（`Mochocyang/QMAI`）与 `reference/QMAI-upstream`（`GPL-3.0`）保持只读对照；v3.x 侧支保持不 track/merge。
2. **唯一推送目标**：所有研发与发布推送仅走 `smith`（`Smith-106/niko-buddy`），禁止误推 `origin`。
3. **第三方依赖与架构硬门禁**：每次新增依赖同步更新工作区 `THIRD-PARTY-NOTICES` §1 并通过 `npm run sca:licenses` / `npm run sca:cargo-deny`，严禁引入与 `GPL-3.0-only` 不兼容或专有/限制商用依赖（AGPL/CC-BY-NC/BSL/SSPL/CUSTOM/NONE/PROPRIETARY），并严守 `MOD-20` 零 Node Gateway 架构边界。
