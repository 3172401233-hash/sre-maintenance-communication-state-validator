import { STATE_LABELS } from "./state.js";

const REASON_LABELS = {
  not_targeted: "未被任何通知规则覆盖",
  silenced: "命中静默分组被抑制",
  delivery_failed: "回执投递失败",
  delivery_unconfirmed: "无成功投递",
};

function pad(value, width = 3) {
  return String(value).padStart(width, " ");
}

function renderSegment(segment) {
  return `t${segment.from}–${segment.to}：${segment.label}（实际${STATE_LABELS[segment.actualState] ?? segment.actualState}）`;
}

// 生成面向终端阅读的中文报告；完整结构化结果请使用 --json。
export function renderTextReport(report, options = {}) {
  const { allSlices = false } = options;
  const lines = [];
  const summary = report.summary;

  lines.push("==============================================================");
  lines.push(` 维护公告对外状态推演：${summary.title}`);
  lines.push(" 离线模拟 · 不发送任何真实通知 · 不调用状态页/邮件/短信接口");
  lines.push("==============================================================");
  lines.push(`时间片范围 t=0..${summary.horizon}（共 ${summary.sliceCount} 片，每片 ${report.meta.sliceMinutes} 分钟）`);
  lines.push("");

  lines.push("【摘要】");
  lines.push(`- 受影响客户：${summary.impactedCustomerCount} 个 [${summary.impactedCustomerIds.join(", ") || "无"}]`);
  lines.push(`- 错误/失真公告：${summary.erroneousAnnouncementCount} 条，冲突片段 ${summary.erroneousSegmentCount} 段`);
  lines.push(`- 未通知客户：${summary.unnotifiedCustomerCount} 个；其中静默客户 ${summary.silencedCustomerCount} 个`);
  const counts = summary.deliveryCounts;
  lines.push(`- 投递记录：共 ${counts.total} 条；成功 ${counts.delivered + counts.read}（回执成功 ${counts.receiptSuccessful}，模拟送达 ${counts.simulatedDelivered}），静默抑制 ${counts.suppressed}，失败 ${counts.failed}（回执失败 ${counts.receiptFailed}）`);
  lines.push(`- 恢复顺序：${summary.recoveryOrderIds.join(" → ") || "无组件/依赖"}`);
  lines.push(`- 阶段与操作异常：${summary.anomalyCount} 条`);
  lines.push("");

  if (report.anomalies.length > 0) {
    lines.push("【阶段 / 操作异常】");
    for (const anomaly of report.anomalies) {
      const icon = anomaly.severity === "critical" ? "!!" : anomaly.severity === "warning" ? "!" : "·";
      lines.push(`  ${icon} [t=${pad(anomaly.at)}] ${anomaly.kind}：${anomaly.message}`);
    }
    lines.push("");
  }

  if (report.recoveryOrder.length > 0) {
    lines.push("【恢复顺序（依赖拓扑：被依赖组件先恢复）】");
    for (const entry of report.recoveryOrder) {
      const when = entry.recoverAt === null ? "未排期（无回滚事件）" : `t=${pad(entry.recoverAt)}`;
      const deps = entry.dependsOn.length > 0 ? `，依赖 ${entry.dependsOn.join(", ")}` : "";
      const serves = entry.servesSegmentIds.length > 0 ? `，服务分层 ${entry.servesSegmentIds.join(", ")}` : "";
      lines.push(`  ${entry.rank + 1}. ${entry.componentId}（${entry.name}）恢复于 ${when}${deps}${serves}`);
    }
    lines.push("");
  }

  lines.push(`【错误公告（${report.erroneousAnnouncements.length}）】`);
  if (report.erroneousAnnouncements.length === 0) {
    lines.push("  未发现对外说法与实际状态冲突的公告。");
  }
  for (const item of report.erroneousAnnouncements) {
    if (item.channel === "status_page") {
      lines.push(`  ✗ 状态页 ${item.sourceId}「${item.title}」宣称 ${item.assertedStateLabel}`);
      lines.push(`    发布 t=${item.publishedAt}，延迟 ${item.delay}，客户可见 t=${item.visibleAt}${item.supersededAt !== null ? `，t=${item.supersededAt} 被下一版本取代` : ""}`);
      for (const segment of item.mismatchSegments) lines.push(`    - ${renderSegment(segment)}`);
    } else {
      lines.push(`  ✗ 通知 ${item.notificationId} 宣称 ${item.assertedStateLabel}（发送 t=${item.sendAt}，延迟 ${item.delay}，首条冲突 t=${item.firstMismatchAt}）`);
      for (const customer of item.affectedCustomers) {
        lines.push(`    - 客户 ${customer.customerId}（${customer.customerName}，送达 t=${customer.deliveredAt}/${customer.deliverySource}）：`);
        for (const segment of customer.mismatchSegments) lines.push(`      · ${renderSegment(segment)}`);
      }
    }
  }
  lines.push("");

  lines.push(`【未通知客户（${report.unnotifiedCustomers.length}）】`);
  if (report.unnotifiedCustomers.length === 0) {
    lines.push("  所有受影响客户均收到至少一条成功投递的通知。");
  }
  for (const customer of report.unnotifiedCustomers) {
    lines.push(`  ! ${customer.customerId}（${customer.customerName}）分层 [${customer.segmentIds.join(", ")}]`);
    lines.push(`    影响窗口 t=${customer.impactedFrom}–${customer.impactedTo}；原因：${customer.reason}（${REASON_LABELS[customer.reason] ?? customer.reasonLabel}）`);
    lines.push(`    ${customer.detail}`);
    for (const attempt of customer.attempted) {
      lines.push(`    - 尝试 ${attempt.notificationId} @t=${attempt.at} -> ${attempt.status}（${attempt.source}${attempt.silenceId ? ` / ${attempt.silenceId}` : ""}）`);
    }
  }
  lines.push("");

  if (report.silencedCustomers.length > 0) {
    lines.push("【静默客户】");
    for (const customer of report.silencedCustomers) {
      lines.push(`  · ${customer.customerId}（${customer.customerName}）命中静默规则 [${customer.silenceRuleIds.join(", ")}]`);
    }
    lines.push("");
  }

  const changeSlices = [];
  let previousActual = null;
  let previousPageId = null;
  for (const slice of report.timeline) {
    const pageId = slice.statusPage?.id ?? null;
    const changed = slice.actual.state !== previousActual || pageId !== previousPageId || slice.events.length > 0;
    if (allSlices || changed) changeSlices.push(slice);
    previousActual = slice.actual.state;
    previousPageId = pageId;
  }
  lines.push(`【时间片对外状态${allSlices ? "（全部）" : "（仅状态/版本/事件变化片；用 --all-slices 查看全部）"}】`);
  for (const slice of changeSlices) {
    const impact = slice.actual.affectedCustomerIds.length;
    const page = slice.statusPage
      ? `${slice.statusPage.stateLabel}[${slice.statusPage.id} 可见@${slice.statusPage.visibleAt}]`
      : "无可见状态页";
    const events = slice.events.length > 0 ? ` 事件: ${slice.events.map((event) => event.type + (event.componentId ? `:${event.componentId}` : "")).join(", ")}` : "";
    lines.push(`  t=${pad(slice.t)} 实际=${slice.actual.stateLabel} 受影响客户=${impact} | 状态页=${page}${events}`);
  }
  lines.push("");
  lines.push("提示：使用 --json 获取包含每个时间片 customerViews、deliveries、coverage 的完整机器可读报告。");
  return lines.join("\n");
}
