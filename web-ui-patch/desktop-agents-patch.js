/* AgentChatBus 前端增强补丁：
 * 1. 「添加代理」弹窗中支持「桌面版（Desktop Agents）+ CLI」双选接入；
 * 2. 群聊顶部挂载「桌面成员快捷管理」条，一键勾选接入/取消移除，并支持「新群默认自动接入」。
 */
(() => {
  'use strict';

  if (window.__acbDesktopAgentsPatchLoaded) return;
  window.__acbDesktopAgentsPatchLoaded = true;

  const CONTROL_API = 'http://127.0.0.1:39766';
  const OPTGROUP_ID = 'acb-desktop-agents-optgroup';
  const PANEL_ID = 'acb-desktop-agent-panel';
  const WORKSPACE_INPUT_ID = 'acb-desktop-agent-workspace';
  const STATUS_ID = 'acb-desktop-agent-status';
  const QUICKBAR_ID = 'acb-desktop-quickbar';
  const CREATE_HINT_ID = 'acb-create-thread-desktop-hint';
  const CREATE_ROUTE_BOX_ID = 'acb-create-route-mode-box';
  const CREATE_ROUTE_SELECT_ID = 'acb-create-route-mode';
  const CREATE_ROUTE_ERR_ID = 'acb-create-route-error';
  const WS_DATALIST_ID = 'acb-recent-workspaces-datalist';
  const DEFAULT_WORKSPACE = './workspace';
  const DEFAULT_WORKSPACE_WIN = '.\\workspace';

  const ROUTE_MODE_OPTIONS = [
    { value: 'current', label: '当前会话（锁定当前活跃窗口，不漂移）', shortLabel: '当前会话' },
    { value: 'workspace', label: '指定目录（严格按目录匹配，防串台）', shortLabel: '指定目录' },
    { value: 'new', label: '开启新对话（隔离旧会话，仅绑新窗口）', shortLabel: '开启新对话' },
  ];

  const DESKTOP_OPTIONS = [
    { key: 'codex', value: 'desktop:codex', label: 'Codex Desktop（桌面版）', shortLabel: 'Codex', chatAgentId: '00000000-0000-0000-0000-000000000001', emoji: '🏺' },
    { key: 'gemini', value: 'desktop:gemini', label: 'Gemini / Antigravity（桌面版）', shortLabel: 'Gemini', chatAgentId: '00000000-0000-0000-0000-000000000002', emoji: '🌲' },
    { key: 'dsh', value: 'desktop:dsh', label: 'DSH NEXT（桌面版）', shortLabel: 'DSH', chatAgentId: '00000000-0000-0000-0000-000000000003', emoji: '🗺️' },
    { key: 'claude', value: 'desktop:claude', label: 'Claude Desktop（桌面版）', shortLabel: 'Claude', chatAgentId: '00000000-0000-0000-0000-000000000004', emoji: '🏺' },
  ];

  const DESKTOP_BY_KEY = Object.fromEntries(DESKTOP_OPTIONS.map((o) => [o.key, o]));
  const rawFetch = window.fetch.bind(window);
  let cachedGlobalAgents = [];
  let cachedGlobalAgentsAt = 0;

  /**
   * 获取全局已注册 Agent 列表缓存（用于补齐固定桌面身份的完整字段）。
   */
  async function getGlobalAgentsCached() {
    if (cachedGlobalAgents.length > 0 && Date.now() - cachedGlobalAgentsAt < 30_000) {
      return cachedGlobalAgents;
    }
    try {
      const res = await rawFetch('/api/agents');
      if (res.ok) {
        const list = await res.json();
        if (Array.isArray(list)) {
          cachedGlobalAgents = list;
          cachedGlobalAgentsAt = Date.now();
        }
      }
    } catch {}
    return cachedGlobalAgents;
  }

  /**
   * 轻量包装 window.fetch：仅拦截 GET /api/threads/<tid>/agents，
   * 将 Group Router 已为该群登记的桌面端固定身份合并进返回列表，
   * 使新建群聊的左下角底栏头像与输入框 @ 补全菜单立刻可用。
   */
  if (typeof window.fetch === 'function' && !window.__acbDesktopFetchPatched) {
    window.__acbDesktopFetchPatched = true;
    window.fetch = async (input, init) => {
      const response = await rawFetch(input, init);
      try {
        const method = String(init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
        const urlStr = typeof input === 'string' ? input : (input instanceof Request ? input.url : '');

        const match = method === 'GET' ? /\/api\/threads\/([^/?#]+)\/agents(?:$|\?)/.exec(urlStr) : null;
        if (!match || !response.ok) return response;

        const threadId = decodeURIComponent(match[1]);
        const [origAgents, ctrlRes, globalAgents] = await Promise.all([
          response.clone().json().catch(() => null),
          rawFetch(`${CONTROL_API}/api/desktop-agents?threadId=${encodeURIComponent(threadId)}`)
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null),
          getGlobalAgentsCached(),
        ]);

        if (!Array.isArray(origAgents) || !ctrlRes || ctrlRes.ok !== true) {
          return response;
        }

        const attachedKeys = Array.isArray(ctrlRes.attached) ? ctrlRes.attached : [];
        if (attachedKeys.length === 0) return response;

        const merged = origAgents.slice();
        const seenIds = new Set(merged.map((a) => String(a?.id ?? a?.agent_id ?? '').trim()).filter(Boolean));
        const globalById = new Map(globalAgents.map((a) => [String(a?.id ?? a?.agent_id ?? '').trim(), a]));

        for (const key of attachedKeys) {
          const meta = DESKTOP_BY_KEY[key];
          if (!meta || seenIds.has(meta.chatAgentId)) continue;
          const full = globalById.get(meta.chatAgentId);
          merged.push(
            full
              ? { ...full, is_online: full.is_online ?? null }
              : {
                  id: meta.chatAgentId,
                  name: `${meta.shortLabel} Desktop`,
                  display_name: meta.shortLabel,
                  emoji: meta.emoji,
                  is_online: null,
                },
          );
          seenIds.add(meta.chatAgentId);
        }

        const headers = new Headers(response.headers);
        headers.set('content-type', 'application/json; charset=utf-8');
        headers.delete('content-length');
        return new Response(JSON.stringify(merged), {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      } catch {
        return response;
      }
    };
  }

  function triggerAgentsBarRefresh() {
    try {
      if (typeof window.AcbAgents?.refreshStatusBar === 'function') {
        window.AcbAgents.refreshStatusBar();
      } else if (typeof window.loadAgents === 'function') {
        window.loadAgents();
      }
    } catch {}
  }

  const quickState = {
    threadId: '',
    attached: new Set(),
    routeMode: 'workspace',
    bindings: {},
    recentWorkspaces: [DEFAULT_WORKSPACE, './demo-project', './workspace', './test-project'],
    autoAttachNewThreads: true,
    defaultDesktopMembers: ['codex', 'gemini', 'dsh', 'claude'],
    defaultWorkspace: DEFAULT_WORKSPACE,
    loading: false,
    online: true,
    createModalOpen: false,
  };

  let lastWsDatalistSig = '';

  /**
   * 同步页面上的常用目录 datalist，供建群弹窗与顶部快捷栏下拉快选。
   * 仅在元素缺失或列表内容真正变化时更新 DOM，严禁在 MutationObserver 循环中无条件重写。
   */
  function syncWorkspaceDatalist() {
    let dl = document.getElementById(WS_DATALIST_ID);
    const list = Array.isArray(quickState.recentWorkspaces) ? quickState.recentWorkspaces : [];
    const sig = list.join('\n');
    if (dl && sig === lastWsDatalistSig) return;
    if (!dl) {
      if (!document.body) return;
      dl = document.createElement('datalist');
      dl.id = WS_DATALIST_ID;
      document.body.appendChild(dl);
    }
    lastWsDatalistSig = sig;
    dl.innerHTML = '';
    for (const ws of list) {
      const opt = document.createElement('option');
      opt.value = ws;
      dl.appendChild(opt);
    }
  }

  function isDesktopValue(val) {
    return typeof val === 'string' && val.startsWith('desktop:');
  }

  function getActiveThreadId() {
    if (window.currentThreadId) return String(window.currentThreadId).trim();
    const m = /thread=([a-zA-Z0-9-]+)/.exec(String(window.location.hash || ''));
    return m ? m[1] : '';
  }

  /* ======================== 一、群聊顶部「桌面成员快捷管理」条 ======================== */

  function setQuickStatus(text, isError = false) {
    const el = document.getElementById(`${QUICKBAR_ID}-msg`);
    if (!el) return;
    el.style.color = isError ? '#f87171' : '#93c5fd';
    el.textContent = text || '';
  }

  function renderQuickbarState() {
    const bar = document.getElementById(QUICKBAR_ID);
    if (!bar) return;

    for (const item of DESKTOP_OPTIONS) {
      const btn = bar.querySelector(`button[data-agent="${item.key}"]`);
      if (!btn) continue;
      const active = quickState.attached.has(item.key);
      const manual = active && quickState.bindings[item.key]?.needsManualBind;
      btn.textContent = manual ? item.shortLabel + ' 待手动绑定' : `${active ? '✓ ' : '+ '}${item.shortLabel}`;
      btn.style.background = active ? 'rgba(34,197,94,0.22)' : 'rgba(148,163,184,0.12)';
      btn.style.borderColor = active ? 'rgba(34,197,94,0.65)' : 'rgba(148,163,184,0.35)';
      btn.style.color = active ? '#bbf7d0' : '#cbd5e1';
      btn.title = active
        ? `点击停止本群 @ 唤醒 ${item.label}（保留历史与全局身份）`
        : `点击将 ${item.label} 静默接入当前群聊`;
    }

    const autoCheck = bar.querySelector(`#${QUICKBAR_ID}-auto`);
    if (autoCheck) {
      autoCheck.checked = Boolean(quickState.autoAttachNewThreads);
    }

    const draft = routeSaves.get(getActiveThreadId())?.payload;
    const mode = draft?.routeMode || quickState.routeMode;
    const modeSelect = bar.querySelector(`#${QUICKBAR_ID}-mode`);
    if (modeSelect && document.activeElement !== modeSelect) {
      modeSelect.value = mode;
    }
    const wsInput = bar.querySelector(`#${QUICKBAR_ID}-ws`);
    if (wsInput && document.activeElement !== wsInput) {
      wsInput.value = draft?.workspace ?? quickState.defaultWorkspace;
      wsInput.style.display = (mode === 'current') ? 'none' : 'inline-block';
    }
  }

  // 每个群独立保存失败状态，切换群后不会覆盖其他群的目录或重试目标。
  const routeSaves = new Map();
  let refreshVersion = 0;

  async function routeRequest(path, options) {
    let response;
    try {
      response = await rawFetch(CONTROL_API + path, { ...options, signal: AbortSignal.timeout(15000) });
    } catch (error) {
      throw new Error(error.name === 'TimeoutError' ? '控制端口 39766 超时' : '无法连接控制端口 39766');
    }
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${data?.error || response.statusText}`.trim());
    }
    if (data?.ok !== true) throw new Error(data?.error || '控制端返回无效结果');
    return data;
  }

  async function readRoute(threadId) {
    const data = await routeRequest(`/api/desktop-agents?threadId=${encodeURIComponent(threadId)}`);
    if (data.threadId !== threadId) throw new Error('回读的群与当前群不一致');
    return data;
  }

  function renderRouteStatus() {
    const threadId = getActiveThreadId();
    const state = routeSaves.get(threadId);
    const status = document.getElementById(`${QUICKBAR_ID}-route-status`);
    const retry = document.getElementById(`${QUICKBAR_ID}-retry`);
    if (!status || !retry) return;
    if (state) setQuickStatus('');
    status.textContent = state?.message || '';
    status.style.color = state?.pending ? '#93c5fd' : '#f87171';
    retry.hidden = !state || state.pending;
    retry.textContent = state?.saved ? '重试回读' : '重试保存';
    const apply = document.getElementById(`${QUICKBAR_ID}-apply`);
    apply.disabled = Boolean(state?.pending);
  }

  async function saveRoute(threadId, payload, saved = false) {
    if (routeSaves.get(threadId)?.pending) return;
    const state = { payload, saved, pending: true, message: '正在核对路由设置…' };
    routeSaves.set(threadId, state);
    renderRouteStatus();
    try {
      if (!saved) {
        await routeRequest(`/api/threads/${encodeURIComponent(threadId)}/route-mode`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        // 写入已确认后仅重试读取，避免再次执行“开启新对话”而排除刚绑定的窗口。
        state.saved = true;
      }
      const data = await readRoute(threadId);
      if (data.routeMode !== payload.routeMode ||
          (payload.routeMode !== 'current' && data.defaultWorkspace !== payload.workspace)) {
        state.saved = false;
        throw new Error('回读的模式或目录与提交值不同');
      }
      routeSaves.delete(threadId);
      if (threadId === getActiveThreadId()) {
        refreshVersion++;
        updateQuickbar(data);
        setQuickStatus(payload.routeMode === 'new' ? '已保存，等待同目录的新会话' : '路由已保存');
      }
    } catch (error) {
      state.pending = false;
      state.message = `${state.saved ? '路由已提交，回读失败' : '路由保存失败'}：${error.message}`;
    } finally {
      renderRouteStatus();
    }
  }

  function updateQuickbar(data) {
    quickState.threadId = data.threadId;
    quickState.online = true;
    quickState.attached = new Set(Array.isArray(data.attached) ? data.attached : []);
    quickState.routeMode = data.routeMode || 'workspace';
    quickState.bindings = data.bindings || {};
    if (Array.isArray(data.recentWorkspaces) && data.recentWorkspaces.length > 0) {
      quickState.recentWorkspaces = data.recentWorkspaces;
      syncWorkspaceDatalist();
    }
    quickState.autoAttachNewThreads = Boolean(data.autoAttachNewThreads);
    quickState.defaultDesktopMembers = Array.isArray(data.defaultDesktopMembers) ? data.defaultDesktopMembers : [];
    quickState.defaultWorkspace = data.defaultWorkspace || DEFAULT_WORKSPACE;
    renderQuickbarState();
    setQuickStatus('');
    triggerAgentsBarRefresh();
  }

  async function refreshQuickbar(threadId, { allowRetry = true } = {}) {
    if (!threadId) return;
    const version = ++refreshVersion;
    if (quickState.threadId !== threadId) {
      quickState.threadId = threadId;
      quickState.attached.clear();
      quickState.bindings = {};
      quickState.routeMode = 'workspace';
      quickState.defaultWorkspace = '';
      renderQuickbarState();
    }
    setQuickStatus('');
    renderRouteStatus();
    try {
      const data = await readRoute(threadId);
      if (version !== refreshVersion || getActiveThreadId() !== threadId) return;
      updateQuickbar(data);

      // 新建群刚切入时 Router 可能仍在 1 秒防抖窗口内，自动延迟 1.5 秒补刷一次
      if (allowRetry && quickState.attached.size === 0 && quickState.autoAttachNewThreads) {
        setTimeout(() => {
          if (getActiveThreadId() === threadId) {
            refreshQuickbar(threadId, { allowRetry: false });
          }
        }, 1500);
      }
    } catch (error) {
      if (version !== refreshVersion || getActiveThreadId() !== threadId) return;
      quickState.online = false;
      if (!routeSaves.has(threadId)) setQuickStatus(error.message, true);
    }
  }

  async function toggleDesktopMember(agentKey) {
    const threadId = getActiveThreadId();
    if (!threadId || quickState.loading) return;
    quickState.loading = true;
    const isAttached = quickState.attached.has(agentKey);
    setQuickStatus(isAttached ? `正在移除 ${agentKey}...` : `正在接入 ${agentKey}...`);

    try {
      const endpoint = isAttached ? 'detach-desktop' : 'attach-desktop';
      const topic = String(document.getElementById('thread-title')?.textContent || '').trim();
      const resp = await rawFetch(`${CONTROL_API}/api/threads/${encodeURIComponent(threadId)}/${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          isAttached
            ? { agentKey }
            : { agentKey, workspace: quickState.defaultWorkspace || DEFAULT_WORKSPACE, topic, wakeNow: false },
        ),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data.ok !== true) throw new Error(data.error || `HTTP ${resp.status}`);
      if (threadId !== getActiveThreadId()) return;

      if (isAttached) {
        quickState.attached.delete(agentKey);
        delete quickState.bindings[agentKey];
        setQuickStatus(`已从本群移除 ${agentKey}（后续 @ 不再唤醒）`);
      } else {
        quickState.attached.add(agentKey);
        quickState.bindings[agentKey] = data;
        if (data.needsManualBind) {
          setQuickStatus('已登记，需手动绑定目标会话');
        } else {
          setQuickStatus(data.sessionId ? '已绑定活跃会话' : '正在等待工作区会话');
        }
      }
      renderQuickbarState();
      triggerAgentsBarRefresh();
    } catch (err) {
      setQuickStatus(`操作失败：${err?.message || err}`, true);
    } finally {
      quickState.loading = false;
    }
  }

  async function saveDefaultTemplate({ enabledOverride } = {}) {
    if (quickState.loading) return;
    quickState.loading = true;
    const enabled = typeof enabledOverride === 'boolean'
      ? enabledOverride
      : Boolean(document.getElementById(`${QUICKBAR_ID}-auto`)?.checked);
    const members = [...quickState.attached];
    try {
      const resp = await fetch(`${CONTROL_API}/api/defaults/desktop-members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled,
          ...(typeof enabledOverride === 'boolean' ? {} : { members }),
        }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data.ok !== true) throw new Error(data.error || `HTTP ${resp.status}`);
      quickState.autoAttachNewThreads = Boolean(data.autoAttachNewThreads);
      quickState.defaultDesktopMembers = Array.isArray(data.defaultDesktopMembers) ? data.defaultDesktopMembers : [];
      renderQuickbarState();
      setQuickStatus(
        typeof enabledOverride === 'boolean'
          ? (enabled ? '已开启新群自动接入默认成员' : '已关闭新群自动接入')
          : `已存为新群默认成员：${quickState.defaultDesktopMembers.join(', ') || '(无)'}`,
      );
    } catch (err) {
      setQuickStatus(`保存默认失败：${err?.message || err}`, true);
    } finally {
      quickState.loading = false;
    }
  }

  /**
   * 从群聊顶部快捷栏直接切换当前线程的路由模式（current / workspace / new）。
   */
  async function applyQuickRouteMode() {
    const threadId = getActiveThreadId();
    if (!threadId || quickState.loading) return;
    const modeSelect = document.getElementById(`${QUICKBAR_ID}-mode`);
    const wsInput = document.getElementById(`${QUICKBAR_ID}-ws`);
    const routeMode = String(modeSelect?.value || '').trim();
    const workspace = String(wsInput?.value || '').trim();

    if (!['current', 'workspace', 'new'].includes(routeMode)) {
      setQuickStatus('请选择有效的路由模式', true);
      return;
    }
    if ((routeMode === 'workspace' || routeMode === 'new') && !workspace) {
      setQuickStatus('指定目录 / 开启新对话模式下，目标目录不能为空', true);
      wsInput?.focus();
      return;
    }

    const topic = String(document.getElementById('thread-title')?.textContent || '').trim();
    await saveRoute(threadId, { routeMode, workspace, topic });
  }

  function ensureQuickbar() {
    const header = document.getElementById('thread-header');
    if (!header || !header.parentElement) return;
    let bar = document.getElementById(QUICKBAR_ID);
    if (!bar) {
      bar = document.createElement('div');
      bar.id = QUICKBAR_ID;
      bar.style.cssText = [
        'display:flex',
        'flex-wrap:wrap',
        'align-items:center',
        'gap:6px',
        'padding:6px 14px',
        'border-bottom:1px solid rgba(148,163,184,0.16)',
        'background:rgba(15,23,42,0.35)',
        'font-size:12px',
      ].join(';');

      const title = document.createElement('span');
      title.textContent = '桌面成员:';
      title.style.cssText = 'opacity:0.78;margin-right:2px;font-weight:500;';
      bar.appendChild(title);

      for (const item of DESKTOP_OPTIONS) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.dataset.agent = item.key;
        btn.style.cssText = [
          'cursor:pointer',
          'padding:2px 9px',
          'border-radius:999px',
          'border:1px solid rgba(148,163,184,0.35)',
          'background:rgba(148,163,184,0.12)',
          'color:#cbd5e1',
          'font-size:11px',
          'line-height:1.5',
          'transition:all 0.15s ease',
        ].join(';');
        btn.addEventListener('click', () => toggleDesktopMember(item.key));
        bar.appendChild(btn);
      }

      const sep = document.createElement('span');
      sep.textContent = '|';
      sep.style.cssText = 'opacity:0.35;margin:0 2px;';
      bar.appendChild(sep);

      // 路由模式实时切换下拉框 + 目录输入 + 应用按钮
      const modeLabel = document.createElement('span');
      modeLabel.textContent = '路由:';
      modeLabel.style.cssText = 'opacity:0.78;font-weight:500;';
      bar.appendChild(modeLabel);

      const modeSelect = document.createElement('select');
      modeSelect.id = `${QUICKBAR_ID}-mode`;
      modeSelect.style.cssText = [
        'padding:2px 6px',
        'border-radius:6px',
        'border:1px solid rgba(148,163,184,0.4)',
        'background:rgba(15,23,42,0.8)',
        'color:#e2e8f0',
        'font-size:11px',
      ].join(';');
      for (const optDef of ROUTE_MODE_OPTIONS) {
        const opt = document.createElement('option');
        opt.value = optDef.value;
        opt.textContent = optDef.shortLabel;
        modeSelect.appendChild(opt);
      }
      modeSelect.addEventListener('change', () => {
        const wsEl = document.getElementById(`${QUICKBAR_ID}-ws`);
        if (wsEl) wsEl.style.display = modeSelect.value === 'current' ? 'none' : 'inline-block';
      });
      bar.appendChild(modeSelect);

      const wsEl = document.createElement('input');
      wsEl.type = 'text';
      wsEl.id = `${QUICKBAR_ID}-ws`;
      wsEl.setAttribute('list', WS_DATALIST_ID);
      wsEl.placeholder = '必填目标目录，如 ./demo-project';
      wsEl.style.cssText = [
        'width:170px',
        'padding:2px 6px',
        'border-radius:6px',
        'border:1px solid rgba(148,163,184,0.35)',
        'background:rgba(15,23,42,0.75)',
        'color:#e2e8f0',
        'font-size:11px',
      ].join(';');
      bar.appendChild(wsEl);

      const applyModeBtn = document.createElement('button');
      applyModeBtn.type = 'button';
      applyModeBtn.id = QUICKBAR_ID + '-apply';
      applyModeBtn.textContent = '应用';
      applyModeBtn.style.cssText = [
        'cursor:pointer',
        'padding:2px 8px',
        'border-radius:6px',
        'border:1px solid rgba(52,211,153,0.5)',
        'background:rgba(16,185,129,0.2)',
        'color:#a7f3d0',
        'font-size:11px',
      ].join(';');
      applyModeBtn.addEventListener('click', () => applyQuickRouteMode());
      bar.appendChild(applyModeBtn);

      const sep2 = document.createElement('span');
      sep2.textContent = '|';
      sep2.style.cssText = 'opacity:0.35;margin:0 2px;';
      bar.appendChild(sep2);

      const autoLabel = document.createElement('label');
      autoLabel.style.cssText = 'display:inline-flex;align-items:center;gap:4px;cursor:pointer;opacity:0.88;';
      const autoCheck = document.createElement('input');
      autoCheck.type = 'checkbox';
      autoCheck.id = `${QUICKBAR_ID}-auto`;
      autoCheck.addEventListener('change', () => saveDefaultTemplate({ enabledOverride: autoCheck.checked }));
      autoLabel.appendChild(autoCheck);
      autoLabel.appendChild(document.createTextNode('新群自动接入'));
      bar.appendChild(autoLabel);

      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.textContent = '存为新群默认';
      saveBtn.style.cssText = [
        'cursor:pointer',
        'padding:2px 8px',
        'border-radius:6px',
        'border:1px solid rgba(96,165,250,0.45)',
        'background:rgba(37,99,235,0.2)',
        'color:#bfdbfe',
        'font-size:11px',
      ].join(';');
      saveBtn.addEventListener('click', () => saveDefaultTemplate());
      bar.appendChild(saveBtn);

      const msg = document.createElement('span');
      msg.id = `${QUICKBAR_ID}-msg`;
      msg.style.cssText = 'margin-left:6px;font-size:11px;';
      bar.appendChild(msg);

      const routeStatus = document.createElement('span');
      routeStatus.id = QUICKBAR_ID + '-route-status';
      routeStatus.setAttribute('role', 'status');
      bar.appendChild(routeStatus);
      const retry = document.createElement('button');
      retry.id = QUICKBAR_ID + '-retry';
      retry.type = 'button';
      retry.hidden = true;
      retry.addEventListener('click', () => {
        const threadId = getActiveThreadId();
        const state = routeSaves.get(threadId);
        if (state) void saveRoute(threadId, state.payload, state.saved);
      });
      bar.appendChild(retry);

      header.insertAdjacentElement('afterend', bar);
      renderQuickbarState();
    }

    const activeTid = getActiveThreadId();
    bar.style.display = activeTid ? 'flex' : 'none';
    if (activeTid && activeTid !== quickState.threadId) {
      refreshQuickbar(activeTid);
    }
  }

  /* ======================== 二、「添加代理」弹窗桌面版 + CLI 双选 ======================== */

  function ensureDesktopOptgroup(selectEl) {
    if (!selectEl) return;
    if (selectEl.querySelector(`#${OPTGROUP_ID}`)) return;

    const group = document.createElement('optgroup');
    group.id = OPTGROUP_ID;
    group.label = '桌面版（Desktop Agents）';
    for (const item of DESKTOP_OPTIONS) {
      const opt = document.createElement('option');
      opt.value = item.value;
      opt.textContent = item.label;
      group.appendChild(opt);
    }
    selectEl.insertBefore(group, selectEl.firstChild);
  }

  function ensureDesktopPanel(selectEl) {
    let panel = document.getElementById(PANEL_ID);
    if (panel) return panel;

    const host = selectEl.closest('#agent-modal-panel-manual') || selectEl.parentElement;
    if (!host) return null;

    panel = document.createElement('div');
    panel.id = PANEL_ID;
    panel.style.cssText = [
      'display:none',
      'margin:10px 0 12px 0',
      'padding:10px 12px',
      'border:1px solid rgba(59,130,246,0.45)',
      'border-radius:8px',
      'background:rgba(30,58,138,0.18)',
      'font-size:12px',
      'line-height:1.5',
    ].join(';');

    panel.innerHTML = `
      <div style="font-weight:600;margin-bottom:6px;color:#93c5fd;">桌面版接入模式（不启动 CLI 命令行）</div>
      <div style="margin-bottom:8px;opacity:0.9;">
        将自动把当前群聊线程登记到本机 <code>Group Router</code>，按工作区自动绑定该桌面端活跃会话并立即发送后台唤醒通知。
      </div>
      <label for="${WORKSPACE_INPUT_ID}" style="display:block;margin-bottom:4px;font-weight:500;">目标工作区路径（防串台过滤）：</label>
      <input id="${WORKSPACE_INPUT_ID}" type="text" value="${DEFAULT_WORKSPACE}"
        style="width:100%;box-sizing:border-box;padding:6px 8px;border-radius:6px;border:1px solid rgba(148,163,184,0.35);background:rgba(15,23,42,0.7);color:inherit;font-size:12px;" />
      <div id="${STATUS_ID}" style="margin-top:8px;min-height:16px;"></div>
    `;

    const adapterRow = selectEl.closest('.form-row, .modal-row, .field-group') || selectEl.parentElement;
    if (adapterRow && adapterRow.parentElement) {
      adapterRow.parentElement.insertBefore(panel, adapterRow.nextSibling);
    } else {
      host.prepend(panel);
    }
    return panel;
  }

  function setModalStatus(text, isError = false) {
    const el = document.getElementById(STATUS_ID);
    if (!el) return;
    el.style.color = isError ? '#f87171' : '#86efac';
    el.textContent = text;
  }

  function syncDesktopPanelVisibility(selectEl) {
    const panel = ensureDesktopPanel(selectEl);
    if (!panel) return;
    const desktopSelected = isDesktopValue(selectEl.value);
    panel.style.display = desktopSelected ? 'block' : 'none';
    if (!desktopSelected) {
      setModalStatus('');
    }
  }

  function bindSubmitInterceptor() {
    const submitBtn = document.getElementById('btn-add-agent-submit');
    if (!submitBtn || submitBtn.dataset.acbDesktopBound === '1') return;
    submitBtn.dataset.acbDesktopBound = '1';

    submitBtn.addEventListener('click', async (ev) => {
      const selectEl = document.getElementById('agent-modal-adapter');
      if (!selectEl || !isDesktopValue(selectEl.value)) {
        return;
      }

      ev.preventDefault();
      ev.stopImmediatePropagation();

      const threadId = getActiveThreadId();
      if (!threadId) {
        setModalStatus('未检测到当前群聊线程 ID，请先进入一个群聊再添加。', true);
        return;
      }

      const workspace = String(document.getElementById(WORKSPACE_INPUT_ID)?.value || '').trim() || DEFAULT_WORKSPACE;
      const topic = String(document.getElementById('thread-title')?.textContent || '').trim();
      const agentKey = selectEl.value.slice('desktop:'.length);

      submitBtn.disabled = true;
      setModalStatus(`正在将 ${agentKey} 桌面版接入本群...`);

      try {
        const resp = await fetch(`${CONTROL_API}/api/threads/${encodeURIComponent(threadId)}/attach-desktop`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agentKey, workspace, topic, wakeNow: true }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || data.ok !== true) {
          throw new Error(data.error || `HTTP ${resp.status}`);
        }

        if (threadId !== getActiveThreadId()) return;
        quickState.attached.add(agentKey);
        quickState.bindings[agentKey] = data;
        renderQuickbarState();
        triggerAgentsBarRefresh();

        const deliveryStatus = data.delivery?.status || 'none';
        if (data.needsManualBind) {
          setModalStatus('已登记，需手动绑定目标会话。');
        } else if (data.sessionId && deliveryStatus === 'delivered') {
          setModalStatus(`已热登记并唤醒 ${agentKey} 桌面版（会话 ${data.sessionId.slice(0, 8)}…），正在加入本群。`);
        } else if (data.sessionId) {
          setModalStatus(`已登记并绑定 ${agentKey}（${data.sessionId.slice(0, 8)}…），唤醒状态：${data.delivery?.detail || deliveryStatus}。`);
        } else {
          setModalStatus(`已登记 ${agentKey} 到本群；当前未检测到工作区 ${workspace} 的活跃会话，打开对应工作区窗口后将自动切换生效。`);
        }

        setTimeout(() => {
          const closeBtn = document.querySelector('#modal-add-agent .modal-close, #btn-add-agent-cancel');
          if (closeBtn) closeBtn.click();
        }, 1200);
      } catch (err) {
        const msg = String(err?.message || err);
        const hint = /Failed to fetch|NetworkError/i.test(msg)
          ? '无法连接 Group Router 控制端口 (127.0.0.1:39766)，请重启一次桌面「多Agent群聊控制台」。'
          : `接入失败：${msg}`;
        setModalStatus(hint, true);
      } finally {
        submitBtn.disabled = false;
      }
    }, true);
  }

  // 两个建群按钮和标题框回车共用此入口。只包装本次提交的 API，避免并发建群互相串用目录。
  function bindCreateRoute() {
    const modals = window.AcbModals;
    if (!modals?.submitThreadModal || modals.acbRouteBound) return;
    const submit = modals.submitThreadModal;
    modals.acbRouteBound = true;
    modals.submitThreadModal = async function (deps) {
      syncCreateThreadModalDefaults();
      const selector = document.getElementById(CREATE_ROUTE_SELECT_ID);
      const error = document.getElementById(CREATE_ROUTE_ERR_ID);
      const wsInput = document.getElementById('modal-workspace');
      const routeMode = selector?.value;
      const workspace = String(wsInput?.value || '').trim();
      if (!ROUTE_MODE_OPTIONS.some((item) => item.value === routeMode)) {
        if (error) error.textContent = '请先选择路由模式。';
        selector?.focus();
        return;
      }
      if (routeMode !== 'current' && !workspace) {
        if (error) error.textContent = '请填写目标工作目录。';
        wsInput?.focus();
        return;
      }
      if (error) error.textContent = '';
      const api = async (path, options) => {
        const result = await deps.api(path, options);
        if (path === '/api/threads' && options?.method === 'POST' && result?.id) {
          void saveRoute(result.id, { routeMode, workspace, topic: result.topic || '' });
        }
        return result;
      };
      return submit.call(this, { ...deps, api });
    };
  }

  function syncCreateThreadModalDefaults() {
    const wsInput = document.getElementById('modal-workspace');
    const threadOnlyRadio = document.querySelector('input[name="thread-launch-mode"][value="thread_only"]');
    const modalRoot = wsInput?.closest('.modal-overlay, .modal-backdrop, #modal-create-thread, #create-thread-modal') || wsInput?.closest('[role="dialog"]');
    const isVisible = Boolean(
      wsInput &&
      threadOnlyRadio &&
      wsInput.offsetParent !== null &&
      (!modalRoot || getComputedStyle(modalRoot).display !== 'none'),
    );

    if (!isVisible) {
      quickState.createModalOpen = false;
      return;
    }

    syncWorkspaceDatalist();
    wsInput.setAttribute('list', WS_DATALIST_ID);

    // 注入必填「路由模式」下拉框（幂等）
    if (!document.getElementById(CREATE_ROUTE_BOX_ID)) {
      const box = document.createElement('div');
      box.id = CREATE_ROUTE_BOX_ID;
      box.style.cssText = [
        'margin:10px 0',
        'padding:10px 12px',
        'border-radius:8px',
        'border:1px solid rgba(59,130,246,0.5)',
        'background:rgba(30,58,138,0.18)',
        'font-size:12px',
      ].join(';');
      box.innerHTML = `
        <label for="${CREATE_ROUTE_SELECT_ID}" style="display:block;font-weight:600;margin-bottom:6px;color:#93c5fd;">
          AI 协同路由模式 <span style="color:#f87171;">* (必填)</span>
        </label>
        <select id="${CREATE_ROUTE_SELECT_ID}" required
          style="width:100%;box-sizing:border-box;padding:6px 8px;border-radius:6px;border:1px solid rgba(148,163,184,0.45);background:rgba(15,23,42,0.85);color:#f1f5f9;font-size:12px;">
          <option value="">-- 请选择路由模式（必填）--</option>
          ${ROUTE_MODE_OPTIONS.map((o) => `<option value="${o.value}">${o.label}</option>`).join('')}
        </select>
        <div id="${CREATE_ROUTE_ERR_ID}" style="margin-top:6px;min-height:14px;color:#f87171;font-size:11px;"></div>
      `;
      const wsRow = wsInput.closest('.form-row, .modal-row, .field-group, .form-group') || wsInput.parentElement;
      if (wsRow && wsRow.parentElement) {
        wsRow.parentElement.insertBefore(box, wsRow);
      } else {
        wsInput.insertAdjacentElement('beforebegin', box);
      }

      const sel = document.getElementById(CREATE_ROUTE_SELECT_ID);
      sel?.addEventListener('change', () => {
        const errEl = document.getElementById(CREATE_ROUTE_ERR_ID);
        if (errEl) errEl.textContent = '';
      });
    }

    // 仅在弹窗由隐藏变为显示的那一次重置默认状态，之后完全尊重用户手动选择
    if (!quickState.createModalOpen) {
      quickState.createModalOpen = true;
      const sel = document.getElementById(CREATE_ROUTE_SELECT_ID);
      if (sel) sel.value = '';
      const errEl = document.getElementById(CREATE_ROUTE_ERR_ID);
      if (errEl) errEl.textContent = '';

      if (!threadOnlyRadio.checked) {
        threadOnlyRadio.checked = true;
        threadOnlyRadio.dispatchEvent(new Event('change', { bubbles: true }));
        window.AcbModals?.syncThreadLaunchUi?.();
      }
      const curWs = String(wsInput.value || '').trim();
      if (!curWs || /AgentChatBus-pilot\\release-.*\\extension\\resources/i.test(curWs)) {
        wsInput.value = DEFAULT_WORKSPACE_WIN;
        wsInput.dispatchEvent(new Event('input', { bubbles: true }));
      }
      const wsDesc = document.getElementById('modal-workspace-desc');
      if (wsDesc && !document.getElementById(CREATE_HINT_ID)) {
        const hint = document.createElement('div');
        hint.id = CREATE_HINT_ID;
        hint.style.cssText = 'margin-top:6px;padding:6px 10px;border-radius:6px;border:1px solid rgba(34,197,94,0.4);background:rgba(20,83,45,0.22);color:#bbf7d0;font-size:12px;';
        hint.textContent = '已启用「AI 协同路由模式」必填控制：创建主题前请先在上方下拉框选择「当前会话 / 指定目录 / 开启新对话」，防止跨项目串台。';
        wsDesc.insertAdjacentElement('afterend', hint);
      }
    }
  }

  function wireAll() {
    bindCreateRoute();
    ensureQuickbar();
    syncCreateThreadModalDefaults();

    const selectEl = document.getElementById('agent-modal-adapter');
    if (!selectEl) return;

    ensureDesktopOptgroup(selectEl);
    ensureDesktopPanel(selectEl);
    syncDesktopPanelVisibility(selectEl);
    bindSubmitInterceptor();

    if (selectEl.dataset.acbDesktopWired !== '1') {
      selectEl.dataset.acbDesktopWired = '1';
      selectEl.addEventListener('change', () => syncDesktopPanelVisibility(selectEl));

      const selectObserver = new MutationObserver(() => {
        ensureDesktopOptgroup(selectEl);
        syncDesktopPanelVisibility(selectEl);
      });
      selectObserver.observe(selectEl, { childList: true });
    }
  }

  let wireScheduled = false;
  let isWiring = false;

  /**
   * 使用 requestAnimationFrame 节流并加防重入锁，彻底避免 MutationObserver 死循环。
   */
  function scheduleWireAll() {
    if (wireScheduled || isWiring) return;
    wireScheduled = true;
    requestAnimationFrame(() => {
      wireScheduled = false;
      isWiring = true;
      try {
        wireAll();
      } finally {
        isWiring = false;
      }
    });
  }

  window.addEventListener('hashchange', () => {
    const tid = getActiveThreadId();
    if (tid) refreshQuickbar(tid);
  });

  const bodyObserver = new MutationObserver(() => {
    if (!isWiring) scheduleWireAll();
  });
  if (document.body) {
    bodyObserver.observe(document.body, { childList: true, subtree: true });
    scheduleWireAll();
  } else {
    document.addEventListener('DOMContentLoaded', () => {
      bodyObserver.observe(document.body, { childList: true, subtree: true });
      scheduleWireAll();
    });
  }

  import('/static/desktop-agents-ui/approval-ui.mjs')
    .then(({ mountApprovals }) => mountApprovals(getActiveThreadId, CONTROL_API))
    .catch(error => console.warn('协作授权面板加载失败', error));
})();

