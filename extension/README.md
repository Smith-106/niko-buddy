# Niko Buddy Web Clipper Extension（`extension/`）

Chromium Manifest V3 网页剪藏扩展（`Niko Buddy Web Clipper`，`0.2.0`），基于 `Readability.js` 与 `Turndown.js` 提取网页正文为干净 Markdown，并通过 **Bearer Token 鉴权 + 仅本机 `127.0.0.1` 回环接口**安全写入 Niko Buddy 项目的 `sources/clipped/` 目录。

## 快速配对与使用步骤

1. **在浏览器加载扩展**：
   - 打开 Chrome / Edge 扩展管理页（`chrome://extensions` 或 `edge://extensions`），开启右上角「开发者模式」。
   - 点击「加载已解压的扩展程序」，选择本仓库中的 `extension/` 目录。
2. **在 Niko Buddy 开启本地服务并登记扩展 ID**：
   - 打开 Niko Buddy 桌面端，进入「设置 → 外部控制（MCP）」。
   - 开启本地回环服务（默认端口 `45871`），确保目标小说项目已打开或已加入「受信任工作区」。
   - 在 **Web Clipper** 区域复制**专属 Clipper Token**（注意：**不要**复制全权 MCP Bearer Token，`/clipper/*` 端点仅接受独立的 Web Clipper 令牌）。
   - 将浏览器扩展弹窗中显示的 **当前扩展 ID**（`chrome.runtime.id`，可在弹窗配对面板一键复制）加入桌面端「Web Clipper 扩展 ID 白名单」（白名单为空时所有剪藏请求均会返回 `HTTP 403`）。
3. **在扩展弹窗完成配对**：
   - 点击浏览器工具栏的 Niko Buddy Web Clipper 图标。
   - 填写本机端口（默认 `45871`）与 **专属 Web Clipper Token**，点击「保存并测试连接」（配置持久化于 `chrome.storage.local`）。
   - 若出现 `HTTP 403`，点击配对面板中的「复制 ID」并将其添加至 Niko Buddy 桌面端白名单后重试。
   - 连接成功后选择目标项目、确认标题与 Markdown 预览，点击「投递到 Niko Buddy」，即可写入 `<项目根目录>/sources/clipped/<时间戳>-<标题>.md`（带规范 YAML frontmatter）。

## 安全架构与特性

- **零未鉴权端口与权限隔离**：不开放独立的未鉴权监听端口，复用 Niko Buddy 本地回环 HTTP 服务（仅绑定 `127.0.0.1`），但强制使用与 MCP 全权令牌分离的**专属 Web Clipper Token**（常量时间校验）及 **Extension ID Origin 白名单**（`/clipper/status`、`/clipper/projects`、`/clipper/clip`）。
- **严格写入边界**：
  - 仅允许写入当前已登记或受信任的合法项目目录（经 `fs_scope::validate_project_root`、`fs_scope::assert_path` 与防符号链接/重解析点校验）。
  - 写入目标固定锁定于 `<项目根目录>/sources/clipped/`，文件名强制清洗（零 `..` / `/` / `\` / 控制字符 / Windows 保留设备名），单次请求体严格限制 `<= 2 MiB`。
- **MV3 安全加固**：
  - `manifest.json` 显式启用 `content_security_policy`（`script-src 'self'; object-src 'self'`），权限收敛至 `activeTab`、`scripting`、`storage` 与 `http://127.0.0.1/*`。
  - 弹窗全面采用 `createElement` + `textContent` 安全 DOM 渲染（零 `innerHTML`）。
- **体验增强**：支持中/英文双语切换（自动记忆）、自动跟随系统浅色/暗色主题（`prefers-color-scheme: dark`）、GitHub 风格 Markdown 表格转换、跟踪像素过滤与离线正文预览。
