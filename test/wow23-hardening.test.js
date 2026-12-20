'use strict';

/**
 * Wow-2 / Wow-3 下一步硬化回归测试（2026-12-13，滑板喵）。
 * 三个缺口：replay 数组上限 + 时间来源诚实性 + 改派目标有效性。
 * 全部零 I/O 纯函数测试，不发真实请求、不写真实 Jira。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const EC = require('../src/evidenceCard.js');
const G = require('../src/loadGate.js');

function subtask(key, cat) {
  return { key, fields: { status: { name: cat || 'To Do', statusCategory: { key: cat || 'new' } } } };
}

function blocker(key, cat) {
  return {
    type: { inward: 'is blocked by' },
    inwardIssue: {
      key,
      fields: { status: { statusCategory: { key: cat || 'indeterminate' } } },
    },
  };
}

function cardWith(fields, opts) {
  return EC.buildEvidenceCard(Object.assign({
    issueKey: 'TEST-1',
    checkId: 'acc-TEST-1-1765519200000',
    checks: [
      { id: 'G2_SUBTASKS', title: 'subtasks', status: 'PASS' },
      { id: 'G3_BLOCKERS', title: 'blockers', status: 'PASS' },
    ],
    issue: { key: 'TEST-1', fields },
  }, opts || {}));
}

function rowOf(card, ruleId) {
  return card.rows.find((r) => r.ruleId === ruleId);
}

// ---- 缺口 1：replay 数组上限 + 字符串 clip ---------------------------------

test('Wow-2/replay: G2 恰好 8 个子任务不截断，逐字段与旧输出一致且无附加标注字段', () => {
  const subs = Array.from({ length: 8 }, (_, i) => subtask('SUB-' + (i + 1), i % 2 ? 'new' : 'done'));
  const inputs = rowOf(cardWith({ subtasks: subs, issuelinks: [] }), 'G2_SUBTASKS').replay.inputs;
  assert.equal(inputs.subtasks.length, 8);
  assert.deepEqual(inputs.subtasks.map((s) => s.key), subs.map((s) => s.key));
  assert.deepEqual(inputs.subtasks.map((s) => s.statusCategory),
    subs.map((s) => s.fields.status.statusCategory.key));
  assert.equal('subtasksTotal' in inputs, false, '未截断不得加附加字段（demo seed 不漂移）');
  assert.equal('subtasksTruncated' in inputs, false);
});

test('Wow-2/replay: G2 >8 子任务截断并如实标注总数/已截断', () => {
  const subs = Array.from({ length: 13 }, (_, i) => subtask('SUB-' + (i + 1), 'done'));
  const inputs = rowOf(cardWith({ subtasks: subs, issuelinks: [] }), 'G2_SUBTASKS').replay.inputs;
  assert.equal(inputs.subtasks.length, 8);
  assert.equal(inputs.subtasks[0].key, 'SUB-1');
  assert.equal(inputs.subtasks[7].key, 'SUB-8');
  assert.equal(inputs.subtasksTotal, 13, '如实标注真实总数');
  assert.equal(inputs.subtasksTruncated, true);
});

test('Wow-2/replay: G3 inwardBlockers 恰好 8 不截断，>8 截断标注', () => {
  const eight = Array.from({ length: 8 }, (_, i) => blocker('BLK-' + (i + 1), 'new'));
  let inputs = rowOf(cardWith({ subtasks: [], issuelinks: eight }), 'G3_BLOCKERS').replay.inputs;
  assert.equal(inputs.inwardBlockers.length, 8);
  assert.deepEqual(inputs.inwardBlockers.map((x) => x.key),
    eight.map((x) => x.inwardIssue.key));
  assert.equal('inwardBlockersTotal' in inputs, false);
  assert.equal('inwardBlockersTruncated' in inputs, false);

  const many = Array.from({ length: 11 }, (_, i) => blocker('BLK-' + (i + 1), 'new'));
  inputs = rowOf(cardWith({ subtasks: [], issuelinks: many }), 'G3_BLOCKERS').replay.inputs;
  assert.equal(inputs.inwardBlockers.length, 8);
  assert.equal(inputs.inwardBlockers[7].key, 'BLK-8');
  assert.equal(inputs.inwardBlockersTotal, 11);
  assert.equal(inputs.inwardBlockersTruncated, true);
});

test('Wow-2/replay: 超长 key 与 evidence label 被 clip 到 240 字符', () => {
  const longKey = 'SUB-' + 'X'.repeat(500);
  const card = cardWith({ subtasks: [subtask(longKey, 'done')], issuelinks: [] });
  const row = rowOf(card, 'G2_SUBTASKS');
  assert.equal(row.replay.inputs.subtasks[0].key.length, 240);
  assert.ok(row.replay.inputs.subtasks[0].key.endsWith('…'));
  const ev = row.evidence.find((e) => e.source === 'subtask');
  assert.equal(ev.label.length, 240);
  assert.ok(ev.label.endsWith('…'));
  assert.ok(ev.value.length <= 240);
});

test('Wow-2/体积: 大量子任务与阻塞项下 evidenceCard 仍 <8KB', () => {
  const subs = Array.from({ length: 200 }, (_, i) => subtask('SUB-' + 'X'.repeat(60) + i, 'done'));
  const links = Array.from({ length: 200 }, (_, i) => blocker('BLK-' + 'Y'.repeat(60) + i, 'new'));
  const card = cardWith({ subtasks: subs, issuelinks: links });
  const bytes = Buffer.byteLength(JSON.stringify(card), 'utf8');
  assert.ok(bytes < 8192, 'evidenceCard ' + bytes + ' bytes 应 <8KB');
});

// ---- 缺口 2：时间来源诚实性 + Markdown 健壮性 ------------------------------

test('Wow-2/timeSource: executedAt > id 内嵌 > unknown 三态如实标注', () => {
  const at = '2026-12-12T05:00:00.000Z';
  const withExec = EC.buildEvidenceCard({ checkId: 'acc-X-1765519200000', executedAt: at });
  assert.equal(withExec.snapshot.capturedAt, at);
  assert.equal(withExec.snapshot.timeSource, 'acceptance-executed-at');

  const withId = EC.buildEvidenceCard({ checkId: 'acc-X-1765519200000' });
  assert.equal(withId.snapshot.capturedAt, new Date(1765519200000).toISOString());
  assert.equal(withId.snapshot.timeSource, 'id-embedded', '仅 id 内嵌不得标成 executed-at');

  const none = EC.buildEvidenceCard({ checkId: 'acc-X-not-a-timestamp' });
  assert.equal(none.snapshot.capturedAt, null);
  assert.equal(none.snapshot.timeSource, 'unknown');
});

test('Wow-2/render: 残缺/畸形 card 不抛错且安全降级', () => {
  const broken = [
    undefined, null, {}, { counts: null }, { snapshot: null },
    { rows: null, timeline: null },
    { rows: [null, 'x', { ruleId: 'G1_ASSIGNEE' }], counts: {}, snapshot: {}, timeline: [null, {}] },
  ];
  for (const b of broken) {
    assert.doesNotThrow(() => EC.renderEvidenceCardMarkdown(b));
  }
  const md = EC.renderEvidenceCardMarkdown({ rows: [null] });
  assert.match(md, /\(unknown issue\)/);
  assert.match(md, /KVS: no record/);
  assert.match(md, /\*\*UNKNOWN\*\*/);
});

test('Wow-2/render: MC 误传 PASS/✓ 强制 ⚠ NEEDS_HUMAN_VERIFY，MC 行不出绿勾', () => {
  const md = EC.renderEvidenceCardMarkdown({
    issueKey: 'MC-TEST',
    counts: { pass: 1, fail: 0, needsHumanVerify: 0 },
    snapshot: { capturedAt: '2026-12-12T05:00:00.000Z', kvs: null },
    rows: [{
      ruleId: 'MC-1', title: 'subjective', kind: 'MANUAL_CRITERION',
      status: 'PASS', icon: '✓', evidence: [],
      replay: { ruleId: 'MC-1', inputs: {}, conclusion: 'PASS' },
    }],
    timeline: [],
  });
  const mcLine = md.split('\n').find((l) => l.includes('**MC-1**'));
  assert.ok(mcLine, 'MC 行存在');
  assert.ok(mcLine.includes('⚠') && mcLine.includes('NEEDS_HUMAN_VERIFY'));
  assert.ok(!mcLine.includes('✓'), 'MC 行不得出现绿勾');
  assert.ok(mcLine.includes('corrected from PASS'), '留痕纠正来源');

  // 即使上游漏传 kind，仅凭 ruleId 匹配 MC-\d+ 也必须强制降级。
  const md2 = EC.renderEvidenceCardMarkdown({ rows: [{ ruleId: 'MC-2', status: 'PASS', icon: '✓' }] });
  const mc2 = md2.split('\n').find((l) => l.includes('**MC-2**'));
  assert.ok(mc2.includes('⚠') && mc2.includes('NEEDS_HUMAN_VERIFY'));
  assert.ok(!mc2.includes('✓'));
});

// ---- 缺口 3：改派目标有效性 -------------------------------------------------

test('Wow-3/pick: 无有效 accountId（缺失/null/空/纯空白）候选被跳过，次优者当选', () => {
  const invalid = [
    { displayName: 'NoId', score: 1 },
    { accountId: null, displayName: 'NullId', score: 2 },
    { accountId: '', displayName: 'EmptyId', score: 3 },
    { accountId: '   ', displayName: 'BlankId', score: 4 },
  ];
  const target = G.pickReassignTarget(invalid.concat([{ accountId: 'u-ok', displayName: 'Ok', score: 9 }]));
  assert.equal(target.accountId, 'u-ok', '跳过所有无 accountId 者，选有效次优');
});

test('Wow-3/pick: 负分候选被跳过（畸形数据不再最优先），次优者当选', () => {
  const target = G.pickReassignTarget([
    { accountId: 'u-neg', displayName: 'Neg', score: -99 },
    { accountId: 'u-neg2', displayName: 'Neg2', weightedScore: -1 },
    { accountId: 'u-good', displayName: 'Good', score: 5 },
  ]);
  assert.equal(target.accountId, 'u-good');
  assert.equal(target.weightedScore, 5);
});

test('Wow-3/pick: 全员无效（无 accountId/负分/红灯）返回 null', () => {
  assert.equal(G.pickReassignTarget([
    { accountId: '', score: 1 },
    { accountId: null, score: 2 },
    { accountId: 'u-neg', score: -3 },
    { accountId: 'u-red', score: 13 },
  ]), null);
});

test('Wow-3/pick: 其余行为不变（12 不红、红灯不接盘、排除当前、同分字典序）', () => {
  const cands = [
    { accountId: 'u-z', score: 2 },
    { accountId: 'u-a', score: 2 },
    { accountId: 'u-red', score: 12.1 },
    { accountId: 'u-edge', score: 12 },
  ];
  assert.equal(G.pickReassignTarget(cands).accountId, 'u-a', '同分按 accountId 字典序');
  assert.equal(G.pickReassignTarget(cands, { excludeAccountId: 'u-a' }).accountId, 'u-z', '排除当前 assignee');
  assert.equal(G.pickReassignTarget([{ accountId: 'u-red', score: 13 }]), null, '全员红灯 null');
  assert.equal(G.pickReassignTarget([{ accountId: 'u-edge', score: 12 }]).accountId, 'u-edge', '12 本身不红');
  assert.equal(G.pickReassignTarget('bad'), null, '畸形入参不抛错');
});
