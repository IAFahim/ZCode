import type { ManualClaimPlanClaimResult, ManualClaimPlanPreview } from "@zcode/shared";
import { createServiceLogger } from "#src/logger/serviceLogger.js";

// 限时权益（"Limited-time offer"，手动领取套餐）自动领取。
// 领取走与横幅 Claim 按钮相同的接口（POST /api/v1/zcode-plan/billing/claim）；预览接口
//（GET /api/v1/zcode-plan/billing/preview）只列出当前账号可领取的套餐，没有价格字段，
// 因此这里不做额外的资格判断，只保证三件事：同一套餐不重复领取、领取失败不空转、
// 设置关闭时一次请求都不发。

const serviceLogger = createServiceLogger("offer-auto-claim");

/** 常规检查间隔：活动不急，半小时看一次足够。 */
export const OFFER_CHECK_INTERVAL_MS = 30 * 60_000;
/** 预览拉取失败（网络抖动）后的重试间隔。 */
export const OFFER_ERROR_RETRY_MS = 5 * 60_000;
/** 领取失败（非终态）后的重试间隔。 */
export const OFFER_CLAIM_RETRY_MS = 60 * 60_000;
/** 领取成功 / 终态失败的有效期：之后同一 planId 再出现在预览里就再试一次（周期性活动）。 */
export const OFFER_HANDLED_TTL_MS = 24 * 60 * 60_000;
/** 连续拉取失败达到该次数后退回常规间隔（多半是未登录，不必每 5 分钟打一次）。 */
const OFFER_ERROR_RETRY_LIMIT = 3;
/** 状态表条目上限（防止无界增长）。 */
const OFFER_STATE_MAX_ENTRIES = 200;
/** 定时器最短间隔。 */
const OFFER_MIN_DELAY_MS = 1_000;

/** 未登录：claim 接口在无 token 时直接返回 401。 */
const OFFER_LOGIN_REQUIRED_CODE = 401;
/** 今日领取次数已用完（failureEndsAt 为活动结束时间）。 */
const OFFER_CLAIM_QUOTA_CODE = 1005;
/** 终态：套餐不存在 / 活动已结束 / 已领取 / 不符合资格 / 请求非法。 */
const OFFER_TERMINAL_CODES = new Set([1001, 1002, 1003, 1004, 3001]);

export interface OfferClaimState {
  /** planId → 最近一次领取成功的时刻。 */
  claimedAt: Record<string, number>;
  /** planId → 下次允许尝试的时刻。 */
  retryAt: Record<string, number>;
  /** 下次检查时刻（Unix 毫秒）。 */
  nextCheckAt: number;
}

export function createEmptyOfferClaimState(): OfferClaimState {
  return { claimedAt: {}, retryAt: {}, nextCheckAt: 0 };
}

/** checkpoint 反序列化：形状不对一律当作空状态（最坏情况只是多领取失败一次）。 */
export function normalizeOfferClaimState(raw: unknown): OfferClaimState | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const readMap = (value: unknown): Record<string, number> => {
    if (value === null || typeof value !== "object") return {};
    const out: Record<string, number> = {};
    for (const [key, at] of Object.entries(value as Record<string, unknown>)) {
      if (key && typeof at === "number" && Number.isFinite(at)) out[key] = at;
    }
    return out;
  };
  const nextCheckAt = record.nextCheckAt;
  return {
    claimedAt: readMap(record.claimedAt),
    retryAt: readMap(record.retryAt),
    nextCheckAt: typeof nextCheckAt === "number" && Number.isFinite(nextCheckAt) ? nextCheckAt : 0,
  };
}

/** 此刻应当尝试领取的套餐（保持服务端给出的顺序；跳过刚处理过与仍在重试冷却中的）。 */
export function decideOfferClaims(
  plans: readonly ManualClaimPlanPreview[],
  state: OfferClaimState,
  now: number,
): ManualClaimPlanPreview[] {
  const seen = new Set<string>();
  return plans.filter((plan) => {
    const planId = plan.planId.trim();
    if (!planId || seen.has(planId)) return false;
    seen.add(planId);
    const claimedAt = state.claimedAt[planId];
    if (claimedAt !== undefined && now - claimedAt < OFFER_HANDLED_TTL_MS) return false;
    const retryAt = state.retryAt[planId];
    if (retryAt !== undefined && retryAt > now) return false;
    return true;
  });
}

/**
 * 领取失败后的下次尝试时刻；null = 终态（本周期不再重试）。
 * "今日次数已用完"按活动结束时间重试，其余按固定间隔。
 */
export function resolveOfferClaimRetry(
  code: number,
  failureEndsAt: number | undefined,
  now: number,
): number | null {
  if (OFFER_TERMINAL_CODES.has(code)) return null;
  if (
    code === OFFER_CLAIM_QUOTA_CODE &&
    typeof failureEndsAt === "number" &&
    Number.isFinite(failureEndsAt) &&
    failureEndsAt > now
  ) {
    return failureEndsAt + OFFER_MIN_DELAY_MS;
  }
  return now + OFFER_CLAIM_RETRY_MS;
}

export interface OfferAutoClaimDeps {
  /** 当前账号可领取的套餐（预览接口）。 */
  listPlans: () => Promise<ManualClaimPlanPreview[]>;
  claimPlan: (planId: string) => Promise<ManualClaimPlanClaimResult>;
  /** 设置关闭时为 false：不拉预览、不领取。 */
  readEnabled: () => Promise<boolean>;
  loadState?: () => Promise<unknown>;
  saveState?: (state: OfferClaimState) => Promise<void>;
  /** 领取成功后的联动（刷新 provider 视图，让新权益立即出现在用量里）。失败不影响领取结果。 */
  onClaimed?: (plan: ManualClaimPlanPreview) => void | Promise<void>;
  now?: () => number;
}

export function createOfferAutoClaim(deps: OfferAutoClaimDeps) {
  const now = deps.now ?? (() => Date.now());
  let state = createEmptyOfferClaimState();
  let restored = false;
  let consecutiveErrors = 0;

  async function restore(): Promise<void> {
    if (restored) return;
    restored = true;
    if (!deps.loadState) return;
    try {
      const normalized = normalizeOfferClaimState(await deps.loadState());
      if (normalized) state = normalized;
    } catch (error) {
      serviceLogger.warn("offer claim state restore failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function persist(): Promise<void> {
    if (!deps.saveState) return;
    try {
      await deps.saveState(state);
    } catch (error) {
      serviceLogger.warn("offer claim state save failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function trim(map: Record<string, number>): Record<string, number> {
    const entries = Object.entries(map);
    if (entries.length <= OFFER_STATE_MAX_ENTRIES) return map;
    entries.sort((a, b) => b[1] - a[1]);
    return Object.fromEntries(entries.slice(0, OFFER_STATE_MAX_ENTRIES));
  }

  /** 执行一轮检查；返回本轮领取成功的套餐数。未到下次检查时刻时直接返回 0。 */
  async function check(): Promise<number> {
    await restore();
    const startedAt = now();
    if (startedAt < state.nextCheckAt) return 0;
    let enabled = false;
    try {
      enabled = await deps.readEnabled();
    } catch (error) {
      serviceLogger.warn("offer claim setting read failed, skipping this round", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (!enabled) {
      state.nextCheckAt = startedAt + OFFER_CHECK_INTERVAL_MS;
      return 0;
    }

    let plans: ManualClaimPlanPreview[];
    try {
      plans = await deps.listPlans();
      consecutiveErrors = 0;
    } catch (error) {
      consecutiveErrors += 1;
      state.nextCheckAt =
        startedAt +
        (consecutiveErrors < OFFER_ERROR_RETRY_LIMIT
          ? OFFER_ERROR_RETRY_MS
          : OFFER_CHECK_INTERVAL_MS);
      await persist();
      serviceLogger.warn("offer preview failed, will retry", {
        error: error instanceof Error ? error.message : String(error),
        nextCheckAt: state.nextCheckAt,
      });
      return 0;
    }
    state.nextCheckAt = now() + OFFER_CHECK_INTERVAL_MS;

    let claimed = 0;
    for (const plan of decideOfferClaims(plans, state, now())) {
      let result: ManualClaimPlanClaimResult;
      try {
        result = await deps.claimPlan(plan.planId);
      } catch (error) {
        result = {
          success: false,
          code: -1,
          message: error instanceof Error ? error.message : String(error),
        };
      }
      const at = now();
      const planId = plan.planId.trim();
      if (result.success) {
        claimed += 1;
        state.claimedAt[planId] = at;
        delete state.retryAt[planId];
        serviceLogger.info("offer auto-claimed", {
          planId,
          name: plan.name,
          entitlements: plan.entitlements.map((item) => ({
            showName: item.showName,
            grantUnits: item.grantUnits,
            period: item.period,
          })),
        });
        if (deps.onClaimed) {
          try {
            await deps.onClaimed(plan);
          } catch (error) {
            serviceLogger.warn("offer claimed but provider refresh failed", {
              planId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        continue;
      }
      if (result.code === OFFER_LOGIN_REQUIRED_CODE) {
        // 未登录：不是套餐的问题，也不算活动结束；退回常规间隔，登录后自然领到。
        state.retryAt[planId] = at + OFFER_CLAIM_RETRY_MS;
        state.nextCheckAt = Math.min(state.nextCheckAt, at + OFFER_CHECK_INTERVAL_MS);
        serviceLogger.warn("offer claim skipped, login required", { planId });
        continue;
      }
      const retryAt = resolveOfferClaimRetry(result.code, result.failureEndsAt, at);
      state.retryAt[planId] = retryAt ?? at + OFFER_HANDLED_TTL_MS;
      serviceLogger.warn("offer claim failed", {
        planId,
        code: result.code,
        message: result.message,
        terminal: retryAt === null,
        retryAt: state.retryAt[planId],
      });
    }

    state.claimedAt = trim(state.claimedAt);
    state.retryAt = trim(state.retryAt);
    await persist();
    return claimed;
  }

  return {
    check,
    /** 距下次检查的毫秒数（1 秒 – 常规间隔）。 */
    nextCheckDelayMs(): number {
      return Math.min(
        OFFER_CHECK_INTERVAL_MS,
        Math.max(OFFER_MIN_DELAY_MS, state.nextCheckAt - now()),
      );
    },
  };
}

export type OfferAutoClaim = ReturnType<typeof createOfferAutoClaim>;
