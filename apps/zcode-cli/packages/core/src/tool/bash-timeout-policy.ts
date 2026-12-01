import {
  DEFAULT_COMMAND_HEARTBEAT_MS,
  MAX_COMMAND_HEARTBEAT_MS,
  MIN_COMMAND_HEARTBEAT_MS,
} from "@zcode/contracts";

export interface BashTimeoutPolicy {
  defaultTimeoutMs: number;
  maxTimeoutMs: number;
}

export const DEFAULT_BASH_TIMEOUT_MS = 120_000;
export const DEFAULT_BASH_MAX_TIMEOUT_MS = 600_000;

export const DEFAULT_BASH_TIMEOUT_POLICY: BashTimeoutPolicy = {
  defaultTimeoutMs: DEFAULT_BASH_TIMEOUT_MS,
  maxTimeoutMs: DEFAULT_BASH_MAX_TIMEOUT_MS,
};

export function resolveBashTimeoutPolicy(
  env: Readonly<Record<string, string | undefined>>,
): BashTimeoutPolicy {
  const defaultTimeoutMs =
    parsePositiveTimeout(env.BASH_DEFAULT_TIMEOUT_MS) ?? DEFAULT_BASH_TIMEOUT_MS;
  const configuredMaxTimeoutMs = parsePositiveTimeout(env.BASH_MAX_TIMEOUT_MS);

  return {
    defaultTimeoutMs,
    maxTimeoutMs:
      configuredMaxTimeoutMs !== undefined
        ? Math.max(configuredMaxTimeoutMs, defaultTimeoutMs)
        : Math.max(DEFAULT_BASH_MAX_TIMEOUT_MS, defaultTimeoutMs),
  };
}

export function resolveBashTimeoutMs(
  inputTimeoutMs: number | undefined,
  policy: BashTimeoutPolicy,
): number {
  return Math.min(inputTimeoutMs || policy.defaultTimeoutMs, policy.maxTimeoutMs);
}

/**
 * 命令心跳间隔（AgentRuntimeConfig.commandHeartbeatMs）：TaskOutput 在任务仍在运行、且调用方没有
 * 显式传 `timeout` 时的等待时长。
 * 缺席或非法（非有限数、超出 1–120 分钟）一律按缺席处理，回落到 15 分钟，而不是夹到边界：
 * 过短的心跳会退回「每几十秒一次付费请求」，过长的夹紧也会让配置方以为自己的值生效了。
 */
export function resolveCommandHeartbeatMs(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_COMMAND_HEARTBEAT_MS;
  }
  const heartbeatMs = Math.trunc(value);
  if (heartbeatMs < MIN_COMMAND_HEARTBEAT_MS || heartbeatMs > MAX_COMMAND_HEARTBEAT_MS) {
    return DEFAULT_COMMAND_HEARTBEAT_MS;
  }
  return heartbeatMs;
}

function parsePositiveTimeout(value: string | undefined): number | undefined {
  if (!value?.trim()) return undefined;

  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) || parsed <= 0 ? undefined : parsed;
}
