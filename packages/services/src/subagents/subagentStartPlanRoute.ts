import type {
  BuiltInSubagentModelSelectionOverrides,
  StartPlanPoolResolution,
  UsageEntitlementRequest,
  UsageEntitlementSnapshot,
} from "@zcode/shared";
import { resolveStartPlanPool, resolveSubagentStartPlanProviderId } from "@zcode/shared";
import { createServiceLogger } from "#src/logger/serviceLogger.js";

const logger = createServiceLogger("subagentStartPlanRoute");

/** 额度池变化的传播延迟上限：用尽后最多两分钟内，新起的子代理回到付费套餐。 */
export const START_PLAN_ROUTE_REFRESH_MS = 120_000;

export interface SubagentStartPlanRoute {
  enabled: boolean;
  pool: StartPlanPoolResolution;
}

export interface SubagentStartPlanRouteDependencies {
  /** 当前设置开关与用户保存的内置覆盖（后者决定查哪一家 Start Plan）。 */
  readInput(): Promise<{
    enabled: boolean;
    stored: BuiltInSubagentModelSelectionOverrides;
  }>;
  getEntitlementSnapshot(request: UsageEntitlementRequest): Promise<UsageEntitlementSnapshot>;
  apply(route: SubagentStartPlanRoute): void;
  refreshMs?: number;
  now?: () => number;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 周期性把 Start Plan 额度池解析成内置子代理路由并发布到运行时快照。
 *
 * 查询失败时沿用上一次成功的快照（由 resolveStartPlanPool 按年龄判定是否过期），不因为一次
 * 网络抖动把子代理甩回付费套餐；开关关闭时不发任何请求。
 */
export function createSubagentStartPlanRoute(deps: SubagentStartPlanRouteDependencies) {
  const refreshMs = deps.refreshMs ?? START_PLAN_ROUTE_REFRESH_MS;
  const now = deps.now ?? (() => Date.now());
  let lastGood: UsageEntitlementSnapshot | null = null;
  let inflight: Promise<void> | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;

  async function run() {
    try {
      const { enabled, stored } = await deps.readInput();
      if (!enabled) {
        lastGood = null;
        deps.apply({ enabled: false, pool: { state: "unknown" } });
        return;
      }
      const providerId = resolveSubagentStartPlanProviderId(stored);
      let snapshot = lastGood?.provider?.id === providerId ? lastGood : null;
      try {
        snapshot = await deps.getEntitlementSnapshot({ preferredProviderId: providerId });
        lastGood = snapshot;
      } catch (error) {
        logger.debug(undefined, "Start Plan 额度池查询失败，沿用上一份快照", {
          error: describeError(error),
          providerId,
        });
      }
      deps.apply({ enabled: true, pool: resolveStartPlanPool(snapshot, providerId, now()) });
    } catch (error) {
      logger.warn(undefined, "子代理 Start Plan 自动路由刷新失败", {
        error: describeError(error),
      });
    }
  }

  let rerunRequested = false;
  async function refresh(): Promise<void> {
    // 正在刷新时只记一次「补一轮」，让最后一次调用看到最新输入，又不并发打额度接口。
    if (inflight) {
      rerunRequested = true;
      await inflight;
      return;
    }
    try {
      do {
        rerunRequested = false;
        inflight = run().finally(() => {
          inflight = null;
        });
        await inflight;
      } while (rerunRequested);
    } finally {
      inflight = null;
    }
  }

  return {
    refresh,
    start() {
      if (timer) return;
      void refresh();
      timer = setInterval(() => void refresh(), refreshMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}
