'use strict';

/**
 * P0 闭合回归（指挥官 2026-12-15 16:19 拍板，滑板喵 hy4flash-free 轮落地）
 * ① 权限声明零残留 ② 写选项 UI / 写参拼装移除 ③ expectedRevision 只进 KVS
 * ④ 未核销写流被拦截、无 Jira 写 ⑤ 测试基线（本文件为新增断言，不 skip、不删旧断言）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const R = require('../src/panelResolver.js');
const S = require('../src/panelState.js');
const A = require('../src/actions.js');
const { makeForgeTransport, makeJiraRequest } = require('../src/jiraClient.js');
const { createPanelMock } = require('../src/panelMock.js');

const WRITE_KEYS = ['assignToAccountId', 'assignTopCandidate', 'postJiraComment'];

function harness() {
  const map = new Map();
  const kvsStore = {
    async getRecord(issueKey) {
      const k = 'dispatch:issue:' + issueKey;
      return map.has(k) ? JSON.parse(JSON.stringify(map.get(k))) : null;
    },
  };
  const calls = [];
  const actions = {
    async planTask(payload, context) {
      calls.push({ action: 'planTask', payload, context });
      return S.makeEnvelope('plan-task', { ok: true, data: { planId: 'p1' } });
    },
    async reviewPlan(payload, context) {
      calls.push({ action: 'reviewPlan', payload, context });
      return S.makeEnvelope('review-plan', { ok: true, data: { verdict: 'APPROVE' } });
    },
    async checkWorkload(payload, context) {
      calls.push({ action: 'checkWorkload', payload, context });
      return S.makeEnvelope('check-workload', { ok: true, data: {} });
    },
    async acceptanceCheck(payload, context) {
      calls.push({ action: 'acceptanceCheck', payload, context });
      return S.makeEnvelope('acceptance-check', { ok: true, data: { decision: 'CONDITIONAL_PASS' } });
    },
  };
  return { calls, map, resolver: R.createPanelResolver({ actions, kvsStore }) };
}

function forgeRoute(strings, ...values) {
  let out = '';
  for (let i = 0; i < strings.length; i += 1) {
    out += strings[i];
    if (i < values.length) out += encodeURIComponent(values[i]);
  }
  return out;
}

function fakeApi(calls) {
  return {
    route: forgeRoute,
    asUser: () => ({
      async requestJira(url, options = {}) {
        calls.push({ url, method: options.method || 'GET', body: options.body });
        return {
          status: 200,
          headers: {},
          json: async () => ({
            key: 'DISP-1',
            fields: {
              summary: 'Login crash on retry',
              description: {
                type: 'doc',
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'AC: tests pass' }] }],
              },
              issuetype: { name: 'Story' },
              priority: { name: 'Medium' },
              status: { name: 'To Do', statusCategory: { key: 'new' } },
              labels: [],
              components: [],
              assignee: null,
              subtasks: [],
              issuelinks: [],
              comment: { comments: [] },
              updated: '2026-12-15T00:00:00.000Z',
            },
          }),
        };
      },
    }),
  };
}

test('P0③ sanitizeWritePayload 真删三写参与控制字段，保留 expectedRevision', () => {
  const clean = R.sanitizeWritePayload({
    issueKey: 'DISP-14', expectedRevision: 3, method: 'POST', action: 'x',
    assignToAccountId: 'u-x', assignTopCandidate: true, postJiraComment: true,
  }, 'DISP-14');
  assert.equal(clean.issueKey, 'DISP-14');
  assert.equal(clean.expectedRevision, 3);
  for (const k of WRITE_KEYS.concat(['method', 'action'])) {
    assert.equal(clean[k], undefined, k);
  }
});

test('P0③ expectedRevision 只进 KVS opts，Jira transport 零出现、无写方法', async () => {
  const h = harness();
  const res = await h.resolver.runPlanTask({
    payload: { issueKey: 'DISP-14', expectedRevision: 0 }, context: {},
  });
  assert.equal(res.ok, true);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].payload.expectedRevision, 0);
  for (const k of WRITE_KEYS) assert.equal(h.calls[0].payload[k], undefined, k);

  const calls = [];
  const kvsOpts = [];
  const kvs = {
    async getRecord() { return null; },
    async updateRecord(issueKey, projectKey, mutator, opts) {
      kvsOpts.push(opts);
      return {
        schemaVersion: '1.0', issueKey, projectKey, revision: 1, stage: 'PLANNED',
        plan: null, reviews: [], acceptance: null, updatedAt: new Date().toISOString(),
      };
    },
  };
  const jiraRequest = makeJiraRequest({ transport: makeForgeTransport(fakeApi(calls)) });
  await A.planTask(
    { issueKey: 'DISP-1', expectedRevision: 7, persist: true, includeWorkload: false },
    null,
    { jiraRequest, kvsStore: kvs }
  );
  assert.ok(kvsOpts.length >= 1, 'expectedRevision 应进入 KVS 写 opts');
  assert.equal(kvsOpts[0].expectedRevision, 7);
  assert.ok(calls.length >= 1, '应有只读 Jira GET');
  for (const c of calls) {
    const wire = c.url + ' ' + String(c.body || '');
    assert.ok(!wire.includes('expectedRevision'), 'wire 不得含 expectedRevision: ' + wire);
    assert.ok(!WRITE_KEYS.some((k) => wire.includes(k)), 'wire 不得含写参: ' + wire);
    assert.notEqual(c.method, 'PUT');
    assert.notEqual(c.method, 'DELETE');
    assert.ok(!/\/assignee|\/comment/.test(c.url), '不得命中 Jira 写端点: ' + c.url);
  }
});

test('P0④ 未核销写流被拦截：带写参不调用 action、不产生 Jira 写', async () => {
  for (const method of ['runPlanTask', 'runReviewPlan', 'runAcceptanceCheck']) {
    const h = harness();
    const res = await h.resolver[method]({
      payload: {
        issueKey: 'DISP-14',
        assignTopCandidate: true,
        assignToAccountId: 'u-x',
        postJiraComment: true,
      },
      context: {},
    });
    assert.equal(res.ok, false, method);
    assert.equal(res.error.code, 'PERMISSION_DENIED', method);
    assert.match(res.error.message, /not yet verified on a live Jira site/);
    assert.equal(h.calls.length, 0, method + ' 不得调用后端 action');
  }
});

test('P0④ panelMock withheld 语义保留：写意图不模拟写、字段恒 false', async () => {
  const m = createPanelMock({ issueKey: 'DISP-14' });
  const r = await m.invoke('runPlanTask', {
    issueKey: 'DISP-14', assignTopCandidate: true, assignToAccountId: 'u-dave',
  });
  assert.equal(r.ok, true);
  assert.equal(r.data.assignmentApplied, false);
  assert.ok(r.warnings.some((w) => /withheld/i.test(w)), 'mock 明示 withheld');
  assert.ok(r.warnings.some((w) => /no Jira .* write/i.test(w)));
  const a = await m.invoke('runAcceptanceCheck', { issueKey: 'DISP-14', postJiraComment: true });
  assert.equal(a.data.commentPosted, false, 'comment write intent 不得落地');
});

test('P0①② 写选项 UI 与权限声明零残留，横幅整串保留', () => {
  const app = read('static/panel/panelApp.js');
  for (const frag of ['state.write', 'opt-assign', 'opt-comment', 'wantsWrite', 'Write Options',
    'assignTopCandidate', 'assignToAccountId', 'postJiraComment']) {
    assert.ok(!app.includes(frag), 'panelApp.js 残留: ' + frag);
  }
  for (const banner of ['Mock UI', 'Seeded Engine Output', 'DEMO DATA', 'no live Jira writes']) {
    assert.ok(app.includes(banner), '横幅缺失: ' + banner);
  }
  assert.equal(read('static/panel/build/panelApp.js'), app, 'build 产物与源码逐字同步');
  for (const rel of ['README.md', 'manifest.yml', 'skill.md']) {
    assert.ok(!read(rel).includes('write:jira-work'), rel + ' 残留 write:jira-work');
  }
});
