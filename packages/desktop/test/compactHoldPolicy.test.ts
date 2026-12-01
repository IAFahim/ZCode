import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  countRunningTasks,
  createCompactHoldCoordinator,
  resolveCompactHold,
  COMPACT_HOLD_OBSERVATION_TTL_MS,
} from "@zcode/services/node";

// 重置前压缩保持：额度重置前的窗口内、恰好只有一个任务在跑时，不自动压缩（把压缩推迟到重置之后）。

const NOW = 1_700_000_000_000;
const WINDOW = 20 * 60_000;
const RESET = NOW + 10 * 60_000;

describe("resolveCompactHold", () => {
  it("开启 + 恰好一个任务 + 重置在窗口内 → 保持；其余都不保持", () => {
    const base = {
      enabled: true,
      windowMs: WINDOW,
      runningTaskCount: 1,
      nextResetTime: RESET,
      now: NOW,
    };
    expect(resolveCompactHold(base)).toBe(true);
    expect(resolveCompactHold({ ...base, enabled: false })).toBe(false);
    expect(resolveCompactHold({ ...base, runningTaskCount: 0 })).toBe(false);
    expect(resolveCompactHold({ ...base, runningTaskCount: 2 })).toBe(false);
    expect(resolveCompactHold({ ...base, runningTaskCount: 3 })).toBe(false);
    expect(resolveCompactHold({ ...base, nextResetTime: null })).toBe(false);
    expect(resolveCompactHold({ ...base, nextResetTime: Number.NaN })).toBe(false);
    // 重置已在窗口之外（还早）或已经过去。
    expect(resolveCompactHold({ ...base, nextResetTime: NOW + WINDOW + 1 })).toBe(false);
    expect(resolveCompactHold({ ...base, nextResetTime: NOW })).toBe(false);
    expect(resolveCompactHold({ ...base, nextResetTime: NOW - 1 })).toBe(false);
    // 边界：恰好 windowMs 之前开始保持。
    expect(resolveCompactHold({ ...base, nextResetTime: NOW + WINDOW })).toBe(true);
  });
});

describe("countRunningTasks", () => {
  it("只数 running；子代理（父会话也在跑）并入父任务；父会话不在跑的子会话算独立任务", () => {
    expect(
      countRunningTasks([
        { sessionId: "main", phase: "running" },
        { sessionId: "child-a", phase: "running", parentSessionId: "main" },
        { sessionId: "child-b", phase: "running", parentSessionId: "main" },
      ]),
    ).toBe(1);
    expect(
      countRunningTasks([
        { sessionId: "main", phase: "running" },
        { sessionId: "other", phase: "running" },
        { sessionId: "child", phase: "running", parentSessionId: "main" },
      ]),
    ).toBe(2);
    // 父会话已结束 / 空闲：仍在跑的子会话（后台子代理）自己算一个任务。
    expect(
      countRunningTasks([
        { sessionId: "main", phase: "completedSuccess" },
        { sessionId: "child", phase: "running", parentSessionId: "main" },
      ]),
    ).toBe(1);
    expect(
      countRunningTasks([
        { sessionId: "a", phase: "prewarming" },
        { sessionId: "b", phase: "completedSuccess" },
        { sessionId: "c", phase: "error" },
        { sessionId: "d", phase: "draft" },
      ]),
    ).toBe(0);
    expect(countRunningTasks([])).toBe(0);
  });
});

describe("createCompactHoldCoordinator", () => {
  let clock: number;
  const settings = { enabled: true, windowMs: WINDOW };
  let running: number;
  let nextResetTime: number | null;
  let observeFails: boolean;
  const changes: boolean[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    clock = NOW;
    settings.enabled = true;
    settings.windowMs = WINDOW;
    running = 1;
    nextResetTime = RESET;
    observeFails = false;
    changes.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function create(pollMs = 60_000) {
    const observeNextResetTime = vi.fn(async () => {
      if (observeFails) throw new Error("entitlement unavailable");
      return nextResetTime;
    });
    const coordinator = createCompactHoldCoordinator({
      readSettings: async () => settings,
      countRunningTasks: () => running,
      observeNextResetTime,
      onChange: (holding) => {
        changes.push(holding);
      },
      now: () => clock,
      pollMs,
    });
    return { coordinator, observeNextResetTime };
  }

  /** 推进假时钟并冲掉微任务（协调器的评估是异步的）。 */
  async function tick(ms: number) {
    clock += ms;
    await vi.advanceTimersByTimeAsync(ms);
  }

  it("恰好一个任务在跑、重置在窗口内 → 进入保持；重置一过 → 释放", async () => {
    const { coordinator, observeNextResetTime } = create();
    coordinator.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.isHolding()).toBe(true);
    expect(changes).toEqual([true]);

    // 保持中：每分钟看一眼，不反复拉额度（已知重置时刻在有效期内）。
    await tick(60_000);
    expect(coordinator.isHolding()).toBe(true);
    expect(observeNextResetTime).toHaveBeenCalledTimes(1);

    // 重置已过（报告改带下一个窗口）：重新观测 → 不在窗口内 → 释放。
    nextResetTime = RESET + 5 * 60 * 60_000;
    await tick(10 * 60_000);
    expect(coordinator.isHolding()).toBe(false);
    expect(changes).toEqual([true, false]);
    coordinator.dispose();
  });

  it("重置还早：不保持，10 分钟复用期内不反复观测；进入窗口后开始保持", async () => {
    nextResetTime = NOW + 2 * 60 * 60_000;
    const { coordinator, observeNextResetTime } = create();
    coordinator.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.isHolding()).toBe(false);
    expect(changes).toEqual([]);

    // 每分钟轮询；已知的重置时刻在 10 分钟复用期内不重新观测。
    await tick(5 * 60_000);
    expect(observeNextResetTime).toHaveBeenCalledTimes(1);
    expect(coordinator.isHolding()).toBe(false);

    // 复用期到（10 分钟）：重新观测，此刻报告的重置已在 20 分钟窗口内 → 保持。
    nextResetTime = clock + 15 * 60_000;
    await tick(5 * 60_000);
    expect(observeNextResetTime).toHaveBeenCalledTimes(2);
    expect(coordinator.isHolding()).toBe(true);
    expect(changes).toEqual([true]);
    coordinator.dispose();
  });

  it("两个任务在跑：即使重置就在眼前也不保持；回到恰好一个任务时立即重新裁决", async () => {
    running = 2;
    const { coordinator } = create();
    coordinator.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.isHolding()).toBe(false);
    expect(changes).toEqual([]);

    running = 1;
    await coordinator.evaluate("session-running");
    expect(coordinator.isHolding()).toBe(true);
    expect(changes).toEqual([true]);

    // 又开了一个任务：宿主触发重新裁决 → 释放。
    running = 2;
    await coordinator.evaluate("session-running");
    expect(coordinator.isHolding()).toBe(false);
    expect(changes).toEqual([true, false]);
    coordinator.dispose();
  });

  it("设置关闭：不保持；保持中关闭设置 → 立即释放", async () => {
    settings.enabled = false;
    const { coordinator, observeNextResetTime } = create();
    coordinator.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.isHolding()).toBe(false);
    expect(observeNextResetTime).not.toHaveBeenCalled();

    settings.enabled = true;
    await coordinator.evaluate("settings-changed");
    expect(coordinator.isHolding()).toBe(true);

    settings.enabled = false;
    await coordinator.evaluate("settings-changed");
    expect(coordinator.isHolding()).toBe(false);
    expect(changes).toEqual([true, false]);
    coordinator.dispose();
  });

  it("额度观测失败：按没有保持处理，下一个轮询再试；恢复后正常进入保持", async () => {
    observeFails = true;
    const { coordinator } = create();
    coordinator.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.isHolding()).toBe(false);

    observeFails = false;
    nextResetTime = clock + 5 * 60_000;
    await tick(60_000);
    expect(coordinator.isHolding()).toBe(true);
    coordinator.dispose();
  });

  it("dispose 后不再排程", async () => {
    const { coordinator, observeNextResetTime } = create();
    coordinator.start();
    await vi.advanceTimersByTimeAsync(0);
    coordinator.dispose();
    expect(vi.getTimerCount()).toBe(0);
    await tick(5 * 60_000);
    expect(observeNextResetTime).toHaveBeenCalledTimes(1);
    expect(coordinator.isHolding()).toBe(true);
  });

  it("复用期到后重新观测：报告已不再带重置时刻 → 不拿旧时刻硬撑，释放", async () => {
    const { coordinator, observeNextResetTime } = create(5 * 60_000);
    coordinator.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(observeNextResetTime).toHaveBeenCalledTimes(1);
    expect(coordinator.isHolding()).toBe(true);

    // 复用期内：不重新观测。
    await tick(5 * 60_000);
    expect(observeNextResetTime).toHaveBeenCalledTimes(1);
    expect(coordinator.isHolding()).toBe(true);

    // 复用期到：重新观测，报告不再带重置时刻 → 释放。
    nextResetTime = null;
    await tick(5 * 60_000);
    expect(observeNextResetTime).toHaveBeenCalledTimes(2);
    expect(coordinator.isHolding()).toBe(false);
    expect(changes).toEqual([true, false]);
    coordinator.dispose();
  });

  it("复用上限常量是有限的（账号 / 套餐可能切换）", () => {
    expect(COMPACT_HOLD_OBSERVATION_TTL_MS).toBeGreaterThan(0);
    expect(COMPACT_HOLD_OBSERVATION_TTL_MS).toBeLessThanOrEqual(30 * 60_000);
  });
});
