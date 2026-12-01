import { describe, expect, it } from "vitest";
import {
  AUTO_COMPACT_THRESHOLD_AUTO_PERCENT,
  MIN_AUTO_COMPACT_SAFE_THRESHOLD_PERCENT,
  MIN_AUTO_COMPACT_THRESHOLD_PERCENT,
  resolveAutoCompactThresholdSteps,
  resolveMinAutoCompactThresholdPercent,
} from "@/chat-input-toolbar/autoCompactThresholdSteps.js";

// 自动压缩阈值 −/+ 步进的纯逻辑回归（chat 输入区 context 面板）。
// 约定：stepDown = 更早压缩（更小百分比），stepUp = 更晚压缩；null 表示已到边界，按钮禁用。

describe("resolveMinAutoCompactThresholdPercent：按窗口 token 数取下限", () => {
  it("整除时下限必须精确落在档位上（浮点误差不能把 10% 误判成 11）", () => {
    expect(resolveMinAutoCompactThresholdPercent(640_000)).toBe(10);
    expect(resolveMinAutoCompactThresholdPercent(128_000)).toBe(50);
    expect(resolveMinAutoCompactThresholdPercent(200_000)).toBe(32);
  });

  it("不整除时向上取整，保证触发点的 token 数不低于基线", () => {
    expect(resolveMinAutoCompactThresholdPercent(1_000_000)).toBe(7);
    expect(resolveMinAutoCompactThresholdPercent(300_000)).toBe(22);
  });

  it("窗口远大于基线时落到设置下限 5", () => {
    expect(resolveMinAutoCompactThresholdPercent(10_000_000)).toBe(
      MIN_AUTO_COMPACT_THRESHOLD_PERCENT,
    );
  });

  it("窗口本身装不下基线 token 数时只剩 Auto", () => {
    expect(resolveMinAutoCompactThresholdPercent(32_000)).toBe(AUTO_COMPACT_THRESHOLD_AUTO_PERCENT);
    expect(resolveMinAutoCompactThresholdPercent(64_000)).toBe(AUTO_COMPACT_THRESHOLD_AUTO_PERCENT);
  });

  it("窗口未知或非法时取安全下限 50", () => {
    expect(resolveMinAutoCompactThresholdPercent(undefined)).toBe(
      MIN_AUTO_COMPACT_SAFE_THRESHOLD_PERCENT,
    );
    expect(resolveMinAutoCompactThresholdPercent(null)).toBe(
      MIN_AUTO_COMPACT_SAFE_THRESHOLD_PERCENT,
    );
    expect(resolveMinAutoCompactThresholdPercent(0)).toBe(MIN_AUTO_COMPACT_SAFE_THRESHOLD_PERCENT);
    expect(resolveMinAutoCompactThresholdPercent(Number.NaN)).toBe(
      MIN_AUTO_COMPACT_SAFE_THRESHOLD_PERCENT,
    );
    expect(resolveMinAutoCompactThresholdPercent(-1)).toBe(MIN_AUTO_COMPACT_SAFE_THRESHOLD_PERCENT);
  });
});

describe("resolveAutoCompactThresholdSteps：步进目标与边界", () => {
  it("Auto（100）按「−」落到 90，而不是 95", () => {
    const steps = resolveAutoCompactThresholdSteps(100, 200_000);
    expect(steps.value).toBe(100);
    expect(steps.stepDown).toBe(90);
    expect(steps.stepUp).toBeNull();
  });

  it("95 按「+」回到 Auto（100）", () => {
    const steps = resolveAutoCompactThresholdSteps(95, 200_000);
    expect(steps.stepUp).toBe(AUTO_COMPACT_THRESHOLD_AUTO_PERCENT);
    expect(steps.stepDown).toBe(90);
  });

  it("99 按「+」同样回到 Auto（100）", () => {
    expect(resolveAutoCompactThresholdSteps(99, 200_000).stepUp).toBe(
      AUTO_COMPACT_THRESHOLD_AUTO_PERCENT,
    );
  });

  it("Auto 往回走同样尊重下限：下限高于 90 时直接落到下限", () => {
    // 70k 窗口：6_400_000 / 70_000 = 91.43 → 92
    expect(resolveAutoCompactThresholdSteps(100, 70_000).stepDown).toBe(92);
    expect(resolveAutoCompactThresholdSteps(100, 64_000).stepDown).toBeNull();
  });

  it("窗口未知：夹在安全区间 50–100，50 再按「−」不动", () => {
    const atAuto = resolveAutoCompactThresholdSteps(100, undefined);
    expect(atAuto.min).toBe(50);
    expect(atAuto.stepDown).toBe(90);

    const fromFiftyFive = resolveAutoCompactThresholdSteps(55, null);
    expect(fromFiftyFive.stepDown).toBe(50);

    const atFifty = resolveAutoCompactThresholdSteps(50, undefined);
    expect(atFifty.value).toBe(50);
    expect(atFifty.stepDown).toBeNull();
    expect(atFifty.stepUp).toBe(55);

    expect(resolveAutoCompactThresholdSteps(95, undefined).stepUp).toBe(100);
    expect(resolveAutoCompactThresholdSteps(99, null).stepUp).toBe(100);
  });

  it("大窗口下自定义值 25 原样保留，可以继续走到 20 / 30", () => {
    // 1M 窗口下限 7：25 不在固定档位里，但必须照常展示并可步进。
    const steps = resolveAutoCompactThresholdSteps(25, 1_000_000);
    expect(steps.value).toBe(25);
    expect(steps.stepDown).toBe(20);
    expect(steps.stepUp).toBe(30);

    expect(resolveAutoCompactThresholdSteps(20, 1_000_000).stepDown).toBe(15);
    expect(resolveAutoCompactThresholdSteps(30, 1_000_000).stepUp).toBe(35);
  });

  it("一直往更早走会停在下限，再从下限按「+」回到 5% 粒度", () => {
    const atFloor = resolveAutoCompactThresholdSteps(7, 1_000_000);
    expect(atFloor.min).toBe(7);
    expect(atFloor.stepDown).toBeNull();
    expect(atFloor.stepUp).toBe(12);
    // 10 − 5 = 5 低于下限 7，夹到 7。
    expect(resolveAutoCompactThresholdSteps(10, 1_000_000).stepDown).toBe(7);
  });

  it("切换到大窗口模型后留下的 25%（低于当前下限）照常展示：不能再提前，往回先落到下限", () => {
    // 200k 窗口下限 32。
    const steps = resolveAutoCompactThresholdSteps(25, 200_000);
    expect(steps.value).toBe(25);
    expect(steps.min).toBe(32);
    expect(steps.stepDown).toBeNull();
    expect(steps.stepUp).toBe(32);
  });

  it("设置缺省或非法值按 Auto 展示", () => {
    for (const invalid of [undefined, null, Number.NaN, 4, 101, 50.5]) {
      const steps = resolveAutoCompactThresholdSteps(invalid, 200_000);
      expect(steps.value).toBe(AUTO_COMPACT_THRESHOLD_AUTO_PERCENT);
      expect(steps.stepUp).toBeNull();
      expect(steps.stepDown).toBe(90);
    }
  });
});
