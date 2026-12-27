import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { startControlApi } from '../lib/control-api.mjs';
import os from 'node:os';
import path from 'node:path';
import { StateStore } from '../lib/state.mjs';
import { GroupRouter, parseMentions } from '../lib/router.mjs';
import { SessionDiscovery, matchesWorkspace, normalizeWorkspacePath } from '../lib/discovery.mjs';

const cliPath = fileURLToPath(new URL('../cli.mjs', import.meta.url));

/**
 * 构造测试用的临时配置与模拟适配层，记录所有投递调用。
 */
function createHarness(overrides = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'group-router-test-'));
  const statePath = path.join(tmpDir, 'state.json');
  const store = new StateStore(statePath);

  const delivered = [];
  const adapters = {
    async deliver({ agentKey, member, text, messageId }) {
      if (member.transport === 'unconnected') {
        return { status: 'unconnected', detail: '未接入' };
      }
      delivered.push({ agentKey, sessionId: member.sessionId, text, messageId });
      return { status: 'delivered', detail: 'ok' };
    },
  };

  const config = {
    busUrl: 'http://127.0.0.1:39765',
    roundTimeoutMs: 60_000,
    trustedHumanAuthors: ['human'],
    threads: {
      't-1': {
        taskId: 'pilot-task',
        summaryOwner: 'codex',
        members: {
          codex: { transport: 'codex-bridge', sessionId: 'c-1', aliases: ['Codex'] },
          gemini: { transport: 'antigravity-bridge', sessionId: 'g-1', aliases: ['Gemini'] },
          dsh: { transport: 'unconnected', sessionId: '', aliases: ['DSH'] },
        },
      },
    },
    ...overrides,
  };

  return { tmpDir, statePath, store, adapters, delivered, config };
}

test('parseMentions 准确识别中英文标点旁的 @mention 与 @all', () => {
  const members = {
    codex: { aliases: ['Codex'] },
    gemini: { aliases: ['Gemini'] },
    dsh: { aliases: ['DSH'] },
  };
  const r1 = parseMentions('请 @Gemini 和 @DSH 一起看一下', members);
  assert.deepEqual(r1.mentions.sort(), ['dsh', 'gemini']);
  assert.equal(r1.hasAll, false);

  const r2 = parseMentions('@all 同步一下进度', members);
  assert.equal(r2.hasAll, true);

  // 兼容紧贴中文右括号的 @all 写法
  const r3 = parseMentions('【Group Router 只读验收｜GR-26-R1】@all 请核对记录', members);
  assert.equal(r3.hasAll, true);
  assert.deepEqual(parseMentions('@Gemini都来看看', members).mentions, ['gemini']);
  assert.deepEqual(parseMentions('@GeminiExtra 来看看', members).mentions, []);
});

test('正式点名优先按 AgentChatBus 身份匹配', async () => {
  const { store, adapters, delivered, config } = createHarness();
  config.threads['t-1'].members.gemini.chatAgentId = 'gemini-chat-id';
  const messages = [
    { seq: 1, role: 'user', author_name: 'human', content: '@Codex 旧显示名称', metadata: { mentions: ['gemini-chat-id'] } },
  ];
  const fetchImpl = async () => ({ ok: true, json: async () => messages });
  const router = new GroupRouter({ config, store, adapters, fetchImpl });

  await router.syncThread('t-1');

  assert.deepEqual(delivered.map(({ agentKey }) => agentKey), ['gemini']);
});

test('断线重连补读 + 去重防重发：重复 sync 不会二次派单', async () => {
  const { store, adapters, delivered, config } = createHarness();
  const msgs = [
    { seq: 1, role: 'user', author_name: 'human', content: '@Gemini 请检查接口' },
  ];
  const fetchImpl = async () => ({ ok: true, json: async () => msgs });
  const router = new GroupRouter({ config, store, adapters, fetchImpl });

  await router.syncThread('t-1');
  await router.syncThread('t-1');

  assert.equal(store.getCursor('t-1'), 1);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].agentKey, 'gemini');
});

test('汇总官兼任执行者时须等其独立回执到齐后再触发唯一汇总；单点主责不死等自己', async () => {
  const { store, adapters, delivered, config } = createHarness();
  const msgs = [
    { seq: 1, role: 'user', author_name: 'human', content: '@Codex @Gemini 各自给意见并总结' },
  ];
  const fetchImpl = async () => ({ ok: true, json: async () => msgs });
  const router = new GroupRouter({ config, store, adapters, fetchImpl });

  await router.syncThread('t-1');
  // 首轮派发给了 codex 和 gemini 两人
  assert.equal(delivered.length, 2);

  // Gemini 先回帖，此时汇总官 codex 尚未发独立回执，不应提前触发汇总
  const roundId = Object.keys(store.state.rounds)[0];
  msgs.push({ seq: 2, role: 'assistant', author_name: 'Gemini', content: `[round:${roundId}] 我同意方案 A` });
  await router.syncThread('t-1');
  assert.equal(delivered.length, 2);

  // Codex 发完自己的独立回执后，全员到齐，立即触发且仅触发一次汇总
  msgs.push({ seq: 3, role: 'assistant', author_name: 'Codex', content: `[round:${roundId}] Codex 独立核对完成` });
  await router.syncThread('t-1');
  assert.equal(delivered.length, 3);
  assert.equal(delivered[2].agentKey, 'codex');
  assert.match(delivered[2].text, /汇总收口通知/);

  // 汇总官尚未发帖时，带同一轮次的跟进也不会再次触发汇总。
  msgs.push({ seq: 4, role: 'assistant', author_name: 'Gemini', content: `[round:${roundId}] 补充一条意见` });
  await router.syncThread('t-1');
  assert.equal(delivered.length, 3);
  assert.equal(store.state.rounds[roundId].finalSummarySent, false);

  msgs.push({ seq: 5, role: 'assistant', author_name: 'Codex', content: `[round:${roundId}] [summary:final] 汇总完成` });
  await router.syncThread('t-1');
  assert.equal(store.state.rounds[roundId].status, 'closed');

  // 无 @ 任何人时绝不唤醒任何 Agent（包括默认 summaryOwner）
  msgs.push({ seq: 6, role: 'user', author_name: 'human', content: '先看看总体进展' });
  await router.syncThread('t-1');
  assert.equal(delivered.length, 3);
});

test('只 @ 未被设为默认主责的成员（如 @Gemini @DSH）时，绝不唤醒未点名的 Codex', async () => {
  const { store, adapters, delivered, config } = createHarness();
  const msgs = [
    { seq: 1, role: 'user', author_name: 'human', content: '@Gemini @DSH 请一起评审' },
  ];
  const fetchImpl = async () => ({ ok: true, json: async () => msgs });
  const router = new GroupRouter({ config, store, adapters, fetchImpl });

  await router.syncThread('t-1');
  // 只有 gemini 被实际投递，dsh 被拦截标记为 unconnected，codex 完全未参与
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].agentKey, 'gemini');

  const roundId = Object.keys(store.state.rounds)[0];
  // 汇总官应自动落在本轮被点名成员 gemini 上，而非未点名的 codex
  assert.equal(store.state.rounds[roundId].summaryOwner, 'gemini');

  // Gemini 回复后，所有可触达成员齐活，先触发带缺席标注的阶段汇总给 gemini（仍绝不叫 codex）
  msgs.push({ seq: 2, role: 'assistant', author_name: 'Gemini', content: `[round:${roundId}] Gemini 已评审` });
  await router.syncThread('t-1');
  assert.equal(delivered.length, 2);
  assert.equal(delivered[1].agentKey, 'gemini');
  assert.match(delivered[1].text, /缺席\/待接入成员: dsh/);

  // 随后 DSH 晚回入群，补触发唯一一次最终汇总给 gemini（绝不叫 codex）
  msgs.push({ seq: 3, role: 'assistant', author_name: 'DSH', content: `[round:${roundId}] DSH 补充完成` });
  await router.syncThread('t-1');
  assert.equal(delivered.length, 3);
  assert.equal(delivered[2].agentKey, 'gemini');
  assert.match(delivered[2].text, /最终汇总/);
  assert.equal(delivered.some((d) => d.agentKey === 'codex'), false);
});

test('用户只点名一人时，回帖里的转点名和结构化提及均不触发二次群唤醒', async () => {
  const harness = createHarness();
  const { config, delivered } = harness;
  const thread = config.threads['t-1'];
  thread.members.gemini.chatAgentId = 'gemini-id';
  const router = new GroupRouter(harness);
  await router.handleMessage('t-1', thread, { seq: 1, role: 'user', author_name: 'human', content: '@Codex 处理' });
  await router.handleMessage('t-1', thread, {
    seq: 2, role: 'assistant', author_name: 'Codex', content: '@all 请 @Gemini 复核',
    metadata: { mentions: ['gemini-id'] },
  });
  assert.deepEqual(delivered.map(item => item.agentKey), ['codex']);
});

test('autoSwitch 按工作区过滤防串台，且旧会话投递失败时自动自愈重绑并重试', async () => {
  assert.equal(normalizeWorkspacePath('X:\\sample-project\\'), process.platform === 'win32' ? 'x:/sample-project' : 'X:/sample-project');
  assert.equal(matchesWorkspace('X:\\sample-project', 'X:/sample-project'), true);
  assert.equal(matchesWorkspace('X:\\other-project\\ds', 'X:/sample-project'), false);

  const { store, delivered, config } = createHarness({
    threads: {
      't-1': {
        taskId: 'pilot-task',
        summaryOwner: 'codex',
        autoSwitch: { enabled: true, workspace: 'X:/sample-project', intervalMs: 60_000 },
        members: {
          codex: { transport: 'codex-bridge', sessionId: 'c-old', aliases: ['Codex'] },
          claude: { transport: 'claude-bridge', sessionId: 'cl-old', aliases: ['Claude'] },
          gemini: { transport: 'antigravity-bridge', sessionId: 'g-old', aliases: ['Gemini'] },
        },
      },
    },
  });

  // 模拟：codex 旧会话 c-old 失效，存在跨项目会话 c-other（应被过滤）和同工作区会话 c-new；
  // gemini 无 cwd 能力但旧会话 g-old 仍存活，不得误切；claude 尚未失效但在探测中被主动切换为 cl-new。
  const mockDiscovery = new SessionDiscovery();
  let codexAlive = true;
  mockDiscovery.listSessions = async ({ agentKey }) => ({
    codex: [
      { id: 'c-other', cwd: 'X:/other-project/ds', hasCwd: true },
      ...(codexAlive ? [{ id: 'c-old', cwd: 'X:/sample-project', hasCwd: true }] : []),
      { id: 'c-new', cwd: 'X:/sample-project', hasCwd: true },
    ],
    claude: [{ id: 'cl-new', cwd: 'X:/sample-project', hasCwd: true }],
    gemini: [{ id: 'g-old', cwd: '', hasCwd: false }],
  })[agentKey] || [];

  let persisted = 0;
  const adapters = {
    async deliver({ agentKey, member, text, messageId }) {
      if (member.sessionId === 'c-old') {
        codexAlive = false;
        return { status: 'failed', detail: '旧会话已关闭' };
      }
      delivered.push({ agentKey, sessionId: member.sessionId, text, messageId });
      return { status: 'delivered', detail: 'ok' };
    },
  };

  const msgs = [
    { seq: 1, role: 'user', author_name: 'human', content: '@Codex @Claude @Gemini 同步验证' },
  ];
  const fetchImpl = async () => ({ ok: true, json: async () => msgs });

  const router = new GroupRouter({
    config,
    store,
    adapters,
    discovery: mockDiscovery,
    onConfigPersist: async () => { persisted++; },
    fetchImpl,
  });

  await router.syncThread('t-1');

  assert.equal(config.threads['t-1'].members.codex.sessionId, 'c-new');
  assert.equal(config.threads['t-1'].members.claude.sessionId, 'cl-new');
  assert.equal(config.threads['t-1'].members.gemini.sessionId, 'g-old');
  assert.ok(persisted >= 2);
  assert.deepEqual(
    delivered.map((d) => `${d.agentKey}:${d.sessionId}`).sort(),
    ['claude:cl-new', 'codex:c-new'],
  );

  assert.equal(store.getDelivery('t-1:1:gemini:g-old').status, 'needs_manual_bind');

  // 直接验证 SessionDiscovery.pickBestSession 的工作区过滤与防误切逻辑
  const realDiscovery = new SessionDiscovery();
  realDiscovery.listSessions = async ({ agentKey }) => (
    agentKey === 'codex'
      ? [{ id: 'c-other', cwd: 'X:/other-project/ds', hasCwd: true }]
      : [{ id: 'g-any', cwd: '', hasCwd: false }]
  );
  assert.equal(await realDiscovery.pickBestSession({ agentKey: 'codex', member: { transport: 'codex-bridge' }, workspace: 'X:/sample-project' }), null);
  assert.equal(await realDiscovery.pickBestSession({ agentKey: 'gemini', member: { transport: 'antigravity-bridge' }, workspace: 'X:/sample-project', currentSessionAlive: true }), null);
  assert.equal(await realDiscovery.pickBestSession({ agentKey: 'gemini', member: { transport: 'antigravity-bridge' }, workspace: 'X:/sample-project', currentSessionAlive: false }), null);
});

test('attachDesktopMember 支持新群聊热登记、自动绑定工作区会话并立即响应 @ 唤醒', async () => {
  const { store, adapters, delivered, config } = createHarness();
  let persisted = 0;
  const mockDiscovery = new SessionDiscovery();
  mockDiscovery.listSessions = async ({ agentKey }) =>
    agentKey === 'dsh' ? [{ id: 'dsh-new-session', cwd: 'X:/sample-project', hasCwd: true }] : [];

  const msgs = [
    { seq: 1, role: 'user', author_name: 'human', content: '@DSH 新群聊测试开始' },
  ];
  const fetchImpl = async () => ({ ok: true, json: async () => msgs });
  const router = new GroupRouter({
    config,
    store,
    adapters,
    discovery: mockDiscovery,
    onConfigPersist: async () => { persisted++; },
    fetchImpl,
  });

  const res = await router.attachDesktopMember({
    threadId: 't-new-thread',
    agentKey: 'dsh',
    workspace: 'X:/sample-project',
    topic: 'Thread261226-WMK',
    wakeNow: true,
  });

  assert.equal(res.ok, true);
  assert.equal(res.sessionId, 'dsh-new-session');
  assert.equal(res.delivery?.status, 'delivered');
  assert.equal(persisted, 1);
  assert.ok(config.threads['t-new-thread']);
  assert.equal(config.threads['t-new-thread'].members.dsh.sessionId, 'dsh-new-session');

  // 新登记的线程可立即通过 syncThread 正常响应 @DSH
  await router.syncThread('t-new-thread');
  assert.equal(delivered.length, 2);
  assert.equal(delivered[1].agentKey, 'dsh');
  assert.equal(delivered[1].sessionId, 'dsh-new-session');

  // 移除 DSH 后，后续 @DSH 不再触发唤醒
  const detachRes = await router.detachDesktopMember({ threadId: 't-new-thread', agentKey: 'dsh' });
  assert.equal(detachRes.removed, true);
  assert.deepEqual(detachRes.attached, []);
  msgs.push({ seq: 2, role: 'user', author_name: 'human', content: '@DSH 移除后不应再唤醒' });
  await router.syncThread('t-new-thread');
  assert.equal(delivered.length, 2);
});

test('discoverAndAttachNewThreads 按基线仅原子接入新群，不纳历史旧群、不回弹已清空群、未启动端静默留空', async () => {
  const { store, adapters, config } = createHarness({
    autoAttachNewThreads: true,
    autoAttachSince: '2026-12-26T05:00:00.000Z',
    defaultDesktopMembers: ['codex', 'gemini', 'dsh', 'claude'],
    defaultWorkspace: 'X:/sample-project',
  });
  // 模拟一个已由用户手工清空成员的旧群
  config.threads['t-cleared'] = { taskId: 'cleared', summaryOwner: '', members: {} };

  // 仅 codex 命中目录，另有一个不提供目录的活跃 Gemini 会话。
  const mockDiscovery = new SessionDiscovery();
  mockDiscovery.listSessions = async ({ agentKey }) => ({
    codex: [{ id: 'c-live', cwd: 'X:/sample-project', hasCwd: true }],
    gemini: [{ id: 'g-unknown', cwd: '', hasCwd: false }],
  })[agentKey] || [];

  let persisted = 0;
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({
      threads: [
        { id: 't-1', topic: '已有群', status: 'discuss', created_at: '2026-12-26T06:00:00.000Z' },
        { id: 't-legacy-old', topic: '启用前旧群', status: 'discuss', created_at: '2026-12-26T04:00:00.000Z' },
        { id: 't-cleared', topic: '已清空群', status: 'discuss', created_at: '2026-12-26T06:00:00.000Z' },
        { id: 't-brand-new', topic: '全新群', status: 'discuss', created_at: '2026-12-26T05:30:00.000Z', workspace: 'X:/sample-project' },
      ],
    }),
  });

  const router = new GroupRouter({
    config,
    store,
    adapters,
    discovery: mockDiscovery,
    onConfigPersist: async () => { persisted++; },
    fetchImpl,
  });
  const newlyAttached = await router.discoverAndAttachNewThreads({ force: true });

  assert.deepEqual(newlyAttached, ['t-brand-new']);
  assert.equal(persisted, 1);
  assert.equal(config.threads['t-legacy-old'], undefined);
  assert.deepEqual(Object.keys(config.threads['t-brand-new'].members).sort(), ['claude', 'codex', 'dsh', 'gemini']);
  assert.equal(config.threads['t-brand-new'].members.codex.sessionId, 'c-live');
  assert.equal(config.threads['t-brand-new'].members.dsh.sessionId, '');
  assert.equal(config.threads['t-brand-new'].members.gemini.sessionId, '');
  assert.equal(config.threads['t-brand-new'].routeMode, 'workspace');
  // 已清空的旧群绝不被重新补回成员
  assert.deepEqual(Object.keys(config.threads['t-cleared'].members), []);
});

function routingHarness() {
  const harness = createHarness({ threads: {} });
  const sessions = {
    codex: [
      { id: 'other', cwd: '/other', hasCwd: true },
      { id: 'same', cwd: '/project', hasCwd: true },
    ],
    gemini: [{ id: 'unknown', cwd: '', hasCwd: false }],
  };
  const discovery = new SessionDiscovery();
  discovery.listSessions = async ({ agentKey }) => sessions[agentKey] || [];
  const router = new GroupRouter({ ...harness, discovery });
  const configure = (routeMode) => router.setThreadRouteMode({
    threadId: 'demo', workspace: '/project', routeMode, members: ['codex', 'gemini'],
  });
  const send = (seq, content) => router.handleMessage('demo', harness.config.threads.demo, {
    seq, content, role: 'user', author: 'human',
  });
  return { ...harness, router, sessions, configure, send };
}

test('指定目录拦截仍存活的旧绑定，当前会话模式可显式切换且回切不保留未知目录', async () => {
  const { router, config, configure, delivered, send } = routingHarness();
  const { bindings } = await configure('workspace');
  assert.equal(bindings.gemini.needsManualBind, true);
  const thread = config.threads.demo;
  thread.members.codex.sessionId = 'other';
  thread.members.codex.autoSwitch = false;
  thread.members.gemini.sessionId = 'unknown';
  await send(1, '@all 测试');
  assert.equal(delivered.length, 0);
  const attached = await router.attachDesktopMember({ threadId: 'demo', agentKey: 'gemini', workspace: '/other' });
  assert.equal(attached.workspace, '/project');
  assert.equal(attached.needsManualBind, true);
  assert.equal(delivered.length, 0);

  await configure('current');
  await send(2, '@all 测试');
  assert.deepEqual(delivered.map(item => item.sessionId), ['other', 'unknown']);
  await configure('workspace');
  await send(3, '@all 测试');
  assert.deepEqual(delivered.map(item => item.sessionId), ['other', 'unknown', 'same']);
});

test('新对话仅捕获同目录新会话，旧会话在重绑和失联自愈时仍被排除', async () => {
  const { router, sessions, config, configure, delivered, send } = routingHarness();
  await configure('new');
  const thread = config.threads.demo;
  sessions.codex.unshift({ id: 'wrong-new', cwd: '/other', hasCwd: true });
  sessions.gemini.unshift({ id: 'another', cwd: '', hasCwd: false });
  const refresh = () => router.maybeAutoSwitchThread('demo', thread, { force: true });
  await refresh();
  assert.equal(thread.members.codex.sessionId, '');
  assert.equal(thread.members.gemini.sessionId, '');
  sessions.codex.unshift({ id: 'right-new', cwd: '/project', hasCwd: true });
  await refresh();
  sessions.codex.unshift({ id: 'right-newer', cwd: '/project', hasCwd: true });
  await refresh();
  await send(1, '@Codex 测试');
  assert.equal(delivered[0].sessionId, 'right-new');
  sessions.codex = sessions.codex.slice(2);
  await send(2, '@Codex 测试');
  assert.equal(delivered.length, 1);
});

test('手工绑定必须对应当前会话、目录和传输端，不能豁免已知目录冲突', async () => {
  const { configure, config, tmpDir, send, delivered, sessions } = routingHarness();
  await configure('workspace');
  const configFile = path.join(tmpDir, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify(config));
  execFileSync(process.execPath, [cliPath, 'bind',
    '--thread', 'demo', '--agent', 'gemini', '--session', 'unknown', '--config', configFile]);
  config.threads = JSON.parse(fs.readFileSync(configFile, 'utf8')).threads;
  await send(1, '@Gemini 测试');
  assert.equal(delivered.length, 1);
  config.threads.demo.autoSwitch.workspace = '/other';
  await send(2, '@Gemini 测试');
  assert.equal(delivered.length, 1);
  config.threads.demo.autoSwitch.workspace = '/project';
  sessions.gemini[0] = { id: 'unknown', hasCwd: true, cwd: '/other' };
  await send(3, '@Gemini 测试');
  assert.equal(delivered.length, 1);
});

test('运行中的手工绑定校验本机调用、会话和目录，成功后即时生效', async (context) => {
  const { router, configure, config, tmpDir, send, delivered } = routingHarness();
  await configure('workspace');
  const server = startControlApi({ router, port: 0, bindingKey: 'test-cli' });
  context.after(() => server.close());
  await once(server, 'listening');
  config.controlPort = server.address().port;
  const configPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(config));
  fs.writeFileSync(path.join(tmpDir, 'router.lock'), JSON.stringify({
    pid: process.pid, configPath, bindingKey: 'test-cli',
  }));
  router.onConfigPersist = state => fs.writeFileSync(configPath, JSON.stringify(state));
  const request = await fetch(`http://127.0.0.1:${config.controlPort}/api/cli-binding`, { method: 'POST' });
  assert.equal(request.status, 403);
  const bind = (agent, session) => promisify(execFile)(process.execPath, [
    cliPath, 'bind', '--thread', 'demo', '--agent', agent, '--session', session, '--config', configPath,
  ]);
  await assert.rejects(bind('codex', 'other'), /无法核对会话/);
  await bind('gemini', 'unknown');
  await send(1, '@Gemini 请检查');
  assert.equal(delivered[0].sessionId, 'unknown');
  assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).threads.demo.members.gemini.sessionId, 'unknown');
});

test('路由持久化失败不改变原绑定，切换期间不能把排队消息发给旧成员', async () => {
  const { router, configure, send, delivered, config } = routingHarness();
  await configure('workspace');
  router.onConfigPersist = async () => { throw Error('保存失败'); };
  await assert.rejects(configure('current'), /保存失败/);
  assert.equal(config.threads.demo.routeMode, 'workspace');
  router.onConfigPersist = null;
  let resume;
  const waiting = new Promise(resolve => { resume = resolve; });
  const list = router.discovery.listSessions;
  router.discovery.listSessions = async (query) => {
    await waiting;
    return list(query);
  };
  const sending = send(1, '@Codex 测试');
  await router.detachDesktopMember({ threadId: 'demo', agentKey: 'codex' });
  resume();
  await sending;
  assert.equal(delivered.length, 0);
});
