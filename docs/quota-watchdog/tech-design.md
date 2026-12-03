# 配额守护与自动续跑（Quota Watchdog + Auto-Resume）技术设计

> **状态：v1 已实现（2026-10-30），实现偏差已回写 §0/§3/§5/§9/§12。**
> 产品规则、阈值与验收场景见 [spec.md](./spec.md)；本文定模块放置、接线点、CAS 探测扩展、
> 事件顺序与风险登记。实现与本文冲突时先回写本文再改代码。

## 0.A 实现偏差回写（2026-10-30）

1. **派发所有者简化**：意图派发不在 scheduler/main 链路（原 §9 设计），改在 **Host services
   进程内** `quotaWatchdogService` 自持的 rescheduling timer 完成（复用
   `offPeakTaskService` 的 timer-loop 模式）。理由：执行目标就是本进程的 session
   （`zcodeTaskService.sendPrompt` / `zcodeAgentService.sendConversationCommandV4`），
   scheduler→main→host 的跨进程转发是纯开销；不新增 `HostMessageTypes.ResumeRun` 与
   scheduler tick 分支。§9 的 scheduler 接线设计保留为历史参考，不再实现。
2. **失败事实来源**：renderer 上报（`useAutoResumeReport` →
   `IUsageStatsService.reportAutoResumeFailure`），Host 校验去重后落库；不做 Host 侧
   turn.failed 订阅（adapter 全量事件面改造风险高，renderer 归因口径最全）。
3. **派发路径现状**：v1 上报不携带失败行 row target → 实际走 attributed `sendText`
   （`resumeIntentId` 归属）；`retryTurn` + 扩展 CAS 探测（ACK 新增 additive
   `logEpochAtDecision`，CLI stale 裁决回传代际）已实现，row target 捕获补齐后自动成为首选。
4. **额度派发门**：派发前 live 快照证实 remaining > 0，未恢复走 `reschedulePending`
   （不消耗 attempt）。
5. **v1 UI**：上报 toast + 设置卡片；失败横幅次级行延后（spec §5）。

## 0. 导读与关键决策

| 决策 | 一句话 |
| --- | --- |
| **看门狗驻 Host** | `quotaWatchdogService` 注册在 services node（Host 进程），随 App 存活；App 不运行即不工作（明确限制，spec §3.6） |
| **快照只走既有通道** | 剩余百分比与 `nextResetTime` 只来自 `usageStatsService.getEntitlementSnapshot`（live 网络快照，无 Host 缓存）；抛错保留 last-good，不清态 |
| **自动核销复用 `/use`** | 看门狗消费 `/status` 已有卡，并可在主动状态（≤阈值）按 Coordinator 同款冷却触发 `/opportunity` 资格判断——补位 renderer 窗口 hidden 时的轮询真空（§7）；幂等 key、冷却、对账同一套规则 |
| **意图持久化** | `resume_intents` 表（tasks-index.sqlite，`offPeakTaskRepo.ts` 旁新增 Repo）；每 task 至多一条 pending；重启恢复对齐 `recoverInterrupted` 模式 |
| **派发复用调度管线** | scheduler tick 认领到期意图 → main `HostMessageTypes.ResumeRun`（与 `CronRun`/`OffPeakRun` 并列）→ Host 执行；不新建第二条派发通道 |
| **恢复执行双路径** | 首选 v4 `retryTurn`（canonical intent 重放）经扩展 CAS 探测；探测连续失败回退 attributed `sendText`（automation/offPeak 归属模式） |
| **admission 不旁路** | 两条路径都经 CLI `CommandInbox` 既有 admission 与 owner/lease 路由；无第二条已接纳队列 |
| **设置全 opt-out** | 4 项设置默认开启/默认值；全关 = 零行为变化（不建表、不注册调度分支） |

## 1. 背景与目标

现状痛点：任务轮因套餐额度耗尽（1005/1308/1310 等）或瞬时 API 错误失败后，即使用户离开，
也只能等用户回来手动重试；同时重置卡只能由用户点击核销，额度见底时卡在账户里闲置。

目标：在桌面 Host 内提供 (1) 失败任务的自动续跑（额度等待重置、瞬时按 1/5/15min 阶梯），
(2) 低额度看门狗（≤10% 自适应观察、≤1% 自动核销已有重置卡、0% 等重置后发 `quotaRestored`）。

非目标见 spec §7（CLI headless、手机、Web server、进程外驻留等）。

## 2. 总体架构

```text
┌─────────────────────────────────────────────────────────────────────────────┐
│ Desktop                                                                      │
│                                                                              │
│  Renderer (packages/ui)                                                      │
│    ├─ 失败/自动续跑横幅（只读展示，无第二份已接纳状态）                       │
│    ├─ 自动认领 toast / 重置 history（复用既有 reset UI 事实源）               │
│    └─ 设置项（useSettingService 读，SettingsChanged 广播刷新）                │
│                                                                              │
│  Host / services utility process                                             │
│    ├─ quotaWatchdogService  ← 新增：状态机 + 节奏 + last-good 快照            │
│    │    ├─ usageStatsService.getEntitlementSnapshot（live，15s 超时）         │
│    │    ├─ reset /status · /use（复用 bigmodelUsageQuotaProvider 端点）       │
│    │    ├─ 发出 quotaRestored 事件（每耗尽周期一次）                          │
│    │    └─ turn.failed 归因消费 → 写 resume intent                           │
│    ├─ resumeIntentRepo      ← 新增：resume_intents 表（tasks-index.sqlite）   │
│    └─ zcodeV4HostCommand    ← 扩展：CAS 探测支持 baseLogEpoch；ResumeRun 执行 │
│                                                                              │
│  scheduler utility process（常驻，20s tick，复用）                            │
│    └─ resume tick：认领 nextEligibleAt 到期的 pending 意图                    │
│         wake 源：quotaRestored 转发 / 到期定时（resetTime+60s / 阶梯）        │
│                                                                              │
│  main (packages/desktop)                                                     │
│    └─ desktopCronScheduler：转发 HostMessageTypes.ResumeRun / ResumeRunResult │
│       （与 CronRun / OffPeakRun 同款路由）                                    │
│                                                                              │
│  CLI runtime (apps/zcode-cli)                                                │
│    └─ CommandInbox：retryTurn / sendText 的唯一 admission（不改动）           │
└─────────────────────────────────────────────────────────────────────────────┘
          │
          v   ZCode Server：coding-plan reset status/use（不改契约）
```

## 3. 模块放置与分层边界

按架构治理的层序 `contract < domain < app < adapters < ui`（低层不得依赖高层；domain 纯净
无 IO；app 经 port 决定副作用；adapters 执行 sqlite/网络/定时器）：

| 模块 | 位置 | 层 | 说明 |
| --- | --- | --- | --- |
| `quota-watchdog-types.ts` | `packages/shared/src/` | contract | `QuotaWatchdogState`、`ResumeIntent`、事件/消息 payload 类型（spec §2） |
| 协议扩展 | `packages/shared/src/channels.ts` + `zcode-protocol/`、`zcode-protocol-v4/command.ts`（如需） | contract | `HostMessageTypes.ResumeRun` / `ResumeRunResult`（channels.ts，置于 `CronRun` :663 / `OffPeakRun` :665 旁）；schedulerProtocol 消息对 |
| 设置 schema | `packages/shared/src/validationAppSettings.ts` | contract | 4 项设置（仿 `memoryEnabled` :557 模式，见 §10） |
| `quotaWatchdogService.ts` | `packages/services/src/usage-stats/`（或并列新目录） | app/adapters | 状态机与节奏归 domain 纯函数（`nextWatchdogState(state, snapshot, settings)` 无 IO）；网络、定时器、事件发布在 service（adapters 面） |
| `resumeIntentRepo.ts` | `packages/services/src/session/`（`offPeakTaskRepo.ts` 旁） | adapters | sqlite 表访问，仿 `AutomationRepo`/`OffPeakTaskRepo` 模式 |
| 归因判定 | 复用 `packages/ui/src/lib/chatErrorAttribution.ts` 的语义，Host 侧判定落在 service | app | Host 消费 turn.failed 事实 + provider 业务码 → kind=quota/transient；不把 UI 文件引入 services（判定逻辑以业务码表为准，见 §5） |
| scheduler tick | `packages/desktop/src/scheduler/index.ts` + `schedulerProtocol.ts` | app | 仿 offPeak tick 分支；消息对 `resume-dispatch-request` / `resume-dispatch-result`（仿 `offpeak-dispatch-request` :25 / `offpeak-dispatch-result` :70） |
| main 路由 | `packages/desktop/src/main/desktopCronScheduler.ts` | app | 转发 ResumeRun/Result（仿 CronRun/OffPeakRun 路由 :120-199） |
| Host 执行 | `packages/desktop/src/host/index.ts` + `packages/services/src/zcode-agent/zcodeV4HostCommand.ts` | app | `sendHostCasCommandV4` 扩展（§8.2）；回退 sendText（§8.3） |
| DI 注册 | `packages/services/src/node.ts` | — | `QuotaWatchdogService` 进 DI register IIFE（仿 `OffPeakTaskService` :2145 附近；消费已注册的 `IUsageStatsService` :2750） |
| UI | `packages/ui` | ui | 横幅/toast/设置项；只经 hooks 访问服务，日志走 `packages/ui/src/logger.ts` |

依赖方向约束：

- `quotaWatchdogService` 依赖 `IUsageStatsService`（公开入口）与 reset 端点封装（provider
  内部方法），不直接依赖 renderer 任何状态；不反向被 UI import。
- scheduler 只读写 sqlite（意图表）+ 发派发消息，不持凭证、不发业务 HTTP（对齐 offPeak
  scheduler 边界）。
- CLI 侧**零新增模块**：只复用 `retryTurn` handler（`apps/zcode-cli/packages/bootstrap/src/
  zcode-protocol-v4/commands/handlers/fork-edit-retry.ts:314-352`）与 sendText admission。

## 4. 数据模型与存储

`resume_intents`（tasks-index.sqlite，与 `off_peak_tasks` 同库）：

```sql
CREATE TABLE IF NOT EXISTS resume_intents (
  resume_intent_id  TEXT PRIMARY KEY,
  task_id           TEXT NOT NULL,
  workspace_key     TEXT NOT NULL,          -- workspaceIdentity?.trim() || workspacePath
  workspace_identity TEXT,
  kind              TEXT NOT NULL,          -- 'quota' | 'transient'
  attempt           INTEGER NOT NULL DEFAULT 0,
  next_eligible_at  INTEGER NOT NULL,       -- quota: resetTime+60s 或 quotaRestored；transient: 阶梯下一档
  status            TEXT NOT NULL DEFAULT 'pending', -- pending | dispatched | cancelled | exhausted
  last_error        TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
-- 每 task 至多一条 pending：部分唯一索引关闭 TOCTOU（仿 idx_off_peak_bound_active 模式）
CREATE UNIQUE INDEX IF NOT EXISTS idx_resume_pending
  ON resume_intents(task_id) WHERE status = 'pending';
```

Repo 关键方法：`upsertPending`（重复失败只更新 attempt/nextEligibleAt）/ `claimDue(now)`
（`BEGIN IMMEDIATE` 认领，stale claim 回收，仿 `OffPeakTaskRepo.claimDue`）/ `markDispatched` /
`cancel`（用户干预、设置关闭）/ `markExhausted` / `deleteOnSuccess` / `recoverDue(now)`
（启动恢复：`nextEligibleAt` 已到的 pending 交回 scheduler）。

看门狗 checkpoint（同库一张小表或 settings 之外的 kv 表）：持久化
`{ state, lastGoodSnapshot, exhaustionCycleId }`，重启时据此重挂（spec §3.7）；
`quotaRestored` 已发标记随 checkpoint 持久化，防重启后同周期重发。

## 5. 事件顺序（dispatch chain）

```text
turn 失败（in-turn 重试预算已耗尽）
   │
   v
[Host] turn.failed 事实 + 归因
   │   quota：provider 业务码 1005 / 1308 / 1310 / 1304 / 1313 …
   │   （docs/bigmodel-business-error-retry.md:26-66；
   │     apps/zcode-cli/packages/adapters/src/model/failure-provider-business-codes.ts
   │     "1005" :73 / "1304" :212 / "1308" :221 / "1310" :239 / "1313" :266）
   │   quota（UI 归因口径）：failureReason "quota_exhausted"
   │   （packages/ui/src/lib/chatErrorAttribution.ts:117, 241-245）
   │   transient：网络/服务端瞬时，预算耗尽后仍失败
   v
[Host] resumeIntentRepo.upsertPending        ←—— 用户新消息/编辑/删除并发到达则 cancel（CAS 于行级）
   │   quota → nextEligibleAt = snapshot.nextResetTime + 60s
   │   transient → nextEligibleAt = now + 1min（下次 5min、再下次 15min）
   v
[scheduler] wake 源三选一（先到先触发）：
   │   ① quotaWatchdogService 的 quotaRestored 事件（转发 scheduler-wake）
   │   ② nextEligibleAt 到期（tick 内自然到期）
   │   ③ transient 阶梯到期
   │
[scheduler] claimDue → resume-dispatch-request
   v
[main] HostMessageTypes.ResumeRun { resumeIntentId, taskId, workspaceKey, kind, attempt }
   v
[Host] 执行恢复：
   │   首选：v4 retryTurn（经 §8.2 扩展 CAS 探测）
   │   回退：attributed sendText（§8.3）
   v
[CLI] CommandInbox admission（唯一接纳点；owner/lease 路由不变）
   │
   ├── turn.completed → Host 清横幅、attempt 清零、intent 删除
   ├── 再次 turn.failed(quota) → attempt+1，仍 < autoResumeMaxConsecutive 则回 upsertPending
   ├── 再次 turn.failed(transient) → 阶梯推进；三档用尽 → markExhausted + 手动横幅
   └── attempt ≥ autoResumeMaxConsecutive（无成功轮）→ markExhausted + 手动横幅
```

看门狗与派发的并发边界：`quotaRestored` 只是唤醒信号；scheduler 派发前**必须再取一次
live snapshot 证实 remaining > 0**（事件与快照之间可能有新消耗），失败则意图不动、等下一
唤醒。瞬时类不需要快照门。

## 6. 看门狗状态机与快照读取

状态机与节奏见 spec §3.1（产品语义）。实现要点：

- 快照唯一入口 `usageStatsService.getEntitlementSnapshot`
  （`packages/services/src/usage-stats/usageStatsService.ts:167-171` →
  `bigmodelUsageQuotaProvider.getSnapshotForRequest`
  `packages/services/src/usage-stats/providers/bigmodelUsageQuotaProvider.ts:198-315`）。
  Start Plan 走 `buildZaiStartPlanRemaining`（同文件 :1340-1360，取最早 `nextResetTime`）。
- **每次调用都是 live 网络**（`REQUEST_TIMEOUT_MS = 15_000`，:78）：不存在 Host 侧额度
  缓存，看门狗不得自建缓存，只保留 last-good 用于抛错时的调度兜底。
- 抛错保留 last-good 的两类已确认路径：
  - 订阅未知 → provider 直接 throw（`"Coding Plan entitlement refresh failed"`，:262-264）；
  - 账号切换 → `accountRequestAuthService.assertCurrent` throw（:277-282）。
  看门狗捕获后维持原状态与节奏，记录 `warn` 日志；连续失败沿用 usage 既有失败退避。
- `quotaRestored` 判定：WAITING_RESET 唤醒后每 60s 取 snapshot，`remaining > 0`（count 或
  percentage 任一为正）即 RESTORED；checkpoint 写入周期 id，防重发。
- WAITING_RESET 的看卡（v3.3）：该状态没有周期节奏，卡由 renderer 轮询 / 服务端 / 其它设备
  发出时只有 `/status` 能看到。有额度类意图在等且 `lastClaimableCard` 为空时，
  `cardWatchPollDelayMs` 让 `scheduleNextTick` 每 `WAITING_RESET_CARD_WATCH_POLL_MS`（60s）观测
  一次；观察到卡即转 CLAIMING（spec §3.2）。

## 7. 重置卡认领：限流与对账规则（与 renderer Coordinator 完全一致）

复用的端点（`packages/services/src/usage-stats/providers/bigmodelUsageQuotaProvider.ts`）：

| 端点 | 位置 | 要点 |
| --- | --- | --- |
| `GET /api/v1/coding-plan/reset/status` | :523-552 | 只读已发放机会 |
| `POST /use` | :554-578 | `idempotency_key` + `reset_type: FIVE_HOUR\|WEEK`，成功 `used:true` |
| `POST /opportunity` | :580-632 | 看门狗仅在主动状态（WATCHING / CLAIMING / WAITING_RESET）且冷却允许时调用，补位 renderer hidden 轮询真空；3301 → `granted:false + nextTryAt`；裸 429 → `coding_plan_reset_opportunity_throttled`。WAITING_RESET 里 status 出现可领的卡时不再调它，直接转 CLAIMING（v3.3） |
| `POST /history/read` | :634-647 | 保持既有 UI 已读链路 |

看门狗必须复刻的规则（来源 `packages/ui/src/lib/codingPlanQuotaResetCoordinator.ts` +
`packages/ui/src/hooks/useCodingPlanQuotaResetUi.ts`）：

- status freshness 1.5s（`STATUS_FRESHNESS_MS = 1_500`，hook :40）；`/use` 确认对账 =
  `/status` 在 `[0, 250, 750, 1500]ms` 重试（`USE_STATUS_RETRY_DELAYS_MS`，:41），观察
  `latest*ResetHistory.usedAt` 出现新值。
- 冷却：granted → +10min；denied(3301) → `max(next_try_at, +5min)`；瞬时错误 → +5min
  **复用同一幂等 key**；429/稳定错误 → +10min **换新 key**
  （coordinator 常量 :5-9：`OPPORTUNITY_MIN_RETRY_MS`/`OPPORTUNITY_DEFAULT_COOLDOWN_MS`/
  `OPPORTUNITY_TRANSIENT_ERROR_RETRY_MS`/`OPPORTUNITY_STABLE_ERROR_COOLDOWN_MS`）。
  看门狗主动状态内触发的 `/opportunity` 与后续 `/use` 考虑共用同一组冷却；与 Coordinator
  的 scope 调度互相独立（多窗口语义：各自冷却，竞争由服务端结算，撞发卡锁 429 各自退避
  10min）。IDLE（remaining > 阈值）绝不触发 `/opportunity`。
- **对账/核销期间绝不调 `/opportunity`**（hook :631 注释记录的互斥原因：会撞发卡锁触发 429）。
- 双核销防护：服务端按机会核销结算，并发不会双消费（hook :751-758 的竞态边界结论）。
  **v1 不迁移 renderer 状态**：看门狗维护自己的核销轨迹与 `/use` in-flight 簿记，并在每次
  发起 `/use` 前做与 hook 相同的强制对账（force 刷新 `/status`，对账后无可核销机会即放弃，
  不携带新幂等键重试）。看门狗与手动点击的残余竞态由服务端按机会结算兜底——与既有
  「跨窗口 / 手机 `/remote` 不共享轨迹」的并发同类，非新增风险类别。把 renderer 手动核销
  轨迹与 `/use` in-flight 状态下沉为 Host 侧单一 owner 的重构**推迟**（§12.1），仅当 v1
  运行证据显示竞态问题时再评估；若实施需同步更新
  [coding-plan-quota-reset-ui.md](../coding-plan-quota-reset-ui.md)。

## 8. 恢复执行：CAS 探测扩展与 sendText 回退

### 8.1 为什么需要 CAS

v4 `retryTurn` 是 row-targeting command：`command-inbox.ts:339-377` 强制
`baseRevision`（:340, :366）与 `baseLogEpoch`（:354）双 CAS，不匹配返回 `stale`。Host 侧
服务没有本地 v4 投影，拿不到当前 revision——这正是既有探测模式要解决的问题。

### 8.2 CAS 探测扩展（首选路径）

复用 `sendHostCasCommandV4`
（`packages/services/src/zcode-agent/zcodeV4HostCommand.ts:138-174`）：

- 现状：首发 `baseRevision=0` 作探测 → stale ACK 带 `revisionAtDecision` → 用它重试，
  `maxAttempts=4`，每次新 commandId（stale 不进幂等表）。
- **缺口**：`ROW_TARGETING_COMMANDS` 要求 `baseLogEpoch`（command-inbox.ts:354），现探测
  只带 `baseRevision`。扩展：stale ACK 的 `proto.staleLogEpoch` 裁决需回传 `logEpochAtDecision`
  （协议 additive 字段），探测循环同时收敛两个基线——任一 stale 即用 ACK 回传值更新对应
  基线后重试；仍受 ≤4 次上限。
- 协议改动落在 `packages/shared/src/zcode-protocol-v4/`（ACK schema additive 字段），
  遵守"协议改动同步 `zcode-protocol` 严格类型 + 运行时校验"的仓库规则；旧 CLI 不回传
  epoch 时探测退化现状（仅 revision CAS），方向安全。
- `retryTurn` 的 target 解析由 CLI 完成（`fork-edit-retry.ts:314-352`：canonical 输入
  messageId → rewind 截断 + 重发 canonical intent），Host 不自行推断目标 row。

### 8.3 attributed sendText 回退（proven fallback）

CAS 探测连续 stale（>4 次，病态并发）或 CLI 版本不支持 retryTurn 时，回退 Host 既有
`sendText` 归属模式：

- `packages/desktop/src/host/index.ts:798-825` 的 `sendPrompt` 已携带
  `offPeakTaskId` + `offPeakRunType: "resume"`；schema 侧
  `packages/shared/src/zcode-protocol-v4/command.ts:126-151` 定义 `automationId` /
  `offPeakTaskId` / `offPeakRunType`（互斥校验）。
- 自动续跑**新增一个归属字段**（如 `resumeIntentId`，与 automationId/offPeakTaskId 同级
  互斥），语义同 offPeak resume：CLI 记录该 turn 的自动来源，UI 横幅归因展示；不改
  CommandInbox admission 顺序。
- 回退路径的行为差异（sendText 从头发送 vs retryTurn rewind 重放 canonical intent）在
  spec 验收中显式接受：回退只在探测失败时发生，且日志记录 `warn` + 回退原因。

## 9. 调度链路（scheduler / main / host 接线）

- scheduler tick：`packages/desktop/src/scheduler/index.ts`（`POLL_INTERVAL_MS = 20_000` :33）
  增加 resume 分支：`claimDue(now)` 认领到期 pending 意图 → 发
  `resume-dispatch-request`；main 失败回执按 offPeak 同款 transient 退避（30s 起、15min
  封顶，`offPeakDispatchSettlement.ts:4-5` 常量独立一份，不复用同一组 map）。
- 启动恢复：对齐 `offPeakRepo.recoverInterrupted`（`scheduler/index.ts:433-445`）——
  `resumeIntentRepo.recoverDue` 把"上个实例 dispatched 未收口"的意图放回 pending（stale
  claim 回收），到期的自然进入本轮 tick。
- main 路由：`desktopCronScheduler.ts` 仿 `CronRun`（:120-199 区段，channels.ts :663）/
  `OffPeakRun`（:665）转发 `ResumeRun` / `ResumeRunResult`；Host 执行块仿 offPeak
  dispatch 块。
- 唤醒：`quotaRestored` 由 watchdog 发给 Host 侧 → 转发 `scheduler-wake`
  （schedulerProtocol.ts :85 已有该消息，可直接复用带载荷变体或新增
  `resume-wake`）→ tick 提前触发。

## 10. 设置接线

- schema：`packages/shared/src/validationAppSettings.ts` 仿 `memoryEnabled`（:557）模式：

```ts
autoResumeEnabled: z.boolean().default(true),
autoClaimResetCardsEnabled: z.boolean().default(true),
quotaWatchThresholdPercent: z.number().int().min(1).max(50).default(10),
autoResumeMaxConsecutive: z.number().int().min(1).max(20).default(5),
```

- 磁盘 owner：`packages/services/src/setting/settingService.ts:220-236`
  （`~/.zcode/v2/setting.json`，实例创建时取路径、读写同源）。
- renderer 读取：`packages/ui/src/hooks/useSettingService.ts:117-183`
  （snapshot + `platform.onSettingsChanged` + `broadcastService` 的 `SettingsChanged`
  广播刷新）；Host 侧 watchdog 直接经 `ISettingService` 读，同一次观测周期内读取一次，
  不逐请求读盘。
- 设置关闭的即时语义：`autoResumeEnabled=false` → 既有 pending 意图批转 cancelled（服务
  层一次事务），看门狗停止新建意图；`autoClaimResetCardsEnabled=false` → CLAIMING 分支
  直接跳过（spec §3.2）。

## 11. 风险登记

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 自动核销在无用户点击时消耗重置卡（用户可能想留卡） | 资产被自动使用，用户不满 | 默认可关（`autoClaimResetCardsEnabled`）；每次核销强制 toast + 进入既有 history（可追溯）；只核销 FIVE_HOUR、留 WEEK 给用户决策；额度未到 ≤1% 绝不核销 |
| 服务端限流（/opportunity 发卡锁、裸 429） | 高频空轮询、429 风暴 | 看门狗仅在主动状态触发 `/opportunity`（>10% 零请求）；对账期间零 `/opportunity`；冷却规则与 Coordinator 逐条对齐（§7）；节奏上限 2min（WATCHING）/45s（CLAIMING） |
| 双通道核销（看门狗 + 手动点击）竞态 | 重复 `/use` 或误判 | 服务端按机会结算兜底（已确认）；Host 侧单一核销轨迹 owner + 强制对账后才发 `/use`（§7）；幂等 key 规则复用 |
| CAS 探测脆弱（baseLogEpoch 扩展、CLI 版本差异） | retryTurn 派发失败 | additive ACK 字段向后安全；≤4 次探测上限；失败回退 attributed sendText（proven 路径）；回退原因 `warn` 日志 |
| 看门狗随 App 退出而消失 | 等待期无守护、恢复延迟 | 明确文档化限制（spec §3.6）；意图 + checkpoint 持久化，重启后 `recoverDue` + checkpoint 重挂；验收 D 锁定该行为 |
| 误触发自动续跑（归因错误，如把配置错误当额度） | 无意义重试消耗额度 | 归因白名单（terminal quota 业务码表 + quota_exhausted）；非白名单不建意图；连续上限 5 兜底 |
| 与闲时任务派发争用同一会话 | 会话双执行 | 复用 CommandInbox admission 与 owner/lease；ResumeRun 派发前探测目标 task busy（对齐 offPeak bound-session busy 探测模式），busy 则 transient 退避 |
| 快照频繁 live 请求 | 请求放大 | 节奏钳制（spec §3.1 表）；>10% 零新增周期请求；观测点合并（一次 snapshot 同时服务状态机与派发门） |

## 12. 开放问题

1. **核销轨迹下沉（已推迟）**：v1 看门狗自带轨迹 + `/use` 前强制对账（§7），renderer hook
   不改；仅当运行证据显示看门狗与手动点击的竞态造成实际问题时，再启动"manual reset
   attempt 轨迹 + `/use` in-flight 下沉为 Host 单一 owner"的迁移（涉及
   `coding-plan-quota-reset-ui.md` 状态模型改写）。
2. **`quotaRestored` 的消费面**：除唤醒额度类意图外，是否同时通知 renderer（横幅倒计时
   刷新）？倾向"是，走既有 usage 刷新链路"，实现时确认。
3. **多窗口/多 Host 实例**：window-scoped Local Host 下看门狗应挂在哪个 Host（倾向：与
   scheduler 同生命周期的单实例服务，不随窗口重建）；实现前用
   `pnpm architecture:context` 核对 services node 的装配面。
4. **baseLogEpoch 的 stale ACK 回传字段命名**：`logEpochAtDecision` 待协议评审定名
   （§8.2）。

## 13. v2 实施修订（2026-11-25）

对应 spec §9。模块放置不变（§3）；差异：

- **quotaWatchdogDomain**：新增 `remainingPercentFromEntitlement`（口径反转）、
  `classifyTurnFailure`（code>reason>source>文本 优先级）、`claimTargetForFailure`
  （仅 quota 类允许核销卡）、业务码集合（1309=plan_expired / 1261=context / 1305 等=transient）。
- **quotaWatchdogService**：`admitClaimedIntent` 派发门（§9.3：核销前置 + 当轮派发 + 不盲放行）；
  `settleDispatchFailure` 权威归类结算；`withTaskLock` 同 task 串行化；自发 compact 活动窗口；
  结算 quota 路径按 live nextResetTime 精确唤醒。意图 kind 扩展 `context`
  （`RESUME_CONTEXT_COMPACT_DELAY_MS=20s`；resume_intents.kind 为无约束 TEXT，无迁移）。
- **QuotaResumeDispatchPort**：新增 `requestCompact`（v4 compact，非 CAS）；`awaitTurnOutcome`
  改双通道（workspace 流订阅 + `onDynamicTaskTerminalOutcome`）并携带 code/attribution；
  `isTaskActive` 维持 persist status `running` 语义。
- **zcodeTaskServiceAdapter**：`onManualPromptSubmitted` 钩子（无后台归因的 sendPrompt 触发）；
  node.ts 经 ref 后接线 `cancelAutoResume`（装配顺序：adapter 先于 watchdog 构造）。
- **ResumeIntentRepo**：`upsertPending(incrementAttempt)`（renderer 上报不推进）；
  `reschedulePending(kind)`（守卫重排可改写 kind）；无 schema 变更。
- **已证伪假设**：v1 结局等待订阅 `onDynamicStreamEvent(sessionId)` 收不到事件（流按
  workspace 路由），为"1 小时间隔循环"的直接根因；`remaining.percentage` 为已用占比，
  为"watchdog 永远 idle"的直接根因。

## 14. v3 实施修订（2026-11-26）

对应 spec §10。v2 的 `quotaWatchdogService` 已增至 1126 行并混合四种职责，v3 按职责拆分
（均在 800 行上限内），数据模型与 schema 不变：

| 模块 | 职责 |
| --- | --- |
| `quotaWatchdogService` | 额度观测（带 scope）、看门狗状态机、tick 循环与定时器、自动核销编排；持有 `lastClaimAt` 等宿主全局簿记 |
| `quotaResumeTracker` | 每任务的失败接纳（三条通道同一入口、task 锁内去重）、意图建立 / 刷新、派发、结局等待与结算 |
| `quotaResumeSettlement` | 结算纯函数 `planDispatchedFailureSettle` 与阶梯常量（无 IO、无时钟） |
| `quotaResumeGate` | 派发前裁定：context 先压缩、quota 核销 / 等重置 / 放行探测、transient 转 quota |
| `quotaWatchdogDomain` | 归类、卡型裁决、观测口径与全部时间常量（单一出处） |

**失败事实入口**（`zcodeTaskIndexSyncer`）：

- 新增 `onSessionError(event)`：`resyncTaskIndexRowFromAgent(…, "phase.error")` 时发出，载荷取
  `projection.lastError` 的 code（缺省回退 type）/ message / attribution；辅助会话不发。
- 新增 `onSessionRunning(target)`：sessions-index 的 phase 由 draft / 终态迁入 running 时发出。
- 新增 `getSessionActivity(sessionId)` 与 `liveSessionRefs()`：活动事实来自常开摄入的 summary，
  不来自 sqlite 任务行（`rowToMeta` 的 status 只反映 `cli_last_outcome`，从不为 running）。

**派发 port**（`node.ts` 装配）：

```ts
interface QuotaResumeDispatchPort {
  getTaskActivity(target): "active" | "idle" | "unknown"; // running / prewarming / compact 工作 → active
  isCompactWorkActive(sessionId): boolean;
  sendResumeText(input): Promise<"accepted" | "duplicate" | "noop">;
  requestCompact(target): Promise<"accepted" | "alreadyRunning" | "rejected">;
  subscribeOutcome(input): TurnOutcomeWait; // 终态通道 + isOutcomeForInput 过滤
}
```

- 三个方法入口都先 `zcodeTaskIndexSyncer.ensureSessionSubscription(target)`：结局与失败检测建立在
  task index 的常开摄入上，而摄入按 workspace 订阅（dormant 占位在 runtime 就绪后自动转正）。
- `sendResumeText` / `requestCompact` 先 `zcodeAgentService.ensureSessionReady(target)` 再发 v4 命令。
  不再走 `zcodeTaskService.sendPrompt`：它要求 task target 已被 UI 记住，重启后对后台任务必然抛
  `ZCODE_SESSION_TARGET_NOT_FOUND`。
- 结局只走 task index 的常开终态通道（`onDynamicTaskTerminalOutcome`），按 `inputId` 过滤；
  v2 的 workspace 维度流订阅不再使用。
- syncer 构造早于看门狗：`onSessionError` 经后绑定的 ref 接到
  `QuotaWatchdogService.handleSessionFailure`；`autoCompactPolicySync` 是纯编排，构造顺序无约束，
  `onSessionRunning` 直接闭包接入 `syncOnTurnStart`。

**意图仓库**（`resumeIntentRepo.ts`）：`getActiveByTask`、`recoverStaleDispatched(now, { olderThanMs })`
（init 传 0 回收全部残留行，同 task 已有 pending 行的残留行删除）、`upsertPending` 新建时清理同 task
的 `exhausted` / `cancelled` 行。无 schema 变更。

**自动压缩策略的即时下发**（同一提交，见 [context-window-usage-state.md](../context-window-usage-state.md)）：
新增 v4 命令 `setAutoCompactPolicy`（非 CAS、非行定位），Host 端 `session/autoCompactPolicySync.ts`
在设置变更与会话开始新一轮时下发；CLI 端 `runtime.updateConfig({ compact })` 原地更新，
`runtime.getAutoCompactPolicy()` 供分支继承（叶子映射在 v4 原生层
`zcode-protocol-v4/auto-compact-policy.ts`——v4 原生层不得 import 旧协议目录）。

**已证伪假设（v3 开发中）**：结局通道携带归因（实际只到"这一轮失败了"，归因由随后的 detector
带回——无归因结局须短暂让位给 detector，见 `deferUnattributedOutcome`）；绕过 `sendPrompt` 的直发
路径不需要额外订阅（workspace 的 sessions-index 摄入并非全局常开）。

**已证伪假设（v2）**：`getEntitlementSnapshot()` 不带 scope 也能读到 `percentage`（读不到，是"每 5 分钟
守卫重排"的直接根因）；sqlite 任务行的 status 能表达 running（不能）；结局通道可以先释放记录再结算
（记录被当作已结算，失败被整体丢弃）；去重可以放在 task 锁之外（两条通道并发时 attempt 永不推进）。

**验证边界**：以上行为由单测覆盖（规则 37 + 端到端 20 + 意图仓库 17），端到端用例用真实 sqlite 仓库、
假 usage / 假派发 port 与可控时钟；真实额度中断、真实 `/use` 核销与 UI → Host → CLI 的策略下发
未在运行中的应用里触发验证。

## 15. v3.1 实施修订（2026-11-27）

对应 spec §11。新增纯函数模块 `usage-stats/quotaResumeCommandGuard.ts`（无 IO，`sleep` 可注入；
`node.ts` 再导出供测试），宿主 `node.ts` 只做两处装配：

| 导出 | 职责 |
| --- | --- |
| `isRuntimeInitializingRejection(ack)` | `rejected` + `guard.runtimeInitializing` |
| `sendAfterRuntimeReady(send, { retryDelayMs, maxRetries, sleep? })` | 只对该拒绝码按 1s × 30 次原样重发，返回最后一次 ack；其它 ack 与抛错不重试 |
| `isUserTakeoverCommand(envelope)` | 带会话的 `sendText` / `editUserQuery` / `retryTurn` / `sendQueuedNow` 且无 `automationId` / `offPeakTaskId` / `resumeIntentId`（四种命令都只由 UI / 客户端发出） |
| `withUserTakeoverCancel(send, cancel)` | ack 为 `accepted` 的用户接管命令 → `cancel(sessionId)`；编辑重发被拦下（`result.disposition = "blocked"`）不算；取消失败不改变命令裁决 |

**装配（`node.ts`）**：

- resume port 的 `sendResumeText` / `requestCompact`：`sendConversationCommandV4` 调用包
  `sendAfterRuntimeReady`。重发发生在 `ensureSessionReady` 之后，会话已激活，不会对冷会话建出空
  publisher；守卫拒绝是 `remember:false`，同一 `commandId` 重发不会被 inbox 去重吞掉。
- 看门狗构造之后：`zcodeAgentService.sendConversationCommandV4 = withUserTakeoverCancel(<原方法>.bind(service),
  (taskId) => quotaWatchdog.cancelAutoResume({ taskId, reason: "user_manual_input" }))`。最后装入、
  包在最外层：工厂内的 worktree 删除守卫（`runSessionOperation`）在其内层；连接作用域
  （`base.sendConversationCommandV4(…)`）、task adapter、app-control、Bot、task index syncer 都按
  属性名在调用时取方法，一处装配覆盖全部宿主侧入口。adapter 的 `onManualPromptSubmitted` 钩子保留。

**已知边界**：派发在 tick 内串行 `await`，冷会话的就绪等待（至多约 30 秒）会推迟同一 tick 里其它
任务的派发；runtime 始终不就绪时触顶后回到 30 秒派发阶梯，与 v3 行为相同。就绪瞬间与用户手动输入
并发时，两者仍由 CommandInbox 的 admission 顺序仲裁（先接纳者胜）。

**已证伪假设（v3.1）**：`ensureSessionReady` 返回即代表 v4 发布链 ready（不代表，冷会话紧随其后
的命令会被守卫拒绝）；用户手动输入都经过 `zcodeTaskService.sendPrompt`（桌面 composer、手机 / 远端、
Bot 直接走 `sendConversationCommandV4`）；被接纳的命令一定开了新一轮（`editUserQuery` 可以
`accepted` 且 `disposition = "blocked"`，不算接管）。

## 16. v3.2 实施修订（2026-12-01）

对应 spec §12。数据模型、schema、状态机均不变；全部是 Host 侧编排与纯函数。

**额度报告滞后（根因）**。实机两晚的宿主日志：重置前后看门狗每 10 分钟一条
`[quota-watchdog-gate] {…, nextResetTime, autoClaim, claimEligible, hasCard}`，重置时刻是准的，
但重置一过报告继续说"耗尽"（不再带这个时刻，或改带下一个窗口的）。v3 的派发门把报告当事实：
`exhausted → defer(resolveExhaustedRecheckAt(nextResetTime))`，于是每 10 分钟复核、干等。修法是
给"报告"加一个可信度判据，不可信时改用真实请求：

| 位置 | 内容 |
| --- | --- |
| `quotaWatchdogDomain.ts` | `isQuotaSnapshotSuspect` / `hasQuotaResetPassed` / `mergePromisedResetTime`（承诺过的重置，只取更早者）/ `classifyQuotaProbeError`（业务码或用量文案 = quota，其余 = other）/ `shouldSaveCardForReset`（[−10min, +3min]）/ 常量 `QUOTA_STALE_SNAPSHOT_AFTER_MS` 5h15m、`QUOTA_PROBE_DISTRUST_MS` 60min、`QUOTA_PROBE_INCONCLUSIVE_LIMIT` 4 |
| `quotaResumeTracker.ts` | 每任务簿记新增 `quotaWaitingSince`、`quotaPromisedResetAt`、`quotaProbeFails`、`quotaProbedAt`、`quotaProbeOtherStreak`、`quotaProbing`、`quotaProbeAdmitted`、`quotaProbeDistrustUntil`；`QuotaResumeDispatchPort.probeQuota?`（可选）；探测放行的派发快速失败时不计 attempt 并设不信任窗口 |
| `quotaResumeGate.ts` | quota 分支：合并承诺 → 判可疑 → `probeIfReportSuspect` → available 即放行；否则按 `mayClaimCard` + 省卡窗口 + 探测结论决定是否核销；`nextEligibleAt = min(常规复核, 阶梯下次探测, 承诺重置 + 裕量)`；日志带 `promisedResetAt / suspect / probe / probeFails` |
| `quotaWatchdogService.ts` | `promisedResetAt`（本轮耗尽期间承诺过的最早重置）；`runAutoClaim` 的 claiming 分支遵守省卡窗口，承诺的重置已过且有 quota 意图在等时把核销交给派发门 |
| `node.ts` | `probeQuota` port：`readSession(…, runtimePolicy: "existing-only")` 取会话当前模型 → `zcodeAgentService.testModelConnectivity({ selection, signal: AbortSignal.timeout(75s) })`；失败按 `classifyQuotaProbeError` 归类 |

探测不进对话历史（`testModelConnectivity` 不带 history），失败不消耗额度。阶梯沿用
`RESUME_QUOTA_PROBE_BACKOFF_MS`。

**限时权益自动领取**。新模块 `usage-stats/offerAutoClaim.ts`（纯决策 `decideOfferClaims` /
`resolveOfferClaimRetry` / `normalizeOfferClaimState` + 执行器 `createOfferAutoClaim`），挂在
`QuotaWatchdogService` 的真实 `setTimeout` 上（fake-timer 友好：启动 15s 后首查，之后
`offers.nextCheckDelayMs()`）。端口 `offers: { listPlans, claimPlan }` 由 `node.ts` 接
`codingPlanSubscriptionService.getManualClaimPlanPreviews()` / `claimManualPlan()`，领取成功后
`providerRuntime.providerSettings.refresh("marketing-plan-claim")`。checkpoint 键 `offer-claims`。

**重置前压缩保持**。新模块 `session/compactHoldPolicy.ts`：`resolveCompactHold`（纯函数）、
`countRunningTasks`（子代理并入父任务）、`createCompactHoldCoordinator`（轮询 60s 兜底，已知重置
时刻按时刻排程；观测 10 分钟内复用，失败下一个轮询重试）。`node.ts` 装配：
`readSettings`（分钟夹到 1–120）+ `zcodeTaskIndexSyncer.runningTaskCount()` + 重置时刻
（看门狗 `getRecentQuotaUsage(10min)`，否则现取一次快照）；`onChange → autoCompactPolicySync.syncLiveSessions()`。
`autoCompactPolicySync.resolveAutoCompactPolicy(settings, hold)` 与 session runtime preferences 在
保持期内都按 100（统一算法）下发。

**命令心跳**。`AgentRuntimeConfig.commandHeartbeatMs`（contracts 常量 1–120 分钟、默认 15）经
session runtime preferences（`zcodeSessionRuntimePreferencesResultSchema.commandHeartbeatMs`）→
bootstrap `server-operations.ts` → `registerBuiltInTools` → `createTaskOutputToolEntry({ commandHeartbeatMs })`：
TaskOutput 在任务仍在跑且未显式传 timeout 时阻塞一个心跳，到点返回 `<heartbeat>` 块；Bash 描述与
subagent / embedded-search 分支里引用 TaskOutput 的文案同步更新。

**Start Plan 自动切换**。UI 侧 `lib/startPlanRecommendation.ts` 的 `resolveStartPlanAutoSelection`
（纯函数：付费 → Start Plan 有额度即改用；Start Plan 用尽 → 回落同家族付费套餐同一模型；额度快照
超过一分钟时效线视为未知、不介入），`hooks/useStartPlanRecommendation.ts` 在自动开关打开时不弹
确认框。

**已证伪假设（v3.2）**：额度报告的"耗尽"标志在重置后会及时翻转（不会，两晚分别滞后 12 小时与
41 分钟）；应用需要在前台才会续跑（不需要，宿主整夜在跑，卡的是报告）；"下一次探测"可以只看报告
当前的重置时刻（不行，报告会改口或不再带它——所以要有承诺过的重置）；一次"额度仍不可用"的探测
就足以验证报告改口后的新重置（不采用：整轮耗尽期间都保持探测，成本只是每 30 分钟一次最小请求）。

## 17. v3.3 实施修订（2026-12-02）

对应 spec §13。数据模型、schema 不变；状态机加一条边，排程加一个到期事项。

**等待重置期间到的卡没被用（根因）**。`transitionWatchdogState` 的 `waiting_reset` 分支只看
`remaining`，`hasClaimableCard` 被忽略；`watchdogPollDelayMs` 在该状态返回 null（只靠 `wakeAt`），
`runAutoClaim` 在该状态只调 `/opportunity`——卡已经发出后服务端必然拒绝。2026-12-02 实机：
卡在 16:01:31 发给了 renderer 的轮询，看门狗 16:01:47 还在问资格（`granted:false`），面板显示
"1 reset available"，直到 16:02:18 用户手动发消息才经失败路径核销。

| 位置 | 内容 |
| --- | --- |
| `quotaWatchdogDomain.ts` | `transitionWatchdogState`：`waiting_reset` + `hasClaimableCard` → `claiming`（`remaining > 0` 优先）；新常量 `WAITING_RESET_CARD_WATCH_POLL_MS` 60s；新纯函数 `cardWatchPollDelayMs(state, hasClaimableCard, quotaIntentWaiting)`，仅 `waiting_reset` + 无卡 + 有等待返回 60s |
| `quotaWatchdogService.ts` | `scheduleNextTick` 把 `cardWatchPollDelayMs(…, autoClaimResetCardsEnabled && 有 kind="quota" 的 pending)` 并入 `delays`；`applyStateTransition` 已在迁移前刷新 `lastClaimableCard`，转 claiming 后 `runAutoClaim` 的 claiming 分支照常执行（省卡窗口 / 交给派发门 / 核销冷却 / `bringPendingForward`） |
| `node.ts` | 导出 `cardWatchPollDelayMs`、`WAITING_RESET_CARD_WATCH_POLL_MS` |

核销后的派发与其它路径一致：`lastClaimAt` 更新 → `nextEligibleAt = lastClaimAt + 10s` →
`admitClaimedIntent` 在 `RESUME_CLAIM_COOLDOWN_MS` 内放行（报告仍显示耗尽也不拦）。

**已证伪假设（v3.3）**：卡只在看门狗自己的 `/opportunity` 里产生（不是，renderer 可见时自己
轮询，服务端也自行发放）；WAITING_RESET 里 `/opportunity` 被拒说明没有卡（不成立：已有卡时
服务端必然拒绝，而看门狗每次 tick 都拿到了 `/status`，只是状态机不用它）。

## 18. v3.4 实施修订（2026-12-03）

对应 spec §14。状态机、schema、既有设置都不变；新增 2 项设置、1 个 v4 命令、2 个 Host 协调器。

```ts
subagentStartPlanAutoRouteEnabled: z.boolean().default(true),
fullSendMode: z.enum(["auto", "always", "off"]).default("auto"),
```

| 位置 | 内容 |
| --- | --- |
| `packages/shared/src/subagent-start-plan-route.ts` | 纯规则：`resolveStartPlanPool`（Start Plan 自己的快照 → usable / empty / unknown，快照超过 10 分钟算 unknown）、`resolveSubagentStartPlanOverrides`（生效覆盖，不改写用户保存的选择）、`resolveSubagentStartPlanProviderId`（跟随已有覆盖的家族） |
| `packages/services/src/subagents/subagentStartPlanRoute.ts` | 每 2 分钟拉一次 Start Plan 额度快照（`getEntitlementSnapshot({ preferredProviderId })`），失败沿用上一份；单飞；`start()` 立即刷新一次 |
| `subagentsService.ts` | `startPlanRoute` 选项（`readEnabled` + `getEntitlementSnapshot`）；`refreshStartPlanRoute()`；`list()` 用 `runtimeConfig.effectiveBuiltInOverrides(…)`，设置页显示生效模型 |
| `subagentRuntimeConfig.ts` | `setStartPlanRoute(route)`；`publish()` 把生效覆盖写进每个 workspace 的运行时快照（CLI 每个父回合拉取，下一回合生效） |
| `packages/services/src/session/fullSendPace.ts` | `createFullSendPace`：节奏 = `resolveFullSendPace(模式, 卡在手)`；有任务在跑时每 5 分钟查一次卡（60s 巡检），卡事实最多 15 分钟；节奏翻转时给所有 live 根会话写持久提示、给正在跑的根会话发 guide；`syncOnTurnStart` 给切换当时空闲的根会话补发一次 guide（满额或收尾，续跑文案已带正文的不重发）；`resumePromptText` 续跑前现查并记账 |
| `packages/services/src/usage-stats/quotaResumeProbe.ts` | `createQuotaResumeProbe`：取代 `node.ts` 的内联探测（2026-12-04 冷会话实机事故）。跳过子代理；先 `ensureSessionReady`，再以默认策略读模型选择（去掉 `existing-only`），最后 `testModelConnectivity`（75s 超时）并按 `classifyQuotaProbeError` 归类 |
| `quotaResumeTracker.ts` / `quotaWatchdogService.ts` | `QuotaResumeDispatchPort.isSubagentSession?`：失败入口（含 renderer 上报）与 `dispatch` 拦截并取消（`subagent_session`）；`runTick` 扫除库里历史遗留的子代理待续跑行，绝不探测或派发 |
| `node.ts` | 导出 `createFullSendPace`、`resolveFullSendPace`、`FULL_SEND_*`、`NORMAL_PACE_NOTE`、`createSubagentStartPlanRoute`、`START_PLAN_ROUTE_REFRESH_MS`、`createQuotaResumeProbe`；`createSubagentsService` 传 `startPlanRoute`（usage stats 就绪后补一次刷新）；看门狗装配处创建协调器，`fullSendPaceRef` 供 `onSessionRunning`（新一轮补发）与 `settingService.onDidUpdate`（`fullSendMode` / `subagentStartPlanAutoRouteEnabled`）接线；`sendResumeText` 用 `resumePromptText(RESUME_PROMPT_TEXT, target)`；`isSubagentSession` 合并 `sess_subagent_` 前缀与 live `parentSessionId`，供 dispatch port 与 `createQuotaResumeProbe` 共用 |
| `packages/shared/src/zcode-protocol-v4/command.ts` | `commandPayloadSchemas.setPostCompactNote: { note: string(max 4000) \| null }`（非 CAS） |
| CLI bootstrap `handlers/model-config.ts` | `setPostCompactNote` → `runtime.updateConfig({ postCompactNote })` |
| CLI core | `config.postCompactNote`；`compact-active.ts` 把它作为 `trailingNote` 传给 `buildCompactSummaryMessage`，`compact/prompt.ts` 附在续跑消息末尾；`helpers/subagent-compact-policy.ts` 让子代理继承父会话压缩策略里与模型无关的几项；`tool/handlers/task-output.ts` 在始终后台模式下对运行中的 `local_agent` 立即返回 `not_ready` + `deferred_agent_wait` |
| `packages/ui` | `AutoResumeSettingsCard`：满额发送三态选择、内置子代理周额度池开关；`SubagentsSection`：手动选模型时关闭自动路由并 toast |

**已知未验证**：
- `requestedDelivery: "guide"` 在真实运行中的回合里的注入体验（已核对 CLI 源码：可 steer 时下一步注入，否则作为 guide 入队，未在真实运行中实测）。
- 冷会话经 `ensureSessionReady` 拉起后 `readSession` 返回 `settings.model.current` 的实机路径（单测只覆盖辅助函数的调用顺序，未在真实冷 runtime 上端到端复现）。
- Start Plan 目录是否同时提供 GLM-5.4（规则两种情况都处理：池里有就用，没有就用 Flash）。
- Start Plan 池在子代理跑到一半时用尽的表现（下一次刷新 ≤2 分钟内切回用户保存的覆盖）。
