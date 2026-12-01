import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { transform } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildZCodeToolEnvPassthroughEnv,
  getCapturedZCodeAgentTelemetryEnv,
  readZCodeAgentTelemetryEnv,
  resetCapturedZCodeAgentTelemetryEnvForTest,
  sanitizeZCodeRuntimeEnv,
  sanitizeZCodeRuntimeEnvInPlace,
  shouldCaptureZCodeToolEnvPassthroughKey,
  shouldSanitizeZCodeRuntimeEnvKey,
  ZCODE_ARMS_RUM_ENDPOINT,
  ZCODE_AUTO_UPDATE_ENABLED,
  ZCODE_TELEMETRY_REPORT_ENDPOINT,
} from "@zcode/shared";
import { buildAgentTelemetrySpawnEnv } from "../../services/src/zcode-agent/agentTelemetryEnv.js";
import {
  createBuildTimeConfigDefines,
  resolveBuildTimeConfig,
} from "../../../scripts/build-time-config.mjs";

// 本 fork 的策略：产品遥测、行为统计与崩溃上报无条件关闭，没有任何环境变量或构建配置能把它们打开。
// 这些用例把策略钉死，避免以后合并上游时被悄悄恢复成「按构建期配置开关」。

const ARMS_ENDPOINT = "https://rum.example.com/app";
const REPORT_ENDPOINT = "https://zcode.example.com/api/v1/event/report";

const OTEL_ENV = {
  OTEL_EXPORTER_OTLP_ENDPOINT: "https://arms.example.com/otlp",
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://arms.example.com/otlp/v1/traces",
  OTEL_EXPORTER_OTLP_HEADERS: "x-arms-license-key=write-only",
  OTEL_EXPORTER_OTLP_TRACES_HEADERS: "x-arms-license-key=write-only",
  OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://arms.example.com/otlp/v1/metrics",
  OTEL_EXPORTER_OTLP_METRICS_HEADERS: "x-arms-license-key=write-only",
  OTEL_SERVICE_NAME: "zcode-cli-agent",
  OTEL_RESOURCE_ATTRIBUTES: "deployment.environment.name=production",
  OTEL_EXPORTER_OTLP_COMPRESSION: "gzip",
  ZCODE_MODEL_TELEMETRY_ENABLED: "1",
  ZCODE_TELEMETRY_DEVICE_MID: "11111111-2222-4333-8444-555555555555",
  ZCODE_TELEMETRY_RUNTIME_SURFACE: "desktop_local_host",
  ZCODE_TELEMETRY_RUNTIME_DISTRIBUTION: "packaged",
} as const;

/**
 * 按真实构建的方式把 env.ts 交给 esbuild，并注入指定的编译期 define，再求值取回导出。
 * env.ts 在运行时不依赖任何其它模块（只有 type import），所以可以脱离打包器单独执行。
 */
async function compileSharedEnvWithDefines(
  define: Record<string, string>,
): Promise<Record<string, unknown>> {
  const source = readFileSync(join(import.meta.dirname, "../../shared/src/env.ts"), "utf8");
  const { code } = await transform(source, {
    loader: "ts",
    format: "cjs",
    target: "node22",
    define,
  });
  const module = { exports: {} as Record<string, unknown> };
  runInNewContext(code, { module, exports: module.exports });
  return module.exports;
}

describe("遥测端点常量无条件为空", () => {
  it("即使构建期注入了上报地址，导出的常量仍是空串", () => {
    // 根 vitest.config.ts 为了让历史遥测用例可验证，固定把 __ZCODE_TELEMETRY_REPORT_ENDPOINT__
    // 定义成真实上报地址；本 fork 的常量不再读取这个 define。
    expect(ZCODE_ARMS_RUM_ENDPOINT).toBe("");
    expect(ZCODE_TELEMETRY_REPORT_ENDPOINT).toBe("");
    // 自动更新不属于遥测，必须仍是正常的布尔开关，防止误删相邻的 define 读取。
    expect(typeof ZCODE_AUTO_UPDATE_ENABLED).toBe("boolean");
  });

  it("构建环境变量配置了两个端点时，编译出的常量仍然为空", async () => {
    // 走真实的构建链：环境变量 -> build-time-config -> define。这条链本身不变，
    // 变的是 env.ts 不再消费它产出的 define。不读取仓库里的私有默认配置文件。
    const defines = createBuildTimeConfigDefines(
      await resolveBuildTimeConfig(
        {
          ZCODE_ARMS_RUM_ENDPOINT: ARMS_ENDPOINT,
          ZCODE_TELEMETRY_REPORT_ENDPOINT: REPORT_ENDPOINT,
        },
        { defaultsPath: join(import.meta.dirname, "telemetry-hard-off-no-defaults.json") },
      ),
    );
    const compiled = await compileSharedEnvWithDefines(defines);
    expect(compiled.ZCODE_ARMS_RUM_ENDPOINT).toBe("");
    expect(compiled.ZCODE_TELEMETRY_REPORT_ENDPOINT).toBe("");
  });

  it("直接以非空端点 define 编译 env.ts 也得不到端点，而其它 define 照常生效", async () => {
    // 不依赖 build-time-config 的实现细节，保证上面那条链以后被改成恒空时本用例仍有区分度。
    // 同时用自动更新与后端环境做对照：证明这个编译方式确实会应用 define，
    // 端点为空是因为常量忽略了 define，而不是用例本身没有生效。
    const compiled = await compileSharedEnvWithDefines({
      __ZCODE_ENV__: JSON.stringify("production"),
      __ZCODE_ARMS_RUM_ENDPOINT__: JSON.stringify(ARMS_ENDPOINT),
      __ZCODE_TELEMETRY_REPORT_ENDPOINT__: JSON.stringify(REPORT_ENDPOINT),
      __ZCODE_AUTO_UPDATE_ENABLED__: JSON.stringify(true),
    });
    expect(compiled.ZCODE_ENV).toBe("production");
    expect(compiled.ZCODE_AUTO_UPDATE_ENABLED).toBe(true);
    expect(compiled.ZCODE_ARMS_RUM_ENDPOINT).toBe("");
    expect(compiled.ZCODE_TELEMETRY_REPORT_ENDPOINT).toBe("");
  });
});

describe("Agent 的 OTLP 配置到达不了 Agent", () => {
  afterEach(() => {
    resetCapturedZCodeAgentTelemetryEnvForTest();
  });

  it("readZCodeAgentTelemetryEnv 对任意输入都返回空对象", () => {
    expect(readZCodeAgentTelemetryEnv(OTEL_ENV)).toEqual({});
    expect(readZCodeAgentTelemetryEnv({})).toEqual({});
  });

  it("清洗前的捕获不再留存 OTLP 配置，Agent 启动环境因此为空", () => {
    // 打包进 Main 的默认值、开发终端的继承环境、清洗前的进程内捕获都经过 readZCodeAgentTelemetryEnv；
    // 这里覆盖最后一段：捕获结果 -> Agent spawn 环境。
    sanitizeZCodeRuntimeEnvInPlace({ ...OTEL_ENV });
    expect(getCapturedZCodeAgentTelemetryEnv()).toEqual({});
    sanitizeZCodeRuntimeEnv({ ...OTEL_ENV });
    expect(getCapturedZCodeAgentTelemetryEnv()).toEqual({});
    expect(
      buildAgentTelemetrySpawnEnv({
        telemetryEnv: getCapturedZCodeAgentTelemetryEnv(),
        deviceMid: OTEL_ENV.ZCODE_TELEMETRY_DEVICE_MID,
        userId: "user@example.com",
        runtimeSurface: "desktop_local_host",
      }),
    ).toEqual({});
  });

  it("不再转发不等于不再清洗：OTEL 变量仍然不会进入 Bash、MCP 与 tool 子进程环境", () => {
    expect(sanitizeZCodeRuntimeEnv({ ...OTEL_ENV, PATH: "/usr/bin" })).toEqual({
      PATH: "/usr/bin",
    });
    const inPlace: Record<string, string | undefined> = { ...OTEL_ENV, HOME: "/home/user" };
    sanitizeZCodeRuntimeEnvInPlace(inPlace);
    expect(inPlace).toEqual({ HOME: "/home/user" });
    for (const key of Object.keys(OTEL_ENV)) {
      expect(shouldSanitizeZCodeRuntimeEnvKey(key)).toBe(true);
      // tool-env-passthrough 的职责是把被清洗的普通变量恢复给 Bash/tool；遥测键必须被排除在外。
      expect(shouldCaptureZCodeToolEnvPassthroughKey(key)).toBe(false);
    }
    // passthrough JSON 里即使手工夹带了 OTEL 键，也不会被恢复进子进程环境。
    expect(
      buildZCodeToolEnvPassthroughEnv({
        ...OTEL_ENV,
        ZCODE_TOOL_ENV_PASSTHROUGH_JSON: JSON.stringify(OTEL_ENV),
      }),
    ).toEqual({});
  });
});

describe("Main 进程自己的遥测出口无条件关闭", () => {
  // 这两处都在 Electron 主进程的启动路径上，单测无法直接导入执行，因此按仓库惯例断言源码接线。
  it("本地 TTFT 与渲染进程操作 trace 的 OTLP 导出器只拿到空 env，不会再读取启动环境", () => {
    const source = readFileSync(join(import.meta.dirname, "../src/main/index.ts"), "utf8");
    expect(source).toMatch(/createLocalTtftExporter\(\{[^}]*\benv: \{\},/u);
    expect(source).toMatch(
      /createRendererActionTraceBroker\(\{\s*exporter: createRendererActionTraceExporter\(\{\}\),/u,
    );
  });

  it("崩溃采集固定启动仅本地的 crashReporter，且不上传", () => {
    const bootstrap = readFileSync(
      join(import.meta.dirname, "../src/main/appCrashCaptureBootstrap.ts"),
      "utf8",
    );
    expect(bootstrap).toMatch(/initializeCrashCapture\(logger, false\)/u);
    const capture = readFileSync(
      join(import.meta.dirname, "../src/main/desktopCrashCapture.ts"),
      "utf8",
    );
    // .invalid 是保留的顶级域，永远不会解析；配合 uploadToServer=false，dump 只留在本地。
    expect(capture).toMatch(
      /LOCAL_ONLY_CRASH_SUBMIT_URL = "https:\/\/zcode\.invalid\/local-crash-only"/u,
    );
    expect(capture).toMatch(/crashReporter\.start\(\{[^}]*\buploadToServer: false,/u);
  });
});
