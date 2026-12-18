import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../lib/store.mjs';
import { SCOPE } from '../lib/workflow.mjs';
import { createV2Router } from '../lib/v2-api.mjs';
import {
  addPrdPointComment,
  buildPrdAiReviewPrompt,
  buildPrdCommentElements,
  confirmAndResolvePrdComment,
  markPrdReviewPassed,
  normalizePrdComment,
  normalizeStoredPrdReview,
  notifyPmInFeishuGroup,
  savePrdReviewConfig,
  summarizePrdComments,
  syncPrdComments,
} from '../lib/prd-review.mjs';

function makeReq(id, overrides = {}) {
  return {
    id,
    title: '货补产品解决方案 V2.0',
    version: '20270111',
    department: SCOPE.department || 'SOM',
    ownerId: SCOPE.ownerId || 'u-test',
    category: 'active',
    statusLabel: '预审中',
    source: {
      method: 'efficiency_mcp',
      url: `https://project.feishu.cn/xlb/story/detail/${id}`,
      recordedAt: '2026-12-16T10:00:00.000Z',
    },
    iterationMembership: { status: 'active', version: '20270111', checkedAt: '2026-12-16T10:00:00.000Z' },
    steps: { sync: { status: 'done', evidence: '已同步' } },
    ...overrides,
  };
}

function createFakeLarkRunner() {
  const calls = [];
  const state = {
    comments: [
      {
        comment_id: 'c-1',
        is_solved: false,
        is_whole: false,
        quote: '货补消耗优先级引擎（8级）',
        user_id: 'ou_dev_me',
        reply_list: {
          replies: [
            { reply_id: 'r-1', user_id: 'ou_dev_me', user_name: '蔡敏', content: { elements: [{ type: 'text_run', text_run: { text: '【待确认·口径不一致】层级数全文有四种说法。\n建议：统一为8级+1兜底' } }] } },
            { reply_id: 'r-2', user_id: 'ou_pm_lin', user_name: '林晓峰', content: { elements: [{ type: 'text_run', text_run: { text: '已更新为8个消耗层级+1个兜底出口。' } }] } },
          ],
        },
      },
    ],
  };

  const runLark = async (args) => {
    calls.push(args);
    const key = `${args[0]} ${args[1]}`;
    if (key === 'contact +search-user') {
      if (args.includes('me')) return { data: { users: [{ open_id: 'ou_dev_me', name: '蔡敏' }] } };
      return { data: { users: [{ open_id: 'ou_pm_lin', name: '林晓峰' }] } };
    }
    if (key === 'drive +list-comments') {
      return { data: { items: state.comments } };
    }
    if (key === 'drive +add-comment') {
      const contentArg = args[args.indexOf('--content') + 1];
      const elems = JSON.parse(contentArg);
      const quoteIdx = args.indexOf('--selection-with-ellipsis');
      state.comments.push({
        comment_id: `c-${state.comments.length + 1}`,
        is_solved: false,
        is_whole: false,
        quote: quoteIdx >= 0 ? args[quoteIdx + 1] : '',
        user_id: 'ou_dev_me',
        reply_list: {
          replies: [{ reply_id: 'r-new', user_id: 'ou_dev_me', user_name: '蔡敏', content: { elements: elems } }],
        },
      });
      return { data: { comment_id: `c-${state.comments.length}` } };
    }
    if (key === 'drive +add-reply') {
      return { data: { reply_id: 'r-reply' } };
    }
    if (key === 'drive +resolve-comment') {
      const cid = args[args.indexOf('--comment-id') + 1];
      const hit = state.comments.find((c) => c.comment_id === cid);
      if (hit) hit.is_solved = true;
      return { data: { ok: true } };
    }
    if (key === 'im +chat-create') {
      return { data: { chat_id: 'oc_prd_review_123' } };
    }
    if (key === 'im chat.members') {
      return { data: { invalid_id_list: [] } };
    }
    if (key === 'im +messages-send') {
      return { data: { message_id: 'om_sent_999' } };
    }
    return {};
  };

  return { runLark, calls };
}

test('buildPrdCommentElements formats structured tag, problem, suggestion and @mention', () => {
  const res = buildPrdCommentElements({
    tag: '待确认·口径不一致',
    problem: '第3.2节写15分钟，流程图写10分钟',
    suggestion: '统一为15分钟',
    mentionOpenId: 'ou_pm_lin',
  });
  assert.equal(res.tag, '【待确认·口径不一致】');
  assert.equal(res.elements[0].type, 'mention_user');
  assert.equal(res.elements[0].text, 'ou_pm_lin');
  assert.match(res.plainText, /^【待确认·口径不一致】第3\.2节写15分钟/);
  assert.match(res.plainText, /建议：统一为15分钟/);
});

test('PRD point-to-point review lifecycle: bind -> sync -> comment -> notify group @PM -> confirm & resolve', async () => {
  const store = new Store(':memory:');
  store.import([makeReq('7400001001')]);
  const { runLark, calls } = createFakeLarkRunner();

  const saved = await savePrdReviewConfig(
    store,
    '7400001001',
    { prdUrl: 'https://gaor4awyz1u.feishu.cn/wiki/HtEtwelVpisaGxkvtBycdqoGnZf', pmName: '林晓峰' },
    { runLark },
  );
  assert.equal(saved.pmOpenId, 'ou_pm_lin');

  const synced = await syncPrdComments(store, '7400001001', {}, { runLark });
  assert.equal(synced.summary.total, 1);
  assert.equal(synced.summary.pmReplied, 1);
  assert.equal(synced.comments[0].state, 'pm_replied');
  assert.equal(synced.comments[0].tag, '【待确认·口径不一致】');

  const added = await addPrdPointComment(store, '7400001001', {
    blockId: 'blk_123',
    quote: '字段名称',
    tag: '【出参缺关键字段】',
    problem: '缺少货补单号与行明细ID',
    suggestion: '补充货补单号+行ID作为幂等主键',
    mentionPm: true,
  }, { runLark });
  assert.equal(added.prdReview.summary.total, 2);
  assert.equal(added.prdReview.summary.unreplied, 1);
  assert.equal(added.prdReview.summary.pmReplied, 1);

  const notified = await notifyPmInFeishuGroup(store, '7400001001', {}, { runLark });
  assert.equal(notified.createdGroup, true);
  assert.equal(notified.chatId, 'oc_prd_review_123');
  assert.match(notified.messageText, /<at user_id="ou_pm_lin">林晓峰<\/at>/);
  assert.ok(calls.some((c) => c[0] === 'im' && c[1] === '+chat-create' && c.includes('--as') && c.includes('bot')));
  assert.ok(calls.some((c) => c[0] === 'im' && c[1] === 'chat.members' && c.includes('user')));

  const resolved = await confirmAndResolvePrdComment(store, '7400001001', {
    commentId: 'c-1',
    confirmNote: '研发已二次确认，按8级+1兜底落地',
  }, { runLark });
  assert.equal(resolved.keptVisibleInFeishu, true);
  assert.equal(resolved.prdReview.summary.resolved, 1);
  assert.equal(resolved.prdReview.summary.pmReplied, 0);
  // 严禁默认隐藏/删除飞书历史评论：确认时只楼下回复留痕，不调 drive +resolve-comment
  assert.equal(calls.some((c) => c[0] === 'drive' && c[1] === '+resolve-comment'), false);
  assert.equal(calls.some((c) => c[0] === 'drive' && c[1] === '+add-reply' && c.includes('c-1')), true);

  const prompt = buildPrdAiReviewPrompt(store.get('7400001001'), { wbCliCommand: 'wb' });
  assert.match(prompt, /docs \+fetch/);
  assert.match(prompt, /wb prd-comment 7400001001/);
  assert.match(prompt, /wb prd-pass 7400001001/);

  // Pass without issues completes both n2a_prd_review and n2b_prd_confirm without forcing comments or group
  store.import([makeReq('7400001002', { productDoc: 'https://gaor4awyz1u.feishu.cn/wiki/clean', productManager: '马正安' })]);
  const passed = markPrdReviewPassed(store, '7400001002', { note: 'PRD 逻辑清晰无问题，直接放行' });
  assert.equal(passed.verdict, 'passed_no_issues');
  assert.equal(passed.pmName, '马正安');
  const dagNodes = store.getDagNodes('7400001002');
  assert.equal(dagNodes.n2a_prd_review.status, 'done');
  assert.equal(dagNodes.n2b_prd_confirm.status, 'done');
  store.close();
});

test('V2.5 snapshot classifies todo / in_progress / done buckets and serves PRD review endpoints', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'wb-v25-prd-'));
  const store = new Store(':memory:');
  store.import([
    makeReq('7400002001'), // todo (0/1 step done)
    makeReq('7400002002', {
      steps: {
        sync: { status: 'done', evidence: 'ok' },
        confirm: { status: 'done', evidence: 'ok' },
        documents: { status: 'done', evidence: 'ok' },
      },
    }), // in_progress
    makeReq('7400002003', { category: 'completed' }), // done
  ]);
  const { runLark } = createFakeLarkRunner();
  const v2 = createV2Router({ store, rootDir: tmpDir, prdReviewDeps: { runLark } });

  const server = http.createServer(async (req, res) => {
    const host = req.headers.host || '127.0.0.1';
    const url = new URL(req.url, `http://${host}`);
    const send = (st, d) => { res.writeHead(st, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(d)); };
    await v2.handle(req, res, url, host, send);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const snapRes = await (await fetch(`${baseUrl}/api/v2/snapshot`)).json();
    assert.equal(snapRes.result.stats.todo, 1);
    assert.equal(snapRes.result.stats.inProgress, 1);
    assert.equal(snapRes.result.stats.done, 1);

    const cfgRes = await (await fetch(`${baseUrl}/api/v2/requirements/7400002001/prd/config`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prdUrl: 'https://gaor4awyz1u.feishu.cn/wiki/test', pmName: '林晓峰' }),
    })).json();
    assert.equal(cfgRes.ok, true);
    assert.equal(cfgRes.result.prdReview.pmOpenId, 'ou_pm_lin');

    const promptRes = await (await fetch(`${baseUrl}/api/v2/requirements/7400002001/prd/prompt`)).json();
    assert.equal(promptRes.ok, true);
    assert.match(promptRes.result.prompt, /PRD 点对点评论预审任务/);
  } finally {
    await new Promise((r) => server.close(r));
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('全文评论(isWhole)仅展示参考，不计入待产品回复也不阻塞二次确认', () => {
  const localPmReplied = normalizePrdComment({
    comment_id: 'loc-1',
    is_whole: false,
    is_solved: false,
    quote: '用户选择承担部门',
    reply_list: {
      replies: [
        { reply_id: 'r1', user_id: 'ou_dev', create_time: '1700000001', content: { elements: [{ type: 'text_run', text_run: { text: '【待确认】请确认口径' } }] } },
        { reply_id: 'r2', user_id: 'ou_pm', create_time: '1700000002', content: { elements: [{ type: 'text_run', text_run: { text: '报损原因也加入批量修改' } }] } },
      ],
    },
  }, { myOpenId: 'ou_dev' });

  const wholeComment = normalizePrdComment({
    comment_id: 'whole-1',
    is_whole: true,
    is_solved: false,
    reply_list: {
      replies: [
        { reply_id: 'r3', user_id: 'ou_other', create_time: '1700000003', content: { elements: [{ type: 'text_run', text_run: { text: '【评分复核】全文备注' } }] } },
      ],
    },
  }, { myOpenId: 'ou_dev' });

  assert.equal(localPmReplied.state, 'pm_replied');
  assert.equal(wholeComment.isWhole, true);
  assert.equal(wholeComment.state, 'info');

  const summary = summarizePrdComments([localPmReplied, wholeComment]);
  assert.deepEqual(summary, { total: 1, unreplied: 0, pmReplied: 1, resolved: 0, wholeCount: 1 });

  const normalized = normalizeStoredPrdReview({
    prdUrl: 'https://gaor4awyz1u.feishu.cn/wiki/test',
    summary: { total: 2, unreplied: 1, pmReplied: 1, resolved: 0 },
    comments: [{ ...wholeComment, state: 'unreplied' }, localPmReplied],
  });
  assert.equal(normalized.summary.unreplied, 0);
  assert.equal(normalized.summary.pmReplied, 1);
  assert.equal(normalized.summary.wholeCount, 1);
  assert.equal(normalized.comments[0].commentId, 'loc-1');
  assert.equal(normalized.comments[1].state, 'info');
});
