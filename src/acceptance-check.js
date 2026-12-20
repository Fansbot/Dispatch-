'use strict';

/**
 * =============================================================================
 * Dispatch — Action 4 缺口骨架：`acceptance-check`（终审验收核对与放行判定）
 * =============================================================================
 * 对应蓝图章节：
 *   ~/workspace/ai-office/quota-burn/01-codegeist-blueprint.md
 *     - §1.2  modules.action[acceptance-check]（handler: actions.acceptanceCheck, actionVerb: UPDATE）
 *     - §2.0  统一包络 Envelope、KVS 状态机、ADF 文本提取
 *     - §2.4  Action 4: acceptance-check 完整输入/输出 Schema、G1–G5 自动化门禁、MC-* 诚实铁律与降级表
 *     - §4.2  状态机跃迁（ACCEPTED / PENDING_SIGNOFF / REWORK_REQUIRED）
 *     - §5.3  单元测试矩阵 T-U10 / T-U11 / T-U12
 *
 * 核心铁律（不可违背）：
 *   凡无法仅凭 Jira 结构化字段客观证明的条款（所有 plan/custom acceptanceCriteria 即 MC-*，
 *   以及无历史 review、最新 review 为 REVISE、非 To Do 但缺证据信号的场景），
 *   一律诚实标为 `NEEDS_HUMAN_VERIFY`，绝不自动漂绿为 `PASS`！
 *
 * 缺口定位（为什么需要本骨架）：
 *   1. ~/workspace/ai-office/dispatch/src/actions.js 中的 `acceptanceCheck` 目前仍是 D2 NOT_IMPLEMENTED 空壳；
 *   2. 旁路草稿 ~/workspace/ai-office/dispatch-d5d6/src/acceptance-check.js 存在严重契约与铁律偏离：
 *      - 输出 verdict=READY/NOT_READY（蓝图要求 decision=PASS/CONDITIONAL_PASS/FAIL）；
 *      - 缺失 checkId / issueKey / automatedPassRate / jiraStateSnapshot / blockingFailures /
 *        commentPosted / suggestedCommentMarkdown / persisted / nextStepHint；
 *      - 完全遗漏 MC-* 手动验收清单；
 *      - G4 将 REVISE 判为 PASS（违背蓝图 NEEDS_HUMAN_VERIFY），且期待 review=PASS 而非 APPROVE；
 *      - G5 将非 To Do 但无证据判为 PASS（违背蓝图 NEEDS_HUMAN_VERIFY）；
 *      - 缺少 Jira 拉取、ADF 评论写回与 403 降级、KVS 状态机更新。
 *   本文件严格按蓝图 §2.4 补齐完整可运行骨架，可直接作为 D5 合入基线。
 *
 * 待核查 API 清单（查什么、去哪查）：
 *   - [待核查-C1] Rovo Chat / MCP / Panel context 中 issueKey 的精确字段路径
 *       查什么：context.extension.issue.key 路径稳定性
 *       去哪查：D1/D2 Demo Site 实测脱敏打印 Object.keys(context)
 *   - [待核查-S2] `api.asUser().requestJira` 对只读 `GET .../issue/{issueKey}` 的授权（本构建无写回）
 *       查什么：三端（Rovo Chat / 外部 MCP / Issue Panel）下只读 `read:jira-work` 的授权表现（本构建无写回）
 *       去哪查：Forge Docs > Product fetch API (`asUser`) + Demo Site 三端实测
 *   - [待核查-ADF1] `POST /rest/api/3/issue/{issueKey}/comment` 的请求体 `{ body: adfDoc }` 格式校验
 *       查什么：Jira Cloud REST API v3 是否接受 `markdownLinesToSimpleADF` 生成的最小 ADF v1 文档
 *       去哪查：Jira Cloud REST API v3 Docs > Add comment + D5 Demo Site 实测
 *   - [待核查-K1] `@forge/kvs` 写入 `rec.acceptance` 后的记录体积是否安全（目标 < 30 KB）
 *       查什么：单条记录 JSON 体积与配额上限
 *       去哪查：Forge Docs > Storage / KVS Quotas + `dispatch/src/kvsStore.js#softTruncate`
 * =============================================================================
 */

const {
  AppError,
  kvsKeyFor,
  newEmptyRecord,
  envelopeOk,
  envelopeError,
  resolveIssueKey,
  extractPlainTextFromADF,
  listOpenInwardBlockers,
  markdownLinesToSimpleADF,
  parseCsvList,
  dedupeStrings,
  defaultUnwiredJiraRequest,
  defaultUnwiredKvs,
} = require('./_shared.js');
const { buildEvidenceCard } = require('./evidenceCard.js');
const { makeKvsStore } = require('./kvsStore.js');

const ACTION_NAME = 'acceptance-check';
const MAX_CHECKLIST_CSV_LEN = 2000;
const MAX_EXTRA_CHECKLIST_ITEMS = 10;
const MAX_MANUAL_CRITERIA = 12;

const EVIDENCE_SIGNAL_RE = /(https?:\/\/|PR\s*#?\d+|commit|tested|verified|passed|截图|验收)/i;

// -----------------------------------------------------------------------------
// 1. 入参校验（对齐蓝图 §2.4 Input JSON Schema）
// -----------------------------------------------------------------------------
function validateAcceptanceInput(payload, context) {
  if (payload !== undefined && (payload === null || typeof payload !== 'object' || Array.isArray(payload))) {
    throw new AppError('INVALID_INPUT', 'payload must be a JSON object.', false, 'Pass an object payload.');
  }
  const p = payload || {};

  const issueKey = resolveIssueKey(p, context);
  const projectKey = issueKey.split('-')[0];

  if (p.checklistCsv !== undefined) {
    if (typeof p.checklistCsv !== 'string') {
      throw new AppError('INVALID_INPUT', 'checklistCsv must be a string.', false, 'Pass comma-separated checklist items.');
    }
    if (p.checklistCsv.length > MAX_CHECKLIST_CSV_LEN) {
      throw new AppError(
        'INVALID_INPUT',
        `checklistCsv exceeds ${MAX_CHECKLIST_CSV_LEN} chars.`,
        false,
        'Shorten checklistCsv to <= 2000 characters.'
      );
    }
  }

  for (const boolField of ['requireAllSubtasksDone', 'persist']) {
    if (p[boolField] !== undefined && typeof p[boolField] !== 'boolean') {
      throw new AppError('INVALID_INPUT', `${boolField} must be a boolean.`, false, `Pass true or false for ${boolField}.`);
    }
  }

  return {
    issueKey,
    projectKey,
    extraChecklist: parseCsvList(p.checklistCsv || '', MAX_EXTRA_CHECKLIST_ITEMS),
    requireAllSubtasksDone: p.requireAllSubtasksDone !== undefined ? p.requireAllSubtasksDone : true,
    persist: p.persist !== undefined ? p.persist : true,
  };
}

// -----------------------------------------------------------------------------
// 2. 确定性门禁评估 + Markdown 摘要渲染（蓝图 §2.4）
// -----------------------------------------------------------------------------
function renderCompactAcceptanceMarkdown(issueKey, decision, automatedPassRate, blockingFailures, needsHumanCount) {
  const pct = Math.round(automatedPassRate * 100);
  const lines = [
    `### Dispatch Acceptance Check: ${issueKey}`,
    `Decision: ${decision} | Automated Gates Pass Rate: ${pct}% (${automatedPassRate})`,
  ];
  if (blockingFailures.length > 0) {
    lines.push(`Blocking Failures (${blockingFailures.length}):`);
    for (const f of blockingFailures) {
      lines.push(`- ${f}`);
    }
  } else {
    lines.push('Blocking Failures: 0');
  }
  lines.push(`Items Requiring Human Verification: ${needsHumanCount}`);
  if (decision === 'CONDITIONAL_PASS') {
    lines.push('Action Required: Human owner must verify all NEEDS_HUMAN_VERIFY criteria before closing.');
  } else if (decision === 'FAIL') {
    lines.push('Action Required: Resolve blocking failures and re-run acceptance-check.');
  } else {
    lines.push('Status: Ready to close.');
  }
  return lines.join('\n');
}

function evaluateAcceptanceGates({ issue, kvsRecord, extraChecklist, requireAllSubtasksDone }) {
  const fields = issue && issue.fields && typeof issue.fields === 'object' ? issue.fields : {};

  const subtasks = Array.isArray(fields.subtasks) ? fields.subtasks : [];
  const subtasksDone = subtasks.filter((s) => {
    const cat = s && s.fields && s.fields.status && s.fields.status.statusCategory && s.fields.status.statusCategory.key;
    return typeof cat === 'string' && cat.toLowerCase() === 'done';
  }).length;

  const openBlockers = listOpenInwardBlockers(fields.issuelinks);
  const reviews = Array.isArray(kvsRecord && kvsRecord.reviews) ? kvsRecord.reviews : [];
  const latestReview = reviews.length > 0 ? reviews[reviews.length - 1] : null;

  const rawComments =
    fields.comment && Array.isArray(fields.comment.comments) ? fields.comment.comments.slice(-10) : [];
  const commentsText = rawComments.map((c) => extractPlainTextFromADF(c && c.body, 500)).join('\n');
  const descText = extractPlainTextFromADF(fields.description, 2000);

  const checks = [];

  // G1: 有明确责任人
  const assignee = fields.assignee && typeof fields.assignee === 'object' ? fields.assignee : null;
  const assigneeName = assignee ? assignee.displayName || assignee.accountId || 'Assigned user' : null;
  checks.push({
    id: 'G1_ASSIGNEE',
    title: 'Issue has an assigned owner',
    kind: 'AUTOMATED_GATE',
    status: assignee ? 'PASS' : 'FAIL',
    evidence: assignee ? `Assignee: ${assigneeName}` : 'Issue is unassigned.',
  });

  // G2: 子任务完成率
  let g2Status;
  let g2Ev;
  if (subtasks.length === 0) {
    g2Status = 'PASS';
    g2Ev = 'No subtasks attached.';
  } else if (subtasksDone === subtasks.length) {
    g2Status = 'PASS';
    g2Ev = `All ${subtasksDone}/${subtasks.length} subtasks are Done.`;
  } else {
    g2Status = requireAllSubtasksDone ? 'FAIL' : 'NEEDS_HUMAN_VERIFY';
    g2Ev = `${subtasksDone}/${subtasks.length} subtasks Done (requireAllSubtasksDone=${requireAllSubtasksDone}).`;
  }
  checks.push({
    id: 'G2_SUBTASKS',
    title: 'Subtasks completion gate',
    kind: 'AUTOMATED_GATE',
    status: g2Status,
    evidence: g2Ev,
  });

  // G3: 无未解除的阻塞链接
  checks.push({
    id: 'G3_BLOCKERS',
    title: 'No unresolved inward blockers',
    kind: 'AUTOMATED_GATE',
    status: openBlockers.length === 0 ? 'PASS' : 'FAIL',
    evidence: openBlockers.length === 0 ? '0 open blockers.' : `Open blockers: ${openBlockers.join(', ')}`,
  });

  // G4: 异议评审门禁（最新 review 不得为 BLOCK；REVISE 或缺失绝不漂绿为 PASS）
  let g4Status;
  let g4Ev;
  if (!latestReview) {
    g4Status = 'NEEDS_HUMAN_VERIFY';
    g4Ev = 'No prior review-plan record in KVS.';
  } else if (latestReview.verdict === 'BLOCK') {
    const p0Count = latestReview.summaryCounts && Number.isFinite(latestReview.summaryCounts.P0)
      ? latestReview.summaryCounts.P0
      : '?';
    g4Status = 'FAIL';
    g4Ev = `Latest review (${latestReview.reviewId || 'unknown'}) returned BLOCK (P0=${p0Count}).`;
  } else if (latestReview.verdict === 'REVISE') {
    g4Status = 'NEEDS_HUMAN_VERIFY';
    g4Ev = `Latest review (${latestReview.reviewId || 'unknown'}) returned REVISE; confirm revisions applied.`;
  } else if (latestReview.verdict === 'APPROVE') {
    g4Status = 'PASS';
    g4Ev = `Latest review (${latestReview.reviewId || 'unknown'}) verdict=APPROVE.`;
  } else {
    g4Status = 'NEEDS_HUMAN_VERIFY';
    g4Ev = `Latest review has unrecognized verdict (${String(latestReview.verdict)}).`;
  }
  checks.push({
    id: 'G4_REVIEW_GATE',
    title: 'Dispatch objection-review gate',
    kind: 'AUTOMATED_GATE',
    status: g4Status,
    evidence: g4Ev,
  });

  // G5: 交付证据存在性（To Do 必 FAIL；非 To Do 且有 PR/URL/测试信号才 PASS；否则 NEEDS_HUMAN_VERIFY）
  const statusName = (fields.status && fields.status.name) || 'Unknown';
  const statusCat =
    fields.status && fields.status.statusCategory && typeof fields.status.statusCategory.key === 'string'
      ? fields.status.statusCategory.key.toLowerCase()
      : 'unknown';
  const hasEvidenceSignal = EVIDENCE_SIGNAL_RE.test(`${commentsText}\n${descText}`);

  let g5Status;
  let g5Ev;
  if (statusCat === 'new') {
    g5Status = 'FAIL';
    g5Ev = `Issue is still in To Do category (status=${statusName}).`;
  } else if (hasEvidenceSignal) {
    g5Status = 'PASS';
    g5Ev = `Status category=${statusCat}; delivery/verification signal found in issue text/comments.`;
  } else {
    g5Status = 'NEEDS_HUMAN_VERIFY';
    g5Ev = `Status category=${statusCat}, but no explicit PR/URL/test evidence detected in recent comments.`;
  }
  checks.push({
    id: 'G5_EVIDENCE',
    title: 'Delivery & verification evidence signal',
    kind: 'AUTOMATED_GATE',
    status: g5Status,
    evidence: g5Ev,
  });

  // Step 4: 合并方案验收条款与自定义清单（核心铁律：一律 NEEDS_HUMAN_VERIFY，绝不自动 PASS）
  const planAcTexts =
    kvsRecord && kvsRecord.plan && Array.isArray(kvsRecord.plan.acceptanceCriteria)
      ? kvsRecord.plan.acceptanceCriteria.map((a) => (typeof a === 'string' ? a : a && a.text))
      : [];
  const manualTexts = dedupeStrings(planAcTexts.concat(extraChecklist || []), MAX_MANUAL_CRITERIA);

  manualTexts.forEach((text, idx) => {
    checks.push({
      id: `MC-${idx + 1}`,
      title: text,
      kind: 'MANUAL_CRITERION',
      status: 'NEEDS_HUMAN_VERIFY',
      evidence: 'Requires human or agent cross-check against actual deliverable/PR/demo.',
    });
  });

  // Step 5: 确定性放行决策
  const autoGates = checks.filter((c) => c.kind === 'AUTOMATED_GATE');
  const autoPassCount = autoGates.filter((c) => c.status === 'PASS').length;
  const automatedPassRate = Math.round((autoPassCount / autoGates.length) * 100) / 100;
  const blockingFailures = checks
    .filter((c) => c.status === 'FAIL')
    .map((c) => `${c.id}: ${c.evidence}`);
  const needsHumanCount = checks.filter((c) => c.status === 'NEEDS_HUMAN_VERIFY').length;

  const decision =
    blockingFailures.length > 0
      ? 'FAIL'
      : needsHumanCount > 0
        ? 'CONDITIONAL_PASS'
        : 'PASS';

  return {
    decision,
    automatedPassRate,
    jiraStateSnapshot: {
      status: statusName,
      statusCategory: statusCat,
      assignee: assigneeName,
      subtasksDone,
      subtasksTotal: subtasks.length,
      openBlockers: openBlockers.length,
      latestReviewVerdict: (latestReview && latestReview.verdict) || null,
    },
    checks,
    blockingFailures,
    needsHumanCount,
  };
}

// -----------------------------------------------------------------------------
// 3. Action Handler 主流程（蓝图 §2.4）
// -----------------------------------------------------------------------------
/**
 * Forge Action Handler: `acceptance-check`
 * @param {object} payload - 来自 Rovo Agent / Rovo MCP / Panel Resolver 的扁平入参
 * @param {object} context - Forge Invocation Context（[待核查-C1]）
 * @param {object} [deps]  - 测试/集成依赖注入 `{ jiraRequest, kvs, now }`
 */
async function acceptanceCheck(payload, context, deps = {}) {
  const nowFn = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const startedAt = nowFn();
  const jiraRequest = deps.jiraRequest || defaultUnwiredJiraRequest();
  // 三个写动作统一走 kvsStore（旧单测只注入 raw kvs 时内部包装兼容）。
  const kvsStore = deps.kvsStore || makeKvsStore({ kvs: deps.kvs || defaultUnwiredKvs() });
  const expectedRevision = payload && payload.expectedRevision;

  const warnings = [];
  let degraded = false;

  // Step 1: 入参校验
  let parsedInput;
  try {
    parsedInput = validateAcceptanceInput(payload, context);
  } catch (err) {
    return envelopeError(ACTION_NAME, err, { startedAt });
  }

  const { issueKey, projectKey, extraChecklist, requireAllSubtasksDone, persist } = parsedInput;
  const kvsKey = kvsKeyFor(issueKey);

  // Step 2: 拉取实时 Jira Issue（404 / 403 立即终止，绝不提权 asApp()）
  let issue;
  try {
    const fields = 'summary,description,status,assignee,subtasks,issuelinks,comment,resolution,updated';
    // TODO([待核查-S2] / P0-ROUTE): 真实 Forge 调用须走分段 route`/rest/api/3/issue/${issueKey}?fields=${fields}` + asUser()
    issue = await jiraRequest(`/rest/api/3/issue/${issueKey}?fields=${fields}`, {
      method: 'GET',
      deadlineMs: startedAt + 6000,
    });
  } catch (err) {
    return envelopeError(ACTION_NAME, err, { issueKey, projectKey, kvsKey, startedAt });
  }

  // 读取 KVS 历史（失败仅降级，继续跑实时 G1-G5）
  let kvsRecord = null;
  try {
    kvsRecord = await kvsStore.getRecord(issueKey);
  } catch (err) {
    degraded = true;
    warnings.push(
      `KVS read unavailable (${(err && err.message) || err}); checking live Jira state and extra checklist only.`
    );
  }
  // Zero-State 直接 Accept：明确提示缺少执行计划，绝不静默放行。
  if (!kvsRecord || !kvsRecord.plan) {
    warnings.push('PLAN_MISSING_FOR_ACCEPTANCE');
  }

  // Step 3-5: 评估 G1-G5 + MC-* 与放行裁决
  const evalResult = evaluateAcceptanceGates({
    issue,
    kvsRecord,
    extraChecklist,
    requireAllSubtasksDone,
  });

  const suggestedMd = renderCompactAcceptanceMarkdown(
    issueKey,
    evalResult.decision,
    evalResult.automatedPassRate,
    evalResult.blockingFailures,
    evalResult.needsHumanCount
  );

  // Step 7: 组装结果并可选更新 KVS 状态机（本构建无 Jira 写回）
  const executedIso = new Date(startedAt).toISOString();
  const checkId = `acc-${issueKey}-${startedAt}`;
  const result = {
    checkId,
    issueKey,
    decision: evalResult.decision,
    automatedPassRate: evalResult.automatedPassRate,
    jiraStateSnapshot: evalResult.jiraStateSnapshot,
    checks: evalResult.checks,
    blockingFailures: evalResult.blockingFailures,
    needsHumanCount: evalResult.needsHumanCount,
    commentPosted: false,
    suggestedCommentMarkdown: suggestedMd,
    persisted: false,
    nextStepHint:
      evalResult.decision === 'FAIL'
        ? 'Fix blocking failures before sign-off.'
        : evalResult.decision === 'CONDITIONAL_PASS'
          ? `Automated gates passed; confirm ${evalResult.needsHumanCount} human-verify item(s) to finalize.`
          : `${issueKey} passed all gates and is ready to close.`,
  };

  // Wow-2 附加字段：证据卡由真实引擎基于已拉取字段生成；旧字段逐一不变。
  result.evidenceCard = buildEvidenceCard({
    issueKey,
    checkId,
    executedAt: executedIso,
    decision: evalResult.decision,
    automatedPassRate: evalResult.automatedPassRate,
    checks: evalResult.checks,
    jiraStateSnapshot: evalResult.jiraStateSnapshot,
    issue,
    kvsRecord,
  });

  if (persist) {
    try {
      const nextStage =
        evalResult.decision === 'PASS'
          ? 'ACCEPTED'
          : evalResult.decision === 'CONDITIONAL_PASS'
            ? 'PENDING_SIGNOFF'
            : 'REWORK_REQUIRED';
      await kvsStore.updateRecord(issueKey, projectKey, (rec) => {
        const base = rec || newEmptyRecord(issueKey, projectKey, executedIso);
        base.stage = nextStage;
        base.acceptance = result;
        return base;
      }, { expectedRevision });
      result.persisted = true;
    } catch (err) {
      if (err && err.code === 'KVS_REVISION_CONFLICT') {
        return envelopeError(ACTION_NAME, err, {
          issueKey, projectKey, kvsKey, startedAt, executedAt: executedIso,
        });
      }
      degraded = true;
      warnings.push(`KVS_WRITE_FAILED: Acceptance snapshot could not be persisted to KVS (${(err && err.message) || err}).`);
    }
  }

  return envelopeOk(ACTION_NAME, result, degraded, warnings, {
    issueKey,
    projectKey,
    kvsKey,
    startedAt,
    executedAt: executedIso,
  });
}

module.exports = {
  acceptanceCheck,
  evaluateAcceptanceGates,
  validateAcceptanceInput,
  renderCompactAcceptanceMarkdown,
};
