'use strict';

/**
 * P0 清仓 09 回归（真实请求形状，不用 mock 掩盖）
 *
 * 假 api 只插在 Forge 边界：
 *   - route 按 Forge 语义实现 —— 静态段原样拼接，每个插值 encodeURIComponent；
 *   - asUser().requestJira 捕获最终 URL / method / body 字符串，并按路径返回真实形状 JSON。
 * 再经 makeJiraRequest({transport: makeForgeTransport(fakeApi)}) 跑
 * actions.planTask / actions.checkWorkload 全链路，断言请求形状正确。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('../src/actions.js');
const { memoryKvs } = require('../src/kvsStore.js');
const {
  JiraError,
  buildRoute,
  makeForgeTransport,
  makeJiraRequest,
} = require('../src/jiraClient.js');

function adf(text) {
  return { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
}

function issueObj(key = 'DISP-1') {
  return {
    key,
    fields: {
      summary: 'Login crash on retry',
      description: adf('x'.repeat(120)),
      issuetype: { name: 'Bug' },
      priority: { name: 'High' },
      status: { name: 'To Do' },
      labels: [],
      components: [],
      assignee: null,
      subtasks: [],
      issuelinks: [],
      updated: '2026-12-12T00:00:00.000Z',
    },
  };
}

/** Forge route 标签语义：静态段原样、插值 encodeURIComponent。 */
function forgeRoute(strings, ...values) {
  let out = '';
  for (let i = 0; i < strings.length; i += 1) {
    out += strings[i];
    if (i < values.length) out += encodeURIComponent(values[i]);
  }
  return out;
}

/** 假 Forge api：只在边界捕获请求；按 route 字符串分派真实形状响应。 */
function makeFakeApi() {
  const calls = [];

  function responseFor(url, method) {
    if (/^\/rest\/api\/3\/issue\/[^/?]+\?fields=/.test(url)) {
      return issueObj('DISP-1');
    }
    if (/^\/rest\/api\/3\/issue\/[^/?]+\/assignee$/.test(url)) {
      return undefined; // Jira PUT assignee -> 204 No Content
    }
    if (url === '/rest/api/3/search/jql') {
      return {
        issues: [
          {
            key: 'DISP-2',
            fields: {
              assignee: { accountId: 'u-free', displayName: 'Free Fox' },
              status: { statusCategory: { key: 'new' } },
              priority: { name: 'Low' },
              issuelinks: [],
            },
          },
        ],
        isLast: true,
      };
    }
    if (/^\/rest\/api\/3\/user\/assignable\/search\?/.test(url)) {
      return [
        { accountId: 'u-free', displayName: 'Free Fox', active: true, accountType: 'atlassian' },
      ];
    }
    throw new Error(`fake api: unexpected route ${method} ${url}`);
  }

  const api = {
    route: forgeRoute,
    asUser() {
      return {
        async requestJira(url, options = {}) {
          const method = options.method || 'GET';
          calls.push({ url, method, body: options.body });
          const data = responseFor(url, method);
          if (data === undefined) {
            return { status: 204, headers: {}, json: async () => null };
          }
          return { status: 200, headers: {}, json: async () => data };
        },
      };
    },
  };
  return { api, calls };
}

test('P0-1 planTask 全链路：issue GET 路径分段未编码、无 %2F/%3F；只读构建不发 PUT', async () => {
  const { api, calls } = makeFakeApi();
  const jiraRequest = makeJiraRequest({ transport: makeForgeTransport(api) });
  const res = await A.planTask(
    { issueKey: 'DISP-1', includeWorkload: true, persist: false },
    null,
    { jiraRequest, kvs: memoryKvs() }
  );
  assert.equal(res.ok, true, JSON.stringify(res.error));

  const getIssue = calls.find((c) => c.url.includes('/issue/DISP-1?fields='));
  assert.ok(getIssue, '应有 issue GET 调用');
  assert.equal(getIssue.method, 'GET');
  assert.ok(getIssue.url.includes('/rest/api/3/issue/DISP-1?fields='), '静态路径段必须原样未编码');
  assert.ok(!getIssue.url.includes('%2F'), `URL 不得含编码斜杠: ${getIssue.url}`);
  assert.ok(!getIssue.url.includes('%3F'), `URL 不得含编码问号: ${getIssue.url}`);

  const assignable = calls.find((c) => c.url.includes('/user/assignable/search'));
  assert.ok(assignable, '应有 assignable 调用');
  assert.equal(assignable.url, '/rest/api/3/user/assignable/search?project=DISP&maxResults=50');

  const assign = calls.find((c) => c.method === 'PUT');
  assert.ok(!assign, '只读构建不得发出 assignee PUT');
  assert.ok(!res.data.assignmentApplied);
});

test('P0-2 checkWorkload 全链路：search/jql body 只序列化一次，JSON.parse 一次即得对象', async () => {
  const { api, calls } = makeFakeApi();
  const jiraRequest = makeJiraRequest({ transport: makeForgeTransport(api) });
  const res = await A.checkWorkload({ projectKey: 'disp' }, null, { jiraRequest, kvs: memoryKvs() });
  assert.equal(res.ok, true, JSON.stringify(res.error));

  const search = calls.find((c) => c.url === '/rest/api/3/search/jql');
  assert.ok(search, '应有 search/jql 调用');
  assert.equal(search.method, 'POST');
  assert.equal(typeof search.body, 'string', 'Forge 边界 body 应为字符串');
  const parsed = JSON.parse(search.body);
  assert.equal(typeof parsed, 'object', 'JSON.parse 一次应得对象，而非字符串（双重 stringify 会得字符串）');
  assert.ok(!Array.isArray(parsed));
  assert.match(parsed.jql, /project = "DISP"/);
  assert.equal(parsed.maxResults, 100);
  assert.deepEqual(parsed.fields, ['assignee', 'status', 'priority', 'issuelinks', 'updated']);
  assert.equal(res.data.projectKey, 'DISP');
  assert.equal(res.data.sampledIssuesCount, 1);
});

test('未知路径 fail-closed：buildRoute 抛 INTERNAL_ERROR 且 jiraRequest 不发请求', async () => {
  const { api, calls } = makeFakeApi();
  assert.throws(
    () => buildRoute(api.route, '/rest/api/3/issue/DISP-1/secret'),
    (e) => e instanceof JiraError && e.code === 'INTERNAL_ERROR'
  );
  const jiraRequest = makeJiraRequest({ transport: makeForgeTransport(api) });
  await assert.rejects(
    jiraRequest('/rest/api/3/evil/path', { method: 'GET' }),
    (e) => e instanceof JiraError && e.code === 'INTERNAL_ERROR'
  );
  assert.equal(calls.length, 0, '未知路径不得发起任何 Jira 请求');
});

test('issueKey/projectKey 在 Forge 边界即被正则白名单拒绝，不发请求', async () => {
  const { api, calls } = makeFakeApi();
  for (const p of [
    '/rest/api/3/issue/DISP-1 OR 1=1?fields=summary',
    '/rest/api/3/user/assignable/search?project=bad key&maxResults=50',
  ]) {
    assert.throws(
      () => buildRoute(api.route, p),
      (e) => e instanceof JiraError && e.code === 'INTERNAL_ERROR'
    );
  }
  assert.equal(calls.length, 0);
});

test('防御：string body 原样透传，不二次编码', async () => {
  const { api, calls } = makeFakeApi();
  const jiraRequest = makeJiraRequest({ transport: makeForgeTransport(api) });
  const raw = JSON.stringify({ jql: 'project = "DISP"', maxResults: 1, fields: [] });
  await jiraRequest('/rest/api/3/search/jql', { method: 'POST', body: raw });
  const search = calls.find((c) => c.url === '/rest/api/3/search/jql');
  assert.equal(search.body, raw, 'string body 必须逐字透传');
  assert.equal(typeof JSON.parse(search.body).maxResults, 'number');
});

test('429 retry-after 从 Headers 对象（.get）读取并按值退避', async () => {
  const waits = [];
  let n = 0;
  const transport = async () => {
    n += 1;
    if (n === 1) {
      return {
        status: 429,
        headers: { get: (k) => (k.toLowerCase() === 'retry-after' ? '0' : null) },
        json: async () => ({ message: 'slow down' }),
      };
    }
    return { status: 200, headers: {}, json: async () => ({ ok: true }) };
  };
  const jiraRequest = makeJiraRequest({
    transport,
    sleep: async (ms) => { waits.push(ms); },
    now: () => 0,
  });
  const data = await jiraRequest('/rest/api/3/search/jql', { method: 'POST', deadlineMs: 10000 });
  assert.deepEqual(data, { ok: true });
  assert.equal(waits.length, 1);
  assert.equal(waits[0], 200, 'Headers.get("retry-after")="0" -> 下限 200ms');
});

// ---- 14号终审 REG-P0-01~04 ---------------------------------------------------
test('REG-P0-01 全端点分段路由 + 无写构建不发 POST /comment（经 makeForgeTransport）', async () => {
  const calls = [];
  const api = {
    route: forgeRoute,
    asUser: () => ({
      async requestJira(url, options = {}) {
        calls.push({ url, method: options.method || 'GET', body: options.body, headers: options.headers });
        if (/^\/rest\/api\/3\/issue\/DISP-1\?fields=/.test(url)) {
          return {
            status: 200, headers: {},
            json: async () => ({
              key: 'DISP-1',
              fields: {
                summary: 'Normal feature',
                description: adf('AC: unit tests pass'),
                issuetype: { name: 'Story' }, priority: { name: 'Medium' },
                status: { name: 'Done', statusCategory: { key: 'done' } },
                assignee: { accountId: 'u1', displayName: 'Dev' },
                subtasks: [], issuelinks: [], labels: [], components: [],
                comment: { comments: [{ body: adf('Verified in PR #42') }] },
                updated: '2026-12-12T00:00:00.000Z',
              },
            }),
          };
        }
        throw new Error(`unexpected route: ${url}`);
      },
    }),
  };
  const jiraRequest = makeJiraRequest({ transport: makeForgeTransport(api) });
  const kvs = memoryKvs();
  await A.planTask({ issueKey: 'DISP-1', includeWorkload: false }, null, { jiraRequest, kvs });
  const rev = await A.reviewPlan({ issueKey: 'DISP-1' }, null, { jiraRequest, kvs });
  assert.equal(rev.ok, true);
  assert.equal(rev.data.verdict, 'APPROVE');
  const acc = await A.acceptanceCheck({ issueKey: 'DISP-1' }, null, { jiraRequest, kvs });
  assert.equal(acc.ok, true);
  assert.equal(acc.data.commentPosted, false);
  assert.equal(acc.data.decision, 'CONDITIONAL_PASS');
  for (const c of calls) {
    assert.ok(!c.url.includes('%2F') && !c.url.includes('%3F'), `route 整段编码: ${c.url}`);
    if (c.method === 'GET') assert.equal(c.body, undefined, 'GET 不带 body');
  }
  const commentCall = calls.find((c) => c.url === '/rest/api/3/issue/DISP-1/comment');
  assert.ok(!commentCall, '无写构建不得发出 POST /comment');
  assert.ok(acc.data.suggestedCommentMarkdown.includes('DISP-1'));
});

test('REG-P0-02 checkWorkload 翻页第2页 nextPageToken 仅序列化一次', async () => {
  const bodies = [];
  let page = 0;
  const api = {
    route: forgeRoute,
    asUser: () => ({
      async requestJira(url, options = {}) {
        if (url === '/rest/api/3/search/jql') {
          bodies.push(options.body);
          page += 1;
          return {
            status: 200, headers: {},
            json: async () => (page === 1
              ? { issues: [{ key: 'DISP-1', fields: { assignee: null, status: {}, priority: {}, issuelinks: [] } }], nextPageToken: 'tok-2', isLast: false }
              : { issues: [{ key: 'DISP-2', fields: { assignee: null, status: {}, priority: {}, issuelinks: [] } }], isLast: true }),
          };
        }
        return { status: 200, headers: {}, json: async () => [] };
      },
    }),
  };
  const jiraRequest = makeJiraRequest({ transport: makeForgeTransport(api) });
  const res = await A.checkWorkload({ projectKey: 'DISP', maxIssues: 100 }, null, { jiraRequest });
  assert.equal(res.ok, true);
  assert.equal(bodies.length, 2);
  const p2 = JSON.parse(bodies[1]);
  assert.equal(typeof p2, 'object');
  assert.equal(p2.nextPageToken, 'tok-2');
});

test('REG-P0-03 buildRoute 注入拦截 fail-closed（含 /comment 畸形与 fields 注入）', () => {
  for (const badPath of [
    '/rest/api/3/issue/DISP-1/../DISP-2?fields=summary',
    '/rest/api/3/issue/disp-1?fields=summary',
    '/rest/api/3/issue/DISP-1/assignee?extra=1',
    '/rest/api/3/issue/DISP-1/comment?extra=1',
    '/rest/api/3/issue/DISP-1?fields=summary;DROP',
    '/rest/api/3/user/assignable/search?project=DISP&maxResults=100',
  ]) {
    assert.throws(
      () => buildRoute(forgeRoute, badPath),
      (e) => e instanceof JiraError && e.code === 'INTERNAL_ERROR',
      `应拦截: ${badPath}`
    );
  }
  // 2026-12-16 指挥官裁决「先验后删」：写路由已移除，两条路径 fail-closed。
  for (const deadPath of [
    '/rest/api/3/issue/DISP-1/comment',
    '/rest/api/3/issue/DISP-1/assignee',
  ]) {
    assert.throws(
      () => buildRoute(forgeRoute, deadPath),
      (e) => e instanceof JiraError && e.code === 'INTERNAL_ERROR',
      `写路由应 fail-closed: ${deadPath}`
    );
  }
});

test('REG-P0-04 @forge/api ESM/CJS 互操作 {default:{asUser}, route}', async () => {
  let hit = false;
  const esmApi = {
    route: forgeRoute,
    default: {
      asUser: () => ({
        async requestJira(url) {
          hit = true;
          assert.equal(url, '/rest/api/3/search/jql');
          return { status: 200, headers: {}, json: async () => ({ issues: [], isLast: true }) };
        },
      }),
    },
  };
  const jiraRequest = makeJiraRequest({ transport: makeForgeTransport(esmApi) });
  const out = await jiraRequest('/rest/api/3/search/jql', { method: 'POST', body: { jql: 'project="DISP"' } });
  assert.equal(hit, true);
  assert.deepEqual(out.issues, []);
});
