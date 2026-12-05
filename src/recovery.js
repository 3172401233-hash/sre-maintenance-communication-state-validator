// 恢复顺序：依赖图拓扑排序。
// 边 { from, dependsOn } 表示 from 依赖 dependsOn，因此回滚恢复时 dependsOn 必须先恢复。

export class ScenarioError extends Error {}

function asId(value) {
  return value === undefined || value === null ? "" : String(value);
}

// 返回按恢复先后排列的组件 id 列表（被依赖者在前）。
export function topologicalRecoveryOrder(components, dependencies) {
  const list = Array.isArray(components) ? components : [];
  const ids = list.map((component, index) => asId(component.id ?? component.name ?? `component-${index + 1}`));
  const uniqueIds = new Set(ids);
  if (uniqueIds.size !== ids.length) {
    throw new ScenarioError("组件 id 存在重复，无法计算恢复顺序");
  }

  const dependenciesOf = new Map(ids.map((id) => [id, new Set()]));
  for (const edge of dependencies ?? []) {
    const from = asId(edge.from ?? edge.component ?? edge.node);
    const dependsOn = asId(edge.dependsOn ?? edge.depends_on ?? edge.requires ?? edge.requiresId);
    if (!from || !dependsOn) {
      throw new ScenarioError(`依赖边缺少端点: ${JSON.stringify(edge)}`);
    }
    if (!uniqueIds.has(from) || !uniqueIds.has(dependsOn)) {
      throw new ScenarioError(`依赖边引用了未声明的组件: ${from} -> ${dependsOn}`);
    }
    if (from === dependsOn) {
      throw new ScenarioError(`组件 ${from} 不能依赖自身`);
    }
    dependenciesOf.get(from).add(dependsOn);
  }

  const done = new Set();
  const order = [];
  while (order.length < ids.length) {
    // 按组件声明顺序挑选当前“依赖已全部恢复”的节点，保证结果稳定可复现。
    const ready = ids.filter((id) => !done.has(id) && [...dependenciesOf.get(id)].every((dep) => done.has(dep)));
    if (ready.length === 0) {
      const cycle = ids.filter((id) => !done.has(id));
      throw new ScenarioError(`依赖图存在环，无法确定恢复顺序，未排序组件: ${cycle.join(" -> ")}`);
    }
    for (const id of ready) {
      order.push(id);
      done.add(id);
    }
  }
  return order;
}

// 生成带时间片的恢复计划。存在 rollbackAt 时，第 rank 个组件在 rollbackAt + rank*stepSlices 恢复；
// 没有回滚事件时仍给出拓扑顺序，但 recoverAt 为 null（表示“若回滚将按此顺序恢复”）。
export function planRecovery(components, dependencies, rollbackAt, recoveryConfig = {}) {
  const list = Array.isArray(components) ? components : [];
  const byId = new Map(
    list.map((component, index) => [
      asId(component.id ?? component.name ?? `component-${index + 1}`),
      component,
    ]),
  );
  const order = topologicalRecoveryOrder(list, dependencies);
  const stepSlices = Number.isInteger(recoveryConfig.stepSlices)
    ? recoveryConfig.stepSlices
    : Number(recoveryConfig.stepSlices);
  const step = Number.isFinite(stepSlices) && stepSlices > 0 ? stepSlices : 5;
  const startAt = rollbackAt === null || rollbackAt === undefined
    ? null
    : (Number.isInteger(recoveryConfig.startAt) ? recoveryConfig.startAt : rollbackAt);

  const dependencyMap = new Map(order.map((id) => [id, new Set()]));
  for (const edge of dependencies ?? []) {
    const from = asId(edge.from ?? edge.component ?? edge.node);
    const dependsOn = asId(edge.dependsOn ?? edge.depends_on ?? edge.requires ?? edge.requiresId);
    if (dependencyMap.has(from)) dependencyMap.get(from).add(dependsOn);
  }

  const entries = order.map((componentId, rank) => {
    const component = byId.get(componentId) ?? {};
    const serves = component.servesSegments ?? component.servesGroups ?? component.serves ?? [];
    return {
      rank,
      componentId,
      name: component.name ?? componentId,
      dependsOn: [...(dependencyMap.get(componentId) ?? [])],
      servesSegmentIds: Array.isArray(serves) ? serves.map(asId) : [],
      recoverAt: startAt === null ? null : startAt + rank * step,
    };
  });

  const finalRecoverAt = entries.length > 0 && entries[entries.length - 1].recoverAt !== null
    ? entries[entries.length - 1].recoverAt
    : rollbackAt;

  return { order, entries, stepSlices: step, finalRecoverAt };
}
