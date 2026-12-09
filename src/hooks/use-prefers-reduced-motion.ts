import { useEffect, useState } from "react"

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)"

/** 监听用户系统「减少动态效果」偏好（WCAG 2.3.3），用于控制 SVG SMIL 与 JS 滚动降级。 */
export function prefersReducedMotionNow(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false
  }
  return window.matchMedia(REDUCED_MOTION_QUERY).matches
}

export function preferredScrollBehavior(): ScrollBehavior {
  return prefersReducedMotionNow() ? "auto" : "smooth"
}

export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() => prefersReducedMotionNow())

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return
    }
    const media = window.matchMedia(REDUCED_MOTION_QUERY)
    const onChange = () => setReduced(media.matches)
    setReduced(media.matches)
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", onChange)
      return () => media.removeEventListener("change", onChange)
    }
    media.addListener(onChange)
    return () => media.removeListener(onChange)
  }, [])

  return reduced
}
