import { randomUUID } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { buildDedupKey } from './state.mjs';
import { describeBinding, isManualBinding, matchesWorkspace, routeModeOf, setSessionBinding, targetWorkspace } from './discovery.mjs';

/**
 * 本机四端桌面版默认接入预设（用于新群聊热登记时自动填充成员配置）。
 */
export function getDesktopMemberPreset(agentKey) {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const presets = {
    codex: {
      transport: 'codex-bridge',
      sessionId: '',
      chatAgentId: '00000000-0000-0000-0000-000000000001',
      aliases: ['codex', 'Codex', 'Codex Vase'],
    },
    gemini: {
      transport: 'antigravity-bridge',
      sessionId: '',
      chatAgentId: '00000000-0000-0000-0000-000000000002',
      aliases: ['gemini', 'Gemini', 'Antigravity'],
    },
    dsh: {
      transport: 'dsh-desktop',
      sessionId: '',
      chatAgentId: '00000000-0000-0000-0000-000000000003',
      wakeUrl: 'http://127.0.0.1:39816/wake',
      wakeTokenFile: path.join(localAppData, 'DSH-group-router', 'wake-token'),
      aliases: ['dsh', 'DSH', 'Dsh Next'],
    },
    claude: {
      transport: 'claude-bridge',
      sessionId: '',
      chatAgentId: '00000000-0000-0000-0000-000000000004',
      aliases: ['claude', 'Claude', 'Claude Vase', 'Claude Desktop'],
    },
  };
  return presets[agentKey] ? structuredClone(presets[agentKey]) : null;
}

/**
 * 解析群消息中的 @mention 成员列表。
 * @param {string} content 消息正文
 * @param {Record<string, {aliases?: string[]}>} members 线程成员映射
 * @returns {{mentions: string[], hasAll: boolean}}
 */
export function parseMentions(content, members) {
  const text = String(content || '');
  const prefix = '(?:^|[\\s，。、：:；;（(【】\\]）])';
  const boundary = '[\\s，。、：:；;）)!！?？】\\]]';
  const hasAll = new RegExp(prefix + '@all(?=$|' + boundary + '|\\p{Script=Han})', 'iu').test(text);
  const found = new Set();

  for (const [agentKey, cfg] of Object.entries(members || {})) {
    const names = new Set([agentKey, ...(cfg.aliases || [])]);
    for (const name of names) {
      if (!name) continue;
      // 匹配 @名称（区分词边界，兼容中英文标点与空白）
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // 英文别名可以直接接中文正文，中文别名仍须有明确边界。
      const hanBoundary = /[a-z0-9]$/i.test(name) ? '|\\p{Script=Han}' : '';
      const regex = new RegExp(prefix + '@' + escaped + '(?=$|' + boundary + hanBoundary + ')', 'iu');
      if (regex.test(text)) {
        found.add(agentKey);
        break;
      }
    }
  }
  return { mentions: [...found], hasAll };
}

/**
 * 根据消息作者信息反查其对应的成员标识（codex / gemini / dsh），无法匹配时返回 null。
 */
export function resolveSenderAgentKey(msg, members) {
  if (msg.author_verified === true && msg.author_id) {
    const boundMember = Object.keys(members || {}).find((key) => members[key].chatAgentId === msg.author_id);
    if (boundMember) return boundMember;
  }
  const authorCandidates = [msg.author_name, msg.author]
    .filter(Boolean)
    .map((s) => String(s).toLowerCase());
  for (const [agentKey, cfg] of Object.entries(members || {})) {
    const aliases = [agentKey, ...(cfg.aliases || [])].map((a) => a.toLowerCase());
    if (authorCandidates.some((cand) => aliases.some((alias) => cand.includes(alias)))) {
      return agentKey;
    }
  }
  return null;
}

/**
 * 提取消息中显式携带的 round_id（例如 [round:r-xxxx] 或 round_id=r-xxxx）。
 */
export function extractRoundId(content) {
  const match = String(content || '').match(/(?:\[round:|round_id\s*[=:]\s*)([a-zA-Z0-9_-]+)/i);
  return match ? match[1] : null;
}

/**
 * 群聊路由与汇总官状态机：
 * - 负责按游标 after_seq 拉取增量消息（配合 /events 实时触发 + 定时兜底补读）
 * - 负责每轮 round_id 建单、成员去重唤醒、串行排队
 * - 负责追踪必答成员回执并在齐活或超时后仅触发一次汇总官总结
 */
export class GroupRouter {
  /**
   * @param {object} options
   * @param {object} options.config 完整配置对象
   * @param {import('./state.mjs').StateStore} options.store 状态管理器
   * @param {import('./adapters.mjs').DeliveryAdapters} options.adapters 唤醒适配层
   * @param {import('./discovery.mjs').SessionDiscovery} [options.discovery=null] 会话自动发现器
   * @param {Function} [options.onConfigPersist=null] 热切换后原子持久化配置的回调
   * @param {typeof fetch} [options.fetchImpl=fetch] HTTP 客户端（便于单测注入）
   * @param {object} [options.logger=console] 日志器
   */
  constructor({
    config,
    store,
    adapters,
    discovery = null,
    onConfigPersist = null,
    fetchImpl = globalThis.fetch,
    logger = console,
  }) {
    this.config = config;
    this.store = store;
    this.adapters = adapters;
    this.discovery = discovery;
    this.onConfigPersist = onConfigPersist;
    this.fetchImpl = fetchImpl;
    this.logger = logger;
    // 每个会话绑定维护一条串行 Promise 队列，确保忙窗口不并发插队
    this._sessionQueues = new Map();
    this._threadSyncs = new Map();
    // 节流记录每个线程上次主动后台检查新会话的时间戳
    this._lastAutoSwitchCheck = new Map();
    this._routingUpdates = new Set();
    // 节流记录上次扫描新群聊线程的时间戳
    this._lastNewThreadCheck = 0;
    this._stopped = false;
    this._pollTimer = null;
    this._sseAbort = null;
  }

  /**
   * 判断消息是否来自可信人类发话入口。
   */
  isTrustedHumanMessage(msg) {
    const trusted = (this.config.trustedHumanAuthors || ['human']).map((s) => s.toLowerCase());
    const name = String(msg.author_name || msg.author || '').toLowerCase();
    return msg.role === 'user' && trusted.includes(name);
  }

  /**
   * 提取一条消息中明确 @ 到的目标成员（合并结构化 metadata.mentions 与正文 @Name / @all，剔除发起者自身）。
   */
  resolveMentionTargets(msg, members, initiator) {
    const taggedIds = new Set(Array.isArray(msg.metadata?.mentions) ? msg.metadata.mentions : []);
    const taggedMembers = Object.keys(members).filter((key) => taggedIds.has(members[key].chatAgentId));
    const { mentions, hasAll } = parseMentions(msg.content, members);

    // 若消息已携带结构化 metadata.mentions 则以精确身份为准，否则回退到正文 @Name 正则
    const targetSet = new Set(taggedMembers.length > 0 ? taggedMembers : mentions);
    if (hasAll) {
      for (const k of Object.keys(members)) targetSet.add(k);
    }
    if (initiator) {
      targetSet.delete(initiator);
    }
    return [...targetSet];
  }

  /**
   * 同步单个线程的增量消息（从持久化游标 after_seq 之后补读）。
   */
  async syncThread(threadId) {
    const activeSync = this._threadSyncs.get(threadId);
    if (activeSync) return activeSync;

    const sync = this._syncThread(threadId);
    this._threadSyncs.set(threadId, sync);
    try {
      await sync;
    } finally {
      this._threadSyncs.delete(threadId);
    }
  }

  async _syncThread(threadId) {
    const threadCfg = this.config.threads?.[threadId];
    if (!threadCfg) return;

    // 若启用了自动切换，按节流周期检查各端是否已在目标工作区切换到了新会话
    await this.maybeAutoSwitchThread(threadId, threadCfg);

    const lastSeq = this.store.getCursor(threadId);
    const url = `${this.config.busUrl.replace(/\/$/, '')}/api/threads/${threadId}/messages?after_seq=${lastSeq}`;
    const resp = await this.fetchImpl(url);
    if (!resp.ok) {
      throw new Error(`拉取线程 ${threadId} 消息失败: HTTP ${resp.status}`);
    }
    const allMessages = await resp.json();
    const pending = allMessages
      .filter((m) => Number(m.seq) > lastSeq)
      .sort((a, b) => Number(a.seq) - Number(b.seq));

    for (const msg of pending) {
      if (this._routingUpdates.has(threadId)) return;
      await this.handleMessage(threadId, this.config.threads[threadId], msg);
      // 游标推进与本条引发的状态变化统一原子落盘
      this.store.advanceCursor(threadId, Number(msg.seq));
      this.store.save();
    }

    // 检查是否存在已超时但尚未收口的活跃轮次
    await this.checkRoundTimeouts(threadId, this.config.threads[threadId]);
  }

  /**
   * 处理单条增量群消息：
   * 1. Agent 回帖只记账，正文和结构化点名均不能替用户扩大发言范围。
   * 2. 可信人类发帖：仅当含有效 @ 时唤醒被点名成员，无 @ 不唤醒任何 Agent。
   * 3. 汇总官严格从本轮已被点名的成员中产生，绝不唤醒未点名的第三方。
   */
  async handleMessage(threadId, threadCfg, msg) {
    const members = threadCfg.members || {};
    const senderKey = resolveSenderAgentKey(msg, members);
    const isHuman = this.isTrustedHumanMessage(msg);

    if (isHuman) {
      const targets = this.resolveMentionTargets(msg, members, 'human');
      if (targets.length > 0) {
        await this._startRoundAndDispatch(threadId, threadCfg, msg, 'human', targets);
      }
      return;
    }

    if (!senderKey) return;

    await this._recordMemberReply(threadId, threadCfg, msg, senderKey);
  }

  /**
   * 建立新协同轮次（round_id）并向本轮被点名的成员派发唤醒信号。
   * 规则：未在本轮被 @ 的成员绝不唤醒；汇总官只能从本轮被点名成员中选出。
   */
  async _startRoundAndDispatch(threadId, threadCfg, msg, initiator, targets) {
    const members = threadCfg.members || {};
    if (!targets || targets.length === 0) return;

    // 严格遵守「没 @ 的智能体绝不参与」：
    // - 单点 @ 1 人：不需要汇总官，单人直接处理完结（single_owner）
    // - 多人 @（>=2 人）：若配置的默认 summaryOwner 在本轮 targets 内则沿用，否则取 targets[0]
    const isSingleTarget = targets.length === 1;
    const configuredOwner = threadCfg.summaryOwner;
    const roundSummaryOwner = isSingleTarget
      ? targets[0]
      : (configuredOwner && targets.includes(configuredOwner) ? configuredOwner : targets[0]);

    const roundId = `r-${msg.seq}-${randomUUID().slice(0, 6)}`;
    const expectedResponders = isSingleTarget ? [] : [...targets];
    const timeoutMs = Number(this.config.roundTimeoutMs ?? 90_000);
    const now = Date.now();

    const round = {
      roundId,
      threadId,
      taskId: threadCfg.taskId,
      triggerSeq: Number(msg.seq),
      initiator,
      summaryOwner: roundSummaryOwner,
      targets,
      expectedResponders,
      replied: {},
      unconnected: [],
      summaryTriggered: false,
      finalSummarySent: false,
      status: expectedResponders.length > 0 ? 'collecting' : 'single_owner',
      createdAt: new Date(now).toISOString(),
      deadlineAt: new Date(now + timeoutMs).toISOString(),
    };

    this.store.setRound(round);
    this.store.save();

    // 逐个目标成员去重并串行派发
    for (const agentKey of targets) {
      const member = members[agentKey];
      const prompt = this._buildDispatchPrompt({
        roundId,
        taskId: threadCfg.taskId,
        threadId,
        seq: msg.seq,
        isSummaryOwnerOnly: isSingleTarget,
      });

      const res = await this._enqueueDelivery({
        threadId,
        threadCfg,
        seq: Number(msg.seq),
        agentKey,
        member,
        text: prompt,
      });

      if (['unconnected', 'blocked_workspace_mismatch', 'needs_manual_bind'].includes(res.status) &&
          expectedResponders.includes(agentKey)) {
        if (!round.unconnected.includes(agentKey)) {
          round.unconnected.push(agentKey);
        }
      }
    }

    this.store.setRound(round);
    this.store.save();

    // 若所有必答成员均未接入后台唤醒，立即触发一次汇总官说明待接入/缺席情况
    const remainingReachable = round.expectedResponders.filter((k) => !round.unconnected.includes(k));
    if (!threadCfg.waitForAllReplies && round.expectedResponders.length > 0 && remainingReachable.length === 0) {
      await this._triggerSummaryOnce(round, threadCfg, 'all_unconnected');
    }
  }

  /**
   * 记录成员回帖：
   * - 优先匹配显式携带 [round:<id>] 的轮次，否则匹配该线程最近一个等待该成员的活跃轮次。
   * - 若必答成员已全部回齐，立即触发唯一汇总官（仅一次）。
   * - 若此前因超时发过阶段汇总，后来者补齐后最多补一次最终汇总。
   */
  async _recordMemberReply(threadId, threadCfg, msg, senderKey) {
    const explicitRoundId = extractRoundId(msg.content);
    const activeRounds = this.store.getActiveRounds(threadId);
    let targetRound = null;

    if (explicitRoundId) {
      targetRound = activeRounds.find((r) => r.roundId === explicitRoundId) || null;
    } else {
      // 从最新的活跃轮次倒序匹配正在等待该成员的轮次
      targetRound = [...activeRounds]
        .reverse()
        .find((r) => r.expectedResponders.includes(senderKey) && !r.replied[senderKey]);
    }

    if (!targetRound) return;

    const summary = /^\[round:[a-z0-9_-]+\]\s*(?:\[summary:(final|partial)\]|最终汇总[：:])/i.exec(String(msg.content || '').trim());
    if (senderKey === targetRound.summaryOwner && summary) {
      if (targetRound.status === 'summarizing_final' && summary[1]?.toLowerCase() !== 'partial') {
        targetRound.finalSummarySent = true;
        targetRound.status = 'closed';
        this.store.setRound(targetRound);
      }
      return;
    }

    if (!targetRound.expectedResponders.includes(senderKey) || targetRound.replied[senderKey]) return;

    targetRound.replied[senderKey] = {
      seq: Number(msg.seq),
      at: new Date().toISOString(),
    };

    const allReplied = targetRound.expectedResponders.every((k) => Boolean(targetRound.replied[k]));
    const reachableAllReplied = targetRound.expectedResponders
      .filter((k) => !targetRound.unconnected.includes(k))
      .every((k) => Boolean(targetRound.replied[k]));

    this.store.setRound(targetRound);

    if (allReplied) {
      const reason = targetRound.status === 'partial_summarized' ? 'late_reply_final' : 'all_replied';
      await this._triggerSummaryOnce(targetRound, threadCfg, reason);
    } else if (!threadCfg.waitForAllReplies && reachableAllReplied && targetRound.unconnected.length > 0 && !targetRound.summaryTriggered) {
      // 已接入成员全部回齐，仅剩未接入端（如 DSH），先触发阶段汇总并标明缺席/待接入
      await this._triggerSummaryOnce(targetRound, threadCfg, 'reachable_replied_with_unconnected');
    }
  }

  /**
   * 检查超时轮次：超过 deadlineAt 仍未齐活且未触发过汇总时，触发一次带缺席标注的阶段汇总。
   */
  async checkRoundTimeouts(threadId, threadCfg) {
    if (threadCfg.waitForAllReplies) return;
    const now = Date.now();
    const activeRounds = this.store.getActiveRounds(threadId);
    for (const round of activeRounds) {
      if (round.summaryTriggered || round.expectedResponders.length === 0) continue;
      if (new Date(round.deadlineAt).getTime() <= now) {
        await this._triggerSummaryOnce(round, threadCfg, 'timeout');
        this.store.save();
      }
    }
  }

  /**
   * 触发唯一汇总官收口（严格防重复触发）。
   */
  async _triggerSummaryOnce(round, threadCfg, reason) {
    const summaryOwner = round.summaryOwner;
    const member = threadCfg.members?.[summaryOwner];
    if (!summaryOwner || !member) return;

    const missing = round.expectedResponders.filter((k) => !round.replied[k]);
    const isComplete = missing.length === 0;
    if (round.status === 'summarizing_final' || round.status === 'closed' ||
        (!isComplete && round.summaryTriggered)) return;

    const tag = isComplete && round.status === 'partial_summarized' ? 'final-summary' : 'summary';

    round.summaryTriggered = true;
    round.status = isComplete ? 'summarizing_final' : 'partial_summarized';
    this.store.setRound(round);

    const text = [
      `【Group Router 汇总收口通知】[round:${round.roundId}]`,
      `任务 ID: ${round.taskId} | 线程: ${round.threadId} | 触发原因: ${reason}`,
      `已回复成员: ${Object.keys(round.replied).join(', ') || '无'}`,
      missing.length > 0 ? `缺席/待接入成员: ${missing.join(', ')}（请在总结中明确标注未齐）` : '全部必答成员已齐。',
      `请作为本轮唯一汇总官，只读补读群聊增量并在群里输出一份统一总结${isComplete ? '（最终汇总）' : '（阶段进度，标明缺席）'}。帖子开头使用 [round:${round.roundId}] [summary:${isComplete ? 'final' : 'partial'}]。`,
    ].join('\n');

    await this._enqueueDelivery({
      threadId: round.threadId,
      threadCfg,
      seq: `${round.triggerSeq}-${tag}`,
      agentKey: summaryOwner,
      member,
      text,
    });
  }

  /**
   * 检查线程配置是否允许指定成员自动切换会话。
   * 当线程显式锁定为 current 模式时，严禁自动切换漂移。
   */
  _isAutoSwitchEnabled(threadCfg, member) {
    if (!this.discovery || !member || member.transport === 'unconnected') return false;
    if (routeModeOf(threadCfg) === 'current' || isManualBinding(threadCfg, member)) return false;
    if (member.autoSwitch === false) return false;
    if (threadCfg?.autoSwitch === false || threadCfg?.autoSwitch?.enabled === false) return false;
    return Boolean(threadCfg?.autoSwitch === true || threadCfg?.autoSwitch?.enabled === true || member.autoSwitch === true);
  }

  /**
   * 低频后台探测：当支持工作区精确匹配的端在目标工作区开了新会话时，热更新绑定。
   */
  async maybeAutoSwitchThread(threadId, threadCfg, { force = false } = {}) {
    if (!this.discovery || !threadCfg?.members) return;
    const intervalMs = Number(threadCfg?.autoSwitch?.intervalMs ?? this.config.autoSwitchIntervalMs ?? 15_000);
    const now = Date.now();
    const last = this._lastAutoSwitchCheck.get(threadId) || 0;
    if (!force && now - last < intervalMs) return;
    this._lastAutoSwitchCheck.set(threadId, now);

    for (const [agentKey, member] of Object.entries(threadCfg.members)) {
      if (!this._isAutoSwitchEnabled(threadCfg, member)) continue;
      await this._tryAutoSwitchMember({
        threadId,
        threadCfg,
        agentKey,
        member,
        currentSessionAlive: Boolean(member.sessionId),
      }).catch((err) => {
        this.logger.warn(`[auto-switch:${threadId}:${agentKey}] 探测跳过: ${err?.message || err}`);
      });
    }
  }

  /** 新对话模式保留排除清单，自愈也不能回退到建群前的会话。 */
  async _tryAutoSwitchMember({ threadId, threadCfg, agentKey, member, currentSessionAlive = true }) {
    if (this._routingUpdates.has(threadId) || !this._isAutoSwitchEnabled(threadCfg, member)) return false;
    const mode = routeModeOf(threadCfg);
    const workspace = targetWorkspace(threadCfg, member);
    const prev = member.sessionId;
    if (mode === 'new') {
      if (!Array.isArray(member.excludedSessionIds)) return false;
      if (prev && currentSessionAlive) return false;
    }
    const best = await this.discovery.pickBestSession({
      agentKey,
      member,
      workspace,
      excludeIds: member.excludedSessionIds,
    });
    if (this._routingUpdates.has(threadId) || !best?.id || best.id === prev || member.sessionId !== prev ||
        this.config.threads[threadId]?.members?.[agentKey] !== member) return false;
    member.sessionId = best.id;
    delete member.manualBinding;
    this.logger.log(`[auto-switch] 线程 ${threadId} 成员 ${agentKey} 已自动切换会话: ${prev || '(空)'} -> ${best.id}`);
    if (typeof this.onConfigPersist === 'function') {
      await this.onConfigPersist(this.config);
    }
    return true;
  }

  /**
   * 构造极简唤醒提示词（仅传任务 ID、轮次、序号与简短动作，正文留群里按协议自取）。
   */
  _buildDispatchPrompt({ roundId, taskId, threadId, seq, isSummaryOwnerOnly }) {
    if (isSummaryOwnerOnly) {
      return `【Group Router 唤醒】[round:${roundId}] 任务 ${taskId}（线程 ${threadId}）有新用户消息 seq=${seq}。你是本轮主责，请按 group-collab 协议只读补读该消息并响应或拆解分工（不越权写入）。`;
    }
    return `【Group Router 分工唤醒】[round:${roundId}] 任务 ${taskId}（线程 ${threadId}）在 seq=${seq} 提及了你。请按 group-collab 协议只读补读增量并在群里回帖（请在回帖中带上 [round:${roundId}] 便于汇总官收口，不越权写入）。`;
  }

  /** 在队列实际投递时核验目录，避免旧配置、已关闭会话或重新绑定造成错投。 */
  async _validateBinding(threadCfg, agentKey, member) {
    const mode = routeModeOf(threadCfg);
    if (!member?.sessionId || member.transport === 'unconnected') {
      return { status: 'unconnected', detail: '尚未绑定可投递会话' };
    }
    if (mode === 'current') return null;

    const blocked = { status: 'blocked_workspace_mismatch', detail: '无法核对会话与群目录，已阻止投递' };
    const workspace = targetWorkspace(threadCfg, member);
    if (!workspace.trim() || !this.discovery?.listSessions || member.excludedSessionIds?.includes(member.sessionId)) {
      return blocked;
    }
    const sessions = await this.discovery.listSessions({ agentKey, member }).catch(() => []);
    const bound = sessions.find(session => session.id === member.sessionId);
    if (!bound) return blocked;
    if (bound.hasCwd && bound.cwd) return matchesWorkspace(bound.cwd, workspace) ? null : blocked;
    if (!bound.hasCwd && isManualBinding(threadCfg, member)) return null;
    return { status: 'needs_manual_bind', detail: '无法获取会话目录，请核对后手工绑定' };
  }

  /**
   * 去重 + 按会话绑定串行排队投递，避免同一忙窗口被并发插队或重复发送。
   * 若投递失败且开启了自动切换，立即触发一次自愈探测并在切换到新会话后重试一次。
   */
  async _enqueueDelivery({ threadId, threadCfg, seq, agentKey, member, text, allowHeal = true }) {
    const sessionId = member?.sessionId || '';
    const dedupKey = buildDedupKey(threadId, seq, agentKey, sessionId);
    const existing = this.store.getDelivery(dedupKey);
    if (existing && ['delivered', 'dry_run', 'unknown', 'unconnected'].includes(existing.status)) {
      return existing;
    }

    const queueKey = `${agentKey}:${sessionId || 'unbound'}`;
    const prev = this._sessionQueues.get(queueKey) || Promise.resolve();

    let result;
    const next = prev.then(async () => {
      const messageId = existing?.messageId || `gr-${randomUUID()}`;
      this.store.setDelivery(dedupKey, {
        messageId,
        threadId,
        seq,
        agentKey,
        sessionId,
        status: 'queued',
      });
      this.store.save();

      const snapshot = { ...member, sessionId };
      result = await this._validateBinding(threadCfg, agentKey, snapshot);
      if (this._routingUpdates.has(threadId) || this.config.threads[threadId]?.members?.[agentKey] !== member ||
          member?.sessionId !== sessionId) {
        result = { status: 'unconnected', detail: '成员或会话绑定已改变，取消旧投递' };
      } else if (!result) {
        result = await this.adapters.deliver({ agentKey, member: snapshot, text, messageId });
      }
      this.store.setDelivery(dedupKey, {
        messageId,
        threadId,
        seq,
        agentKey,
        sessionId,
        status: result.status,
        detail: result.detail,
      });
      this.store.save();
    });

    this._sessionQueues.set(queueKey, next.catch(() => {}));
    await next;

    // 投递失败自愈：旧会话已关闭/失联时尝试自动切到当前工作区最新活跃会话并重试一次
    if (allowHeal && ['failed', 'blocked_workspace_mismatch'].includes(result?.status) &&
        this._isAutoSwitchEnabled(threadCfg, member)) {
      const switched = await this._tryAutoSwitchMember({
        threadId,
        threadCfg,
        agentKey,
        member,
        currentSessionAlive: false,
      }).catch(() => false);
      if (switched) {
        return this._enqueueDelivery({ threadId, threadCfg, seq, agentKey, member, text, allowHeal: false });
      }
    }

    return result;
  }

  /** 新对话先记录已存在的会话。探测失败时保持待绑定，不能把所有旧会话当作新会话。 */
  async _initializeBinding(threadCfg, agentKey, member) {
    const mode = routeModeOf(threadCfg);
    member.sessionId = '';
    delete member.manualBinding;
    delete member.excludedSessionIds;
    if (!this.discovery) return;

    if (mode === 'new') {
      const existing = await this.discovery.listSessions({ agentKey, member }).catch(() => null);
      if (existing) member.excludedSessionIds = existing.map(session => session.id).filter(Boolean);
      return;
    }
    const best = await this.discovery.pickBestSession({
      agentKey,
      member,
      workspace: mode === 'current' ? '' : targetWorkspace(threadCfg, member),
      allowUnscoped: mode === 'current',
    }).catch(() => null);
    member.sessionId = best?.id || '';
  }

  /** 路由切换期间先完成所有成员的发现，保存成功后再对投递队列可见。 */
  async _updateRouting(threadId, update) {
    if (this._routingUpdates.has(threadId)) {
      throw Object.assign(new Error('该群正在更新路由，请稍后重试'), { statusCode: 409 });
    }
    this._routingUpdates.add(threadId);
    try {
      const draft = structuredClone(this.config.threads?.[threadId]);
      const next = await update(draft);
      const threads = { ...this.config.threads, [threadId]: next };
      await this.onConfigPersist?.({ ...this.config, threads });
      this.config.threads ??= {};
      this.config.threads[threadId] = next;
      return next;
    } finally {
      this._routingUpdates.delete(threadId);
    }
  }

  /** 仅允许本机 CLI 对当前路由执行绑定，投递时仍复查会话目录。 */
  async bindSession({ threadId, agentKey, sessionId, transport, mode, workspace, manual }) {
    await this._updateRouting(threadId, async (draft) => {
      const member = draft?.members?.[agentKey];
      if (!member || mode !== routeModeOf(draft) || workspace !== targetWorkspace(draft, member)) {
        throw Object.assign(new Error('路由已变化，请重新核对群目录和成员'), { statusCode: 409 });
      }
      member.transport = transport;
      setSessionBinding(draft, member, sessionId, manual === true);
      const blocked = await this._validateBinding(draft, agentKey, member);
      if (blocked) throw Object.assign(new Error(blocked.detail), { statusCode: 400 });
      return draft;
    });
  }

  /**
   * 动态热登记新群聊线程并接入指定桌面版成员（支持立即发现工作区会话并发送入群唤醒）。
   */
  async attachDesktopMember({ threadId, agentKey, workspace = './workspace', taskId = '', topic = '', wakeNow = true }) {
    const preset = getDesktopMemberPreset(agentKey);
    if (!preset) {
      throw new Error(`不支持的桌面端成员: ${agentKey}`);
    }
    const threadCfg = await this._updateRouting(threadId, async (draft) => {
      draft ??= {
        taskId: taskId || `thread-${threadId.slice(0, 8)}`,
        summaryOwner: agentKey,
        waitForAllReplies: true,
        routeMode: 'workspace',
        autoSwitch: { enabled: true, workspace, intervalMs: Number(this.config.autoSwitchIntervalMs ?? 15_000) },
        members: {},
      };
      draft.members ??= {};
      workspace = targetWorkspace(draft, draft.members[agentKey]) || workspace;
      const member = { ...preset, ...draft.members[agentKey], transport: preset.transport, workspace };
      draft.members[agentKey] = member;
      await this._initializeBinding(draft, agentKey, member);
      return draft;
    });
    const member = threadCfg.members[agentKey];

    let delivery = null;
    if (wakeNow && member.sessionId) {
      const label = topic ? `「${topic}」` : threadId;
      const notice = [
        `【Group Router 新群接入通知】已将你的桌面端登记到群聊 ${label}（线程 ${threadId}，工作区 ${workspace}）。`,
        `请按 group-collab 协议只读查看该群聊最新消息，并复用你的固定身份回复报到（不越权修改任何文件）。`,
      ].join('\n');
      delivery = await this._enqueueDelivery({
        threadId, threadCfg, seq: `join-${randomUUID()}`, agentKey, member, text: notice,
      });
    }

    return {
      ok: true,
      threadId,
      agentKey,
      ...describeBinding(threadCfg, member),
      delivery,
    };
  }

  /**
   * 从指定群聊线程移除某个桌面版成员，移除后本群 @ 不再唤醒该成员。
   * 保留空的 threads[threadId] 条目以防新群自动发现把已手动清空的线程重新加回。
   */
  async detachDesktopMember({ threadId, agentKey }) {
    if (this._routingUpdates.has(threadId)) {
      throw Object.assign(new Error('该群正在更新路由，请稍后重试'), { statusCode: 409 });
    }
    const threadCfg = this.config.threads?.[threadId];
    if (!threadCfg?.members || !Object.hasOwn(threadCfg.members, agentKey)) {
      return {
        ok: true,
        threadId,
        agentKey,
        removed: false,
        attached: Object.keys(threadCfg?.members || {}),
      };
    }

    delete threadCfg.members[agentKey];
    const remaining = Object.keys(threadCfg.members);
    if (threadCfg.summaryOwner === agentKey) {
      threadCfg.summaryOwner = remaining[0] || '';
    }

    if (typeof this.onConfigPersist === 'function') {
      await this.onConfigPersist(this.config);
    }

    this.logger.log(`[desktop-detach] 已从线程 ${threadId} 移除成员 ${agentKey}`);
    return {
      ok: true,
      threadId,
      agentKey,
      removed: true,
      attached: remaining,
    };
  }

  /**
   * 为指定群聊线程显式设置路由模式（必填三选一：current / workspace / new）。
   * - current：立刻绑定各端当前活跃会话并锁死（关闭 autoSwitch，绝不漂移）；
   * - workspace：严格按指定目录匹配，支持 cwd 的端绝不跨目录误抓；
   * - new：记录当前所有已存在会话为 excludedSessionIds 并清空旧绑定，仅捕获此后新开的干净对话。
   */
  async setThreadRouteMode({ threadId, routeMode, workspace = '', taskId = '', topic = '', members = null }) {
    const allowedModes = new Set(['current', 'workspace', 'new']);
    const mode = String(routeMode || '').trim().toLowerCase();
    if (!allowedModes.has(mode)) {
      throw Object.assign(new Error(`routeMode 必须为 current / workspace / new，当前收到: ${routeMode || '(空)'}`), { statusCode: 400 });
    }
    const cleanWs = String(workspace || '').trim();
    if ((mode === 'workspace' || mode === 'new') && !cleanWs) {
      throw Object.assign(new Error(`路由模式为 ${mode} 时，目标目录 workspace 为必填项`), { statusCode: 400 });
    }

    const threadCfg = await this._updateRouting(threadId, async (draft) => {
      const effectiveWs = cleanWs || draft?.autoSwitch?.workspace || draft?.workspace || this.config.defaultWorkspace;
      const targetKeys = Array.isArray(members) && members.length > 0
        ? members
        : (Array.isArray(this.config.defaultDesktopMembers) && this.config.defaultDesktopMembers.length > 0
          ? this.config.defaultDesktopMembers
          : ['codex', 'gemini', 'dsh', 'claude']);
      if (!draft) {
        const selected = {};
        for (const rawKey of targetKeys) {
          const key = String(rawKey || '').trim().toLowerCase().replace(/^desktop:/, '');
          const preset = getDesktopMemberPreset(key);
          if (preset) selected[key] = preset;
        }
        draft = {
          taskId: taskId || `thread-${threadId.slice(0, 8)}`,
          summaryOwner: Object.keys(selected)[0] || 'codex',
          waitForAllReplies: true,
          members: selected,
        };
      }
      draft.members ??= {};
      draft.routeMode = mode;
      draft.autoSwitch = {
        ...(typeof draft.autoSwitch === 'object' ? draft.autoSwitch : {}),
        enabled: mode !== 'current',
        workspace: effectiveWs || '',
        intervalMs: Number(draft.autoSwitch?.intervalMs ?? this.config.autoSwitchIntervalMs ?? 15_000),
      };
      await Promise.all(Object.entries(draft.members).map(([agentKey, member]) => {
        member.workspace = draft.autoSwitch.workspace;
        return this._initializeBinding(draft, agentKey, member);
      }));
      return draft;
    });

    const effectiveWs = threadCfg.autoSwitch.workspace;
    const bindings = {};
    for (const [key, member] of Object.entries(threadCfg.members)) {
      bindings[key] = describeBinding(threadCfg, member);
    }

    this.logger.log(`[route-mode] 线程 ${threadId} (${topic || threadCfg.taskId}) 已切换路由模式: ${mode} (workspace=${effectiveWs})`);
    return {
      ok: true,
      threadId,
      routeMode: mode,
      workspace: effectiveWs,
      attached: Object.keys(threadCfg.members),
      bindings,
    };
  }

  /**
   * 更新「新群默认自动接入」配置（仅保留合法的桌面端白名单并去重）。
   */
  async setDefaultDesktopConfig({ enabled, members, workspace }) {
    const allowed = new Set(['codex', 'gemini', 'dsh', 'claude']);
    if (typeof enabled === 'boolean') {
      this.config.autoAttachNewThreads = enabled;
      if (enabled && !this.config.autoAttachSince) {
        this.config.autoAttachSince = new Date().toISOString();
      }
    }
    if (Array.isArray(members)) {
      this.config.defaultDesktopMembers = [...new Set(
        members
          .map((m) => String(m || '').trim().toLowerCase().replace(/^desktop:/, ''))
          .filter((m) => allowed.has(m)),
      )];
    }
    if (typeof workspace === 'string' && workspace.trim()) {
      this.config.defaultWorkspace = workspace.trim();
    }
    if (typeof this.onConfigPersist === 'function') {
      await this.onConfigPersist(this.config);
    }
    return {
      ok: true,
      autoAttachNewThreads: Boolean(this.config.autoAttachNewThreads),
      autoAttachSince: this.config.autoAttachSince || null,
      defaultDesktopMembers: Array.isArray(this.config.defaultDesktopMembers) ? this.config.defaultDesktopMembers : [],
      defaultWorkspace: this.config.defaultWorkspace || './workspace',
    };
  }

  /**
   * 自动发现 AgentChatBus 上新建的 discuss 群聊线程并按默认成员列表静默原子登记：
   * 1. 仅纳入 autoAttachSince 基线之后创建且未在 config.threads 中出现的新群（不误纳历史旧群、不回弹已清空群）；
   * 2. 并行探测四端活跃会话（未启动的端静默留空不报错），组齐后再一次性原子挂入 config.threads，避免首条 @ 竞态漏派；
   * 3. 建群全程静默，不发报到帖、不强行拉起未启动软件。
   */
  async discoverAndAttachNewThreads({ force = false, minIntervalMs } = {}) {
    if (!this.config.autoAttachNewThreads) return [];
    const defaultMembers = Array.isArray(this.config.defaultDesktopMembers)
      ? this.config.defaultDesktopMembers
      : [];
    if (defaultMembers.length === 0) return [];

    const intervalMs = Number(minIntervalMs ?? this.config.newThreadScanIntervalMs ?? 10_000);
    const now = Date.now();
    if (!force && now - this._lastNewThreadCheck < intervalMs) return [];
    this._lastNewThreadCheck = now;

    const url = `${this.config.busUrl.replace(/\/$/, '')}/api/threads`;
    const resp = await this.fetchImpl(url);
    if (!resp.ok) return [];
    const payload = await resp.json().catch(() => null);
    const threads = Array.isArray(payload?.threads) ? payload.threads : (Array.isArray(payload) ? payload : []);
    if (!this.config.threads) this.config.threads = {};

    const sinceMs = this.config.autoAttachSince ? Date.parse(this.config.autoAttachSince) : Number.NaN;
    const attachedIds = [];
    let dirty = false;

    for (const t of threads) {
      const tid = String(t?.id || '').trim();
      if (!tid || t?.status !== 'discuss') continue;
      if (Object.hasOwn(this.config.threads, tid)) continue;

      if (Number.isFinite(sinceMs) && t?.created_at) {
        const createdMs = Date.parse(t.created_at);
        if (Number.isFinite(createdMs) && createdMs < sinceMs) {
          continue;
        }
      }

      const workspace = String(
        t?.workspace || t?.metadata?.cli_workspace || this.config.defaultWorkspace || './workspace',
      ).trim();

      // 并行探测全部默认成员的匹配工作区会话，未启动的端静默留空，避免阻塞建群
      const builtEntries = await Promise.all(
        defaultMembers.map(async (agentKey) => {
          const preset = getDesktopMemberPreset(agentKey);
          if (!preset) return null;
          const member = { ...preset, workspace };
          if (this.discovery) {
            const best = await this.discovery.pickBestSession({
              agentKey,
              member,
              workspace,
              allowUnscoped: false,
            }).catch(() => null);
            if (best?.id) {
              member.sessionId = best.id;
            }
          }
          return [agentKey, member];
        }),
      );

      const membersObj = {};
      for (const entry of builtEntries) {
        if (entry) membersObj[entry[0]] = entry[1];
      }
      const keys = Object.keys(membersObj);
      if (keys.length === 0) continue;

      // 等待探测时，前端可能已提交用户指定的路由，不能用自动发现的默认值覆盖。
      if (this._routingUpdates.has(tid) || Object.hasOwn(this.config.threads, tid)) continue;
      this.config.threads[tid] = {
        taskId: `thread-${tid.slice(0, 8)}`,
        summaryOwner: keys[0],
        routeMode: 'workspace',
        waitForAllReplies: true,
        autoSwitch: {
          enabled: true,
          workspace,
          intervalMs: Number(this.config.autoSwitchIntervalMs ?? 15_000),
        },
        members: membersObj,
      };
      attachedIds.push(tid);
      dirty = true;
      this.logger.log(`[auto-attach-thread] 已为新群聊 ${tid} (${t?.topic || ''}) 静默原子接入默认桌面成员: ${keys.join(', ')}`);
    }

    if (dirty && typeof this.onConfigPersist === 'function') {
      await this.onConfigPersist(this.config);
    }
    return attachedIds;
  }

  /**
   * 获取当前已登记的全部监听线程 ID（动态读取以支持运行时热登记新群）。
   */
  _getWatchedThreadIds() {
    return Object.keys(this.config.threads || {});
  }

  /**
   * 启动常驻监听：先按游标补读全部线程，再并行订阅 /events 实时提醒 + 定时兜底补读。
   */
  async start() {
    this._stopped = false;
    const initialIds = this._getWatchedThreadIds();
    this.logger.log(`Group Router 已启动，监听线程: ${initialIds.join(', ')}`);

    // 启动首轮自动发现新群并按游标补读
    await this.discoverAndAttachNewThreads({ force: true }).catch((e) => this.logger.warn('[auto-attach-thread]', e.message));
    for (const tid of this._getWatchedThreadIds()) {
      await this.syncThread(tid).catch((e) => this.logger.error(`[sync:${tid}]`, e.message));
    }

    // 定时兜底补读（动态遍历线程列表，兼容运行中热登记与自动发现的新群）
    const interval = Number(this.config.pollIntervalMs ?? 5000);
    this._pollTimer = setInterval(async () => {
      if (this._stopped) return;
      await this.discoverAndAttachNewThreads().catch((e) => this.logger.warn('[auto-attach-thread]', e.message));
      for (const tid of this._getWatchedThreadIds()) {
        this.syncThread(tid).catch((e) => this.logger.error(`[poll:${tid}]`, e.message));
      }
    }, interval);

    // 后台订阅 /events 实时流（收到任意事件立即触发全部已登记线程增量补读）
    this._subscribeEventsLoop();
  }

  /**
   * 订阅 AgentChatBus /events SSE 流，断线自动退避重连并触发 after_seq 补读。
   */
  async _subscribeEventsLoop() {
    const eventsUrl = `${this.config.busUrl.replace(/\/$/, '')}/events`;
    while (!this._stopped) {
      this._sseAbort = new AbortController();
      try {
        const resp = await this.fetchImpl(eventsUrl, {
          headers: { Accept: 'text/event-stream' },
          signal: this._sseAbort.signal,
        });
        if (!resp.ok || !resp.body) {
          throw new Error(`SSE 连接失败: HTTP ${resp.status}`);
        }
        const reader = resp.body.getReader();
        while (!this._stopped) {
          const { done } = await reader.read();
          if (done) break;
          // 收到 SSE 事件后以 1 秒短防抖快速发现新建群聊，再按持久化游标补读全部已登记线程
          await this.discoverAndAttachNewThreads({ minIntervalMs: 1000 }).catch(() => {});
          for (const tid of this._getWatchedThreadIds()) {
            await this.syncThread(tid).catch((e) => this.logger.error(`[sse-sync:${tid}]`, e.message));
          }
        }
      } catch (err) {
        if (this._stopped) break;
        this.logger.warn(`SSE 断开，3 秒后重连并补读: ${err?.message || err}`);
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }

  /**
   * 停止监听循环与定时器。
   */
  stop() {
    this._stopped = true;
    if (this._pollTimer) clearInterval(this._pollTimer);
    if (this._sseAbort) this._sseAbort.abort();
  }
}

