import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DAG_NODES, DAG_NODE_MAP, buildDefaultDagState, resolveNodeKey } from './dag-workflow.mjs';

export const VALID_SEAM_STATUSES = new Set(['open', 'provided', 'verified']);

export function resolveRequirementDir(item, workspaceRoot = '') {
  const version = String(item?.version || '').replace(/^SOM-/i, '') || 'current';
  const id = String(item?.id || '').trim();
  if (!id) return '';
  const base = workspaceRoot ? resolve(workspaceRoot) : '';
  return base ? join(base, 'iterations', version, 'reqs', id) : '';
}

function parseSimpleSeamsYaml(raw) {
  const lines = String(raw || '').split(/\r?\n/);
  const list = [];
  let current = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed === 'external_seams:' || trimmed === 'seams:') continue;
    const itemMatch = trimmed.match(/^-\s*([a-zA-Z0-9_]+)\s*:\s*(.*)$/);
    if (itemMatch) {
      if (current && current.name) list.push(current);
      current = { [itemMatch[1]]: unquoteYaml(itemMatch[2]) };
      continue;
    }
    const kvMatch = trimmed.match(/^([a-zA-Z0-9_]+)\s*:\s*(.*)$/);
    if (kvMatch && current) {
      current[kvMatch[1]] = unquoteYaml(kvMatch[2]);
    }
  }
  if (current && current.name) list.push(current);
  return list.map(normalizeSeam).filter(Boolean);
}

function unquoteYaml(val) {
  const s = String(val || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, ' ');
  }
  return s;
}

function quoteYaml(val) {
  const s = String(val || '').replace(/\r?\n/g, ' ').trim();
  if (!s) return '""';
  if (/[:#[\]{}&*!|>'"%@`]/.test(s) || /^\s|\s$/.test(s)) {
    return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return s;
}

export function normalizeSeam(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.name || raw.seam || '').trim();
  if (!name) return null;
  const rawStatus = String(raw.status || 'open').trim().toLowerCase();
  const status = VALID_SEAM_STATUSES.has(rawStatus) ? rawStatus : 'open';
  return {
    name,
    owner: String(raw.owner || '').trim(),
    need: String(raw.need || raw.description || '').trim(),
    status,
    nodeKey: String(raw.nodeKey || raw.node_key || '').trim(),
    evidence: String(raw.evidence || '').trim(),
    blockedSince: String(raw.blockedSince || raw.blocked_since || new Date().toISOString().slice(0, 10)).trim(),
    updatedAt: String(raw.updatedAt || raw.updated_at || new Date().toISOString()).trim(),
  };
}

export function readSeams(item, workspaceRoot = '') {
  const byName = new Map();
  const stored = Array.isArray(item?.externalSeams) ? item.externalSeams : [];
  for (const s of stored) {
    const norm = normalizeSeam(s);
    if (norm) byName.set(norm.name, norm);
  }
  const reqDir = resolveRequirementDir(item, workspaceRoot);
  if (reqDir) {
    const filePath = join(reqDir, 'seams.yaml');
    if (existsSync(filePath)) {
      try {
        const parsed = parseSimpleSeamsYaml(readFileSync(filePath, 'utf8'));
        for (const norm of parsed) {
          if (!byName.has(norm.name)) byName.set(norm.name, norm);
        }
      } catch {
        // ignore parse errors
      }
    }
  }
  return [...byName.values()];
}

export function writeSeamsFile(item, seams = [], workspaceRoot = '') {
  const reqDir = resolveRequirementDir(item, workspaceRoot);
  if (!reqDir) return null;
  try {
    mkdirSync(reqDir, { recursive: true });
    const filePath = join(reqDir, 'seams.yaml');
    const lines = [
      `# 外部接缝台账（由工作台 wb block / wb unblock 自动维护）`,
      `# status: open（阻塞中） | provided（对方已提供待核实） | verified（已闭环）`,
      `external_seams:`,
    ];
    for (const s of seams) {
      const norm = normalizeSeam(s);
      if (!norm) continue;
      lines.push(`  - name: ${quoteYaml(norm.name)}`);
      lines.push(`    owner: ${quoteYaml(norm.owner || '待指定')}`);
      lines.push(`    status: ${norm.status}`);
      if (norm.need) lines.push(`    need: ${quoteYaml(norm.need)}`);
      if (norm.nodeKey) lines.push(`    nodeKey: ${quoteYaml(norm.nodeKey)}`);
      if (norm.evidence) lines.push(`    evidence: ${quoteYaml(norm.evidence)}`);
      lines.push(`    blockedSince: ${quoteYaml(norm.blockedSince)}`);
      lines.push(`    updatedAt: ${quoteYaml(norm.updatedAt)}`);
    }
    writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
    return filePath;
  } catch {
    return null;
  }
}

export function upsertExternalSeam(store, id, {
  seam,
  owner = '',
  need = '',
  nodeKey = '',
  status = 'open',
  evidence = '',
  workspaceRoot = '',
} = {}) {
  const item = store.get(id);
  if (!item) throw new Error(`未找到需求：${id}`);
  const seamName = String(seam || '').trim();
  if (!seamName) throw new Error('请通过 --seam 指定外部接缝名称');
  const normStatus = VALID_SEAM_STATUSES.has(String(status || '').toLowerCase())
    ? String(status).toLowerCase()
    : 'open';

  const savedDagNodes = store.getDagNodes(id);
  const dag = buildDefaultDagState(item, savedDagNodes);
  let resolvedNode = nodeKey ? resolveNodeKey(nodeKey) : '';
  if (resolvedNode && !DAG_NODE_MAP[resolvedNode]) {
    throw new Error(`未知 DAG 节点：${nodeKey}`);
  }
  if (!resolvedNode) {
    const active = DAG_NODES.map((m) => dag.nodes[m.key]).find((n) =>
      n && !n.surfaceSkipped && n.status !== 'done' && n.status !== 'skipped'
    );
    resolvedNode = active?.key || 'n2a_prd_review';
  }

  const existing = readSeams(item, workspaceRoot);
  const now = new Date().toISOString();
  const idx = existing.findIndex((s) => s.name === seamName);
  const prev = idx >= 0 ? existing[idx] : null;
  const effectiveNodeKey = nodeKey ? resolvedNode : (prev?.nodeKey || resolvedNode);
  const nextRecord = normalizeSeam({
    name: seamName,
    owner: owner || prev?.owner || '待指定',
    need: need || prev?.need || '',
    status: normStatus,
    nodeKey: effectiveNodeKey || '',
    evidence: evidence || prev?.evidence || '',
    blockedSince: prev?.blockedSince || now.slice(0, 10),
    updatedAt: now,
  });

  if (idx >= 0) existing[idx] = nextRecord;
  else existing.push(nextRecord);

  store.setRequirementMeta(id, { externalSeams: existing });
  const filePath = writeSeamsFile(item, existing, workspaceRoot);

  // 同步更新 DAG 节点状态
  const targetNodeKey = nextRecord.nodeKey || resolvedNode;
  if (targetNodeKey && DAG_NODE_MAP[targetNodeKey]) {
    const openOnNode = existing.filter((s) => s.status === 'open' && (!s.nodeKey || s.nodeKey === targetNodeKey));
    if (normStatus === 'open') {
      const summary = openOnNode.map((s) => `[${s.name}·@${s.owner || '待指定'}] ${s.need || ''}`.trim()).join('；');
      store.upsertDagNode(id, targetNodeKey, {
        status: 'blocked_external',
        evidence: `外部阻塞：${summary}`.slice(0, 260),
      });
    } else if (openOnNode.length === 0 && savedDagNodes[targetNodeKey]?.status === 'blocked_external') {
      store.upsertDagNode(id, targetNodeKey, {
        status: 'pending',
        evidence: `外部接缝 [${seamName}] 已闭合${evidence ? `：${evidence}` : ''}，可继续推进`.slice(0, 260),
      });
    }
  }

  const feishuCommentDraft = normStatus === 'open'
    ? `【外部接缝阻塞升级】需求「${item.title}」(#${item.id}) 当前在「${DAG_NODE_MAP[targetNodeKey]?.name || targetNodeKey}」阶段受阻于外部接缝「${nextRecord.name}」：\n- 责任人：@${nextRecord.owner || '待指定'}\n- 缺失契约/材料：${nextRecord.need || '请补齐正式契约或接入信息'}\n- 阻塞起始：${nextRecord.blockedSince}`
    : null;

  return {
    id,
    seam: nextRecord,
    seams: existing,
    openCount: existing.filter((s) => s.status === 'open').length,
    filePath,
    nodeKey: targetNodeKey,
    feishuCommentDraft,
  };
}

export function buildLastEvidenceDigest(item, savedDagNodes = {}, workspaceRoot = '') {
  const lines = [];
  const seams = readSeams(item, workspaceRoot);
  const openSeams = seams.filter((s) => s.status === 'open');
  const verifiedSeams = seams.filter((s) => s.status === 'verified');

  if (openSeams.length > 0) {
    lines.push('⚠️ 当前未闭合的外部接缝（严禁自行 Mock 绕过供数/权限/鉴权，须先确认是否缩范围或等待闭合）：');
    for (const s of openSeams.slice(0, 5)) {
      lines.push(`  - [${s.name}] 责任人=${s.owner || '待指定'} | 缺失=${s.need || '待补齐'} (自 ${s.blockedSince})`);
    }
  }

  const recentNodes = DAG_NODES
    .map((meta) => {
      const rec = savedDagNodes?.[meta.key];
      if (!rec || !rec.evidence) return null;
      if (!['done', 'waiting_human', 'blocked_external'].includes(rec.status)) return null;
      return {
        name: meta.shortName || meta.name,
        status: rec.status,
        evidence: String(rec.evidence).replace(/\s+/g, ' ').trim().slice(0, 120),
        updatedAt: rec.updatedAt || '',
      };
    })
    .filter(Boolean)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
    .slice(0, 4);

  if (recentNodes.length > 0 || verifiedSeams.length > 0) {
    lines.push('📌 上轮已核实证据摘要（以下结论与接缝已核实，除非代码基线 SHA 变更否则**禁止从头重复核实**）：');
    for (const n of recentNodes) {
      lines.push(`  - [${n.name} · ${n.status}] ${n.evidence}`);
    }
    for (const s of verifiedSeams.slice(0, 3)) {
      lines.push(`  - [接缝已闭合 · ${s.name}] ${s.evidence || '已核实'}`);
    }
  }

  return lines.join('\n');
}
