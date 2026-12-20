'use strict';

/**
 * check-workload 真逻辑核心：纯函数 + 注入式 jiraRequest，零外部依赖。
 * 依据蓝图：~/workspace/ai-office/quota-burn/01-codegeist-blueprint.md §2.3
 *
 * 注意：本文件只负责计算核心；Muse 负责把它接进 src/actions.js 的统一包络。
 * projectKey 应由调用方先做白名单规范化（大写），这里再次断言以防 JQL 注入。
 */

// 红灯阈值单点真相：loadGate.RED_THRESHOLD（Panel 只读展示，不另算一套标尺）。
const { RED_THRESHOLD, buildLoadGate } = require('./loadGate.js');

// ---- 常量 ------------------------------------------------------------------
const WEIGHTING_FORMULA = 'open*1.0 + inProgress*1.5 + highPriority*1.5 + blocked*0.5';

const PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]{1,19}$/;
const HIGH_PRIORITY_NAMES = ['Highest', 'High', 'Blocker', 'Critical'];
const REQUESTED_FIELDS = ['assignee', 'status', 'priority', 'issuelinks', 'updated'];

function appError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function cmpAccountId(a, b) {
  const x = a.accountId == null ? '' : String(a.accountId);
  const y = b.accountId == null ? '' : String(b.accountId);
  return x < y ? -1 : x > y ? 1 : 0;
}

function initBucket(accountId, displayName) {
  return {
    accountId,
    displayName,
    openCount: 0,
    inProgressCount: 0,
    highPriorityCount: 0,
    blockedCount: 0,
    weightedScore: 0,
    loadLevel: 'LOW',
    topIssueKeys: [],
  };
}

// ---- 对外纯函数 -------------------------------------------------------------
/** 统计「被阻塞且未 Done」的 inward 链接数；字段缺失时保守按 open 处理。 */
function countOpenInwardBlockers(issuelinks) {
  if (!Array.isArray(issuelinks)) return 0;

  let count = 0;
  for (const link of issuelinks) {
    if (!link || typeof link !== 'object') continue;
    const inward = link.inwardIssue;
    if (!inward || typeof inward !== 'object') continue;

    const inwardType = link.type && typeof link.type === 'object' ? link.type.inward : undefined;
    if (typeof inwardType !== 'string' || inwardType.toLowerCase().indexOf('blocked by') === -1) {
      continue;
    }

    const fields = inward.fields && typeof inward.fields === 'object' ? inward.fields : {};
    const status = fields.status && typeof fields.status === 'object' ? fields.status : {};
    const category = status.statusCategory && typeof status.statusCategory === 'object'
      ? status.statusCategory
      : {};
    const categoryKey = category.key;
    // 无 statusCategory / 无 key 视为未完成（保守）；key='done' 才排除（大小写不敏感）。
    if (typeof categoryKey === 'string' && categoryKey.toLowerCase() === 'done') continue;

    count += 1;
  }
  return count;
}

/** 加权分分档：<=3 LOW、<=7 MEDIUM、<=12 HIGH、其余 OVERLOADED。 */
function loadLevelForScore(score) {
  if (score <= 3) return 'LOW';
  if (score <= 7) return 'MEDIUM';
  if (score <= RED_THRESHOLD) return 'HIGH';
  return 'OVERLOADED';
}

// ---- 核心计算 ---------------------------------------------------------------
/**
 * @param {object} opts
 * @param {string} opts.projectKey 已大写规范化的项目 key
 * @param {number} [opts.maxIssues=100]
 * @param {number} [opts.maxPages=2]
 * @param {string[]} [opts.filterTokens=[]]
 * @param {boolean} [opts.includeUnassigned=true]
 * @param {number} [opts.deadlineMs] 绝对时间戳（Date.now() 量纲）
 * @param {function} opts.jiraRequest (path, options) => Promise<json>，失败抛带 .code 的 Error
 * @returns {Promise<{data: object, degraded: boolean, warnings: string[]}>}
 */
async function computeProjectWorkload(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const projectKey = o.projectKey;
  const jiraRequest = o.jiraRequest;
  const maxIssues = o.maxIssues === undefined ? 100 : o.maxIssues;
  const maxPages = o.maxPages === undefined ? 2 : o.maxPages;
  const filterTokens = Array.isArray(o.filterTokens) ? o.filterTokens : [];
  const includeUnassigned = o.includeUnassigned === undefined ? true : o.includeUnassigned;
  const deadlineMs = o.deadlineMs;

  // 1. 防 JQL 注入：即便调用方已白名单校验，这里仍独立断言。
  if (typeof projectKey !== 'string' || !PROJECT_KEY_RE.test(projectKey)) {
    throw appError(
      'INVALID_INPUT',
      `Invalid projectKey: ${String(projectKey)}; expected /^[A-Z][A-Z0-9_]{1,19}$/.`
    );
  }

  const warnings = [];
  let degraded = false;

  const jql = `project = "${projectKey}" AND statusCategory != Done ORDER BY priority DESC, updated DESC`;

  // 2. 有界翻页：新版 POST /rest/api/3/search/jql（不用已废弃的 /rest/api/3/search）。
  const issues = [];
  let nextPageToken = null;
  let hasMore = false;
  let truncated = false;
  let pagesFetched = 0;

  while (pagesFetched < maxPages && issues.length < maxIssues) {
    if (typeof deadlineMs === 'number' && Date.now() > deadlineMs) {
      truncated = true;
      degraded = true;
      warnings.push('Time budget reached; workload computed on partial sample.');
      break;
    }

    const body = {
      jql,
      maxResults: Math.min(100, maxIssues - issues.length),
      fields: REQUESTED_FIELDS.slice(),
    };
    if (nextPageToken) body.nextPageToken = nextPageToken;

    // 契约（src/jiraClient.js）：body 传对象，JSON.stringify 只在 jiraClient 的
    // Forge 边界发生一次。这里若先 stringify 会二次编码，search/jql 将收到字符串而 400。
    const resp = await jiraRequest('/rest/api/3/search/jql', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    // search/jql 失败时让带 .code 的错误直接向上抛，不吞。
    const batch = resp && Array.isArray(resp.issues) ? resp.issues : [];
    for (const item of batch) issues.push(item);
    pagesFetched += 1;

    // [待核查-J1] isLast / nextPageToken 的边界行为（末页无 token）待 D1 demo site 实测。
    if ((resp && resp.isLast === true) || !resp || !resp.nextPageToken || batch.length === 0) {
      hasMore = false;
      break;
    }
    nextPageToken = resp.nextPageToken;
    hasMore = true;
  }

  if (hasMore && !truncated && (pagesFetched >= maxPages || issues.length >= maxIssues)) {
    truncated = true;
    warnings.push(
      `Reached sampling cap (maxIssues=${maxIssues}, maxPages=${maxPages}) with further pages available; stats sampled from top ${issues.length} by priority/updated.`
    );
  }

  // 3. 补全 0 负载可分派成员；该调用失败只降级，不抛出。
  const memberMap = new Map();
  try {
    const roster = await jiraRequest(
      `/rest/api/3/user/assignable/search?project=${projectKey}&maxResults=50`,
      { method: 'GET' }
    );
    const list = Array.isArray(roster)
      ? roster
      : roster && Array.isArray(roster.values) ? roster.values : [];
    for (const u of list) {
      if (!u || typeof u !== 'object') continue;
      if (u.active === false) continue;
      if (u.accountType !== undefined && u.accountType !== 'atlassian') continue;
      if (u.accountId === undefined || u.accountId === null) continue;
      memberMap.set(u.accountId, initBucket(u.accountId, u.displayName || u.accountId));
    }
  } catch (err) {
    degraded = true;
    warnings.push(
      `Assignable user roster unavailable (${err && err.code ? err.code : 'ERROR'}); zero-load members may not appear.`
    );
  }

  // 4. 聚合：未指派单独计数；已指派累加到成员桶。
  let unassignedCount = 0;
  for (const item of issues) {
    const fields = item && item.fields && typeof item.fields === 'object' ? item.fields : {};
    const assignee = fields.assignee;
    if (!assignee || assignee.accountId === undefined || assignee.accountId === null) {
      unassignedCount += 1;
      continue;
    }

    const aid = assignee.accountId;
    let bucket = memberMap.get(aid);
    if (!bucket) {
      bucket = initBucket(aid, assignee.displayName || aid);
      memberMap.set(aid, bucket);
    }

    bucket.openCount += 1;
    if (fields.status && fields.status.statusCategory && fields.status.statusCategory.key === 'indeterminate') {
      bucket.inProgressCount += 1;
    }
    if (fields.priority && HIGH_PRIORITY_NAMES.includes(fields.priority.name)) {
      bucket.highPriorityCount += 1;
    }
    if (countOpenInwardBlockers(fields.issuelinks) > 0) {
      bucket.blockedCount += 1;
    }
    if (bucket.topIssueKeys.length < 5) {
      bucket.topIssueKeys.push(item.key);
    }
  }

  // 5. 加权分、分档、filterTokens 过滤。
  const tokensLower = filterTokens.map((t) => String(t).toLowerCase());
  const members = [];
  for (const bucket of memberMap.values()) {
    if (tokensLower.length > 0) {
      const aidLower = String(bucket.accountId).toLowerCase();
      const nameLower = String(bucket.displayName).toLowerCase();
      if (!tokensLower.some((t) => aidLower === t || nameLower.includes(t))) continue;
    }
    bucket.weightedScore = round1(
      bucket.openCount * 1.0 +
      bucket.inProgressCount * 1.5 +
      bucket.highPriorityCount * 1.5 +
      bucket.blockedCount * 0.5
    );
    bucket.loadLevel = loadLevelForScore(bucket.weightedScore);
    members.push(bucket);
  }

  // 展示降序；推荐升序（同分 accountId 字典序确保确定性）。
  const membersDesc = members.slice().sort(
    (a, b) => b.weightedScore - a.weightedScore || cmpAccountId(a, b)
  );
  const recommendedAssignees = members.slice()
    .sort((a, b) => a.weightedScore - b.weightedScore || cmpAccountId(a, b))
    .slice(0, 3)
    .map((m) => ({
      accountId: m.accountId,
      displayName: m.displayName,
      weightedScore: m.weightedScore,
      loadLevel: m.loadLevel,
      reason: `score=${m.weightedScore} (${m.openCount} open, ${m.inProgressCount} in-progress, ${m.highPriorityCount} high-pri)`,
    }));

  return {
    data: {
      projectKey,
      jqlUsed: jql,
      sampledIssuesCount: issues.length,
      truncated,
      unassignedCount: includeUnassigned ? unassignedCount : null,
      weightingFormula: WEIGHTING_FORMULA,
      members: membersDesc,
      recommendedAssignees,
      // Wow-3 附加字段：旧字段逐一不变，仅追加 loadGate。
      loadGate: buildLoadGate(membersDesc, recommendedAssignees, { formula: WEIGHTING_FORMULA }),
    },
    degraded,
    warnings,
  };
}

module.exports = {
  computeProjectWorkload,
  countOpenInwardBlockers,
  loadLevelForScore,
  WEIGHTING_FORMULA,
  RED_THRESHOLD,
};
