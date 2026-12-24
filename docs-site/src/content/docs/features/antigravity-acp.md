---
title: Antigravity ACP
description: 基于标准 stdio JSON-RPC 的 Antigravity Agent Client Protocol 多角色槽位接入
---

# 🔌 Antigravity ACP 协同（`agy acp`）

Niko Buddy 通过官方 Antigravity Agent Client Protocol（ACP v1）在本地以未修改的 `agy acp` 子进程方式连接外部代理，全程采用诚实 `clientInfo`（`niko-buddy`）、人工逐项权限审批与显式角色槽位隔离。

## 三角色槽位与 MCP 配置档位

| 维度 | 取值 | 说明 |
|------|------|------|
| 角色槽位（`ACP_ROLE_SLOTS`） | `writer` / `reviewer` / `architect` | 默认槽位为 `writer`，按槽位隔离会话、配置项与权限提示队列 |
| 工具配置档（`MCP_TOOL_PROFILES`） | `writer-sub` / `reviewer` / `architect` / `full-legacy` | 创建/加载会话时按需绑定本地写作 MCP 服务（105 项工具按档裁剪，支持 `?compact=1` 紧凑首屏曝光与 `tools.describe` / `tools.invoke` 懒加载发现） |
| 事件总线主题 | `antigravity-acp:event` | 向前端推送消息块、思考流块、工具调用状态与权限审批请求 |

## 11 项注册 Tauri IPC 命令

| 命令 | 关键参数 | 用途 |
|------|----------|------|
| `antigravity_acp_status` | 无 | 读取各槽位连接状态、活动槽位与当前 MCP 绑定快照 |
| `antigravity_acp_connect` | `cwd?`, `enableHttpMcp?`, `slot?` | 启动并初始化指定槽位的 `agy acp` 连接与逻辑重连配置 |
| `antigravity_acp_disconnect` | `slot?` | 断开单个槽位或全部已连接槽位 |
| `antigravity_acp_authenticate` | `methodId`, `slot?` | 执行 ACP 支持的认证方式校验 |
| `antigravity_acp_new_session` | `cwd`, `attachLocalMcp?`, `mcpProfile?`, `slot?` | 校验工作目录安全性并新建写作/审阅/架构会话 |
| `antigravity_acp_load_session` | `sessionId`, `cwd`, `attachLocalMcp?`, `mcpProfile?`, `slot?` | 恢复既有 ACP 会话上下文 |
| `antigravity_acp_prompt` | `sessionId`, `text`, `contextTitle?`, `contextText?`, `slot?` | 发送创作指令或附带章节参考上下文发起回合流式生成 |
| `antigravity_acp_cancel` | `sessionId`, `slot?` | 取消指定会话的进行中回合与待审批权限请求 |
| `antigravity_acp_set_config_option` | `sessionId`, `configId`, `value`, `slot?` | 动态切换远端模型或思考深度等 `configOptions` 选项 |
| `antigravity_acp_respond_permission` | `requestId`, `optionId` | 回传用户在权限弹窗中选择的一次性/持久授权选项 |
| `antigravity_acp_switch_slot` | `slot` | 切换前端当前激活的角色槽位 |

## 配套 Writer 插件管理命令

前端客户端 `src/lib/antigravity-acp-client.ts` 同时封装了 3 项项目级写作插件状态与同步命令：

- `writer_plugin_status`（读取独立插件、项目同步与全局启用状态）
- `writer_plugin_sync_project`（按需同步声明式插件资产至小说项目目录）
- `writer_plugin_install_global`（安装或切换全局声明式 Writer 插件）
