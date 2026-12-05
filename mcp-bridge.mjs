// mcp-bridge.mjs — 把 vscode-mcp 的 HTTP 接口包装成标准 MCP(stdio) 服务
// 用法: node mcp-bridge.mjs <workspaceDir>
// 协议: MCP over stdio (NDJSON)，零依赖实现 initialize / tools/list / tools/call
// 0.0.3：read_file 增 maxBytes（默认 64KB/上限 4MB）；read_file 与 grep 的 format 默认 text。
// 0.1.0：read_file / apply_patch 增 fromSelection（读写活动编辑器选区）；grep 增 toFile + top
//        （完整命中落盘 .vscode-mcp-grep/，响应只回 top 条）；新增 set_selection 工具。
// 0.2.0：apply_patch 增 dryRun（只看不落盘）+ log（推送工程日志）；
//        read_file 增 fromGrep（回读 grep 落盘里第 N 条命中附近的几行）；diagnostics 增 log。
// 0.3.0：多根 —— 所有工具增可选 root（按根目录名/路径前缀选根，不传=第一个存在的根）；
//        新增 roots / stats / open_diff；read_file fromGrep 增 lines 批量（≤20 条）；
//        stats 增 reset / budget。
// 0.4.0：apply_patch 增 edits（多区间原子替换，1..50 条，与单区间参数互斥）；
//        grep 增 filesOnly（只定位文件）+ perFile（单文件命中上限）；
//        stats 增 report:"day"（今日累计，落盘 .vscode-mcp-stats.jsonl 一天一行）。
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const ws = process.argv[2] || process.cwd();
const cfgPath = path.join(ws, ".vscode-mcp.json");

function loadCfg() {
  const c = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  return { port: c.port, token: c.token, url: c.url || `http://127.0.0.1:${c.port}/call` };
}

async function callTool(tool, args) {
  const cfg = loadCfg();
  const r = await fetch(cfg.url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-token": cfg.token },
    body: JSON.stringify({ tool, args: normalizeArgs(args) }),
  });
  const text = await r.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  if (!r.ok) throw new Error(typeof body === "string" ? body : JSON.stringify(body));
  return body;
}

// 透传 maxHits / maxBytes / format / legacy（类型校正后再发，避免字符串数字被扩展误判）
function normalizeArgs(args) {
  const a = { ...(args || {}) };
  if (a.maxHits !== undefined && a.maxHits !== null && a.maxHits !== "") a.maxHits = Number(a.maxHits);
  else delete a.maxHits;
  if (a.maxBytes !== undefined && a.maxBytes !== null && a.maxBytes !== "") a.maxBytes = Number(a.maxBytes);
  else delete a.maxBytes;
  if (a.format !== undefined && a.format !== null && a.format !== "") a.format = String(a.format);
  else delete a.format;
  if (a.legacy !== undefined && a.legacy !== null) a.legacy = a.legacy === true || a.legacy === "true" || a.legacy === 1;
  else delete a.legacy;
  // 0.1.0：fromSelection / toFile 走布尔（"true"/1 都认），top 走数字
  // 0.2.0：dryRun / log 同样走布尔；fromGrep 里的 line/context 走数字
  for (const k of ["fromSelection", "toFile", "dryRun", "log", "reset", "filesOnly"]) {
    if (a[k] !== undefined && a[k] !== null) a[k] = a[k] === true || a[k] === "true" || a[k] === 1;
    else delete a[k];
  }
  for (const k of ["top", "startLine", "endLine", "start", "end", "budget", "perFile"]) {
    if (a[k] !== undefined && a[k] !== null && a[k] !== "") a[k] = Number(a[k]);
    else delete a[k];
  }
  // 0.4.0：stats report 走字符串
  if (a.report !== undefined && a.report !== null && String(a.report).trim() !== "") a.report = String(a.report).trim();
  else delete a.report;
  // 0.4.0：apply_patch edits 多区间（字符串 JSON 也吃，每条 start/end 校正成数字）
  if (a.edits !== undefined && a.edits !== null && a.edits !== "") {
    if (typeof a.edits === "string") {
      try { a.edits = JSON.parse(a.edits); } catch { /* 交给扩展报 bad_edits */ }
    }
    if (Array.isArray(a.edits)) {
      a.edits = a.edits.map((e) => {
        const o = e && typeof e === "object" ? { ...e } : {};
        for (const k of ["start", "end"]) {
          if (o[k] !== undefined && o[k] !== null && o[k] !== "") o[k] = Number(o[k]);
        }
        if (o.text !== undefined && o.text !== null) o.text = String(o.text);
        return o;
      });
    }
  } else {
    delete a.edits;
  }
  // 0.3.0：root 走字符串（根目录名或路径前缀）
  if (a.root !== undefined && a.root !== null && String(a.root).trim() !== "") a.root = String(a.root);
  else delete a.root;
  if (a.fromGrep !== undefined && a.fromGrep !== null) {
    if (typeof a.fromGrep === "string") {
      try { a.fromGrep = JSON.parse(a.fromGrep); } catch { delete a.fromGrep; }
    }
    if (a.fromGrep && typeof a.fromGrep === "object") {
      const g = { ...a.fromGrep };
      for (const k of ["line", "context"]) {
        if (g[k] !== undefined && g[k] !== null && g[k] !== "") g[k] = Number(g[k]);
        else delete g[k];
      }
      // 0.3.0：lines 批量（≤20 条），字符串数组也能吃
      if (g.lines !== undefined && g.lines !== null) {
        if (typeof g.lines === "string") {
          try { g.lines = JSON.parse(g.lines); } catch { g.lines = g.lines.split(",").map((x) => x.trim()); }
        }
        if (Array.isArray(g.lines)) {
          g.lines = g.lines
            .filter((x) => x !== null && x !== undefined && String(x).trim() !== "")
            .map((x) => Number(x));
          if (g.lines.length === 0) delete g.lines;
        } else {
          delete g.lines;
        }
      } else {
        delete g.lines;
      }
      a.fromGrep = g;
    } else {
      delete a.fromGrep;
    }
  } else {
    delete a.fromGrep;
  }
  return a;
}

const ROOT_SCHEMA = {
  type: "string",
  description: "0.3.0 多根工作区：选哪个根作为本次调用的工作区。可按根目录名（如 hack）、根目录 basename、或路径精确/前缀/后缀匹配；不传=第一个存在且可写的根。匹配不到（或指向一个 fs 上已不存在的根）→ 400 bad_root。用 vscode_roots 看有哪些根",
};
const FORMAT_SCHEMA = {
  type: "string",
  enum: ["text", "json"],
  description: "输出格式。不传=text（默认，直接返回纯文本/纯文本行，不包 JSON）；传 json 返回结构化对象；legacy:true 时恒为 json（旧客户端零变化）",
};
const LEGACY_SCHEMA = { type: "boolean", description: "true=返回 0.0.1 的旧字段（read_file 的 content / grep 的对象数组），并强制 JSON 出口" };
const MAX_BYTES_SCHEMA = {
  type: "number",
  minimum: 1,
  maximum: 4194304,
  description: "read_file 返回文本的字节硬上限，默认 65536（64KB），最大 4194304（4MB）。超出按字节截断且不切断 UTF-8 多字节字符，截断时结果带 {truncated:true, bytes, fileBytes}（需 format:json 才看得到元信息）",
};
const FROM_SELECTION_SCHEMA = {
  type: "boolean",
  description: "true=不读 path，直接作用于 vscode.window.activeTextEditor 的当前选区（读的是编辑器实时状态，含未保存缓冲区）。read_file 回 {ok,path,text,languageId,range:{startLine,endLine,startChar,endChar}}（行号 1-based）；apply_patch 用 text 替换选区并保存，回 {ok,changed:{target,rangeStart,rangeEnd,insertedLen}}。无活动编辑器 400 no_editor；选区为空 400 no_selection",
};
const TO_FILE_SCHEMA = {
  type: "boolean",
  description: "grep 专用。true=把完整命中写入 <工作区>/.vscode-mcp-grep/<YYYYMMDD-HHmmss>.json，响应收缩为 {ok,file,count,truncated,top:[[path,line,text]]}；不传（默认 false）时行为与 0.0.3 逐字节一致",
};
const TOP_SCHEMA = {
  type: "number",
  minimum: 0,
  maximum: 50,
  description: "grep toFile:true 时响应里 top 的条数，默认 5，硬上限 50",
};
const DRY_RUN_SCHEMA = {
  type: "boolean",
  description: "apply_patch 专用。true=一个字节都不落盘，只回 {ok,dryRun:true,wouldChange:{path,range:{startLine,endLine},old,new,delta}}（行号 1-based，old/new 截断到 2000 字符）。审计里记 loc{...,dryRun:true} 且不记 insertedLen",
};
const FROM_GREP_SCHEMA = {
  type: "object",
  description: "read_file 专用。从 grep toFile 落盘的 JSON 里回读命中行，**不重查、不读整文件**。两种用法：① 单条 line（原有）：取第 line 条命中（下标 line-1），读它指向的文件 (line±context) 行，回 {ok,path,line,text,range:{startLine,endLine}}，format:\"text\" 直接回这几行纯文本；② 批量 lines:[n1,n2,...]（最多 20 条）：一次回多条命中，恒回 {ok,hits:[{line,path,text,range}]}（text 为该命中 ±context 的上下文块）。file 越界/不存在、line 越界 → 400 bad_grep_file；lines 非法/超 20 条 → 400 bad_grep_lines / too_many_lines",
  properties: {
    file: { type: "string", description: "工作区 .vscode-mcp-grep/<...>.json 的相对路径（grep toFile:true 返回值里的 file）" },
    line: { type: "number", minimum: 1, description: "命中序号（1-based，对应落盘 JSON 的 matches[line-1]）。与 lines 二选一" },
    lines: {
      type: "array",
      items: { type: "number", minimum: 1 },
      maxItems: 20,
      description: "批量命中序号（1-based），最多 20 个。传了它就是批量模式：回 {ok,hits:[...]}，忽略 format/line",
    },
    context: { type: "number", minimum: 0, maximum: 20, description: "上下各读几行，默认 2，硬上限 20" },
  },
  required: ["file"],
};
const LOG_SCHEMA = {
  type: "boolean",
  description: "apply_patch / diagnostics 专用。true=向工作区 .vscode-mcp-eng-log.jsonl 追加一行 {ts,project,type,summary,refs}（type: patch/diag，refs 形如 \"<相对路径>:<起始行>-<结束行>\"，多区间时多条以分号分隔），供 flush-eng-log.mjs 并入统一工程日志",
};
const EDITS_SCHEMA = {
  type: "array",
  minItems: 1,
  maxItems: 50,
  description: "0.4.0 多区间原子替换（1..50 条），与单区间参数 start/end/text/fromSelection 互斥（同传 → 400 bad_edits）。每条 {start,end,text} 用字符偏移 [start,end)（0-based，end 不含，与单区间同口径）。校验 start<=end、0<=start、end<=文件长度、区间互不重叠；任一条不合格 → 400 bad_edits 且 conflicts 列出每一项（index/reason/…），一个字节都不改。通过后只构造一个 WorkspaceEdit，内部按 start 降序 replace（前面替换不会让后面偏移），一次 applyEdit。dryRun:true 回 {ok,dryRun:true,wouldChange:[{index,start,end,old,new,delta}]}；log:true 时 refs 记 \"文件:起行-止行;文件:起行-止行\"",
  items: {
    type: "object",
    properties: {
      start: { type: "number", minimum: 0, description: "起始字符偏移（含）" },
      end: { type: "number", minimum: 0, description: "结束字符偏移（不含）；start===end 表示纯插入" },
      text: { type: "string", description: "替换成什么（可为空串=删除）" },
    },
    required: ["start", "end"],
  },
};
const FILES_ONLY_SCHEMA = {
  type: "boolean",
  description: "0.4.0 grep 专用。true=只定位文件：回 {ok,count,files:[{path,count}],hitCount}，一行内容都不返回（count=命中文件数，hitCount=命中总数）。可与 toFile 共存：落盘仍是完整命中，响应换成这个摘要（仍带 file）。收集上限与 toFile 一样按 500 条收满",
};
const PER_FILE_SCHEMA = {
  type: "number",
  minimum: 0,
  maximum: 100,
  description: "0.4.0 grep 专用。单文件最多保留 N 条命中（默认 0=不限，硬上限 100）。某文件到顶只跳这一文件，其他文件照常扫；生效时响应带 perFile，发生过裁剪再带 trimmed:true",
};
const REPORT_SCHEMA = {
  type: "string",
  enum: ["day"],
  description: "0.4.0 stats 专用。\"day\"=今日累计（落盘的当日基线 + 本进程会话账本合并，见工作区 .vscode-mcp-stats.jsonl 一天一行）：{ok,report:\"day\",date,calls,bytesIn,bytesOut,estTokens,byTool,session:{calls,bytesIn,bytesOut,estTokens},since,file}。其他值 → 400 bad_report",
};

const TOOLS = [
  {
    name: "vscode_read_file",
    description: "读取 VS Code 当前工作区内的文件。默认直接返回纯文本（text/plain，未超 maxBytes 时就是原文；给了 start/end 就是该行区间）。maxBytes 默认 64KB、硬上限 4MB，超出按字节截断。传 format:\"json\" 才返回 {ok,path,text,start,end,totalLines[,truncated,bytes,fileBytes]}。fromSelection:true 时改读活动编辑器的选区（不需要 path），返回 {ok,path,text,languageId,range:{startLine,endLine,startChar,endChar}}（行号 1-based），format:\"text\" 直接回选区纯文本",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "工作区内相对路径。fromSelection:true 时可省略" },
        start: { type: "number" },
        end: { type: "number" },
        maxBytes: MAX_BYTES_SCHEMA,
        format: FORMAT_SCHEMA,
        legacy: LEGACY_SCHEMA,
        fromSelection: FROM_SELECTION_SCHEMA,
        fromGrep: FROM_GREP_SCHEMA,
        root: ROOT_SCHEMA,
      },
      required: [],
    },
  },
  {
    name: "vscode_list_files",
    description: "按 glob 列出工作区文件（忽略 .git/node_modules）",
    inputSchema: { type: "object", properties: { glob: { type: "string" }, root: ROOT_SCHEMA } },
  },
  {
    name: "vscode_grep",
    description: "在工作区内按正则搜索文本。默认返回纯文本，每行 path:line:text；maxHits 默认 20、硬上限 500，溢出时（format:json 下）truncated:true。传 format:\"json\" 才返回 {ok,pattern,glob,count,truncated,maxHits,matches:[[path,line,text]]}。toFile:true 时改为「完整命中落盘、响应只回 top 条」：{ok,file,count,truncated,top:[[path,line,text]]}。0.4.0：filesOnly:true 只定位文件（{ok,count,files:[{path,count}],hitCount}，不回行内容）；perFile:N 限制单文件命中条数（默认 0=不限、上限 100）；两者可与 toFile 共存",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        glob: { type: "string" },
        maxHits: { type: "number", minimum: 1, maximum: 500, description: "命中上限，默认 20，硬上限 500（legacy:true 时仍默认 200；toFile:true 或 filesOnly:true 时按 500 收满）" },
        format: FORMAT_SCHEMA,
        legacy: LEGACY_SCHEMA,
        toFile: TO_FILE_SCHEMA,
        top: TOP_SCHEMA,
        filesOnly: FILES_ONLY_SCHEMA,
        perFile: PER_FILE_SCHEMA,
        root: ROOT_SCHEMA,
      },
      required: ["pattern"],
    },
  },
  {
    name: "vscode_diagnostics",
    description: "获取 VS Code 语言服务报错/警告（Pylance/TS 等）。log:true 时把一条 {ts,project,type:\"diag\",summary,refs} 追加到工作区 .vscode-mcp-eng-log.jsonl",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        log: LOG_SCHEMA,
        root: ROOT_SCHEMA,
      },
    },
  },
  {
    name: "vscode_apply_patch",
    description: "用 WorkspaceEdit 替换文件中的 [start,end) 字符区间并保存，可在编辑器里撤销。dryRun:true 时只看不改：回 {ok,dryRun:true,wouldChange:{path,range:{startLine,endLine},old,new,delta}}。log:true 时把改动记进 .vscode-mcp-eng-log.jsonl。fromSelection:true 时改为「用 text 替换活动编辑器的当前选区」，返回 {ok,changed:{target,rangeStart,rangeEnd,insertedLen}}（range 为 1-based 行号，含端点）；无选区 400 no_selection。0.4.0：edits:[{start,end,text},…] 一次改多处（1..50 条，只构造一个 WorkspaceEdit，任一条不合格 → 400 bad_edits 且 conflicts 列出每一项、一个字节都不改；dryRun 回 {ok,dryRun:true,wouldChange:[…]}；log 的 refs 多条以分号分隔）",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "工作区内相对路径。fromSelection:true 时可省略；edits 模式下必填" },
        start: { type: "number", description: "单区间起点（字符偏移，含）。edits 模式下不要传" },
        end: { type: "number", description: "单区间终点（字符偏移，不含）。edits 模式下不要传" },
        text: { type: "string", description: "单区间替换成什么。edits 模式下不要传" },
        edits: EDITS_SCHEMA,
        fromSelection: FROM_SELECTION_SCHEMA,
        dryRun: DRY_RUN_SCHEMA,
        log: LOG_SCHEMA,
        root: ROOT_SCHEMA,
      },
      required: [],
    },
  },
  {
    name: "vscode_set_selection",
    description: "打开工作区内的文件并设置活动编辑器选区（1-based 行号，含端点；选区= startLine 行首 到 endLine 行尾）。返回 {ok,path,range:{startLine,endLine}}。用于把「活动编辑器+选区」摆成已知状态，或把位置指给人看",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        startLine: { type: "number", minimum: 1 },
        endLine: { type: "number", minimum: 1, description: "缺省= startLine" },
        root: ROOT_SCHEMA,
      },
      required: ["path", "startLine"],
    },
  },
  {
    name: "vscode_run_task",
    description: "执行 .vscode/tasks.json 中已声明的任务（不执行任意 shell）",
    inputSchema: { type: "object", properties: { name: { type: "string" }, root: ROOT_SCHEMA }, required: ["name"] },
  },
  {
    name: "vscode_roots",
    description: "0.3.0 多根工作区：列出本窗口的所有根 {ok, roots:[{name,path,port,exists}]}。fs 上已不存在的根也会列出来（exists:false、port:0）——桥会跳过它们，不因为第一个根被删掉就整桥不启动",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "vscode_stats",
    description: "桥自己的账本：(a) 会话账本（内存，进程重启清零；stats 调用自身不计账）：{ok, calls, bytesIn, bytesOut, estTokens, byTool:{tool:{calls,bytes,estTokens}}, since}；(b) 0.4.0 日账本落盘 <工作区>/.vscode-mcp-stats.jsonl，一天一行 {date,calls,bytesIn,bytesOut,estTokens,byTool}，同日反复写覆盖不追加。report:\"day\" → 今日累计（文件基线 + 会话账本合并，带 session 子对象与 file）；reset:true → 先把当日行写盘再把会话账本归零（日账本保留）；budget:<n> 且 estTokens 超阈值时响应加 warn:\"budget_exceeded\" 与 over。estTokens 按响应体估算（ASCII 4 字符/token、CJK 1.5 字符/token）",
    inputSchema: {
      type: "object",
      properties: {
        reset: { type: "boolean", description: "true=把当日行写盘后，把会话账本清零（since 重置为此刻）再返回" },
        report: REPORT_SCHEMA,
        budget: { type: "number", minimum: 0, description: "token 预算阈值；estTokens 超了才加 warn/over" },
      },
    },
  },
  {
    name: "vscode_open_diff",
    description: "0.3.0 dryRun 之后的人眼确认：用 vscode.diff 打开「原文件」vs「把 [start,end) 换成 text 之后的虚拟文档」（右值是不落盘的 untitled 文档）。start/end 与 apply_patch 同口径（字符偏移，0-based，[start,end)）。回 {ok,opened:true,path,range:{startLine,endLine}}；文件本身不会被改动",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        start: { type: "number", minimum: 0 },
        end: { type: "number", minimum: 0 },
        text: { type: "string" },
        root: ROOT_SCHEMA,
      },
      required: ["path", "text"],
    },
  },
];

const MAP = {
  vscode_read_file: "read_file",
  vscode_list_files: "list_files",
  vscode_grep: "grep",
  vscode_diagnostics: "diagnostics",
  vscode_apply_patch: "apply_patch",
  vscode_set_selection: "set_selection",
  vscode_run_task: "run_task",
  vscode_roots: "roots",
  vscode_stats: "stats",
  vscode_open_diff: "open_diff",
};

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\n"); }

rl.on("line", async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  try {
    if (method === "initialize") {
      send({ jsonrpc: "2.0", id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "vscode-mcp-bridge", version: "0.4.0" } } });
      return;
    }
    if (method === "notifications/initialized" || method === "initialized") return;
    if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      return;
    }
    if (method === "tools/call") {
      const name = params?.name;
      const tool = MAP[name];
      if (!tool) throw new Error("unknown_tool: " + name);
      const out = await callTool(tool, params?.arguments || {});
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: typeof out === "string" ? out : JSON.stringify(out) }] } });
      return;
    }
    // 其他方法一律回空结果，避免客户端卡死
    send({ jsonrpc: "2.0", id, result: {} });
  } catch (e) {
    send({ jsonrpc: "2.0", id, error: { code: -32603, message: String(e.message || e) } });
  }
});
