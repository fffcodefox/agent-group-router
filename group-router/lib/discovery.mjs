import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * 规范化本地路径，便于跨客户端（正/反斜杠、盘符大小写、尾斜杠）做安全工作区匹配。
 * @param {string} rawPath
 * @returns {string}
 */
export function normalizeWorkspacePath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  let normalized = rawPath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[a-zA-Z]:$/.test(normalized)) {
    normalized += '/';
  }
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * 判断候选会话 cwd 是否与目标工作区匹配。
 * 若未配置 workspaceFilter，则默认匹配。
 */
export function matchesWorkspace(candidateCwd, workspaceFilter) {
  const target = normalizeWorkspacePath(workspaceFilter);
  if (!target) return true;
  const cand = normalizeWorkspacePath(candidateCwd);
  if (!cand) return false;
  return cand === target;
}

/**
 * 四端最新活跃会话只读发现器：
 * 统一从 Codex Desktop、Antigravity、DSH NEXT、Claude 发现存活/最近会话，
 * 为主动 auto-bind 与 Router 后台热切换提供工作区安全候选。
 */
export class SessionDiscovery {
  /**
   * @param {object} options
   * @param {string} options.bridgeRoot 本机 multi-agent-bridge 源码根目录
   * @param {object} [options.logger=console]
   */
  constructor({ bridgeRoot, logger = console } = {}) {
    this.bridgeRoot = bridgeRoot ? path.resolve(bridgeRoot) : '';
    this.logger = logger;
    this._mods = new Map();
  }

  async _loadBridgeModule(relPath) {
    if (!this.bridgeRoot) {
      throw new Error('未配置 bridgeRoot，无法加载 multi-agent-bridge 会话发现模块');
    }
    if (!this._mods.has(relPath)) {
      const fullPath = path.join(this.bridgeRoot, relPath);
      this._mods.set(relPath, import(pathToFileURL(fullPath).href));
    }
    return this._mods.get(relPath);
  }

  /**
   * 列出指定成员所属客户端的候选会话（按活跃度优先排序）。
   * @param {object} params
   * @param {string} params.agentKey
   * @param {object} params.member
   * @returns {Promise<Array<{id: string, cwd: string, title?: string, status?: string, updatedAt?: number|string|null, hasCwd: boolean}>>}
   */
  async listSessions({ agentKey, member }) {
    const transport = member?.transport;
    if (!transport || transport === 'unconnected') return [];

    if (transport === 'codex-bridge') {
      return this._listCodex();
    }
    if (transport === 'antigravity-bridge') {
      return this._listAntigravity();
    }
    if (transport === 'dsh-desktop') {
      return this._listDsh(member);
    }
    if (transport === 'claude-bridge') {
      return this._listClaude();
    }
    return [];
  }

  /**
   * 根据工作区防串台规则挑选最适合当前成员切换的会话。
   * - 支持 excludeIds：在「开启新对话 (new)」模式下过滤掉建群前已存在的旧会话，防止污染旧窗口。
   * - 有 cwd 能力的端（codex / dsh / claude）：必须严格匹配 workspace（若已配置），绝不误切到其他项目会话。
   * - 无 cwd 能力的端（antigravity）：仅在原会话失联或显式要求（allowUnscoped）时允许选择最新会话。
   */
  async pickBestSession({ agentKey, member, workspace, allowUnscoped = false, currentSessionAlive = true, excludeIds = null }) {
    let candidates = await this.listSessions({ agentKey, member });
    if (excludeIds) {
      const excluded = excludeIds instanceof Set ? excludeIds : new Set(Array.isArray(excludeIds) ? excludeIds : []);
      if (excluded.size > 0) {
        candidates = candidates.filter((c) => c?.id && !excluded.has(c.id));
      }
    }
    if (candidates.length === 0) return null;

    const hasWorkspace = Boolean(normalizeWorkspacePath(workspace));
    const supportsCwd = candidates.some((c) => c.hasCwd);

    if (supportsCwd && hasWorkspace) {
      return candidates.find((c) => matchesWorkspace(c.cwd, workspace)) || null;
    }

    if (!supportsCwd && hasWorkspace && !allowUnscoped && currentSessionAlive) {
      // 无 cwd 元数据的客户端在原会话仍存活时不做被动热切换，防并发窗口误切
      return null;
    }

    return candidates[0] || null;
  }

  async _listCodex() {
    const codexMod = await this._loadBridgeModule('lib/providers/codex/desktop.mjs');
    const hostMod = await this._loadBridgeModule('lib/providers/codex/host.mjs');
    const localSocketMod = await this._loadBridgeModule('lib/local-socket.mjs');

    const hosts = hostMod.getCodexHosts?.() || [];
    const present = localSocketMod.localSocketPresence?.();
    const alive = hosts.find((h) => h?.pipePath && (!present || present(h.pipePath) !== false));
    if (!alive) return [];

    const rows = await codexMod.listCodexChats({
      pipePath: alive.pipePath,
      contextThreadId: alive.threadId,
      limit: 30,
    });
    return (rows || []).map((r) => ({
      id: r.thread_id,
      cwd: r.cwd || '',
      title: r.title || '',
      status: r.status || 'unknown',
      updatedAt: null,
      hasCwd: true,
    }));
  }

  async _listAntigravity() {
    const agMod = await this._loadBridgeModule('lib/providers/antigravity/host.mjs');
    const res = await agMod.listAntigravityConversations({ limit: 20 });
    const rows = res?.conversations || [];
    return rows.map((r) => ({
      id: r.conversation_id,
      cwd: '',
      title: r.title || '',
      status: r.status || 'unknown',
      updatedAt: r.updated_at || null,
      hasCwd: false,
    }));
  }

  async _listDsh(member) {
    if (!member?.wakeUrl || !member?.wakeTokenFile) return [];
    const wakeUrl = new URL(member.wakeUrl);
    if (wakeUrl.protocol !== 'http:' || wakeUrl.hostname !== '127.0.0.1' || !wakeUrl.port) {
      return [];
    }
    const token = (await readFile(member.wakeTokenFile, 'utf8')).trim();
    if (!/^[A-Za-z0-9_-]{32,}$/.test(token)) return [];

    const sessionsUrl = new URL('/sessions', wakeUrl);
    const resp = await fetch(sessionsUrl, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!resp.ok) return [];
    const data = await resp.json().catch(() => null);
    const items = Array.isArray(data?.sessions) ? data.sessions : [];

    return items
      .filter((s) => typeof s?.id === 'string' && s.id.trim())
      .sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0))
      .map((s) => ({
        id: s.id,
        cwd: s.cwd || '',
        title: s.title || '',
        status: s.status || 'unknown',
        updatedAt: s.updatedAt || null,
        hasCwd: true,
      }));
  }

  async _listClaude() {
    const claudeMod = await this._loadBridgeModule('lib/providers/claude/sessions.mjs');
    const sessions = claudeMod.discoverClaudeSessions?.() || [];
    return sessions.map((s) => ({
      id: s.sessionId,
      cwd: s.cwd || '',
      title: s.name || '',
      status: s.status || 'unknown',
      updatedAt: null,
      hasCwd: true,
    }));
  }
}
