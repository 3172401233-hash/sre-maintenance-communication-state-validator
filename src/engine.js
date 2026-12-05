import { classifyClaim, normalizeState, stateLabel, inferPhaseState } from "./state.js";
import { planRecovery, ScenarioError } from "./recovery.js";

export { ScenarioError } from "./recovery.js";

const DELIVERED_STATUSES = new Set(["delivered", "read", "success", "ok", "sent"]);
const FAILED_STATUSES = new Set(["failed", "bounced", "bounce", "error", "rejected"]);

function asIntegerTime(value, fallback = 0, field = "时间") {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    throw new ScenarioError(`${field}必须是整数时间片，收到: ${JSON.stringify(value)}`);
  }
  return parsed;
}

function idOf(value, fallback) {
  return value === undefined || value === null || value === "" ? fallback : String(value);
}

function segmentList(value) {
  if (value === undefined || value === null) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.map((item) => (typeof item === "object" && item !== null ? String(item.id ?? item.segmentId ?? "") : String(item))).filter(Boolean);
}

function normalizeSegments(scenario) {
  const raw = scenario.segments ?? scenario.groups ?? scenario.customerSegments ?? [];
  const list = Array.isArray(raw) ? raw : [];
  return new Map(
    list.map((item, index) => {
      if (typeof item === "string") return [item, { id: item, name: item }];
      const id = idOf(item.id ?? item.segmentId, `segment-${index + 1}`);
      return [id, { id, name: item.name ?? item.label ?? id }];
    }),
  );
}

// 在一个“某条对外消息保持当前说法”的区间内，按时间片聚合连续冲突片段。
// getActualState(t) 给出该消息受众在第 t 片的真实状态（状态页用全局状态，通知用客户个人影响窗口）。
function buildMismatchSegments({ start, endExclusive, claimedState, getActualState, horizon }) {
  const segments = [];
  let current = null;
  const end = Math.min(endExclusive, horizon + 1);
  for (let t = start; t < end; t += 1) {
    const actualState = getActualState(t);
    if (!actualState) continue;
    const mismatch = classifyClaim(claimedState, actualState);
    if (!mismatch) {
      if (current) {
        segments.push(current);
        current = null;
      }
      continue;
    }
    if (current && current.kind === mismatch.kind && current.actualState === actualState) {
      current.to = t;
    } else {
      if (current) segments.push(current);
      current = { kind: mismatch.kind, label: mismatch.label, from: t, to: t, actualState };
    }
  }
  if (current) segments.push(current);
  return segments;
}

function describeStateEvent(event) {
  switch (event.kind) {
    case "op_start":
      return { type: "operation_start", at: event.at, phaseId: event.op.phaseId, segmentIds: event.op.segmentIds, note: event.op.note };
    case "scope_expand":
      return { type: "scope_expansion", at: event.at, addSegmentIds: event.op.addSegmentIds, note: event.op.note };
    case "rollback":
      return { type: "rollback", at: event.at, reason: event.op.reason, note: event.op.note };
    case "component_recovered":
      return { type: "component_recovered", at: event.at, componentId: event.componentId };
    case "op_complete":
      return { type: "operation_complete", at: event.at, note: event.op.note };
    default:
      return { type: event.kind, at: event.at };
  }
}

// 主入口：输入完整场景对象，返回逐时间片推演报告（纯计算，不产生任何外部副作用）。
export function simulate(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ScenarioError("场景输入必须是 JSON 对象");
  }
  const scenario = input;

  const segments = normalizeSegments(scenario);

  const customers = (scenario.customers ?? []).map((customer, index) => ({
    id: idOf(customer.id, `customer-${index + 1}`),
    name: customer.name ?? idOf(customer.id, `customer-${index + 1}`),
    segmentIds: segmentList(customer.segments ?? customer.groups ?? customer.segmentIds),
  }));
  const customerById = new Map(customers.map((customer) => [customer.id, customer]));
  const customersBySegment = new Map();
  for (const customer of customers) {
    for (const segmentId of customer.segmentIds) {
      if (!customersBySegment.has(segmentId)) customersBySegment.set(segmentId, []);
      customersBySegment.get(segmentId).push(customer);
    }
  }

  const phases = (scenario.phases ?? []).map((phase, index) => {
    const id = idOf(phase.id, `phase-${index + 1}`);
    const plannedAt = asIntegerTime(phase.plannedAt ?? phase.at ?? phase.time, 0, `阶段 ${id} 的 plannedAt`);
    const state = normalizeState(
      phase.externalState ?? phase.state ?? phase.status,
      inferPhaseState(id, phase.label, phase.name, phase.externalState, phase.state),
    );
    return {
      id,
      label: phase.label ?? phase.name ?? id,
      plannedAt,
      state,
      message: phase.message ?? phase.description ?? "",
    };
  }).sort((a, b) => a.plannedAt - b.plannedAt);
  const phaseById = new Map(phases.map((phase) => [phase.id, phase]));

  const operations = (scenario.operations ?? scenario.events ?? []).map((op, index) => ({
    index,
    type: String(op.type ?? op.kind ?? "").toLowerCase(),
    at: asIntegerTime(op.at ?? op.time ?? op.t, 0, `操作 ${index + 1} 的 at`),
    phaseId: op.phaseId ? String(op.phaseId) : null,
    segmentIds: segmentList(op.segments ?? op.groups ?? op.scopeSegments ?? op.scopeGroups),
    addSegmentIds: segmentList(op.addSegments ?? op.addGroups ?? op.expandSegments),
    reason: op.reason ?? "",
    note: op.note ?? op.message ?? op.description ?? "",
  }));

  const statusUpdates = (scenario.statusPage ?? scenario.status_page ?? scenario.statusPages ?? [])
    .map((update, index) => {
      const id = idOf(update.id, `status-page-${index + 1}`);
      const at = asIntegerTime(update.at ?? update.publishedAt ?? update.updatedAt, 0, `状态页更新 ${id} 的 at`);
      const delay = asIntegerTime(update.delay ?? update.lag ?? update.publishDelay, 0, `状态页更新 ${id} 的 delay`);
      return {
        id,
        at,
        delay,
        visibleAt: at + delay,
        state: normalizeState(update.state ?? update.status ?? update.externalState, "scheduled"),
        title: update.title ?? "",
        message: update.message ?? update.detail ?? update.description ?? "",
      };
    })
    .sort((a, b) => a.visibleAt - b.visibleAt || a.at - b.at);

  const notifications = (scenario.notifications ?? []).map((notification, index) => {
    const id = idOf(notification.id, `notification-${index + 1}`);
    const phase = notification.phaseId ? phaseById.get(String(notification.phaseId)) : null;
    const sendAt = asIntegerTime(
      notification.at ?? notification.sendAt ?? notification.scheduledAt,
      phase ? phase.plannedAt : 0,
      `通知 ${id} 的 at`,
    );
    const delay = asIntegerTime(notification.delay ?? notification.latency ?? notification.deliveryDelay, 0, `通知 ${id} 的 delay`);
    const state = normalizeState(
      notification.state ?? notification.externalState ?? notification.claimState,
      phase ? phase.state : "in_progress",
    );
    return {
      index,
      id,
      phaseId: notification.phaseId ? String(notification.phaseId) : null,
      sendAt,
      delay,
      nominalAt: sendAt + delay,
      state,
      targetSegmentIds: segmentList(notification.targetSegments ?? notification.targetGroups ?? notification.segments ?? notification.groups),
      targetCustomerIds: segmentList(notification.targetCustomerIds ?? notification.targetCustomers ?? notification.customerIds),
      channels: Array.isArray(notification.channels) ? notification.channels.map(String) : (notification.channel ? [String(notification.channel)] : []),
      message: notification.message ?? notification.text ?? notification.body ?? "",
    };
  });

  const silenceRules = (scenario.silence ?? scenario.silenceRules ?? scenario.mutedGroups ?? []).map((rule, index) => ({
    id: idOf(rule.id, `silence-${index + 1}`),
    segmentIds: segmentList(rule.segments ?? rule.groups ?? rule.mutedSegments),
    from: rule.from === undefined || rule.from === null ? null : asIntegerTime(rule.from, 0, `静默规则 ${rule.id ?? index + 1} 的 from`),
    to: rule.to === undefined || rule.to === null ? null : asIntegerTime(rule.to, 0, `静默规则 ${rule.id ?? index + 1} 的 to`),
    reason: rule.reason ?? rule.message ?? "",
  }));

  const receipts = (scenario.receipts ?? []).map((receipt) => ({
    notificationId: String(receipt.notificationId ?? receipt.notification ?? ""),
    customerId: String(receipt.customerId ?? receipt.customer ?? ""),
    at: asIntegerTime(receipt.at ?? receipt.deliveredAt ?? receipt.time ?? receipt.t, 0, "回执 at"),
    status: String(receipt.status ?? receipt.result ?? "delivered").toLowerCase(),
  }));
  const receiptByKey = new Map();
  for (const receipt of receipts) {
    const key = `${receipt.notificationId}\u0000${receipt.customerId}`;
    const previous = receiptByKey.get(key);
    if (!previous || receipt.at >= previous.at) receiptByKey.set(key, receipt);
  }

  const components = (scenario.components ?? []).map((component, index) => ({
    id: idOf(component.id, `component-${index + 1}`),
    name: component.name ?? idOf(component.id, `component-${index + 1}`),
    servesSegmentIds: segmentList(component.servesSegments ?? component.servesGroups ?? component.serves),
  }));
  const dependencies = (scenario.dependencies ?? []).map((edge) => ({
    from: String(edge.from ?? edge.component ?? edge.node ?? ""),
    dependsOn: String(edge.dependsOn ?? edge.depends_on ?? edge.requires ?? edge.requiresId ?? ""),
  }));
  const rollbackOperation = operations.find((op) => op.type === "rollback");
  const rollbackAt = rollbackOperation ? rollbackOperation.at : null;
  const recovery = planRecovery(components, dependencies, rollbackAt, scenario.recovery ?? {});

  // 时间片范围：显式 horizon 优先，否则覆盖所有事件/延迟/回执/恢复时间并留 2 片余量。
  const timePoints = [
    ...phases.map((phase) => phase.plannedAt),
    ...operations.map((op) => op.at),
    ...notifications.flatMap((notification) => [notification.sendAt, notification.nominalAt]),
    ...statusUpdates.map((update) => update.visibleAt),
    ...silenceRules.map((rule) => rule.to).filter((value) => value !== null),
    ...receipts.map((receipt) => receipt.at),
    ...recovery.entries.map((entry) => entry.recoverAt).filter((value) => value !== null),
  ];
  const maxTime = Math.max(0, ...timePoints);
  const horizon = Number.isInteger(scenario.horizon)
    ? asIntegerTime(scenario.horizon, maxTime + 2, "horizon")
    : maxTime + 2;
  for (const rule of silenceRules) {
    if (rule.from === null) rule.from = 0;
    if (rule.to === null) rule.to = horizon + 1;
  }

  // 合并真实世界状态事件（操作提前、范围扩大、回滚、组件恢复、正式完成）。
  const stateEvents = [];
  for (const op of operations) {
    if (op.type === "start" || op.type === "operation_start") {
      stateEvents.push({ at: op.at, priority: 0, kind: "op_start", op });
    } else if (op.type === "expand_scope" || op.type === "expand") {
      stateEvents.push({ at: op.at, priority: 1, kind: "scope_expand", op });
    } else if (op.type === "rollback") {
      stateEvents.push({ at: op.at, priority: 2, kind: "rollback", op });
      for (const entry of recovery.entries) {
        if (entry.recoverAt !== null) {
          stateEvents.push({ at: entry.recoverAt, priority: 3, kind: "component_recovered", componentId: entry.componentId });
        }
      }
    } else if (op.type === "complete" || op.type === "finish" || op.type === "completed") {
      stateEvents.push({ at: op.at, priority: 4, kind: "op_complete", op });
    }
  }
  stateEvents.sort((a, b) => a.at - b.at || a.priority - b.priority);
  const eventsAt = new Map();
  for (const event of stateEvents) {
    if (!eventsAt.has(event.at)) eventsAt.set(event.at, []);
    eventsAt.get(event.at).push(event);
  }

  // 每个分层的影响窗口：范围加入时间 -> 恢复/完成时间。
  const scopeStartAt = new Map();
  const scopeEndAt = new Map();
  const addScope = (segmentIds, at) => {
    for (const segmentId of segmentIds) {
      const previous = scopeStartAt.get(segmentId);
      if (previous === undefined || at < previous) scopeStartAt.set(segmentId, at);
    }
  };
  const topLevelScope = segmentList(scenario.scopeSegments ?? scenario.scopeGroups);
  for (const op of operations) {
    if (op.type === "start" || op.type === "operation_start") {
      addScope(op.segmentIds.length > 0 ? op.segmentIds : topLevelScope, op.at);
    } else if (op.type === "expand_scope" || op.type === "expand") {
      addScope(op.addSegmentIds, op.at);
    }
  }
  const completeOperation = operations.find((op) => ["complete", "finish", "completed"].includes(op.type));
  for (const segmentId of scopeStartAt.keys()) {
    let endAt;
    if (completeOperation) {
      endAt = completeOperation.at;
    } else if (rollbackAt !== null) {
      const serving = recovery.entries.filter((entry) => entry.servesSegmentIds.includes(segmentId));
      endAt = serving.length > 0
        ? Math.max(...serving.map((entry) => entry.recoverAt))
        : recovery.finalRecoverAt;
    } else {
      endAt = horizon + 1;
    }
    scopeEndAt.set(segmentId, endAt);
  }

  // 逐时间片推进真实状态。
  const actualAt = [];
  const firedEventsAt = [];
  let actualPhase = "scheduled";
  const recoveredComponents = new Set();
  for (let t = 0; t <= horizon; t += 1) {
    const events = eventsAt.get(t) ?? [];
    const fired = [];
    for (const event of events) {
      fired.push(describeStateEvent(event));
      if (event.kind === "op_start") actualPhase = "in_progress";
      else if (event.kind === "rollback") actualPhase = "rolling_back";
      else if (event.kind === "component_recovered") recoveredComponents.add(event.componentId);
      else if (event.kind === "op_complete") actualPhase = "completed";
    }
    if (actualPhase === "rolling_back" && (recovery.entries.length === 0 || recoveredComponents.size >= recovery.entries.length)) {
      actualPhase = "completed";
    }

    const affectedSegmentIds = [];
    for (const [segmentId, start] of scopeStartAt) {
      const end = scopeEndAt.get(segmentId);
      if (t >= start && t < end) affectedSegmentIds.push(segmentId);
    }
    affectedSegmentIds.sort();
    const affectedCustomerIds = customers
      .filter((customer) => customer.segmentIds.some((segmentId) => affectedSegmentIds.includes(segmentId)))
      .map((customer) => customer.id)
      .sort();

    actualAt.push({ state: actualPhase, affectedSegmentIds, affectedCustomerIds });
    firedEventsAt.push(fired);
  }

  // 状态页：考虑发布延迟后，每个时间片实际展示的版本。
  const pageVisibleAt = new Array(horizon + 1).fill(null);
  let pageIndex = -1;
  for (let t = 0; t <= horizon; t += 1) {
    while (pageIndex + 1 < statusUpdates.length && statusUpdates[pageIndex + 1].visibleAt <= t) {
      pageIndex += 1;
    }
    pageVisibleAt[t] = pageIndex >= 0 ? statusUpdates[pageIndex] : null;
  }

  // 通知投递解析：分组/分层取并集去重；静默优先；回执覆盖模拟投递。
  const deliveries = [];
  for (const notification of notifications) {
    const recipientIds = new Set();
    for (const segmentId of notification.targetSegmentIds) {
      for (const customer of customersBySegment.get(segmentId) ?? []) recipientIds.add(customer.id);
    }
    for (const customerId of notification.targetCustomerIds) {
      if (customerById.has(customerId)) recipientIds.add(customerId);
    }
    const recipients = customers.filter((customer) => recipientIds.has(customer.id));
    for (const customer of recipients) {
      const silenceRule = silenceRules.find((rule) =>
        rule.segmentIds.some((segmentId) => customer.segmentIds.includes(segmentId))
        && notification.nominalAt >= rule.from
        && notification.nominalAt < rule.to,
      );
      const receipt = receiptByKey.get(`${notification.id}\u0000${customer.id}`);

      let delivery;
      if (silenceRule) {
        delivery = {
          status: "suppressed",
          at: notification.nominalAt,
          source: "silence",
          silenceId: silenceRule.id,
          reason: silenceRule.reason || `分组在静默窗口 ${silenceRule.from}–${silenceRule.to} 内`,
        };
      } else if (receipt) {
        if (FAILED_STATUSES.has(receipt.status)) {
          delivery = { status: "failed", at: receipt.at, source: "receipt", receiptStatus: receipt.status };
        } else if (DELIVERED_STATUSES.has(receipt.status)) {
          delivery = {
            status: receipt.status === "read" ? "read" : "delivered",
            at: receipt.at,
            source: "receipt",
            receiptStatus: receipt.status,
          };
        } else {
          delivery = { status: "failed", at: receipt.at, source: "receipt", receiptStatus: receipt.status };
        }
      } else {
        delivery = { status: "delivered", at: notification.nominalAt, source: "simulated" };
      }

      deliveries.push({
        notificationIndex: notification.index,
        notificationId: notification.id,
        customerId: customer.id,
        customerName: customer.name,
        segmentIds: customer.segmentIds,
        channel: notification.channels[0] ?? "default",
        sendAt: notification.sendAt,
        delay: notification.delay,
        claimState: notification.state,
        ...delivery,
      });
    }
  }

  const visibleDeliveriesByCustomer = new Map(customers.map((customer) => [customer.id, []]));
  for (const delivery of deliveries) {
    if (delivery.status === "delivered" || delivery.status === "read") {
      visibleDeliveriesByCustomer.get(delivery.customerId).push(delivery);
    }
  }
  for (const list of visibleDeliveriesByCustomer.values()) {
    list.sort((a, b) => a.at - b.at || a.notificationIndex - b.notificationIndex);
  }

  // 每个客户在每个时间片看到的最新对外说法（状态页 + 已送达通知合并取最新信号）。
  const customerViews = {};
  for (const customer of customers) {
    const signals = [
      ...statusUpdates.map((update) => ({
        at: update.visibleAt,
        state: update.state,
        source: `status_page:${update.id}`,
        tiePriority: 0,
      })),
      ...visibleDeliveriesByCustomer.get(customer.id).map((delivery) => ({
        at: delivery.at,
        state: delivery.claimState,
        source: `notification:${delivery.notificationId}`,
        tiePriority: 1,
      })),
    ].sort((a, b) => a.at - b.at || a.tiePriority - b.tiePriority);
    const viewAt = new Array(horizon + 1).fill(null);
    let signalIndex = -1;
    for (let t = 0; t <= horizon; t += 1) {
      while (signalIndex + 1 < signals.length && signals[signalIndex + 1].at <= t) signalIndex += 1;
      viewAt[t] = signalIndex >= 0
        ? { state: signals[signalIndex].state, stateLabel: stateLabel(signals[signalIndex].state), source: signals[signalIndex].source, at: signals[signalIndex].at }
        : null;
    }
    customerViews[customer.id] = viewAt;
  }

  const timeline = [];
  for (let t = 0; t <= horizon; t += 1) {
    const page = pageVisibleAt[t];
    timeline.push({
      t,
      actual: {
        state: actualAt[t].state,
        stateLabel: stateLabel(actualAt[t].state),
        affectedSegmentIds: actualAt[t].affectedSegmentIds,
        affectedCustomerIds: actualAt[t].affectedCustomerIds,
      },
      statusPage: page
        ? { id: page.id, title: page.title, message: page.message, state: page.state, stateLabel: stateLabel(page.state), at: page.at, delay: page.delay, visibleAt: page.visibleAt }
        : null,
      customerViews: Object.fromEntries(customers.map((customer) => [customer.id, customerViews[customer.id][t]])),
      events: firedEventsAt[t],
    });
  }

  // 每个客户自己的影响窗口：通知类公告必须按“该客户是否真的受影响”判定，
  // 因为范围扩大前，部分分层客户并未受到全局已开始操作的影响。
  const customerWindows = new Map();
  for (const customer of customers) {
    const impactTicks = [];
    for (let t = 0; t <= horizon; t += 1) {
      if (actualAt[t].affectedCustomerIds.includes(customer.id)) impactTicks.push(t);
    }
    customerWindows.set(customer.id, impactTicks.length > 0 ? { from: impactTicks[0], to: impactTicks[impactTicks.length - 1] } : null);
  }
  const customerActualStateAt = (customerId, t) => {
    const slice = actualAt[t];
    if (slice.affectedCustomerIds.includes(customerId)) return slice.state;
    const window = customerWindows.get(customerId);
    if (!window) return "scheduled";
    return t < window.from ? "scheduled" : "completed";
  };

  // 错误公告 1：状态页每个版本在“被下一版本取代前”的说法与全局实际逐片比对。
  const erroneousAnnouncements = [];
  statusUpdates.forEach((update, index) => {
    const start = update.visibleAt;
    const endExclusive = index + 1 < statusUpdates.length ? statusUpdates[index + 1].visibleAt : horizon + 1;
    const mismatchSegments = buildMismatchSegments({
      start,
      endExclusive,
      claimedState: update.state,
      getActualState: (t) => actualAt[t].state,
      horizon,
    });
    if (mismatchSegments.length === 0) return;
    erroneousAnnouncements.push({
      id: `error-status-page-${update.id}`,
      channel: "status_page",
      sourceId: update.id,
      title: update.title || update.message || update.id,
      assertedState: update.state,
      assertedStateLabel: stateLabel(update.state),
      publishedAt: update.at,
      delay: update.delay,
      visibleAt: update.visibleAt,
      supersededAt: endExclusive <= horizon ? endExclusive : null,
      affectedCustomerIds: customers.map((customer) => customer.id),
      mismatchSegments,
      firstMismatchAt: mismatchSegments[0].from,
      detail: `状态页版本 ${update.id} 宣称“${stateLabel(update.state)}”，自 t=${update.visibleAt} 可见；冲突片段 ${mismatchSegments
        .map((segment) => `t${segment.from}–${segment.to} ${segment.label}（实际${stateLabel(segment.actualState)}）`)
        .join("；")}`,
    });
  });

  // 错误公告 2：每条通知对每个实际收到的客户，在“下一条通知到达前”保持其说法并逐片比对。
  for (const notification of notifications) {
    const customerMismatches = [];
    let firstMismatchAt = null;
    let segmentCount = 0;
    const ownDeliveries = deliveries.filter((delivery) => delivery.notificationId === notification.id
      && (delivery.status === "delivered" || delivery.status === "read"));
    for (const delivery of ownDeliveries) {
      // 从未进入影响范围的客户（例如仅收到广谱完成广播的分层）不参与失真判定。
      if (!customerWindows.get(delivery.customerId)) continue;
      const list = visibleDeliveriesByCustomer.get(delivery.customerId);
      const position = list.indexOf(delivery);
      const nextDelivery = position >= 0 ? list[position + 1] : undefined;
      const endExclusive = nextDelivery ? nextDelivery.at : horizon + 1;
      const mismatchSegments = buildMismatchSegments({
        start: delivery.at,
        endExclusive,
        claimedState: notification.state,
        getActualState: (t) => customerActualStateAt(delivery.customerId, t),
        horizon,
      });
      if (mismatchSegments.length === 0) continue;
      customerMismatches.push({
        customerId: delivery.customerId,
        customerName: delivery.customerName,
        deliveredAt: delivery.at,
        deliverySource: delivery.source,
        mismatchSegments,
      });
      segmentCount += mismatchSegments.length;
      const customerFirst = mismatchSegments[0].from;
      firstMismatchAt = firstMismatchAt === null ? customerFirst : Math.min(firstMismatchAt, customerFirst);
    }
    if (customerMismatches.length === 0) continue;
    erroneousAnnouncements.push({
      id: `error-notification-${notification.id}`,
      channel: "notification",
      sourceId: notification.id,
      notificationId: notification.id,
      message: notification.message,
      assertedState: notification.state,
      assertedStateLabel: stateLabel(notification.state),
      sendAt: notification.sendAt,
      delay: notification.delay,
      visibleAt: notification.nominalAt,
      affectedCustomers: customerMismatches,
      affectedCustomerCount: customerMismatches.length,
      mismatchSegmentCount: segmentCount,
      firstMismatchAt,
      detail: `通知 ${notification.id} 宣称“${stateLabel(notification.state)}”（计划发送 t=${notification.sendAt}，延迟 ${notification.delay}）；${customerMismatches.length} 个已送达客户看到过期/错误说法，共 ${segmentCount} 个冲突片段`,
    });
  }
  erroneousAnnouncements.sort((a, b) => (a.firstMismatchAt - b.firstMismatchAt) || a.id.localeCompare(b.id));

  // 未通知客户：所有受影响客户中没有任何成功投递（含回执确认）的人。
  const impactedCustomerIds = [...new Set(actualAt.flatMap((slice) => slice.affectedCustomerIds))].sort();
  const coverage = [];
  const unnotifiedCustomers = [];
  const silencedMap = new Map();

  for (const customer of customers) {
    const impactTicks = [];
    for (let t = 0; t <= horizon; t += 1) {
      if (actualAt[t].affectedCustomerIds.includes(customer.id)) impactTicks.push(t);
    }
    if (impactTicks.length === 0) continue;
    const impactedFrom = impactTicks[0];
    const impactedTo = impactTicks[impactTicks.length - 1];

    const myDeliveries = deliveries.filter((delivery) => delivery.customerId === customer.id);
    const successful = myDeliveries
      .filter((delivery) => delivery.status === "delivered" || delivery.status === "read")
      .sort((a, b) => a.at - b.at);
    const suppressed = myDeliveries.filter((delivery) => delivery.status === "suppressed");
    const failed = myDeliveries.filter((delivery) => delivery.status === "failed");
    const firstNotifiedAt = successful.length > 0 ? successful[0].at : null;

    coverage.push({
      customerId: customer.id,
      customerName: customer.name,
      segmentIds: customer.segmentIds,
      impactedFrom,
      impactedTo,
      firstNotifiedAt,
      timely: firstNotifiedAt !== null && firstNotifiedAt <= impactedFrom,
      successfulDeliveryCount: successful.length,
    });

    for (const delivery of suppressed) {
      if (!silencedMap.has(customer.id)) {
        silencedMap.set(customer.id, {
          customerId: customer.id,
          customerName: customer.name,
          segmentIds: customer.segmentIds,
          silenceRuleIds: [],
        });
      }
      const entry = silencedMap.get(customer.id);
      if (delivery.silenceId && !entry.silenceRuleIds.includes(delivery.silenceId)) entry.silenceRuleIds.push(delivery.silenceId);
    }

    if (successful.length > 0) continue;

    let reason;
    let reasonLabel;
    let detail;
    if (myDeliveries.length === 0) {
      reason = "not_targeted";
      reasonLabel = "没有任何通知规则覆盖该客户所在分层";
      detail = `客户属于分层 [${customer.segmentIds.join(", ")}]，但所有通知的 targetSegments 均未包含这些分层`;
    } else if (suppressed.length === myDeliveries.length) {
      reason = "silenced";
      reasonLabel = "命中静默分组，通知被策略抑制";
      detail = `针对该客户的 ${myDeliveries.length} 条通知全部被静默规则 [${[...new Set(suppressed.map((d) => d.silenceId))].join(", ")}] 抑制`;
    } else if (failed.length === myDeliveries.length) {
      reason = "delivery_failed";
      reasonLabel = "回执显示投递全部失败";
      detail = `针对该客户的 ${myDeliveries.length} 条通知回执均为失败状态`;
    } else {
      reason = "delivery_unconfirmed";
      reasonLabel = "无成功投递（静默/失败混合）";
      detail = `共 ${myDeliveries.length} 次尝试：静默 ${suppressed.length}、失败 ${failed.length}，无成功回执或模拟送达`;
    }

    unnotifiedCustomers.push({
      customerId: customer.id,
      customerName: customer.name,
      segmentIds: customer.segmentIds,
      impactedFrom,
      impactedTo,
      reason,
      reasonLabel,
      detail,
      attempted: myDeliveries.map((delivery) => ({
        notificationId: delivery.notificationId,
        status: delivery.status,
        at: delivery.at,
        source: delivery.source,
        silenceId: delivery.silenceId ?? null,
      })),
    });
  }
  unnotifiedCustomers.sort((a, b) => a.customerId.localeCompare(b.customerId));
  const silencedCustomers = [...silencedMap.values()].sort((a, b) => a.customerId.localeCompare(b.customerId));

  // 阶段分析：计划阶段是否被提前/跳过/时间偏移，以及阶段序列是否跳跃。
  const anomalies = [];
  for (const op of operations) {
    if (op.type === "start" || op.type === "operation_start") {
      const phase = op.phaseId ? phaseById.get(op.phaseId) : null;
      if (phase && op.at < phase.plannedAt) {
        anomalies.push({
          kind: "early_start",
          severity: "warning",
          at: op.at,
          phaseId: phase.id,
          plannedAt: phase.plannedAt,
          earlyBy: phase.plannedAt - op.at,
          message: `操作在 t=${op.at} 提前开始，早于阶段「${phase.label}」计划时间 t=${phase.plannedAt}（提前 ${phase.plannedAt - op.at} 片）`,
        });
      } else {
        anomalies.push({ kind: "operation_start", severity: "info", at: op.at, phaseId: op.phaseId, message: `操作于 t=${op.at} 开始` });
      }
    } else if (op.type === "expand_scope" || op.type === "expand") {
      anomalies.push({
        kind: "scope_expansion",
        severity: "warning",
        at: op.at,
        addSegmentIds: op.addSegmentIds,
        message: `t=${op.at} 维护范围扩大，追加分层 [${op.addSegmentIds.join(", ")}]`,
      });
    } else if (op.type === "rollback") {
      anomalies.push({ kind: "rollback", severity: "critical", at: op.at, reason: op.reason, message: `t=${op.at} 触发回滚${op.reason ? `：${op.reason}` : ""}` });
    } else if (op.type === "complete" || op.type === "finish" || op.type === "completed") {
      anomalies.push({ kind: "operation_complete", severity: "info", at: op.at, message: `t=${op.at} 操作正式完成` });
    }
  }

  const phaseAnalysis = phases.map((phase) => {
    let actualFirstAt = null;
    for (let t = 0; t <= horizon; t += 1) {
      if (actualAt[t].state === phase.state) {
        actualFirstAt = t;
        break;
      }
    }
    return {
      id: phase.id,
      label: phase.label,
      plannedAt: phase.plannedAt,
      state: phase.state,
      stateLabel: stateLabel(phase.state),
      actualFirstAt,
      realized: actualFirstAt !== null,
      operationRefs: operations.filter((op) => op.phaseId === phase.id).map((op) => ({ type: op.type, at: op.at })),
      notificationRefs: notifications.filter((n) => n.phaseId === phase.id).map((n) => ({ id: n.id, sendAt: n.sendAt })),
    };
  });

  for (const phase of phaseAnalysis) {
    if (!phase.realized) {
      anomalies.push({
        kind: "phase_not_realized",
        severity: "warning",
        at: phase.plannedAt,
        phaseId: phase.id,
        state: phase.state,
        message: `计划阶段「${phase.label}」（${phase.stateLabel}，计划 t=${phase.plannedAt}）在整个时间片内未出现，疑似阶段被跳过`,
      });
    } else if (phase.actualFirstAt !== phase.plannedAt) {
      anomalies.push({
        kind: "phase_time_deviation",
        severity: "warning",
        at: phase.actualFirstAt,
        phaseId: phase.id,
        plannedAt: phase.plannedAt,
        actualAt: phase.actualFirstAt,
        delta: phase.actualFirstAt - phase.plannedAt,
        message: `阶段「${phase.label}」实际于 t=${phase.actualFirstAt} 到达，与计划 t=${phase.plannedAt} 偏差 ${phase.actualFirstAt - phase.plannedAt} 片`,
      });
    }
  }
  for (let index = 1; index < phaseAnalysis.length; index += 1) {
    const previous = phaseAnalysis[index - 1];
    const current = phaseAnalysis[index];
    const rankGap = ( { scheduled: 0, in_progress: 1, rolling_back: 2, completed: 3 }[current.state] ?? 0)
      - ({ scheduled: 0, in_progress: 1, rolling_back: 2, completed: 3 }[previous.state] ?? 0);
    if (previous.state === "scheduled" && rankGap >= 2) {
      anomalies.push({
        kind: "phase_jump",
        severity: "warning",
        at: current.plannedAt,
        fromPhaseId: previous.id,
        toPhaseId: current.id,
        fromState: previous.state,
        toState: current.state,
        message: `阶段序列从「${previous.label}」（${previous.stateLabel}）直接跳到「${current.label}」（${current.stateLabel}），缺少维护执行阶段`,
      });
    }
  }
  anomalies.sort((a, b) => a.at - b.at || a.kind.localeCompare(b.kind));

  const deliveryCounts = { total: deliveries.length, delivered: 0, read: 0, suppressed: 0, failed: 0 };
  let receiptSuccessful = 0;
  let receiptFailed = 0;
  let simulatedDelivered = 0;
  for (const delivery of deliveries) {
    deliveryCounts[delivery.status] = (deliveryCounts[delivery.status] ?? 0) + 1;
    if (delivery.source === "receipt") {
      if (delivery.status === "delivered" || delivery.status === "read") receiptSuccessful += 1;
      else receiptFailed += 1;
    } else if (delivery.source === "simulated") {
      simulatedDelivered += 1;
    }
  }

  const recoveryOrder = recovery.entries.map((entry) => ({
    rank: entry.rank,
    componentId: entry.componentId,
    name: entry.name,
    dependsOn: entry.dependsOn,
    servesSegmentIds: entry.servesSegmentIds,
    recoverAt: entry.recoverAt,
  }));

  return {
    meta: {
      tool: "maintenance-comm-state-validator",
      schemaVersion: 1,
      simulated: true,
      disclaimer: "离线模拟结果，不代表任何真实通知或状态页调用；本工具不发送真实通知。",
      title: scenario.title ?? "未命名维护场景",
      sliceMinutes: Number.isFinite(Number(scenario.sliceMinutes)) ? Number(scenario.sliceMinutes) : 1,
      horizon,
      sliceCount: horizon + 1,
    },
    summary: {
      title: scenario.title ?? "未命名维护场景",
      horizon,
      sliceCount: horizon + 1,
      impactedCustomerCount: impactedCustomerIds.length,
      impactedCustomerIds,
      erroneousAnnouncementCount: erroneousAnnouncements.length,
      erroneousSegmentCount: erroneousAnnouncements.reduce((sum, item) => {
        if (item.channel === "status_page") return sum + item.mismatchSegments.length;
        return sum + item.affectedCustomers.reduce((inner, customer) => inner + customer.mismatchSegments.length, 0);
      }, 0),
      unnotifiedCustomerCount: unnotifiedCustomers.length,
      silencedCustomerCount: silencedCustomers.length,
      deliveryCounts: { ...deliveryCounts, receiptSuccessful, receiptFailed, simulatedDelivered },
      recoveryOrderIds: recoveryOrder.map((entry) => entry.componentId),
      anomalyCount: anomalies.length,
    },
    recoveryOrder,
    timeline,
    erroneousAnnouncements,
    unnotifiedCustomers,
    silencedCustomers,
    coverage,
    deliveries,
    anomalies,
    phaseAnalysis,
  };
}
