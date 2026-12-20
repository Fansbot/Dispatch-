'use strict';

/**
 * D7 Panel — panelState.js + panelMock.js 单测（零外部依赖，node:test）。
 * 覆盖：六态映射 / 按钮矩阵 / 复杂度 / 风险计数 / MC 防漂绿 / envelope 解析 /
 * mock 全流程 revision 递增 / 冲突 / PLAN_NOT_FOUND / Zero Accept / MC 不漂绿。
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const S = require('../src/panelState.js');
const { createPanelMock, ACTION } = require('../src/panelMock.js');

const NODE_STATES = (stage) => S.getProgress(stage).nodes.map((n) => [n.state, n.tone]);

test('六态映射：NO_RECORD / PLANNED / REVIEWED 的 4 节点进度', () => {
  assert.deepEqual(NODE_STATES('NO_RECORD'), [
    ['pending', 'neutral'], ['pending', 'neutral'], ['pending', 'neutral'], ['pending', 'neutral'],
  ]);
  assert.deepEqual(NODE_STATES('PLANNED'), [
    ['complete', 'green'], ['current', 'blue'], ['pending', 'neutral'], ['pending', 'neutral'],
  ]);
  assert.equal(S.getProgress('PLANNED').nodes[1].hint, 'Review next');
  assert.deepEqual(NODE_STATES('REVIEWED'), [
    ['complete', 'green'], ['complete', 'green'], ['pending', 'neutral'], ['pending', 'neutral'],
  ]);
  assert.equal(S.getProgress('REVIEWED').nodes[2].hint, 'Gate pending');
});

test('六态映射：PENDING_SIGNOFF 琥珀节点③ / ACCEPTED 全绿 / REWORK 红节点②', () => {
  const pending = S.getProgress('PENDING_SIGNOFF');
  assert.equal(pending.badge, 'PENDING SIGNOFF');
  assert.equal(pending.tone, 'amber');
  assert.equal(pending.nodes[2].state, 'current');
  assert.equal(pending.nodes[2].tone, 'amber');
  assert.equal(pending.nodes[2].hint, 'Human signoff');
  assert.equal(pending.nodes[3].state, 'pending');

  const accepted = NODE_STATES('ACCEPTED');
  assert.ok(accepted.every((n) => n[0] === 'complete' && n[1] === 'green'));

  const rework = S.getProgress('REWORK_REQUIRED');
  assert.equal(rework.tone, 'red');
  assert.equal(rework.nodes[1].state, 'blocked');
  assert.equal(rework.nodes[1].tone, 'red');
  assert.equal(rework.nodes[1].hint, 'Rework');
});

test('normalizeStage：无记录 / 未知 stage 统一为 NO_RECORD（六态含未初始化态）', () => {
  assert.equal(S.normalizeStage(null), 'NO_RECORD');
  assert.equal(S.normalizeStage({}), 'NO_RECORD');
  assert.equal(S.normalizeStage({ stage: 'weird' }), 'NO_RECORD');
  assert.equal(S.normalizeStage({ stage: 'planned' }), 'PLANNED');
  assert.equal(Object.keys(S.STAGES).length, 6);
});

test('按钮状态机矩阵：primary 随 stage 切换（R2 §3.1 六行）', () => {
  const expected = {
    NO_RECORD: 'plan',
    PLANNED: 'review',
    REVIEWED: 'accept',
    PENDING_SIGNOFF: 'accept',
    REWORK_REQUIRED: 'plan',
    ACCEPTED: null,
  };
  Object.keys(expected).forEach((stage) => {
    assert.equal(S.primaryAction(stage), expected[stage], stage);
    const m = S.getButtonStates(stage);
    ['plan', 'review', 'workload', 'accept'].forEach((k) => {
      assert.ok(['primary', 'secondary'].includes(m[k].variant), `${stage}.${k}`);
      assert.equal(typeof m[k].label, 'string');
    });
    assert.equal(m.workload.variant, 'secondary', 'Workload 永远独立次级');
  });
  assert.equal(S.getButtonStates('PENDING_SIGNOFF').accept.label, 'Re-Check');
  assert.equal(S.getButtonStates('REWORK_REQUIRED').plan.label, 'Re-Plan');
});

test('复杂度格式：后端 tier 优先，缺省区间兜底，展示 L (65)', () => {
  assert.deepEqual(S.formatComplexity({ score: 65, tier: 'L' }), {
    tier: 'L', score: 65, label: 'L (65)', source: 'backend',
  });
  assert.equal(S.formatComplexity({ score: 65 }).source, 'fallback');
  assert.equal(S.formatComplexity({ score: 65 }).label, 'L (65)');
  assert.equal(S.formatComplexity({ score: 65, tier: 'XL' }).label, 'XL (65)',
    '后端 tier 优先于缺省区间');
  assert.equal(S.formatComplexity({ complexity: { score: 65 } }).label, 'L (65)',
    '接受整个 plan 对象');
  // 与后端 plan.js 分档对齐（R2 条件 4）：<=30 S / <=55 M / <=80 L / >80 XL
  [[1, 'S'], [30, 'S'], [31, 'M'], [55, 'M'], [56, 'L'], [80, 'L'], [81, 'XL'], [100, 'XL']]
    .forEach(([score, tier]) => {
      assert.equal(S.formatComplexity({ score }).tier, tier, `score=${score}`);
    });
  assert.equal(S.formatComplexity({ score: 'bad' }), null);
});

test('P0/P1/P2 计数：summaryCounts 优先，findings 兜底', () => {
  assert.deepEqual(S.countRisks({ summaryCounts: { P0: 0, P1: 1, P2: 2 } }), { P0: 0, P1: 1, P2: 2 });
  assert.deepEqual(S.countRisks({ findings: [
    { severity: 'P0' }, { severity: 'P1' }, { severity: 'P1' }, { severity: 'P2' },
  ] }), { P0: 1, P1: 2, P2: 1 });
  assert.deepEqual(S.countRisks(null), { P0: 0, P1: 0, P2: 0 });
  assert.equal(S.getLatestReview({ reviews: [{ verdict: 'APPROVE' }, { verdict: 'REVISE' }] }).verdict, 'REVISE');
});

test('MC 永不 PASS 防御：safeCheckStatus / partitionChecks / hasManualGreenwash', () => {
  const evil = { id: 'MC-1', kind: 'MANUAL_CRITERION', status: 'PASS', title: 'subjective' };
  assert.equal(S.isManualCriterion(evil), true);
  assert.equal(S.safeCheckStatus(evil), 'NEEDS_HUMAN_VERIFY');
  assert.equal(S.safeCheckStatus({ id: 'G1_ASSIGNEE', status: 'PASS' }), 'PASS');
  assert.equal(S.safeCheckStatus({ id: 'G2', status: 'BOGUS' }), 'NEEDS_HUMAN_VERIFY');
  assert.equal(S.hasManualGreenwash([evil]), true, '原始脏数据仍可被检测出来');

  const parts = S.partitionChecks([
    { id: 'G1_ASSIGNEE', status: 'PASS' },
    evil,
    { id: 'MC-2', status: 'PASS' },
  ]);
  assert.equal(parts.automated.length, 1);
  assert.equal(parts.manual.length, 2);
  assert.ok(parts.manual.every((c) => c.uiStatus === 'NEEDS_HUMAN_VERIFY'));
  assert.ok(!parts.manual.some((c) => c.uiStatus === 'PASS'));
});

test('envelope 解析：合法透传 / kvsRecord 提取 / 畸形响应兜底 INTERNAL_ERROR', () => {
  const ok = S.parseEnvelope({
    ok: true, action: 'plan-task', schemaVersion: '1.0',
    data: { x: 1 }, kvsRecord: { revision: 3 }, warnings: ['w1', 42],
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.kvsRecord.revision, 3);
  assert.deepEqual(ok.warnings, ['w1']);

  const fromData = S.parseEnvelope({ ok: true, data: { record: { revision: 7 } } });
  assert.equal(fromData.kvsRecord.revision, 7);

  const bad = S.parseEnvelope(null);
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'INTERNAL_ERROR');
  assert.equal(bad.error.retryable, true);
  const noCode = S.parseEnvelope({ ok: false });
  assert.equal(noCode.error.code, 'INTERNAL_ERROR');
});

test('mock 全流程：Zero → PLANNED rev1 → REVIEWED rev2 → Workload rev 不变 → PENDING_SIGNOFF rev3', async () => {
  const m = createPanelMock();

  const zero = await m.getPanelState({ payload: { issueKey: 'DISP-14' } });
  assert.equal(zero.ok, true);
  assert.equal(zero.kvsRecord, null);

  const plan = await m.runPlanTask({ payload: { issueKey: 'DISP-14', expectedRevision: 0 } });
  assert.equal(plan.ok, true);
  assert.equal(plan.kvsRecord.stage, 'PLANNED');
  assert.equal(plan.kvsRecord.revision, 1);
  assert.equal(S.formatComplexity(plan.data).label, 'L (65)');
  assert.equal(plan.data.stages.length, 4);

  const review = await m.runReviewPlan({ payload: { issueKey: 'DISP-14', expectedRevision: 1 } });
  assert.equal(review.ok, true);
  assert.equal(review.data.verdict, 'APPROVE');
  assert.deepEqual(review.data.summaryCounts, { P0: 0, P1: 1, P2: 2 });
  assert.equal(review.kvsRecord.stage, 'REVIEWED');
  assert.equal(review.kvsRecord.revision, 2);
  assert.equal(review.kvsRecord.reviews.length, 1);
  assert.ok(review.data.revisedPatches.length > 0);

  const workload = await m.runCheckWorkload({ payload: { issueKey: 'DISP-14' } });
  assert.equal(workload.ok, true);
  assert.equal(workload.kvsRecord.revision, 2, 'Workload 不改 revision');
  assert.equal(workload.data.recommendedAssignees.length, 3);

  const accept = await m.runAcceptanceCheck({ payload: { issueKey: 'DISP-14', expectedRevision: 2 } });
  assert.equal(accept.ok, true);
  assert.equal(accept.kvsRecord.revision, 3);
  assert.equal(accept.kvsRecord.stage, 'PENDING_SIGNOFF');
  assert.equal(accept.data.decision, 'CONDITIONAL_PASS');
  assert.equal(accept.data.checks.filter((c) => c.id.startsWith('G')).length, 5);
  assert.ok(accept.data.suggestedCommentMarkdown.includes('LOCAL MOCK'));
});

test('mock expectedRevision 不符：KVS_REVISION_CONFLICT + 最新 kvsRecord', async () => {
  const m = createPanelMock();
  await m.runPlanTask({ payload: { issueKey: 'DISP-14', expectedRevision: 0 } });
  const stale = await m.runPlanTask({ payload: { issueKey: 'DISP-14', expectedRevision: 0 } });
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, 'KVS_REVISION_CONFLICT');
  assert.equal(stale.error.retryable, true);
  assert.equal(stale.kvsRecord.revision, 1);
  assert.equal(m.getRecord('DISP-14').revision, 1, '冲突不得覆盖最新记录');
});

test('mock 未 Plan 先 Review：PLAN_NOT_FOUND', async () => {
  const m = createPanelMock();
  const res = await m.runReviewPlan({ payload: { issueKey: 'DISP-99' } });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'PLAN_NOT_FOUND');
  assert.equal(res.kvsRecord, null);
});

test('mock Zero-State 直接 Accept：plan:null + PLAN_MISSING_FOR_ACCEPTANCE + PENDING_SIGNOFF', async () => {
  const m = createPanelMock();
  const res = await m.runAcceptanceCheck({ payload: { issueKey: 'DISP-19', expectedRevision: 0 } });
  assert.equal(res.ok, true);
  assert.equal(res.kvsRecord.plan, null);
  assert.ok(res.warnings.includes('PLAN_MISSING_FOR_ACCEPTANCE'));
  assert.equal(res.kvsRecord.stage, 'PENDING_SIGNOFF');
  assert.equal(res.kvsRecord.revision, 1);
  assert.equal(res.data.commentPosted, false);
});

test('mock MC 不漂绿：decision=CONDITIONAL_PASS、MC 全黄、stage 非 ACCEPTED', async () => {
  const m = createPanelMock();
  await m.runPlanTask({ payload: { issueKey: 'DISP-14', expectedRevision: 0 } });
  await m.runReviewPlan({ payload: { issueKey: 'DISP-14', expectedRevision: 1 } });
  const res = await m.runAcceptanceCheck({ payload: { issueKey: 'DISP-14', expectedRevision: 2 } });
  const manual = res.data.checks.filter((c) => c.kind === 'MANUAL_CRITERION');
  assert.ok(manual.length >= 3);
  assert.ok(manual.every((c) => /^MC-\d+$/.test(c.id)));
  assert.ok(manual.every((c) => c.status === 'NEEDS_HUMAN_VERIFY'));
  assert.equal(S.hasManualGreenwash(res.data.checks), false);
  assert.ok(!res.data.checks.some((c) => c.id.startsWith('MC-') && c.status === 'PASS'));
  assert.notEqual(res.kvsRecord.stage, 'ACCEPTED');

  const forcedPass = await m.runAcceptanceCheck({
    payload: { issueKey: 'DISP-14', expectedRevision: 3, mockDecision: 'PASS' },
  });
  assert.equal(forcedPass.data.decision, 'CONDITIONAL_PASS', 'MC 硬护栏压过 PASS 覆写');
  assert.equal(forcedPass.kvsRecord.stage, 'PENDING_SIGNOFF');
});

test('mock BLOCK verdict → REWORK_REQUIRED；invoke 分发与未知方法', async () => {
  const m = createPanelMock();
  await m.runPlanTask({ payload: { issueKey: 'DISP-14', expectedRevision: 0 } });
  const blocked = await m.runReviewPlan({
    payload: { issueKey: 'DISP-14', expectedRevision: 1, mockVerdict: 'BLOCK' },
  });
  assert.equal(blocked.data.verdict, 'BLOCK');
  assert.equal(blocked.kvsRecord.stage, 'REWORK_REQUIRED');

  const viaInvoke = await m.invoke('getPanelState', { issueKey: 'DISP-14' });
  assert.equal(viaInvoke.ok, true);
  assert.equal(viaInvoke.kvsRecord.stage, 'REWORK_REQUIRED');
  const unknown = await m.invoke('bogus', {});
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'INVALID_INPUT');
  assert.equal(ACTION.GET, 'get-panel-state');
});
