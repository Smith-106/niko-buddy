# RELEASING — Niko Buddy 发布规范

> 生态建设 P0（2026-08-29 三模型共识 ecoA）。目标：消除单日灌版噪音、统一资产命名、恢复用户信任。

## 版本策略（语义化）

> 本项目以 minor 承载破坏性/架构级变更（2.x 不升 major），与严格 SemVer 的 major 语义有意偏离。

| 变更类型 | 版本位 | 示例 |
|---|---|---|
| 破坏性变更 / 架构级 | minor | 2.8.0 |
| 新功能（向后兼容） | minor | 2.8.0 |
| 修复 / 小改进 | patch | 2.7.5 |

- 版本号 10 处单一真源一致（由 `npm run consistency` 自动校验）：`package.json` / `src-tauri/Cargo.toml` / `src-tauri/tauri.conf.json` / `src/lib/changelog.ts` / `CHANGELOG.md` / `README.md` / `docs-site/src/content/docs/download.md` / `docs-site/README.md` / `CLAUDE.md` / `CONTRIBUTING.md`。
- **单写者红线（P0-2f）与 commit 纪律（P0-2g）**：如父级工作区存在可选 `../.workflow/PARALLEL-PACT.md`，版本号/CHANGELOG/generated 写入权限与 commit 拆分规则以其地盘表「单写者红线」+ P16 为准（独立单仓检出可跳过）。
- **禁止跳号**：每个 tag 必须对应一次真实构建；构建失败不发布、不移动或删除已公开的 tag。

## 发布节奏

- **stable：每周 ≤1 个**。候选版一律走 `prerelease` 标记（内测渠道），验证通过后再提升为 stable。
- **节奏硬检已机械检查化**：`npm run release:cadence`（`scripts/check-release-cadence.mjs`）审 Latest（或 `--tag` 指定版本），自 `v2.48.0` 起启用 SemVer 分级节奏策略：
  - `major` / `minor` 严格执行 ISO 周 stable ≤ 1、同日重复 = 0、近 30 天 ≤ 4；
  - `patch` 补丁修复走受控快速通道（`patchFastTrack=true`），受三级节流硬约束：**单日 ≤ 2**（`same-day-patch`）、**72 小时 ≤ 4**（`seventy-two-hour-patch`）、**30 天 ≤ 8**（`thirty-day-patch`）；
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
niko-buddy_<version>_macOS_AppleSilicon.dmg / .app.tar.gz
niko-buddy_<version>_linux_X64.AppImage / .deb
latest.json
```

- **禁止 QMaiWrite_* / Niko.Buddy_* 前缀**（历史残留清理脚本已归档至 `scripts/archive/cleanup-release-assets.mjs`）。
- 签名：`.sig` 必须与资产一一对应；latest.json 内嵌 signature 与文件名一致。

## Release 标题与正文

- 标题：`Niko Buddy v<version>`（统一格式，禁止裸版本号/描述混用）。
- 正文：用户可读 changelog（新功能 / 修复 / 下载链接），技术细节移入附录。

## 平台覆盖与供应链安全

- **跨平台发布矩阵**：`.github/workflows/build.yml` 覆盖 `windows-x64`（NSIS 安装包 + `.sig` + 整目录 `portable.zip`）、`macos-arm64`（`.dmg` + 签名 `.app.tar.gz` + `.sig`）与 `linux-x64`（`.AppImage` / `.deb` + `.sig`），由 `scripts/merge-release-manifests.mjs` 合并多平台 `latest.json` 更新清单，并由 `scripts/verify-windows-release-assets.mjs` 校验资产完整性与签名一致性。
- **Windows Authenticode & macOS Developer ID 签名（稳定标签 fail-closed）**：稳定版标签（非预发布）默认强制签名，未配置时 fail-closed 拒绝发版（除非显式设置 `ALLOW_UNSIGNED_AUTHENTICODE=true` / `ALLOW_UNSIGNED_APPLE=true`）。Windows 签名通过 `bundle.windows.signCommand`（`scripts/sign-windows-binary.mjs`）支持 PFX 证书与 Azure Trusted Signing OIDC（`azure/login` 40 位 SHA 锁定 + `Microsoft.Trusted.Signing.Client` `1.0.95` `.nupkg`/`Azure.CodeSigning.Dlib.dll` 强制 SHA-256 摘要校验与 `CN=Microsoft Corporation` 精确验签）双后端，均默认采用 HTTPS RFC 3161 时间戳服务，确保 `niko-buddy.exe` 与 NSIS 安装包在 Tauri 计算 `.exe.sig` minisign 更新签名**之前**完成 SHA-256 Authenticode 签名并执行 `/pa /v` 校验；macOS 签名/公证覆盖 `.app` 与 `.dmg`（显式 `codesign` + `notarytool submit --wait` + `stapler staple` + `codesign --verify` + `stapler validate`）。跨平台作业按 OS 隔离权限与环境：仅 Windows 签名作业持有 `windows-release-signing` 环境与 `id-token: write`，macOS/Linux 仅获 `contents: read`。
- **PDFium 校验、SLSA 构建溯源与 CycloneDX 1.5 SBOM**：全部工作流均锁定 PDFium（`chromium/8206`）并调用 `scripts/verify-pdfium-archive.mjs` 校验 tar 归档或仓库内 `src-tauri/pdfium/pdfium.dll` SHA-256 摘要；`stage-release-draft` 调用 `scripts/gen-sbom.mjs` 生成含完整依赖图、100% Cargo/npm SPDX 许可证覆盖与 PDFium 标准哈希的 CycloneDX 1.5 SBOM（`niko-buddy_<version>_sbom.cdx.json`）、覆盖含 `latest.json` 在内全部发布资产的精确 `SHA256SUMS.txt`（零多余条目），并通过 `actions/attest-build-provenance`（40 位 SHA 锁定）签发覆盖 `latest.json` 与全部安装包的 SLSA 构建溯源证明。
- **生产发布二进制冒烟校验**：Windows 发布构建完成后执行 `npm run test:desktop-smoke:release`（`scripts/tauri-desktop-smoke.mjs --release-production --skip-build`），机械验证：① 生产二进制零 `mcp-bridge` / `mcp-test-cap` / `com.niko-buddy.smoke-test` 测试符号；② 隔离沙箱真机启动无崩溃/无 panic；③ 本地 `9223` 测试桥端口保持关闭。
- 每个活跃平台目标资产齐全才发布；若单平台临时受阻须在正文明确标注原因。

## 草稿晋升

- 手动触发（`workflow_dispatch`）走独立的 `build-unsigned` job，仅上传未签名的 Windows 安装包。该 job 不进入签名环境，不使用正式 updater 私钥，也不创建发布草稿。
- 只有 `Smith-106/niko-buddy` 的 tag push 通过同提交 CI、`v<version>` 匹配及 `master` 祖先校验后才使用正式 updater 私钥。签名作业按 OS 严格隔离环境：`build-windows` 绑定 `windows-release-signing`（持 `id-token: write` 与 Windows Authenticode 凭据），`build-unix` 矩阵按平台分别绑定 `macos-release-signing` / `linux-release-signing`（仅持 `contents: read`），各自仅读取本平台签名密钥与 updater 密钥（`WINDOWS_RELEASE_TAURI_KEY` / `WINDOWS_RELEASE_TAURI_PASSWORD`）；不要将这些密钥设为仓库级或组织级 secrets。
- 签名环境只允许 `v*` tag，配置独立审批并阻止自审；tag 规则仅允许发布维护者创建、禁止更新或删除。首发前须单独核实这些保护，迁走旧仓库级签名密钥，并确认已获准的提交绑定同一次 CI 与草稿。源码声明不代表远端配置已生效。
- 旧 tag 跑旧 workflow——历史 tag 上的旧流水线无法被当前代码约束，晋升前须按本文件重新核验：远端 tag 剥皮 SHA 精确匹配、草稿四资产 sha256/digest 与签名校验复跑、同 commit CI 绿、release cadence 通过，之后才走外部授权晋升。
- 核验任何一环存疑即不晋升，保留旧 Latest。草稿创建后若核验失败，保持未公开，交由维护者人工检查，不自动清理。
- 草稿节奏检查使用 `npm run release:cadence -- --tag vX.Y.Z --draft-promotion`，相当于以运行时刻模拟晋升；使用鉴权发布 API 按 release ID 读取草稿资产并检查上传状态和摘要元数据；该检查不会发布，也不替代签名、SHA 实值、远端绑定与同提交 CI 核验。

## 发布后检查清单

1. `gh release view v<version>` — 标题/资产/签名齐全
2. latest.json 指向最新版本且签名匹配
3. 本机 updater 检测到新版本（真机验证）
4. 历史 release 无 QMaiWrite_* 残留（`gh release list` 抽查）
5. **节奏审计（硬检，65 号共识 G5）**：`npm run release:cadence`（机械检查：同周 stable ≤1、同日重复 tag = 0、近 30 天 stable ≤4、Latest 资产齐全、tag 已回流主干）；脚本 exit ≠ 0 则本次发布作废重排期，历史违规只看 INFO 不重复计罚
6. **主干校验（硬检，65 号共识 G5）**：`git merge-base --is-ancestor <tag> smith/master` 必须为真（tag 不得悬在 side 分支）；不通过则先完成 master 回流再确认

## 发布后紧急回滚 SOP（D9.4）

当已公开的 Latest 版本出现严重回归时，遵循「不移动/不删除已公开 tag」原则，通过重钉 GitHub `Latest` 立即将客户端更新端点（`/releases/latest/download/latest.json`）切回最近一个健康稳定版：

1. **只读演练（默认 `--dry-run`）**：校验目标健康版本存在、非草稿、非预发布且携带完整 `latest.json` 与签名资产，预览待执行命令：
   ```bash
   node scripts/rollback-release.mjs --target-tag v<good-version> --broken-tag v<bad-version>
   ```
2. **执行回滚**：经人工确认演练输出无误后追加 `--execute`，将故障版降级为 `prerelease`（`--latest=false`）并将目标健康版重新标记为 `Latest`：
   ```bash
   node scripts/rollback-release.mjs --target-tag v<good-version> --broken-tag v<bad-version> --execute
   ```
3. **回滚后核验**：运行 `gh release view --json tagName,isLatest` 与 `curl -fsSL https://github.com/Smith-106/niko-buddy/releases/latest/download/latest.json` 确认版本指针与签名已生效，随后走标准 fix-forward 流程发布修复版本。
