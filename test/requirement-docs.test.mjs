import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectRequirementDocs, resolveRequirementLocalFile, sanitizeExternalUrl } from '../lib/requirement-docs.mjs';
import { buildNodeWorkerPrompt } from '../lib/worker-pool.mjs';

test('sanitizeExternalUrl 截断中文标点与尾随括号', () => {
  assert.equal(
    sanitizeExternalUrl('https://gaor4awyz1u.feishu.cn/docx/Zz52dmj2ooNIxOxu1Gnc8HINnVh（2026-12-17）'),
    'https://gaor4awyz1u.feishu.cn/docx/Zz52dmj2ooNIxOxu1Gnc8HINnVh',
  );
  assert.equal(sanitizeExternalUrl('javascript:alert(1)'), '');
});

test('collectRequirementDocs 全量聚合飞书文档与本地产物并过滤误填与路径穿越', () => {
  const root = mkdtempSync(join(tmpdir(), 'wb-req-docs-'));
  try {
    const reqDir = join(root, 'iterations', '20270111', 'reqs', '7201712139');
    mkdirSync(join(reqDir, 'feishu'), { recursive: true });
    writeFileSync(join(reqDir, '01-clarify.md'), '# 澄清\n关联参考：[关联表格](https://gaor4awyz1u.feishu.cn/sheets/Sht123456)\n', 'utf8');
    writeFileSync(
      join(reqDir, '02-design.md'),
      '# 设计方案\n已写回飞书设计文档：https://gaor4awyz1u.feishu.cn/docx/Zz52dmj2ooNIxOxu1Gnc8HINnVh（已确认）\n报错排查：https://open.feishu.cn/search?code=123\n',
      'utf8',
    );
    writeFileSync(join(reqDir, 'feishu', 'arch.mmd'), 'flowchart LR\nA-->B\n', 'utf8');
    writeFileSync(join(reqDir, 'feishu', 'preview_arch.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(join(root, 'iterations', '20270111', '02-cross-impact-matrix.md'), '# 矩阵\n', 'utf8');

    // 构造一个带新增内部设计文档的模拟 worktree git 仓
    const wtRepo = join(root, '.worktrees', '7201712139', 'erp-mall');
    mkdirSync(join(wtRepo, 'docs'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: wtRepo });
    writeFileSync(join(wtRepo, 'docs', 'new-internal-design.md'), '# 仓库内部设计\n', 'utf8');

    const item = {
      id: '7201712139',
      version: '20270111',
      title: '测试需求',
      productDoc: 'https://gaor4awyz1u.feishu.cn/wiki/WOPdwHjTXi7MHWkBBsNclEFZnoe',
      minutesUrl: 'https://project.feishu.cn/xlb/story/detail/7201712139', // 故意模拟原单误填为妙记
      source: { url: 'https://project.feishu.cn/xlb/story/detail/7201712139' },
      dag: { nodes: {} },
    };

    const res = collectRequirementDocs({
      item,
      workspaceRoot: root,
      releaseDoc: { url: 'https://gaor4awyz1u.feishu.cn/docx/RelDoc999' },
    });

    // 飞书文档应含：原单、PRD、设计文档、发版文档、关联表格；排除 open.feishu.cn；不重复出现原单
    const urls = res.feishuDocs.map((d) => d.url);
    assert.ok(urls.includes('https://project.feishu.cn/xlb/story/detail/7201712139'));
    assert.ok(urls.includes('https://gaor4awyz1u.feishu.cn/wiki/WOPdwHjTXi7MHWkBBsNclEFZnoe'));
    assert.ok(urls.includes('https://gaor4awyz1u.feishu.cn/docx/Zz52dmj2ooNIxOxu1Gnc8HINnVh'));
    assert.ok(urls.includes('https://gaor4awyz1u.feishu.cn/docx/RelDoc999'));
    assert.ok(urls.includes('https://gaor4awyz1u.feishu.cn/sheets/Sht123456'));
    assert.equal(urls.filter((u) => u.includes('7201712139')).length, 1);
    assert.equal(urls.some((u) => u.includes('open.feishu.cn')), false);

    // 本地文档应包含核心 md、feishu/ 图表与图片、worktree 新增 md、迭代共享矩阵
    const keys = res.localDocs.map((d) => d.key);
    assert.ok(keys.includes('req:01-clarify.md'));
    assert.ok(keys.includes('req:02-design.md'));
    assert.ok(keys.includes('req:feishu/arch.mmd'));
    assert.ok(keys.includes('req:feishu/preview_arch.png'));
    assert.ok(keys.includes('wt:erp-mall:docs/new-internal-design.md'));
    assert.ok(keys.includes('iter:02-cross-impact-matrix.md'));

    // 安全白名单读取校验
    const resolved = resolveRequirementLocalFile({ item, workspaceRoot: root, key: 'wt:erp-mall:docs/new-internal-design.md' });
    assert.equal(resolved?.name, 'new-internal-design.md');
    assert.equal(resolveRequirementLocalFile({ item, workspaceRoot: root, key: 'req:../../etc/passwd' }), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('支持归档库中的设计/接口/测试三篇飞书文档识别与奥卡姆剃刀提示词', () => {
  const root = mkdtempSync(join(tmpdir(), 'wb-req-3docs-'));
  try {
    const reqDir = join(root, 'iterations', '20270111', 'reqs', '7201712139');
    mkdirSync(reqDir, { recursive: true });
    writeFileSync(join(reqDir, '02-design.md'), '# 设计\n', 'utf8');
    writeFileSync(join(reqDir, '02b-api-contract.md'), '# 接口\n', 'utf8');
    writeFileSync(join(reqDir, '05-test-report.md'), '# 自测报告\n', 'utf8');

    const wbRoot = join(root, 'wb');
    mkdirSync(join(wbRoot, '.local'), { recursive: true });
    writeFileSync(
      join(wbRoot, '.local', 'document-archive.json'),
      JSON.stringify({
        iterations: {
          20270111: {
            requirements: {
              7201712139: {
                title: '置顶商品选品与导入',
                documents: [
                  { title: '置顶商品选品与导入-设计文档', docType: 'design', token: 'DocDesign1', url: 'https://gaor4awyz1u.feishu.cn/docx/DocDesign1' },
                  { title: '置顶商品选品与导入-接口文档', docType: 'api', token: 'DocApi2', url: 'https://gaor4awyz1u.feishu.cn/docx/DocApi2' },
                  { title: '置顶商品选品与导入-测试文档', docType: 'test', token: 'DocTest3', url: 'https://gaor4awyz1u.feishu.cn/docx/DocTest3' },
                ],
              },
            },
          },
        },
      }),
      'utf8',
    );

    const item = { id: '7201712139', version: '20270111', title: '置顶商品选品与导入', dag: { nodes: {} } };
    const res = collectRequirementDocs({ item, workspaceRoot: root, rootDir: wbRoot });
    const byCat = Object.fromEntries(res.feishuDocs.map((d) => [d.category, d]));
    assert.equal(byCat.design?.badge, '设计文档');
    assert.equal(byCat.api?.badge, '接口文档');
    assert.equal(byCat.test?.badge, '测试文档');

    const localByKey = Object.fromEntries(res.localDocs.map((d) => [d.key, d]));
    assert.equal(localByKey['req:02b-api-contract.md']?.group, 'core');
    assert.equal(localByKey['req:05-test-report.md']?.group, 'core');

    const designPrompt = buildNodeWorkerPrompt(item, 'n3b_design_doc', { workspaceRoot: root });
    assert.match(designPrompt, /奥卡姆剃刀/);
    assert.match(designPrompt, /设计文档/);
    assert.match(designPrompt, /接口文档/);

    const backendOnlyItem = {
      ...item,
      deliveryMode: 'backend',
      detectedSurfaces: { java: true, pc: false, app: false, source: 'manual' },
    };
    const testPrompt = buildNodeWorkerPrompt(backendOnlyItem, 'n7c_test_debug_loop', { workspaceRoot: root });
    assert.match(testPrompt, /奥卡姆剃刀/);
    assert.match(testPrompt, /Qoder 实跑的自测流程与报告/);
    assert.match(testPrompt, /05-test-report\.md/);
    assert.doesNotMatch(testPrompt, /必须主动打开内置浏览器/);

    const fullstackItem = {
      ...item,
      deliveryMode: 'fullstack',
      detectedSurfaces: { java: true, pc: true, app: false, source: 'manual' },
    };
    const feTestPrompt = buildNodeWorkerPrompt(fullstackItem, 'n7c_test_debug_loop', { workspaceRoot: root });
    assert.match(feTestPrompt, /必须主动打开内置浏览器/);
    assert.match(feTestPrompt, /waiting_human/);
    assert.match(feTestPrompt, /严禁只测完接口就把页面甩给 QA/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
