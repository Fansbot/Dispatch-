'use strict';

/**
 * Wow-2 证据链体检单 + Wow-3 红灯拦截回归测试。
 * 全部为零 I/O 注入测试：mock jiraRequest + memoryKvs，不发真实请求、不写真实 Jira。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const G = require('../src/loadGate.js');
const W = require('../src/workload.js');
const S = require('../src/panelState.js');
const EC = require('../src/evidenceCard.js');
const A = require('../src/actions.js');
const { memoryKvs, kvsKeyFor } = require('../src/kvsStore.js');
const { createPanelMock } = require('../src/panelMock.js');

const root = path.resolve(__dirname, '..');

// ---- 1. loadGate 纯函数边界 -------------------------------------------------
test('loadGate: 阈值边界 12 不红 / 12.1 红，barPercent 封顶 100，畸形入参不抛错', () => {
  assert.equal(G.RED_THRESHOLD, 12);
  assert.equal(G.SCALE_MAX, 16);
  assert.equal(G.isRed(12), false);
  assert.equal(G.isRed(12.1), true);
  assert.equal(G.isRed('12'), false);
  assert.equal(G.isRed('12.1'), true);
  assert.equal(G.isRed(null), false);
  assert.equal(G.isRed(13, 20), false, '阈值可注入');

  assert.equal(G.barPercent(12, 16), 75);
  assert.equal(G.barPercent(16, 16), 100);
  assert.equal(G.barPercent(20, 16), 100, 'score 数字不截断，条宽封顶');
  assert.equal(G.barPercent(-1, 16), 0);
  assert.equal(G.barPercent('bad', 16), 0);
  assert.doesNotThrow(() => G.buildLoadGate(null, null, null));
  assert.doesNotThrow(() => G.pickReassignTarget('bad', null));
});

test('loadGate: 全员过载 target=null；排除当前 assignee 后取下一位；同分确定性', () => {
  const candidates = [
    { accountId: 'u-red', displayName: 'Red', weightedScore: 13.5, loadLevel: 'OVERLOADED' },
    { accountId: 'u-b', displayName: 'Bea', weightedScore: 4, loadLevel: 'MEDIUM' },
    { accountId: 'u-c', displayName: 'Cid', weightedScore: 2, loadLevel: 'LOW' },
  ];
  assert.deepEqual(G.pickReassignTarget(candidates, {}),
    { accountId: 'u-c', displayName: 'Cid', weightedScore: 2, loadLevel: 'LOW' });
  const byId = G.pickReassignTarget(candidates, { excludeAccountId: 'u-c' });
  assert.equal(byId.accountId, 'u-b');
  const byName = G.pickReassignTarget(candidates, { excludeDisplayName: 'Cid' });
  assert.equal(byName.accountId, 'u-b');
  assert.equal(G.pickReassignTarget([candidates[0]], {}), null, '全员过载无安全目标');
  assert.equal(G.pickReassignTarget(
    [{ accountId: 'u-z', weightedScore: 2 }, { accountId: 'u-a', weightedScore: 2 }], {}
  ).accountId, 'u-a', '同分按 accountId 字典序');

  const gate = G.buildLoadGate(candidates, candidates, { formula: 'f' });
  assert.equal(gate.redThreshold, 12);
  assert.equal(gate.scaleMax, 16);
  assert.equal(gate.formula, 'f');
  assert.equal(gate.overloadedCount, 1);
  assert.equal(gate.reassignTarget.accountId, 'u-c');
});

// ---- 2. workload data.loadGate + openCount ----------------------------------
function wlIssue(key, accountId, displayName, count) {
  const out = [];
  for (let i = 0; i < count; i += 1) {
    out.push({
      key: `${key}-${i}`,
      fields: {
        assignee: { accountId, displayName },
        status: { statusCategory: { key: 'new' } },
        priority: { name: 'Low' },
        issuelinks: [],
        updated: '2026-12-12T00:00:00.000Z',
      },
    });
  }
  return out;
}

test('workload data 附加 loadGate，members 用 openCount（无 openIssues）', async () => {
  const issues = wlIssue('DISP', 'u-a', 'A', 3).concat(wlIssue('DISP', 'u-b', 'B', 1));
  const jiraRequest = async (p) => {
    if (p === '/rest/api/3/search/jql') return { issues, isLast: true };
    if (p.indexOf('/user/assignable/search') !== -1) return [
      { accountId: 'u-a', displayName: 'A', accountType: 'atlassian' },
      { accountId: 'u-b', displayName: 'B', accountType: 'atlassian' },
    ];
    throw new Error('unexpected ' + p);
  };
  const res = await W.computeProjectWorkload({ projectKey: 'DISP', jiraRequest });
  assert.equal(W.RED_THRESHOLD, 12);
  assert.ok(res.data.loadGate);
  assert.equal(res.data.loadGate.redThreshold, 12);
  assert.equal(res.data.loadGate.scaleMax, 16);
  assert.equal(res.data.loadGate.formula, W.WEIGHTING_FORMULA);
  assert.ok(res.data.members.every((m) => Number.isFinite(m.openCount)));
  assert.ok(res.data.members.every((m) => !('openIssues' in m)));
});

// ---- 3. plan 全员过载拦截：不发 PUT -----------------------------------------
function issueFields(overrides = {}) {
  return {
    summary: 'Sample task',
    priority: { name: 'Medium' },
    status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
    assignee: { accountId: 'u-a', displayName: 'A' },
    subtasks: [],
    issuelinks: [],
    comment: { comments: [] },
    updated: '2026-12-12T00:00:00.000Z',
    ...overrides,
  };
}

function overloadedJira(countA, countB) {
  const calls = [];
  const puts = [];
  const issues = wlIssue('DISP', 'u-a', 'A', countA).concat(wlIssue('DISP', 'u-b', 'B', countB));
  const jiraRequest = async (p, options = {}) => {
    calls.push({ path: p, options });
    if (p.startsWith('/rest/api/3/issue/') && p.includes('?fields=')) {
      return { key: 'DISP-7', fields: issueFields() };
    }
    if (p === '/rest/api/3/search/jql') return { issues, isLast: true };
    if (p.indexOf('/user/assignable/search') !== -1) return [
      { accountId: 'u-a', displayName: 'A', accountType: 'atlassian' },
      { accountId: 'u-b', displayName: 'B', accountType: 'atlassian' },
    ];
    if (p.endsWith('/assignee')) {
      puts.push({ path: p, options });
      return {};
    }
    throw new Error('unexpected ' + p);
  };
  return { jiraRequest, calls, puts };
}

test('plan 全员过载：只读推荐标注 blocked=true 且不发 PUT', async () => {
  const { jiraRequest, puts } = overloadedJira(13, 14); // 最低分 13 > 红线 12
  const res = await A.planTask({ issueKey: 'DISP-7' }, null,
    { jiraRequest, kvs: memoryKvs() });
  assert.equal(res.ok, true);
  assert.ok(!res.data.assignmentApplied, '无写构建不产生改派结果');
  const lg = res.data.assigneeRecommendation.loadGate;
  assert.equal(lg.blocked, true);
  assert.equal(lg.candidateScore, 13);
  assert.equal(lg.candidateLevel, 'OVERLOADED');
  assert.equal(lg.redThreshold, 12);
  assert.equal(lg.reassignTarget, null);
  assert.ok(!res.warnings.some((w) => w.includes('withheld')), '无写构建无 withheld 告警');
  assert.equal(puts.length, 0, '只读构建绝不发 PUT assignee');
});

test('plan 正常路径行为不变：只读推荐不红，不发 PUT', async () => {
  const { jiraRequest, puts } = overloadedJira(2, 3);
  const res = await A.planTask({ issueKey: 'DISP-7' }, null,
    { jiraRequest, kvs: memoryKvs() });
  assert.equal(res.ok, true);
  assert.ok(!res.data.assignmentApplied);
  assert.equal(res.data.assigneeRecommendation.loadGate.blocked, false);
  assert.equal(puts.length, 0, '无写构建不发 PUT');
});

// ---- 4. acceptance evidenceCard + persist + 体积 + MC ----------------------
test('acceptance 附加 evidenceCard 随整包入 KVS，体积 <8KB，MC 永不绿', async () => {
  const jiraRequest = async (p) => {
    if (p.startsWith('/rest/api/3/issue/') && p.includes('?fields=')) {
      return {
        key: 'DISP-42',
        fields: issueFields({
          subtasks: [
            { key: 'DISP-43', fields: { status: { name: 'Done', statusCategory: { key: 'done' } } } },
            { key: 'DISP-44', fields: { status: { name: 'To Do', statusCategory: { key: 'new' } } } },
          ],
          comment: { comments: [{ body: 'tested and verified' }] },
        }),
      };
    }
    throw new Error('unexpected ' + p);
  };
  const kvs = memoryKvs();
  const res = await A.acceptanceCheck(
    { issueKey: 'DISP-42', checklistCsv: 'Subjective polish' }, null, { jiraRequest, kvs }
  );
  assert.equal(res.ok, true);
  const card = res.data.evidenceCard;
  assert.ok(card);
  assert.equal(card.schema, 'evidence-card/1.0');
  assert.ok(card.rows.some((r) => r.ruleId === 'G2_SUBTASKS' && r.icon === '✗'));
  const mc = card.rows.filter((r) => /^MC-/.test(r.ruleId));
  assert.ok(mc.length > 0);
  assert.ok(mc.every((r) => r.icon === '⚠' && r.status === 'NEEDS_HUMAN_VERIFY'));

  const stored = await kvs.get(kvsKeyFor('DISP-42'));
  assert.deepEqual(stored.acceptance.evidenceCard, card, 'persist 整包读回卡完整');
  const bytes = Buffer.byteLength(JSON.stringify(card), 'utf8');
  assert.ok(bytes < 8192, `evidenceCard ${bytes} bytes 应 <8KB`);

  const evil = EC.buildEvidenceCard({
    checks: [{ id: 'MC-1', title: 'subjective', kind: 'MANUAL_CRITERION', status: 'PASS' }],
  });
  assert.equal(evil.rows[0].icon, '⚠');
  assert.equal(evil.rows[0].correctedFrom, 'PASS');
});

// ---- 5. panelState helper ---------------------------------------------------
test('panelState: 四档 badge class / safeEvidenceRows 防漂绿 / Markdown 与引擎一致', () => {
  for (const level of ['LOW', 'MEDIUM', 'HIGH', 'OVERLOADED']) {
    assert.equal(S.loadBadgeClass(level), 'badge load-' + level);
  }
  assert.notEqual(S.loadBadgeClass('MEDIUM'), 'badge status-SKIPPED');
  assert.notEqual(S.loadBadgeClass('OVERLOADED'), 'badge status-SKIPPED');

  const rows = S.safeEvidenceRows({
    rows: [{
      ruleId: 'MC-1', kind: 'MANUAL_CRITERION', status: 'PASS', icon: '✓',
      evidence: [{ source: 'gate', label: 'x', value: 'y' }], replay: null,
    }],
  });
  assert.equal(rows[0].status, 'NEEDS_HUMAN_VERIFY');
  assert.equal(rows[0].icon, '⚠', '不信上游 icon');
  assert.equal(rows[0].correctedFrom, 'PASS');

  const card = EC.buildEvidenceCard({
    issueKey: 'DISP-7', checkId: 'acc-DISP-7-1765519200000',
    checks: [{ id: 'G2_SUBTASKS', status: 'FAIL', title: 'subs' }],
    kvsRecord: { revision: 4 },
  });
  const md = S.evidenceCardMarkdown(card);
  assert.equal(md, EC.renderEvidenceCardMarkdown(card), '逐字与引擎 renderer 一致');
  assert.match(md, /replay: rule=G2_SUBTASKS/);
  assert.match(md, /Snapshot: .*T/); // capturedAt 真实时间
  assert.match(md, /based on KVS rev 4/);
});

// ---- 6. panelMock 接线 ------------------------------------------------------
test('panelMock: 无 openIssues / 含 OVERLOADED / acceptance.evidenceCard 存在', async () => {
  const m = createPanelMock();
  const wl = await m.runCheckWorkload({ payload: { issueKey: 'DISP-14' } });
  assert.ok(wl.data.members.every((x) => !('openIssues' in x)));
  assert.ok(wl.data.members.some((x) => x.loadLevel === 'OVERLOADED' && x.weightedScore > 12));
  assert.equal(wl.data.recommendedAssignees[0].accountId, 'u-dave', '升序最空闲');
  assert.ok(wl.data.loadGate);
  const plan = await m.runPlanTask({ payload: { issueKey: 'DISP-14' } });
  assert.equal(plan.data.assigneeRecommendation.loadGate.blocked, false);
  const acc = await m.runAcceptanceCheck({ payload: { issueKey: 'DISP-14', expectedRevision: 1 } });
  assert.ok(acc.data.evidenceCard);
  assert.equal(acc.data.evidenceCard.schema, 'evidence-card/1.0');
  assert.ok(acc.data.evidenceCard.rows.some((r) => /^MC-/.test(r.ruleId) && r.icon === '⚠'));
});

// ---- 7. index.html 静态断言 -------------------------------------------------
test('外置 panelApp.js/panel.css + index.html: openCount / 四档 / 改派 / 复制按钮 / 脚本顺序静态断言', () => {
  const html = fs.readFileSync(path.join(root, 'static/panel/index.html'), 'utf8');
  // R2 条件 1：UI 逻辑与样式已抽离，index.html 仅保留外置 link/script + 骨架屏。
  const app = fs.readFileSync(path.join(root, 'static/panel/panelApp.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'static/panel/panel.css'), 'utf8');
  const ui = app + css;
  assert.ok(app.includes('m.openCount'), 'Open 列读 openCount');
  assert.ok(!app.includes('m.openIssues'), '不得残留 openIssues');
  assert.ok(ui.includes('load-OVERLOADED'));
  assert.ok(ui.includes('load-MEDIUM'));
  // P0② 乙裁剪后改写：原 'Reassign to ' / 'All overloaded' 锁定的是写参改派入口，
  // 该入口已整条移除，改锁只读禁用提示（断言数不减）。
  assert.ok(app.includes('Reassign unavailable (read-only build)'));
  assert.ok(app.includes('read-only build'));
  assert.ok(app.includes('Copy Evidence Card'));
  assert.ok(app.includes('Copy Suggested Sign-off Comment'));
  assert.ok(app.includes('based on KVS rev'));
  assert.ok(app.includes('sampled'));
  // 外置资源与加载顺序（forgeBridge 必须在 panelApp 之前）。
  assert.ok(html.includes('href="./panel.css"'));
  assert.ok(html.includes('src="./forgeBridge.js"'));
  assert.ok(html.includes('src="./panelApp.js"'));
  assert.ok(html.indexOf('src="./forgeBridge.js"') < html.indexOf('src="./panelApp.js"'));
  assert.ok(html.includes('src="./evidenceCard.js"'));
  assert.ok(html.includes('src="./loadGate.js"'));
});

// ---- 8. demo seed ----------------------------------------------------------
test('demo seed: acceptance.evidenceCard + workload.loadGate + Bob OVERLOADED', () => {
  const seed = require('../src/demoSeedData.js');
  const o = seed.outputs;
  assert.ok(o.acceptance.evidenceCard);
  assert.equal(o.acceptance.evidenceCard.schema, 'evidence-card/1.0');
  assert.ok(o.workload.data.loadGate);
  const bob = o.workload.data.members.find((m) => m.displayName === 'Bob Liu');
  assert.ok(bob);
  assert.equal(bob.loadLevel, 'OVERLOADED');
  assert.ok(bob.weightedScore > 12);
  assert.ok(seed.provenance.engines.evidenceCard);
});

// ---- 9. 改派目标分叉修复（大肥鱼 NO-GO P0-A / P1-B 回归）-------------------
test('plan 指定目标：只读推荐保留但不发 PUT', async () => {
  const { jiraRequest, puts } = overloadedJira(2, 3);
  const res = await A.planTask(
    { issueKey: 'DISP-7' }, null,
    { jiraRequest, kvs: memoryKvs() }
  );
  assert.equal(res.ok, true);
  assert.ok(!res.data.assignmentApplied);
  assert.equal(puts.length, 0, '无写构建不发 PUT');
  assert.ok(res.data.assigneeRecommendation, '只读推荐仍返回');
});

test('plan 红灯/无 workload：只读推荐不发 PUT', async () => {
  for (const counts of [[2, 13], [2, 3]]) {
    const { jiraRequest, puts } = overloadedJira(counts[0], counts[1]);
    const res = await A.planTask({ issueKey: 'DISP-7', includeWorkload: false }, null,
      { jiraRequest, kvs: memoryKvs() });
    assert.equal(res.ok, true);
    assert.ok(!res.data.assignmentApplied);
    assert.equal(puts.length, 0, '不得发 PUT');
  }
});

test('外置 panelApp.js: 改派写流已移除，红灯行改为只读禁用提示（P0② 乙裁剪后改写）', () => {
  const html = fs.readFileSync(path.join(root, 'static/panel/panelApp.js'), 'utf8');
  // 旧断言锁定 confirm.reassign / data-to / esc(cr.toAccountId) 这条写参拼装链；
  // 指挥官 2026-12-15 16:19 拍板要求整条移除，故改写为锁定只读替代实现（断言数不减）。
  assert.ok(html.includes('Reassign unavailable (read-only build)'), '改派按钮恒为只读禁用提示');
  assert.ok(!html.includes('data-act="reassign"'), '不再提供改派写入口');
  assert.ok(!html.includes('assignToAccountId'), '写参零残留');
  // members 全集候选选择逻辑仍由 loadGate / panelState 单测覆盖（见下一条）。
});

test('loadGate: reassignTarget 从 members 全集选，Top3 全被排除/红灯时仍能选到第 4 名安全者', () => {
  // Top3 = [当前 assignee(排除), 红灯, 红灯]；旧逻辑只看 Top3 会得到 null（误报全员过载）。
  const members = [
    { accountId: 'u-a', displayName: 'A', weightedScore: 2, loadLevel: 'LOW' },
    { accountId: 'u-r1', displayName: 'R1', weightedScore: 13.5, loadLevel: 'OVERLOADED' },
    { accountId: 'u-r2', displayName: 'R2', weightedScore: 12.5, loadLevel: 'OVERLOADED' },
    { accountId: 'u-safe', displayName: 'Safe', weightedScore: 4, loadLevel: 'MEDIUM' },
  ];
  const top3 = members.slice(0, 3);
  assert.equal(G.pickReassignTarget(top3, { excludeAccountId: 'u-a' }), null, '旧 Top3 候选确实会漏选');
  const gate = G.buildLoadGate(members, top3, { formula: 'f', excludeAccountId: 'u-a' });
  assert.equal(gate.reassignTarget.accountId, 'u-safe', '全集候选选到第 4 名安全者');
  assert.equal(gate.reassignTarget.displayName, 'Safe');
});

test('panelResolver 净化：剔除控制字段；panelMock 只读不模拟写', async () => {
  const { sanitizeWritePayload } = require('../src/panelResolver.js');
  const clean = sanitizeWritePayload(
    { issueKey: 'DISP-14', expectedRevision: 0, method: 'POST', action: 'x' }, 'DISP-14'
  );
  assert.equal(clean.issueKey, 'DISP-14');
  assert.equal(clean.expectedRevision, 0);
  assert.equal(clean.method, undefined);
  assert.equal(clean.action, undefined);

  const m = createPanelMock();
  const ok = await m.runPlanTask({ payload: { issueKey: 'DISP-14' } });
  assert.equal(ok.data.assignmentApplied, false);
  assert.ok(ok.warnings.some((w) => /read-only/i.test(w)), 'mock 明示只读');
  const acc = await m.runAcceptanceCheck({ payload: { issueKey: 'DISP-14' } });
  assert.equal(acc.data.commentPosted, false);
});
