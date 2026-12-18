import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { getProfile } from './profile.mjs';
import { buildCrossPlatformEnv, isWindows, resolveCliBinary } from './platform.mjs';
import { defaultEfficiencyPatPath, hasEfficiencyPat } from './efficiency-mcp.mjs';

const execFileAsync = promisify(execFile);

async function runQuick(cmd, args, opts = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      timeout: opts.timeout || 8000,
      maxBuffer: 2 * 1024 * 1024,
      env: buildCrossPlatformEnv(),
      cwd: opts.cwd,
      shell: Boolean(opts.shell),
    });
    return { ok: true, stdout: (stdout || '').trim(), stderr: (stderr || '').trim() };
  } catch (err) {
    return { ok: false, stdout: (err.stdout || '').trim(), stderr: (err.stderr || err.message || '').trim() };
  }
}

export async function runEnvDoctor() {
  const profile = getProfile();
  const home = homedir();
  const ws = profile.workspaceRoot;
  const items = [];

  const checkBin = (id, name, binName, { required = true, installAction = null, installHint = '' } = {}) => {
    const p = resolveCliBinary(binName);
    items.push({
      id,
      category: 'CLI 工具',
      name,
      ok: Boolean(p),
      required,
      detail: p ? `已就绪 (${p})` : '未安装',
      installAction: p ? null : installAction,
      installHint,
    });
    return p;
  };

  checkBin('git', 'Git', 'git', { installHint: 'xcode-select --install' });
  checkBin('node', 'Node.js 22+', 'node', { installHint: 'brew install node' });
  checkBin('qodercli', 'Qoder CLI', 'qodercli', { installHint: '在 Qoder 客户端中安装 CLI 工具' });
  checkBin('wt', 'Worktrunk (wt)', 'wt', {
    required: false,
    installAction: 'install-wt',
    installHint: isWindows() ? 'winget install max-sixty.worktrunk' : 'brew install worktrunk',
  });
  checkBin('ocr', 'OCR 代码审查', 'ocr', {
    required: false,
    installAction: 'install-ocr',
    installHint: 'npm install -g @alibaba-group/open-code-review',
  });

  // lark-cli + auth
  const larkBin = resolveCliBinary('lark-cli');
  let larkAuthOk = false;
  let larkDetail = '未安装';
  if (larkBin) {
    const st = await runQuick(larkBin, ['auth', 'status']);
    if (st.ok && /"tokenStatus"\s*:\s*"valid"/.test(st.stdout)) {
      larkAuthOk = true;
      larkDetail = '已安装且飞书用户态令牌有效';
    } else {
      larkDetail = '已安装但未登录飞书（需执行 lark-cli auth login）';
    }
  }
  items.push({
    id: 'lark-cli',
    category: '飞书与轻舟',
    name: '飞书 CLI (lark-cli)',
    ok: Boolean(larkBin && larkAuthOk),
    required: true,
    detail: larkDetail,
    installAction: !larkBin ? 'install-lark-cli' : null,
    installHint: !larkBin ? 'npm install -g @larksuite/cli' : 'lark-cli auth login',
  });

  // meegle + auth
  const meegleBin = resolveCliBinary('meegle');
  let meegleAuthOk = false;
  let meegleDetail = '未安装';
  if (meegleBin) {
    const st = await runQuick(meegleBin, ['auth', 'status']);
    if (st.ok && /"authenticated"\s*:\s*true/.test(st.stdout)) {
      meegleAuthOk = true;
      meegleDetail = '已安装且飞书项目授权有效';
    } else {
      meegleDetail = '已安装但未授权（需执行 meegle auth login）';
    }
  }
  items.push({
    id: 'meegle',
    category: '飞书与轻舟',
    name: '飞书项目 (meegle)',
    ok: Boolean(meegleBin && meegleAuthOk),
    required: true,
    detail: meegleDetail,
    installAction: null,
    installHint: 'meegle auth login',
  });

  // Qoder settings.json MCPs & Hooks (strictly key-existence only, never read/return token values!)
  const settingsPath = join(home, '.qoder', 'settings.json');
  let cfg = {};
  if (existsSync(settingsPath)) {
    try { cfg = JSON.parse(readFileSync(settingsPath, 'utf8')); } catch { cfg = {}; }
  }
  const servers = cfg.mcpServers || {};
  const agyMcpPath = join(home, '.gemini', 'config', 'mcp_config.json');
  let agyServers = {};
  if (existsSync(agyMcpPath)) {
    try { agyServers = JSON.parse(readFileSync(agyMcpPath, 'utf8'))?.mcpServers || {}; } catch { agyServers = {}; }
  }
  const hasEfficiencyInQoder = Object.prototype.hasOwnProperty.call(servers, 'efficiency');
  const hasEfficiencyInAgy = Object.prototype.hasOwnProperty.call(agyServers, 'efficiency');
  const hasLocalEfficiencyPat = hasEfficiencyPat({ home });
  const hasEfficiency = hasEfficiencyInQoder || hasEfficiencyInAgy || hasLocalEfficiencyPat;
  const hasObs = Object.keys(servers).some((k) => k.toLowerCase().includes('observability'));
  const hasFeishuMcp = Object.keys(servers).some((k) => /lark|feishu/i.test(k));
  const hasHooks = JSON.stringify(cfg.hooks || {}).includes('xlb-gate.mjs');

  const effSources = [
    hasLocalEfficiencyPat ? `本机 PAT (${defaultEfficiencyPatPath(home)})` : null,
    hasEfficiencyInQoder ? 'Qoder' : null,
    hasEfficiencyInAgy ? 'Antigravity' : null,
  ].filter(Boolean);

  items.push({
    id: 'mcp-efficiency',
    category: 'MCP 与门禁',
    name: '轻舟 MCP (efficiency)',
    ok: hasEfficiency,
    required: true,
    detail: hasEfficiency
      ? `已就绪（${effSources.join(' + ')}）`
      : '未配置轻舟 MCP 或个人 PAT（配置后支持免 Chrome 刷新、建分支与测试部署）',
    installAction: (!hasEfficiencyInQoder && hasLocalEfficiencyPat) ? 'install-efficiency-bridge' : null,
    installHint: hasLocalEfficiencyPat
      ? '一键将零明文 scripts/efficiency-mcp-bridge.mjs 写入 ~/.qoder/settings.json'
      : '在轻舟左下角「MCP 接入 → 访问令牌」新建 PAT 并写入 ~/.config/efficiency-mcp/pat (chmod 600)',
  });
  items.push({
    id: 'mcp-observability',
    category: 'MCP 与门禁',
    name: '日志观测 MCP (observability)',
    ok: hasObs,
    required: true,
    detail: hasObs ? '已在 ~/.qoder/settings.json 就绪' : '未配置只读日志观测网关',
    installAction: hasObs ? null : 'install-observability-mcp',
    installHint: '一键写入 https://observability-mcp.xlbsoft.com/mcp',
  });
  items.push({
    id: 'mcp-feishu',
    category: 'MCP 与门禁',
    name: '飞书 MCP (lark-mcp)',
    ok: hasFeishuMcp,
    required: false,
    detail: hasFeishuMcp ? '已在 ~/.qoder/settings.json 就绪' : '未配置（建议安装）',
    installAction: null,
    installHint: 'lark-cli mcp install',
  });
  items.push({
    id: 'xlb-hooks',
    category: 'MCP 与门禁',
    name: '四道硬门禁 Hooks (xlb-gate)',
    ok: hasHooks,
    required: true,
    detail: hasHooks ? 'SessionStart / PreToolUse / Stop 已接入' : '未接入硬门禁 Hooks',
    installAction: hasHooks ? null : 'install-hooks',
    installHint: '一键无损合并到 ~/.qoder/settings.json',
  });

  // Frontend plugin & core skills
  const pluginDir = join(home, '.qoder', 'plugins', 'custom');
  const hasXlbPlugin = existsSync(pluginDir) && readdirSync(pluginDir).some((n) => n.startsWith('xlb-plugin-'));
  items.push({
    id: 'xlb-plugin',
    category: '前端与 Skills',
    name: 'XLB 前端 Qoder 插件',
    ok: hasXlbPlugin,
    required: false,
    detail: hasXlbPlugin ? '已安装 (/xlb-fast + /xlb-sdd)' : '未安装',
    installAction: hasXlbPlugin ? null : 'install-xlb-plugin',
    installHint: 'curl -fsSL http://101.43.44.198/cli/xlb-install.mjs | node --input-type=module -',
  });

  const coreSkills = ['store-ops-prd-review', 'store-ops-delivery', 'test-case-design', 'design-to-code-max', 'auto-smoke', 'oceanbase-sql-review'];
  const missingSkills = coreSkills.filter((s) => !existsSync(join(home, '.qoder', 'skills', s, 'SKILL.md')));
  items.push({
    id: 'core-skills',
    category: '前端与 Skills',
    name: '产线核心 Skills (18 项)',
    ok: missingSkills.length === 0,
    required: true,
    detail: missingSkills.length === 0 ? '全部核心 Skills 已同步至 ~/.qoder/skills' : `缺少：${missingSkills.join(', ')}`,
    installAction: missingSkills.length === 0 ? null : 'sync-skills',
    installHint: 'node scripts/xlb-wt.mjs sync-skills',
  });

  const missingRequired = items.filter((i) => i.required && !i.ok).length;
  const missingOptional = items.filter((i) => !i.required && !i.ok).length;
  const autoFixableCount = items.filter((i) => !i.ok && i.installAction).length;

  return {
    checkedAt: new Date().toISOString(),
    workspaceRoot: ws,
    allReady: missingRequired === 0 && missingOptional === 0,
    missingRequired,
    missingOptional,
    autoFixableCount,
    items,
  };
}

export async function runEnvInstall(action) {
  const profile = getProfile();
  const ws = profile.workspaceRoot;
  const home = homedir();

  if (action === 'all') {
    const status = await runEnvDoctor();
    const fixable = status.items.filter((i) => !i.ok && i.installAction);
    const results = [];
    for (const item of fixable) {
      results.push({ id: item.id, ...(await runEnvInstall(item.installAction)) });
    }
    return { action: 'all', count: results.length, results, after: await runEnvDoctor() };
  }

  if (action === 'install-wt') {
    const r = isWindows()
      ? await runQuick('winget', ['install', '-e', '--id', 'max-sixty.worktrunk'], { timeout: 120000 })
      : await runQuick('brew', ['install', 'worktrunk'], { timeout: 120000 });
    return { ok: r.ok, message: r.ok ? '已安装 Worktrunk (wt)' : (r.stderr || '安装失败') };
  }

  if (action === 'install-ocr') {
    const r = await runQuick('npm', ['install', '-g', '@alibaba-group/open-code-review', '--no-audit', '--no-fund'], { timeout: 120000 });
    return { ok: r.ok, message: r.ok ? '已安装 ocr CLI' : (r.stderr || '安装失败') };
  }

  if (action === 'install-lark-cli') {
    const r = await runQuick('npm', ['install', '-g', '@larksuite/cli', '--no-audit', '--no-fund'], { timeout: 120000 });
    return { ok: r.ok, message: r.ok ? '已安装 lark-cli，请再运行 lark-cli auth login 扫码授权' : (r.stderr || '安装失败') };
  }

  if (action === 'install-efficiency-bridge') {
    const settingsPath = join(home, '.qoder', 'settings.json');
    const bridgeScript = join(profile.workbenchRoot, 'scripts', 'efficiency-mcp-bridge.mjs');
    if (!existsSync(bridgeScript)) {
      return { ok: false, message: `未找到轻舟 Bridge 脚本：${bridgeScript}` };
    }
    mkdirSync(join(home, '.qoder'), { recursive: true });
    let cfg = {};
    if (existsSync(settingsPath)) {
      const raw = readFileSync(settingsPath, 'utf8');
      writeFileSync(`${settingsPath}.bak`, raw, 'utf8');
      cfg = JSON.parse(raw);
    }
    cfg.mcpServers = cfg.mcpServers || {};
    cfg.mcpServers.efficiency = {
      command: process.execPath,
      args: [bridgeScript],
      env: {
        NO_PROXY: 'localhost,127.0.0.1,.ali-prod.xlbsoft.com',
        no_proxy: 'localhost,127.0.0.1,.ali-prod.xlbsoft.com',
      },
    };
    writeFileSync(settingsPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
    return { ok: true, message: '已无损写入零明文 efficiency MCP Bridge 至 ~/.qoder/settings.json（已备份 .bak）' };
  }

  if (action === 'install-observability-mcp') {
    const settingsPath = join(home, '.qoder', 'settings.json');
    mkdirSync(join(home, '.qoder'), { recursive: true });
    let cfg = {};
    if (existsSync(settingsPath)) {
      const raw = readFileSync(settingsPath, 'utf8');
      writeFileSync(`${settingsPath}.bak`, raw, 'utf8');
      cfg = JSON.parse(raw);
    }
    cfg.mcpServers = cfg.mcpServers || {};
    cfg.mcpServers['observability-mcp'] = {
      type: 'http',
      url: 'https://observability-mcp.xlbsoft.com/mcp',
    };
    writeFileSync(settingsPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
    return { ok: true, message: '已无损写入 observability-mcp 至 ~/.qoder/settings.json（已备份 .bak）' };
  }

  if (action === 'install-hooks') {
    const metaPath = join(ws, '.xlb-ai-kit.json');
    let kitRoot = join(ws, '..', 'xlb-ai-kit');
    if (existsSync(metaPath)) {
      try { kitRoot = JSON.parse(readFileSync(metaPath, 'utf8')).kitRoot || kitRoot; } catch { /* ignore */ }
    }
    const inst = join(kitRoot, 'install.mjs');
    if (!existsSync(inst)) return { ok: false, message: `未找到安装器：${inst}` };
    const r = await runQuick(process.execPath, [inst, '--line', 'som', '--target', ws, '--install-hooks'], { timeout: 60000 });
    return { ok: r.ok, message: r.ok ? '已合并四道硬门禁 Hooks 并同步 Skills' : (r.stderr || '执行失败') };
  }

  if (action === 'sync-skills') {
    const xlbWt = join(ws, 'scripts', 'xlb-wt.mjs');
    const r = await runQuick(process.execPath, [xlbWt, 'sync-skills'], { cwd: ws, timeout: 30000 });
    return { ok: r.ok, message: r.ok ? '已同步产线全部 Skills 至 ~/.qoder/skills' : (r.stderr || '同步失败') };
  }

  if (action === 'install-xlb-plugin') {
    const r = await runQuick('sh', ['-c', 'curl -fsSL http://101.43.44.198/cli/xlb-install.mjs | node --input-type=module -'], { timeout: 120000 });
    return { ok: r.ok, message: r.ok ? '已安装 XLB 前端 Qoder 插件' : (r.stderr || '安装失败') };
  }

  return { ok: false, message: `不支持的安装动作：${action}` };
}

export const DOCTOR_PLAYBOOKS = [
  { id: 'review', label: 'PRD 预审 (review)', extraScopes: ['minutes:minutes.artifacts:read', 'drive:file:upload', 'docs:document.comment:read', 'docs:document.comment:create'], needEfficiency: false, needObs: false, needOcr: false },
  { id: 'design', label: '全栈设计 (design)', extraScopes: ['docx:document:create', 'docx:document:write_only'], needEfficiency: true, needObs: false, needOcr: false },
  { id: 'build', label: '开发与审查 (build)', extraScopes: ['docx:document:create', 'docx:document:write_only'], needEfficiency: true, needObs: false, needOcr: true },
  { id: 'ship', label: '发测与上线 (ship)', extraScopes: ['docx:document:create', 'sheets:spreadsheet:write_only'], needEfficiency: true, needObs: true, needOcr: false },
  { id: 'price-money', label: 'P0 金额/价格域 (price-money)', extraScopes: ['docx:document:create', 'docx:document:write_only', 'docs:document.comment:read'], needEfficiency: true, needObs: false, needOcr: true },
  { id: 'order-write', label: 'P0 下单写链路 (order-write)', extraScopes: ['docx:document:create', 'docx:document:write_only', 'docs:document.comment:read'], needEfficiency: true, needObs: false, needOcr: true },
  { id: 'return-transfer', label: 'P0 退货/切仓域 (return-transfer)', extraScopes: ['docx:document:create', 'docx:document:write_only', 'docs:document.comment:read'], needEfficiency: true, needObs: false, needOcr: true },
  { id: 'replenish-unified', label: 'P0 补货/统配域 (replenish-unified)', extraScopes: ['docx:document:create', 'docx:document:write_only', 'docs:document.comment:read'], needEfficiency: true, needObs: false, needOcr: true },
];

const BASE_LARK_SCOPES = [
  'docx:document:readonly',
  'docs:document.content:read',
  'wiki:node:read',
  'base:record:read',
  'base:record:create',
  'drive:file:download',
  'offline_access',
];

const playbookDoctorCache = new Map();
const PLAYBOOK_DOCTOR_TTL_MS = 5 * 60 * 1000;

export async function runPlaybookDoctor(playbook = 'review', { force = false } = {}) {
  const key = String(playbook || 'review').trim().toLowerCase();
  const def = DOCTOR_PLAYBOOKS.find((p) => p.id === key) || DOCTOR_PLAYBOOKS[0];
  const cached = playbookDoctorCache.get(def.id);
  if (!force && cached && (Date.now() - cached.at) < PLAYBOOK_DOCTOR_TTL_MS) {
    return { ...cached.data, cached: true };
  }

  const home = homedir();
  const checks = [];
  const add = (id, name, ok, required, detail, fixCmd = '') => {
    checks.push({ id, name, ok: Boolean(ok), required: Boolean(required), detail, fixCmd });
  };

  // 1. qodercli
  const qoderBin = resolveCliBinary('qodercli');
  add('qodercli', 'Qoder CLI', Boolean(qoderBin), true, qoderBin ? `就绪 (${qoderBin})` : '未安装', qoderBin ? '' : '在 Qoder 客户端安装 qodercli');

  // 2. lark-cli auth & exact playbook scopes
  const larkBin = resolveCliBinary('lark-cli');
  const needScopes = [...new Set([...BASE_LARK_SCOPES, ...def.extraScopes])];
  if (!larkBin) {
    add('lark-cli', '飞书 CLI & 令牌', false, true, '未安装 lark-cli', 'npm install -g @larksuite/cli && lark-cli auth login');
  } else {
    const st = await runQuick(larkBin, ['auth', 'status']);
    if (st.ok) {
      try {
        const parsed = JSON.parse(st.stdout);
        const u = parsed.identities?.user || {};
        const tokenOk = u.status === 'ready' && u.tokenStatus === 'valid';
        add(
          'lark-auth',
          '飞书用户态登录',
          tokenOk,
          true,
          tokenOk ? `有效 (${u.userName || u.openId || 'user'})` : `令牌未就绪 (${u.status || 'n/a'}/${u.tokenStatus || 'n/a'})`,
          tokenOk ? '' : 'lark-cli auth login',
        );
        const granted = new Set(String(u.scope || '').split(/\s+/).filter(Boolean));
        const missing = needScopes.filter((s) => !granted.has(s));
        add(
          'lark-scopes',
          `飞书权限 (${def.id})`,
          missing.length === 0,
          true,
          missing.length === 0 ? `所需 ${needScopes.length} 项 scope 齐全` : `缺少 ${missing.length} 项：${missing.join(', ')}`,
          missing.length === 0 ? '' : `lark-cli auth login --scope "${missing.join(' ')}"`,
        );
      } catch {
        add('lark-auth', '飞书用户态登录', false, true, 'auth status 解析失败', 'lark-cli auth login');
      }
    } else {
      add('lark-auth', '飞书用户态登录', false, true, '未登录或令牌过期', 'lark-cli auth login');
    }
  }

  // 3. Qoder MCP & Hooks
  const settingsPath = join(home, '.qoder', 'settings.json');
  let cfg = {};
  if (existsSync(settingsPath)) {
    try { cfg = JSON.parse(readFileSync(settingsPath, 'utf8')); } catch { cfg = {}; }
  }
  const servers = cfg.mcpServers || {};
  const hasEff = Object.prototype.hasOwnProperty.call(servers, 'efficiency') || hasEfficiencyPat({ home });
  add(
    'efficiency',
    '轻舟 MCP / PAT',
    hasEff,
    def.needEfficiency,
    hasEff ? '已就绪' : '未配置 efficiency MCP 或本地 PAT',
    hasEff ? '' : `在轻舟生成 PAT 写入 ${defaultEfficiencyPatPath(home)}`,
  );

  const hasObs = Object.keys(servers).some((k) => /observability/i.test(k));
  add(
    'observability',
    '日志观测 MCP',
    hasObs,
    def.needObs,
    hasObs ? '已配置' : (def.needObs ? '缺少日志观测 MCP（发测/排查必需）' : '未配置（可选）'),
    hasObs ? '' : '在环境体检弹窗点击「一键补齐」写入 observability-mcp',
  );

  const hasHooks = JSON.stringify(cfg.hooks || {}).includes('xlb-gate.mjs');
  add(
    'xlb-hooks',
    'xlb-gate 四道硬门禁 Hooks',
    hasHooks,
    true,
    hasHooks ? 'PreToolUse + Stop 已挂载' : '未挂载到 ~/.qoder/settings.json',
    hasHooks ? '' : 'node install.mjs --line som --target <workspace> --install-hooks',
  );

  const pluginDir = join(home, '.qoder', 'plugins', 'custom');
  const hasOps = existsSync(pluginDir) && readdirSync(pluginDir).some((n) => n.startsWith('xlb-ops-'));
  add(
    'xlb-ops',
    'xlb-ops 夜间/并行插件',
    hasOps,
    false,
    hasOps ? '已安装至 ~/.qoder/plugins/custom' : '未安装（可选，安装后 Qoder 内可用 /xlb-night）',
    hasOps ? '' : 'bash qoder-plugin/xlb-ops/scripts/install.sh',
  );

  const ocrBin = resolveCliBinary('ocr');
  add(
    'ocr',
    'OCR 代码审查 CLI',
    Boolean(ocrBin),
    false,
    ocrBin ? `就绪 (${ocrBin})` : (def.needOcr ? '建议安装以增强双盲与静态审查' : '未安装（可选）'),
    ocrBin ? '' : 'npm install -g @alibaba-group/open-code-review',
  );

  const requiredFailed = checks.filter((c) => c.required && !c.ok).length;
  const data = {
    playbook: def.id,
    label: def.label,
    ok: requiredFailed === 0,
    requiredFailed,
    totalChecks: checks.length,
    passedChecks: checks.filter((c) => c.ok).length,
    checkedAt: new Date().toISOString(),
    cached: false,
    playbooks: DOCTOR_PLAYBOOKS.map((p) => ({ id: p.id, label: p.label })),
    checks,
  };
  playbookDoctorCache.set(def.id, { at: Date.now(), data });
  return data;
}
