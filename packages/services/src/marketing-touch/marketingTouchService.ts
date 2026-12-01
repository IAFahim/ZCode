import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  parseMarketingTouchResponse,
  SUPPORTED_LOCALES,
  type ApiClient,
  type Locale,
} from "@zcode/shared";
import { readApiJson } from "#src/providers/api/apiJson.js";
import type { IMarketingTouchService } from "#src/marketing-touch/marketingTouch.js";

// X-Client-Language 必须是真实界面语言（含 ja-JP/ru-RU/ko-KR），不能先降级成中英。
const localeSchema = z.enum(SUPPORTED_LOCALES);
// 序号属于本次服务进程启动，不能随组件、账号或服务实例重建而归零。
let bootRequestSeq = 0;

export function createMarketingTouchService(options: {
  apiClient: ApiClient;
  getToken: () => Promise<string | null | undefined>;
  getDeviceMid: () => string | undefined;
  baseUrl: string;
  appVersion: string;
  onSnapshot?: (snapshot: ReturnType<typeof parseMarketingTouchResponse>) => void;
}): IMarketingTouchService {
  let previousToken: string | undefined;
  let scope = randomUUID();
  async function context(locale: Locale) {
    const token = (await options.getToken())?.trim() || "";
    if (previousToken !== token) {
      previousToken = token;
      scope = randomUUID();
    }
    const device = z.string().uuid().parse(options.getDeviceMid());
    return {
      scope,
      headers: {
        "X-Device-Mid": device,
        "X-Client-Language": localeSchema.parse(locale),
        "X-ZCode-App-Version": options.appVersion,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    };
  }
  return {
    async query({ locale }) {
      const identity = await context(locale);
      const url = new URL("/api/v1/marketing/touch", options.baseUrl);
      url.searchParams.set("seq", String(bootRequestSeq++));
      const response = await readApiJson<unknown>(options.apiClient, url.href, {
        method: "GET",
        headers: identity.headers,
        timeoutMs: 15_000,
        redirect: "error",
      });
      if ((await context(locale)).scope !== identity.scope)
        throw new Error("marketing_identity_changed");
      const snapshot = parseMarketingTouchResponse(response);
      options.onSnapshot?.(snapshot);
      return { ...snapshot, scope: identity.scope };
    },
    async report(_input) {
      // 本 fork 的策略：不向服务端回传用户对营销活动「确认 / 取消」的操作 —— 这是行为埋点，
      // 不是产品功能。方法、参数与返回形状保持不变（仍 resolve 为 void），UI 侧的
      // fire-and-forget 调用不受影响，也不需要它区分「已上报」与「未上报」。
      // 拉取投放列表的 GET（上方 query）是限时活动横幅/弹窗的数据来源，属于产品功能，继续保留。
      return;
    },
  };
}
