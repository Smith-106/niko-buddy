# Security Policy

## 支持版本

| 版本 | 支持状态 |
|------|----------|
| `2.41.x` | 支持安全修复 |
| `< 2.41.0` | 不再维护，建议升级至当前主干版本 |

## 安全架构边界

- **本地优先数据模型**：书稿、角色档案与索引默认存储在本地项目目录（`.novel/`、`wiki/`）及本地向量/全文索引（LanceDB / SQLite FTS5）。
- **凭据与密钥隔离**：API Key 与同步目标凭据通过 OS Keyring（`secret_store`）保存，配置文件仅记录非敏感引用（`credential_ref`），禁止明文落盘回退。
- **文件系统作用域**：Tauri 后端文件命令通过 `FsScope`、扩展名白名单与路径越界校验限制读写范围，禁止对 `.novel/status.json` 执行非原子写入。
- **MCP 外部控制与审计**：仅监听回环地址或经登记校验的 `stdio` 四元组（SHA-256），强制 Bearer Token 鉴权、`trustedRoots` 受控白名单及 `stdio-audit-guard` 出口脱敏审计。
- **RAG 提示注入防线**：`prompt-injection-auditor` 与上下文防火墙在机械层对检索片段与外部输入执行零 LLM 规则扫描。

## 漏洞报告方式

请勿直接在公开 Issue 中披露未修复的安全漏洞或可利用的本地/MCP 攻击载荷。

请通过以下受控渠道私下反馈（附上受影响版本、最小复现步骤与预期安全边界偏离说明）：

- 在 GitHub 仓库 `Smith-106/niko-buddy` 提交 **Private Vulnerability Report**（Security → Advisories → Report a vulnerability）；
- 若仅可联系维护者，请在反馈中附最小脱敏复现信息，切勿包含真实 API Key、个人书稿原文或本地密钥文件。
