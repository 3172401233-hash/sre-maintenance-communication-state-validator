// 对外状态词表与冲突判定。所有时间均为整数“时间片”（slice），默认 1 片 = 1 分钟。

export const STATES = ["scheduled", "in_progress", "rolling_back", "completed"];

export const STATE_RANK = {
  scheduled: 0,
  in_progress: 1,
  rolling_back: 2,
  completed: 3,
};

export const IMPACT_STATES = new Set(["in_progress", "rolling_back"]);

const STATE_ALIASES = {
  planned: "scheduled",
  pending: "scheduled",
  upcoming: "scheduled",
  scheduled: "scheduled",
  "not-started": "scheduled",
  "not_started": "scheduled",
  "notstarted": "scheduled",
  "未开始": "scheduled",
  "计划中": "scheduled",
  "预告": "scheduled",

  ongoing: "in_progress",
  active: "in_progress",
  running: "in_progress",
  maintaining: "in_progress",
  maintenance: "in_progress",
  "in-progress": "in_progress",
  "in_progress": "in_progress",
  "维护中": "in_progress",
  "进行中": "in_progress",
  "维护进行中": "in_progress",

  rollback: "rolling_back",
  rollingback: "rolling_back",
  "rolling-back": "rolling_back",
  "rolling_back": "rolling_back",
  "回滚": "rolling_back",
  "回滚中": "rolling_back",

  done: "completed",
  finished: "completed",
  finish: "completed",
  complete: "completed",
  completed: "completed",
  recovered: "completed",
  restored: "completed",
  "已完成": "completed",
  "完成": "completed",
  "已恢复": "completed",
  "恢复完成": "completed",
};

export const STATE_LABELS = {
  scheduled: "未开始/计划中",
  in_progress: "维护进行中",
  rolling_back: "回滚中",
  completed: "已完成/已恢复",
};

export const MISMATCH_LABELS = {
  false_not_started: "误报“未开始”（实际已受影响）",
  premature_impact_claim: "提前宣称维护中（实际尚未开始）",
  premature_completion: "提前宣称已完成（实际仍受影响）",
  stale_impact_claim: "仍宣称维护/回滚中（实际已恢复）",
  stage_lag: "对外阶段滞后于实际",
  stage_advance: "对外阶段超前于实际",
  state_mismatch: "对外状态与实际不一致",
};

export function normalizeState(value, fallback = "scheduled") {
  if (value === undefined || value === null || value === "") return fallback;
  const key = String(value).toLowerCase().trim();
  if (STATE_ALIASES[key]) return STATE_ALIASES[key];
  if (STATES.includes(key)) return key;
  return fallback;
}

export function stateLabel(state) {
  return STATE_LABELS[normalizeState(state)] ?? String(state);
}

export function isImpactState(state) {
  return IMPACT_STATES.has(normalizeState(state));
}

// 根据阶段 id/名称推断其对外状态，用于未显式给出 externalState 的输入。
export function inferPhaseState(...texts) {
  const haystack = texts.map((t) => String(t ?? "").toLowerCase()).join(" ");
  if (/rollback|回滚/.test(haystack)) return "rolling_back";
  if (/complete|finish|done|recover|完成|结束|恢复/.test(haystack)) return "completed";
  if (/start|begin|progress|ongoing|开始|进行|维护中/.test(haystack)) return "in_progress";
  return "scheduled";
}

// 比较“对外宣称状态”与“该时间片实际状态”，返回冲突类型；一致返回 null。
export function classifyClaim(claimed, actual) {
  const claimedState = normalizeState(claimed);
  const actualState = normalizeState(actual);
  if (claimedState === actualState) return null;

  const claimedImpact = isImpactState(claimedState);
  const actualImpact = isImpactState(actualState);

  if (claimedState === "scheduled" && actualImpact) {
    return { kind: "false_not_started", label: MISMATCH_LABELS.false_not_started };
  }
  if (claimedState === "completed" && actualImpact) {
    return { kind: "premature_completion", label: MISMATCH_LABELS.premature_completion };
  }
  if (claimedImpact && actualState === "scheduled") {
    return { kind: "premature_impact_claim", label: MISMATCH_LABELS.premature_impact_claim };
  }
  if (claimedImpact && actualState === "completed") {
    return { kind: "stale_impact_claim", label: MISMATCH_LABELS.stale_impact_claim };
  }

  const rankDelta = STATE_RANK[actualState] - STATE_RANK[claimedState];
  if (rankDelta > 0) {
    return { kind: "stage_lag", label: MISMATCH_LABELS.stage_lag };
  }
  if (rankDelta < 0) {
    return { kind: "stage_advance", label: MISMATCH_LABELS.stage_advance };
  }
  return { kind: "state_mismatch", label: MISMATCH_LABELS.state_mismatch };
}
