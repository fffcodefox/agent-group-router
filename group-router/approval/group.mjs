import { randomUUID } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';

const pages = new Set(['http://127.0.0.1:39765', 'http://localhost:39765']);
const challenges = new Map();

// 群消息只用于讨论，授权需要从本机群页面预览并显式点击。
export async function handleApprovalRequest(req, res, url, { sendJson, readJsonBody, router }) {
  if (url.pathname !== '/api/collaboration') return false;
  const reply = (status, body) => {
    sendJson(req, res, status, body);
    return true;
  };
  const origin = req.headers.origin;
  if (!pages.has(origin) || req.headers['sec-fetch-mode'] !== 'cors') {
    return reply(403, { error: '仅接受本机群页面的操作' });
  }
  const thread = url.searchParams.get('thread');
  const config = router.config.threads?.[thread];
  if (!config?.members) return reply(404, { error: '未登记该群' });
  const { listPlans, approve, revoke } = await import('./grants.mjs');
  const plans = listPlans().filter(plan => plan.thread === thread);
  const key = origin + '/' + thread;
  if (req.method === 'GET') {
    const nonce = randomUUID();
    challenges.set(key, { nonce, expires: Date.now() + 120000, ids: plans.map(p => p.id) });
    return reply(200, { plans, nonce });
  }
  if (req.method !== 'POST') return reply(405, { error: '请求方法无效' });
  const { id, nonce, action } = await readJsonBody(req);
  const challenge = challenges.get(key);
  const plan = plans.find(p => p.id === id);
  if (!plan || !challenge || challenge.expires <= Date.now() ||
      challenge.nonce !== nonce || !challenge.ids.includes(id)) {
    return reply(409, { error: '授权预览已变更，请刷新后重试' });
  }
  challenges.delete(key);
  try {
    if (action === 'revoke') {
      revoke(id);
    } else if (action === 'approve') {
      const root = config.autoSwitch?.workspace || config.workspace;
      if (!root || path.relative(fs.realpathSync.native(root), plan.root) !== '') {
        return reply(409, { error: '分工与群工作目录不一致' });
      }
      if (config.members[plan.owner]?.sessionId !== plan.writers[plan.owner]?.session) {
        return reply(409, { error: '发起窗口已变化，请重新分工' });
      }
      approve(id, thread);
    } else {
      return reply(400, { error: '未知操作' });
    }
    return reply(200, { ok: true });
  } catch (error) {
    return reply(409, { error: error.message });
  }
}
