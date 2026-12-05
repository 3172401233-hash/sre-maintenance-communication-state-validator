# sre-maintenance-communication-state-validator

维护公告对外状态的**离线推演 / 校验器**（Node.js 24.16.0，纯 ESM，零第三方依赖）。

它把“维护阶段计划、客户分层、通知规则、分组静默、状态页更新、组件依赖、投递回执”放在同一条整数时间轴上，逐时间片计算：

- 真实世界的维护/影响/回滚/恢复状态；
- 状态页在发布延迟后实际展示的版本；
- 每个客户经通知与状态页能看到的最新说法；
- 对外说法与真实影响的冲突（错误公告）；
- 受影响但始终没有成功通知的客户（含静默、未覆盖、回执失败三类原因）；
- 回滚后按依赖拓扑计算的组件恢复顺序与恢复时间片。

内置示例 `scenarios/incident.json` 复现题目场景：操作在 `t=30` 提前于计划 `t=60` 开始，`t=45` 范围扩大到中小与合作伙伴，内部分组静默，状态页 `t=60` 的更新延迟 15 片到 `t=75` 才可见，`t=90` 回滚并按 `数据库 → 认证 → 网关` 顺序恢复。客户在 `t=30–74` 仍看到状态页显示“未开始”，而实际流量已受影响。

## 重要声明：不发送真实通知

本工具是**纯本地、离线、确定性的模拟程序**：

- 不连接任何邮件、短信、推送、IM 或状态页（Statuspage 等）API，不发起任何网络请求；
- `scenarios/*.json` 中的 `notifications`、`statusPage`、`receipts` 都只是**输入数据**，运行 CLI 或测试不会向任何真实客户发送消息、不会修改任何状态页；
- 所有“投递”均为根据规则与回执计算出的推演结果，`report.meta.simulated` 恒为 `true`，报告中附带免责声明。

## 运行

环境要求 Node.js（开发与验证版本为 **24.16.0**，使用 `node:test`）。

```bash
# 运行全部测试（题目要求的命令）
node --test

# 运行内置示例，输出中文文本报告（变化时间片 + 错误公告 + 未通知客户 + 恢复顺序）
node src/cli.js scenarios/incident.json

# 输出完整机器可读 JSON（含每个时间片的 customerViews、全部 deliveries、coverage）
node src/cli.js scenarios/incident.json --json

# 文本报告打印全部 141 个时间片
node src/cli.js scenarios/incident.json --all-slices

# 或使用 npm 脚本
npm test
npm start
```

也可以在代码中直接使用：

```js
import { simulate } from "./src/index.js";
import { readFile } from "node:fs/promises";

const scenario = JSON.parse(await readFile("./scenarios/incident.json", "utf8"));
const report = simulate(scenario);
console.log(report.summary);
```

## 输入 Schema

所有时间字段均为整数**时间片**（slice，默认 1 片 = 1 分钟），`t=0` 为起点。字段名同时兼容 `segments/groups`、`targetSegments/targetGroups` 等别名。

| 字段 | 说明 |
| --- | --- |
| `title` / `horizon` / `sliceMinutes` | 场景标题、推演最后时间片（含）、每片分钟数；`horizon` 缺省取所有事件最大时间 + 2 |
| `phases[]` | 维护阶段：`id`、`label`、`plannedAt`（计划时间片）、`externalState`（该阶段对外状态：`scheduled`/`in_progress`/`rolling_back`/`completed`，支持中文别名） |
| `segments[]` | 客户分层：`{ id, name }`（即客户分层） |
| `customers[]` | 客户：`{ id, name, segments: string[] }`；一个客户可属于多个分层（**分组重叠**） |
| `operations[]` | 真实操作事件，可与计划阶段错位：`start`（`at`、`phaseId`、`segments` 初始范围）、`expand_scope`（`at`、`addSegments`）、`rollback`（`at`、`reason`）、`complete`（`at`） |
| `notifications[]` | 通知规则：`id`、`phaseId?`（缺省 `at` 取阶段 `plannedAt`）、`at`（发送片）、`delay`（通知延迟片）、`targetSegments[]`、`targetCustomerIds?`、`state`（宣称状态，缺省取阶段状态）、`channels`、`message` |
| `silence[]` | 分组静默规则：`{ id, segments[], from, to, reason }`，半开窗口 `[from, to)`；命中客户在通知的**送达片**被抑制 |
| `statusPage[]` | 状态页更新：`{ id, at, delay, state, title, message }`，客户可见片 `visibleAt = at + delay` |
| `components[]` | 恢复组件：`{ id, name, servesSegments[] }` |
| `dependencies[]` | 依赖边：`{ from, dependsOn }`，表示 `from` 依赖 `dependsOn`；恢复时被依赖者先恢复 |
| `recovery` | `{ stepSlices }`：回滚后第 `rank` 个恢复的组件在 `rollbackAt + rank * stepSlices` 恢复（默认步长 5） |
| `receipts[]` | 回执：`{ notificationId, customerId, at, status }`，`status` 为 `delivered`/`read`/`failed`/`bounced` 等；同一 `(通知,客户)` 取最新回执，回执优先于模拟投递 |

## 计算语义

1. **真实时间线**：把操作事件与组件恢复事件按时间片归并回放，不假设阶段按列表顺序发生，因此支持阶段跳跃、提前开工与回滚。
2. **影响窗口**：分层从 `start`/`expand_scope` 加入范围的时间起受影响；回滚时按组件恢复排期，分层影响结束于“服务该分层的最后一个组件恢复片”；无回滚时结束于 `complete` 事件或推演边界。
3. **对外状态**：状态页取 `visibleAt <= t` 的最新版本；客户视图取状态页与本人已成功送达通知中时间最新的信号（同片时通知优先）。
4. **错误公告判定**：
   - 状态页每个版本在“被下一版本取代前”逐片比对全局真实状态；
   - 每条通知对每个**有影响窗口**的客户，在“下一条通知送达前”逐片比对该客户自己的真实影响状态（范围扩大前未波及的分层不会被算成受影响）；
   - 冲突类型包括 `false_not_started`（宣称未开始但已受影响）、`premature_completion`（提前宣称完成）、`stale_impact_claim`（实际已恢复仍称维护中）、`stage_lag`/`stage_advance` 等，输出连续冲突片段 `from–to`。
5. **静默与重叠**：通知收件人是目标分层成员的**并集**并按客户去重（同一客户命中多个目标分层只生成一条投递）；静默规则按客户的任意重叠分层命中，且优先于回执/模拟投递。
6. **未通知客户**：所有曾受影响的客户中，没有任何 `delivered`/`read` 成功投递者；原因码为 `silenced`（全部被静默抑制）、`delivery_failed`（回执全部失败）、`not_targeted`（无规则覆盖其分层）、`delivery_unconfirmed`（静默/失败混合）。
7. **恢复顺序**：对依赖图做稳定拓扑排序（环会抛出明确错误），输出被依赖组件在前的顺序与每个组件的 `recoverAt`。

## 输出结构（`--json`）

- `timeline[]`：每个时间片的 `actual`（真实状态、受影响分层/客户）、`statusPage`（当前可见版本）、`customerViews`（每客户看到的最新说法及来源）、`events`。
- `erroneousAnnouncements[]`：错误公告，含渠道（`status_page`/`notification`）、来源 id、宣称状态、可见片、冲突片段、受影响客户。
- `unnotifiedCustomers[]` / `silencedCustomers[]` / `coverage[]`：未通知客户及原因、静默客户、每个受影响客户的首次通知时间与是否及时。
- `recoveryOrder[]`：恢复顺序、依赖、服务分层、恢复时间片。
- `anomalies[]` / `phaseAnalysis[]`：`early_start`、`scope_expansion`、`rollback`、`phase_jump`、`phase_not_realized`、`phase_time_deviation` 等阶段/操作异常。
- `deliveries[]` / `summary` / `meta`：全部投递解析记录与汇总计数。

## 测试

`test/engine.test.js` 使用 `node:test` + `node:assert/strict`，重点覆盖：

- **阶段跳跃**：计划序列从 `scheduled` 直接跳到 `completed` 时仍逐片推演、标记 `phase_jump`、迟到的“维护中”公告被判失真；以及提前开工的 `early_start` 计量；
- **分组重叠**：目标分层并集去重、同一客户对同一通知仅一条投递、重叠成员命中静默优先抑制；
- 通知延迟/状态页晚更新的“未开始”冲突窗口、回滚依赖拓扑恢复顺序、依赖环报错、回执覆盖模拟投递、输出可 JSON 序列化。

`test/scenario.test.js` 对 `scenarios/incident.json` 做端到端断言；`test/cli.test.js` 通过子进程验证 CLI 的 `--json`、文本报告、参数与错误处理。

```bash
node --test
```

## 目录

```
package.json            # ESM 脚本与 node --test
src/state.js            # 状态词表、别名、冲突分类
src/recovery.js         # 依赖拓扑排序与恢复排期
src/engine.js           # 场景归一化与逐时间片推演主逻辑
src/report.js           # 中文文本报告渲染
src/cli.js              # 命令行入口
src/index.js            # 库导出
scenarios/incident.json # 题目叙事的完整示例场景（纯输入数据）
test/                   # node:test 测试（阶段跳跃、分组重叠、场景与 CLI）
```
