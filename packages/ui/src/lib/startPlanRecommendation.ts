import { USAGE_ENTITLEMENT_ACCESS_REFRESH_MS } from "@/lib/usageEntitlementRefreshPolicy.js";
import { validateModelSelectionOptions, type ModelSelectionView } from "@zcode/provider";
import {
  isBuiltinModelProviderId,
  isStartPlanModelProviderId,
  resolveModelProviderFamilySpecByProviderId,
  type AppSettings,
  type ModelProviderFamilySpec,
  type ModelSelection,
  type ProviderFamilyConnectionSelectionSettings,
  type UsageEntitlementSnapshot,
} from "@zcode/shared";
import {
  allBucketsExhausted,
  bucketMatchesModel,
  bucketRemainingRatio,
  getActiveModelBuckets,
} from "@/v4/startPlanQuotaBuckets.js";

/** 快照仍可作为提交依据时返回推算到的当前服务端时间；缺失或超过时效线返回 null。 */
function resolveFreshSnapshotTime(snapshot: UsageEntitlementSnapshot | null): number | null {
  if (!snapshot) return null;
  const age = Math.max(0, Date.now() - snapshot.generatedAt);
  if (!Number.isFinite(age) || age > USAGE_ENTITLEMENT_ACCESS_REFRESH_MS) return null;
  return (snapshot.serverTime ?? snapshot.generatedAt) + age;
}

/** 只消费目标 Registry 与已有额度事实；未知额度跳过，不为提交增加查询门禁。 */
export function resolveStartPlanRecommendation(
  selection: ModelSelection,
  view: ModelSelectionView | null | undefined,
  snapshot: UsageEntitlementSnapshot | null,
): ModelSelection | null {
  if (
    !isBuiltinModelProviderId(selection.providerId) ||
    isStartPlanModelProviderId(selection.providerId)
  )
    return null;
  const family = resolveModelProviderFamilySpecByProviderId(selection.providerId);
  const provider = view?.providers.find((item) => item.providerId === family?.startPlanProviderId);
  const model = provider?.models.find((item) => item.modelId === selection.modelId);
  if (!provider || !model) return null;
  // 只认这家 Start Plan 自己的额度快照：别的来源说明余额未知，不据此改写提交。
  if (!snapshot || snapshot.provider?.id !== provider.providerId) return null;
  const now = resolveFreshSnapshotTime(snapshot);
  if (now === null) return null;
  const candidate = { ...selection, providerId: provider.providerId };
  if (!validateModelSelectionOptions(model, candidate).ok) return null;
  const hasBalance = getActiveModelBuckets(snapshot, now).some((bucket) => {
    if (!bucketMatchesModel(bucket, selection.modelId)) return false;
    return typeof bucket.remaining === "number" && Number.isFinite(bucket.remaining)
      ? bucket.remaining > 0
      : (bucketRemainingRatio(bucket) ?? 0) > 0;
  });
  return hasBalance ? candidate : null;
}

/** 自动切换只关心两项设置：总开关，以及回落付费套餐时该家族当前选中的连接方式。 */
export type StartPlanAutoSelectionSettings = Pick<
  AppSettings,
  "startPlanAutoSwitchEnabled" | "providerFamilyConnectionSelections"
>;

/**
 * 发送时的 Start Plan 自动选择（startPlanAutoSwitchEnabled，缺省开启），不弹确认框：
 * (a) 当前是付费套餐、同一模型在 Start Plan 有额度 → 直接改用 Start Plan；
 * (b) 当前已在 Start Plan、该模型的额度桶已用尽或不存在 → 回落到同一家族付费套餐上的同一模型。
 * 返回 null 表示不介入（设置关闭、额度未知或过期、与 Start Plan 无关），调用方据此走原有路径。
 */
export function resolveStartPlanAutoSelection(
  selection: ModelSelection,
  view: ModelSelectionView | null | undefined,
  snapshot: UsageEntitlementSnapshot | null,
  settings: StartPlanAutoSelectionSettings | null | undefined,
): ModelSelection | null {
  // 读不到设置时无从判断用户是否关掉了自动切换，按不介入处理。
  if (!settings || settings.startPlanAutoSwitchEnabled === false) return null;
  return isStartPlanModelProviderId(selection.providerId)
    ? resolveStartPlanPaidFallback(selection, view, snapshot, settings)
    : resolveStartPlanRecommendation(selection, view, snapshot);
}

/**
 * Start Plan 额度是否处于「读不出来」的状态（未登录、未配置、查询失败）。
 * 规则与 shared 的 plan-identity.ts 一致：这类快照里桶缺失只说明未知，不能据此把用户换到付费套餐。
 */
function isEntitlementStateUnknown(snapshot: UsageEntitlementSnapshot): boolean {
  return (
    !snapshot.authenticated ||
    snapshot.unavailableReason === "unavailable" ||
    snapshot.unavailableReason === "not_authenticated" ||
    snapshot.unavailableReason === "not_configured"
  );
}

/**
 * Start Plan 用尽后回落付费套餐。只在 Start Plan 状态确认为「不可用」时才换：
 * 该模型的活跃桶全部用尽，或根本没有该模型的桶（套餐已结束 / 不再覆盖该模型）。
 * 没有可执行的付费套餐目标时返回原选择——宁可照旧发往 Start Plan，也不凭空换一个跑不起来的模型。
 */
function resolveStartPlanPaidFallback(
  selection: ModelSelection,
  view: ModelSelectionView | null | undefined,
  snapshot: UsageEntitlementSnapshot | null,
  settings: StartPlanAutoSelectionSettings,
): ModelSelection | null {
  const family = resolveModelProviderFamilySpecByProviderId(selection.providerId);
  if (!family || family.startPlanProviderId !== selection.providerId) return null;
  if (!snapshot || snapshot.provider?.id !== selection.providerId) return null;
  const now = resolveFreshSnapshotTime(snapshot);
  if (now === null || isEntitlementStateUnknown(snapshot)) return null;
  const buckets = getActiveModelBuckets(snapshot, now).filter((bucket) =>
    bucketMatchesModel(bucket, selection.modelId),
  );
  if (buckets.length > 0 && !allBucketsExhausted(buckets)) return null;
  return (
    resolvePaidPlanCandidate(
      selection,
      view,
      family,
      settings.providerFamilyConnectionSelections,
    ) ?? selection
  );
}

/**
 * 付费套餐回落目标：优先该家族当前选中的连接方式（团队或个人），其次另一个。
 * 目标必须已在 Registry 里提供同一模型，且支持当前思考档位（与推荐同一套校验）。
 */
function resolvePaidPlanCandidate(
  selection: ModelSelection,
  view: ModelSelectionView | null | undefined,
  family: ModelProviderFamilySpec,
  connectionSelections: ProviderFamilyConnectionSelectionSettings | undefined,
): ModelSelection | null {
  const prefersTeam = connectionSelections?.[family.id]?.kind === "team-coding-plan";
  const providerIds = prefersTeam
    ? [family.teamCodingPlanProviderId, family.individualCodingPlanProviderId]
    : [family.individualCodingPlanProviderId, family.teamCodingPlanProviderId];
  for (const providerId of providerIds) {
    const model = view?.providers
      .find((provider) => provider.providerId === providerId)
      ?.models.find((item) => item.modelId === selection.modelId);
    if (!model) continue;
    const candidate = { ...selection, providerId };
    if (validateModelSelectionOptions(model, candidate).ok) return candidate;
  }
  return null;
}

/** 只改思考档位、继承或其他字段不属于模型更换。 */
export function hasExplicitModelChanged(
  previous: ModelSelection | null | undefined,
  next: ModelSelection | null | undefined,
): next is ModelSelection {
  return Boolean(
    next && (previous?.providerId !== next.providerId || previous.modelId !== next.modelId),
  );
}
