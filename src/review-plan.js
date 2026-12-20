'use strict';

/**
 * =============================================================================
 * Dispatch — Action 2 缺口骨架：`review-plan`（异议评审与修订补丁）
 * =============================================================================
 * 对应蓝图章节：
 *   ~/workspace/ai-office/quota-burn/01-codegeist-blueprint.md
 *     - §1.2  modules.action[review-plan]（handler: actions.reviewPlan, actionVerb: UPDATE）
 *     - §2.0  统一包络 Envelope、KVS 结构（reviews FIFO <= 5）、resolveIssueKey
 *     - §2.2  Action 2: review-plan 完整输入/输出 Schema、8 条确定性规则（R1–R8）与降级表
 *     - §4.2  状态机跃迁（PLANNED -> REVIEWED）
 *     - §5.3  单元测试矩阵 T-U07 / T-U08 / T-U09 与 T-E09（FIFO 5 截断）
 *
 * 缺口定位（为什么需要本骨架）：
 *   1. ~/workspace/ai-office/dispatch/src/actions.js 中的 `reviewPlan` 目前仍是 D2 NOT_IMPLEMENTED 空壳；
 *   2. 旁路草稿 ~/workspace/ai-office/dispatch-d5d6/src/review-plan.js 存在严重契约漂移：
 *      - verdict 输出 PASS（蓝图要求 APPROVE）；
 *      - 缺失 reviewId / planIdReviewed / strictness / riskScore / summaryCounts / revisedPatches / persisted / nextStepHint；
 *      - finding 字段与 category 枚举不符（应为 ruleCode/evidence/remediation + 小写 5 类）；
 *      - R4 读不存在的 stage.owner、R5 读不存在的 plan.risks、R8 规则码与判据错误；
 *      - 缺少 KVS 双源读取/持久化与 Jira 实时拉取降级逻辑。
 *   本文件严格按蓝图 §2.2 契约补齐完整可运行骨架 + 8 条确定性规则，可直接作为 D5 合入基线。
 *
 * 待核查 API 清单（查什么、去哪查）：
 *   - [待核查-C1] Rovo Chat / MCP 传入 `context` 的 issueKey 字段路径
 *       查什么：context.extension.issue.key 是否在所有入口稳定存在
 *       去哪查：D1/D2 Demo Site 实测脱敏打印 Object.keys(context)
 *   - [待核查-S2] `api.asUser().requestJira` 调 `GET /rest/api/3/issue/{issueKey}?fields=...`
 *       查什么：分段 route 模板写法 + 外部 MCP 入口下 asUser() OAuth 行为
 *       去哪查：Atlassian Forge Docs > Product fetch API + Jira Cloud REST API v3 Get issue
 *   - [待核查-K1] `@forge/kvs` 的 `kvs.get` / `kvs.set` 单值大小上限（reviews FIFO 截断 5 条）
 *       查什么：压缩后的 compactReview 连续写入 5 条后的总字节数是否远低于上限（目标 < 30 KB）
 *       去哪查：Atlassian Forge Docs > Storage / KVS Quotas + T-E09 实测
 *   - [待核查-RK06] `actionVerb: UPDATE` 在 Rovo Chat 中的确认卡片体验
 *       查什么：纯写 KVS 不改 Jira 实体的 review-plan 是否可按需切换为 GET
 *       去哪查：D4 PM Demo Site Rovo Chat 实测确认卡交互
 * =============================================================================
 */

const {
  MAX_REVIEWS,
  AppError,
  kvsKeyFor,
  newEmptyRecord,
  envelopeOk,
  envelopeError,
  resolveIssueKey,
  listOpenInwardBlockers,
  parseCsvList,
  defaultUnwiredJiraRequest,
  defaultUnwiredKvs,
} = require('./_shared.js');
const { makeKvsStore } = require('./kvsStore.js');

const ACTION_NAME = 'review-plan';
const VALID_STRICTNESS = Object.freeze(['standard', 'strict']);
const VALID_FOCUS_AREAS = Object.freeze(['scope', 'dependency', 'workload', 'security', 'testability']);
const MAX_PLAN_JSON_LEN = 20000;
const MAX_FOCUS_CSV_LEN = 200;

const HIGH_RISK_KEYWORDS = Object.freeze([
  'auth',
  'token',
  'permission',
  'payment',
  'migration',
  'delete',
  'prod',
  'schema',
]);

const MITIGATION_KEYWORDS = Object.freeze([
  'rollback',
  'backup',
  'audit',
  'dry-run',
  'least privilege',
  '回滚',
  '备份',
]);

const VAGUE_AC_TERMS = Object.freeze([
  'soon',
  'better',
  'optimize',
  'asap',
  '尽快',
  '优化一下',
  '更好',
]);

// -----------------------------------------------------------------------------
// 1. 入参校验与解析（对齐蓝图 §2.2 Input JSON Schema）
// -----------------------------------------------------------------------------
function validateReviewInput(payload, context) {
  if (payload !== undefined && (payload === null || typeof payload !== 'object' || Array.isArray(payload))) {
    throw new AppError('INVALID_INPUT', 'payload must be a JSON object.', false, 'Pass an object payload.');
  }
  const p = payload || {};

  const issueKey = resolveIssueKey(p, context);
  const projectKey = issueKey.split('-')[0];

  // strictness
  let strictness = 'standard';
  if (p.strictness !== undefined) {
    if (typeof p.strictness !== 'string' || !VALID_STRICTNESS.includes(p.strictness)) {
      throw new AppError(
        'INVALID_INPUT',
        `Invalid strictness: ${String(p.strictness)}`,
        false,
        'strictness must be "standard" or "strict".'
      );
    }
    strictness = p.strictness;
  }

  // persist
  if (p.persist !== undefined && typeof p.persist !== 'boolean') {
    throw new AppError('INVALID_INPUT', 'persist must be a boolean.', false, 'Pass true or false for persist.');
  }
  const persist = p.persist !== undefined ? p.persist : true;

  // focusAreasCsv
  let focusSet = new Set(VALID_FOCUS_AREAS);
  if (p.focusAreasCsv !== undefined) {
    if (typeof p.focusAreasCsv !== 'string') {
      throw new AppError('INVALID_INPUT', 'focusAreasCsv must be a string.', false, 'Pass comma-separated focus areas.');
    }
    if (p.focusAreasCsv.length > MAX_FOCUS_CSV_LEN) {
      throw new AppError(
        'INVALID_INPUT',
        `focusAreasCsv exceeds ${MAX_FOCUS_CSV_LEN} chars.`,
        false,
        'Shorten focusAreasCsv to <= 200 characters.'
      );
    }
    const tokens = parseCsvList(p.focusAreasCsv, 20).map((t) => t.toLowerCase());
    if (tokens.length > 0) {
      const invalidTokens = tokens.filter((t) => !VALID_FOCUS_AREAS.includes(t));
      if (invalidTokens.length > 0) {
        throw new AppError(
          'INVALID_INPUT',
          `Unknown focus area(s): ${invalidTokens.join(', ')}`,
          false,
          `Allowed focus areas: ${VALID_FOCUS_AREAS.join(', ')}.`
        );
      }
      focusSet = new Set(tokens);
    }
  }

  // planJson (可选覆盖 KVS)
  let parsedPlan = null;
  if (p.planJson !== undefined) {
    if (typeof p.planJson !== 'string') {
      throw new AppError('INVALID_INPUT', 'planJson must be a JSON string.', false, 'Pass valid JSON string or omit planJson.');
    }
    if (p.planJson.length > MAX_PLAN_JSON_LEN) {
      throw new AppError(
        'INVALID_INPUT',
        `planJson exceeds ${MAX_PLAN_JSON_LEN} chars.`,
        false,
        'Keep planJson under 20,000 characters or rely on saved KVS plan.'
      );
    }
    if (p.planJson.trim().length > 0) {
      try {
        const obj = JSON.parse(p.planJson);
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
          throw new Error('not an object');
        }
        parsedPlan = obj;
      } catch (_err) {
        throw new AppError(
          'INVALID_INPUT',
          'planJson is not valid JSON object.',
          false,
          'Pass valid JSON or omit planJson to review the saved plan.'
        );
      }
    }
  }

  return { issueKey, projectKey, strictness, focusSet, persist, parsedPlan };
}

// -----------------------------------------------------------------------------
// 2. 确定性辅助函数（DAG 环检测 / 文本匹配 / 压缩存储摘要）
// -----------------------------------------------------------------------------
function matchesAny(lowerText, keywords) {
  return keywords.some((kw) => lowerText.includes(kw));
}

/**
 * 检测阶段依赖是否存在环或悬空依赖（按 stage.id 建图，兼容按 stage.phase 引用）。
 */
function hasDependencyCycleOrDangling(stages) {
  if (!Array.isArray(stages) || stages.length === 0) return true;
  const idToIndex = new Map();
  stages.forEach((s, idx) => {
    if (s && typeof s.id === 'string' && s.id.trim()) {
      idToIndex.set(s.id.trim(), idx);
    }
  });

  const adj = stages.map(() => []);
  for (let i = 0; i < stages.length; i += 1) {
    const deps = stages[i] && Array.isArray(stages[i].dependsOn) ? stages[i].dependsOn : [];
    for (const dep of deps) {
      const depId = typeof dep === 'string' ? dep.trim() : '';
      if (!depId || !idToIndex.has(depId)) {
        return true; // 悬空/未知依赖直接视为工作流损坏
      }
      adj[i].push(idToIndex.get(depId));
    }
  }

  // 0 = unvisited, 1 = visiting, 2 = visited
  const color = new Array(stages.length).fill(0);
  function dfs(u) {
    color[u] = 1;
    for (const v of adj[u]) {
      if (color[v] === 1) return true;
      if (color[v] === 0 && dfs(v)) return true;
    }
    color[u] = 2;
    return false;
  }

  for (let i = 0; i < stages.length; i += 1) {
    if (color[i] === 0 && dfs(i)) return true;
  }
  return false;
}

function normalizeAcList(rawCriteria) {
  if (!Array.isArray(rawCriteria)) return [];
  return rawCriteria
    .map((item, idx) => {
      if (typeof item === 'string') {
        return { id: `AC-${idx + 1}`, text: item.trim() };
      }
      if (item && typeof item === 'object') {
        return {
          id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `AC-${idx + 1}`,
          text: typeof item.text === 'string' ? item.text.trim() : '',
        };
      }
      return null;
    })
    .filter((item) => item && item.text.length > 0);
}

function makeFinding(ruleCode, severity, category, title, evidence, remediation) {
  return { ruleCode, severity, category, title, evidence, remediation };
}

/** 精简但可渲染的 finding：刷新后 Review 详情不再空白（evidence/remediation 截断防爆 KVS）。 */
function compactFinding(f) {
  return {
    ruleCode: f && f.ruleCode,
    severity: f && f.severity,
    category: f && f.category,
    title: f && f.title,
    evidence: String((f && f.evidence) || '').slice(0, 240),
    remediation: String((f && f.remediation) || '').slice(0, 240),
  };
}

/** 精简补丁：字段名与前端渲染对齐 targetPath / proposedValue。 */
function compactPatch(p) {
  return {
    targetPath: p && p.targetPath,
    proposedValue: String((p && p.proposedValue) || '').slice(0, 240),
    reason: String((p && p.reason) || '').slice(0, 120),
  };
}

function compactReview(reviewResult, reviewedAtIso) {
  const findings = Array.isArray(reviewResult.findings) ? reviewResult.findings : [];
  const patches = Array.isArray(reviewResult.revisedPatches) ? reviewResult.revisedPatches : [];
  return {
    reviewId: reviewResult.reviewId,
    planIdReviewed: reviewResult.planIdReviewed,
    strictness: reviewResult.strictness,
    verdict: reviewResult.verdict,
    riskScore: reviewResult.riskScore,
    summaryCounts: { ...reviewResult.summaryCounts },
    findingCodes: findings.map((f) => `${f.ruleCode}(${f.severity})`),
    // R2 终审条件 4：保留精简详情，刷新后 Review 卡片不空白。
    findings: findings.map(compactFinding),
    revisedPatches: patches.map(compactPatch),
    reviewedAt: reviewedAtIso,
  };
}

// -----------------------------------------------------------------------------
// 3. 纯规则引擎（8 条透明审查规则，蓝图 §2.2）
// -----------------------------------------------------------------------------
function evaluatePlanRules({ plan, liveIssue, strictness, focusSet }) {
  const findings = [];
  const patches = [];

  const acList = normalizeAcList(plan.acceptanceCriteria);
  const stages = Array.isArray(plan.stages) ? plan.stages : [];
  const liveFields = liveIssue && liveIssue.fields && typeof liveIssue.fields === 'object' ? liveIssue.fields : null;

  // R1 [testability, P0]: 验收标准缺失
  if (focusSet.has('testability') && acList.length === 0) {
    findings.push(
      makeFinding(
        'R1_NO_AC',
        'P0',
        'testability',
        'Missing acceptance criteria',
        'Plan contains 0 acceptance criteria.',
        'Add at least 2 measurable acceptance criteria.'
      )
    );
    patches.push({
      targetPath: 'acceptanceCriteria',
      operation: 'ADD',
      proposedValue: 'Add concrete pass/fail verification criteria before execution.',
      reason: 'R1_NO_AC',
    });
  }

  // R2 [dependency, P0(strict)/P1(standard)]: Jira 实时存在未关闭的阻塞链接
  if (focusSet.has('dependency') && liveFields) {
    const openBlockers = listOpenInwardBlockers(liveFields.issuelinks);
    if (openBlockers.length > 0) {
      const sev = strictness === 'strict' ? 'P0' : 'P1';
      findings.push(
        makeFinding(
          'R2_OPEN_BLOCKERS',
          sev,
          'dependency',
          `${openBlockers.length} unresolved Jira blocker(s)`,
          `Blocked by: ${openBlockers.join(', ')}`,
          'Resolve blockers or explicitly add a dependency-mitigation step in S1_PLAN.'
        )
      );
    }
  }

  // R3 [scope, P0]: 四阶段结构不完整或阶段依赖成环/悬空
  if (focusSet.has('scope')) {
    const phases = new Set(stages.map((s) => (s && typeof s.phase === 'string' ? s.phase : '')).filter(Boolean));
    const missingRequired = ['PLAN', 'EXECUTE', 'VERIFY'].filter((ph) => !phases.has(ph));
    const cyclicOrDangling = hasDependencyCycleOrDangling(stages);
    if (missingRequired.length > 0 || cyclicOrDangling) {
      findings.push(
        makeFinding(
          'R3_BROKEN_WORKFLOW',
          'P0',
          'scope',
          'Incomplete stage workflow or cyclic dependency',
          `Detected phases: [${Array.from(phases).join(', ')}], cyclicOrDangling=${cyclicOrDangling}`,
          'Ensure acyclic PLAN -> REVIEW -> EXECUTE -> VERIFY chain.'
        )
      );
    }
  }

  // R4 [workload, P1]: 无责任人或推荐人处于 OVERLOADED
  if (focusSet.has('workload')) {
    const hasJiraAssignee = Boolean(liveFields && liveFields.assignee);
    const topCandidate = plan.assigneeRecommendation && plan.assigneeRecommendation.topCandidate;
    const hasAssignee = hasJiraAssignee || Boolean(topCandidate);
    const topLoad = topCandidate && topCandidate.loadLevel;

    if (!hasAssignee) {
      findings.push(
        makeFinding(
          'R4_NO_OWNER',
          'P1',
          'workload',
          'No assignee or candidate identified',
          'Neither Jira assignee nor plan recommendation is set.',
          'Run check-workload and select an owner before execution.'
        )
      );
    } else if (topLoad === 'OVERLOADED') {
      findings.push(
        makeFinding(
          'R4_OVERLOADED_OWNER',
          'P1',
          'workload',
          'Recommended candidate is OVERLOADED',
          `Top candidate loadLevel=${topLoad}`,
          'Re-balance via check-workload or split issue into smaller subtasks.'
        )
      );
    }
  }

  // R5 [security, P1]: 高风险关键词缺少回滚/安全缓解条款
  if (focusSet.has('security')) {
    const summaryText = (liveFields && liveFields.summary) || (plan.issueSnapshot && plan.issueSnapshot.summary) || '';
    const labelsText = Array.isArray(liveFields && liveFields.labels) ? liveFields.labels.join(' ') : '';
    const acText = acList.map((a) => a.text).join(' ');
    const combinedLower = `${summaryText} ${acText} ${labelsText}`.toLowerCase();

    const highRiskHit = matchesAny(combinedLower, HIGH_RISK_KEYWORDS);
    const hasMitigation = matchesAny(combinedLower, MITIGATION_KEYWORDS);
    if (highRiskHit && !hasMitigation) {
      findings.push(
        makeFinding(
          'R5_MISSING_MITIGATION',
          'P1',
          'security',
          'High-risk scope lacks rollback/security check',
          'Detected high-risk keywords without rollback/backup/audit criteria.',
          'Add rollback plan and permission boundary check to acceptanceCriteria.'
        )
      );
      patches.push({
        targetPath: 'acceptanceCriteria',
        operation: 'ADD',
        proposedValue: 'Verify rollback procedure and least-privilege access before release.',
        reason: 'R5_MISSING_MITIGATION',
      });
    }
  }

  // R6 [scope, P1]: 方案陈旧（Jira issue 在生成方案后被修改过）
  if (focusSet.has('scope') && liveFields && plan.issueSnapshot && plan.issueSnapshot.updated) {
    const liveMs = Date.parse(liveFields.updated);
    const snapMs = Date.parse(plan.issueSnapshot.updated);
    if (Number.isFinite(liveMs) && Number.isFinite(snapMs) && liveMs > snapMs) {
      findings.push(
        makeFinding(
          'R6_STALE_PLAN',
          'P1',
          'scope',
          'Plan is older than latest Jira issue update',
          `Plan snapshot=${plan.issueSnapshot.updated}, Jira updated=${liveFields.updated}`,
          'Re-run plan-task to refresh issue context and acceptance criteria.'
        )
      );
    }
  }

  // R7 [testability, P2]: 模糊验收词或条目过少（仅在已有至少 1 条 AC 时检查，避免与 R1 重复）
  if (focusSet.has('testability') && acList.length > 0) {
    const vagueHits = acList
      .filter((a) => matchesAny(a.text.toLowerCase(), VAGUE_AC_TERMS))
      .map((a) => a.id);
    if (acList.length < 2 || vagueHits.length > 0) {
      findings.push(
        makeFinding(
          'R7_WEAK_AC',
          'P2',
          'testability',
          'Acceptance criteria too sparse or ambiguous',
          `count=${acList.length}, vagueItems=[${vagueHits.join(', ')}]`,
          'Replace vague wording with measurable thresholds or concrete artifacts.'
        )
      );
    }
  }

  // R8 [scope, P2]（仅 strict 模式）: 复杂度 XL 且无 Jira 子任务拆分
  if (focusSet.has('scope') && strictness === 'strict') {
    const tier = plan.complexity && plan.complexity.tier;
    const subtasksCount = liveFields
      ? Array.isArray(liveFields.subtasks)
        ? liveFields.subtasks.length
        : 0
      : plan.issueSnapshot && Number.isFinite(plan.issueSnapshot.existingSubtasksCount)
        ? plan.issueSnapshot.existingSubtasksCount
        : 0;
    if (tier === 'XL' && subtasksCount === 0) {
      findings.push(
        makeFinding(
          'R8_XL_UNSPLIT',
          'P2',
          'scope',
          'XL complexity issue has no Jira subtasks',
          `complexity=${plan.complexity.score ?? 'N/A'} (XL), subtasks=0`,
          'Split execution into at least 2 Jira subtasks before starting S3_EXECUTE.'
        )
      );
    }
  }

  const cP0 = findings.filter((f) => f.severity === 'P0').length;
  const cP1 = findings.filter((f) => f.severity === 'P1').length;
  const cP2 = findings.filter((f) => f.severity === 'P2').length;
  const riskScore = Math.min(100, cP0 * 40 + cP1 * 20 + cP2 * 8);
  const verdict = cP0 > 0 ? 'BLOCK' : cP1 >= 2 || riskScore >= 40 ? 'REVISE' : 'APPROVE';

  const indexedFindings = findings.map((f, idx) => ({
    id: `F-${idx + 1}`,
    ...f,
  }));

  return {
    verdict,
    riskScore,
    summaryCounts: { P0: cP0, P1: cP1, P2: cP2 },
    findings: indexedFindings,
    revisedPatches: patches,
  };
}

// -----------------------------------------------------------------------------
// 4. Action Handler 主流程（蓝图 §2.2）
// -----------------------------------------------------------------------------
/**
 * Forge Action Handler: `review-plan`
 * @param {object} payload - 来自 Rovo Agent / Rovo MCP / Panel Resolver 的扁平入参
 * @param {object} context - Forge Invocation Context（[待核查-C1]）
 * @param {object} [deps]  - 测试/集成依赖注入 `{ jiraRequest, kvs, now }`
 */
async function reviewPlan(payload, context, deps = {}) {
  const nowFn = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const startedAt = nowFn();
  const jiraRequest = deps.jiraRequest || defaultUnwiredJiraRequest();
  // R2 终审条件 3：统一走 kvsStore（含乐观锁 + 写后回读）；旧单测只注入 raw kvs 时自动包装。
  const kvsStore = deps.kvsStore || makeKvsStore({ kvs: deps.kvs || defaultUnwiredKvs() });
  const expectedRevision = payload && payload.expectedRevision;

  const warnings = [];
  let degraded = false;

  // Step 1: 入参校验
  let parsedInput;
  try {
    parsedInput = validateReviewInput(payload, context);
  } catch (err) {
    return envelopeError(ACTION_NAME, err, { startedAt });
  }

  const { issueKey, projectKey, strictness, focusSet, persist, parsedPlan } = parsedInput;
  const kvsKey = kvsKeyFor(issueKey);

  // Step 2: 获取待评审方案（优先 planJson，否则读 KVS）
  let kvsRecord = null;
  let plan = parsedPlan;
  if (!plan) {
    try {
      kvsRecord = await kvsStore.getRecord(issueKey);
    } catch (err) {
      return envelopeError(
        ACTION_NAME,
        new AppError(
          'KVS_UNAVAILABLE',
          `Failed to load Dispatch plan from KVS: ${(err && err.message) || err}`,
          true,
          'Retry shortly or pass planJson directly for stateless review.'
        ),
        { issueKey, projectKey, kvsKey, startedAt }
      );
    }

    plan = kvsRecord && kvsRecord.plan ? kvsRecord.plan : null;
    if (!plan) {
      return envelopeError(
        ACTION_NAME,
        new AppError(
          'PLAN_NOT_FOUND',
          `No saved Dispatch plan found for ${issueKey}.`,
          false,
          `Run plan-task on ${issueKey} first, or pass planJson directly.`
        ),
        { issueKey, projectKey, kvsKey, startedAt }
      );
    }
  }

  // Step 3: 拉取 Jira 实时状态交叉验证（失败则降级为纯静态审查，不阻断）
  let liveIssue = null;
  try {
    const fields = 'summary,description,priority,status,assignee,issuelinks,subtasks,duedate,updated,labels';
    // TODO([待核查-S2] / P0-ROUTE): 真实 Forge 调用须走分段 route`/rest/api/3/issue/${issueKey}?fields=${fields}` + asUser()
    liveIssue = await jiraRequest(`/rest/api/3/issue/${issueKey}?fields=${fields}`, {
      method: 'GET',
      deadlineMs: startedAt + 6000,
    });
  } catch (err) {
    degraded = true;
    const errCode = (err && err.code) || 'ERROR';
    warnings.push(`Live Jira cross-check skipped (${errCode}); review based on plan payload only.`);
  }

  // Step 4 & 5: 执行 8 条确定性规则与风险裁决
  const evalResult = evaluatePlanRules({ plan, liveIssue, strictness, focusSet });
  const reviewId = `rev-${issueKey}-${startedAt}`;
  const executedIso = new Date(startedAt).toISOString();

  const result = {
    reviewId,
    planIdReviewed: (plan && typeof plan.planId === 'string' && plan.planId) || null,
    strictness,
    verdict: evalResult.verdict,
    riskScore: evalResult.riskScore,
    summaryCounts: evalResult.summaryCounts,
    findings: evalResult.findings,
    revisedPatches: evalResult.revisedPatches,
    persisted: false,
    nextStepHint:
      evalResult.verdict !== 'APPROVE'
        ? 'Resolve P0/P1 findings and re-run review-plan.'
        : `Plan approved. Proceed to S3_EXECUTE and run acceptance-check on ${issueKey} when done.`,
  };

  // Step 6: 统一经 kvsStore.updateRecord 写入（FIFO5 + softTruncate + 乐观锁）。
  // BLOCK 必须落 REWORK_REQUIRED（进度条标红），APPROVE/REVISE 落 REVIEWED。
  if (persist) {
    try {
      await kvsStore.updateRecord(issueKey, projectKey, (rec) => {
        const base = rec || newEmptyRecord(issueKey, projectKey, executedIso);
        base.stage = result.verdict === 'BLOCK' ? 'REWORK_REQUIRED' : 'REVIEWED';
        base.reviews = (Array.isArray(base.reviews) ? base.reviews : [])
          .concat([compactReview(result, executedIso)])
          .slice(-MAX_REVIEWS);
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
      warnings.push(`KVS_WRITE_FAILED: Review report could not be saved to KVS (${(err && err.message) || err}).`);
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
  reviewPlan,
  evaluatePlanRules,
  validateReviewInput,
  hasDependencyCycleOrDangling,
  VALID_STRICTNESS,
  VALID_FOCUS_AREAS,
};
