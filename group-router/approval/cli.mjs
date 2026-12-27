import fs from 'node:fs';
import { prepare, approve, revoke, listPlans, authorize } from './grants.mjs';

const [action, value, app, session, ...files] = process.argv.slice(2);
try {
  switch (action) {
    case 'prepare': {
      const plan = prepare(JSON.parse(fs.readFileSync(value || 0, 'utf8').replace(/^\uFEFF/, '')));
      console.log(JSON.stringify(plan, null, 2));
      console.log(plan.thread ? '请在发起群的协作授权面板查看分工' : '请在原窗口回复：确认协作 ' + plan.id);
      break;
    }
    case 'approve':
      approve(value);
      console.log('原窗口确认已核实');
      break;
    case 'close':
      revoke(value);
      console.log('已关闭');
      break;
    case 'check':
      authorize(value, app, session, files);
      console.log('文件属于已批准范围');
      break;
    case 'list':
      console.log(JSON.stringify(listPlans(), null, 2));
      break;
    default:
      throw new Error('用法：prepare [清单文件] | approve 编号 | check 编号 端 会话 文件... | close 编号 | list');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
