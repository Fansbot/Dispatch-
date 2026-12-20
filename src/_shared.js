'use strict';

/**
 * =============================================================================
 * Dispatch — 缺口骨架公共契约与工具模块（_shared.js）
 * =============================================================================
 * 对应蓝图章节：
 *   ~/workspace/ai-office/quota-burn/01-codegeist-blueprint.md
 *     - §2.0 A  统一响应外层包络（All Actions Output Envelope）
 *     - §2.0 B  统一 KVS 记录结构（dispatch:issue:<ISSUE_KEY>，reviews FIFO <= 5）
 *     - §2.0 C  公共确定性工具函数（resolveIssueKey / extractPlainTextFromADF / jiraRequest）
 *     - §2.2 / §2.4  inward blockers key 列表提取与 Markdown -> ADF 转换
 *
 * 与已有实现（~/workspace/ai-office/dispatch/）的关系与缺口说明：
 *   - 已有：dispatch/src/actions.js（makeEnvelope / resolveIssueKey / resolveProjectKey）、
 *           dispatch/src/plan.js（extractPlainTextFromADF / countOpenInwardBlockers）、
 *           dispatch/src/jiraClient.js（makeJiraRequest）、
 *           dispatch/src/kvsStore.js（makeKvsStore / kvsKeyFor）。
 *   - 本文件补齐已有实现中【真正缺失】的 2 个公共函数：
 *       1) listOpenInwardBlockers(issuelinks)：返回阻塞单 key 列表（而非仅计数），
 *          供 review-plan (R2) 与 acceptance-check (G3) 填写 evidence；
 *       2) markdownLinesToSimpleADF(markdown)：将验收摘要转为 Jira v3 评论所需的 ADF v1 JSON，
 *          供 acceptance-check 生成可复制的评论建议文本使用（本构建无 Jira 写回）。
 *   - 同时内置零依赖的最小包络/校验/ADF提取副本，使 dispatch-skeleton/ 可独立运行 `node --test`；
 *     TODO(MERGE)：合入 ~/workspace/ai-office/dispatch/ 时，请直接复用 dispatch/src/actions.js、
 *     dispatch/src/plan.js、dispatch/src/jiraClient.js 与 dispatch/src/kvsStore.js，切勿重复维护！
 *
 * 终审只读审计发现的已有代码 P0/P1 隐患（合并前务必先修 dispatch/src/jiraClient.js）：
 *   - TODO(P0-ROUTE): dispatch/src/jiraClient.js#L45 使用 `route\`${path}\`` 单段插值，
 *     Forge `route` 模板会对插值段 URL 编码（把 `/` 与 `?` 编成 `%2F`、`%3F`），运行期必挂！
 *     必须改为按端点分段构造（如 route`/rest/api/3/issue/${issueKey}?fields=${fields}`）。
 *   - TODO(P0-DOUBLE-STRINGIFY): dispatch/src/workload.js#L146 已对 body 调用 JSON.stringify，
 *     而 dispatch/src/jiraClient.js#L48 对 options.body 再次 JSON.stringify，导致双重编码报 400！
 *   - TODO(P1-HEADERS): dispatch/src/jiraClient.js#L119 用 r.headers['retry-after'] 读响应头，
 *     若 Forge 返回标准 Fetch Headers 实例需优先调用 `r.headers.get('retry-after')`。
 *
 * 待核查 API 清单（查什么、去哪查）：
 *   - [待核查-C1] Rovo Chat / 外部 MCP / Custom UI 传入 handler 的 `context` 中 issueKey 确切路径
 *       查什么：context.extension.issue.key vs context.jira.issueKey vs 其他嵌套字段
 *       去哪查：D1/D2 Demo Site hello-world action 打印脱敏 `Object.keys(context)` + Forge Docs > Rovo Actions
 *   - [待核查-S2] `@forge/api` 的 `api.asUser().requestJira(route\`...\`, opts)` 签名与三端 OAuth 行为
 *       查什么：route 分段拼接规则、Response headers 类型、MCP 客户端下 asUser() 是否总有用户态
 *       去哪查：Atlassian Forge Docs > Product fetch API (`@forge/api`) + Demo Site 三端实测
 *   - [待核查-K1] `@forge/kvs` 的 `kvs.get` / `kvs.set` 签名与单值大小上限（保守按 240 KB 控制）
 *       查什么：导入方式（`const { kvs } = require('@forge/kvs')`）、单条记录字节上限与报错码
 *       去哪查：Atlassian Forge Docs > Forge KVS (`@forge/kvs`) & Storage Quotas
 *   - [待核查-ADF1] Jira REST API v3 `POST /rest/api/3/issue/{issueKey}/comment` 对最小 ADF v1 的校验
 *       查什么：`{ version: 1, type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] }`
 *       去哪查：Jira Cloud REST API v3 Docs > Add comment & Atlassian Document Format (ADF) Schema
 * =============================================================================
 */

const SCHEMA_VERSION = '1.0';
const MAX_REVIEWS = 5;

const ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]{1,19}-\d{1,10}$/;
const PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]{1,19}$/;

const ERROR_CODES = Object.freeze([
  'INVALID_INPUT',
  'ISSUE_NOT_FOUND',
  'PERMISSION_DENIED',
  'PLAN_NOT_FOUND',
  'JIRA_RATE_LIMITED',
  'JIRA_API_ERROR',
  'KVS_UNAVAILABLE',
  'KVS_REVISION_CONFLICT',
  'INTERNAL_ERROR',
]);

class AppError extends Error {
  constructor(code, message, retryable = false, hint = '') {
    super(message);
    this.name = 'AppError';
    this.code = ERROR_CODES.includes(code) ? code : 'INTERNAL_ERROR';
    this.retryable = Boolean(retryable);
    this.hint = hint || 'Check inputs or retry later.';
  }
}

function kvsKeyFor(issueKey) {
  return `dispatch:issue:${issueKey}`;
}

function newEmptyRecord(issueKey, projectKey, nowIso) {
  return {
    schemaVersion: SCHEMA_VERSION,
    issueKey,
    projectKey,
    revision: 0,
    stage: 'PLANNED',
    plan: null,
    reviews: [],
    acceptance: null,
    updatedAt: nowIso || new Date().toISOString(),
  };
}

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
    startedAt = null,
    executedAt = new Date().toISOString(),
    durationMs = null,
  } = opts;

  const computedDuration =
    typeof durationMs === 'number'
      ? durationMs
      : typeof startedAt === 'number'
        ? Date.now() - startedAt
        : 0;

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
      durationMs: Math.max(0, Math.trunc(computedDuration)),
    },
  };
}

function envelopeOk(action, data, degraded, warnings, meta = {}) {
  return makeEnvelope(action, {
    ok: true,
    degraded: Boolean(degraded),
    warnings: warnings || [],
    data,
    error: null,
    issueKey: meta.issueKey ?? null,
    projectKey: meta.projectKey ?? null,
    kvsKey: meta.kvsKey ?? null,
    startedAt: meta.startedAt ?? null,
    executedAt: meta.executedAt,
    durationMs: meta.durationMs,
  });
}

function envelopeError(action, err, meta = {}) {
  const isAppErr = err instanceof AppError;
  const rawCode = err && typeof err.code === 'string' ? err.code : 'INTERNAL_ERROR';
  const code = ERROR_CODES.includes(rawCode) ? rawCode : 'INTERNAL_ERROR';
  const retryable = isAppErr
    ? err.retryable
    : code === 'JIRA_RATE_LIMITED' || code === 'JIRA_API_ERROR' ||
      code === 'KVS_UNAVAILABLE' || code === 'KVS_REVISION_CONFLICT';

  const defaultHints = {
    INVALID_INPUT: 'Correct the invalid input parameter and retry.',
    ISSUE_NOT_FOUND: 'Verify the Jira issueKey exists and is visible to the current user.',
    PERMISSION_DENIED: 'Verify Jira project permissions and app scopes; Dispatch never escalates to asApp().',
    PLAN_NOT_FOUND: 'Run plan-task on this issue first, or pass planJson directly.',
    JIRA_RATE_LIMITED: 'Jira rate limit reached; wait briefly and retry.',
    JIRA_API_ERROR: 'Temporary Jira API failure; retry shortly.',
    KVS_UNAVAILABLE: 'Forge KVS is temporarily unavailable; retry or pass stateless inputs where supported.',
    KVS_REVISION_CONFLICT: 'Latest state loaded—review it and retry on the latest revision.',
    INTERNAL_ERROR: 'Unexpected internal error; inspect Forge logs.',
  };

  return makeEnvelope(action, {
    ok: false,
    degraded: false,
    warnings: [],
    data: null,
    error: {
      code,
      message: String((err && err.message) || err || 'Unknown error'),
      retryable,
      hint: (isAppErr && err.hint) || defaultHints[code],
    },
    issueKey: meta.issueKey ?? null,
    projectKey: meta.projectKey ?? null,
    kvsKey: meta.kvsKey ?? null,
    startedAt: meta.startedAt ?? null,
    executedAt: meta.executedAt,
    durationMs: meta.durationMs,
  });
}

/**
 * 蓝图 §2.0 C：解析并校验 issueKey（显式 payload.issueKey 永远优先于 context）。
 * TODO([待核查-C1]): D1/D2 实测 Rovo Chat / MCP / Custom UI context 路径后更新候选链。
 */
function resolveIssueKey(payload, context) {
  if (payload && payload.issueKey !== undefined && typeof payload.issueKey !== 'string') {
    throw new AppError(
      'INVALID_INPUT',
      'issueKey must be a string.',
      false,
      'Provide an explicit issueKey such as PROJ-123.'
    );
  }
  const fromPayload = payload && typeof payload.issueKey === 'string' ? payload.issueKey.trim() : '';
  const fromContext = String(
    (context && context.extension && context.extension.issue && context.extension.issue.key) ||
      (context && context.jira && context.jira.issueKey) ||
      ''
  ).trim();

  const raw = fromPayload || fromContext;
  if (!raw) {
    throw new AppError(
      'INVALID_INPUT',
      'Missing issueKey and no Jira issue context found.',
      false,
      'Provide an explicit issueKey such as PROJ-123.'
    );
  }
  const normalized = raw.toUpperCase();
  if (!ISSUE_KEY_RE.test(normalized)) {
    throw new AppError(
      'INVALID_INPUT',
      `Invalid issueKey format: ${raw}`,
      false,
      'Expected format like PROJ-123 (uppercase letters/digits + hyphen + number).'
    );
  }
  return normalized;
}

/**
 * 蓝图 §2.0 C / §2.3：严格白名单校验 projectKey（防 JQL 注入）。
 */
function resolveProjectKey(payload, context, issueKey) {
  if (payload && payload.projectKey !== undefined && typeof payload.projectKey !== 'string') {
    throw new AppError(
      'INVALID_INPUT',
      'projectKey must be a string.',
      false,
      'Provide projectKey such as PROJ, or an issueKey such as PROJ-123.'
    );
  }
  let raw = payload && typeof payload.projectKey === 'string' ? payload.projectKey.trim() : '';
  if (!raw && issueKey) raw = issueKey.split('-')[0];
  if (!raw && context && context.extension && context.extension.project && context.extension.project.key) {
    raw = String(context.extension.project.key).trim();
  }
  if (!raw) {
    throw new AppError(
      'INVALID_INPUT',
      'Valid projectKey (or issueKey) is required.',
      false,
      'Provide projectKey such as PROJ, or an issueKey such as PROJ-123.'
    );
  }
  const normalized = raw.toUpperCase();
  if (!PROJECT_KEY_RE.test(normalized)) {
    throw new AppError(
      'INVALID_INPUT',
      `Invalid projectKey format: ${raw}`,
      false,
      'Expected uppercase project key matching ^[A-Z][A-Z0-9_]{1,19}$.'
    );
  }
  return normalized;
}

/**
 * 蓝图 §2.0 C：从 Jira REST API v3 ADF JSON 安全提取纯文本并按 maxChars 截断。
 * TODO(MERGE): 已有 dispatch/src/plan.js 已含同义实现，合入时直接导入复用。
 */
function extractPlainTextFromADF(node, maxChars = 4000) {
  const limit = typeof maxChars === 'number' && maxChars >= 0 ? maxChars : 4000;
  if (node === null || node === undefined) return '';
  if (typeof node === 'string') return node.slice(0, limit);
  if (typeof node !== 'object') return '';

  const blockTypes = new Set(['paragraph', 'heading', 'listItem', 'blockquote', 'codeBlock', 'rule']);
  const buf = [];
  let charLen = 0;

  function push(str) {
    if (!str || charLen >= limit) return;
    buf.push(str);
    charLen += str.length;
  }

  function walk(n) {
    if (charLen >= limit || n === null || n === undefined) return;
    if (typeof n === 'string') {
      push(n);
      return;
    }
    if (Array.isArray(n)) {
      for (const item of n) {
        if (charLen >= limit) break;
        walk(item);
      }
      return;
    }
    if (typeof n !== 'object') return;

    if (n.type === 'text' && typeof n.text === 'string') {
      push(n.text);
      return;
    }
    if (n.type === 'hardBreak') {
      push('\n');
      return;
    }
    if (Array.isArray(n.content)) {
      for (const child of n.content) {
        if (charLen >= limit) break;
        walk(child);
      }
    }
    if (blockTypes.has(n.type)) {
      push('\n');
    }
  }

  walk(node);
  return buf
    .join('')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, limit);
}

/**
 * 【缺口补齐函数 1】提取所有未关闭的 inward blocker key 列表（如 ['DISP-9', 'DISP-12']）。
 * 蓝图 §2.2 (R2_OPEN_BLOCKERS) 与 §2.4 (G3_BLOCKERS) 需要精确 key 列表用于 evidence；
 * 已有 dispatch/src/plan.js 与 workload.js 仅实现了返回数字的 countOpenInwardBlockers。
 */
function listOpenInwardBlockers(issuelinks) {
  if (!Array.isArray(issuelinks)) return [];
  const keys = [];
  const seen = new Set();

  for (const link of issuelinks) {
    if (!link || typeof link !== 'object') continue;
    const inwardIssue = link.inwardIssue;
    if (!inwardIssue || typeof inwardIssue !== 'object') continue;

    const inwardLabel =
      link.type && typeof link.type === 'object' && typeof link.type.inward === 'string'
        ? link.type.inward.toLowerCase()
        : '';
    if (!inwardLabel.includes('blocked by')) continue;

    const statusCatKey =
      inwardIssue.fields &&
      inwardIssue.fields.status &&
      inwardIssue.fields.status.statusCategory &&
      typeof inwardIssue.fields.status.statusCategory.key === 'string'
        ? inwardIssue.fields.status.statusCategory.key.toLowerCase()
        : '';

    // 缺失 statusCategory 时保守视为未完成，仅当明确为 done 才排除
    if (statusCatKey === 'done') continue;

    const key =
      typeof inwardIssue.key === 'string' && inwardIssue.key.trim()
        ? inwardIssue.key.trim().toUpperCase()
        : 'UNKNOWN-BLOCKER';
    if (!seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  return keys;
}

/**
 * 【缺口补齐函数 2】将简明多行 Markdown 转为最小合法 Atlassian Document Format (ADF v1)。
 * 蓝图 §2.4：acceptance-check 将验收摘要渲染为 ADF v1（供可复制建议文本使用，本构建不写 Jira）。
 * TODO([待核查-ADF1]): D5 在 Demo Site 实测 POST /rest/api/3/issue/{issueKey}/comment 校验通过。
 */
function markdownLinesToSimpleADF(markdownText) {
  const raw = typeof markdownText === 'string' ? markdownText : '';
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const content =
    lines.length === 0
      ? [{ type: 'paragraph', content: [{ type: 'text', text: 'Dispatch Acceptance Summary' }] }]
      : lines.map((line) => {
          const headingMatch = line.match(/^#{1,6}\s+(.+)$/);
          if (headingMatch) {
            return {
              type: 'heading',
              attrs: { level: 3 },
              content: [{ type: 'text', text: headingMatch[1] }],
            };
          }
          return {
            type: 'paragraph',
            content: [{ type: 'text', text: line }],
          };
        });

  return {
    version: 1,
    type: 'doc',
    content,
  };
}

function parseCsvList(csv, maxItems = 20) {
  if (typeof csv !== 'string' || !csv.trim()) return [];
  const items = [];
  for (const part of csv.split(',')) {
    const t = part.trim();
    if (!t) continue;
    items.push(t);
    if (items.length >= maxItems) break;
  }
  return items;
}

function dedupeStrings(list, maxItems = 12) {
  const out = [];
  const seen = new Set();
  for (const item of list || []) {
    const t = typeof item === 'string' ? item.trim() : '';
    if (!t) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * 默认 Forge Jira 客户端占位（未注入 mock 时抛出明确 TODO 错误，绝不编造未核查的 Forge API）。
 * TODO([待核查-S2]): 合入 dispatch/ 时复用修复后的 dispatch/src/jiraClient.js，且必须：
 *   1) 始终使用 api.asUser().requestJira(...)，严禁静默降级 asApp()；
 *   2) 按端点分段调用 route`/rest/api/3/issue/${issueKey}?fields=${fields}`，禁止单段 route`${path}`；
 *   3) 避免对已 stringify 的 body 做二次 JSON.stringify。
 */
function defaultUnwiredJiraRequest() {
  return async function unwiredJiraRequest(path) {
    throw new AppError(
      'INTERNAL_ERROR',
      `Forge Jira client not wired in standalone skeleton (requested: ${path}).`,
      false,
      'Inject deps.jiraRequest in unit tests, or wire dispatch/src/jiraClient.js (with segmented route fix) when merging.'
    );
  };
}

/**
 * 默认 Forge KVS 占位（未注入 mock 时抛 KVS_UNAVAILABLE，绝不编造未核查的 @forge/kvs 签名）。
 * TODO([待核查-K1]): 合入 dispatch/ 时直接复用 dispatch/src/kvsStore.js。
 */
function defaultUnwiredKvs() {
  return {
    async get() {
      throw new AppError(
        'KVS_UNAVAILABLE',
        'Forge KVS not wired in standalone skeleton.',
        true,
        'Inject deps.kvs in tests, or wire dispatch/src/kvsStore.js when merging.'
      );
    },
    async set() {
      throw new AppError(
        'KVS_UNAVAILABLE',
        'Forge KVS not wired in standalone skeleton.',
        true,
        'Inject deps.kvs in tests, or wire dispatch/src/kvsStore.js when merging.'
      );
    },
  };
}

module.exports = {
  SCHEMA_VERSION,
  MAX_REVIEWS,
  ISSUE_KEY_RE,
  PROJECT_KEY_RE,
  ERROR_CODES,
  AppError,
  kvsKeyFor,
  newEmptyRecord,
  makeEnvelope,
  envelopeOk,
  envelopeError,
  resolveIssueKey,
  resolveProjectKey,
  extractPlainTextFromADF,
  listOpenInwardBlockers,
  markdownLinesToSimpleADF,
  parseCsvList,
  dedupeStrings,
  defaultUnwiredJiraRequest,
  defaultUnwiredKvs,
};
