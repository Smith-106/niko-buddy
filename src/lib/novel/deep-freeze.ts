/**
 * deep-freeze.ts — 通用递归深冻结工具（纯函数，零 IO / 零副作用）。
 *
 * 特性：
 *   - 使用 WeakSet 防止环形引用无限递归；
 *   - 遍历数组、不可枚举/只读数据属性及嵌套对象（含外层已浅冻结但内层未冻结的容器）；
 *   - 跳过原始类型、函数值及访问器 getter，并对 TypedArray 豁免 Object.freeze 防止 TypeError。
 */
export function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || typeof value !== "object") {
    return value
  }
  const obj = value as object
  if (seen.has(obj)) {
    return value
  }
  seen.add(obj)

  if (!ArrayBuffer.isView(obj) && !Object.isFrozen(obj)) {
    Object.freeze(obj)
  }

  for (const key of Reflect.ownKeys(obj)) {
    const desc = Object.getOwnPropertyDescriptor(obj, key)
    if (desc && "value" in desc) {
      deepFreeze(desc.value, seen)
    }
  }
  return value
}
