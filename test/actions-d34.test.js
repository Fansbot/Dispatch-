'use strict';

/**
 * D3-4 集成测试（夜班 2026-12-12）：plan-task / check-workload 真逻辑经 actions 包络。
 * 覆盖蓝图 T-U05（四类 issue 分类/复杂度/四阶段/AC）与 T-U06（assign 403 + KVS 失败降级）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('../src/actions.js');
const { memoryKvs } = require('../src/kvsStore.js');

function adf(text) {
  return { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
}
function issue(fields) {
  return {
    key: fields._key || 'DISP-1',
    fields: {
      summary: 'Sample',
      description: adf('x'.repeat(100)),
      issuetype: { name: 'Task' },
      priority: { name: 'Medium' },
      status: { name: 'To Do' },
      labels: [],
      components: [],
      assignee: null,
      subtasks: [],
      issuelinks: [],
      updated: '2026-12-12T00:00:00.000Z',
      ...fields,
    },
  };
}
function fakeJira({ issueObj, workloadIssues = [], assignable = [], failAssign = false }) {
  return async (path, options = {}) => {
    if (path.startsWith('/rest/api/3/issue/') && path.endsWith('/assignee')) {
      if (failAssign) {
        const e = new Error('forbidden');
        e.code = 'PERMISSION_DENIED';
        throw e;
      }
      return null;
    }
    if (path.startsWith('/rest/api/3/issue/')) return issueObj;
    if (path === '/rest/api/3/search/jql') {
      return { issues: workloadIssues, isLast: true };
    }
    if (path.startsWith('/rest/api/3/user/assignable/search')) return assignable;
    throw new Error(`unexpected path ${path}`);
  };
}

test('T-U05a Bug 高优+阻塞 -> BUGFIX，四阶段 DAG，AC>=2', async () => {
  const iss = issue({
    summary: 'Login crash on retry',
    issuetype: { name: 'Bug' },
    priority: { name: 'High' },
    issuelinks: [
      {
        type: { inward: 'is blocked by' },
        inwardIssue: { key: 'DISP-9', fields: { status: { statusCategory: { key: 'indeterminate' } } } },
      },
    ],
  });
  const res = await A.planTask(
    { issueKey: 'DISP-1', includeWorkload: false },
    null,
    { jiraRequest: fakeJira({ issueObj: iss }), kvs: memoryKvs() }
  );
  assert.equal(res.ok, true);
  assert.equal(res.data.taskCategory, 'BUGFIX');
  assert.equal(res.data.stages.length, 4);
  assert.deepEqual(res.data.stages.map((s) => s.id), ['S1_PLAN', 'S2_REVIEW', 'S3_EXECUTE', 'S4_VERIFY']);
  assert.deepEqual(res.data.stages[1].dependsOn, ['S1_PLAN']);
  assert.ok(res.data.acceptanceCriteria.length >= 2);
  assert.equal(res.data.persisted, true);
  assert.equal(res.data.issueSnapshot.openBlockersCount, 1);
});

test('T-U05b Story 含 - [ ] AC 列表 -> FEATURE 且 AC 源自描述', async () => {
  const iss = issue({
    summary: 'Export report',
    issuetype: { name: 'Story' },
    description: adf('- [ ] CSV export works\n- [ ] PDF export works\nSome context '.repeat(4)),
  });
  const res = await A.planTask(
    { issueKey: 'DISP-1', includeWorkload: false, persist: false },
    null,
    { jiraRequest: fakeJira({ issueObj: iss }), kvs: memoryKvs() }
  );
  assert.equal(res.ok, true);
  assert.equal(res.data.taskCategory, 'FEATURE');
  assert.ok(res.data.acceptanceCriteria.some((c) => c.source === 'ISSUE_DESCRIPTION'));
  assert.equal(res.data.persisted, false);
});

test('T-U05c Infra migration 标签 -> INFRA_OPS；稀疏描述 -> 复杂度含 ambiguity factor', async () => {
  const iss = issue({ summary: 'DB migration', labels: ['migration'], description: adf('short') });
  const res = await A.planTask(
    { issueKey: 'DISP-1', includeWorkload: false, persist: false },
    null,
    { jiraRequest: fakeJira({ issueObj: iss }), kvs: memoryKvs() }
  );
  assert.equal(res.data.taskCategory, 'INFRA_OPS');
  assert.ok(res.data.complexity.factors.some((f) => /ambiguity/i.test(f)));
  assert.ok(['S', 'M', 'L', 'XL'].includes(res.data.complexity.tier));
});

test('T-U06：KVS 写抛错 -> ok degraded，persisted=false（无 Jira 写路径）', async () => {
  const iss = issue({ summary: 'Do thing' });
  const workloadIssues = [
    {
      key: 'DISP-2',
      fields: {
        assignee: { accountId: 'u1', displayName: 'User One' },
        status: { statusCategory: { key: 'new' } },
        priority: { name: 'Low' },
        issuelinks: [],
      },
    },
  ];
  const badKvs = {
    async get() { throw new Error('kvs down'); },
    async set() { throw new Error('kvs down'); },
  };
  const res = await A.planTask(
    { issueKey: 'DISP-1', includeWorkload: true, persist: true },
    null,
    { jiraRequest: fakeJira({ issueObj: iss, workloadIssues, failAssign: true }), kvs: badKvs }
  );
  assert.equal(res.ok, true);
  assert.equal(res.degraded, true);
  assert.ok(!res.data.assignmentApplied, '无写构建不产生改派结果');
  assert.equal(res.data.persisted, false);
  assert.ok(res.warnings.some((w) => w.includes('KVS_WRITE_FAILED')));
});

test('plan-task issue 不存在 -> ISSUE_NOT_FOUND 包络', async () => {
  const jiraRequest = async () => {
    const e = new Error('not found');
    e.code = 'ISSUE_NOT_FOUND';
    throw e;
  };
  const res = await A.planTask({ issueKey: 'DISP-404' }, null, { jiraRequest, kvs: memoryKvs() });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'ISSUE_NOT_FOUND');
});

test('check-workload 经 actions 返回 ok 包络与推荐', async () => {
  const workloadIssues = [
    {
      key: 'DISP-2',
      fields: {
        assignee: { accountId: 'u1', displayName: 'Busy Bee' },
        status: { statusCategory: { key: 'indeterminate' } },
        priority: { name: 'High' },
        issuelinks: [],
      },
    },
    { key: 'DISP-3', fields: { assignee: null, status: {}, priority: {}, issuelinks: [] } },
  ];
  const res = await A.checkWorkload(
    { projectKey: 'DISP' },
    null,
    {
      jiraRequest: fakeJira({
        issueObj: issue({}),
        workloadIssues,
        assignable: [{ accountId: 'u2', displayName: 'Free Fox', active: true, accountType: 'atlassian' }],
      }),
      kvs: memoryKvs(),
    }
  );
  assert.equal(res.ok, true);
  assert.equal(res.data.unassignedCount, 1);
  assert.equal(res.data.recommendedAssignees[0].accountId, 'u2');
  assert.equal(res.meta.projectKey, 'DISP');
});
