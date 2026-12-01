import { describe, expect, it } from "vitest";
import {
  DEFAULT_COMMAND_HEARTBEAT_MS,
  MAX_COMMAND_HEARTBEAT_MS,
  MIN_COMMAND_HEARTBEAT_MS,
  TASK_OUTPUT_MAX_TIMEOUT_MS,
  TASK_OUTPUT_PROVIDER_DESCRIPTION,
  TaskOutputHeartbeatSchema,
  TaskOutputInputJsonSchema,
  TaskOutputInputSchema,
  TaskOutputResultJsonSchema,
  TaskOutputResultSchema,
  createTaskOutputProviderDescription,
} from "../src/tools/task-output.js";

describe("TaskOutput contracts", () => {
  it("exposes the canonical provider description", () => {
    expect(TASK_OUTPUT_PROVIDER_DESCRIPTION).toBe(
      [
        "DEPRECATED: Background tasks return their output file path in the tool result, and you receive a <task-notification> with the same path when the task completes.",
        "- For bash tasks: prefer using the Read tool on that output file path — it contains stdout/stderr.",
        "- For local_agent tasks: use the Agent tool result directly. Do NOT Read the .output file — it is a symlink to the full subagent conversation transcript (JSONL) and will overflow your context window.",
        "- For remote_agent tasks: prefer using the Read tool on the output file path — it contains the streamed remote session output (same as bash).",
        "",
        "- Retrieves output from a running or completed task (background shell, agent, or remote session)",
        "- Takes a task_id parameter identifying the task",
        "- Returns the task output along with status information",
        "- Use block=true (default) to wait for task completion",
        "- Use block=false for non-blocking check of current status",
        "- `timeout` is the max wait in ms for block=true: default 30 s normally, and the command-heartbeat interval (default 15 min) while the task is still running; maximum 60 min.",
        "- While the task is still running, leave `timeout` out so each call waits one heartbeat interval; polling with short timeouts costs one request per poll.",
        "- Task IDs can be found using the /tasks command",
        "- Works with all task types: background shells, async agents, and remote sessions",
      ].join("\n"),
    );
  });

  it("exposes the canonical provider input schema", () => {
    // `timeout` 不再是必填、也不再标 default：executor 用同一份 zod 解析入参后才交给 handler，
    // zod default 会让「省略」与「显式 30000」无法区分；标成必填还会让遵守 required 的模型每次显式传 30000。
    expect(TaskOutputInputJsonSchema).toEqual({
      type: "object",
      properties: {
        task_id: {
          type: "string",
          description: "The task ID to get output from",
        },
        block: {
          type: "boolean",
          default: true,
          description: "Whether to wait for completion",
        },
        timeout: {
          type: "number",
          minimum: 0,
          maximum: 3_600_000,
          description:
            "Max wait time in ms: default 30 s, or the command-heartbeat interval (15 min by default) while the task is still running when omitted; max 3600000",
        },
      },
      required: ["task_id", "block"],
      additionalProperties: false,
      $schema: "https://json-schema.org/draft/2020-12/schema",
    });
    expect(TASK_OUTPUT_MAX_TIMEOUT_MS).toBe(3_600_000);
  });

  it("applies the block default and leaves an omitted timeout absent", () => {
    const omitted = TaskOutputInputSchema.parse({ task_id: "agent_1" });
    expect(omitted).toEqual({ task_id: "agent_1", block: true });
    expect(omitted.timeout).toBeUndefined();
    expect(
      TaskOutputInputSchema.parse({
        task_id: "agent_1",
        block: "false",
        timeout: 0,
      }),
    ).toEqual({
      task_id: "agent_1",
      block: false,
      timeout: 0,
    });
    expect(TaskOutputInputSchema.parse({ task_id: "agent_1", block: "true" }).block).toBe(true);
    expect(
      TaskOutputInputSchema.safeParse({
        task_id: "agent_1",
        block: "1",
      }).success,
    ).toBe(false);
  });

  it("rejects unknown fields and negative timeouts", () => {
    expect(
      TaskOutputInputSchema.safeParse({
        task_id: "agent_1",
        extra: true,
      }).success,
    ).toBe(false);
    expect(
      TaskOutputInputSchema.safeParse({
        task_id: "agent_1",
        timeout: -1,
      }).success,
    ).toBe(false);
  });

  it("accepts an explicit timeout up to 60 minutes and rejects more", () => {
    // 旧上限是 600_000；提高上限是为了让模型能显式等过一个心跳（最长 120 分钟的一半）。
    for (const timeout of [600_001, 900_000, 3_600_000]) {
      expect(TaskOutputInputSchema.safeParse({ task_id: "agent_1", timeout }).success).toBe(true);
    }
    for (const timeout of [3_600_001, 7_200_000]) {
      expect({
        timeout,
        success: TaskOutputInputSchema.safeParse({ task_id: "agent_1", timeout }).success,
      }).toEqual({ timeout, success: false });
    }
  });

  it("carries the optional heartbeat fact on the result and keeps the result strict", () => {
    expect(TaskOutputResultJsonSchema.properties.heartbeat).toEqual({
      type: "object",
      properties: {
        elapsed_ms: { type: "number", minimum: 0 },
        interval_ms: { type: "number", exclusiveMinimum: 0 },
      },
      required: ["elapsed_ms", "interval_ms"],
      additionalProperties: false,
    });
    // 没有 heartbeat 的旧结果照常通过。
    expect(
      TaskOutputResultSchema.safeParse({ retrieval_status: "timeout", task: null }).success,
    ).toBe(true);
    expect(
      TaskOutputResultSchema.safeParse({
        retrieval_status: "timeout",
        task: null,
        heartbeat: { elapsed_ms: 900_000, interval_ms: 900_000 },
      }).success,
    ).toBe(true);
    expect(
      TaskOutputHeartbeatSchema.safeParse({ elapsed_ms: -1, interval_ms: 900_000 }).success,
    ).toBe(false);
    expect(TaskOutputHeartbeatSchema.safeParse({ elapsed_ms: 1, interval_ms: 0 }).success).toBe(
      false,
    );
    expect(
      TaskOutputResultSchema.safeParse({
        retrieval_status: "timeout",
        task: null,
        heartbeat: { elapsed_ms: 1, interval_ms: 1, extra: true },
      }).success,
    ).toBe(false);
  });

  it("states the default heartbeat in the description unless the runtime configures another one", () => {
    expect(createTaskOutputProviderDescription()).toBe(TASK_OUTPUT_PROVIDER_DESCRIPTION);
    // 显式传入默认值与不传等价：默认条目的描述必须与规范文本逐字相同。
    expect(
      createTaskOutputProviderDescription({ commandHeartbeatMs: DEFAULT_COMMAND_HEARTBEAT_MS }),
    ).toBe(TASK_OUTPUT_PROVIDER_DESCRIPTION);
    expect(TASK_OUTPUT_PROVIDER_DESCRIPTION).toContain(
      "the command-heartbeat interval (default 15 min) while the task is still running; maximum 60 min",
    );
    expect(TASK_OUTPUT_PROVIDER_DESCRIPTION).not.toContain("currently");

    const configured = createTaskOutputProviderDescription({ commandHeartbeatMs: 60_000 });
    expect(configured).toContain("the command-heartbeat interval (currently 1 min)");
    expect(configured).not.toContain("default 15 min");
    expect(createTaskOutputProviderDescription({ commandHeartbeatMs: 90_000 })).toContain(
      "command-heartbeat interval (currently 1.5 min)",
    );
    expect(
      createTaskOutputProviderDescription({ commandHeartbeatMs: MAX_COMMAND_HEARTBEAT_MS }),
    ).toContain("command-heartbeat interval (currently 120 min)");
    // 除心跳那一句外其余行不变。
    expect(configured.replace("(currently 1 min)", "(default 15 min)")).toBe(
      TASK_OUTPUT_PROVIDER_DESCRIPTION,
    );
  });

  it("keeps the default heartbeat inside the documented 1–120 minute range", () => {
    expect(MIN_COMMAND_HEARTBEAT_MS).toBe(60_000);
    expect(MAX_COMMAND_HEARTBEAT_MS).toBe(7_200_000);
    expect(DEFAULT_COMMAND_HEARTBEAT_MS).toBe(900_000);
    expect(DEFAULT_COMMAND_HEARTBEAT_MS).toBeGreaterThanOrEqual(MIN_COMMAND_HEARTBEAT_MS);
    expect(DEFAULT_COMMAND_HEARTBEAT_MS).toBeLessThanOrEqual(MAX_COMMAND_HEARTBEAT_MS);
  });
});
