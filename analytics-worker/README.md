# Niko Buddy Analytics Worker

接收桌面客户端的匿名在线统计（`/open`、`/heartbeat`、`/close`）、用户反馈（`/feedback`）与健康检查（`/health`），存储于 Cloudflare D1 数据库 `qmai-analytics-db`。

## 配置说明

- `wrangler.toml`：`name = "niko-buddy-analytics"`（与客户端默认端点 `https://niko-buddy-analytics.niko-buddy.workers.dev` 对齐）
- 绑定 D1：`database_name = "qmai-analytics-db"`，`database_id = "fc75b68d-c1cc-4f6a-82cf-2cdf69cd2670"`（保持已有实例不变）

### 必需密钥与安全环境变量（通过 `wrangler secret put` 注入）

- `STATS_SECRET`：`/stats` 接口 Bearer 鉴权密钥。
- `DASHBOARD_SECRET` 与 `DASHBOARD_ADMIN_USER`：`/dashboard` 与 `/feedback/delete` 使用 HTTP Basic 鉴权（不再支持 `?key=` Query 传参）；未单独配置 `DASHBOARD_SECRET` 时回退 `STATS_SECRET`，`DASHBOARD_ADMIN_USER` 默认 `admin`。`/feedback/delete` 同时校验同源 `Origin` / `Sec-Fetch-Site` 防御 CSRF。
- `IP_HASH_PEPPER`：客户端 IP HMAC-SHA256 哈希密钥（取代静态盐）；未配置时 fail-closed 写入 `null`，不落盘弱哈希 IP。
- `ALLOWED_ORIGINS`（可选）：逗号分隔的额外 CORS 允许来源，默认仅放行 `tauri://localhost`、`http://tauri.localhost`、`https://tauri.localhost`。

### 边缘限流建议

- Worker 内置的 `TokenBucket` 仅在单个 Isolate 内存中生效（冷启动或跨 PoP 不共享）。
- 生产环境务必在 Cloudflare Dashboard `Security -> WAF -> Rate limiting rules` 为 `/open`、`/heartbeat`、`/close`、`/feedback` 配置边缘限流规则。

## 部署与线上验收命令

### 方式 A：本机一键部署并验收（推荐）

需先完成 Cloudflare CLI 登录或配置 `CLOUDFLARE_API_TOKEN` 环境变量：

```bash
cd analytics-worker
npm ci
npx wrangler login
npm run deploy:verify -- --smoke-feedback
```

仅探测现网端点与凭据状态（不部署）：

```bash
npm run verify:live -- --smoke-feedback
```

> **Windows 代理提示**：若系统环境变量包含 `socks5://` 或 `socks5h://` 代理，`wrangler` 底层 `undici` 会报错 `InvalidArgumentError: Invalid URL protocol`。上述 `deploy:verify` / `verify:live` 脚本会自动在子进程中剥离 SOCKS5 代理变量，保留合法 `http(s)://` 代理。

部署完成后也可直接用 `curl` 执行健康探针验证：

```bash
curl -fsS https://niko-buddy-analytics.niko-buddy.workers.dev/health
```

### 方式 B：通过 GitHub Actions 手动部署（绕开本机代理限制）

1. 在 GitHub 仓库 `Settings -> Secrets and variables -> Actions` 新增 Repository Secret：`CLOUDFLARE_API_TOKEN`（权限需包含 Workers Scripts Edit + D1 Read）。
2. 打开仓库 `Actions -> Deploy Analytics Worker -> Run workflow` 即可云端执行类型检查、部署及现网 `/health` + `/feedback` 冒烟验收。

若需要覆盖桌面客户端测试端点，可在构建前端时设置环境变量 `VITE_ANALYTICS_URL`。
