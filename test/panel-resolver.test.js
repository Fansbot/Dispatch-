'use strict';

/**
 * D7 Panel — panelResolver.js 单测（注入假 actions/kvsStore，零 Forge 依赖）。
 * 覆盖：context 多路径优先 / 不一致拒绝 / 默认不写 Jira / 冲突预检 /
 * 成功后读回 kvsRecord / getPanelState 只读与读失败 / Workload 不改 revision。
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const R = require('../src/panelResolver.js');
const S = require('../src/panelState.js');

function makeHarness(seed) {
  const map = new Map();
  if (seed) map.set('dispatch:issue:' + seed.issueKey, JSON.parse(JSON.stringify(seed)));
  const kvsStore = {
    async getRecord(issueKey) {
      const k = 'dispatch:issue:' + issueKey;
      return map.has(k) ? JSON.parse(JSON.stringify(map.get(k))) : null;
    },
    put(issueKey, record) {
      map.set('dispatch:issue:' + issueKey, JSON.parse(JSON.stringify(record)));
    },
  };
  const calls = [];
  function bump(issueKey, patch) {
    const k = 'dispatch:issue:' + issueKey;
    const cur = map.get(k) || {
      schemaVersion: '1.0', issueKey, revision: 0, stage: 'NO_RECORD',
      plan: null, reviews: [], acceptance: null,
    };
    const next = Object.assign({}, cur, patch, {
      revision: (cur.revision || 0) + 1,
      updatedAt: new Date().toISOString(),
    });
    kvsStore.put(issueKey, next);
  }
  const actions = {
    async planTask(payload, context) {
      calls.push({ action: 'planTask', payload, context });
      bump(payload.issueKey, { stage: 'PLANNED', plan: { planId: 'plan-mock' } });
      return S.makeEnvelope('plan-task', { ok: true, data: { planId: 'plan-mock' } });
    },
    async reviewPlan(payload, context) {
      calls.push({ action: 'reviewPlan', payload, context });
      bump(payload.issueKey, { stage: 'REVIEWED', reviews: [{ verdict: 'APPROVE' }] });
      return S.makeEnvelope('review-plan', { ok: true, data: { verdict: 'APPROVE' } });
    },
    async checkWorkload(payload, context) {
      calls.push({ action: 'checkWorkload', payload, context });
      return S.makeEnvelope('check-workload', { ok: true, data: { recommendedAssignees: [] } });
    },
    async acceptanceCheck(payload, context) {
      calls.push({ action: 'acceptanceCheck', payload, context });
      bump(payload.issueKey, {
        stage: 'PENDING_SIGNOFF', acceptance: { decision: 'CONDITIONAL_PASS' },
      });
      return S.makeEnvelope('acceptance-check', { ok: true, data: { decision: 'CONDITIONAL_PASS' } });
    },
  };
  return {
    kvsStore, actions, calls, map,
    resolver: R.createPanelResolver({ actions, kvsStore }),
  };
}

test('issueKey 多路径提取：context.extension.issue.key 等路径优先', () => {
  assert.equal(R.extractIssueKey({}, { extension: { issue: { key: 'disp-14' } } }).value, 'DISP-14');
  assert.equal(R.extractIssueKey({}, { issueKey: 'DISP-2' }).value, 'DISP-2');
  assert.equal(R.extractIssueKey({}, { jira: { issueKey: 'DISP-3' } }).value, 'DISP-3');
  assert.equal(R.extractIssueKey({}, { extension: { issueKey: 'DISP-4' } }).value, 'DISP-4');
  assert.equal(R.extractIssueKey({ issueKey: 'DISP-5' }, {}).value, 'DISP-5');
  assert.equal(R.extractIssueKey({}, {}).ok, false);
});

test('resolver 端点实际使用 context 里的 issueKey（可不传 payload.issueKey）', async () => {
  const h = makeHarness();
  const res = await h.resolver.getPanelState({
    payload: {}, context: { extension: { issue: { key: 'DISP-14' } } },
  });
  assert.equal(res.ok, true);
  assert.equal(res.meta.issueKey, 'DISP-14');
  assert.equal(res.meta.kvsKey, 'dispatch:issue:DISP-14');
  assert.equal(res.data.stage, 'NO_RECORD');
});

test('payload.issueKey 与 context 不一致 → INVALID_INPUT（含非法格式）', async () => {
  const h = makeHarness();
  const mismatch = await h.resolver.getPanelState({
    payload: { issueKey: 'DISP-1' },
    context: { extension: { issue: { key: 'DISP-2' } } },
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, 'INVALID_INPUT');
  assert.match(mismatch.error.message, /does not match/);

  const malformed = await h.resolver.runPlanTask({
    payload: { issueKey: 'not a key' },
    context: { extension: { issue: { key: 'DISP-2' } } },
  });
  assert.equal(malformed.ok, false);
  assert.equal(malformed.error.code, 'INVALID_INPUT');
  assert.equal(h.calls.length, 0, '校验失败不得触发任何 action');
});

test('载荷净化：剔除 method/action 控制字段，透传 issueKey/expectedRevision', async () => {
  const h = makeHarness();
  await h.resolver.runPlanTask({
    payload: { issueKey: 'DISP-14', expectedRevision: 0 },
    context: { extension: { issue: { key: 'DISP-14' } } },
  });
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].payload.issueKey, 'DISP-14');
  assert.equal(h.calls[0].payload.expectedRevision, 0);
  assert.equal(h.calls[0].payload.method, undefined);
  assert.equal(h.calls[0].payload.action, undefined);

  const clean = R.sanitizeWritePayload(
    { issueKey: 'DISP-14', expectedRevision: 2, method: 'POST', action: 'x' }, 'DISP-14'
  );
  assert.equal(clean.issueKey, 'DISP-14');
  assert.equal(clean.expectedRevision, 2);
  assert.equal(clean.method, undefined);
  assert.equal(clean.action, undefined);
});

test('expectedRevision 预检冲突：不调用 action，返回 KVS_REVISION_CONFLICT + 最新记录', async () => {
  const seed = {
    schemaVersion: '1.0', issueKey: 'DISP-14', revision: 3, stage: 'REVIEWED',
    plan: null, reviews: [], acceptance: null, updatedAt: '2026-12-12T00:00:00.000Z',
  };
  const h = makeHarness(seed);
  const res = await h.resolver.runReviewPlan({
    payload: { issueKey: 'DISP-14', expectedRevision: 1 },
    context: {},
  });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'KVS_REVISION_CONFLICT');
  assert.equal(res.error.retryable, true);
  assert.equal(res.kvsRecord.revision, 3);
  assert.equal(h.calls.length, 0, '预检冲突时绝不能调用后端 action');
});

test('写动作成功后读回 kvsRecord 附在响应中（无需二次 getPanelState）', async () => {
  const h = makeHarness();
  const res = await h.resolver.runPlanTask({
    payload: { issueKey: 'DISP-14', expectedRevision: 0 },
    context: {},
  });
  assert.equal(res.ok, true);
  assert.equal(res.action, 'plan-task');
  assert.equal(res.kvsRecord.revision, 1);
  assert.equal(res.kvsRecord.stage, 'PLANNED');
  assert.equal(res.meta.kvsKey, 'dispatch:issue:DISP-14');
  assert.equal(res.data.planId, 'plan-mock');
});

test('getPanelState 只读 KVS；读失败返回 KVS_UNAVAILABLE', async () => {
  const h = makeHarness({
    schemaVersion: '1.0', issueKey: 'DISP-14', revision: 2, stage: 'PLANNED',
    plan: null, reviews: [], acceptance: null, updatedAt: '2026-12-12T00:00:00.000Z',
  });
  const ok = await h.resolver.getPanelState({ payload: { issueKey: 'DISP-14' } });
  assert.equal(ok.kvsRecord.revision, 2);
  assert.equal(h.calls.length, 0, 'getPanelState 不调用任何 action');

  const broken = R.createPanelResolver({
    actions: h.actions,
    kvsStore: { async getRecord() { throw new Error('storage down'); } },
  });
  const res = await broken.getPanelState({ payload: { issueKey: 'DISP-14' } });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'KVS_UNAVAILABLE');
  assert.equal(res.error.retryable, true);
});

test('runCheckWorkload 不写 KVS：revision 保持不变', async () => {
  const h = makeHarness({
    schemaVersion: '1.0', issueKey: 'DISP-14', revision: 2, stage: 'REVIEWED',
    plan: null, reviews: [], acceptance: null, updatedAt: '2026-12-12T00:00:00.000Z',
  });
  const res = await h.resolver.runCheckWorkload({ payload: { issueKey: 'DISP-14' } });
  assert.equal(res.ok, true);
  assert.equal(res.kvsRecord.revision, 2);
  assert.equal(h.map.get('dispatch:issue:DISP-14').revision, 2);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].action, 'checkWorkload');
});

test('handler = @forge/resolver.getDefinitions() 产物：Forge 调用形状直达五端点', async () => {
  // 新契约：{ call: { functionKey, payload }, context }；前端 invoke('getPanelState', payload) 直达。
  assert.equal(typeof R.handler, 'function');
  assert.equal(typeof R.forgeHandler, 'function');
  assert.equal(typeof R.forgeHandler(), 'function');

  const expectedActions = {
    getPanelState: 'get-panel-state',
    runPlanTask: 'plan-task',
    runReviewPlan: 'review-plan',
    runCheckWorkload: 'check-workload',
    runAcceptanceCheck: 'acceptance-check',
  };
  for (const [functionKey, action] of Object.entries(expectedActions)) {
    const res = await R.handler({
      call: { functionKey, payload: {} },
      context: { extension: { issue: { key: 'DISP-1' } } },
    });
    assert.equal(res.schemaVersion, '1.0', functionKey);
    assert.equal(res.action, action, functionKey);
    assert.equal(res.meta.issueKey, 'DISP-1', functionKey);
    // 本地无 Forge 运行时：诚实返回 envelope，不抛异常、不伪造成功。
    assert.equal(typeof res.ok, 'boolean', functionKey);
  }
});
