import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { createReadStream, existsSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { Store } from './lib/store.mjs';
import { SCOPE, STEPS, BLOCKER_GROUPS, summarizeProgress } from './lib/workflow.mjs';
import { checkConnections } from './lib/connections.mjs';
import { ChromeRequirementReader } from './lib/chrome-requirements.mjs';
import { MeegleRequirementReader } from './lib/meegle-sync.mjs';
import { createDefaultRequirementReader, hasEfficiencyPat } from './lib/efficiency-mcp.mjs';
import { createV2Router } from './lib/v2-api.mjs';
import { RequirementRefresh } from './lib/requirement-refresh.mjs';
import { MultiClientActivityReader } from './lib/client-activity.mjs';
import { DesktopBridge } from './lib/desktop-bridge.mjs';
import { Continuation, ContinuationError, buildContinuePrompt } from './lib/continuation.mjs';
import { listIterations, isInIteration } from './lib/iterations.mjs';
import { runRepoPreflight } from './lib/repo-preflight.mjs';
import { isClientId, probeClients } from './lib/client-providers.mjs';
import { prepareRequirementReview, probeOcrRuntime } from './lib/code-review.mjs';
import { readSelfUpdateStatus, startSelfUpdate } from './lib/self-update.mjs';
import { buildReleaseSummary } from './lib/release-ops.mjs';
import { getReleaseDoc } from './lib/release-doc.mjs';
import { getReleaseMonitor, setupIterationReleaseMonitor, toggleIterationReleaseMonitor } from './lib/release-monitor.mjs';
import { createMenuBridge } from './lib/menubar-bridge.mjs';
import { TokenUsageReader } from './lib/token-usage.mjs';
import { GATEWAY_ORIGIN, GatewayUsageClient } from './lib/gateway-usage.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const files = new Map([
  ['/', ['v2/index.html', 'text/html; charset=utf-8']],
  ['/v2', ['v2/index.html', 'text/html; charset=utf-8']],
  ['/v2/', ['v2/index.html', 'text/html; charset=utf-8']],
  ['/v2/v2.css', ['v2/v2.css', 'text/css; charset=utf-8']],
  ['/v2/v2.js', ['v2/v2.js', 'text/javascript; charset=utf-8']],
  ['/legacy', ['index.html', 'text/html; charset=utf-8']],
  ['/panel', ['panel.html', 'text/html; charset=utf-8']],
  ['/panel.css', ['panel.css', 'text/css; charset=utf-8']],
  ['/panel.js', ['panel.js', 'text/javascript; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/glass.css', ['glass.css', 'text/css; charset=utf-8']],
  ['/scenes.js', ['scenes.js', 'text/javascript; charset=utf-8']],
  ...['island', 'mountains', 'orbit', 'forest'].map(name => [`/assets/scene-${name}.png`, [`assets/scene-${name}.png`, 'image/png']]),
  ...['island', 'mountains', 'orbit', 'forest'].map(name => [`/assets/diorama-${name}.png`, [`assets/diorama-${name}.png`, 'image/png']]),
  ...['island', 'mountains', 'orbit', 'forest'].flatMap(name => ['', '-thumb'].map(suffix => [`/assets/diorama-${name}${suffix}.webp`, [`assets/diorama-${name}${suffix}.webp`, 'image/webp']])),
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
  ['/icons.svg', ['icons.svg', 'image/svg+xml']],
  ['/fonts/geist-latin.woff2', ['fonts/geist-latin.woff2', 'font/woff2']],
]);

export function createWorkbench({ store, probe = checkConnections, requirementReader = new MeegleRequirementReader({ fallbackReader: createDefaultRequirementReader({ chromeReader: new ChromeRequirementReader(), cachePath: join(root, '.local/efficiency-iteration-map.json') }) }), activityReader = new MultiClientActivityReader(), bridge = new DesktopBridge({ configPath: join(root, '.local/client-bridge.json') }), preflightReader = runRepoPreflight, clientProber = probeClients, reviewPreparer = prepareRequirementReview, ocrProber = probeOcrRuntime, updateStarter = startSelfUpdate, updateStatusReader = readSelfUpdateStatus, releaseMonitorSetup = setupIterationReleaseMonitor, releaseMonitorToggle = toggleIterationReleaseMonitor, usageReader = undefined }) {
  let connections = [];
  let checkedAt = null;
  let inFlight;
  const menuBridge = createMenuBridge({
    store,
    bridge,
    requirementReader,
    activityReader,
    usageReader,
    preflightReader,
    clientProber,
    reviewPreparer,
    ocrProber,
    updateStarter,
    updateStatusReader,
    releaseMonitorSetup,
    releaseMonitorToggle,
    testTokenPath: join(root, '.local/test-token.json'),
    qingzhouLanePath: join(root, '.local/qingzhou-lane.json'),
  });
  const requirementRefresh = menuBridge.refresh;
  const continuation = menuBridge.continuation;
  const v2Router = createV2Router({
    store,
    rootDir: root,
    bridge,
    requirementRefresh,
    testTokenPath: join(root, '.local/test-token.json'),
    qingzhouLanePath: join(root, '.local/qingzhou-lane.json'),
    releaseMonitorSetup,
    releaseMonitorToggle,
    usageReader,
  });
  async function refresh() {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      connections = await probe(store.list());
      checkedAt = new Date().toISOString();
    })().finally(() => { inFlight = null; });
    return inFlight;
  }
  function overview() {
    const allItems = store.list(), items = allItems.filter(isInIteration);
    const activeClient = store.getClient();
    return { scope: SCOPE, platform: process.platform, activeClient, clients: clientProber(), ocr: ocrProber(), selfUpdate: updateStatusReader(root), iterations: listIterations(allItems), steps: STEPS, items, removedItems: allItems.filter(item=>!isInIteration(item)), connections, checkedAt,
      mode: 'manual_client_continuation',
      sourceScope: `${hasEfficiencyPat() ? 'Meegle / 轻舟 MCP' : 'Meegle / Google Chrome'}：全部需求 · 后端负责人${SCOPE.owner} · SOM 部门迭代自动识别；未显示已终止数据。已保存 ${items.length} 条需求及历史进度。`,
      blockerGroups: BLOCKER_GROUPS,
      timestamps: store.timestamps(),
      requirementRefresh: requirementRefresh.state,
      activity: activityReader.read(items, activeClient),
      counts: summarizeProgress(items),
      events: store.events(),
    };
  }
  const server = http.createServer(async (req, res) => {
    const host = req.headers.host || '';
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) { res.writeHead(403); res.end('Local access only'); return; }
    const url = new URL(req.url, `http://${host}`);
    const send = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(JSON.stringify(data));
    };
    try {
      if (url.pathname.startsWith('/api/v2/')) {
        await v2Router.handle(req, res, url, host, send);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/overview') { send(200, overview()); return; }
      if (req.method === 'GET' && url.pathname === '/api/panel/snapshot') {
        send(200, { ok: true, result: { ...menuBridge.snapshot(), steps: STEPS, platform: process.platform } });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/panel/action') {
        if (req.headers.origin !== `http://${host}`) { send(403, { ok: false, error: '请求来源不匹配' }); return; }
        if (!req.headers['content-type']?.startsWith('application/json')) { send(415, { ok: false, error: '需要 JSON 请求' }); return; }
        let body = '';
        for await (const chunk of req) { body += chunk; if (body.length > 32768) { send(413, { ok: false, error: '请求过大' }); return; } }
        let input;
        try { input = JSON.parse(body); } catch { send(400, { ok: false, error: '请求内容不合法' }); return; }
        if (!input || typeof input !== 'object' || typeof input.action !== 'string') {
          send(400, { ok: false, error: '缺少 action 参数' }); return;
        }
        const dispatched = await menuBridge.dispatch({ ...input, token: menuBridge.token });
        send(dispatched.ok ? 200 : 400, dispatched);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/activity') { send(200, activityReader.read(store.list(), store.getClient())); return; }
      if (req.method === 'POST' && url.pathname === '/api/client') {
        if (req.headers.origin !== `http://${host}`) { send(403, { error: '请求来源不匹配' }); return; }
        if (!req.headers['content-type']?.startsWith('application/json')) { send(415, { error: '需要 JSON 请求' }); return; }
        let body = '';
        for await (const chunk of req) { body += chunk; if (body.length > 512) { send(413, { error: '请求过大' }); return; } }
        let input;
        try { input = JSON.parse(body); } catch { send(400, { error: '请求内容不合法' }); return; }
        if (!input || !isClientId(input.client) || Object.keys(input).some(key => key !== 'client')) {
          send(400, { error: '仅支持选择 codex、antigravity 或 qoder' }); return;
        }
        const activeClient = store.setClient(input.client);
        send(200, { activeClient, clients: clientProber() }); return;
      }
      const preflightMatch = url.pathname.match(/^\/api\/requirements\/([a-z0-9-]+)\/preflight$/);
      if (preflightMatch && req.method === 'GET') {
        const item = store.list().find(item => item.id === preflightMatch[1]);
        if (!item) { send(404, { error: '未找到需求' }); return; }
        send(200, await preflightReader(item)); return;
      }
      const resumeMatch = url.pathname.match(/^\/api\/requirements\/([a-z0-9-]+)\/continue$/);
      if (resumeMatch && req.method === 'GET') {
        const item = store.list().find(item => item.id === resumeMatch[1]);
        if (!item) { send(404, { error: '未找到需求' }); return; }
        send(200, { prompt: buildContinuePrompt(item), lastRequest: continuation.state(item.id) ? JSON.parse(continuation.state(item.id)) : null }); return;
      }
      if (resumeMatch && req.method === 'POST') {
        if (req.headers.origin !== `http://${host}`) { send(403, { error: '请求来源不匹配' }); return; }
        if (!req.headers['content-type']?.startsWith('application/json')) { send(415, { error: '需要 JSON 请求' }); return; }
        let body = '';
        for await (const chunk of req) { body += chunk; if (body.length > 1024) { send(413, { error: '请求过大' }); return; } }
        let input;
        try { input = JSON.parse(body); } catch { send(400, { error: '请求内容不合法' }); return; }
        if (!input || Object.keys(input).some(key => key !== 'requestId')) { send(400, { error: '仅允许发送该需求的固定继续指令' }); return; }
        send(202, await continuation.start(resumeMatch[1], input.requestId)); return;
      }
      if (req.method === 'GET' && /^\/api\/requirements\/[a-z0-9-]+$/.test(url.pathname)) {
        const item = store.list().find(item => item.id === url.pathname.split('/').pop());
        send(item ? 200 : 404, item || { error: '未找到需求' }); return;
      }
      if (req.method === 'POST' && url.pathname === '/api/refresh') {
        if (req.headers.origin !== `http://${host}`) { send(403, { error: '请求来源不匹配' }); return; }
        await refresh(); send(200, overview()); return;
      }
      if (req.method === 'POST' && url.pathname === '/api/requirements/refresh') {
        if (req.headers.origin !== `http://${host}`) { send(403, { error: '请求来源不匹配' }); return; }
        send(202, requirementRefresh.start()); return;
      }
      if (req.method === 'GET' && url.pathname === '/api/self-update/status') {
        send(200, { status: updateStatusReader(root) }); return;
      }
      if (req.method === 'POST' && url.pathname === '/api/self-update') {
        if (req.headers.origin !== `http://${host}`) { send(403, { error: '请求来源不匹配' }); return; }
        let force = false;
        if (req.headers['content-type']?.startsWith('application/json')) {
          let body = '';
          for await (const chunk of req) { body += chunk; if (body.length > 512) { send(413, { error: '请求过大' }); return; } }
          if (body.trim()) {
            try { force = JSON.parse(body)?.force === true; } catch { send(400, { error: '请求内容不合法' }); return; }
          }
        }
        try {
          send(200, await updateStarter({ rootDir: root, force }));
        } catch (err) {
          send(400, { error: err.message || '启动一键更新失败' });
        }
        return;
      }
      const reviewMatch = url.pathname.match(/^\/api\/requirements\/([a-z0-9-]+)\/review$/);
      if (reviewMatch && req.method === 'POST') {
        if (req.headers.origin !== `http://${host}`) { send(403, { error: '请求来源不匹配' }); return; }
        const item = store.list().find(entry => entry.id === reviewMatch[1]);
        if (!item) { send(404, { error: '未找到需求' }); return; }
        try {
          send(200, await reviewPreparer(item, { rootDir: root, preflightFn: preflightReader }));
        } catch (err) {
          send(400, { error: err.message || '准备 OCR 审查包失败' });
        }
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/release-summary') {
        const version = url.searchParams.get('version') || 'all';
        const items = store.list();
        const releaseDoc = getReleaseDoc(store, version);
        const releaseMonitor = getReleaseMonitor(store, version);
        send(200, buildReleaseSummary(items, null, { version, releaseDoc, releaseMonitor }));
        return;
      }
      if (req.method === 'POST' && (url.pathname === '/api/monitor/setup' || url.pathname === '/api/monitor/toggle')) {
        if (req.headers.origin !== `http://${host}`) { send(403, { error: '请求来源不匹配' }); return; }
        let body = '';
        for await (const chunk of req) { body += chunk; if (body.length > 4096) { send(413, { error: '请求过大' }); return; } }
        let input = {};
        if (body.trim()) {
          try { input = JSON.parse(body); } catch { send(400, { error: '请求内容不合法' }); return; }
        }
        try {
          const result = url.pathname === '/api/monitor/setup'
            ? await releaseMonitorSetup(store, { version: input.version || 'all', recreateChat: input.recreateChat === true, activateNow: typeof input.activateNow === 'boolean' ? input.activateNow : null })
            : await releaseMonitorToggle(store, { version: input.version || 'all', stage: input.stage ?? null, enabled: typeof input.enabled === 'boolean' ? input.enabled : null });
          send(200, result);
        } catch (err) {
          send(400, { error: err.message || '操作发布监控失败' });
        }
        return;
      }
      if (req.method === 'GET' && files.has(url.pathname)) {
        const [filename, type] = files.get(url.pathname);
        const path=join(root,'public',filename);
        const info=await stat(path);
        const etag=`W/"${info.size.toString(16)}-${info.mtimeMs.toString(16)}"`;
        const headers={
          'Content-Type': type, 'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
          'Cache-Control': 'no-cache', 'Referrer-Policy': 'no-referrer',
          ETag:etag,
        };
        if(req.headers['if-none-match']?.split(',').map(value=>value.trim()).some(value=>value===etag || value==='*')) {
          res.writeHead(304,headers);res.end();return;
        }
        res.writeHead(200,{...headers,'Content-Length':info.size});
        await pipeline(createReadStream(path),res);return;
      }
      send(404, { error: '没有这个入口' });
    } catch (error) {
      if(res.headersSent) { res.destroy();return; }
      send(error instanceof ContinuationError ? error.status : 503, { error: error instanceof ContinuationError ? error.message : '读取失败，请稍后重试', code: error.code });
    }
  });
  return { server, refresh, overview, requirementRefresh, continuation, menuBridge, closeReader: () => requirementReader.close?.() };
}

async function main() {
  const store = new Store(join(root, '.local/workbench.sqlite'));
  const seedPath = join(root, 'data/requirements.json');
  if (!store.list().length && existsSync(seedPath)) store.import(JSON.parse(await readFile(seedPath, 'utf8')));
  const usageDir = join(root, '.local/menu-bar');
  const usageReader = new TokenUsageReader({ directory: usageDir, gatewayClient: GATEWAY_ORIGIN ? new GatewayUsageClient() : undefined });
  const app = createWorkbench({ store, usageReader });
  usageReader.start(() => store.list());
  const draftTimer = setInterval(() => { app.menuBridge.drafts.sync().catch(() => {}); }, 15000);
  draftTimer.unref();
  void app.menuBridge.drafts.sync();
  const port = Number(process.env.WORKBENCH_PORT || 4318);
  app.server.listen(port, '127.0.0.1', () => {
    console.log(`迭代工作台 http://127.0.0.1:${port}/panel`);
  });
  const close = async () => {
    clearInterval(draftTimer);
    await usageReader.close().catch(() => {});
    await app.closeReader();
    app.server.close(() => { store.close(); process.exit(0); });
  };
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
