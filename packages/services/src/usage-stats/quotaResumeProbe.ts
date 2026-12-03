import type { ModelSelection } from "@zcode/shared";
import { classifyQuotaProbeError } from "./quotaWatchdogDomain.js";
import type {
  QuotaProbeResult,
  QuotaResumeDispatchPort,
  QuotaResumeTarget,
} from "./quotaResumeTracker.js";

// 额度报告滞后时的真实探测（见 gate 的 runQuotaProbe）：用任务自己的模型发一次最小的连通性请求
// （固定 "hi"、不带对话历史、输出上限 512 token）。不进对话；额度类失败不消耗额度。
//
// 探测前先把会话拉起来。2026-12-04 实机：等待重置的几个小时里 runtime 已被回收，existing-only 读取
// 以 "Session runtime is not ready" 失败，探测于是永远"没得到结论"、按 1→5→15→30 分钟阶梯无限推迟，
// 直到用户自己回来发消息；同一时刻 runtime 仍在线的另一个会话探测通过并正常续跑。
// 与派发路径同形：先 ensureSessionReady，再读模型选择。

export interface QuotaResumeProbeDeps {
  /** 把会话 runtime 拉到就绪（冷会话会启动 CLI）；与派发前的那一步是同一个调用。 */
  ensureSessionReady(target: QuotaResumeTarget): Promise<unknown>;
  /** 该会话当前生效的模型选择；拿不到时抛错。 */
  readModelSelection(target: QuotaResumeTarget): Promise<ModelSelection>;
  testModelConnectivity(
    target: QuotaResumeTarget,
    selection: ModelSelection,
    signal: AbortSignal,
  ): Promise<unknown>;
  /** 子代理会话不探测：它的意图由看门狗取消，也不该为一次探测把它单独拉起来。 */
  isSubagentSession(sessionId: string): boolean;
  /** 缺省 75 秒。 */
  probeTimeoutMs?: number;
}

export function createQuotaResumeProbe(
  deps: QuotaResumeProbeDeps,
): NonNullable<QuotaResumeDispatchPort["probeQuota"]> {
  const probeTimeoutMs = deps.probeTimeoutMs ?? 75_000;
  return async (target): Promise<QuotaProbeResult> => {
    if (deps.isSubagentSession(target.taskId)) {
      return { ok: false, kind: "other", detail: "subagent session" };
    }
    let selection: ModelSelection;
    try {
      await deps.ensureSessionReady(target);
      selection = await deps.readModelSelection(target);
    } catch (error) {
      return {
        ok: false,
        kind: "other",
        detail: `model selection unavailable: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    try {
      await deps.testModelConnectivity(target, selection, AbortSignal.timeout(probeTimeoutMs));
      return { ok: true };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { ok: false, kind: classifyQuotaProbeError(detail), detail: detail.slice(0, 300) };
    }
  };
}
