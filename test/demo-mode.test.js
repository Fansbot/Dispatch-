'use strict';

// One-click DEMO mode (wow 三件套 #1): banner persistence, DEMO DATA / LIVE
// labelling, four-stage run, reset/re-run, seed == real engine output,
// normal mode untouched.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
// R2 外置化：index.html 只保留外置引用 + 骨架屏；原内联 UI/CSS 串已迁到 panelApp.js / panel.css。
const html = ['index.html', 'panel.css', 'panelApp.js']
  .map((name) => fs.readFileSync(path.join(root, 'static/panel', name), 'utf8'))
  .join('\n');
const seed = require('../src/demoSeedData');
const { createDemoSession, DEMO_STAGES } = require('../src/panelDemo');
const { buildDemoSeed } = require('../scripts/generate-demo-seed');

test('DEMO banner: body-level sticky strip, no close/dismiss control', () => {
  // Banner element sits outside #app so panel re-renders cannot remove it.
  const bannerAt = html.indexOf('id="demo-banner"');
  const appAt = html.indexOf('id="app"');
  assert.ok(bannerAt !== -1 && appAt !== -1 && bannerAt < appAt);
  // Sticky + wrap-anywhere => stays visible, never cropped by overflow.
  assert.match(html, /#demo-banner\{[^}]*position:sticky/);
  assert.match(html, /#demo-banner\{[^}]*overflow-wrap:anywhere/);
  assert.match(html, /#demo-banner\.on\{display:block;\}/);
  // No dismiss affordance wired to the banner.
  assert.ok(!/demo-banner[^<]*data-act="(dismiss|close)"/.test(html));
  assert.ok(!html.includes('data-act="demo-dismiss"'));
  assert.ok(!html.includes('data-act="demo-close"'));
  // Banner copy states the honesty contract.
  assert.ok(html.includes('Mock UI'));
  assert.ok(html.includes('no live Jira writes'));
});

test('labelling: every demo stage card carries DEMO DATA + LIVE badges', () => {
  assert.equal(DEMO_STAGES.length, 4);
  DEMO_STAGES.forEach((s) => {
    assert.equal(s.dataLabel, 'DEMO DATA', s.key);
    assert.equal(s.engineLabel, 'Seeded Engine Output', s.key);
    assert.match(s.engineNote, /Real Dispatch engine/);
    assert.match(s.engineNote, /frozen seed/);
  });
  // Card renderer emits both badges per stage.
  assert.ok(html.includes('class="badge src-demo">\' + esc(stage.dataLabel)'));
  assert.ok(html.includes('class="badge src-live">\' + esc(stage.engineLabel)'));
  assert.ok(html.includes('data-demo-stage='));
  // Normal-mode cards are labelled too: LIVE only with a real bridge.
  assert.ok(html.includes("'<span class=\"badge src-live\">LIVE</span>'"));
  assert.ok(html.includes("'<span class=\"badge src-demo\">DEMO DATA</span>'"));
  assert.ok((html.match(/srcBadge\(\)/g) || []).length >= 4);
});

test('one click runs all four stages in order Plan/Review/Workload/Accept', () => {
  const session = createDemoSession(seed);
  const before = session.getState();
  assert.equal(before.complete, false);
  assert.ok(before.stages.every((s) => s.output === null && !s.done));

  const done = session.runAll();
  assert.equal(done.complete, true);
  assert.deepEqual(done.ran, ['plan', 'review', 'workload', 'acceptance']);
  done.stages.forEach((s) => {
    assert.ok(s.done && s.output, s.key);
    assert.equal(s.dataLabel, 'DEMO DATA');
    assert.equal(s.engineLabel, 'Seeded Engine Output');
  });
  // Real conclusions, not placeholders.
  assert.equal(done.stages[0].output.taskCategory, 'FEATURE');
  assert.ok(done.stages[1].output.findings.length > 0);
  assert.ok(done.stages[2].output.data.members.length > 1);
  assert.equal(done.stages[3].output.decision, 'CONDITIONAL_PASS');
});

test('step-by-step runNext advances one stage at a time', () => {
  const session = createDemoSession(seed);
  assert.deepEqual(session.runNext().ran, ['plan']);
  assert.deepEqual(session.runNext().ran, ['plan', 'review']);
  assert.equal(session.getState().complete, false);
  session.runNext();
  assert.equal(session.runNext().complete, true);
  // Extra runNext after completion is a no-op.
  assert.deepEqual(session.runNext().ran, ['plan', 'review', 'workload', 'acceptance']);
});

test('reset clears the demo and it can be re-run to completion', () => {
  const session = createDemoSession(seed);
  session.runAll();
  const cleared = session.reset();
  assert.equal(cleared.cursor, 0);
  assert.equal(cleared.complete, false);
  assert.deepEqual(cleared.ran, []);
  assert.ok(cleared.stages.every((s) => s.output === null));
  assert.equal(session.runAll().complete, true);
  // UI wires Reset / Re-run / Exit controls.
  assert.ok(html.includes('data-act="demo-reset"'));
  assert.ok(html.includes('data-act="demo-rerun"'));
  assert.ok(html.includes('data-act="demo-exit"'));
  assert.ok(html.includes('data-act="demo-enter"'));
});

test('seed is exactly the real engine output (regeneration deep-equals)', async () => {
  const regenerated = await buildDemoSeed();
  assert.deepEqual(regenerated, seed);
  assert.equal(seed.provenance.inputLabel, 'DEMO DATA');
  assert.equal(seed.provenance.engineLabel, 'Seeded Engine Output');
  assert.match(seed.provenance.note, /Not live Jira/);
});

test('seed conclusions are non-trivial and MC-* never drift green', () => {
  const o = seed.outputs;
  // Review actually objects: findings + a revised patch, risk > 0.
  assert.ok(o.review.findings.length >= 2);
  assert.ok(o.review.revisedPatches.length >= 1);
  assert.ok(o.review.riskScore > 0);
  assert.notEqual(o.review.verdict, 'APPROVE');
  // Workload has spread incl. an overloaded member and a clear recommendation.
  const levels = o.workload.data.members.map((m) => m.loadLevel);
  assert.ok(levels.includes('OVERLOADED') && levels.includes('LOW'));
  assert.equal(o.workload.data.recommendedAssignees.length, 3);
  assert.equal(o.workload.degraded, false);
  // Acceptance stops at human sign-off; every MC-* needs a human.
  assert.equal(o.acceptance.decision, 'CONDITIONAL_PASS');
  const mc = o.acceptance.checks.filter((c) => /^MC-/.test(c.id));
  assert.ok(mc.length > 0);
  mc.forEach((c) => assert.equal(c.status, 'NEEDS_HUMAN_VERIFY', c.id));
  assert.ok(o.acceptance.needsHumanCount >= mc.length);
});

test('normal mode untouched: entry is additive, mock + manual flow still work', async () => {
  // Normal controls and sections remain in the page.
  ['plan', 'review', 'workload', 'accept'].forEach((k) => {
    assert.ok(html.includes("'" + k + "'"), k);
  });
  assert.ok(html.includes('LOCAL MOCK &mdash; NOT LIVE'));
  assert.ok(html.includes('One-Click Demo (no Rovo needed)'));
  // Demo assets load alongside, not instead of, the normal ones.
  assert.ok(html.includes('src="./panelState.js"'));
  assert.ok(html.includes('src="./panelMock.js"'));
  assert.ok(html.includes('src="./panelDemo.js"'));
  assert.ok(html.includes('src="./demoSeedData.js"'));
  // The normal mock engine still runs its four stages independently.
  const { createPanelMock } = require('../src/panelMock');
  const mock = createPanelMock({ issueKey: 'DISP-14' });
  assert.equal((await mock.invoke('runPlanTask', {})).ok, true);
  assert.equal((await mock.invoke('runReviewPlan', {})).ok, true);
  assert.equal((await mock.invoke('runCheckWorkload', {})).ok, true);
  assert.equal((await mock.invoke('runAcceptanceCheck', {})).ok, true);
});

test('build assets include demo files in static + build output', () => {
  ['panelDemo.js', 'demoSeedData.js'].forEach((name) => {
    assert.ok(fs.existsSync(path.join(root, 'static/panel', name)), name);
    assert.ok(fs.existsSync(path.join(root, 'static/panel/build', name)), 'build/' + name);
    assert.equal(
      fs.readFileSync(path.join(root, 'src', name), 'utf8'),
      fs.readFileSync(path.join(root, 'static/panel/build', name), 'utf8'),
      name + ' build copy in sync'
    );
  });
  const buildScript = fs.readFileSync(path.join(root, 'scripts/build-panel.js'), 'utf8');
  assert.ok(buildScript.includes("'panelDemo.js'"));
  assert.ok(buildScript.includes("'demoSeedData.js'"));
});

test('大肥鱼审查补强: no bare LIVE badge, seed guard, timer + reduced-motion', () => {
  // Bare 'LIVE' next to DEMO DATA could be misread as live Jira.
  DEMO_STAGES.forEach((s) => assert.notEqual(s.engineLabel, 'LIVE'));
  assert.ok(html.includes('Seeded Engine Output'));
  assert.ok(html.includes('no live Jira writes'));
  // Seed file is generated-only and CI-checkable.
  const seedFile = fs.readFileSync(path.join(root, 'src/demoSeedData.js'), 'utf8');
  assert.ok(seedFile.includes('GENERATED by scripts/generate-demo-seed.js — DO NOT EDIT'));
  const gen = fs.readFileSync(path.join(root, 'scripts/generate-demo-seed.js'), 'utf8');
  assert.ok(gen.includes("'--check'"));
  // Exit/reset/rerun all stop the playback timer (no normal-mode pollution).
  assert.ok((html.match(/stopDemoTimer\(\)/g) || []).length >= 4);
  assert.ok(html.includes('prefers-reduced-motion'));
  assert.ok(html.includes('aria-live="polite"'));
});
