#!/usr/bin/env node
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StateStore } from './lib/state.mjs';
import { DeliveryAdapters } from './lib/adapters.mjs';
import { SessionDiscovery, normalizeWorkspacePath, routeModeOf, setSessionBinding, targetWorkspace } from './lib/discovery.mjs';
import { startControlApi } from './lib/control-api.mjs';
import { GroupRouter } from './lib/router.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * 解析命令行参数（零外部依赖）。
 */
function parseArgs(argv) {
  const [cmd = 'help', ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = rest[i + 1];
      if (next && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    }
  }
  return { cmd, flags };
}

/**
 * 读取 JSON 配置文件。
 */
function loadConfig(configPath) {
  const abs = path.resolve(configPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`配置文件不存在: ${abs}`);
  }
  return { abs, config: JSON.parse(fs.readFileSync(abs, 'utf8')) };
}

/**
 * 原子持久化 JSON 配置文件（临时文件写后重命名，防并发截断）。
 */
function saveConfigAtomic(absPath, config) {
  const tmpPath = `${absPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(config, null, 2), 'utf8');
  fs.renameSync(tmpPath, absPath);
}

/**
 * 打印帮助信息。
 */
function printHelp() {
  console.log(`Group Router — 本地多 Agent 群聊路由与汇总官工具

用法:
  node cli.mjs start [--config ./config.json] [--dry-run]
      启动常驻监听，订阅 AgentChatBus /events 并按游标补读路由唤醒。

  node cli.mjs bind --thread <threadId> --agent <codex|gemini|dsh|claude> --session <newSessionId> [--transport <type>] [--config ./config.json]
      单端换新会话时，原子切换该成员的活跃会话绑定，旧会话不再接单。

  node cli.mjs auto-bind --thread <threadId> --agent <codex|gemini|dsh|claude> [--workspace <cwd>] [--config ./config.json]
      自动探测指定端最新活跃会话（按工作区过滤防串台）并原子切换绑定。

  node cli.mjs status [--config ./config.json]
      查看当前各线程游标、活跃轮次与投递状态摘要。
`);
}

/** 若守护进程持有锁，由它串行更新内存和磁盘，避免旧内存覆盖手工绑定。 */
async function persistBinding(abs, config, threadId, agentKey, member) {
  const lockPath = path.resolve(path.dirname(abs), 'router.lock');
  const lock = fs.existsSync(lockPath) ? JSON.parse(fs.readFileSync(lockPath, 'utf8')) : null;
  if (!lock || !isPidAlive(lock.pid)) {
    saveConfigAtomic(abs, config);
    return;
  }
  if (!lock.bindingKey || lock.configPath !== abs) {
    throw new Error('运行中的路由器未启用本配置的热绑定，请先重启到新版本');
  }
  const thread = config.threads[threadId];
  const response = await fetch(`http://127.0.0.1:${Number(config.controlPort ?? 39766)}/api/cli-binding`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Binding-Key': lock.bindingKey },
    body: JSON.stringify({
      threadId, agentKey, sessionId: member.sessionId, transport: member.transport,
      mode: routeModeOf(thread), workspace: targetWorkspace(thread, member), manual: Boolean(member.manualBinding),
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(result.error || '热绑定失败');
}

/** 执行单端活跃会话重绑定。 */
async function runBind(configPath, flags) {
  const { thread, agent, session, transport } = flags;
  if (!thread || !agent || typeof session !== 'string' || !session.trim()) {
    throw new Error('bind 命令必填参数: --thread <id> --agent <key> --session <newId>');
  }
  const { abs, config } = loadConfig(configPath);
  const threadCfg = config.threads?.[thread];
  const member = threadCfg?.members?.[agent];
  if (!member) throw new Error(`未在线程 ${thread} 中找到成员: ${agent}`);
  const prevSession = member.sessionId;
  if (typeof transport === 'string' && transport) member.transport = transport;
  setSessionBinding(threadCfg, member, session, true);
  await persistBinding(abs, config, thread, agent, member);
  console.log(`已切换绑定 [${thread}] ${agent}: ${prevSession || '(空)'} -> ${session}`);
}

/**
 * 自动探测目标客户端最新活跃会话并切换绑定。
 */
async function runAutoBind(configPath, flags) {
  const { thread, agent, workspace } = flags;
  if (!thread || !agent) {
    throw new Error('auto-bind 命令必填参数: --thread <id> --agent <key>');
  }
  const { abs, config } = loadConfig(configPath);
  const threadCfg = config.threads?.[thread];
  if (!threadCfg) {
    throw new Error(`未在配置中找到线程: ${thread}`);
  }
  const member = threadCfg.members?.[agent];
  if (!member) {
    throw new Error(`未在线程 ${thread} 中找到成员: ${agent}`);
  }

  const discovery = new SessionDiscovery({ bridgeRoot: config.bridgeRoot });
  const configured = targetWorkspace(threadCfg, member);
  const filter = typeof workspace === 'string' && workspace.trim() ? workspace.trim() : configured;
  const mode = routeModeOf(threadCfg);
  if (mode !== 'current' && normalizeWorkspacePath(filter) !== normalizeWorkspacePath(configured)) {
    throw new Error('自动绑定不可更改群目录，请先设置群路由模式');
  }
  if (mode === 'new' && !Array.isArray(member.excludedSessionIds)) {
    throw new Error('缺少旧会话清单，请重新选择新对话模式');
  }
  const best = await discovery.pickBestSession({
    agentKey: agent,
    member,
    workspace: filter,
    allowUnscoped: mode === 'current',
    excludeIds: member.excludedSessionIds,
  });

  if (!best?.id) {
    throw new Error(`未发现匹配工作区 (${filter || '任意'}) 的 ${agent} 活跃会话`);
  }

  const prevSession = member.sessionId;
  setSessionBinding(threadCfg, member, best.id, false);
  await persistBinding(abs, config, thread, agent, member);
  console.log(`已自动切换绑定 [${thread}] ${agent}: ${prevSession || '(空)'} -> ${best.id} (cwd=${best.cwd || '未知'})`);
}

/**
 * 查看游标、活跃轮次与投递摘要。
 */
function runStatus(configPath) {
  const { abs, config } = loadConfig(configPath);
  const statePath = path.resolve(path.dirname(abs), config.stateFile || './state.json');
  const store = new StateStore(statePath);
  console.log('=== 线程游标 ===');
  console.log(JSON.stringify(store.state.cursors, null, 2));
  console.log('=== 轮次状态 ===');
  console.log(JSON.stringify(store.state.rounds, null, 2));
}

/**
 * 判断指定 PID 是否仍在运行（跨平台信号 0 探测）。
 */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * 抢占单实例独占锁（router.lock），防止多个 group-router 同时读写 state.json 导致双轮次冲突。
 * 若锁文件已存在且持有者 PID 仍存活，立即抛错退出；若为僵尸锁则清理后重新抢占。
 */
function acquireSingleInstanceLock(lockPath, configPath, bindingKey) {
  const payload = JSON.stringify({
    pid: process.pid,
    configPath,
    bindingKey,
    startedAt: new Date().toISOString(),
    cwd: process.cwd(),
  }, null, 2);

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(fd, payload, 'utf8');
      fs.closeSync(fd);
      return () => {
        try {
          const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
          if (cur?.pid === process.pid) fs.unlinkSync(lockPath);
        } catch {}
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let existing = null;
      try {
        existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      } catch {}
      if (existing && isPidAlive(existing.pid)) {
        throw new Error(
          `已有 group-router 实例在运行（PID=${existing.pid}, startedAt=${existing.startedAt || '未知'}, cwd=${existing.cwd || '未知'}），拒绝重复启动。`,
        );
      }
      // 僵尸锁文件：原进程已退出，清理后重试抢占
      try { fs.unlinkSync(lockPath); } catch {}
    }
  }
  throw new Error(`无法获取单实例锁: ${lockPath}`);
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  const configPath = typeof flags.config === 'string' ? flags.config : path.join(__dirname, 'config.json');

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }
  if (cmd === 'bind') {
    await runBind(configPath, flags);
    return;
  }
  if (cmd === 'auto-bind') {
    await runAutoBind(configPath, flags);
    return;
  }
  if (cmd === 'status') {
    runStatus(configPath);
    return;
  }
  if (cmd === 'start') {
    const { abs, config } = loadConfig(configPath);
    const statePath = path.resolve(path.dirname(abs), config.stateFile || './state.json');
    const lockPath = path.resolve(path.dirname(abs), 'router.lock');
    const bindingKey = randomUUID();
    const releaseLock = acquireSingleInstanceLock(lockPath, abs, bindingKey);

    const store = new StateStore(statePath);
    const adapters = new DeliveryAdapters({
      bridgeRoot: config.bridgeRoot,
      dryRun: Boolean(flags['dry-run']),
    });
    const discovery = new SessionDiscovery({ bridgeRoot: config.bridgeRoot });
    const router = new GroupRouter({
      config,
      store,
      adapters,
      discovery,
      onConfigPersist: (latestConfig) => saveConfigAtomic(abs, latestConfig),
    });
    const controlServer = startControlApi({
      router,
      bindingKey,
      port: Number(config.controlPort ?? 39766),
    });
    const cleanup = () => {
      try { controlServer.close(); } catch {}
      router.stop();
      releaseLock();
    };
    process.on('exit', releaseLock);
    process.on('SIGINT', () => {
      cleanup();
      process.exit(0);
    });
    process.on('SIGTERM', () => {
      cleanup();
      process.exit(0);
    });
    await router.start();
    return;
  }

  throw new Error(`未知子命令: ${cmd}`);
}

main().catch((err) => {
  console.error('[group-router error]', err?.message || err);
  process.exit(1);
});
