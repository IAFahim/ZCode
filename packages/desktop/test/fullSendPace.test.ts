import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFullSendPace,
  FULL_SEND_CARD_MAX_AGE_MS,
  FULL_SEND_NOTE,
  NORMAL_PACE_NOTE,
  resolveFullSendPace,
} from "@zcode/services/node";

// 满额发送：手里有五小时重置卡时提示主 Agent 并行推进；卡用掉后收尾。提示经两条路送达：
// 持久提示（下一次压缩时附在续跑消息末尾）与切换当时的 guide 文本（只给正在跑的根会话）。

const ROOT = { sessionId: "root", workspacePath: "/ws" };
const CHILD = { sessionId: "child", workspacePath: "/ws" };
const IDLE = { sessionId: "idle", workspacePath: "/ws" };
const LATE = { sessionId: "late", workspacePath: "/ws" };

function setup(
  initial: { mode?: "auto" | "always" | "off"; card?: boolean; followTimers?: boolean } = {},
) {
  let clock = 1_000_000;
  const state = {
    mode: initial.mode ?? "auto",
    card: initial.card ?? false,
    cardError: null as Error | null,
    runningTasks: 0,
    phases: new Map<string, { phase: string; parentSessionId?: string | null }>([
      [ROOT.sessionId, { phase: "running" }],
      [CHILD.sessionId, { phase: "running", parentSessionId: ROOT.sessionId }],
      [IDLE.sessionId, { phase: "idle" }],
      [LATE.sessionId, { phase: "running" }],
    ]),
  };
  const readHasResetCard = vi.fn(async () => {
    if (state.cardError) throw state.cardError;
    return state.card;
  });
  const sendNote = vi.fn(async () => {});
  const sendGuide = vi.fn(async () => {});
  const pace = createFullSendPace({
    readSettings: async () => ({ fullSendMode: state.mode }),
    hasRunningTasks: () => state.runningTasks > 0,
    readHasResetCard,
    listCandidateSessions: () => [ROOT, CHILD, IDLE, LATE],
    getSessionActivity: (sessionId) => state.phases.get(sessionId) ?? null,
    getSessionLifecycle: async () => ({ state: "ready" }),
    sendNote,
    sendGuide,
    now: initial.followTimers ? () => Date.now() : () => clock,
  });
  return {
    pace,
    state,
    sendNote,
    sendGuide,
    readHasResetCard,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const toSession =
  (sessionId: string) =>
  ([target]: unknown[]) =>
    (target as { sessionId: string }).sessionId === sessionId;

const notesTo = (sendNote: { mock: { calls: unknown[][] } }, sessionId: string) =>
  sendNote.mock.calls.filter(toSession(sessionId));

const guideTextsTo = (sendGuide: { mock: { calls: unknown[][] } }, sessionId: string) =>
  sendGuide.mock.calls.filter(toSession(sessionId)).map(([, text]) => text);

afterEach(() => {
  vi.useRealTimers();
});

describe("resolveFullSendPace", () => {
  it("off 关闭；always 一直；auto 只在五小时重置卡在手时", () => {
    expect(resolveFullSendPace("off", true)).toBe("normal");
    expect(resolveFullSendPace("always", false)).toBe("full");
    expect(resolveFullSendPace("auto", true)).toBe("full");
    expect(resolveFullSendPace("auto", false)).toBe("normal");
  });
});

describe("createFullSendPace", () => {
  it("卡到了：持久提示写给所有 live 的根会话，guide 只发给正在跑的根会话；子代理不提示", async () => {
    const { pace, state, sendNote, sendGuide } = setup();
    await pace.currentPace();
    expect(sendNote).not.toHaveBeenCalled();
    state.card = true;
    await pace.currentPace();
    expect(await pace.currentPace()).toBe("full");
    expect(notesTo(sendNote, ROOT.sessionId).at(-1)).toEqual([ROOT, FULL_SEND_NOTE]);
    expect(notesTo(sendNote, IDLE.sessionId).at(-1)).toEqual([IDLE, FULL_SEND_NOTE]);
    expect(notesTo(sendNote, CHILD.sessionId)).toEqual([]);
    expect(sendGuide.mock.calls.map(([target]) => target.sessionId)).toEqual([
      ROOT.sessionId,
      LATE.sessionId,
    ]);
    expect(sendGuide.mock.calls[0][1]).toBe(FULL_SEND_NOTE);
    pace.stop();
  });

  it("卡用掉：持久提示清除；收尾提示只发给被告知过满额发送且仍在跑的会话", async () => {
    const { pace, state, sendNote, sendGuide } = setup({ card: true });
    await pace.currentPace();
    state.card = false;
    state.phases.set(LATE.sessionId, { phase: "completed" });
    expect(await pace.currentPace()).toBe("normal");
    expect(notesTo(sendNote, ROOT.sessionId).at(-1)).toEqual([ROOT, null]);
    expect(notesTo(sendNote, IDLE.sessionId).at(-1)).toEqual([IDLE, null]);
    expect(sendGuide.mock.calls.at(-1)).toEqual([ROOT, NORMAL_PACE_NOTE]);
    // 再刷新一次（没有变化）不重复发任何东西。
    const guideCount = sendGuide.mock.calls.length;
    const noteCount = sendNote.mock.calls.length;
    await pace.currentPace();
    expect(sendGuide.mock.calls.length).toBe(guideCount);
    expect(sendNote.mock.calls.length).toBe(noteCount);
    pace.stop();
  });

  it("会话开始新一轮时按签名补发：重启后的第一个回合一定写一次，之后不重复", async () => {
    const { pace, sendNote } = setup();
    await pace.syncOnTurnStart(LATE);
    await pace.syncOnTurnStart(LATE);
    expect(notesTo(sendNote, LATE.sessionId)).toEqual([[LATE, null]]);
    pace.stop();
  });

  it("卡到手时在空闲的会话：开始新一轮时补一条 guide，且只补一次", async () => {
    const { pace, state, sendGuide } = setup({ card: true });
    await pace.currentPace();
    expect(guideTextsTo(sendGuide, IDLE.sessionId)).toEqual([]);
    state.phases.set(IDLE.sessionId, { phase: "running" });
    await pace.syncOnTurnStart(IDLE);
    await pace.syncOnTurnStart(IDLE);
    expect(guideTextsTo(sendGuide, IDLE.sessionId)).toEqual([FULL_SEND_NOTE]);
    pace.stop();
  });

  it("被提示过满额发送的会话在卡用掉时不在线：下一轮开始时补收尾提示", async () => {
    const { pace, state, sendGuide } = setup({ card: true });
    await pace.currentPace();
    state.phases.set(ROOT.sessionId, { phase: "idle" });
    state.card = false;
    await pace.currentPace();
    expect(guideTextsTo(sendGuide, ROOT.sessionId)).toEqual([FULL_SEND_NOTE]);
    state.phases.set(ROOT.sessionId, { phase: "running" });
    await pace.syncOnTurnStart(ROOT);
    await pace.syncOnTurnStart(ROOT);
    expect(guideTextsTo(sendGuide, ROOT.sessionId)).toEqual([FULL_SEND_NOTE, NORMAL_PACE_NOTE]);
    pace.stop();
  });

  it("续跑文案已经带了提示的会话开始运行时不再补 guide；子代理不补", async () => {
    const { pace, state, sendGuide } = setup({ card: true });
    await pace.currentPace();
    const before = sendGuide.mock.calls.length;
    expect(await pace.resumePromptText("continue", IDLE)).toBe(`continue\n\n${FULL_SEND_NOTE}`);
    state.phases.set(IDLE.sessionId, { phase: "running" });
    await pace.syncOnTurnStart(IDLE);
    await pace.syncOnTurnStart(CHILD);
    expect(sendGuide.mock.calls.length).toBe(before);
    pace.stop();
  });

  it("off 不查卡；always 不查卡也直接满额发送", async () => {
    const off = setup({ mode: "off", card: true });
    expect(await off.pace.currentPace()).toBe("normal");
    expect(off.readHasResetCard).not.toHaveBeenCalled();
    off.pace.stop();
    const always = setup({ mode: "always", card: false });
    expect(await always.pace.currentPace()).toBe("full");
    expect(always.readHasResetCard).not.toHaveBeenCalled();
    expect(notesTo(always.sendNote, ROOT.sessionId).at(-1)).toEqual([ROOT, FULL_SEND_NOTE]);
    always.pace.stop();
  });

  it("续跑文案：现查一次卡，卡刚被核销时不再附满额发送提示", async () => {
    const { pace, state, readHasResetCard } = setup({ card: true });
    expect(await pace.resumePromptText("continue the task")).toBe(
      `continue the task\n\n${FULL_SEND_NOTE}`,
    );
    state.card = false;
    expect(await pace.resumePromptText("continue the task")).toBe("continue the task");
    // 每次续跑前都现查，不复用上一次的结果。
    expect(await pace.resumePromptText("continue the task")).toBe("continue the task");
    expect(readHasResetCard).toHaveBeenCalledTimes(3);
    pace.stop();
  });

  it("查卡失败：旧事实 15 分钟内沿用，过期后回到平常节奏", async () => {
    const { pace, state, advance } = setup({ card: true });
    await pace.currentPace();
    state.cardError = new Error("network down");
    advance(FULL_SEND_CARD_MAX_AGE_MS - 1_000);
    expect(await pace.currentPace()).toBe("full");
    advance(2_000);
    expect(await pace.currentPace()).toBe("normal");
    pace.stop();
  });

  it("有任务在跑才按间隔查卡；没有任务时不发请求", async () => {
    vi.useFakeTimers();
    const { pace, state, readHasResetCard } = setup({ followTimers: true });
    pace.start();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(readHasResetCard).not.toHaveBeenCalled();
    state.runningTasks = 1;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(readHasResetCard).toHaveBeenCalledTimes(1);
    // 轮询间隔 5 分钟：期间每分钟的巡检不重复查。
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(readHasResetCard).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2 * 60_000 + 1_000);
    expect(readHasResetCard).toHaveBeenCalledTimes(2);
    pace.stop();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(readHasResetCard).toHaveBeenCalledTimes(2);
  });
});
