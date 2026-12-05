// test-slim.mjs — 0.0.3「默认纯文本 + 字节硬上限」与 0.1.0「选区闭环 + grep 落盘」契约的离线自测
//                   （不需要 VS Code，不需要重载窗口）；0.0.3 的断言一条未放宽，只在末尾追加 6 条。
// 0.4.0：再追加 6 条（多区间原子性 / 重叠报错 / dryRun 数组 / filesOnly / perFile / stats 落盘），
//        旧断言只把版本字面量从 0.3.0 改成 0.4.0，其余一条未放宽。
// 用法: node test-slim.mjs [要测的 extension.js 路径，默认仓库里的那份]
// 也可以指向已安装的副本，用来验证「装上去的那份」是不是新契约。
//
// 做法：把 extension.js 复制到临时目录，用最小 vscode stub 顶替 require('vscode')，
// 真跑 activate() 起 HTTP 服务，然后按新契约逐条打 POST /call。
// 被测文件与仓库里的 extension.js 逐字节相同（先比对 sha256）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const SRC = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(path.dirname(fileURLToPath(import.meta.url)), "extension.js");
const sha = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vscode-mcp-slim-"));
const tmpWs = path.join(tmp, "ws");
fs.mkdirSync(tmpWs, { recursive: true });
fs.mkdirSync(path.join(tmp, "node_modules", "vscode"), { recursive: true });

// ---- 被测代码：逐字节复制 ----
fs.copyFileSync(SRC, path.join(tmp, "extension.js"));
if (sha(SRC) !== sha(path.join(tmp, "extension.js"))) {
  console.error("[FAIL] 复制后哈希不一致");
  process.exit(2);
}

// ---- 测试工作区内容 ----
const sampleJs = fs.readFileSync(SRC, "utf8"); // 约 20KB 的真实文件，用来量 read_file 的 key 开销
fs.writeFileSync(path.join(tmpWs, "sample.js"), sampleJs, "utf8");
fs.writeFileSync(path.join(tmpWs, "small.txt"), "ALPHA\nBRAVO\nCHARLIE\n", "utf8");
const many = Array.from({ length: 600 }, (_, i) => `const x${i + 1} = NEEDLE; // 命中行 ${i + 1}`).join("\n") + "\n";
fs.writeFileSync(path.join(tmpWs, "many.txt"), many, "utf8");
fs.writeFileSync(path.join(tmpWs, "quiet.txt"), "nothing to see here\n", "utf8");

// 0.0.3 maxBytes：截断点故意落在 UTF-8 多字节字符中间，验证不会切碎字符
//   "A"*65535 占 65535B，随后 "中文" 的 中 = E4 B8 AD，maxBytes=65536 会切在 0xAD(续字节) 上
const BIG_PREFIX_LEN = 65535;
const bigText = "A".repeat(BIG_PREFIX_LEN) + "中文" + "B".repeat(100);
const bigBytesTotal = Buffer.byteLength(bigText, "utf8"); // 65535 + 6 + 100 = 65641
fs.writeFileSync(path.join(tmpWs, "big.txt"), bigText, "utf8");
// 纯中文文件：maxBytes=4 会切在第二个字的续字节上，必须退到 3
fs.writeFileSync(path.join(tmpWs, "zh.txt"), "中文中文", "utf8");
// 超过单文件读取上限（4MB）的样本，仍应 file_too_large
fs.writeFileSync(path.join(tmpWs, "huge.txt"), "H".repeat(5 * 1024 * 1024), "utf8");

// ---- 最小 vscode stub ----
const stub = `
'use strict';
const fs = require('fs');
const path = require('path');

class RelativePattern {
  constructor(base, pattern) { this.base = typeof base === 'string' ? base : base.uri.fsPath; this.pattern = pattern; }
}

function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') { re += '.*'; i++; if (glob[i + 1] === '/') i++; }
      else re += '[^/]*';
    } else if ('\\\\^$.|?+()[]{}'.includes(c)) re += '\\\\' + c;
    else re += c === '/' ? '\\\\/' : c;
  }
  return new RegExp('^' + re + '$');
}

function walk(dir, base, out) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const e of entries) {
    if (e.name === '.git' || e.name === 'node_modules') continue;
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) walk(abs, base, out);
    else out.push({ fsPath: abs, rel: path.relative(base, abs).split(path.sep).join('/') });
  }
}

// ---- 文档模型（0.1.0 新增）：让「选区 / 补丁 / 保存」真的落到文件上，而不是空实现 ----
const docs = new Map();

function lineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

const LANG_BY_EXT = { '.js': 'javascript', '.mjs': 'javascript', '.json': 'json', '.md': 'markdown', '.txt': 'plaintext' };
function langIdOf(p) {
  const s = String(p);
  const i = s.lastIndexOf('.');
  return i < 0 ? 'plaintext' : (LANG_BY_EXT[s.slice(i)] || 'plaintext');
}

function docState(uri) {
  const p = uri.fsPath;
  let st = docs.get(p);
  if (!st) { st = { text: fs.readFileSync(p, 'utf8'), dirty: false }; docs.set(p, st); }
  return st;
}

class Position {
  constructor(line, character) { this.line = line; this.character = character; }
}

class Range {
  constructor(a, b) { this.start = a; this.end = b; }
}

class Selection extends Range {
  constructor(a, b) { super(a, b); this.anchor = a; this.active = b; }
  get isEmpty() { return this.start.line === this.end.line && this.start.character === this.end.character; }
}

function offsetAt(st, pos) {
  const starts = lineStarts(st.text);
  const line = Math.min(Math.max(pos.line, 0), starts.length - 1);
  return Math.min(starts[line] + Math.max(pos.character, 0), st.text.length);
}

function positionAt(st, offset) {
  const starts = lineStarts(st.text);
  const off = Math.min(Math.max(offset, 0), st.text.length);
  let line = 0;
  for (let i = 0; i < starts.length; i++) { if (starts[i] <= off) line = i; else break; }
  return new Position(line, off - starts[line]);
}

function makeDoc(uri) {
  const st = docState(uri);
  return {
    uri: uri,
    get languageId() { return langIdOf(uri.fsPath); },
    get lineCount() { return st.text.split(/\\r\\n|\\r|\\n/).length; },
    getText(range) {
      if (!range) return st.text;
      return st.text.slice(offsetAt(st, range.start), offsetAt(st, range.end));
    },
    positionAt(offset) { return positionAt(st, offset); },
    offsetAt(pos) { return offsetAt(st, pos); },
    lineAt(idx) {
      const lines = st.text.split(/\\r\\n|\\r|\\n/);
      if (idx < 0 || idx >= lines.length) throw new Error('bad_line');
      return { lineNumber: idx, text: lines[idx], range: new Range(new Position(idx, 0), new Position(idx, lines[idx].length)) };
    },
    get isDirty() { return st.dirty; },
    async save() { fs.writeFileSync(uri.fsPath, st.text, 'utf8'); st.dirty = false; return true; },
    __st: st,
  };
}

// ---- 0.3.0：虚拟文档（open_diff 的右值：vscode.workspace.openTextDocument({content, language})）----
function makeVirtualDoc(arg) {
  const st = { text: String(arg.content === undefined || arg.content === null ? '' : arg.content), dirty: false };
  const uri = { scheme: 'untitled', fsPath: '', path: 'vscode-mcp-diff', toString() { return 'untitled:vscode-mcp-diff'; } };
  return {
    uri: uri,
    languageId: arg.language || 'plaintext',
    get lineCount() { return st.text.split(/\\r\\n|\\r|\\n/).length; },
    getText(range) {
      if (!range) return st.text;
      return st.text.slice(offsetAt(st, range.start), offsetAt(st, range.end));
    },
    positionAt(offset) { return positionAt(st, offset); },
    offsetAt(pos) { return offsetAt(st, pos); },
    lineAt(idx) {
      const lines = st.text.split(/\\r\\n|\\r|\\n/);
      if (idx < 0 || idx >= lines.length) throw new Error('bad_line');
      return { lineNumber: idx, text: lines[idx], range: new Range(new Position(idx, 0), new Position(idx, lines[idx].length)) };
    },
    get isDirty() { return false; },
    async save() { return true; },
    __virtual: true,
    __st: st,
  };
}

class WorkspaceEdit {
  constructor() { this.ops = []; }
  replace(uri, range, text) { this.ops.push({ uri: uri, range: range, text: text }); }
  insert(uri, pos, text) { this.ops.push({ uri: uri, range: new Range(pos, pos), text: text }); }
  delete(uri, range) { this.ops.push({ uri: uri, range: range, text: '' }); }
}

const window = {
  activeTextEditor: undefined,
  showInformationMessage() {},
  showErrorMessage() {},
  showWarningMessage() {},
  async showTextDocument(doc) {
    const d = doc && doc.uri ? doc : makeDoc(doc);
    const zero = new Position(0, 0);
    const editor = { document: d, selection: new Selection(zero, zero) };
    window.activeTextEditor = editor;
    return editor;
  },
};

const workspace = {
  workspaceFolders: [],
  async findFiles(pattern, ignore, max) {
    const base = pattern.base;
    const re = globToRegExp(pattern.pattern);
    const all = [];
    walk(base, base, all);
    return all.filter((f) => re.test(f.rel) && f.rel !== '.vscode-mcp.json' && f.rel !== '.vscode-mcp.log')
      .slice(0, max || 2000)
      .map((f) => ({ fsPath: f.fsPath, scheme: 'file' }));
  },
  async openTextDocument(arg) {
    if (arg && typeof arg === 'object' && arg.content !== undefined && !arg.fsPath) return makeVirtualDoc(arg);
    return makeDoc(arg);
  },
  async applyEdit(edit) {
    for (const op of (edit && edit.ops) || []) {
      const st = docState(op.uri);
      const a = offsetAt(st, op.range.start);
      const b = offsetAt(st, op.range.end);
      st.text = st.text.slice(0, a) + op.text + st.text.slice(b);
      st.dirty = true;
    }
    return true;
  },
};

const commands = {
  __calls: [],
  registerCommand: () => ({ dispose() {} }),
  async executeCommand() {
    const all = Array.prototype.slice.call(arguments);
    commands.__calls.push(all);
    return undefined;
  },
};

module.exports = {
  RelativePattern,
  Position,
  Range,
  Selection,
  WorkspaceEdit,
  workspace,
  window,
  commands: commands,
  Uri: { file: (p) => ({ fsPath: p, scheme: 'file' }) },
  languages: { getDiagnostics: () => [] },
  tasks: { fetchTasks: async () => [], executeTask: async () => ({ task: { name: 'x' } }) },
};
`;
fs.writeFileSync(path.join(tmp, "node_modules", "vscode", "index.js"), stub, "utf8");
fs.writeFileSync(path.join(tmp, "node_modules", "vscode", "package.json"), JSON.stringify({ name: "vscode", version: "0.0.0-stub", main: "index.js" }), "utf8");

const require_ = createRequire(import.meta.url);
const vscodeStub = require_(path.join(tmp, "node_modules", "vscode"));
// 0.3.0：多根工作区 —— 第一个根在 fs 上不存在（真实现场：多根窗口第一个根已被删）
const ghostRoot = path.join(tmp, "ghost-app");
vscodeStub.workspace.workspaceFolders = [
  { name: "app", uri: { scheme: "file", fsPath: ghostRoot } },
  { name: "hack", uri: { scheme: "file", fsPath: tmpWs } },
];
const ext = require_(path.join(tmp, "extension.js"));

const ctx = { subscriptions: [] };
await ext.activate(ctx);

const cfg = JSON.parse(fs.readFileSync(path.join(tmpWs, ".vscode-mcp.json"), "utf8"));
const url = `http://127.0.0.1:${cfg.port}/call`;

async function call(tool, args = {}, token = cfg.token) {
  const t0 = Date.now();
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-token": token },
    body: JSON.stringify({ tool, args }),
  });
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: r.status, ms: Date.now() - t0, text, json, ctype: r.headers.get("content-type") || "" };
}

const results = [];
const check = (name, pass, detail) => {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}  :: ${detail}`);
};

/** 本机可能没有独立 node.exe（只有 electron-as-node）：用同一个宿主跑 --check。 */
function nodeCheck(file) {
  const env = { ...process.env };
  const cmd = process.execPath || "node";
  if (/electron/i.test(path.basename(cmd))) env.ELECTRON_RUN_AS_NODE = "1";
  const r = spawnSync(cmd, ["--check", file], { env, encoding: "utf8" });
  return { ok: r.status === 0, status: r.status, err: String(r.stderr || "").split("\n")[0] };
}

try {
  // ---------- 0.0.3：默认 format = text ----------
  const rdDefault = await call("read_file", { path: "small.txt" });
  check("read_file 默认回纯文本（0.0.3）",
    rdDefault.status === 200 && rdDefault.json === undefined && rdDefault.ctype.includes("text/plain") &&
      rdDefault.text === "ALPHA\nBRAVO\nCHARLIE\n",
    `ctype=${rdDefault.ctype} json=${rdDefault.json === undefined ? "none" : "yes"} text=${JSON.stringify(rdDefault.text)}`);

  // ---------- read_file（显式 format:"json" 才看结构） ----------
  const rd = await call("read_file", { path: "small.txt", format: "json" });
  check("read_file format:json 字段集合", rd.status === 200 && Object.keys(rd.json || {}).sort().join(",") === "end,ok,path,start,text,totalLines",
    `keys=${Object.keys(rd.json || {}).sort().join("|")}`);
  check("read_file json 不含 content", rd.json && !("content" in rd.json), `hasContent=${rd.json && "content" in rd.json}`);
  check("read_file 未截断不带 truncated 字段", rd.json && !("truncated" in rd.json), `keys=${Object.keys(rd.json || {}).join("|")}`);
  check("read_file text 正确", rd.json?.text === "ALPHA\nBRAVO\nCHARLIE\n", JSON.stringify(rd.json?.text));
  check("read_file 行号元信息", rd.json?.start === 1 && rd.json?.end === 4 && rd.json?.totalLines === 4,
    `start=${rd.json?.start} end=${rd.json?.end} total=${rd.json?.totalLines}`);

  const rdLegacy = await call("read_file", { path: "small.txt", legacy: true });
  check("read_file legacy:true 才带 content（且强制 JSON）",
    rdLegacy.json?.content === rdLegacy.json?.text && rdLegacy.json?.content === "ALPHA\nBRAVO\nCHARLIE\n",
    `content===text:${rdLegacy.json?.content === rdLegacy.json?.text} json=${rdLegacy.json !== undefined}`);

  const rdRange = await call("read_file", { path: "small.txt", start: 2, end: 3, format: "json" });
  check("read_file 行区间", rdRange.json?.text === "BRAVO\nCHARLIE" && rdRange.json?.start === 2 && rdRange.json?.end === 3,
    JSON.stringify(rdRange.json?.text));

  const rdNum = await call("read_file", { path: "small.txt", withLineNumbers: true, format: "json" });
  check("read_file withLineNumbers 保留", rdNum.json?.numbered === "1: ALPHA\n2: BRAVO\n3: CHARLIE\n4: ", JSON.stringify(rdNum.json?.numbered));

  const rdText = await call("read_file", { path: "small.txt", format: "text" });
  check("read_file format:text 显式回纯文本", rdText.status === 200 && rdText.json === undefined && rdText.text === "ALPHA\nBRAVO\nCHARLIE\n",
    `ctype=${rdText.ctype} bodyLen=${rdText.text.length}`);

  // ---------- 0.0.3：maxBytes 硬上限 ----------
  const rb = await call("read_file", { path: "big.txt", format: "json" });
  const rbTextBytes = Buffer.byteLength(rb.json?.text || "", "utf8");
  check("read_file 默认 maxBytes=65536 截断", rb.json?.truncated === true && rb.json?.bytes === 65535 &&
    rb.json?.fileBytes === bigBytesTotal && rbTextBytes === rb.json?.bytes,
    `truncated=${rb.json?.truncated} bytes=${rb.json?.bytes} fileBytes=${rb.json?.fileBytes} 实测=${rbTextBytes} 文件总字节=${bigBytesTotal}`);
  check("read_file 截断不切碎 UTF-8（末字是 ASCII A）",
    typeof rb.json?.text === "string" && rb.json.text.length === 65535 && rb.json.text === "A".repeat(65535) &&
      !rb.json.text.includes("\uFFFD"),
    `len=${rb.json?.text?.length} tail=${JSON.stringify(String(rb.json?.text || "").slice(-4))} 含替换符=${String(rb.json?.text || "").includes("\uFFFD")}`);
  check("read_file 截断后 end 收缩到最后一行", rb.json?.start === 1 && rb.json?.end === 1 && rb.json?.totalLines === 1,
    `start=${rb.json?.start} end=${rb.json?.end} totalLines=${rb.json?.totalLines}`);

  const rz = await call("read_file", { path: "zh.txt", maxBytes: 4, format: "json" });
  check("read_file maxBytes 落在多字节字符中间时回退到字符边界",
    rz.json?.bytes === 3 && rz.json?.text === "中" && rz.json?.fileBytes === 12,
    `bytes=${rz.json?.bytes} text=${JSON.stringify(rz.json?.text)} fileBytes=${rz.json?.fileBytes}`);

  const rb1000 = await call("read_file", { path: "big.txt", maxBytes: 1000, format: "json" });
  check("read_file 显式 maxBytes 生效", rb1000.json?.truncated === true && rb1000.json?.bytes === 1000 && rb1000.json?.text.length === 1000,
    `bytes=${rb1000.json?.bytes} textLen=${rb1000.json?.text?.length}`);

  const rbHuge = await call("read_file", { path: "big.txt", maxBytes: 99999999, format: "json" });
  check("read_file maxBytes 超上限被夹到 4MB（不报错、不截断）",
    rbHuge.status === 200 && !("truncated" in (rbHuge.json || {})) && rbHuge.json?.text.length === bigText.length,
    `status=${rbHuge.status} textLen=${rbHuge.json?.text?.length} 原文=${bigText.length}`);

  const rdHuge = await call("read_file", { path: "huge.txt", format: "json" });
  check("read_file >4MB 文件仍 file_too_large", rdHuge.status >= 400 && rdHuge.json?.error === "file_too_large",
    `status=${rdHuge.status} body=${String(rdHuge.text).slice(0, 80)}`);

  // ---------- grep（默认 maxHits=20 + 默认 text） ----------
  const gDefault = await call("grep", { pattern: "NEEDLE", glob: "**/many.txt" });
  const gDefaultLines = typeof gDefault.text === "string" ? gDefault.text.split("\n") : [];
  check("grep 默认回纯文本 20 条（0.0.3）",
    gDefault.status === 200 && gDefault.json === undefined && gDefaultLines.length === 20 &&
      /^many\.txt:\d+:/.test(gDefaultLines[0] || ""),
    `ctype=${gDefault.ctype} lines=${gDefaultLines.length} first=${JSON.stringify(gDefaultLines[0] || "")}`);

  const g1 = await call("grep", { pattern: "NEEDLE", glob: "**/many.txt", format: "json" });
  check("grep format:json 字段集合", g1.status === 200 && Object.keys(g1.json || {}).sort().join(",") === "count,glob,matches,maxHits,ok,pattern,truncated",
    `keys=${Object.keys(g1.json || {}).sort().join("|")}`);
  check("grep 默认 maxHits=20 且截断", g1.json?.maxHits === 20 && g1.json?.count === 20 && g1.json?.truncated === true,
    `maxHits=${g1.json?.maxHits} count=${g1.json?.count} truncated=${g1.json?.truncated}`);
  const m0 = g1.json?.matches?.[0];
  check("grep matches 是三元数组", Array.isArray(m0) && m0.length === 3 && m0[0] === "many.txt" && m0[1] === 1 && m0[2].includes("NEEDLE"),
    JSON.stringify(m0));

  const g2 = await call("grep", { pattern: "NEEDLE", glob: "**/many.txt", maxHits: 7, format: "json" });
  check("grep maxHits=7", g2.json?.count === 7 && g2.json?.maxHits === 7 && g2.json?.truncated === true,
    `count=${g2.json?.count} maxHits=${g2.json?.maxHits} truncated=${g2.json?.truncated}`);

  const g3 = await call("grep", { pattern: "NEEDLE", glob: "**/many.txt", maxHits: 9999, format: "json" });
  check("grep maxHits 上限 500", g3.json?.maxHits === 500 && g3.json?.count === 500 && g3.json?.truncated === true,
    `maxHits=${g3.json?.maxHits} count=${g3.json?.count}`);

  const g4 = await call("grep", { pattern: "NEEDLE", glob: "**/many.txt", maxHits: 0, format: "json" });
  check("grep maxHits=0 回落默认 20", g4.json?.maxHits === 20 && g4.json?.count === 20, `maxHits=${g4.json?.maxHits} count=${g4.json?.count}`);

  const g5 = await call("grep", { pattern: "NEEDLE", glob: "**/quiet.txt", format: "json" });
  check("grep 无命中", g5.json?.count === 0 && g5.json?.truncated === false && Array.isArray(g5.json?.matches) && g5.json.matches.length === 0,
    `count=${g5.json?.count} truncated=${g5.json?.truncated}`);

  const g6 = await call("grep", { pattern: "NEEDLE", glob: "**/many.txt", format: "text", maxHits: 3 });
  const lines6 = String(g6.text).split("\n");
  check("grep format=text rg 风格", g6.json === undefined && lines6.length === 3 && lines6[0] === "many.txt:1:const x1 = NEEDLE; // 命中行 1",
    `ctype=${g6.ctype} first=${JSON.stringify(lines6[0])}`);

  const g7 = await call("grep", { pattern: "NEEDLE", glob: "**/many.txt", legacy: true });
  check("grep legacy:true 回对象数组（默认 200，强制 JSON）",
    Array.isArray(g7.json?.matches) && !Array.isArray(g7.json.matches[0]) && g7.json.matches[0].path === "many.txt" && g7.json.matches.length === 200,
    `count=${g7.json?.matches?.length} first=${JSON.stringify(g7.json?.matches?.[0])}`);

  // ---------- 审计升级：loc 子对象 ----------
  const ap = await call("apply_patch", { path: "small.txt", start: 0, end: 5, text: "ALPHA2" });
  check("apply_patch 正常", ap.status === 200 && ap.json?.ok === true, `body=${String(ap.text).slice(0, 100)}`);
  await call("diagnostics", { path: "sample.js" });
  await call("diagnostics", {});

  const logPath = path.join(tmpWs, ".vscode-mcp.log");
  const logLines = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const lastOf = (tool) => [...logLines].reverse().find((l) => l.tool === tool);
  const apLine = lastOf("apply_patch");
  check("审计 apply_patch 带 loc{target,rangeStart,rangeEnd,insertedLen}",
    !!apLine?.loc && apLine.loc.target === "small.txt" && apLine.loc.rangeStart === 0 &&
      apLine.loc.rangeEnd === 5 && apLine.loc.insertedLen === 6,
    JSON.stringify(apLine));
  const dgLines = logLines.filter((l) => l.tool === "diagnostics");
  const dgPath = [...dgLines].reverse().find((l) => l.loc && l.loc.target === "sample.js");
  const dgAll = [...dgLines].reverse().find((l) => l.loc && l.loc.target === "(all)");
  check("审计 diagnostics 带 loc{target,count}",
    !!dgPath && dgPath.loc.count === 0 && !!dgAll && dgAll.loc.count === 0,
    `path=${JSON.stringify(dgPath?.loc)} all=${JSON.stringify(dgAll?.loc)}`);
  const rdLine = lastOf("read_file");
  check("审计 read_file 不记 loc", !!rdLine && !("loc" in rdLine), `keys=${Object.keys(rdLine || {}).join("|")}`);
  check("审计保留 t/tool/args/ok/ms 原字段",
    !!apLine && typeof apLine.t === "string" && typeof apLine.args === "string" &&
      typeof apLine.ok === "boolean" && typeof apLine.ms === "number",
    `keys=${Object.keys(apLine || {}).join("|")}`);

  // ---------- 安全边界没动 ----------
  const esc = await call("read_file", { path: "../../../Windows/win.ini" });
  check("路径穿越仍被拒", esc.status >= 400 || esc.json?.ok === false, `status=${esc.status} body=${String(esc.text).slice(0, 80)}`);

  const bad = await call("ping", {}, "wrong-token");
  check("错 token 仍 401", bad.status === 401, `status=${bad.status}`);

  const ping = await call("ping");
  check("ping 正常且带版本 0.4.0", ping.status === 200 && ping.json?.ok === true && ping.json?.version === "0.4.0",
    `status=${ping.status} version=${ping.json?.version}`);

  // ---------- token 估算 ----------
  // 三段对比：legacy:true ≡ 0.0.1 形状，format:json ≡ 0.0.2 形状，默认 ≡ 0.0.3 形状。
  // 真实样本：本机若有 dsh-multiagent 工作区，顺手拿几份真代码来量，不只量自己的源码。
  const REAL = "D:\\work-0\\dsh-multiagent";
  const realFiles = [];
  for (const rel of ["package.json", "lib/index.js", "lib/ui-client.js", "lib/store.js", "lib/tasks.js"]) {
    const src = path.join(REAL, rel);
    const dst = path.join(tmpWs, "real", rel);
    try {
      const st = fs.statSync(src);
      if (!st.isFile() || st.size > 1024 * 1024) continue;
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      realFiles.push("real/" + rel.split(path.sep).join("/"));
    } catch (e) { /* 没这个文件就跳过 */ }
  }

  const tokenEst = (n) => Math.round(n / 3.6); // 中英混排的保守估计
  const pct = (a, b) => (100 * (1 - b / a)).toFixed(1);

  console.log("\n=== read_file 三代形状对比（实测响应字节；json/text 都用 maxBytes=4MB 排除截断干扰） ===");
  let sumOld = 0;
  let sumJson = 0;
  let sumText = 0;
  for (const f of ["sample.js", ...realFiles]) {
    const oldRd = await call("read_file", { path: f, legacy: true });
    const jsonRd = await call("read_file", { path: f, format: "json", maxBytes: 4194304 });
    const textRd = await call("read_file", { path: f, maxBytes: 4194304 });
    if (oldRd.status !== 200) continue;
    sumOld += oldRd.text.length;
    sumJson += jsonRd.text.length;
    sumText += textRd.text.length;
    console.log(`  ${f.padEnd(24)} ${String(oldRd.text.length).padStart(7)}B/${String(tokenEst(oldRd.text.length)).padStart(6)}tok  ->  json ${String(jsonRd.text.length).padStart(7)}B  ->  text ${String(textRd.text.length).padStart(7)}B/${String(tokenEst(textRd.text.length)).padStart(6)}tok  较 0.0.1 省 ${pct(oldRd.text.length, textRd.text.length)}%`);
  }

  console.log("\n=== read_file 默认 64KB 上限对大文件的实际效果 ===");
  const defaultCapped = await call("read_file", { path: "real/lib/ui-client.js", format: "json" });
  if (defaultCapped.status === 200 && defaultCapped.json?.truncated) {
    console.log(`  real/lib/ui-client.js  fileBytes=${defaultCapped.json.fileBytes}B -> bytes=${defaultCapped.json.bytes}B  砍掉 ${pct(defaultCapped.json.fileBytes, defaultCapped.json.bytes)}%`);
  } else {
    console.log("  （样本不存在或未超 64KB，跳过）");
  }

  console.log("\n=== grep 三代形状对比（实测响应字节） ===");
  const grepCases = [
    ["NEEDLE", "**/many.txt", "600 命中合成样本"],
    ["const", "**/sample.js", "20KB 源码"],
    ["function|const", "**/*.js", "整工作区"],
  ];
  const grepPairs = [];
  for (const [pat, glob, label] of grepCases) {
    const gOld = await call("grep", { pattern: pat, glob, legacy: true });
    const gJson = await call("grep", { pattern: pat, glob, format: "json" });
    const gText = await call("grep", { pattern: pat, glob });
    if (gOld.status !== 200 || !gOld.json?.matches?.length) { console.log(`  skip ${label}`); continue; }
    grepPairs.push([label, gOld.text.length, gJson.text.length, gText.text.length, gOld.json.matches.length, gJson.json?.count]);
    console.log(`  ${label.padEnd(16)} ${String(gOld.text.length).padStart(7)}B/${String(tokenEst(gOld.text.length)).padStart(6)}tok  ->  json ${String(gJson.text.length).padStart(6)}B  ->  text ${String(gText.text.length).padStart(6)}B  命中 ${gOld.json.matches.length}->${gJson.json?.count}`);
  }

  check("read_file 默认纯文本比 0.0.1 小（<70%）", sumText < sumOld * 0.7,
    `合计 ${sumOld}B -> ${sumText}B，省 ${pct(sumOld, sumText)}%`);
  check("read_file 默认纯文本比 JSON 形状更小", sumText < sumJson,
    `json ${sumJson}B -> text ${sumText}B，省 ${pct(sumJson, sumText)}%`);
  const gMany = grepPairs.find((p) => p[0].startsWith("600"));
  check("grep 默认(20 条+纯文本)显著小于 0.0.1(200 条对象)",
    !!gMany && gMany[3] < gMany[1] * 0.2,
    gMany ? `${gMany[1]}B -> ${gMany[3]}B，省 ${pct(gMany[1], gMany[3])}%  （json 形态 ${gMany[2]}B）` : "无样本");
  // ---------- 0.1.0：选区闭环（读 / 换 / 无选区报错 / set_selection） ----------
  const SEL_TEXT = "LINE-ONE\nLINE-TWO\nLINE-THREE\nLINE-FOUR\n";
  const SEL_INS = "REPLACED-A\nREPLACED-B";
  fs.writeFileSync(path.join(tmpWs, "sel.txt"), SEL_TEXT, "utf8");
  fs.writeFileSync(path.join(tmpWs, "sel-empty.txt"), "AAA\n\nZZZ\n", "utf8");

  // (1) set_selection
  const ss = await call("set_selection", { path: "sel.txt", startLine: 2, endLine: 3 });
  const ssKeys = Object.keys(ss.json || {}).sort().join(",");
  const ed = vscodeStub.window.activeTextEditor;
  const edSel = ed && ed.selection;
  check("set_selection 设置选区（1-based，含端点）",
    ss.status === 200 && ss.json?.ok === true && ss.json?.path === "sel.txt" &&
      ssKeys === "ok,path,range" &&
      ss.json?.range?.startLine === 2 && ss.json?.range?.endLine === 3 &&
      !!edSel && edSel.start.line === 1 && edSel.start.character === 0 &&
      edSel.end.line === 2 && edSel.end.character === "LINE-THREE".length,
    `keys=${ssKeys} range=${JSON.stringify(ss.json?.range)} sel=` +
      (edSel ? `${edSel.start.line}:${edSel.start.character}-${edSel.end.line}:${edSel.end.character}` : "none"));

  // (2) 选区读取（format:json 看结构，默认 text 直回纯文本）
  const rs = await call("read_file", { fromSelection: true, format: "json" });
  const rsKeys = Object.keys(rs.json || {}).sort().join(",");
  const rsText = await call("read_file", { fromSelection: true });
  check("read_file fromSelection 读选区（1-based 行号 + languageId）",
    rs.status === 200 && rsKeys === "languageId,ok,path,range,text" &&
      rs.json?.text === "LINE-TWO\nLINE-THREE" && rs.json?.path === "sel.txt" &&
      rs.json?.languageId === "plaintext" &&
      rs.json?.range?.startLine === 2 && rs.json?.range?.endLine === 3 &&
      rs.json?.range?.startChar === 0 && rs.json?.range?.endChar === "LINE-THREE".length &&
      rsText.json === undefined && rsText.text === "LINE-TWO\nLINE-THREE",
    `keys=${rsKeys} text=${JSON.stringify(rs.json?.text)} lang=${rs.json?.languageId} ` +
      `range=${JSON.stringify(rs.json?.range)} text出口=${JSON.stringify(rsText.text)}`);

  // (3) 选区替换（WorkspaceEdit + save，落盘可验）
  const apSel = await call("apply_patch", { fromSelection: true, text: SEL_INS });
  const afterSel = fs.readFileSync(path.join(tmpWs, "sel.txt"), "utf8");
  const expectSel = "LINE-ONE\n" + SEL_INS + "\nLINE-FOUR\n";
  check("apply_patch fromSelection 替换选区并落盘",
    apSel.status === 200 && apSel.json?.ok === true &&
      Object.keys(apSel.json || {}).sort().join(",") === "changed,ok" &&
      apSel.json?.changed?.target === "sel.txt" && apSel.json?.changed?.rangeStart === 2 &&
      apSel.json?.changed?.rangeEnd === 3 && apSel.json?.changed?.insertedLen === SEL_INS.length &&
      afterSel === expectSel,
    `changed=${JSON.stringify(apSel.json?.changed)} 文件=${JSON.stringify(afterSel)}`);

  // (4) 无选区 / 无编辑器 → 400 且错误码可分辨（空行选区就是空选区）
  await call("set_selection", { path: "sel-empty.txt", startLine: 2, endLine: 2 });
  const noSelRead = await call("read_file", { fromSelection: true });
  const noSelPatch = await call("apply_patch", { fromSelection: true, text: "X" });
  const keepEditor = vscodeStub.window.activeTextEditor;
  vscodeStub.window.activeTextEditor = undefined;
  const noEditor = await call("read_file", { fromSelection: true });
  vscodeStub.window.activeTextEditor = keepEditor;
  check("fromSelection 无选区 → 400 no_selection；无编辑器 → 400 no_editor",
    noSelRead.status === 400 && noSelRead.json?.error === "no_selection" &&
      noSelPatch.status === 400 && noSelPatch.json?.error === "no_selection" &&
      noEditor.status === 400 && noEditor.json?.error === "no_editor",
    `read=${noSelRead.status}/${noSelRead.json?.error} patch=${noSelPatch.status}/${noSelPatch.json?.error} ` +
      `noEditor=${noEditor.status}/${noEditor.json?.error}`);

  // ---------- 0.1.0：grep toFile 落盘 + top ----------
  const gLegacy600 = await call("grep", { pattern: "NEEDLE", glob: "**/many.txt", legacy: true });
  const gToFile = await call("grep", { pattern: "NEEDLE", glob: "**/many.txt", toFile: true });
  const grepRel = String(gToFile.json?.file || "");
  const grepFileAbs = path.join(tmpWs, grepRel.split("/").join(path.sep));
  let grepFileJson = null;
  try { grepFileJson = JSON.parse(fs.readFileSync(grepFileAbs, "utf8")); } catch (e) { grepFileJson = null; }
  const giText = fs.existsSync(path.join(tmpWs, ".gitignore")) ? fs.readFileSync(path.join(tmpWs, ".gitignore"), "utf8") : "";
  check("grep toFile 完整命中落盘、响应显著变小",
    gToFile.status === 200 && gToFile.json?.ok === true &&
      /^\.vscode-mcp-grep\/\d{8}-\d{6}\.json$/.test(grepRel) &&
      gToFile.json?.count === 500 && gToFile.json?.truncated === true &&
      Array.isArray(gToFile.json?.top) && gToFile.json.top.length === 5 &&
      !!grepFileJson && grepFileJson.count === 500 && grepFileJson.matches.length === 500 &&
      gToFile.text.length < gLegacy600.text.length * 0.1 && giText.includes(".vscode-mcp-grep/"),
    `file=${grepRel} count=${gToFile.json?.count} top=${gToFile.json?.top?.length} ` +
      `落盘=${grepFileJson?.count} 响应 ${gToFile.text.length}B vs legacy ${gLegacy600.text.length}B（省 ${pct(gLegacy600.text.length, gToFile.text.length)}%）`);

  const gTop2 = await call("grep", { pattern: "NEEDLE", glob: "**/many.txt", toFile: true, top: 2 });
  const gTopDefault = await call("grep", { pattern: "NEEDLE", glob: "**/many.txt", toFile: true });
  check("grep toFile 的 top 生效（默认 5，可指定）",
    gTop2.json?.top?.length === 2 && gTop2.json?.count === 500 &&
      gTop2.json.top[0][0] === "many.txt" && gTop2.json.top[0][1] === 1 &&
      gTop2.json.top[1][1] === 2 && gTopDefault.json?.top?.length === 5,
    `top:2 -> ${gTop2.json?.top?.length} 条 首条=${JSON.stringify(gTop2.json?.top?.[0])} 默认 -> ${gTopDefault.json?.top?.length} 条`);
  // ==========================================================================
  // 0.2.0：dryRun（只看不改）/ fromGrep（只读命中行）/ log:true（自动留痕）
  // ==========================================================================
  const DRY_TEXT = "AAA\nBBB\nCCC\n";
  fs.writeFileSync(path.join(tmpWs, "dry.txt"), DRY_TEXT, "utf8");

  // (1) dryRun 一个字节都不落盘
  const dry1 = await call("apply_patch", { path: "dry.txt", start: 0, end: 3, text: "ZZZ", dryRun: true });
  const dryAfter = fs.readFileSync(path.join(tmpWs, "dry.txt"), "utf8");
  check("apply_patch dryRun:true 不落盘",
    dry1.status === 200 && dry1.json?.ok === true && dry1.json?.dryRun === true &&
      !("changed" in (dry1.json || {})) && dryAfter === DRY_TEXT,
    `status=${dry1.status} dryRun=${dry1.json?.dryRun} keys=${Object.keys(dry1.json || {}).join("|")} ` +
      `文件未变=${dryAfter === DRY_TEXT}`);

  // (2) dryRun 回 old/new/range/delta（行号 1-based，old/new 截 2000 字符）
  const dryKeys = Object.keys(dry1.json?.wouldChange || {}).sort().join(",");
  const dry2 = await call("apply_patch", { path: "dry.txt", start: 0, end: 3, text: "AAAAA", dryRun: true });
  const dryBig = await call("apply_patch", { path: "dry.txt", start: 0, end: 3, text: "Y".repeat(2400), dryRun: true });
  check("apply_patch dryRun 返回 old/new/range/delta（old/new 截 2000 字符）",
    dry1.json?.wouldChange?.path === "dry.txt" &&
      dry1.json?.wouldChange?.range?.startLine === 1 && dry1.json?.wouldChange?.range?.endLine === 1 &&
      dry1.json?.wouldChange?.old === "AAA" && dry1.json?.wouldChange?.new === "ZZZ" &&
      dry1.json?.wouldChange?.delta === 0 && dry2.json?.wouldChange?.delta === 2 &&
      dryBig.json?.wouldChange?.new?.length === 2000 && dryBig.json?.wouldChange?.delta === 2397 &&
      dryKeys === "delta,new,old,path,range",
    `keys=${dryKeys} old=${JSON.stringify(dry1.json?.wouldChange?.old)} new=${JSON.stringify(dry1.json?.wouldChange?.new)} ` +
      `range=${JSON.stringify(dry1.json?.wouldChange?.range)} delta=${dry1.json?.wouldChange?.delta}/${dry2.json?.wouldChange?.delta}/` +
      `${dryBig.json?.wouldChange?.delta} newLen=${dryBig.json?.wouldChange?.new?.length}`);

  // (3) fromGrep：命中落盘之后只回读那几行
  const gDump = await call("grep", { pattern: "NEEDLE", glob: "**/many.txt", toFile: true });
  const gDumpFile = String(gDump.json?.file || "");
  const fg = await call("read_file", { fromGrep: { file: gDumpFile, line: 3, context: 1 }, format: "json" });
  const fgText = await call("read_file", { fromGrep: { file: gDumpFile, line: 3, context: 1 } });
  const fgDefault = await call("read_file", { fromGrep: { file: gDumpFile, line: 3 }, format: "json" });
  const manyLines = fs.readFileSync(path.join(tmpWs, "many.txt"), "utf8").split(/\r\n|\r|\n/);
  const expectFg = manyLines.slice(1, 4).join("\n"); // 第 2–4 行
  const expectFgDefault = manyLines.slice(0, 5).join("\n"); // 第 1–5 行（默认 context=2）
  check("read_file fromGrep 命中回读（第 N 条命中 ± context，默认 2）",
    fg.status === 200 && fg.json?.ok === true && fg.json?.path === "many.txt" && fg.json?.line === 3 &&
      fg.json?.range?.startLine === 2 && fg.json?.range?.endLine === 4 &&
      fg.json?.text === expectFg && fgText.json === undefined && fgText.text === expectFg &&
      fgDefault.json?.range?.startLine === 1 && fgDefault.json?.range?.endLine === 5 &&
      fgDefault.json?.text === expectFgDefault &&
      Object.keys(fg.json || {}).sort().join(",") === "line,ok,path,range,text",
    `file=${gDumpFile} line=${fg.json?.line} range=${JSON.stringify(fg.json?.range)} ` +
      `text=${JSON.stringify(String(fg.json?.text || "").slice(0, 48))} 默认range=${JSON.stringify(fgDefault.json?.range)} ` +
      `text出口=${JSON.stringify(String(fgText.text || "").slice(0, 32))}`);

  // (4) fromGrep 越界一律 bad_grep_file（工作区外 / 非 grep 目录 / 不存在 / 下标越界）
  const fgOutside = await call("read_file", { fromGrep: { file: "many.txt", line: 1 } });
  const fgTraverse = await call("read_file", { fromGrep: { file: "../../package.json", line: 1 } });
  const fgMissing = await call("read_file", { fromGrep: { file: ".vscode-mcp-grep/29991231-235959.json", line: 1 } });
  const fgIdxZero = await call("read_file", { fromGrep: { file: gDumpFile, line: 0 } });
  const fgIdxBig = await call("read_file", { fromGrep: { file: gDumpFile, line: 999 } });
  const badAll = [fgOutside, fgTraverse, fgMissing, fgIdxZero, fgIdxBig];
  check("fromGrep 越界/不存在 → 400 bad_grep_file",
    badAll.every((r) => r.status === 400 && r.json?.error === "bad_grep_file"),
    badAll.map((r) => `${r.status}/${r.json?.error}`).join(" "));

  // (5) log:true → .vscode-mcp-eng-log.jsonl 一行 {ts,project,type,summary,refs}
  const logPatch = await call("apply_patch", { path: "dry.txt", start: 0, end: 3, text: "QQ", log: true });
  const logDry = await call("apply_patch", { path: "dry.txt", start: 0, end: 2, text: "QQQ", dryRun: true, log: true });
  const logDiagAll = await call("diagnostics", { log: true });
  const logDiagPath = await call("diagnostics", { path: "dry.txt", log: true });
  const engPath = path.join(tmpWs, ".vscode-mcp-eng-log.jsonl");
  const engLines = fs.existsSync(engPath)
    ? fs.readFileSync(engPath, "utf8").trim().split("\n").filter((l) => l !== "").map((l) => JSON.parse(l))
    : [];
  const entPatch = engLines.find((e) => e.type === "patch" && !String(e.summary).includes("dryRun"));
  const entDry = engLines.find((e) => e.type === "patch" && String(e.summary).includes("dryRun"));
  const entDiagAll = engLines.find((e) => e.type === "diag" && String(e.refs).startsWith("(all)"));
  const entDiagFile = engLines.find((e) => e.type === "diag" && String(e.refs).startsWith("dry.txt"));
  const giNow = fs.readFileSync(path.join(tmpWs, ".gitignore"), "utf8");
  check("log:true 写 .vscode-mcp-eng-log.jsonl（patch/diag + refs + project + gitignore）",
    logPatch.status === 200 && logDry.status === 200 && engLines.length >= 4 &&
      engLines.every((e) => Object.keys(e).sort().join(",") === "project,refs,summary,ts,type") &&
      !!entPatch && entPatch.refs === "dry.txt:1-1" && entPatch.project === path.basename(tmpWs) &&
      String(entPatch.summary).startsWith("bridge patch dry.txt:1-1") &&
      !!entDry && entDry.refs === "dry.txt:1-1" && String(entDry.summary).includes("dryRun") &&
      !!entDiagAll && entDiagAll.refs === "(all):1-99999" &&
      !!entDiagFile && entDiagFile.refs === "dry.txt:1-4" &&
      giNow.includes(".vscode-mcp-eng-log.jsonl") && giNow.includes(".done"),
    `行数=${engLines.length} patch=${JSON.stringify(entPatch)} 文件=${JSON.stringify(entDiagFile?.refs)} ` +
      `all=${JSON.stringify(entDiagAll?.refs)} gitignore=${giNow.trim().split(/\r?\n/).join(" | ")}`);

  // (6) flush-eng-log.mjs 存在且可解析
  const REPO_DIR = path.dirname(fileURLToPath(import.meta.url));
  const flushPath = path.join(REPO_DIR, "flush-eng-log.mjs");
  const flushExists = fs.existsSync(flushPath);
  const flushSrc = flushExists ? fs.readFileSync(flushPath, "utf8") : "";
  const flushNode = flushExists ? nodeCheck(flushPath) : { ok: false, status: -1, err: "missing" };
  check("flush-eng-log.mjs 存在且可解析",
    flushExists && flushNode.ok &&
      flushSrc.includes(".vscode-mcp-eng-log") && flushSrc.includes(".vscode-mcp-eng-log.done.jsonl") &&
      flushSrc.includes("工程日志") && flushSrc.includes("append"),
    `${flushPath} exists=${flushExists} node--check=${flushNode.status} ${flushNode.err}`);

  // ==========================================================================
  // 0.3.0：多根 roots / 跳过无效根 / root 参数 / fromGrep lines 批量 /
  //        stats 账本 + reset + budget / open_diff
  // ==========================================================================

  // (1) roots：不存在的根也在列（exists:false、port:0），存在的根带端口
  const r0 = await call("roots");
  const r0roots = Array.isArray(r0.json?.roots) ? r0.json.roots : [];
  const r0ghost = r0roots[0] || {};
  const r0real = r0roots[1] || {};
  check("roots 返回多根（无效根在列 exists:false/port:0，有效根带 port/name/path）",
    r0.status === 200 && r0.json?.ok === true && r0roots.length === 2 &&
      r0ghost.name === "app" && r0ghost.path === ghostRoot &&
      r0ghost.exists === false && r0ghost.port === 0 &&
      r0real.name === "hack" && r0real.path === tmpWs &&
      r0real.exists === true && r0real.port === cfg.port &&
      Object.keys(r0ghost).sort().join(",") === "exists,name,path,port",
    `roots=${JSON.stringify(r0roots)}`);

  // (2) 跳过无效根：第一个根不存在也不影响启动，默认根落到第一个存在的根
  const pingMulti = await call("ping");
  check("跳过不存在的根（第一个根失效仍启动，默认根=第一个存在的根）",
    pingMulti.status === 200 && pingMulti.json?.ok === true &&
      pingMulti.json?.version === "0.4.0" &&
      pingMulti.json?.workspace === tmpWs && pingMulti.json?.port === cfg.port,
    `version=${pingMulti.json?.version} workspace=${pingMulti.json?.workspace} port=${pingMulti.json?.port} ` +
      `ghostExists=${fs.existsSync(ghostRoot)}`);

  // (3) root 参数：按名 / 按路径命中；未知根与「存在但不可用」的根一律 400 bad_root
  fs.writeFileSync(path.join(tmpWs, "root-probe.txt"), "ROOTPROBE\n", "utf8");
  const byName = await call("read_file", { path: "root-probe.txt", root: "hack", format: "json" });
  const byPath = await call("read_file", { path: "root-probe.txt", root: tmpWs, format: "json" });
  const badRoot = await call("read_file", { path: "root-probe.txt", root: "no-such-root" });
  const ghostByRoot = await call("read_file", { path: "root-probe.txt", root: "app" });
  check("root 参数命中（按名/按路径；未知根、已失效的根 → 400 bad_root）",
    byName.status === 200 && byName.json?.ok === true && byName.json?.text === "ROOTPROBE\n" &&
      byPath.status === 200 && byPath.json?.ok === true && byPath.json?.text === "ROOTPROBE\n" &&
      badRoot.status === 400 && badRoot.json?.error === "bad_root" &&
      ghostByRoot.status === 400 && ghostByRoot.json?.error === "bad_root",
    `按名=${byName.status}/${JSON.stringify(byName.json?.text)} 按路径=${byPath.status} ` +
      `未知根=${badRoot.status}/${badRoot.json?.error} 失效根=${ghostByRoot.status}/${ghostByRoot.json?.error}`);

  // (4) fromGrep lines 批量：一次回多条命中，每条各自带 context 窗口
  const gBatch = await call("grep", { pattern: "NEEDLE", glob: "**/many.txt", toFile: true });
  const batchFile = String(gBatch.json?.file || "");
  const fgBatch = await call("read_file", { fromGrep: { file: batchFile, lines: [1, 3, 5], context: 1 } });
  const batchHits = Array.isArray(fgBatch.json?.hits) ? fgBatch.json.hits : [];
  const manyL = fs.readFileSync(path.join(tmpWs, "many.txt"), "utf8").split(/\r\n|\r|\n/);
  check("read_file fromGrep lines 批量回读（一次 3 条，命中行各自 ± context）",
    fgBatch.status === 200 && fgBatch.json?.ok === true && batchHits.length === 3 &&
      batchHits.every((h) => h.path === "many.txt") &&
      batchHits[0].line === 1 && batchHits[0].range?.startLine === 1 && batchHits[0].range?.endLine === 2 &&
      batchHits[1].line === 3 && batchHits[1].range?.startLine === 2 && batchHits[1].range?.endLine === 4 &&
      batchHits[2].line === 5 && batchHits[2].range?.startLine === 4 && batchHits[2].range?.endLine === 6 &&
      batchHits[1].text === manyL.slice(1, 4).join("\n") &&
      Object.keys(batchHits[0]).sort().join(",") === "line,path,range,text",
    `file=${batchFile} hits=${JSON.stringify(batchHits.map((h) => [h.line, h.range?.startLine, h.range?.endLine]))}`);

  // (5) stats 计数：calls/bytesIn/bytesOut/estTokens/byTool/since；stats 自身不计账
  const st1 = await call("stats");
  const st1Keys = Object.keys(st1.json?.byTool || {});
  check("stats 账本累计（calls/bytesIn/bytesOut/estTokens/byTool/since）",
    st1.status === 200 && st1.json?.ok === true &&
      Number.isInteger(st1.json?.calls) && st1.json?.calls >= 6 &&
      st1.json?.bytesIn > 0 && st1.json?.bytesOut > 0 && st1.json?.estTokens > 0 &&
      st1Keys.includes("read_file") && st1Keys.includes("roots") && !st1Keys.includes("stats") &&
      st1.json?.byTool?.read_file?.calls >= 1 && st1.json?.byTool?.read_file?.estTokens > 0 &&
      typeof st1.json?.since === "string" && st1.json.since.includes("T"),
    `calls=${st1.json?.calls} in=${st1.json?.bytesIn} out=${st1.json?.bytesOut} tok=${st1.json?.estTokens} ` +
      `byTool=${st1Keys.join("|")} read_file=${JSON.stringify(st1.json?.byTool?.read_file)}`);

  // (6) budget：超阈值 → warn+over；未超 → 不带这两个字段
  const stOver = await call("stats", { budget: 1 });
  const stUnder = await call("stats", { budget: 999999999 });
  check("stats budget 超阈值 → warn:budget_exceeded + over（未超则不带）",
    stOver.status === 200 && stOver.json?.budget === 1 &&
      stOver.json?.warn === "budget_exceeded" &&
      stOver.json?.over === (stOver.json?.estTokens - 1) && stOver.json?.over > 0 &&
      stUnder.status === 200 && stUnder.json?.warn === undefined && stUnder.json?.over === undefined,
    `estTokens=${stOver.json?.estTokens} over=${stOver.json?.over} ` +
      `未超=${JSON.stringify({ warn: stUnder.json?.warn, over: stUnder.json?.over })}`);

  // (7) reset：清零后重新累计
  const stReset = await call("stats", { reset: true });
  const afterResetPing = await call("ping");
  const st2 = await call("stats");
  check("stats reset:true 清零（calls/bytes/estTokens/byTool 归零，之后重新累计）",
    stReset.status === 200 && stReset.json?.calls === 0 && stReset.json?.bytesIn === 0 &&
      stReset.json?.bytesOut === 0 && stReset.json?.estTokens === 0 &&
      Object.keys(stReset.json?.byTool || {}).length === 0 &&
      afterResetPing.json?.ok === true &&
      st2.json?.calls === 1 && st2.json?.byTool?.ping?.calls === 1,
    "reset=" + JSON.stringify({
      calls: stReset.json?.calls, bytesIn: stReset.json?.bytesIn,
      bytesOut: stReset.json?.bytesOut, estTokens: stReset.json?.estTokens, byTool: stReset.json?.byTool
    }) + " 之后 calls=" + st2.json?.calls + " byTool=" + Object.keys(st2.json?.byTool || {}).join("|"));

  // (8) open_diff：原文件 vs 替换后的虚拟文档（untitled），一个字节都不落盘
  const quietBefore = fs.readFileSync(path.join(tmpWs, "quiet.txt"), "utf8");
  const od = await call("open_diff", { path: "quiet.txt", start: 0, end: 7, text: "NOTHING" });
  const quietAfter = fs.readFileSync(path.join(tmpWs, "quiet.txt"), "utf8");
  const diffCall = (vscodeStub.commands.__calls || []).filter((c) => c[0] === "vscode.diff").pop();
  check("open_diff 返回 ok（左=原文件、右=untitled 虚拟文档，文件不被改动）",
    od.status === 200 && od.json?.ok === true && od.json?.opened === true &&
      od.json?.path === "quiet.txt" &&
      od.json?.range?.startLine === 1 && od.json?.range?.endLine === 1 &&
      quietAfter === quietBefore &&
      !!diffCall && diffCall.length === 4 &&
      diffCall[1]?.scheme === "file" && diffCall[2]?.scheme === "untitled",
    `status=${od.status} body=${JSON.stringify(od.json)} 文件未变=${quietAfter === quietBefore} ` +
      `diff左=${diffCall && diffCall[1] && diffCall[1].scheme} diff右=${diffCall && diffCall[2] && diffCall[2].scheme}`);

  // ==========================================================================
  // 0.4.0：多区间原子替换 / 只定位文件 / 账本落盘（6 条，旧断言一条未放宽）
  // ==========================================================================

  // (1) 多区间：一次改 3 处，只构造一个 WorkspaceEdit（内部按 start 降序，前面替换不影响后面偏移）；
  //     任一条不合格 → 400 bad_edits 且整批不改（先全量校验，再构造编辑）。
  const v4Rel = "multi.txt";
  const v4Abs = path.join(tmpWs, v4Rel);
  fs.writeFileSync(v4Abs, ["alpha = 1", "beta = 2", "gamma = 3", "delta = 4", "epsilon = 5"].join("\n") + "\n", "utf8");
  const v4Src = fs.readFileSync(v4Abs, "utf8");
  const v4Pick = (needle) => {
    const cur = fs.readFileSync(v4Abs, "utf8");
    const at = cur.indexOf(needle);
    return { start: at, end: at + needle.length };
  };
  const v4Ok = await call("apply_patch", {
    path: v4Rel,
    edits: [
      Object.assign(v4Pick("alpha = 1"), { text: "alpha = 100" }),
      Object.assign(v4Pick("gamma = 3"), { text: "gamma = 300" }),
      Object.assign(v4Pick("epsilon = 5"), { text: "epsilon = 500" })
    ]
  });
  const v4After = fs.readFileSync(v4Abs, "utf8");
  const v4Want = v4Src
    .replace("alpha = 1", "alpha = 100")
    .replace("gamma = 3", "gamma = 300")
    .replace("epsilon = 5", "epsilon = 500");
  const v4BeforeBad = fs.readFileSync(v4Abs, "utf8");
  const v4Bad = await call("apply_patch", {
    path: v4Rel,
    edits: [
      Object.assign(v4Pick("alpha = 100"), { text: "alpha = 111" }),
      { start: 0, end: 999999, text: "X" }
    ]
  });
  const v4AfterBad = fs.readFileSync(v4Abs, "utf8");
  check("apply_patch edits 一次改 3 处且原子（一个 WorkspaceEdit；任一条越界 → 400 bad_edits 且整批不改）",
    v4Ok.status === 200 && v4Ok.json?.ok === true && v4Ok.json?.count === 3 &&
      Array.isArray(v4Ok.json?.changed) && v4Ok.json.changed.length === 3 && v4Ok.json?.saved === true &&
      v4Ok.json?.delta === 6 && v4After === v4Want &&
      v4Bad.status === 400 && v4Bad.json?.error === "bad_edits" &&
      Array.isArray(v4Bad.json?.conflicts) &&
      v4Bad.json.conflicts.some((c) => c.index === 1 && c.reason === "out_of_bounds") &&
      v4AfterBad === v4BeforeBad,
    `3处=${v4Ok.status}/${v4Ok.json?.count} delta=${v4Ok.json?.delta} 内容对=${v4After === v4Want} ` +
      `越界=${v4Bad.status}/${v4Bad.json?.error} conflicts=${JSON.stringify(v4Bad.json?.conflicts)} ` +
      `整批未改=${v4AfterBad === v4BeforeBad}`);

  // (2) 重叠：两条区间相交 → 400 bad_edits，conflicts 指出 overlap 的两个下标
  const v4Ov = await call("apply_patch", {
    path: v4Rel,
    edits: [{ start: 0, end: 5, text: "A" }, { start: 3, end: 8, text: "B" }]
  });
  check("apply_patch edits 区间重叠 → 400 bad_edits（conflicts 两项 overlap，文件不改）",
    v4Ov.status === 400 && v4Ov.json?.error === "bad_edits" &&
      Array.isArray(v4Ov.json?.conflicts) && v4Ov.json.conflicts.length === 2 &&
      v4Ov.json.conflicts.every((c) => c.reason === "overlap") &&
      v4Ov.json.conflicts.map((c) => c.index).sort().join(",") === "0,1" &&
      fs.readFileSync(v4Abs, "utf8") === v4Want,
    `status=${v4Ov.status} error=${v4Ov.json?.error} conflicts=${JSON.stringify(v4Ov.json?.conflicts)}`);

  // (3) dryRun：wouldChange 是数组（每条 index/start/end/old/new/delta），一个字节都不落盘
  const v4Dry = await call("apply_patch", {
    path: v4Rel,
    edits: [
      Object.assign(v4Pick("alpha = 100"), { text: "alpha = ONE" }),
      Object.assign(v4Pick("delta = 4"), { text: "delta = FOUR" })
    ],
    dryRun: true
  });
  const v4Would = v4Dry.json?.wouldChange;
  check("apply_patch edits dryRun 回 wouldChange 数组（index/start/end/old/new/delta，文件不改）",
    v4Dry.status === 200 && v4Dry.json?.dryRun === true && Array.isArray(v4Would) && v4Would.length === 2 &&
      Object.keys(v4Would[0]).sort().join(",") === "delta,end,index,new,old,start" &&
      v4Would[0].index === 0 && v4Would[0].old === "alpha = 100" && v4Would[0].new === "alpha = ONE" &&
      v4Would[0].delta === ("alpha = ONE".length - "alpha = 100".length) &&
      v4Would[1].index === 1 && v4Would[1].old === "delta = 4" &&
      fs.readFileSync(v4Abs, "utf8") === v4Want,
    `status=${v4Dry.status} wouldChange=${JSON.stringify(v4Would)}`);

  // (4) filesOnly：只定位文件，一个行内容字节都不回
  const v4Fo = await call("grep", { pattern: "NEEDLE", glob: "**/many.txt", filesOnly: true });
  check("grep filesOnly 只回文件摘要（{ok,count,files:[{path,count}],hitCount}，不含行内容）",
    v4Fo.status === 200 && v4Fo.json?.ok === true && v4Fo.json?.count === 1 &&
      Array.isArray(v4Fo.json?.files) && v4Fo.json.files.length === 1 &&
      v4Fo.json.files[0].path === "many.txt" && v4Fo.json.files[0].count === 500 &&
      Object.keys(v4Fo.json.files[0]).sort().join(",") === "count,path" &&
      v4Fo.json?.hitCount === 500 && v4Fo.json?.truncated === true &&
      v4Fo.json?.matches === undefined && v4Fo.json?.top === undefined &&
      v4Fo.text.indexOf("命中行") === -1,
    `status=${v4Fo.status} body=${JSON.stringify(v4Fo.json)} 无行内容=${v4Fo.text.indexOf("命中行") === -1}`);

  // (5) perFile：单文件最多留 N 条（到顶只跳这一文件，别的文件照常扫）
  const v4Pa = "pf-a.txt";
  const v4Pb = "pf-b.txt";
  for (const f of [v4Pa, v4Pb]) {
    fs.writeFileSync(path.join(tmpWs, f), Array.from({ length: 4 }, (_, i) => `PFHIT ${i + 1}`).join("\n") + "\n", "utf8");
  }
  const v4Pf = await call("grep", { pattern: "PFHIT", glob: "**/pf-*.txt", perFile: 2, filesOnly: true });
  const v4PfJson = await call("grep", { pattern: "PFHIT", glob: "**/pf-*.txt", perFile: 2, format: "json" });
  const v4PfMatches = Array.isArray(v4PfJson.json?.matches) ? v4PfJson.json.matches : [];
  check("grep perFile 单文件只留 N 条（每文件各 2 条，其他文件照常扫）",
    v4Pf.status === 200 && v4Pf.json?.count === 2 && v4Pf.json?.hitCount === 4 &&
      v4Pf.json?.perFile === 2 && v4Pf.json?.trimmed === true &&
      Array.isArray(v4Pf.json.files) && v4Pf.json.files.every((f) => f.count === 2) &&
      v4PfJson.status === 200 && v4PfJson.json?.count === 4 && v4PfMatches.length === 4 &&
      v4PfMatches.filter((m) => m[0] === v4Pa).length === 2 &&
      v4PfMatches.filter((m) => m[0] === v4Pb).length === 2,
    `filesOnly=${JSON.stringify(v4Pf.json)} json.count=${v4PfJson.json?.count} ` +
      `matches=${JSON.stringify(v4PfMatches)}`);

  // (6) stats 落盘：一天一行、同日覆盖不重复；report:day 合并内存+文件；reset 先写盘再归零
  const v4Today = (() => {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
  })();
  const v4StatsFile = path.join(tmpWs, ".vscode-mcp-stats.jsonl");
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
    v4Day1.status === 200 && v4Day1.json?.report === "day" && v4Day1.json?.date === v4Today &&
      v4Lines1.length === 1 && JSON.parse(v4Lines1[0]).date === v4Today &&
      v4Lines2.length === 1 &&
      Object.keys(v4Row2).sort().join(",") === "byTool,bytesIn,bytesOut,calls,date,estTokens" &&
      v4Row2.calls === v4Day2.json?.calls && v4Row2.calls > v4Day1.json?.calls &&
      v4Reset.status === 200 && v4Reset.json?.calls === 0 && Object.keys(v4Reset.json?.byTool || {}).length === 0 &&
      v4Lines3.length === 1 && v4Row3.calls === v4Day3.json?.calls && v4Day3.json?.calls > 0 &&
      v4Day3.json?.session?.calls === 0,
    `day1=${v4Day1.json?.calls} day2=${v4Day2.json?.calls} 行数=${v4Lines2.length} row2=${JSON.stringify(v4Row2)} ` +
      `resetCalls=${v4Reset.json?.calls} day3=${v4Day3.json?.calls} 行数3=${v4Lines3.length} ` +
      `session=${JSON.stringify(v4Day3.json?.session)}`);

  // ---------- 0.2.0：字节对比（同一改动：只看 vs 真改；同一命中：回读几行 vs 整文件） ----------
  console.log("\n=== 0.2.0 字节对比（实测响应字节） ===");
  const mFile = "measure.txt";
  fs.writeFileSync(path.join(tmpWs, mFile), Array.from({ length: 200 }, (_, i) => `line ${i + 1} value = ${i * 3} const NEEDLE2;`).join("\n") + "\n", "utf8");
  const mOldText = "line 50 value = 147 const NEEDLE2;";
  const mStart = fs.readFileSync(path.join(tmpWs, mFile), "utf8").indexOf(mOldText);
  const mNewText = "line 50 value = 147 /* tuned later */ const NEEDLE2;";
  const mDry = await call("apply_patch", { path: mFile, start: mStart, end: mStart + mOldText.length, text: mNewText, dryRun: true });
  const mPeek = await call("read_file", { path: mFile, start: 51, end: 51, format: "json" });
  const mReal = await call("apply_patch", { path: mFile, start: mStart, end: mStart + mOldText.length, text: mNewText });
  console.log(`  同一改动（${mOldText.length}B -> ${mNewText.length}B）：先看清再改的两步法 ${mPeek.text.length}B(read_file) + ${mReal.text.length}B(patch) = ${mPeek.text.length + mReal.text.length}B  ->  dryRun 一步 ${mDry.text.length}B`);
  const wholeRead = await call("read_file", { path: "many.txt", maxBytes: 4194304 });
  const wholeLen = Buffer.byteLength(fs.readFileSync(path.join(tmpWs, "many.txt"), "utf8"), "utf8");
  console.log(`  读整文件 many.txt（${wholeLen}B 文件）  read_file ${wholeRead.text.length}B  ->  fromGrep(±2 行) ${fgText.text.length}B  ` +
    `省 ${pct(wholeRead.text.length, fgText.text.length)}%`);
  const gLegacyAgain = await call("grep", { pattern: "NEEDLE", glob: "**/many.txt", legacy: true });
  console.log(`  同一次查找  旧法 grep 500 条对象数组 ${gLegacyAgain.text.length}B  ->  toFile 响应 ${gDump.text.length}B  ->  fromGrep 回读第 3 条 ${fgText.text.length}B`);

  // ---------- 0.4.0：字节对比（一次改 3 处 vs 单区间改 3 次；只定位 vs 回行内容） ----------
  const v4mRel = "measure040.txt";
  const v4mAbs = path.join(tmpWs, v4mRel);
  const v4mBody = () => Array.from({ length: 60 }, (_, i) => `k${i + 1} = ${i * 11}`).join("\n") + "\n";
  const v4Byte = (r) => Buffer.byteLength(r.text, "utf8");
  const v4Needles = ["k3 = 22", "k20 = 209", "k51 = 550"];
  fs.writeFileSync(v4mAbs, v4mBody(), "utf8");
  let v4SingleSum = 0;
  for (const needle of v4Needles) {
    const cur = fs.readFileSync(v4mAbs, "utf8");
    const at = cur.indexOf(needle);
    const r = await call("apply_patch", { path: v4mRel, start: at, end: at + needle.length, text: needle + " // tuned" });
    v4SingleSum += v4Byte(r);
  }
  fs.writeFileSync(v4mAbs, v4mBody(), "utf8");
  const v4mSrc2 = fs.readFileSync(v4mAbs, "utf8");
  const v4mRanges = v4Needles.map((needle) => {
    const at = v4mSrc2.indexOf(needle);
    return { start: at, end: at + needle.length, text: needle + " // tuned" };
  });
  const v4MultiOne = await call("apply_patch", { path: v4mRel, edits: v4mRanges });
  const v4MultiBytes = v4Byte(v4MultiOne);
  console.log(`  改 3 处（同一文件，3 段各 +9B）：单区间 3 次 ${v4SingleSum}B  ->  edits 一次 ${v4MultiBytes}B  ` +
    `省 ${pct(v4SingleSum, v4MultiBytes)}%`);
  const v4FullHits = await call("grep", { pattern: "NEEDLE", glob: "**/many.txt", maxHits: 500 });
  const v4Only = await call("grep", { pattern: "NEEDLE", glob: "**/many.txt", filesOnly: true });
  console.log(`  同一次查找（600 命中，取 500）：回行内容 ${v4Byte(v4FullHits)}B  ->  filesOnly 只定位 ${v4Byte(v4Only)}B  ` +
    `省 ${pct(v4Byte(v4FullHits), v4Byte(v4Only))}%`);
} finally {
  try { await ext.deactivate(); } catch (e) { /* ignore */ }
}

const pass = results.filter((r) => r.pass).length;
console.log(`\n=== ${pass}/${results.length} passed ===`);
fs.writeFileSync(path.join(process.cwd(), "mcp-slim-result.json"),
  JSON.stringify({ at: new Date().toISOString(), pass, total: results.length, results }, null, 1), "utf8");
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* ignore */ }
process.exit(pass === results.length ? 0 : 1);
