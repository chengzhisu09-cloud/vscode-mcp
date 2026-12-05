<div align="center">

# vscode-mcp

把 VS Code 的编辑器开成一个本地 HTTP 服务，让一堆 AI agent 能同时读写同一份代码，还不打架。

![License](https://img.shields.io/badge/license-MIT-blue)
![VS Code](https://img.shields.io/badge/VS%20Code-%5E1.90.0-blueviolet)
![Version](https://img.shields.io/badge/version-0.4.0-green)
![Language](https://img.shields.io/badge/language-JavaScript-yellow)
![Status](https://img.shields.io/badge/status-active-brightgreen)

</div>

---

## 是什么

一个 VS Code 扩展。装好之后，你的编辑器变成一个只监听本机的服务：读文件、改代码、跑诊断、查报错，全都走 HTTP。谁在连 VS Code 的 AI 都能接进来 —— 不是再接一个模型，而是让现有的模型用上你的编辑器。

## 为什么需要它

现在主流的玩法是让 AI 用 CLI 直接改磁盘文件。一个 agent 这么干没问题，几个一起上就出事：互相看不见对方没保存的改动，各自落盘 $\rightarrow$ 互相覆盖，改错了还没有撤销可点。换成走编辑器的 WorkspaceEdit，同一份改动队列 $\rightarrow$ 可撤销，谁动了哪一行都在编辑器的撤销栈里躺着。

另外就是 token。让 AI 读一整个文件进上下文是很贵的，后面有实测数字。

## 和作战会议室的对接

[作战会议室](https://github.com/chengzhisu09-cloud/dsh-multiagent)（dsh-multiagent）干的是另一件事：让不同厂商的 AI —— agy、Codex、各家 API —— 坐在同一张桌上讨论同一个任务。主持位可以随时换，成员按角色拿到不同的上下文，商量完得出方案。

但讨论完总要有人动手改代码。如果会议室里的每个 agent 各自用 CLI 改文件，就是上面说的事故现场：互相覆盖、没有回退、出了岔子查不到是谁干的。

这个项目就是桥。它把 VS Code 编辑器本身开成本地服务，会议室里所有 agent 读写的是**同一份编辑器状态**：改动走同一个 WorkspaceEdit 队列，进同一个撤销栈；每一次调用（包括失败的）都在 `.vscode-mcp.log` 里留一行 JSON，谁改了什么随时能查。

分工很干净：**会议室管「谁来说、说什么」，桥管「谁能改、改哪、能不能回退」**。一个解决讨论的混乱，一个解决动手的混乱，两个一起用才完整。

## 跑起来

```bash
# 1. 拿代码
git clone https://github.com/chengzhisu09-cloud/vscode-mcp
cd vscode-mcp

# 2. 在 VS Code 里打开，按 F5 起扩展开发宿主（或打包 vsix 安装）

# 3. 激活后，每个工作区根目录会出现 .vscode-mcp.json
cat .vscode-mcp.json   # 里面有 port / token / roots

# 4. 试一下
curl -X POST http://127.0.0.1:<port>/call \
  -H "x-token: <token>" \
  -d '{"tool":"ping"}'
```

接入方**读 `.vscode-mcp.json`，不要硬编码** —— 每次启动端口和 token 都会换。agy 用 `agy mcp add`，codex 写 `~/.codex/config.toml`，DSH 走 MCP 配置面板，细节见 [docs/reference.md](docs/reference.md)。

## 工具速查

| 工具 | 干什么 |
|---|---|
| `ping` | 探活，回版本和端口 |
| `roots` | 列出多根工作区所有根，无效根也列出 |
| `stats` | 桥自己的账本：调用数、字节数、估算 token |
| `read_file` | 读文件，支持行区间 / 选区 / 从 grep 落盘回读 |
| `list_files` | 按 glob 列文件 |
| `grep` | 正则搜索，可落盘 / 只回文件列表 |
| `diagnostics` | 拿语言服务（Pylance/TS）的真实报错 |
| `apply_patch` | 用 WorkspaceEdit 改文件进撤销栈；`dryRun` 只看不改 |
| `open_diff` | 用 `vscode.diff` 开前后对比，不落盘 |
| `set_selection` | 把某段代码选中，让人看见你要改哪 |
| `run_task` | 只跑 `tasks.json` 里已声明的任务，不执行任意 shell |

## 安全边界

- 只绑 `127.0.0.1` 的随机端口，只接受 `POST /call`。
- 鉴权就一个 header：`x-token`，`crypto.randomBytes(16)` 生成，比对用 `timingSafeEqual`。
- 路径必须在工作区根内，拒绝绝对路径和 `..`。
- 没有任意 shell。唯一可执行的是 `.vscode/tasks.json` 里你声明过的任务。
- 每次调用写一行 JSON 到 `.vscode-mcp.log`；eng-log 只写工作区根，不落 token、不落正文。

## 省 token 的四个档

先说一句 token 怎么估的，后面的数字都是这么算的：

$$\text{tokens} \approx \frac{N_{\text{ascii}}}{4} + \frac{N_{\text{cjk}}}{1.5}$$

意思是：英文字符大约 4 个算一个 token，中文字符 1.5 个就算一个 —— 所以省字节对中文项目更值钱。

**dryRun** —— 改之前先看一眼。先 `dryRun` 确认再真改，两步 232 B，对比直接猜着改的一步 215 B：多花的十几字节换「不会改错」。

**fromGrep** —— grep 命中后只回命中行 ±2 行，不回整文件：

$$\frac{83}{18984} \approx 0.44\%\quad\text{（省 }99.6\%\text{）}$$

读整文件要 18984 B，只回上下文片段只要 83 B —— 万行文件里查一处，几乎不花上下文。

**filesOnly** —— 只要文件名单不要内容。600 条命中截到 500，25176 B → 95 B（省 99.6%）。先定位文件，再决定读谁。

**edits** —— 一次调用改多处。分三次改 352 B，合成一次 289 B（省 17.9%）。省得不多，但少两次往返。

## 多根说明（0.3.0）

多根工作区里有坏根不会再拖死整桥：已不存在的根标成 `exists:false / port:0`，桥跳过它继续服务剩下的根。

## 链接

- 详细参考：[docs/reference.md](docs/reference.md)
- 路由设计：[docs/routing.md](docs/routing.md)
- 许可证：[MIT](LICENSE)
