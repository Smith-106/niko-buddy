import { beforeEach, describe, expect, it } from "vitest"
import worker, {
  __resetRateLimiterForTesting,
  getRateLimiterSize,
  type Env,
} from "./index"
import { TokenBucket, hmacIp, isSameOriginRequest } from "./security"

interface CapturedRun {
  sql: string
  args: unknown[]
}

function createMockDb(options?: { feedbackRows?: Array<Record<string, unknown>> }) {
  const runs: CapturedRun[] = []
  const db = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async run() {
              runs.push({ sql, args })
              return { success: true }
            },
            async first<T>() {
              if (sql.includes("COUNT")) return { count: 1 } as T
              return null
            },
            async all<T>() {
              if (sql.includes("FROM feedback")) {
                return { results: (options?.feedbackRows ?? []) as T[] }
              }
              return { results: [] as T[] }
            },
          }
        },
        async first<T>() {
          if (sql.includes("COUNT")) return { count: 1 } as T
          return null
        },
        async all<T>() {
          if (sql.includes("FROM feedback")) {
            return { results: (options?.feedbackRows ?? []) as T[] }
          }
          return { results: [] as T[] }
        },
      }
    },
  }
  return { db: db as unknown as D1Database, runs }
}

function makeEnv(db: D1Database, overrides?: Partial<Env>): Env {
  return {
    DB: db,
    STATS_SECRET: "stats-secret",
    DASHBOARD_ADMIN_USER: "admin",
    DASHBOARD_SECRET: "dash-secret",
    IP_HASH_PEPPER: "pepper-secret",
    ...overrides,
  }
}

function basicAuthHeader(user: string, pass: string): string {
  return `Basic ${btoa(`${user}:${pass}`)}`
}

describe("analytics-worker security hardening", () => {
  beforeEach(() => {
    __resetRateLimiterForTesting()
  })

  it("enforces LRU eviction and stale pruning on TokenBucket", () => {
    const bucket = new TokenBucket(5, 0, 2, 300_000)
    expect(bucket.allow("k1", 1000)).toBe(true)
    expect(bucket.allow("k2", 1000)).toBe(true)
    // Refresh k1 so k2 becomes least-recently used.
    expect(bucket.allow("k1", 2000)).toBe(true)
    expect(bucket.allow("k3", 2000)).toBe(true)
    expect(bucket.size).toBe(2)

    // Prune stale entries older than 300_000 ms before evicting hot ones.
    expect(bucket.allow("k4", 400_000)).toBe(true)
    expect(bucket.size).toBe(1)

    bucket.clear()
    expect(bucket.size).toBe(0)
  })

  it("fails closed in hmacIp when pepper or ip is missing or blank", async () => {
    expect(await hmacIp(null, "pepper")).toBeNull()
    expect(await hmacIp("   ", "pepper")).toBeNull()
    expect(await hmacIp("1.2.3.4", undefined)).toBeNull()
    expect(await hmacIp("1.2.3.4", "   ")).toBeNull()
    const digest = await hmacIp("1.2.3.4", "pepper")
    expect(digest).toMatch(/^[0-9a-f]{64}$/)
  })

  it("requires BOTH Sec-Fetch-Site=same-origin and matching Origin", () => {
    const origin = "https://worker.example"
    expect(isSameOriginRequest(origin, "same-origin", origin)).toBe(true)
    expect(isSameOriginRequest(origin, "SAME-ORIGIN", origin)).toBe(true)
    expect(isSameOriginRequest(null, "same-origin", origin)).toBe(false)
    expect(isSameOriginRequest(origin, null, origin)).toBe(false)
    expect(isSameOriginRequest("https://evil.example", "same-origin", origin)).toBe(false)
    expect(isSameOriginRequest(origin, "cross-site", origin)).toBe(false)
  })

  it("rejects null, primitives, and arrays in parseJsonBody and sets nosniff", async () => {
    const { db } = createMockDb()
    const env = makeEnv(db)
    for (const payload of ["null", "123", '"str"', "[1,2]"]) {
      const req = new Request("https://worker.example/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "1.2.3.4" },
        body: payload,
      })
      const res = await worker.fetch(req, env)
      expect(res.status).toBe(400)
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff")
    }
    expect(getRateLimiterSize()).toBe(1)
  })

  it("stores null ip_hash when CF-Connecting-IP or IP_HASH_PEPPER is absent", async () => {
    const { db, runs } = createMockDb()
    const env = makeEnv(db, { IP_HASH_PEPPER: undefined })
    const req = new Request("https://worker.example/feedback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "hello" }),
    })
    const res = await worker.fetch(req, env)
    expect(res.status).toBe(200)
    const insert = runs.find((r) => r.sql.includes("INSERT INTO feedback"))
    expect(insert?.args[5]).toBeNull()
  })

  it("validates delete feedback id strictly with positive integer regex", async () => {
    const { db, runs } = createMockDb()
    const env = makeEnv(db)
    const headers = {
      Authorization: basicAuthHeader("admin", "dash-secret"),
      Origin: "https://worker.example",
      "Sec-Fetch-Site": "same-origin",
      "Content-Type": "application/x-www-form-urlencoded",
    }

    for (const badId of ["", "0", "-1", "01", "1.5", "1e2", "1;DROP"]) {
      const res = await worker.fetch(
        new Request("https://worker.example/feedback/delete", {
          method: "POST",
          headers,
          body: new URLSearchParams({ id: badId }).toString(),
        }),
        env,
      )
      expect(res.status).toBe(400)
    }
    expect(runs.some((r) => r.sql.includes("DELETE FROM feedback"))).toBe(false)

    const okRes = await worker.fetch(
      new Request("https://worker.example/feedback/delete", {
        method: "POST",
        headers,
        body: new URLSearchParams({ id: "42" }).toString(),
      }),
      env,
    )
    expect(okRes.status).toBe(303)
    expect(runs.some((r) => r.sql.includes("DELETE FROM feedback") && r.args[0] === 42)).toBe(true)
  })

  it("escapes row.id in dashboard HTML and adds nosniff header", async () => {
    const { db } = createMockDb({
      feedbackRows: [
        {
          id: '1" onmouseover="alert(1)',
          type: "bug",
          message: "<script>alert(1)</script>",
          contact: "user@example.com",
          app_version: "2.49.0",
          created_at: "2026-12-20T00:00:00Z",
        },
      ],
    })
    const env = makeEnv(db)
    const res = await worker.fetch(
      new Request("https://worker.example/dashboard", {
        method: "GET",
        headers: { Authorization: basicAuthHeader("admin", "dash-secret") },
      }),
      env,
    )
    expect(res.status).toBe(200)
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(res.headers.get("X-Frame-Options")).toBe("DENY")
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer")
    expect(res.headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; script-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    )
    const html = await res.text()
    expect(html).not.toContain('value="1" onmouseover="alert(1)"')
    expect(html).not.toContain("onsubmit=")
    expect(html).not.toContain("<style>")
    expect(html).toContain('<link rel="stylesheet" href="/dashboard.css">')
    expect(html).toContain('<details class="delete-confirm">')
    expect(html).toContain("&quot; onmouseover=&quot;alert(1)")
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;")

    const cssRes = await worker.fetch(new Request("https://worker.example/dashboard.css"), env)
    expect(cssRes.status).toBe(200)
    expect(cssRes.headers.get("Content-Type")).toBe("text/css;charset=UTF-8")
    expect(cssRes.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(await cssRes.text()).toContain(".delete-confirm")
  })
})

const VALID_UUID = "550e8400-e29b-41d4-a716-446655440000"

describe("analytics-worker routes, auth, rate-limit, and scheduled", () => {
  beforeEach(() => {
    __resetRateLimiterForTesting()
  })

  it("handles OPTIONS preflight, GET /health, 404, and 500 error boundary", async () => {
    const { db } = createMockDb()
    const env = makeEnv(db, { ALLOWED_ORIGINS: "https://app.example" })

    const preflight = await worker.fetch(
      new Request("https://worker.example/open", {
        method: "OPTIONS",
        headers: { Origin: "https://app.example" },
      }),
      env,
    )
    expect(preflight.status).toBe(204)

    const health = await worker.fetch(new Request("https://worker.example/health"), env)
    expect(health.status).toBe(200)
    const healthJson = (await health.json()) as { ok: boolean; endpoints: string[] }
    expect(healthJson.ok).toBe(true)
    expect(healthJson.endpoints).toContain("/stats")

    const notFound = await worker.fetch(new Request("https://worker.example/nope"), env)
    expect(notFound.status).toBe(404)

    const brokenDb = {
      prepare() {
        throw new Error("d1 boom")
      },
    } as unknown as D1Database
    const errRes = await worker.fetch(
      new Request("https://worker.example/open", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uuid: VALID_UUID }),
      }),
      makeEnv(brokenDb),
    )
    expect(errRes.status).toBe(500)
  })

  it("covers POST /open, /heartbeat (existing & new session), and /close", async () => {
    const { db, runs } = createMockDb()
    const env = makeEnv(db)

    // /open 合法与非法
    const badOpen = await worker.fetch(
      new Request("https://worker.example/open", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uuid: "not-a-uuid" }),
      }),
      env,
    )
    expect(badOpen.status).toBe(400)

    const okOpen = await worker.fetch(
      new Request("https://worker.example/open", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "1.2.3.4" },
        body: JSON.stringify({ uuid: VALID_UUID }),
      }),
      env,
    )
    expect(okOpen.status).toBe(200)
    expect(runs.some((r) => r.sql.includes("INSERT INTO users"))).toBe(true)
    expect(runs.some((r) => r.sql.includes("INSERT INTO sessions"))).toBe(true)

    // /heartbeat 无既有会话（走 INSERT 分支）
    const badHb = await worker.fetch(
      new Request("https://worker.example/heartbeat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uuid: "bad" }),
      }),
      env,
    )
    expect(badHb.status).toBe(400)

    const hbNew = await worker.fetch(
      new Request("https://worker.example/heartbeat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uuid: VALID_UUID }),
      }),
      env,
    )
    expect(hbNew.status).toBe(200)

    // /heartbeat 存在在线会话（走 UPDATE 分支）
    const updateRuns: CapturedRun[] = []
    const dbWithSession = {
      prepare(sql: string) {
        return {
          bind(...args: unknown[]) {
            return {
              async run() {
                updateRuns.push({ sql, args })
                return { success: true }
              },
              async first<T>() {
                if (sql.includes("SELECT id FROM sessions")) return { id: 7 } as T
                return null
              },
            }
          },
        }
      },
    } as unknown as D1Database
    const hbExisting = await worker.fetch(
      new Request("https://worker.example/heartbeat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uuid: VALID_UUID }),
      }),
      makeEnv(dbWithSession),
    )
    expect(hbExisting.status).toBe(200)
    expect(updateRuns.some((r) => r.sql.includes("UPDATE sessions SET last_active"))).toBe(true)

    // /close 合法与非法
    const badClose = await worker.fetch(
      new Request("https://worker.example/close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uuid: "bad" }),
      }),
      env,
    )
    expect(badClose.status).toBe(400)

    const okClose = await worker.fetch(
      new Request("https://worker.example/close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uuid: VALID_UUID }),
      }),
      env,
    )
    expect(okClose.status).toBe(200)
  })

  it("covers POST /feedback variants, invalid JSON, blank message, and 429 rate limits", async () => {
    const { db, runs } = createMockDb()
    const env = makeEnv(db)

    // 非法 JSON 语法
    const malformed = await worker.fetch(
      new Request("https://worker.example/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "9.9.9.9" },
        body: "{bad-json",
      }),
      env,
    )
    expect(malformed.status).toBe(400)

    // 空白反馈内容
    const emptyMsg = await worker.fetch(
      new Request("https://worker.example/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "9.9.9.9" },
        body: JSON.stringify({ type: "bug", message: "   " }),
      }),
      env,
    )
    expect(emptyMsg.status).toBe(400)

    // bug / other / 默认 suggestion + 非字符串字段
    for (const payload of [
      { type: "bug", message: "崩了", contact: "a@b.c", appVersion: "2.49.0", userAgent: "UA" },
      { type: "other", message: "其他反馈" },
      { type: "unknown", message: "默认建议", contact: 123 },
    ]) {
      const res = await worker.fetch(
        new Request("https://worker.example/feedback", {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": "9.9.9.9" },
          body: JSON.stringify(payload),
        }),
        env,
      )
      expect(res.status).toBe(200)
    }
    expect(runs.filter((r) => r.sql.includes("INSERT INTO feedback"))).toHaveLength(3)

    // 耗尽 TokenBucket(60) 触发全部写端点的 429
    for (let i = 0; i < 65; i += 1) {
      await worker.fetch(
        new Request("https://worker.example/feedback", {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": "8.8.8.8" },
          body: JSON.stringify({ message: "spam" }),
        }),
        env,
      )
    }
    for (const path of ["/feedback", "/open", "/heartbeat", "/close"]) {
      const limited = await worker.fetch(
        new Request(`https://worker.example${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": "8.8.8.8" },
          body: JSON.stringify({ uuid: VALID_UUID, message: "x" }),
        }),
        env,
      )
      expect(limited.status).toBe(429)
    }
  })

  it("covers GET /stats, GET /dashboard, DELETE auth/csrf/safe-int, and scheduled()", async () => {
    const { db } = createMockDb()
    const env = makeEnv(db)

    // /stats 鉴权失败（缺/错/空密钥）
    expect((await worker.fetch(new Request("https://worker.example/stats"), env)).status).toBe(401)
    expect(
      (
        await worker.fetch(
          new Request("https://worker.example/stats", {
            headers: { Authorization: "Bearer wrong" },
          }),
          env,
        )
      ).status,
    ).toBe(401)
    expect(
      (
        await worker.fetch(
          new Request("https://worker.example/stats", {
            headers: { Authorization: "Bearer stats-secret" },
          }),
          makeEnv(db, { STATS_SECRET: "   " }),
        )
      ).status,
    ).toBe(401)

    // /stats 正常返回
    const statsRes = await worker.fetch(
      new Request("https://worker.example/stats", {
        headers: { Authorization: "Bearer stats-secret" },
      }),
      env,
    )
    expect(statsRes.status).toBe(200)
    const statsJson = (await statsRes.json()) as { total_users: number; online_now: number }
    expect(statsJson.total_users).toBe(1)
    expect(statsJson.online_now).toBe(1)

    // /dashboard 未授权、空反馈 + STATS_SECRET 回退、以及多类型反馈
    expect((await worker.fetch(new Request("https://worker.example/dashboard"), env)).status).toBe(401)
    const emptyDashRes = await worker.fetch(
      new Request("https://worker.example/dashboard", {
        headers: { Authorization: basicAuthHeader("admin", "stats-secret") },
      }),
      makeEnv(db, { DASHBOARD_SECRET: undefined }),
    )
    expect(emptyDashRes.status).toBe(200)
    expect(await emptyDashRes.text()).toContain("暂无反馈")

    const nullDb = {
      prepare() {
        return {
          bind() {
            return {
              async run() {
                return { success: true }
              },
              async first() {
                return null
              },
              async all() {
                return { results: [] }
              },
            }
          },
          async first() {
            return null
          },
          async all() {
            return {
              results: [
                { id: 2, type: "suggestion", message: "建议", contact: null, app_version: null, created_at: "t1" },
                { id: 3, type: "other", message: "其他", contact: "", app_version: "", created_at: "t2" },
              ],
            }
          },
        }
      },
    } as unknown as D1Database
    const nullDashRes = await worker.fetch(
      new Request("https://worker.example/dashboard", {
        headers: { Authorization: basicAuthHeader("admin", "dash-secret") },
      }),
      makeEnv(nullDb),
    )
    expect(nullDashRes.status).toBe(200)
    const nullDashHtml = await nullDashRes.text()
    expect(nullDashHtml).toContain("功能建议")
    expect(nullDashHtml).toContain("其他")
    const nullStatsRes = await worker.fetch(
      new Request("https://worker.example/stats", {
        headers: { Authorization: "Bearer stats-secret" },
      }),
      makeEnv(nullDb),
    )
    expect(((await nullStatsRes.json()) as { total_users: number }).total_users).toBe(0)

    // /feedback/delete 未授权、跨源 403 与超安全整数 ID
    expect(
      (await worker.fetch(new Request("https://worker.example/feedback/delete", { method: "POST" }), env)).status,
    ).toBe(401)
    expect(
      (
        await worker.fetch(
          new Request("https://worker.example/feedback/delete", {
            method: "POST",
            headers: {
              Authorization: basicAuthHeader("admin", "dash-secret"),
              Origin: "https://evil.example",
              "Sec-Fetch-Site": "cross-site",
            },
          }),
          env,
        )
      ).status,
    ).toBe(403)
    expect(
      (
        await worker.fetch(
          new Request("https://worker.example/feedback/delete", {
            method: "POST",
            headers: {
              Authorization: basicAuthHeader("admin", "dash-secret"),
              Origin: "https://worker.example",
              "Sec-Fetch-Site": "same-origin",
              "Content-Type": "application/x-www-form-urlencoded",
            },
            body: "id=9007199254740993",
          }),
          env,
        )
      ).status,
    ).toBe(400)

    // scheduled() 覆盖 existingPeak=null 与 existingPeak={ peak_online: 5 }
    await worker.scheduled({} as ScheduledEvent, makeEnv(nullDb))
    const peakRuns: CapturedRun[] = []
    const peakDb = {
      prepare(sql: string) {
        return {
          bind(...args: unknown[]) {
            return {
              async run() {
                peakRuns.push({ sql, args })
                return { success: true }
              },
              async first<T>() {
                if (sql.includes("peak_online")) return { peak_online: 5 } as T
                if (sql.includes("COUNT")) return { count: 2 } as T
                return null
              },
            }
          },
          async first<T>() {
            if (sql.includes("COUNT")) return { count: 2 } as T
            return null
          },
        }
      },
    } as unknown as D1Database
    await worker.scheduled({} as ScheduledEvent, makeEnv(peakDb))
    expect(peakRuns.some((r) => r.sql.includes("INSERT INTO daily_stats") && r.args[3] === 5)).toBe(true)
    expect(
      peakRuns.some(
        (r) =>
          r.sql.includes("DELETE FROM sessions WHERE is_online = 0 AND last_active < ?1") &&
          typeof r.args[0] === "string" &&
          Number.isFinite(Date.parse(r.args[0])),
      ),
    ).toBe(true)
  })

  it("isolates missing-IP requests instead of collapsing them into a shared 'unknown' rate-limit bucket (#138.P2f)", async () => {
    const { db } = createMockDb()
    const env = makeEnv(db)
    const uuidA = "550e8400-e29b-41d4-a716-446655440001"
    const uuidB = "550e8400-e29b-41d4-a716-446655440002"

    // Exhaust missing-IP bucket for uuidA
    for (let i = 0; i < 65; i += 1) {
      await worker.fetch(
        new Request("https://worker.example/heartbeat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ uuid: uuidA }),
        }),
        env,
      )
    }
    const blockedA = await worker.fetch(
      new Request("https://worker.example/heartbeat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uuid: uuidA }),
      }),
      env,
    )
    expect(blockedA.status).toBe(429)

    // Distinct missing-IP client uuidB and anonymous feedback must NOT be throttled by uuidA
    const okB = await worker.fetch(
      new Request("https://worker.example/heartbeat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uuid: uuidB }),
      }),
      env,
    )
    expect(okB.status).toBe(200)

    const okAnonFeedback = await worker.fetch(
      new Request("https://worker.example/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "independent missing-ip feedback" }),
      }),
      env,
    )
    expect(okAnonFeedback.status).toBe(200)
  })
})
