import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const cliPath = join(here, "..", "src", "cli.js");
const scenarioPath = join(here, "..", "scenarios", "incident.json");

test("CLI：--json 输出可解析的完整报告", () => {
  const result = spawnSync(process.execPath, [cliPath, scenarioPath, "--json"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.meta.simulated, true);
  assert.equal(report.summary.unnotifiedCustomerCount, 3);
  assert.ok(Array.isArray(report.timeline) && report.timeline.length === 141);
  assert.match(result.stdout, /不发送真实通知/);
});

test("CLI：默认文本报告包含恢复顺序与未通知客户", () => {
  const result = spawnSync(process.execPath, [cliPath, scenarioPath], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /恢复顺序/);
  assert.match(result.stdout, /cmp-db-core.*cmp-auth.*cmp-edge-gateway/);
  assert.match(result.stdout, /c-i1/);
  assert.match(result.stdout, /c-p1/);
  assert.match(result.stdout, /c-s2/);
  assert.match(result.stdout, /不发送任何真实通知/);
});

test("CLI：缺少场景参数时退出码为 2 并给出用法", () => {
  const result = spawnSync(process.execPath, [cliPath], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /用法/);
});

test("CLI：坏 JSON 以退出码 1 报错", () => {
  const badPath = join(here, "..", "scenarios", "does-not-exist.json");
  const result = spawnSync(process.execPath, [cliPath, badPath], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /推演失败/);
});
