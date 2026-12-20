'use strict';

// plan.js — deterministic plan core for Dispatch (Forge Rovo app)
// Pure functions only. No external dependencies. Never throws on malformed input.

const DEFAULT_ROLES = ['Planner', 'Reviewer', 'Implementer', 'Verifier'];

const HIGH_PRIORITY = ['highest', 'high', 'blocker', 'critical'];
const INFRA_LABELS = ['infra', 'deploy', 'ops', 'security', 'migration'];

function isObj(v) { return v !== null && typeof v === 'object'; }
function asArray(v) { return Array.isArray(v) ? v : []; }
function asString(v) { return typeof v === 'string' ? v : (v == null ? '' : String(v)); }
function safe(str, max) {
  const s = asString(str);
  return s.length > max ? s.slice(0, max) : s;
}

// 1. Extract plain text from an ADF node tree.
function extractPlainTextFromADF(node, maxChars) {
  const limit = typeof maxChars === 'number' && maxChars >= 0 ? maxChars : 4000;
  if (node === null || node === undefined) return '';
  if (typeof node === 'string') return safe(node, limit);
  if (!isObj(node)) return '';

  const NEWLINE_AFTER = { paragraph: true, heading: true, listItem: true, blockquote: true, codeBlock: true, rule: true };

  function walk(n) {
    if (n === null || n === undefined) return '';
    if (typeof n === 'string') return n;
    if (Array.isArray(n)) return n.map(walk).join('');
    if (!isObj(n)) return '';

    const type = asString(n.type);
    if (type === 'text') return asString(n.text);
    if (type === 'hardBreak') return '\n';

    let inner = '';
    if (Array.isArray(n.content)) inner = n.content.map(walk).join('');
    else if (typeof n.text === 'string') inner = n.text;

    if (NEWLINE_AFTER[type]) inner += '\n';
    return inner;
  }

  let text = walk(node);
  text = text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  text = text.trim();
  return safe(text, limit);
}

// 2. Count open inward blockers.
function countOpenInwardBlockers(issuelinks) {
  const links = asArray(issuelinks);
  let count = 0;
  for (const link of links) {
    if (!isObj(link)) continue;
    const inwardIssue = link.inwardIssue;
    if (!isObj(inwardIssue)) continue;
    const type = isObj(link.type) ? link.type : {};
    const inward = asString(type.inward).toLowerCase();
    if (inward.indexOf('blocked by') === -1) continue;
    const fields = isObj(inwardIssue.fields) ? inwardIssue.fields : {};
    const status = isObj(fields.status) ? fields.status : {};
    const statusCat = isObj(status.statusCategory) ? status.statusCategory : {};
    const key = asString(statusCat.key);
    if (key !== 'done') count++;
  }
  return count;
}

// 3. Classify task category.
function classifyTask(issueTypeName, labels, summary) {
  const type = asString(issueTypeName).toLowerCase();
  const labelArr = asArray(labels).map(l => asString(l).toLowerCase());
  const sum = asString(summary).toLowerCase();

  if (type.indexOf('bug') !== -1 || type.indexOf('defect') !== -1) return 'BUGFIX';

  if (labelArr.some(l => INFRA_LABELS.indexOf(l) !== -1)) return 'INFRA_OPS';

  if (type.indexOf('spike') !== -1 || type.indexOf('research') !== -1) return 'RESEARCH_SPIKE';
  if (sum.indexOf('poc') !== -1 || sum.indexOf('调研') !== -1 || sum.indexOf('预研') !== -1) return 'RESEARCH_SPIKE';

  if (
    type.indexOf('story') !== -1 ||
    type.indexOf('task') !== -1 ||
    type.indexOf('feature') !== -1 ||
    type.indexOf('epic') !== -1
  ) return 'FEATURE';

  return 'GENERAL';
}

// 4. Score complexity.
function scoreComplexity(input) {
  const opts = isObj(input) ? input : {};
  const descText = asString(opts.descText);
  const subtasksCount = Number.isFinite(opts.subtasksCount) ? opts.subtasksCount : 0;
  const openBlockers = Number.isFinite(opts.openBlockers) ? opts.openBlockers : 0;
  const priorityName = asString(opts.priorityName);
  const componentsCount = Number.isFinite(opts.componentsCount) ? opts.componentsCount : 0;

  let score = 20;
  const factors = [];

  if (descText.length > 800) {
    score += 15;
    factors.push('Detailed specification (>800 chars)');
  }
  if (descText.length < 40) {
    score += 10;
    factors.push('Sparse description (high ambiguity risk)');
  }
  if (subtasksCount >= 3) {
    score += 15;
    factors.push(subtasksCount + ' subtasks present');
  }
  if (openBlockers > 0) {
    score += 20;
    factors.push(openBlockers + ' open blocker link(s)');
  }
  if (priorityName && HIGH_PRIORITY.indexOf(priorityName.toLowerCase()) !== -1) {
    score += 15;
    factors.push('High priority (' + priorityName + ')');
  }
  if (componentsCount >= 2) {
    score += 10;
    factors.push('Cross-component impact');
  }

  if (score < 1) score = 1;
  if (score > 100) score = 100;

  let tier;
  if (score <= 30) tier = 'S';
  else if (score <= 55) tier = 'M';
  else if (score <= 80) tier = 'L';
  else tier = 'XL';

  return { score, tier, factors };
}

// 5. Extract acceptance criteria from description text.
function extractCriteriaFromText(descText) {
  const text = asString(descText);
  if (!text) return [];

  const lines = text.split(/\r?\n/);
  const results = [];
  const seen = Object.create(null);
  const MAX = 8;

  function clean(raw) {
    let s = raw.trim();
    s = s.replace(/^[-*•]\s*\[[ xX]\]\s*/, '');
    s = s.replace(/^[-*•]\s+/, '');
    s = s.replace(/^AC\s*[:：]\s*/i, '');
    s = s.replace(/^验收[^\s:：]*\s*[:：]?\s*/, '');
    s = s.trim();
    s = s.replace(/^[-–—:：\s]+/, '').replace(/[\s:：]+$/, '');
    return s;
  }

  for (const line of lines) {
    if (results.length >= MAX) break;
    const raw = line.trim();
    if (!raw) continue;

    const isCheckbox = /^[-*•]\s*\[[ xX]\]/.test(raw);
    const isAC = /^AC\s*[:：]/i.test(raw);
    const isAcceptance = raw.indexOf('验收') !== -1;
    const isGWT = /given\b.+\bwhen\b.+\bthen\b/i.test(raw);

    if (!(isCheckbox || isAC || isAcceptance || isGWT)) continue;

    const cleaned = clean(raw);
    if (!cleaned) continue;

    const key = cleaned.toLowerCase();
    if (seen[key]) continue;
    seen[key] = true;
    results.push(cleaned);
  }

  return results;
}

// 6. Default acceptance templates per category.
function defaultAcceptanceTemplates(category) {
  switch (category) {
    case 'BUGFIX':
      return [
        'Original defect is reproducible before the fix and no longer reproducible after it.',
        'A regression test covering the defect is added and passes in CI.'
      ];
    case 'INFRA_OPS':
      return [
        'Rollout is executed according to the documented deployment steps and verified in the target environment.',
        'A tested rollback procedure is documented and can restore the previous stable state.'
      ];
    case 'RESEARCH_SPIKE':
      return [
        'Findings are documented with concrete evidence and trade-offs.',
        'A clear next-step decision or recommendation is recorded for follow-up work.'
      ];
    case 'FEATURE':
      return [
        'The implemented feature satisfies the stated goal and behaves as expected in manual verification.',
        'Relevant tests are added and pass in CI, and no regressions are introduced.'
      ];
    case 'GENERAL':
    default:
      return [
        'The goal is achieved and verified by a reviewer against the stated objective.',
        'Results are documented and any relevant automated checks pass.'
      ];
  }
}

// 7. Parse roles CSV.
function parseRolesCsv(csv, defaults) {
  const defs = Array.isArray(defaults) && defaults.length >= 4
    ? defaults.slice(0, 4).map(r => asString(r))
    : DEFAULT_ROLES.slice();
  // ensure defaults itself has 4 entries
  while (defs.length < 4) defs.push(DEFAULT_ROLES[defs.length] || 'Role');

  const source = asString(csv);
  if (!source.trim()) return defs.slice();

  const seen = Object.create(null);
  const roles = [];
  for (const part of source.split(',')) {
    const r = part.trim();
    if (!r) continue;
    const key = r.toLowerCase();
    if (seen[key]) continue;
    seen[key] = true;
    roles.push(r);
    if (roles.length >= 6) break;
  }

  for (let i = 0; roles.length < 4 && i < defs.length; i++) {
    const d = defs[i];
    if (!d) continue;
    const key = d.toLowerCase();
    if (seen[key]) continue;
    seen[key] = true;
    roles.push(d);
  }

  return roles;
}

// 8. Build the full plan.
function buildPlan(input) {
  const opts = isObj(input) ? input : {};
  const issue = isObj(opts.issue) ? opts.issue : {};
  const fields = isObj(issue.fields) ? issue.fields : {};

  const issueKey = asString(opts.issueKey) || asString(issue.key) || '';
  const projectKey = asString(opts.projectKey) || (issueKey.indexOf('-') > 0 ? issueKey.split('-')[0] : '');

  const summary = asString(fields.summary);
  const issueType = isObj(fields.issuetype) ? asString(fields.issuetype.name) : '';
  const priority = isObj(fields.priority) ? asString(fields.priority.name) : '';
  const status = isObj(fields.status) ? asString(fields.status.name) : '';
  const labels = asArray(fields.labels);
  const components = asArray(fields.components);
  const assigneeObj = isObj(fields.assignee) ? fields.assignee : null;
  const currentAssignee = assigneeObj ? (asString(assigneeObj.displayName) || null) : null;

  const descText = extractPlainTextFromADF(fields.description, 4000);
  const openBlockers = countOpenInwardBlockers(fields.issuelinks);

  const subtasks = asArray(fields.subtasks);

  const taskCategory = classifyTask(issueType, labels, summary);

  const complexity = scoreComplexity({
    descText,
    subtasksCount: subtasks.length,
    openBlockers,
    priorityName: priority,
    componentsCount: components.length
  });

  const goal = asString(opts.goalOverride).trim() || summary || 'Achieve the task goal.';

  // ---- Acceptance criteria ----
  const criteria = [];
  const seenAC = Object.create(null);
  function pushAC(text, source) {
    const t = asString(text).trim();
    if (!t) return;
    const key = t.toLowerCase();
    if (seenAC[key]) return;
    seenAC[key] = true;
    criteria.push({ text: t, source });
  }

  for (const c of extractCriteriaFromText(descText)) pushAC(c, 'ISSUE_DESCRIPTION');

  let stCount = 0;
  for (const st of subtasks) {
    if (stCount >= 5) break;
    if (!isObj(st)) continue;
    const stKey = asString(st.key);
    const stFields = isObj(st.fields) ? st.fields : {};
    const stSummary = asString(stFields.summary);
    if (!stKey && !stSummary) continue;
    pushAC('Subtask ' + stKey + ' completed: ' + stSummary, 'SUBTASK');
    stCount++;
  }

  if (criteria.length < 2) {
    for (const tpl of defaultAcceptanceTemplates(taskCategory)) {
      if (criteria.length >= 2) break;
      pushAC(tpl, 'TEMPLATE_DEFAULT');
    }
  }

  const trimmedCriteria = criteria.slice(0, 10).map((c, i) => ({
    id: 'AC-' + (i + 1),
    text: c.text,
    source: c.source
  }));

  // ---- Stages ----
  const roles = parseRolesCsv(opts.teamRolesCsv, DEFAULT_ROLES);

  const EXEC = {
    BUGFIX: {
      objective: 'Prepare and apply the code fix for the defect, then write regression coverage.',
      deliverable: 'Fix implemented on a branch plus a regression test that reproduces the original defect.'
    },
    INFRA_OPS: {
      objective: 'Prepare the rollout for ' + (summary || 'the change') + ' and define the rollback path.',
      deliverable: 'Executed rollout with verification and a documented, tested rollback procedure.'
    },
    RESEARCH_SPIKE: {
      objective: 'Run the spike and collect findings needed for a decision.',
      deliverable: 'Spike findings documented with evidence, trade-offs and a recommended next step.'
    },
    FEATURE: {
      objective: 'Implement the feature described by the plan.',
      deliverable: 'Feature implementation committed with tests covering the acceptance criteria.'
    },
    GENERAL: {
      objective: 'Implement the planned work to achieve the goal.',
      deliverable: 'Implementation committed and aligned with the acceptance criteria.'
    }
  };
  const exec = EXEC[taskCategory] || EXEC.GENERAL;

  const stages = [
    {
      id: 'S1_PLAN',
      order: 1,
      phase: 'PLAN',
      role: roles[0],
      objective: 'Clarify and decompose the goal for ' + issueKey + ': ' + goal,
      deliverable: 'A scoped plan with steps, risks and acceptance criteria mapping.',
      dependsOn: [],
      exitCriteria: ['Goal and scope are confirmed and mapped to acceptance criteria.']
    },
    {
      id: 'S2_REVIEW',
      order: 2,
      phase: 'REVIEW',
      role: roles[1],
      objective: 'Review the plan against the goal and identified risks.',
      deliverable: 'Approved plan or actionable review comments resolving open concerns.',
      dependsOn: ['S1_PLAN'],
      exitCriteria: ['Reviewer approves the plan or all blocking comments are resolved.']
    },
    {
      id: 'S3_EXECUTE',
      order: 3,
      phase: 'EXECUTE',
      role: roles[2],
      objective: exec.objective,
      deliverable: exec.deliverable,
      dependsOn: ['S2_REVIEW'],
      exitCriteria: ['Work is completed per the approved plan and its deliverable is available for verification.']
    },
    {
      id: 'S4_VERIFY',
      order: 4,
      phase: 'VERIFY',
      role: roles[3],
      objective: 'Verify the work against the acceptance criteria and confirm readiness.',
      deliverable: 'Verification report confirming acceptance criteria are met.',
      dependsOn: ['S3_EXECUTE'],
      exitCriteria: ['All acceptance criteria are verified as met or explicitly waived.']
    }
  ];

  const issueSnapshot = {
    issueKey: issueKey,
    projectKey: projectKey,
    summary: summary,
    issueType: issueType,
    priority: priority,
    status: status,
    currentAssignee: currentAssignee,
    updated: asString(fields.updated),
    existingSubtasksCount: subtasks.length,
    openBlockersCount: openBlockers
  };

  const nowVal = Number.isFinite(opts.now) ? opts.now : Date.now();

  return {
    planId: 'plan-' + issueKey + '-' + nowVal,
    issueSnapshot: issueSnapshot,
    taskCategory: taskCategory,
    complexity: complexity,
    stages: stages,
    acceptanceCriteria: trimmedCriteria,
    assigneeRecommendation: opts.assigneeRecommendation || null,
    assignmentApplied: false,
    persisted: false,
    nextStepHint: 'Run review-plan on ' + issueKey + ' before starting execution.'
  };
}

module.exports = {
  buildPlan,
  classifyTask,
  scoreComplexity,
  extractCriteriaFromText,
  extractPlainTextFromADF,
  countOpenInwardBlockers,
  parseRolesCsv,
  defaultAcceptanceTemplates
};
