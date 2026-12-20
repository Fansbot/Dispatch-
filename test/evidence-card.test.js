'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  buildEvidenceCard,
  renderEvidenceCardMarkdown,
  timestampFromId,
} = require('../src/evidenceCard.js');
const { evaluateAcceptanceGates } = require('../src/acceptance-check.js');

const ISSUE = {
  key: 'DISP-7',
  fields: {
    status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
    assignee: { displayName: 'Alice Chen', accountId: 'u-alice' },
    subtasks: [
      { key: 'DISP-8', fields: { status: { name: 'Done', statusCategory: { key: 'done' } } } },
      { key: 'DISP-9', fields: { status: { name: 'To Do', statusCategory: { key: 'new' } } } },
    ],
    issuelinks: [],
    comment: { comments: [{ body: 'PR #12 tested and verified' }] },
    description: 'demo',
    updated: '2026-12-12T05:00:00.000Z',
  },
};
const KVS = {
  revision: 4,
  stage: 'REVIEWED',
  updatedAt: '2026-12-12T04:59:00.000Z',
  plan: { planId: 'plan-DISP-7-1765512000000', acceptanceCriteria: ['Video shows gate'] },
  reviews: [{ reviewId: 'rev-DISP-7-1765515600000', verdict: 'APPROVE' }],
  acceptance: null,
};

function cardFromEval() {
  const ev = evaluateAcceptanceGates({
    issue: ISSUE, kvsRecord: KVS, extraChecklist: [], requireAllSubtasksDone: true,
  });
  return buildEvidenceCard({
    issueKey: 'DISP-7',
    checkId: 'acc-DISP-7-1765519200000',
    decision: ev.decision,
    automatedPassRate: ev.automatedPassRate,
    checks: ev.checks,
    jiraStateSnapshot: ev.jiraStateSnapshot,
    issue: ISSUE,
    kvsRecord: KVS,
  });
}

test('evidence card: 每条结论带 icon/证据来源/回放三元组，G2 红叉附子任务状态', () => {
  const card = cardFromEval();
  assert.equal(card.schema, 'evidence-card/1.0');
  assert.equal(card.decision, 'FAIL'); // G2 子任务未全 Done
  const g2 = card.rows.find((r) => r.ruleId === 'G2_SUBTASKS');
  assert.equal(g2.status, 'FAIL');
  assert.equal(g2.icon, '✗');
  assert.ok(g2.evidence.some((e) => e.source === 'subtask' && e.label === 'DISP-9'));
  assert.equal(g2.replay.ruleId, 'G2_SUBTASKS');
  assert.equal(g2.replay.conclusion, 'FAIL');
  assert.deepEqual(g2.replay.inputs.subtasks.map((s) => s.statusCategory), ['done', 'new']);
  const g1 = card.rows.find((r) => r.ruleId === 'G1_ASSIGNEE');
  assert.equal(g1.icon, '✓');
  assert.equal(g1.replay.inputs.assignee, 'Alice Chen');
});

test('evidence card: MC-* 即使上游误传 PASS 也强制 ⚠ 并留 correctedFrom', () => {
  const card = buildEvidenceCard({
    issueKey: 'DISP-7',
    checks: [{ id: 'MC-1', title: 'Subjective quality', kind: 'MANUAL_CRITERION', status: 'PASS', evidence: 'x' }],
  });
  assert.equal(card.rows[0].status, 'NEEDS_HUMAN_VERIFY');
  assert.equal(card.rows[0].icon, '⚠');
  assert.equal(card.rows[0].correctedFrom, 'PASS');
  assert.equal(card.counts.pass, 0);
});

test('evidence card: KVS 时间戳快照 + 审计时间线只用真实时间，无时间不编造', () => {
  const card = cardFromEval();
  assert.equal(card.snapshot.capturedAt, new Date(1765519200000).toISOString());
  assert.equal(card.snapshot.kvs.revision, 4);
  assert.equal(card.snapshot.kvs.updatedAt, '2026-12-12T04:59:00.000Z');
  assert.deepEqual(card.timeline.map((e) => e.type), ['PLAN', 'REVIEW', 'ACCEPTANCE']);
  assert.ok(card.timeline.every((e) => e.at && e.timeSource !== 'unknown'));

  const bare = buildEvidenceCard({ checks: [], kvsRecord: { plan: { planId: 'plan-x' } } });
  assert.equal(bare.snapshot.capturedAt, null);
  assert.equal(bare.timeline[0].at, null);
  assert.equal(bare.timeline[0].timeSource, 'unknown');
  assert.equal(timestampFromId('acc-DISP-7-notanumber'), null);
});

test('evidence card: 一键复制 Markdown 含结论/证据/回放/时间线，畸形入参不抛错', () => {
  const md = renderEvidenceCardMarkdown(cardFromEval());
  assert.match(md, /Evidence Card: DISP-7/);
  assert.match(md, /✗ \*\*G2_SUBTASKS\*\*/);
  assert.match(md, /\[subtask\] DISP-9/);
  assert.match(md, /replay: rule=G2_SUBTASKS/);
  assert.match(md, /Audit timeline:/);
  assert.doesNotThrow(() => buildEvidenceCard(null));
  assert.doesNotThrow(() => renderEvidenceCardMarkdown(undefined));
});
