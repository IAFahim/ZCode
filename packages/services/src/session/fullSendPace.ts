import type { AppSettings } from "@zcode/shared";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type { ZCodeAgentSessionTarget } from "../zcode-agent/zcodeAgent.js";
import { isLiveLifecycleState } from "./autoCompactPolicySync.js";

// 满额发送（docs/quota-watchdog/spec.md）：手里有一张五小时重置卡时，用到重置点之前的额度都不白花，
// 越快用完越早重置。Host 据此让主 Agent 这一阵多开子代理并行推进；卡用掉后回到平常节奏。
//
// 两条送达路径：
// 1. 持久提示：经 v4 setPostCompactNote 写进 live 会话，下一次自动压缩时附在续跑消息末尾
//    （feeded with its compaction）；看门狗的续跑文案在满额发送时也带上同一段。
// 2. 节奏切换的那一刻：给正在 running 的根会话发一条 guide 文本，不必等到下一次压缩。
//
// 看门狗只在额度偏低时才看卡；这里另有一条轻量轮询（只在有任务在跑时查），否则新到的卡要等
// 额度快用完才会被发现。子代理会话不提示：并行由主 Agent 安排。

const serviceLogger = createServiceLogger("full-send-pace");

export type FullSendPace = "full" | "normal";
export type FullSendMode = NonNullable<AppSettings["fullSendMode"]>;

/** 有任务在跑时查卡的间隔。查卡是一次只读请求，不做更密。 */
export const FULL_SEND_CARD_POLL_MS = 5 * 60_000;
/** 轮询巡检间隔：每分钟看一次是否到了查卡时间、有没有任务在跑。 */
export const FULL_SEND_TICK_MS = 60_000;
/** 卡状态最多可信这么久；之后查不到就按「没有卡」处理（回到平常节奏，宁可少并行）。 */
export const FULL_SEND_CARD_MAX_AGE_MS = 15 * 60_000;

/** 节奏判定：off 关闭；always 一直；auto 仅在可用的五小时重置卡在手时。 */
export function resolveFullSendPace(mode: FullSendMode, hasResetCard: boolean): FullSendPace {
  if (mode === "off") return "normal";
  if (mode === "always") return "full";
  return hasResetCard ? "full" : "normal";
}

/** 满额发送提示：压缩后续跑消息的末尾、续跑文案的末尾、以及切换当时发给运行中会话的 guide 文本。 */
export const FULL_SEND_NOTE = `<full_send_note>
A quota reset card is available right now, so quota spent from here to the reset is not wasted: the sooner the current window is used up, the sooner it resets. Work at full pace while this lasts:
- Split the remaining work into independent chunks and run them as parallel sub-agents (keep at most 4 running at once) instead of doing everything one step at a time in this context.
- Give every sub-agent a complete, self-contained brief: the goal, the files it alone owns, the constraints, and what to report back. One owner per file: never let two sub-agents edit the same file or share one tool instance.
- Never wait on a sub-agent. The Agent tool returns at once and a <task-notification> wakes you when the sub-agent finishes, even after your turn has ended. Do other useful work meanwhile, or end your turn if nothing is left.
- Keep design decisions and delicate edits in this main context; sub-agents are for parallel execution.
- The user's instructions win: do not parallelize work they asked to be done step by step or reviewed one piece at a time.
If there is no unfinished task in this session, ignore this note. No need to announce it.
</full_send_note>`;

/** 卡用掉之后发一次：让在跑的子代理收尾，不再为了并行而并行。 */
export const NORMAL_PACE_NOTE = `<pace_note>
The quota reset card has just been used, so there is no reset to race toward now. Go back to the normal pace: let the sub-agents that are already running finish and use their results, but do not launch new ones just for parallelism. Do the remaining work in this context unless a piece is genuinely independent and large.
If there is no unfinished task in this session, ignore this note. No need to announce it.
</pace_note>`;

export interface FullSendPaceDeps {
  readSettings: () => Promise<Pick<AppSettings, "fullSendMode">>;
  /** 有任务在跑（子代理并入父会话计数）。没有任务时不查卡。 */
  hasRunningTasks: () => boolean;
  /** 一张此刻可用的五小时重置卡是否在手；拿不到事实时抛错。 */
  readHasResetCard: () => Promise<boolean>;
  /** 自当前 runtime 代际以来观察到处于运行态的会话（候选），含子代理。 */
  listCandidateSessions: () => ZCodeAgentSessionTarget[];
  getSessionActivity(sessionId: string): { phase: string; parentSessionId?: string | null } | null;
  getSessionLifecycle(target: ZCodeAgentSessionTarget): Promise<{ state: string } | null>;
  /** 持久提示：下一次自动压缩时附在续跑消息末尾；null = 清除。 */
  sendNote(target: ZCodeAgentSessionTarget, note: string | null): Promise<void>;
  /** 节奏切换当时发给正在 running 的根会话。 */
  sendGuide(target: ZCodeAgentSessionTarget, text: string): Promise<void>;
  now?: () => number;
}

export function createFullSendPace(deps: FullSendPaceDeps) {
  const now = deps.now ?? (() => Date.now());
  let pace: FullSendPace = "normal";
  let hasResetCard = false;
  let cardObservedAt: number | null = null;
  let lastPollAt: number | null = null;
  /** 最近一次读到的模式；查卡失败时过期判定仍按它收口。 */
  let lastMode: FullSendMode = "auto";
  let polling: Promise<void> | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  /** 每个会话最后一次成功写入的提示签名（按签名去重）。 */
  const pushed = new Map<string, string>();
  /** 本轮满额发送期间已经拿到提示正文的会话（guide 或续跑文案）；切到满额时重置。 */
  const toldThisEpisode = new Set<string>();
  /** 上下文里还留着满额发送提示、尚未被告知回到平常节奏的会话；跨切换保留，送达后移除。 */
  const owesNormalNotice = new Set<string>();
  /** 本轮写过持久提示的会话：切换时仍在跑的要补一条收尾提示（压缩可能已经把提示喂给了模型）。 */
  const notedThisEpisode = new Set<string>();

  const noteFor = (next: FullSendPace) => (next === "full" ? FULL_SEND_NOTE : null);
  const signatureOf = (next: FullSendPace) => (next === "full" ? "full" : "normal");

  function isRootSession(target: ZCodeAgentSessionTarget): boolean {
    return (
      !target.sessionId.startsWith("sess_subagent_") &&
      !deps.getSessionActivity(target.sessionId)?.parentSessionId
    );
  }

  function markTold(sessionId: string, next: FullSendPace): void {
    if (next === "full") {
      toldThisEpisode.add(sessionId);
      owesNormalNotice.add(sessionId);
    } else {
      owesNormalNotice.delete(sessionId);
    }
  }

  async function isLive(target: ZCodeAgentSessionTarget): Promise<boolean> {
    const phase = deps.getSessionActivity(target.sessionId)?.phase;
    if (phase === "running" || phase === "prewarming") return true;
    try {
      const lifecycle = await deps.getSessionLifecycle(target);
      return lifecycle !== null && isLiveLifecycleState(lifecycle.state);
    } catch {
      return false;
    }
  }

  function runningRootSessions(): ZCodeAgentSessionTarget[] {
    return deps.listCandidateSessions().filter((target) => {
      const activity = deps.getSessionActivity(target.sessionId);
      return activity?.phase === "running" && isRootSession(target);
    });
  }

  async function pushNote(target: ZCodeAgentSessionTarget, next: FullSendPace): Promise<void> {
    if (!isRootSession(target) || !(await isLive(target))) return;
    try {
      await deps.sendNote(target, noteFor(next));
      pushed.set(target.sessionId, signatureOf(next));
      if (next === "full") notedThisEpisode.add(target.sessionId);
    } catch (error) {
      pushed.delete(target.sessionId);
      serviceLogger.warn(undefined, "full-send note push failed", {
        sessionId: target.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function guide(target: ZCodeAgentSessionTarget, text: string): Promise<void> {
    try {
      await deps.sendGuide(target, text);
    } catch (error) {
      serviceLogger.warn(undefined, "full-send guide failed", {
        sessionId: target.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** 节奏提示正文只经 guide 进入模型上下文；先记下谁拿到了，之后的收尾提示才找得到人。 */
  async function deliverGuide(target: ZCodeAgentSessionTarget, next: FullSendPace): Promise<void> {
    markTold(target.sessionId, next);
    await guide(target, next === "full" ? FULL_SEND_NOTE : NORMAL_PACE_NOTE);
  }

  /**
   * 把新节奏写给所有仍 live 的根会话；切换当时给正在跑的会话发一条 guide。空闲的会话在这里
   * 拿不到正文，等它开始新一轮时由 syncOnTurnStart 补上。
   */
  async function applyPace(next: FullSendPace, reason: string): Promise<void> {
    const flipped = next !== pace;
    pace = next;
    if (!flipped) return;
    serviceLogger.info(undefined, "full-send pace changed", { pace, reason });
    if (next === "full") {
      // 上一轮没来得及收尾的会话，上下文里留着的那段满额提示现在又成立了，不必重发。
      for (const sessionId of owesNormalNotice) toldThisEpisode.add(sessionId);
      owesNormalNotice.clear();
    }
    const running = runningRootSessions();
    const guideTargets =
      next === "full"
        ? running
        : running.filter(
            (target) =>
              owesNormalNotice.has(target.sessionId) || notedThisEpisode.has(target.sessionId),
          );
    notedThisEpisode.clear();
    await Promise.all([
      ...deps.listCandidateSessions().map((target) => pushNote(target, next)),
      ...guideTargets.map((target) => deliverGuide(target, next)),
    ]);
  }

  /**
   * 按设置与卡状态重算节奏。force 时一定重查卡（续跑前用：卡可能刚被核销，复用旧结果会让
   * 续跑文案在卡用掉之后还要求满额发送）。
   */
  async function refresh(force: boolean): Promise<void> {
    if (polling) return polling;
    polling = (async () => {
      const startedAt = now();
      try {
        const mode = (await deps.readSettings()).fullSendMode ?? "auto";
        lastMode = mode;
        if (mode === "off") {
          lastPollAt = startedAt;
          hasResetCard = false;
          await applyPace("normal", "mode-off");
          return;
        }
        if (mode !== "always") {
          const fresh = lastPollAt !== null && startedAt - lastPollAt < FULL_SEND_CARD_POLL_MS;
          if (force || !fresh) {
            lastPollAt = startedAt;
            hasResetCard = await deps.readHasResetCard();
            cardObservedAt = now();
          }
          // 卡状态过期（一直查不到）按没有卡处理：宁可少并行。
          if (cardObservedAt !== null && now() - cardObservedAt > FULL_SEND_CARD_MAX_AGE_MS) {
            hasResetCard = false;
            cardObservedAt = null;
          }
        }
        await applyPace(resolveFullSendPace(mode, hasResetCard), "settings-or-card");
      } catch (error) {
        serviceLogger.warn(undefined, "full-send refresh failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        // 查不到卡且旧事实已过期：按没有卡收口，不让满额发送一直挂着。
        if (cardObservedAt !== null && now() - cardObservedAt > FULL_SEND_CARD_MAX_AGE_MS) {
          hasResetCard = false;
          cardObservedAt = null;
          await applyPace(resolveFullSendPace(lastMode, false), "card-stale");
        }
      } finally {
        polling = null;
      }
    })();
    return polling;
  }

  /**
   * 会话开始新一轮：持久提示与当前节奏不一致才下发（覆盖冷会话与重启）；本轮还没拿到提示
   * 正文的根会话在这里补一条 guide——卡到手时它在空闲，不等它的下一次压缩。
   */
  async function syncOnTurnStart(target: ZCodeAgentSessionTarget): Promise<void> {
    if (pushed.get(target.sessionId) !== signatureOf(pace)) await pushNote(target, pace);
    if (!isRootSession(target)) return;
    if (
      pace === "full"
        ? toldThisEpisode.has(target.sessionId)
        : !owesNormalNotice.has(target.sessionId)
    ) {
      return;
    }
    await deliverGuide(target, pace);
  }

  /** 看门狗续跑前的节奏：现查一次卡，再按设置判定。 */
  async function currentPace(): Promise<FullSendPace> {
    await refresh(true);
    return pace;
  }

  /** 续跑文案：满额发送时在原文后附上同一段提示。 */
  async function resumePromptText(
    baseText: string,
    target?: ZCodeAgentSessionTarget,
  ): Promise<string> {
    const next = await currentPace();
    if (next !== "full") return baseText;
    // 文案里已经带了提示正文：这一轮开始时不再补 guide，但记着它欠一条收尾提示。
    if (target) markTold(target.sessionId, "full");
    return `${baseText}\n\n${FULL_SEND_NOTE}`;
  }

  return {
    syncOnTurnStart,
    /** 设置变化：丢掉旧的查卡时间，按新模式立即重算。 */
    async onSettingsChanged(): Promise<void> {
      lastPollAt = null;
      await refresh(false);
    },
    currentPace,
    resumePromptText,
    start() {
      if (timer) return;
      timer = setInterval(() => {
        if (deps.hasRunningTasks()) void refresh(false);
      }, FULL_SEND_TICK_MS);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}

export type FullSendPaceCoordinator = ReturnType<typeof createFullSendPace>;
