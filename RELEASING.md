# RELEASING — Niko Buddy 发布规范

> 生态建设 P0（2026-08-29 三模型共识 ecoA）。目标：消除单日灌版噪音、统一资产命名、恢复用户信任。

## 版本策略（语义化）

> 本项目以 minor 承载破坏性/架构级变更（2.x 不升 major），与严格 SemVer 的 major 语义有意偏离。

| 变更类型 | 版本位 | 示例 |
|---|---|---|
| 破坏性变更 / 架构级 | minor | 2.8.0 |
| 新功能（向后兼容） | minor | 2.8.0 |
| 修复 / 小改进 | patch | 2.7.5 |

- 版本号 11 处单一真源一致（由 `npm run consistency` 自动校验）：`package.json` / `package-lock.json`（顶层 `version` 与 `packages[""].version`） / `src-tauri/Cargo.toml` / `src-tauri/tauri.conf.json` / `src/lib/changelog.ts` / `CHANGELOG.md` / `README.md` / `docs-site/src/content/docs/download.md` / `docs-site/README.md` / `CLAUDE.md` / `CONTRIBUTING.md`。
- **单写者红线（P0-2f）与 commit 纪律（P0-2g）**：如父级工作区存在可选 `../.workflow/PARALLEL-PACT.md`，版本号/CHANGELOG/generated 写入权限与 commit 拆分规则以其地盘表「单写者红线」+ P16 为准（独立单仓检出可跳过）。
- **禁止跳号**：每个 tag 必须对应一次真实构建；构建失败不发布、不移动或删除已公开的 tag。

## 发布节奏

- **stable：每周 ≤1 个**。候选版一律走 `prerelease` 标记（内测渠道），验证通过后再提升为 stable。
- **节奏硬检已机械检查化**：`npm run release:cadence`（`scripts/check-release-cadence.mjs`）审 Latest（或 `--tag` 指定版本），自 `v2.48.0` 起启用完整 SemVer 分级节奏策略（配置真源：`release-cadence-exemptions.json`）：
  - `major` / `minor` 与 `patch` 统计口径剥离（`minorCountExcludesPatch=true`），执行：**同日重复 = 0**（`same-day-duplicate`）、**同 ISO 周 ≤ 2**（`minorWeeklyLimit=2`）、**滚动 30 天 ≤ 12**（`minorThirtyDayLimit=12`）、**同日总 stable ≤ 2**（`same-day-total-stable`）；
  - `patch` 补丁修复走受控快速通道（`patchFastTrack=true`），受三级节流硬约束：**单日 ≤ 2**（`same-day-patch`）、**72 小时 ≤ 4**（`seventy-two-hour-patch`）、**30 天 ≤ 8**（`thirty-day-patch`），且**同日总 stable ≤ 2**（`same-day-total-stable`）；
  - **历史豁免冻结棘轮**：`release-cadence-exemptions.json` 中 `<= v2.47.1` 的 41 条历史豁免作为只读审计档案冻结（`frozenHistoricalExemptionCount=41`，`freezeExemptionsFrom="v2.48.0"`），`v2.48.0+` 禁止新增豁免膨胀，违规即 fail-closed 退出非 0。
- **fix-forward 豁免（2026-09-07 第二轮 9 票共识，decision-record-20260907b 决策 3）**：资产补齐/断链修复类补救性发布（如 v2.7.9 补 v2.7.8 的 0 资产缺口）可豁免「每周 ≤1」与「近 30 天 ≤4」硬检，条件：① 发布目的为修复更新链路（notes-only 资产补齐/错版本资产处置）；② 用户明确批准（含渠道=stable 决策记录）；③ 发布后承诺窗口内（至 10/2）不再发 stable；④ 豁免登记写入 release body。豁免不改变「同日重复 tag = 0」与「主干校验」硬检。
- 同日重复 tag 已纳入上述 `npm run release:cadence` 机械硬检（强制 `same-day-duplicate = 0`，重复 tag 一律拒绝；候选版如需走 `prerelease`，由发布者手动加 `--prerelease` 标记）。
- 发布前检查：
  - **typecheck 唯一口径（硬检，68 号 P1-9）**：`npm run typecheck:force`（与 `npm run typecheck` 等价，`tsc --build --force --pretty`）必须 0 错误；**禁止裸 `npx tsc --noEmit`**——根 tsconfig `files:[]` 纯 references 结构下为空操作假阴性（66 号 §3 实锤）。typecheck 红主干禁止发版（v2.7.5/2.7.7/2.7.8 门失败仍发布先例不得重演）。
  - `npm run lint`（硬检，= `eslint . --max-warnings=0 && node scripts/check-boundaries.mjs`；eslint 0 error，0 warning）
  - `npm run test:mocks` 全绿（与 CI `.github/workflows/checks.yml` 同口径：character-aura lint + vitest mock 套件，排除 real-llm/bench）+ 真机冒烟（安装/更新/重启）。

## 资产命名（唯一规范）

```
niko-buddy_<version>_windows_X64.exe
niko-buddy_<version>_windows_X64.exe.sig
niko-buddy_<version>_windows_X64_portable.zip
latest.json
SHA256SUMS.txt
niko-buddy_<version>_sbom.cdx.json
```

- **禁止 QMaiWrite_* / Niko.Buddy_* 前缀**（历史残留清理脚本已归档至 `scripts/archive/cleanup-release-assets.mjs`）。
- 签名：`.sig` 必须与资产一一对应；latest.json 内嵌 signature 与文件名一致。

## Release 标题与正文

- 标题：`Niko Buddy v<version>`（统一格式，禁止裸版本号/描述混用）。
- 正文：用户可读 changelog（新功能 / 修复 / 下载链接），技术细节移入附录。

## 平台覆盖与供应链安全

- **Windows x64 单平台发布矩阵**：`.github/workflows/build.yml` 专注交付 `windows-x64`（NSIS 安装包 + `.sig` + 整目录 `portable.zip`），不发布 macOS / Linux 资产；由 `scripts/merge-release-manifests.mjs` 汇总 `latest.json` 与 `SHA256SUMS.txt`，并由 `scripts/verify-windows-release-assets.mjs` 校验资产完整性与签名一致性。
- **Windows Authenticode 签名（阶段性未签名开源发行 + 一键复锁）**：当前阶段官方发行接受未附带商业 PE Authenticode 签名的纯 Windows x64 开源模式——未配置证书凭据时跳过 PE Authenticode 签名并在发布说明中自动追加 SmartScreen 与校验提示，同时**继续强制保留** Tauri minisign Ed25519 `.exe.sig` 更新签名、PDFium SHA-256、CycloneDX 1.5 SBOM、`SHA256SUMS.txt` 与 SLSA 构建溯源证明；如需重新启用严格 fail-closed 强签门禁，在仓库/环境 Actions Variables 设置 `REQUIRE_AUTHENTICODE=true`（或 `ALLOW_UNSIGNED_AUTHENTICODE=false`）即可立即复锁。一旦配置 PFX 证书或 Azure Trusted Signing OIDC（`azure/login` 40 位 SHA 锁定 + `Microsoft.Trusted.Signing.Client` `1.0.95` `.nupkg`/`Azure.CodeSigning.Dlib.dll` 强制 SHA-256 摘要校验与 `CN=Microsoft Corporation` 精确验签），Windows 签名通过 `bundle.windows.signCommand`（`scripts/sign-windows-binary.mjs`）自动激活，默认采用 HTTPS RFC 3161 时间戳服务，确保 `niko-buddy.exe` 与 NSIS 安装包在 Tauri 计算 `.exe.sig` minisign 更新签名**之前**完成 SHA-256 Authenticode 签名并执行 `/pa /v` 校验。签名作业隔离权限与环境：`build-windows` 独占 `windows-release-signing` 环境与 `id-token: write`。
- **PDFium 校验、SLSA 构建溯源与 CycloneDX 1.5 SBOM**：全部工作流均锁定 PDFium（`chromium/8206`）并调用 `scripts/verify-pdfium-archive.mjs` 校验 tar 归档或仓库内 `src-tauri/pdfium/pdfium.dll` SHA-256 摘要；`stage-release-draft` 调用 `scripts/gen-sbom.mjs` 生成含完整依赖图、100% Cargo/npm SPDX 许可证覆盖与 PDFium 标准哈希的 CycloneDX 1.5 SBOM（`niko-buddy_<version>_sbom.cdx.json`）、覆盖含 `latest.json` 在内全部发布资产的精确 `SHA256SUMS.txt`（零多余条目），并通过 `actions/attest-build-provenance`（40 位 SHA 锁定）签发覆盖 `latest.json` 与全部安装包的 SLSA 构建溯源证明。
- **生产发布二进制冒烟校验**：Windows 发布构建完成后执行 `npm run test:desktop-smoke:release`（`scripts/tauri-desktop-smoke.mjs --release-production --skip-build`），机械验证：① 生产二进制零 `mcp-bridge` / `mcp-test-cap` / `com.niko-buddy.smoke-test` 测试符号；② 隔离沙箱真机启动无崩溃/无 panic；③ 本地 `9223` 测试桥端口保持关闭。
- 每个活跃平台目标资产齐全才发布；若单平台临时受阻须在正文明确标注原因。

## 草稿晋升

- 手动触发（`workflow_dispatch`）走独立的 `build-unsigned` job，仅上传未签名的 Windows 安装包。该 job 不进入签名环境，不使用正式 updater 私钥，也不创建发布草稿。
- 只有 `Smith-106/niko-buddy` 的 tag push 通过同提交 CI、`v<version>` 匹配及 `master` 祖先校验后才使用正式 updater 私钥。`build-windows` 独占绑定 `windows-release-signing` 环境（持 `id-token: write`、Windows Authenticode 凭据与 updater 密钥 `WINDOWS_RELEASE_TAURI_KEY` / `WINDOWS_RELEASE_TAURI_PASSWORD`）；不要将这些密钥设为仓库级或组织级 secrets。
- 签名环境只允许 `v*` tag，配置独立审批并阻止自审；tag 规则仅允许发布维护者创建、禁止更新或删除。首发前须单独核实这些保护，迁走旧仓库级签名密钥，并确认已获准的提交绑定同一次 CI 与草稿。源码声明不代表远端配置已生效。
- 旧 tag 跑旧 workflow——历史 tag 上的旧流水线无法被当前代码约束，晋升前须按本文件重新核验：远端 tag 剥皮 SHA 精确匹配、草稿四资产 sha256/digest 与签名校验复跑、同 commit CI 绿、release cadence 通过，之后才走外部授权晋升。
- 核验任何一环存疑即不晋升，保留旧 Latest。草稿创建后若核验失败，保持未公开，交由维护者人工检查，不自动清理。
- 草稿节奏检查使用 `npm run release:cadence -- --tag vX.Y.Z --draft-promotion`，相当于以运行时刻模拟晋升；使用鉴权发布 API 按 release ID 读取草稿资产并检查上传状态和摘要元数据；该检查不会发布，也不替代签名、SHA 实值、远端绑定与同提交 CI 核验。

## 发布后检查清单

1. `gh release view v<version>` — 标题/资产/签名齐全
2. latest.json 指向最新版本且签名匹配
3. 本机 updater 检测到新版本（真机验证）
4. 历史 release 无 QMaiWrite_* 残留（`gh release list` 抽查）
5. **节奏审计（硬检，65 号共识 G5 + 2026-12-21 SemVer 分级修订）**：`npm run release:cadence`（机械检查：自 `v2.48.0` 起 Minor/Major 剥离 patch 后同 ISO 周 ≤ 2、滚动 30 天 ≤ 12、同日重复 = 0、同日总 stable ≤ 2；Patch 单日 ≤ 2、72h ≤ 4、30 天 ≤ 8、同日总 stable ≤ 2；Latest 资产齐全、tag 已回流主干）；脚本 exit ≠ 0 则本次发布作废重排期，历史违规只看 INFO 不重复计罚
6. **主干校验（硬检，65 号共识 G5）**：`git merge-base --is-ancestor <tag> smith/master` 必须为真（tag 不得悬在 side 分支）；不通过则先完成 master 回流再确认

## 发布后紧急回滚 SOP（D9.4）

当已公开的 Latest 版本出现严重回归时，遵循「不移动/不删除已公开 tag」原则，通过重钉 GitHub `Latest` 立即将客户端更新端点（`/releases/latest/download/latest.json`）切回最近一个健康稳定版：

> **回滚边界与 fix-forward 要求（#200.12）**：因 `tauri-plugin-updater` 默认关闭 `allowDowngrades`（仅接受 `remote > current`），重钉 `Latest` **仅用于止血尚未升级到故障版的客户端**；已经升级至故障版的客户端自动检查仍会显示「已是最新版本」，**不会自动降级**。对已升级受影响用户，必须尽快发布更高版本号的 **fix-forward** 修复版（或引导手动下载旧版安装包覆盖）。

1. **只读演练（默认 `--dry-run`）**：校验目标健康版本存在、非草稿、非预发布且携带完整 `latest.json` 与签名资产，预览待执行命令：
   ```bash
   node scripts/rollback-release.mjs --target-tag v<good-version> --broken-tag v<bad-version>
   ```
2. **执行回滚**：经人工确认演练输出无误后追加 `--execute`，将故障版降级为 `prerelease`（`--latest=false`）并将目标健康版重新标记为 `Latest`：
   ```bash
   node scripts/rollback-release.mjs --target-tag v<good-version> --broken-tag v<bad-version> --execute
   ```
3. **回滚后核验**：运行 `gh release view --json tagName,isLatest` 与 `curl -fsSL https://github.com/Smith-106/niko-buddy/releases/latest/download/latest.json` 确认版本指针与签名已生效，随后走标准 fix-forward 流程发布修复版本。
