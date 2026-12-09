import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DesktopBridge } from './desktop-bridge.mjs';
import { probeClients, resolveRequirementClient } from './client-providers.mjs';
import { probeOcrRuntime } from './code-review.mjs';
import { resolveLarkCliBin } from './release-doc.mjs';
import { buildCrossPlatformEnv, execOptionsForBinary, resolveCliBinary } from './platform.mjs';

const execute = promisify(execFile);

export async function readThreads(items) {
  const bridge = new DesktopBridge();
  const checkedAt = new Date().toISOString();
  try {
    const listing = await bridge.call('list_threads', { limit: 50 });
    const available = [...(listing.pinnedThreads || []), ...(listing.threads || [])];
    const linked = items.filter(item => item.threadId && resolveRequirementClient(item) === 'codex' && item.category !== 'completed');
    const results = await Promise.allSettled(linked.map(async item => {
      const thread = available.find(thread => thread.id === item.threadId) || await bridge.readThread(item.threadId);
      return { id: item.id, threadId: thread.id, title: thread.title, readable: true, status: thread.status };
    }));
    const threads = results.map((result, index) => result.status === 'fulfilled' ? result.value : { id: linked[index].id, readable: false });
    return { id: 'codex', name: 'Codex 客户端', status: 'partial', label: '客户端可读 · 支持点击继续', checkedAt,
      description: '点击需求上的继续按钮，将固定恢复指令发送到 Codex 原会话；运行中的会话不重复启动。逐项文档确认仍在原会话完成。',
      threads, checks: [{ name: 'Codex 原会话读取', verified: threads.length > 0 && threads.every(thread => thread.readable) }] };
  } catch (error) {
    console.warn(`[client-connection] ${error.code || 'NO_RECEIPT'} ${error.message}`);
    return { id: 'codex', name: 'Codex 客户端', status: 'unavailable', label: '客户端连接待检查', checkedAt,
      description: '确认 Codex 客户端与工作台正在运行后重试；也可切换到 Antigravity / Qoder 或复制继续指令到原会话发送。', threads: [] };
  }
}

export async function readFeishu() {
  const checkedAt = new Date().toISOString();
  try {
    // Verify an actual user-owned document read; auth metadata alone is insufficient.
    const larkBin = resolveLarkCliBin();
    const { stdout } = await execute(larkBin, [
      'docs', '+fetch', '--doc', 'https://gaor4awyz1u.feishu.cn/docx/FUjVdHKRToXhSJxUnqJcUB2Unhp',
      '--scope', 'outline', '--max-depth', '1', '--as', 'user',
    ], execOptionsForBinary(larkBin, {
      timeout: 18000, maxBuffer: 256 * 1024,
      env: { ...buildCrossPlatformEnv(process.env), LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' },
    }));
    const result = JSON.parse(stdout);
    if (result.ok === true && result.identity === 'user' && result.data?.document) return {
      id: 'feishu', name: '飞书文档', status: 'partial', label: '文档读取已核对', checkedAt,
      description: '复用本机已授权的飞书 CLI，已成功读取设计文档。原会话Agent优先使用右侧浏览器读取项目；工作台手动刷新仍用Chrome连接器。',
      transport: 'lark-cli', documentReadVerified: true, documentWriteVerified: false, projectSyncVerified: false,
      checks: [{ name: '飞书设计文档读取', verified: true }, { name: '工作台文档写入', verified: false }],
    };
  } catch { /* Keep the configured MCP diagnosis available when the CLI is unavailable. */ }
  try {
    // Use the existing connector configuration in memory; never return its URL or credentials.
    const codexBin = resolveCliBinary('codex') || 'codex';
    const { stdout } = await execute(codexBin, ['mcp', 'get', 'Feishu-MCP', '--json'], execOptionsForBinary(codexBin, { timeout: 4000, maxBuffer: 128 * 1024, env: buildCrossPlatformEnv(process.env) }));
    const config = JSON.parse(stdout);
    if (!config.enabled || !config.transport?.url) throw new Error('not configured');
    const { stdout: statusOutput } = await execute(codexBin, ['mcp', 'list', '--json'], execOptionsForBinary(codexBin, { timeout: 6000, maxBuffer: 512 * 1024, env: buildCrossPlatformEnv(process.env) }));
    const servers = JSON.parse(statusOutput);
    const authStatus = (Array.isArray(servers) ? servers : servers.servers || []).find(server => server.name === 'Feishu-MCP')?.auth_status;
    if (authStatus === 'not_logged_in') return {
      id: 'feishu', name: '飞书 MCP', status: 'attention', label: '需要登录授权', checkedAt,
      description: '连接器已配置，本地认证状态为未登录。原会话Agent优先使用右侧浏览器；手动刷新仍用Chrome连接器，云文档写入待接通。',
    };
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...config.transport.http_headers };
    for (const [name, variable] of Object.entries(config.transport.env_http_headers || {})) {
      if (process.env[variable]) headers[name] = process.env[variable];
    }
    if (config.transport.bearer_token_env_var && process.env[config.transport.bearer_token_env_var]) {
      headers.Authorization = `Bearer ${process.env[config.transport.bearer_token_env_var]}`;
    }
    const response = await fetch(config.transport.url, {
      method: 'POST', headers, signal: AbortSignal.timeout(6000), redirect: 'error',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'iteration-workbench', version: '0.1.0' } } }),
    });
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) return {
      id: 'feishu', name: '飞书 MCP', status: 'attention', label: '工作台直连待授权', checkedAt,
      description: '本工作台直接连接返回 OAuth 要求，尚未接入客户端托管的认证。云文档写入待核对；原会话项目读取优先用右侧浏览器。',
    };
    return { id: 'feishu', name: '飞书 MCP', status: 'partial', label: response.ok ? '服务可达 · 能力待核对' : '配置存在 · 连接未就绪', checkedAt,
      description: '云文档写入尚未验证；原会话项目读取优先用右侧浏览器。' };
  } catch {
    return { id: 'feishu', name: '飞书 MCP', status: 'unavailable', label: '连接待接入', checkedAt,
      description: '需求浏览记录仍可查看。尚未建立平台的持续同步与文档写入连接。' };
  }
}

export async function checkConnections(items) {
  const [codex, feishu] = await Promise.all([readThreads(items), readFeishu()]);
  const clients = probeClients();
  const agy = clients.find((entry) => entry.id === 'antigravity');
  const qoder = clients.find((entry) => entry.id === 'qoder');
  const ocr = probeOcrRuntime();
  const checkedAt = new Date().toISOString();
  return [
    codex,
    {
      id: 'antigravity',
      name: 'Antigravity',
      status: agy?.dataAvailable ? 'partial' : agy?.installed ? 'attention' : 'unavailable',
      label: agy?.dataAvailable ? '本机可读 · 自动绑定与监控' : agy?.installed ? '已安装 · 待创建会话' : '未检测到应用',
      checkedAt,
      description: agy?.detail || '支持复制指令唤起 Antigravity、按关联码自动绑定会话、只读活动监控与本机 Token 统计。',
      checks: [
        { name: 'Antigravity 应用与会话库读取', verified: Boolean(agy?.dataAvailable) },
        { name: '创建草稿自动绑定与活动监控', verified: Boolean(agy?.dataAvailable) },
      ],
    },
    {
      id: 'qoder',
      name: 'Qoder 桌面端',
      status: qoder?.dataAvailable ? 'partial' : qoder?.installed ? 'attention' : 'unavailable',
      label: qoder?.dataAvailable ? '本机可读 · 自动绑定与监控' : qoder?.installed ? '已安装 · 待创建会话' : '未检测到应用',
      checkedAt,
      description: qoder?.detail || '支持唤起 Qoder 桌面端、按关联码自动绑定会话与只读活动监控；同时承担第4步设计规范化与第7步 Qoder × OCR 代码审查。',
      checks: [
        { name: 'Qoder 桌面端会话目录读取', verified: Boolean(qoder?.dataAvailable) },
        { name: '创建草稿自动绑定与活动监控', verified: Boolean(qoder?.dataAvailable) },
        { name: 'OpenCodeReview (ocr) 委托审查就绪', verified: Boolean(ocr.readyForQoderDelegate) },
      ],
    },
    feishu,
    { id: 'chrome', name: 'Google Chrome', status: 'partial', label: '支持点击刷新 · 首次需要连接', description: '点击“刷新需求”连接已登录 Chrome，重新读取蔡敏本期需求。首次连接需要在 Chrome 弹窗选择 Allow；旧进度和原会话关联保留。没有启用定时同步。',
      checks: [{ name: 'Chrome 本期本人需求读取', verified: true }, { name: '后台定时同步', verified: false }] },
    { id: 'qingzhou', name: '轻舟与坚果', status: 'pending', label: '执行适配待接入', description: '原会话Agent优先用右侧浏览器按固定手册操作；网页后台的自动调度尚未接入。' },
  ];
}
