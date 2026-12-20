'use strict';

/**
 * D2 冒烟测试：验证 4 个 action 空实现返回蓝图 §2.0 A 的统一包络结构。
 * 用 Node 内置 test runner（node:test），零外部依赖。运行：node --test
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('../src/actions.js');

const ENVELOPE_KEYS = [
  'schemaVersion', 'ok', 'action', 'degraded', 'warnings', 'data', 'error', 'meta',
];
const META_KEYS = ['issueKey', 'projectKey', 'kvsKey', 'executedAt', 'durationMs'];

const HANDLERS = [
  { action: 'plan-task', fn: A.planTask, payload: { issueKey: 'DISP-1' }, context: null },
  { action: 'review-plan', fn: A.reviewPlan, payload: { issueKey: 'DISP-1' }, context: null },
  { action: 'check-workload', fn: A.checkWorkload, payload: { projectKey: 'DISP' }, context: null },
  { action: 'acceptance-check', fn: A.acceptanceCheck, payload: { issueKey: 'DISP-1' }, context: null },
];

function assertEnvelopeShape(res, action) {
  assert.ok(res && typeof res === 'object' && !Array.isArray(res), '包络必须是对象');
  for (const key of ENVELOPE_KEYS) {
    assert.ok(Object.prototype.hasOwnProperty.call(res, key), `缺少包络字段: ${key}`);
  }
  assert.equal(res.schemaVersion, '1.0', 'schemaVersion 必须为 1.0');
  assert.equal(res.action, action, 'action 字段需与 handler 对应');
  assert.equal(typeof res.ok, 'boolean');
  assert.equal(typeof res.degraded, 'boolean');
  assert.ok(Array.isArray(res.warnings), 'warnings 必须是数组');
  assert.ok(res.warnings.every((w) => typeof w === 'string'), 'warnings 元素必须都是 string');
  assert.ok(
    res.data === null || (typeof res.data === 'object' && !Array.isArray(res.data)),
    'data 必须是 object 或 null'
  );
  if (res.error !== null) {
    assert.equal(typeof res.error, 'object');
    for (const k of ['code', 'message', 'retryable', 'hint']) {
      assert.ok(Object.prototype.hasOwnProperty.call(res.error, k), `error 缺少 ${k}`);
    }
    assert.ok(A.ERROR_CODES.includes(res.error.code), 'error.code 必须在合法枚举内');
  }
  assert.ok(res.meta && typeof res.meta === 'object' && !Array.isArray(res.meta), 'meta 必须是对象');
  for (const key of META_KEYS) {
    assert.ok(Object.prototype.hasOwnProperty.call(res.meta, key), `meta 缺少 ${key}`);
  }
  assert.equal(typeof res.meta.executedAt, 'string');
  assert.ok(!Number.isNaN(Date.parse(res.meta.executedAt)), 'executedAt 必须是可解析时间');
  assert.ok(
    Number.isInteger(res.meta.durationMs) && res.meta.durationMs >= 0,
    'durationMs 必须是非负整数'
  );
}

test('四个 action 合法入参均返回结构正确的包络（蓝图 §2.0 A）', async () => {
  for (const { action, fn, payload, context } of HANDLERS) {
    const res = await fn(payload, context, {
      jiraRequest: async (path) => {
        if (path === '/rest/api/3/search/jql') return { issues: [], isLast: true };
        if (path.startsWith('/rest/api/3/user/assignable')) return [];
        return { key: 'DISP-1', fields: { summary: 'S', issuetype: { name: 'Task' }, priority: { name: 'Medium' }, status: { name: 'To Do' }, labels: [], components: [], subtasks: [], issuelinks: [], updated: '2026-12-12T00:00:00.000Z' } };
      },
      kvs: require('../src/kvsStore.js').memoryKvs(),
    });
    assertEnvelopeShape(res, action);
  }
});

// D5-6 集成（滑板喵 2026-12-12）：review/acceptance 已接真逻辑，不再是 NOT_IMPLEMENTED stub。
// 改动原因：handler 由同步 stub 变为 async 真逻辑（接 deps + KVS/Jira），旧断言全部失效。
// 无 deps 时默认 Forge transport/KVS 不可用 -> review 报 PLAN_NOT_FOUND，acceptance 降级为人工核验。
test('review/acceptance 蓝图契约：KVS故障 KVS_UNAVAILABLE；Jira故障 ok:false 不伪造', async () => {
  const badKvs = { async get() { throw new Error('kvs down'); }, async set() { throw new Error('kvs down'); } };
  const jiraOk = async () => ({ key: 'DISP-1', fields: { summary: 'S', status: { name: 'To Do', statusCategory: { key: 'new' } }, assignee: null, subtasks: [], issuelinks: [], comment: { comments: [] }, updated: '2026-12-12T00:00:00.000Z' } });
  const review = await A.reviewPlan({ issueKey: 'DISP-1' }, null, { jiraRequest: jiraOk, kvs: badKvs });
  assert.equal(review.ok, false);
  assert.equal(review.error.code, 'KVS_UNAVAILABLE', 'KVS读故障不得掩盖为 PLAN_NOT_FOUND');
  assert.equal(review.data, null);

  const jiraDown = async () => { throw Object.assign(new Error('jira down'), { code: 'JIRA_API_ERROR' }); };
  const acc = await A.acceptanceCheck({ issueKey: 'DISP-1' }, null, { jiraRequest: jiraDown, kvs: badKvs });
  assert.equal(acc.ok, false, 'Jira故障不得伪造验收结论');
  assert.equal(acc.data, null);
});

test('meta.kvsKey 按 issueKey 推导，issueKey/projectKey 正确回填', async () => {
  const deps = {
    jiraRequest: async (path) => {
      if (path === '/rest/api/3/search/jql') return { issues: [], isLast: true };
      if (path.startsWith('/rest/api/3/user/assignable')) return [];
      return { key: 'DISP-42', fields: { summary: 'S', issuetype: { name: 'Task' }, priority: { name: 'Medium' }, status: { name: 'To Do' }, labels: [], components: [], subtasks: [], issuelinks: [], updated: '2026-12-12T00:00:00.000Z' } };
    },
    kvs: require('../src/kvsStore.js').memoryKvs(),
  };
  const res = await A.planTask({ issueKey: 'disp-42' }, null, deps);
  assertEnvelopeShape(res, 'plan-task');
  assert.equal(res.meta.issueKey, 'DISP-42', 'issueKey 应被大写规范化');
  assert.equal(res.meta.projectKey, 'DISP', 'projectKey 从 issueKey 推导');
  assert.equal(res.meta.kvsKey, 'dispatch:issue:DISP-42', 'kvsKey 格式正确');
  const wl = await A.checkWorkload({ projectKey: 'disp' }, null, deps);
  assert.equal(wl.meta.projectKey, 'DISP');
  assert.equal(wl.meta.issueKey, null);
});

test('非法 issueKey 返回 INVALID_INPUT 包络（不发任何业务调用）', async () => {
  for (const bad of ['', 'proj 123', 'PROJ-1 OR 1=1', 123]) {
    const res = await A.planTask({ issueKey: bad }, null);
    assertEnvelopeShape(res, 'plan-task');
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'INVALID_INPUT');
    assert.equal(res.error.retryable, false);
    assert.equal(res.data, null);
  }
});

test('check-workload 缺少 projectKey / issueKey 时返回 INVALID_INPUT', async () => {
  const res = await A.checkWorkload({}, null);
  assertEnvelopeShape(res, 'check-workload');
  assert.equal(res.error.code, 'INVALID_INPUT');
  assert.match(res.error.message, /projectKey/i);
});

test('入参类型错误被拒：布尔字段 / integer 范围 / strictness / planJson', async () => {
  const cases = [
    await A.planTask({ issueKey: 'DISP-1', persist: 'yes' }, null),
    await A.checkWorkload({ projectKey: 'DISP', maxIssues: 999 }, null),
    await A.checkWorkload({ projectKey: 'DISP', maxIssues: 5 }, null),
    await A.reviewPlan({ issueKey: 'DISP-1', strictness: 'ultra' }, null),
    await A.reviewPlan({ issueKey: 'DISP-1', planJson: '{bad json' }, null),
    await A.acceptanceCheck({ issueKey: 'DISP-1', requireAllSubtasksDone: 1 }, null),
  ];
  for (const res of cases) {
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'INVALID_INPUT');
  }
});

test('[待核查-C1] issueKey 可从 context 回退解析，且显式 payload 优先', async () => {
  const ctx = { extension: { issue: { key: 'CTX-7' } } };
  const fromCtx = await A.reviewPlan({}, ctx);
  assert.equal(fromCtx.meta.issueKey, 'CTX-7', '从 context.extension.issue.key 回退');
  const explicit = await A.reviewPlan({ issueKey: 'EXPLICIT-9' }, ctx);
  assert.equal(explicit.meta.issueKey, 'EXPLICIT-9', '显式 issueKey 优先于 context');
});

test('actions.panelResolver 改为懒委托真实 @forge/resolver.handler（不再是 stub）', async () => {
  const res = await A.panelResolver({ issueKey: 'DISP-1' }, null);
  assert.equal(res.schemaVersion, '1.0');
  assert.equal(res.action, 'get-panel-state');
  assert.equal(res.meta.issueKey, 'DISP-1');
  assert.equal(typeof res.ok, 'boolean');
  // 旧 Zero-State stub 字段必须消失，避免被误读为真实状态。
  assert.equal(res.status, undefined);
  assert.equal(res.stage, undefined);
});
