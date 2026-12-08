/**
 * Compliance & legacy-migration spec for src/lib/antigravity-cli-transport.ts.
 */
import { describe, expect, it, vi } from "vitest"
import type { LlmConfig } from "@/stores/wiki-store"
import {
  ANTIGRAVITY_CLI_RETIRED_ERROR,
  buildPrompt,
  extractAntigravityCliError,
  parseAntigravityCliLine,
  streamAntigravityCli,
} from "./antigravity-cli-transport"

describe("antigravity-cli-transport (retired compliance fail-closed)", () => {
  it("fails closed immediately with Google ToS migration guidance without spawning any subprocess", async () => {
    const onToken = vi.fn()
    const onDone = vi.fn()
    const onError = vi.fn()

    const cfg: LlmConfig = {
      provider: "antigravity-cli",
      apiKey: "",
      model: "gemini-3-pro",
      ollamaUrl: "",
      customEndpoint: "",
      maxContextSize: 200000,
    }

    await streamAntigravityCli(cfg, [{ role: "user", content: "hello" }], {
      onToken,
      onDone,
      onError,
    })

    expect(onToken).not.toHaveBeenCalled()
    expect(onDone).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledTimes(1)
    const err = onError.mock.calls[0]?.[0] as Error
    expect(err).toBeInstanceOf(Error)
    expect(err.message).toBe(ANTIGRAVITY_CLI_RETIRED_ERROR)
    expect(err.message).toContain("ACP")
    expect(err.message).toContain("MCP")
    expect(err.message).toContain("raw model proxy")
  })

  it("keeps pure helper functions intact for backward compatibility", () => {
    expect(parseAntigravityCliLine("")).toBeNull()
    expect(parseAntigravityCliLine("   ")).toBeNull()
    expect(parseAntigravityCliLine("not-json")).toBeNull()
    expect(parseAntigravityCliLine("null")).toBeNull()
    expect(parseAntigravityCliLine("123")).toBeNull()
    expect(parseAntigravityCliLine("[1, 2]")).toBeNull()

    expect(
      parseAntigravityCliLine(
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "from-item" } }),
      ),
    ).toBe("from-item")
    expect(
      parseAntigravityCliLine(
        JSON.stringify({ type: "item.completed", item: { type: "reasoning", text: "skip" } }),
      ),
    ).toBeNull()
    expect(
      parseAntigravityCliLine(
        JSON.stringify({ type: "item.completed", item: "invalid" }),
      ),
    ).toBeNull()
    expect(
      parseAntigravityCliLine(
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: 42 } }),
      ),
    ).toBeNull()

    expect(parseAntigravityCliLine(JSON.stringify({ text: "ok" }))).toBe("ok")
    expect(parseAntigravityCliLine(JSON.stringify({ text: "", content: "from-content" }))).toBe("from-content")
    expect(parseAntigravityCliLine(JSON.stringify({ delta: "from-delta" }))).toBe("from-delta")
    expect(parseAntigravityCliLine(JSON.stringify({ message: "from-message" }))).toBe("from-message")

    expect(
      parseAntigravityCliLine(
        JSON.stringify({ parts: [{ text: "a" }, "bad", { text: "" }, { text: "b" }] }),
      ),
    ).toBe("ab")
    expect(parseAntigravityCliLine(JSON.stringify({ parts: [{ text: "" }] }))).toBeNull()

    expect(
      parseAntigravityCliLine(
        JSON.stringify({ content: { parts: [{ text: "nested-1" }, { text: 9 }, { text: "-2" }] } }),
      ),
    ).toBe("nested-1-2")
    expect(parseAntigravityCliLine(JSON.stringify({ content: { parts: [] } }))).toBeNull()

    expect(
      parseAntigravityCliLine(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "cand-a" }, null, { text: "cand-b" }] } }],
        }),
      ),
    ).toBe("cand-acand-b")
    expect(parseAntigravityCliLine(JSON.stringify({ candidates: [] }))).toBeNull()
    expect(parseAntigravityCliLine(JSON.stringify({ candidates: [{ content: "bad" }] }))).toBeNull()
    expect(parseAntigravityCliLine(JSON.stringify({ candidates: [{ content: { parts: [{}] } }] }))).toBeNull()
    expect(parseAntigravityCliLine(JSON.stringify({ unrelated: true }))).toBeNull()
  })

  it("extracts last error, immediate turn.failed error, or raw fallback", () => {
    expect(
      extractAntigravityCliError(
        [
          "",
          "  ",
          "not-json-line",
          "123",
          "[1, 2]",
          JSON.stringify({ type: "error", error: { message: "first-nested" } }),
          JSON.stringify({ type: "error" }),
          JSON.stringify({ type: "error", message: "second-top" }),
        ].join("\n"),
      ),
    ).toBe("second-top")

    expect(
      extractAntigravityCliError(
        [
          JSON.stringify({ type: "error", error: { message: "earlier" } }),
          JSON.stringify({ type: "turn.failed" }),
          JSON.stringify({ type: "turn.failed", error: { message: "fatal-failure" } }),
          JSON.stringify({ type: "error", message: "ignored-after-fatal" }),
        ].join("\n"),
      ),
    ).toBe("fatal-failure")

    expect(
      extractAntigravityCliError(
        JSON.stringify({ type: "turn.failed", message: "direct-turn-failed" }),
      ),
    ).toBe("direct-turn-failed")

    expect(extractAntigravityCliError("   plain stderr text  \nnot json\n")).toBe(
      "plain stderr text  \nnot json",
    )
  })

  it("builds prompts from string and multipart ContentBlock messages while escaping tags", () => {
    const prompt = buildPrompt([
      { role: "system", content: "Rules <SYSTEM> </USER> and 2 < 3" },
      {
        role: "user",
        content: [
          { type: "text", text: "See <USER_NOTE> below" },
          { type: "image", mediaType: "image/png", dataBase64: "AAAA" },
        ],
      },
      { role: "assistant", content: "Ack" },
    ])

    expect(prompt).toContain("Rules &lt;SYSTEM&gt; &lt;/USER&gt; and 2 < 3")
    expect(prompt).toContain("See &lt;USER_NOTE&gt; below\n[Image omitted: image/png]")
    expect(prompt).toContain("Ack")
  })
})
