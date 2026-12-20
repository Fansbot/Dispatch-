(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DispatchEvidenceCard = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /**
 * Dispatch Wow-2 证据链体检单 — 纯函数数据结构层（2026-12-12 设计稿先行实现）
 * 设计文档：~/workspace/ai-office/wow-brainstorm/evidence-redlight-design.md
 *
 * 定位：只做数据组装/渲染文本，零 I/O、零 Forge 依赖、不改任何现有 action 契约。
 * 输入是 acceptance-check 已产出的 checks/jiraStateSnapshot + 原始 issue + KVS record，
 * 输出 evidenceCard（可附加到 acceptance 结果的 evidenceCard 字段，向后兼容）：
 *   - 每条结论：ruleId / status / icon(✓✗⚠) / evidence[]（子任务/字段/评论/KVS 来源标注）
 *   - replay：判定回放三元组 { ruleId, inputs, conclusion }，只回放真实输入字段，
 *     不是 Agent 讨论记录，不编造推理过程。
 *   - snapshot：KVS 时间戳快照（capturedAt / kvsRevision / kvsUpdatedAt / stage + Jira 状态）
 *   - timeline：审计时间线最小版（plan/review/acceptance，仅用真实 id 内嵌时间戳，
 *     无时间戳的事件 at=null 并标注 timeSource:'unknown'，绝不伪造时间）
 *
 * 铁律（与 acceptance-check / panelState 一致）：MC-* 人工项永远 NEEDS_HUMAN_VERIFY，
 * 即使上游误传 PASS 也在此强制纠正，并标 correctedFrom:'PASS' 留痕。
 */

const EVIDENCE_CARD_SCHEMA = 'evidence-card/1.0';
const MAX_EVIDENCE_ITEMS_PER_CHECK = 8;
// replay 回放数组上限：与每条结论的证据条目上限对齐（同为 8 条）。
// 截断时附加 *Total/*Truncated 如实标注；未截断时逐字段与旧输出一致（demo seed 不漂移）。
const MAX_REPLAY_ITEMS_PER_CHECK = 8;
const MAX_TEXT_LEN = 240;

const STATUS_ICON = Object.freeze({
  PASS: '✓',
  FAIL: '✗',
  NEEDS_HUMAN_VERIFY: '⚠',
});

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function clip(text, max = MAX_TEXT_LEN) {
  const s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function isManualCheck(check) {
  if (!isObj(check)) return false;
  if (check.kind === 'MANUAL_CRITERION') return true;
  return typeof check.id === 'string' && /^MC-\d+$/i.test(check.id.trim());
}

/** 安全状态：MC 强制 NEEDS_HUMAN_VERIFY；未知状态同样降级，绝不漂绿。 */
function safeStatus(check) {
  if (isManualCheck(check)) return 'NEEDS_HUMAN_VERIFY';
  const s = isObj(check) && typeof check.status === 'string' ? check.status.toUpperCase() : '';
  return Object.prototype.hasOwnProperty.call(STATUS_ICON, s) ? s : 'NEEDS_HUMAN_VERIFY';
}

function fieldsOf(issue) {
  return isObj(issue) && isObj(issue.fields) ? issue.fields : {};
}

/** 从真实 issue/KVS 抽取每条规则的回放输入字段（只抽判定实际用到的字段）。 */
function replayInputsFor(ruleId, { issue, kvsRecord, check }) {
  const f = fieldsOf(issue);
  const snap = {};
  switch (ruleId) {
    case 'G1_ASSIGNEE': {
      const a = isObj(f.assignee) ? f.assignee : null;
      snap.assignee = a ? a.displayName || a.accountId || 'Assigned user' : null;
      break;
    }
    case 'G2_SUBTASKS': {
      const subs = Array.isArray(f.subtasks) ? f.subtasks : [];
      snap.subtasks = subs.slice(0, MAX_REPLAY_ITEMS_PER_CHECK).map((s) => ({
        key: clip(s && s.key) || null,
        statusCategory: clip(
          s && s.fields && s.fields.status && s.fields.status.statusCategory &&
          s.fields.status.statusCategory.key
        ) || null,
      }));
      // 截断如实标注总数：不静默丢弃、不编造被截掉的条目。
      if (subs.length > MAX_REPLAY_ITEMS_PER_CHECK) {
        snap.subtasksTotal = subs.length;
        snap.subtasksTruncated = true;
      }
      break;
    }
    case 'G3_BLOCKERS': {
      const links = Array.isArray(f.issuelinks) ? f.issuelinks : [];
      const blockers = links
        .filter((l) => isObj(l) && isObj(l.inwardIssue) &&
          typeof (l.type && l.type.inward) === 'string' &&
          l.type.inward.toLowerCase().includes('blocked by'));
      snap.inwardBlockers = blockers.slice(0, MAX_REPLAY_ITEMS_PER_CHECK).map((l) => ({
        key: clip(l.inwardIssue.key) || null,
        statusCategory: clip(
          l.inwardIssue.fields && l.inwardIssue.fields.status &&
          l.inwardIssue.fields.status.statusCategory &&
          l.inwardIssue.fields.status.statusCategory.key
        ) || null,
      }));
      if (blockers.length > MAX_REPLAY_ITEMS_PER_CHECK) {
        snap.inwardBlockersTotal = blockers.length;
        snap.inwardBlockersTruncated = true;
      }
      break;
    }
    case 'G4_REVIEW_GATE': {
      const reviews = isObj(kvsRecord) && Array.isArray(kvsRecord.reviews) ? kvsRecord.reviews : [];
      const latest = reviews.length ? reviews[reviews.length - 1] : null;
      snap.latestReview = latest
        ? { reviewId: latest.reviewId || null, verdict: latest.verdict || null }
        : null;
      break;
    }
    case 'G5_EVIDENCE': {
      snap.status = (isObj(f.status) && f.status.name) || null;
      snap.statusCategory =
        (isObj(f.status) && isObj(f.status.statusCategory) && f.status.statusCategory.key) || null;
      const comments = isObj(f.comment) && Array.isArray(f.comment.comments) ? f.comment.comments : [];
      snap.recentCommentCount = Math.min(comments.length, 10);
      snap.issueUpdated = typeof f.updated === 'string' ? f.updated : null;
      break;
    }
    default: {
      // MC-* 与未知规则：回放输入就是条款原文，不虚构核验过程。
      snap.criterion = clip(isObj(check) ? check.title : '', MAX_TEXT_LEN) || null;
    }
  }
  return snap;
}

/** 每条结论的证据条目：来源标注 source ∈ subtask|field|comment|kvs|review|gate。 */
function evidenceItemsFor(ruleId, { issue, kvsRecord, check }) {
  const f = fieldsOf(issue);
  const items = [];
  const push = (source, label, value) => {
    if (items.length < MAX_EVIDENCE_ITEMS_PER_CHECK) {
      items.push({ source, label: clip(label), value: clip(value) });
    }
  };

  if (ruleId === 'G2_SUBTASKS') {
    const subs = Array.isArray(f.subtasks) ? f.subtasks : [];
    if (subs.length === 0) push('subtask', 'subtasks', 'none attached');
    for (const s of subs) {
      const cat = (s && s.fields && s.fields.status && s.fields.status.statusCategory &&
        s.fields.status.statusCategory.key) || 'unknown';
      const name = (s && s.fields && s.fields.status && s.fields.status.name) || cat;
      push('subtask', (s && s.key) || 'subtask', `${name} (${cat})`);
    }
  } else if (ruleId === 'G1_ASSIGNEE') {
    const a = isObj(f.assignee) ? f.assignee : null;
    push('field', 'assignee', a ? a.displayName || a.accountId || 'Assigned user' : '(unassigned)');
  } else if (ruleId === 'G3_BLOCKERS') {
    const links = Array.isArray(f.issuelinks) ? f.issuelinks : [];
    const blockers = links.filter((l) => isObj(l) && isObj(l.inwardIssue) &&
      typeof (l.type && l.type.inward) === 'string' &&
      l.type.inward.toLowerCase().includes('blocked by'));
    if (blockers.length === 0) push('field', 'issuelinks', '0 inward blockers');
    for (const l of blockers) {
      const cat = (l.inwardIssue.fields && l.inwardIssue.fields.status &&
        l.inwardIssue.fields.status.statusCategory &&
        l.inwardIssue.fields.status.statusCategory.key) || 'unknown';
      push('field', l.inwardIssue.key || 'blocker', `blocked-by, statusCategory=${cat}`);
    }
  } else if (ruleId === 'G4_REVIEW_GATE') {
    const reviews = isObj(kvsRecord) && Array.isArray(kvsRecord.reviews) ? kvsRecord.reviews : [];
    const latest = reviews.length ? reviews[reviews.length - 1] : null;
    push('review', 'latestReview',
      latest ? `${latest.reviewId || 'unknown'} verdict=${latest.verdict || 'unknown'}` : 'no review record in KVS');
  } else if (ruleId === 'G5_EVIDENCE') {
    push('field', 'status', `${(isObj(f.status) && f.status.name) || 'Unknown'} ` +
      `(${(isObj(f.status) && isObj(f.status.statusCategory) && f.status.statusCategory.key) || 'unknown'})`);
    const comments = isObj(f.comment) && Array.isArray(f.comment.comments) ? f.comment.comments : [];
    push('comment', 'recentComments', `${Math.min(comments.length, 10)} scanned for PR/URL/test signal`);
    if (typeof f.updated === 'string') push('field', 'updated', f.updated);
  }

  // 判定原文证据永远保留（gate 自述），与结构化证据并列可核对。
  if (isObj(check) && typeof check.evidence === 'string' && check.evidence) {
    push('gate', 'gateEvidence', check.evidence);
  }
  if (items.length === 0) push('gate', 'gateEvidence', '(no evidence recorded)');
  return items;
}

/** plan-/rev-/acc-<KEY>-<epochMs> 形式的 id 内嵌真实时间戳；解析失败返回 null。 */
function timestampFromId(id) {
  if (typeof id !== 'string') return null;
  const m = id.match(/-(\d{12,})$/);
  if (!m) return null;
  const ms = Number(m[1]);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * 审计时间线最小版：仅 plan / reviews(FIFO≤5) / acceptance 三类真实事件。
 * 时间来源优先级：事件自带 executedAt/createdAt > id 内嵌 epoch > null(unknown)。
 */
function buildAuditTimeline(kvsRecord, currentAcceptance) {
  const events = [];
  const rec = isObj(kvsRecord) ? kvsRecord : {};
  const add = (type, id, summary, at, timeSource) => {
    events.push({ type, id: id || null, summary: clip(summary), at: at || null, timeSource });
  };

  if (isObj(rec.plan)) {
    const at = rec.plan.executedAt || rec.plan.createdAt || timestampFromId(rec.plan.planId);
    add('PLAN', rec.plan.planId, `Plan recorded (${rec.plan.planId || 'no id'})`,
      at, at ? (rec.plan.executedAt || rec.plan.createdAt ? 'record' : 'id-embedded') : 'unknown');
  }
  const reviews = Array.isArray(rec.reviews) ? rec.reviews : [];
  for (const r of reviews) {
    if (!isObj(r)) continue;
    const at = r.executedAt || timestampFromId(r.reviewId);
    add('REVIEW', r.reviewId, `Review verdict=${r.verdict || 'unknown'}`,
      at, at ? (r.executedAt ? 'record' : 'id-embedded') : 'unknown');
  }
  const acc = isObj(currentAcceptance) ? currentAcceptance
    : (isObj(rec.acceptance) ? rec.acceptance : null);
  if (acc) {
    const at = acc.executedAt || timestampFromId(acc.checkId);
    add('ACCEPTANCE', acc.checkId, `Acceptance decision=${acc.decision || 'unknown'}`,
      at, at ? (acc.executedAt ? 'record' : 'id-embedded') : 'unknown');
  }
  // 有时间的按时间升序在前；无时间的保持原相对序排后（不编造先后）。
  return events
    .map((e, i) => ({ e, i }))
    .sort((a, b) => {
      if (a.e.at && b.e.at) return a.e.at < b.e.at ? -1 : a.e.at > b.e.at ? 1 : a.i - b.i;
      if (a.e.at) return -1;
      if (b.e.at) return 1;
      return a.i - b.i;
    })
    .map(({ e }) => e);
}

/**
 * 组装证据卡。所有入参可选、畸形入参降级为空结构，绝不抛错（Panel 渲染路径安全）。
 * @param {object} input { issueKey, checkId, executedAt, decision, automatedPassRate,
 *   checks, jiraStateSnapshot, issue, kvsRecord }
 */
function buildEvidenceCard(input) {
  const inp = isObj(input) ? input : {};
  const issue = isObj(inp.issue) ? inp.issue : null;
  const kvsRecord = isObj(inp.kvsRecord) ? inp.kvsRecord : null;
  const checks = Array.isArray(inp.checks) ? inp.checks : [];
  // 时间来源必须如实标注：executedAt 真值 > id 内嵌 > unknown，绝不把 id 内嵌伪装成执行时间。
  const executedAt = typeof inp.executedAt === 'string' && inp.executedAt ? inp.executedAt : null;
  const idEmbeddedAt = timestampFromId(inp.checkId);
  const capturedAt = executedAt || idEmbeddedAt;
  const timeSource = executedAt ? 'acceptance-executed-at'
    : (idEmbeddedAt ? 'id-embedded' : 'unknown');

  const rows = checks.map((check) => {
    const ruleId = isObj(check) && typeof check.id === 'string' ? check.id : 'UNKNOWN';
    const status = safeStatus(check);
    const rawStatus = isObj(check) && typeof check.status === 'string'
      ? check.status.toUpperCase() : null;
    const row = {
      ruleId,
      title: clip(isObj(check) ? check.title : ''),
      kind: isManualCheck(check) ? 'MANUAL_CRITERION' : 'AUTOMATED_GATE',
      status,
      icon: STATUS_ICON[status],
      evidence: evidenceItemsFor(ruleId, { issue, kvsRecord, check }),
      replay: {
        ruleId,
        inputs: replayInputsFor(ruleId, { issue, kvsRecord, check }),
        conclusion: status,
      },
    };
    if (rawStatus && rawStatus !== status) row.correctedFrom = rawStatus;
    return row;
  });

  const snap = isObj(inp.jiraStateSnapshot) ? inp.jiraStateSnapshot : {};
  const f = fieldsOf(issue);
  return {
    schema: EVIDENCE_CARD_SCHEMA,
    issueKey: typeof inp.issueKey === 'string' ? inp.issueKey : null,
    checkId: typeof inp.checkId === 'string' ? inp.checkId : null,
    decision: typeof inp.decision === 'string' ? inp.decision : null,
    automatedPassRate: Number.isFinite(inp.automatedPassRate) ? inp.automatedPassRate : null,
    counts: {
      pass: rows.filter((r) => r.status === 'PASS').length,
      fail: rows.filter((r) => r.status === 'FAIL').length,
      needsHumanVerify: rows.filter((r) => r.status === 'NEEDS_HUMAN_VERIFY').length,
    },
    rows,
    snapshot: {
      capturedAt: capturedAt || null,
      timeSource,
      kvs: kvsRecord
        ? {
            revision: Number.isFinite(kvsRecord.revision) ? kvsRecord.revision : null,
            updatedAt: typeof kvsRecord.updatedAt === 'string' ? kvsRecord.updatedAt : null,
            stage: typeof kvsRecord.stage === 'string' ? kvsRecord.stage : null,
          }
        : null,
      jira: {
        status: snap.status || (isObj(f.status) && f.status.name) || null,
        statusCategory: snap.statusCategory ||
          (isObj(f.status) && isObj(f.status.statusCategory) && f.status.statusCategory.key) || null,
        assignee: snap.assignee !== undefined ? snap.assignee : null,
        subtasksDone: Number.isFinite(snap.subtasksDone) ? snap.subtasksDone : null,
        subtasksTotal: Number.isFinite(snap.subtasksTotal) ? snap.subtasksTotal : null,
        openBlockers: Number.isFinite(snap.openBlockers) ? snap.openBlockers : null,
        latestReviewVerdict: snap.latestReviewVerdict !== undefined ? snap.latestReviewVerdict : null,
        issueUpdated: typeof f.updated === 'string' ? f.updated : null,
      },
    },
    timeline: buildAuditTimeline(kvsRecord, {
      checkId: inp.checkId, decision: inp.decision, executedAt,
    }),
  };
}

/** 一键复制文本（Markdown）：与 Panel 展示同源，含快照时间与回放三元组。
 *  畸形/残缺 card 一律降级为空结构，绝不抛错；MC-* 即使上游误传 PASS/✓ 也强制 ⚠。 */
function renderEvidenceCardMarkdown(card) {
  const c = isObj(card) ? card : {};
  const counts = isObj(c.counts) ? c.counts : {};
  const num = (v) => Number.isFinite(v) ? v : 0;
  const issueKey = typeof c.issueKey === 'string' ? c.issueKey : '';
  const decision = typeof c.decision === 'string' ? c.decision : '';
  const lines = [
    `### Dispatch Evidence Card: ${issueKey || '(unknown issue)'}`,
    `Decision: ${decision || 'unknown'} | ✓ ${num(counts.pass)} · ✗ ${num(counts.fail)} · ⚠ ${num(counts.needsHumanVerify)}` +
      (Number.isFinite(c.automatedPassRate) ? ` | Automated pass rate: ${Math.round(c.automatedPassRate * 100)}%` : ''),
  ];
  const snapshot = isObj(c.snapshot) ? c.snapshot : {};
  const kvs = isObj(snapshot.kvs) ? snapshot.kvs : null;
  const capturedAt = typeof snapshot.capturedAt === 'string' && snapshot.capturedAt
    ? snapshot.capturedAt : '(time unknown)';
  lines.push(
    `Snapshot: ${capturedAt}` +
      (kvs ? ` | based on KVS rev ${kvs.revision == null ? '?' : kvs.revision}` +
        ` updated ${kvs.updatedAt || '?'}` : ' | KVS: no record'),
    ''
  );

  const rows = Array.isArray(c.rows) ? c.rows : [];
  for (const raw of rows) {
    const row = isObj(raw) ? raw : {};
    const ruleId = typeof row.ruleId === 'string' ? row.ruleId : 'UNKNOWN';
    const manual = row.kind === 'MANUAL_CRITERION' || /^MC-\d+$/i.test(ruleId.trim());
    const rawStatus = typeof row.status === 'string' ? row.status.toUpperCase() : null;
    // 人工项强制 NEEDS_HUMAN_VERIFY；未知状态同样降级，渲染层绝不漂绿。
    const status = manual || !rawStatus || !Object.prototype.hasOwnProperty.call(STATUS_ICON, rawStatus)
      ? 'NEEDS_HUMAN_VERIFY' : rawStatus;
    const icon = STATUS_ICON[status];
    let note = '';
    if (manual && rawStatus && rawStatus !== status) {
      note = ` (corrected from ${rawStatus}: manual criteria never auto-PASS)`;
    } else if (row.correctedFrom) {
      note = ` (corrected from ${row.correctedFrom}: manual criteria never auto-PASS)`;
    }
    const title = typeof row.title === 'string' ? row.title : '';
    lines.push(`- ${icon} **${ruleId}** ${title} — ${status}${note}`);

    const evidence = Array.isArray(row.evidence) ? row.evidence : [];
    for (const rawEv of evidence) {
      const ev = isObj(rawEv) ? rawEv : {};
      lines.push(`  - [${ev.source || '?'}] ${ev.label || '?'}: ${ev.value == null ? '' : ev.value}`);
    }
    if (isObj(row.replay)) {
      const replay = row.replay;
      const rid = typeof replay.ruleId === 'string' ? replay.ruleId : ruleId;
      const inputs = replay.inputs === undefined ? {} : replay.inputs;
      const conclusion = typeof replay.conclusion === 'string' ? replay.conclusion : status;
      lines.push(`  - replay: rule=${rid} inputs=${JSON.stringify(inputs)} → ${conclusion}`);
    }
  }

  const timeline = Array.isArray(c.timeline) ? c.timeline : [];
  if (timeline.length) {
    lines.push('', 'Audit timeline:');
    for (const rawE of timeline) {
      const e = isObj(rawE) ? rawE : {};
      lines.push(`- ${e.at || '(time unknown)'} ${e.type || 'EVENT'}: ${e.summary || ''}`);
    }
  }
  return lines.join('\n');
}

  return {
    EVIDENCE_CARD_SCHEMA,
    STATUS_ICON,
    buildEvidenceCard,
    buildAuditTimeline,
    renderEvidenceCardMarkdown,
    timestampFromId,
    safeStatus,
  };
});
