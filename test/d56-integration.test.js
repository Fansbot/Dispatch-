'use strict';

/**
 * D5-6 集成测试（14号终审修复后，蓝图契约）：review-plan / acceptance-check 经 actions 包络。
 * verdict APPROVE/REVISE/BLOCK；decision PASS/CONDITIONAL_PASS/FAIL；MC-* 防漂绿。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('../src/actions.js');
const { memoryKvs, kvsKeyFor } = require('../src/kvsStore.js');

const KEY = 'DISP-1';

function fields(overrides = {}) {
  return {
    summary: 'Sample task',
    description: {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'AC: output is correct' }] }],
    },
    issuetype: { name: 'Task' },
    priority: { name: 'Medium' },
    status: { name: 'Done', statusCategory: { key: 'done' } },
    labels: [],
    components: [],
    assignee: { accountId: 'u1', displayName: 'Dev One' },
    subtasks: [
      { key: 'DISP-2', fields: { summary: 'sub', status: { name: 'Done', statusCategory: { key: 'done' } } } },
    ],
    issuelinks: [],
    comment: {
      comments: [
        { body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Verified in PR #42' }] }] } },
      ],
    },
    updated: '2026-12-12T00:00:00.000Z',
    ...overrides,
  };
}

function makeJira({ fieldOverrides = {}, failIssue = false, calls = [] } = {}) {
  return async (path, options = {}) => {
    calls.push({ path, options });
    if (path.startsWith('/rest/api/3/issue/') && path.includes('?fields=')) {
      if (failIssue) throw Object.assign(new Error('jira GET failed'), { code: 'JIRA_API_ERROR' });
      return { key: KEY, fields: fields(fieldOverrides) };
    }
    if (path === '/rest/api/3/search/jql') return { issues: [], isLast: true };
    if (path.startsWith('/rest/api/3/user/assignable/search')) return [];
    if (path.endsWith('/comment')) return { id: '10001' };
    throw new Error(`unexpected path ${path}`);
  };
}

function fixture(opts = {}) {
  const kvs = memoryKvs();
  const calls = [];
  const jiraRequest = makeJira({ ...opts, calls });
  return { kvs, calls, deps: { jiraRequest, kvs } };
}

test('planTask -> reviewPlan 全链路：健康计划 APPROVE 零误报（R7 已修）、compactReview 落盘', async () => {
  const { deps, kvs } = fixture();
  const plan = await A.planTask({ issueKey: KEY, includeWorkload: false }, null, deps);
  assert.equal(plan.ok, true);
  assert.equal((await kvs.get(kvsKeyFor(KEY))).stage, 'PLANNED');

  const review = await A.reviewPlan({ issueKey: KEY }, null, deps);
  assert.equal(review.ok, true);
  assert.equal(review.data.verdict, 'APPROVE');
  assert.equal(review.data.riskScore, 0);
  assert.deepEqual(review.data.findings, [], '健康计划不得误报 R7_WEAK_AC');
  assert.equal(review.data.persisted, true);
  for (const f of ['reviewId', 'planIdReviewed', 'strictness', 'summaryCounts', 'revisedPatches', 'nextStepHint']) {
    assert.ok(f in review.data, `缺必填字段 ${f}`);
  }

  const rec = await kvs.get(kvsKeyFor(KEY));
  assert.equal(rec.reviews.length, 1);
  assert.equal(rec.reviews[0].verdict, 'APPROVE');
  assert.equal(rec.reviews[0].reviewId, review.data.reviewId);
  assert.equal(rec.stage, 'REVIEWED');
});

test('planJson 覆盖 KVS plan；无 AC -> BLOCK R1_NO_AC；解析失败 INVALID_INPUT', async () => {
  const { deps, kvs } = fixture();
  const plan = await A.planTask({ issueKey: KEY, includeWorkload: false }, null, deps);
  const fromKvs = await A.reviewPlan({ issueKey: KEY, persist: false }, null, deps);
  assert.equal(fromKvs.data.verdict, 'APPROVE');

  const fromJson = await A.reviewPlan(
    { issueKey: KEY, planJson: JSON.stringify({ ...plan.data, acceptanceCriteria: [] }) },
    null,
    deps
  );
  assert.equal(fromJson.data.verdict, 'BLOCK');
  assert.ok(fromJson.data.findings.some((f) => f.ruleCode === 'R1_NO_AC'));
  assert.equal((await kvs.get(kvsKeyFor(KEY))).reviews[0].verdict, 'BLOCK');

  const bad = await A.reviewPlan({ issueKey: KEY, planJson: '{"x":' }, null, deps);
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'INVALID_INPUT');
});

test('无 plan -> PLAN_NOT_FOUND；KVS 读故障 -> KVS_UNAVAILABLE（不掩盖）', async () => {
  const { deps } = fixture();
  const res = await A.reviewPlan({ issueKey: KEY }, null, deps);
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'PLAN_NOT_FOUND');

  const badKvs = { async get() { throw new Error('kvs down'); }, async set() {} };
  const res2 = await A.reviewPlan({ issueKey: KEY }, null, { jiraRequest: makeJira(), kvs: badKvs });
  assert.equal(res2.ok, false);
  assert.equal(res2.error.code, 'KVS_UNAVAILABLE');
  assert.equal(res2.error.retryable, true);
});

test('Jira 失败时 review 降级不崩', async () => {
  const base = fixture();
  await A.planTask({ issueKey: KEY, includeWorkload: false }, null, base.deps);
  const res = await A.reviewPlan(
    { issueKey: KEY },
    null,
    { jiraRequest: makeJira({ failIssue: true }), kvs: base.kvs }
  );
  assert.equal(res.ok, true);
  assert.equal(res.degraded, true);
  assert.ok(res.warnings.some((w) => w.includes('Live Jira cross-check skipped')));
  assert.ok(['APPROVE', 'REVISE', 'BLOCK'].includes(res.data.verdict));
});

test('acceptance 防漂绿：自动门全 PASS 但 MC-* 人工核验 -> CONDITIONAL_PASS + PENDING_SIGNOFF', async () => {
  const { deps, kvs } = fixture();
  await A.planTask({ issueKey: KEY, includeWorkload: false }, null, deps);
  const rev = await A.reviewPlan({ issueKey: KEY }, null, deps);
  assert.equal(rev.data.verdict, 'APPROVE');

  const acc = await A.acceptanceCheck({ issueKey: KEY }, null, deps);
  assert.equal(acc.ok, true);
  assert.equal(acc.data.decision, 'CONDITIONAL_PASS', 'MC-* 绝不自动漂绿为 PASS');
  const mc = acc.data.checks.filter((c) => c.id.startsWith('MC-'));
  assert.ok(mc.length >= 2 && mc.every((c) => c.status === 'NEEDS_HUMAN_VERIFY'));
  assert.ok(acc.data.checks.filter((c) => c.id.startsWith('G')).every((c) => c.status === 'PASS'));
  for (const f of ['checkId', 'issueKey', 'automatedPassRate', 'jiraStateSnapshot', 'blockingFailures', 'suggestedCommentMarkdown', 'nextStepHint']) {
    assert.ok(f in acc.data, `缺必填字段 ${f}`);
  }
  const rec = await kvs.get(kvsKeyFor(KEY));
  assert.equal(rec.stage, 'PENDING_SIGNOFF');
  assert.equal(rec.acceptance.decision, 'CONDITIONAL_PASS');
});

test('latestReview BLOCK -> decision FAIL + stage REWORK_REQUIRED', async () => {
  const { deps, kvs } = fixture();
  const plan = await A.planTask({ issueKey: KEY, includeWorkload: false }, null, deps);
  await A.reviewPlan(
    { issueKey: KEY, planJson: JSON.stringify({ ...plan.data, acceptanceCriteria: [] }) },
    null,
    deps
  );
  const acc = await A.acceptanceCheck({ issueKey: KEY }, null, deps);
  assert.equal(acc.data.decision, 'FAIL');
  assert.equal(acc.data.checks.find((c) => c.id === 'G4_REVIEW_GATE').status, 'FAIL');
  assert.equal((await kvs.get(kvsKeyFor(KEY))).stage, 'REWORK_REQUIRED');
});

test('REG-P0-05 防漂绿反例：To Do + REVISE + checklistCsv -> FAIL，绝不 ACCEPTED', async () => {
  const kvs = memoryKvs();
  await kvs.set(kvsKeyFor(KEY), {
    schemaVersion: '1.0', issueKey: KEY, projectKey: 'DISP', revision: 1, stage: 'REVIEWED',
    plan: { acceptanceCriteria: [{ id: 'AC-1', text: 'p95 < 200ms' }, { id: 'AC-2', text: 'tests pass' }] },
    reviews: [{ reviewId: 'rev-1', verdict: 'REVISE', summaryCounts: { P0: 0, P1: 1, P2: 0 } }],
    acceptance: null, updatedAt: '2026-12-12T00:00:00.000Z',
  });
  const deps = {
    jiraRequest: makeJira({ fieldOverrides: { status: { name: 'To Do', statusCategory: { key: 'new' } }, comment: { comments: [] } } }),
    kvs,
  };
  const acc = await A.acceptanceCheck({ issueKey: KEY, checklistCsv: 'Verify p95 < 200ms' }, null, deps);
  assert.equal(acc.data.decision, 'FAIL');
  assert.equal(acc.data.checks.find((c) => c.id === 'G4_REVIEW_GATE').status, 'NEEDS_HUMAN_VERIFY');
  assert.equal(acc.data.checks.find((c) => c.id === 'G5_EVIDENCE').status, 'FAIL');
  const mc = acc.data.checks.filter((c) => c.id.startsWith('MC-'));
  assert.ok(mc.length >= 3 && mc.every((c) => c.status === 'NEEDS_HUMAN_VERIFY'));
  assert.equal((await kvs.get(kvsKeyFor(KEY))).stage, 'REWORK_REQUIRED');
});

test('acceptance 404 -> ok:false ISSUE_NOT_FOUND，不写幽灵 KVS', async () => {
  const kvs = memoryKvs();
  const jiraRequest = async () => { throw Object.assign(new Error('not found'), { code: 'ISSUE_NOT_FOUND' }); };
  const acc = await A.acceptanceCheck({ issueKey: 'DISP-99999' }, null, { jiraRequest, kvs });
  assert.equal(acc.ok, false);
  assert.equal(acc.error.code, 'ISSUE_NOT_FOUND');
  assert.equal(await kvs.get(kvsKeyFor('DISP-99999')), undefined);
});

test('KVS 不可用 -> acceptance 降级，G4 人工核验，decision 非 PASS', async () => {
  const badKvs = {
    async get() { throw new Error('kvs down'); },
    async set() { throw new Error('kvs down'); },
  };
  const res = await A.acceptanceCheck({ issueKey: KEY }, null, { jiraRequest: makeJira(), kvs: badKvs });
  assert.equal(res.ok, true);
  assert.equal(res.degraded, true);
  assert.notEqual(res.data.decision, 'PASS');
  assert.equal(res.data.checks.find((c) => c.id === 'G4_REVIEW_GATE').status, 'NEEDS_HUMAN_VERIFY');
  assert.equal(res.data.persisted, false);
});

test('无写构建：acceptance-check 不发出 POST /comment，仍返回可复制建议文本', async () => {
  const { deps, calls } = fixture();
  await A.planTask({ issueKey: KEY, includeWorkload: false }, null, deps);
  await A.reviewPlan({ issueKey: KEY }, null, deps);
  const res = await A.acceptanceCheck({ issueKey: KEY }, null, deps);
  assert.equal(res.ok, true);
  assert.equal(res.data.commentPosted, false);
  const commentCall = calls.find((c) => c.path === `/rest/api/3/issue/${KEY}/comment`);
  assert.ok(!commentCall, '无写构建不得发出 POST /comment');
  assert.ok(res.data.suggestedCommentMarkdown.includes(KEY));
});

test('REG-P0-06 KVS FIFO5：连续 8 次 review 只留最新 5 条', async () => {
  const { deps, kvs } = fixture();
  await A.planTask({ issueKey: KEY, includeWorkload: false }, null, deps);
  const ids = [];
  for (let i = 0; i < 8; i += 1) {
    const r = await A.reviewPlan({ issueKey: KEY }, null, deps);
    assert.equal(r.ok, true);
    ids.push(r.data.reviewId);
    await new Promise((res) => setTimeout(res, 2));
  }
  const rec = await kvs.get(kvsKeyFor(KEY));
  assert.equal(rec.reviews.length, 5);
  assert.deepEqual(rec.reviews.map((x) => x.reviewId), ids.slice(-5));
});

test('REG-P0-07 check-workload 从 context.extension 推导 projectKey', async () => {
  const { deps } = fixture();
  const res = await A.checkWorkload(
    {},
    { extension: { issue: { key: 'DISP-1' }, project: { key: 'DISP' } } },
    deps
  );
  assert.equal(res.ok, true);
  assert.equal(res.data.projectKey, 'DISP');
});
