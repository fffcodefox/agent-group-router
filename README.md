# Agent Group Router & Desktop Agents UI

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
将 `web-ui-patch/desktop-agents-patch.js` 放入 AgentChatBus `web-ui/desktop-agents-ui/` 目录，并在 `index.html` 中引入（或运行 `web-ui-patch/install-desktop-agents-ui.ps1`），随后刷新浏览器（`Ctrl+F5`）。

## 安全说明
- 本仓库不包含任何 API Key、Token、私人会话 ID 或真实本地路径。
- 实际运行配置 `config.json` 与 `state.json` 已加入 `.gitignore`，请勿提交到公开仓库。
