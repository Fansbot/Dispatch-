'use strict';

/**
 * =============================================================================
 * Dispatch — `review-plan` 缺口单测与冒烟桩（test/review-plan.test.js）
 * =============================================================================
 * 对应蓝图章节：
 *   ~/workspace/ai-office/quota-burn/01-codegeist-blueprint.md
 *     - §2.0 A  统一包络校验
 *     - §2.2    Action 2: review-plan 全部 8 条审查规则（R1–R8）与降级策略
 *     - §5.3    单元测试矩阵 T-U07 / T-U08 / T-U09 与 T-E09（KVS FIFO 5 截断）
 *
 * 运行方式：node --test test/review-plan.test.js
 *
 * 待核查 API 清单（查什么、去哪查）：
 *   - [待核查-C1] context.extension.issue.key 路径
 *       查什么：Rovo Chat / 外部 MCP 传入 context 的真实字段结构
 *       去哪查：D1/D2 Demo Site 实测脱敏打印 Object.keys(context) + Forge Docs > Rovo Actions
 *   - [待核查-S2] Jira REST v3 GET /rest/api/3/issue/{issueKey}
 *       查什么：分段 route 模板 + asUser() 在三端（Chat/MCP/Panel）的返回与权限行为
 *       去哪查：Atlassian Forge Docs > Product fetch API + Jira Cloud REST API v3 Get issue
 *   - [待核查-K1] @forge/kvs 单值配额
 *       查什么：连续写入 5 条 compactReview 后的总字节占用与上限阈值
 *       去哪查：Atlassian Forge Docs > Storage / KVS Quotas + T-E09 实测
 * =============================================================================
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { reviewPlan } = require('../src/review-plan.js');
const { AppError, ERROR_CODES } = require('../src/_shared.js');
const {
  createMockJiraRequest,
  createMockKvs,
  makeBlockedLink,
  makeJiraIssue,
  makeValidPlan,
} = require('./mocks/forge-mocks.js');

function assertValidReviewEnvelope(res) {
  assert.equal(res.schemaVersion, '1.0');
  assert.equal(res.action, 'review-plan');
  assert.equal(typeof res.ok, 'boolean');
  assert.equal(typeof res.degraded, 'boolean');
  assert.ok(Array.isArray(res.warnings));
  assert.ok(res.meta && typeof res.meta.executedAt === 'string');
  assert.ok(Number.isInteger(res.meta.durationMs) && res.meta.durationMs >= 0);
  if (res.error) {
    assert.ok(ERROR_CODES.includes(res.error.code));
  }
}

test('T-U07：空 acceptanceCriteria + 阶段依赖成环 -> 命中 R1_NO_AC(P0) 与 R3_BROKEN_WORKFLOW(P0)，BLOCK 且 riskScore>=80', async () => {
  const brokenPlan = makeValidPlan({
    acceptanceCriteria: [],
    stages: [
      { id: 'S1_PLAN', order: 1, phase: 'PLAN', role: 'Planner', objective: 'Plan', deliverable: 'D', dependsOn: ['S3_EXECUTE'], exitCriteria: ['x'] },
      { id: 'S2_REVIEW', order: 2, phase: 'REVIEW', role: 'Reviewer', objective: 'Rev', deliverable: 'D', dependsOn: ['S1_PLAN'], exitCriteria: ['x'] },
      { id: 'S3_EXECUTE', order: 3, phase: 'EXECUTE', role: 'Dev', objective: 'Exec', deliverable: 'D', dependsOn: ['S2_REVIEW'], exitCriteria: ['x'] },
      { id: 'S4_VERIFY', order: 4, phase: 'VERIFY', role: 'QA', objective: 'Ver', deliverable: 'D', dependsOn: ['S3_EXECUTE'], exitCriteria: ['x'] },
    ],
  });

  const jiraRequest = createMockJiraRequest(async () => makeJiraIssue());
  const kvs = createMockKvs();

  const res = await reviewPlan(
    { issueKey: 'DISP-42', planJson: JSON.stringify(brokenPlan) },
    null,
    { jiraRequest, kvs, now: () => 1765534000000 }
  );

  assertValidReviewEnvelope(res);
  assert.equal(res.ok, true);
  assert.equal(res.degraded, false);
  assert.equal(res.data.verdict, 'BLOCK');
  assert.ok(res.data.riskScore >= 80, `riskScore should be >= 80, got ${res.data.riskScore}`);
  assert.equal(res.data.summaryCounts.P0, 2);
  const codes = res.data.findings.map((f) => f.ruleCode);
  assert.ok(codes.includes('R1_NO_AC'));
  assert.ok(codes.includes('R3_BROKEN_WORKFLOW'));
  assert.ok(res.data.revisedPatches.some((p) => p.reason === 'R1_NO_AC'));
  assert.equal(res.data.persisted, true);
});

test('T-U08：阻塞 + 无负责人 + token/migration 缺 rollback + 陈旧快照 -> standard=REVISE，strict 升级 R2 为 P0 并 BLOCK', async () => {
  const riskyPlan = makeValidPlan({
    assigneeRecommendation: null,
    issueSnapshot: {
      ...makeValidPlan().issueSnapshot,
      summary: 'Token auth migration in prod',
      updated: '2026-12-12T08:00:00.000Z',
    },
    acceptanceCriteria: [
      { id: 'AC-1', text: 'Migrate OAuth token schema to v2', source: 'ISSUE_DESCRIPTION' },
      { id: 'AC-2', text: 'Verify API returns HTTP 200 on staging', source: 'ISSUE_DESCRIPTION' },
    ],
  });

  const liveIssue = makeJiraIssue({
    summary: 'Token auth migration in prod',
    assignee: null,
    labels: ['migration', 'security'],
    issuelinks: [makeBlockedLink('DISP-99', 'new')],
    updated: '2026-12-12T11:30:00.000Z',
  });

  const jiraRequest = createMockJiraRequest(async () => liveIssue);
  const kvsStd = createMockKvs({ 'dispatch:issue:DISP-42': { schemaVersion: '1.0', issueKey: 'DISP-42', projectKey: 'DISP', revision: 1, stage: 'PLANNED', plan: riskyPlan, reviews: [], acceptance: null } });

  const stdRes = await reviewPlan({ issueKey: 'DISP-42', strictness: 'standard' }, null, { jiraRequest, kvs: kvsStd });
  assertValidReviewEnvelope(stdRes);
  assert.equal(stdRes.ok, true);
  assert.equal(stdRes.data.verdict, 'REVISE');
  const stdMap = Object.fromEntries(stdRes.data.findings.map((f) => [f.ruleCode, f]));
  assert.equal(stdMap.R2_OPEN_BLOCKERS.severity, 'P1');
  assert.match(stdMap.R2_OPEN_BLOCKERS.evidence, /DISP-99/);
  assert.equal(stdMap.R4_NO_OWNER.severity, 'P1');
  assert.equal(stdMap.R5_MISSING_MITIGATION.severity, 'P1');
  assert.equal(stdMap.R6_STALE_PLAN.severity, 'P1');
  assert.ok(stdRes.data.revisedPatches.some((p) => p.reason === 'R5_MISSING_MITIGATION'));

  const kvsStrict = createMockKvs({ 'dispatch:issue:DISP-42': { schemaVersion: '1.0', issueKey: 'DISP-42', projectKey: 'DISP', revision: 1, stage: 'PLANNED', plan: riskyPlan, reviews: [], acceptance: null } });
  const strictRes = await reviewPlan({ issueKey: 'DISP-42', strictness: 'strict' }, null, { jiraRequest, kvs: kvsStrict });
  assert.equal(strictRes.ok, true);
  assert.equal(strictRes.data.verdict, 'BLOCK');
  const strictR2 = strictRes.data.findings.find((f) => f.ruleCode === 'R2_OPEN_BLOCKERS');
  assert.equal(strictR2.severity, 'P0');
});

test('T-U09：场景 1 无已存方案返回 PLAN_NOT_FOUND；场景 2 Jira 500 降级纯静态审查（跳过 R2/R6）', async () => {
  // 场景 1：KVS 空且未传 planJson
  const jiraNoCall = createMockJiraRequest(async () => makeJiraIssue());
  const emptyKvs = createMockKvs();
  const missingRes = await reviewPlan({ issueKey: 'DISP-42' }, null, { jiraRequest: jiraNoCall, kvs: emptyKvs });
  assertValidReviewEnvelope(missingRes);
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.error.code, 'PLAN_NOT_FOUND');
  assert.equal(jiraNoCall.calls.length, 0, 'PLAN_NOT_FOUND 不应发起 Jira 请求');

  // 场景 2：Jira 实时拉取返回 500，但 planJson 有效 -> 降级纯静态审查
  const jira500 = createMockJiraRequest(async () => {
    throw new AppError('JIRA_API_ERROR', 'Jira 500 Internal Server Error', true);
  });
  const planWithWeakAc = makeValidPlan({
    acceptanceCriteria: [{ id: 'AC-1', text: 'Optimize performance soon', source: 'ISSUE_DESCRIPTION' }],
  });
  const degradedRes = await reviewPlan(
    { issueKey: 'DISP-42', planJson: JSON.stringify(planWithWeakAc), persist: false },
    null,
    { jiraRequest: jira500, kvs: createMockKvs() }
  );
  assertValidReviewEnvelope(degradedRes);
  assert.equal(degradedRes.ok, true);
  assert.equal(degradedRes.degraded, true);
  assert.ok(degradedRes.warnings.some((w) => /JIRA_API_ERROR/.test(w)));
  assert.equal(degradedRes.data.persisted, false);
  assert.ok(degradedRes.data.findings.some((f) => f.ruleCode === 'R7_WEAK_AC'));
  assert.ok(!degradedRes.data.findings.some((f) => f.ruleCode === 'R2_OPEN_BLOCKERS'));
  assert.ok(!degradedRes.data.findings.some((f) => f.ruleCode === 'R6_STALE_PLAN'));
});

test('健康方案全绿 APPROVE + R4_OVERLOADED_OWNER + R8_XL_UNSPLIT(仅 strict) + focusAreasCsv 筛选', async () => {
  const jiraRequest = createMockJiraRequest(async () => makeJiraIssue({ subtasks: [] }));

  // 1) 健康方案 APPROVE（含安全词但已有 rollback 缓解，不触发 R5）
  const healthyPlan = makeValidPlan({
    complexity: { score: 85, tier: 'XL', factors: ['large'] },
    acceptanceCriteria: [
      { id: 'AC-1', text: 'Execute auth schema migration with verified rollback script', source: 'ISSUE_DESCRIPTION' },
      { id: 'AC-2', text: 'Pass all automated unit tests in CI', source: 'ISSUE_DESCRIPTION' },
    ],
  });

  const stdOk = await reviewPlan(
    { issueKey: 'DISP-42', planJson: JSON.stringify(healthyPlan), strictness: 'standard', persist: false },
    null,
    { jiraRequest, kvs: createMockKvs() }
  );
  assert.equal(stdOk.data.verdict, 'APPROVE');
  assert.equal(stdOk.data.riskScore, 0);
  assert.equal(stdOk.data.findings.length, 0);

  // 2) strict 模式下命中 R8_XL_UNSPLIT (P2)
  const strictXl = await reviewPlan(
    { issueKey: 'DISP-42', planJson: JSON.stringify(healthyPlan), strictness: 'strict', persist: false },
    null,
    { jiraRequest, kvs: createMockKvs() }
  );
  assert.ok(strictXl.data.findings.some((f) => f.ruleCode === 'R8_XL_UNSPLIT' && f.severity === 'P2'));

  // 3) OVERLOADED 推荐人触发 R4_OVERLOADED_OWNER
  const overloadedPlan = makeValidPlan({
    assigneeRecommendation: {
      topCandidate: { accountId: 'u-bob', displayName: 'Bob', weightedScore: 15, loadLevel: 'OVERLOADED' },
      alternativesCount: 0,
      basis: 'test',
    },
  });
  const overloadedRes = await reviewPlan(
    { issueKey: 'DISP-42', planJson: JSON.stringify(overloadedPlan), focusAreasCsv: 'workload', persist: false },
    null,
    { jiraRequest, kvs: createMockKvs() }
  );
  assert.deepEqual(overloadedRes.data.findings.map((f) => f.ruleCode), ['R4_OVERLOADED_OWNER']);
});

test('T-E09（单元级）：连续 8 次 review-plan 后 KVS reviews 队列严格 FIFO 截断保留最新 5 条；KVS 写失败优雅降级', async () => {
  const jiraRequest = createMockJiraRequest(async () => makeJiraIssue());
  const kvs = createMockKvs({
    'dispatch:issue:DISP-42': {
      schemaVersion: '1.0',
      issueKey: 'DISP-42',
      projectKey: 'DISP',
      revision: 1,
      stage: 'PLANNED',
      plan: makeValidPlan(),
      reviews: [],
      acceptance: null,
    },
  });

  for (let i = 1; i <= 8; i += 1) {
    const r = await reviewPlan({ issueKey: 'DISP-42' }, null, {
      jiraRequest,
      kvs,
      now: () => 1765534000000 + i * 1000,
    });
    assert.equal(r.ok, true);
    assert.equal(r.data.persisted, true);
  }

  const saved = await kvs.get('dispatch:issue:DISP-42');
  assert.equal(saved.stage, 'REVIEWED');
  assert.equal(saved.revision, 9);
  assert.equal(saved.reviews.length, 5, 'KVS reviews 必须截断为最近 5 条');
  assert.equal(saved.reviews[0].reviewId, 'rev-DISP-42-1765534004000');
  assert.equal(saved.reviews[4].reviewId, 'rev-DISP-42-1765534008000');

  // KVS 写入故障 -> 不阻断，ok=true, degraded=true, persisted=false
  const failWriteKvs = createMockKvs({}, { failSet: 'storage throttle' });
  const writeFailRes = await reviewPlan(
    { issueKey: 'DISP-42', planJson: JSON.stringify(makeValidPlan()), persist: true },
    null,
    { jiraRequest, kvs: failWriteKvs }
  );
  assert.equal(writeFailRes.ok, true);
  assert.equal(writeFailRes.degraded, true);
  assert.equal(writeFailRes.data.persisted, false);
  assert.ok(writeFailRes.warnings.some((w) => /storage throttle/.test(w)));
});
