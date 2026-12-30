// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import "@/i18n"

const mockProbeLocalOllamaHealth = vi.fn()

vi.mock("@/lib/ollama-health-probe", async () => {
  const actual = await vi.importActual<typeof import("@/lib/ollama-health-probe")>(
    "@/lib/ollama-health-probe",
  )
  return {
    ...actual,
    probeLocalOllamaHealth: (...args: unknown[]) => mockProbeLocalOllamaHealth(...args),
  }
})

import { LocalOllamaHealthCard } from "./local-ollama-health-card"

describe("LocalOllamaHealthCard", () => {
  beforeEach(() => {
    mockProbeLocalOllamaHealth.mockReset()
  })

  afterEach(() => {
    cleanup()
  })

  it("clicks probe button and renders online status, context window, and capability badges", async () => {
    const onSelectModel = vi.fn()
    mockProbeLocalOllamaHealth.mockResolvedValueOnce({
      status: "online",
      baseUrl: "http://127.0.0.1:11434",
      latencyMs: 18,
      models: [
        {
          name: "qwen3:8b",
          sizeBytes: 5_368_709_120,
          parameterSize: "8.2B",
          quantizationLevel: "Q4_K_M",
          family: "qwen3",
          contextLength: 32768,
          capabilities: {
            embedding: false,
            tools: true,
            thinking: true,
            vision: false,
          },
          capabilityBadges: ["tools", "thinking"],
          capabilitySource: "ollama_show",
        },
        {
          name: "nomic-embed-text:latest",
          sizeBytes: 274_000_000,
          parameterSize: "137M",
          quantizationLevel: "F16",
          family: "nomic-bert",
          contextLength: 8192,
          capabilities: {
            embedding: true,
            tools: false,
            thinking: false,
            vision: false,
          },
          capabilityBadges: ["embedding"],
          capabilitySource: "ollama_show",
        },
        {
          name: "gemma3:12b",
          sizeBytes: 8_100_000_000,
          parameterSize: "12B",
          quantizationLevel: "Q4_K_M",
          family: "gemma3",
          contextLength: 131072,
          capabilities: {
            embedding: false,
            tools: false,
            thinking: false,
            vision: true,
          },
          capabilityBadges: ["vision"],
          capabilitySource: "ollama_show",
        },
      ],
    })

    render(
      <LocalOllamaHealthCard
        baseUrl="http://127.0.0.1:11434/v1"
        onSelectModel={onSelectModel}
      />,
    )

    expect(screen.getByTestId("ollama-health-idle")).toBeTruthy()
    const probeBtn = screen.getByTestId("ollama-health-probe-btn") as HTMLButtonElement
    expect(probeBtn.disabled).toBe(false)

    fireEvent.click(probeBtn)

    expect(await screen.findByTestId("ollama-health-status-online")).toBeTruthy()
    expect(screen.getByTestId("ollama-health-model-list")).toBeTruthy()
    expect(screen.getByTestId("ollama-model-ctx-qwen3:8b").textContent).toContain("32K")
    expect(screen.getByTestId("ollama-model-ctx-gemma3:12b").textContent).toContain("128K")
    expect(screen.getByTestId("ollama-cap-badge-tools")).toBeTruthy()
    expect(screen.getByTestId("ollama-cap-badge-thinking")).toBeTruthy()
    expect(screen.getByTestId("ollama-cap-badge-embedding")).toBeTruthy()
    expect(screen.getByTestId("ollama-cap-badge-vision")).toBeTruthy()

    fireEvent.click(screen.getByTestId("ollama-select-model-qwen3:8b"))
    expect(onSelectModel).toHaveBeenCalledWith("qwen3:8b")
  })

  it("renders offline error notice when local Ollama daemon is unreachable", async () => {
    mockProbeLocalOllamaHealth.mockResolvedValueOnce({
      status: "offline",
      baseUrl: "http://localhost:11434",
      latencyMs: 12,
      models: [],
      errorCode: "network_error",
      errorMessage: "connect ECONNREFUSED 127.0.0.1:11434",
    })

    render(<LocalOllamaHealthCard baseUrl="http://localhost:11434" />)
    fireEvent.click(screen.getByTestId("ollama-health-probe-btn"))

    const offlineBox = await screen.findByTestId("ollama-health-status-offline")
    expect(offlineBox.textContent).toContain("ECONNREFUSED")
  })

  it("immediately disables probe and displays SSRF block explanation for non-loopback endpoints", async () => {
    const { rerender } = render(<LocalOllamaHealthCard baseUrl="http://192.168.1.50:11434" />)

    const blockedBox = screen.getByTestId("ollama-health-blocked")
    expect(blockedBox).toBeTruthy()
    const probeBtn = screen.getByTestId("ollama-health-probe-btn") as HTMLButtonElement
    expect(probeBtn.disabled).toBe(true)

    fireEvent.click(probeBtn)
    expect(mockProbeLocalOllamaHealth).not.toHaveBeenCalled()

    rerender(<LocalOllamaHealthCard baseUrl="https://ollama.com/v1" />)
    expect(screen.getByTestId("ollama-health-blocked")).toBeTruthy()
    expect((screen.getByTestId("ollama-health-probe-btn") as HTMLButtonElement).disabled).toBe(true)
  })

  it("displays redirect-blocked alert if runtime probe encounters a redirect", async () => {
    mockProbeLocalOllamaHealth.mockResolvedValueOnce({
      status: "blocked",
      baseUrl: "http://[::1]:11434",
      latencyMs: 5,
      models: [],
      errorCode: "redirect_blocked",
      errorMessage: "[OLLAMA-LOOPBACK] Blocked redirect response from local Ollama probe.",
    })

    render(<LocalOllamaHealthCard baseUrl="http://[::1]:11434" />)
    fireEvent.click(screen.getByTestId("ollama-health-probe-btn"))

    await waitFor(() => {
      expect(screen.getByTestId("ollama-health-blocked").textContent).toContain(
        "Blocked redirect response",
      )
    })
  })
})
