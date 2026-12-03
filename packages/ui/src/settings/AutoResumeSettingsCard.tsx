import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { Switch } from "@/components/ui/switch.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useSettings } from "@/hooks/useSettingService.js";

// 配额守护与自动续跑设置（docs/quota-watchdog/spec.md §3.5），以及同属“省心自动化”的几项开关。
// 全部 opt-out：默认开启/默认值；原有四项全关 = 与现状零行为差异。
// 看门狗驻留桌面 Host 进程，App 不运行即不守护（行描述明确说明该限制）。

const QUOTA_WATCH_THRESHOLD_OPTIONS = [5, 10, 15, 20, 25, 30, 50] as const;
const AUTO_RESUME_MAX_CONSECUTIVE_OPTIONS = [3, 5, 8, 10, 15, 20] as const;
const COMMAND_HEARTBEAT_MINUTES_OPTIONS = [2, 5, 10, 15, 20, 30, 45, 60] as const;
const COMPACT_HOLD_BEFORE_RESET_MINUTES_OPTIONS = [5, 10, 15, 20, 30, 45, 60] as const;

/** 设置缺省值，与 validationAppSettings 的 schema 默认值一致（设置尚未加载时先按默认渲染）。 */
const DEFAULT_COMMAND_HEARTBEAT_MINUTES = 15;
const DEFAULT_COMPACT_HOLD_BEFORE_RESET_MINUTES = 20;

function withCurrentOption(options: readonly number[], current: number): number[] {
  return options.includes(current) ? [...options] : [...options, current].sort((a, b) => a - b);
}

/** 分钟档位下拉；已持久化但不在档位里的值照常列为当前项，避免“设置消失”。 */
function MinutesSelect({
  ariaLabel,
  intl,
  minutes,
  onMinutesChange,
  options,
}: {
  ariaLabel: string;
  intl: ReturnType<typeof useZCodeIntl>["intl"];
  minutes: number;
  onMinutesChange: (minutes: number) => void;
  options: readonly number[];
}) {
  return (
    <Select
      value={String(minutes)}
      onValueChange={(value) => {
        onMinutesChange(Number(value));
      }}
    >
      <SelectTrigger aria-label={ariaLabel} size="lg" className="w-full min-w-0 justify-between">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {withCurrentOption(options, minutes).map((value) => (
          <SelectItem key={value} value={String(value)}>
            {intl.formatMessage({ id: "settings.autoResume.minutesValue" }, { minutes: value })}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function AutoResumeSettingsCard({
  autoResumeEnabled,
  autoClaimResetCardsEnabled,
  quotaWatchThresholdPercent,
  autoResumeMaxConsecutive,
  onAutoResumeEnabledChange,
  onAutoClaimResetCardsEnabledChange,
  onQuotaWatchThresholdPercentChange,
  onAutoResumeMaxConsecutiveChange,
}: {
  autoResumeEnabled: boolean;
  autoClaimResetCardsEnabled: boolean;
  quotaWatchThresholdPercent: number;
  autoResumeMaxConsecutive: number;
  onAutoResumeEnabledChange: (enabled: boolean) => void;
  onAutoClaimResetCardsEnabledChange: (enabled: boolean) => void;
  onQuotaWatchThresholdPercentChange: (percent: number) => void;
  onAutoResumeMaxConsecutiveChange: (max: number) => void;
}) {
  const { intl } = useZCodeIntl();
  // 下方新增的几项由本卡自己读写，不再经 SettingsPage 逐项透传 props。
  // 共享设置属于本机 Host：SettingsPage 可能挂在远端 workspace 的 ServiceProvider 下，
  // 所以这里与 SettingsPage 一样把 useSettings 固定到本机服务（命中同一份缓存快照），逐键 patch。
  const localHostServices = useBaseWorkspaceServices();
  const { settings, update } = useSettings({ services: localHostServices });
  const commandHeartbeatMinutes =
    settings?.commandHeartbeatMinutes ?? DEFAULT_COMMAND_HEARTBEAT_MINUTES;
  const compactHoldBeforeResetEnabled = settings?.compactHoldBeforeResetEnabled !== false;
  const compactHoldBeforeResetMinutes =
    settings?.compactHoldBeforeResetMinutes ?? DEFAULT_COMPACT_HOLD_BEFORE_RESET_MINUTES;
  const autoClaimOffersEnabled = settings?.autoClaimOffersEnabled !== false;
  const startPlanAutoSwitchEnabled = settings?.startPlanAutoSwitchEnabled !== false;
  const subagentStartPlanAutoRouteEnabled = settings?.subagentStartPlanAutoRouteEnabled !== false;
  const fullSendMode = settings?.fullSendMode ?? "auto";
  return (
    <SettingsGroupCard>
      <SettingsRow
        controlLayout="wide"
        label={intl.formatMessage({ id: "settings.autoResume.autoResumeEnabled" })}
        description={intl.formatMessage({
          id: "settings.autoResume.autoResumeEnabledDescription",
        })}
        control={
          <Switch
            aria-label={intl.formatMessage({ id: "settings.autoResume.autoResumeEnabled" })}
            checked={autoResumeEnabled}
            onCheckedChange={onAutoResumeEnabledChange}
          />
        }
      />
      <SettingsRow
        controlLayout="wide"
        label={intl.formatMessage({ id: "settings.autoResume.autoClaimResetCardsEnabled" })}
        description={intl.formatMessage({
          id: "settings.autoResume.autoClaimResetCardsEnabledDescription",
        })}
        control={
          <Switch
            aria-label={intl.formatMessage({
              id: "settings.autoResume.autoClaimResetCardsEnabled",
            })}
            checked={autoClaimResetCardsEnabled}
            onCheckedChange={onAutoClaimResetCardsEnabledChange}
          />
        }
      />
      <SettingsRow
        controlLayout="wide"
        label={intl.formatMessage({ id: "settings.autoResume.quotaWatchThresholdPercent" })}
        description={intl.formatMessage({
          id: "settings.autoResume.quotaWatchThresholdPercentDescription",
        })}
        control={
          <Select
            value={String(quotaWatchThresholdPercent)}
            onValueChange={(value) => {
              onQuotaWatchThresholdPercentChange(Number(value));
            }}
          >
            <SelectTrigger
              aria-label={intl.formatMessage({
                id: "settings.autoResume.quotaWatchThresholdPercent",
              })}
              size="lg"
              className="w-full min-w-0 justify-between"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {withCurrentOption(QUOTA_WATCH_THRESHOLD_OPTIONS, quotaWatchThresholdPercent).map(
                (percent) => (
                  <SelectItem key={percent} value={String(percent)}>
                    {intl.formatMessage({ id: "settings.autoResume.percentValue" }, { percent })}
                  </SelectItem>
                ),
              )}
            </SelectContent>
          </Select>
        }
      />
      <SettingsRow
        controlLayout="wide"
        label={intl.formatMessage({ id: "settings.autoResume.autoResumeMaxConsecutive" })}
        description={intl.formatMessage({
          id: "settings.autoResume.autoResumeMaxConsecutiveDescription",
        })}
        control={
          <Select
            value={String(autoResumeMaxConsecutive)}
            onValueChange={(value) => {
              onAutoResumeMaxConsecutiveChange(Number(value));
            }}
          >
            <SelectTrigger
              aria-label={intl.formatMessage({
                id: "settings.autoResume.autoResumeMaxConsecutive",
              })}
              size="lg"
              className="w-full min-w-0 justify-between"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {withCurrentOption(AUTO_RESUME_MAX_CONSECUTIVE_OPTIONS, autoResumeMaxConsecutive).map(
                (max) => (
                  <SelectItem key={max} value={String(max)}>
                    {max}
                  </SelectItem>
                ),
              )}
            </SelectContent>
          </Select>
        }
      />
      <SettingsRow
        controlLayout="wide"
        label={intl.formatMessage({ id: "settings.autoResume.commandHeartbeatMinutes" })}
        description={intl.formatMessage({
          id: "settings.autoResume.commandHeartbeatMinutesDescription",
        })}
        control={
          <MinutesSelect
            ariaLabel={intl.formatMessage({ id: "settings.autoResume.commandHeartbeatMinutes" })}
            intl={intl}
            minutes={commandHeartbeatMinutes}
            onMinutesChange={(minutes) => {
              void update({ commandHeartbeatMinutes: minutes });
            }}
            options={COMMAND_HEARTBEAT_MINUTES_OPTIONS}
          />
        }
      />
      <SettingsRow
        controlLayout="wide"
        label={intl.formatMessage({ id: "settings.autoResume.compactHoldBeforeResetEnabled" })}
        description={intl.formatMessage({
          id: "settings.autoResume.compactHoldBeforeResetEnabledDescription",
        })}
        control={
          <Switch
            aria-label={intl.formatMessage({
              id: "settings.autoResume.compactHoldBeforeResetEnabled",
            })}
            checked={compactHoldBeforeResetEnabled}
            onCheckedChange={(enabled) => {
              void update({ compactHoldBeforeResetEnabled: enabled });
            }}
          />
        }
      />
      {compactHoldBeforeResetEnabled ? (
        // 只在开关打开时展示窗口长度：关闭时该值不参与任何判断，露出来只会让人以为它仍然生效。
        <SettingsRow
          controlLayout="wide"
          label={intl.formatMessage({ id: "settings.autoResume.compactHoldBeforeResetMinutes" })}
          description={intl.formatMessage({
            id: "settings.autoResume.compactHoldBeforeResetMinutesDescription",
          })}
          control={
            <MinutesSelect
              ariaLabel={intl.formatMessage({
                id: "settings.autoResume.compactHoldBeforeResetMinutes",
              })}
              intl={intl}
              minutes={compactHoldBeforeResetMinutes}
              onMinutesChange={(minutes) => {
                void update({ compactHoldBeforeResetMinutes: minutes });
              }}
              options={COMPACT_HOLD_BEFORE_RESET_MINUTES_OPTIONS}
            />
          }
        />
      ) : null}
      <SettingsRow
        controlLayout="wide"
        label={intl.formatMessage({ id: "settings.autoResume.autoClaimOffersEnabled" })}
        description={intl.formatMessage({
          id: "settings.autoResume.autoClaimOffersEnabledDescription",
        })}
        control={
          <Switch
            aria-label={intl.formatMessage({ id: "settings.autoResume.autoClaimOffersEnabled" })}
            checked={autoClaimOffersEnabled}
            onCheckedChange={(enabled) => {
              void update({ autoClaimOffersEnabled: enabled });
            }}
          />
        }
      />
      <SettingsRow
        controlLayout="wide"
        label={intl.formatMessage({ id: "settings.autoResume.startPlanAutoSwitchEnabled" })}
        description={intl.formatMessage({
          id: "settings.autoResume.startPlanAutoSwitchEnabledDescription",
        })}
        control={
          <Switch
            aria-label={intl.formatMessage({
              id: "settings.autoResume.startPlanAutoSwitchEnabled",
            })}
            checked={startPlanAutoSwitchEnabled}
            onCheckedChange={(enabled) => {
              void update({ startPlanAutoSwitchEnabled: enabled });
            }}
          />
        }
      />
      <SettingsRow
        controlLayout="wide"
        label={intl.formatMessage({ id: "settings.autoResume.subagentStartPlanAutoRouteEnabled" })}
        description={intl.formatMessage({
          id: "settings.autoResume.subagentStartPlanAutoRouteEnabledDescription",
        })}
        control={
          <Switch
            aria-label={intl.formatMessage({
              id: "settings.autoResume.subagentStartPlanAutoRouteEnabled",
            })}
            checked={subagentStartPlanAutoRouteEnabled}
            onCheckedChange={(enabled) => {
              void update({ subagentStartPlanAutoRouteEnabled: enabled });
            }}
          />
        }
      />
      <SettingsRow
        controlLayout="wide"
        label={intl.formatMessage({ id: "settings.autoResume.fullSendMode" })}
        description={intl.formatMessage({ id: "settings.autoResume.fullSendModeDescription" })}
        control={
          <Select
            value={fullSendMode}
            onValueChange={(value) => {
              void update({ fullSendMode: value as "auto" | "always" | "off" });
            }}
          >
            <SelectTrigger
              aria-label={intl.formatMessage({ id: "settings.autoResume.fullSendMode" })}
              size="lg"
              className="w-full min-w-0 justify-between"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">
                {intl.formatMessage({ id: "settings.autoResume.fullSendModeAuto" })}
              </SelectItem>
              <SelectItem value="always">
                {intl.formatMessage({ id: "settings.autoResume.fullSendModeAlways" })}
              </SelectItem>
              <SelectItem value="off">
                {intl.formatMessage({ id: "settings.autoResume.fullSendModeOff" })}
              </SelectItem>
            </SelectContent>
          </Select>
        }
      />
    </SettingsGroupCard>
  );
}
