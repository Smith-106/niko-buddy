import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { ToolRegistry } from "@/lib/agent/registry"
import {
  approveConfirmedToolCall,
  executeAgentTool,
  resetApprovedToolCalls,
} from "@/lib/agent/tool-executor"
import type { AgentRunCallbacks } from "@/lib/agent/types"
import {
  MAIN_CONTROL_PROJECT_LIFECYCLE_TOOL_NAMES,
  assertTrustedWorkspaceProjectPath,
  createMainControlProjectTools,
  type MainControlProjectToolDeps,
} from "./main-control-project-tools"

function createMockDeps(
  overrides: Partial<MainControlProjectToolDeps> = {},
): MainControlProjectToolDeps {
  return {
    getTrustedWorkspaceRoots: vi.fn(async () => ["D:/Workspaces", "/trusted/workspace"]),
    createProject: vi.fn(async (name: string, parentDir: string) => ({
      id: `id_${name}`,
      name,
      path: `${parentDir.replace(/\/+$/, "")}/${name}`,
    })),
    openProject: vi.fn(async (path: string) => ({
      id: "id_existing",
      name: path.split("/").filter(Boolean).pop() ?? "ExistingBook",
      path,
    })),
    activateProject: vi.fn(async ({ project, mode }) => ({
      projectPath: project.path,
      projectId: project.id,
      name: project.name,
      mode,
    })),
    ...overrides,
  }
}

describe("main-control-project-tools (W3-4 opt-in 确认式项目生命周期工具)", () => {
  it("源码禁止静态导入 @/lib/mcp/*、@/lib/composition-root 或 @/stores/* 以防止循环依赖", () => {
    const sourcePath = resolve(__dirname, "./main-control-project-tools.ts")
    const source = readFileSync(sourcePath, "utf-8")
    expect(source).not.toMatch(/^\s*import\s+(?!type\s).*from\s+["']@\/lib\/mcp/m)
    expect(source).not.toMatch(/^\s*import\s+(?!type\s).*from\s+["']@\/lib\/composition-root/m)
    expect(source).not.toMatch(/^\s*import\s+(?!type\s).*from\s+["']@\/stores\//m)
  })

  it("导出 3 个 opt-in 项目生命周期工具，全部标注为 category=write 与 permission=confirm", () => {
    const tools = createMainControlProjectTools(createMockDeps())
    expect(tools.map((t) => t.name)).toEqual([...MAIN_CONTROL_PROJECT_LIFECYCLE_TOOL_NAMES])
    expect(tools.map((t) => t.name)).toEqual([
      "project_create",
      "project_open",
      "project_switch",
    ])
    for (const tool of tools) {
      expect(tool.category).toBe("write")
      expect(tool.permission).toBe("confirm")
      expect(typeof tool.generatePreview).toBe("function")
    }
  })

  it("assertTrustedWorkspaceProjectPath 强制校验空根目录、相对路径、目录穿越、编码穿越、控制字符与前缀混淆", () => {
    expect(() => assertTrustedWorkspaceProjectPath("/trusted/workspace/book-a", [])).toThrow(
      /未配置受信任工作区根目录/,
    )

    const roots = ["/trusted/workspace", "D:/Workspaces"]
    expect(() => assertTrustedWorkspaceProjectPath("book-a", roots)).toThrow(/绝对路径/)
    expect(() => assertTrustedWorkspaceProjectPath("./book-a", roots)).toThrow(/绝对路径/)
    expect(() => assertTrustedWorkspaceProjectPath("D:book-a", roots)).toThrow(/绝对路径/)
    expect(() => assertTrustedWorkspaceProjectPath("/trusted/workspace/../outside", roots)).toThrow(
      /\.\./,
    )
    expect(() =>
      assertTrustedWorkspaceProjectPath("D:\\Workspaces\\..\\outside", roots),
    ).toThrow(/\.\./)
    expect(() => assertTrustedWorkspaceProjectPath("/trusted/workspace/%2e%2e/evil", roots)).toThrow(
      /编码穿越/,
    )
    expect(() => assertTrustedWorkspaceProjectPath("/trusted/workspace/bad\x00dir", roots)).toThrow(
      /控制字符/,
    )
    expect(() => assertTrustedWorkspaceProjectPath("/", roots)).toThrow(/根目录/)
    expect(() => assertTrustedWorkspaceProjectPath("D:/", roots)).toThrow(/根目录/)
    expect(() => assertTrustedWorkspaceProjectPath("D:\\", roots)).toThrow(/根目录/)
    expect(() => assertTrustedWorkspaceProjectPath("//server/share", roots)).toThrow(/根目录/)
    // 前缀相邻混淆不得穿透
    expect(() => assertTrustedWorkspaceProjectPath("/trusted/workspace-evil/book", roots)).toThrow(
      /不在受信任工作区根目录范围内/,
    )
    expect(() => assertTrustedWorkspaceProjectPath("D:/Workspaces2/book", roots)).toThrow(
      /不在受信任工作区根目录范围内/,
    )

    expect(assertTrustedWorkspaceProjectPath("d:\\workspaces\\BookAlpha", roots)).toEqual({
      normalizedTarget: "d:/workspaces/BookAlpha",
      matchedRoot: "D:/Workspaces",
    })
  })

  it("generatePreview 无副作用且显式展示目标工作区路径；越界或非法参数直接阻断", async () => {
    const deps = createMockDeps()
    const tools = createMainControlProjectTools(deps)
    const byName = new Map(tools.map((t) => [t.name, t]))

    const createPreview = await byName.get("project_create")!.generatePreview!({
      name: "NewSaga",
      parentDir: "D:/Workspaces/SeriesA",
    })
    expect(createPreview).toContain("D:/Workspaces/SeriesA/NewSaga")
    expect(deps.createProject).not.toHaveBeenCalled()
    expect(deps.activateProject).not.toHaveBeenCalled()

    const switchPreview = await byName.get("project_switch")!.generatePreview!({
      path: "/trusted/workspace/BookBeta",
    })
    expect(switchPreview).toContain("/trusted/workspace/BookBeta")
    expect(deps.openProject).not.toHaveBeenCalled()
    expect(deps.activateProject).not.toHaveBeenCalled()

    await expect(
      byName.get("project_create")!.generatePreview!({
        name: "../escape",
        parentDir: "D:/Workspaces",
      }),
    ).rejects.toThrow()

    await expect(
      byName.get("project_open")!.generatePreview!({
        path: "/untrusted/BookX",
      }),
    ).rejects.toThrow(/不在受信任工作区根目录范围内/)
  })

  it("配合 ToolExecutor 确认门控：未确认只停留在 approval_required；批准后才执行创建/打开/切换与激活", async () => {
    resetApprovedToolCalls()
    const deps = createMockDeps()
    const registry = new ToolRegistry()
    for (const tool of createMainControlProjectTools(deps)) {
      registry.register(tool)
    }

    const events: Array<{ type: string; preview?: string }> = []
    const callbacks: AgentRunCallbacks = {
      onText: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
      onToolCall: vi.fn(),
      onToolResult: vi.fn(),
      onToolError: vi.fn(),
      onToolEvent: (evt) => {
        if (evt.type === "approval_required") {
          events.push({ type: evt.type, preview: evt.preview })
        }
      },
    }

    const step1 = await executeAgentTool(
      {
        id: "call_create_1",
        name: "project_create",
        arguments: { name: "BookOne", parentDir: "D:/Workspaces" },
      },
      registry,
      callbacks,
    )
    expect(step1.record.status).toBe("approval_required")
    expect(step1.record.preview).toContain("D:/Workspaces/BookOne")
    expect(events[0]?.preview).toContain("D:/Workspaces/BookOne")
    expect(deps.createProject).not.toHaveBeenCalled()
    expect(deps.activateProject).not.toHaveBeenCalled()

    const approved = await approveConfirmedToolCall(
      {
        id: "call_create_1",
        name: "project_create",
        arguments: { name: "BookOne", parentDir: "D:/Workspaces" },
      },
      registry,
      callbacks,
    )
    expect(approved?.record.status).toBe("done")
    expect(deps.createProject).toHaveBeenCalledWith("BookOne", "D:/Workspaces")
    expect(deps.activateProject).toHaveBeenCalledWith({
      project: { id: "id_BookOne", name: "BookOne", path: "D:/Workspaces/BookOne" },
      mode: "create",
    })
    expect(approved?.record.result).toContain("D:/Workspaces/BookOne")

    const switchApproved = await approveConfirmedToolCall(
      {
        id: "call_switch_1",
        name: "project_switch",
        arguments: { path: "/trusted/workspace/BookTwo" },
      },
      registry,
      callbacks,
    )
    expect(switchApproved?.record.status).toBe("done")
    expect(deps.openProject).toHaveBeenCalledWith("/trusted/workspace/BookTwo")
    expect(deps.activateProject).toHaveBeenCalledWith({
      project: { id: "id_existing", name: "BookTwo", path: "/trusted/workspace/BookTwo" },
      mode: "switch",
    })
  })

  it("execute 在根目录被移除、后端抛错或返回越界路径时 fail-closed 返回错误文本", async () => {
    const deps = createMockDeps({
      getTrustedWorkspaceRoots: vi.fn(async () => ["D:/Workspaces"]),
      openProject: vi.fn(async () => ({
        id: "id_evil",
        name: "evil",
        path: "E:/Outside/evil",
      })),
    })
    const tools = createMainControlProjectTools(deps)
    const openTool = tools.find((t) => t.name === "project_open")!

    const res = await openTool.execute({ path: "D:/Workspaces/BookA" })
    expect(res).toContain("错误：project_open 执行失败")
    expect(res).toContain("不在受信任工作区根目录范围内")
    expect(deps.activateProject).not.toHaveBeenCalled()

    const emptyRootTools = createMainControlProjectTools(
      createMockDeps({ getTrustedWorkspaceRoots: vi.fn(async () => []) }),
    )
    const createRes = await emptyRootTools[0]!.execute({
      name: "BookA",
      parentDir: "D:/Workspaces",
    })
    expect(createRes).toContain("错误：project_create 执行失败")
    expect(createRes).toContain("未配置受信任工作区根目录")
  })
})
