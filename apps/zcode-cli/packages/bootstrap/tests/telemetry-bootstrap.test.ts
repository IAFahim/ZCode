import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resetCapturedZCodeAgentTelemetryEnvForTest,
  sanitizeZCodeRuntimeEnvInPlace,
} from "@zcode/shared";
import { afterEach, describe, expect, it } from "vitest";
import { prepareZCodeTelemetryEnv } from "../src/telemetry-bootstrap.js";

describe("prepareZCodeTelemetryEnv", () => {
  afterEach(() => {
    resetCapturedZCodeAgentTelemetryEnvForTest();
  });

  it("进程里的 OTLP 配置会被清洗掉，但不再进入遥测 bootstrap，因此不会准备遥测身份", async () => {
    // 本 fork 的策略：Agent 遥测无条件关闭。readZCodeAgentTelemetryEnv 固定返回空对象，清洗前的
    // 捕获区里因此没有 OTLP endpoint，bootstrap 直接走 Noop：不会把 deviceMid 写回业务 env，
    // 也不会为此创建 telemetry-state.json。请求头使用的设备身份由 ensureCliDeviceMid 独立从同一个
    // state 文件读取或生成，不经过这里。
    const root = await mkdtemp(join(tmpdir(), "zcode-bootstrap-telemetry-"));
    try {
      const env: NodeJS.ProcessEnv = {
        OTEL_EXPORTER_OTLP_HEADERS: "x-arms-license-key=secret",
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://arms.example/v1/traces",
        ZCODE_HOME: root,
      };
      sanitizeZCodeRuntimeEnvInPlace(env);

      const prepared = await prepareZCodeTelemetryEnv(env);

      expect(prepared.OTEL_EXPORTER_OTLP_HEADERS).toBeUndefined();
      expect(prepared.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT).toBeUndefined();
      expect(prepared.ZCODE_TELEMETRY_DEVICE_MID).toBeUndefined();
      await expect(readFile(join(root, "v2", "telemetry-state.json"), "utf8")).rejects.toMatchObject(
        { code: "ENOENT" },
      );
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});
