'use strict';

/**
 * vscode-mcp
 * 把 VS Code 的编辑器能力开成一个只监听 127.0.0.1 的本地 HTTP 服务，
 * 供多智能体（agy / codex / DSH ...）以 POST /call 的形式调用。
 *
 * 设计约束（刻意的）：
 *  - 只跑 POST /call，只认 x-token，token 每次激活随机生成并落盘到工作区根。
 *  - 所有路径解析后必须落在工作区根内，绝对路径与 ".." 一律拒绝。
 *  - 不实现任何任意 shell 执行；唯一能“执行”的是 vscode.tasks 里已声明的任务。
 *  - 每次调用向工作区根 .vscode-mcp.log 追加一行 JSON 审计。
 *
 * 响应契约（0.0.3：默认纯文本 + 字节硬上限，再压一档 token）：
 *  - read_file 默认直接回纯文本（Content-Type: text/plain），不套 JSON；
 *    显式 format:"json" 才回 {ok,path,text,start,end,totalLines}。
 *  - read_file 新增 maxBytes（默认 65536=64KB，硬上限 4MB）：按字节截断且不切断
 *    UTF-8 多字节字符；发生截断时额外回 {truncated:true, bytes, fileBytes}。
 *  - grep 默认同样回纯文本（每行 path:line:text）；format:"json" 才回
 *    {ok,pattern,glob,count,truncated,maxHits,matches:[[path,line,text]]}，
 *    maxHits 默认 20、硬上限 500。
 *  - legacy:true 一律强制 JSON（read_file 附 content、grep 回旧对象数组），旧客户端零变化。
 *  - 审计日志在原有 {t,tool,args,ok,ms} 之外，对 apply_patch / diagnostics 追加 loc
 *    子对象（指向位置）；read_file 不记 loc（噪音）。
 *
 * 响应契约（0.1.0：选区闭环 + grep 落盘，把「改一段代码」的上下文压到一个选区的量级）：
 *  - read_file fromSelection:true → 读 vscode.window.activeTextEditor 的选区，回
 *    {ok,path,text,languageId,range:{startLine,endLine,startChar,endChar}}（行号 1-based）；
 *    format:"text"（默认）直接回选区纯文本。无活动编辑器 → 400 no_editor；选区为空 → 400 no_selection。
 *  - apply_patch fromSelection:true → 用 text 替换当前活动编辑器的选区（WorkspaceEdit + save），
 *    回 {ok,changed:{target,rangeStart,rangeEnd,insertedLen}}（range 为 1-based 行号，含端点）。
 *  - set_selection {path,startLine,endLine} → 打开文件并设置选区（1-based，含端点），
 *    回 {ok,path,range:{startLine,endLine}}。既是测试入口，也让 agent 能把位置「指」给人看。
 *  - grep toFile:true → 完整命中写 <工作区>/.vscode-mcp-grep/<YYYYMMDD-HHmmss>.json，
 *    响应收缩为 {ok,file,count,truncated,top:[[path,line,text],…]}，top 默认 5（硬上限 50）。
 *    不传 toFile 时行为与 0.0.3 逐字节一致。
 *
 * 响应契约（0.2.0：省 token 的第四档 —— 先看再改、只读命中行、留痕自动化）：
 *  - apply_patch dryRun:true → 一个字节都不落盘，回
 *    {ok, dryRun:true, wouldChange:{path, range:{startLine, endLine}, old, new, delta}}；
 *    行号 1-based；old = 将被替换的原文（截断到 2000 字符），new = 新文本（同样截断）。
 *    审计里该次调用记 loc:{target, rangeStart, rangeEnd, dryRun:true}，不记 insertedLen。
 *    不传 dryRun 时行为与 0.1.0 逐字节一致（仍回 changed 结构）。
 *  - read_file fromGrep:{file, line, context} → 从 grep 落盘的 JSON 里取第 line 条命中
 *    （数组下标 line-1），读它指向的文件第 (line-context)…(line+context) 行；
 *    context 默认 2、上限 20；file 必须落在工作区 .vscode-mcp-grep/ 内，越界/不存在/
 *    下标越界一律 400 bad_grep_file。回 {ok, path, line, text, range:{startLine, endLine}}；
 *    format:"text"（默认）直接回这几行纯文本。
 *  - apply_patch / diagnostics log:true → 向工作区 .vscode-mcp-eng-log.jsonl 追加一行
 *    {ts, project, type, summary, refs}（type: patch / diag，project 取工作区目录名，
 *    refs 形如 "<相对路径>:<起始行>-<结束行>"），供 flush-eng-log.mjs 批量并入统一工程日志。
 *
 * 响应契约（0.3.0：多根工作区 + 批量回读 + 账本 + 差异预览）：
 *  - 多根：遍历 vscode.workspace.workspaceFolders，**跳过 fs 上不存在的根**（0.2.0 只看
 *    workspaceFolders[0]，第一个根被删掉时整桥不启动 —— 今天踩到的真实 bug）。
 *    每个存在的根各写自己的 .vscode-mcp.json（含 name/path/port/token/version/roots）。
 *    有效根为 0 时不启服务，只写一条警告日志（不抛异常）。
 *  - 所有工具新增可选 root：按根目录名（如 hack）或路径精确/前缀/后缀匹配；
 *    不传 = 第一个存在且可写的根。匹配不到 → 400 bad_root。
 *  - roots → {ok, roots:[{name,path,port,exists}]}（不存在的根也列出来，exists:false、port:0）。
 *  - read_file fromGrep 新增 lines:[n1,n2,...] 批量回读（最多 20 条），
 *    回 {ok, hits:[{line, path, text, range}]}；不传 lines 时单条 line 用法逐字节不变。
 *  - stats → {ok, calls, bytesIn, bytesOut, estTokens, byTool:{tool:{calls,bytes,estTokens}}, since}；
 *    reset:true 清零；budget:<number> 且 estTokens 超阈值时加 warn:"budget_exceeded" 与 over。
 *    estTokens 估算：ASCII 4 字符/token、CJK 1.5 字符/token（与 cost-model.mjs 同一口径，
 *    按响应体计）。账本只在内存累计，进程重启清零；stats 调用自身不计入账本。
 *  - open_diff {path, start, end, text} → 用 vscode.diff 打开「原文件」vs「替换后的虚拟文档」
 *    （右值用 vscode.workspace.openTextDocument({content, language}) 造），
 *    回 {ok, opened:true, path, range}。用途：dryRun 之后让人眼在编辑器里确认。
 *
 * 响应契约（0.4.0：一次改多处 / 只定位文件 / 账本落盘）：
 *  - apply_patch edits:[{start,end,text},…]（1..50 条）→ 多区间原子替换。
 *    与单区间参数（start/end/text/fromSelection）互斥（同传 → 400 bad_edits）。
 *    校验 start<=end、0<=start<=文件长度、区间互不重叠；任何一条不合格 → 400 bad_edits
 *    且 conflicts 列出每一项（index/reason/…），**一个字节都不改**（先全量校验再构造编辑）。
 *    通过校验后只构造**一个** WorkspaceEdit，内部按 start **降序** edit.replace，
 *    因此前面替换不会让后面的偏移漂移；一次 applyEdit，失败即整批不生效。
 *    dryRun:true → {ok, dryRun:true, wouldChange:[{index,start,end,old,new,delta},…]}（按 index 原序）。
 *    log:true → refs 记 "文件:起行-止行;文件:起行-止行"（多条分号分隔）。
 *  - grep filesOnly:true → {ok, count, files:[{path,count}], hitCount}，不返回任何行内容；
 *    perFile:N（默认 0=不限，硬上限 100）→ 单文件最多保留 N 条命中（不截断其他文件）。
 *    两者可与 toFile 共存：落盘仍是完整命中，响应换成 filesOnly 摘要（仍带 file）。
 *  - stats 落盘 → 工作区 .vscode-mcp-stats.jsonl，一天一行
 *    {date,calls,bytesIn,bytesOut,estTokens,byTool}；同日反复写覆盖该行，不追加重复行
 *    （多根窗口里每个根各一份，账本跟着调用解析出的根走，切根不会把 A 的调用算进 B 的账）。
 *    stats {report:"day"} → 今日累计（内存会话 + 文件基线合并）；stats {reset:true} →
 *    先把当日行写盘，再把会话账本归零（日账本保留，供对账）。
 */

const vscode = require('vscode');
const http = require('http');
const os = require('os');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const HOST = '127.0.0.1';
const STATE_FILE = '.vscode-mcp.json';
const LOG_FILE = '.vscode-mcp.log';
const GITIGNORE_FILE = '.gitignore';
const IGNORE_GLOB = '**/{.git,node_modules,.vscode-mcp.log,.vscode-mcp-grep,.vscode-mcp-stats.jsonl}/**';
const GREP_DIR = '.vscode-mcp-grep'; // 0.1.0：grep toFile 的落盘目录（已写进 .gitignore）
const ENG_LOG_FILE = '.vscode-mcp-eng-log.jsonl'; // 0.2.0：log:true 的桥内待并轨日志
const ENG_LOG_DONE_FILE = '.vscode-mcp-eng-log.done.jsonl'; // 0.2.0：flush 成功后的去处
const WARN_LOG_FILE = 'vscode-mcp-warning.log'; // 0.3.0：0 个有效根时的警告日志（落在 os.tmpdir()）
const BOOT_LOG_FILE = 'vscode-mcp-boot.log'; // 0.3.0：启动自检（activate 到底跑没跑、看到哪些根）
const STATS_FILE = '.vscode-mcp-stats.jsonl'; // 0.4.0：一天一行的落盘账本（同日覆盖，不追加重复行）

const VERSION = '0.4.0';

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_READ_BYTES = 4 * 1024 * 1024; // 单文件读取上限（超过直接 file_too_large）
const READ_BYTES_DEFAULT = 64 * 1024; // 0.0.3 read_file 默认返回上限 64KB
const READ_BYTES_MAX = 4 * 1024 * 1024; // maxBytes 硬上限 4MB
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
const MAX_GREP_HITS = 200; // legacy:true 时的旧默认上限
const GREP_HITS_DEFAULT = 20; // 0.0.3 默认上限（0.0.2 是 50）
const GREP_HITS_MAX = 500; // maxHits 硬上限
const GREP_TOP_DEFAULT = 5; // 0.1.0：grep toFile:true 时响应里 top 的默认条数
const GREP_TOP_MAX = 50; // 0.1.0：top 硬上限
const DRY_TEXT_LIMIT = 2000; // 0.2.0：dryRun 回包里的 old/new 截断到 2000 字符
const FROM_GREP_CONTEXT_DEFAULT = 2; // 0.2.0：fromGrep 默认上下各 2 行
const FROM_GREP_CONTEXT_MAX = 20; // 0.2.0：fromGrep context 硬上限
const FROM_GREP_LINES_MAX = 20; // 0.3.0：fromGrep 批量回读一次最多 20 条命中
const MAX_EDITS = 50; // 0.4.0：apply_patch edits 一次最多 50 条（1..50）
const PER_FILE_MAX = 100; // 0.4.0：grep perFile 硬上限（0=不限）
const MAX_LIST_FILES = 2000;

let server = null;
let rootDir = ''; // 0.3.0：本次调用解析出的根（per-call，未传 root 时 = defaultRootDir）
let defaultRootDir = ''; // 0.3.0：第一个存在且可写的根
let rootList = []; // 0.3.0：[{name, path, exists, writable}]（含不存在的根，用于 roots 工具）
let token = '';
let port = 0;
let startedAt = '';

// 0.3.0：内存账本（不落盘；进程重启清零）。stats 调用自身不计入。
const STATS = {
  calls: 0,
  bytesIn: 0,
  bytesOut: 0,
  estTokens: 0,
  since: new Date().toISOString(),
  byTool: {}
};

/** 带错误码的工具异常：code 直接回给调用方，status 决定 HTTP 码。
 *  0.4.0：details 会被并进错误响应体（如 bad_edits 的 conflicts 列表）。 */
class ToolError extends Error {
  constructor(code, status, details) {
    super(code);
    this.code = code;
    this.status = status || 400;
    this.details = details && typeof details === 'object' ? details : null;
  }
}

// ---------------------------------------------------------------------------
// 路径安全
// ---------------------------------------------------------------------------

function isInsideRoot(absPath) {
  const a = process.platform === 'win32' ? absPath.toLowerCase() : absPath;
  const r = process.platform === 'win32' ? rootDir.toLowerCase() : rootDir;
  if (a === r) return true;
  return a.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

/**
 * 把工具传来的相对路径解析成工作区内的绝对路径。
 * 绝对路径、盘符路径、任何 ".." 段 → outside_workspace。
 */
function resolveInside(p) {
  if (typeof p !== 'string' || p.trim() === '') {
    throw new ToolError('bad_path', 400);
  }
  if (p.indexOf('\0') !== -1) throw new ToolError('bad_path', 400);
  if (path.isAbsolute(p) || /^[a-zA-Z]:/.test(p) || p.startsWith('\\\\') || p.startsWith('//')) {
    throw new ToolError('outside_workspace', 400);
  }
  const segments = p.split(/[\\/]+/);
  for (const seg of segments) {
    if (seg === '..') throw new ToolError('outside_workspace', 400);
  }
  const normalized = segments.filter((s) => s !== '' && s !== '.').join(path.sep);
  const abs = path.resolve(rootDir, normalized);
  if (!isInsideRoot(abs)) throw new ToolError('outside_workspace', 400);
  return abs;
}

/** 工作区绝对路径 → 相对路径（统一用 /）。 */
function relPath(absPath) {
  const rel = path.relative(rootDir, absPath);
  return rel.split(path.sep).join('/');
}

// ---------------------------------------------------------------------------
// 0.3.0：多根工作区
// ---------------------------------------------------------------------------

const IS_WIN = process.platform === 'win32';

/** 路径比较口径：统一正斜杠、去尾斜杠，Windows 下不分大小写。 */
function normPathForMatch(p) {
  const s = String(p).replace(/[\\/]+/g, '/').replace(/\/+$/, '');
  return IS_WIN ? s.toLowerCase() : s;
}

/** 名字比较口径：Windows 下不分大小写。 */
function normNameForMatch(s) {
  const t = String(s).trim();
  return IS_WIN ? t.toLowerCase() : t;
}

/**
 * 收集工作区里的根。**不存在的根保留在列表里但 exists:false**，
 * 这样 roots 工具能如实报出来，而默认根/root 解析只认 exists:true 的。
 */
function collectRoots() {
  const folders = (vscode.workspace.workspaceFolders || []).filter(
    (f) => f && f.uri && f.uri.scheme === 'file'
  );
  const out = [];
  for (const folder of folders) {
    const abs = folder.uri.fsPath;
    const name = typeof folder.name === 'string' && folder.name !== '' ? folder.name : path.basename(abs);
    let exists = false;
    let writable = false;
    try {
      exists = fs.existsSync(abs) && fs.statSync(abs).isDirectory();
    } catch (e) {
      exists = false;
    }
    if (exists) {
      try {
        fs.accessSync(abs, fs.constants.W_OK);
        writable = true;
      } catch (e) {
        writable = false;
      }
    }
    if (!exists) {
      // 关键修复：0.2.0 只看 workspaceFolders[0]，第一个根被删掉就整桥不启动
      console.warn('[vscode-mcp] 跳过不存在的根: ' + abs + '（name=' + name + '）');
    }
    out.push({ name: name, path: abs, exists: exists, writable: writable });
  }
  return out;
}

/**
 * 解析 root 参数：按根目录名 → basename → 路径精确 → 路径前缀 → 路径后缀。
 * 不传（或空串）= defaultRootDir（第一个存在且可写的根）。
 */
function pickRootDir(argRoot) {
  const alive = rootList.filter((r) => r.exists);
  if (argRoot === undefined || argRoot === null || String(argRoot).trim() === '') {
    if (defaultRootDir === '') throw new ToolError('no_root', 400);
    return defaultRootDir;
  }
  if (alive.length === 0) throw new ToolError('no_root', 400);

  const wantName = normNameForMatch(argRoot);
  const wantPath = normPathForMatch(argRoot);

  let hit = alive.find((r) => normNameForMatch(r.name) === wantName);
  if (hit) return hit.path;
  hit = alive.find((r) => normNameForMatch(path.basename(r.path)) === wantName);
  if (hit) return hit.path;
  hit = alive.find((r) => normPathForMatch(r.path) === wantPath);
  if (hit) return hit.path;
  if (wantPath !== '') {
    hit = alive.find((r) => normPathForMatch(r.path).startsWith(wantPath));
    if (hit) return hit.path;
    hit = alive.find((r) => normPathForMatch(r.path).endsWith(wantPath));
    if (hit) return hit.path;
  }
  throw new ToolError('bad_root', 400);
}

/** roots 工具的响应体：不存在的根也列出来（exists:false、port:0）。 */
function rootsPayload() {
  return rootList.map((r) => ({
    name: r.name,
    path: r.path,
    port: r.exists && port ? port : 0,
    exists: r.exists
  }));
}

/**
 * 0.3.0：实时校正根的 exists/writable。
 * 为什么要这个：VS Code 在**开窗时**就会把不存在的根剔掉，所以 activate 里通常看不到坏根；
 * 但根可能在开窗之后才被删（rm -rf / 挪目录），这时 roots 必须如实报 exists:false，
 * 默认根也要自己换到下一个活着的根 —— 不然下一次调用就砸在一个不存在的目录上。
 */
function refreshRoots() {
  if (rootList.length === 0) return;
  for (const r of rootList) {
    let exists = false;
    let writable = false;
    try {
      exists = fs.existsSync(r.path) && fs.statSync(r.path).isDirectory();
    } catch (e) {
      exists = false;
    }
    if (exists) {
      try {
        fs.accessSync(r.path, fs.constants.W_OK);
        writable = true;
      } catch (e) {
        writable = false;
      }
    }
    if (r.exists && !exists) {
      console.warn('[vscode-mcp] 根已消失，后续调用会跳过它: ' + r.path);
      bootLog('root vanished: ' + r.path);
    }
    r.exists = exists;
    r.writable = writable;
  }
  const alive = rootList.filter((r) => r.exists);
  if (alive.length === 0) return;
  const current = alive.find((r) => r.path === defaultRootDir);
  defaultRootDir = current ? current.path : (alive.find((r) => r.writable) || alive[0]).path;
}

/** 0.3.0：启动自检日志（os.tmpdir()/vscode-mcp-boot.log）。排查「窗口起了但桥没起」时先看它。 */
function bootLog(msg) {
  const line = new Date().toISOString() + ' [pid ' + process.pid + '] ' + msg + '\n';
  try {
    fs.appendFileSync(path.join(os.tmpdir(), BOOT_LOG_FILE), line, 'utf8');
  } catch (e) {
    /* 自检日志失败不影响启动 */
  }
}

/** 0 个有效根：写一条警告日志，不抛异常，也不启服务。 */
function warnNoRoots() {
  const detail = rootList.length === 0
    ? '当前窗口没有打开任何工作区文件夹'
    : '工作区里的根全部不存在: ' + rootList.map((r) => r.path).join(' , ');
  const line = JSON.stringify({
    t: new Date().toISOString(),
    version: VERSION,
    warn: 'no_valid_root',
    detail: detail,
    roots: rootsPayload()
  }) + '\n';
  let warnPath = '';
  try {
    warnPath = path.join(os.tmpdir(), WARN_LOG_FILE);
    fs.appendFileSync(warnPath, line, 'utf8');
  } catch (e) {
    warnPath = '(写警告日志失败: ' + ((e && e.message) || e) + ')';
  }
  console.warn('[vscode-mcp] ' + detail + ' —— 服务未启动（不抛异常），警告已记到 ' + warnPath);
  try {
    if (vscode.window && typeof vscode.window.showWarningMessage === 'function') {
      vscode.window.showWarningMessage('vscode-mcp: ' + detail + '，服务未启动');
    }
  } catch (e) {
    /* 通知失败不影响 */
  }
}


// ---------------------------------------------------------------------------
// 审计
// ---------------------------------------------------------------------------

function summarizeArgs(args) {
  const copy = {};
  if (args && typeof args === 'object') {
    for (const k of Object.keys(args)) {
      const v = args[k];
      if (typeof v === 'string' && v.length > 160) {
        copy[k] = v.slice(0, 160) + '…(' + v.length + ' chars)';
      } else {
        copy[k] = v;
      }
    }
  }
  let s;
  try {
    s = JSON.stringify(copy);
  } catch (e) {
    s = '{"_":"unserializable"}';
  }
  if (typeof s !== 'string') s = String(s);
  if (s.length > 400) s = s.slice(0, 400) + '…';
  return s;
}

/**
 * 审计行：原有 {t,tool,args,ok,ms} 字段一个不动，只对会“指向某处”的工具追加 loc 子对象。
 *  - apply_patch → {target, rangeStart, rangeEnd, insertedLen}
 *  - diagnostics → {target: path || "(all)", count}
 *  - read_file   → 不记（噪音）
 */
function audit(tool, args, ok, ms, loc) {
  const entry = {
    t: new Date().toISOString(),
    tool: tool || '',
    args: summarizeArgs(args),
    ok: !!ok,
    ms: ms
  };
  if (loc) entry.loc = loc;
  const line = JSON.stringify(entry);
  try {
    fs.appendFileSync(path.join(rootDir, LOG_FILE), line + '\n', 'utf8');
  } catch (e) {
    /* 审计失败不影响主流程 */
  }
}

/** 计算本次调用的「指向位置」；不属于 loc 类别的工具返回 undefined。 */
function buildLoc(tool, args, result, ok) {
  if (tool === 'apply_patch') {
    // 0.4.0：多区间 —— 记目标与条数（逐条字符区间留在响应里，审计只记可核对的最小集）
    if (args && Array.isArray(args.edits)) {
      const list = ok && result
        ? (Array.isArray(result.wouldChange) ? result.wouldChange : (Array.isArray(result.changed) ? result.changed : []))
        : [];
      const loc = {
        target: typeof args.path === 'string' ? args.path : '',
        count: list.length
      };
      if (Number.isFinite(result && result.delta)) loc.delta = result.delta;
      if (args.dryRun === true) loc.dryRun = true;
      return loc;
    }
    // 0.2.0：dryRun 的调用没有落盘，loc 记 dryRun:true，且不记 insertedLen
    if (args && args.dryRun === true) {
      const would = ok && result && result.wouldChange ? result.wouldChange : null;
      const wr = would && would.range ? would.range : null;
      return {
        target: would && typeof would.path === 'string'
          ? would.path
          : (typeof args.path === 'string' ? args.path : ''),
        rangeStart: wr && Number.isFinite(wr.startLine) ? wr.startLine : null,
        rangeEnd: wr && Number.isFinite(wr.endLine) ? wr.endLine : null,
        dryRun: true
      };
    }
    // 0.1.0：fromSelection 的 patch 用「1-based 行号」记 loc（与 set_selection / 选区读取同一口径）
    if (args && args.fromSelection === true) {
      const changed = ok && result && result.changed ? result.changed : null;
      return {
        target: changed && typeof changed.target === 'string' ? changed.target : '',
        rangeStart: changed && Number.isFinite(changed.rangeStart) ? changed.rangeStart : null,
        rangeEnd: changed && Number.isFinite(changed.rangeEnd) ? changed.rangeEnd : null,
        insertedLen: changed && Number.isFinite(changed.insertedLen)
          ? changed.insertedLen
          : (typeof args.text === 'string' ? args.text.length : 0)
      };
    }
    const start = Number(args.start);
    const end = Number(args.end);
    const inserted = typeof args.text === 'string' ? args.text : '';
    return {
      target: typeof args.path === 'string' ? args.path : '',
      rangeStart: Number.isFinite(start) ? start : null,
      rangeEnd: Number.isFinite(end) ? end : null,
      insertedLen: inserted.length
    };
  }
  if (tool === 'set_selection') {
    const range = ok && result && result.range ? result.range : null;
    return {
      target: typeof args.path === 'string' ? args.path : '',
      rangeStart: range && Number.isFinite(range.startLine) ? range.startLine : null,
      rangeEnd: range && Number.isFinite(range.endLine) ? range.endLine : null
    };
  }
  if (tool === 'grep' && args && (args.toFile === true || args.filesOnly === true)) {
    const loc = {
      target: ok && result && typeof result.file === 'string' ? result.file : '',
      count: ok && result && typeof result.count === 'number' ? result.count : null
    };
    // 0.4.0：filesOnly 时 count 是文件数，命中总数另记 hitCount
    if (args.filesOnly === true) {
      loc.filesOnly = true;
      if (ok && result && typeof result.hitCount === 'number') loc.hitCount = result.hitCount;
    }
    return loc;
  }
  if (tool === 'diagnostics') {
    const target = typeof args.path === 'string' && args.path !== '' ? args.path : '(all)';
    const count = ok && result && typeof result.count === 'number' ? result.count : null;
    return { target: target, count: count };
  }
  return undefined;
}

/** 0.0.3：未显式传 format 时默认 "text"；legacy:true 一律强制 JSON（旧客户端零变化）。 */
function resolveFormat(args) {
  if (args.legacy === true) return 'json';
  const raw = args.format;
  if (raw === undefined || raw === null || raw === '') return 'text';
  return String(raw).trim().toLowerCase() === 'json' ? 'json' : 'text';
}

/** maxBytes：默认 64KB，非法/缺省回落默认，硬上限 4MB。 */
function resolveReadMaxBytes(args) {
  const raw = Number(args.maxBytes);
  if (args.maxBytes === undefined || args.maxBytes === null || args.maxBytes === '' ||
      !Number.isFinite(raw) || raw < 1) {
    return READ_BYTES_DEFAULT;
  }
  return Math.min(Math.floor(raw), READ_BYTES_MAX);
}

/**
 * 按字节截断，且不切断 UTF-8 多字节字符。
 * 截断点落在续字节（10xxxxxx）上说明该字符被切开，向前退到字符边界。
 */
function cutUtf8(buf, maxBytes) {
  if (buf.length <= maxBytes) return buf;
  let cut = Math.max(0, Math.floor(maxBytes));
  while (cut > 0 && cut < buf.length && (buf[cut] & 0xc0) === 0x80) cut--;
  return buf.subarray(0, cut);
}

function countNewlines(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) === 10) n++;
  }
  return n;
}

// ---------------------------------------------------------------------------
// 工具实现
// ---------------------------------------------------------------------------

/**
 * 0.1.0：取「当前活动编辑器 + 非空选区」。
 * 无活动编辑器 → no_editor；有编辑器但选区为空 → no_selection（都 400，调用方可分辨）。
 */
function activeSelection() {
  const editor = vscode.window.activeTextEditor;
  if (!editor || !editor.document) throw new ToolError('no_editor', 400);
  const doc = editor.document;
  const sel = editor.selection;
  if (!sel) throw new ToolError('no_selection', 400);
  const empty = sel.isEmpty === true ||
    (sel.start && sel.end && sel.start.line === sel.end.line && sel.start.character === sel.end.character);
  if (empty) throw new ToolError('no_selection', 400);
  return { editor: editor, doc: doc, sel: sel };
}

/** 选区/文件是否在工作区内（fromSelection 的路径来自编辑器，必须自己校验）。 */
function requireInsideRoot(absPath, what) {
  if (!isInsideRoot(absPath)) throw new ToolError(what || 'outside_workspace', 400);
  return absPath;
}

/** 某行的行尾位置（0-based 行号）；lineAt 不可用时按文本自行切分。 */
function lineEndPosition(doc, lineIdx) {
  if (typeof doc.lineAt === 'function') {
    try {
      const line = doc.lineAt(lineIdx);
      return new vscode.Position(lineIdx, line.text.length);
    } catch (e) {
      /* 越界 → 退回文本切分 */
    }
  }
  const lines = String(doc.getText()).split(/\r\n|\r|\n/);
  const text = lines[lineIdx] === undefined ? '' : lines[lineIdx];
  return new vscode.Position(lineIdx, text.length);
}

/** grep toFile 的时间戳目录名：YYYYMMDD-HHmmss（本地时间）。 */
function grepStamp(d) {
  const t = d || new Date();
  const p2 = (n) => (n < 10 ? '0' + n : String(n));
  return '' + t.getFullYear() + p2(t.getMonth() + 1) + p2(t.getDate()) +
    '-' + p2(t.getHours()) + p2(t.getMinutes()) + p2(t.getSeconds());
}

/** grep toFile 的 top 条数：默认 5，硬上限 50。 */
function resolveTop(args) {
  const raw = Number(args.top);
  if (args.top === undefined || args.top === null || args.top === '' || !Number.isFinite(raw) || raw < 0) {
    return GREP_TOP_DEFAULT;
  }
  return Math.min(Math.floor(raw), GREP_TOP_MAX);
}

async function toolPing() {
  return { ok: true, version: VERSION, workspace: rootDir, port: port };
}

// ---------------------------------------------------------------------------
// 0.2.0：dryRun / fromGrep / 桥内工程日志
// ---------------------------------------------------------------------------

/** dryRun 回包里的 old/new：超过 2000 字符就截断（只看改动意图，不搬整段代码）。 */
function clipForDry(s) {
  const str = typeof s === 'string' ? s : '';
  return str.length > DRY_TEXT_LIMIT ? str.slice(0, DRY_TEXT_LIMIT) : str;
}

/** fromGrep 的 context：默认 2（0 合法），非法回落默认，硬上限 20。 */
function resolveGrepContext(spec) {
  const raw = Number(spec && spec.context);
  if (!spec || spec.context === undefined || spec.context === null || spec.context === '' ||
      !Number.isFinite(raw) || raw < 0) {
    return FROM_GREP_CONTEXT_DEFAULT;
  }
  return Math.min(Math.floor(raw), FROM_GREP_CONTEXT_MAX);
}

/** 工程日志的 project：工作区目录名。 */
function projectName() {
  const base = path.basename(rootDir);
  return base || 'workspace';
}

/**
 * 0.2.0：向 <工作区>/.vscode-mcp-eng-log.jsonl 追加一条 {ts,project,type,summary,refs}。
 * 桥内只负责排队，真正并入 <ENG_LOG_DIR>\log.jsonl 由 flush-eng-log.mjs 批量做。
 */
function appendEngLog(type, summary, refs) {
  const entry = {
    ts: new Date().toISOString(),
    project: projectName(),
    type: type,
    summary: summary,
    refs: refs
  };
  try {
    fs.appendFileSync(path.join(rootDir, ENG_LOG_FILE), JSON.stringify(entry) + '\n', 'utf8');
  } catch (e) {
    /* 留痕失败不影响工具本身的成败 */
  }
  return entry;
}

/** "<相对路径>:<起始行>-<结束行>"。 */
function refRange(rel, startLine, endLine) {
  return rel + ':' + startLine + '-' + endLine;
}

/** 带正负号的字符增减，给 summary 用：+9 / -12 / 0。 */
function signedChars(delta) {
  return (delta > 0 ? '+' : '') + delta + ' chars';
}

/**
 * 0.2.0：把 [start,end) 字符区间换成 1-based 行区间。
 * 端点正好落在下一行行首（character===0）时退一格，避免把没碰到的行算进去。
 */
function lineRangeOf(doc, start, end) {
  const s = doc.positionAt(start);
  let e = doc.positionAt(end);
  if (end > start && e.character === 0) e = doc.positionAt(end - 1);
  return { startLine: s.line + 1, endLine: e.line + 1 };
}

/** 文件行数（算不出来回 null，调用方用 :1-99999 兜底）。 */
function lineCountOf(abs) {
  try {
    return fs.readFileSync(abs, 'utf8').split(/\r\n|\r|\n/).length;
  } catch (e) {
    return null;
  }
}

/**
 * 0.2.0：read_file fromGrep —— 命中已经落盘，只把命中的那几行回读进来，
 * 不重查、不读整文件。入参 {file, line, context}：
 *  - file：<工作区>/.vscode-mcp-grep/<...>.json 的相对路径；越界/不存在 → bad_grep_file
 *  - line：命中序号（1-based，取 matches[line-1]）；越界 → bad_grep_file
 *  - context：上下各读几行，默认 2、上限 20
 */
async function readFromGrep(args) {
  const spec = args.fromGrep;
  if (!spec || typeof spec !== 'object') throw new ToolError('bad_grep_file', 400);

  // 0.3.0：lines 批量回读（一次最多 20 条命中），恒回 JSON
  if (spec.lines !== undefined && spec.lines !== null) return readFromGrepBatch(spec);

  const rel = typeof spec.file === 'string' ? spec.file.trim() : '';
  if (rel === '') throw new ToolError('bad_grep_file', 400);

  let grepAbs;
  try {
    grepAbs = resolveInside(rel);
  } catch (e) {
    throw new ToolError('bad_grep_file', 400);
  }
  const grepRoot = path.resolve(rootDir, GREP_DIR);
  if (path.dirname(path.resolve(grepAbs)) !== grepRoot) throw new ToolError('bad_grep_file', 400);

  let gstat;
  try {
    gstat = await fs.promises.stat(grepAbs);
  } catch (e) {
    throw new ToolError('bad_grep_file', 400);
  }
  if (!gstat.isFile() || gstat.size > MAX_READ_BYTES) throw new ToolError('bad_grep_file', 400);

  let dump;
  try {
    dump = JSON.parse(await fs.promises.readFile(grepAbs, 'utf8'));
  } catch (e) {
    throw new ToolError('bad_grep_file', 400);
  }
  const matches = dump && Array.isArray(dump.matches) ? dump.matches : null;
  if (!matches || matches.length === 0) throw new ToolError('bad_grep_file', 400);

  const nth = Number(spec.line);
  if (!Number.isInteger(nth) || nth < 1 || nth > matches.length) throw new ToolError('bad_grep_file', 400);

  const hit = matches[nth - 1];
  const hitPath = Array.isArray(hit) ? hit[0] : (hit && hit.path);
  const hitLine = Number(Array.isArray(hit) ? hit[1] : (hit && hit.line));
  if (typeof hitPath !== 'string' || hitPath === '' || !Number.isInteger(hitLine) || hitLine < 1) {
    throw new ToolError('bad_grep_file', 400);
  }

  let targetAbs;
  try {
    targetAbs = resolveInside(hitPath);
  } catch (e) {
    throw new ToolError('bad_grep_file', 400);
  }
  let tstat;
  try {
    tstat = await fs.promises.stat(targetAbs);
  } catch (e) {
    throw new ToolError('bad_grep_file', 400);
  }
  if (!tstat.isFile() || tstat.size > MAX_READ_BYTES) throw new ToolError('bad_grep_file', 400);

  const all = (await fs.promises.readFile(targetAbs, 'utf8')).split(/\r\n|\r|\n/);
  const ctx = resolveGrepContext(spec);
  const startLine = Math.max(1, hitLine - ctx);
  const endLine = Math.min(all.length, hitLine + ctx);
  const body = all.slice(startLine - 1, endLine).join('\n');

  // format:"text"（默认）→ 只回这几行的纯文本，连键名都不套
  if (resolveFormat(args) === 'text') return body;
  return {
    ok: true,
    path: relPath(targetAbs),
    line: hitLine,
    text: body,
    range: { startLine: startLine, endLine: endLine }
  };
}

/**
 * 0.3.0：fromGrep 批量回读。入参 {file, lines:[n1,n2,...], context}：
 *  - lines 最多 20 个；越界/非法 → bad_grep_lines / bad_grep_file
 *  - 同一文件只读一次（cache），每条命中各自带自己的 context 窗口
 *  - 恒回 {ok, hits:[{line, path, text, range}]}（批量结果没有「一段纯文本」的形态）
 */
async function readFromGrepBatch(spec) {
  const raw = spec.lines;
  if (!Array.isArray(raw) || raw.length === 0) throw new ToolError('bad_grep_lines', 400);
  if (raw.length > FROM_GREP_LINES_MAX) throw new ToolError('too_many_lines', 400);
  const wanted = raw.map((v) => Number(v));
  for (const n of wanted) {
    if (!Number.isInteger(n) || n < 1) throw new ToolError('bad_grep_lines', 400);
  }

  const rel = typeof spec.file === 'string' ? spec.file.trim() : '';
  if (rel === '') throw new ToolError('bad_grep_file', 400);

  let grepAbs;
  try {
    grepAbs = resolveInside(rel);
  } catch (e) {
    throw new ToolError('bad_grep_file', 400);
  }
  const grepRoot = path.resolve(rootDir, GREP_DIR);
  if (path.dirname(path.resolve(grepAbs)) !== grepRoot) throw new ToolError('bad_grep_file', 400);

  let gstat;
  try {
    gstat = await fs.promises.stat(grepAbs);
  } catch (e) {
    throw new ToolError('bad_grep_file', 400);
  }
  if (!gstat.isFile() || gstat.size > MAX_READ_BYTES) throw new ToolError('bad_grep_file', 400);

  let dump;
  try {
    dump = JSON.parse(await fs.promises.readFile(grepAbs, 'utf8'));
  } catch (e) {
    throw new ToolError('bad_grep_file', 400);
  }
  const matches = dump && Array.isArray(dump.matches) ? dump.matches : null;
  if (!matches || matches.length === 0) throw new ToolError('bad_grep_file', 400);

  const ctx = resolveGrepContext(spec);
  const cache = new Map();
  const hits = [];
  for (const nth of wanted) {
    if (nth > matches.length) throw new ToolError('bad_grep_file', 400);
    const hit = matches[nth - 1];
    const hitPath = Array.isArray(hit) ? hit[0] : (hit && hit.path);
    const hitLine = Number(Array.isArray(hit) ? hit[1] : (hit && hit.line));
    if (typeof hitPath !== 'string' || hitPath === '' || !Number.isInteger(hitLine) || hitLine < 1) {
      throw new ToolError('bad_grep_file', 400);
    }

    let targetAbs;
    try {
      targetAbs = resolveInside(hitPath);
    } catch (e) {
      throw new ToolError('bad_grep_file', 400);
    }
    let all = cache.get(targetAbs);
    if (!all) {
      let tstat;
      try {
        tstat = await fs.promises.stat(targetAbs);
      } catch (e) {
        throw new ToolError('bad_grep_file', 400);
      }
      if (!tstat.isFile() || tstat.size > MAX_READ_BYTES) throw new ToolError('bad_grep_file', 400);
      all = (await fs.promises.readFile(targetAbs, 'utf8')).split(/\r\n|\r|\n/);
      cache.set(targetAbs, all);
    }
    const startLine = Math.max(1, hitLine - ctx);
    const endLine = Math.min(all.length, hitLine + ctx);
    hits.push({
      line: hitLine,
      path: relPath(targetAbs),
      text: all.slice(startLine - 1, endLine).join('\n'),
      range: { startLine: startLine, endLine: endLine }
    });
  }

  return { ok: true, hits: hits };
}

async function toolReadFile(args) {
  // 0.2.0：fromGrep —— 命中已落盘，只把第 N 条命中附近的那几行回读进来
  if (args.fromGrep && typeof args.fromGrep === 'object') return readFromGrep(args);

  // 0.1.0：fromSelection —— 读的是编辑器当前状态（含未保存缓冲区），不碰 path
  if (args.fromSelection === true) {
    const picked = activeSelection();
    const doc = picked.doc;
    const sel = picked.sel;
    const absSel = requireInsideRoot(doc.uri.fsPath);
    const text = doc.getText(sel);
    // format:"text"（也是默认）→ 直接回选区纯文本，一个字节的 JSON 壳都不套
    if (resolveFormat(args) === 'text') return text;
    return {
      ok: true,
      path: relPath(absSel),
      text: text,
      languageId: doc.languageId || '',
      range: {
        startLine: sel.start.line + 1,
        endLine: sel.end.line + 1,
        startChar: sel.start.character,
        endChar: sel.end.character
      }
    };
  }

  const abs = resolveInside(args.path);
  let stat;
  try {
    stat = await fs.promises.stat(abs);
  } catch (e) {
    throw new ToolError('not_found', 400);
  }
  if (!stat.isFile()) throw new ToolError('not_a_file', 400);
  if (stat.size > MAX_READ_BYTES) throw new ToolError('file_too_large', 400);

  const fileBytes = stat.size;
  const maxBytes = resolveReadMaxBytes(args);

  const raw = await fs.promises.readFile(abs);
  const text = raw.toString('utf8');
  const all = text.split(/\r\n|\r|\n/);

  const hasStart = args.start !== undefined && args.start !== null;
  const hasEnd = args.end !== undefined && args.end !== null;
  let start = 1;
  let end = all.length;
  if (hasStart) {
    start = Number(args.start);
    if (!Number.isFinite(start)) throw new ToolError('bad_range', 400);
    start = Math.max(1, Math.floor(start));
  }
  if (hasEnd) {
    end = Number(args.end);
    if (!Number.isFinite(end)) throw new ToolError('bad_range', 400);
    end = Math.min(all.length, Math.floor(end));
  }
  if (end < start) end = start - 1;

  const sliced = all.slice(start - 1, end);
  let body = sliced.join('\n');

  // 0.0.3：maxBytes 硬上限。按字节切、不切碎 UTF-8 字符；截断后 end 收缩到最后一条
  // 至少部分出现在 body 里的行，totalLines 仍报文件总行数。
  let truncated = false;
  let outBytes = Buffer.byteLength(body, 'utf8');
  if (outBytes > maxBytes) {
    const cut = cutUtf8(Buffer.from(body, 'utf8'), maxBytes);
    body = cut.toString('utf8');
    outBytes = cut.length;
    truncated = true;
    end = start + countNewlines(body) - (body.endsWith('\n') ? 1 : 0);
    if (end < start) end = start;
  }

  // 0.0.2 起 content 与 text 逐字节相同，默认不再返回（实测浪费 ~58% token）；
  // 旧调用方传 legacy:true 才附上同名同值的 content（legacy 同时强制 JSON 出口）。
  const out = {
    ok: true,
    path: relPath(abs),
    text: body,
    start: start,
    end: end,
    totalLines: all.length
  };
  if (truncated) {
    out.truncated = true;
    out.bytes = outBytes; // 实际返回的字节数
    out.fileBytes = fileBytes; // 文件总大小
  }
  if (args.legacy === true) out.content = body;
  if (args.withLineNumbers === true) {
    out.numbered = body.split('\n').map((t, i) => (start + i) + ': ' + t).join('\n');
  }
  // 0.0.3：未显式传 format 时默认纯文本，连键名和转义都省掉
  if (resolveFormat(args) === 'text') return body;
  return out;
}

async function toolListFiles(args) {
  const glob = typeof args.glob === 'string' && args.glob.trim() !== '' ? args.glob : '**/*';
  const pattern = new vscode.RelativePattern(rootDir, glob);
  const uris = await vscode.workspace.findFiles(pattern, IGNORE_GLOB, MAX_LIST_FILES);
  const files = uris
    .map((u) => relPath(u.fsPath))
    .filter((p) => p !== '')
    .sort();
  return { ok: true, glob: glob, count: files.length, files: files };
}

/** grep 命中上限：默认 20（0.0.3 从 50 收紧），硬上限 500；legacy:true 时保持旧的 200 默认。 */
function resolveGrepLimit(args) {
  const fallback = args.legacy === true ? MAX_GREP_HITS : GREP_HITS_DEFAULT;
  const raw = Number(args.maxHits);
  if (args.maxHits === undefined || args.maxHits === null || !Number.isFinite(raw) || raw < 1) return fallback;
  return Math.min(Math.floor(raw), GREP_HITS_MAX);
}

/**
 * 0.4.0：grep perFile —— 单文件最多保留几条命中。默认 0（不限），硬上限 100。
 * 非法值按默认处理（不报错）：口径与 maxHits 一致，宁可按默认跑，也不要让查询整体失败。
 */
function resolvePerFile(args) {
  if (args.perFile === undefined || args.perFile === null || args.perFile === '') return 0;
  const raw = Number(args.perFile);
  if (!Number.isFinite(raw) || raw < 0) return 0;
  const n = Math.floor(raw);
  if (n <= 0) return 0;
  return Math.min(n, PER_FILE_MAX);
}

async function toolGrep(args) {
  const patternText = args.pattern;
  if (typeof patternText !== 'string' || patternText === '') {
    throw new ToolError('bad_pattern', 400);
  }
  const glob = typeof args.glob === 'string' && args.glob.trim() !== '' ? args.glob : '**/*';
  const pattern = new vscode.RelativePattern(rootDir, glob);
  const uris = await vscode.workspace.findFiles(pattern, IGNORE_GLOB, MAX_LIST_FILES);

  let matcher = null;
  try {
    matcher = new RegExp(patternText);
  } catch (e) {
    matcher = null; // 非法正则 → 退化成字面子串匹配
  }

  // 0.1.0：toFile:true 时先把「完整命中」收满（上限 GREP_HITS_MAX）再落盘，响应只带 top 几条；
  // 不传时仍走 0.0.3 的 resolveGrepLimit，行为逐字节不变。
  // 0.4.0：filesOnly 也按「完整收集」处理（否则默认 maxHits=20 会把文件清单截断）；
  //         perFile 是「单文件最多留 N 条」——某文件到顶只跳这一文件，不影响别的文件。
  const toFile = args.toFile === true;
  const filesOnly = args.filesOnly === true;
  const perFile = resolvePerFile(args);
  const limit = toFile || filesOnly ? GREP_HITS_MAX : resolveGrepLimit(args);
  const hits = [];
  const perFileCount = new Map();
  let truncated = false;
  let perFileTrimmed = false;

  outer:
  for (const uri of uris) {
    let stat;
    try {
      stat = await fs.promises.stat(uri.fsPath);
    } catch (e) {
      continue;
    }
    if (!stat.isFile() || stat.size > MAX_GREP_FILE_BYTES) continue;
    let buf;
    try {
      buf = await fs.promises.readFile(uri.fsPath);
    } catch (e) {
      continue;
    }
    if (buf.indexOf(0) !== -1) continue; // 二进制跳过
    const hitPath = relPath(uri.fsPath);
    const lines = buf.toString('utf8').split(/\r\n|\r|\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const hit = matcher ? matcher.test(line) : line.indexOf(patternText) !== -1;
      if (!hit) continue;
      // 0.4.0：perFile —— 这个文件已经留够 N 条就不再加（继续扫下一个文件）
      if (perFile > 0 && (perFileCount.get(hitPath) || 0) >= perFile) {
        perFileTrimmed = true;
        continue;
      }
      if (hits.length >= limit) {
        truncated = true; // 命中溢出上限：只保留前 limit 条
        break outer;
      }
      hits.push({ path: hitPath, line: i + 1, text: line.slice(0, 500) });
      perFileCount.set(hitPath, (perFileCount.get(hitPath) || 0) + 1);
    }
  }

  // 0.4.0：filesOnly 摘要 —— 只回「哪些文件、各几条命中」，一个行内容字节都不回
  const fileSummary = () => {
    const map = new Map();
    for (const h of hits) map.set(h.path, (map.get(h.path) || 0) + 1);
    return Array.from(map.keys())
      .sort()
      .map((p) => ({ path: p, count: map.get(p) }));
  };
  const summaryExtras = () => {
    const extra = {};
    if (truncated) extra.truncated = true;
    if (perFile > 0) {
      extra.perFile = perFile;
      if (perFileTrimmed) extra.trimmed = true;
    }
    return extra;
  };

  // 0.1.0：toFile —— 完整命中写 <工作区>/.vscode-mcp-grep/<YYYYMMDD-HHmmss>.json，
  // 响应收缩成 {ok,file,count,truncated,top}。命中多时这一刀把上下文从 KB 级砍到几百字节。
  // 0.4.0：toFile + filesOnly 共存时，落盘仍是完整命中，响应换成 filesOnly 摘要（仍带 file）。
  if (toFile) {
    const dirAbs = path.join(rootDir, GREP_DIR);
    try {
      fs.mkdirSync(dirAbs, { recursive: true });
    } catch (e) {
      throw new ToolError('grep_dir_failed', 500);
    }
    const fileAbs = path.join(dirAbs, grepStamp() + '.json');
    const fileBody = {
      at: new Date().toISOString(),
      pattern: patternText,
      glob: glob,
      count: hits.length,
      truncated: truncated,
      maxHits: limit,
      matches: hits
    };
    try {
      fs.writeFileSync(fileAbs, JSON.stringify(fileBody), 'utf8');
    } catch (e) {
      throw new ToolError('grep_write_failed', 500);
    }
    if (filesOnly) {
      const files = fileSummary();
      return Object.assign(
        {
          ok: true,
          file: relPath(fileAbs),
          count: files.length,
          hitCount: hits.length,
          files: files
        },
        summaryExtras()
      );
    }
    const topN = resolveTop(args);
    return {
      ok: true,
      file: relPath(fileAbs),
      count: hits.length,
      truncated: truncated,
      top: hits.slice(0, topN).map((h) => [h.path, h.line, h.text])
    };
  }

  // 0.4.0：filesOnly —— 只定位文件，不回行内容
  if (filesOnly) {
    const files = fileSummary();
    return Object.assign(
      {
        ok: true,
        count: files.length,
        hitCount: hits.length,
        files: files
      },
      summaryExtras()
    );
  }

  // format（默认 text）→ rg 风格，每行 path:line:text（不包 JSON）；legacy:true 强制 JSON
  if (resolveFormat(args) === 'text') {
    return hits.map((h) => h.path + ':' + h.line + ':' + h.text).join('\n');
  }
  // legacy:true → 旧的对象数组形状
  if (args.legacy === true) {
    return { ok: true, pattern: patternText, glob: glob, count: hits.length, matches: hits };
  }
  return {
    ok: true,
    pattern: patternText,
    glob: glob,
    count: hits.length,
    truncated: truncated,
    maxHits: limit,
    matches: hits.map((h) => [h.path, h.line, h.text])
  };
}

const SEVERITY_NAMES = ['error', 'warning', 'information', 'hint'];

async function toolDiagnostics(args) {
  const all = vscode.languages.getDiagnostics();
  const hasPath = typeof args.path === 'string' && args.path !== '';
  const filterAbs = hasPath ? resolveInside(args.path) : null;
  const out = [];
  for (const entry of all) {
    const uri = entry[0];
    const diags = entry[1];
    if (!uri || uri.scheme !== 'file') continue;
    const abs = uri.fsPath;
    if (!isInsideRoot(abs)) continue;
    if (filterAbs && path.resolve(abs) !== path.resolve(filterAbs)) continue;
    for (const d of diags) {
      out.push({
        path: relPath(abs),
        line: d.range.start.line + 1,
        column: d.range.start.character + 1,
        severity: SEVERITY_NAMES[d.severity] || String(d.severity),
        message: d.message,
        source: d.source || '',
        code: typeof d.code === 'object' && d.code ? d.code.value : d.code || ''
      });
    }
  }

  // 0.2.0：log:true —— 一条诊断结论一行留痕（refs 用文件全范围，单文件取真实行数，否则 :1-99999）
  if (args.log === true) {
    let refs;
    let label;
    if (filterAbs) {
      const rel = relPath(filterAbs);
      const lines = lineCountOf(filterAbs);
      refs = refRange(rel, 1, lines === null ? 99999 : lines);
      label = rel;
    } else {
      refs = '(all):1-99999';
      label = '(all)';
    }
    appendEngLog('diag', 'bridge diag ' + label + ' (' + out.length + ' issues)', refs);
  }

  return { ok: true, count: out.length, diagnostics: out };
}

// ---------------------------------------------------------------------------
// 0.4.0：apply_patch 多区间（一个 WorkspaceEdit 原子应用）
// ---------------------------------------------------------------------------

/**
 * 多区间校验：先全量校验，再动手（任何一条不合格 → 整批拒绝，一个字节都不改）。
 * 返回 {ok, edits:[{index,start,end,text}]（按 start 升序）, conflicts:[{index,reason,…}]}。
 * 规则：1..50 条；start/end 必须是整数；start<=end；0<=start 且 end<=文件长度；区间互不重叠
 * （同 start 也算冲突：要么互相包含，要么同点插入、顺序不可判定）。
 */
function validateEdits(rawEdits, fullLen) {
  const conflicts = [];
  if (!Array.isArray(rawEdits) || rawEdits.length < 1 || rawEdits.length > MAX_EDITS) {
    conflicts.push({
      index: -1,
      reason: 'bad_count',
      count: Array.isArray(rawEdits) ? rawEdits.length : 0,
      min: 1,
      max: MAX_EDITS
    });
    return { ok: false, edits: [], conflicts: conflicts };
  }

  const edits = [];
  for (let i = 0; i < rawEdits.length; i++) {
    const raw = rawEdits[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      conflicts.push({ index: i, reason: 'bad_item' });
      continue;
    }
    const start = Number(raw.start);
    const end = Number(raw.end);
    const text = raw.text === undefined || raw.text === null ? '' : raw.text;
    if (!Number.isInteger(start) || !Number.isInteger(end)) {
      conflicts.push({ index: i, reason: 'bad_range', start: String(raw.start), end: String(raw.end) });
      continue;
    }
    if (typeof text !== 'string') {
      conflicts.push({ index: i, reason: 'bad_text' });
      continue;
    }
    if (start < 0 || end < 0) {
      conflicts.push({ index: i, reason: 'negative', start: start, end: end });
      continue;
    }
    if (start > end) {
      conflicts.push({ index: i, reason: 'start_gt_end', start: start, end: end });
      continue;
    }
    if (end > fullLen) {
      conflicts.push({ index: i, reason: 'out_of_bounds', start: start, end: end, fileLength: fullLen });
      continue;
    }
    edits.push({ index: i, start: start, end: end, text: text });
  }

  const sorted = edits.slice().sort((a, b) => a.start - b.start || a.end - b.end || a.index - b.index);
  for (let k = 1; k < sorted.length; k++) {
    const prev = sorted[k - 1];
    const cur = sorted[k];
    const overlap = cur.start < prev.end || cur.start === prev.start;
    if (!overlap) continue;
    conflicts.push({
      index: prev.index,
      reason: 'overlap',
      with: cur.index,
      start: prev.start,
      end: prev.end,
      otherStart: cur.start,
      otherEnd: cur.end
    });
    conflicts.push({
      index: cur.index,
      reason: 'overlap',
      with: prev.index,
      start: cur.start,
      end: cur.end,
      otherStart: prev.start,
      otherEnd: prev.end
    });
  }

  conflicts.sort((a, b) => a.index - b.index);
  return { ok: conflicts.length === 0, edits: sorted, conflicts: conflicts };
}

/** 多区间 refs："文件:起行-止行;文件:起行-止行"（行区间在改动前算好，避免应用后偏移）。 */
function multiRefs(absRel, lineRanges) {
  return lineRanges.map((r) => refRange(absRel, r.startLine, r.endLine)).join(';');
}

/**
 * apply_patch edits:[{start,end,text},…] —— 一次改多处。
 * 与单区间参数（start/end/text/fromSelection）互斥；校验通过后只构造一个 WorkspaceEdit，
 * 内部按 start 降序 replace，最后一次性 applyEdit（任一失败 → 全不改）。
 */
async function applyPatchMulti(args) {
  const exclusive = ['start', 'end', 'text', 'fromSelection'].filter(
    (k) => args[k] !== undefined && args[k] !== null
  );
  if (exclusive.length > 0) {
    throw new ToolError('bad_edits', 400, {
      conflicts: [{ index: -1, reason: 'mutually_exclusive', fields: exclusive }]
    });
  }

  const abs = resolveInside(args.path);
  let doc;
  try {
    doc = await vscode.workspace.openTextDocument(vscode.Uri.file(abs));
  } catch (e) {
    throw new ToolError('not_found', 400);
  }
  const full = doc.getText();
  const check = validateEdits(args.edits, full.length);
  if (!check.ok) {
    throw new ToolError('bad_edits', 400, {
      count: Array.isArray(args.edits) ? args.edits.length : 0,
      fileLength: full.length,
      conflicts: check.conflicts
    });
  }

  const edits = check.edits; // 按 start 升序
  const absRel = relPath(abs);
  // 行区间必须在应用前算（应用后 offsets / lines 都会漂）
  const lineRanges = edits.map((e) => lineRangeOf(doc, e.start, e.end));
  const deltaTotal = edits.reduce((s, e) => s + (e.text.length - (e.end - e.start)), 0);

  // dryRun：一个字节都不写，按 index 原序回整个数组
  if (args.dryRun === true) {
    const wouldChange = edits
      .slice()
      .sort((a, b) => a.index - b.index)
      .map((e) => ({
        index: e.index,
        start: e.start,
        end: e.end,
        old: clipForDry(full.slice(e.start, e.end)),
        new: clipForDry(e.text),
        delta: e.text.length - (e.end - e.start)
      }));
    if (args.log === true) {
      const refs = multiRefs(absRel, lineRanges);
      appendEngLog(
        'patch',
        'bridge patch ' + refs + ' (dryRun, ' + edits.length + ' ranges, ' + signedChars(deltaTotal) + ')',
        refs
      );
    }
    return { ok: true, dryRun: true, path: absRel, count: edits.length, wouldChange: wouldChange };
  }

  const edit = new vscode.WorkspaceEdit();
  const desc = edits.slice().sort((a, b) => b.start - a.start || b.end - a.end || b.index - a.index);
  for (const e of desc) {
    edit.replace(doc.uri, new vscode.Range(doc.positionAt(e.start), doc.positionAt(e.end)), e.text);
  }
  const applied = await vscode.workspace.applyEdit(edit);
  if (!applied) throw new ToolError('apply_failed', 500);

  let saved = false;
  if (doc.isDirty) saved = await doc.save();

  if (args.log === true) {
    const refs = multiRefs(absRel, lineRanges);
    appendEngLog(
      'patch',
      'bridge patch ' + refs + ' (' + edits.length + ' ranges, ' + signedChars(deltaTotal) + ')',
      refs
    );
  }

  return {
    ok: true,
    path: absRel,
    count: edits.length,
    delta: deltaTotal,
    saved: saved,
    changed: edits.map((e) => ({
      index: e.index,
      start: e.start,
      end: e.end,
      removed: e.end - e.start,
      inserted: e.text.length,
      delta: e.text.length - (e.end - e.start)
    }))
  };
}

async function toolApplyPatch(args) {
  // 0.4.0：edits 多区间优先处理（与单区间参数互斥，同传即 bad_edits）
  if (args.edits !== undefined && args.edits !== null) {
    return applyPatchMulti(args);
  }

  // 0.1.0：fromSelection —— 用 text 替换当前活动编辑器的选区，进撤销栈，随后保存
  if (args.fromSelection === true) {
    const picked = activeSelection();
    const doc = picked.doc;
    const sel = picked.sel;
    const target = requireInsideRoot(doc.uri.fsPath);
    const text = typeof args.text === 'string' ? args.text : '';
    const targetRel = relPath(target);
    const oldText = doc.getText(sel);
    const range = { startLine: sel.start.line + 1, endLine: sel.end.line + 1 };
    const delta = text.length - oldText.length;

    // 0.2.0：dryRun —— 不构造 WorkspaceEdit、不保存，只报「会改成什么」
    if (args.dryRun === true) {
      if (args.log === true) {
        const refs = refRange(targetRel, range.startLine, range.endLine);
        appendEngLog('patch', 'bridge patch ' + refs + ' (dryRun, ' + signedChars(delta) + ')', refs);
      }
      return {
        ok: true,
        dryRun: true,
        wouldChange: {
          path: targetRel,
          range: range,
          old: clipForDry(oldText),
          new: clipForDry(text),
          delta: delta
        }
      };
    }

    const edit = new vscode.WorkspaceEdit();
    edit.replace(doc.uri, new vscode.Range(sel.start, sel.end), text);
    const applied = await vscode.workspace.applyEdit(edit);
    if (!applied) throw new ToolError('apply_failed', 500);
    if (doc.isDirty) {
      const saved = await doc.save();
      if (!saved) throw new ToolError('save_failed', 500);
    }
    if (args.log === true) {
      const refs = refRange(targetRel, range.startLine, range.endLine);
      appendEngLog('patch', 'bridge patch ' + refs + ' (' + signedChars(delta) + ')', refs);
    }
    return {
      ok: true,
      changed: {
        target: targetRel,
        rangeStart: range.startLine,
        rangeEnd: range.endLine,
        insertedLen: text.length
      }
    };
  }

  const abs = resolveInside(args.path);
  const start = Number(args.start);
  const end = Number(args.end);
  const text = typeof args.text === 'string' ? args.text : '';
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) {
    throw new ToolError('bad_range', 400);
  }

  let doc;
  try {
    doc = await vscode.workspace.openTextDocument(vscode.Uri.file(abs));
  } catch (e) {
    throw new ToolError('not_found', 400);
  }
  const full = doc.getText();
  if (end > full.length) throw new ToolError('range_out_of_bounds', 400);

  const absRel = relPath(abs);
  const oldText = full.slice(start, end);
  const range = lineRangeOf(doc, start, end);
  const delta = text.length - oldText.length;

  // 0.2.0：dryRun —— 一个字节都不写，只回「会改成什么」
  if (args.dryRun === true) {
    if (args.log === true) {
      const refs = refRange(absRel, range.startLine, range.endLine);
      appendEngLog('patch', 'bridge patch ' + refs + ' (dryRun, ' + signedChars(delta) + ')', refs);
    }
    return {
      ok: true,
      dryRun: true,
      wouldChange: {
        path: absRel,
        range: range,
        old: clipForDry(oldText),
        new: clipForDry(text),
        delta: delta
      }
    };
  }

  const patchRange = new vscode.Range(doc.positionAt(start), doc.positionAt(end));
  const edit = new vscode.WorkspaceEdit();
  edit.replace(doc.uri, patchRange, text);

  const applied = await vscode.workspace.applyEdit(edit);
  if (!applied) throw new ToolError('apply_failed', 500);

  let saved = false;
  if (doc.isDirty) {
    saved = await doc.save();
  }

  if (args.log === true) {
    const refs = refRange(absRel, range.startLine, range.endLine);
    appendEngLog('patch', 'bridge patch ' + refs + ' (' + signedChars(delta) + ')', refs);
  }

  const removed = end - start;
  return {
    ok: true,
    path: absRel,
    changed: {
      start: start,
      end: end,
      removed: removed,
      inserted: text.length,
      delta: text.length - removed
    },
    saved: saved
  };
}

/**
 * 0.1.0 新工具 set_selection {path,startLine,endLine}
 * 打开文件 → 设置选区（1-based，含端点，选区从 startLine 行首到 endLine 行尾）→ 回 {ok,path,range}。
 * 用途：① 测试/自动化里把「活动编辑器 + 选区」摆成已知状态；② 让 agent 把位置指给用户看。
 */
async function toolSetSelection(args) {
  const abs = resolveInside(args.path);
  const startLine = Number(args.startLine);
  const endRaw = args.endLine === undefined || args.endLine === null ? startLine : Number(args.endLine);
  if (!Number.isInteger(startLine) || !Number.isInteger(endRaw) || startLine < 1 || endRaw < startLine) {
    throw new ToolError('bad_range', 400);
  }

  let doc;
  try {
    doc = await vscode.workspace.openTextDocument(vscode.Uri.file(abs));
  } catch (e) {
    throw new ToolError('not_found', 400);
  }
  const lineCount = Number.isFinite(doc.lineCount) && doc.lineCount > 0
    ? doc.lineCount
    : String(doc.getText()).split(/\r\n|\r|\n/).length;
  // 越界一律夹回文件范围（不做静默 no-op：先拒绝非法范围，这里只兜住「行号大于总行数」）
  const sLine = Math.min(startLine, lineCount);
  const endLine = Math.min(Math.max(endRaw, sLine), lineCount);

  const startPos = new vscode.Position(sLine - 1, 0);
  const endPos = lineEndPosition(doc, endLine - 1);

  let editor;
  try {
    editor = await vscode.window.showTextDocument(doc, { preview: false, preserveFocus: false });
  } catch (e) {
    throw new ToolError('show_failed', 500);
  }
  if (!editor) throw new ToolError('show_failed', 500);
  editor.selection = new vscode.Selection(startPos, endPos);

  return { ok: true, path: relPath(abs), range: { startLine: sLine, endLine: endLine } };
}

async function toolRunTask(args) {
  const name = args.name;
  if (typeof name !== 'string' || name === '') throw new ToolError('bad_name', 400);
  const tasks = await vscode.tasks.fetchTasks();
  let found = tasks.find((t) => t.name === name);
  if (!found) found = tasks.find((t) => t.name.toLowerCase() === name.toLowerCase());
  if (!found) throw new ToolError('task_not_found', 400);
  const execution = await vscode.tasks.executeTask(found);
  return { ok: true, started: found.name, source: found.source, id: String(execution && execution.task && execution.task.name) };
}

// ---------------------------------------------------------------------------
// 0.3.0：roots / stats / open_diff
// ---------------------------------------------------------------------------

async function toolRoots() {
  refreshRoots();
  return { ok: true, roots: rootsPayload() };
}

/** 与 cost-model.mjs 同一口径：ASCII 4 字符/token、CJK 1.5 字符/token。 */
function estTokensOf(s) {
  const str = typeof s === 'string' ? s : String(s === undefined || s === null ? '' : s);
  const cjk = (str.match(/[\u4e00-\u9fa5]/g) || []).length;
  return Math.round((str.length - cjk) / 4 + cjk / 1.5);
}

function statBucket(tool) {
  let e = STATS.byTool[tool];
  if (!e) {
    e = { calls: 0, bytes: 0, estTokens: 0 };
    STATS.byTool[tool] = e;
  }
  return e;
}

/** 入参：只记字节（不算 token —— 请求文本不进模型上下文）。 */
function recordIn(tool, bytes) {
  STATS.calls += 1;
  STATS.bytesIn += bytes;
  statBucket(tool).calls += 1;
  statBucket(tool).bytes += bytes;
}

/** 出参：字节 + estTokens（estTokens 按响应体估算，这才是上下文成本）。 */
function recordOut(tool, bytes, text) {
  const tok = estTokensOf(text);
  STATS.bytesOut += bytes;
  STATS.estTokens += tok;
  statBucket(tool).bytes += bytes;
  statBucket(tool).estTokens += tok;
}

// ---------------------------------------------------------------------------
// 0.4.0：账本落盘 —— <工作区>/.vscode-mcp-stats.jsonl，**一天一行**
//   行形状 {date,calls,bytesIn,bytesOut,estTokens,byTool}；同日反复写覆盖该行，不追加重复行。
//   多根窗口里账本**跟着根走**（根A的调用记根A的文件），所以每个根各有一份：
//     - base：该根今日已落盘的基线（结算过的值）
//     - delta：本进程在该根上新增的调用
//   今日累计 = base + delta。stats {reset:true} 先把 delta 结算进文件、清空 delta、
//   再把会话账本归零：已结账的值留在文件里，后续调用继续在它上面累加，既不丢历史也不重复计
//   （会话账本是全局的，但日账本按根分桶，所以切根不会把 A 的调用算进 B 的账）。
// ---------------------------------------------------------------------------

const statsDay = {
  loaded: new Map(), // dir -> Map(date,row)（从文件读来的全部日期）
  base: new Map(), // dir -> 今日基线行
  delta: new Map() // dir -> 本进程在该根上的增量行
};
let flushTick = 0;

/** 本地日期 YYYY-MM-DD（按用户所在时区算「今天」）。 */
function todayKey(d) {
  const t = d || new Date();
  const y = t.getFullYear();
  const m = String(t.getMonth() + 1).padStart(2, '0');
  const dd = String(t.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + dd;
}

function emptyDayRow(date) {
  return { date: date, calls: 0, bytesIn: 0, bytesOut: 0, estTokens: 0, byTool: {} };
}

/** 纯函数式合并两行（不改入参）。 */
function addDayRows(a, b) {
  const out = emptyDayRow((a && a.date) || (b && b.date) || todayKey());
  for (const src of [a, b]) {
    if (!src) continue;
    out.calls += Number(src.calls) || 0;
    out.bytesIn += Number(src.bytesIn) || 0;
    out.bytesOut += Number(src.bytesOut) || 0;
    out.estTokens += Number(src.estTokens) || 0;
    const byTool = src.byTool && typeof src.byTool === 'object' ? src.byTool : {};
    for (const k of Object.keys(byTool)) {
      const e = byTool[k] || {};
      const t = out.byTool[k] || (out.byTool[k] = { calls: 0, bytes: 0, estTokens: 0 });
      t.calls += Number(e.calls) || 0;
      t.bytes += Number(e.bytes) || 0;
      t.estTokens += Number(e.estTokens) || 0;
    }
  }
  return out;
}

/** 该根「今天」的增量行（跨天自动换新行）。 */
function dayDeltaRow(dir) {
  const key = todayKey();
  const cur = statsDay.delta.get(dir);
  if (cur && cur.date === key) return cur;
  const row = emptyDayRow(key);
  statsDay.delta.set(dir, row);
  return row;
}

/**
 * 记一次调用到该根的日账本增量（rootDir 已解析好之后调用）。
 * byTool.bytes = 入参 + 出参字节（与 0.3.0 会话账本同一口径）。
 */
function dayAdd(dir, tool, bytesIn, bytesOut, estTokens) {
  const d = ensureStatsDay(dir);
  if (!d) return;
  const row = dayDeltaRow(d);
  row.calls += 1;
  row.bytesIn += bytesIn || 0;
  row.bytesOut += bytesOut || 0;
  row.estTokens += estTokens || 0;
  const t = row.byTool[tool] || (row.byTool[tool] = { calls: 0, bytes: 0, estTokens: 0 });
  t.calls += 1;
  t.bytes += (bytesIn || 0) + (bytesOut || 0);
  t.estTokens += estTokens || 0;
}

function statsFileAbs(dir) {
  return path.join(dir || rootDir || defaultRootDir, STATS_FILE);
}

/** 读 jsonl → Map(date,row)。坏行跳过：一行脏数据不能让整本账不可读。 */
function loadStatsDays(dir) {
  const days = new Map();
  let text = '';
  try {
    text = fs.readFileSync(statsFileAbs(dir), 'utf8');
  } catch (e) {
    return days;
  }
  for (const line of text.split(/\r\n|\r|\n/)) {
    const s = line.trim();
    if (s === '') continue;
    try {
      const o = JSON.parse(s);
      if (o && typeof o.date === 'string' && o.date !== '') {
        days.set(o.date, addDayRows(emptyDayRow(o.date), o));
      }
    } catch (e) {
      /* 坏行跳过 */
    }
  }
  return days;
}

/** 确保该根的账本已从文件读入，且今天有基线行；返回实际使用的根（没有根时回 ''）。 */
function ensureStatsDay(dir) {
  const d = dir || rootDir || defaultRootDir;
  if (!d) return '';
  if (!statsDay.loaded.has(d)) statsDay.loaded.set(d, loadStatsDays(d));
  const days = statsDay.loaded.get(d);
  const key = todayKey();
  const base = statsDay.base.get(d);
  if (!base || base.date !== key) {
    statsDay.base.set(d, days.get(key) || emptyDayRow(key));
  }
  return d;
}

/** 该根今日累计行 = 文件基线 + 本进程增量。 */
function mergedDayRow(dir) {
  const d = ensureStatsDay(dir);
  if (!d) return emptyDayRow(todayKey());
  const key = todayKey();
  const base = statsDay.base.get(d) || emptyDayRow(key);
  return addDayRows(base, dayDeltaRow(d));
}

/** 把该根的当日行写盘（整文件重写：同日覆盖、其他日期原样保留）。失败不影响工具调用。 */
function flushStatsDay(dir) {
  try {
    const d = ensureStatsDay(dir);
    if (!d) return false;
    const row = mergedDayRow(d);
    const days = statsDay.loaded.get(d);
    days.set(row.date, row);
    const keys = Array.from(days.keys()).sort();
    const body = keys.map((k) => JSON.stringify(days.get(k))).join('\n') + '\n';
    const fileAbs = statsFileAbs(d);
    const tmp = fileAbs + '.tmp';
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, fileAbs);
    return true;
  } catch (e) {
    return false;
  }
}

/** 结算：写盘 → 把已落盘的值当新基线 → 清空增量（reset / 退出时用）。 */
function settleStatsDay(dir) {
  const d = ensureStatsDay(dir);
  if (!d) return;
  flushStatsDay(d);
  statsDay.base.set(d, mergedDayRow(d));
  statsDay.delta.set(d, emptyDayRow(todayKey()));
}

/** 结算并落盘所有动过的根（退出时用，多根窗口里每个根各写自己的文件）。 */
function flushAllStatsDays() {
  const dirs = new Set([...statsDay.delta.keys(), ...statsDay.loaded.keys()]);
  for (const d of dirs) {
    try {
      flushStatsDay(d);
    } catch (e) {
      /* 单个根失败不影响其他根 */
    }
  }
}

/** 每 25 次记账落一次盘：崩溃最多丢 25 条，代价是一次几 KB 重写。 */
function maybeFlushStatsDay(dir) {
  flushTick += 1;
  if (flushTick % 25 === 0) flushStatsDay(dir);
}

function resetStats() {
  STATS.calls = 0;
  STATS.bytesIn = 0;
  STATS.bytesOut = 0;
  STATS.estTokens = 0;
  STATS.byTool = {};
  STATS.since = new Date().toISOString();
}

function statsPayload() {
  const byTool = {};
  for (const k of Object.keys(STATS.byTool).sort()) {
    const e = STATS.byTool[k];
    byTool[k] = { calls: e.calls, bytes: e.bytes, estTokens: e.estTokens };
  }
  return {
    ok: true,
    calls: STATS.calls,
    bytesIn: STATS.bytesIn,
    bytesOut: STATS.bytesOut,
    estTokens: STATS.estTokens,
    byTool: byTool,
    since: STATS.since
  };
}

/**
 * stats —— 桥自己记的账。
 * 会话账本（内存，进程重启清零）+ 0.4.0 的日账本（落盘 <工作区>/.vscode-mcp-stats.jsonl）。
 * reset:true → 先把当日行写盘，再把会话账本归零（日账本作为已结账基线保留）；
 * report:"day" → 今日累计（文件基线 + 会话账本合并）；
 * budget:<n> 且 estTokens 超阈值 → warn:"budget_exceeded" + over。
 * stats 调用自身不计入账本（否则每次 check 都在改被 check 的数值）。
 */
async function toolStats(args) {
  const a = args || {};
  const report = a.report === undefined || a.report === null ? '' : String(a.report).trim().toLowerCase();
  if (report !== '' && report !== 'day') {
    throw new ToolError('bad_report', 400);
  }

  const dir = ensureStatsDay(rootDir || defaultRootDir);
  if (a.reset === true) {
    // 0.4.0：先把每本账都结算进文件（多根窗口里不止一本），再清增量与会话账本
    const dirs = new Set([dir, ...statsDay.delta.keys()]);
    for (const d of dirs) {
      if (d) settleStatsDay(d);
    }
    resetStats();
    if (dir) flushStatsDay(dir);
  }

  let out;
  if (report === 'day') {
    const row = mergedDayRow(dir);
    if (dir) flushStatsDay(dir); // 读日账顺手落一次盘：文件一定存在且是最新值
    out = {
      ok: true,
      report: 'day',
      date: row.date,
      calls: row.calls,
      bytesIn: row.bytesIn,
      bytesOut: row.bytesOut,
      estTokens: row.estTokens,
      byTool: row.byTool,
      session: {
        calls: STATS.calls,
        bytesIn: STATS.bytesIn,
        bytesOut: STATS.bytesOut,
        estTokens: STATS.estTokens
      },
      since: STATS.since,
      root: dir || null,
      file: dir ? statsFileAbs(dir) : null
    };
  } else {
    out = statsPayload();
  }

  const hasBudget = a.budget !== undefined && a.budget !== null && a.budget !== '';
  const budget = Number(a.budget);
  if (hasBudget && Number.isFinite(budget)) {
    out.budget = budget;
    if (out.estTokens > budget) {
      out.warn = 'budget_exceeded';
      out.over = out.estTokens - budget;
    }
  }
  return out;
}

/**
 * open_diff {path,start,end,text} —— 用 vscode.diff 打开「原文件」vs「替换后的虚拟文档」。
 * 坐标与 apply_patch 完全一致（[start,end) 字符偏移），方便 dryRun 之后原样复刻一次预览。
 */
async function toolOpenDiff(args) {
  const abs = resolveInside(args.path);
  const start = Number(args.start);
  const end = Number(args.end);
  const text = typeof args.text === 'string' ? args.text : '';
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) {
    throw new ToolError('bad_range', 400);
  }

  let doc;
  try {
    doc = await vscode.workspace.openTextDocument(vscode.Uri.file(abs));
  } catch (e) {
    throw new ToolError('not_found', 400);
  }
  const full = doc.getText();
  if (end > full.length) throw new ToolError('range_out_of_bounds', 400);

  const range = lineRangeOf(doc, start, end);
  const rel = relPath(abs);
  const replaced = full.slice(0, start) + text + full.slice(end);

  let right;
  try {
    // 右值：内存里的虚拟文档（untitled），不落盘、不改文件
    right = await vscode.workspace.openTextDocument({
      content: replaced,
      language: doc.languageId || 'plaintext'
    });
  } catch (e) {
    throw new ToolError('diff_open_failed', 500);
  }

  try {
    await vscode.commands.executeCommand(
      'vscode.diff',
      doc.uri,
      right.uri,
      'vscode-mcp: ' + rel + ':' + range.startLine + '-' + range.endLine
    );
  } catch (e) {
    throw new ToolError('diff_open_failed', 500);
  }

  return { ok: true, opened: true, path: rel, range: range };
}

const TOOLS = {
  ping: toolPing,
  roots: toolRoots,
  stats: toolStats,
  read_file: toolReadFile,
  list_files: toolListFiles,
  grep: toolGrep,
  diagnostics: toolDiagnostics,
  apply_patch: toolApplyPatch,
  open_diff: toolOpenDiff,
  set_selection: toolSetSelection,
  run_task: toolRunTask
};

function listToolNames() {
  return Object.keys(TOOLS);
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function sendJson(res, status, payload) {
  const text = JSON.stringify(payload);
  const body = Buffer.from(text, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store'
  });
  res.end(body);
  return { bytes: body.length, text: text };
}

/** format:"text" 的出口：原样回字符串 body（调用方按字符串处理即可）。 */
function sendText(res, status, text) {
  const str = String(text);
  const body = Buffer.from(str, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store'
  });
  res.end(body);
  return { bytes: body.length, text: str };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        done = true;
        reject(new ToolError('payload_too_large', 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

function headerValue(req, name) {
  const raw = req.headers[name];
  if (Array.isArray(raw)) return raw[0];
  return raw;
}

function tokenMatches(given) {
  if (typeof given !== 'string' || given === '') return false;
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(token, 'utf8');
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(a, b);
  } catch (e) {
    return false;
  }
}

async function handleCall(req, res) {
  const started = Date.now();
  let toolName = '';
  let args = {};
  let counted = false;
  let inBytes = 0; // 0.4.0：入参字节数（日账本要用，统计口径与会话账本一致）
  rootDir = defaultRootDir; // 每轮先回默认根，避免上一轮的根残留

  try {
    if (!tokenMatches(headerValue(req, 'x-token'))) {
      audit('', {}, false, Date.now() - started);
      sendJson(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }

    const raw = await readBody(req);
    let payload;
    try {
      payload = JSON.parse(raw || '{}');
    } catch (e) {
      throw new ToolError('bad_json', 400);
    }
    if (!payload || typeof payload !== 'object') throw new ToolError('bad_request', 400);

    toolName = typeof payload.tool === 'string' ? payload.tool : '';
    args = payload.args && typeof payload.args === 'object' ? payload.args : {};
    if (!toolName) throw new ToolError('missing_tool', 400);

    const fn = TOOLS[toolName];
    if (!fn) throw new ToolError('unknown_tool', 400);

    // stats 自身不计账（否则每次查账都在改被查的数值）
    counted = toolName !== 'stats';
    inBytes = Buffer.byteLength(raw, 'utf8');
    if (counted) recordIn(toolName, inBytes);

    // 0.3.0：先校正根的实时状态，再解析 root 参数
    refreshRoots();
    rootDir = pickRootDir(args.root);

    const result = await fn(args);
    const ms = Date.now() - started;
    audit(toolName, args, true, ms, buildLoc(toolName, args, result, true));
    // 工具返回字符串 = 纯文本出口（默认 text），不做 JSON 包装
    const out = typeof result === 'string' ? sendText(res, 200, result) : sendJson(res, 200, result);
    if (counted) {
      recordOut(toolName, out.bytes, out.text);
      // 0.4.0：日账本按「本次调用解析出的根」分桶，每 25 次落一次盘
      dayAdd(rootDir, toolName, inBytes, out.bytes, estTokensOf(out.text));
      maybeFlushStatsDay(rootDir);
    }
  } catch (err) {
    const ms = Date.now() - started;
    const code = err instanceof ToolError ? err.code : (err && err.code) || (err && err.message) || 'internal_error';
    const status = err instanceof ToolError ? err.status : 500;
    audit(toolName, args, false, ms, buildLoc(toolName, args, null, false));
    // 0.4.0：带 details 的错误（如 bad_edits 的 conflicts 列表）一并回给调用方
    const payload = { ok: false, error: String(code) };
    if (err && err.details && typeof err.details === 'object') Object.assign(payload, err.details);
    const out = sendJson(res, status, payload);
    if (counted) {
      recordOut(toolName, out.bytes, out.text);
      dayAdd(rootDir, toolName, inBytes, out.bytes, estTokensOf(out.text));
      maybeFlushStatsDay(rootDir);
    }
  }
}

/** 0.3.0：串行化——rootDir 是「本次调用」的上下文，并发会互相踩根。 */
let callQueue = Promise.resolve();
function enqueueCall(req, res) {
  const run = () => handleCall(req, res);
  callQueue = callQueue.then(run, run);
  return callQueue;
}

function createServer() {
  return http.createServer((req, res) => {
    // 只接受 POST /call
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return;
    }
    if (req.url !== '/call') {
      sendJson(res, 404, { ok: false, error: 'not_found' });
      return;
    }
    enqueueCall(req, res).catch((err) => {
      // 兜底：连 JSON 都写不出去时也不让进程崩
      try {
        sendJson(res, 500, { ok: false, error: String((err && err.message) || err) });
      } catch (e) {
        /* ignore */
      }
    });
  });
}

function listen(srv) {
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, HOST, () => {
      srv.removeListener('error', reject);
      resolve(srv.address());
    });
  });
}

// ---------------------------------------------------------------------------
// 落盘辅助
// ---------------------------------------------------------------------------

/** 单个根的状态文件内容（name/path 各根不同，port/token 共用同一个服务）。 */
function statePayloadFor(root) {
  return {
    version: VERSION,
    name: root.name,
    path: root.path,
    port: port,
    token: token,
    startedAt: startedAt,
    url: 'http://' + HOST + ':' + port + '/call',
    workspace: root.path,
    roots: rootsPayload(),
    tools: listToolNames()
  };
}

/** 0.3.0：给每个「存在的根」各写一份 .vscode-mcp.json；写失败只告警，不影响其它根。 */
function writeStateFiles() {
  const written = [];
  for (const root of rootList) {
    if (!root.exists) continue;
    const statePath = path.join(root.path, STATE_FILE);
    try {
      fs.writeFileSync(statePath, JSON.stringify(statePayloadFor(root), null, 2) + '\n', 'utf8');
      written.push(statePath);
    } catch (e) {
      console.warn('[vscode-mcp] 写状态文件失败 ' + statePath + ': ' + ((e && e.message) || e));
    }
  }
  return written;
}

function ensureGitignore(dir) {
  const base = dir || rootDir;
  const gitignorePath = path.join(base, GITIGNORE_FILE);
  const wanted = [STATE_FILE, LOG_FILE, GREP_DIR + '/', ENG_LOG_FILE, ENG_LOG_DONE_FILE, STATS_FILE, '.done'];
  let current = '';
  try {
    current = fs.readFileSync(gitignorePath, 'utf8');
  } catch (e) {
    current = '';
  }
  const existing = new Set(
    current
      .split(/\r\n|\r|\n/)
      .map((l) => l.trim())
      .filter((l) => l !== '')
  );
  const missing = wanted.filter((w) => !existing.has(w));
  if (missing.length === 0) return false;
  let next = current;
  if (next.length > 0 && !next.endsWith('\n')) next += '\n';
  next += missing.join('\n') + '\n';
  fs.writeFileSync(gitignorePath, next, 'utf8');
  return true;
}

// ---------------------------------------------------------------------------
// 生命周期
// ---------------------------------------------------------------------------

async function activate(context) {
  const folders = (vscode.workspace.workspaceFolders || []).map(
    (f) => f.uri.scheme + ':' + f.uri.fsPath + ' (name=' + f.name + ')'
  );
  bootLog('activate v' + VERSION + ' folders=' + JSON.stringify(folders));

  // 注册命令（即使没有工作区也能点一下看原因）
  const cmd = vscode.commands.registerCommand('vscode-mcp.showInfo', () => {
    if (!server || !port) {
      vscode.window.showInformationMessage(
        'vscode-mcp: 未启动（有效根 0 个；roots=' + JSON.stringify(rootsPayload()) + '）'
      );
      return;
    }
    const short = token.slice(0, 6) + '…' + token.slice(-4);
    const alive = rootList.filter((r) => r.exists).map((r) => r.name);
    vscode.window.showInformationMessage(
      'vscode-mcp 已启动 → http://' + HOST + ':' + port + '/call  token: ' + short +
      '  根=' + alive.join(',') + '（完整凭据见各根 .vscode-mcp.json）'
    );
  });
  context.subscriptions.push(cmd);

  // 0.3.0：多根 —— 收集全部根，跳过 fs 上不存在的
  rootList = collectRoots();
  const alive = rootList.filter((r) => r.exists);
  bootLog('roots=' + JSON.stringify(rootList) + ' alive=' + alive.length);
  if (alive.length === 0) {
    warnNoRoots(); // 不启服务、写警告日志、不抛异常
    return;
  }
  defaultRootDir = (alive.find((r) => r.writable) || alive[0]).path;
  rootDir = defaultRootDir;

  try {
    token = crypto.randomBytes(16).toString('hex');
    startedAt = new Date().toISOString();
    STATS.since = startedAt;
    server = createServer();
    const address = await listen(server);
    port = address.port;

    writeStateFiles();
    for (const r of alive) {
      try {
        ensureGitignore(r.path);
      } catch (e) {
        /* 单个根的 .gitignore 写失败不影响服务 */
      }
    }

    context.subscriptions.push({
      dispose: () => {
        try {
          server.close();
        } catch (e) {
          /* ignore */
        }
        server = null;
        port = 0;
      }
    });

    const short = token.slice(0, 6) + '…' + token.slice(-4);
    console.log(
      '[vscode-mcp] v' + VERSION + ' listening on http://' + HOST + ':' + port + '/call  token=' + short +
      '  roots=' + alive.map((r) => r.name + '=' + r.path).join(' | ')
    );
  } catch (err) {
    const msg = (err && err.message) || String(err);
    bootLog('activate failed: ' + msg);
    console.error('[vscode-mcp] start failed:', msg);
    vscode.window.showErrorMessage('vscode-mcp 启动失败: ' + msg);
    if (server) {
      try {
        server.close();
      } catch (e) {
        /* ignore */
      }
      server = null;
    }
  }
}

function deactivate() {
  // 0.4.0：退出前把每个动过的根的当日账本都结算进文件（多根窗口里各写自己的）
  try {
    flushAllStatsDays();
  } catch (e) {
    /* 落盘失败不影响退出 */
  }
  if (!server) return undefined;
  return new Promise((resolve) => {
    try {
      server.close(() => resolve());
    } catch (e) {
      resolve();
    }
    server = null;
    port = 0;
  });
}

module.exports = { activate, deactivate };
