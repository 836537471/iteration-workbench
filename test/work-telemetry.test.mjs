import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDefaultDagState } from '../lib/dag-workflow.mjs';
import { buildRequirementWorkTelemetry, clearWorkTelemetryCache } from '../lib/work-telemetry.mjs';

test('buildRequirementWorkTelemetry attributes Qoder JSONL credits/tokens per DAG step and detects compactions', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'wb-telemetry-'));
  try {
    const qoderHome = join(tmp, '.qoder');
    const projDir = join(qoderHome, 'projects', '-tmp-demo');
    mkdirSync(projDir, { recursive: true });
    const tid = '11111111-2222-4333-8444-555555555555';
    const jsonl = [
      JSON.stringify({
        timestamp: '2026-12-17T01:00:00Z',
        message: { role: 'user', content: '当前阶段：PRD 预审与点对点评论（FAST / fullstack）' },
      }),
      JSON.stringify({
        timestamp: '2026-12-17T01:01:00Z',
        message: { role: 'assistant', model: 'gmodel_latest', usage: { request_id: 'r1', credits: 12.5, context_usage_ratio: 0.55 } },
      }),
      JSON.stringify({
        timestamp: '2026-12-17T01:02:00Z',
        message: { role: 'assistant', content: [{ type: 'tool_use', input: { command: 'node wb.mjs dag 7390001001 n2a_prd_review --status done' } }] },
      }),
      JSON.stringify({
        timestamp: '2026-12-17T01:05:00Z',
        message: { role: 'assistant', content: [{ type: 'tool_use', input: { command: 'node wb.mjs dag 7390001001 n7c_test_debug_loop --status running' } }] },
      }),
      JSON.stringify({
        timestamp: '2026-12-17T01:06:00Z',
        message: { role: 'assistant', model: 'gmodel_latest', usage: { request_id: 'r2', credits: 50.0, context_usage_ratio: 0.80 } },
      }),
      JSON.stringify({
        timestamp: '2026-12-17T01:07:00Z',
        message: { role: 'assistant', model: 'gmodel_latest', usage: { request_id: 'r3', credits: 37.5, context_usage_ratio: 0.25 } },
      }),
    ].join('\n');
    writeFileSync(join(projDir, `${tid}.jsonl`), `${jsonl}\n`, 'utf8');

    const item = { id: '7390001001', title: '演示需求', version: '20270111', threadId: tid, deliveryMode: 'fullstack' };
    const saved = {
      n2a_prd_review: { status: 'done', updatedAt: '2026-12-17T01:02:00Z' },
      n7c_test_debug_loop: { status: 'running', updatedAt: '2026-12-17T01:05:00Z' },
    };
    const dag = buildDefaultDagState(item, saved);
    clearWorkTelemetryCache();
    const tel = buildRequirementWorkTelemetry(item, dag, saved, { qoderHome });

    assert.equal(tel.hasData, true);
    assert.equal(tel.metricUnit, 'credits');
    assert.equal(tel.totals.requests, 3);
    assert.equal(tel.totals.credits, 100);
    assert.equal(tel.totals.compactions, 1);
    assert.equal(tel.totals.peakContextPct, 80);
    assert.equal(tel.byNode.n2a_prd_review.credits, 12.5);
    assert.equal(tel.byNode.n2a_prd_review.sharePct, 12.5);
    assert.equal(tel.byNode.n7c_test_debug_loop.credits, 87.5);
    assert.equal(tel.byNode.n7c_test_debug_loop.sharePct, 87.5);
    assert.equal(tel.hotspot.key, 'n7c_test_debug_loop');
    assert.equal(tel.timeline.length, 3);
    assert.equal(tel.timeline[2].compacted, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
