#!/usr/bin/env node
// flush-eng-log.mjs — 把 vscode-mcp 桥内排队的工程日志并入统一工程日志
//
// 用法: node flush-eng-log.mjs <workspaceDir>
//
// 做的事：
//   1. 读 <workspaceDir>/.vscode-mcp-eng-log.jsonl（桥在 log:true 时一行一条写进去）
//   2. 逐条调用：node "<ENG_LOG_DIR>\log.mjs" append --project <p> --type <t> --summary <s> --refs <r>
//   3. 成功的条目追加进 <workspaceDir>/.vscode-mcp-eng-log.done.jsonl，失败的留在原文件并打印错误
//   4. 全部成功则原文件清空（保留空文件，方便桥继续追加）
//
// 环境变量：
//   ENG_LOG_MJS   统一工程日志写入器路径（默认 <ENG_LOG_DIR>\log.mjs）
//   VSCMCP_NODE   写日志用的 node 可执行文件（默认自动判断；electron-as-node 场景见下）
//
// 说明：本机若没有独立 node.exe，可用 Electron 当 node 跑：
//   set ELECTRON_RUN_AS_NODE=1 && set VSCMCP_NODE=<HOME>\.dsh\electron\electron.exe
//   本脚本会自动给非 node 的宿主补 ELECTRON_RUN_AS_NODE=1，子进程仍按 node 语义执行。
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

// 统一日志写入器必须由环境变量提供；本仓库不自带日志系统。
// 你的写入器只要支持：<cmd> append --project <p> --type <t> --summary <s> --refs <r> 即可。
const ENG_LOG_MJS = process.env.ENG_LOG_MJS || "";
if (!ENG_LOG_MJS) {
  console.error("[flush-eng-log] 未设置 ENG_LOG_MJS。跳过并入统一日志（桥内 .vscode-mcp-eng-log.jsonl 保留）。");
  process.exit(0);
}
const SRC_NAME = ".vscode-mcp-eng-log.jsonl";
const DONE_NAME = ".vscode-mcp-eng-log.done.jsonl";

const ws = path.resolve(process.argv[2] || process.cwd());
const src = path.join(ws, SRC_NAME);
const done = path.join(ws, DONE_NAME);

function die(msg, code = 2) {
  console.error(msg);
  process.exit(code);
}

if (!fs.existsSync(ws) || !fs.statSync(ws).isDirectory()) die(`[flush] workspace not found: ${ws}`);
if (!fs.existsSync(ENG_LOG_MJS)) die(`[flush] engineering log writer not found: ${ENG_LOG_MJS}`);

/** 写日志用哪个 node：优先 VSCMCP_NODE，其次当前进程（Electron 另加 ELECTRON_RUN_AS_NODE=1）。 */
function nodeLaunch() {
  const exe = process.env.VSCMCP_NODE || process.execPath || "node";
  const base = path.basename(exe).toLowerCase();
  const env = { ...process.env };
  if (base.includes("electron")) env.ELECTRON_RUN_AS_NODE = "1";
  return { cmd: exe, env };
}

function appendOne(entry) {
  const { cmd, env } = nodeLaunch();
  const args = [
    ENG_LOG_MJS,
    "append",
    "--project", String(entry.project || path.basename(ws) || "workspace"),
    "--type", String(entry.type || "note"),
    "--summary", String(entry.summary || ""),
    "--refs", String(entry.refs || ""),
  ];
  const r = spawnSync(cmd, args, { env, encoding: "utf8" });
  const ok = r.status === 0;
  return {
    ok,
    status: r.status,
    stdout: (r.stdout || "").trim(),
    stderr: (r.stderr || "").trim() || (r.error ? String(r.error.message || r.error) : ""),
  };
}

if (!fs.existsSync(src)) {
  console.log(`[flush] nothing to do: ${SRC_NAME} not found in ${ws}`);
  process.exit(0);
}

const raw = fs.readFileSync(src, "utf8");
const lines = raw.split(/\r?\n/);
const pending = [];
const broken = [];
lines.forEach((line, i) => {
  const t = line.trim();
  if (t === "") return;
  try {
    pending.push({ line: t, entry: JSON.parse(t) });
  } catch (e) {
    broken.push({ line: t, at: i + 1 });
  }
});

let okCount = 0;
const failed = [];
const okLines = [];

for (const item of pending) {
  const r = appendOne(item.entry || {});
  if (r.ok) {
    okCount++;
    okLines.push(item.line);
    if (r.stdout) console.log(`  ok   ${r.stdout}`);
  } else {
    failed.push(item.line);
    console.error(`  FAIL ${item.line}`);
    console.error(`       exit=${r.status} ${r.stderr.split("\n")[0] || ""}`);
  }
}

// 成功的进 .done.jsonl（只追加，不覆盖历史）
if (okLines.length > 0) {
  fs.appendFileSync(done, okLines.map((l) => l + "\n").join(""), "utf8");
}

// 失败的留在原文件（坏行也留下，别把证据吃掉）
const keep = failed.concat(broken.map((b) => b.line));
fs.writeFileSync(src, keep.length ? keep.join("\n") + "\n" : "", "utf8");

console.log(
  `\n[flush] workspace=${ws}\n[flush] appended=${okCount} failed=${failed.length} broken=${broken.length}` +
    (okCount ? `\n[flush] done file: ${done}` : "") +
    (keep.length ? `\n[flush] kept in ${SRC_NAME}: ${keep.length}` : "")
);

process.exit(failed.length === 0 && broken.length === 0 ? 0 : 1);
