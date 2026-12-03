import type { AutoCompactPolicyConfig } from "../deps.js";

/** 与模型无关、可被子代理原样继承的压缩策略项。 */
const SUBAGENT_INHERITED_COMPACT_KEYS = [
  "enabled",
  "usagePercentTrigger",
  "bufferTokens",
  "maxConsecutiveFailures",
  "microcompact",
] as const satisfies readonly (keyof AutoCompactPolicyConfig)[];

/**
 * 子代理继承父会话的自动压缩策略（开关 + 用户阈值），与父会话同比例压缩。
 * 修复原因：child 配置此前不带 compact，子代理一律按统一算法（窗口 − buffer）压缩，
 * Host 下发的用户阈值（context bar 的百分比）对子代理不生效。
 * 只继承与模型无关的项：窗口、输出上限与预算策略按子代理自己的模型重新解析
 * （见 resolveAutoCompactPolicyConfig），百分比因此落在子代理自己的窗口上。
 */
export function inheritSubagentCompactPolicy(
  parent: AutoCompactPolicyConfig | undefined,
): AutoCompactPolicyConfig | undefined {
  if (!parent) return undefined;
  const inherited: AutoCompactPolicyConfig = {};
  for (const key of SUBAGENT_INHERITED_COMPACT_KEYS) {
    const value = parent[key];
    if (value !== undefined) {
      (inherited as Record<string, unknown>)[key] = value;
    }
  }
  return Object.keys(inherited).length > 0 ? inherited : undefined;
}
