/**
 * deep-chapter-track-b-polish.ts — 阶段5.7 Track B 可选文学抛光与 Track L9 自动抬分统一入口
 *
 * 从 deep-chapter-review-repair-helpers.ts 拆出以保持 helpers 模块低于 1200 行阈值（C-02），
 * 并委派给 deep-chapter-l9-lifter.ts 执行单轮兼容润色或多轮 Track L9 自动抬分闭环。
 */
import type { TrackL9LiftReport } from "./deep-chapter-l9-lifter"
import type {
  ReviewRepairRuntimeState,
  ReviewRepairSharedContext,
} from "./deep-chapter-review-repair-helpers"

export async function runTrackBLiteraryPolish(
  ctx: ReviewRepairSharedContext,
  state: ReviewRepairRuntimeState,
  knownProperNouns: readonly string[],
  characterNames: readonly string[] = [],
): Promise<TrackL9LiftReport | undefined> {
  const { runTrackL9AutoLifter } = await import("./deep-chapter-l9-lifter")
  return runTrackL9AutoLifter(ctx, state, knownProperNouns, characterNames)
}
