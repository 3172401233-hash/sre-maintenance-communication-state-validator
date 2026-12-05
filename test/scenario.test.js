import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { simulate } from "../src/engine.js";

const here = dirname(fileURLToPath(import.meta.url));
const scenarioPath = join(here, "..", "scenarios", "incident.json");
const scenario = JSON.parse(await readFile(scenarioPath, "utf8"));
const report = simulate(scenario);

test("示例场景：提前开工被识别为 early_start 且提前 30 片", () => {
  const early = report.anomalies.find((item) => item.kind === "early_start");
  assert.ok(early);
  assert.equal(early.at, 30);
  assert.equal(early.plannedAt, 60);
  assert.equal(early.earlyBy, 30);
  assert.ok(report.anomalies.some((item) => item.kind === "scope_expansion" && item.at === 45));
  assert.ok(report.anomalies.some((item) => item.kind === "rollback" && item.at === 90));
});

test("示例场景：状态页 t=0 版本在 t=30–74 误报未开始", () => {
  const pageError = report.erroneousAnnouncements.find((item) => item.sourceId === "sp-scheduled");
  assert.ok(pageError);
  assert.equal(pageError.visibleAt, 0);
  assert.equal(pageError.supersededAt, 75, "sp-in-progress 发布于 t=60+15=75");
  const segment = pageError.mismatchSegments.find((item) => item.kind === "false_not_started");
  assert.ok(segment);
  assert.equal(segment.from, 30);
  assert.equal(segment.to, 74);

  assert.equal(report.timeline[29].actual.state, "scheduled");
  assert.equal(report.timeline[30].actual.state, "in_progress");
  assert.equal(report.timeline[74].statusPage.id, "sp-scheduled");
  assert.equal(report.timeline[75].statusPage.id, "sp-in-progress");
});

test("示例场景：范围扩大后新分层客户进入受影响集合", () => {
  assert.deepEqual(report.timeline[44].actual.affectedCustomerIds, ["c-e1", "c-e2", "c-i1"]);
  assert.deepEqual(report.timeline[45].actual.affectedCustomerIds.sort(), ["c-e1", "c-e2", "c-i1", "c-p1", "c-s1", "c-s2"]);
});

test("示例场景：回滚后按依赖拓扑输出恢复顺序与排期", () => {
  assert.deepEqual(report.summary.recoveryOrderIds, ["cmp-db-core", "cmp-auth", "cmp-edge-gateway"]);
  assert.deepEqual(report.recoveryOrder.map((entry) => entry.recoverAt), [90, 100, 110]);
  assert.equal(report.timeline[90].actual.state, "rolling_back");
  assert.equal(report.timeline[109].actual.state, "rolling_back");
  assert.equal(report.timeline[110].actual.state, "completed");
});

test("示例场景：输出三类未通知客户及原因", () => {
  const byId = new Map(report.unnotifiedCustomers.map((customer) => [customer.customerId, customer]));
  assert.deepEqual([...byId.keys()].sort(), ["c-i1", "c-p1", "c-s2"]);
  assert.equal(byId.get("c-i1").reason, "silenced");
  assert.equal(byId.get("c-p1").reason, "not_targeted");
  assert.equal(byId.get("c-s2").reason, "delivery_failed");
  assert.deepEqual(report.silencedCustomers.map((customer) => customer.customerId), ["c-i1"]);
});

test("示例场景：错误公告覆盖状态页与四条失真通知", () => {
  const ids = report.erroneousAnnouncements.map((item) => item.id);
  assert.ok(ids.includes("error-status-page-sp-scheduled"));
  assert.ok(ids.includes("error-status-page-sp-in-progress"));
  assert.ok(ids.includes("error-notification-n-pre-announce"));
  assert.ok(ids.includes("error-notification-n-start-planned"));
  assert.ok(ids.includes("error-notification-n-expand-smb"));
  assert.ok(ids.includes("error-notification-n-rollback"));
  assert.equal(report.summary.erroneousAnnouncementCount, 6);

  const preNotice = report.erroneousAnnouncements.find((item) => item.notificationId === "n-pre-announce");
  const cS1 = preNotice.affectedCustomers.find((entry) => entry.customerId === "c-s1");
  const falseStart = cS1.mismatchSegments.find((segment) => segment.kind === "false_not_started");
  assert.equal(falseStart.from, 45, "中小分层 t=45 才扩大进范围");
  assert.equal(falseStart.to, 68, "n-expand 回执 t=69 送达前一直看到旧预告");
});

test("示例场景：受影响客户覆盖统计包含及时性标记", () => {
  const coverage = new Map(report.coverage.map((item) => [item.customerId, item]));
  assert.equal(coverage.get("c-e1").timely, true);
  assert.equal(coverage.get("c-s1").timely, true);
  assert.equal(coverage.get("c-i1").firstNotifiedAt, null);
  assert.equal(coverage.get("c-s2").firstNotifiedAt, null);
  assert.equal(coverage.get("c-p1").firstNotifiedAt, null);
});
