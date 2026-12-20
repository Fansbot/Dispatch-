#!/usr/bin/env node
'use strict';

/**
 * generate-demo-seed.js — the ONLY way src/demoSeedData.js is produced.
 *
 * Runs the real deterministic Dispatch engines over a seeded DEMO fixture
 * issue and freezes their outputs:
 *   plan       <- src/plan.js            buildPlan
 *   review     <- src/review-plan.js     evaluatePlanRules
 *   workload   <- src/workload.js        computeProjectWorkload (fixture jiraRequest)
 *   acceptance <- src/acceptance-check.js evaluateAcceptanceGates
 *
 * The fixture input is DEMO DATA; every conclusion in the seed is real
 * engine output. Nothing here hand-writes a verdict/decision/score.
 * Fixed clock => byte-reproducible; test/demo-mode.test.js re-runs
 * buildDemoSeed() and deep-compares against the frozen seed.
 */

const fs = require('node:fs');
const path = require('node:path');

const { buildPlan } = require('../src/plan');
const { evaluatePlanRules, VALID_FOCUS_AREAS } = require('../src/review-plan');
const { computeProjectWorkload } = require('../src/workload');
const { evaluateAcceptanceGates } = require('../src/acceptance-check');
const { buildEvidenceCard } = require('../src/evidenceCard');

const FIXED_NOW_MS = Date.parse('2026-12-12T12:00:00.000Z');
const ISSUE_KEY = 'DEMO-101';
const PROJECT_KEY = 'DEMO';

function adfParagraphs(lines) {
  return {
    type: 'doc',
    version: 1,
    content: lines.map((text) => ({
      type: 'paragraph',
      content: [{ type: 'text', text }],
    })),
  };
}

function demoIssueFields() {
  return {
    summary: 'Add permission check to the report export endpoint',
    issuetype: { name: 'Story' },
    priority: { name: 'High' },
    status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
    assignee: { accountId: 'u-alice', displayName: 'Alice Chen' },
    labels: ['export'],
    components: [{ name: 'reporting-api' }, { name: 'web-console' }],
    issuelinks: [],
    updated: '2026-12-12T09:00:00.000Z',
    description: adfParagraphs([
      'The report export endpoint currently returns CSV data to any signed-in user. ' +
        'Product and support have agreed that only users holding the export permission ' +
        'may download report data, because exports can contain customer names, order ' +
        'history and revenue figures. This story adds a server-side permission check to ' +
        'the export endpoint, keeps the existing response format unchanged for allowed ' +
        'users, and returns a clear error for users without the permission. The check ' +
        'must run on the server for every export request, including direct API calls ' +
        'that bypass the web console, so hiding the export button in the UI is not ' +
        'enough on its own. Existing export jobs already queued should finish normally.',
      'AC: Export request without the export permission returns HTTP 403 within 2 seconds.',
      'AC: Export request with the export permission returns HTTP 200 and a CSV file.',
      'AC: Optimize export performance soon.',
    ]),
    subtasks: [
      { key: 'DEMO-102', fields: { summary: 'Add server-side permission check', status: { statusCategory: { key: 'done' } } } },
      { key: 'DEMO-103', fields: { summary: 'Cover permission matrix with tests', status: { statusCategory: { key: 'done' } } } },
      { key: 'DEMO-104', fields: { summary: 'Update export error message copy', status: { statusCategory: { key: 'done' } } } },
    ],
    comment: {
      comments: [{
        body: adfParagraphs([
          'Implemented in PR #42; tested the export permission matrix, all checks passed.',
        ]),
      }],
    },
  };
}

function workloadFixtureIssues() {
  // [accountId, displayName, open, inProgress, highPriority, blocked]
  const spec = [
    ['u-alice', 'Alice Chen', 2, 1, 1, 0],
    ['u-bob', 'Bob Liu', 5, 3, 2, 0],
    ['u-carol', 'Carol Wu', 4, 2, 1, 1],
    ['u-dave', 'Dave Xu', 1, 0, 0, 0],
  ];
  const issues = [];
  let n = 200;
  spec.forEach(([accountId, displayName, open, inProg, high, blocked]) => {
    for (let i = 0; i < open; i += 1) {
      n += 1;
      issues.push({
        key: PROJECT_KEY + '-' + n,
        fields: {
          assignee: { accountId, displayName },
          status: {
            name: i < inProg ? 'In Progress' : 'To Do',
            statusCategory: { key: i < inProg ? 'indeterminate' : 'new' },
          },
          priority: { name: i < high ? 'High' : 'Medium' },
          issuelinks: i < blocked
            ? [{
              type: { inward: 'is blocked by' },
              inwardIssue: {
                key: PROJECT_KEY + '-199',
                fields: { status: { statusCategory: { key: 'indeterminate' } } },
              },
            }]
            : [],
          updated: '2026-12-12T08:00:00.000Z',
        },
      });
    }
  });
  // Two unassigned open issues.
  [0, 1].forEach(() => {
    n += 1;
    issues.push({
      key: PROJECT_KEY + '-' + n,
      fields: {
        assignee: null,
        status: { name: 'To Do', statusCategory: { key: 'new' } },
        priority: { name: 'Medium' },
        issuelinks: [],
        updated: '2026-12-12T08:00:00.000Z',
      },
    });
  });
  return issues;
}

const ROSTER = [
  { accountId: 'u-alice', displayName: 'Alice Chen', active: true, accountType: 'atlassian' },
  { accountId: 'u-bob', displayName: 'Bob Liu', active: true, accountType: 'atlassian' },
  { accountId: 'u-carol', displayName: 'Carol Wu', active: true, accountType: 'atlassian' },
  { accountId: 'u-dave', displayName: 'Dave Xu', active: true, accountType: 'atlassian' },
  { accountId: 'u-eve', displayName: 'Eve Zhang', active: true, accountType: 'atlassian' },
];

function fixtureJiraRequest(requestPath) {
  if (String(requestPath).indexOf('/rest/api/3/search/jql') !== -1) {
    return Promise.resolve({ issues: workloadFixtureIssues(), isLast: true });
  }
  if (String(requestPath).indexOf('/rest/api/3/user/assignable/search') !== -1) {
    return Promise.resolve(ROSTER.slice());
  }
  const err = new Error('demo fixture: unexpected path ' + requestPath);
  err.code = 'INVALID_INPUT';
  return Promise.reject(err);
}

async function buildDemoSeed() {
  const fields = demoIssueFields();
  const issue = { key: ISSUE_KEY, fields };

  // 1 · Plan — real buildPlan over the DEMO fixture issue.
  const plan = buildPlan({ issue, issueKey: ISSUE_KEY, projectKey: PROJECT_KEY, now: FIXED_NOW_MS });

  // 2 · Review — real 8-rule engine. The "live" view is the same DEMO issue
  // edited after the plan snapshot (updated 09:00 -> 11:30), so the engine
  // itself decides whether that, the permission scope, or the vague AC bites.
  const liveIssue = {
    key: ISSUE_KEY,
    fields: Object.assign({}, fields, { updated: '2026-12-12T11:30:00.000Z' }),
  };
  const review = evaluatePlanRules({
    plan,
    liveIssue,
    strictness: 'standard',
    focusSet: new Set(VALID_FOCUS_AREAS),
  });

  // 3 · Workload — real aggregation over DEMO fixture issues/roster.
  const workload = await computeProjectWorkload({
    projectKey: PROJECT_KEY,
    jiraRequest: fixtureJiraRequest,
  });

  // 4 · Accept — real gates; the stored review verdict is the engine's own
  // output from step 2, and MC-* items stay NEEDS_HUMAN_VERIFY by design.
  const seedKvsRecord = {
    revision: 2,
    stage: 'REVIEWED',
    updatedAt: new Date(FIXED_NOW_MS).toISOString(),
    plan,
    reviews: [{
      reviewId: 'rev-' + ISSUE_KEY + '-' + FIXED_NOW_MS,
      verdict: review.verdict,
      summaryCounts: review.summaryCounts,
    }],
  };
  const acceptance = evaluateAcceptanceGates({
    issue,
    kvsRecord: seedKvsRecord,
    requireAllSubtasksDone: true,
  });
  // Wow-2：证据卡由真实引擎对同一 DEMO issue 跑出，固定 checkId / 时钟 / KVS 快照。
  acceptance.evidenceCard = buildEvidenceCard({
    issueKey: ISSUE_KEY,
    checkId: 'acc-' + ISSUE_KEY + '-' + FIXED_NOW_MS,
    executedAt: new Date(FIXED_NOW_MS).toISOString(),
    decision: acceptance.decision,
    automatedPassRate: acceptance.automatedPassRate,
    checks: acceptance.checks,
    jiraStateSnapshot: acceptance.jiraStateSnapshot,
    issue,
    kvsRecord: seedKvsRecord,
  });

  return {
    version: 1,
    provenance: {
      generatedBy: 'scripts/generate-demo-seed.js',
      inputLabel: 'DEMO DATA',
      engineLabel: 'Seeded Engine Output',
      note: 'Seeded DEMO fixture issue; every conclusion below is real Dispatch ' +
        'deterministic-engine output frozen at generation time. Not live Jira data.',
      fixedNow: new Date(FIXED_NOW_MS).toISOString(),
      engines: {
        plan: 'src/plan.js buildPlan',
        review: 'src/review-plan.js evaluatePlanRules',
        workload: 'src/workload.js computeProjectWorkload',
        acceptance: 'src/acceptance-check.js evaluateAcceptanceGates',
        evidenceCard: 'src/evidenceCard.js buildEvidenceCard',
      },
    },
    fixture: {
      issueKey: ISSUE_KEY,
      projectKey: PROJECT_KEY,
      summary: fields.summary,
      scenario: 'Plan snapshot 09:00; issue edited 11:30 before review; ' +
        'permission-scoped export story with one vague acceptance criterion.',
    },
    outputs: { plan, review, workload, acceptance },
  };
}

function renderSeedModule(seed) {
  return [
    '/* GENERATED by scripts/generate-demo-seed.js — DO NOT EDIT BY HAND.',
    ' * DEMO DATA fixture in, real Dispatch engine output frozen. Regenerate:',
    ' *   node scripts/generate-demo-seed.js */',
    '(function (root, factory) {',
    "  'use strict';",
    "  if (typeof module === 'object' && module.exports) module.exports = factory();",
    '  else root.DispatchDemoSeed = factory();',
    '})(typeof globalThis !== \'undefined\' ? globalThis : this, function () {',
    "  'use strict';",
    '  return ' + JSON.stringify(seed, null, 2).replace(/\n/g, '\n  ') + ';',
    '});',
    '',
  ].join('\n');
}

async function main() {
  const seed = await buildDemoSeed();
  const out = path.join(__dirname, '..', 'src', 'demoSeedData.js');
  if (process.argv.includes('--check')) {
    const current = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : '';
    if (current !== renderSeedModule(seed)) {
      console.error('[demo-seed] CHECK FAILED: src/demoSeedData.js drifted from real ' +
        'engine output. Regenerate: node scripts/generate-demo-seed.js');
      process.exit(1);
    }
    console.log('[demo-seed] CHECK OK: frozen seed == real engine output');
    return;
  }
  fs.writeFileSync(out, renderSeedModule(seed));
  const o = seed.outputs;
  console.log('[demo-seed] wrote ' + out);
  console.log('[demo-seed] plan complexity=' + o.plan.complexity.tier + '(' + o.plan.complexity.score + ')' +
    ' review=' + o.review.verdict + ' risk=' + o.review.riskScore +
    ' findings=' + o.review.findings.length +
    ' workloadMembers=' + o.workload.data.members.length +
    ' acceptance=' + o.acceptance.decision +
    ' needsHuman=' + o.acceptance.needsHumanCount);
}

if (require.main === module) {
  main().catch((err) => { console.error(err); process.exit(1); });
}

module.exports = { buildDemoSeed, renderSeedModule, FIXED_NOW_MS, ISSUE_KEY, PROJECT_KEY };
