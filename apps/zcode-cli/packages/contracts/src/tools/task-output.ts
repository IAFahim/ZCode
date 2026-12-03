import { z } from "zod";
import { toToolJsonSchema } from "./json-schema.js";

export const TASK_OUTPUT_TOOL_NAME = "TaskOutput";
export const TASK_OUTPUT_ALIASES = [
  "AgentOutputTool",
  "BashOutputTool",
  "AgentOutput",
  "BashOutput",
] as const;

/** block=true 省略 `timeout`、而任务已不在运行时的等待时长（沿用旧行为）。 */
export const TASK_OUTPUT_DEFAULT_TIMEOUT_MS = 30_000;
/** 显式 `timeout` 的上限：60 分钟。 */
export const TASK_OUTPUT_MAX_TIMEOUT_MS = 3_600_000;
/**
 * 命令心跳：任务仍在运行（running / pending）时，省略 `timeout` 的 TaskOutput 等满一个心跳间隔
 * 才返回，取代原来的 30 秒。30 秒一次意味着长命令期间每小时约 120 次付费请求，而每次返回的内容
 * 基本相同；与后台 Agent 无进展提醒的首次间隔（core，15 分钟）取同一量级。
 */
export const DEFAULT_COMMAND_HEARTBEAT_MS = 900_000;
/** 心跳的合法区间：1–120 分钟。区间外按缺席处理（见 core 的 resolveCommandHeartbeatMs）。 */
export const MIN_COMMAND_HEARTBEAT_MS = 60_000;
export const MAX_COMMAND_HEARTBEAT_MS = 120 * 60_000;
const MS_PER_MINUTE = 60_000;

/** 「子智能体总在后台运行」开启时描述里多出的一条：TaskOutput 对运行中的子代理不等待。 */
export const TASK_OUTPUT_ALWAYS_BACKGROUND_DESCRIPTION_LINE =
  "\n- For a running local_agent task: TaskOutput never waits, even with block=true — it returns the status at once, and a <task-notification> wakes you when the sub-agent completes, even if your turn has ended. Do not poll a sub-agent with TaskOutput: do other useful work, or end your turn if there is none; the user can keep talking to you while it runs.";

/**
 * TaskOutput 的 provider 描述。心跳间隔随运行时配置变化时写「当前值」，默认值写「默认值」：
 * 描述是模型判断「再等一次要多久」的依据，固定写 15 分钟会对改过设置的用户说错。
 * agentAlwaysBackground 为真时多一条：子代理运行中不等，结果由完成通知送回。
 */
export function createTaskOutputProviderDescription(
  input: { commandHeartbeatMs?: number; agentAlwaysBackground?: boolean } = {},
): string {
  return `DEPRECATED: Background tasks return their output file path in the tool result, and you receive a <task-notification> with the same path when the task completes.
- For bash tasks: prefer using the Read tool on that output file path — it contains stdout/stderr.
- For local_agent tasks: use the Agent tool result directly. Do NOT Read the .output file — it is a symlink to the full subagent conversation transcript (JSONL) and will overflow your context window.${input.agentAlwaysBackground ? TASK_OUTPUT_ALWAYS_BACKGROUND_DESCRIPTION_LINE : ""}
- For remote_agent tasks: prefer using the Read tool on the output file path — it contains the streamed remote session output (same as bash).

- Retrieves output from a running or completed task (background shell, agent, or remote session)
- Takes a task_id parameter identifying the task
- Returns the task output along with status information
- Use block=true (default) to wait for task completion
- Use block=false for non-blocking check of current status
- \`timeout\` is the max wait in ms for block=true: default 30 s normally, and the command-heartbeat interval (${describeHeartbeat(input.commandHeartbeatMs)}) while the task is still running; maximum 60 min.
- While the task is still running, leave \`timeout\` out so each call waits one heartbeat interval; polling with short timeouts costs one request per poll.
- Task IDs can be found using the /tasks command
- Works with all task types: background shells, async agents, and remote sessions`;
}

export const TASK_OUTPUT_PROVIDER_DESCRIPTION = createTaskOutputProviderDescription();

function describeHeartbeat(commandHeartbeatMs: number | undefined): string {
  if (commandHeartbeatMs === undefined || commandHeartbeatMs === DEFAULT_COMMAND_HEARTBEAT_MS) {
    return `default ${formatHeartbeatMinutes(DEFAULT_COMMAND_HEARTBEAT_MS)}`;
  }
  return `currently ${formatHeartbeatMinutes(commandHeartbeatMs)}`;
}

function formatHeartbeatMinutes(commandHeartbeatMs: number): string {
  const minutes = commandHeartbeatMs / MS_PER_MINUTE;
  // 宿主按整分钟下发；非整分钟（例如 1.5）保留一位小数，去掉无意义的 .0。
  return `${Number.isInteger(minutes) ? minutes : minutes.toFixed(1).replace(/\.0$/u, "")} min`;
}

/**
 * `timeout` 故意不带 `.default()`：executor 先用本 schema（runtimeInputSchema）解析入参，再把解析
 * 结果交给 handler，`.default(30_000)` 会让「省略」和「显式 30000」在 handler 里无法区分。省略时的
 * 等待时长由 handler 按任务状态决定：仍在运行 = 命令心跳，其余 = TASK_OUTPUT_DEFAULT_TIMEOUT_MS。
 * 不写 default 也让 provider 可见的 JSON Schema 不再把 `timeout` 列为必填并标 30000，否则遵守
 * required 的模型会每次显式传 30000，心跳就永远不生效。
 */
export const TaskOutputInputSchema = z
  .object({
    task_id: z.string().describe("The task ID to get output from"),
    block: semanticBoolean(z.boolean().default(true)).describe("Whether to wait for completion"),
    timeout: z
      .number()
      .min(0)
      .max(TASK_OUTPUT_MAX_TIMEOUT_MS)
      .optional()
      .describe(
        "Max wait time in ms: default 30 s, or the command-heartbeat interval (15 min by default) while the task is still running when omitted; max 3600000",
      ),
  })
  .strict();

export type TaskOutputInput = z.infer<typeof TaskOutputInputSchema>;

export const TaskOutputInputJsonSchema = toToolJsonSchema(TaskOutputInputSchema);

export const TaskOutputTaskSchema = z
  .object({
    task_id: z.string(),
    task_type: z.string(),
    status: z.string(),
    description: z.string(),
    output: z.string(),
    exitCode: z.number().nullable().optional(),
    error: z.string().optional(),
    prompt: z.string().optional(),
    result: z.string().optional(),
    outputFile: z.string().optional(),
    /** 运行中的后台 Agent 的当前进展（与无进展提醒同一份事实）。 */
    activity: z
      .object({
        last_progress_at: z.string(),
        no_progress_for_ms: z.number(),
        running_tools: z.array(
          z
            .object({
              tool_name: z.string(),
              running_for_ms: z.number(),
              summary: z.string().optional(),
            })
            .strict(),
        ),
        waiting_for_permission: z.boolean(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type TaskOutputTask = z.infer<typeof TaskOutputTaskSchema>;

/**
 * 命令心跳事实：只在 block=true 等待结束而任务仍在运行时随 `timeout` 返回，模型可见文本里的
 * `<heartbeat>` 块由它渲染。放进结果而不是在格式化时现算：输出 schema 是 strict 的，格式化函数
 * 也只拿得到结果对象；UI 投影不读它。
 */
export const TaskOutputHeartbeatSchema = z
  .object({
    /** 任务自 startedAt 起已运行的毫秒数；拿不到 startedAt 时是本次等待的时长。 */
    elapsed_ms: z.number().nonnegative(),
    /** 再次省略 `timeout` 时的等待时长（毫秒），即命令心跳间隔。 */
    interval_ms: z.number().positive(),
  })
  .strict();

export type TaskOutputHeartbeat = z.infer<typeof TaskOutputHeartbeatSchema>;

export const TaskOutputResultSchema = z
  .object({
    retrieval_status: z.enum(["success", "not_ready", "timeout"]),
    task: TaskOutputTaskSchema.nullable(),
    heartbeat: TaskOutputHeartbeatSchema.optional(),
    /**
     * 子代理不等待：「子智能体总在后台运行」开启时，block=true 遇到运行中的 local_agent 任务
     * 立即按 not_ready 返回（没有等过），由完成通知把结果送回；模型可见文本里对应
     * `<deferred_agent_wait>` 块。标记本身只是 true，事实在 retrieval_status / task 里。
     */
    deferred_agent_wait: z.literal(true).optional(),
  })
  .strict();

export type TaskOutputResult = z.infer<typeof TaskOutputResultSchema>;

export const TaskOutputResultJsonSchema = toToolJsonSchema(TaskOutputResultSchema);

function semanticBoolean(
  schema: z.ZodDefault<z.ZodBoolean>,
): z.ZodPreprocess<z.ZodDefault<z.ZodBoolean>> {
  return z.preprocess((value) => {
    if (value === "true") return true;
    if (value === "false") return false;
    return value;
  }, schema);
}
