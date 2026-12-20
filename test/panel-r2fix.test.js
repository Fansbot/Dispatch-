'use strict';

/**
 * Panel R2 终审修复集成测试（不依赖 panelMock）。
 *
 * 真 actions + 真 panelResolver.createPanelResolver + memoryKvs + 假 jiraRequest（复用 test/mocks）。
 * 覆盖终审报告 18-d7-panel-r2-review.md §5.1 的 8 项硬闭环：
 *  ① 旧 rev 点只读 Workload 不误报冲突
 *  ② stale expectedRevision 写冲突且不覆盖（resolver 预检 + kvsStore 写前校验两层）
 *  ③ BLOCK -> REWORK_REQUIRED 落盘
 *  ④ compactReview 精简 findings / revisedPatches 刷新后可见
 *  ⑤ acceptance 顶层 needsHumanCount + 无 plan PLAN_MISSING + MC 永不绿止步 PENDING_SIGNOFF
 *  ⑥ build 产物零内联 script/style/style=、panelApp 无硬编码 DISP-14、无 mode:'standard'
 *  ⑦ fallbackTier 30/55/80 边界
 *  ⑧ 三个写动作 KVS_WRITE_FAILED warning
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const A = require('../src/actions.js');
const R = require('../src/panelResolver.js');
const S = require('../src/panelState.js');
const { memoryKvs, makeKvsStore } = require('../src/kvsStore.js');
const { ERROR_CODES: SHARED_ERROR_CODES, AppError } = require('../src/_shared.js');
const {
  createMockJiraRequest,
  createMockKvs,
  makeJiraIssue,
  makeValidPlan,
} = require('./mocks/forge-mocks.js');

const KEY = 'R2-1';
const CTX = { extension: { issue: { key: KEY } } };
const KVS_KEY = 'dispatch:issue:' + KEY;
const ROOT = path.resolve(__dirname, '..');

function seedRecord(kvs, patch) {
  const rec = Object.assign({
    schemaVersion: '1.0', issueKey: KEY, projectKey: 'R2',
    revision: 0, stage: 'NO_RECORD', plan: null, reviews: [], acceptance: null,
    updatedAt: '2026-12-12T00:00:00.000Z',
  }, patch);
  return kvs.set(KVS_KEY, rec).then(function () { return rec; });
}

/** 真后端 harness：actions 注入 memoryKvs + 假 Jira；resolver 注入真 actions + 同一 kvsStore。 */
function makeRealHarness(opts) {
  const o = opts || {};
  const kvs = o.kvs || memoryKvs();
  const kvsStore = makeKvsStore({ kvs: kvs });
  const jiraRequest = createMockJiraRequest(async function (requestPath, options) {
    if (typeof o.responder === 'function') {
      const custom = await o.responder(requestPath, options);
      if (custom !== undefined) return custom;
    }
    if (requestPath.indexOf('/rest/api/3/search/jql') === 0) {
      return { issues: [], isLast: true, nextPageToken: null };
    }
    if (requestPath.indexOf('/rest/api/3/user/assignable/search') === 0) return [];
    if (requestPath.indexOf('/rest/api/3/issue/') === 0 && options && options.method === 'PUT') {
      return null;
    }
    if (requestPath.indexOf('/rest/api/3/issue/') === 0) {
      return makeJiraIssue({
        key: KEY,
        status: { name: 'In Review', statusCategory: { key: 'indeterminate' } },
        subtasks: [],
        comment: { comments: [{ body: { version: 1, type: 'doc', content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'Merged PR #42; tests passed.' }] },
        ] } }] },
      });
    }
    throw new AppError('JIRA_API_ERROR', 'unexpected path ' + requestPath, true);
  });
  const deps = { jiraRequest, kvsStore };
  const resolver = R.createPanelResolver({
    actions: {
      planTask: function (p, c) { return A.planTask(p, c, deps); },
      reviewPlan: function (p, c) { return A.reviewPlan(p, c, deps); },
      checkWorkload: function (p, c) { return A.checkWorkload(p, c, deps); },
      acceptanceCheck: function (p, c) { return A.acceptanceCheck(p, c, deps); },
    },
    kvsStore,
  });
  return { kvs, kvsStore, jiraRequest, resolver, deps };
}

test('① 旧 expectedRevision 点只读 runCheckWorkload：不预检、不误报冲突、revision 不变', async () => {
  const h = makeRealHarness();
  await seedRecord(h.kvs, { revision: 3, stage: 'REVIEWED' });
  const res = await h.resolver.runCheckWorkload({
    payload: { expectedRevision: 0 },
    context: CTX,
  });
  assert.equal(res.ok, true, JSON.stringify(res.error));
  assert.equal(res.error, null);
  assert.equal(res.kvsRecord.revision, 3);
  assert.equal(res.meta.issueKey, KEY);
});

test('② stale expectedRevision 写冲突且不覆盖：resolver 预检 + kvsStore 写前校验', async () => {
  const h = makeRealHarness();
  const seeded = await seedRecord(h.kvs, { revision: 2, stage: 'PLANNED' });

  const viaResolver = await h.resolver.runPlanTask({
    payload: { expectedRevision: 0 },
    context: CTX,
  });
  assert.equal(viaResolver.ok, false);
  assert.equal(viaResolver.error.code, 'KVS_REVISION_CONFLICT');
  assert.equal(viaResolver.error.retryable, true);
  assert.equal(viaResolver.kvsRecord.revision, 2);
  const after = await h.kvs.get(KVS_KEY);
  assert.equal(after.revision, 2, '冲突不得覆盖最新记录');
  assert.equal(after.stage, seeded.stage);

  // 直接打真 action（绕过 resolver 预检）：kvsStore 写前比对同样拦截。
  const direct = await A.reviewPlan(
    { issueKey: KEY, expectedRevision: 0, planJson: JSON.stringify(makeValidPlan()) },
    CTX, h.deps
  );
  assert.equal(direct.ok, false);
  assert.equal(direct.error.code, 'KVS_REVISION_CONFLICT');
  assert.ok(A.ERROR_CODES.includes('KVS_REVISION_CONFLICT'));
  assert.ok(SHARED_ERROR_CODES.includes('KVS_REVISION_CONFLICT'));
});

test('③ BLOCK verdict 落盘 stage=REWORK_REQUIRED（进度条标红，不标绿）', async () => {
  const h = makeRealHarness();
  const broken = makeValidPlan({ acceptanceCriteria: [] }); // R1_NO_AC(P0) -> BLOCK
  const res = await h.resolver.runReviewPlan({
    payload: { planJson: JSON.stringify(broken), expectedRevision: 0 },
    context: CTX,
  });
  assert.equal(res.ok, true, JSON.stringify(res.error));
  assert.equal(res.data.verdict, 'BLOCK');
  const saved = await h.kvs.get(KVS_KEY);
  assert.equal(saved.stage, 'REWORK_REQUIRED');
  assert.equal(res.kvsRecord.stage, 'REWORK_REQUIRED');
});

test('④ compactReview 保留精简 findings / revisedPatches，刷新后 Review 详情不空白', async () => {
  const h = makeRealHarness();
  const broken = makeValidPlan({ acceptanceCriteria: [] });
  const reviewed = await h.resolver.runReviewPlan({
    payload: { planJson: JSON.stringify(broken), expectedRevision: 0 },
    context: CTX,
  });
  assert.equal(reviewed.ok, true);

  const refreshed = await h.resolver.getPanelState({ payload: {}, context: CTX });
  assert.equal(refreshed.ok, true);
  const review = refreshed.kvsRecord.reviews[refreshed.kvsRecord.reviews.length - 1];
  assert.ok(Array.isArray(review.findings) && review.findings.length > 0);
  const f = review.findings[0];
  for (const field of ['ruleCode', 'severity', 'category', 'title', 'evidence', 'remediation']) {
    assert.ok(Object.prototype.hasOwnProperty.call(f, field), 'finding.' + field);
  }
  assert.ok(f.evidence.length <= 240 && f.remediation.length <= 240, '截断防爆 KVS');
  assert.ok(Array.isArray(review.revisedPatches) && review.revisedPatches.length > 0);
  const p = review.revisedPatches[0];
  assert.ok(Object.prototype.hasOwnProperty.call(p, 'targetPath'));
  assert.ok(Object.prototype.hasOwnProperty.call(p, 'proposedValue'));
  assert.ok(Object.prototype.hasOwnProperty.call(p, 'reason'));

  // 前端渲染字段必须与落盘字段一致。
  const app = fs.readFileSync(path.join(ROOT, 'static/panel/panelApp.js'), 'utf8');
  assert.ok(app.includes('p.targetPath'));
  assert.ok(app.includes('p.proposedValue'));
});

test('⑤ acceptance：顶层 needsHumanCount + 无 plan PLAN_MISSING + MC 永不绿止步 PENDING_SIGNOFF', async () => {
  const h = makeRealHarness();
  // Zero-State 直接 Accept。
  const zero = await h.resolver.runAcceptanceCheck({ payload: {}, context: CTX });
  assert.equal(zero.ok, true, JSON.stringify(zero.error));
  assert.ok(zero.warnings.includes('PLAN_MISSING_FOR_ACCEPTANCE'));
  assert.equal(Number.isFinite(zero.data.needsHumanCount), true);
  assert.equal(zero.kvsRecord.plan, null);
  assert.equal(zero.kvsRecord.stage, 'PENDING_SIGNOFF');
  assert.notEqual(zero.data.decision, 'PASS');

  // 有 plan + 全绿自动门禁 + APPROVE review：仍然因 MC-* 止步 PENDING_SIGNOFF。
  const withPlan = makeValidPlan();
  await seedRecord(h.kvs, {
    revision: 4, stage: 'REVIEWED', plan: withPlan,
    reviews: [{ reviewId: 'rev-r2-1', verdict: 'APPROVE', summaryCounts: { P0: 0, P1: 0, P2: 0 } }],
  });
  const res = await h.resolver.runAcceptanceCheck({ payload: { expectedRevision: 4 }, context: CTX });
  assert.equal(res.ok, true, JSON.stringify(res.error));
  const manual = res.data.checks.filter((c) => c.kind === 'MANUAL_CRITERION');
  assert.ok(manual.length > 0);
  assert.ok(manual.every((c) => c.status === 'NEEDS_HUMAN_VERIFY'));
  assert.equal(res.data.decision, 'CONDITIONAL_PASS');
  assert.equal(res.data.needsHumanCount, manual.length, '顶层 needsHumanCount 必须等于人工核验项数');
  assert.equal(res.kvsRecord.stage, 'PENDING_SIGNOFF');
  assert.notEqual(res.kvsRecord.stage, 'ACCEPTED');
});

test('⑥ 构建产物零内联 script/style/style=、panelApp 无硬编码 DISP-14、无 mode:\'standard\'', () => {
  const panelDir = path.join(ROOT, 'static/panel');
  const buildDir = path.join(panelDir, 'build');
  const htmlFiles = [path.join(panelDir, 'index.html')];
  if (fs.existsSync(path.join(buildDir, 'index.html'))) htmlFiles.push(path.join(buildDir, 'index.html'));

  htmlFiles.forEach(function (htmlPath) {
    const html = fs.readFileSync(htmlPath, 'utf8');
    assert.ok(!/<script(?![^>]*\bsrc\s*=)[^>]*>/.test(html), htmlPath + ' 存在内联 script');
    assert.ok(!/<style\b/i.test(html), htmlPath + ' 存在内联 style 标签');
    assert.ok(!/\bstyle\s*=/.test(html), htmlPath + ' 存在 style= 属性');
    assert.ok(html.includes('src="./forgeBridge.js"'), htmlPath + ' 未加载 forgeBridge');
    assert.ok(html.indexOf('src="./forgeBridge.js"') < html.indexOf('src="./panelApp.js"'),
      htmlPath + ' 加载顺序错误');
    assert.ok(/class="skeleton"/.test(html), htmlPath + ' 缺少骨架屏');
  });

  const appPaths = [path.join(panelDir, 'panelApp.js')];
  if (fs.existsSync(path.join(buildDir, 'panelApp.js'))) appPaths.push(path.join(buildDir, 'panelApp.js'));
  appPaths.forEach(function (appPath) {
    const app = fs.readFileSync(appPath, 'utf8');
    assert.ok(!app.includes('DISP-14'), appPath + ' 残留硬编码 DISP-14');
    assert.ok(!/mode\s*:\s*['"]standard['"]/.test(app), appPath + ' 残留 mode:\'standard\'');
    assert.ok(app.includes("payload.strictness = 'standard'"), appPath + ' 未用 strictness');
    assert.ok(!/\bstyle\s*=/.test(app), appPath + ' 生成 HTML 残留 style=');
  });
});

test('⑦ fallbackTier 边界：<=30 S / <=55 M / <=80 L / >80 XL', () => {
  [[1, 'S'], [30, 'S'], [31, 'M'], [55, 'M'], [56, 'L'], [80, 'L'], [81, 'XL'], [100, 'XL']]
    .forEach(function (pair) {
      assert.equal(S.formatComplexity({ score: pair[0] }).tier, pair[1], 'score=' + pair[0]);
    });
});

test('⑧ 三个写动作 KVS 写失败均带 KVS_WRITE_FAILED 前缀（不吞成静默成功）', async () => {
  const failKvs = createMockKvs({}, { failSet: 'storage throttle' });

  // plan-task（经 resolver 的真 actions）
  const planHarness = makeRealHarness({ kvs: failKvs });
  const planRes = await planHarness.resolver.runPlanTask({ payload: {}, context: CTX });
  assert.equal(planRes.ok, true);
  assert.ok(planRes.warnings.some((w) => /^KVS_WRITE_FAILED/.test(w)), JSON.stringify(planRes.warnings));

  // review-plan（直调真 action，注入 planJson 免读 KVS）
  const reviewRes = await A.reviewPlan(
    { issueKey: KEY, planJson: JSON.stringify(makeValidPlan()) }, CTX,
    { jiraRequest: createMockJiraRequest(async () => makeJiraIssue()), kvs: failKvs }
  );
  assert.equal(reviewRes.ok, true);
  assert.ok(reviewRes.warnings.some((w) => /^KVS_WRITE_FAILED/.test(w)), JSON.stringify(reviewRes.warnings));

  // acceptance-check
  const accRes = await A.acceptanceCheck(
    { issueKey: KEY }, CTX,
    { jiraRequest: createMockJiraRequest(async () => makeJiraIssue()), kvs: failKvs }
  );
  assert.equal(accRes.ok, true);
  assert.ok(accRes.warnings.some((w) => /^KVS_WRITE_FAILED/.test(w)), JSON.stringify(accRes.warnings));
});
