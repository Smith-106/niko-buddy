import { describe, expect, it, vi } from "vitest"
import { deepFreeze } from "./deep-freeze"

describe("deepFreeze 共享深冻结工具", () => {
  it("冻结嵌套对象、readonly 字段与数组，原地修改抛 TypeError", () => {
    const data = {
      id: "stack-1",
      items: [{ name: "n1", tags: ["a", "b"] }],
      fn: () => 42,
    }
    const frozen = deepFreeze(data)
    expect(frozen).toBe(data)
    expect(Object.isFrozen(frozen)).toBe(true)
    expect(Object.isFrozen(frozen.items)).toBe(true)
    expect(Object.isFrozen(frozen.items[0])).toBe(true)
    expect(Object.isFrozen(frozen.items[0]!.tags)).toBe(true)
    expect(frozen.fn()).toBe(42)
    expect(() => (frozen.items as Array<{ name: string; tags: string[] }>).push({ name: "n2", tags: [] })).toThrow(TypeError)
  })

  it("安全处理环形引用与外层已浅冻结容器，不触发 getter 且不破坏 TypedArray", () => {
    const cyclic: { self?: unknown; nested: { ok: boolean } } = { nested: { ok: true } }
    cyclic.self = cyclic
    expect(() => deepFreeze(cyclic)).not.toThrow()
    expect(Object.isFrozen(cyclic)).toBe(true)
    expect(Object.isFrozen(cyclic.nested)).toBe(true)

    const outerShallow = Object.freeze({ child: { count: 1 } })
    deepFreeze(outerShallow)
    expect(Object.isFrozen(outerShallow.child)).toBe(true)

    const getterSpy = vi.fn(() => ({ x: 1 }))
    const withGetter = {}
    Object.defineProperty(withGetter, "lazy", { get: getterSpy, enumerable: true })
    deepFreeze(withGetter)
    expect(getterSpy).not.toHaveBeenCalled()

    const buf = new Uint8Array([1, 2, 3])
    expect(() => deepFreeze({ buf })).not.toThrow()
    expect(deepFreeze(null)).toBeNull()
    expect(deepFreeze("raw")).toBe("raw")
  })
})
