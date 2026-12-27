import http from 'node:http';
import { describeBinding, routeModeOf } from './discovery.mjs';
import { handleApprovalRequest } from '../approval/group.mjs';

const ALLOWED_ORIGINS = new Set([
  'http://127.0.0.1:39765',
  'http://localhost:39765',
]);

const ALLOWED_AGENTS = new Set(['codex', 'gemini', 'dsh', 'claude']);
const MAX_BODY_BYTES = 64 * 1024;

/**
 * 桌面版成员元数据（供 AgentChatBus 前端弹窗展示）。
 */
export const DESKTOP_AGENT_CATALOG = Object.freeze([
  { key: 'codex', value: 'desktop:codex', label: 'Codex Desktop（桌面版）', transport: 'codex-bridge' },
  { key: 'gemini', value: 'desktop:gemini', label: 'Gemini / Antigravity（桌面版）', transport: 'antigravity-bridge' },
  { key: 'dsh', value: 'desktop:dsh', label: 'DSH NEXT（桌面版）', transport: 'dsh-desktop' },
  { key: 'claude', value: 'desktop:claude', label: 'Claude Desktop（桌面版）', transport: 'claude-bridge' },
]);

/**
 * 写入 JSON 响应，仅对本机 AgentChatBus 网页来源放行 CORS。
 */
function sendJson(req, res, statusCode, payload) {
  const origin = String(req.headers.origin || '');
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  };
  if (ALLOWED_ORIGINS.has(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type';
    headers.Vary = 'Origin';
  }
  res.writeHead(statusCode, headers);
  res.end(JSON.stringify(payload));
}

/**
 * 受限读取 JSON 请求体（上限 64 KB）。
 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('请求体超过 64 KB 上限'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(Object.assign(new Error('JSON 格式无效'), { statusCode: 400 }));
      }
    });
    req.on('error', (err) => reject(err));
  });
}

/**
 * 启动仅监听 127.0.0.1 的 Group Router 本地管理 API，
 * 供 AgentChatBus 网页端「添加代理」弹窗动态登记新群并接入桌面版成员。
 */
export function startControlApi({ router, port = 39766, logger = console, bindingKey }) {
  const server = http.createServer(async (req, res) => {
    try {
      const origin = String(req.headers.origin || '');
      if (req.method === 'OPTIONS') {
        if (origin && !ALLOWED_ORIGINS.has(origin)) {
          res.writeHead(403);
          res.end();
          return;
        }
        sendJson(req, res, 200, { ok: true });
        return;
      }

      const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);

      if (await handleApprovalRequest(req, res, url, { sendJson, readJsonBody, router })) return;
      if (req.method === 'POST' && url.pathname === '/api/cli-binding') {
        if (origin || !bindingKey || req.headers['x-binding-key'] !== bindingKey) {
          sendJson(req, res, 403, { ok: false, error: '仅接受当前路由器的本机绑定命令' });
          return;
        }
        await router.bindSession(await readJsonBody(req));
        sendJson(req, res, 200, { ok: true });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/health') {
        sendJson(req, res, 200, { ok: true, service: 'group-router-control', port });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/desktop-agents') {
        const threadId = String(url.searchParams.get('threadId') || '').trim();
        const threadCfg = threadId ? router.config.threads?.[threadId] : null;
        const attached = threadCfg ? Object.keys(threadCfg.members || {}) : [];
        const routeMode = routeModeOf(threadCfg);
        const bindings = {};
        for (const [key, member] of Object.entries(threadCfg?.members || {})) {
          bindings[key] = describeBinding(threadCfg, member);
        }
        // 汇总常用目录列表，供前端必填下拉快选
        const wsSet = new Set([
          router.config.defaultWorkspace || './workspace',
          './demo-project',
          './workspace',
          './test-project',
        ]);
        for (const t of Object.values(router.config.threads || {})) {
          const w = t?.autoSwitch?.workspace;
          if (typeof w === 'string' && w.trim()) wsSet.add(w.trim());
        }
        sendJson(req, res, 200, {
          ok: true,
          agents: DESKTOP_AGENT_CATALOG,
          threadId: threadId || null,
          attached,
          routeMode,
          bindings,
          recentWorkspaces: [...wsSet],
          defaultWorkspace: threadCfg?.autoSwitch?.workspace || router.config.defaultWorkspace || './workspace',
          autoAttachNewThreads: Boolean(router.config.autoAttachNewThreads),
          defaultDesktopMembers: Array.isArray(router.config.defaultDesktopMembers)
            ? router.config.defaultDesktopMembers
            : [],
        });
        return;
      }

      const routeModeMatch = /^\/api\/threads\/([^/]+)\/route-mode$/.exec(url.pathname);
      if (req.method === 'POST' && routeModeMatch) {
        const threadId = decodeURIComponent(routeModeMatch[1]).trim();
        if (!threadId) {
          sendJson(req, res, 400, { ok: false, error: 'threadId 不能为空' });
          return;
        }
        const body = await readJsonBody(req);
        const result = await router.setThreadRouteMode({
          threadId,
          routeMode: body.routeMode,
          workspace: body.workspace,
          topic: typeof body.topic === 'string' ? body.topic.trim() : '',
          taskId: typeof body.taskId === 'string' ? body.taskId.trim() : '',
          members: Array.isArray(body.members) ? body.members : null,
        });
        sendJson(req, res, 200, result);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/defaults/desktop-members') {
        const body = await readJsonBody(req);
        if (body.members !== undefined && !Array.isArray(body.members)) {
          sendJson(req, res, 400, { ok: false, error: 'members 必须为数组' });
          return;
        }
        const result = await router.setDefaultDesktopConfig({
          enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
          members: body.members,
          workspace: body.workspace,
        });
        sendJson(req, res, 200, result);
        return;
      }

      const detachMatch = /^\/api\/threads\/([^/]+)\/detach-desktop$/.exec(url.pathname);
      if (req.method === 'POST' && detachMatch) {
        const threadId = decodeURIComponent(detachMatch[1]).trim();
        if (!threadId) {
          sendJson(req, res, 400, { ok: false, error: 'threadId 不能为空' });
          return;
        }
        const body = await readJsonBody(req);
        const rawAgent = String(body.agentKey || '').trim().toLowerCase().replace(/^desktop:/, '');
        if (!ALLOWED_AGENTS.has(rawAgent)) {
          sendJson(req, res, 400, { ok: false, error: `不支持的桌面端成员: ${rawAgent || '(空)'}` });
          return;
        }
        const result = await router.detachDesktopMember({ threadId, agentKey: rawAgent });
        sendJson(req, res, 200, result);
        return;
      }

      const attachMatch = /^\/api\/threads\/([^/]+)\/attach-desktop$/.exec(url.pathname);
      if (req.method === 'POST' && attachMatch) {
        const threadId = decodeURIComponent(attachMatch[1]).trim();
        if (!threadId) {
          sendJson(req, res, 400, { ok: false, error: 'threadId 不能为空' });
          return;
        }
        const body = await readJsonBody(req);
        const rawAgent = String(body.agentKey || '').trim().toLowerCase().replace(/^desktop:/, '');
        if (!ALLOWED_AGENTS.has(rawAgent)) {
          sendJson(req, res, 400, { ok: false, error: `不支持的桌面端成员: ${rawAgent || '(空)'}` });
          return;
        }
        const workspace = typeof body.workspace === 'string' && body.workspace.trim()
          ? body.workspace.trim()
          : './workspace';
        const topic = typeof body.topic === 'string' ? body.topic.trim() : '';
        const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : '';
        const wakeNow = body.wakeNow !== false;

        const result = await router.attachDesktopMember({
          threadId,
          agentKey: rawAgent,
          workspace,
          taskId,
          topic,
          wakeNow,
        });
        sendJson(req, res, 200, result);
        return;
      }

      sendJson(req, res, 404, { ok: false, error: 'not_found' });
    } catch (err) {
      const status = err?.statusCode || 500;
      logger.error(`[control-api] ${req.method} ${req.url} 失败:`, err?.message || err);
      sendJson(req, res, status, { ok: false, error: err?.message || String(err) });
    }
  });

  server.on('error', (err) => {
    logger.warn(`[control-api] 端口 ${port} 监听失败（不影响主路由）: ${err?.message || err}`);
  });

  server.listen(port, '127.0.0.1', () => {
    logger.log(`Group Router 本地管理 API 已监听 http://127.0.0.1:${port}`);
  });

  return server;
}

