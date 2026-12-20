---
title: 本地构建
description: 从源码构建桌面版与发布版
---

# 本地构建

## 前置依赖

- **Node.js** 23.6+
- **Rust** (stable)
- [Tauri 2 开发环境](https://v2.tauri.app/start/prerequisites/)

## 开发命令

```bash
# 安装前端依赖
npm install

# 启动开发环境（前端 + Tauri 桌面窗口）
npm run tauri dev

# 仅启动前端开发服务器
npm run dev

# 类型检查（全量）
npm run typecheck:force

# 编码内环快速检查（typecheck + lint + consistency，视机器缓存约 30–90s）
npm run verify:fast

# ESLint（--max-warnings=0，含 unused disable-directive 检查）与模块边界校验
npm run lint

# 项目健康体检与治理/生成物校验
npm run doctor
npm run gen:check
npm run eval:gov:gate

# Rust Clippy 严格检查
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings

# 构建桌面便携版
npm run build:portable

# 构建 GitHub 发布版（含签名与 latest.json）
npm run build:github-release
```

## 构建产物

| 命令 | 产物 | 用途 |
|------|------|------|
| `npm run build:portable` | `release-portable/`（可选 `--zip` 打出整目录 `.zip`） | 便携版（含 `pdfium.dll` 与 `skills/`），免安装 |
| `npm run build:github-release` | `release-github/` 下全套资产 | GitHub Release 上传 |

GitHub Release 签名发布矩阵（以 `.github/workflows/build.yml` 与 `RELEASING.md` 为准）覆盖三端产物：

- **Windows x64**：`niko-buddy_<version>_windows_X64.exe`（NSIS 安装包 + `.sig`）与 `niko-buddy_<version>_windows_X64_portable.zip`（便携版，含 `niko-buddy.exe`、`pdfium/pdfium.dll`、`skills/`）
- **macOS Apple Silicon (arm64)**：`niko-buddy_<version>_macOS_AppleSilicon.dmg` 与 `.app.tar.gz`（含 `.sig` 更新签名；Intel Mac 可通过源码自建）
- **Linux x64**：`.AppImage`（含 `.sig`）与 `.deb` 安装包
- **统一发布元数据**：合并三端平台的 `latest.json`（Tauri Updater 更新清单）、`SHA256SUMS.txt` 与 CycloneDX SBOM（`sbom.cdx.json`）

（历史 `v2.48.2` 及更早公开标签仅含 Windows 安装包，三端签名产物自后续带签名密钥的 tag 发布起正式随 Release 上线；资产命名以 `RELEASING.md` 的「资产命名（唯一规范）」为准，禁止 `QMaiWrite_*` / `Niko.Buddy_*` 前缀。）

## 签名密钥

GitHub 发布版构建需要 Tauri 签名私钥，默认路径 `~/.tauri/qmai-updater.key`（唯一回退定义在 `scripts/prepare-github-release.mjs`，P2-3 起双写清偿）。也可通过环境变量 `TAURI_SIGNING_PRIVATE_KEY_PATH` 与 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` 指定。

构建脚本 `build:portable` / `build:github-release` 由 `scripts/build-release-env.mjs` 编排（P2-3：原 package.json 内联 PowerShell 块已下沉 Node 侧，退出码经 spawnSync 传播）。

## 代码规范

- 前端代码使用 TypeScript 严格模式
- Commit Message 遵循 [Conventional Commits](https://www.conventionalcommits.org/) 规范
- 新功能在 `src/lib/novel/` 中集中实现，避免散落到无关模块
- Rust 代码遵循 `cargo fmt` 和 `cargo clippy` 标准

## 项目结构

```
Niko Buddy/
├── src/                  # 前端源码（components / lib / stores / i18n / commands）
├── src-tauri/            # Rust 后端
├── skills/               # 角色 SKILL 数据（运行时资源）
├── extension/            # 浏览器剪藏扩展
├── scripts/              # 构建与发布脚本
├── docs-site/             # 本文档站源码（Astro + Starlight）
├── .github/workflows/    # CI/CD 工作流
├── CONTRIBUTING.md       # 贡献者指南与门禁清单
├── SECURITY.md           # 安全边界与漏洞报告政策
├── package.json
└── vite.config.ts
```
