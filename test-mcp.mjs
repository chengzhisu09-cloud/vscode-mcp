// test-mcp.mjs — 实测 vscode-mcp 扩展暴露的本地服务
// 用法: node test-mcp.mjs [workspaceDir]
//
// 0.0.3 起默认契约变了（read_file/grep 默认纯文本、grep 默认 maxHits=20、read_file 有 maxBytes），
// 所以这里按 ping 回的 version 分支：0.0.3 跑新契约，旧版本仍按 0.0.2 契约严格断言。
// 两套断言都不放宽 —— 只是「当前装的是哪一版就验哪一版」。
// 0.1.0 沿用 0.0.3 的断言，并在末尾追加 6 条：选区读取 / 无选区报错 / 选区替换 / set_selection /
// grep toFile 落盘且响应变小 / top 生效（需窗口已重载到 0.1.0 才会跑）。
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ws = process.argv[2] || process.cwd();
const cfgPath = path.join(ws, ".vscode-mcp.json");
if (!fs.existsSync(cfgPath)) {
  console.error("[FAIL] 未找到 .vscode-mcp.json —— 扩展没激活或没打开该工作区");
  process.exit(2);
}
const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
console.log(`[info] port=${cfg.port} token=${String(cfg.token).slice(0, 6)}… workspace=${ws}`);

const url = `http://127.0.0.1:${cfg.port}/call`;
// 0.3.0：多根窗口里「默认根」可能是别的根，所以测试把每次调用钉到被测工作区；
// 显式传 root 的用例（root 参数命中/失效根）不受影响。
let PIN_ROOT = null;
async function call(tool, args = {}) {
  let sendArgs = args;
  if (PIN_ROOT && args && args.root === undefined) sendArgs = { ...args, root: PIN_ROOT };
  const t0 = Date.now();
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-token": cfg.token },
    body: JSON.stringify({ tool, args: sendArgs }),
  });
  const txt = await r.text();
  let body; try { body = JSON.parse(txt); } catch { body = txt; }
  return { status: r.status, ms: Date.now() - t0, body, raw: txt, ctype: r.headers.get("content-type") || "" };
}

const results = [];
const check = (name, pass, detail) => { results.push({ name, pass, detail }); console.log(`${pass ? "PASS" : "FAIL"}  ${name}  :: ${detail}`); };

// 1) ping —— 顺带取版本，决定验哪套契约
const ping = await call("ping");
const VERSION = typeof ping.body?.version === "string" ? ping.body.version : "(unknown)";
// 0.1.0 的旧契约与 0.0.3 逐字节相同（默认 text / maxHits=20 / maxBytes=64KB），所以同一套断言；
// 0.1.0 额外多验 6 条（选区闭环 + grep 落盘）；0.2.0 再追加 6 条（dryRun / fromGrep / log:true / flush）。
// 0.4.0：版本并集加上 0.4.0（前面的断言一条不放宽），并再追加 6 条（多区间原子/重叠/dryRun 数组/
//        filesOnly/perFile/stats 落盘）。
const isV3 = VERSION === "0.0.3" || VERSION === "0.1.0" || VERSION === "0.2.0" || VERSION === "0.3.0" || VERSION === "0.4.0";
const isV4 = VERSION === "0.1.0" || VERSION === "0.2.0" || VERSION === "0.3.0" || VERSION === "0.4.0";
const isV5 = VERSION === "0.2.0" || VERSION === "0.3.0" || VERSION === "0.4.0";
const isV6 = VERSION === "0.3.0" || VERSION === "0.4.0";
const isV7 = VERSION === "0.4.0";
if (isV6) PIN_ROOT = ws; // 0.3.0：把调用钉到被测工作区（多根窗口里默认根可能是第一个根）
check("ping", ping.status === 200 && ping.body?.ok !== false, `${ping.status} version=${VERSION} ${JSON.stringify(ping.body).slice(0, 120)}`);
console.log(`[info] 当前服务版本=${VERSION} → 验 ${isV3 ? "0.0.3/0.1.0/0.2.0/0.3.0/0.4.0 默认契约（text/20/64KB）" : "0.0.2 旧契约（json/50）"}${isV4 ? " + 0.1.0 选区/落盘 6 条" : ""}${isV5 ? " + 0.2.0 dryRun/fromGrep/log 6 条" : ""}${isV6 ? " + 0.3.0 多根/账本/预览 8 条" : ""}${isV7 ? " + 0.4.0 多区间/只定位/落盘 6 条" : ""}`);

// 2) list_files
const ls = await call("list_files", { glob: "**/*.js" });
const files = Array.isArray(ls.body?.files) ? ls.body.files : Array.isArray(ls.body) ? ls.body : [];
check("list_files", ls.status === 200 && files.length > 0, `files=${files.length} 例=${files.slice(0, 3).join(",")}`);

if (isV3) {
  // ---------- 0.0.3：read_file 默认纯文本 ----------
  const rdDefault = await call("read_file", { path: "package.json" });
  check("read_file 默认回纯文本（text/plain）",
    rdDefault.status === 200 && typeof rdDefault.raw === "string" && rdDefault.ctype.includes("text/plain") && rdDefault.raw.includes('"name"'),
    `ctype=${rdDefault.ctype} rawLen=${rdDefault.raw.length} head=${JSON.stringify(rdDefault.raw.slice(0, 40))}`);

  const rd = await call("read_file", { path: "package.json", format: "json" });
  const rdText = typeof rd.body?.text === "string" ? rd.body.text : "";
  check("read_file format:json 结构", rd.status === 200 && rdText.includes('"name"') &&
    Object.keys(rd.body).sort().join(",") === "end,ok,path,start,text,totalLines",
    `keys=${Object.keys(rd.body || {}).join("|")} len=${rdText.length}`);
  check("read_file json 不含 content", !("content" in (rd.body || {})), `keys=${Object.keys(rd.body || {}).join("|")}`);

  const rdLegacy = await call("read_file", { path: "package.json", legacy: true });
  check("read_file legacy:true 仍带 content 且强制 JSON",
    rdLegacy.body?.content === rdLegacy.body?.text && typeof rdLegacy.body === "object",
    `content===text:${rdLegacy.body?.content === rdLegacy.body?.text}`);

  // ---------- 0.0.3：maxBytes 截断实测 ----------
  const bigName = `scratch-big-${Date.now()}.txt`;
  const bigPath = path.join(ws, bigName);
  const bigText = "A".repeat(65535) + "中文" + "B".repeat(100); // 65641B，切点落在 中的续字节上
  fs.writeFileSync(bigPath, bigText, "utf8");
  const rb = await call("read_file", { path: bigName, format: "json" });
  const rbBytes = Buffer.byteLength(rb.body?.text || "", "utf8");
  check("read_file maxBytes 默认 65536 截断（实测数字）",
    rb.status === 200 && rb.body?.truncated === true && rb.body?.fileBytes === 65641 &&
      rb.body?.bytes === 65535 && rbBytes === 65535 && rb.body?.text === "A".repeat(65535),
    `fileBytes=${rb.body?.fileBytes} bytes=${rb.body?.bytes} 实测=${rbBytes} textLen=${rb.body?.text?.length}`);
  check("read_file 截断不切碎 UTF-8", !String(rb.body?.text || "").includes("\uFFFD"),
    `含替换符=${String(rb.body?.text || "").includes("\uFFFD")}`);

  const rbSmall = await call("read_file", { path: bigName, maxBytes: 1000, format: "json" });
  check("read_file 显式 maxBytes=1000", rbSmall.body?.bytes === 1000 && rbSmall.body?.truncated === true,
    `bytes=${rbSmall.body?.bytes}`);
  try { fs.unlinkSync(bigPath); } catch (e) { /* ignore */ }

  // ---------- 0.0.3：grep 默认 20 条 + 纯文本 ----------
  const gDefault = await call("grep", { pattern: "e", glob: "**/*.js" });
  const gLines = typeof gDefault.body === "string" ? gDefault.body.split("\n").filter((l) => l !== "") : null;
  check("grep 默认回纯文本且 ≤20 行",
    gDefault.status === 200 && typeof gDefault.body === "string" && gDefault.ctype.includes("text/plain") &&
      Array.isArray(gLines) && gLines.length > 0 && gLines.length <= 20 &&
      gLines.every((l) => /^[^:]+:\d+:/.test(l)),
    Array.isArray(gLines) ? `${gLines.length} 行 例=${JSON.stringify(gLines[0])}` : typeof gDefault.body);

  const g1 = await call("grep", { pattern: "e", glob: "**/*.js", format: "json" });
  const first = g1.body?.matches?.[0];
  check("grep 默认结构（三元数组 + maxHits 20）",
    Array.isArray(first) && first.length === 3 && g1.body?.maxHits === 20 &&
      typeof g1.body?.truncated === "boolean" && g1.body?.count === (g1.body?.matches || []).length,
    `count=${g1.body?.count} maxHits=${g1.body?.maxHits} truncated=${g1.body?.truncated} first=${JSON.stringify(first)}`);

  const gCap = await call("grep", { pattern: "e", glob: "**/*.js", maxHits: 2, format: "json" });
  check("grep maxHits 生效", gCap.status === 200 && gCap.body?.maxHits === 2 && (gCap.body?.matches || []).length <= 2,
    `maxHits=${gCap.body?.maxHits} count=${gCap.body?.count}`);

  const gLegacy = await call("grep", { pattern: "e", glob: "**/*.js", legacy: true });
  check("grep legacy:true 回对象数组（默认 200）",
    Array.isArray(gLegacy.body?.matches) && !Array.isArray(gLegacy.body.matches[0]) &&
      gLegacy.body.matches[0].path !== undefined && gLegacy.body.matches.length <= 200,
    `count=${gLegacy.body?.matches?.length}`);

  const gTxt = await call("grep", { pattern: "e", glob: "**/*.js", maxHits: 3, format: "text" });
  const gTxtLines = typeof gTxt.raw === "string" ? gTxt.raw.split("\n").filter((l) => l !== "") : null;
  check("grep format:text（rg 风格）",
    gTxt.status === 200 && !gTxt.raw.startsWith('{"ok"') && Array.isArray(gTxtLines) && gTxtLines.length <= 3 && gTxtLines.every((l) => /^[^:]+:\d+:/.test(l)),
    Array.isArray(gTxtLines) ? `${gTxtLines.length} 行 ${JSON.stringify(gTxtLines[0] || "")}` : typeof gTxt.body);
} else {
  // ---------- 0.0.2 旧契约（保持原有严格断言，不放宽） ----------
  const rd = await call("read_file", { path: "package.json" });
  const rdText = typeof rd.body?.text === "string" ? rd.body.text : typeof rd.body === "string" ? rd.body : "";
  check("read_file", rd.status === 200 && rdText.includes('"name"'), `len=${rdText.length}`);

  const probe = await call("grep", { pattern: "e", glob: "**/*.js", maxHits: 1 });
  const slimNew = !!probe.body && typeof probe.body === "object" && probe.body.maxHits === 1 &&
    Array.isArray(probe.body.matches) && (probe.body.matches.length === 0 || Array.isArray(probe.body.matches[0]));
  if (slimNew) {
    check("read_file 不再重复返回 content", !("content" in rd.body), `keys=${Object.keys(rd.body).join("|")}`);
    const rdLegacy = await call("read_file", { path: "package.json", legacy: true });
    check("read_file legacy:true 仍带 content", rdLegacy.body?.content === rdLegacy.body?.text,
      `content===text:${rdLegacy.body?.content === rdLegacy.body?.text}`);
    const rdTxt = await call("read_file", { path: "README.md", format: "text" });
    check("read_file format=text 回纯文本",
      rdTxt.status === 200 && typeof rdTxt.raw === "string" && !rdTxt.raw.startsWith('{"ok"') && rdTxt.raw.length > 200,
      `rawLen=${rdTxt.raw.length} head=${JSON.stringify(rdTxt.raw.slice(0, 40))}`);
  } else {
    console.log("SKIP  0.0.2 read_file 契约 —— 当前跑的是 0.0.1，重载窗口后再跑一遍");
  }

  const gr = await call("grep", { pattern: "export", glob: "**/*.js" });
  const hits = Array.isArray(gr.body?.matches) ? gr.body.matches : Array.isArray(gr.body) ? gr.body : [];
  check("grep", gr.status === 200 && hits.length > 0, `hits=${hits.length}`);

  if (slimNew) {
    const first = gr.body?.matches?.[0];
    check("grep 默认结构（三元数组 + maxHits 50）",
      Array.isArray(first) && first.length === 3 && gr.body?.maxHits === 50 && typeof gr.body?.truncated === "boolean" && gr.body?.count === hits.length,
      `count=${gr.body?.count} maxHits=${gr.body?.maxHits} truncated=${gr.body?.truncated} first=${JSON.stringify(first)}`);
    const gCap = await call("grep", { pattern: "e", glob: "**/*.js", maxHits: 2 });
    check("grep maxHits 生效", gCap.status === 200 && gCap.body?.maxHits === 2 && Array.isArray(gCap.body?.matches) && gCap.body.matches.length <= 2,
      `maxHits=${gCap.body?.maxHits} count=${gCap.body?.count}`);
    const gTxt = await call("grep", { pattern: "e", glob: "**/*.js", maxHits: 3, format: "text" });
    const gLines = typeof gTxt.raw === "string" ? gTxt.raw.split("\n").filter((l) => l !== "") : null;
    check("grep format=text（rg 风格）",
      gTxt.status === 200 && !gTxt.raw.startsWith('{"ok"') && Array.isArray(gLines) && gLines.length <= 3 && gLines.every((l) => /^[^:]+:\d+:/.test(l)),
      Array.isArray(gLines) ? `${gLines.length} 行 ${JSON.stringify(gLines[0] || "")}` : typeof gTxt.body);
  } else {
    console.log("SKIP  0.0.2 grep 契约 —— 当前跑的是 0.0.1，重载窗口后再跑一遍");
  }
}

// 5) diagnostics
const dg = await call("diagnostics", { path: "extension.js" });
const diags = Array.isArray(dg.body?.diagnostics) ? dg.body.diagnostics : Array.isArray(dg.body) ? dg.body : [];
check("diagnostics", dg.status === 200, `count=${diags.length}`);

// 6) apply_patch（先造一个临时文件）
const scratchName = `scratch-mcp-${Date.now()}.txt`;
const scratch = path.join(ws, scratchName);
fs.writeFileSync(scratch, "HELLO-OLD-WORLD\n", "utf8");
const ap = await call("apply_patch", { path: scratchName, start: 0, end: 5, text: "HELLO-NEW" });
const after = fs.readFileSync(scratch, "utf8");
check("apply_patch", ap.status === 200 && after.startsWith("HELLO-NEW"), `body=${JSON.stringify(ap.body).slice(0, 80)} file=${JSON.stringify(after)}`);
try { fs.unlinkSync(scratch); } catch (e) { /* ignore */ }

// 7) 越界路径必须被拒
const esc = await call("read_file", { path: "../../../../Windows/win.ini" });
check("path traversal rejected", esc.status >= 400 || esc.body?.ok === false, `${esc.status} ${JSON.stringify(esc.body).slice(0, 100)}`);

// 8) 错 token 必须 401
const bad = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-token": "wrong" }, body: JSON.stringify({ tool: "ping" }) });
check("bad token -> 401", bad.status === 401, `status=${bad.status}`);

// 9) 审计日志
const logPath = path.join(ws, ".vscode-mcp.log");
const logText = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8").trim() : "";
const logLines = logText ? logText.split("\n") : [];
check("audit log", logLines.length >= 3, logLines.length >= 3 ? `${logLines.length} 行` : "缺失或行数不足");

if (isV3) {
  const parsed = logLines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const apLine = [...parsed].reverse().find((l) => l.tool === "apply_patch");
  const dgLine = [...parsed].reverse().find((l) => l.tool === "diagnostics" && l.loc);
  const rdLine = [...parsed].reverse().find((l) => l.tool === "read_file");
  check("审计 apply_patch 带 loc 指向位置",
    !!apLine?.loc && apLine.loc.target === scratchName && apLine.loc.rangeStart === 0 && apLine.loc.rangeEnd === 5 && apLine.loc.insertedLen === 9,
    JSON.stringify(apLine));
  check("审计 diagnostics 带 loc{target,count}",
    !!dgLine && dgLine.loc.target === "extension.js" && typeof dgLine.loc.count === "number",
    JSON.stringify(dgLine?.loc));
  check("审计 read_file 不记 loc", !!rdLine && !("loc" in rdLine), `keys=${Object.keys(rdLine || {}).join("|")}`);
}

// 10) 0.1.0：选区闭环 + grep 落盘（对真窗口里的真编辑器跑）
if (isV4) {
  const stamp = Date.now();
  const selName = `scratch-sel-${stamp}.txt`;
  const emptyName = `scratch-sel-empty-${stamp}.txt`;
  const selPath = path.join(ws, selName);
  const emptyPath = path.join(ws, emptyName);
  const INS = "NEW1\nNEW2";
  fs.writeFileSync(selPath, "AAA\nBBB\nCCC\nDDD\n", "utf8");
  fs.writeFileSync(emptyPath, "AAA\n\nCCC\n", "utf8");

  const ss = await call("set_selection", { path: selName, startLine: 2, endLine: 3 });
  check("set_selection 设置选区（1-based，含端点）",
    ss.status === 200 && ss.body?.ok === true && ss.body?.path === selName &&
      Object.keys(ss.body || {}).sort().join(",") === "ok,path,range" &&
      ss.body?.range?.startLine === 2 && ss.body?.range?.endLine === 3,
    `body=${JSON.stringify(ss.body)}`);

  const rs = await call("read_file", { fromSelection: true, format: "json" });
  const rsTxt = await call("read_file", { fromSelection: true });
  check("read_file fromSelection 读选区（1-based 行号 + languageId）",
    rs.status === 200 && rs.body?.ok === true && rs.body?.text === "BBB\nCCC" &&
      rs.body?.path === selName && typeof rs.body?.languageId === "string" && rs.body.languageId !== "" &&
      rs.body?.range?.startLine === 2 && rs.body?.range?.endLine === 3 &&
      rs.body?.range?.startChar === 0 && rs.body?.range?.endChar === 3 &&
      rsTxt.raw === "BBB\nCCC",
    `body=${JSON.stringify(rs.body)} text出口=${JSON.stringify(rsTxt.raw)}`);

  const apSel = await call("apply_patch", { fromSelection: true, text: INS });
  const selAfter = fs.readFileSync(selPath, "utf8");
  check("apply_patch fromSelection 替换选区并落盘",
    apSel.status === 200 && apSel.body?.ok === true &&
      Object.keys(apSel.body || {}).sort().join(",") === "changed,ok" &&
      apSel.body?.changed?.target === selName && apSel.body?.changed?.rangeStart === 2 &&
      apSel.body?.changed?.rangeEnd === 3 && apSel.body?.changed?.insertedLen === INS.length &&
      selAfter === "AAA\n" + INS + "\nDDD\n",
    `changed=${JSON.stringify(apSel.body?.changed)} 文件=${JSON.stringify(selAfter)}`);

  await call("set_selection", { path: emptyName, startLine: 2, endLine: 2 });
  const nsRead = await call("read_file", { fromSelection: true });
  const nsPatch = await call("apply_patch", { fromSelection: true, text: "X" });
  check("fromSelection 无选区 → 400 no_selection",
    nsRead.status === 400 && nsRead.body?.error === "no_selection" &&
      nsPatch.status === 400 && nsPatch.body?.error === "no_selection",
    `read=${nsRead.status}/${nsRead.body?.error} patch=${nsPatch.status}/${nsPatch.body?.error}`);

  const gLegacy = await call("grep", { pattern: "const", glob: "**/*.js", legacy: true });
  const gFile = await call("grep", { pattern: "const", glob: "**/*.js", toFile: true });
  const gRel = String(gFile.body?.file || "");
  const gAbs = path.join(ws, gRel.split("/").join(path.sep));
  let gJson = null;
  try { gJson = JSON.parse(fs.readFileSync(gAbs, "utf8")); } catch { gJson = null; }
  const giPath = path.join(ws, ".gitignore");
  const gi = fs.existsSync(giPath) ? fs.readFileSync(giPath, "utf8") : "";
  check("grep toFile 完整命中落盘、响应显著变小",
    gFile.status === 200 && gFile.body?.ok === true &&
      /^\.vscode-mcp-grep\/\d{8}-\d{6}\.json$/.test(gRel) &&
      gFile.body?.count > 0 && !!gJson && gJson.count === gFile.body.count &&
      Array.isArray(gJson.matches) && gJson.matches.length === gFile.body.count &&
      Array.isArray(gFile.body?.top) && gFile.body.top.length === Math.min(5, gFile.body.count) &&
      gFile.raw.length < gLegacy.raw.length * 0.1 && gi.includes(".vscode-mcp-grep/"),
    `file=${gRel} count=${gFile.body?.count} 响应 ${gFile.raw.length}B vs legacy ${gLegacy.raw.length}B ` +
      `落盘=${gJson?.count} top=${gFile.body?.top?.length}`);

  const gTop2 = await call("grep", { pattern: "const", glob: "**/*.js", toFile: true, top: 2 });
  check("grep toFile 的 top 生效（默认 5，可指定）",
    Array.isArray(gTop2.body?.top) && gTop2.body.top.length === Math.min(2, gTop2.body?.count || 0) &&
      typeof gTop2.body?.top?.[0]?.[0] === "string" && typeof gTop2.body.top[0][1] === "number",
    `top:2 -> ${gTop2.body?.top?.length} 条 首条=${JSON.stringify(gTop2.body?.top?.[0])}`);

  try { fs.unlinkSync(selPath); fs.unlinkSync(emptyPath); } catch (e) { /* ignore */ }
}

// 10) 0.2.0：dryRun（只看不改）/ fromGrep（回读命中行）/ log:true（留痕）/ flush 脚本
if (isV5) {
  const stamp = Date.now();
  const token = `DRYTOKEN_${stamp}`;
  const lenName = `scratch-020-${stamp}.txt`;
  const lenPath = path.join(ws, lenName);
  const rows = Array.from({ length: 12 }, (_, i) => `row ${i + 1} ${i === 6 ? token : "plain"} filler`);
  fs.writeFileSync(lenPath, rows.join("\n") + "\n", "utf8");

  // (1) dryRun 不落盘
  const beforeDry = fs.readFileSync(lenPath, "utf8");
  const dry = await call("apply_patch", { path: lenName, start: 0, end: 3, text: "ROW", dryRun: true });
  const afterDry = fs.readFileSync(lenPath, "utf8");
  check("dryRun:true 不落盘",
    dry.status === 200 && dry.body?.ok === true && dry.body?.dryRun === true &&
      !("changed" in (dry.body || {})) && afterDry === beforeDry,
    `status=${dry.status} dryRun=${dry.body?.dryRun} keys=${Object.keys(dry.body || {}).join("|")} 文件未变=${afterDry === beforeDry}`);

  // (2) dryRun 回 old/new/range/delta
  const ndKeys = Object.keys(dry.body?.wouldChange || {}).sort().join(",");
  const dry2 = await call("apply_patch", { path: lenName, start: 0, end: 3, text: "ROWROW", dryRun: true });
  check("dryRun 返回 old/new/range/delta",
    ndKeys === "delta,new,old,path,range" &&
      dry.body?.wouldChange?.path === lenName &&
      dry.body?.wouldChange?.range?.startLine === 1 && dry.body?.wouldChange?.range?.endLine === 1 &&
      dry.body?.wouldChange?.old === "row" && dry.body?.wouldChange?.new === "ROW" &&
      dry.body?.wouldChange?.delta === 0 && dry2.body?.wouldChange?.delta === 3,
    `keys=${ndKeys} old=${JSON.stringify(dry.body?.wouldChange?.old)} new=${JSON.stringify(dry.body?.wouldChange?.new)} ` +
      `range=${JSON.stringify(dry.body?.wouldChange?.range)} delta=${dry.body?.wouldChange?.delta}/${dry2.body?.wouldChange?.delta}`);

  // (3) fromGrep 回读命中行（只读那几行，不整文件）
  const gdump = await call("grep", { pattern: token, glob: `**/${lenName}`, toFile: true });
  const gfRel = String(gdump.body?.file || "");
  const fg = await call("read_file", { fromGrep: { file: gfRel, line: 1, context: 2 }, format: "json" });
  const fgTxt = await call("read_file", { fromGrep: { file: gfRel, line: 1, context: 2 } });
  const expectWin = rows.slice(4, 9).join("\n"); // token 在第 7 行 → 第 5–9 行
  check("fromGrep 命中回读（±context，默认 text 出口）",
    fg.status === 200 && fg.body?.ok === true && fg.body?.path === lenName && fg.body?.line === 7 &&
      fg.body?.range?.startLine === 5 && fg.body?.range?.endLine === 9 &&
      fg.body?.text === expectWin && fgTxt.raw === expectWin &&
      Object.keys(fg.body || {}).sort().join(",") === "line,ok,path,range,text",
    `file=${gfRel} line=${fg.body?.line} range=${JSON.stringify(fg.body?.range)} textMatch=${fg.body?.text === expectWin} text出口=${fgTxt.raw === expectWin}`);

  // (4) fromGrep 越界一律 bad_grep_file
  const fgOut = await call("read_file", { fromGrep: { file: lenName, line: 1 } });
  const fgIdx = await call("read_file", { fromGrep: { file: gfRel, line: 0 } });
  const fgMiss = await call("read_file", { fromGrep: { file: ".vscode-mcp-grep/29991231-235959.json", line: 1 } });
  const fgBig = await call("read_file", { fromGrep: { file: gfRel, line: 99 } });
  check("fromGrep 越界/不存在 → 400 bad_grep_file",
    [fgOut, fgIdx, fgMiss, fgBig].every((r) => r.status === 400 && r.body?.error === "bad_grep_file"),
    `非grep目录=${fgOut.status}/${fgOut.body?.error} idx0=${fgIdx.status}/${fgIdx.body?.error} ` +
      `缺失=${fgMiss.status}/${fgMiss.body?.error} idx99=${fgBig.status}/${fgBig.body?.error}`);

  // (5) log:true → .vscode-mcp-eng-log.jsonl（跑完把该文件恢复原状）
  const engAbs = path.join(ws, ".vscode-mcp-eng-log.jsonl");
  const engBefore = fs.existsSync(engAbs) ? fs.readFileSync(engAbs, "utf8") : null;
  const lp = await call("apply_patch", { path: lenName, start: 0, end: 3, text: "ROW", log: true });
  const ld = await call("apply_patch", { path: lenName, start: 0, end: 3, text: "ROW", dryRun: true, log: true });
  const lg = await call("diagnostics", { path: lenName, log: true });
  const engAfter = fs.existsSync(engAbs) ? fs.readFileSync(engAbs, "utf8") : "";
  const addedRaw = (engBefore ? engAfter.slice(engBefore.length) : engAfter).trim();
  const added = addedRaw === "" ? [] : addedRaw.split("\n").map((l) => JSON.parse(l));
  const entP = added.find((e) => e.type === "patch" && !String(e.summary).includes("dryRun"));
  const entD = added.find((e) => e.type === "patch" && String(e.summary).includes("dryRun"));
  const entG = added.find((e) => e.type === "diag");
  const lenLines = fs.readFileSync(lenPath, "utf8").split(/\r\n|\r|\n/).length; // 与扩展的 lineCountOf 同一口径
  check("log:true 写 .vscode-mcp-eng-log.jsonl（patch/diag + refs + project）",
    lp.status === 200 && ld.status === 200 && lg.status === 200 && added.length === 3 &&
      added.every((e) => Object.keys(e).sort().join(",") === "project,refs,summary,ts,type") &&
      !!entP && entP.refs === `${lenName}:1-1` && entP.project === path.basename(ws) &&
      !!entD && String(entD.summary).includes("dryRun") &&
      !!entG && entG.refs === `${lenName}:1-${lenLines}`,
    `新增=${added.length} 行 patch=${JSON.stringify(entP)} diag=${JSON.stringify(entG)}`);
  if (engBefore === null) { try { fs.unlinkSync(engAbs); } catch (e) { /* ignore */ } }
  else { fs.writeFileSync(engAbs, engBefore, "utf8"); }

  // (6) flush-eng-log.mjs 存在且可解析
  const repoDir = path.dirname(fileURLToPath(import.meta.url));
  const flushPath = path.join(repoDir, "flush-eng-log.mjs");
  const flushExists = fs.existsSync(flushPath);
  let flushStatus = -1;
  if (flushExists) {
    const env = { ...process.env };
    const cmd = process.execPath || "node";
    if (/electron/i.test(path.basename(cmd))) env.ELECTRON_RUN_AS_NODE = "1";
    flushStatus = spawnSync(cmd, ["--check", flushPath], { env, encoding: "utf8" }).status;
  }
  const flushSrc = flushExists ? fs.readFileSync(flushPath, "utf8") : "";
  check("flush-eng-log.mjs 存在且可解析",
    flushExists && flushStatus === 0 && flushSrc.includes(".vscode-mcp-eng-log.done.jsonl") &&
      flushSrc.includes("工程日志") && flushSrc.includes("append"),
    `${flushPath} exists=${flushExists} node--check=${flushStatus}`);

  try { fs.unlinkSync(lenPath); } catch (e) { /* ignore */ }
}

// ==========================================================================
// 0.3.0：多根 roots / 跳过无效根 / root 参数 / fromGrep lines 批量 /
//        stats 账本 + budget + reset / open_diff
// ==========================================================================
if (isV6) {
  const wsBase = path.basename(ws);
  const probeRel = "zz-mcp-030-probe.txt";
  const probeAbs = path.join(ws, probeRel);
  fs.writeFileSync(probeAbs, ["NEEDLE030 a", "b", "NEEDLE030 c", "d", "NEEDLE030 e", ""].join("\n"), "utf8");

  // (1) roots：无效根也列出来（exists:false / port:0）
  const rt = await call("roots");
  const rtRoots = Array.isArray(rt.body?.roots) ? rt.body.roots : [];
  const rtReal = rtRoots.filter((r) => r.exists === true);
  const rtGhost = rtRoots.filter((r) => r.exists === false);
  check("roots 返回多根（无效根在列 exists:false/port:0，有效根带 port）",
    rt.status === 200 && rt.body?.ok === true && rtRoots.length >= 1 &&
      rtReal.some((r) => String(r.path).toLowerCase() === ws.toLowerCase() && r.port === cfg.port) &&
      rtGhost.every((r) => r.port === 0 && typeof r.name === "string" && String(r.path).length > 0) === true,
    `roots=${JSON.stringify(rtRoots)}`);

  // (2) 跳过无效根：服务在跑；只有存在的根落了 .vscode-mcp.json
  const realCfg = rtReal.map((r) => ({ path: r.path, hasCfg: fs.existsSync(path.join(r.path, ".vscode-mcp.json")) }));
  const ghostNoCfg = rtGhost.every((r) => fs.existsSync(path.join(r.path, ".vscode-mcp.json")) === false);
  check("跳过不存在的根（服务仍在跑；只为存在的根写状态文件）",
    ping.status === 200 && ping.body?.ok === true && rtReal.length >= 1 &&
      realCfg.every((s) => s.hasCfg) && ghostNoCfg,
    `有效根=${JSON.stringify(realCfg)} 无效根无状态文件=${ghostNoCfg}`);

  // (3) root 参数：按根名 / 按路径命中；未知根与「已失效的根」→ 400 bad_root
  const rootRel = ".vscode-mcp.json";
  const byName = await call("read_file", { path: rootRel, root: wsBase, format: "json" });
  const byPath = await call("read_file", { path: rootRel, root: ws, format: "json" });
  const badRoot = await call("read_file", { path: rootRel, root: "__no_such_root__" });
  const ghostName = rtGhost.length > 0 ? rtGhost[0].name : "__no_such_root__";
  const ghostByRoot = await call("read_file", { path: rootRel, root: ghostName });
  check("root 参数命中（按根名/按路径；未知根、已失效的根 → 400 bad_root）",
    byName.status === 200 && byName.body?.ok === true &&
      byPath.status === 200 && byPath.body?.ok === true &&
      badRoot.status === 400 && badRoot.body?.error === "bad_root" &&
      ghostByRoot.status === 400 && ghostByRoot.body?.error === "bad_root",
    `按名=${byName.status} 按路径=${byPath.status} 未知根=${badRoot.status}/${badRoot.body?.error} ` +
      `失效根(${ghostName})=${ghostByRoot.status}/${ghostByRoot.body?.error}`);

  // (4) fromGrep lines 批量：一次回多条命中
  const g030 = await call("grep", { pattern: "NEEDLE030", glob: `**/${probeRel}`, toFile: true });
  const dumpRel = String(g030.body?.file || "");
  const fg030 = await call("read_file", { fromGrep: { file: dumpRel, lines: [1, 3], context: 1 } });
  const hits030 = Array.isArray(fg030.body?.hits) ? fg030.body.hits : [];
  check("read_file fromGrep lines 批量回读（一次 2 条，各自 ± context）",
    fg030.status === 200 && fg030.body?.ok === true && hits030.length === 2 &&
      hits030.every((h) => h.path === probeRel && typeof h.line === "number" && h.range &&
        h.range.startLine <= h.line && h.range.endLine >= h.line) &&
      hits030[1].line > hits030[0].line,
    `dump=${dumpRel} hits=${JSON.stringify(hits030.map((h) => [h.line, h.range?.startLine, h.range?.endLine]))}`);

  // (5) stats 计数（stats 自身不计账）
  const s1 = await call("stats");
  const s1Keys = Object.keys(s1.body?.byTool || {});
  check("stats 账本累计（calls/bytesIn/bytesOut/estTokens/byTool/since）",
    s1.status === 200 && s1.body?.ok === true && s1.body?.calls >= 5 &&
      s1.body?.bytesIn > 0 && s1.body?.bytesOut > 0 && s1.body?.estTokens > 0 &&
      s1Keys.includes("roots") && s1Keys.includes("read_file") && !s1Keys.includes("stats") &&
      typeof s1.body?.since === "string" && s1.body.since.includes("T"),
    `calls=${s1.body?.calls} in=${s1.body?.bytesIn} out=${s1.body?.bytesOut} tok=${s1.body?.estTokens} byTool=${s1Keys.join("|")}`);

  // (6) budget：超阈值 → warn + over；未超 → 不带
  const sOver = await call("stats", { budget: 1 });
  const sUnder = await call("stats", { budget: 999999999 });
  check("stats budget 超阈值 → warn:budget_exceeded + over（未超则不带）",
    sOver.status === 200 && sOver.body?.budget === 1 && sOver.body?.warn === "budget_exceeded" &&
      sOver.body?.over === (sOver.body?.estTokens - 1) && sOver.body?.over > 0 &&
      sUnder.body?.warn === undefined && sUnder.body?.over === undefined,
    `estTokens=${sOver.body?.estTokens} over=${sOver.body?.over} 未超=${JSON.stringify({ warn: sUnder.body?.warn })}`);

  // (7) open_diff：原文件 vs 替换后虚拟文档，文件不被改动
  const probeBefore = fs.readFileSync(probeAbs, "utf8");
  const od = await call("open_diff", { path: probeRel, start: 0, end: 9, text: "PATCHED0000" });
  const probeAfter = fs.readFileSync(probeAbs, "utf8");
  check("open_diff 返回 ok（不落盘、文件不变）",
    od.status === 200 && od.body?.ok === true && od.body?.opened === true &&
      od.body?.path === probeRel && od.body?.range?.startLine === 1 &&
      probeAfter === probeBefore && probeAfter.startsWith("NEEDLE030"),
    `status=${od.status} body=${JSON.stringify(od.body)} 文件未变=${probeAfter === probeBefore}`);

  // (8) reset：清零并保持为 0（stats 不计账）
  const sReset = await call("stats", { reset: true });
  const sAfter = await call("stats");
  check("stats reset:true 清零（calls/bytes/estTokens/byTool 归零）",
    sReset.status === 200 && sReset.body?.calls === 0 && sReset.body?.bytesIn === 0 &&
      sReset.body?.bytesOut === 0 && sReset.body?.estTokens === 0 &&
      Object.keys(sReset.body?.byTool || {}).length === 0 && sAfter.body?.calls === 0,
    "reset=" + JSON.stringify({
      calls: sReset.body?.calls, bytesIn: sReset.body?.bytesIn,
      estTokens: sReset.body?.estTokens, byTool: sReset.body?.byTool
    }) + " 之后calls=" + sAfter.body?.calls);

  try { fs.unlinkSync(probeAbs); } catch (e) { /* ignore */ }
  if (dumpRel !== "") { try { fs.unlinkSync(path.join(ws, dumpRel)); } catch (e) { /* ignore */ } }
}

// ==========================================================================
// 0.4.0：多区间原子替换 / 只定位文件 / 账本落盘（6 条，旧断言一条未放宽）
// ==========================================================================
if (isV7) {
  const v4MultiRel = "zz-mcp-040-multi.txt";
  const v4MultiAbs = path.join(ws, v4MultiRel);
  fs.writeFileSync(v4MultiAbs, ["alpha = 1", "beta = 2", "gamma = 3", "delta = 4", "epsilon = 5"].join("\n") + "\n", "utf8");
  const v4Src = fs.readFileSync(v4MultiAbs, "utf8");
  const v4Pick = (needle) => {
    const cur = fs.readFileSync(v4MultiAbs, "utf8");
    const at = cur.indexOf(needle);
    return { start: at, end: at + needle.length };
  };

  // (1) 多区间：一次改 3 处 + 原子性（任一条越界 → 400 bad_edits，整批不改）
  const v4Ok = await call("apply_patch", {
    path: v4MultiRel,
    edits: [
      Object.assign(v4Pick("alpha = 1"), { text: "alpha = 100" }),
      Object.assign(v4Pick("gamma = 3"), { text: "gamma = 300" }),
      Object.assign(v4Pick("epsilon = 5"), { text: "epsilon = 500" })
    ]
  });
  const v4After = fs.readFileSync(v4MultiAbs, "utf8");
  const v4Want = v4Src
    .replace("alpha = 1", "alpha = 100")
    .replace("gamma = 3", "gamma = 300")
    .replace("epsilon = 5", "epsilon = 500");
  const v4BeforeBad = fs.readFileSync(v4MultiAbs, "utf8");
  const v4Bad = await call("apply_patch", {
    path: v4MultiRel,
    edits: [Object.assign(v4Pick("alpha = 100"), { text: "alpha = 111" }), { start: 0, end: 999999, text: "X" }]
  });
  const v4AfterBad = fs.readFileSync(v4MultiAbs, "utf8");
  check("apply_patch edits 一次改 3 处且原子（一个 WorkspaceEdit；越界 → 400 bad_edits 且整批不改）",
    v4Ok.status === 200 && v4Ok.body?.ok === true && v4Ok.body?.count === 3 &&
      Array.isArray(v4Ok.body?.changed) && v4Ok.body.changed.length === 3 && v4Ok.body?.saved === true &&
      v4Ok.body?.delta === 6 && v4After === v4Want &&
      v4Bad.status === 400 && v4Bad.body?.error === "bad_edits" &&
      Array.isArray(v4Bad.body?.conflicts) &&
      v4Bad.body.conflicts.some((c) => c.index === 1 && c.reason === "out_of_bounds") &&
      v4AfterBad === v4BeforeBad,
    `3处=${v4Ok.status}/${v4Ok.body?.count} delta=${v4Ok.body?.delta} 内容对=${v4After === v4Want} ` +
      `越界=${v4Bad.status}/${v4Bad.body?.error} conflicts=${JSON.stringify(v4Bad.body?.conflicts)} ` +
      `整批未改=${v4AfterBad === v4BeforeBad}`);

  // (2) 重叠：400 bad_edits + conflicts 两项 overlap
  const v4Ov = await call("apply_patch", {
    path: v4MultiRel,
    edits: [{ start: 0, end: 5, text: "A" }, { start: 3, end: 8, text: "B" }]
  });
  check("apply_patch edits 区间重叠 → 400 bad_edits（conflicts 两项 overlap，文件不改）",
    v4Ov.status === 400 && v4Ov.body?.error === "bad_edits" &&
      Array.isArray(v4Ov.body?.conflicts) && v4Ov.body.conflicts.length === 2 &&
      v4Ov.body.conflicts.every((c) => c.reason === "overlap") &&
      v4Ov.body.conflicts.map((c) => c.index).sort().join(",") === "0,1" &&
      fs.readFileSync(v4MultiAbs, "utf8") === v4Want,
    `status=${v4Ov.status} error=${v4Ov.body?.error} conflicts=${JSON.stringify(v4Ov.body?.conflicts)}`);

  // (3) dryRun：wouldChange 数组（index/start/end/old/new/delta），不落盘
  const v4Dry = await call("apply_patch", {
    path: v4MultiRel,
    edits: [
      Object.assign(v4Pick("alpha = 100"), { text: "alpha = ONE" }),
      Object.assign(v4Pick("delta = 4"), { text: "delta = FOUR" })
    ],
    dryRun: true
  });
  const v4Would = v4Dry.body?.wouldChange;
  check("apply_patch edits dryRun 回 wouldChange 数组（index/start/end/old/new/delta，文件不改）",
    v4Dry.status === 200 && v4Dry.body?.dryRun === true && Array.isArray(v4Would) && v4Would.length === 2 &&
      Object.keys(v4Would[0]).sort().join(",") === "delta,end,index,new,old,start" &&
      v4Would[0].index === 0 && v4Would[0].old === "alpha = 100" && v4Would[0].new === "alpha = ONE" &&
      v4Would[0].delta === ("alpha = ONE".length - "alpha = 100".length) &&
      v4Would[1].index === 1 && v4Would[1].old === "delta = 4" &&
      fs.readFileSync(v4MultiAbs, "utf8") === v4Want,
    `status=${v4Dry.status} wouldChange=${JSON.stringify(v4Would)}`);

  // (4) filesOnly：只定位文件，不回行内容
  const v4HitsRel = "zz-mcp-040-hits.txt";
  fs.writeFileSync(path.join(ws, v4HitsRel), Array.from({ length: 40 }, (_, i) => `ZZNEEDLE040 ${i + 1}`).join("\n") + "\n", "utf8");
  const v4Fo = await call("grep", { pattern: "ZZNEEDLE040", glob: "**/" + v4HitsRel, filesOnly: true });
  const v4FoFiles = Array.isArray(v4Fo.body?.files) ? v4Fo.body.files : [];
  check("grep filesOnly 只回文件摘要（{ok,count,files:[{path,count}],hitCount}，不含行内容）",
    v4Fo.status === 200 && v4Fo.body?.ok === true && v4Fo.body?.count === 1 &&
      v4FoFiles.length === 1 && v4FoFiles[0].path === v4HitsRel && v4FoFiles[0].count === 40 &&
      Object.keys(v4FoFiles[0]).sort().join(",") === "count,path" &&
      v4Fo.body?.hitCount === 40 && v4Fo.body?.matches === undefined && v4Fo.body?.top === undefined &&
      v4Fo.raw.indexOf("ZZNEEDLE040 1") === -1,
    `status=${v4Fo.status} body=${JSON.stringify(v4Fo.body)} 无行内容=${v4Fo.raw.indexOf("ZZNEEDLE040 1") === -1}`);

  // (5) perFile：单文件只留 N 条，其他文件照常扫
  const v4A = "zz-mcp-040-pf-a.txt";
  const v4B = "zz-mcp-040-pf-b.txt";
  for (const f of [v4A, v4B]) {
    fs.writeFileSync(path.join(ws, f), Array.from({ length: 4 }, (_, i) => `ZZPF040 ${i + 1}`).join("\n") + "\n", "utf8");
  }
  const v4Pf = await call("grep", { pattern: "ZZPF040", glob: "**/zz-mcp-040-pf-*.txt", perFile: 2, filesOnly: true });
  const v4PfJson = await call("grep", { pattern: "ZZPF040", glob: "**/zz-mcp-040-pf-*.txt", perFile: 2, format: "json" });
  const v4PfMatches = Array.isArray(v4PfJson.body?.matches) ? v4PfJson.body.matches : [];
  check("grep perFile 单文件只留 N 条（每文件各 2 条，其他文件照常扫）",
    v4Pf.status === 200 && v4Pf.body?.count === 2 && v4Pf.body?.hitCount === 4 &&
      v4Pf.body?.perFile === 2 && v4Pf.body?.trimmed === true &&
      Array.isArray(v4Pf.body.files) && v4Pf.body.files.every((f) => f.count === 2) &&
      v4PfJson.status === 200 && v4PfJson.body?.count === 4 && v4PfMatches.length === 4 &&
      v4PfMatches.filter((m) => m[0] === v4A).length === 2 &&
      v4PfMatches.filter((m) => m[0] === v4B).length === 2,
    `filesOnly=${JSON.stringify(v4Pf.body)} json.count=${v4PfJson.body?.count} matches=${JSON.stringify(v4PfMatches)}`);

  // (6) stats 落盘：一天一行、同日覆盖；report:day 合并内存+文件；reset 先写盘再归零
  const v4Today = (() => {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
  })();
  const v4StatsFile = path.join(ws, ".vscode-mcp-stats.jsonl");
  const v4DayLines = () => (fs.existsSync(v4StatsFile)
    ? fs.readFileSync(v4StatsFile, "utf8").split(/\r\n|\r|\n/).filter((l) => l.trim() !== "")
    : []);
  const v4Day1 = await call("stats", { report: "day" });
  const v4Lines1 = v4DayLines();
  await call("ping");
  await call("ping");
  const v4Day2 = await call("stats", { report: "day" });
  const v4Lines2 = v4DayLines();
  const v4Row2 = v4Lines2.length === 1 ? JSON.parse(v4Lines2[0]) : {};
  const v4Reset = await call("stats", { reset: true });
  const v4Day3 = await call("stats", { report: "day" });
  const v4Lines3 = v4DayLines();
  const v4Row3 = v4Lines3.length === 1 ? JSON.parse(v4Lines3[0]) : {};
  check("stats 落盘一天一行（同日覆盖不重复；report:day 合并内存+文件；reset 先写盘再归零）",
    v4Day1.status === 200 && v4Day1.body?.report === "day" && v4Day1.body?.date === v4Today &&
      v4Lines1.length === 1 && JSON.parse(v4Lines1[0]).date === v4Today &&
      v4Lines2.length === 1 &&
      Object.keys(v4Row2).sort().join(",") === "byTool,bytesIn,bytesOut,calls,date,estTokens" &&
      v4Row2.calls === v4Day2.body?.calls && v4Row2.calls > v4Day1.body?.calls &&
      v4Reset.status === 200 && v4Reset.body?.calls === 0 && Object.keys(v4Reset.body?.byTool || {}).length === 0 &&
      v4Lines3.length === 1 && v4Row3.calls === v4Day3.body?.calls && v4Day3.body?.calls > 0 &&
      v4Day3.body?.session?.calls === 0,
    `day1=${v4Day1.body?.calls} day2=${v4Day2.body?.calls} 行数=${v4Lines2.length} row2.calls=${v4Row2.calls} ` +
      `resetCalls=${v4Reset.body?.calls} day3=${v4Day3.body?.calls} 行数3=${v4Lines3.length} ` +
      `session=${JSON.stringify(v4Day3.body?.session)}`);

  // 0.4.0 字节对比：一次改 3 处 vs 单区间改 3 次；只定位 vs 回行内容
  const v4MeasureRel = "zz-mcp-040-measure.txt";
  const v4MeasureAbs = path.join(ws, v4MeasureRel);
  const v4Body = () => Array.from({ length: 60 }, (_, i) => `k${i + 1} = ${i * 11}`).join("\n") + "\n";
  const v4Byte = (r) => Buffer.byteLength(r.raw, "utf8");
  const v4Needles = ["k3 = 22", "k20 = 209", "k51 = 550"];
  fs.writeFileSync(v4MeasureAbs, v4Body(), "utf8");
  let v4SingleSum = 0;
  for (const needle of v4Needles) {
    const cur = fs.readFileSync(v4MeasureAbs, "utf8");
    const at = cur.indexOf(needle);
    const r = await call("apply_patch", { path: v4MeasureRel, start: at, end: at + needle.length, text: needle + " // tuned" });
    v4SingleSum += v4Byte(r);
  }
  fs.writeFileSync(v4MeasureAbs, v4Body(), "utf8");
  const v4mSrc2 = fs.readFileSync(v4MeasureAbs, "utf8");
  const v4MultiOne = await call("apply_patch", {
    path: v4MeasureRel,
    edits: v4Needles.map((needle) => {
      const at = v4mSrc2.indexOf(needle);
      return { start: at, end: at + needle.length, text: needle + " // tuned" };
    })
  });
  const v4MultiBytes = v4Byte(v4MultiOne);
  console.log(`  [0.4.0] 改 3 处：单区间 3 次 ${v4SingleSum}B  ->  edits 一次 ${v4MultiBytes}B` +
    `（省 ${(100 * (1 - v4MultiBytes / v4SingleSum)).toFixed(1)}%；请求次数 3 -> 1）`);
  const v4FullHits = await call("grep", { pattern: "ZZNEEDLE040", glob: "**/" + v4HitsRel, maxHits: 500 });
  const v4Only = await call("grep", { pattern: "ZZNEEDLE040", glob: "**/" + v4HitsRel, filesOnly: true });
  console.log(`  [0.4.0] 只定位：回行内容 ${v4Byte(v4FullHits)}B  ->  filesOnly ${v4Byte(v4Only)}B` +
    `（省 ${(100 * (1 - v4Byte(v4Only) / v4Byte(v4FullHits))).toFixed(1)}%）`);

  for (const f of [v4MultiRel, v4HitsRel, v4A, v4B, v4MeasureRel]) {
    try { fs.unlinkSync(path.join(ws, f)); } catch (e) { /* ignore */ }
  }
}

const pass = results.filter((r) => r.pass).length;
console.log(`\n=== ${pass}/${results.length} passed (service version ${VERSION}) ===`);
fs.writeFileSync(path.join(ws, "mcp-test-result.json"), JSON.stringify({ at: new Date().toISOString(), version: VERSION, pass, total: results.length, results }, null, 1), "utf8");
process.exit(pass === results.length ? 0 : 1);
