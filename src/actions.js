'use strict';

/**
 * Dispatch — Rovo Actions（D3-4 + D5-6 真逻辑集成 + Panel R2 修复，滑板喵）
 *
 * 四个 action 均为真逻辑：plan-task / check-workload（src/plan.js、src/workload.js）、
 * review-plan / acceptance-check（src/review-plan.js、src/acceptance-check.js）。
 * 统一经 deps 注入 {jiraRequest, kvs/kvsStore, transport}、统一 envelope、preflight 校验；
 * 三个写动作统一走 kvsStore.updateRecord（expectedRevision 乐观锁 + 写后回读校验），
 * 冲突一律回 KVS_REVISION_CONFLICT envelope，绝不吞成 degraded 成功。
 * panelResolver 已由 @forge/resolver 真实现（src/panelResolver.js），本文件的同名导出
 * 仅为兼容旧调用的懒委托，manifest 不指向它。
 *
 * 状态声明（不得假装核销）：
 *   - 集成测试只注入假 jiraRequest/memoryKvs；真实 Jira/KVS/Forge route 未核销。
 *   - 本构建为只读：不含 Jira 写路径（assignee PUT / comment POST 均已移除）。
 *   - 未部署、未实机；真机 forge lint/deploy/CSP 探针仍待核销。
 */

// ---- 常量 ------------------------------------------------------------------
const SCHEMA_VERSION = '1.0';
const ACTIONS = Object.freeze({
  PLAN: 'plan-task',
  REVIEW: 'review-plan',
  WORKLOAD: 'check-workload',
  ACCEPTANCE: 'acceptance-check',
});
const VALID_ACTIONS = Object.freeze(Object.values(ACTIONS));

// 蓝图 §2.0 C：ISSUE_KEY_RE / PROJECT_KEY_RE（大写规范化后校验）
const ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]{1,19}-\d{1,10}$/;
const PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]{1,19}$/;

// 蓝图 §2.0 A：error.code 合法枚举（本骨架当前只会产出 INVALID_INPUT）
const ERROR_CODES = Object.freeze([
  'INVALID_INPUT', 'ISSUE_NOT_FOUND', 'PERMISSION_DENIED', 'PLAN_NOT_FOUND',
  'JIRA_RATE_LIMITED', 'JIRA_API_ERROR', 'KVS_UNAVAILABLE',
  'KVS_REVISION_CONFLICT', 'INTERNAL_ERROR',
]);

// 各 action 的入参类型约束（蓝图 §1.2 / §2.x，基础校验用）
const BOOL_FIELDS = Object.freeze({
  [ACTIONS.PLAN]: ['includeWorkload', 'persist'],
  [ACTIONS.REVIEW]: ['persist'],
  [ACTIONS.WORKLOAD]: ['includeUnassigned'],
  [ACTIONS.ACCEPTANCE]: ['requireAllSubtasksDone', 'persist'],
});
const STRING_FIELDS = Object.freeze({
  [ACTIONS.PLAN]: ['goalOverride', 'teamRolesCsv'],
  [ACTIONS.REVIEW]: ['planJson', 'strictness', 'focusAreasCsv'],
  [ACTIONS.WORKLOAD]: ['assigneeFilterCsv'],
  [ACTIONS.ACCEPTANCE]: ['checklistCsv'],
});

// ---- 包络构造（蓝图 §2.0 A）-------------------------------------------------
/**
 * 统一响应外层包络：8 个 required 字段一个不少。
 * [待核查-C1] handler 入参 context 中 Jira issueKey 的确切路径待 D1 实测。
 */
function makeEnvelope(action, opts = {}) {
  const {
    ok = false,
    degraded = false,
    warnings = [],
    data = null,
    error = null,
    issueKey = null,
    projectKey = null,
    kvsKey = null,
    executedAt = new Date().toISOString(),
    durationMs = 0,
  } = opts;

  return {
    schemaVersion: SCHEMA_VERSION,
    ok: Boolean(ok),
    action,
    degraded: Boolean(degraded),
    warnings: Array.isArray(warnings) ? warnings.slice() : [],
    data,
    error,
    meta: {
      issueKey: issueKey ?? null,
      projectKey: projectKey ?? null,
      kvsKey: kvsKey ?? null,
      executedAt,
      durationMs: Math.max(0, Math.trunc(durationMs)),
    },
  };
}

function invalidInputEnvelope(action, message, hint, extra = {}) {
  return makeEnvelope(action, {
    ok: false,
    degraded: false,
    warnings: [],
    data: null,
    error: {
      code: 'INVALID_INPUT',
      message,
      retryable: false,
      hint: hint || 'Fix the invalid field and retry.',
    },
    ...extra,
  });
}

/** 空实现的统一返回：明确的 NOT_IMPLEMENTED + degraded，绝不伪装成真实结果。 */
function notImplementedEnvelope(action, extra = {}) {
  const { issueKey = null, projectKey = null, durationMs = 0 } = extra;
  return makeEnvelope(action, {
    ok: false,
    degraded: true,
    warnings: [
      `NOT_IMPLEMENTED: action "${action}" is a D2 skeleton stub — input validated, no business logic executed.`,
      'No Jira API / KVS / LLM call was made; do NOT treat this result as a real dispatch outcome.',
    ],
    data: {
      status: 'NOT_IMPLEMENTED',
      action,
      contractRef: `blueprint §2 — ${action} output schema`,
      note: 'Deterministic logic lands in D5-D6; replace this stub body only, keep the envelope unchanged.',
    },
    error: null,
    issueKey,
    projectKey,
    kvsKey: issueKey ? `dispatch:issue:${issueKey}` : null,
    durationMs,
  });
}

// ---- 基础校验 ---------------------------------------------------------------
/** [待核查-C1] context 路径待 D1 用 hello-world action 打印 Object.keys(context) 验证；显式 payload.issueKey 永远优先。 */
function resolveIssueKey(payload, context) {
  const fromPayload = payload && typeof payload.issueKey === 'string' ? payload.issueKey : '';
  const fromContext =
    (context && context.extension && context.extension.issue && context.extension.issue.key) ||
    (context && context.jira && context.jira.issueKey) ||
    '';
  const raw = String(fromPayload || fromContext || '').trim();
  if (!raw) {
    return { ok: false, error: 'Missing issueKey and no Jira issue context found.' };
  }
  const normalized = raw.toUpperCase();
  if (!ISSUE_KEY_RE.test(normalized)) {
    return { ok: false, error: `Invalid issueKey format: ${raw}` };
  }
  return { ok: true, value: normalized };
}

function resolveProjectKey(payload, context, issueKey) {
  // P1-2 解析顺序: payload.projectKey -> payload.issueKey -> context.extension.project.key
  //               -> context.extension.issue.key -> context.projectKey -> issueKey 参数
  const ext = (context && context.extension) || {};
  const candidates = [
    payload && payload.projectKey,
    payload && payload.issueKey,
    ext.project && ext.project.key,
    ext.issue && ext.issue.key,
    context && context.projectKey,
    issueKey,
  ];
  let raw = '';
  for (const c of candidates) {
    if (typeof c !== 'string' || !c.trim()) continue;
    const v = c.trim().toUpperCase();
    if (PROJECT_KEY_RE.test(v)) { raw = v; break; }
    if (ISSUE_KEY_RE.test(v)) { raw = v.split('-')[0]; break; }
  }
  if (!raw) {
    return { ok: false, error: 'Missing projectKey (provide projectKey or issueKey).' };
  }
  const normalized = raw.toUpperCase();
  if (!PROJECT_KEY_RE.test(normalized)) {
    return { ok: false, error: `Invalid projectKey format: ${raw}` };
  }
  return { ok: true, value: normalized };
}

/** 只做类型/格式基础校验，不做任何业务语义判断（业务规则是 D5-D6 的活）。 */
function validatePayload(action, payload) {
  if (payload !== undefined && (payload === null || typeof payload !== 'object' || Array.isArray(payload))) {
    return { ok: false, error: 'payload must be a JSON object.' };
  }
  const p = payload || {};

  for (const field of Object.values(STRING_FIELDS[action] || [])) {
    if (p[field] !== undefined && typeof p[field] !== 'string') {
      return { ok: false, error: `${field} must be a string.` };
    }
  }
  for (const field of ['issueKey', 'projectKey']) {
    if (p[field] !== undefined && typeof p[field] !== 'string') {
      return { ok: false, error: `${field} must be a string.` };
    }
  }
  for (const field of Object.values(BOOL_FIELDS[action] || [])) {
    if (p[field] !== undefined && typeof p[field] !== 'boolean') {
      return { ok: false, error: `${field} must be a boolean.` };
    }
  }

  if (action === ACTIONS.REVIEW) {
    if (p.strictness !== undefined && !['standard', 'strict'].includes(p.strictness)) {
      return { ok: false, error: 'strictness must be "standard" or "strict".' };
    }
    if (typeof p.planJson === 'string' && p.planJson.length > 0) {
      try {
        const parsed = JSON.parse(p.planJson);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return { ok: false, error: 'planJson must be a JSON object string.' };
        }
      } catch (_err) {
        return { ok: false, error: 'planJson is not valid JSON.' };
      }
    }
  }

  if (action === ACTIONS.WORKLOAD && p.maxIssues !== undefined) {
    if (!Number.isInteger(p.maxIssues) || p.maxIssues < 10 || p.maxIssues > 200) {
      return { ok: false, error: 'maxIssues must be an integer between 10 and 200.' };
    }
  }

  return { ok: true };
}

/** 骨架统一执行器：校验 -> 解析 key -> 返回 NOT_IMPLEMENTED 包络。 */
function runSkeleton(action, payload, context, { needsIssueKey }) {
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;

  const check = validatePayload(action, payload);
  if (!check.ok) {
    return invalidInputEnvelope(action, check.error, 'Correct the field type/format and retry.', {
      durationMs: elapsed(),
    });
  }

  let issueKey = null;
  if (needsIssueKey) {
    const ik = resolveIssueKey(payload, context);
    if (!ik.ok) {
      return invalidInputEnvelope(action, ik.error, 'Provide an explicit issueKey such as PROJ-123.', {
        durationMs: elapsed(),
      });
    }
    issueKey = ik.value;
  }

  const pk = resolveProjectKey(payload, context, issueKey);
  if (!pk.ok) {
    return invalidInputEnvelope(action, pk.error, 'Provide projectKey (e.g. PROJ) or a valid issueKey.', {
      issueKey,
      durationMs: elapsed(),
    });
  }

  return notImplementedEnvelope(action, {
    issueKey,
    projectKey: pk.value,
    durationMs: elapsed(),
  });
}

// ---- D3-6 真逻辑集成（plan-task / check-workload / review-plan / acceptance-check）---
// deps 注入点（测试用）：{ jiraRequest, kvs, kvsStore, transport }；缺省走 Forge 懒加载 transport/KVS。
const { buildPlan, countOpenInwardBlockers } = require('./plan.js');
const { computeProjectWorkload } = require('./workload.js');
const { isRed, pickReassignTarget, RED_THRESHOLD } = require('./loadGate.js');
const { makeJiraRequest } = require('./jiraClient.js');
const { makeKvsStore, makeRawKvs, kvsKeyFor } = require('./kvsStore.js');
// D5-6 蓝图对齐版 handler（09骨架，14号终审 P0-2/P0-3 替换误合入的 dispatch-d5d6 纯函数）。
const { reviewPlan: reviewPlanHandler } = require('./review-plan.js');
const { acceptanceCheck: acceptanceCheckHandler } = require('./acceptance-check.js');

function resolveDeps(deps) {
  const d = deps || {};
  return {
    jiraRequest: d.jiraRequest || makeJiraRequest(d.transport ? { transport: d.transport } : {}),
    kvsStore: d.kvsStore || makeKvsStore(d.kvs ? { kvs: d.kvs } : {}),
    rawKvs: makeRawKvs(d.kvs ? { kvs: d.kvs } : {}),
  };
}

function errorEnvelope(action, err, extra = {}) {
  const code = ERROR_CODES.includes(err && err.code) ? err.code : 'INTERNAL_ERROR';
  return makeEnvelope(action, {
    ok: false,
    degraded: false,
    warnings: [],
    data: null,
    error: {
      code,
      message: String((err && err.message) || err || 'Unknown error'),
      retryable: code === 'JIRA_RATE_LIMITED' || code === 'JIRA_API_ERROR' ||
        code === 'KVS_UNAVAILABLE' || code === 'KVS_REVISION_CONFLICT',
      hint:
        code === 'PERMISSION_DENIED'
          ? 'Check Jira project permissions / app scopes; Dispatch never escalates via asApp().'
          : code === 'ISSUE_NOT_FOUND'
            ? 'Verify the issueKey exists and is visible to the invoking user.'
            : code === 'KVS_REVISION_CONFLICT'
              ? 'Latest state loaded—review it and retry on the latest revision.'
              : 'Retry later or check the Jira site status.',
    },
    ...extra,
  });
}

/** 前置校验：返回 {error: envelope} 或 {issueKey, projectKey, payload}。 */
function preflight(action, payload, context, needsIssueKey, startedAt) {
  const elapsed = () => Date.now() - startedAt;
  const check = validatePayload(action, payload);
  if (!check.ok) {
    return { error: invalidInputEnvelope(action, check.error, 'Correct the field type/format and retry.', { durationMs: elapsed() }) };
  }
  let issueKey = null;
  if (needsIssueKey) {
    const ik = resolveIssueKey(payload, context);
    if (!ik.ok) {
      return { error: invalidInputEnvelope(action, ik.error, 'Provide an explicit issueKey such as PROJ-123.', { durationMs: elapsed() }) };
    }
    issueKey = ik.value;
  } else {
    const ik = resolveIssueKey(payload, context);
    if (ik.ok) issueKey = ik.value;
  }
  const pk = resolveProjectKey(payload, context, issueKey);
  if (!pk.ok) {
    return { error: invalidInputEnvelope(action, pk.error, 'Provide projectKey (e.g. PROJ) or a valid issueKey.', { issueKey, durationMs: elapsed() }) };
  }
  return { issueKey, projectKey: pk.value, payload: payload || {}, elapsed };
}

/**
 * plan-task 真逻辑（蓝图 §2.1）：读 issue -> 确定性四阶段方案 -> 只读 workload 推荐
 * -> 可选 KVS 持久化（失败降级不阻断）；本构建不含 Jira 写路径。
 */
async function planTask(payload, context, deps) {
  const startedAt = Date.now();
  const pre = preflight(ACTIONS.PLAN, payload, context, true, startedAt);
  if (pre.error) return pre.error;
  const { issueKey, projectKey } = pre;
  const p = pre.payload;
  const warnings = [];
  let degraded = false;
  const { jiraRequest, kvsStore } = resolveDeps(deps);

  let issue;
  try {
    const fields = 'summary,description,issuetype,priority,status,labels,components,assignee,subtasks,issuelinks,duedate,updated';
    issue = await jiraRequest(`/rest/api/3/issue/${issueKey}?fields=${fields}`, {
      method: 'GET',
      deadlineMs: startedAt + 8000,
    });
  } catch (err) {
    return errorEnvelope(ACTIONS.PLAN, err, { issueKey, projectKey, kvsKey: kvsKeyFor(issueKey), durationMs: pre.elapsed() });
  }

  const includeWorkload = p.includeWorkload !== undefined ? p.includeWorkload : true;
  let workloadMembers = null;
  const persist = p.persist !== undefined ? p.persist : true;

  let assigneeRecommendation = null;
  if (includeWorkload) {
    try {
      const wl = await computeProjectWorkload({
        projectKey,
        maxIssues: 50,
        maxPages: 1,
        includeUnassigned: true,
        deadlineMs: startedAt + 6000,
        jiraRequest,
      });
      workloadMembers = Array.isArray(wl.data.members) ? wl.data.members : [];
      const top = wl.data.recommendedAssignees[0] || null;
      assigneeRecommendation = {
        topCandidate: top
          ? { accountId: top.accountId, displayName: top.displayName, weightedScore: top.weightedScore, loadLevel: top.loadLevel }
          : null,
        alternativesCount: Math.max(0, wl.data.recommendedAssignees.length - 1),
        basis: `Lowest weighted workload across ${wl.data.sampledIssuesCount} active issues in ${projectKey}`,
        // Wow-3 附加：红灯元数据（旧字段逐一不变）。全员过载时 blocked=true 且无安全改派目标。
        loadGate: {
          candidateScore: top ? top.weightedScore : null,
          candidateLevel: top ? top.loadLevel : null,
          blocked: top ? isRed(top.weightedScore, RED_THRESHOLD) : false,
          redThreshold: RED_THRESHOLD,
          // 从 members 全集选，避免 Top3 含被排除者/红灯者时漏掉第 4 名安全者。
          reassignTarget: top
            ? pickReassignTarget(wl.data.members, { excludeAccountId: top.accountId })
            : null,
        },
      };
      if (wl.warnings.length) warnings.push(...wl.warnings);
      if (wl.degraded) degraded = true;
    } catch (err) {
      degraded = true;
      warnings.push(`Workload lookup skipped: ${(err && err.code) || 'ERROR'} (${(err && err.message) || err})`);
    }
  }

  const plan = buildPlan({
    issue,
    issueKey,
    projectKey,
    goalOverride: typeof p.goalOverride === 'string' ? p.goalOverride.slice(0, 1000) : '',
    teamRolesCsv: typeof p.teamRolesCsv === 'string' ? p.teamRolesCsv.slice(0, 300) : '',
    assigneeRecommendation,
    now: startedAt,
  });

  if (persist) {
    try {
      await kvsStore.updateRecord(issueKey, projectKey, (rec) => {
        rec.stage = 'PLANNED';
        rec.plan = plan;
        return rec;
      }, { expectedRevision: p.expectedRevision });
      plan.persisted = true;
    } catch (err) {
      if (err && err.code === 'KVS_REVISION_CONFLICT') {
        return errorEnvelope(ACTIONS.PLAN, err, {
          issueKey, projectKey, kvsKey: kvsKeyFor(issueKey), durationMs: pre.elapsed(),
        });
      }
      degraded = true;
      warnings.push(`KVS_WRITE_FAILED: KVS persistence failed (${(err && err.message) || err}); plan returned transiently only.`);
    }
  }

  return makeEnvelope(ACTIONS.PLAN, {
    ok: true,
    degraded,
    warnings,
    data: plan,
    error: null,
    issueKey,
    projectKey,
    kvsKey: kvsKeyFor(issueKey),
    durationMs: pre.elapsed(),
  });
}

/** check-workload 真逻辑（蓝图 §2.3）：只读 GET，search/jql 翻页 + 加权负载 + Top3。 */
async function checkWorkload(payload, context, deps) {
  const startedAt = Date.now();
  const pre = preflight(ACTIONS.WORKLOAD, payload, context, false, startedAt);
  if (pre.error) return pre.error;
  const { projectKey } = pre;
  const p = pre.payload;
  const { jiraRequest } = resolveDeps(deps);
  const filterTokens =
    typeof p.assigneeFilterCsv === 'string'
      ? p.assigneeFilterCsv.split(',').map((t) => t.trim().toLowerCase()).filter(Boolean)
      : [];
  try {
    const wl = await computeProjectWorkload({
      projectKey,
      maxIssues: p.maxIssues !== undefined ? p.maxIssues : 100,
      maxPages: 2,
      filterTokens,
      includeUnassigned: p.includeUnassigned !== undefined ? p.includeUnassigned : true,
      deadlineMs: startedAt + 8000,
      jiraRequest,
    });
    return makeEnvelope(ACTIONS.WORKLOAD, {
      ok: true,
      degraded: wl.degraded,
      warnings: wl.warnings,
      data: wl.data,
      error: null,
      issueKey: pre.issueKey,
      projectKey,
      kvsKey: null,
      durationMs: pre.elapsed(),
    });
  } catch (err) {
    return errorEnvelope(ACTIONS.WORKLOAD, err, {
      issueKey: pre.issueKey,
      projectKey,
      durationMs: pre.elapsed(),
    });
  }
}

// ---- D5-6 真逻辑（09骨架蓝图对齐版，14号终审修复）---------------------------
// review-plan: verdict APPROVE/REVISE/BLOCK + riskScore + R1-R8 + focusAreasCsv；
// acceptance-check: decision PASS/CONDITIONAL_PASS/FAIL + MC-* 防漂绿 + 状态机三态。
// 旧 dispatch-d5d6 纯函数与胶水（normalizePlanForReview/commentEndpointAllowed）已删除。
async function reviewPlan(payload, context, deps) {
  const { jiraRequest, kvsStore } = resolveDeps(deps);
  return reviewPlanHandler(payload || {}, context, { jiraRequest, kvsStore });
}

async function acceptanceCheck(payload, context, deps) {
  const { jiraRequest, kvsStore } = resolveDeps(deps);
  return acceptanceCheckHandler(payload || {}, context, { jiraRequest, kvsStore });
}

// ---- Panel resolver 兼容懒委托 ----------------------------------------------
/** manifest 直接指向 src/panelResolver.js#handler；本导出仅为兼容旧调用，懒加载真实实现。 */
async function panelResolver(payload, context) {
  // eslint-disable-next-line global-require
  const realResolver = require('./panelResolver.js');
  return realResolver.handler(
    { call: { functionKey: 'getPanelState', payload: payload || {} }, context: context || {} },
    context || {}
  );
}

module.exports = {
  SCHEMA_VERSION,
  ACTIONS,
  VALID_ACTIONS,
  ERROR_CODES,
  makeEnvelope,
  invalidInputEnvelope,
  notImplementedEnvelope,
  resolveIssueKey,
  resolveProjectKey,
  validatePayload,
  planTask,
  reviewPlan,
  checkWorkload,
  acceptanceCheck,
  panelResolver,
};
