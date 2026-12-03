import { describe, expect, it } from "vitest";
import {
  appSettingsPatchSchema,
  appSettingsSchema,
  normalizeQuotaWatchdogSettings,
  QUOTA_WATCHDOG_DEFAULT_SETTINGS,
  zcodeSessionRuntimePreferencesResultSchema,
} from "@zcode/shared";

// 配额守护 / 自动压缩相关设置的契约回归：设置名、默认值与取值范围在 Host 与 UI 两半之间共用，
// 任何一端改动都会让另一端静默失效（显式 false 被剥离、阈值在协议边界被拒），这里把契约钉住。

const NEW_WATCHDOG_KEYS = [
  "compactHoldBeforeResetEnabled",
  "compactHoldBeforeResetMinutes",
  "commandHeartbeatMinutes",
  "autoClaimOffersEnabled",
  "startPlanAutoSwitchEnabled",
  "subagentStartPlanAutoRouteEnabled",
  "fullSendMode",
] as const;

const DEFAULTS = {
  autoResumeEnabled: true,
  autoClaimResetCardsEnabled: true,
  quotaWatchThresholdPercent: 10,
  autoResumeMaxConsecutive: 5,
  compactHoldBeforeResetEnabled: true,
  compactHoldBeforeResetMinutes: 20,
  commandHeartbeatMinutes: 15,
  autoClaimOffersEnabled: true,
  startPlanAutoSwitchEnabled: true,
  autoCompactThresholdPercent: 100,
  subagentStartPlanAutoRouteEnabled: true,
  fullSendMode: "auto",
};

function pick(settings: Record<string, unknown>) {
  return Object.fromEntries(Object.keys(DEFAULTS).map((key) => [key, settings[key]]));
}

describe("AppSettings schema：配额守护与自动压缩设置", () => {
  it("缺省值与契约一致（全部 opt-out，默认开启）", () => {
    expect(pick(appSettingsSchema.parse({}) as unknown as Record<string, unknown>)).toEqual(
      DEFAULTS,
    );
  });

  it("显式 false / 非默认值经过完整 schema 后不被剥离", () => {
    const parsed = appSettingsSchema.parse({
      compactHoldBeforeResetEnabled: false,
      compactHoldBeforeResetMinutes: 45,
      commandHeartbeatMinutes: 60,
      autoClaimOffersEnabled: false,
      startPlanAutoSwitchEnabled: false,
      subagentStartPlanAutoRouteEnabled: false,
      fullSendMode: "off",
      autoCompactThresholdPercent: 25,
    }) as unknown as Record<string, unknown>;
    expect(pick(parsed)).toEqual({
      ...DEFAULTS,
      compactHoldBeforeResetEnabled: false,
      compactHoldBeforeResetMinutes: 45,
      commandHeartbeatMinutes: 60,
      autoClaimOffersEnabled: false,
      startPlanAutoSwitchEnabled: false,
      autoCompactThresholdPercent: 25,
      subagentStartPlanAutoRouteEnabled: false,
      fullSendMode: "off",
    });
  });

  it("autoCompactThresholdPercent 下限为 5", () => {
    for (const value of [5, 25, 100]) {
      expect(
        (
          appSettingsSchema.parse({ autoCompactThresholdPercent: value }) as unknown as Record<
            string,
            unknown
          >
        ).autoCompactThresholdPercent,
      ).toBe(value);
    }
    for (const value of [4, 0, 101, 25.5]) {
      expect(appSettingsSchema.safeParse({ autoCompactThresholdPercent: value }).success).toBe(
        false,
      );
    }
  });

  it("分钟类设置取值 1–120", () => {
    for (const key of ["compactHoldBeforeResetMinutes", "commandHeartbeatMinutes"] as const) {
      for (const value of [1, 120]) {
        expect(
          (appSettingsSchema.parse({ [key]: value }) as unknown as Record<string, unknown>)[key],
        ).toBe(value);
      }
      for (const value of [0, 121, 7.5]) {
        expect(appSettingsSchema.safeParse({ [key]: value }).success).toBe(false);
      }
    }
  });
});

describe("AppSettings patch schema", () => {
  it("新设置键都可以单独 patch", () => {
    const patches: Record<string, unknown>[] = [
      { compactHoldBeforeResetEnabled: false },
      { compactHoldBeforeResetMinutes: 45 },
      { commandHeartbeatMinutes: 60 },
      { autoClaimOffersEnabled: false },
      { startPlanAutoSwitchEnabled: false },
      { autoCompactThresholdPercent: 5 },
      { subagentStartPlanAutoRouteEnabled: false },
      { fullSendMode: "always" },
      { fullSendMode: "off" },
    ];
    for (const patch of patches) {
      expect(appSettingsPatchSchema.parse(patch)).toEqual(patch);
    }
    expect(Object.keys(appSettingsPatchSchema.shape)).toEqual(
      expect.arrayContaining([...NEW_WATCHDOG_KEYS, "autoCompactThresholdPercent"]),
    );
    // 满额发送只有三档；未知值在 patch 边界被拒。
    expect(appSettingsPatchSchema.safeParse({ fullSendMode: "yes" }).success).toBe(false);
  });

  it("越界值在 patch 边界被拒", () => {
    for (const patch of [
      { autoCompactThresholdPercent: 4 },
      { compactHoldBeforeResetMinutes: 0 },
      { compactHoldBeforeResetMinutes: 121 },
      { commandHeartbeatMinutes: 121 },
    ]) {
      expect(appSettingsPatchSchema.safeParse(patch).success).toBe(false);
    }
  });
});

describe("会话运行时偏好（Host → CLI）的阈值下限与 AppSettings 一致", () => {
  const base = { nativeSearchEnhancementsEnabled: true };

  it("缺省 100，接受 5–9，拒绝 4", () => {
    expect(zcodeSessionRuntimePreferencesResultSchema.parse(base).autoCompactThresholdPercent).toBe(
      100,
    );
    for (const value of [5, 7, 25, 100]) {
      expect(
        zcodeSessionRuntimePreferencesResultSchema.parse({
          ...base,
          autoCompactThresholdPercent: value,
        }).autoCompactThresholdPercent,
      ).toBe(value);
    }
    expect(
      zcodeSessionRuntimePreferencesResultSchema.safeParse({
        ...base,
        autoCompactThresholdPercent: 4,
      }).success,
    ).toBe(false);
  });
});

describe("normalizeQuotaWatchdogSettings", () => {
  it("缺省即默认值", () => {
    expect(normalizeQuotaWatchdogSettings({})).toEqual(QUOTA_WATCHDOG_DEFAULT_SETTINGS);
    expect(QUOTA_WATCHDOG_DEFAULT_SETTINGS).toMatchObject({
      compactHoldBeforeResetEnabled: true,
      compactHoldBeforeResetMinutes: 20,
      commandHeartbeatMinutes: 15,
      autoClaimOffersEnabled: true,
    });
  });

  it("合法值保留，非法值回落默认，不抛错", () => {
    expect(
      normalizeQuotaWatchdogSettings({
        compactHoldBeforeResetEnabled: false,
        compactHoldBeforeResetMinutes: 45,
        commandHeartbeatMinutes: 60,
        autoClaimOffersEnabled: false,
      }),
    ).toMatchObject({
      compactHoldBeforeResetEnabled: false,
      compactHoldBeforeResetMinutes: 45,
      commandHeartbeatMinutes: 60,
      autoClaimOffersEnabled: false,
    });

    const fallback = normalizeQuotaWatchdogSettings({
      compactHoldBeforeResetMinutes: 0,
      commandHeartbeatMinutes: 121,
    });
    expect(fallback.compactHoldBeforeResetMinutes).toBe(20);
    expect(fallback.commandHeartbeatMinutes).toBe(15);

    const wrongType = normalizeQuotaWatchdogSettings({
      compactHoldBeforeResetMinutes: Number.NaN,
      commandHeartbeatMinutes: "15",
    } as unknown as Parameters<typeof normalizeQuotaWatchdogSettings>[0]);
    expect(wrongType.compactHoldBeforeResetMinutes).toBe(20);
    expect(wrongType.commandHeartbeatMinutes).toBe(15);
  });

  it("开关只认显式 false", () => {
    const settings = normalizeQuotaWatchdogSettings({
      compactHoldBeforeResetEnabled: undefined,
      autoClaimOffersEnabled: false,
    });
    expect(settings.compactHoldBeforeResetEnabled).toBe(true);
    expect(settings.autoClaimOffersEnabled).toBe(false);
  });
});
