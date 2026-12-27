import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-'));
test.mock.method(os, 'homedir', () => root);
const { prepare, approve, revoke, authorize } = await import('../approval/grants.mjs');
const { geminiDecision, codexDecision } = await import('../approval/guard.mjs');
const { handleApprovalRequest } = await import('../approval/group.mjs');
const codex = 'codex-test-session';
const gemini = 'gemini-test-session';
const codexLog = path.join(root, '.codex', 'sessions', 'rollout-' + codex + '.jsonl');
const geminiLog = path.join(root, '.gemini', 'antigravity', 'brain', gemini, '.system_generated', 'logs', 'transcript.jsonl');
const fileA = path.join(root, 'a.txt');
const fileB = path.join(root, 'b.txt');
const plan = { owner: 'codex', task: '分工测试', root,
  writers: { codex: { session: codex, files: ['a.txt'] }, gemini: { session: gemini, files: ['b.txt'] } } };

function log(file, event) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(event) + '\n');
}
function confirm(id) {
  log(codexLog, { timestamp: new Date().toISOString(), type: 'response_item',
    payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '确认协作 ' + id }] } });
}
function deliver(id, sender = codex) {
  log(geminiLog, { type: 'SYSTEM_MESSAGE', source: 'SYSTEM', created_at: new Date().toISOString(),
    content: '[Message] sender=system content=<cross-session-message from-kind="codex" from-id="' + sender + '">\n[collab:' + id + '] 执行本轮分工' });
}
function request(file) {
  return { transcriptPath: geminiLog, toolCall: { name: 'write_file', args: { TargetFile: file } } };
}

test('私聊无总线，核实原窗口确认、接收端、文件分工和撤销', () => {
  const { id } = prepare(plan);
  confirm('过期编号');
  assert.throws(() => approve(id));
  confirm(id);
  approve(id);
  const other = prepare(plan);
  confirm(other.id);
  assert.throws(() => approve(other.id), /其他任务/);
  deliver(id, 'unrelated-session');
  assert.equal(geminiDecision(request(fileB)).decision, 'deny');
  deliver(id);
  assert.equal(geminiDecision(request(fileB)).decision, 'allow');
  assert.equal(geminiDecision(request(fileA)).decision, 'deny');
  assert.equal(geminiDecision({ transcriptPath: geminiLog, toolCall: { name: 'apply_edits',
    args: { edits: [{ path: fileB }, { path: fileA }] } } }).decision, 'deny');
  const patch = file => codexDecision({ session_id: codex, cwd: root,
    tool_input: { command: '*** Begin Patch\n*** Add File: ' + file + '\n+x\n*** End Patch' } });
  assert.deepEqual(patch('a.txt'), {});
  assert.equal(patch('b.txt').hookSpecificOutput.permissionDecision, 'deny');
  assert.throws(() => authorize(id, 'gemini', 'different', [fileB]));
  assert.equal(authorize(id, 'gemini', gemini, [fileB]).id, id);
  revoke(id);
  assert.equal(geminiDecision(request(fileB)).decision, 'deny');
  log(geminiLog, { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '普通私聊' });
  assert.equal(geminiDecision(request(fileB)), null);
});

test('拒绝文件重叠、目录穿越、到期和篡改', t => {
  const collision = structuredClone(plan);
  collision.writers.gemini.files = ['./a.txt'];
  assert.throws(() => prepare(collision));
  collision.writers.gemini.files = ['../b.txt'];
  assert.throws(() => prepare(collision));
  const { id, expires } = prepare(plan);
  confirm(id);
  approve(id);
  const now = t.mock.method(Date, 'now', () => expires);
  assert.throws(() => authorize(id, 'gemini', gemini, [fileB]));
  now.mock.restore();
  fs.appendFileSync(path.join(root, '.agent-group-router', 'grants', id + '.json'), ' ');
  assert.throws(() => authorize(id, 'gemini', gemini, [fileB]));
});

test('群审批只允许当前群页面确认当前清单，拒绝重放和错误目录', async () => {
  const thread = 'thread-test';
  const { id } = prepare({ ...plan, thread });
  assert.throws(() => approve(id));
  const config = { autoSwitch: { workspace: root }, members: { codex: { sessionId: codex } } };
  async function call(body, origin = 'http://127.0.0.1:39765') {
    const req = { method: body ? 'POST' : 'GET', headers: { origin, 'sec-fetch-mode': 'cors' } };
    const url = new URL('http://localhost/api/collaboration?thread=' + thread);
    const result = {};
    await handleApprovalRequest(req, result, url, { router: { config: { threads: { [thread]: config } } },
      readJsonBody: async () => body, sendJson: (_, res, status, data) => Object.assign(res, { status, data }) });
    return result;
  }
  assert.equal((await call(null, 'https://example.org')).status, 403);
  const answer = async action => ({ id, action, nonce: (await call()).data.nonce });
  config.autoSwitch.workspace = os.tmpdir();
  assert.equal((await call(await answer('approve'))).status, 409);
  config.autoSwitch.workspace = root;
  const body = await answer('approve');
  assert.equal((await call(body)).status, 200);
  assert.equal((await call(body)).status, 409);
  assert.equal((await call(await answer('revoke'))).status, 200);
  assert.throws(() => authorize(id, 'gemini', gemini, [fileB]));
});

test('Gemini 发起时只接受用户本人确认，Codex 需匹配桥接来源', () => {
  const { id } = prepare({ ...plan, owner: 'gemini' });
  const content = '<USER_REQUEST>\n确认协作 ' + id + '\n</USER_REQUEST>';
  log(geminiLog, { type: 'USER_INPUT', source: 'MODEL', created_at: new Date().toISOString(), content });
  assert.throws(() => approve(id));
  log(geminiLog, { type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: new Date().toISOString(), content });
  approve(id);
  const output = '<codex_delegation>\n<input>[From Antigravity conversation "' + gemini +
    '"; bridge message "sample"]\n\n[collab:' + id + ']';
  log(codexLog, { type: 'response_item', timestamp: new Date().toISOString(),
    payload: { type: 'function_call_output', name: 'send_message_to_thread', namespace: 'codex_app', output } });
  const payload = { session_id: codex, cwd: root,
    tool_input: { command: '*** Begin Patch\n*** Update File: a.txt\n@@\n-a\n+b\n*** End Patch' } };
  assert.deepEqual(codexDecision(payload), {});
  revoke(id);
  assert.equal(codexDecision(payload).hookSpecificOutput.permissionDecision, 'deny');
});

test.after(() => {
  if (path.dirname(root) === os.tmpdir() && path.basename(root).startsWith('collab-')) {
    fs.rmSync(root, { recursive: true });
  }
});
