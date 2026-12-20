'use strict';

/**
 * check-workload 真逻辑核心单测（node:test + assert/strict，零外部依赖）。
 * 运行：node --test test/workload.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const W = require('../src/workload.js');

const { computeProjectWorkload, countOpenInwardBlockers, loadLevelForScore, WEIGHTING_FORMULA } = W;

const EXPECTED_JQL = 'project = "DISP" AND statusCategory != Done ORDER BY priority DESC, updated DESC';

function makeIssue(key, accountId, displayName, opts = {}) {
  return {
    key,
    fields: {
      assignee: accountId ? { accountId, displayName: displayName || accountId } : null,
      status: { statusCategory: { key: opts.statusKey || 'new' } },
      priority: { name: opts.priority || 'Medium' },
      issuelinks: opts.issuelinks || [],
      updated: '2026-12-01T00:00:00.000Z',
    },
  };
}

/** 一条 inward 为 "is blocked by" 的链接；categoryKey 省略表示 statusCategory 缺失。 */
function blockedBy(key, categoryKey) {
  const fields = categoryKey === undefined ? {} : { status: { statusCategory: { key: categoryKey } } };
  return {
    type: { inward: 'is blocked by', outward: 'blocks' },
    inwardIssue: { key, fields },
  };
}

// ---- 场景 T-U03：两页、3 名成员（含 0 负载与超载）、2 条未指派 -----------------
test('T-U03：两页翻页 + 3 名成员 + 2 条未指派，聚合/排序/推荐全部正确', async () => {
  const page1 = [
    makeIssue('ALI-1', 'u-alice', 'Alice'),
    makeIssue('ALI-2', 'u-alice', 'Alice', { statusKey: 'indeterminate' }),
    makeIssue('ALI-3', 'u-alice', 'Alice', { priority: 'High' }),
    makeIssue('BOB-1', 'u-bob', 'Bob', { statusKey: 'indeterminate' }),
    makeIssue('BOB-2', 'u-bob', 'Bob', { statusKey: 'indeterminate', priority: 'High' }),
    makeIssue('BOB-3', 'u-bob', 'Bob', { statusKey: 'indeterminate' }),
    makeIssue('UNA-1', null),
  ];
  const page2 = [
    makeIssue('BOB-4', 'u-bob', 'Bob', { priority: 'Critical', issuelinks: [blockedBy('DEP-1', 'new')] }),
    makeIssue('BOB-5', 'u-bob', 'Bob'),
    makeIssue('BOB-6', 'u-bob', 'Bob'),
    makeIssue('UNA-2', null),
  ];
  const roster = [
    { accountId: 'u-carol', displayName: 'Carol', active: true, accountType: 'atlassian' },
    { accountId: 'u-alice', displayName: 'Alice', active: true, accountType: 'atlassian' },
    { accountId: 'u-bob', displayName: 'Bob', active: true, accountType: 'atlassian' },
    { accountId: 'u-bot', displayName: 'Bot', active: true, accountType: 'app' },
    { accountId: 'u-idle', displayName: 'Idle', active: false, accountType: 'atlassian' },
  ];

  const calls = [];
  async function jiraRequest(path, options) {
    calls.push({ path, options });
    if (path === '/rest/api/3/search/jql') {
      const body = options.body;
      assert.equal(typeof body, 'object', 'body 应为对象，序列化只在 jiraClient 的 Forge 边界发生一次');
      assert.equal(options.method, 'POST');
      if (!body.nextPageToken) {
        return { issues: page1, nextPageToken: 'page-2', isLast: false };
      }
      assert.equal(body.nextPageToken, 'page-2');
      return { issues: page2, isLast: true };
    }
    if (path.indexOf('/rest/api/3/user/assignable/search') === 0) {
      assert.equal(options.method, 'GET');
      return roster;
    }
    throw new Error(`unexpected path: ${path}`);
  }

  const res = await computeProjectWorkload({ projectKey: 'DISP', jiraRequest });

  // 翻页与请求契约
  assert.equal(calls.length, 3, '2 次 search + 1 次 assignable');
  assert.equal(calls[0].path, '/rest/api/3/search/jql');
  assert.equal(calls[1].path, '/rest/api/3/search/jql');
  assert.equal(calls[1].options.body.nextPageToken, 'page-2');
  assert.equal(res.data.jqlUsed, EXPECTED_JQL);
  assert.equal(res.data.sampledIssuesCount, 11);
  assert.equal(res.data.truncated, false);
  assert.equal(res.data.weightingFormula, WEIGHTING_FORMULA);
  assert.equal(res.degraded, false);
  assert.deepEqual(res.warnings, []);

  // 聚合：unassigned 与 bot/inactive 均不得进入成员
  assert.equal(res.data.unassignedCount, 2);
  assert.deepEqual(res.data.members.map((m) => m.accountId), ['u-bob', 'u-alice', 'u-carol']);

  const bob = res.data.members[0];
  assert.equal(bob.openCount, 6);
  assert.equal(bob.inProgressCount, 3);
  assert.equal(bob.highPriorityCount, 2);
  assert.equal(bob.blockedCount, 1);
  assert.equal(bob.weightedScore, 14); // 6 + 3*1.5 + 2*1.5 + 1*0.5
  assert.equal(bob.loadLevel, 'OVERLOADED');
  assert.deepEqual(bob.topIssueKeys, ['BOB-1', 'BOB-2', 'BOB-3', 'BOB-4', 'BOB-5']);

  const alice = res.data.members[1];
  assert.equal(alice.openCount, 3);
  assert.equal(alice.inProgressCount, 1);
  assert.equal(alice.highPriorityCount, 1);
  assert.equal(alice.blockedCount, 0);
  assert.equal(alice.weightedScore, 6); // 3 + 1.5 + 1.5
  assert.equal(alice.loadLevel, 'MEDIUM');

  const carol = res.data.members[2];
  assert.equal(carol.weightedScore, 0);
  assert.equal(carol.loadLevel, 'LOW');
  assert.deepEqual(carol.topIssueKeys, []);

  // 推荐按升序，同分再按 accountId（本场景分数各异）
  assert.deepEqual(
    res.data.recommendedAssignees.map((m) => m.accountId),
    ['u-carol', 'u-alice', 'u-bob']
  );
  assert.deepEqual(
    res.data.recommendedAssignees.map((m) => m.weightedScore),
    [0, 6, 14]
  );
  assert.equal(
    res.data.recommendedAssignees[2].reason,
    'score=14 (6 open, 3 in-progress, 2 high-pri)'
  );
  for (const r of res.data.recommendedAssignees) {
    assert.deepEqual(Object.keys(r).sort(), ['accountId', 'displayName', 'loadLevel', 'reason', 'weightedScore']);
  }
});

// ---- 场景 T-U04：assignable 403 降级 + maxIssues 截断 -----------------------
test('T-U04：assignable 403 时 degraded 仍出统计；maxIssues 截断时 truncated=true', async () => {
  const page = [];
  for (let i = 1; i <= 10; i += 1) {
    page.push(makeIssue(`CAP-${i}`, 'u-carol', 'Carol'));
  }

  let searchCalls = 0;
  async function jiraRequest(path) {
    if (path === '/rest/api/3/search/jql') {
      searchCalls += 1;
      // 仍有下一页，但因 maxIssues=10 触达上限而截断
      return { issues: page, nextPageToken: 'still-more', isLast: false };
    }
    if (path.indexOf('/rest/api/3/user/assignable/search') === 0) {
      const err = new Error('forbidden');
      err.code = 'PERMISSION_DENIED';
      throw err;
    }
    throw new Error(`unexpected path: ${path}`);
  }

  const res = await computeProjectWorkload({
    projectKey: 'DISP',
    maxIssues: 10,
    jiraRequest,
  });

  assert.equal(searchCalls, 1, '触达 maxIssues 后不应再请求下一页');
  assert.equal(res.data.sampledIssuesCount, 10);
  assert.equal(res.data.truncated, true);
  assert.equal(res.degraded, true);
  assert.ok(res.warnings.some((w) => w.indexOf('PERMISSION_DENIED') !== -1), 'warnings 记录 roster 降级');
  assert.ok(res.warnings.some((w) => w.indexOf('maxIssues=10') !== -1), 'warnings 记录截断上限');

  // 40? 不，10 open * 1.0 = 10 → HIGH；统计照常产出
  assert.equal(res.data.members.length, 1);
  assert.equal(res.data.members[0].accountId, 'u-carol');
  assert.equal(res.data.members[0].openCount, 10);
  assert.equal(res.data.members[0].weightedScore, 10);
  assert.equal(res.data.members[0].loadLevel, 'HIGH');
  assert.equal(res.data.unassignedCount, 0);
});

// ---- JQL 注入防护 -----------------------------------------------------------
test('JQL 注入防护：非法 projectKey 抛 INVALID_INPUT 且不调用 jiraRequest', async () => {
  let calls = 0;
  const jiraRequest = async () => { calls += 1; return {}; };

  for (const bad of ['DISP" OR 1=1', 'disp', 'A', 'DISP_TOO_LONG_KEY_1234567890']) {
    await assert.rejects(
      () => computeProjectWorkload({ projectKey: bad, jiraRequest }),
      (err) => {
        assert.equal(err.code, 'INVALID_INPUT');
        assert.match(err.message, /Invalid projectKey/);
        return true;
      },
      `应拒绝非法 projectKey: ${bad}`
    );
  }
  assert.equal(calls, 0, '校验失败不得发起任何 Jira 调用');
});

// ---- filterTokens -----------------------------------------------------------
test('filterTokens：accountId 精确（小写比较）或 displayName 子串命中才保留', async () => {
  const issues = [
    makeIssue('ALI-1', 'u-alice', 'Alice'),
    makeIssue('BOB-1', 'u-bob', 'Bob'),
    makeIssue('UNA-1', null),
  ];
  const roster = [
    { accountId: 'u-alice', displayName: 'Alice', accountType: 'atlassian' },
    { accountId: 'u-bob', displayName: 'Bob', accountType: 'atlassian' },
    { accountId: 'u-carol', displayName: 'Carol', accountType: 'atlassian' },
  ];
  const jiraRequest = async (path) =>
    path === '/rest/api/3/search/jql' ? { issues, isLast: true } : roster;

  const byName = await computeProjectWorkload({ projectKey: 'DISP', filterTokens: ['alice'], jiraRequest });
  assert.deepEqual(byName.data.members.map((m) => m.accountId), ['u-alice']);
  assert.equal(byName.data.unassignedCount, 1, '过滤成员不影响 unassigned 统计');

  const byAccountId = await computeProjectWorkload({ projectKey: 'DISP', filterTokens: ['U-BOB'], jiraRequest });
  assert.deepEqual(byAccountId.data.members.map((m) => m.accountId), ['u-bob']);

  const none = await computeProjectWorkload({ projectKey: 'DISP', filterTokens: ['zzz'], jiraRequest });
  assert.deepEqual(none.data.members, []);
  assert.deepEqual(none.data.recommendedAssignees, []);
});

// ---- 同分按 accountId 排序 --------------------------------------------------
test('members 降序与 recommended 升序在同分时均按 accountId 字典序', async () => {
  // 故意把 u-zoe 先插入 roster，验证插入顺序不影响确定性排序
  const roster = [
    { accountId: 'u-zoe', displayName: 'Zoe', accountType: 'atlassian' },
    { accountId: 'u-aaron', displayName: 'Aaron', accountType: 'atlassian' },
  ];
  const jiraRequest = async (path) =>
    path === '/rest/api/3/search/jql' ? { issues: [], isLast: true } : roster;

  const res = await computeProjectWorkload({ projectKey: 'DISP', jiraRequest });
  const ids = ['u-aaron', 'u-zoe'];
  assert.deepEqual(res.data.members.map((m) => m.accountId), ids);
  assert.deepEqual(res.data.recommendedAssignees.map((m) => m.accountId), ids);
  assert.deepEqual(res.data.members.map((m) => m.weightedScore), [0, 0]);
});

// ---- 纯函数：blocker 统计 / 分档 / 公式 -------------------------------------
test('countOpenInwardBlockers：大小写不敏感、done 排除、字段缺失保守计入', () => {
  assert.equal(countOpenInwardBlockers(undefined), 0);
  assert.equal(countOpenInwardBlockers([]), 0);

  const links = [
    blockedBy('NO-STATUS'),                    // 无 statusCategory → 计入
    { type: { inward: 'Is Blocked By' }, inwardIssue: { fields: {} } }, // 大小写不敏感 → 计入
    blockedBy('OPEN-1', 'new'),                // open → 计入
    blockedBy('DONE-1', 'Done'),               // done → 排除
    blockedBy('DONE-2', 'done'),               // done 小写 → 排除
    { type: { inward: 'blocks' }, inwardIssue: { fields: {} } }, // 非 blocked by → 排除
    { type: { inward: 'is blocked by' } },      // 无 inwardIssue → 排除
  ];
  assert.equal(countOpenInwardBlockers(links), 3);
});

test('loadLevelForScore 边界：3/7/12 分档正确，WEIGHTING_FORMULA 精确', () => {
  assert.equal(WEIGHTING_FORMULA, 'open*1.0 + inProgress*1.5 + highPriority*1.5 + blocked*0.5');
  assert.equal(loadLevelForScore(0), 'LOW');
  assert.equal(loadLevelForScore(3), 'LOW');
  assert.equal(loadLevelForScore(3.1), 'MEDIUM');
  assert.equal(loadLevelForScore(7), 'MEDIUM');
  assert.equal(loadLevelForScore(7.1), 'HIGH');
  assert.equal(loadLevelForScore(12), 'HIGH');
  assert.equal(loadLevelForScore(12.1), 'OVERLOADED');
});

// ---- 错误透传 / 超时降级 ----------------------------------------------------
test('search/jql 失败时带 code 的错误直接向上抛，不被降级吞掉', async () => {
  const jiraRequest = async () => {
    const err = new Error('jira down');
    err.code = 'JIRA_API_ERROR';
    throw err;
  };
  await assert.rejects(
    () => computeProjectWorkload({ projectKey: 'DISP', jiraRequest }),
    (err) => { assert.equal(err.code, 'JIRA_API_ERROR'); return true; }
  );
});

test('deadlineMs 已过期：truncated + degraded + warning，且不再翻页搜索', async () => {
  const paths = [];
  const jiraRequest = async (path) => { paths.push(path); return { issues: [], isLast: true }; };
  const res = await computeProjectWorkload({
    projectKey: 'DISP',
    deadlineMs: Date.now() - 1000,
    jiraRequest,
  });
  assert.equal(paths.filter((p) => p === '/rest/api/3/search/jql').length, 0, '超时后不发 search');
  assert.equal(paths.filter((p) => p.indexOf('/rest/api/3/user/assignable/search') === 0).length, 1, 'roster 仍按约定尝试一次');
  assert.equal(res.data.sampledIssuesCount, 0);
  assert.equal(res.data.truncated, true);
  assert.equal(res.degraded, true);
  assert.ok(res.warnings.some((w) => w.indexOf('Time budget') !== -1));
});
