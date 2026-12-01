import { createServiceLogger } from "#src/logger/serviceLogger.js";

// 重置前压缩保持（compact hold）：额度重置前的 windowMs 内、且恰好只有一个任务在跑时，
// 自动压缩按"统一算法"（尽量晚压缩）执行，把压缩推迟到重置之后。
// 理由：压缩本身是一次吃满上下文的大请求。赶在重置前压缩，花掉的是马上就要被免费替换掉的
// 剩余额度，还可能正好卡在重置边缘失败。"只有一个任务在跑"是用户定的条件：多任务并行时
// 上下文增长快，等到重置再压缩不划算。
// 本模块只裁决"此刻是否处于保持期"；保持期内下发的策略见 autoCompactPolicySync。

const serviceLogger = createServiceLogger("compact-hold");

/** 轮询间隔：重置时刻已知时按时刻精确排程，轮询只兜底（设置变更 / 任务数变化 / 观测失败）。 */
export const COMPACT_HOLD_POLL_MS = 60_000;
/** 两次额度观测之间的最短间隔（任务数抖动时不反复拉快照）。 */
export const COMPACT_HOLD_MIN_OBSERVE_INTERVAL_MS = 15_000;
/** 已知重置时刻的复用上限：超过后重新观测（账号 / 套餐可能已切换）。 */
export const COMPACT_HOLD_OBSERVATION_TTL_MS = 10 * 60_000;

export interface CompactHoldInput {
  enabled: boolean;
  windowMs: number;
  runningTaskCount: number;
  /** 最近一次额度观测到的下次重置时刻（Unix 毫秒）；未知为 null。 */
  nextResetTime: number | null;
  now: number;
}

/** 是否处于保持期：开启 + 恰好一个任务在跑 + 重置在 (now, now + windowMs] 内。 */
export function resolveCompactHold(input: CompactHoldInput): boolean {
  if (!input.enabled || input.runningTaskCount !== 1) return false;
  if (input.nextResetTime === null || !Number.isFinite(input.nextResetTime)) return false;
  const untilReset = input.nextResetTime - input.now;
  return untilReset > 0 && untilReset <= input.windowMs;
}

/**
 * 在跑的任务数（跨工作区）：子代理会话的 parentSessionId 指向一个在跑的父会话时并入父任务，
 * 不算独立任务——子代理只是父任务的一部分，不应让"只有一个任务在跑"的判断落空。
 */
export function countRunningTasks(
  summaries: Iterable<{
    sessionId: string;
    phase: string;
    parentSessionId?: string | null;
  }>,
): number {
  const running = [...summaries].filter((summary) => summary.phase === "running");
  const runningIds = new Set(running.map((summary) => summary.sessionId));
  return running.filter(
    (summary) => !summary.parentSessionId || !runningIds.has(summary.parentSessionId),
  ).length;
}

export interface CompactHoldSettings {
  enabled: boolean;
  windowMs: number;
}

export interface CompactHoldCoordinatorDeps {
  readSettings: () => Promise<CompactHoldSettings>;
  /** 当前在跑（非终态）的会话数。 */
  countRunningTasks: () => number;
  /** 取下次重置时刻；拿不到为 null。 */
  observeNextResetTime: () => Promise<number | null>;
  /** 保持状态变化（进入 / 退出）时回调：true = 保持中。 */
  onChange: (holding: boolean) => void;
  now?: () => number;
  pollMs?: number;
}

export function createCompactHoldCoordinator(deps: CompactHoldCoordinatorDeps) {
  const now = deps.now ?? (() => Date.now());
  const pollMs = deps.pollMs ?? COMPACT_HOLD_POLL_MS;
  let holding = false;
  let knownResetTime: number | null = null;
  let observedAt = 0;
  /** 上一次观测抛错：下一个轮询就重试（不必等复用上限）。 */
  let observeFailed = false;
  let timer: NodeJS.Timeout | null = null;
  let evaluating = false;
  let rerun = false;
  let disposed = false;

  function setHolding(next: boolean, reason: string, detail: Record<string, unknown>): void {
    if (next === holding) return;
    holding = next;
    serviceLogger.info(
      next ? "auto-compact held until quota reset" : "auto-compact hold released",
      { reason, ...detail },
    );
    try {
      deps.onChange(next);
    } catch (error) {
      serviceLogger.warn("compact hold change handler failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function schedule(delayMs: number): void {
    if (disposed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(
      () => {
        timer = null;
        void evaluate("timer");
      },
      Math.max(1_000, Math.min(delayMs, pollMs)),
    );
  }

  async function run(reason: string): Promise<void> {
    const startedAt = now();
    const settings = await deps.readSettings();
    const running = deps.countRunningTasks();
    if (!settings.enabled || running !== 1) {
      // 不满足前提：忘掉已知的重置时刻，下次恰好一个任务在跑时重新观测。
      knownResetTime = null;
      observedAt = 0;
      observeFailed = false;
      setHolding(false, reason, { enabled: settings.enabled, runningTaskCount: running });
      schedule(pollMs);
      return;
    }

    const passed = knownResetTime !== null && knownResetTime <= startedAt;
    if (
      observedAt === 0 ||
      passed ||
      observeFailed ||
      startedAt - observedAt >= COMPACT_HOLD_OBSERVATION_TTL_MS
    ) {
      if (startedAt - observedAt >= COMPACT_HOLD_MIN_OBSERVE_INTERVAL_MS) {
        try {
          knownResetTime = await deps.observeNextResetTime();
          observeFailed = false;
          observedAt = now();
        } catch (error) {
          // 观测失败：按"没有保持"处理并记下时刻，下一个轮询再试；不拿过期的重置时刻硬撑。
          knownResetTime = null;
          observeFailed = true;
          observedAt = now();
          serviceLogger.warn("compact hold quota observation failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    const at = now();
    const hold = resolveCompactHold({
      enabled: settings.enabled,
      windowMs: settings.windowMs,
      runningTaskCount: running,
      nextResetTime: knownResetTime,
      now: at,
    });
    setHolding(hold, reason, { nextResetTime: knownResetTime, runningTaskCount: running });

    // 下一次看法：保持中 → 重置刚过的那一刻；未保持但知道重置时刻 → 窗口开始的那一刻；
    // 其余按轮询间隔。schedule 会把间隔压到 [1s, pollMs]。
    if (hold && knownResetTime !== null) {
      schedule(knownResetTime - at + 1_000);
    } else if (knownResetTime !== null) {
      schedule(knownResetTime - settings.windowMs - at + 1_000);
    } else {
      schedule(pollMs);
    }
  }

  async function evaluate(reason = "manual"): Promise<void> {
    if (evaluating) {
      // 已有一轮在跑：记下，收尾时再跑一轮，保证读到的是最新状态。
      rerun = true;
      return;
    }
    evaluating = true;
    try {
      await run(reason);
    } catch (error) {
      serviceLogger.warn("compact hold evaluation failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      schedule(pollMs);
    } finally {
      evaluating = false;
    }
    if (rerun && !disposed) {
      rerun = false;
      void evaluate("rerun");
    }
  }

  return {
    /** 此刻是否处于保持期。 */
    isHolding(): boolean {
      return holding;
    },
    /** 立即重新裁决（设置变更 / 会话开始或结束时由宿主调用）。 */
    evaluate(reason?: string): Promise<void> {
      return evaluate(reason);
    },
    start(): void {
      void evaluate("start");
    },
    dispose(): void {
      disposed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

export type CompactHoldCoordinator = ReturnType<typeof createCompactHoldCoordinator>;
