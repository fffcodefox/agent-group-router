import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';

const directory = path.join(os.homedir(), '.agent-group-router', 'grants');
const lifetime = 30 * 60 * 1000;
const idPattern = /^[0-9a-f]{32}$/;
const sessionPattern = /^[a-z0-9_-]{8,100}$/i;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function file(id, suffix) {
  check(idPattern.test(id), '协作编号无效');
  return path.join(directory, id + '.' + suffix);
}

function key(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

// 逐级检查，拒绝链接、硬链接别名及 Windows 备用数据流。
export function target(root, input) {
  check(typeof input === 'string' && input.trim() && !/[\x00-\x1f]/.test(input), '文件名不合法');
  const full = path.resolve(root, input);
  const relative = path.relative(root, full);
  const parts = relative.split(path.sep);
  check(relative && !path.isAbsolute(relative) && parts[0] !== '..', '文件越出工作区');
  let current = root;
  for (const part of parts) {
    check(!/[:*?"<>|]|[. ]$/.test(part) && !/^\.git$/i.test(part), '不支持该文件名');
    current = path.join(current, part);
    const info = fs.lstatSync(current, { throwIfNoEntry: false });
    if (info) {
      check(!info.isSymbolicLink() && key(fs.realpathSync.native(current)) === key(current), '拒绝路径别名');
      if (current === full) check(info.isFile() && info.nlink === 1, '只能写普通文件');
    }
  }
  return key(full);
}

function validate(plan) {
  check(typeof plan.task === 'string' && plan.task.trim() && plan.task.length <= 300, '请列明任务');
  check(path.isAbsolute(plan.root) && key(fs.realpathSync.native(plan.root)) === key(plan.root)
    && fs.statSync(plan.root).isDirectory(), '工作目录已变化');
  check(plan.owner === 'codex' || plan.owner === 'gemini', '发起端无效');
  check(!plan.thread || sessionPattern.test(plan.thread), '群编号无效');
  check(Object.keys(plan.writers).sort().join(',') === 'codex,gemini', '请分别列出两端文件');
  const files = new Set();
  for (const writer of Object.values(plan.writers)) {
    check(sessionPattern.test(writer.session) && Array.isArray(writer.files) && writer.files.length, '接收会话或文件清单无效');
    for (const name of writer.files) {
      const full = target(plan.root, name);
      check(!files.has(full), '每个文件只能有一位写入者');
      files.add(full);
    }
  }
  return files;
}

function digest(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 32);
}

export function prepare({ task, root, owner, writers, thread = '' }) {
  check(typeof root === 'string' && path.isAbsolute(root), '必须提供绝对工作目录');
  const plan = { task, root: fs.realpathSync.native(root), owner, writers, thread,
    issued: Date.now(), salt: randomUUID() };
  validate(plan);
  const text = JSON.stringify(plan);
  const id = digest(text);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file(id, 'json'), text, { flag: 'wx', mode: 0o600 });
  return readPlan(id);
}

function readPlan(id) {
  const text = fs.readFileSync(file(id, 'json'), 'utf8');
  check(digest(text) === id, '分工已变更，需重新确认');
  const plan = JSON.parse(text);
  const expires = plan.issued + lifetime;
  check(Date.now() >= plan.issued && Date.now() < expires && !fs.existsSync(file(id, 'closed')), '分工已结束或过期');
  return { ...plan, id, expires, active: fs.existsSync(file(id, 'approved')) };
}

export function listPlans() {
  if (!fs.existsSync(directory)) return [];
  const plans = [];
  for (const name of fs.readdirSync(directory)) {
    if (!/^[0-9a-f]{32}\.json$/.test(name)) continue;
    try {
      plans.push(readPlan(name.slice(0, 32)));
    } catch {
      // 已关闭、过期或内容遭修改的授权不再可用。
    }
  }
  return plans;
}

function transcript(app, session) {
  check(sessionPattern.test(session), '会话编号无效');
  if (app === 'gemini') {
    return path.join(os.homedir(), '.gemini', 'antigravity', 'brain', session,
      '.system_generated', 'logs', 'transcript.jsonl');
  }
  const base = path.join(os.homedir(), '.codex', 'sessions');
  const paths = fs.readdirSync(base, { recursive: true }).filter(name => name.endsWith('-' + session + '.jsonl'));
  check(paths.length === 1, '未能唯一定位原窗口记录');
  return path.join(base, paths[0]);
}

export function events(app, session) {
  const rows = fs.readFileSync(transcript(app, session), 'utf8').trim().split(/\r?\n/);
  return rows.map(line => JSON.parse(line));
}

function privateConfirmation(plan) {
  const records = events(plan.owner, plan.writers[plan.owner].session);
  const answer = '确认协作 ' + plan.id;
  for (const row of records.reverse()) {
    if (plan.owner === 'codex' && row.type === 'response_item' && row.payload?.type === 'message'
      && row.payload.role === 'user') {
      const body = row.payload.content;
      return Date.parse(row.timestamp) >= plan.issued && body.length === 1 &&
        body[0].type === 'input_text' && body[0].text.trim() === answer;
    }
    if (plan.owner === 'gemini' && row.source === 'USER_EXPLICIT' && row.type === 'USER_INPUT') {
      const match = row.content.match(/^<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
      return Date.parse(row.created_at) >= plan.issued && match?.[1].trim() === answer;
    }
  }
  return false;
}

export function approve(id, thread = '') {
  const plan = readPlan(id);
  const files = validate(plan);
  check(!plan.active && plan.thread === thread, '授权来源不符或已批准');
  check(thread || privateConfirmation(plan), '未在原窗口找到对应的用户确认');
  const lock = path.join(directory, 'approve.lock');
  const handle = fs.openSync(lock, 'wx', 0o600);
  try {
    for (const other of listPlans().filter(item => item.active)) {
      const existing = validate(other);
      check(![...files].some(name => existing.has(name)), '其他任务正在写同一文件');
      check(!Object.keys(plan.writers).some(app => plan.writers[app].session === other.writers[app].session),
        '会话已有执行中的任务，请先结束它');
    }
    readPlan(id);
    fs.writeFileSync(file(id, 'approved'), String(Date.now()), { flag: 'wx', mode: 0o600 });
  } finally {
    fs.closeSync(handle);
    fs.unlinkSync(lock);
  }
}

export function revoke(id) {
  fs.writeFileSync(file(id, 'closed'), '', { flag: 'a', mode: 0o600 });
}

export function authorize(id, app, session, files) {
  const plan = readPlan(id);
  check(plan.active && plan.writers[app]?.session === session, '任务尚未批准或接收会话不符');
  validate(plan);
  const allowed = new Set(plan.writers[app].files.map(name => target(plan.root, name)));
  check(files.length && files.every(name => path.isAbsolute(name) && allowed.has(target(plan.root, name))),
    '写入范围与本次分工不符');
  return plan;
}
