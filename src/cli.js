#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { simulate } from "./engine.js";
import { renderTextReport } from "./report.js";

const argv = process.argv.slice(2);
const asJson = argv.includes("--json");
const allSlices = argv.includes("--all-slices");
const fileArg = argv.find((arg) => !arg.startsWith("--"));

const usage = [
  "用法: node src/cli.js <scenario.json|-> [--json] [--all-slices]",
  "  -                     从标准输入读取场景 JSON",
  "  --json                输出完整机器可读 JSON 报告",
  "  --all-slices          文本报告打印全部时间片（默认只打印变化片）",
  "  -h, --help            显示本帮助",
  "",
  "本工具仅做离线推演，不会发送任何真实通知。",
].join("\n");

if (argv.includes("--help") || argv.includes("-h")) {
  process.stdout.write(`${usage}\n`);
  process.exit(0);
}

if (!fileArg) {
  process.stderr.write(
    `${usage}\n`,
  );
  process.exit(2);
}

try {
  const raw = fileArg === "-"
    ? await new Promise((resolveStdin, rejectStdin) => {
        let data = "";
        process.stdin.setEncoding("utf8");
        process.stdin.on("data", (chunk) => { data += chunk; });
        process.stdin.on("end", () => resolveStdin(data));
        process.stdin.on("error", rejectStdin);
      })
    : await readFile(resolve(fileArg), "utf8");
  const scenario = JSON.parse(raw);
  const report = simulate(scenario);
  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${renderTextReport(report, { allSlices })}\n`);
  }
} catch (error) {
  const detail = error instanceof Error ? error.message : String(error);
  process.stderr.write(`推演失败: ${detail}\n`);
  process.exit(1);
}
