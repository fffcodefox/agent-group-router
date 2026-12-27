import path from 'node:path';
import { authorize, listPlans, events } from './grants.mjs';

// 只接受客户端记录的最后一次交接，不在历史文本里搜索确认关键词。
function handoff(app, rows) {
  for (const row of rows.reverse()) {
    if (app === 'gemini') {
      if (row.type === 'USER_INPUT') return null;
      if (row.type !== 'SYSTEM_MESSAGE' || row.source !== 'SYSTEM') continue;
      const sender = row.content.match(/\[Message\] [^\n]*content=<cross-session-message from-kind="codex" from-id="([^"]+)"/);
      if (!sender) continue;
      return { from: sender[1], text: row.content, at: Date.parse(row.created_at) };
    }
    if (row.type !== 'response_item') continue;
    const item = row.payload;
    if (item?.role === 'user') return null;
    if (item?.type !== 'function_call_output' || item.namespace !== 'codex_app' ||
        item.name !== 'send_message_to_thread') continue;
    const sender = item.output.match(/^\s*<codex_delegation>[\s\S]*?<input>\[From Antigravity conversation "([^"]+)"; bridge message "/);
    if (!sender) return null;
    return { from: sender[1], text: item.output, at: Date.parse(row.timestamp) };
  }
  return null;
}

function patchFiles(text, cwd) {
  if (typeof text !== 'string' || !cwd || !text.trimStart().startsWith('*** Begin Patch')) return [];
  const targets = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('*** ')) continue;
    if (line === '*** Begin Patch' || line === '*** End Patch' || line === '*** End of File') continue;
    const match = line.match(/^\*\*\* (?:Update|Add) File: (.+)$/);
    if (!match) return [];
    targets.push(path.resolve(cwd, match[1].trim()));
  }
  return targets;
}

function geminiFiles(call) {
  const { name, args = {} } = call;
  if (name === 'call_mcp_tool') {
    const inner = args.Arguments ?? args.arguments;
    if (!inner || typeof inner !== 'object') return [];
    if ((args.ToolName ?? args.toolName) !== 'apply_edits') return [];
    return geminiFiles({ name: 'apply_edits', args: inner });
  }
  if (name === 'apply_edits') {
    const edits = typeof args.edits === 'string' ? JSON.parse(args.edits) : args.edits;
    return Array.isArray(edits) ? edits.map(edit => edit.path) : [];
  }
  if (!['write_file', 'write_to_file', 'edit_file', 'replace_file_content', 'multi_replace_file_content'].includes(name)) return [];
  return ['Path', 'path', 'TargetFile', 'filePath', 'file_path'].filter(k => k in args).map(k => args[k]);
}

export function checkWrite(app, session, files) {
  const active = listPlans().find(plan => plan.active && plan.writers[app].session === session);
  let incoming;
  try {
    incoming = handoff(app, events(app, session));
  } catch (error) {
    if (active) throw error;
    return false;
  }
  const marker = incoming?.text.match(/^\[collab:([a-f0-9]{32})\](?:\s|$)/m);
  if (marker) {
    if (!active || active.id !== marker[1] || active.owner === app ||
        active.writers[active.owner].session !== incoming.from ||
        !(incoming.at >= Math.floor(active.issued / 1000) * 1000)) {
      throw new Error('协作已失效或发起会话不匹配');
    }
  } else if (active?.owner !== app || incoming) {
    if (active || incoming) throw new Error('未收到本轮的有效协作授权');
    return false;
  }
  authorize(active.id, app, session, files());
  return true;
}

export function geminiDecision(payload) {
  const location = payload.transcriptPath || '';
  const match = location.match(/[\\/]brain[\\/]([a-z0-9_-]+)[\\/]\.system_generated[\\/]logs[\\/]transcript(?:_full)?\.jsonl$/i);
  const session = match?.[1] || payload.conversationId || payload.sessionId;
  if (!session) return null;
  try {
    if (checkWrite('gemini', session, () => geminiFiles(payload.toolCall))) return { decision: 'allow' };
  } catch (error) {
    return { decision: 'deny', reason: '协作写入检查失败：' + error.message };
  }
  return null;
}

export function codexDecision(payload) {
  const input = payload.tool_input;
  const patch = typeof input === 'string' ? input : input?.command ?? input?.patch ?? input?.input;
  try {
    checkWrite('codex', payload.session_id, () => patchFiles(patch, payload.cwd));
    return {};
  } catch (error) {
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
      permissionDecisionReason: '协作写入检查失败：' + error.message } };
  }
}
