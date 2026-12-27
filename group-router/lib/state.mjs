import fs from 'node:fs';
import path from 'node:path';

/**
 * 默认空状态结构：
 * - cursors: 每个 thread_id 对应的已处理最大 seq 游标
 * - deliveries: 按 dedupKey（threadId:seq:agent:sessionId）记录投递状态，防重复发送
 * - rounds: 按 roundId 记录每轮派单、必答成员、汇总官与收口状态
 */
export function createEmptyState() {
  return {
    version: 1,
    cursors: {},
    deliveries: {},
    rounds: {},
  };
}

/**
 * 构造投递去重键：同一线程、同一消息序号、同一目标成员及会话绑定只允许建单一次。
 */
export function buildDedupKey(threadId, seq, agentKey, sessionId) {
  return `${threadId}:${seq}:${agentKey}:${sessionId || 'unbound'}`;
}

/**
 * 持久化状态管理器：
 * 负责加载与同目录临时文件原子覆盖落盘，确保游标推进与轮次状态变更同一次持久化提交。
 */
export class StateStore {
  /**
   * @param {string} filePath 状态文件绝对路径
   */
  constructor(filePath) {
    this.filePath = path.resolve(filePath);
    this.state = this.load();
  }

  /**
   * 读取状态文件；不存在时返回空结构，损坏时显式抛出异常避免静默丢游标。
   */
  load() {
    if (!fs.existsSync(this.filePath)) {
      return createEmptyState();
    }
    const raw = fs.readFileSync(this.filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || typeof parsed.cursors !== 'object') {
      throw new Error(`状态文件结构无效，请检查: ${this.filePath}`);
    }
    return {
      version: parsed.version ?? 1,
      cursors: parsed.cursors ?? {},
      deliveries: parsed.deliveries ?? {},
      rounds: parsed.rounds ?? {},
    };
  }

  /**
   * 原子写盘：先写入同目录临时文件，再 rename 覆盖目标文件，防止中途崩溃产生半截 JSON。
   */
  save() {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }

  /**
   * 读取指定线程的已处理游标。
   */
  getCursor(threadId) {
    return Number(this.state.cursors[threadId] ?? 0);
  }

  /**
   * 推进指定线程的游标（仅向前推进，不倒退）。
   */
  advanceCursor(threadId, seq) {
    const current = this.getCursor(threadId);
    if (seq > current) {
      this.state.cursors[threadId] = seq;
    }
  }

  /**
   * 查询去重记录。
   */
  getDelivery(dedupKey) {
    return this.state.deliveries[dedupKey] ?? null;
  }

  /**
   * 写入或更新投递记录（状态流转：queued -> delivered | unknown | failed | unconnected）。
   */
  setDelivery(dedupKey, record) {
    this.state.deliveries[dedupKey] = {
      ...record,
      updatedAt: new Date().toISOString(),
    };
  }

  /**
   * 保存或更新一轮协同记录。
   */
  setRound(round) {
    this.state.rounds[round.roundId] = {
      ...round,
      updatedAt: new Date().toISOString(),
    };
  }

  /**
   * 获取某线程下所有尚未完全归档的活跃轮次（按创建时间升序）。
   */
  getActiveRounds(threadId) {
    return Object.values(this.state.rounds)
      .filter((r) => r.threadId === threadId && r.status !== 'closed')
      .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
  }
}
