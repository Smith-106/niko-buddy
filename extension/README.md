# Niko Buddy Web Clipper Extension（`extension/`）

该目录保存 Chromium Manifest V3 网页剪藏扩展（`Niko Buddy Web Clipper`，`0.1.0`），基于 `Readability.js` 与 `Turndown.js` 提取网页正文并转换为 Markdown。

## 已完成的加固项（ADR-005 `DEC-R4` 回流）

- **补齐扩展图标**：新增 `extension/icons/icon16.png`、`icon48.png`、`icon128.png`，修复此前 `manifest.json` 指向缺失根目录图标的问题。
- **MV3 安全加固**：在 `manifest.json` 显式配置 `content_security_policy`（`script-src 'self'; object-src 'self'`），权限收紧至 `activeTab`、`scripting` 与本地回环 `http://127.0.0.1:19827/*`。
- **零 `innerHTML` 渲染与正文提取增强**：`popup.html` / `popup.js` 全面改用 `createElement` + `textContent` 安全 DOM 渲染（消除原 `innerHTML` 注入隐患），增强 GitHub 风格 Markdown 表格转换、微小跟踪像素过滤与噪声 DOM 清理，并在离线状态下保持本地正文预览。

## 当前状态

- **可选原型扩展（默认未开启桌面桥接）**：`Niko Buddy` 桌面端当前默认未开启本地 HTTP 剪藏桥接端口 `http://127.0.0.1:19827`（`/status`、`/projects`、`/project`、`/clip`），扩展可离线加载并完成网页 Markdown 预览，暂未纳入桌面端自动安装包或扩展商店发布。
