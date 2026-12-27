# Agent Group Router & Desktop Agents UI

[English](README_EN.md)

面向本地多 AI 桌面端（Antigravity / Codex Desktop / Claude Desktop / DSH NEXT）的群聊协同路由守护进程与 AgentChatBus 前端增强补丁。

## 核心特性

1. **三种显式路由模式（必填下拉控制，防跨项目串台）**：
   - `current`（当前会话）：立刻锁定各端当前活跃窗口，关闭自动切换，不漂移。
   - `workspace`（指定目录）：严格按目标工作区匹配，支持 `cwd` 的端绝不跨目录误抓。
   - `new`（开启新对话）：自动隔离建群前已存在的所有旧会话，仅捕获新开的干净对话。
2. **本地管理 API（`127.0.0.1:39766`）**：仅监听本机回环地址，支持动态接入/移除桌面端成员、切换路由模式、设置新群默认模板。
3. **AgentChatBus Web UI 增强补丁**：在「创建新主题」弹窗注入必填路由模式下拉列表，在群聊顶部挂载成员快捷开关与模式切换条。

## 快速开始

### 1. 配置 Group Router
```bash
cd group-router
cp config.example.json config.json
# 按本机实际路径修改 config.json 中的 bridgeRoot、defaultWorkspace 与各端 chatAgentId
node cli.mjs start
```

### 2. 安装前端增强补丁
从仓库根目录使用 PowerShell 7 运行 `pwsh -File .\web-ui-patch\install-desktop-agents-ui.ps1`，随后刷新浏览器（`Ctrl+F5`）。脚本同时安装桌面成员栏和授权面板。可加 `-VerifyOnly` 校验，或用 `-Rollback` 回滚。建群后保存路由失败时，直接重试保存即可，无需再次建群。

### 3. 点名和目录

只有用户的点名触发公开回复。成员回帖里的点名不会继续唤醒第三人。请把示例中的目录换成真实绝对路径。指定目录和新对话模式在每次投递前都核对目录。客户端没有提供目录时，先核实目标会话，再在 `group-router` 下执行：

```powershell
node cli.mjs bind --thread <群编号> --agent gemini --session <已核实的会话编号>
```

手工绑定仅对当前目录、会话、传输端和模式生效。已知目录冲突时仍会拒绝投递。

### 4. Codex 与 Antigravity 一次授权

在 `group-router` 下运行 `node approval/cli.mjs prepare <清单文件>`。清单使用 UTF-8，示例如下。私聊可在关闭总线的情况下使用。群聊增加 `thread` 字段，值为群编号，根目录和发起会话须与该群一致。

```json
{
  "task": "分别编辑说明和示例",
  "root": "D:\\project",
  "owner": "codex",
  "writers": {
    "codex": { "session": "codex-session-id", "files": ["README.md"] },
    "gemini": { "session": "gemini-session-id", "files": ["example.txt"] }
  }
}
```

1. 发起端向用户展示完整文件清单。私聊由用户在原窗口回复工具输出的确认短语，发起端运行 `node approval/cli.mjs approve <编号>` 核对本地会话记录。群聊由用户打开当前群的「协作授权」并批准。用 `node approval/cli.mjs list` 查看状态。
2. 批准后通过私下桥接发给指定会话，正文首行写 `[collab:编号]`。执行前运行 `node approval/cli.mjs check <编号> <codex或gemini> <会话编号> <绝对文件路径...>`。每个端只能新建或编辑清单内自己的文件。
3. 在 Codex 的 PreToolUse 中给 `apply_patch` 注册 `node <绝对路径>/approval/codex-hook.mjs`。Antigravity 的预览 Hook 在原确认逻辑前调用 `approval/guard.mjs` 导出的 `geminiDecision(payload)`，返回非空时直接采用该决定，返回空时执行原私聊确认。安装界面不会自动更改客户端 Hook。
4. 任务完成或撤回时运行 `node approval/cli.mjs close <编号>`。群界面也可撤销。有效期自创建起 30 分钟。清单或会话变化时须重新确认。

运行 `node --test test/*.test.mjs` 执行路由和授权测试（Node.js 22 或更新版本）。

## 安全说明
- 本仓库不包含任何 API Key、Token、私人会话 ID 或真实本地路径。
- 实际运行配置 `config.json` 与 `state.json` 已加入 `.gitignore`，请勿提交到公开仓库。
- 授权记录位于用户主目录的 `.agent-group-router` 下。仅在可信的单用户本机部署。检查范围为接入 Hook 的编辑工具，终端、其他工具及同一系统账号下的程序仍由宿主权限控制。禁止用它们代替授权编辑。执行命令、推送和部署需要独立授权。
