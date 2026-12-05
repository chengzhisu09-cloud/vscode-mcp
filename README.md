# vscode-mcp

把 VS Code 的编辑器能力开成本地 HTTP 服务，供多智能体调用。纯 JavaScript，无构建、无 TypeScript。

服务只监听 `127.0.0.1`（随机端口），只接受 `POST /call`，只认 `x-token`。

> **先读 [docs/routing.md](docs/routing.md)**：什么时候该走桥、什么时候走 CLI，以及桥的硬约束。走错了比不走更贵。

## 一、启动与凭据

1. 在 VS Code 里打开一个文件夹**或一个多根工作区**（0.3.0 起支持多根，见第六节）。
2. 扩展激活（`onStartupFinished`）后在**每个存在的根**各写一份 `.vscode-mcp.json`：

```json
{
  "version": "0.3.0",
  "name": "dsh-multiagent",
  "path": "D:\\path\\to\\workspace",
  "port": 51234,
  "token": "0f1e2d3c4b5a69788796a5b4c3d2e1f0",
  "startedAt": "2026-12-02T12:00:00.000Z",
  "url": "http://127.0.0.1:51234/call",
  "workspace": "D:\\path\\to\\workspace",
  "roots": [{ "name": "dsh-multiagent", "path": "D:\\path\\to\\workspace", "port": 51234, "exists": true }],
  "tools": ["ping", "roots", "stats", "read_file", "list_files", "grep", "diagnostics", "apply_patch", "open_diff", "set_selection", "run_task"]
}
```

3. 命令面板运行 `vscode-mcp: 显示服务信息` 也能看到端口/ token / 有效根（token 截断显示）。
4. 扩展会自动往每个根的 `.gitignore` 追加本桥的产物（已存在则跳过）。

> 每次 VS Code 启动都会换端口、换 token，接入方读 `.vscode-mcp.json` 即可，不要硬编码。

## 二、协议

```
POST http://127.0.0.1:PORT/call
Content-Type: application/json
x-token: <token>

{"tool":"read_file","args":{"path":"package.json","start":1,"end":40}}
```

成功：HTTP 200 + 工具结果（含 `"ok": true`）。
失败：`{"ok":false,"error":"..."}`：401 鉴权失败 / 400 参数或路径越界 / 404-405 路由或方法不对 / 413 body 超 1MB / 500 内部错误。

```bash
curl -s -X POST http://127.0.0.1:PORT/call \
  -H "content-type: application/json" \
  -H "x-token: <token>" \
  -d '{"tool":"ping","args":{}}'
```

## 三、工具集

| 工具 | args | 返回 |
| --- | --- | --- |
| `ping` | `{}` | `{ok, version, workspace, port}` |
| `read_file` | `{path?, start?, end?, maxBytes?, format?, legacy?, fromSelection?, fromGrep?}` | 默认**直接回纯文本**（`text/plain`）。`format:"json"` → `{ok, path, text, start, end, totalLines}`；一旦被 `maxBytes` 截断则附 `{truncated:true, bytes, fileBytes}`。`start/end` 为 1-based 行号、`end` 含端点；`maxBytes` 默认 **65536（64KB）**、硬上限 **4MB**，按字节截断且不切断 UTF-8 多字节字符。`fromSelection:true` → 读活动编辑器**选区**（不需要 `path`）：`format:"json"` 回 `{ok, path, text, languageId, range:{startLine,endLine,startChar,endChar}}`，默认 `text` 直接回选区纯文本；无活动编辑器 → 400 `no_editor`，选区为空 → 400 `no_selection`。`fromGrep:{file,line,context?}` → 从 grep 落盘里取第 `line` 条命中，只回读它所在文件 `line±context` 行（`context` 默认 2、上限 20）：`{ok,path,line,text,range:{startLine,endLine}}`；`file` 越界/不存在/下标越界 → 400 `bad_grep_file` |
| `list_files` | `{glob?}` | `{ok, glob, count, files:["相对/路径"]}`，默认 `**/*`，默认忽略 `**/{.git,node_modules,.vscode-mcp.log,.vscode-mcp-grep}/**`，上限 2000 |
| `grep` | `{pattern, glob?, maxHits?, format?, legacy?, toFile?, top?}` | 默认**直接回纯文本**，每行 `path:line:text`。`format:"json"` → `{ok, pattern, glob, count, truncated, maxHits, matches:[[path,line,text]]}`，`pattern` 是正则（非法正则自动退化为字面匹配），`maxHits` 默认 **20**、硬上限 500，溢出时 `truncated:true`。`toFile:true` → 完整命中（上限 500）写 `.vscode-mcp-grep/<YYYYMMDD-HHmmss>.json`，响应收缩为 `{ok, file, count, truncated, top:[[path,line,text]]}`，`top` 默认 **5**、硬上限 50 |
| `diagnostics` | `{path?, log?}` | `{ok, count, diagnostics:[{path,line,column,severity,message,source,code}]}`，来自 `vscode.languages.getDiagnostics()`。`log:true` → 额外向 `.vscode-mcp-eng-log.jsonl` 记一条 `diag` |
| `apply_patch` | `{path?, start?, end?, text, fromSelection?, dryRun?, log?}` | `{ok, path, changed:{start,end,removed,inserted,delta}, saved}`；按**字符**区间 `[start,end)` 用 `vscode.WorkspaceEdit` 替换并保存。`fromSelection:true` → 用 `text` 替换活动编辑器当前选区，回 `{ok, changed:{target, rangeStart, rangeEnd, insertedLen}}`（`rangeStart/rangeEnd` 为 1-based 行号、含端点）；无选区 → 400 `no_selection`。`dryRun:true` → **不落盘**，回 `{ok, dryRun:true, wouldChange:{path, range:{startLine,endLine}, old, new, delta}}`（`old/new` 截断到 2000 字符）。`log:true` → 额外向 `.vscode-mcp-eng-log.jsonl` 记一条 `patch` |
| `set_selection` | `{path, startLine, endLine?}` | `{ok, path, range:{startLine,endLine}}`；打开文件并把选区设成 `startLine` 行首 → `endLine` 行尾（1-based、含端点），`endLine` 缺省等同 `startLine`。给测试摆状态，也用来把位置「指」给人看 |
| `run_task` | `{name}` | `{ok, started, source, id}`；先精确匹配 `vscode.tasks.fetchTasks()` 的任务名，再忽略大小写匹配；找不到 → `task_not_found` |
| `roots` | `{}` | **0.3.0** `{ok, roots:[{name,path,port,exists}]}`；fs 上已不存在的根也会列出来（`exists:false`、`port:0`），桥跳过它们 |
| `stats` | `{reset?, budget?}` | **0.3.0** `{ok, calls, bytesIn, bytesOut, estTokens, byTool:{tool:{calls,bytes,estTokens}}, since}`；`reset:true` 清零；`budget:<n>` 且 `estTokens` 超阈值 → 附加 `warn:"budget_exceeded"` 与 `over` |
| `open_diff` | `{path, start, end, text}` | **0.3.0** `{ok, opened:true, path, range:{startLine,endLine}}`；用 `vscode.diff` 打开「原文件」vs「`[start,end)` 换成 `text` 之后的 untitled 虚拟文档」，**不落盘** |

> 0.3.0 起**所有工具**都接受可选 `root`（根目录名 / 路径前缀，见 6.2），不传=第一个存在且可写的根。

`diagnostics` 的 `severity` 取值为 `error` / `warning` / `information` / `hint`。

### 省 token 的开关（0.0.3）

| 开关 | 作用 | 省多少（实测响应字节） |
| --- | --- | --- |
| `read_file` / `grep` 默认 `format:"text"` | 不传 `format` 就直接回纯文本，省掉键名、JSON 转义与外层包装 | `read_file` 五份真实文件合计 409759B → 264320B（−35.5%）；`grep` 整工作区 23518B → 1459B（−93.8%） |
| `grep` 默认 `maxHits=20`（0.0.2 是 50）+ 三元数组 | 命中数直接砍到 20 | 600 命中样本 14151B → 812B（−94.3%） |
| `read_file` 默认 `maxBytes=65536` | 单次最多返回 64KB，超出按字节截断（不切碎 UTF-8） | `lib/ui-client.js` 124728B → 65536B（−47.5%） |

兼容开关：`legacy:true` **强制 JSON** 且回到 0.0.1 的形状（`read_file` 带 `content`；`grep` 回对象数组、默认 200 条），老调用方不用改。

```bash
# 纯文本，直接进模型上下文
curl -s -X POST http://127.0.0.1:PORT/call -H "content-type: application/json" -H "x-token: <token>" \
  -d '{"tool":"grep","args":{"pattern":"export","glob":"lib/*.js","maxHits":20,"format":"text"}}'
# → lib/store.js:10:export const TASK_STATUS = [...]
```

`mcp-bridge.mjs` 的 `tools/list` 已带 `maxHits`（number，1–500，默认 20）、`maxBytes`（number，1–4194304，默认 65536）与 `format`（`"text" | "json"`，默认 `text`），`tools/call` 原样透传。

### 选区闭环 + grep 落盘（0.1.0）

一次「改 30 行」原来得把整个文件灌进上下文；现在只付那 30 行的钱。实测样本：`big-real.js`，**30368B / 560 行**，改第 401–430 行。

| 一次「改 30 行」的完整流程 | 响应字节（实测） | 估算 token |
| --- | --- | --- |
| 旧法：`read_file` 整文件（默认 text）+ `apply_patch` 按字符区间 | 30479B | ~8466 |
| 旧法：`read_file` 整文件（`format:"json"`）+ `apply_patch` | 31118B | ~8644 |
| **新法**：`set_selection` + `read_file fromSelection`（text）+ `apply_patch fromSelection` | **1818B** | **~505** |
| 新法：同一流程走 `format:"json"` | 1982B | ~551 |

**省 16.8×**。而且选区只有 30 行时主体就是 1649B —— 花多少只取决于你圈多大，跟文件多长无关。

grep 侧同样一刀：整工作区 200 条命中（`legacy` 对象数组）18992B → `toFile:true` **430B**（500 条完整命中落盘到 `.vscode-mcp-grep/<YYYYMMDD-HHmmss>.json`，响应只回 `top` 5 条），省 **97.7%**。

```bash
# 1) 把活动编辑器第 401-430 行选起来（顺便让用户看见你在改哪）
#    {"tool":"set_selection","args":{"path":"big-real.js","startLine":401,"endLine":430}}
# 2) 只读这个选区（默认就是纯文本，连 JSON 壳都没有）
#    {"tool":"read_file","args":{"fromSelection":true}}
# 3) 用新代码换掉这个选区（进撤销栈 + 自动保存）
#    {"tool":"apply_patch","args":{"fromSelection":true,"text":"...新代码..."}}
```

审计口径（`.vscode-mcp.log` 的 `loc`）：`set_selection` → `{target, rangeStart, rangeEnd}`；`apply_patch fromSelection` → `{target, rangeStart, rangeEnd, insertedLen}`（行号为 1-based，含端点）；`grep toFile` → `{target:"<落盘文件>", count}`。

### 省 token 的第四档：dryRun / fromGrep / 自动纪律（0.2.0）

前三档省的都是「往回搬的字节」，第四档省的是**回合数**：模型每发一次 tool call，整个上下文就要重发一遍，所以少一轮远比少一千字节值钱。

| 开关 | 解决什么 | 一次调用的代价（实测响应字节） |
| --- | --- | --- |
| `apply_patch dryRun:true` | 「改完才发现改错」：先要一份 `wouldChange` —— 会改哪个文件、哪几行、原文是什么、新文是什么、净增几个字符。**一个字节都不落盘**，不进撤销栈 | 同一处改动（34B→52B）：`read_file` 先看 + 真改的两步法 **232B**（113B + 119B）→ dryRun 一步 **215B**；真正省的是「改错→回滚→再改」那几轮 |
| `read_file fromGrep` | 「grep 完又整文件读一遍」：命中已经落盘，只回读命中的那几行 | `many.txt`（22584B）：整文件 **18984B** → `fromGrep`（±2 行）**83B**（**−99.6%**）。同一次查找：旧法 grep 500 条对象数组 **14151B** → `toFile` **320B** → `fromGrep` 回读第 3 条 **83B** |
| `log:true`（`apply_patch` / `diagnostics`） | 「改完忘了写工程日志」：改动与诊断结论自动排队进工作区 `.vscode-mcp-eng-log.jsonl`，再由 `flush-eng-log.mjs` 批量并入统一工程日志，不用模型再单独发一轮 | 每次只多写一行 JSON（约 150B，不进模型上下文），省掉「再发一轮写日志」 |

```jsonc
// 1) 先看清楚：不落盘，只问「会改成什么」
{"tool":"apply_patch","args":{"path":"lib/store.js","start":8120,"end":8129,"text":"…","dryRun":true}}
// → {"ok":true,"dryRun":true,"wouldChange":{"path":"lib/store.js","range":{"startLine":401,"endLine":430},
//     "old":"…","new":"…","delta":9}}          old/new 各截断到 2000 字符，行号 1-based

// 2) grep 落盘之后只回读命中的那几行（第 3 条命中，上下各 2 行）
{"tool":"grep","args":{"pattern":"TASK_STATUS","glob":"lib/*.js","toFile":true}}
// → {"ok":true,"file":".vscode-mcp-grep/20261202-224512.json","count":7,"top":[…],"truncated":false}
{"tool":"read_file","args":{"fromGrep":{"file":".vscode-mcp-grep/20261202-224512.json","line":3,"context":2}}}
// → 默认 text 出口，直接就是那 5 行；format:"json" 才有 {ok,path,line,text,range}

// 3) 改完自动留痕（diagnostics 同理：{"tool":"diagnostics","args":{"path":"lib/store.js","log":true}}）
{"tool":"apply_patch","args":{"path":"lib/store.js","start":8120,"end":8129,"text":"…","log":true}}
```

`fromGrep` 的安全边界：`file` 必须在 `<工作区>/.vscode-mcp-grep/` 下、`line` 必须是落盘 JSON 里真实存在的命中序号；越界、不存在、目录不对一律 **400 `bad_grep_file`**。

`.vscode-mcp-eng-log.jsonl` 一行一条 `{ts, project, type, summary, refs}`：`type` 为 `patch` / `diag`，`refs` 为 `"<相对路径>:<起始行>-<结束行>"`（`diagnostics` 单文件取真实行数、全量取 `(all):1-99999`），`project` 取工作区目录名，`summary` 形如 `bridge patch lib/store.js:401-430 (+9 chars)`。`dryRun` 与 `log:true` 可以同时传 —— 不落盘，但照样留一条 `(dryRun, +9 chars)` 的痕迹。

并轨（仓库根的 `flush-eng-log.mjs`，也随 vsix 一起装）：

```bash
node flush-eng-log.mjs <workspaceDir>
# 逐条：node "<ENG_LOG_DIR>\log.mjs" append --project <p> --type <t> --summary <s> --refs <r>
# 成功的条目追加进 .vscode-mcp-eng-log.done.jsonl；失败的留在原文件并打印 exit code 与 stderr
```

`.gitignore` 自动追加 `.vscode-mcp-eng-log.jsonl`、`.vscode-mcp-eng-log.done.jsonl` 与 `.done`。

## 四、安全边界

- 路径解析后必须落在工作区根内，否则 `{"ok":false,"error":"outside_workspace"}`。
- 拒绝绝对路径（含 `C:\...`、`\\server\share`）与任何 `..` 路径段。
- **不实现任意 shell 执行**。唯一可执行的只有工作区里已声明的 VS Code task（`.vscode/tasks.json`）。
- 审计：每次调用（含失败）向工作区 `.vscode-mcp.log` 追加一行 JSON，args 摘要会截断长文本。
  - 基础字段固定为 `{t, tool, args, ok, ms}`；
  - `apply_patch` 追加 `loc:{target, rangeStart, rangeEnd, insertedLen}`；
  - `apply_patch dryRun:true` 追加 `loc:{target, rangeStart, rangeEnd, dryRun:true}`（**不记 `insertedLen`**，因为没落盘）；
  - `diagnostics` 追加 `loc:{target: path | "(all)", count}`；
  - `read_file` 不记 `loc`（噪音）。
- `read_file fromGrep` 只能读 `<工作区>/.vscode-mcp-grep/` 下的 JSON，并按其中记录的相对路径回读 —— 不能借此读工作区外的文件；越界一律 `bad_grep_file`。
- `.vscode-mcp-eng-log.jsonl` 只写工作区根，内容是可公开的路径/摘要，不写 token、不写文件正文。
- 服务只绑 `127.0.0.1`，token 用 `crypto.randomBytes(16)` 生成 32 位十六进制，比较用 `crypto.timingSafeEqual`。

## 五、接入片段

把 `PORT` / `<token>` 换成 `.vscode-mcp.json` 里的实际值。

### 1. agy

```bash
agy mcp add vscode --transport http --url http://127.0.0.1:PORT --header "x-token: <token>"
```

### 2. codex

`~/.codex/config.toml`：

```toml
[mcp_servers.vscode]
url = "http://127.0.0.1:PORT/call"
# 若你的 codex 版本只认 stdio，就用下面这种 http 头写法（新版支持）：
# command = "npx"
# args = ["-y", "mcp-remote", "http://127.0.0.1:PORT/call", "--header", "x-token: <token>"]

[mcp_servers.vscode.headers]
x-token = "<token>"
```

### 3. DSH

在 profile 的 MCP 配置里加同名 server（`~/.dsh/profiles/<profile>/mcp.json` 或 GUI 的 MCP 配置面板）：

```json
{
  "mcpServers": {
    "vscode": {
      "transport": "http",
      "url": "http://127.0.0.1:PORT/call",
      "headers": {
        "x-token": "<token>"
      }
    }
  }
}
```

## 六、多根与账本（0.3.0）

### 6.1 多根工作区：坏根不再拖死整桥

0.2.0 只认 `vscode.workspace.workspaceFolders[0]`。多根窗口里**第一个根恰好是个已删除目录**时，写状态文件直接 ENOENT，整桥不启动（真实现场：`app.code-workspace` 的第一个根 `<VSCODE_APP>` 被删，第二个根 `<WORKSPACE>` 明明好好的）。0.3.0 起：

- 遍历所有根，**fs 上不存在的根直接跳过**，只在扩展宿主控制台留一行 `跳过不存在的根: <path>`；
- 每个存在的根**各写一份** `.vscode-mcp.json`（`name`/`path` 各根不同，`port`/`token` 共用同一个服务），并各自补 `.gitignore`；
- **0 个有效根**：不启动服务，只往 `%TEMP%\vscode-mcp-warning.log` 追加一条 `{warn:"no_valid_root"}` 并弹一条警告——不抛异常、不影响窗口。

```json
// <root>/.vscode-mcp.json（0.3.0）
{
  "version": "0.3.0",
  "name": "dsh-multiagent",
  "path": "D:\\work-0\\dsh-multiagent",
  "port": 51234,
  "token": "0f1e2d3c4b5a69788796a5b4c3d2e1f0",
  "startedAt": "2026-12-02T12:00:00.000Z",
  "url": "http://127.0.0.1:51234/call",
  "workspace": "D:\\work-0\\dsh-multiagent",
  "roots": [
    { "name": "app", "path": "D:\\VSCode\\resources\\app", "port": 0, "exists": false },
    { "name": "dsh-multiagent", "path": "D:\\work-0\\dsh-multiagent", "port": 51234, "exists": true }
  ],
  "tools": ["ping", "roots", "stats", "read_file", "list_files", "grep", "diagnostics", "apply_patch", "open_diff", "set_selection", "run_task"]
}
```

### 6.2 `roots` 与 `root` 参数

```bash
# 先看有哪些根（无效根也列出来）
curl -s -X POST http://127.0.0.1:PORT/call -H "x-token: TOKEN" -H "content-type: application/json" \
  -d '{"tool":"roots","args":{}}'
# → {"ok":true,"roots":[{"name":"app","path":"D:\\VSCode\\resources\\app","port":0,"exists":false},
#                        {"name":"dsh-multiagent","path":"D:\\work-0\\dsh-multiagent","port":51234,"exists":true}]}
```

**所有工具**都多了一个可选 `root`：

| 写法 | 命中规则 |
|---|---|
| `"root":"dsh-multiagent"` | 根目录名（`workspaceFolders[].name`）精确匹配 |
| `"root":"hack"` | 同上；再退到目录 basename |
| `"root":"D:\\work-0\\dsh-multiagent"` | 路径精确匹配 |
| `"root":"<WORKSPACE>"` | 路径前缀匹配（会命中 `<WORKSPACE>`） |
| 不传 | 第一个**存在且可写**的根 |
| 匹配不到 / 指向已失效的根 | `400 bad_root`（不会静默回落到别的根——写错根比报错危险） |

### 6.3 `stats`：桥自己的账本

**会话账本**（内存累计、进程重启清零；`stats` 调用自身不计账）；0.4.0 起另有**日账本落盘**
（`.vscode-mcp-stats.jsonl`，一天一行，见第七节 7.3）。

```bash
curl -s ... -d '{"tool":"stats","args":{}}'
# → {"ok":true,"calls":85,"bytesIn":8926,"bytesOut":1526003,"estTokens":372604,
#    "byTool":{"read_file":{"calls":45,"bytes":1395747,"estTokens":339499}, ...},
#    "since":"2026-12-02T14:30:09.593Z"}
```

- `estTokens` 按**响应体**估算（请求不进模型上下文）：ASCII 4 字符/token、CJK 1.5 字符/token，与 [cost-model.mjs](<REPO>\cost-model.mjs) 同一口径。
- `reset:true` 清零（`since` 重置为此刻）；0.4.0 起先把当日行写盘再归零。
- `budget:<number>`：`estTokens` 超阈值时响应多两个字段 `warn:"budget_exceeded"` 与 `over`（超出多少 token），方便 agent 自己踩刹车。
- 0.4.0：`report:"day"` 回今日累计（落盘基线 + 会话账本合并）。

### 6.4 `fromGrep` 批量回读 + `open_diff` 预览

```jsonc
// 一次把 20 条命中附近的行全拿回来（不重查、不读整文件）
{"tool":"read_file","args":{"fromGrep":{"file":".vscode-mcp-grep/20261202-225329.json","lines":[1,3,5],"context":2}}}
// → {"ok":true,"hits":[{"line":1,"path":"lib/store.js","text":"…","range":{"startLine":1,"endLine":3}}, …]}

// dryRun 之后让人眼在编辑器里确认（左=原文件，右=替换后的 untitled 虚拟文档）
{"tool":"open_diff","args":{"path":"lib/store.js","start":1024,"end":1100,"text":"…新代码…"}}
// → {"ok":true,"opened":true,"path":"lib/store.js","range":{"startLine":31,"endLine":34}}
```

`lines` 上限 20 条（超了 `400 too_many_lines`）；不传 `lines` 时单条 `line` 的用法**逐字节不变**。`open_diff` 的 `start`/`end` 与 `apply_patch` 同口径（字符偏移、`[start,end)`），**一个字节都不落盘**。

### 6.5 多根落地时踩到的三个坑（都有实测）

1. **`.code-workspace` 多根窗口里，光靠 `activationEvents:["onStartupFinished"]` 不会激活本扩展。**
   同一个包在单根文件夹窗口里正常激活，在 workSpace 窗口里扩展宿主只激活别人、不激活它。
   修法：`package.json` 写 `"activationEvents": ["*", "onStartupFinished"]`（同时补 `extensionKind` 与 `capabilities.untrustedWorkspaces`）。
   现场证据：`%TEMP%\vscode-mcp-boot.log` 里，多根窗口到 `activate v0.3.0 folders=[...]` 这一行才算真起来了。
2. **VS Code 会在开窗时自己剔掉不存在的根 —— 但不是每次都剔。**
   `app.code-workspace`（第一个根 `<VSCODE_APP>` 已被删）里，VS Code 把 `workspaceFolders` 缩成了只剩 `dsh-multiagent`；
   而演示工作区里同一个位置被删掉后，`workspaceFolders` 仍保留它。所以两种情形都要能跑：
   0.3.0 用 `collectRoots()`（开窗时过滤）+ `refreshRoots()`（每次调用前实时校正 `exists`）覆盖。
3. **覆盖安装后必须整进程重启 VS Code，`Reload Window` 不够。**
   运行中的实例会在扩展目录被替换后把那份扩展从注册表里摘掉，重启窗口仍然不激活。
   判断依据：`%APPDATA%\Code\logs\<会话>\window*\exthost\exthost.log` 里没有 `_doActivateExtension local.vscode-mcp`。

### 6.6 自检日志（排查「窗口起了但桥没起」）

| 文件 | 内容 |
|---|---|
| `%TEMP%\vscode-mcp-boot.log` | 每次 `activate` 一行：版本、`workspaceFolders` 快照、`collectRoots()` 结果与存活数、启动失败原因 |
| `%TEMP%\vscode-mcp-warning.log` | 0 个有效根时追加 `{warn:"no_valid_root", roots:[...]}`（服务不启动、不抛异常） |
| `<根>/.vscode-mcp.log` | 每次调用的审计行 `{t,tool,args,ok,ms[,loc]}`（默认根=当前调用解析出的根） |

## 七、一次改多处 / 只定位文件 / 账本落盘（0.4.0）

### 7.1 一次改多处：`apply_patch edits:[…]`（原子）

单区间只能改一段，改三处就得来回三次「读 → 改」，还要自己换算偏移。0.4.0 加 `edits`：

```json
{"tool":"apply_patch","args":{"path":"lib/store.js","edits":[
  {"start":1024,"end":1040,"text":"const TTL_MS = 60_000;"},
  {"start":2048,"end":2048,"text":"// 追加一行"},
  {"start":3300,"end":3312,"text":"return out;"}
]}}
```

- **1..50 条**，与单区间参数（`start`/`end`/`text`/`fromSelection`）**互斥**；同传 → `400 bad_edits`。
- 校验：`start<=end`、`0<=start`、`end<=文件长度`、区间互不重叠（同 `start` 也算冲突）。
  任何一条不合格 → `400 bad_edits`，响应里 `conflicts` 逐项列出 `{index,reason,…}`，**一个字节都不改**
  （先全量校验，再构造编辑）。
- 通过校验后只构造**一个** `WorkspaceEdit`，内部按 `start` **降序** `replace`，
  前面替换不会让后面的偏移漂移；一次 `applyEdit`，失败即整批不生效。
- 响应：`{ok,path,count,delta,saved,changed:[{index,start,end,removed,inserted,delta},…]}`。
- `dryRun:true` → `{ok,dryRun:true,wouldChange:[{index,start,end,old,new,delta},…]}`（按 `index` 原序，不落盘）。
- `log:true` → `refs` 记 `文件:起行-止行;文件:起行-止行`（多条分号分隔，行号在改动前算好）。

```bash
# 改 3 处：单区间 3 次 352B（3 次请求）  ->  edits 一次 289B（1 次请求）
# 离线实测见 test-slim.mjs 的「0.4.0 字节对比」
```

### 7.2 只定位文件：`grep filesOnly` / `perFile`

问「这段代码在哪些文件里」时，不需要 500 行命中内容：

```json
{"tool":"grep","args":{"pattern":"NEEDLE","glob":"**/*.js","filesOnly":true}}
# → {"ok":true,"count":1,"hitCount":500,"files":[{"path":"many.js","count":500}],"truncated":true}
```

- `filesOnly:true` → `{ok,count,files:[{path,count}],hitCount}`，**一行内容都不回**
  （`count`=命中文件数，`hitCount`=命中总数）。收集口径与 `toFile` 一样按 500 条收满。
- `perFile:N`（默认 `0`=不限，硬上限 `100`）→ 单文件最多保留 N 条命中；
  某文件到顶只跳这一文件，其他文件照常扫。生效时响应带 `perFile`，发生过裁剪再带 `trimmed:true`。
- 两者可与 `toFile` 共存：**落盘仍是完整命中**，响应换成 filesOnly 摘要（仍带 `file`）。

```bash
# 600 命中取 500：回行内容 25175B  ->  filesOnly 只定位 95B（省 99.6%）
```

### 7.3 账本落盘：`.vscode-mcp-stats.jsonl`（一天一行）

0.3.0 的账本只在内存里，进程重启就归零，没法对账。0.4.0 把它落到工作区根：

```json
{"date":"2026-12-02","calls":96,"bytesIn":9957,"bytesOut":1578829,"estTokens":385022,
 "byTool":{"read_file":{"calls":45,"bytes":1446557,"estTokens":351435},"grep":{...}, ...}}
```

- **一天一行**；同一天反复写**覆盖该行**，不追加重复行（整文件原子重写，其他日期原样保留）。
- **多根窗口里每个根各一份**：账本跟着「本次调用解析出的根」走，切根不会把 A 的调用算进 B 的账。
- `stats {report:"day"}` → 今日累计 = 落盘的当日基线 + 本进程在该根上的增量（响应带 `session`、`root`、`file`）。
- `stats {reset:true}` → **先把当日行写盘**，再把会话账本归零（日账本作为已结账基线保留，供对账）。
- 每 25 次记账顺手落一次盘，`deactivate()` 再结算一次；写盘失败不影响任何工具调用。
- 已写进 `.gitignore`（`extension.js` 的 `ensureGitignore()` 也会自动补这一行）。

## 八、开发与打包

```bash
node --check extension.js
node --check mcp-bridge.mjs
node --check flush-eng-log.mjs
node <VSCODE_VSCE>/vsce package --no-dependencies --allow-missing-repository -o vscode-mcp-0.4.0.vsix
code --install-extension vscode-mcp-0.4.0.vsix --force
node test-slim.mjs                # 无需 VS Code：契约离线自测（0.0.3~0.4.0，64 条）
node test-mcp.mjs <工作区路径>     # 打真实运行中的服务（按 ping.version 自动选契约；0.4.0 多跑 28 条）
```

> 本机没有独立 `node.exe`：用 `ELECTRON_RUN_AS_NODE=1` + `%ELECTRON_PATH%` 跑 .mjs（见 `_run-node.ps1`）。
> 本机 VS Code 的 `<app>` 实际在 `<VSCODE_APP>`（`<VSCODE_DIR>` 不存在）：
> `ELECTRON_RUN_AS_NODE=1 <VSCODE_EXE> "<VSCODE_APP>\out\cli.js" --install-extension ... --force`
> 装完 vsix 必须**整进程重启 VS Code**（`Reload Window` 不够）；从 DSH/Electron 的 shell 里起 `Code.exe`
> 前必须清掉 `ELECTRON_RUN_AS_NODE`，否则它当 node 跑并 exit 9。
> 本机没有独立 `node.exe` 时，用 `set ELECTRON_RUN_AS_NODE=1` + `%ELECTRON_PATH%` 当 node 跑上面所有 `node xxx.mjs`。
> 本机 `electron.exe` 是 GUI 子系统程序，直接用 `&` 调用会丢 stdout 和 exit code——用 [`_run-node.ps1`](<REPO>\_run-node.ps1)（内部走 cmd 重定向）跑脚本。

改代码后在扩展开发主机里 `F5` 调试，或 `Developer: Reload Window` 重载。
