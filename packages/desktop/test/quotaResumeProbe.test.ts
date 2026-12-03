import { describe, expect, it, vi } from "vitest";
import { createQuotaResumeProbe } from "@zcode/services/node";

// 2026-12-04 实机：等待重置的几个小时里会话 runtime 已被回收，探测用 existing-only 读模型选择，
// 以 "Session runtime is not ready" 失败 → 永远"没得到结论"，按阶梯无限推迟，用户回来发消息才续跑。
// 这里钉住：探测先把会话拉到就绪；子代理会话不探测。

const TARGET = { taskId: "sess_1", workspacePath: "/ws" };
const SELECTION = { providerId: "account:zai-individual-coding-plan", modelId: "GLM-5.4" };

function setup(
  options: { subagent?: boolean; ensureError?: Error; readError?: Error; probeError?: string } = {},
) {
  const calls: string[] = [];
  const probe = createQuotaResumeProbe({
    ensureSessionReady: async (target) => {
      calls.push(`ensure:${target.taskId}`);
      if (options.ensureError) throw options.ensureError;
    },
    readModelSelection: async (target) => {
      calls.push(`read:${target.taskId}`);
      if (options.readError) throw options.readError;
      return SELECTION;
    },
    testModelConnectivity: async (target, selection) => {
      calls.push(`test:${target.taskId}:${selection.modelId}`);
      if (options.probeError) throw new Error(options.probeError);
    },
    isSubagentSession: (sessionId) => options.subagent === true && sessionId === TARGET.taskId,
  });
  return { probe, calls };
}

describe("createQuotaResumeProbe", () => {
  it("冷会话也探得了：先 ensureSessionReady，再读模型选择，最后发连通性请求", async () => {
    const { probe, calls } = setup();
    await expect(probe(TARGET)).resolves.toEqual({ ok: true });
    expect(calls).toEqual(["ensure:sess_1", "read:sess_1", "test:sess_1:GLM-5.4"]);
  });

  it("会话拉不起来或读不到模型选择：没得到结论（other），不发连通性请求", async () => {
    const notReady = setup({ readError: new Error("Session runtime is not ready") });
    await expect(notReady.probe(TARGET)).resolves.toEqual({
      ok: false,
      kind: "other",
      detail: "model selection unavailable: Session runtime is not ready",
    });
    expect(notReady.calls).toEqual(["ensure:sess_1", "read:sess_1"]);
    const failed = setup({ ensureError: new Error("workspace unavailable") });
    await expect(failed.probe(TARGET)).resolves.toMatchObject({ ok: false, kind: "other" });
    expect(failed.calls).toEqual(["ensure:sess_1"]);
  });

  it("连通性请求的失败按原规则归类：额度类是 quota，其余是 other", async () => {
    const quota = setup({ probeError: "[1308][Usage limit reached for 5 hour]" });
    await expect(quota.probe(TARGET)).resolves.toMatchObject({ ok: false, kind: "quota" });
    const other = setup({ probeError: "fetch failed: ECONNRESET" });
    await expect(other.probe(TARGET)).resolves.toMatchObject({
      ok: false,
      kind: "other",
      detail: "fetch failed: ECONNRESET",
    });
  });

  it("子代理会话：不碰 runtime，直接返回没得到结论", async () => {
    const { probe, calls } = setup({ subagent: true });
    await expect(probe(TARGET)).resolves.toEqual({
      ok: false,
      kind: "other",
      detail: "subagent session",
    });
    expect(calls).toEqual([]);
  });

  it("探测带超时信号", async () => {
    const signals: AbortSignal[] = [];
    const probe = createQuotaResumeProbe({
      ensureSessionReady: async () => {},
      readModelSelection: async () => SELECTION,
      testModelConnectivity: async (_target, _selection, signal) => {
        signals.push(signal);
      },
      isSubagentSession: () => false,
      probeTimeoutMs: 1_000,
    });
    await probe(TARGET);
    expect(signals).toHaveLength(1);
    expect(vi.isMockFunction(signals[0])).toBe(false);
  });
});
