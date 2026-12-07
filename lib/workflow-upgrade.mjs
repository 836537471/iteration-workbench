import { STEPS, validateRequirement } from './workflow.mjs';

const migration = 'workflow_design_format_v1';
const renumber = text => typeof text === 'string'
  ? text.replace(/第\s*(11|10|[4-9])\s*步/g, (_, number) => `第${Number(number) + 1}步`)
  : text;

// Run once for the records present at upgrade. Later imports use the new workflow.
// Read and update in one transaction so concurrent delivery updates are preserved.
export function upgradeDesignFormat(store, { apply = false, at = new Date().toISOString() } = {}) {
  store.db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
  try {
    if (store.lastEvent(migration)) { store.db.exec('COMMIT'); return { alreadyApplied: true, changes: [] }; }
    const changes = [];
    for (const row of store.db.prepare('SELECT id,data FROM requirements ORDER BY rowid').all()) {
      const item = JSON.parse(row.data);
      if (item.steps?.designFormat) continue;
      // QA can complete independently, so its status is not evidence of entering development.
      const started = item.category === 'completed' || Boolean(item.closedAt) ||
        STEPS.slice(STEPS.findIndex(step => step.key === 'branch')).some(step =>
          step.key !== 'qa' && ['done', 'running'].includes(item.steps?.[step.key]?.status));
      const record = started
        ? { status: 'exempt', evidence: `${at} 新增 Qoder 文档规范化阶段前，本需求已进入分支/开发或已结束，沿用历史交付依据，免补跑新增阶段；此记录不表示曾由 Qoder 生成或核对文档。`, migration, recordedAt: at }
        : { status: 'pending', note: '第3步逐项确认、精简并读回后，交给 Qoder 使用 xlb-design-doc 规范化原设计文档。' };
      const updated = { ...item, steps: { ...item.steps, designFormat: record } };
      for (const key of ['currentStep', 'nextAction', 'attention']) if (typeof item[key] === 'string') updated[key] = renumber(item[key]);
      if (!started && item.steps?.documents?.status === 'done') {
        updated.currentStep = '第4步 · Qoder 规范化设计文档待执行';
        updated.nextAction = record.note;
      }
      validateRequirement(updated);
      changes.push({ id: item.id, status: record.status, previousCurrentStep: item.currentStep, currentStep: updated.currentStep });
      if (apply) store.db.prepare('UPDATE requirements SET data=? WHERE id=?').run(JSON.stringify(updated), row.id);
    }
    if (apply) store.event(migration, { at, changes });
    store.db.exec('COMMIT');
    return { applied: apply, changes };
  } catch (error) { store.db.exec('ROLLBACK'); throw error; }
}

const releaseMigration = 'workflow_release_stages_v1';

// Preserve completion for requirements that already completed all 12 pre-release steps
// before steps 13 (releasePrep) and 14 (prodVerify) were introduced.
export function upgradeReleaseStages(store, { apply = false, at = new Date().toISOString() } = {}) {
  store.db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
  try {
    if (store.lastEvent(releaseMigration)) { store.db.exec('COMMIT'); return { alreadyApplied: true, changes: [] }; }
    const legacyKeys = STEPS.slice(0, 12).map(s => s.key);
    const changes = [];
    for (const row of store.db.prepare('SELECT id,data FROM requirements ORDER BY rowid').all()) {
      const item = JSON.parse(row.data);
      const legacyDone = item.category === 'completed' || legacyKeys.every(key => {
        const s = item.steps?.[key];
        return s?.status === 'done' || (key === 'designFormat' && s?.status === 'exempt' && Boolean(s.evidence?.trim()));
      });
      if (!legacyDone) continue;
      const nextSteps = { ...(item.steps || {}) };
      let changed = false;
      if (!nextSteps.releasePrep) {
        nextSteps.releasePrep = {
          status: 'exempt',
          evidence: `${at} 升级 14 步流程前已完成历史交付，上线前准备免补跑。`,
          migration: releaseMigration,
          recordedAt: at,
        };
        changed = true;
      }
      if (!nextSteps.prodVerify) {
        nextSteps.prodVerify = {
          status: 'exempt',
          evidence: `${at} 升级 14 步流程前已完成历史交付，线上核验免补跑。`,
          migration: releaseMigration,
          recordedAt: at,
        };
        changed = true;
      }
      if (!changed) continue;
      const updated = { ...item, steps: nextSteps };
      validateRequirement(updated);
      changes.push({ id: item.id, title: item.title });
      if (apply) store.db.prepare('UPDATE requirements SET data=? WHERE id=?').run(JSON.stringify(updated), row.id);
    }
    if (apply) store.event(releaseMigration, { at, changes });
    store.db.exec('COMMIT');
    return { applied: apply, changes };
  } catch (error) { store.db.exec('ROLLBACK'); throw error; }
}
