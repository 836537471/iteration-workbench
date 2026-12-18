import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getProfile } from './profile.mjs';
import { buildCrossPlatformEnv, execOptionsForBinary, resolveCliBinary } from './platform.mjs';

const execFileAsync = promisify(execFile);

export function resolveLarkCli() {
  return resolveCliBinary('lark-cli', { envVar: 'LARK_CLI_BIN' }) || 'lark-cli';
}

export async function runLarkCliJson(args, { execImpl = execFileAsync, larkBin = resolveLarkCli(), timeoutMs = 30000 } = {}) {
  const { stdout } = await execImpl(larkBin, args, {
    ...execOptionsForBinary(larkBin),
    env: buildCrossPlatformEnv(),
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
  const trimmed = String(stdout || '').trim();
  if (!trimmed) return {};
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1));
    }
    return { raw: trimmed };
  }
}

export function extractTagFromText(text = '') {
  const m = String(text || '').trim().match(/^(【[^】]{1,28}】)/);
  return m ? m[1] : '';
}

export function extractReplyText(reply = {}) {
  const elements = reply?.content?.elements || reply?.elements || [];
  if (Array.isArray(elements) && elements.length > 0) {
    return elements.map((el) => {
      if (el.type === 'text_run' || el.type === 'text') return el.text_run?.text || el.text || '';
      if (el.type === 'person' || el.type === 'mention_user') return `@${el.person?.user_name || el.person?.user_id || el.text || '相关人'}`;
      if (el.type === 'docs_link' || el.type === 'link') return el.docs_link?.url || el.link?.url || el.text || '';
      return el.text || '';
    }).join('').trim();
  }
  return String(reply?.text || reply?.body || '').trim();
}

export function buildPrdCommentElements({ tag = '【待确认·口径】', problem = '', suggestion = '', mentionOpenId = null } = {}) {
  const cleanTag = String(tag || '').trim();
  const formattedTag = cleanTag ? (cleanTag.startsWith('【') ? cleanTag : `【${cleanTag}】`) : '';
  const cleanProblem = String(problem || '').trim();
  const cleanSuggestion = String(suggestion || '').trim();
  if (!cleanProblem) throw new Error('请填写具体问题描述');
  const lines = [];
  lines.push(`${formattedTag}${cleanProblem}`);
  if (cleanSuggestion) lines.push(`建议：${cleanSuggestion}`);
  const elements = [];
  if (mentionOpenId) {
    elements.push({ type: 'mention_user', text: String(mentionOpenId) });
    elements.push({ type: 'text', text: ' ' });
  }
  elements.push({ type: 'text', text: lines.join('\n') });
  return { elements, plainText: lines.join('\n'), tag: formattedTag };
}

export function normalizePrdComment(raw = {}, { myOpenId = null, confirmedIds = null } = {}) {
  const commentId = String(raw.comment_id || raw.commentId || '');
  const isSolved = Boolean(raw.is_solved ?? raw.isSolved);
  const confirmedByReply = Boolean(confirmedIds && confirmedIds.has(commentId));
  const isWhole = Boolean(raw.is_whole ?? raw.isWhole);
  const quote = String(raw.quote || raw.anchor_text || raw.selection || '').trim();
  const rawReplies = raw.reply_list?.replies || raw.replies || [];
  const replies = (Array.isArray(rawReplies) ? rawReplies : []).map((r) => ({
    replyId: String(r.reply_id || r.replyId || ''),
    userId: String(r.user_id || r.userId || ''),
    userName: String(r.user_name || r.userName || ''),
    createTime: r.create_time ? String(r.create_time) : (r.createTime || null),
    text: extractReplyText(r),
  }));
  const firstReply = replies[0] || null;
  const latestReply = replies.length > 0 ? replies[replies.length - 1] : null;
  const rootText = firstReply?.text || String(raw.content || '');
  const tag = extractTagFromText(rootText);
  const authorId = String(raw.user_id || firstReply?.userId || '');
  const latestAuthorId = String(latestReply?.userId || '');
  const hasOtherReply = replies.length > 1 && (
    (myOpenId && latestAuthorId && latestAuthorId !== myOpenId) ||
    (!myOpenId && latestAuthorId && authorId && latestAuthorId !== authorId) ||
    replies.slice(1).some((r) => (myOpenId ? r.userId !== myOpenId : (authorId ? r.userId !== authorId : true)))
  );

  let state = 'unreplied';
  if (isWhole) {
    state = (isSolved || confirmedByReply) ? 'resolved' : 'info';
  } else if (isSolved || confirmedByReply) {
    state = 'resolved';
  } else if (hasOtherReply) {
    state = 'pm_replied';
  }

  return {
    commentId,
    quote,
    tag,
    content: rootText,
    isWhole,
    isSolved,
    confirmedByReply,
    replyCount: replies.length,
    state,
    authorId,
    latestReply: replies.length > 1 ? latestReply : null,
    replies,
  };
}

export function summarizePrdComments(comments = []) {
  let total = 0;
  let unreplied = 0;
  let pmReplied = 0;
  let resolved = 0;
  let wholeCount = 0;
  for (const c of comments) {
    if (c.isWhole) {
      wholeCount += 1;
      continue;
    }
    total += 1;
    if (c.state === 'resolved' || c.isSolved) resolved += 1;
    else if (c.state === 'pm_replied') pmReplied += 1;
    else unreplied += 1;
  }
  return { total, unreplied, pmReplied, resolved, wholeCount };
}

export function normalizeStoredPrdReview(prdReview) {
  if (!prdReview || typeof prdReview !== 'object') return prdReview || null;
  const rawComments = Array.isArray(prdReview.comments) ? prdReview.comments : [];
  const comments = rawComments.map((c) => {
    if (!c || !c.isWhole) return c;
    const nextState = (c.isSolved || c.confirmedByReply || c.state === 'resolved') ? 'resolved' : 'info';
    return nextState === c.state ? c : { ...c, state: nextState };
  });
  const rank = { pm_replied: 0, unreplied: 1, resolved: 2, info: 3 };
  comments.sort((a, b) => (rank[a?.state] ?? 9) - (rank[b?.state] ?? 9));
  return {
    ...prdReview,
    comments,
    summary: summarizePrdComments(comments),
  };
}

export function resolvePrdUrl(item, overrideUrl = '') {
  const clean = String(overrideUrl || '').trim();
  if (clean) return clean;
  if (item?.prdReview?.prdUrl) return item.prdReview.prdUrl;
  if (item?.productDoc) return item.productDoc;
  if (item?.source?.productDoc) return item.source.productDoc;
  const links = Array.isArray(item?.links) ? item.links : [];
  const prdLink = links.find((l) => /prd|产品|需求|方案/i.test(`${l.name || l.label || ''} ${l.url || ''}`));
  if (prdLink?.url) return prdLink.url;
  return '';
}

function safeUpsertDagNode(store, id, nodeKey, patch) {
  try {
    if (typeof store?.upsertDagNode === 'function') {
      store.upsertDagNode(String(id), nodeKey, patch);
    }
  } catch {
    // Non-fatal if store doesn't have DAG table initialized
  }
}

function savePrdReviewRecord(store, id, nextPrdReview) {
  const existing = store.get(String(id));
  if (!existing) throw new Error(`未找到需求：${id}`);
  const updated = { ...existing, prdReview: nextPrdReview };
  store.import([updated]);
  return updated.prdReview;
}

export async function lookupFeishuUser(query, { runLark = runLarkCliJson } = {}) {
  const q = String(query || '').trim();
  if (!q) return null;
  const res = await runLark(['contact', '+search-user', '--query', q, '--as', 'user', '--format', 'json']);
  const users = res?.data?.users || res?.users || res?.items || [];
  if (!Array.isArray(users) || !users.length) return null;
  const exact = users.find((u) => (u.name || u.display_name) === q) || users[0];
  return {
    openId: exact.open_id || exact.openId || exact.user_id || null,
    name: exact.name || exact.display_name || q,
    department: exact.department_name || '',
  };
}

export async function lookupCurrentFeishuUser({ runLark = runLarkCliJson } = {}) {
  try {
    const res = await runLark(['contact', '+search-user', '--user-ids', 'me', '--as', 'user', '--format', 'json']);
    const users = res?.data?.users || res?.users || res?.items || [];
    const me = Array.isArray(users) ? users[0] : (res?.data || res);
    return me?.open_id || me?.openId || null;
  } catch {
    return null;
  }
}

export async function savePrdReviewConfig(store, id, { prdUrl, pmName, pmOpenId, chatId, chatName, resolvePm = true } = {}, { runLark = runLarkCliJson } = {}) {
  const item = store.get(String(id));
  if (!item) throw new Error(`未找到需求：${id}`);
  const prev = item.prdReview || {};
  let nextPmOpenId = pmOpenId !== undefined ? String(pmOpenId || '').trim() : (prev.pmOpenId || '');
  let nextPmName = pmName !== undefined ? String(pmName || '').trim() : (prev.pmName || '');
  if (resolvePm && nextPmName && (!nextPmOpenId || nextPmName !== prev.pmName)) {
    const found = await lookupFeishuUser(nextPmName, { runLark }).catch(() => null);
    if (found?.openId) {
      nextPmOpenId = found.openId;
      nextPmName = found.name || nextPmName;
    }
  }
  const next = {
    ...prev,
    prdUrl: prdUrl !== undefined ? String(prdUrl || '').trim() : (prev.prdUrl || ''),
    pmName: nextPmName,
    pmOpenId: nextPmOpenId,
    chatId: chatId !== undefined ? String(chatId || '').trim() : (prev.chatId || ''),
    chatName: chatName !== undefined ? String(chatName || '').trim() : (prev.chatName || ''),
    summary: prev.summary || summarizePrdComments(prev.comments || []),
    comments: prev.comments || [],
  };
  return savePrdReviewRecord(store, id, next);
}

export async function syncPrdComments(store, id, { prdUrl } = {}, { runLark = runLarkCliJson } = {}) {
  const item = store.get(String(id));
  if (!item) throw new Error(`未找到需求：${id}`);
  const targetUrl = resolvePrdUrl(item, prdUrl);
  if (!targetUrl) throw new Error('请先填写本需求的飞书 PRD 文档链接（/wiki/ 或 /docx/）');

  const [myOpenId, listRes] = await Promise.all([
    lookupCurrentFeishuUser({ runLark }),
    runLark([
      'drive', '+list-comments',
      '--url', targetUrl,
      '--solved-status', 'all',
      '--comment-scope', 'all',
      '--page-size', '100',
      '--as', 'user',
      '--format', 'json',
    ]),
  ]);

  const prev = item.prdReview || {};
  const confirmedIds = new Set(Array.isArray(prev.confirmedCommentIds) ? prev.confirmedCommentIds.map(String) : []);
  const rawItems = listRes?.data?.items || listRes?.items || [];
  const comments = (Array.isArray(rawItems) ? rawItems : []).map((r) => normalizePrdComment(r, { myOpenId, confirmedIds }));
  // Sort: pm_replied first (needs dev secondary confirmation), then unreplied, then resolved, then whole-doc info
  const rank = { pm_replied: 0, unreplied: 1, resolved: 2, info: 3 };
  comments.sort((a, b) => (rank[a.state] ?? 9) - (rank[b.state] ?? 9));

  const summary = summarizePrdComments(comments);
  const next = {
    ...prev,
    prdUrl: targetUrl,
    pmName: prev.pmName || item.productManager || '',
    myOpenId: myOpenId || prev.myOpenId || null,
    confirmedCommentIds: [...confirmedIds],
    lastSyncedAt: new Date().toISOString(),
    ...(summary.total > 0 ? { verdict: 'has_issues' } : {}),
    summary,
    comments,
  };
  const saved = savePrdReviewRecord(store, id, next);
  if (summary.total > 0) {
    safeUpsertDagNode(store, id, 'n2a_prd_review', {
      status: 'done',
      evidence: `已打 ${summary.total} 条 PRD 点对点评论（待回复 ${summary.unreplied} / 待二次确认 ${summary.pmReplied} / 已解决 ${summary.resolved}）`,
    });
    if (summary.unreplied === 0 && summary.pmReplied === 0 && summary.resolved === summary.total) {
      safeUpsertDagNode(store, id, 'n2b_prd_confirm', {
        status: 'done',
        evidence: `全部 ${summary.resolved} 条 PRD 评论已完成二次确认并解决`,
      });
    } else {
      safeUpsertDagNode(store, id, 'n2b_prd_confirm', {
        status: 'waiting_human',
        evidence: `待产品回复 ${summary.unreplied} 条 · 产品已回复待二次确认 ${summary.pmReplied} 条`,
      });
    }
  }
  return saved;
}

export function markPrdReviewPassed(store, id, { prdUrl, note = 'PRD 预审无问题，无需评论拉群，直接放行' } = {}) {
  const item = store.get(String(id));
  if (!item) throw new Error(`未找到需求：${id}`);
  const prev = item.prdReview || {};
  const resolvedUrl = resolvePrdUrl(item, prdUrl);
  const cleanNote = String(note || '').trim() || 'PRD 预审无问题，无需评论拉群，直接放行';
  const next = {
    ...prev,
    ...(resolvedUrl ? { prdUrl: resolvedUrl } : {}),
    pmName: prev.pmName || item.productManager || '',
    verdict: 'passed_no_issues',
    verdictNote: cleanNote,
    passedAt: new Date().toISOString(),
    summary: prev.summary || summarizePrdComments(prev.comments || []),
    comments: prev.comments || [],
  };
  const saved = savePrdReviewRecord(store, id, next);
  safeUpsertDagNode(store, id, 'n2a_prd_review', { status: 'done', evidence: cleanNote });
  safeUpsertDagNode(store, id, 'n2b_prd_confirm', { status: 'done', evidence: cleanNote });
  return saved;
}

export async function addPrdPointComment(store, id, {
  prdUrl,
  blockId = '',
  quote = '',
  tag = '【待确认·口径】',
  problem = '',
  suggestion = '',
  mentionPm = false,
  dryRun = false,
} = {}, { runLark = runLarkCliJson } = {}) {
  const item = store.get(String(id));
  if (!item) throw new Error(`未找到需求：${id}`);
  const targetUrl = resolvePrdUrl(item, prdUrl);
  if (!targetUrl) throw new Error('请先填写本需求的飞书 PRD 文档链接');

  const mentionOpenId = mentionPm ? (item.prdReview?.pmOpenId || null) : null;
  const built = buildPrdCommentElements({ tag, problem, suggestion, mentionOpenId });
  const args = [
    'drive', '+add-comment',
    '--doc', targetUrl,
    '--content', JSON.stringify(built.elements),
    '--as', 'user',
    '--format', 'json',
  ];
  const cleanBlock = String(blockId || '').trim();
  const cleanQuote = String(quote || '').trim();
  if (cleanBlock) args.push('--block-id', cleanBlock);
  if (cleanQuote) args.push('--selection-with-ellipsis', cleanQuote);
  if (!cleanBlock && !cleanQuote) args.push('--full-comment');
  if (dryRun) args.push('--dry-run');

  const created = await runLark(args);
  if (dryRun) {
    return { dryRun: true, args, previewText: built.plainText, created };
  }
  const prdReview = await syncPrdComments(store, id, { prdUrl: targetUrl }, { runLark });
  return { created, prdReview, previewText: built.plainText };
}

export async function replyPrdComment(store, id, { commentId, text } = {}, { runLark = runLarkCliJson } = {}) {
  const item = store.get(String(id));
  if (!item) throw new Error(`未找到需求：${id}`);
  const targetUrl = resolvePrdUrl(item);
  if (!targetUrl) throw new Error('请先绑定飞书 PRD 文档链接');
  const cleanId = String(commentId || '').trim();
  const cleanText = String(text || '').trim();
  if (!cleanId || !cleanText) throw new Error('缺少评论 ID 或回复内容');

  const res = await runLark([
    'drive', '+add-reply',
    '--url', targetUrl,
    '--comment-id', cleanId,
    '--content', JSON.stringify([{ type: 'text', text: cleanText }]),
    '--as', 'user',
    '--format', 'json',
  ]);
  const prdReview = await syncPrdComments(store, id, { prdUrl: targetUrl }, { runLark });
  return { reply: res, prdReview };
}

export async function confirmAndResolvePrdComment(store, id, { commentId, confirmNote = '', hideInFeishu = false } = {}, { runLark = runLarkCliJson } = {}) {
  const item = store.get(String(id));
  if (!item) throw new Error(`未找到需求：${id}`);
  const targetUrl = resolvePrdUrl(item);
  if (!targetUrl) throw new Error('请先绑定飞书 PRD 文档链接');
  const cleanId = String(commentId || '').trim();
  if (!cleanId) throw new Error('缺少评论 ID');

  // 默认保留飞书历史评论可见（严禁默认隐藏/删除历史留痕）：仅楼下回复确认 + 工作台登记已确认
  const note = String(confirmNote || '').trim() || '已确认，开发按此口径落地（保留历史评论留痕）';
  const replyRes = await runLark([
    'drive', '+add-reply',
    '--url', targetUrl,
    '--comment-id', cleanId,
    '--content', JSON.stringify([{ type: 'text', text: note }]),
    '--as', 'user',
    '--format', 'json',
  ]);

  const prev = item.prdReview || {};
  const confirmedSet = new Set(Array.isArray(prev.confirmedCommentIds) ? prev.confirmedCommentIds.map(String) : []);
  confirmedSet.add(cleanId);
  savePrdReviewRecord(store, id, {
    ...prev,
    confirmedCommentIds: [...confirmedSet],
  });

  let resolved = { keptVisibleInFeishu: true, reply: replyRes };
  if (hideInFeishu) {
    resolved = await runLark([
      'drive', '+resolve-comment',
      '--url', targetUrl,
      '--comment-id', cleanId,
      '--as', 'user',
      '--format', 'json',
    ]);
  }
  const prdReview = await syncPrdComments(store, id, { prdUrl: targetUrl }, { runLark });
  return { resolved, keptVisibleInFeishu: !hideInFeishu, prdReview };
}

export async function notifyPmInFeishuGroup(store, id, {
  pmName,
  pmOpenId,
  chatId,
  groupName,
  extraMessage = '',
  dryRun = false,
} = {}, { runLark = runLarkCliJson } = {}) {
  const item = store.get(String(id));
  if (!item) throw new Error(`未找到需求：${id}`);
  const prev = item.prdReview || {};
  const targetUrl = resolvePrdUrl(item);
  if (!targetUrl) throw new Error('请先绑定飞书 PRD 文档链接后再拉群通知产品');

  let resolvedPmName = String(pmName || prev.pmName || item.productManager || '').trim();
  let resolvedPmOpenId = String(pmOpenId || prev.pmOpenId || '').trim();
  if (!resolvedPmOpenId && resolvedPmName) {
    const found = await lookupFeishuUser(resolvedPmName, { runLark });
    if (!found?.openId) throw new Error(`飞书通讯录未找到产品「${resolvedPmName}」，请检查姓名或直接填写 open_id`);
    resolvedPmOpenId = found.openId;
    resolvedPmName = found.name || resolvedPmName;
  }
  if (!resolvedPmOpenId) throw new Error('请先填写对应产品姓名或 open_id');

  const myOpenId = prev.myOpenId || await lookupCurrentFeishuUser({ runLark });
  let targetChatId = String(chatId || prev.chatId || '').trim();
  let targetChatName = String(groupName || prev.chatName || `PRD预审 · ${item.title}`).slice(0, 58);
  let createdGroup = false;
  let invalidMembers = [];

  const comments = prev.comments || [];
  const openComments = comments.filter((c) => !c.isWhole && c.state !== 'resolved');
  const summaryLines = openComments.slice(0, 8).map((c, idx) => {
    const snippet = (c.content || '').replace(/\s+/g, ' ').slice(0, 72);
    const quotePart = c.quote ? `「${c.quote.slice(0, 24)}」` : '';
    const statusTag = c.state === 'pm_replied' ? '[待二次确认]' : '[待回复]';
    return `${idx + 1}. ${statusTag}${quotePart} ${snippet}`;
  });

  const mention = `<at user_id="${resolvedPmOpenId}">${resolvedPmName || '产品'}</at>`;
  const msgLines = [
    `${mention} 你好，需求「${item.title}」（#${item.id}）已完成 PRD 点对点预审，文档中共有 ${openComments.length} 条待确认评论，烦请查看并回复确认：`,
    `PRD 链接：${targetUrl}`,
  ];
  if (summaryLines.length) {
    msgLines.push('', ...summaryLines);
  }
  if (String(extraMessage || '').trim()) {
    msgLines.push('', String(extraMessage).trim());
  }
  const messageText = msgLines.join('\n');

  if (dryRun) {
    return {
      dryRun: true,
      willCreateGroup: !targetChatId,
      chatId: targetChatId || null,
      chatName: targetChatName,
      pmName: resolvedPmName,
      pmOpenId: resolvedPmOpenId,
      messageText,
    };
  }

  if (!targetChatId) {
    const createArgs = ['im', '+chat-create', '--name', targetChatName, '--as', 'bot', '--format', 'json'];
    if (myOpenId) createArgs.push('--users', myOpenId);
    const created = await runLark(createArgs);
    targetChatId = created?.data?.chat_id || created?.chat_id || '';
    if (!targetChatId) throw new Error('创建飞书 PRD 预审群失败：未返回 chat_id');
    createdGroup = true;

    const addRes = await runLark([
      'im', 'chat.members', 'create',
      '--params', JSON.stringify({ chat_id: targetChatId, member_id_type: 'open_id', succeed_type: 1 }),
      '--data', JSON.stringify({ id_list: [resolvedPmOpenId] }),
      '--as', 'user',
      '--format', 'json',
    ]);
    invalidMembers = addRes?.data?.invalid_id_list || [];
  }

  const sent = await runLark([
    'im', '+messages-send',
    '--chat-id', targetChatId,
    '--text', messageText,
    '--as', 'bot',
    '--format', 'json',
  ]);

  const prdReview = savePrdReviewRecord(store, id, {
    ...prev,
    prdUrl: targetUrl,
    pmName: resolvedPmName,
    pmOpenId: resolvedPmOpenId,
    myOpenId: myOpenId || prev.myOpenId || null,
    chatId: targetChatId,
    chatName: targetChatName,
    verdict: 'has_issues',
    lastNotifiedAt: new Date().toISOString(),
  });
  safeUpsertDagNode(store, id, 'n2a_prd_review', {
    status: 'done',
    evidence: `已完成 PRD 点对点评论（${openComments.length} 条待确认）并拉群 @${resolvedPmName}`,
  });
  safeUpsertDagNode(store, id, 'n2b_prd_confirm', {
    status: 'waiting_human',
    evidence: `已在预审群 @${resolvedPmName}，待产品回复并二次确认`,
  });

  return {
    createdGroup,
    chatId: targetChatId,
    chatName: targetChatName,
    pmName: resolvedPmName,
    pmOpenId: resolvedPmOpenId,
    invalidMembers,
    messageId: sent?.data?.message_id || sent?.message_id || null,
    messageText,
    prdReview,
  };
}

export function buildPrdAiReviewPrompt(item, { wbCliCommand = getProfile().wbCliCommand } = {}) {
  const prdUrl = resolvePrdUrl(item) || '<请先同步或填写飞书PRD链接>';
  const pmName = item?.prdReview?.pmName || item?.productManager || '<产研评审产品负责人>';
  return `[PRD 点对点评论预审任务] 需求 #${item.id}「${item.title}」（SOM-${item.version || ''}）
- 飞书 PRD 链接：${prdUrl}
- 产研评审产品负责人：${pmName}
- 执行步骤（调用 store-ops-prd-review 技能，严格遵守「人话草稿先确认 + 绝不删/隐藏历史评论」）：
  1. 运行 \`lark-cli docs +fetch --doc "${prdUrl}" --detail with-ids\` 读取带 \`block_id\` 的 PRD 全文，并拉取已有评论防重复。
  2. 分析需求涉及的开发端（Java / PC / APP），回写工作台：
     \`${wbCliCommand} surfaces ${item.id} [--java] [--pc] [--app] --source prd_analysis\`
  3. 结合最新 \`origin/prod\` + 上一迭代未发版代码按需核查命中专项（禁止一股脑读完 23 专题）：
     - **若存在明确问题**：先用小学生能懂的大白话 + 具体业务小例子（严禁代码字段名/研发黑话/错别字）在对话输出「待发评论草稿」并落盘 \`01-prd-comments.json\`，**等研发扫一眼回复“发”后**再逐条执行：
       \`${wbCliCommand} prd-comment ${item.id} --prd "${prdUrl}" --block-id "<block_id>" --quote "<原文关键片段>" --tag "【重点·业务主题】" --problem "<大白话描述 + 具体小例子>" --suggestion "<一两句话明确建议>" [--mention-pm]\`
       完成后运行 \`${wbCliCommand} prd-sync ${item.id}\`（是否拉群通知 \`prd-notify\` 由研发确认）。
     - **★ 红线**：严禁删除、覆盖或自动 resolve/隐藏飞书历史评论；确认通过后仅楼下回复留痕（\`prd-resolve\` 默认不隐藏飞书评论）。
     - **若未发现问题**：不必强行评论或拉群，直接运行 \`${wbCliCommand} prd-pass ${item.id} --note "PRD 预审无问题，直接放行"\` 自动完结预审与确认节点。`;
}
