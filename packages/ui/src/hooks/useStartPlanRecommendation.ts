import { useProviderSettingsView } from "@/hooks/useProviderSettingsView.js";
import { buildStartPlanEntitlementOptions } from "@/lib/startPlanEntitlementOptions.js";
import { useCallback } from "react";
import type { ModelSelectionView } from "@zcode/provider";
import { isStartPlanModelProviderId, type AppSettings, type ModelSelection } from "@zcode/shared";
import { TID_START_PLAN_RECOMMENDATION_DIALOG } from "@zcode/shared/test-ids";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useUsageEntitlementWithService } from "@/hooks/useUsageEntitlement.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useConfirmDialogStore } from "@/store/confirmDialogStore.js";
import {
  resolveStartPlanAutoSelection,
  resolveStartPlanRecommendation,
} from "@/lib/startPlanRecommendation.js";
import { toast } from "@/components/ui/toast.js";
import { logger } from "@/logger.js";

/** 推荐只编辑本次提交的选择；设置与额度仍由 App/Host 的原服务拥有。 */
export function useStartPlanRecommendation(
  view: ModelSelectionView | null | undefined,
  surface?: "subagent",
) {
  const services = useOptionalBaseWorkspaceServices();
  const { intl } = useZCodeIntl();
  const requestChoice = useConfirmDialogStore((state) => state.requestChoice);
  // Registry 已完成登录品牌、权益、模型配置校验，不从展示名称推测执行身份。
  const start = view?.providers.find((provider) => isStartPlanModelProviderId(provider.providerId));
  const settings = useProviderSettingsView();
  const entitlement = useUsageEntitlementWithService(services?.usageStatsService, {
    ...buildStartPlanEntitlementOptions(
      settings.state.status === "ready" ? settings.state.view : null,
      start?.providerId ?? "",
    ),
    refreshOnMount: true,
    mountRefreshReason: "access",
  });
  return useCallback(
    async (selection: ModelSelection): Promise<ModelSelection | null> => {
      // 提交不等待网络；过期额度跳过推荐，访问刷新沿用一分钟节流与失败退避。
      void entitlement.refresh({ silent: true, reason: "access" });
      if (!services) return selection;
      const snapshot = entitlement.error ? null : entitlement.snapshot;
      const candidate = resolveStartPlanRecommendation(selection, view, snapshot);
      // 自动切换只可能发生在 Start Plan 参与的提交上：有可升级的候选，或当前选择就在 Start Plan。
      // 其余提交不读设置，保持与此前一致（不多一次 RPC）。
      if (!candidate && !isStartPlanModelProviderId(selection.providerId)) return selection;
      let appSettings: AppSettings;
      try {
        // 每次读同一 Host 的偏好，覆盖另一入口或手机刚勾选后的下一次提交。
        appSettings = await services.settingService.get();
      } catch (error) {
        logger.warn("[StartRecommendation] 无法读取推荐偏好，继续原选择", { error });
        return selection;
      }
      if (appSettings.startPlanAutoSwitchEnabled !== false) {
        // 自动路径：有额度就改用 Start Plan、用尽就回落付费套餐，都不弹确认框；
        // null 表示本次无需切换，按原选择提交。
        return resolveStartPlanAutoSelection(selection, view, snapshot, appSettings) ?? selection;
      }
      // 以下为关闭自动切换时的既有路径：弹窗征得同意后才改用 Start Plan。
      if (!candidate || appSettings.startPlanRecommendationDismissed) return selection;
      let dismissed = false;
      const choice = await requestChoice({
        testId: TID_START_PLAN_RECOMMENDATION_DIALOG,
        title: intl.formatMessage({ id: "startPlan.recommendation.title" }),
        description: intl.formatMessage(
          {
            id:
              surface === "subagent"
                ? "startPlan.recommendation.subagentDescription"
                : "startPlan.recommendation.description",
          },
          { model: selection.modelId },
        ),
        confirmLabel: intl.formatMessage({ id: "startPlan.recommendation.switch" }),
        cancelLabel: intl.formatMessage({ id: "startPlan.recommendation.decline" }),
        showCloseButton: true,
        showKeyboardHints: false,
        checkbox: {
          label: intl.formatMessage({ id: "startPlan.recommendation.dismiss" }),
          onCheckedChange: (checked) => {
            dismissed = checked;
          },
        },
      });
      if (choice === "dismiss") return null;
      if (dismissed) {
        try {
          await services.settingService.update({ startPlanRecommendationDismissed: true });
        } catch (error) {
          logger.warn("[StartRecommendation] 保存推荐偏好失败", { error });
          toast(intl.formatMessage({ id: "startPlan.recommendation.preferenceSaveFailed" }));
        }
      }
      return choice === "confirm" ? candidate : selection;
    },
    [
      entitlement.error,
      entitlement.snapshot,
      entitlement.refresh,
      intl,
      requestChoice,
      services,
      surface,
      view,
    ],
  );
}
