import { describe, expect, it } from "vitest";
import type { ApiClient, ApiRequestInit } from "@zcode/shared";
import { createMarketingTouchService } from "../../services/src/marketing-touch/marketingTouchService.js";

// 本 fork 的策略：不回传用户对营销活动的「确认 / 取消」操作（行为埋点），但拉取投放列表的 GET
// 是限时活动横幅/弹窗的数据来源，必须继续工作。report 的调用方是 fire-and-forget，只依赖它
// 不会一直挂起，所以这里要求它正常 resolve 且一个请求都不发。

const DEVICE_MID = "11111111-2222-4333-8444-555555555555";
const BASE_URL = "https://zcode.example.com";

interface RecordedRequest {
  method: string;
  url: string;
  headers: Headers;
}

function createService() {
  const requests: RecordedRequest[] = [];
  const apiClient: ApiClient = {
    async request(input, init?: ApiRequestInit) {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(String(input));
      requests.push({ method, url: url.href, headers: new Headers(init?.headers) });
      if (method === "GET" && url.pathname === "/api/v1/marketing/touch") {
        return new Response(
          JSON.stringify({
            code: 0,
            data: { server_time: 1, language: "en-US", deliveries: [] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      // 任何其它请求（尤其是行为上报的 POST）都不应该出现；直接抛错让用例失败得更明确。
      throw new Error(`unexpected marketing request: ${method} ${url.href}`);
    },
  };
  const service = createMarketingTouchService({
    apiClient,
    getToken: async () => "token",
    getDeviceMid: () => DEVICE_MID,
    baseUrl: BASE_URL,
    appVersion: "1.0.0",
  });
  return { requests, service };
}

describe("营销触达服务", () => {
  it.each(["confirm", "cancel"] as const)(
    "report(%s) 正常 resolve，且不发出任何请求",
    async (actionType) => {
      const { requests, service } = createService();
      const snapshot = await service.query({ locale: "en-US" });
      requests.length = 0;

      await expect(
        service.report({
          locale: "en-US",
          scope: snapshot.scope,
          campaignId: "campaign-1",
          actionType,
        }),
      ).resolves.toBeUndefined();
      expect(requests).toEqual([]);
    },
  );

  it("query 仍然只发一次 GET 拉取投放列表，并带回本次领取的 scope", async () => {
    const { requests, service } = createService();

    const snapshot = await service.query({ locale: "en-US" });

    expect(requests).toHaveLength(1);
    const [request] = requests;
    if (!request) throw new Error("expected exactly one marketing request");
    expect(request.method).toBe("GET");
    // seq 是进程内自增的启动序号，只断言它的形状，不依赖前面用例调用过几次。
    const url = new URL(request.url);
    expect(url.origin + url.pathname).toBe(`${BASE_URL}/api/v1/marketing/touch`);
    expect(url.searchParams.get("seq")).toMatch(/^\d+$/u);
    expect(request.headers.get("X-Device-Mid")).toBe(DEVICE_MID);
    expect(request.headers.get("X-Client-Language")).toBe("en-US");
    expect(request.headers.get("Authorization")).toBe("Bearer token");
    expect(snapshot.deliveries).toEqual([]);
    expect(snapshot.scope).toEqual(expect.any(String));
    expect(snapshot.scope).not.toBe("");
  });
});
