/**
 * 网页抓取安全 IPC wrapper（read-web-page → Rust safe_fetch_web_page）。
 *
 * 遵循 `src/commands/exemplar.ts` 既定边界：业务层经此 wrapper 调用 Tauri
 * `invoke("safe_fetch_web_page", ...)`，不在 `src/lib/**` 直接散落裸 `invoke`。
 */
import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"

/** Rust `commands::web_fetch::SafeWebPageResponse` 响应结构。 */
export interface SafeWebPageResponse {
  status: number
  finalUrl: string
  contentType: string
  body: string
}

/**
 * 经 Rust `safe_fetch_web_page` 安全通道抓取公网网页（具备 SSRF / 重解析 / 重定向校验）。
 */
export async function safeFetchWebPageViaRust(
  url: string,
  maxRedirects: number,
): Promise<SafeWebPageResponse> {
  return invokeTyped("safe_fetch_web_page", { url, maxRedirects })
}
