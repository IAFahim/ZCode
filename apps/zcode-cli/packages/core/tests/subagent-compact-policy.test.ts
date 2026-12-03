import { describe, expect, it } from "vitest";
import { inheritSubagentCompactPolicy } from "../src/runtime/helpers/subagent-compact-policy.js";

describe("inheritSubagentCompactPolicy", () => {
  it("父会话没有下发策略时不给 child 设 compact", () => {
    expect(inheritSubagentCompactPolicy(undefined)).toBeUndefined();
    expect(inheritSubagentCompactPolicy({})).toBeUndefined();
  });

  it("继承 Host 下发的开关与用户阈值", () => {
    expect(inheritSubagentCompactPolicy({ enabled: true, usagePercentTrigger: 40 })).toEqual({
      enabled: true,
      usagePercentTrigger: 40,
    });
  });

  it("关闭自动压缩时子代理同样关闭（enabled: false 不能被当成缺省丢掉）", () => {
    expect(inheritSubagentCompactPolicy({ enabled: false })).toEqual({ enabled: false });
  });

  it("不继承与模型有关的项：窗口、输出上限、预算策略、摘要预留", () => {
    expect(
      inheritSubagentCompactPolicy({
        enabled: true,
        contextWindow: 1_000_000,
        maxOutputTokens: 64_000,
        modelContextBudgetStrategy: "preflight-v1",
        summaryReserveTokens: 9_000,
        thresholdPercentOverride: 50,
      }),
    ).toEqual({ enabled: true });
  });

  it("与模型无关的调优项原样继承", () => {
    expect(
      inheritSubagentCompactPolicy({
        bufferTokens: 13_000,
        maxConsecutiveFailures: 3,
        microcompact: { enabled: true },
      }),
    ).toEqual({
      bufferTokens: 13_000,
      maxConsecutiveFailures: 3,
      microcompact: { enabled: true },
    });
  });
});
