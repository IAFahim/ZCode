// 命令心跳（AgentRuntimeConfig.commandHeartbeatMs）到 TaskOutput 条目的全部几跳：
// resolveCommandHeartbeatMs → registerBuiltInTools（首次装配、分支刷新）→ createTaskOutputToolEntry，
// 以及子代理 runtime 对父配置的继承。条目上的描述由同一个解析后的心跳渲染，所以读描述就能确认
// 条目拿到的是哪个间隔；等待行为本身由 task-output-tool.test.ts 覆盖。
import {
  DEFAULT_COMMAND_HEARTBEAT_MS,
  MAX_COMMAND_HEARTBEAT_MS,
  MIN_COMMAND_HEARTBEAT_MS,
  TASK_OUTPUT_TOOL_NAME,
  createSessionId,
} from "@zcode/contracts";
import { describe, expect, it } from "vitest";
import { AgentRuntime } from "../src/runtime.js";
import { resolveCommandHeartbeatMs } from "../src/tool/bash-timeout-policy.js";
import { registerBuiltInTools } from "../src/tool/handlers/index.js";
import { createToolRegistry } from "../src/tool/registry.js";
import { initial, setup, spawn } from "./subagent-profile-scenario.js";
import { createTestSessionEventStore } from "./test-event-store.js";

const MINUTE_MS = 60_000;
const CONFIGURED_HEARTBEAT_MS = MINUTE_MS;
const CONFIGURED = "command-heartbeat interval (currently 1 min)";
const DEFAULT = "command-heartbeat interval (default 15 min)";

// 分支刷新的真实触发路径是第一次真实用户执行前的 shell 初始化（与 runtime-tool-allowlist.test.ts 同款）。
const CMD_SHELL_SELECTION = {
  dialect: "cmd",
  display: { name: "CMD" },
  id: "cmd",
  label: "CMD",
  path: "cmd.exe",
  source: "user-config",
} as const;

const HEARTBEAT_CONFIGS = [
  { config: { commandHeartbeatMs: CONFIGURED_HEARTBEAT_MS }, expected: CONFIGURED },
  // 缺席与非法都按缺席：15 分钟默认。
  { config: {}, expected: DEFAULT },
  { config: { commandHeartbeatMs: 1_000 }, expected: DEFAULT },
] as const;

function taskOutputDescription(registry: ReturnType<typeof createToolRegistry>): string {
  return registry.get(TASK_OUTPUT_TOOL_NAME)?.metadata.description ?? "";
}

describe("resolveCommandHeartbeatMs", () => {
  it("treats an absent or invalid value as absent and falls back to 15 minutes", () => {
    expect(resolveCommandHeartbeatMs(undefined)).toBe(DEFAULT_COMMAND_HEARTBEAT_MS);
    for (const invalid of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -MINUTE_MS,
      0,
      MIN_COMMAND_HEARTBEAT_MS - 1,
      MAX_COMMAND_HEARTBEAT_MS + 1,
    ]) {
      expect(resolveCommandHeartbeatMs(invalid)).toBe(DEFAULT_COMMAND_HEARTBEAT_MS);
    }
  });

  it("accepts whole or fractional minutes within 1–120 minutes", () => {
    expect(resolveCommandHeartbeatMs(MIN_COMMAND_HEARTBEAT_MS)).toBe(60_000);
    expect(resolveCommandHeartbeatMs(5 * MINUTE_MS)).toBe(300_000);
    expect(resolveCommandHeartbeatMs(90_000.7)).toBe(90_000);
    expect(resolveCommandHeartbeatMs(MAX_COMMAND_HEARTBEAT_MS)).toBe(7_200_000);
  });
});

describe("commandHeartbeatMs：registerBuiltInTools", () => {
  it("builds the TaskOutput entry with the configured interval", () => {
    const registry = createToolRegistry();
    registerBuiltInTools(registry, { commandHeartbeatMs: CONFIGURED_HEARTBEAT_MS });

    expect(taskOutputDescription(registry)).toContain(CONFIGURED);
    expect(taskOutputDescription(registry)).not.toContain(DEFAULT);
  });

  it("falls back to the default heartbeat when the option is absent or invalid", () => {
    for (const options of [
      {},
      { commandHeartbeatMs: 1_000 },
      { commandHeartbeatMs: MAX_COMMAND_HEARTBEAT_MS + 1 },
    ]) {
      const registry = createToolRegistry();
      registerBuiltInTools(registry, options);
      expect(taskOutputDescription(registry)).toContain(DEFAULT);
    }
  });
});

// 灰度门从 runtimeConfig 走到注册表的这一跳（runtime-tools.ts），心跳同理。
describe("AgentRuntime：commandHeartbeatMs 到工具注册表", () => {
  it.each(HEARTBEAT_CONFIGS)("config $config", ({ config, expected }) => {
    const registry = createToolRegistry();
    new AgentRuntime(createSessionId("command-heartbeat"), config, {
      eventStore: createTestSessionEventStore(),
      toolRegistry: registry,
    });

    expect(taskOutputDescription(registry)).toContain(expected);
  });
});

// 回归：注册面有两个入口。分支刷新（embedded-search-branch.ts）会用手头的选项重新注册全部内置工具，
// 漏传 commandHeartbeatMs 就会在 shell 初始化时把配置无声冲回默认。
describe("AgentRuntime：分支刷新后命令心跳不变", () => {
  it.each(HEARTBEAT_CONFIGS)("config $config", ({ config, expected }) => {
    const runtime = new AgentRuntime(createSessionId("command-heartbeat-refresh"), config, {
      eventStore: createTestSessionEventStore(),
      toolRegistry: createToolRegistry(),
    });
    // 首次装配后的形态。
    expect(taskOutputDescription(runtime.getToolRegistry())).toContain(expected);

    // 第一次真实用户执行前的 shell 初始化，内部走 refreshBranchAwareBuiltInTools。
    expect(runtime.initializeSessionShellEnvironmentIfNeeded(CMD_SHELL_SELECTION)).toBe(true);

    const refreshed = taskOutputDescription(runtime.getToolRegistry());
    expect(refreshed).toContain(expected);
    expect(refreshed).not.toContain(expected === CONFIGURED ? DEFAULT : CONFIGURED);
  });
});

// 子代理 runtime（methods/subagent.ts）继承父配置：子代理等待自己的长命令也用同一个心跳。
// 断言读子代理第一个模型请求里的工具声明。
describe("subagent child runtime inherits the command heartbeat", () => {
  it.each(HEARTBEAT_CONFIGS)("parent config $config", async ({ config, expected }) => {
    const scenario = setup(undefined, config);
    scenario.update({ ...initial(), tools: ["Read", TASK_OUTPUT_TOOL_NAME] });

    await scenario.turn([spawn("COMMAND_HEARTBEAT")]);

    const child = scenario.children.at(-1)!;
    const description = child.request.tools?.find(
      (tool) => tool.name === TASK_OUTPUT_TOOL_NAME,
    )?.description;
    expect(description).toContain(expected);
    expect(description).not.toContain(expected === CONFIGURED ? DEFAULT : CONFIGURED);
  });
});
