import test from 'node:test';
import assert from 'node:assert/strict';
import {
  findBackendAddTaskUid,
  parseQingzhouBackendRows,
  matchBackendRow,
  normalizeServiceSpec,
  parseAddTaskModal,
  findServiceMenuOption,
  ensureQingzhouBackendTask,
} from '../lib/qingzhou-chrome.mjs';
import { runWbCommand } from '../lib/wb-cli.mjs';

const sampleSnapshotWithRow = `
uid=1_0 RootWebArea "统配售后 - 飞书项目"
  uid=5_12 Iframe
    uid=5_13 RootWebArea url="https://projectplg.feishupkg.com/b/plugin/pkg/MII_69A014D411820BBC/14/dashboard_web_01py9t/"
      uid=6_3 "前端-PC"
      uid=6_4 "前端-APP"
      uid=6_5 "前端-小程序"
      uid=6_6 "POS端-QT"
      uid=6_7 "数仓"
      uid=6_8 "后端"
      uid=6_9 "前端-PC"
      uid=6_10 button "+ 新增任务"
      uid=6_11 "📋"
      uid=6_12 "暂无数据"
      uid=6_13 "后端"
      uid=6_14 button "+ 新增任务"
      uid=6_15 "工作项ID"
      uid=6_16 "类型"
      uid=6_17 "产品线"
      uid=6_18 "系统"
      uid=6_19 "模块"
      uid=6_20 "微服务"
      uid=6_21 "代码仓库"
      uid=6_22 "所属端"
      uid=6_23 "开发人员"
      uid=6_24 "测试人员"
      uid=6_25 "创建时间"
      uid=6_26 "操作"
      uid=6_27 button "7171152641"
      uid=6_28 "需求"
      uid=6_29 "门店数字化"
      uid=6_30 "SOM门店营运管理"
      uid=6_31 "erp-mall"
      uid=6_32 "erp-mall"
      uid=6_33 button "erp-mall"
      uid=6_34 "后端"
      uid=6_35 "2026/11/30 11:02:22"
      uid=6_36 button "删除"
`;

const sampleModalOpen = `
uid=1_0 RootWebArea "统配售后 - 飞书项目"
  uid=5_12 Iframe
    uid=5_13 RootWebArea url="https://projectplg.feishupkg.com/b/plugin/pkg/MII_69A014D411820BBC/14/dashboard_web_01py9t/"
      uid=6_13 "后端"
      uid=6_14 button "+ 新增任务"
      uid=6_35 dialog "新增任务" modal
        uid=6_39 form
          uid=6_40 "所属产线"
          uid=6_41 combobox expandable haspopup="listbox" value="门店数字化 门店数字化"
          uid=6_43 "所属系统"
          uid=6_44 combobox expandable haspopup="listbox" value="SOM门店营运管理 SOM门店营运管理"
          uid=6_45 "模块 - 微服务"
          uid=6_46 combobox expandable expanded haspopup="listbox" value="请选择模块或微服务"
            uid=6_47 textbox "请选择模块或微服务" focusable focused
          uid=6_48 "所属端"
          uid=6_49 combobox expandable haspopup="listbox" value="后端"
        uid=7_0 menu orientation="vertical"
          uid=7_1 menuitem "erp-mall" expandable expanded haspopup="menu"
          uid=7_3 menuitem "som" expandable haspopup="menu"
            uid=7_4 checkbox
        uid=8_0 menu orientation="vertical"
          uid=8_1 menuitem "erp-mall（erp）" description="erp-mall" expandable
            uid=8_2 checkbox
          uid=8_3 menuitem "erp-mall-read（erp）" description="erp-mall-read" expandable
            uid=8_4 checkbox
        uid=6_50 button "取消"
        uid=6_51 button "确定"
`;

test('Qingzhou iframe parsers locate backend Add Task button (ignoring frontend) and parse backend rows & modal', () => {
  assert.equal(findBackendAddTaskUid(sampleSnapshotWithRow), '6_14');
  const rows = parseQingzhouBackendRows(sampleSnapshotWithRow, '7171152641');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].module, 'erp-mall');
  assert.equal(rows[0].service, 'erp-mall');
  assert.equal(rows[0].endType, '后端');
  assert.equal(rows[0].createdAt, '2026/11/30 11:02:22');
  assert.ok(matchBackendRow(rows, { module: 'erp-mall', service: 'erp-mall' }));
  assert.equal(matchBackendRow(rows, { module: 'erp-mall', service: 'erp-mall-read' }), null);

  assert.deepEqual(normalizeServiceSpec('erp-mall（erp）'), { service: 'erp-mall', namespace: 'erp' });
  assert.deepEqual(normalizeServiceSpec('erp-mall(som)'), { service: 'erp-mall', namespace: 'som' });

  const modal = parseAddTaskModal(sampleModalOpen);
  assert.equal(modal.open, true);
  assert.equal(modal.endType, '后端');
  assert.equal(modal.cascaderUid, '6_46');
  assert.equal(modal.confirmUid, '6_51');
  assert.equal(modal.menus.length, 2);
  const opt = findServiceMenuOption(modal.menus[1], normalizeServiceSpec('erp-mall（erp）'));
  assert.equal(opt.uid, '8_1');
  assert.equal(opt.checkboxUid, '8_2');

  // Ambiguous duplicate names across namespaces fail clearly unless namespace is specified.
  assert.throws(
    () => findServiceMenuOption([
      { uid: '1', name: 'dup（erp）', description: 'dup' },
      { uid: '2', name: 'dup（som）', description: 'dup' },
    ], normalizeServiceSpec('dup')),
    /多个同名微服务/,
  );
});

test('ensureQingzhouBackendTask reuses existing backend row idempotently and creates missing row via cascading selector', async () => {
  const closedPages = [];
  const clicks = [];
  let stage = 'empty';

  const emptySnap = sampleSnapshotWithRow.split('uid=6_27')[0];
  const modalInitial = sampleModalOpen.split('uid=7_0')[0] + '\n        uid=6_50 button "取消"\n        uid=6_51 button "确定"\n';
  const modalModules = sampleModalOpen.split('uid=8_0')[0] + '\n        uid=6_50 button "取消"\n        uid=6_51 button "确定"\n';

  const mockClient = {
    async call(name, args) {
      if (name === 'list_pages') return { structuredContent: { pages: [{ id: 1, url: 'https://project.feishu.cn/xlb/story/homepage' }] } };
      if (name === 'new_page') return { structuredContent: { pages: [{ id: 1, url: 'https://project.feishu.cn/xlb/story/homepage' }, { id: 9, url: args.url }] } };
      if (name === 'select_page') return { content: [{ type: 'text', text: 'ok' }] };
      if (name === 'close_page') { closedPages.push(args.pageId); return { content: [{ type: 'text', text: 'ok' }] }; }
      if (name === 'click') {
        clicks.push(args.uid);
        if (args.uid === '6_14') stage = 'modal';
        else if (args.uid === '6_46') stage = 'modules';
        else if (args.uid === '7_1') stage = 'services';
        else if (args.uid === '8_2') stage = 'selected';
        else if (args.uid === '6_51') stage = 'created';
        return { content: [{ type: 'text', text: 'ok' }] };
      }
      if (name === 'take_snapshot') {
        const text = stage === 'empty' ? emptySnap
          : stage === 'modal' ? modalInitial
          : stage === 'modules' ? modalModules
          : (stage === 'services' || stage === 'selected') ? sampleModalOpen
          : sampleSnapshotWithRow;
        return { content: [{ type: 'text', text }] };
      }
      throw new Error(`unexpected tool: ${name}`);
    },
    async close() {},
  };

  // 1. Missing row -> creates end-to-end and closes created tab.
  const created = await ensureQingzhouBackendTask({
    requirementId: '7171152641',
    module: 'erp-mall',
    service: 'erp-mall（erp）',
    mcpClient: mockClient,
  });
  assert.equal(created.action, 'created');
  assert.equal(created.alreadyExists, false);
  assert.equal(created.module, 'erp-mall');
  assert.equal(created.service, 'erp-mall');
  assert.deepEqual(clicks, ['6_14', '6_46', '7_1', '8_2', '6_51']);
  assert.deepEqual(closedPages, [9]);

  // 2. Existing row -> reuses without clicking anything.
  clicks.length = 0;
  const reused = await ensureQingzhouBackendTask({
    requirementId: '7171152641',
    module: 'erp-mall',
    service: 'erp-mall（erp）',
    mcpClient: mockClient,
  });
  assert.equal(reused.action, 'reused');
  assert.equal(reused.alreadyExists, true);
  assert.equal(clicks.length, 0);

  // 3. wb CLI dispatch wiring.
  let calledArgs = null;
  const cliOut = await runWbCommand(
    ['qingzhou-add-task', '7171152641', '--module', 'erp-mall', '--service', 'erp-mall（erp）', '--dry-run'],
    {
      rootDir: process.cwd(),
      qingzhouAddTaskFn: async (opts) => { calledArgs = opts; return { action: 'dry_run', ...opts }; },
    },
  );
  assert.equal(cliOut.ok, true);
  assert.equal(calledArgs.requirementId, '7171152641');
  assert.equal(calledArgs.module, 'erp-mall');
  assert.equal(calledArgs.service, 'erp-mall（erp）');
  assert.equal(calledArgs.dryRun, true);
});
