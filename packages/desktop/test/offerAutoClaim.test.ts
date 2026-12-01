import { describe, expect, it, vi } from "vitest";
import type { ManualClaimPlanClaimResult, ManualClaimPlanPreview } from "@zcode/shared";
import {
  createEmptyOfferClaimState,
  createOfferAutoClaim,
  decideOfferClaims,
  normalizeOfferClaimState,
  resolveOfferClaimRetry,
  OFFER_CHECK_INTERVAL_MS,
  OFFER_CLAIM_RETRY_MS,
  OFFER_ERROR_RETRY_MS,
  OFFER_HANDLED_TTL_MS,
} from "@zcode/services/node";

// 限时权益自动领取（每周 / 节日活动套餐）：启动后自动领取，同一套餐不重复领，失败不空转。

const NOW = 1_700_000_000_000;

function plan(planId: string, name = planId): ManualClaimPlanPreview {
  return {
    planId,
    name,
    description: "",
    priority: 0,
    entitlements: [
      {
        entitlementId: `${planId}-entitlement`,
        showName: "5h reset",
        meter: "reset",
        unitType: "count",
        capabilities: [],
        grantUnits: 1,
        period: "P5H",
        priority: 0,
      },
    ],
  };
}

const ok = (): ManualClaimPlanClaimResult => ({ success: true, code: 0, message: "ok" });
const fail = (code: number, failureEndsAt?: number): ManualClaimPlanClaimResult => ({
  success: false,
  code,
  message: "failed",
  failureEndsAt,
});

describe("decideOfferClaims", () => {
  it("按服务端顺序返回可领取的套餐；刚领过（24 小时内）与仍在重试冷却中的跳过", () => {
    const state = createEmptyOfferClaimState();
    state.claimedAt.weekly = NOW - 60_000;
    state.retryAt.special = NOW + 60_000;
    state.retryAt.expired = NOW - 1;
    expect(
      decideOfferClaims(
        [plan("weekly"), plan("special"), plan("expired"), plan("new")],
        state,
        NOW,
      ).map((item) => item.planId),
    ).toEqual(["expired", "new"]);
    // 24 小时后同一套餐再次出现（周期性活动）：再试一次。
    state.claimedAt.weekly = NOW - OFFER_HANDLED_TTL_MS;
    expect(decideOfferClaims([plan("weekly")], state, NOW)).toHaveLength(1);
  });

  it("重复 / 空白 planId 去重；冷却刚好到期即可领取", () => {
    const state = createEmptyOfferClaimState();
    state.retryAt.special = NOW;
    const plans = [plan("weekly"), plan(" weekly "), plan("   "), plan("special")];
    expect(decideOfferClaims(plans, state, NOW).map((item) => item.planId)).toEqual([
      "weekly",
      "special",
    ]);
  });
});

describe("resolveOfferClaimRetry", () => {
  it("终态码不再重试；今日次数已用完按活动结束时间重试；其余 1 小时后重试", () => {
    for (const code of [1001, 1002, 1003, 1004, 3001]) {
      expect(resolveOfferClaimRetry(code, undefined, NOW), String(code)).toBeNull();
    }
    expect(resolveOfferClaimRetry(1005, NOW + 3 * 60 * 60_000, NOW)).toBe(
      NOW + 3 * 60 * 60_000 + 1_000,
    );
    // 活动结束时间已过 / 缺失：按固定间隔。
    expect(resolveOfferClaimRetry(1005, NOW - 1, NOW)).toBe(NOW + OFFER_CLAIM_RETRY_MS);
    expect(resolveOfferClaimRetry(1005, undefined, NOW)).toBe(NOW + OFFER_CLAIM_RETRY_MS);
    expect(resolveOfferClaimRetry(-1, undefined, NOW)).toBe(NOW + OFFER_CLAIM_RETRY_MS);
  });
});

describe("normalizeOfferClaimState", () => {
  it("非对象 → null；字段里不是有限数字的条目丢弃", () => {
    expect(normalizeOfferClaimState(null)).toBeNull();
    expect(normalizeOfferClaimState("x")).toBeNull();
    expect(normalizeOfferClaimState([1])).toBeNull();
    expect(
      normalizeOfferClaimState({
        claimedAt: { a: 5, b: "no", c: Number.NaN, "": 7 },
        retryAt: "garbage",
        nextCheckAt: "soon",
      }),
    ).toEqual({ claimedAt: { a: 5 }, retryAt: {}, nextCheckAt: 0 });
  });
});

describe("createOfferAutoClaim.check", () => {
  function createHarness(options: { enabled?: boolean; saved?: unknown } = {}) {
    let clock = NOW;
    let enabled = options.enabled ?? true;
    let saved: unknown = options.saved;
    const plans: ManualClaimPlanPreview[] = [plan("weekly"), plan("special")];
    const results = new Map<string, ManualClaimPlanClaimResult | "throw">();
    const listPlans = vi.fn(async () => plans);
    const claimPlan = vi.fn(async (planId: string): Promise<ManualClaimPlanClaimResult> => {
      const result = results.get(planId) ?? ok();
      if (result === "throw") throw new Error("ECONNRESET");
      return result;
    });
    const onClaimed = vi.fn(async () => {});
    const autoClaim = createOfferAutoClaim({
      listPlans,
      claimPlan,
      readEnabled: async () => enabled,
      loadState: async () => saved,
      saveState: async (state) => {
        saved = structuredClone(state);
      },
      onClaimed,
      now: () => clock,
    });
    return {
      autoClaim,
      plans,
      results,
      listPlans,
      claimPlan,
      onClaimed,
      advance: (ms: number) => {
        clock += ms;
      },
      disable: () => {
        enabled = false;
      },
      saved: () => saved,
    };
  }

  it("领取所有可领的套餐各一次；之后半小时内不再发请求；24 小时内同一套餐不再领", async () => {
    const h = createHarness();
    expect(await h.autoClaim.check()).toBe(2);
    expect(h.claimPlan.mock.calls.map((call) => call[0])).toEqual(["weekly", "special"]);
    expect(h.onClaimed).toHaveBeenCalledTimes(2);

    expect(await h.autoClaim.check()).toBe(0);
    expect(h.listPlans).toHaveBeenCalledTimes(1);
    expect(h.autoClaim.nextCheckDelayMs()).toBe(OFFER_CHECK_INTERVAL_MS);

    h.advance(OFFER_CHECK_INTERVAL_MS);
    expect(await h.autoClaim.check()).toBe(0);
    expect(h.listPlans).toHaveBeenCalledTimes(2);
    expect(h.claimPlan).toHaveBeenCalledTimes(2);
    expect(h.onClaimed).toHaveBeenCalledTimes(2);
  });

  it("设置关闭：不拉预览、不领取", async () => {
    const h = createHarness({ enabled: false });
    expect(await h.autoClaim.check()).toBe(0);
    expect(h.listPlans).not.toHaveBeenCalled();
    expect(h.claimPlan).not.toHaveBeenCalled();
    h.advance(OFFER_ERROR_RETRY_MS);
    await h.autoClaim.check();
    expect(h.listPlans).not.toHaveBeenCalled();
  });

  it("预览拉取失败：前两次 5 分钟后重试，之后退回半小时", async () => {
    const h = createHarness();
    h.listPlans.mockRejectedValue(new Error("fetch failed"));
    await h.autoClaim.check();
    expect(h.autoClaim.nextCheckDelayMs()).toBe(OFFER_ERROR_RETRY_MS);
    h.advance(OFFER_ERROR_RETRY_MS);
    await h.autoClaim.check();
    expect(h.autoClaim.nextCheckDelayMs()).toBe(OFFER_ERROR_RETRY_MS);
    h.advance(OFFER_ERROR_RETRY_MS);
    await h.autoClaim.check();
    expect(h.autoClaim.nextCheckDelayMs()).toBe(OFFER_CHECK_INTERVAL_MS);
    expect(h.claimPlan).not.toHaveBeenCalled();
  });

  it("领取失败：今日次数已用完按活动结束时间重试；终态 24 小时内不再试；未登录 1 小时后重试", async () => {
    const h = createHarness();
    h.results.set("weekly", fail(1005, NOW + 2 * 60 * 60_000));
    h.results.set("special", fail(1002));
    expect(await h.autoClaim.check()).toBe(0);
    expect(h.onClaimed).not.toHaveBeenCalled();
    const saved = h.saved() as { retryAt: Record<string, number> };
    expect(saved.retryAt.weekly).toBe(NOW + 2 * 60 * 60_000 + 1_000);
    expect(saved.retryAt.special).toBe(NOW + OFFER_HANDLED_TTL_MS);

    h.advance(OFFER_CHECK_INTERVAL_MS);
    await h.autoClaim.check();
    expect(h.claimPlan).toHaveBeenCalledTimes(2);
    // 活动结束：weekly 再试（这次成功），special（终态）仍不试。
    h.results.set("weekly", ok());
    h.advance(2 * 60 * 60_000);
    expect(await h.autoClaim.check()).toBe(1);
    expect(h.claimPlan.mock.calls.map((call) => call[0])).toEqual(["weekly", "special", "weekly"]);

    const login = createHarness();
    login.results.set("weekly", fail(401));
    login.results.set("special", fail(401));
    await login.autoClaim.check();
    const loginState = login.saved() as { retryAt: Record<string, number> };
    expect(loginState.retryAt.weekly).toBe(NOW + OFFER_CLAIM_RETRY_MS);
  });

  it("领取接口抛错按失败处理；领取成功后的联动失败不影响结果", async () => {
    const h = createHarness();
    h.results.set("special", "throw");
    h.onClaimed.mockRejectedValueOnce(new Error("provider offline"));
    expect(await h.autoClaim.check()).toBe(1);
    const saved = h.saved() as {
      retryAt: Record<string, number>;
      claimedAt: Record<string, number>;
    };
    expect(saved.retryAt.special).toBe(NOW + OFFER_CLAIM_RETRY_MS);
    expect(saved.claimedAt.weekly).toBe(NOW);
  });

  it("重启后恢复 checkpoint：已领取的套餐不再重复领", async () => {
    const first = createHarness();
    await first.autoClaim.check();
    const h = createHarness({ saved: first.saved() });
    h.advance(OFFER_CHECK_INTERVAL_MS);
    expect(await h.autoClaim.check()).toBe(0);
    expect(h.claimPlan).not.toHaveBeenCalled();
  });
});
