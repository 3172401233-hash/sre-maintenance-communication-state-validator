import { test } from "node:test";
import assert from "node:assert/strict";
import { simulate } from "../src/engine.js";
import { topologicalRecoveryOrder } from "../src/recovery.js";

function baseScenario(overrides = {}) {
  return {
    title: "单元测试场景",
    horizon: 30,
    sliceMinutes: 1,
    phases: [
      { id: "p-announce", label: "预告", plannedAt: 0, externalState: "scheduled" },
      { id: "p-start", label: "开始", plannedAt: 10, externalState: "in_progress" },
      { id: "p-complete", label: "完成", plannedAt: 20, externalState: "completed" },
    ],
    segments: [
      { id: "seg-a", name: "A 分层" },
      { id: "seg-b", name: "B 分层" },
      { id: "seg-c", name: "C 分层" },
    ],
    customers: [
      { id: "c1", name: "客户1", segments: ["seg-a", "seg-b"] },
      { id: "c2", name: "客户2", segments: ["seg-b", "seg-c"] },
      { id: "c3", name: "客户3", segments: ["seg-c"] },
      { id: "c4", name: "客户4", segments: ["seg-a"] },
    ],
    operations: [
      { type: "start", at: 2, phaseId: "p-start", segments: ["seg-a"] },
      { type: "expand_scope", at: 4, addSegments: ["seg-b", "seg-c"] },
    ],
    notifications: [
      { id: "n-ab", at: 0, delay: 0, targetSegments: ["seg-a", "seg-b"], state: "scheduled" },
      { id: "n-bc", at: 1, delay: 0, targetSegments: ["seg-b", "seg-c"], state: "scheduled" },
    ],
    silence: [],
    statusPage: [],
    components: [],
    dependencies: [],
    receipts: [],
    ...overrides,
  };
}

test("阶段跳跃：计划序列缺少维护执行阶段时仍逐片推演并标记 phase_jump", () => {
  const scenario = baseScenario({
    title: "阶段跳跃",
    phases: [
      { id: "p-announce", label: "预告", plannedAt: 0, externalState: "scheduled" },
      { id: "p-complete", label: "完成", plannedAt: 20, externalState: "completed" },
    ],
    operations: [
      { type: "start", at: 3, segments: ["seg-a"] },
      { type: "rollback", at: 5, reason: "紧急回滚" },
    ],
    components: [
      { id: "cmp-1", name: "组件1", servesSegments: ["seg-a"] },
      { id: "cmp-2", name: "组件2", servesSegments: ["seg-a"] },
    ],
    dependencies: [{ from: "cmp-2", dependsOn: "cmp-1" }],
    recovery: { stepSlices: 2 },
    notifications: [
      { id: "n-late-active", at: 10, delay: 0, targetSegments: ["seg-a"], state: "in_progress", message: "迟到的开始公告" },
      { id: "n-complete", phaseId: "p-complete", at: 20, delay: 0, targetSegments: ["seg-a"], state: "completed" },
    ],
    statusPage: [{ id: "sp-1", at: 0, delay: 0, state: "scheduled", title: "未开始" }],
  });

  const report = simulate(scenario);

  assert.equal(report.timeline.length, 31, "时间片应为 0..30 共 31 片");
  assert.equal(report.timeline[2].actual.state, "scheduled");
  assert.equal(report.timeline[3].actual.state, "in_progress");
  assert.equal(report.timeline[5].actual.state, "rolling_back");
  assert.equal(report.timeline[7].actual.state, "completed", "最后一个依赖组件恢复后应进入 completed");

  const jump = report.anomalies.find((item) => item.kind === "phase_jump");
  assert.ok(jump, "应检测到 scheduled 直接跳到 completed 的阶段序列跳跃");
  assert.equal(jump.fromPhaseId, "p-announce");
  assert.equal(jump.toPhaseId, "p-complete");

  const completePhase = report.phaseAnalysis.find((phase) => phase.id === "p-complete");
  assert.equal(completePhase.actualFirstAt, 7, "计划 t=20 的完成阶段实际 t=7 就到达");
  assert.ok(report.anomalies.some((item) => item.kind === "phase_time_deviation" && item.phaseId === "p-complete"));

  const pageError = report.erroneousAnnouncements.find((item) => item.sourceId === "sp-1");
  assert.ok(pageError, "状态页长期显示未开始应被判为错误公告");
  assert.equal(pageError.firstMismatchAt, 3, "t=3 实际开始后立即冲突");
  assert.ok(pageError.mismatchSegments.some((segment) => segment.kind === "false_not_started" && segment.from === 3));

  const lateNoticeError = report.erroneousAnnouncements.find((item) => item.notificationId === "n-late-active");
  assert.ok(lateNoticeError, "t=10 才送达的“维护中”公告在实际已恢复后应判失真");
  const customerSegment = lateNoticeError.affectedCustomers[0].mismatchSegments[0];
  assert.equal(customerSegment.kind, "stale_impact_claim");
  assert.equal(customerSegment.from, 10);
  assert.equal(customerSegment.to, 19, "n-complete 于 t=20 送达后，旧说法区间结束");
  assert.ok(!report.erroneousAnnouncements.some((item) => item.notificationId === "n-complete"), "t=20 的完成公告与实际状态一致");

  assert.deepEqual(report.summary.recoveryOrderIds, ["cmp-1", "cmp-2"]);
  assert.equal(report.recoveryOrder[0].recoverAt, 5);
  assert.equal(report.recoveryOrder[1].recoverAt, 7);
});

test("阶段跳跃：操作早于计划阶段时记录 early_start 与提前量", () => {
  const scenario = baseScenario();
  scenario.operations = [{ type: "start", at: 4, phaseId: "p-start", segments: ["seg-a"] }];
  const report = simulate(scenario);
  const early = report.anomalies.find((item) => item.kind === "early_start");
  assert.ok(early);
  assert.equal(early.plannedAt, 10);
  assert.equal(early.earlyBy, 6);
});

test("分组重叠：通知目标分层取并集，同一客户对同一通知只生成一条投递", () => {
  const report = simulate(baseScenario({ silence: [] }));

  const nAb = report.deliveries.filter((delivery) => delivery.notificationId === "n-ab");
  assert.deepEqual(nAb.map((delivery) => delivery.customerId).sort(), ["c1", "c2", "c4"], "seg-a∪seg-b = c1,c2,c4");
  assert.equal(nAb.filter((delivery) => delivery.customerId === "c1").length, 1, "c1 同时属于 seg-a/seg-b 也不得重复投递");

  const nBc = report.deliveries.filter((delivery) => delivery.notificationId === "n-bc");
  assert.deepEqual(nBc.map((delivery) => delivery.customerId).sort(), ["c1", "c2", "c3"], "seg-b∪seg-c = c1,c2,c3");
  assert.equal(nBc.filter((delivery) => delivery.customerId === "c2").length, 1);

  const c2Deliveries = report.deliveries.filter((delivery) => delivery.customerId === "c2" && delivery.status === "delivered");
  assert.equal(c2Deliveries.length, 2, "c2 被两条不同通知命中，应有两条投递记录");

  const sliceAt4 = report.timeline[4];
  assert.deepEqual(sliceAt4.actual.affectedCustomerIds, ["c1", "c2", "c3", "c4"], "范围扩大后重叠分层客户去重");
  assert.deepEqual(report.timeline[2].actual.affectedCustomerIds, ["c1", "c4"], "t=2 起 seg-a 受影响");

  const viewAt2 = report.timeline[2].customerViews.c2;
  assert.equal(viewAt2.source, "notification:n-bc", "c2 的最新信号来自 t=1 送达的 n-bc");
});

test("分组重叠：静默规则经重叠成员关系优先抑制，未命中客户正常送达", () => {
  const scenario = baseScenario({
    silence: [{ id: "sil-b", segments: ["seg-b"], from: 0, to: 21, reason: "B 分层静默" }],
  });
  const report = simulate(scenario);

  const statusOf = (notificationId, customerId) =>
    report.deliveries.find((delivery) => delivery.notificationId === notificationId && delivery.customerId === customerId)?.status;

  assert.equal(statusOf("n-ab", "c1"), "suppressed", "c1 重叠 seg-b，n-ab 被静默");
  assert.equal(statusOf("n-ab", "c2"), "suppressed", "c2 重叠 seg-b，n-ab 被静默");
  assert.equal(statusOf("n-ab", "c4"), "delivered", "c4 仅属 seg-a，不受 seg-b 静默影响");
  assert.equal(statusOf("n-bc", "c1"), "suppressed");
  assert.equal(statusOf("n-bc", "c2"), "suppressed");
  assert.equal(statusOf("n-bc", "c3"), "delivered", "c3 仅属 seg-c");

  assert.deepEqual(report.unnotifiedCustomers.map((customer) => customer.customerId), ["c1", "c2"]);
  assert.ok(report.unnotifiedCustomers.every((customer) => customer.reason === "silenced"));
  assert.deepEqual(report.silencedCustomers.map((customer) => customer.customerId), ["c1", "c2"]);
});

test("通知延迟与状态页晚更新：复现“看到未开始时实际已受影响”", () => {
  const scenario = {
    title: "延迟错位",
    horizon: 20,
    phases: [{ id: "p1", plannedAt: 0, externalState: "scheduled" }],
    segments: [{ id: "s1", name: "S1" }],
    customers: [{ id: "cu1", segments: ["s1"] }],
    operations: [{ type: "start", at: 5, segments: ["s1"] }],
    notifications: [],
    silence: [],
    statusPage: [
      { id: "old", at: 0, delay: 0, state: "scheduled" },
      { id: "new", at: 10, delay: 4, state: "in_progress" },
    ],
    components: [],
    dependencies: [],
    receipts: [],
  };
  const report = simulate(scenario);
  const oldPageError = report.erroneousAnnouncements.find((item) => item.sourceId === "old");
  assert.ok(oldPageError);
  assert.equal(oldPageError.visibleAt, 0);
  assert.equal(oldPageError.supersededAt, 14, "新版本 t=10+4=14 可见");
  const falseStart = oldPageError.mismatchSegments.find((segment) => segment.kind === "false_not_started");
  assert.ok(falseStart);
  assert.equal(falseStart.from, 5);
  assert.equal(falseStart.to, 13, "t=14 起新状态页生效");
  assert.equal(report.timeline[13].statusPage.id, "old");
  assert.equal(report.timeline[14].statusPage.id, "new");
});

test("回滚恢复顺序按依赖拓扑：被依赖组件先恢复并按步长排期", () => {
  const order = topologicalRecoveryOrder([
    { id: "gateway" },
    { id: "auth" },
    { id: "db" },
  ], [
    { from: "gateway", dependsOn: "auth" },
    { from: "auth", dependsOn: "db" },
  ]);
  assert.deepEqual(order, ["db", "auth", "gateway"]);

  const scenario = baseScenario({
    operations: [
      { type: "start", at: 0, segments: ["seg-a"] },
      { type: "rollback", at: 8 },
    ],
    components: [
      { id: "gateway", servesSegments: ["seg-a"] },
      { id: "auth", servesSegments: ["seg-a"] },
      { id: "db", servesSegments: ["seg-a"] },
    ],
    dependencies: [
      { from: "gateway", dependsOn: "auth" },
      { from: "auth", dependsOn: "db" },
    ],
    recovery: { stepSlices: 3 },
    notifications: [],
    statusPage: [],
  });
  const report = simulate(scenario);
  assert.deepEqual(report.summary.recoveryOrderIds, ["db", "auth", "gateway"]);
  assert.deepEqual(report.recoveryOrder.map((entry) => entry.recoverAt), [8, 11, 14]);
  assert.equal(report.timeline[13].actual.state, "rolling_back");
  assert.equal(report.timeline[14].actual.state, "completed");
});

test("依赖环抛出明确错误而不是静默错误排序", () => {
  assert.throws(
    () => topologicalRecoveryOrder(
      [{ id: "a" }, { id: "b" }],
      [{ from: "a", dependsOn: "b" }, { from: "b", dependsOn: "a" }],
    ),
    /环/,
  );
});

test("回执优先于模拟投递：失败回执导致客户进入未通知名单", () => {
  const scenario = baseScenario({
    silence: [],
    notifications: [
      { id: "n-only", at: 0, delay: 0, targetSegments: ["seg-a"], state: "scheduled" },
    ],
    receipts: [
      { notificationId: "n-only", customerId: "c1", at: 0, status: "failed" },
      { notificationId: "n-only", customerId: "c4", at: 1, status: "delivered" },
    ],
  });
  const report = simulate(scenario);
  const c1 = report.unnotifiedCustomers.find((customer) => customer.customerId === "c1");
  assert.ok(c1, "c1 仅有的通知回执失败，应列为未通知");
  assert.equal(c1.reason, "delivery_failed");
  assert.ok(!report.unnotifiedCustomers.some((customer) => customer.customerId === "c4"));
  const c1Delivery = report.deliveries.find((d) => d.notificationId === "n-only" && d.customerId === "c1");
  assert.equal(c1Delivery.status, "failed");
  assert.equal(c1Delivery.source, "receipt");
});

test("输出可 JSON 序列化且包含全部要求的输出板块", () => {
  const report = simulate(baseScenario());
  const json = JSON.stringify(report);
  assert.ok(typeof json === "string" && json.length > 0);
  for (const key of ["timeline", "erroneousAnnouncements", "unnotifiedCustomers", "recoveryOrder", "anomalies", "deliveries"]) {
    assert.ok(key in report, `报告应包含 ${key}`);
  }
  assert.ok(report.meta.simulated === true);
  assert.match(report.meta.disclaimer, /不发送真实通知/);
});
