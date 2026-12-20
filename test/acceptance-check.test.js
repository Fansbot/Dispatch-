'use strict';

/**
 * =============================================================================
 * Dispatch — `acceptance-check` 缺口单测与冒烟桩（test/acceptance-check.test.js）
 * =============================================================================
 * 对应蓝图章节：
 *   ~/workspace/ai-office/quota-burn/01-codegeist-blueprint.md
 *     - §2.0 A  统一包络校验
 *     - §2.4    Action 4: acceptance-check（G1–G5 门禁 + MC-* 诚实铁律 + 可复制建议文本）
 *     - §5.3    单元测试矩阵 T-U10 / T-U11 / T-U12
 *
 * 运行方式：node --test test/acceptance-check.test.js
 *
 * 待核查 API 清单（查什么、去哪查）：
 *   - [待核查-S2] `api.asUser().requestJira` 对 GET issue 与 POST comment 的授权上下文
 *       查什么：三端（Rovo Chat / 外部 MCP / Panel）下只读 read:jira-work 的授权表现（本构建无写回）
 *       去哪查：Atlassian Forge Docs > Product fetch API (`asUser`) + Demo Site 三端实测
 *   - [待核查-ADF1] Jira Cloud REST API v3 `POST /rest/api/3/issue/{issueKey}/comment`
 *       查什么：最小 ADF v1 (`version: 1, type: 'doc'`) 评论体是否被服务端无报错接收
 *       去哪查：Jira Cloud REST API v3 Docs > Add comment & ADF Schema + D5 Demo Site 实测
 *   - [待核查-K1] `@forge/kvs` 写入 `rec.acceptance` 后的单值体积上限
 *       查什么：完整 acceptance 快照落盘字节数是否远低于平台上限
 *       去哪查：Atlassian Forge Docs > Storage / KVS Quotas
 * =============================================================================
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { acceptanceCheck } = require('../src/acceptance-check.js');
const { AppError, ERROR_CODES } = require('../src/_shared.js');
const {
  createMockJiraRequest,
  createMockKvs,
  makeAdf,
  makeBlockedLink,
  makeJiraIssue,
  makeValidPlan,
} = require('./mocks/forge-mocks.js');

function assertValidAcceptanceEnvelope(res) {
  assert.equal(res.schemaVersion, '1.0');
  assert.equal(res.action, 'acceptance-check');
  assert.equal(typeof res.ok, 'boolean');
  assert.equal(typeof res.degraded, 'boolean');
  assert.ok(Array.isArray(res.warnings));
  assert.ok(res.meta && typeof res.meta.executedAt === 'string');
  if (res.error) assert.ok(ERROR_CODES.includes(res.error.code));
}

test('T-U10：未指派 + 子任务 1/2 + 1 阻塞 + review=BLOCK + To Do -> G1-G5 全 FAIL，decision=FAIL，stage=REWORK_REQUIRED', async () => {
  const failingIssue = makeJiraIssue({
    assignee: null,
    status: { name: 'To Do', statusCategory: { key: 'new' } },
    subtasks: [
      { key: 'DISP-43', fields: { summary: 'S1', status: { statusCategory: { key: 'done' } } } },
      { key: 'DISP-44', fields: { summary: 'S2', status: { statusCategory: { key: 'indeterminate' } } } },
    ],
    issuelinks: [makeBlockedLink('DISP-77', 'new')],
    comment: { comments: [] },
  });

  const kvs = createMockKvs({
    'dispatch:issue:DISP-42': {
      schemaVersion: '1.0',
      issueKey: 'DISP-42',
      projectKey: 'DISP',
      revision: 2,
      stage: 'REVIEWED',
      plan: makeValidPlan(),
      reviews: [{ reviewId: 'rev-DISP-42-1', verdict: 'BLOCK', summaryCounts: { P0: 1, P1: 0, P2: 0 } }],
      acceptance: null,
    },
  });

  const jiraRequest = createMockJiraRequest(async () => failingIssue);
  const res = await acceptanceCheck({ issueKey: 'DISP-42' }, null, { jiraRequest, kvs });

  assertValidAcceptanceEnvelope(res);
  assert.equal(res.ok, true);
  assert.equal(res.data.decision, 'FAIL');
  assert.equal(res.data.automatedPassRate, 0);
  assert.equal(res.data.blockingFailures.length, 5);

  const autoGates = res.data.checks.filter((c) => c.kind === 'AUTOMATED_GATE');
  assert.equal(autoGates.length, 5);
  assert.ok(autoGates.every((g) => g.status === 'FAIL'));

  const saved = await kvs.get('dispatch:issue:DISP-42');
  assert.equal(saved.stage, 'REWORK_REQUIRED');
  assert.equal(res.data.persisted, true);
});

test('T-U11：G1-G5 全 PASS + 3 条方案/自定义 AC -> 所有 MC-* 严格标 NEEDS_HUMAN_VERIFY，decision=CONDITIONAL_PASS（绝不漂绿 PASS）', async () => {
  const readyIssue = makeJiraIssue({
    status: { name: 'In Review', statusCategory: { key: 'indeterminate' } },
    comment: { comments: [{ body: makeAdf('PR #42 merged: https://example.com/pr/42, tests passed') }] },
  });

  const plan3Ac = makeValidPlan({
    acceptanceCriteria: [
      { id: 'AC-1', text: 'Latency p95 stays under 200ms', source: 'ISSUE_DESCRIPTION' },
      { id: 'AC-2', text: 'Rollback script verified on staging', source: 'ISSUE_DESCRIPTION' },
      { id: 'AC-3', text: 'Zero sensitive keys in logs', source: 'ISSUE_DESCRIPTION' },
    ],
  });

  const kvs = createMockKvs({
    'dispatch:issue:DISP-42': {
      schemaVersion: '1.0',
      issueKey: 'DISP-42',
      projectKey: 'DISP',
      revision: 2,
      stage: 'REVIEWED',
      plan: plan3Ac,
      reviews: [{ reviewId: 'rev-DISP-42-2', verdict: 'APPROVE', summaryCounts: { P0: 0, P1: 0, P2: 0 } }],
      acceptance: null,
    },
  });

  const jiraRequest = createMockJiraRequest(async () => readyIssue);
  const res = await acceptanceCheck({ issueKey: 'DISP-42' }, null, { jiraRequest, kvs });

  assertValidAcceptanceEnvelope(res);
  assert.equal(res.ok, true);
  assert.equal(res.degraded, false);
  assert.equal(res.data.automatedPassRate, 1);
  assert.equal(res.data.blockingFailures.length, 0);
  assert.equal(res.data.decision, 'CONDITIONAL_PASS', '存在 MC-* 时绝不得自动漂绿为 PASS');

  const manualChecks = res.data.checks.filter((c) => c.kind === 'MANUAL_CRITERION');
  assert.equal(manualChecks.length, 3);
  assert.ok(manualChecks.every((m) => m.status === 'NEEDS_HUMAN_VERIFY'));

  const saved = await kvs.get('dispatch:issue:DISP-42');
  assert.equal(saved.stage, 'PENDING_SIGNOFF');
});

test('T-U12：无写构建不触发评论写降级；无 KVS 裸 Issue 不崩且 G4=NEEDS_HUMAN_VERIFY', async () => {
  const readyIssue = makeJiraIssue();

  const res1 = await acceptanceCheck(
    { issueKey: 'DISP-42', checklistCsv: 'Manual UI check' },
    null,
    { jiraRequest: createMockJiraRequest(async () => readyIssue), kvs: createMockKvs() }
  );
  assertValidAcceptanceEnvelope(res1);
  assert.equal(res1.ok, true);
  assert.equal(res1.degraded, false, '无写构建不产生写降级');
  assert.equal(res1.data.commentPosted, false);
  assert.ok(res1.data.suggestedCommentMarkdown.includes('DISP-42'));
  assert.ok(!res1.warnings.some((w) => /PERMISSION_DENIED/.test(w)), '不发起写则无权限拒绝告警');

  // 场景 2：无 KVS 历史记录的裸 Issue
  const g4 = res1.data.checks.find((c) => c.id === 'G4_REVIEW_GATE');
  assert.equal(g4.status, 'NEEDS_HUMAN_VERIFY');
  assert.match(g4.evidence, /No prior review-plan record/i);
});

test('防漂绿细粒度验证：G4(REVISE)=NEEDS_HUMAN_VERIFY、G5(无证据信号)=NEEDS_HUMAN_VERIFY、生成可复制建议文本与纯 PASS->ACCEPTED', async () => {
  // 1) REVISE 与缺证据均不可漂绿为 PASS
  const noEvidenceIssue = makeJiraIssue({
    description: makeAdf('Just a plain description with no links.'),
    comment: { comments: [{ body: makeAdf('Working on it.') }] },
  });
  const kvsRevise = createMockKvs({
    'dispatch:issue:DISP-42': {
      schemaVersion: '1.0',
      issueKey: 'DISP-42',
      projectKey: 'DISP',
      revision: 2,
      stage: 'REVIEWED',
      plan: makeValidPlan({ acceptanceCriteria: [] }),
      reviews: [{ reviewId: 'rev-1', verdict: 'REVISE', summaryCounts: { P0: 0, P1: 2, P2: 0 } }],
      acceptance: null,
    },
  });
  const resWarn = await acceptanceCheck({ issueKey: 'DISP-42', persist: false }, null, {
    jiraRequest: createMockJiraRequest(async () => noEvidenceIssue),
    kvs: kvsRevise,
  });
  assert.equal(resWarn.data.checks.find((c) => c.id === 'G4_REVIEW_GATE').status, 'NEEDS_HUMAN_VERIFY');
  assert.equal(resWarn.data.checks.find((c) => c.id === 'G5_EVIDENCE').status, 'NEEDS_HUMAN_VERIFY');
  assert.equal(resWarn.data.decision, 'CONDITIONAL_PASS');

  // 2) G1-G5 全 PASS + 0 手动条款 -> decision=PASS, stage=ACCEPTED, 建议文本可复制、不写 Jira
  const kvsApproved = createMockKvs({
    'dispatch:issue:DISP-42': {
      schemaVersion: '1.0',
      issueKey: 'DISP-42',
      projectKey: 'DISP',
      revision: 2,
      stage: 'REVIEWED',
      plan: makeValidPlan({ acceptanceCriteria: [] }),
      reviews: [{ reviewId: 'rev-2', verdict: 'APPROVE', summaryCounts: { P0: 0, P1: 0, P2: 0 } }],
      acceptance: null,
    },
  });
  const passRes = await acceptanceCheck(
    { issueKey: 'DISP-42', persist: true },
    null,
    { jiraRequest: createMockJiraRequest(async () => makeJiraIssue({ subtasks: [] })), kvs: kvsApproved }
  );
  assert.equal(passRes.ok, true);
  assert.equal(passRes.degraded, false);
  assert.equal(passRes.data.decision, 'PASS');
  assert.equal(passRes.data.commentPosted, false, '无写构建不写 Jira');
  assert.ok(passRes.data.suggestedCommentMarkdown.includes('DISP-42'));
  const saved = await kvsApproved.get('dispatch:issue:DISP-42');
  assert.equal(saved.stage, 'ACCEPTED');
});
