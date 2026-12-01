import { describe, expect, it } from "vitest";
import tsupConfig, {
  resolvePreinstalledToolsTestBuild,
  resolveBuildPackagedAgentTelemetryEnv,
  resolveBuildRemoteCdnReleaseRoots,
  resolveDesktopTsupBundleSecurityOptions,
} from "../tsup.config";

type EsbuildLikeOptions = {
  chunkNames?: string;
  legalComments?: string;
};

function getChunkNames(configName: string): string | undefined {
  const configs = Array.isArray(tsupConfig) ? tsupConfig : [tsupConfig];
  const target = configs.find((config) => config.name === configName);
  expect(target).toBeDefined();

  const esbuildOptions: EsbuildLikeOptions = {};
  target?.esbuildOptions?.(esbuildOptions);
  return esbuildOptions.chunkNames;
}

function getExternal(configName: string): string[] {
  const configs = Array.isArray(tsupConfig) ? tsupConfig : [tsupConfig];
  const target = configs.find((config) => config.name === configName);
  expect(target).toBeDefined();
  expect(Array.isArray(target?.external)).toBe(true);
  return target?.external as string[];
}

function getNoExternal(configName: string): string[] {
  const configs = Array.isArray(tsupConfig) ? tsupConfig : [tsupConfig];
  const target = configs.find((config) => config.name === configName);
  expect(target).toBeDefined();
  expect(Array.isArray(target?.noExternal)).toBe(true);
  return target?.noExternal as string[];
}

function getDefines(configName: string): Record<string, string> {
  const configs = Array.isArray(tsupConfig) ? tsupConfig : [tsupConfig];
  const target = configs.find((config) => config.name === configName);
  expect(target).toBeDefined();
  return target?.define ?? {};
}

describe("desktop tsup chunk isolation", () => {
  it("预装清单覆盖只能由显式 E2E 构建开启，运行时变量和 test 后端不构成权限", () => {
    expect(
      resolvePreinstalledToolsTestBuild({
        ZCODE_ENV: "test",
        ZCODE_E2E_PREINSTALLED_TOOLS_CATALOG: "/tmp/fixture.json",
      }),
    ).toBe(false);
    expect(resolvePreinstalledToolsTestBuild({ NODE_ENV: "production" })).toBe(false);
    expect(
      resolvePreinstalledToolsTestBuild({
        NODE_ENV: "production",
        VITE_ZCODE_E2E_STORE_BRIDGE: "1",
      }),
    ).toBe(true);
  });

  it("ZIP 解包器应外置，避免 Electron ESM 启动时动态 require fs 崩溃", () => {
    for (const name of ["main", "host", "scheduler"]) expect(getExternal(name)).toContain("yauzl");
  });
  it("main 构建应将 chunk 输出到 main 子目录，避免覆盖 host 构建产物", () => {
    expect(getChunkNames("main")).toBe("main/chunk-[hash]");
  });

  it("host 构建应将 chunk 输出到 host 子目录，避免覆盖 main 构建产物", () => {
    expect(getChunkNames("host")).toBe("host/chunk-[hash]");
  });

  it("main/host 构建应外置飞书 SDK，避免 Electron ESM 动态 require 崩溃", () => {
    expect(getExternal("main")).toContain("@larksuiteoapi/node-sdk");
    expect(getExternal("host")).toContain("@larksuiteoapi/node-sdk");
  });

  it("main/host 构建应外置 yaml，避免 Electron ESM 动态 require 崩溃", () => {
    expect(getExternal("main")).toContain("yaml");
    expect(getExternal("host")).toContain("yaml");
  });

  it("main/host/scheduler 应内联 CUA producer，安装包不能依赖被排除的 @zcode node_modules", () => {
    for (const configName of ["main", "host", "scheduler"]) {
      expect(getNoExternal(configName)).toContain("@zcode/zcode-cua");
    }
  });

  it("main/host/scheduler 应内联 Provider workspace 包，Electron 不能直接加载 TypeScript 源码", () => {
    for (const configName of ["main", "host", "scheduler"]) {
      expect(getNoExternal(configName)).toContain("@zcode/provider");
      expect(getNoExternal(configName)).toContain("@zcode/provider-node");
    }
  });

  it("生产构建应压缩 main/host/preload 且不生成 sourcemap", () => {
    expect(resolveDesktopTsupBundleSecurityOptions({ NODE_ENV: "production" })).toEqual({
      keepNames: true,
      minify: true,
      sourcemap: false,
    });
  });

  it("开发构建应保留 sourcemap 方便本地调试", () => {
    expect(resolveDesktopTsupBundleSecurityOptions({ NODE_ENV: "development" })).toEqual({
      keepNames: false,
      minify: false,
      sourcemap: true,
    });
  });

  it("E2E coverage 构建应关闭压缩并保留 sourcemap", () => {
    expect(
      resolveDesktopTsupBundleSecurityOptions({
        NODE_ENV: "production",
        ZCODE_E2E_COVERAGE: "1",
      }),
    ).toEqual({
      keepNames: false,
      minify: false,
      sourcemap: true,
    });
  });

  it("remote runtime CDN 根应可由 CI 的 CDN_DOMAIN/OSS_PATH_PREFIX 多值注入", () => {
    expect(
      resolveBuildRemoteCdnReleaseRoots({
        CDN_DOMAIN: "cdn-zcode.z.ai,cdn.zcode-ai.com",
        OSS_PATH_PREFIX: "zcode/electron/releases",
      }),
    ).toEqual([
      "https://cdn-zcode.z.ai/zcode/electron/releases",
      "https://cdn.zcode-ai.com/zcode/electron/releases",
    ]);
  });

  it("remote runtime CDN 根的路径前缀数量不匹配时应失败", () => {
    expect(() =>
      resolveBuildRemoteCdnReleaseRoots({
        CDN_DOMAIN: "cdn-zcode.z.ai,cdn.zcode-ai.com",
        OSS_PATH_PREFIX: "new-prefix,old-prefix,extra-prefix",
      }),
    ).toThrow("OSS_PATH_PREFIX must contain one value or match CDN_DOMAIN count");
  });

  it("正式安装包 Agent OTLP 配置应被无条件忽略，即使构建环境提供了完整可用的端点", () => {
    // 本 fork 的策略：Agent 遥测无条件关闭。以前这里会把 ZCODE_PACKAGED_AGENT_OTEL_* 映射成
    // Main 使用的标准环境字段；现在任何输入都只能得到空对象，没有 OTLP 地址会被编译进安装包。
    expect(
      resolveBuildPackagedAgentTelemetryEnv({
        ZCODE_ENV: "production",
        ZCODE_PACKAGED_AGENT_OTEL_ENDPOINT: "https://arms.example.com/otlp",
        ZCODE_PACKAGED_AGENT_OTEL_HEADERS: "x-arms-license-key=write-only",
        ZCODE_PACKAGED_AGENT_OTEL_SERVICE_NAME: "zcode-cli-agent",
      }),
    ).toEqual({});
  });

  it("Agent OTLP 配置残缺或使用 HTTP 时不应再阻断构建", () => {
    // 旧实现会抛错保证上报链路可用；遥测关闭后这些校验只会无谓地阻断打包。
    expect(
      resolveBuildPackagedAgentTelemetryEnv({
        ZCODE_ENV: "production",
        ZCODE_PACKAGED_AGENT_OTEL_ENDPOINT: "https://arms.example.com/otlp",
      }),
    ).toEqual({});
    expect(
      resolveBuildPackagedAgentTelemetryEnv({
        ZCODE_ENV: "production",
        ZCODE_PACKAGED_AGENT_OTEL_ENDPOINT: "http://arms.example.com/otlp",
        ZCODE_PACKAGED_AGENT_OTEL_HEADERS: "x-arms-license-key=write-only",
      }),
    ).toEqual({});
  });

  it("release/current 与 Tag 构建缺少 Agent OTLP 配置时也应成功，与普通开发构建一样保持空对象", () => {
    expect(resolveBuildPackagedAgentTelemetryEnv({})).toEqual({});
    expect(
      resolveBuildPackagedAgentTelemetryEnv({
        CI: "true",
        CI_COMMIT_BRANCH: "release/current",
      }),
    ).toEqual({});
    expect(
      resolveBuildPackagedAgentTelemetryEnv({
        CI: "true",
        CI_COMMIT_TAG: "v3.6.0",
      }),
    ).toEqual({});
  });

  it("安装包身份与后端环境作为两个编译期常量注入每个 bundle", () => {
    // 打包后的应用不能依赖机器环境变量：ZCODE_PREVIEW_IDENTITY 在构建时折叠成 __ZCODE_PRODUCT_FLAVOR__。
    for (const entry of ["main", "host", "preload"] as const) {
      const defines = getDefines(entry);
      expect(defines).toHaveProperty("__ZCODE_ENV__");
      expect(defines).toHaveProperty("__ZCODE_PRODUCT_FLAVOR__");
      expect(['"production"', '"preview"']).toContain(defines.__ZCODE_PRODUCT_FLAVOR__);
    }
  });

  it("Agent OTLP 部署默认值只应编译进 Main bundle，且固定为空对象", () => {
    // define 必须保留：Main 侧的 resolvePackagedAgentTelemetryEnv 以它为唯一输入。
    // 值固定为 "{}"，所以即使构建环境带有 OTLP 端点，安装包里也没有任何地址可下发。
    const mainDefines = getDefines("main");
    const packagedAgentTelemetryEnv = mainDefines.__ZCODE_PACKAGED_AGENT_TELEMETRY_ENV__;
    expect(packagedAgentTelemetryEnv).toBe("{}");
    expect(JSON.parse(packagedAgentTelemetryEnv ?? "null")).toEqual({});
    expect(getDefines("host")).not.toHaveProperty("__ZCODE_PACKAGED_AGENT_TELEMETRY_ENV__");
    expect(getDefines("preload")).not.toHaveProperty("__ZCODE_PACKAGED_AGENT_TELEMETRY_ENV__");
  });

  it("所有 tsup 子构建都应关闭 esbuild legal comments 输出", () => {
    for (const configName of ["main", "host", "preload"]) {
      const configs = Array.isArray(tsupConfig) ? tsupConfig : [tsupConfig];
      const target = configs.find((config) => config.name === configName);
      expect(target).toBeDefined();

      const esbuildOptions: EsbuildLikeOptions = {};
      target?.esbuildOptions?.(esbuildOptions);
      expect(esbuildOptions.legalComments).toBe("none");
    }
  });
});
