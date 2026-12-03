import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UsageEntitlementSnapshot } from "@zcode/shared";
import {
  START_PLAN_POOL_MAX_AGE_MS,
  resolveStartPlanPool,
  resolveSubagentStartPlanOverrides,
  resolveSubagentStartPlanProviderId,
} from "@zcode/shared";
import {
  createSubagentRuntimeConfigCache,
  createSubagentStartPlanRoute,
} from "@zcode/services/node";

// 内置子代理 Start Plan 自动路由：规则在 shared（Host 运行时快照与设置页共用），这里钉住
// 「有余额走池、明确用尽回退、余额未知不介入」三种结果，以及刷新器对查询失败的处理。

const START_PLAN = "account:zai-start-plan";
const PAID = "account:zai-individual-coding-plan";
const NOW = 1_800_000_000_000;

function snapshot(overrides: Partial<UsageEntitlementSnapshot> = {}): UsageEntitlementSnapshot {
  return {
    generatedAt: NOW,
    serverTime: NOW - 1_000,
    authenticated: true,
    provider: { id: START_PLAN, name: "Z.ai Start Plan" },
    remaining: null,
    subscription: null,
    quota: {
      level: null,
      limits: [
        {
          type: "TOKENS_LIMIT",
          bucketId: "weekly",
          meter: "model_usage",
          periodStart: NOW - 86_400_000,
          periodEnd: NOW + 86_400_000,
          number: 500,
          remaining: 200,
          usageDetails: [
            { modelCode: "model:GLM-5.3-Flash", usage: 300 },
            { modelCode: "GLM_4.7", usage: 0 },
          ],
        },
      ],
    },
    ...overrides,
  };
}

function emptySnapshot(): UsageEntitlementSnapshot {
  const base = snapshot();
  return {
    ...base,
    quota: { level: null, limits: [{ ...base.quota!.limits[0], remaining: 0 }] },
  };
}

describe("resolveStartPlanPool", () => {
  it("只认这家 Start Plan 自己的快照", () => {
    expect(resolveStartPlanPool(null, START_PLAN, NOW)).toEqual({ state: "unknown" });
    expect(
      resolveStartPlanPool(snapshot({ provider: { id: PAID, name: "paid" } }), START_PLAN, NOW),
    ).toEqual({ state: "unknown" });
  });

  it("未登录 / 查询失败 / 过期都算未知", () => {
    expect(resolveStartPlanPool(snapshot({ authenticated: false }), START_PLAN, NOW)).toEqual({
      state: "unknown",
    });
    expect(
      resolveStartPlanPool(snapshot({ unavailableReason: "unavailable" }), START_PLAN, NOW),
    ).toEqual({ state: "unknown" });
    expect(
      resolveStartPlanPool(snapshot(), START_PLAN, NOW + START_PLAN_POOL_MAX_AGE_MS + 1),
    ).toEqual({ state: "unknown" });
  });

  it("有余额的桶给出模型目录写法，去重并保持服务端顺序", () => {
    expect(resolveStartPlanPool(snapshot(), START_PLAN, NOW)).toEqual({
      state: "usable",
      providerId: START_PLAN,
      modelIds: ["GLM-5.3-Flash", "GLM-4.7"],
    });
  });

  it("桶用尽或周期已过都不算有余额", () => {
    expect(resolveStartPlanPool(emptySnapshot(), START_PLAN, NOW)).toEqual({
      state: "empty",
      providerId: START_PLAN,
    });
    const base = snapshot();
    const expired = {
      ...base,
      quota: { level: null, limits: [{ ...base.quota!.limits[0], periodEnd: NOW - 5_000 }] },
    };
    expect(resolveStartPlanPool(expired, START_PLAN, NOW)).toEqual({
      state: "empty",
      providerId: START_PLAN,
    });
  });

  it("没有 remaining 时看百分比", () => {
    const base = snapshot();
    const ratioOnly = {
      ...base,
      quota: {
        level: null,
        limits: [
          {
            ...base.quota!.limits[0],
            remaining: undefined,
            percentage: 12,
            usageDetails: [{ modelCode: "GLM-5.3-Flash", usage: 1 }],
          },
        ],
      },
    };
    expect(resolveStartPlanPool(ratioOnly, START_PLAN, NOW)).toMatchObject({ state: "usable" });
  });
});

describe("resolveSubagentStartPlanOverrides", () => {
  const stored = {
    "general-purpose": {
      providerId: PAID,
      modelId: "GLM-5.4",
      options: { reasoningLevel: "max" },
    },
    Explore: { providerId: PAID, modelId: "GLM-5.3-Flash" },
  };

  it("开关关闭或余额未知时原样返回用户保存的覆盖", () => {
    for (const input of [
      { stored, enabled: false, pool: { state: "unknown" as const } },
      { stored, enabled: true, pool: { state: "unknown" as const } },
    ]) {
      const result = resolveSubagentStartPlanOverrides(input);
      expect(result).toEqual(stored);
      expect(result).not.toBe(stored);
    }
  });

  it("池里有余额：原模型在池里就沿用，不在就换池里的 Flash；思考档位沿用", () => {
    expect(
      resolveSubagentStartPlanOverrides({
        stored,
        enabled: true,
        pool: { state: "usable", providerId: START_PLAN, modelIds: ["GLM-5.3-Flash"] },
      }),
    ).toEqual({
      "general-purpose": {
        providerId: START_PLAN,
        modelId: "GLM-5.3-Flash",
        options: { reasoningLevel: "max" },
      },
      Explore: { providerId: START_PLAN, modelId: "GLM-5.3-Flash" },
    });
    expect(
      resolveSubagentStartPlanOverrides({
        stored,
        enabled: true,
        pool: {
          state: "usable",
          providerId: START_PLAN,
          modelIds: ["GLM-5.4", "GLM-5.3-Flash"],
        },
      }),
    ).toMatchObject({
      "general-purpose": { providerId: START_PLAN, modelId: "GLM-5.4" },
    });
  });

  it("没有手动覆盖时也走池，没有 Flash 就取池里的第一个模型", () => {
    expect(
      resolveSubagentStartPlanOverrides({
        stored: {},
        enabled: true,
        pool: { state: "usable", providerId: START_PLAN, modelIds: ["glm-5.3", "GLM-5.3-Flash"] },
      }),
    ).toEqual({
      "general-purpose": { providerId: START_PLAN, modelId: "GLM-5.3-Flash" },
      Explore: { providerId: START_PLAN, modelId: "GLM-5.3-Flash" },
    });
    expect(
      resolveSubagentStartPlanOverrides({
        stored: {},
        enabled: true,
        pool: { state: "usable", providerId: START_PLAN, modelIds: ["glm-5.3"] },
      }).Explore,
    ).toEqual({ providerId: START_PLAN, modelId: "glm-5.3" });
  });

  it("池已用尽：回到手动选择，钉在 Start Plan 上的那几项改为跟随父会话", () => {
    expect(
      resolveSubagentStartPlanOverrides({
        stored: { ...stored, Explore: { providerId: START_PLAN, modelId: "GLM-5.3-Flash" } },
        enabled: true,
        pool: { state: "empty", providerId: START_PLAN },
      }),
    ).toEqual({ "general-purpose": stored["general-purpose"] });
  });
});

describe("resolveSubagentStartPlanProviderId", () => {
  it("跟随手动覆盖所属的家族，一项都没有时按 Z.AI", () => {
    expect(
      resolveSubagentStartPlanProviderId({ Explore: { providerId: PAID, modelId: "m" } }),
    ).toBe(START_PLAN);
    expect(
      resolveSubagentStartPlanProviderId({
        "general-purpose": {
          providerId: "account:bigmodel-individual-coding-plan",
          modelId: "m",
        },
      }),
    ).toBe("account:bigmodel-start-plan");
    expect(resolveSubagentStartPlanProviderId({})).toBe(START_PLAN);
  });
});

describe("createSubagentStartPlanRoute", () => {
  function setup(
    options: {
      enabled?: boolean;
      snapshot?: UsageEntitlementSnapshot | Error;
    } = {},
  ) {
    const applied: unknown[] = [];
    const getEntitlementSnapshot = vi.fn(async () => {
      if (options.snapshot instanceof Error) throw options.snapshot;
      return options.snapshot ?? snapshot();
    });
    const route = createSubagentStartPlanRoute({
      readInput: async () => ({
        enabled: options.enabled ?? true,
        stored: { Explore: { providerId: PAID, modelId: "GLM-5.3-Flash" } },
      }),
      getEntitlementSnapshot,
      apply: (next) => applied.push(next),
      now: () => NOW,
    });
    return { route, applied, getEntitlementSnapshot };
  }

  it("开关关闭时不查额度，发布「不介入」", async () => {
    const { route, applied, getEntitlementSnapshot } = setup({ enabled: false });
    await route.refresh();
    expect(getEntitlementSnapshot).not.toHaveBeenCalled();
    expect(applied).toEqual([{ enabled: false, pool: { state: "unknown" } }]);
    route.stop();
  });

  it("按手动覆盖的家族查池并发布可用模型", async () => {
    const { route, applied, getEntitlementSnapshot } = setup();
    await route.refresh();
    expect(getEntitlementSnapshot).toHaveBeenCalledWith({ preferredProviderId: START_PLAN });
    expect(applied).toEqual([
      {
        enabled: true,
        pool: { state: "usable", providerId: START_PLAN, modelIds: ["GLM-5.3-Flash", "GLM-4.7"] },
      },
    ]);
    route.stop();
  });

  it("查询失败时沿用上一份成功快照，过期后才转为未知", async () => {
    let clock = NOW;
    let failing = false;
    const applied: unknown[] = [];
    const route = createSubagentStartPlanRoute({
      readInput: async () => ({ enabled: true, stored: {} }),
      getEntitlementSnapshot: async () => {
        if (failing) throw new Error("network down");
        return snapshot();
      },
      apply: (next) => applied.push(next),
      now: () => clock,
    });
    await route.refresh();
    failing = true;
    await route.refresh();
    expect(applied.at(-1)).toMatchObject({ pool: { state: "usable" } });
    clock = NOW + START_PLAN_POOL_MAX_AGE_MS + 1;
    await route.refresh();
    expect(applied.at(-1)).toEqual({ enabled: true, pool: { state: "unknown" } });
    route.stop();
  });

  it("start 立即刷新一次，stop 后不再刷新", async () => {
    vi.useFakeTimers();
    try {
      const { route, getEntitlementSnapshot } = setup();
      route.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(getEntitlementSnapshot).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(getEntitlementSnapshot).toHaveBeenCalledTimes(2);
      route.stop();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(getEntitlementSnapshot).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("运行时快照套用自动路由", () => {
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it("设置页与运行时读到同一份生效覆盖，用户保存的选择不被改写", async () => {
    const root = await mkdtemp(join(tmpdir(), "subagent-start-plan-route-"));
    roots.push(root);
    const state = {
      disabledAgentIds: [],
      builtInModelSelectionOverrides: {
        "general-purpose": { providerId: PAID, modelId: "GLM-5.4" },
      },
      pluginAgentModelSelectionOverrides: {},
    };
    const cache = createSubagentRuntimeConfigCache({
      readUserRoot: async () => join(root, "user-agents"),
      readStatePath: async () => join(root, "agents-state.json"),
      readState: async () => state,
    });
    const workspace = { workspacePath: root };
    await cache.prepare(workspace);
    await expect(cache.read(workspace)).resolves.toMatchObject({
      builtInModelSelectionOverrides: {
        "general-purpose": { providerId: PAID, modelId: "GLM-5.4" },
      },
    });
    cache.setStartPlanRoute({
      enabled: true,
      pool: { state: "usable", providerId: START_PLAN, modelIds: ["GLM-5.3-Flash"] },
    });
    const effective = {
      "general-purpose": { providerId: START_PLAN, modelId: "GLM-5.3-Flash" },
      Explore: { providerId: START_PLAN, modelId: "GLM-5.3-Flash" },
    };
    await expect(cache.read(workspace)).resolves.toMatchObject({
      builtInModelSelectionOverrides: effective,
    });
    expect(cache.effectiveBuiltInOverrides(state.builtInModelSelectionOverrides)).toEqual(
      effective,
    );
    expect(state.builtInModelSelectionOverrides["general-purpose"].providerId).toBe(PAID);
    cache.setStartPlanRoute({ enabled: true, pool: { state: "empty", providerId: START_PLAN } });
    await expect(cache.read(workspace)).resolves.toMatchObject({
      builtInModelSelectionOverrides: {
        "general-purpose": { providerId: PAID, modelId: "GLM-5.4" },
      },
    });
    cache.dispose();
  });
});
