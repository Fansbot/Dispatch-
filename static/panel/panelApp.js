(function () {
  'use strict';
  var S = window.DispatchPanelState;
  var MockLib = window.DispatchPanelMock;
  // 真桥接由 forgeBridge.js 在 Forge iframe 内注入；本地 file:// 打开时保持 null，
  // 明确走 LOCAL MOCK（本地键 LOCAL-1），绝不伪装 LIVE。
  var bridge = null;
  var mock = MockLib ? MockLib.createPanelMock({ issueKey: 'LOCAL-1' }) : null;
  var DemoLib = window.DispatchPanelDemo;
  var demoSeed = window.DispatchDemoSeed;
  var demoSession = null;
  var demoTimer = null;

  var state = {
    issueKey: null,
    record: null,
    workload: null,
    activeAction: null,
    error: null,
    degraded: null,
    syncedRev: null,
    lastAction: null,
    toast: null,
    demo: false,
  };

  var ERROR_UI = {
    PLAN_NOT_FOUND: { title: 'No execution plan found yet.', message: 'Run Plan first before reviewing.', cta: 'Run Plan Now', ctaAction: 'plan-now' },
    KVS_REVISION_CONFLICT: { title: 'State updated elsewhere.', message: 'Latest revision has been loaded to prevent overwriting.', cta: 'Retry on Latest', ctaAction: 'retry' },
    KVS_UNAVAILABLE: { title: 'Storage temporarily unavailable.', message: 'Could not load saved workflow state.', cta: 'Retry', ctaAction: 'retry' },
    JIRA_RATE_LIMITED: { title: 'Jira API rate limit reached.', message: 'Please wait a moment and try again.', cta: 'Retry', ctaAction: 'retry' },
    JIRA_API_ERROR: { title: 'Jira service returned an error.', message: 'Unable to fetch latest issue data.', cta: 'Retry', ctaAction: 'retry' },
    INVALID_INPUT: { title: 'Invalid request parameters.', message: 'Check the issue key or input format.', cta: null },
    ISSUE_NOT_FOUND: { title: 'Issue not found.', message: 'This Jira issue may have been moved or deleted.', cta: null },
    PERMISSION_DENIED: { title: 'Permission denied.', message: 'Your Jira account lacks required read access. Check permissions and retry.', cta: null },
    INTERNAL_ERROR: { title: 'Unexpected error occurred.', message: 'Something went wrong inside Dispatch Console.', cta: 'Retry', ctaAction: 'retry' },
  };

  var LOADING = {
    plan: 'Planning...', review: 'Reviewing...',
    workload: 'Checking workload...', accept: 'Running acceptance...',
  };
  var METHODS = {
    plan: 'runPlanTask', review: 'runReviewPlan',
    workload: 'runCheckWorkload', accept: 'runAcceptanceCheck',
  };
  var ORDER = ['plan', 'review', 'workload', 'accept'];

  function esc(v) {
    return String(v === undefined || v === null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // Every stage card carries its data source: LIVE only when the real
  // bridge answered; DEMO DATA for seeded/local-mock input.
  function srcBadge() {
    return bridge
      ? '<span class="badge src-live">LIVE</span>'
      : '<span class="badge src-demo">DEMO DATA</span>';
  }

  function pickBridge() {
    var b = window.__DISPATCH_BRIDGE__;
    return (b && typeof b.invoke === 'function') ? b : null;
  }

  function invoke(method, payload) {
    var p = Object.assign({}, payload || {});
    var fallback = function (err) {
      return S.parseEnvelope({
        ok: false,
        action: method,
        error: {
          code: 'INTERNAL_ERROR',
          message: String((err && err.message) || err || 'Invoke failed.'),
          retryable: true,
          hint: 'Bridge/network failure was wrapped as INTERNAL_ERROR.',
        },
      });
    };
    if (bridge) {
      try {
        // LIVE: functionKey 就是端点 method，直达 resolver.define('runPlanTask', ...)；
        // issueKey 由 Forge context 提供，payload 绝不显式传（getPanelState({}) 兼容任意工单）。
        delete p.issueKey;
        return Promise.resolve(bridge.invoke(method, p))
          .then(function (res) { return S.parseEnvelope(res); })
          .catch(fallback);
      } catch (err) { return Promise.resolve(fallback(err)); }
    }
    // LOCAL MOCK：使用明确的本地键，全部数据标注 LOCAL MOCK / DEMO DATA。
    p.issueKey = state.issueKey || 'LOCAL-1';
    return Promise.resolve()
      .then(function () { return mock.invoke(method, p); })
      .then(function (res) { return S.parseEnvelope(res); })
      .catch(fallback);
  }

  function renderHeader(progress) {
    var rev = state.record ? (state.record.revision || 0) : 0;
    var synced = state.syncedRev ? '<span class="synced">Synced (rev #' + esc(state.syncedRev) + ')</span>' : '';
    return '' +
      '<header class="top">' +
        '<div class="brand"><div class="logo">D</div><div>' +
          '<h1>Dispatch Console</h1>' +
          '<div class="sub">D7 four-stage interaction console &middot; deterministic workflow</div>' +
        '</div></div>' +
        '<div class="head-right">' +
          '<span class="chip mono">ISSUE <b>' + esc(state.issueKey) + '</b></span>' +
          '<span class="chip tone-' + esc(progress.tone) + '">' + esc(progress.badge) + '</span>' +
          '<span class="chip mono">rev #' + esc(rev) + '</span>' + synced +
          '<button class="btn ghost" data-act="refresh" ' + (state.activeAction ? 'disabled' : '') + '>&#8635; Refresh</button>' +
        '</div>' +
      '</header>';
  }

  function renderMode() {
    if (bridge) {
      return '<div class="strip-mode live"><strong>LIVE BRIDGE</strong>' +
        '<span>Invoking through @forge/bridge. Jira writes remain off unless explicitly enabled.</span></div>';
    }
    return '<div class="strip-mode"><strong>LOCAL MOCK &mdash; NOT LIVE</strong>' +
      '<span>In-memory engine. No Jira call, no KVS call, no real write. All data is labelled LOCAL MOCK.</span></div>';
  }

  function renderProgress(progress) {
    var symbol = { complete: '&#10003;', current: '&#9679;', pending: '&#9675;', blocked: '&#10005;' };
    var html = '<div class="progress" aria-label="Workflow progress">';
    progress.nodes.forEach(function (n, i) {
      html += '<div class="pnode tone-' + esc(n.tone) + ' state-' + esc(n.state) + '">' +
        '<div class="dot">' + symbol[n.state] + '</div>' +
        '<div class="pnode-label">' + (i + 1) + '. ' + esc(n.label) + '</div>' +
        (n.hint ? '<div class="pnode-hint">' + esc(n.hint) + '</div>' : '') +
        '</div>';
      if (i < progress.nodes.length - 1) {
        html += '<div class="connector' + (n.state === 'complete' ? ' done' : '') + '"></div>';
      }
    });
    return html + '</div>';
  }

  function renderBanners() {
    var html = '';
    if (state.error) {
      var e = state.error;
      var ui = ERROR_UI[e.code] || ERROR_UI.INTERNAL_ERROR;
      html += '<div class="banner error"><h3>' + esc(ui.title) + '</h3>' +
        '<p>' + esc(ui.message) + ' ' + esc(e.message && e.message !== ui.message ? e.message : '') + '</p>' +
        (e.hint ? '<p class="small">' + esc(e.hint) + '</p>' : '') +
        '<div class="btn-row">';
      if (ui.cta) html += '<button class="btn danger" data-act="' + esc(ui.ctaAction) + '">' + esc(ui.cta) + '</button>';
      html += '<button class="btn ghost" data-act="dismiss-error">Dismiss</button></div></div>';
    }
    if (state.degraded && state.degraded.warnings && state.degraded.warnings.length) {
      var w = state.degraded.warnings;
      html += '<div class="banner degraded"><h3>Partial result (Degraded mode) ' +
        '<span class="badge status-NEEDS_HUMAN_VERIFY">' + w.length + ' warning' + (w.length > 1 ? 's' : '') + '</span></h3>' +
        '<p>' + esc(w[0]) + '</p>' +
        (w.indexOf('KVS_WRITE_FAILED') !== -1
          ? '<p class="small">State shown in memory only; refresh may clear unsaved data.</p>' : '') +
        (w.length > 1 ? '<details><summary class="small">Show all warnings</summary><ul>' +
          w.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul></details>' : '') +
        '</div>';
    }
    return html;
  }

  function renderActionBar(buttons) {
    var html = '<div class="card"><div class="btn-row">';
    ORDER.forEach(function (kind) {
      var cfg = buttons[kind];
      var busy = state.activeAction === kind;
      var disabled = state.activeAction !== null;
      html += '<button class="btn ' + esc(cfg.variant) + '" data-act="' + kind + '" ' +
        (disabled ? 'disabled' : '') + '>' +
        (busy ? '<span class="spin"></span>' + esc(LOADING[kind]) : esc(cfg.label)) +
        '</button>';
    });
    html += '<button class="btn primary" data-act="demo-enter" ' +
      (state.activeAction ? 'disabled' : '') +
      '>&#9654; One-Click Demo (no Rovo needed)</button>';
    html += '</div>';
    html += '<p class="muted tiny read-only-note">Read-only build: no live Jira writes. ' +
      'Assignment and comment output is suggestion text only.</p>';
    html += '</div>';
    return html;
  }

  function renderZero() {
    return '<section class="card zero-card"><h2>No dispatch workflow recorded yet.</h2>' +
      '<p>Run the deterministic workflow right here &mdash; no Rovo required, no external LLM. ' +
      'Or trigger it from Rovo Chat / MCP and refresh to sync the shared state.</p>' +
      '<p class="safe-note">Safe mode active: Jira write actions are disabled by default.</p></section>';
  }

  function renderSummary(record) {
    var plan = record.plan || null;
    var cx = S.formatComplexity(plan) || { label: '&mdash;' };
    var review = S.getLatestReview(record);
    var risks = S.countRisks(review);
    var verdict = review && review.verdict ? review.verdict : '&mdash;';
    var owner = plan && plan.assigneeRecommendation && plan.assigneeRecommendation.topCandidate
      ? plan.assigneeRecommendation.topCandidate.displayName : '&mdash;';
    var category = plan && plan.taskCategory ? plan.taskCategory : '&mdash;';
    return '<section class="card summary">' +
      '<div class="cell"><span class="k">Type</span><span class="v">' + esc(category) + '</span></div>' +
      '<div class="cell"><span class="k">Complexity</span><span class="v">' + esc(cx.label) + '</span></div>' +
      '<div class="cell"><span class="k">Review</span><span class="v"><span class="badge verdict ' + esc(verdict) + '">' + esc(verdict) + '</span></span></div>' +
      '<div class="cell"><span class="k">Risks</span><span class="v risk">' +
        '<span class="badge r0">P0 ' + risks.P0 + '</span>' +
        '<span class="badge r1">P1 ' + risks.P1 + '</span>' +
        '<span class="badge r2">P2 ' + risks.P2 + '</span></span></div>' +
      '<div class="cell"><span class="k">Suggested Owner</span><span class="v">' + esc(owner) + '</span></div>' +
      '</section>';
  }

  function renderPlanSection(record, stage) {
    var plan = record.plan;
    if (!plan) return '';
    var stages = Array.isArray(plan.stages) ? plan.stages : [];
    var acs = Array.isArray(plan.acceptanceCriteria) ? plan.acceptanceCriteria : [];
    var open = stage === 'PLANNED';
    var html = '<details class="section" ' + (open ? 'open' : '') + '><summary>1 &middot; Execution Plan ' +
      '<span class="caption">4-stage DAG &amp; AC' + (plan.source ? ' &middot; ' + esc(plan.source) : '') + '</span> ' + srcBadge() + '</summary>' +
      '<div class="section-body"><div class="chain">';
    stages.forEach(function (st) {
      var deps = Array.isArray(st.dependsOn) && st.dependsOn.length ? st.dependsOn.join(', ') : '&mdash;';
      html += '<div class="stage-card"><div class="stage-head">' +
        '<span class="step">S' + esc(st.order) + '</span><b>' + esc(st.phase) + '</b>' +
        '<span class="role">' + esc(st.role) + '</span></div>' +
        '<p>' + esc(st.objective) + '</p>' +
        '<div class="kv">Deliverable: <b>' + esc(st.deliverable) + '</b></div>' +
        '<div class="kv">Depends on: <b>' + esc(deps) + '</b></div>' +
        (Array.isArray(st.exitCriteria) && st.exitCriteria.length
          ? '<div class="exit">Exit: ' + esc(st.exitCriteria.join(' &middot; ')) + '</div>' : '') +
        '</div>';
    });
    html += '</div><h4>Acceptance Criteria</h4><ul class="ac">';
    acs.forEach(function (a) {
      html += '<li>' + esc(typeof a === 'string' ? a : a && a.text) + '</li>';
    });
    html += '</ul></div></details>';
    return html;
  }

  function renderReviewSection(record, stage) {
    var review = S.getLatestReview(record);
    var history = Array.isArray(record.reviews) ? record.reviews.length : 0;
    var open = stage === 'REVIEWED' || stage === 'REWORK_REQUIRED';
    var html = '<details class="section" ' + (open ? 'open' : '') + '><summary>2 &middot; Objection Review ' +
      '<span class="caption">Latest + history ' + history + '/5 &middot; badges + patches</span> ' + srcBadge() + '</summary><div class="section-body">';
    if (!review) {
      return html + '<p class="muted">No review record yet. Run Review after Plan.</p></div></details>';
    }
    var findings = Array.isArray(review.findings) ? review.findings : [];
    var patches = Array.isArray(review.revisedPatches) ? review.revisedPatches : [];
    html += '<div class="review-head"><span class="badge verdict ' + esc(review.verdict) + '">' + esc(review.verdict) + '</span>' +
      '<span class="chip mono">riskScore ' + esc(review.riskScore) + '</span>' +
      '<span class="chip mono">' + esc(review.strictness) + '</span>' +
      '<span class="muted tiny">History: ' + history + '/5 stored</span></div>';
    findings.forEach(function (f) {
      html += '<div class="finding"><div class="fr">' +
        '<span class="rule">' + esc(f.ruleCode) + '</span>' +
        '<span class="badge sev-' + esc(f.severity) + '">' + esc(f.severity) + '</span>' +
        '<b>' + esc(f.title) + '</b></div>' +
        '<p>' + esc(f.evidence) + '</p>' +
        '<div class="patch">Suggested patch: ' + esc(f.remediation) + '</div></div>';
    });
    if (patches.length) {
      html += '<h4>revisedPatches</h4><ul class="patches">';
      patches.forEach(function (p) {
        html += '<li><span class="mono">' + esc(p.targetPath) + '</span>: ' + esc(p.proposedValue) +
          (p.reason ? ' (' + esc(p.reason) + ')' : '') + '</li>';
      });
      html += '</ul>';
    }
    return html + '</div></details>';
  }

  // 顶层 needsHumanCount 缺失时从 checks 兜底计算（MC-* 永远计入人工核验）。
  function humanCountOf(acc) {
    if (acc && Number.isFinite(acc.needsHumanCount)) return acc.needsHumanCount;
    return S.partitionChecks(acc && acc.checks).manual.length;
  }

  function statusIcon(status) {
    if (status === 'PASS') return '<span class="ico pass">&#10003;</span>';
    if (status === 'FAIL') return '<span class="ico fail">&#10005;</span>';
    return '<span class="ico warn">&#9888;</span>';
  }

  // ---- Wow-2/3 共用渲染 helper（Panel 与 demo stage 共用同一引擎，禁止手写证据卡）----
  function isManualRow(r) {
    return r.kind === 'MANUAL_CRITERION' || /^MC-/.test(String(r.ruleId || ''));
  }

  function loadBadge(level) {
    return '<span class="' + S.loadBadgeClass(level) + '">' + esc(level || 'UNKNOWN') + '</span>';
  }

  function loadBar(m, gate) {
    var pct = S.barPercent(m.weightedScore, gate.scaleMax);
    var fillClass = S.loadBadgeClass(m.loadLevel).replace('badge load-', 'fill load-');
    return '<div class="load-cell"><div class="load-bar" title="score ' + esc(m.weightedScore) +
      ' / red line ' + esc(gate.redThreshold) + '"><div class="' + esc(fillClass) +
      '" data-pct="' + pct + '"></div><div class="redline" title="Red line: score &gt; ' +
      esc(gate.redThreshold) + ' = OVERLOADED"></div></div></div>';
  }

  function currentAssigneeName() {
    var rec = state.record || {};
    var snap = rec.acceptance && rec.acceptance.jiraStateSnapshot;
    var a = snap && typeof snap.assignee === 'string' ? snap.assignee : null;
    if (!a && rec.plan && rec.plan.issueSnapshot && typeof rec.plan.issueSnapshot.currentAssignee === 'string') {
      a = rec.plan.issueSnapshot.currentAssignee;
    }
    return a;
  }

  function renderEvRow(r) {
    var manual = isManualRow(r);
    var badgeStatus = manual ? 'NEEDS_HUMAN_VERIFY' : r.status;
    var badgeText = manual ? '&#9888; NEEDS HUMAN VERIFY' : String(r.status || 'unknown');
    var ev = (r.evidence || []).map(function (e) {
      return '<li><span class="mono tiny">[' + esc(e.source) + ']</span> <b>' + esc(e.label) +
        '</b>: ' + esc(e.value) + '</li>';
    }).join('');
    var rep = '';
    if (r.replay) {
      rep = '<details class="ev-replay"><summary class="tiny">replay &middot; ' + esc(r.replay.ruleId) + '</summary>' +
        '<div class="mono tiny">rule=' + esc(r.replay.ruleId) + '</div>' +
        '<div class="mono tiny">inputs=' + esc(JSON.stringify(r.replay.inputs)) + '</div>' +
        '<div class="mono tiny">&rarr; ' + esc(r.replay.conclusion) + '</div></details>';
    }
    return '<div class="ev-row"><div class="ev-top">' + statusIcon(r.status) +
      ' <b class="mono">' + esc(r.ruleId) + '</b> ' + esc(r.title) +
      ' <span class="badge status-' + esc(badgeStatus) + '">' + badgeText + '</span>' +
      (r.correctedFrom ? '<span class="chip tiny">corrected from ' + esc(r.correctedFrom) + '</span>' : '') +
      '</div>' + (ev ? '<ul class="ev-list">' + ev + '</ul>' : '') + rep + '</div>';
  }

  /** 证据卡正文（与 demo 共用）；行先过 safeEvidenceRows，MC 永远 ⚠。 */
  function evidenceCardHtml(card, readonly) {
    var c = card && typeof card === 'object' ? card : {};
    var rows = S.safeEvidenceRows(c);
    var counts = c.counts || {};
    var snap = c.snapshot || {};
    var kvs = snap.kvs || null;
    var auto = rows.filter(function (r) { return !isManualRow(r); });
    var manual = rows.filter(isManualRow);
    var h = '<div class="ev-head">' +
      '<span class="chip mono">Decision <b>' + esc(c.decision || 'unknown') + '</b></span>' +
      '<span class="chip mono">&#10003; ' + esc(counts.pass) + ' &middot; &#10005; ' + esc(counts.fail) +
      ' &middot; &#9888; ' + esc(counts.needsHumanVerify) + '</span>' +
      '<span class="chip mono">Auto pass ' + (c.automatedPassRate != null
        ? Math.round(c.automatedPassRate * 100) + '%' : '&mdash;') + '</span>' +
      '<span class="chip mono">Snapshot capturedAt ' + esc(snap.capturedAt || 'unknown') + '</span>' +
      (kvs ? '<span class="chip mono">based on KVS rev ' + esc(kvs.revision == null ? '?' : kvs.revision) + '</span>'
           : '<span class="chip mono">no KVS record</span>') +
      '</div>';
    h += '<h4 class="group-title group-auto">A &middot; Automated Gates (G1&ndash;G5) &mdash; objective checks</h4>';
    h += auto.length ? auto.map(renderEvRow).join('') : '<p class="muted tiny">No automated gate rows.</p>';
    h += '<h4 class="group-title group-manual">B &middot; Human Verification (MC-*) &mdash; never auto-PASS</h4>' +
      '<p class="disclaimer">Deterministic gates cannot verify subjective quality. Human sign-off is required. ' +
      'Every MC-* item below is forced to <b>&#9888; NEEDS HUMAN VERIFY</b> by a defensive renderer.</p>';
    h += manual.length ? manual.map(renderEvRow).join('') : '<p class="muted tiny">No manual criteria recorded.</p>';
    var tl = Array.isArray(c.timeline) ? c.timeline : [];
    h += '<h4>Audit timeline</h4><ul class="ev-timeline">' +
      (tl.length ? tl.map(function (e) {
        return '<li><span class="mono tiny">' + esc(e.at || 'unknown') + '</span> ' +
          esc(e.type) + ': ' + esc(e.summary) + '</li>';
      }).join('') : '<li class="muted tiny">No audit events recorded.</li>') + '</ul>';
    if (!readonly) {
      h += '<div class="copy-row"><button class="btn" data-act="copy-evidence">Copy Evidence Card</button>' +
        '<button class="btn" data-act="copy">Copy Suggested Sign-off Comment</button>' +
        (state.toast ? '<span class="toast">' + esc(state.toast) + '</span>' : '') + '</div>';
    }
    return h;
  }

  /** 红灯负载表（demo 只读，正常模式可一键改派）；阈值/公式/样本口径全部可见。 */
  function renderLoadRows(wl, readonly) {
    var data = wl && typeof wl === 'object' ? wl : {};
    var gate = data.loadGate && typeof data.loadGate === 'object' ? data.loadGate
      : { redThreshold: 12, scaleMax: 16, formula: '' };
    var members = Array.isArray(data.members) ? data.members : [];
    var current = readonly ? null : currentAssigneeName();
    var h = '<p class="muted tiny">Red line: score &gt; ' + esc(gate.redThreshold) +
      ' = OVERLOADED (assignment blocked)</p>' +
      '<p class="muted tiny">Formula: ' + esc(gate.formula || data.weightingFormula || 'unknown') + '</p>';
    if (data.truncated) {
      h += '<p><span class="sampled">sampled</span> <span class="muted tiny">Statistics from a bounded sample, not a full project census.</span></p>';
    }
    var curRed = null;
    members.forEach(function (m) {
      if (current && m.displayName === current && S.isRedScore(m.weightedScore, gate.redThreshold)) curRed = m;
    });
    if (curRed) {
      h += '<div class="warn-line">&#9888; Current assignee ' + esc(current) +
        ' is over the red line (' + esc(curRed.weightedScore) + '). Assignment to this owner is blocked.</div>';
    }
    h += '<table class="gate-table load-table"><thead><tr><th>Team member</th><th>Open</th>' +
      '<th>Load</th><th>Score</th><th>Level</th><th>Action</th></tr></thead><tbody>';
    members.forEach(function (m) {
      var red = S.isRedScore(m.weightedScore, gate.redThreshold);
      var action = '&mdash;';
      if (red) {
        // P0② 只读构建：改派不再拼装写参或发起写，按钮恒为只读禁用提示。
        action = '<button class="btn tiny" disabled>Reassign unavailable (read-only build)</button>';
      }
      h += '<tr><td>' + esc(m.displayName) + ' <span class="muted tiny mono">' + esc(m.accountId) + '</span>' +
        (data.truncated ? ' <span class="sampled">sampled</span>' : '') + '</td>' +
        '<td>' + esc(m.openCount) + '</td><td>' + loadBar(m, gate) + '</td>' +
        '<td class="mono">' + esc(m.weightedScore) + '</td><td>' + loadBadge(m.loadLevel) + '</td>' +
        '<td>' + action + '</td></tr>';
    });
    h += '</tbody></table>';
    var top = Array.isArray(data.recommendedAssignees) ? data.recommendedAssignees : [];
    if (top.length) {
      h += '<h4>Top 3 Recommended Owners</h4><ul class="ac">';
      top.forEach(function (t, i) {
        h += '<li><b>' + (i + 1) + '. ' + esc(t.displayName) + '</b> &mdash; score ' +
          esc(t.weightedScore) + ' (' + esc(t.loadLevel) + ')</li>';
      });
      h += '</ul>';
    }
    return h;
  }

  function renderAcceptanceSection(record, stage) {
    var acc = record.acceptance;
    var open = stage === 'PENDING_SIGNOFF' || stage === 'ACCEPTED' || stage === 'REWORK_REQUIRED';
    var html = '<details class="section" ' + (open ? 'open' : '') + '><summary>3 &middot; Acceptance Gates &amp; Human Verification ' +
      '<span class="caption">Evidence card + auto vs yellow</span> ' + srcBadge() + '</summary><div class="section-body">';
    if (!acc) return html + '<p class="muted">No acceptance check yet.</p></div></details>';
    // 有证据卡：真实引擎输出，证据展开 / replay 折叠 / 时间线 / 双复制按钮。
    if (acc.evidenceCard) {
      return html + evidenceCardHtml(acc.evidenceCard, false) + '</div></details>';
    }
    // 旧后端无 evidenceCard：回退现有表格（契约零改动）。
    var parts = S.partitionChecks(acc.checks);
    html += '<div class="review-head"><span class="chip mono">Decision <b>' + esc(acc.decision) + '</b></span>' +
      '<span class="chip mono">Auto pass rate ' + esc(Math.round((acc.automatedPassRate || 0) * 100)) + '%</span>' +
      '<span class="chip mono">Pending human ' + esc(humanCountOf(acc)) + '</span></div>';

    html += '<h4 class="group-title group-auto">A &middot; Automated Gates (G1&ndash;G5) &mdash; objective checks</h4>' +
      '<table class="gate-table"><thead><tr><th class="w22">Gate</th><th>Name</th>' +
      '<th class="w15">Status</th><th>Evidence</th></tr></thead><tbody>';
    parts.automated.forEach(function (c) {
      html += '<tr><td>' + statusIcon(c.uiStatus) + '<b>' + esc(c.id) + '</b></td><td>' + esc(c.title) + '</td>' +
        '<td><span class="badge status-' + esc(c.uiStatus) + '">' + esc(c.uiStatus) + '</span></td>' +
        '<td>' + esc(c.evidence) + '</td></tr>';
    });
    html += '</tbody></table>';

    html += '<h4 class="group-title group-manual">B &middot; Human Verification Checklist (MC-*) &mdash; never auto-PASS</h4>' +
      '<p class="disclaimer">Deterministic gates cannot verify subjective quality. Human sign-off is required. ' +
      'Every MC-* item below is forced to <b>&#9888; NEEDS HUMAN VERIFY</b> by a defensive renderer.</p>' +
      '<table class="gate-table manual"><thead><tr><th class="w22">Item</th><th>Name</th>' +
      '<th class="w15">Status</th><th>Evidence</th></tr></thead><tbody>';
    parts.manual.forEach(function (c) {
      html += '<tr><td>' + statusIcon(c.uiStatus) + '<b>' + esc(c.id) + '</b></td><td>' + esc(c.title) + '</td>' +
        '<td><span class="badge status-NEEDS_HUMAN_VERIFY">&#9888; NEEDS HUMAN VERIFY</span></td>' +
        '<td>' + esc(c.evidence) + '</td></tr>';
    });
    html += '</tbody></table>';
    html += '<div class="copy-row"><button class="btn" data-act="copy">' +
      'Copy Suggested Sign-off Comment</button>' +
      (state.toast ? '<span class="toast">' + esc(state.toast) + '</span>' : '') + '</div>';
    return html + '</div></details>';
  }

  function renderWorkloadSection() {
    var wl = state.workload;
    var title = wl && wl.loadGate
      ? '4 &middot; Team Workload &mdash; Red-line Gate'
      : '4 &middot; Team Workload Snapshot';
    var html = '<details class="section" ' + (wl ? 'open' : '') + '><summary>' + title +
      ' <span class="caption">On-demand &middot; session only</span> ' + srcBadge() + '</summary><div class="section-body">';
    if (!wl) return html + '<p class="muted">Run Workload to load an on-demand snapshot. It is not persisted to KVS.</p></div></details>';
    html += '<p class="muted tiny">' + esc(wl.source) + ' &middot; sampled ' + esc(wl.sampledIssuesCount) + ' issues</p>';
    if (wl.loadGate) {
      return html + renderLoadRows(wl, false) + '</div></details>';
    }
    // 旧后端无 loadGate：回退原表（Open 列改读真实字段 openCount）。
    var members = Array.isArray(wl.members) ? wl.members : [];
    var top = Array.isArray(wl.recommendedAssignees) ? wl.recommendedAssignees : [];
    html += '<table class="gate-table"><thead><tr><th>Team member</th><th class="w14">Open</th>' +
      '<th class="w14">Score</th><th class="w16">Load</th></tr></thead><tbody>';
    members.forEach(function (m) {
      html += '<tr><td>' + esc(m.displayName) + ' <span class="muted tiny mono">' + esc(m.accountId) + '</span></td>' +
        '<td>' + esc(m.openCount) + '</td><td>' + esc(m.weightedScore) + '</td>' +
        '<td>' + loadBadge(m.loadLevel) + '</td></tr>';
    });
    html += '</tbody></table><h4>Top 3 Recommended Owners</h4><ul class="ac">';
    top.forEach(function (t, i) {
      html += '<li><b>' + (i + 1) + '. ' + esc(t.displayName) + '</b> &mdash; score ' + esc(t.weightedScore) +
        ' (' + esc(t.loadLevel) + ')</li>';
    });
    html += '</ul>';
    return html + '</div></details>';
  }


  // ---- One-click DEMO mode -------------------------------------------------
  // Banner lives outside #app (body-level sticky strip) and has NO close or
  // dismiss control: while demo mode is on it is always visible, never
  // cropped. Leaving demo is an explicit mode switch (Exit Demo Mode),
  // which restores the untouched normal panel.
  function setDemoBanner(on) {
    var el = document.getElementById('demo-banner');
    if (!el) return;
    if (on) {
      el.className = 'on';
      el.innerHTML = '<strong>Mock UI</strong> &mdash; seeded sample issue ' +
        esc(demoSeed && demoSeed.fixture ? demoSeed.fixture.issueKey : '') +
        ' (<b>DEMO DATA</b> input). Every conclusion below is <b>Seeded Engine Output</b> from the ' +
        'real Dispatch deterministic engine, frozen into a seed &mdash; no live Jira writes, ' +
        'no Rovo.';
    } else {
      el.className = '';
      el.innerHTML = '';
    }
  }

  function demoStageBody(stage) {
    var o = stage.output;
    if (!o) return '<p class="demo-pending">Waiting to run&hellip;</p>';
    if (stage.key === 'plan') {
      var cx = S.formatComplexity(o) || { label: '&mdash;' };
      var stages = Array.isArray(o.stages) ? o.stages : [];
      var acs = Array.isArray(o.acceptanceCriteria) ? o.acceptanceCriteria : [];
      return '<p><b>' + esc(o.issueSnapshot && o.issueSnapshot.summary) + '</b></p>' +
        '<div class="kv">Category: <b>' + esc(o.taskCategory) + '</b> &middot; Complexity: <b>' +
        esc(cx.label) + '</b> &middot; Acceptance criteria: <b>' + acs.length + '</b></div>' +
        '<div class="kv">Stages: <b>' + esc(stages.map(function (s) { return s.phase; }).join(' -> ')) +
        '</b></div><ul class="ac">' + acs.map(function (a) {
          return '<li>' + esc(a.id) + ' ' + esc(a.text) + '</li>';
        }).join('') + '</ul>';
    }
    if (stage.key === 'review') {
      var findings = Array.isArray(o.findings) ? o.findings : [];
      var patches = Array.isArray(o.revisedPatches) ? o.revisedPatches : [];
      var html = '<div class="review-head"><span class="badge verdict ' + esc(o.verdict) + '">' +
        esc(o.verdict) + '</span><span class="chip mono">riskScore ' + esc(o.riskScore) + '</span>' +
        '<span class="risk"><span class="badge r0">P0 ' + esc(o.summaryCounts.P0) + '</span>' +
        '<span class="badge r1">P1 ' + esc(o.summaryCounts.P1) + '</span>' +
        '<span class="badge r2">P2 ' + esc(o.summaryCounts.P2) + '</span></span></div>';
      findings.forEach(function (f) {
        html += '<div class="finding"><div class="fr"><span class="rule">' + esc(f.ruleCode) +
          '</span><span class="badge sev-' + esc(f.severity) + '">' + esc(f.severity) +
          '</span><b>' + esc(f.title) + '</b></div><p>' + esc(f.evidence) + '</p>' +
          '<div class="patch">Suggested patch: ' + esc(f.remediation) + '</div></div>';
      });
      patches.forEach(function (pt) {
        html += '<div class="patch">revisedPatch ' + esc(pt.targetPath) + ': ' +
          esc(pt.proposedValue) + ' (' + esc(pt.reason) + ')</div>';
      });
      return html;
    }
    if (stage.key === 'workload') {
      var data = o.data || {};
      var head = '<p class="muted tiny">Sampled ' + esc(data.sampledIssuesCount) +
        ' seeded issues &middot; unassigned ' + esc(data.unassignedCount) + '</p>';
      // demo 只读：同一红绿条渲染，改派按钮 disabled 并标注 demo 不写。
      return head + renderLoadRows(data, true);
    }
    // acceptance — 与 Panel 第 3 节共用证据行渲染（icon/ruleId/evidence/replay 折叠/capturedAt），MC ⚠。
    if (o.evidenceCard) {
      return evidenceCardHtml(o.evidenceCard, true) +
        '<p class="disclaimer">MC-* items are forced to NEEDS HUMAN VERIFY — ' +
        'the acceptance gate stops at human sign-off, even in demo mode.</p>';
    }
    var parts = S.partitionChecks(o.checks);
    var html3 = '<div class="review-head"><span class="chip mono">Decision <b>' + esc(o.decision) +
      '</b></span><span class="chip mono">Auto pass rate ' +
      esc(Math.round((o.automatedPassRate || 0) * 100)) + '%</span>' +
      '<span class="chip mono">Pending human ' + esc(humanCountOf(o)) + '</span></div>' +
      '<table class="gate-table"><thead><tr><th class="w22">Gate</th><th>Name</th>' +
      '<th class="w20">Status</th><th>Evidence</th></tr></thead><tbody>';
    parts.automated.concat(parts.manual).forEach(function (c) {
      html3 += '<tr><td>' + statusIcon(c.uiStatus) + '<b>' + esc(c.id) + '</b></td><td>' +
        esc(c.title) + '</td><td><span class="badge status-' + esc(c.uiStatus) + '">' +
        esc(c.uiStatus) + '</span></td><td>' + esc(c.evidence) + '</td></tr>';
    });
    return html3 + '</tbody></table>' +
      '<p class="disclaimer">MC-* items are forced to NEEDS HUMAN VERIFY &mdash; ' +
      'the acceptance gate stops at human sign-off, even in demo mode.</p>';
  }

  function renderDemo() {
    var ds = demoSession.getState();
    var html = '<div class="demo-controls">' +
      '<button class="btn primary" data-act="demo-rerun">&#9654; Re-run Demo</button>' +
      '<button class="btn" data-act="demo-reset">Reset</button>' +
      '<button class="btn ghost" data-act="demo-exit">Exit Demo Mode</button>' +
      '<span class="muted tiny" aria-live="polite">' + (ds.complete
        ? 'Demo complete: Plan -> Review -> Workload -> Accept.'
        : 'Running stage ' + Math.min(ds.cursor + 1, ds.total) + ' of ' + ds.total + '&hellip;') +
      '</span></div>';
    ds.stages.forEach(function (stage) {
      html += '<section class="card demo-card" data-demo-stage="' + esc(stage.key) + '">' +
        '<div class="demo-head"><b>' + esc(stage.title) + '</b>' +
        '<span class="badge src-demo">' + esc(stage.dataLabel) + '</span>' +
        '<span class="badge src-live">' + esc(stage.engineLabel) + '</span>' +
        '<span class="caption">' + esc(stage.engineNote) + '</span></div>' +
        demoStageBody(stage) + '</section>';
    });
    return html;
  }

  function stopDemoTimer() {
    if (demoTimer) { clearTimeout(demoTimer); demoTimer = null; }
  }

  function playDemo() {
    stopDemoTimer();
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      demoSession.runAll();
      render();
      return;
    }
    var step = function () {
      if (!state.demo || !demoSession) return;
      demoSession.runNext();
      render();
      if (!demoSession.getState().complete) demoTimer = setTimeout(step, 500);
    };
    demoTimer = setTimeout(step, 350);
  }

  function enterDemo() {
    if (!DemoLib || !demoSeed) return;
    demoSession = DemoLib.createDemoSession(demoSeed);
    state.demo = true;
    setDemoBanner(true);
    render();
    playDemo();
  }

  function exitDemo() {
    stopDemoTimer();
    demoSession = null;
    state.demo = false;
    setDemoBanner(false);
    render();
  }

  function render() {
    var stage = S.normalizeStage(state.record);
    var progress = S.getProgress(stage);
    var buttons = S.getButtonStates(stage);
    var app = document.getElementById('app');
    if (state.demo && demoSession) {
      document.getElementById('app').innerHTML =
        renderHeader(progress) + renderDemo() +
        '<footer>Dispatch Console &middot; Mock UI &middot; DEMO DATA input, ' +
        'Seeded Engine Output (frozen seed) &middot; no live Jira writes</footer>';
      bind();
      return;
    }
    var html = renderHeader(progress) + renderMode() + renderProgress(progress) +
      renderBanners() + renderActionBar(buttons);
    if (!state.record) {
      html += renderZero();
    } else {
      html += renderSummary(state.record) +
        renderPlanSection(state.record, stage) +
        renderReviewSection(state.record, stage) +
        renderAcceptanceSection(state.record, stage) +
        renderWorkloadSection();
    }
    html += '<footer>Dispatch Console &middot; D7 prototype &middot; schemaVersion 1.0 &middot; ' +
      'Jira writes disabled by default &middot; ' + (bridge ? 'LIVE BRIDGE' : 'LOCAL MOCK — NOT LIVE') + '</footer>';
    app.innerHTML = html;
    bind();
  }

  // 宽度由 data-pct 属性在 DOM 落地后用 el.style 赋值，HTML 字符串里零内联宽度属性。
  function applyDynamicStyles() {
    var app = document.getElementById('app');
    if (!app) return;
    Array.prototype.forEach.call(app.querySelectorAll('.load-bar .fill[data-pct]'), function (el) {
      el.style.width = el.getAttribute('data-pct') + '%';
    });
  }

  function bind() {
    var app = document.getElementById('app');
    if (!app) return;
    applyDynamicStyles();
    Array.prototype.forEach.call(app.querySelectorAll('[data-act]'), function (el) {
      el.addEventListener('click', function () { handleAct(el.getAttribute('data-act'), el); });
    });
  }

  function handleAct(act, el) {
    if (act === 'copy-evidence') return copyEvidence();
    if (act === 'demo-enter') return enterDemo();
    if (act === 'demo-exit') return exitDemo();
    if (act === 'demo-reset') {
      stopDemoTimer();
      if (demoSession) demoSession.reset();
      return render();
    }
    if (act === 'demo-rerun') {
      if (demoSession) demoSession.reset();
      render();
      return playDemo();
    }
    if (act === 'refresh') return refresh();
    if (act === 'dismiss-error') { state.error = null; return render(); }
    if (act === 'plan-now') { state.error = null; return runAction('plan'); }
    if (act === 'retry') return retryLatest();
    if (act === 'copy') return copySuggested();
    if (ORDER.indexOf(act) !== -1) return runAction(act);
  }

  function recordError(res) {
    var e = res.error || {};
    state.error = {
      code: e.code || 'INTERNAL_ERROR',
      message: e.message || '',
      hint: e.hint || '',
      retryable: Boolean(e.retryable),
    };
    if (state.error.code === 'KVS_REVISION_CONFLICT' && res.kvsRecord) {
      state.record = res.kvsRecord;
    }
  }

  function handleSuccess(res, kind) {
    if (res.degraded || (res.warnings && res.warnings.length)) {
      state.degraded = { warnings: (res.warnings || []).slice() };
    } else {
      state.degraded = null;
    }
    if (kind === 'workload') {
      state.workload = res.data;
    } else if (res.kvsRecord) {
      state.record = res.kvsRecord;
      state.syncedRev = res.kvsRecord.revision || 0;
    }
  }

  async function runAction(kind) {
    if (state.activeAction !== null) return;
    state.activeAction = kind;
    state.error = null;
    state.degraded = null;
    render();
    // P0②/③：只读构建只发 expectedRevision（KVS 乐观锁），绝不拼装 Jira 写参。
    var payload = { expectedRevision: state.record ? (state.record.revision || 0) : 0 };
    if (kind === 'review') payload.strictness = 'standard';
    if (kind === 'workload') payload.assigneeFilterCsv = '';
    var res = await invoke(METHODS[kind], payload);
    state.activeAction = null;
    state.lastAction = { kind: kind, payload: payload };
    state.toast = null;
    if (!res.ok) {
      recordError(res); // 失败走现有 error banner，绝不静默重试
    } else {
      handleSuccess(res, kind);
    }
    render();
  }

  function retryLatest() {
    state.error = null;
    if (state.lastAction) {
      return runAction(state.lastAction.kind);
    }
    return refresh();
  }

  async function refresh() {
    if (state.activeAction !== null) return;
    state.activeAction = 'refresh';
    state.error = null;
    state.degraded = null;
    render();
    var res = await invoke('getPanelState', {});
    state.activeAction = null;
    if (!res.ok) {
      recordError(res);
      return render();
    }
    var oldRev = state.record ? (state.record.revision || 0) : 0;
    // 多路径回退 issueKey：响应 meta 是 live 模式下的权威来源（无硬编码演示键）。
    var returnedKey = res.meta && res.meta.issueKey;
    if (typeof returnedKey === 'string' && returnedKey.trim()) {
      state.issueKey = returnedKey.trim().toUpperCase();
    }
    state.record = res.kvsRecord || (res.data && res.data.record) || null;
    state.workload = null;
    var newRev = state.record ? (state.record.revision || 0) : 0;
    state.syncedRev = newRev > oldRev ? newRev : null;
    if (res.degraded || (res.warnings && res.warnings.length)) {
      state.degraded = { warnings: (res.warnings || []).slice() };
    }
    render();
  }

  // 复用现有 clipboard 通道；两种复制用不同 toast 文案区分。
  function copyText(text, okMsg) {
    if (!text) return;
    var done = function () { state.toast = okMsg; render(); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { state.toast = 'Copy failed'; render(); });
      return;
    }
    var ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); state.toast = okMsg; }
    catch (e) { state.toast = 'Copy failed'; }
    document.body.removeChild(ta);
    render();
  }

  function copyEvidence() {
    var acc = state.record && state.record.acceptance;
    copyText(acc && acc.evidenceCard ? S.evidenceCardMarkdown(acc.evidenceCard) : null,
      'Evidence Card copied to clipboard');
  }

  function copySuggested() {
    var acc = state.record && state.record.acceptance;
    copyText(acc && acc.suggestedCommentMarkdown, 'Copied to clipboard');
  }

  /** 启动：live 先从 view.getContext() 取 issue.key，再 getPanelState({})；
   *  本地无 bridge 则直接用 LOCAL-1 走明确标注的 LOCAL MOCK。骨架屏保持到首帧数据就绪。 */
  function boot() {
    bridge = pickBridge();
    if (bridge && typeof bridge.getContext === 'function') {
      return Promise.resolve()
        .then(function () { return bridge.getContext(); })
        .then(function (ctx) {
          var k = ctx && ctx.extension && ctx.extension.issue && ctx.extension.issue.key;
          if (typeof k === 'string' && k.trim()) state.issueKey = k.trim().toUpperCase();
        })
        .catch(function () { /* context 不可用：由 getPanelState 的 meta.issueKey 回填 */ })
        .then(function () {
          render();
          return refresh();
        });
    }
    if (!state.issueKey) state.issueKey = 'LOCAL-1';
    render();
    return refresh();
  }

  // forgeBridge.js 先于本脚本加载并暴露 ready promise；真 iframe 才注入 bridge。
  // 本地双击时该 promise 立即 resolve(null)，不会白屏、不会误连 Forge。
  var bridgeReady = window.__DISPATCH_BRIDGE_READY__ || Promise.resolve(null);
  Promise.resolve(bridgeReady)
    .catch(function () { return null; })
    .then(function () { return boot(); });
})();
