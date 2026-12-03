import {
  CoreErrorType,
  SessionEventType,
  TASK_OUTPUT_ALIASES,
  TASK_OUTPUT_DEFAULT_TIMEOUT_MS,
  TASK_OUTPUT_TOOL_NAME,
  TaskOutputInputSchema,
  TaskOutputResultSchema,
  TaskOutputResultJsonSchema,
  TaskOutputInputJsonSchema,
  createCoreError,
  createTaskOutputProviderDescription,
  type TaskOutputHeartbeat,
  type TaskOutputInput,
  type TaskOutputResult,
  type TaskOutputTask,
} from "@zcode/contracts";
import { escapeXml } from "../../runtime-task/notification.js";
import type { RuntimeTaskSnapshot } from "../../runtime-task/registry.js";
import { formatPersistedOutputEnvelope } from "../result-persistence-format.js";
import { resolveCommandHeartbeatMs } from "../bash-timeout-policy.js";
import type {
  ToolEntry,
  ToolExecutionContext,
  ToolHandler,
  ToolHandlerFailure,
  ToolInputValidationContext,
  ToolInputValidationResult,
  ToolPersistedModelContentInput,
} from "../types.js";
import { formatCompactFileSize, projectTask, throwIfAborted } from "./task-output-projection.js";
import { formatWorkflowRunDuration } from "./workflow-run-introspection.js";

const TASK_OUTPUT_DEFAULT_LENGTH = 32_000;
const TASK_OUTPUT_MAX_LENGTH = 160_000;
const TASK_OUTPUT_PERSIST_THRESHOLD_CHARS = 100_000;
const TASK_OUTPUT_RESULT_BUDGET_BYTES = 400_000;
const TASK_OUTPUT_PERSIST_PREVIEW_CHARS = 2_000;
const TASK_OUTPUT_POLL_INTERVAL_MS = 100;
const TASK_OUTPUT_ERROR_CODE = {
  TASK_ID_REQUIRED: 1,
  TASK_NOT_FOUND: 2,
} as const;
/** 心跳块里给模型的固定指引：再等一次只花一次请求，别用短 timeout 轮询，有空先做别的事。 */
const TASK_OUTPUT_HEARTBEAT_GUIDANCE =
  "The task is still running. Waiting again with TaskOutput (block=true, no short timeout) costs one request per heartbeat interval; do not poll quickly. If there is other useful work that does not depend on this task, do it now and come back.";

/**
 * TaskOutput 条目。命令心跳随运行时配置注入（registerBuiltInTools → 本工厂）：ToolExecutionContext
 * 没有配置入口，handler 因此是闭包，与 Bash 的 timeoutPolicy 同一种注入方式。
 * agentAlwaysBackground 与 Agent 工具同一个开关：开启时子代理一律后台，block=true 遇到运行中的
 * 子代理不再等待（父回合因此不会被占住，用户在子代理运行期间仍能插话）。
 */
export function createTaskOutputToolEntry(
  options: { commandHeartbeatMs?: number; agentAlwaysBackground?: boolean } = {},
): ToolEntry {
  const commandHeartbeatMs = resolveCommandHeartbeatMs(options.commandHeartbeatMs);
  const agentAlwaysBackground = options.agentAlwaysBackground === true;
  return {
    aliases: TASK_OUTPUT_ALIASES,
    capability: "read output/logs from a background task",
    maxModelChars: TASK_OUTPUT_PERSIST_THRESHOLD_CHARS,
    metadata: {
      shouldDefer: true,
      name: TASK_OUTPUT_TOOL_NAME,
      searchHint: "read output/logs from a background task",
      description: createTaskOutputProviderDescription({
        commandHeartbeatMs,
        agentAlwaysBackground,
      }),
      readOnly: true,
      destructive: false,
      concurrentSafe: true,
      maxOutputBytes: TASK_OUTPUT_RESULT_BUDGET_BYTES,
      sideEffectScope: "none",
      riskLevel: "low",
      needsApproval: false,
    },
    handler: createTaskOutputHandler(commandHeartbeatMs, agentAlwaysBackground),
    validateInput: validateTaskOutputInput,
    formatModelContent: formatTaskOutputModelContent,
    formatPersistedModelContent: formatPersistedTaskOutputModelContent,
    inputSchema: TaskOutputInputJsonSchema,
    outputSchema: TaskOutputResultJsonSchema,
    runtimeInputSchema: TaskOutputInputSchema,
    runtimeOutputSchema: TaskOutputResultSchema,
    permission: {
      permission: "taskOutput",
      reason: "TaskOutput reads a background task from the current runtime",
      riskLevel: "low",
      sideEffectScope: "none",
      needsApproval: false,
      patternSources: ["toolName", "input"],
      alwaysAllowPatternSources: ["toolName"],
      denyPriority: "beforeAsk",
    },
    resultBudget: {
      maxInlineBytes: TASK_OUTPUT_RESULT_BUDGET_BYTES,
      maxModelBytes: TASK_OUTPUT_RESULT_BUDGET_BYTES,
      strategy: "artifact",
      preview: {
        maxBytes: TASK_OUTPUT_RESULT_BUDGET_BYTES,
        direction: "head",
      },
      artifact: {
        enabled: true,
        retention: "session",
      },
    },
    resultArtifactContentType: "text/plain",
    // 没有执行器 deadline：等待可能长达一个心跳（默认 15 分钟），只受 abort 约束。
    timeout: {
      kind: "none",
    },
    cancellation: {
      supported: true,
      cleanup: "none",
      userVisibleMessage: "TaskOutput was cancelled while waiting for the task",
    },
    trace: {
      required: true,
      propagateToAdapters: false,
      recordInput: "summary",
      recordOutput: "summary",
    },
  };
}

/** 默认心跳（15 分钟）下的条目：builtInTools 清单，以及不经 registerBuiltInTools 的直接使用者。 */
export const taskOutputToolEntry: ToolEntry = createTaskOutputToolEntry();

function createTaskOutputHandler(
  commandHeartbeatMs: number,
  agentAlwaysBackground: boolean,
): ToolHandler {
  return async (input, context) => {
    const parsed = TaskOutputInputSchema.parse(input) as TaskOutputInput;
    const inputFailure = getTaskOutputInputFailure(parsed, context.runtimeTaskRegistry);
    if (inputFailure) return inputFailure;

    const registry = requireRuntimeTaskRegistry(context);

    const initialTask = registry.get(parsed.task_id);
    if (!initialTask) {
      return taskOutputFailure(
        TASK_OUTPUT_ERROR_CODE.TASK_NOT_FOUND,
        `No task found with ID: ${parsed.task_id}`,
      );
    }

    // 子代理总在后台运行：运行中的子代理不等。结果由完成通知送回（父回合空闲时开一个新回合），
    // 等 TaskOutput 只会把父回合占住一个心跳，用户在这期间插不了话。不标 notified，通知照常发。
    if (
      parsed.block &&
      agentAlwaysBackground &&
      initialTask.type === "local_agent" &&
      isTaskActive(initialTask.status)
    ) {
      return taskOutputResult(
        "not_ready",
        await projectTask(initialTask, context),
        undefined,
        true,
      );
    }

    if (!parsed.block) {
      if (isTaskActive(initialTask.status)) {
        return taskOutputResult("not_ready", await projectTask(initialTask, context));
      }
      const projectedTask = await projectTask(initialTask, context);
      // notified 是完成结果已成功交付的 claim；投影前写入会在读取失败或
      // abort 时吞掉后续 completion notification。异步投影不会被外层取消竞态强制
      // 停止，因此 await 返回后必须再次检查 signal，再提交 claim。
      throwIfAborted(context.abortSignal);
      markTaskNotified(initialTask, context);
      return taskOutputResult("success", projectedTask);
    }

    await emitWaitingProgress(context);
    const waitMs = resolveTaskOutputWaitMs(parsed.timeout, initialTask.status, commandHeartbeatMs);
    const waitStartedAtMs = Date.now();
    const task = await waitForTask(parsed.task_id, waitMs, context);
    if (!task) {
      return taskOutputResult("timeout", null);
    }
    if (isTaskActive(task.status)) {
      const projectedTask = await projectTask(task, context);
      return taskOutputResult("timeout", projectedTask, {
        elapsed_ms: Math.max(0, Date.now() - resolveTaskStartedAtMs(task, waitStartedAtMs)),
        interval_ms: commandHeartbeatMs,
      });
    }
    const projectedTask = await projectTask(task, context);
    throwIfAborted(context.abortSignal);
    markTaskNotified(task, context);
    return taskOutputResult("success", projectedTask);
  };
}

/**
 * block=true 的等待时长。显式 `timeout` 永远按显式值；省略时按等待开始前的任务状态决定：
 * 仍在运行（running / pending）等一个命令心跳，其余沿用 30 秒默认。用等待开始前的状态而不是
 * 等待中的状态，是为了让「等多久」只取决于发起这次调用时的事实。
 */
function resolveTaskOutputWaitMs(
  explicitTimeoutMs: number | undefined,
  status: string,
  commandHeartbeatMs: number,
): number {
  if (explicitTimeoutMs !== undefined) return explicitTimeoutMs;
  return isTaskActive(status) ? commandHeartbeatMs : TASK_OUTPUT_DEFAULT_TIMEOUT_MS;
}

/**
 * 任务起点：registry 条目的 startedAt；缺席或不是有效时间时退回本次等待的开始时刻
 * （例如别处登记的条目没有带 startedAt）。
 */
function resolveTaskStartedAtMs(task: RuntimeTaskSnapshot, waitStartedAtMs: number): number {
  const startedAtMs = task.startedAt instanceof Date ? task.startedAt.getTime() : Number.NaN;
  return Number.isFinite(startedAtMs) ? startedAtMs : waitStartedAtMs;
}

function taskOutputFailure(errorCode: number, message: string): ToolHandlerFailure {
  return { result: false, errorCode, message };
}

function validateTaskOutputInput(
  input: unknown,
  context: ToolInputValidationContext,
): ToolInputValidationResult {
  const parsed = TaskOutputInputSchema.parse(input) as TaskOutputInput;
  return getTaskOutputInputFailure(parsed, context.runtimeTaskRegistry) ?? { result: true };
}

function getTaskOutputInputFailure(
  input: TaskOutputInput,
  registry: ToolInputValidationContext["runtimeTaskRegistry"],
): ToolHandlerFailure | undefined {
  if (!input.task_id) {
    return taskOutputFailure(TASK_OUTPUT_ERROR_CODE.TASK_ID_REQUIRED, "Task ID is required");
  }
  if (registry && !registry.get(input.task_id)) {
    return taskOutputFailure(
      TASK_OUTPUT_ERROR_CODE.TASK_NOT_FOUND,
      `No task found with ID: ${input.task_id}`,
    );
  }
  return undefined;
}

export function formatTaskOutputModelContent(output: unknown): string {
  const parsed = TaskOutputResultSchema.parse(output);
  const blocks = [`<retrieval_status>${parsed.retrieval_status}</retrieval_status>`];
  const task = parsed.task;
  if (task) {
    blocks.push(`<task_id>${task.task_id}</task_id>`);
    blocks.push(`<task_type>${task.task_type}</task_type>`);
    blocks.push(`<status>${task.status}</status>`);
    if (task.exitCode !== undefined && task.exitCode !== null) {
      blocks.push(`<exit_code>${task.exitCode}</exit_code>`);
    }
    if (task.output.trim()) {
      // 没有真实完整文件时，task_id 不是可读取路径，不能把它伪装成
      // “Full output”；此时保留原文，由外层的大结果 artifact 机制继续处理。
      const content = (
        task.outputFile ? truncateTaskOutput(task.output, task.outputFile) : task.output
      ).trimEnd();
      blocks.push(`<output>\n${content}\n</output>`);
    }
    if (task.error) {
      blocks.push(`<error>${task.error}</error>`);
    }
    if (task.activity) {
      blocks.push(formatTaskActivity(task.activity));
    }
  }
  // 心跳块排在最后：前面的块保持原样，模型按原有结构读状态与输出。
  if (parsed.heartbeat) {
    blocks.push(formatTaskHeartbeat(parsed.heartbeat));
  }
  if (parsed.deferred_agent_wait) {
    blocks.push(TASK_OUTPUT_DEFERRED_AGENT_WAIT_BLOCK);
  }
  return blocks.join("\n\n");
}

/**
 * 子代理不等待时追加。必须明说「再调用也不会等」，否则模型会把 not_ready 当成等待没生效而反复轮询，
 * 每次都是一次付费请求。
 */
const TASK_OUTPUT_DEFERRED_AGENT_WAIT_BLOCK = [
  "<deferred_agent_wait>",
  "<still_running>true</still_running>",
  "This sub-agent is still running and this call did not wait. Sub-agents run in the background: a <task-notification> wakes you when it completes, even if your turn has ended. Do not call TaskOutput for this task again - another call will not wait either. If you have other useful work, do it now; otherwise end your turn. The user can keep talking to you while it runs.",
  "</deferred_agent_wait>",
].join("\n");

/**
 * 命令心跳：等待结束而任务仍在运行时追加，告诉模型任务已经跑了多久、再等一次要多久。
 * 没有它，模型看到的只是又一个 timeout，容易以为等待没生效而改用短 timeout 轮询。
 */
function formatTaskHeartbeat(heartbeat: TaskOutputHeartbeat): string {
  return [
    "<heartbeat>",
    "<still_running>true</still_running>",
    `<elapsed_ms>${Math.floor(heartbeat.elapsed_ms)}</elapsed_ms>`,
    `<elapsed>${formatWorkflowRunDuration(heartbeat.elapsed_ms)}</elapsed>`,
    `<interval_ms>${Math.floor(heartbeat.interval_ms)}</interval_ms>`,
    TASK_OUTPUT_HEARTBEAT_GUIDANCE,
    "</heartbeat>",
  ].join("\n");
}

/** 运行中后台 Agent 的进展（与无进展提醒同一份事实），让模型判断是否卡住。 */
function formatTaskActivity(activity: NonNullable<TaskOutputTask["activity"]>): string {
  const lines = [
    "<activity>",
    `<last_progress_at>${activity.last_progress_at}</last_progress_at>`,
    `<no_progress_for_ms>${Math.floor(activity.no_progress_for_ms)}</no_progress_for_ms>`,
  ];
  if (activity.waiting_for_permission) {
    lines.push("<waiting_for_permission>true</waiting_for_permission>");
  }
  for (const tool of activity.running_tools) {
    lines.push(
      // 工具名和摘要来自 child 模型生成的工具入参，转义后才不会打乱父模型看到的块结构（!3563 评审 SG-04）。
      `<running_tool name="${escapeXml(tool.tool_name)}" running_for_ms="${Math.floor(tool.running_for_ms)}">${escapeXml(tool.summary ?? "")}</running_tool>`,
    );
  }
  lines.push("</activity>");
  return lines.join("\n");
}

export function truncateTaskOutput(
  output: string,
  outputPath: string,
  configuredValue = process.env.TASK_MAX_OUTPUT_LENGTH,
): string {
  const maxLength = resolveTaskOutputLength(configuredValue);
  if (output.length <= maxLength) return output;

  const prefix = `[Truncated. Full output: ${outputPath}]\n\n`;
  const tailLength = maxLength - prefix.length;
  return prefix + output.slice(-tailLength);
}

export function resolveTaskOutputLength(
  configuredValue = process.env.TASK_MAX_OUTPUT_LENGTH,
): number {
  if (!configuredValue) return TASK_OUTPUT_DEFAULT_LENGTH;
  const parsed = Number.parseInt(configuredValue, 10);
  if (Number.isNaN(parsed) || parsed <= 0) return TASK_OUTPUT_DEFAULT_LENGTH;
  return Math.min(parsed, TASK_OUTPUT_MAX_LENGTH);
}

function formatPersistedTaskOutputModelContent(input: ToolPersistedModelContentInput): string {
  return formatPersistedOutputEnvelope({
    content: input.content,
    formatBytes: formatCompactFileSize,
    originalBytes: input.content.length,
    persistedPath: input.persistedPath,
    previewChars: TASK_OUTPUT_PERSIST_PREVIEW_CHARS,
  });
}

async function waitForTask(
  taskId: string,
  timeoutMs: number,
  context: ToolExecutionContext,
): Promise<RuntimeTaskSnapshot | undefined> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    throwIfAborted(context.abortSignal);
    const task = context.runtimeTaskRegistry?.get(taskId);
    if (!task) return undefined;
    if (!isTaskActive(task.status)) return task;
    await delay(TASK_OUTPUT_POLL_INTERVAL_MS);
  }
  return context.runtimeTaskRegistry?.get(taskId);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

const isTaskActive = (status: string): boolean => status === "running" || status === "pending";

function markTaskNotified(task: RuntimeTaskSnapshot, context: ToolExecutionContext): void {
  context.runtimeTaskRegistry?.update(task.taskId, (current) =>
    current.notified ? current : { ...current, notified: true },
  );
}

async function emitWaitingProgress(context: ToolExecutionContext): Promise<void> {
  if (!context.emitEvent) return;

  await context.emitEvent({
    id: crypto.randomUUID() as never,
    sessionId: context.sessionId,
    turnId: context.turnId,
    type: SessionEventType.ToolCallProgress,
    timestamp: new Date(),
    traceId: context.traceId,
    sequenceNumber: 0,
    payload: {
      toolCallId: context.toolCallId as never,
      toolName: TASK_OUTPUT_TOOL_NAME,
      elapsedMs: 0,
    },
  });
}

function taskOutputResult(
  retrievalStatus: TaskOutputResult["retrieval_status"],
  task: TaskOutputTask | null,
  heartbeat?: TaskOutputHeartbeat,
  deferredAgentWait = false,
): TaskOutputResult {
  return {
    retrieval_status: retrievalStatus,
    task,
    ...(heartbeat ? { heartbeat } : {}),
    ...(deferredAgentWait ? { deferred_agent_wait: true as const } : {}),
  };
}

function requireRuntimeTaskRegistry(context: ToolExecutionContext) {
  const registry = context.runtimeTaskRegistry;
  if (registry) return registry;

  throw createCoreError(
    CoreErrorType.ConfigurationError,
    "Runtime task registry is not configured for TaskOutput",
    {
      context: {
        toolCallId: context.toolCallId,
        toolName: TASK_OUTPUT_TOOL_NAME,
      },
      recoverable: false,
    },
  );
}
