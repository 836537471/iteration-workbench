#!/usr/bin/env node
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  WHISTLE_HOST,
  WHISTLE_PORT,
  WHISTLE_RULE_NAME,
  applyQingzhouLane,
  createWhistleClient,
  defaultQingzhouLanePath,
  disableQingzhouLane,
  readQingzhouLaneSummary,
} from '../lib/qingzhou-lane.mjs';

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const lanePath = defaultQingzhouLanePath(rootDir);

async function main() {
  const [cmd = 'status', ...rest] = process.argv.slice(2);
  const whistle = createWhistleClient();

  if (cmd === 'status') {
    const local = readQingzhouLaneSummary(lanePath);
    let live = null;
    try {
      await whistle.ensureRunning();
      live = await whistle.readStatus();
    } catch {
      live = { running: false, selected: false, baggage: '' };
    }
    const active = live.running ? live.selected : local.enabled;
    const baggage = (live.running && live.baggage) ? live.baggage : local.baggage;
    console.log(`规则名: ${WHISTLE_RULE_NAME}`);
    console.log(`是否开启: ${active ? '已开启' : '已关闭'}`);
    if (local.iteration) console.log(`统一迭代: ${local.iteration}（${local.serviceCount} 个默认前后端服务）`);
    console.log(`当前 baggage: ${baggage || '(空)'}`);
    console.log(`控制台: http://${WHISTLE_HOST}:${WHISTLE_PORT}/#rules`);
    return;
  }

  if (cmd === 'set') {
    const raw = rest.join(' ').trim();
    if (!raw) {
      console.error('用法: node scripts/qingzhou-lane.mjs set "i20261221" 或 "服务名.命名空间=小写迭代标识"');
      process.exit(1);
    }
    const summary = await applyQingzhouLane(lanePath, raw, { whistle });
    if (summary.mode === 'iteration') {
      console.log(`已开启轻舟测试泳道：${summary.iteration}（自动覆盖 ${summary.serviceCount} 个核心前后端服务，仅 *.ali-test / *.ali-dev 生效）`);
    } else {
      console.log(`已开启轻舟测试泳道（自定义 ${summary.serviceCount} 项，仅 *.ali-test / *.ali-dev 生效）`);
    }
    console.log(`baggage: ${summary.baggage}`);
    return;
  }

  if (cmd === 'off') {
    await disableQingzhouLane(lanePath, { whistle });
    console.log('已关闭轻舟测试泳道（不再拦截和注入 baggage）');
    return;
  }

  console.error('支持命令: status | set <i20261221|baggage> | off');
  process.exit(1);
}

main().catch((err) => {
  console.error('执行失败:', err.message);
  process.exit(1);
});
