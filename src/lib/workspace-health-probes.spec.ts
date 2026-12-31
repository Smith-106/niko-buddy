// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it } from "vitest"
import {
  BUNDLED_WRITER_PLUGIN_VERSION,
  buildWorkspaceMaintenanceHints,
  detectWriterPluginVersionDrift,
} from "./workspace-health-probes"

describe("workspace-health-probes (Issue #210-8)", () => {
  it("parses and compares semantic versions strictly via drift probe", () => {
    expect(
      detectWriterPluginVersionDrift({
        pluginVersion: "1.8.0",
        projectState: "synced",
        projectVersion: "1.6.0",
      })?.severity,
    ).toBe("warn")
    expect(
      detectWriterPluginVersionDrift({
        pluginVersion: "1.8.0",
        projectState: "synced",
        projectVersion: "v1.8.0-beta.1+build42",
      }),
    ).toBeNull()
    expect(
      detectWriterPluginVersionDrift({
        pluginVersion: "1.8.0",
        projectState: "synced",
        projectVersion: "1.7.9",
      })?.severity,
    ).toBe("warn")
    expect(
      detectWriterPluginVersionDrift({
        pluginVersion: "1.8.0",
        projectState: "synced",
        projectVersion: "2.0.0",
      }),
    ).toBeNull()
    expect(
      detectWriterPluginVersionDrift({
        pluginVersion: "1.8.0",
        projectState: "synced",
        projectVersion: "1.8.1",
      }),
    ).toBeNull()
    for (const invalid of ["", "1.8", "1.x.0", "1.8.999999999999999999999", "bad"]) {
      expect(
        detectWriterPluginVersionDrift({
          pluginVersion: "1.8.0",
          projectState: "synced",
          projectVersion: invalid,
        }),
      ).toBeNull()
    }
  })

  it("detects writer plugin version drift and scaffold staleness without false positives", () => {
    expect(
      detectWriterPluginVersionDrift({
        pluginVersion: BUNDLED_WRITER_PLUGIN_VERSION,
        projectState: "synced",
        projectVersion: BUNDLED_WRITER_PLUGIN_VERSION,
        isolatedPluginUpToDate: true,
      }),
    ).toBeNull()

    expect(
      detectWriterPluginVersionDrift({
        pluginVersion: BUNDLED_WRITER_PLUGIN_VERSION,
        projectState: "not_synced",
        projectVersion: null,
        isolatedPluginUpToDate: false,
      }),
    ).toBeNull()

    const staleVersion = detectWriterPluginVersionDrift({
      pluginVersion: BUNDLED_WRITER_PLUGIN_VERSION,
      projectState: "needs_update",
      projectVersion: "1.6.0",
      isolatedPluginUpToDate: true,
    })
    expect(staleVersion).toMatchObject({
      severity: "warn",
      installedVersion: "1.6.0",
      expectedVersion: BUNDLED_WRITER_PLUGIN_VERSION,
      projectState: "needs_update",
    })
    expect(staleVersion?.reason).toContain("1.6.0")

    const staleIsolated = detectWriterPluginVersionDrift({
      projectState: "synced",
      projectVersion: BUNDLED_WRITER_PLUGIN_VERSION,
      isolatedPluginUpToDate: false,
    })
    expect(staleIsolated).toMatchObject({
      severity: "warn",
      installedVersion: BUNDLED_WRITER_PLUGIN_VERSION,
      expectedVersion: BUNDLED_WRITER_PLUGIN_VERSION,
    })

    const legacyNoVersion = detectWriterPluginVersionDrift({
      pluginVersion: "",
      projectState: "needs_update",
      projectVersion: null,
    })
    expect(legacyNoVersion?.installedVersion).toBeNull()
    expect(legacyNoVersion?.expectedVersion).toBe(BUNDLED_WRITER_PLUGIN_VERSION)
  })

  it("builds aggregated maintenance hints for health/startup channels", () => {
    expect(buildWorkspaceMaintenanceHints({})).toEqual([])
    expect(
      buildWorkspaceMaintenanceHints({
        writerPluginStatus: {
          pluginVersion: BUNDLED_WRITER_PLUGIN_VERSION,
          projectState: "synced",
          projectVersion: BUNDLED_WRITER_PLUGIN_VERSION,
          isolatedPluginUpToDate: true,
        },
      }),
    ).toEqual([])

    const hints = buildWorkspaceMaintenanceHints({
      writerPluginStatus: {
        pluginVersion: BUNDLED_WRITER_PLUGIN_VERSION,
        projectState: "needs_update",
        projectVersion: null,
      },
    })

    expect(hints).toHaveLength(1)
    expect(hints[0]).toMatchObject({
      kind: "writer_plugin_drift",
      severity: "warn",
    })
    expect(hints[0]!.summary).toContain("legacy -> 1.8.0")
  })
})
