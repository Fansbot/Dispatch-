(function (root) {
  'use strict';

  // Dispatch D7 Panel — LOCAL MOCK 引擎（浏览器 + Node 共用，零外部依赖）
  // 5 端点严格复刻 panelResolver 契约；所有 data 均标注 LOCAL MOCK，绝不冒充真实 Jira/KVS。
  var state = (typeof module === 'object' && module.exports)
    ? require('./panelState.js')
    : root.DispatchPanelState;
  var gate = (typeof module === 'object' && module.exports)
    ? require('./loadGate.js')
    : root.DispatchLoadGate;
  var evidence = (typeof module === 'object' && module.exports)
    ? require('./evidenceCard.js')
    : root.DispatchEvidenceCard;

  var ACTION = Object.freeze({
    GET: 'get-panel-state',
    PLAN: 'plan-task',
    REVIEW: 'review-plan',
    WORKLOAD: 'check-workload',
    ACCEPTANCE: 'acceptance-check',
  });

  function normalizeReq(req, context) {
    if (req && typeof req === 'object' && ('payload' in req || 'context' in req)) {
      return { payload: req.payload || {}, context: req.context || context || {} };
    }
    return { payload: req || {}, context: context || {} };
  }

  function projectKeyOf(issueKey) {
    var s = String(issueKey || '');
    return s.indexOf('-') > 0 ? s.split('-')[0].toUpperCase() : 'DISP';
  }

  function makePlan(issueKey) {
    return {
      planId: 'plan-' + issueKey + '-LOCALMOCK',
      source: 'LOCAL MOCK',
      issueSnapshot: {
        issueKey: issueKey,
        projectKey: projectKeyOf(issueKey),
        summary: 'Dispatch deterministic workflow — LOCAL MOCK fixture',
        issueType: 'Story',
        priority: 'High',
        status: 'In Progress',
        currentAssignee: 'Alice Chen',
        existingSubtasksCount: 2,
        openBlockersCount: 0,
      },
      taskCategory: 'FEATURE',
      complexity: {
        score: 65,
        tier: 'L',
        factors: [
          { code: 'F_AC', label: 'Acceptance criteria present', points: 15 },
          { code: 'F_SUBTASK', label: 'Subtasks attached', points: 20 },
          { code: 'F_INTEGRATION', label: 'Cross-service integration', points: 30 },
        ],
      },
      stages: [
        {
          id: 'S1_PLAN', order: 1, phase: 'PLAN', role: 'Planner',
          objective: 'Pin scope, acceptance criteria and deterministic plan.',
          deliverable: '4-stage DAG + AC', dependsOn: [],
          exitCriteria: ['AC reviewed', 'No open blockers'],
        },
        {
          id: 'S2_REVIEW', order: 2, phase: 'REVIEW', role: 'Reviewer',
          objective: 'Run 8-rule objection review against live Jira state.',
          deliverable: 'Verdict + revisedPatches', dependsOn: ['S1_PLAN'],
          exitCriteria: ['Zero P0 findings'],
        },
        {
          id: 'S3_EXECUTE', order: 3, phase: 'EXECUTE', role: 'Implementer',
          objective: 'Implement against the frozen plan in small verifiable slices.',
          deliverable: 'Pull request', dependsOn: ['S2_REVIEW'],
          exitCriteria: ['Tests pass'],
        },
        {
          id: 'S4_VERIFY', order: 4, phase: 'VERIFY', role: 'Verifier',
          objective: 'Run automated gates, then stop at human sign-off boundary.',
          deliverable: 'Gate report', dependsOn: ['S3_EXECUTE'],
          exitCriteria: ['G1-G5 evaluated', 'MC-* handed to human'],
        },
      ],
      acceptanceCriteria: [
        { id: 'AC-1', text: 'Panel renders synced KVS state within 2 seconds.', source: 'ISSUE_DESCRIPTION' },
        { id: 'AC-2', text: 'Automated gates are distinguishable from human verification items.', source: 'ISSUE_DESCRIPTION' },
        { id: 'AC-3', text: 'No MC-* item is ever auto-rendered as PASS.', source: 'DISPATCH_CONTRACT' },
      ],
      assigneeRecommendation: {
        topCandidate: { accountId: 'u-alice', displayName: 'Alice Chen', weightedScore: 2.0, loadLevel: 'LOW' },
        alternativesCount: 2,
        basis: 'LOCAL MOCK: lowest weighted workload across 42 sampled issues',
        loadGate: {
          candidateScore: 2.0,
          candidateLevel: 'LOW',
          blocked: false,
          redThreshold: gate.RED_THRESHOLD,
          reassignTarget: null,
        },
      },
      assignmentApplied: false,
      persisted: true,
      nextStepHint: 'Run review-plan, then acceptance-check. LOCAL MOCK — no Jira write performed.',
    };
  }

  function makeReview(issueKey, mode, override) {
    var verdict = (typeof override === 'string' && ['APPROVE', 'REVISE', 'BLOCK'].indexOf(override) !== -1)
      ? override : 'APPROVE';
    return {
      reviewId: 'rev-' + issueKey + '-LOCALMOCK',
      planIdReviewed: 'plan-' + issueKey + '-LOCALMOCK',
      strictness: mode === 'strict' ? 'strict' : 'standard',
      verdict: verdict,
      riskScore: verdict === 'BLOCK' ? 76 : 28,
      summaryCounts: verdict === 'BLOCK'
        ? { P0: 2, P1: 1, P2: 0 }
        : { P0: 0, P1: 1, P2: 2 },
      findings: verdict === 'BLOCK'
        ? [
          { index: 1, ruleCode: 'R1_NO_AC', severity: 'P0', category: 'testability', title: 'No acceptance criteria', evidence: 'LOCAL MOCK finding.', remediation: 'Add measurable AC.' },
          { index: 2, ruleCode: 'R3_DAG_CYCLE', severity: 'P0', category: 'scope', title: 'DAG contains cycle', evidence: 'LOCAL MOCK finding.', remediation: 'Break dependency cycle.' },
        ]
        : [
          { index: 1, ruleCode: 'R4_WORKLOAD', severity: 'P1', category: 'workload', title: 'Top candidate near capacity', evidence: 'LOCAL MOCK: Alice Chen weightedScore=2.0 (LOW-ish).', remediation: 'Offer Bob / Carol as fallback owners.' },
          { index: 2, ruleCode: 'R7_VAGUE_AC', severity: 'P2', category: 'testability', title: 'Vague verification wording', evidence: 'LOCAL MOCK: AC-1 uses "within 2 seconds" without measurement method.', remediation: 'Specify measurement harness.' },
          { index: 3, ruleCode: 'R6_STALE_PLAN', severity: 'P2', category: 'scope', title: 'Plan predates latest issue edit', evidence: 'LOCAL MOCK: issue updated after plan snapshot.', remediation: 'Re-run Plan if scope changed.' },
        ],
      revisedPatches: verdict === 'BLOCK'
        ? [{ target: 'AC-1', patch: 'Add explicit acceptance criteria before approval.' }]
        : [
          { target: 'AC-1', patch: 'Append: measured from first paint to rendered KVS state.' },
          { target: 'S3_EXECUTE', patch: 'Add Bob Chen as fallback implementer.' },
        ],
      commentPosted: false,
      persisted: true,
      source: 'LOCAL MOCK',
      nextStepHint: 'LOCAL MOCK review complete; verdict=' + verdict + '.',
    };
  }

  function makeWorkload(issueKey) {
    // 字段名与真实 workload 对齐（openIssues→openCount），补齐加权分量；
    // Carol 13.5 落在 OVERLOADED 档（score>12），与分档一致，便于演示红灯。
    var members = [
      { accountId: 'u-alice', displayName: 'Alice Chen', openCount: 3, inProgressCount: 1, highPriorityCount: 1, blockedCount: 0, weightedScore: 2.0, loadLevel: 'LOW', topIssueKeys: ['DISP-20', 'DISP-21', 'DISP-22'] },
      { accountId: 'u-bob', displayName: 'Bob Liu', openCount: 5, inProgressCount: 1, highPriorityCount: 0, blockedCount: 0, weightedScore: 3.4, loadLevel: 'MEDIUM', topIssueKeys: ['DISP-23', 'DISP-24'] },
      { accountId: 'u-carol', displayName: 'Carol Wu', openCount: 7, inProgressCount: 3, highPriorityCount: 1, blockedCount: 1, weightedScore: 13.5, loadLevel: 'OVERLOADED', topIssueKeys: ['DISP-25', 'DISP-26'] },
      { accountId: 'u-dave', displayName: 'Dave Xu', openCount: 2, inProgressCount: 0, highPriorityCount: 0, blockedCount: 0, weightedScore: 1.6, loadLevel: 'LOW', topIssueKeys: ['DISP-27'] },
    ];
    var recommended = [members[3], members[0], members[1]]; // 升序：1.6 / 2.0 / 3.4
    var formula = 'LOCAL MOCK: sum(issue priority weight) over active assigned issues';
    return {
      projectKey: projectKeyOf(issueKey),
      sampledIssuesCount: 42,
      truncated: false,
      degraded: false,
      members: members,
      recommendedAssignees: recommended,
      weightingFormula: formula,
      loadGate: gate.buildLoadGate(members, recommended, { formula: formula }),
      source: 'LOCAL MOCK — Live On-demand (session only, not persisted to KVS)',
    };
  }

  function makeAcceptanceChecks(issueKey, plan, record) {
    var reviews = record && Array.isArray(record.reviews) ? record.reviews : [];
    var latest = reviews.length > 0 ? reviews[reviews.length - 1] : null;
    var checks = [
      {
        id: 'G1_ASSIGNEE', title: 'Issue has an assigned owner', kind: 'AUTOMATED_GATE',
        status: 'PASS', evidence: 'LOCAL MOCK: Assignee = Alice Chen.',
      },
      {
        id: 'G2_SUBTASKS', title: 'Subtasks completion gate', kind: 'AUTOMATED_GATE',
        status: 'PASS', evidence: 'LOCAL MOCK: 2/2 subtasks are Done.',
      },
      {
        id: 'G3_BLOCKERS', title: 'No unresolved inward blockers', kind: 'AUTOMATED_GATE',
        status: 'PASS', evidence: 'LOCAL MOCK: 0 open blockers.',
      },
      {
        id: 'G4_REVIEW_GATE', title: 'Dispatch objection-review gate', kind: 'AUTOMATED_GATE',
        status: !latest ? 'NEEDS_HUMAN_VERIFY' : latest.verdict === 'BLOCK' ? 'FAIL'
          : latest.verdict === 'APPROVE' ? 'PASS' : 'NEEDS_HUMAN_VERIFY',
        evidence: !latest ? 'LOCAL MOCK: no prior review record.' : 'LOCAL MOCK: latest verdict=' + latest.verdict + '.',
      },
      {
        id: 'G5_EVIDENCE', title: 'Delivery & verification evidence signal', kind: 'AUTOMATED_GATE',
        status: 'PASS', evidence: 'LOCAL MOCK: delivery signal found in recent comment.',
      },
    ];

    var acTexts = plan && Array.isArray(plan.acceptanceCriteria)
      ? plan.acceptanceCriteria.map(function (a) { return typeof a === 'string' ? a : a && a.text; }).filter(Boolean)
      : [];
    if (acTexts.length === 0) {
      acTexts = ['Confirm issue scope, deliverables and sign-off evidence with the human owner.'];
    }
    acTexts.slice(0, 5).forEach(function (text, idx) {
      checks.push({
        id: 'MC-' + (idx + 1),
        title: text,
        kind: 'MANUAL_CRITERION',
        status: 'NEEDS_HUMAN_VERIFY',
        evidence: 'LOCAL MOCK: requires human cross-check. Never auto-PASS.',
      });
    });
    return checks;
  }

  function makeSuggestedComment(issueKey, decision, needsHumanCount) {
    return [
      '## Dispatch Acceptance Check — ' + issueKey,
      '',
      '- Decision: **' + decision + '**',
      '- Automated gates: G1-G5 evaluated',
      '- Manual items pending: ' + needsHumanCount + ' (NEEDS HUMAN VERIFY)',
      '',
      'Deterministic gates cannot verify subjective quality. Human sign-off is required.',
      '',
      '_Generated by Dispatch Console LOCAL MOCK — not a real Jira comment._',
    ].join('\n');
  }

  function createPanelMock(options) {
    var opts = options || {};
    var defaultIssueKey = opts.issueKey || 'DISP-14';
    var kvs = new Map();

    function keyFor(issueKey) { return 'dispatch:issue:' + issueKey; }

    function getRecord(issueKey) {
      var k = keyFor(issueKey);
      return kvs.has(k) ? JSON.parse(JSON.stringify(kvs.get(k))) : null;
    }

    function setRecord(issueKey, rec) {
      var next = Object.assign({}, rec, {
        schemaVersion: '1.0',
        issueKey: issueKey,
        revision: (rec.revision || 0) + 1,
        updatedAt: new Date().toISOString(),
      });
      kvs.set(keyFor(issueKey), JSON.parse(JSON.stringify(next)));
      return JSON.parse(JSON.stringify(next));
    }

    function emptyRecord(issueKey) {
      return {
        schemaVersion: '1.0',
        issueKey: issueKey,
        projectKey: projectKeyOf(issueKey),
        revision: 0,
        stage: 'NO_RECORD',
        plan: null,
        reviews: [],
        acceptance: null,
        updatedAt: new Date().toISOString(),
      };
    }

    function envelope(action, o) {
      var out = state.makeEnvelope(action, o);
      var ik = (o && o.issueKey) || null;
      out.meta.issueKey = ik;
      out.meta.projectKey = ik ? projectKeyOf(ik) : null;
      out.meta.kvsKey = ik ? keyFor(ik) : null;
      return out;
    }

    function fail(action, issueKey, code, message, hint, retryable, record) {
      return envelope(action, {
        ok: false,
        data: null,
        kvsRecord: record || getRecord(issueKey) || null,
        error: state.makeError(code, message, hint, retryable),
        issueKey: issueKey,
      });
    }

    function revisionConflict(action, issueKey, payload) {
      if (payload.expectedRevision === undefined || payload.expectedRevision === null) return null;
      var rec = getRecord(issueKey);
      var current = rec ? (rec.revision || 0) : 0;
      if (Number(payload.expectedRevision) === current) return null;
      var hint = rec
        ? 'Latest state loaded at rev #' + current + '. Review before retrying.'
        : 'No saved state exists yet. Refresh before retrying.';
      return fail(
        action, issueKey, 'KVS_REVISION_CONFLICT',
        'State was updated in another client (now rev #' + current + ').',
        hint, true, rec
      );
    }

    async function getPanelState(req, context) {
      var n = normalizeReq(req, context);
      var issueKey = (typeof n.payload.issueKey === 'string' && n.payload.issueKey)
        ? n.payload.issueKey.toUpperCase() : defaultIssueKey;
      var rec = getRecord(issueKey);
      return envelope(ACTION.GET, {
        ok: true,
        data: { record: rec, stage: state.normalizeStage(rec), source: 'LOCAL MOCK' },
        kvsRecord: rec,
        issueKey: issueKey,
      });
    }

    async function runPlanTask(req, context) {
      var n = normalizeReq(req, context);
      var issueKey = (typeof n.payload.issueKey === 'string' && n.payload.issueKey)
        ? n.payload.issueKey.toUpperCase() : defaultIssueKey;
      var conflict = revisionConflict(ACTION.PLAN, issueKey, n.payload);
      if (conflict) return conflict;

      var rec = getRecord(issueKey) || emptyRecord(issueKey);
      var plan = makePlan(issueKey);
      // 只读构建：任何写意图都被 withheld；不发起 mock 写、不发 Jira 写，
      // assignmentApplied 恒为 false（字段保留仅兼容旧形状）。
      plan.assignmentApplied = false;
      var warnings = ['LOCAL MOCK: write intent withheld — read-only build; no Jira assignment write was simulated.'];
      rec.plan = plan;
      rec.stage = 'PLANNED';
      rec = setRecord(issueKey, rec);
      return envelope(ACTION.PLAN, {
        ok: true,
        data: plan,
        kvsRecord: rec,
        warnings: warnings,
        issueKey: issueKey,
      });
    }

    async function runReviewPlan(req, context) {
      var n = normalizeReq(req, context);
      var issueKey = (typeof n.payload.issueKey === 'string' && n.payload.issueKey)
        ? n.payload.issueKey.toUpperCase() : defaultIssueKey;
      var conflict = revisionConflict(ACTION.REVIEW, issueKey, n.payload);
      if (conflict) return conflict;

      var rec = getRecord(issueKey);
      if (!rec || !rec.plan) {
        return fail(
          ACTION.REVIEW, issueKey, 'PLAN_NOT_FOUND',
          'No execution plan found yet. Run Plan first before reviewing.',
          'Use the Run Plan Now action in the error banner.', false, rec
        );
      }
      var review = makeReview(issueKey, n.payload.mode, n.payload.mockVerdict);
      rec.reviews = (Array.isArray(rec.reviews) ? rec.reviews : []).concat([review]).slice(-5);
      rec.stage = review.verdict === 'BLOCK' ? 'REWORK_REQUIRED' : 'REVIEWED';
      rec = setRecord(issueKey, rec);
      return envelope(ACTION.REVIEW, {
        ok: true,
        data: review,
        kvsRecord: rec,
        issueKey: issueKey,
      });
    }

    async function runCheckWorkload(req, context) {
      var n = normalizeReq(req, context);
      var issueKey = (typeof n.payload.issueKey === 'string' && n.payload.issueKey)
        ? n.payload.issueKey.toUpperCase() : defaultIssueKey;
      var data = makeWorkload(issueKey);
      // 不改 KVS、不动 revision（R2 §2.1 / §3.2）。
      return envelope(ACTION.WORKLOAD, {
        ok: true,
        data: data,
        kvsRecord: getRecord(issueKey),
        issueKey: issueKey,
      });
    }

    async function runAcceptanceCheck(req, context) {
      var n = normalizeReq(req, context);
      var issueKey = (typeof n.payload.issueKey === 'string' && n.payload.issueKey)
        ? n.payload.issueKey.toUpperCase() : defaultIssueKey;
      var conflict = revisionConflict(ACTION.ACCEPTANCE, issueKey, n.payload);
      if (conflict) return conflict;

      var rec = getRecord(issueKey) || emptyRecord(issueKey);
      var plan = rec.plan || null;
      var warnings = [];
      if (!plan) warnings.push('PLAN_MISSING_FOR_ACCEPTANCE');

      var checks = makeAcceptanceChecks(issueKey, plan, rec);
      var partitioned = state.partitionChecks(checks);
      var failed = checks.filter(function (c) { return c.status === 'FAIL'; });
      var needsHumanCount = checks.filter(function (c) { return c.status === 'NEEDS_HUMAN_VERIFY'; }).length;
      var decision = failed.length > 0 ? 'FAIL' : (needsHumanCount > 0 ? 'CONDITIONAL_PASS' : 'PASS');

      if (n.payload.mockDecision === 'FAIL') decision = 'FAIL';
      if (n.payload.mockDecision === 'PASS') decision = 'PASS';
      // 硬护栏：只要存在 MC-* 人工核验项，就绝不漂绿为 PASS / ACCEPTED。
      if (decision === 'PASS' && partitioned.manual.length > 0) {
        decision = 'CONDITIONAL_PASS';
        warnings.push('MC_ITEMS_BLOCK_AUTO_ACCEPT');
      }

      var stage = decision === 'FAIL' ? 'REWORK_REQUIRED'
        : decision === 'CONDITIONAL_PASS' ? 'PENDING_SIGNOFF' : 'ACCEPTED';
      // 只读构建：不模拟 Jira 评论写，commentPosted 恒为 false（字段保留兼容旧形状）。
      var commentPosted = false;

      var autoGates = partitioned.automated;
      var autoPass = autoGates.filter(function (c) { return c.status === 'PASS'; }).length;
      var result = {
        checkId: 'acc-' + issueKey + '-LOCALMOCK',
        issueKey: issueKey,
        decision: decision,
        automatedPassRate: autoGates.length ? Math.round((autoPass / autoGates.length) * 100) / 100 : 0,
        jiraStateSnapshot: {
          status: 'In Progress', statusCategory: 'indeterminate',
          assignee: 'Alice Chen', subtasksDone: 2, subtasksTotal: 2,
          openBlockers: 0,
          latestReviewVerdict: (rec.reviews && rec.reviews.length)
            ? rec.reviews[rec.reviews.length - 1].verdict : null,
        },
        checks: checks,
        blockingFailures: failed.map(function (c) { return c.id + ': ' + c.evidence; }),
        needsHumanCount: needsHumanCount,
        commentPosted: commentPosted,
        suggestedCommentMarkdown: makeSuggestedComment(issueKey, decision, needsHumanCount),
        persisted: true,
        source: 'LOCAL MOCK',
        nextStepHint: stage === 'PENDING_SIGNOFF'
          ? 'Automated gates done; human sign-off still required.'
          : stage === 'REWORK_REQUIRED' ? 'Fix blocking failures before sign-off.'
            : 'All gates passed.',
      };

      // Wow-2：真实证据引擎对 LOCAL MOCK 一致字段跑出证据卡（禁止手写）。
      // 字段与 mock 保持一致：assignee Alice、2 子任务 done、In Progress、comment 含 tested 信号。
      var nowIso = new Date().toISOString();
      var mockIssue = {
        key: issueKey,
        fields: {
          status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
          assignee: { accountId: 'u-alice', displayName: 'Alice Chen' },
          subtasks: [
            { key: 'DISP-15', fields: { status: { name: 'Done', statusCategory: { key: 'done' } } } },
            { key: 'DISP-16', fields: { status: { name: 'Done', statusCategory: { key: 'done' } } } },
          ],
          issuelinks: [],
          comment: { comments: [{ body: 'LOCAL MOCK: tested and verified' }] },
          updated: nowIso,
        },
      };
      result.evidenceCard = evidence.buildEvidenceCard({
        issueKey: issueKey,
        checkId: result.checkId,
        executedAt: nowIso,
        decision: decision,
        automatedPassRate: result.automatedPassRate,
        checks: checks,
        jiraStateSnapshot: result.jiraStateSnapshot,
        issue: mockIssue,
        kvsRecord: rec,
      });

      rec.plan = plan;
      rec.stage = stage;
      rec.acceptance = result;
      rec = setRecord(issueKey, rec);
      return envelope(ACTION.ACCEPTANCE, {
        ok: true,
        data: result,
        kvsRecord: rec,
        warnings: warnings,
        issueKey: issueKey,
      });
    }

    var endpoints = {
      getPanelState: getPanelState,
      runPlanTask: runPlanTask,
      runReviewPlan: runReviewPlan,
      runCheckWorkload: runCheckWorkload,
      runAcceptanceCheck: runAcceptanceCheck,
    };

    async function invoke(method, payload) {
      var fn = endpoints[method];
      if (typeof fn !== 'function') {
        return fail(method || 'unknown', defaultIssueKey, 'INVALID_INPUT',
          'Unknown panel method: ' + String(method), 'Use one of the five documented endpoints.', false, null);
      }
      try {
        return await fn(payload || {}, {});
      } catch (err) {
        return fail(method, defaultIssueKey, 'INTERNAL_ERROR',
          'LOCAL MOCK error: ' + String((err && err.message) || err), 'Retry the action.', true, null);
      }
    }

    return {
      invoke: invoke,
      getPanelState: getPanelState,
      runPlanTask: runPlanTask,
      runReviewPlan: runReviewPlan,
      runCheckWorkload: runCheckWorkload,
      runAcceptanceCheck: runAcceptanceCheck,
      getRecord: getRecord,
      reset: function () { kvs.clear(); },
      FIXTURES: Object.freeze({
        plan: makePlan,
        review: makeReview,
        workload: makeWorkload,
        acceptanceChecks: makeAcceptanceChecks,
      }),
      ACTION: ACTION,
    };
  }

  var api = { createPanelMock: createPanelMock, ACTION: ACTION };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.DispatchPanelMock = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
