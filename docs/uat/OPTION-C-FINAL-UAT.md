# Option C Goal C-3 终局真机视觉验收与签名交接报告（`QMAI` v2.52.2）

- **主线仓库（Sole Active Mainline）**：`C:\Users\niko\Desktop\工作目录\niko-hub\QMAI`（`GPL-3.0-only`，基线 `98e65bfa` + 本次 `local_index_store` 并行测试隔离修复）
- **决策依据**：`DEC-OPT-C-BIZ = TRACK-B`（Owner `Smith-106` 于 `2026-12-26T19:33:54+09:00` 书面签批）| `ADR-008`（`2026-12-26`）
- **验收时间**：`2026-12-26`
- **视觉验收结论**：**`PASS_WITH_CONCERNS`**（`0` P0 / `0` P1 阻塞缺陷，`4` 项 P2 体验抛光建议）—— 已通过真实 Windows WebView2 桌面端启动、主题渲染截图采集与独立只读视觉审查，**彻底消除此前静态评估阶段的视觉未核验留白**。
- **验收二进制**：`QMAI/src-tauri/target/debug/niko-buddy.exe`（`--features mcp-test`，隔离临时 `WEBVIEW2_USER_DATA_FOLDER` / `APPDATA` / `LOCALAPPDATA` / `USERPROFILE`；零宿主机数据污染）

---

## 1. 全量工程与供应链回归实测结果

| 检查项 | 实测结果 | 退出码 |
| :--- | :--- | :---: |
| `niko-hub` `npm run gate:hub` | `12/12 PASS`（`docs-version-sync` `v2.52.2` 6/6 文档与 3/3 清单对齐、`workspace-map` `30/30`、`license-audit` PASS、`scripts-registry` `42/42` active & `25/25` archived） | `0` |
| `QMAI` `npm run typecheck:force` | `0` 错误 | `0` |
| `QMAI` `npm run lint` | ESLint `0` error / `0` warning，`check-boundaries.mjs` `26/26` fixtures PASS | `0` |
| `QMAI` `npm run consistency` | `30/30 PASS`（`217` IPC、`247` invokes、`10` events、中英 `10,778` i18n keys、`48` views、`10` 处版本真源 `2.52.2`、`panic-guard` `217/217`、`ghost-deps` `0`、`ux-idle-mount` `10/10`、`license-headers` `4439/0` violations） | `0` |
| `QMAI` `npm run gen:check` | `9/9 PASS`（`commands=217`, `dtos=176`, `atlas=1507 modules / 8331 edges`） | `0` |
| `QMAI` `npm run check:dead-exports` | `0/0` 未引用导出（`testOnly=1682/1692`, scanned=`1464`） | `0` |
| `QMAI` `npm run check:rust-dead-code` | `0/0 allow(dead_code)`（覆盖 `201` 个 Rust 文件） | `0` |
| `QMAI` `npm run check:bundle-budget` | `OK`（`entryJs=482.99KiB`, `largestBiz=489.07KiB`, `totalJs=5469.55KiB / 245 chunks`, `totalCss=37.36KiB`, `maps=0`） | `0` |
| `QMAI` `npm run check:ux-idle-mount` | `PASS`（`checked=10 ok=true`） | `0` |
| `QMAI` `npm run check:license-headers` | `PASS`（`scanned=4439`, `preFork=377`, `allowlisted=1`, `violations=0`） | `0` |
| `QMAI` `npm run sca:licenses` | `PASS`（`policy=GPL-3.0-only`, `rootNpm=1005`, `workerNpm=139`, `docsNpm=416`, `cargo=948`, `failures=0`） | `0` |
| `QMAI` `npm run sca:cargo-deny` | `PASS`（`advisories ok, licenses ok, sources ok`） | `0` |
| `QMAI` `npm run test:mocks` | `1815 passed | 4 skipped (1819)`、`26813 passed | 13 skipped (26826)`（含 `graph-view.spec.tsx` `138/138`） | `0` |
| `QMAI` `npm run test:cargo` | 主库 **`3084 passed; 0 failed; 4 ignored`**（`105.68s`）+ 集成测试 `8/8` 与 `5/5`（总计 `3097 passed; 0 failed; 12 ignored`） | `0` |
| `QMAI` `npm run build` | `✓ built in 13.89s` | `0` |
| `QMAI` `npm run test:desktop-smoke` | **`13/13 + DESKTOP-E2E-12 Wave 4 Studios` PASS**（含 `12b/13` 多视图无障碍审查 `strict unnamed=0` 与 `13/13 DEF-01` 关闭拦截单一 i18n 对话框与安全退出） | `0` |

### 1.1 本轮回归捕获并修复的并行测试竞态

首轮并行执行 `npm run test:cargo` 时，`commands::vectorstore_ann::tests::ivf_pq_index_built_above_threshold` 因 `src-tauri/src/local_index_store.rs` 原先使用进程级全局 `static LOCAL_INDEX_ROOT_OVERRIDE` 发生跨线程污染（捕获到并发测试的临时目录并随释放报 `TableNotFound`）。已按仓库 `fs_scope.rs` 惯例完成最小隔离修复：

- `src-tauri/src/local_index_store.rs`：`#[cfg(test)]` 下 `set_local_index_root_override` 改为 `thread_local!`，并新增按 `project_root` 精确隔离的 `set_local_index_root_override_for_project` 与 `resolve_local_index_base_for_project`；
- `src-tauri/src/commands/wiki_paths.rs`：`wiki_fts_db_path_from_root` 校验路径时改用 `resolve_local_index_base_for_project(project_root)`；
- `src-tauri/src/storage_wal_fault_tests.rs`：改用 `set_local_index_root_override_for_project`（兼容 tokio `spawn_blocking` 线程且零跨测试污染）。

修复后重跑全量 `npm run test:cargo` 达成 `0` 失败（含 `520` 轮跨存储崩溃注入 `RPO = 0` 与 `ivf_pq_index_built_above_threshold`）。

---

## 2. 真机 Windows WebView2 功能与安全路径实测

测试脚本使用隔离临时目录与本地回环 SSE 桩服务执行真实 IPC 调用（`withGlobalTauri` 仅在 `mcp-test` 测试叠层开启，生产 `tauri.conf.json` 保持 `false`）：

| 验收路径 | 实测指标与证据 | 结论 |
| :--- | :--- | :---: |
| 冷启动至 React `#root` 挂载 | **`526 ms`**（`1216x809` 主窗口完成首次绘制，`printWindow=True`） | **PASS** |
| 6 主题计算配色切换 | `paper-ink` (`oklch(0.942 0.015 84)` / `oklch(0.245 0.016 68)`)、`light` (`oklch(1 0 0)` / `oklch(0.145 0 0)`)、`eye-care` (`oklch(0.945 0.024 85)` / `oklch(0.3 0.02 70)`)、`dark` (`oklch(0.145 0 0)` / `oklch(0.985 0 0)`)、`deep-blue` (`oklch(0.18 0.05 240)` / `oklch(0.95 0.02 230)`)、`system`（解析为 `light`） | **PASS** |
| WebView 零明文读密钥 | `vault_get_secret("llm-key:test-probe")` 被硬拦截：`VAULT_WEBVIEW_READ_FORBIDDEN: WebView plaintext secret reads are disabled (WEBVIEW_ALLOWED_PREFIXES is empty)` | **PASS** |
| 真流式 SSE 首字延迟与中止 | 经 `Channel<SafeHttpStreamEvent>` 调 `safe_http_fetch`（本地 `127.0.0.1` SSE 桩）：首块到达 **`6 ms`**；接收 2 块后调用 `safe_http_cancel` 返回 `true`，耗时 **`3 ms`**，返回 `AbortError: request cancelled`，服务端立即观测 `aborted: true` | **PASS** |
| Air-Gap 气隙模式切换与阻断 | `air_gap_set_mode(true)` 返回 `source: "runtime:enabled"`，随后 `safe_http_fetch("https://example.com/")` 被硬拦截：`[SEC-AIRGAP] Air-gap/offline mode is enabled: blocked outbound request to example.com.`；切回 `false` 后恢复 `runtime:disabled` | **PASS** |
| 未保存改动关闭拦截 | 由 `test:desktop-smoke` `13/13` 实机验证：点击关闭弹出单一 i18n 对话框，点留下保持存活，确认关闭经 `core:window:allow-destroy` 退出码 `0` 且零 ACL 错误 | **PASS** |
| 项目创建、Draft-first 采纳与备份防篡改 | 项目创建、`chapter-001.md` Draft-first 采纳与 LanceDB CJK FTS 由 `test:desktop-smoke` `8–10/12` 实机通过；`NBENC001`（`argon2id` + `aes-256-gcm` + AAD 校验、`credentials_included: false`）加密备份与还原防篡改由 `test:cargo` 全量回归覆盖 | **PASS** |
| 实测边界诚实说明 | 隔离自动化环境不注入付费外部 LLM API Key，故真流式 SSE 以本地 `127.0.0.1` 真实 HTTP SSE 桩验证传输与取消链路；发布前由 Owner 按需以自有商业 API Key 抽查长章生成体验 | **INFO** |

---

## 3. 独立只读视觉审查结果（`flash-visual-inspector`）

针对 5 张真实 Windows WebView2 `PrintWindow` 截图（`01-cold-start.png`、`02-theme-paper-ink.png`、`02-theme-eye-care.png`、`02-theme-dark.png`、`02-theme-deep-blue.png`）：

- **硬门禁核查**：黑屏/白屏 = **无**；乱码 = **无**；重叠 = **无**；破损图标/未渲染区域 = **无**；中文标题、文案与按钮均清晰可读；5 套主题均无浅/深色背景泄漏。
- **P0 / P1 缺陷**：**`0` 项**。
- **P2 可选抛光清单（不阻断收口）**：
  1. 引导页第 1、2 步卡片描述文字带双行实线下划线，与第 3 步无下划线样式不一致，后续可统一移除正文 `underline` 改为卡片边框/悬停反馈。
  2. 引导页第 2、3 步描述文字存在 `line-clamp-2` 截断（`API...` / `正文...`）与跨行断词，后续可精简文案或放宽至 3 行显示。
  3. 当前视口高度下右侧出现原生纵向滚动条且浅色主题滑块对比略生硬，后续可微调首屏垂直间距并同步 `color-scheme`。
  4. `dark` / `deep-blue` 主题下禁用态 `< 上一步` 文字偏暗（仍可辨认），可按需略微提亮透明度。

---

## 4. Windows 商业签名证书采购与 GitHub Environments 注入清单（Owner 专属）

> 本清单仅针对唯一活跃主线 `Smith-106/niko-buddy`（`QMAI`），不再为已归档次仓 `niko-buddy-clean` 重复采购。**所有采购、GitHub Environment 审批策略与私钥写入均须由仓库 Owner `Smith-106` 亲自执行**。

### 4.1 推荐方案：Azure Trusted Signing OIDC（无物理硬件 Token 托管）

1. **前置账号与身份验证**：完成 Azure 账号企业/个人开发者身份验证并创建 Trusted Signing Account 与 Certificate Profile（Windows Authenticode 签发用途）。
2. **GitHub Environment 隔离配置**（对照 `RELEASING.md`）：
   - 在 `Smith-106/niko-buddy` 仓库新建受保护环境 **`windows-release-signing`**；
   - 部署分支/标签限制：**仅允许 `v*` tag**（严禁分支或手动 `workflow_dispatch` 触达）；
   - 开启 **Required reviewers** 独立审批并勾选 **Prevent self-review**；
   - 在仓库 Tag ruleset 中限制仅发布维护者可创建 `v*` tag，禁止 force-push / 更新 / 删除。
3. **凭据与变量注入**（**仅限 `windows-release-signing` 环境级 Secrets/Variables，禁止设为仓库或组织级**）：
   - Azure OIDC 联合凭据（对应 `azure/login` 40 位 SHA 锁定动作与 `id-token: write`）及 `Microsoft.Trusted.Signing.Client` `1.0.95` 配置（流水线内已强制校验 `.nupkg` / `Azure.CodeSigning.Dlib.dll` SHA-256 摘要与 `CN=Microsoft Corporation` 签名）；
   - 或备选：EV/OV 代码签名 PFX 证书与密码（经 `bundle.windows.signCommand` 调用 `scripts/sign-windows-binary.mjs` 附加 RFC 3161 HTTPS 时间戳，确保在 Tauri 生成 `.exe.sig` **之前**完成 `/pa /v` 校验）；
   - 将仓库/环境 Actions Variable **`REQUIRE_AUTHENTICODE=true`**（或 `ALLOW_UNSIGNED_AUTHENTICODE=false`）开启即可从当前开源未签名模式一键复锁为严格 fail-closed 强签门禁。

### 4.2 Tauri Minisign 更新签名密钥轮换 SOP

1. 在离线可信工作站生成新 Ed25519 Minisign 密钥对（`npx tauri signer generate`），严禁将私钥提交至任何 Git 仓库或临时日志；
2. 将私钥与口令仅写入受保护环境 `windows-release-signing` 的 **`WINDOWS_RELEASE_TAURI_KEY`** 与 **`WINDOWS_RELEASE_TAURI_PASSWORD`**，并迁走/清理任何旧仓库级同名密钥；
3. 过渡期内保持旧版本客户端仍可用旧公钥验证更新包，在下一个 minor/stable 版本替换 `src-tauri/tauri.conf.json` → `plugins.updater.pubkey` 并附迁移说明；
4. 首个实签发布预演后必须执行：
   - `npm run test:desktop-smoke:release`（核验生产二进制零 `mcp-bridge` / `mcp-test-cap` / `com.niko-buddy.smoke-test` 符号、零 `9223` 监听端口且沙箱启动无崩溃）；
   - `npm run release:cadence -- --tag vX.Y.Z --draft-promotion`；
   - `gh release view vX.Y.Z` 核验 `niko-buddy_<version>_windows_X64.exe`、`.exe.sig`、`_portable.zip`、`latest.json`、`SHA256SUMS.txt`、`_sbom.cdx.json` 与 SLSA 构建溯源齐全。

---

## 5. 归档与合规核验回执

- **离线 `.bundle` 灾备目录**：`C:\cleanroom-backups\niko-buddy-clean-20261226\`
  - `niko-buddy-clean-final-archive-20261226.bundle`（SHA-256: `c6fd6278931ce25e6b94e818910a2a598205bb62ef266b418307334015497ef5`，`git bundle verify` PASS）
  - `niko-hub-clean-ancestor-archive-20261226.bundle`（SHA-256: `b77d5820483b6a8b11968ecee0d8e6f11922cf4372e3f9948397f0c491d7b731`，`git bundle verify` PASS）
- **本地次仓归档提交与 push 锁**：
  - `C:\Users\niko\Desktop\dev\niko-buddy-clean` → `5e826be`（`ARCHIVED.md`，`origin` push URL = `DISABLED_ARCHIVED_READONLY`）
  - `C:\Users\niko\Desktop\工作目录\niko-hub\niko-buddy-clean` → `d68cade`（`ARCHIVED.md`，`origin` push URL = `DISABLED_ARCHIVED_READONLY`）
- **外部 IP 律师状态常量**：`clean_dev/src-tauri/src/lib.rs` 中 `CLEANROOM_EXTERNAL_COUNSEL_STATUS = "PENDING_EXTERNAL_IP_COUNSEL"` 原样保留、零篡改。
- **待 Owner 执行的远端归档命令**（严禁代理代执行）：`gh repo archive Smith-106/niko-buddy-clean --yes`。
