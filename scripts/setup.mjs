#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { stdin as input, stdout as output } from 'node:process';
import { join, resolve } from 'node:path';
import { DEFAULT_WORKSPACE_ROOT, PROFILE_PATH, WORKBENCH_ROOT, getProfile, saveProfile } from '../lib/profile.mjs';
import { CLIENT_IDS, isClientId, probeClients } from '../lib/client-providers.mjs';
import { resolveLarkCliBin } from '../lib/release-doc.mjs';
import { probeOcrRuntime } from '../lib/code-review.mjs';
import { execOptionsForBinary, isWindows } from '../lib/platform.mjs';
import { Store } from '../lib/store.mjs';

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    if (eq > 0) {
      flags[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return flags;
}

function checkBinary(cmd, args = ['--version']) {
  try {
    const out = execFileSync(cmd, args, execOptionsForBinary(cmd, { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'pipe'] })).trim();
    return { ok: true, detail: out.split('\n')[0].slice(0, 80) };
  } catch {
    return { ok: false, detail: '未检测到' };
  }
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  const current = getProfile();
  const clients = probeClients();
  const detectedPreferred = clients.find((c) => c.id === 'qoder' && c.installed)?.id
    || clients.find((c) => c.installed)?.id
    || 'qoder';

  const nonInteractive = flags['non-interactive'] === true || flags.yes === true || !input.isTTY;
  let owner = typeof flags.owner === 'string' ? flags.owner.trim() : current.owner;
  let ownerId = typeof flags['owner-id'] === 'string' ? flags['owner-id'].trim() : current.ownerId;
  let department = typeof flags.department === 'string' ? flags.department.trim() : current.department;
  let workspaceRoot = typeof flags.workspace === 'string' ? resolve(flags.workspace) : (current.workspaceRoot || DEFAULT_WORKSPACE_ROOT);
  let defaultClient = typeof flags.client === 'string' && isClientId(flags.client)
    ? flags.client
    : (current.defaultClient || detectedPreferred);
  let feishuArchiveRootToken = typeof flags['feishu-folder'] === 'string'
    ? flags['feishu-folder'].trim()
    : (current.feishuArchiveRootToken || '');

  console.log('\n=== 迭代工作台（Iteration Workbench）初始化向导 ===\n');
  console.log(`工作台目录：${WORKBENCH_ROOT}`);
  console.log(`Node.js：${process.version}（要求 >= 22.13）`);
  for (const c of clients) {
    console.log(`客户端 [${c.name}]：${c.installed ? '已安装' : '未安装'} · ${c.detail}`);
  }
  const larkBin = resolveLarkCliBin();
  const larkCheck = checkBinary(larkBin, ['--version']);
  const ocrRuntime = probeOcrRuntime();
  console.log(`lark-cli（飞书发版文档）：${larkCheck.ok ? `${larkBin} (${larkCheck.detail})` : '未检测到（可选，如需自动生成飞书发版文档请安装并登录）'}`);
  console.log(`ocr（第 7 步委托审查）：${ocrRuntime.installed ? `${ocrRuntime.ocrPath}（Qoder 技能${ocrRuntime.qoderSkillInstalled ? '已就绪' : '待同步'}）` : '未检测到（可选，npm install -g @alibaba-group/open-code-review）'}`);
  if (!isWindows()) {
    const swiftCheck = checkBinary('xcrun', ['swiftc', '--version']);
    console.log(`Swift 编译器（原生菜单栏）：${swiftCheck.ok ? swiftCheck.detail : '未检测到（请安装 Xcode Command Line Tools：xcode-select --install）'}\n`);
  } else {
    console.log('运行模式（Windows）：系统托盘 + 本地 Web 独立应用窗口（无需 Swift 编译器）\n');
  }

  if (!nonInteractive) {
    const rl = createInterface({ input, output });
    try {
      const ask = async (label, fallback) => {
        const answer = (await rl.question(`${label}${fallback ? ` [${fallback}]` : ''}: `)).trim();
        return answer || fallback || '';
      };
      owner = await ask('1. 你的姓名（用于飞书需求筛选与排期提示）', owner === '本人' ? '' : owner) || '本人';
      department = await ask('2. 所属部门前缀（如 SOM）', department) || 'SOM';
      workspaceRoot = resolve(await ask('3. 本地业务代码仓库根目录（存放各微服务仓库）', workspaceRoot));
      const clientAns = (await ask(`4. 默认 AI 客户端（${CLIENT_IDS.join(' / ')}）`, defaultClient)).toLowerCase();
      if (isClientId(clientAns)) defaultClient = clientAns;
      feishuArchiveRootToken = await ask('5. 飞书云盘发版归档父文件夹 token（留空则自动生成到飞书「我的空间」）', feishuArchiveRootToken);
      ownerId = await ask('6. 飞书项目用户 ID（可留空，留空则刷新时按「当前登录用户」自动校验）', ownerId);
    } finally {
      rl.close();
    }
  }

  const saved = saveProfile({
    owner,
    ownerId,
    department,
    defaultClient,
    workspaceRoot,
    feishuArchiveRootToken,
  });

  const dbPath = join(WORKBENCH_ROOT, '.local/workbench.sqlite');
  const store = new Store(dbPath);
  try {
    if (isClientId(defaultClient)) store.setClient(defaultClient);
  } finally {
    store.close();
  }

  console.log('\n已保存个人配置（不入 Git）：', PROFILE_PATH);
  console.log(JSON.stringify({
    owner: saved.owner,
    department: saved.department,
    defaultClient: saved.defaultClient,
    workspaceRoot: saved.workspaceRoot,
    feishuArchiveRootToken: saved.feishuArchiveRootToken || '(未指定，将写入飞书「我的空间」)',
  }, null, 2));

  console.log('\n下一步：');
  if (isWindows()) {
    console.log('  1) 启动 Windows 系统托盘与工作台窗口：  powershell -ExecutionPolicy Bypass -File scripts\\start-windows.ps1');
    console.log('  2) 或仅启动本地网页服务：               npm start   （浏览器打开 http://127.0.0.1:4318）');
  } else {
    console.log('  1) 构建 macOS 原生菜单栏应用：  npm run build:menubar');
    console.log('  2) 启动后台执行桥：              npm run start:agent');
    console.log('  3) 打开菜单栏应用：              open -a ~/Applications/迭代工作台.app');
  }
  if (!existsSync(join(WORKBENCH_ROOT, 'node_modules'))) {
    console.log('  * 尚未检测到 node_modules，请先运行 npm ci');
  }
  console.log('');
}

main().catch((err) => {
  console.error('初始化失败：', err.message);
  process.exit(1);
});
