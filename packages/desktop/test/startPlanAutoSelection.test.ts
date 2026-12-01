import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelSelectionView } from "@zcode/provider";
import {
  BUILTIN_MODEL_PROVIDER_IDS,
  type ModelSelection,
  type UsageEntitlementSnapshot,
  type UsageQuotaLimit,
} from "@zcode/shared";
import {
  resolveStartPlanAutoSelection,
  resolveStartPlanRecommendation,
} from "@/lib/startPlanRecommendation.js";
import { USAGE_ENTITLEMENT_ACCESS_REFRESH_MS } from "@/lib/usageEntitlementRefreshPolicy.js";

// 发送时 Start Plan 自动选择的纯逻辑回归（startPlanAutoSwitchEnabled，缺省开启）。
// 约定：返回 null = 不介入（调用方按原选择提交，或走关闭自动切换时的推荐弹窗）。

const ZAI_INDIVIDUAL = BUILTIN_MODEL_PROVIDER_IDS.zaiIndividualCodingPlan;
const ZAI_TEAM = BUILTIN_MODEL_PROVIDER_IDS.zaiTeamCodingPlan;
const ZAI_START = BUILTIN_MODEL_PROVIDER_IDS.zaiStartPlan;
const MODEL = "glm-5";
const LEVEL = "high";
const NOW = 1_760_000_000_000;
const HOUR = 3_600_000;

interface ProviderSpec {
  providerId: string;
  reasoningLevels?: readonly string[];
  modelIds?: readonly string[];
}

function buildView(providers: readonly ProviderSpec[]): ModelSelectionView {
  return {
    revision: 1,
    providers: providers.map((spec) => ({
      providerId: spec.providerId,
      config: {},
      models: (spec.modelIds ?? [MODEL]).map((modelId) => ({
        modelId,
        config: {
          optionSpecs: { reasoningLevel: { values: [...(spec.reasoningLevels ?? [LEVEL])] } },
        },
      })),
    })),
  } as unknown as ModelSelectionView;
}

function buildBucket(overrides: Partial<UsageQuotaLimit> = {}): UsageQuotaLimit {
  return {
    type: "TOKENS_LIMIT",
    percentage: 50,
    usageDetails: [{ modelCode: MODEL, usage: 10 }],
    periodStart: NOW - HOUR,
    periodEnd: NOW + HOUR,
    ...overrides,
  };
}

function buildSnapshot(
  overrides: Partial<UsageEntitlementSnapshot> = {},
): UsageEntitlementSnapshot {
  return {
    generatedAt: NOW,
    authenticated: true,
    provider: { id: ZAI_START, name: "Z.ai Start Plan" },
    remaining: null,
    subscription: null,
    quota: { level: null, limits: [] },
    ...overrides,
  };
}

function buildQuotaSnapshot(...limits: UsageQuotaLimit[]): UsageEntitlementSnapshot {
  return buildSnapshot({ quota: { level: null, limits } });
}

function selection(providerId: string): ModelSelection {
  return { providerId, modelId: MODEL, options: { reasoningLevel: LEVEL } };
}

const AUTO_ON = { startPlanAutoSwitchEnabled: true };
const AUTO_OFF = { startPlanAutoSwitchEnabled: false };
const TEAM_SELECTED = {
  startPlanAutoSwitchEnabled: true,
  providerFamilyConnectionSelections: {
    zai: {
      kind: "team-coding-plan" as const,
      productId: "product-1",
      organizationId: "org-1",
      projectId: "project-1",
    },
  },
};

const WITH_BALANCE = buildBucket({ remaining: 40, number: 100 });
const EXHAUSTED = buildBucket({ remaining: 0, number: 100 });
const FULL_VIEW = buildView([
  { providerId: ZAI_START },
  { providerId: ZAI_INDIVIDUAL },
  { providerId: ZAI_TEAM },
]);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("付费套餐 → Start Plan", () => {
  it("同一模型在 Start Plan 有额度：直接改用 Start Plan，模型与思考档位不变", () => {
    const chosen = resolveStartPlanAutoSelection(
      selection(ZAI_INDIVIDUAL),
      FULL_VIEW,
      buildQuotaSnapshot(WITH_BALANCE),
      AUTO_ON,
    );
    expect(chosen).toEqual(selection(ZAI_START));
  });

  it("设置缺省（老配置没有该字段）视为开启", () => {
    const chosen = resolveStartPlanAutoSelection(
      selection(ZAI_INDIVIDUAL),
      FULL_VIEW,
      buildQuotaSnapshot(WITH_BALANCE),
      {},
    );
    expect(chosen).toEqual(selection(ZAI_START));
  });

  it("Start Plan 没有该模型的余额，或根本没有该模型的桶：不切换", () => {
    expect(
      resolveStartPlanAutoSelection(
        selection(ZAI_INDIVIDUAL),
        FULL_VIEW,
        buildQuotaSnapshot(EXHAUSTED),
        AUTO_ON,
      ),
    ).toBeNull();
    expect(
      resolveStartPlanAutoSelection(selection(ZAI_INDIVIDUAL), FULL_VIEW, buildSnapshot(), AUTO_ON),
    ).toBeNull();
  });

  it("Start Plan 不提供该模型或不支持当前思考档位：不切换", () => {
    const snapshot = buildQuotaSnapshot(WITH_BALANCE);
    const levelUnsupported = buildView([
      { providerId: ZAI_INDIVIDUAL },
      { providerId: ZAI_START, reasoningLevels: ["low"] },
    ]);
    const modelMissing = buildView([
      { providerId: ZAI_INDIVIDUAL },
      { providerId: ZAI_START, modelIds: ["glm-4.7"] },
    ]);
    expect(
      resolveStartPlanAutoSelection(selection(ZAI_INDIVIDUAL), levelUnsupported, snapshot, AUTO_ON),
    ).toBeNull();
    expect(
      resolveStartPlanAutoSelection(selection(ZAI_INDIVIDUAL), modelMissing, snapshot, AUTO_ON),
    ).toBeNull();
  });

  it("自定义供应商与 Start Plan 无关：不介入", () => {
    const custom: ModelSelection = { providerId: "openai", modelId: "gpt-5" };
    expect(
      resolveStartPlanAutoSelection(custom, FULL_VIEW, buildQuotaSnapshot(WITH_BALANCE), AUTO_ON),
    ).toBeNull();
  });
});

describe("Start Plan 用尽 → 回落付费套餐", () => {
  it("额度桶全部用尽：回落到同一家族的付费套餐，模型与思考档位不变", () => {
    const chosen = resolveStartPlanAutoSelection(
      selection(ZAI_START),
      FULL_VIEW,
      buildQuotaSnapshot(EXHAUSTED),
      AUTO_ON,
    );
    expect(chosen).toEqual(selection(ZAI_INDIVIDUAL));
  });

  it("多个桶只要还有一个有余额就不算用尽", () => {
    const chosen = resolveStartPlanAutoSelection(
      selection(ZAI_START),
      FULL_VIEW,
      buildQuotaSnapshot(EXHAUSTED, buildBucket({ remaining: 5 })),
      AUTO_ON,
    );
    expect(chosen).toBeNull();
  });

  it("快照里已经没有该模型的桶（套餐结束 / 不再覆盖）：同样回落", () => {
    const planEnded = buildSnapshot({
      unavailableReason: "no_plan",
      quota: {
        level: null,
        limits: [buildBucket({ usageDetails: [{ modelCode: "glm-air", usage: 10 }] })],
      },
    });
    expect(
      resolveStartPlanAutoSelection(selection(ZAI_START), FULL_VIEW, planEnded, AUTO_ON),
    ).toEqual(selection(ZAI_INDIVIDUAL));
  });

  it("当前周期已结束的桶不算可用额度", () => {
    const expiredBucket = buildBucket({
      remaining: 40,
      periodStart: NOW - 2 * HOUR,
      periodEnd: NOW - HOUR,
    });
    expect(
      resolveStartPlanAutoSelection(
        selection(ZAI_START),
        FULL_VIEW,
        buildQuotaSnapshot(expiredBucket),
        AUTO_ON,
      ),
    ).toEqual(selection(ZAI_INDIVIDUAL));
  });

  it("优先回落到该家族当前选中的连接方式（团队优先于个人）", () => {
    const chosen = resolveStartPlanAutoSelection(
      selection(ZAI_START),
      FULL_VIEW,
      buildQuotaSnapshot(EXHAUSTED),
      TEAM_SELECTED,
    );
    expect(chosen).toEqual(selection(ZAI_TEAM));
  });

  it("选中的连接方式不可用时退到另一个付费套餐", () => {
    // 团队套餐不支持当前思考档位 → 改用个人套餐。
    const teamLevelUnsupported = buildView([
      { providerId: ZAI_START },
      { providerId: ZAI_INDIVIDUAL },
      { providerId: ZAI_TEAM, reasoningLevels: ["low"] },
    ]);
    const chosen = resolveStartPlanAutoSelection(
      selection(ZAI_START),
      teamLevelUnsupported,
      buildQuotaSnapshot(EXHAUSTED),
      TEAM_SELECTED,
    );
    expect(chosen).toEqual(selection(ZAI_INDIVIDUAL));
  });

  it("没有可执行的付费套餐目标：返回原选择，不凭空换模型", () => {
    const original = selection(ZAI_START);
    const noPaidPlan = buildView([{ providerId: ZAI_START }]);
    const levelUnsupported = buildView([
      { providerId: ZAI_START },
      { providerId: ZAI_INDIVIDUAL, reasoningLevels: ["low"] },
    ]);
    const modelMissing = buildView([
      { providerId: ZAI_START },
      { providerId: ZAI_INDIVIDUAL, modelIds: ["glm-4.7"] },
    ]);
    for (const view of [noPaidPlan, levelUnsupported, modelMissing, null, undefined]) {
      expect(
        resolveStartPlanAutoSelection(original, view, buildQuotaSnapshot(EXHAUSTED), AUTO_ON),
      ).toBe(original);
    }
  });
});

describe("不介入的情形", () => {
  it("关闭自动开关：两个方向都返回 null，交给调用方走推荐弹窗", () => {
    expect(
      resolveStartPlanAutoSelection(
        selection(ZAI_INDIVIDUAL),
        FULL_VIEW,
        buildQuotaSnapshot(WITH_BALANCE),
        AUTO_OFF,
      ),
    ).toBeNull();
    expect(
      resolveStartPlanAutoSelection(
        selection(ZAI_START),
        FULL_VIEW,
        buildQuotaSnapshot(EXHAUSTED),
        AUTO_OFF,
      ),
    ).toBeNull();
  });

  it("读不到设置：同样不介入", () => {
    expect(
      resolveStartPlanAutoSelection(
        selection(ZAI_INDIVIDUAL),
        FULL_VIEW,
        buildQuotaSnapshot(WITH_BALANCE),
        null,
      ),
    ).toBeNull();
    expect(
      resolveStartPlanAutoSelection(
        selection(ZAI_START),
        FULL_VIEW,
        buildQuotaSnapshot(EXHAUSTED),
        undefined,
      ),
    ).toBeNull();
  });

  it("过期快照：两个方向都不切换；刚好卡在时效线上仍可用", () => {
    const staleAge = USAGE_ENTITLEMENT_ACCESS_REFRESH_MS + 1_000;
    const staleBalance = { ...buildQuotaSnapshot(WITH_BALANCE), generatedAt: NOW - staleAge };
    const staleExhausted = { ...buildQuotaSnapshot(EXHAUSTED), generatedAt: NOW - staleAge };
    expect(
      resolveStartPlanAutoSelection(selection(ZAI_INDIVIDUAL), FULL_VIEW, staleBalance, AUTO_ON),
    ).toBeNull();
    expect(
      resolveStartPlanAutoSelection(selection(ZAI_START), FULL_VIEW, staleExhausted, AUTO_ON),
    ).toBeNull();

    const onTheLine = {
      ...buildQuotaSnapshot(WITH_BALANCE),
      generatedAt: NOW - USAGE_ENTITLEMENT_ACCESS_REFRESH_MS,
    };
    expect(
      resolveStartPlanAutoSelection(selection(ZAI_INDIVIDUAL), FULL_VIEW, onTheLine, AUTO_ON),
    ).toEqual(selection(ZAI_START));
  });

  it("Start Plan 状态读不出来（未登录 / 查询失败）：桶缺失只算未知，不回落付费套餐", () => {
    const unknownStates: Partial<UsageEntitlementSnapshot>[] = [
      { authenticated: false },
      { unavailableReason: "unavailable" },
      { unavailableReason: "not_authenticated" },
      { unavailableReason: "not_configured" },
    ];
    for (const overrides of unknownStates) {
      expect(
        resolveStartPlanAutoSelection(
          selection(ZAI_START),
          FULL_VIEW,
          buildSnapshot(overrides),
          AUTO_ON,
        ),
      ).toBeNull();
    }
  });

  it("没有快照，或快照属于别的供应商：不切换", () => {
    const otherProvider = {
      ...buildQuotaSnapshot(EXHAUSTED),
      provider: { id: ZAI_INDIVIDUAL, name: "Z.ai Coding Plan" },
    };
    expect(
      resolveStartPlanAutoSelection(selection(ZAI_START), FULL_VIEW, null, AUTO_ON),
    ).toBeNull();
    expect(
      resolveStartPlanAutoSelection(selection(ZAI_START), FULL_VIEW, otherProvider, AUTO_ON),
    ).toBeNull();
    expect(
      resolveStartPlanAutoSelection(selection(ZAI_INDIVIDUAL), FULL_VIEW, null, AUTO_ON),
    ).toBeNull();
  });

  it("已经在 Start Plan 且仍有余额：保持原选择", () => {
    expect(
      resolveStartPlanAutoSelection(
        selection(ZAI_START),
        FULL_VIEW,
        buildQuotaSnapshot(WITH_BALANCE),
        AUTO_ON,
      ),
    ).toBeNull();
  });
});

describe("resolveStartPlanRecommendation（推荐弹窗沿用同一套事实）", () => {
  const view = buildView([{ providerId: ZAI_INDIVIDUAL }, { providerId: ZAI_START }]);

  it("有余额给出候选，无余额返回 null", () => {
    expect(
      resolveStartPlanRecommendation(
        selection(ZAI_INDIVIDUAL),
        view,
        buildQuotaSnapshot(WITH_BALANCE),
      ),
    ).toEqual(selection(ZAI_START));
    expect(
      resolveStartPlanRecommendation(
        selection(ZAI_INDIVIDUAL),
        view,
        buildQuotaSnapshot(EXHAUSTED),
      ),
    ).toBeNull();
  });

  it("过期快照不再推荐", () => {
    const stale = {
      ...buildQuotaSnapshot(WITH_BALANCE),
      generatedAt: NOW - USAGE_ENTITLEMENT_ACCESS_REFRESH_MS - 1_000,
    };
    expect(resolveStartPlanRecommendation(selection(ZAI_INDIVIDUAL), view, stale)).toBeNull();
  });
});
