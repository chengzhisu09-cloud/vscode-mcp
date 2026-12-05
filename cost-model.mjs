// cost-model.mjs — 给 vscode-mcp 算「单次成本 + 上下文租金 + 长期累增」
// 用法: node cost-model.mjs <workspaceDir> [--label before|after]
import fs from "node:fs";
import path from "node:path";

const ws = process.argv[2] || "D:/work-0/dsh-multiagent";
const label = (process.argv.find((a) => a.startsWith("--label=")) || "--label=run").split("=")[1];
const cfg = JSON.parse(fs.readFileSync(path.join(ws, ".vscode-mcp.json"), "utf8"));
const url = `http://127.0.0.1:${cfg.port}/call`;

const raw = async (tool, args = {}) => {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-token": cfg.token },
    body: JSON.stringify({ tool, args }),
  });
  return await r.text();
};
// 粗略 token 估算：ASCII 4 字符/token，CJK 1.5 字符/token
const est = (s) => {
  const cjk = (s.match(/[\u4e00-\u9fa5]/g) || []).length;
  return Math.round((s.length - cjk) / 4 + cjk / 1.5);
};

const cases = [];
async function measure(name, tool, args) {
  const body = await raw(tool, args);
  cases.push({ name, tool, bytes: body.length, tokens: est(body) });
}

await measure("read_file(package.json)", "read_file", { path: "package.json" });
await measure("read_file(format=text)", "read_file", { path: "package.json", format: "text" });
await measure("grep(export, lib/*.js)", "grep", { pattern: "export", glob: "lib/*.js" });
await measure("grep(export, maxHits=50)", "grep", { pattern: "export", glob: "lib/*.js", maxHits: 50 });
await measure("list_files(lib/*.js)", "list_files", { glob: "lib/*.js" });
await measure("diagnostics(store.js)", "diagnostics", { path: "lib/store.js" });

// 典型一次 agent 回合：1 次 list + 2 次 read + 1 次 grep + 1 次 apply_patch
const pick = (n) => cases.find((c) => c.name.startsWith(n))?.tokens ?? 0;
const roundTokens = pick("list_files") + pick("read_file(") * 2 + pick("grep(") + 120; // 120 ≈ apply_patch 响应

// 上下文租金：一次工具结果会留在上下文里，被后续 N 轮重复计费（按缓存读 1/10 计）
const rent = (tokens, turnsAfter) => Math.round(tokens * turnsAfter * 0.1);

const profiles = [
  { name: "轻度（30 回合/天，8 次工具）", turns: 30, rounds: 8 },
  { name: "中度（80 回合/天，25 次工具）", turns: 80, rounds: 25 },
  { name: "重度（200 回合/天，70 次工具）", turns: 200, rounds: 70 },
];

console.log(`\n=== 单次响应成本 [${label}] ===`);
for (const c of cases) console.log(`${c.name.padEnd(30)} ${String(c.bytes).padStart(7)} B  ${String(c.tokens).padStart(6)} tok`);

console.log(`\n=== 一次典型回合 ≈ ${roundTokens} tok ===`);
console.log(`=== 上下文租金（该回合结果被后续 10 轮重复计费，缓存读 1/10）≈ ${rent(roundTokens, 10)} tok ===`);

console.log(`\n=== 长期累增（每天） ===`);
for (const p of profiles) {
  const dayTool = p.rounds * roundTokens;
  const dayRent = rent(dayTool, 10); // 平均每个结果被后续 10 轮带一次
  const dayTotal = dayTool + dayRent;
  console.log(`${p.name}: 工具=${dayTool.toLocaleString()}  租金=${dayRent.toLocaleString()}  合计=${dayTotal.toLocaleString()} tok/天  月≈${(dayTotal * 30 / 1e6).toFixed(2)}M tok`);
}

fs.writeFileSync(path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), `cost-${label}.json`),
  JSON.stringify({ label, ws, cases, roundTokens, profiles: profiles.map((p) => ({ ...p, perDay: p.rounds * roundTokens })) }, null, 1), "utf8");
