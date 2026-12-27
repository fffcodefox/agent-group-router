import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * 后台唤醒适配层：
 * 统一封装各客户端后台投递，未接入端保留明确状态。
 * 约定：
 * 1. dryRun=true 时仅记录日志，不触达任何真实桌面端。
 * 2. unconnected 端严格拒绝自动投递，绝不回退到抢焦点模拟键鼠。
 * 3. 网络或通道不确定性异常标记为 unknown，避免上层盲目重发。
 */
export class DeliveryAdapters {
  /**
   * @param {object} options
   * @param {string} options.bridgeRoot 本机 multi-agent-bridge 源码根目录
   * @param {boolean} [options.dryRun=false] 是否开启演练模式
   * @param {object} [options.logger=console] 日志器
   */
  constructor({ bridgeRoot, dryRun = false, logger = console } = {}) {
    this.bridgeRoot = bridgeRoot ? path.resolve(bridgeRoot) : '';
    this.dryRun = Boolean(dryRun);
    this.logger = logger;
    this._codexMod = null;
    this._codexHostMod = null;
    this._localSocketMod = null;
    this._antigravityMod = null;
    this._claudeMod = null;
  }

  /**
   * 按需加载 multi-agent-bridge 内部模块，避免启动时强依赖所有客户端。
   */
  async _loadBridgeModule(relPath) {
    if (!this.bridgeRoot) {
      throw new Error('未配置 bridgeRoot，无法加载 multi-agent-bridge 模块');
    }
    const fullPath = path.join(this.bridgeRoot, relPath);
    return import(pathToFileURL(fullPath).href);
  }

  /**
   * 向指定成员投递唤醒信号。
   * @param {object} params
   * @param {string} params.agentKey 成员标识（codex / gemini / dsh）
   * @param {object} params.member 成员配置（transport / sessionId / contextThreadId）
   * @param {string} params.text 极简唤醒文本（含 round_id / task_id / seq / 动作）
   * @param {string} params.messageId 幂等追踪 ID
   * @returns {Promise<{status: 'delivered'|'dry_run'|'unconnected'|'unknown'|'failed', detail?: string}>}
   */
  async deliver({ agentKey, member, text, messageId }) {
    if (!member || member.transport === 'unconnected' || !member.sessionId) {
      return {
        status: 'unconnected',
        detail: `${agentKey} 尚未接入受支持的桌面后台唤醒通道（或未绑定 sessionId）`,
      };
    }

    if (this.dryRun) {
      this.logger.log(`[DRY-RUN] -> ${agentKey} (${member.transport}:${member.sessionId})\n${text}\n`);
      return { status: 'dry_run', detail: '演练模式未实际投递' };
    }

    try {
      if (member.transport === 'codex-bridge') {
        return await this._deliverCodex({ member, text, messageId });
      }
      if (member.transport === 'antigravity-bridge') {
        return await this._deliverAntigravity({ member, text });
      }
      if (member.transport === 'dsh-desktop') {
        return await this._deliverDsh({ member, text, messageId });
      }
      if (member.transport === 'claude-bridge') {
        return await this._deliverClaude({ member, text });
      }
      return {
        status: 'unconnected',
        detail: `不支持的传输类型: ${member.transport}`,
      };
    } catch (err) {
      // 若底层标记 deliveryUnknown，明确返回 unknown，严禁上层盲目重发
      if (err?.deliveryUnknown === true) {
        return { status: 'unknown', detail: err.message || '投递结果不明，需人工核查回执' };
      }
      return { status: 'failed', detail: err?.message || String(err) };
    }
  }

  /**
   * 复用 multi-agent-bridge 投递给本地 Codex Desktop 会话。
   * 优先使用配置显式指定的 pipePath，否则从 codex-host.json 注册表自动发现存活管道。
   */
  async _deliverCodex({ member, text, messageId }) {
    if (!this._codexMod) {
      this._codexMod = await this._loadBridgeModule('lib/providers/codex/desktop.mjs');
    }
    if (!this._codexHostMod) {
      this._codexHostMod = await this._loadBridgeModule('lib/providers/codex/host.mjs');
    }
    if (!this._localSocketMod) {
      this._localSocketMod = await this._loadBridgeModule('lib/local-socket.mjs');
    }

    let pipePath = member.pipePath || null;
    let contextThreadId = member.contextThreadId || null;

    if (!pipePath) {
      const hosts = this._codexHostMod.getCodexHosts?.() || [];
      const present = this._localSocketMod.localSocketPresence?.();
      const alive = hosts.find((h) => h?.pipePath && (!present || present(h.pipePath) !== false));
      if (alive) {
        pipePath = alive.pipePath;
        contextThreadId = contextThreadId || alive.threadId;
      }
    }

    if (!pipePath) {
      return { status: 'failed', detail: '未在 codex-host.json 中发现存活的本地 Codex Desktop 通信管道' };
    }
    contextThreadId = contextThreadId || member.sessionId;
    await this._codexMod.sendToCodex({
      pipePath,
      contextThreadId,
      threadId: member.sessionId,
      message: text,
      callId: messageId,
    });
    return { status: 'delivered', detail: '已通过 Codex Desktop 管道投递' };
  }

  /**
   * 复用 multi-agent-bridge 投递给本地 Antigravity App 会话。
   */
  async _deliverAntigravity({ member, text }) {
    if (!this._antigravityMod) {
      this._antigravityMod = await this._loadBridgeModule('lib/providers/antigravity/host.mjs');
    }
    await this._antigravityMod.sendToAntigravity({
      conversationId: member.sessionId,
      title: 'Group Router 群聊唤醒',
      text,
    });
    return { status: 'delivered', detail: '已通过 Antigravity Bridge Host 投递' };
  }

  /**
   * 通过 DSH 桌面宿主的回环入口投递，只认可目标会话的明确接纳回执。
   */
  async _deliverDsh({ member, text, messageId }) {
    const url = new URL(member.wakeUrl);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port ||
        url.username || url.password || url.search || url.hash) {
      return { status: 'failed', detail: 'DSH 唤醒地址必须是带显式端口的本机回环 HTTP 地址' };
    }

    const token = (await readFile(member.wakeTokenFile, 'utf8')).trim();
    if (!/^[A-Za-z0-9_-]{32,}$/.test(token)) {
      return { status: 'failed', detail: 'DSH 唤醒凭据文件无效' };
    }

    const sessionId = member.sessionId;
    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, messageId, text }),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      if (error?.cause?.code === 'ECONNREFUSED') {
        return { status: 'failed', detail: 'DSH 桌面后台唤醒服务未监听' };
      }
      return { status: 'unknown', detail: '未收到 DSH 桌面宿主回执，需核对原会话' };
    }

    if (!response.ok) {
      return {
        status: response.status >= 500 ? 'unknown' : 'failed',
        detail: `DSH 桌面宿主返回 HTTP ${response.status}`,
      };
    }

    const receipt = await response.json().catch(() => null);
    if (receipt?.accepted === false) {
      return { status: 'failed', detail: 'DSH 桌面宿主明确拒绝了投递' };
    }
    if (receipt?.accepted !== true || receipt.sessionId !== sessionId || receipt.messageId !== messageId) {
      return { status: 'unknown', detail: 'DSH 桌面宿主回执与目标会话或消息不匹配' };
    }
    return { status: 'delivered', detail: 'DSH 原桌面会话已接纳唤醒通知' };
  }

  /**
   * 复用 multi-agent-bridge 投递给本地 Claude Desktop / Claude Code 存活会话。
   * 通过 ~/.claude/sessions/<pid>.json 与进程创建身份核验，向指定 sessionId 写入跨会话通知。
   */
  async _deliverClaude({ member, text }) {
    if (!this._claudeMod) {
      this._claudeMod = await this._loadBridgeModule('lib/providers/claude/sessions.mjs');
    }
    const sessions = this._claudeMod.discoverClaudeSessions?.() || [];
    const target = sessions.find((s) => s.sessionId === member.sessionId);
    if (!target) {
      return { status: 'failed', detail: `未发现存活的 Claude 会话: ${member.sessionId}` };
    }
    const endpoint = await this._claudeMod.resolveClaudeSession(member.sessionId);
    await this._claudeMod.sendToClaude({
      ...endpoint,
      message: text,
      senderName: 'Group Router',
    });
    return { status: 'delivered', detail: '已通过 Claude 本地会话管道投递' };
  }
}
