import { fileURLToPath } from 'node:url';

export const QINGZHOU_TAB_KEY = 'MII_69A014D411820BBC_dashboard_01py9t';
const QINGZHOU_IFRAME_HOST = 'projectplg.feishupkg.com';
const mcpEntry = fileURLToPath(new URL('../node_modules/chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js', import.meta.url));

const textOf = (result) => (result?.content || []).filter((item) => item.type === 'text').map((item) => item.text).join('\n');

function browserPages(result) {
  if (Array.isArray(result?.structuredContent?.pages)) return result.structuredContent.pages;
  return textOf(result).split('\n').flatMap((line) => {
    const match = line.match(/^(\d+):[^\n]*?(https?:\/\/[^\s)]*)/);
    return match ? [{ id: Number(match[1]), url: match[2], selected: line.includes('[selected]') }] : [];
  });
}

export function normalizeServiceSpec(rawService, rawNamespace) {
  const trimmed = String(rawService || '').trim();
  if (!trimmed) throw new Error('缺少微服务名称（--service）');
  const fullMatch = trimmed.match(/^([^\s（()）]+)\s*[（(]([^）)]+)[）)]$/);
  if (fullMatch) {
    return {
      service: fullMatch[1].trim(),
      namespace: String(rawNamespace || fullMatch[2]).trim() || null,
    };
  }
  return {
    service: trimmed,
    namespace: rawNamespace ? String(rawNamespace).trim() : null,
  };
}

export function extractQingzhouIframeLines(snapshot) {
  const lines = String(snapshot || '').split('\n');
  const start = lines.findIndex((line) => line.includes(QINGZHOU_IFRAME_HOST));
  if (start < 0) return [];
  const rootIndent = lines[start].match(/^(\s*)/)?.[1].length ?? 0;
  const result = [lines[start]];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const indent = line.match(/^(\s*)/)?.[1].length ?? 0;
    if (indent <= rootIndent) break;
    result.push(line);
  }
  return result;
}

export function findBackendAddTaskUid(snapshot) {
  const lines = extractQingzhouIframeLines(snapshot);
  const sectionLabels = new Set(['前端-PC', '前端-APP', '前端-小程序', 'POS端-QT', '数仓', '后端']);
  for (let i = 0; i < lines.length; i++) {
    if (!/"后端"\s*$/.test(lines[i])) continue;
    for (let j = i + 1; j < Math.min(i + 5, lines.length); j++) {
      const candidate = lines[j];
      if (/button "\+ 新增任务"/.test(candidate)) {
        return candidate.match(/uid=([^\s]+)/)?.[1] || null;
      }
      const quoted = candidate.match(/"([^"]+)"\s*$/)?.[1];
      if (quoted && sectionLabels.has(quoted)) break;
    }
  }
  return null;
}

export function parseQingzhouBackendRows(snapshot, requirementId) {
  const lines = extractQingzhouIframeLines(snapshot);
  if (!lines.length) return [];
  const dialogStart = lines.findIndex((line) => /dialog "新增任务"/.test(line));
  const bodyLines = dialogStart >= 0 ? lines.slice(0, dialogStart) : lines;

  // Locate the "后端" section's "+ 新增任务" button so we ignore rows in other sections (e.g. 前端-PC).
  let backendStart = -1;
  const sectionLabels = new Set(['前端-PC', '前端-APP', '前端-小程序', 'POS端-QT', '数仓', '后端']);
  for (let i = 0; i < bodyLines.length; i++) {
    if (!/"后端"\s*$/.test(bodyLines[i])) continue;
    for (let j = i + 1; j < Math.min(i + 5, bodyLines.length); j++) {
      if (/button "\+ 新增任务"/.test(bodyLines[j])) {
        backendStart = j + 1;
        break;
      }
      const quoted = bodyLines[j].match(/"([^"]+)"\s*$/)?.[1];
      if (quoted && sectionLabels.has(quoted)) break;
    }
    if (backendStart >= 0) break;
  }
  if (backendStart < 0) return [];

  const sectionLines = bodyLines.slice(backendStart);
  const opHeaderIdx = sectionLines.findIndex((line) => /"操作"\s*$/.test(line));
  if (opHeaderIdx < 0) return [];

  const rowLines = sectionLines.slice(opHeaderIdx + 1);
  const idPattern = requirementId
    ? new RegExp(`button "${requirementId}"`)
    : /button "(\d{6,20})"/;
  const rows = [];
  let current = null;

  const flush = () => {
    if (!current) return;
    // Expected columns after workItemId button:
    // [type, productLine, system, module, service, repo(button), endType, ...(optional dev/qa), createdAt]
    const texts = current.values;
    if (texts.length >= 6) {
      rows.push({
        workItemId: current.workItemId,
        type: texts[0] || '',
        productLine: texts[1] || '',
        system: texts[2] || '',
        module: texts[3] || '',
        service: texts[4] || '',
        repo: texts[5] || '',
        endType: texts[6] || '',
        createdAt: texts.find((v) => /^\d{4}\/\d{2}\/\d{2}\s+\d{2}:\d{2}/.test(v)) || null,
      });
    }
    current = null;
  };

  for (const line of rowLines) {
    const idMatch = line.match(idPattern);
    if (idMatch) {
      flush();
      const matchedId = requirementId || idMatch[1];
      current = { workItemId: matchedId, values: [] };
      continue;
    }
    if (!current) continue;
    if (/button "删除"/.test(line)) {
      flush();
      continue;
    }
    const btnVal = line.match(/button "([^"]+)"/)?.[1];
    if (btnVal) {
      current.values.push(btnVal.trim());
      continue;
    }
    const plainVal = line.match(/uid=[^\s]+\s+"([^"]+)"\s*$/)?.[1];
    if (plainVal) {
      current.values.push(plainVal.trim());
    }
  }
  flush();
  return rows;
}

export function matchBackendRow(rows, { module, service }) {
  const normMod = module ? String(module).trim() : null;
  const normSvc = String(service || '').trim();
  return rows.find((row) => {
    const rowSvc = String(row.service || '').replace(/\s*[（(][^）)]+[）)]$/, '').trim();
    if (rowSvc !== normSvc && row.service !== normSvc) return false;
    if (normMod && row.module && row.module !== normMod) return false;
    return true;
  }) || null;
}

export function parseAddTaskModal(snapshot) {
  const lines = extractQingzhouIframeLines(snapshot);
  const start = lines.findIndex((line) => /dialog "新增任务"/.test(line));
  if (start < 0) return { open: false, menus: [] };
  const modalLines = lines.slice(start);

  const findComboAfterLabel = (label) => {
    const idx = modalLines.findIndex((line) => new RegExp(`"${label}"\\s*$`).test(line));
    if (idx < 0) return null;
    for (let i = idx + 1; i < Math.min(idx + 5, modalLines.length); i++) {
      if (/\bcombobox\b/.test(modalLines[i])) {
        const uid = modalLines[i].match(/uid=([^\s]+)/)?.[1] || null;
        const value = modalLines[i].match(/value="([^"]*)"/)?.[1] ?? '';
        const expanded = /\bexpanded\b/.test(modalLines[i]);
        return { uid, value, expanded };
      }
    }
    return null;
  };

  const productLine = findComboAfterLabel('所属产线');
  const system = findComboAfterLabel('所属系统');
  const cascader = findComboAfterLabel('模块 - 微服务');
  const endType = findComboAfterLabel('所属端');

  const confirmUid = modalLines.find((line) => /button "确定"/.test(line))?.match(/uid=([^\s]+)/)?.[1] || null;
  const cancelUid = modalLines.find((line) => /button "取消"/.test(line))?.match(/uid=([^\s]+)/)?.[1] || null;

  const menus = [];
  let currentMenu = null;
  let currentMenuIndent = -1;
  let lastItem = null;

  for (const line of modalLines) {
    const indent = line.match(/^(\s*)/)?.[1].length ?? 0;
    if (/\bmenu\b/.test(line) && !/\bmenuitem\b/.test(line)) {
      currentMenu = [];
      currentMenuIndent = indent;
      lastItem = null;
      menus.push(currentMenu);
      continue;
    }
    if (currentMenu && indent <= currentMenuIndent) {
      currentMenu = null;
      lastItem = null;
    }
    if (!currentMenu) continue;
    const itemMatch = line.match(/uid=([^\s]+)\s+menuitem "([^"]+)"/);
    if (itemMatch) {
      const description = line.match(/description="([^"]*)"/)?.[1] || null;
      lastItem = {
        uid: itemMatch[1],
        name: itemMatch[2],
        description,
        expanded: /\bexpanded\b/.test(line),
        checkboxUid: null,
        checked: /\bchecked\b/.test(line),
      };
      currentMenu.push(lastItem);
      continue;
    }
    if (lastItem && /\bcheckbox\b/.test(line)) {
      const cbUid = line.match(/uid=([^\s]+)/)?.[1] || null;
      if (cbUid) {
        lastItem.checkboxUid = cbUid;
        lastItem.checked = /\bchecked\b/.test(line);
      }
    }
  }

  return {
    open: true,
    productLine: productLine?.value || '',
    system: system?.value || '',
    endType: endType?.value || '',
    cascaderUid: cascader?.uid || null,
    cascaderValue: cascader?.value || '',
    cascaderExpanded: Boolean(cascader?.expanded),
    confirmUid,
    cancelUid,
    menus,
  };
}

export function findServiceMenuOption(menuItems, { service, namespace }) {
  const normSvc = String(service || '').trim();
  const normNs = namespace ? String(namespace).trim() : null;
  const matches = menuItems.filter((item) => {
    const parsed = item.name.match(/^([^\s（()）]+)\s*[（(]([^）)]+)[）)]$/);
    const itemSvc = parsed ? parsed[1].trim() : (item.description || item.name).trim();
    const itemNs = parsed ? parsed[2].trim() : null;
    if (itemSvc !== normSvc && item.description !== normSvc && item.name !== normSvc) return false;
    if (normNs && itemNs && itemNs !== normNs) return false;
    return true;
  });
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new Error(`模块下存在多个同名微服务，请通过 --namespace 或完整名称指定：${matches.map((m) => m.name).join('、')}`);
  }
  return null;
}

async function createChromeMcpClient() {
  const [{ Client }, { StdioClientTransport }] = await Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),
    import('@modelcontextprotocol/sdk/client/stdio.js'),
  ]);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      mcpEntry,
      '--autoConnect',
      '--no-usage-statistics',
      '--no-performance-crux',
      '--no-category-network',
      '--no-category-performance',
      '--no-category-memory',
      '--no-category-emulation',
    ],
    stderr: 'pipe',
  });
  transport.stderr?.on('data', () => {});
  const client = new Client({ name: 'iteration-workbench-qingzhou', version: '0.1.0' });
  await client.connect(transport);
  return {
    async call(name, args = {}) {
      const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 60000 });
      if (result.isError) {
        const msg = textOf(result).slice(0, 400);
        throw new Error(name === 'list_pages'
          ? `连接本机 Chrome 失败，请确认 Chrome 已开启远程调试并在授权弹窗中点击 Allow：${msg}`
          : `Chrome 操作 ${name} 失败：${msg}`);
      }
      return result;
    },
    async close() {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
    },
  };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function ensureQingzhouBackendTask({
  requirementId,
  module: targetModule,
  service: rawService,
  namespace: rawNamespace,
  dryRun = false,
  tabKey = QINGZHOU_TAB_KEY,
  mcpClient = null,
} = {}) {
  const reqId = String(requirementId || '').trim();
  if (!/^\d{6,20}$/.test(reqId)) {
    throw new Error(`需求 ID 格式非法（应为飞书数字工作项 ID）：${reqId}`);
  }
  const spec = normalizeServiceSpec(rawService, rawNamespace);
  const feishuUrl = `https://project.feishu.cn/xlb/story/detail/${reqId}?tabKey=${encodeURIComponent(tabKey)}`;
  const tasksUrl = `https://z.xlbsoft.com/workList/tasks?workItemId=${reqId}`;

  const ownsClient = !mcpClient;
  const conn = mcpClient || await createChromeMcpClient();
  let createdPageId = null;

  try {
    const beforeIds = new Set(browserPages(await conn.call('list_pages')).map((p) => p.id));
    const opened = await conn.call('new_page', { url: feishuUrl, background: true, timeout: 30000 });
    const created = browserPages(opened).filter((p) => !beforeIds.has(p.id));
    createdPageId = created[0]?.id ?? null;
    if (!Number.isInteger(createdPageId)) {
      throw new Error('未能在 Chrome 中新建飞书需求临时标签页。');
    }
    await conn.call('select_page', { pageId: createdPageId, bringToFront: false });

    let snap = '';
    let clickedTab = false;
    let clickedBackendTab = false;
    for (let attempt = 0; attempt < 20; attempt++) {
      await delay(1000);
      snap = textOf(await conn.call('take_snapshot', { pageId: createdPageId, verbose: false }));
      if (snap.includes(QINGZHOU_IFRAME_HOST) && findBackendAddTaskUid(snap)) break;
      if (snap.includes(QINGZHOU_IFRAME_HOST) && !clickedBackendTab) {
        const backendLine = extractQingzhouIframeLines(snap).find((line) => /"后端"\s*$/.test(line) && /uid=/.test(line));
        const backendUid = backendLine?.match(/uid=([^\s]+)/)?.[1];
        if (backendUid) {
          clickedBackendTab = true;
          await conn.call('click', { pageId: createdPageId, uid: backendUid }).catch(() => {});
          continue;
        }
      }
      if (!clickedTab && attempt >= 3 && !snap.includes(QINGZHOU_IFRAME_HOST)) {
        const qzLine = snap.split('\n').find((line) => /"轻舟"\s*$/.test(line) && /uid=/.test(line));
        const qzUid = qzLine?.match(/uid=([^\s]+)/)?.[1];
        if (qzUid) {
          clickedTab = true;
          await conn.call('click', { pageId: createdPageId, uid: qzUid }).catch(() => {});
        }
      }
    }

    if (!snap.includes(QINGZHOU_IFRAME_HOST)) {
      throw new Error('未加载到飞书页面内的「轻舟」插件 iframe，请确认 Chrome 已登录飞书项目并具备该需求权限。');
    }

    const existingRows = parseQingzhouBackendRows(snap, reqId);
    const existing = matchBackendRow(existingRows, { module: targetModule, service: spec.service });
    if (existing) {
      return {
        ok: true,
        action: 'reused',
        alreadyExists: true,
        requirementId: reqId,
        module: existing.module || targetModule || null,
        service: spec.service,
        namespace: spec.namespace,
        row: existing,
        existingRows,
        feishuUrl,
        tasksUrl,
      };
    }

    const addUid = findBackendAddTaskUid(snap);
    if (!addUid) {
      throw new Error('未在「轻舟 → 后端」区域找到「+ 新增任务」按钮。');
    }

    if (dryRun) {
      return {
        ok: true,
        action: 'dry_run',
        alreadyExists: false,
        requirementId: reqId,
        module: targetModule || null,
        service: spec.service,
        namespace: spec.namespace,
        backendAddUid: addUid,
        existingRows,
        feishuUrl,
        tasksUrl,
      };
    }

    // Open the "+ 新增任务" modal under 后端.
    await conn.call('click', { pageId: createdPageId, uid: addUid });
    let modal = { open: false, menus: [] };
    for (let attempt = 0; attempt < 8; attempt++) {
      await delay(500);
      snap = textOf(await conn.call('take_snapshot', { pageId: createdPageId, verbose: false }));
      modal = parseAddTaskModal(snap);
      if (modal.open && modal.cascaderUid) break;
    }
    if (!modal.open || !modal.cascaderUid) {
      throw new Error('点击「+ 新增任务」后未打开「新增任务」弹窗或未找到「模块 - 微服务」选择器。');
    }
    if (modal.endType && modal.endType !== '后端') {
      if (modal.cancelUid) await conn.call('click', { pageId: createdPageId, uid: modal.cancelUid }).catch(() => {});
      throw new Error(`弹窗「所属端」为「${modal.endType}」而非「后端」，已安全取消。`);
    }

    // Open the "模块 - 微服务" cascading menu.
    await conn.call('click', { pageId: createdPageId, uid: modal.cascaderUid });
    for (let attempt = 0; attempt < 8; attempt++) {
      await delay(400);
      snap = textOf(await conn.call('take_snapshot', { pageId: createdPageId, verbose: false }));
      modal = parseAddTaskModal(snap);
      if (modal.menus.length >= 1 && modal.menus[0].length > 0) break;
    }
    const moduleItems = modal.menus[0] || [];
    if (!moduleItems.length) {
      throw new Error('未读取到「模块 - 微服务」一级模块列表。');
    }

    const candidateModules = targetModule
      ? moduleItems.filter((item) => item.name === targetModule)
      : moduleItems;
    if (targetModule && !candidateModules.length) {
      throw new Error(`未找到指定模块「${targetModule}」，可选模块：${moduleItems.map((m) => m.name).join('、')}`);
    }

    let matchedModule = null;
    let matchedService = null;
    const allDiscoveredServices = [];

    for (const modItem of candidateModules) {
      // Re-resolve UID from latest snapshot in case re-render shifted UIDs.
      const latestMod = (modal.menus[0] || []).find((m) => m.name === modItem.name) || modItem;
      await conn.call('click', { pageId: createdPageId, uid: latestMod.uid });
      for (let attempt = 0; attempt < 8; attempt++) {
        await delay(400);
        snap = textOf(await conn.call('take_snapshot', { pageId: createdPageId, verbose: false }));
        modal = parseAddTaskModal(snap);
        if (modal.menus.length >= 2 && modal.menus[1].length > 0) break;
      }
      const serviceItems = modal.menus[1] || [];
      for (const s of serviceItems) allDiscoveredServices.push(`${modItem.name} → ${s.name}`);
      const found = findServiceMenuOption(serviceItems, spec);
      if (found) {
        if (matchedService && !targetModule) {
          throw new Error(`微服务「${spec.service}」同时存在于多个模块（${matchedModule}、${modItem.name}），请通过 --module 显式指定模块。`);
        }
        matchedModule = modItem.name;
        matchedService = found;
        if (targetModule) break;
      }
    }

    if (!matchedService) {
      throw new Error(`未找到微服务「${rawService}」。当前可选：${allDiscoveredServices.join('；') || '无'}`);
    }

    // If we scanned past the matched module, re-select the matched module so menu[1] matches it.
    if (!targetModule && candidateModules.length > 1 && matchedModule !== candidateModules.at(-1)?.name) {
      const latestMod = (modal.menus[0] || []).find((m) => m.name === matchedModule);
      if (latestMod) {
        await conn.call('click', { pageId: createdPageId, uid: latestMod.uid });
        await delay(500);
        snap = textOf(await conn.call('take_snapshot', { pageId: createdPageId, verbose: false }));
        modal = parseAddTaskModal(snap);
        matchedService = findServiceMenuOption(modal.menus[1] || [], spec);
      }
    }

    // Click the checkbox inside the target microservice menuitem.
    const selectUid = matchedService.checkboxUid || matchedService.uid;
    await conn.call('click', { pageId: createdPageId, uid: selectUid });
    await delay(500);
    snap = textOf(await conn.call('take_snapshot', { pageId: createdPageId, verbose: false }));
    modal = parseAddTaskModal(snap);
    if (!modal.confirmUid) {
      throw new Error('选择微服务后未找到「确定」按钮。');
    }

    // Submit the modal!
    await conn.call('click', { pageId: createdPageId, uid: modal.confirmUid });

    // Wait until dialog closes and the created row appears in the backend table.
    let createdRow = null;
    for (let attempt = 0; attempt < 15; attempt++) {
      await delay(800);
      snap = textOf(await conn.call('take_snapshot', { pageId: createdPageId, verbose: false }));
      const currentModal = parseAddTaskModal(snap);
      const rows = parseQingzhouBackendRows(snap, reqId);
      const foundRow = matchBackendRow(rows, { module: matchedModule, service: spec.service });
      if (!currentModal.open && foundRow) {
        createdRow = foundRow;
        break;
      }
    }

    if (!createdRow) {
      throw new Error('已点击「确定」，但在等待时间内未在「轻舟 → 后端」表格中核实到新任务行，请先刷新轻舟任务列表核对后再重试，避免重复创建。');
    }

    return {
      ok: true,
      action: 'created',
      alreadyExists: false,
      requirementId: reqId,
      productLine: modal.productLine,
      system: modal.system,
      module: matchedModule,
      service: spec.service,
      namespace: spec.namespace,
      selectedLabel: matchedService.name,
      row: createdRow,
      feishuUrl,
      tasksUrl,
    };
  } finally {
    if (Number.isInteger(createdPageId)) {
      await conn.call('close_page', { pageId: createdPageId }).catch(() => {});
    }
    if (ownsClient) {
      await conn.close();
    }
  }
}
