import { BUILTIN_MODEL_PROVIDER_IDS } from "./model-provider-types.js";
import type { ModelSelection } from "./model-selection.js";
import { resolveModelProviderFamilySpecByProviderId } from "./model-provider-family.js";
import type {
  BuiltInSubagentName,
  BuiltInSubagentModelSelectionOverrides,
} from "./subagents-types.js";
import type { UsageEntitlementSnapshot } from "./usage-stats.js";
import type { UsageQuotaLimit } from "./usage-quota.js";

/**
 * 内置子代理（general-purpose / Explore）自动走 Start Plan 周额度池。
 *
 * 手动覆盖只在设置页点一次，用户很少记得随额度切换；这里由 Host 按额度快照算出「此刻生效」的覆盖，
 * 不改写用户保存的选择：池里有余额 → 内置子代理走 Start Plan；明确用尽 → 回到用户原来的选择。
 * 余额读不出来（未登录 / 查询失败 / 快照过期）时不介入。
 */

export const SUBAGENT_START_PLAN_BUILT_IN_NAMES: readonly BuiltInSubagentName[] = [
  "general-purpose",
  "Explore",
];

/** 超过这个年龄的额度快照不再作为路由依据。 */
export const START_PLAN_POOL_MAX_AGE_MS = 10 * 60_000;

export type StartPlanPoolResolution =
  /** 没有可用的额度事实：未登录、查询失败或快照过期。 */
  | { state: "unknown" }
  /** 明确没有余额：手动钉在 Start Plan 上的内置覆盖改为跟随父会话。 */
  | { state: "empty"; providerId: string }
  /** 仍有余额的模型（至少一个），保持服务端顺序。 */
  | { state: "usable"; providerId: string; modelIds: readonly [string, ...string[]] };

export interface SubagentStartPlanRouteInput {
  stored: BuiltInSubagentModelSelectionOverrides;
  /** 设置 subagentStartPlanAutoRouteEnabled（缺省开启）。 */
  enabled: boolean;
  pool: StartPlanPoolResolution;
}

/**
 * 查哪一家的 Start Plan：跟随用户已有的内置覆盖所属家族；一项都没有时按 Z.AI。
 */
export function resolveSubagentStartPlanProviderId(
  stored: BuiltInSubagentModelSelectionOverrides,
): string {
  for (const name of SUBAGENT_START_PLAN_BUILT_IN_NAMES) {
    const selection: ModelSelection | undefined = stored[name];
    const family = selection
      ? resolveModelProviderFamilySpecByProviderId(selection.providerId)
      : null;
    if (family) return family.startPlanProviderId;
  }
  return BUILTIN_MODEL_PROVIDER_IDS.zaiStartPlan;
}

function finite(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** 额度桶里的模型代码 → 模型目录里的模型名：去掉 model: 前缀，下划线换成连字符，大小写保持。 */
function toModelId(code: string): string {
  return code
    .trim()
    .replace(/^model:/u, "")
    .replace(/_/gu, "-");
}

function normalizeModelCode(value: string): string {
  return toModelId(value).toLowerCase();
}

/** 与聊天输入区 Start Plan 自动切换同一套判定：只认活跃的模型用量桶。 */
function isActiveModelBucket(bucket: UsageQuotaLimit, now: number): boolean {
  return (
    (!bucket.meter || bucket.meter === "model_usage") &&
    (bucket.nextResetTime === undefined || bucket.nextResetTime > now) &&
    (bucket.periodStart === undefined || bucket.periodStart <= now) &&
    (bucket.periodEnd === undefined || bucket.periodEnd > now)
  );
}

function hasBalance(bucket: UsageQuotaLimit): boolean {
  if (finite(bucket.remaining)) return bucket.remaining > 0;
  // 没有 remaining 时才看百分比；未知值不能当 0。
  return finite(bucket.percentage) && bucket.percentage > 0;
}

/**
 * 从 Start Plan 自己的额度快照解析额度池。别的供应商的快照说明余额未知，不据此路由。
 */
export function resolveStartPlanPool(
  snapshot: UsageEntitlementSnapshot | null,
  providerId: string,
  now: number = Date.now(),
): StartPlanPoolResolution {
  if (!snapshot || snapshot.provider?.id !== providerId) return { state: "unknown" };
  if (
    !snapshot.authenticated ||
    snapshot.unavailableReason === "unavailable" ||
    snapshot.unavailableReason === "not_authenticated" ||
    snapshot.unavailableReason === "not_configured"
  )
    return { state: "unknown" };
  const age = Math.max(0, now - snapshot.generatedAt);
  if (!Number.isFinite(age) || age > START_PLAN_POOL_MAX_AGE_MS) return { state: "unknown" };
  const serverNow = (snapshot.serverTime ?? snapshot.generatedAt) + age;
  // 先换成模型目录里的写法；匹配时再忽略大小写。
  let modelIds: [string, ...string[]] | null = null;
  const normalized = new Set<string>();
  for (const bucket of snapshot.quota?.limits ?? []) {
    if (!isActiveModelBucket(bucket, serverNow) || !hasBalance(bucket)) continue;
    for (const detail of bucket.usageDetails) {
      const key = normalizeModelCode(detail.modelCode);
      if (!key || normalized.has(key)) continue;
      normalized.add(key);
      const modelId = toModelId(detail.modelCode);
      if (modelIds) modelIds.push(modelId);
      else modelIds = [modelId];
    }
  }
  return modelIds ? { state: "usable", providerId, modelIds } : { state: "empty", providerId };
}

/** 用户原来的模型仍在池里就用它；否则优先池里的 Flash，再退到池里的第一个模型。 */
function pickPoolModel(
  preferred: string | undefined,
  modelIds: readonly [string, ...string[]],
): string {
  const preferredKey = preferred ? normalizeModelCode(preferred) : undefined;
  const matched = preferredKey
    ? modelIds.find((modelId) => normalizeModelCode(modelId) === preferredKey)
    : undefined;
  return (
    matched ??
    modelIds.find((modelId) => normalizeModelCode(modelId).includes("flash")) ??
    modelIds[0]
  );
}

/**
 * 此刻生效的内置子代理模型覆盖。
 *
 * - 设置关闭或余额未知：原样返回用户保存的覆盖。
 * - 池里有余额：两个内置子代理都走 Start Plan，思考档位沿用用户原来的选择。
 * - 池已用尽：回到用户保存的覆盖；钉在 Start Plan 上的那几项改为跟随父会话，免得子代理起不来。
 */
export function resolveSubagentStartPlanOverrides(
  input: SubagentStartPlanRouteInput,
): BuiltInSubagentModelSelectionOverrides {
  const stored = input.stored;
  if (!input.enabled || input.pool.state === "unknown") return { ...stored };
  if (input.pool.state === "empty") {
    const { providerId } = input.pool;
    return Object.fromEntries(
      Object.entries(stored).filter(([, selection]) => selection.providerId !== providerId),
    );
  }
  const next: BuiltInSubagentModelSelectionOverrides = {};
  for (const name of SUBAGENT_START_PLAN_BUILT_IN_NAMES) {
    const current = stored[name];
    const modelId = pickPoolModel(current?.modelId, input.pool.modelIds);
    next[name] = {
      providerId: input.pool.providerId,
      modelId,
      ...(current?.options ? { options: current.options } : {}),
    };
  }
  return next;
}
