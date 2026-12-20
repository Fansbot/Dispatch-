'use strict';

/**
 * =============================================================================
 * Dispatch — Forge API Mock 测试桩（test/mocks/forge-mocks.js）
 * =============================================================================
 * 对应蓝图章节：
 *   ~/workspace/ai-office/quota-burn/01-codegeist-blueprint.md
 *     - §2.0  统一包络 Envelope & KVS 记录结构
 *     - §5.3  单元测试矩阵（零依赖 `node:test`，mock 掉 Forge Jira API / KVS / Resolver）
 *
 * 设计原则：
 *   - 零外部依赖、零网络调用；
 *   - 完整记录每次 Jira/KVS 调用（calls 数组），供测试断言「校验失败 0 次 HTTP 调用」及请求体格式；
 *   - 模拟 `@forge/resolver` 的 `Resolver` 接口，验证 `src/panelResolver.js` 端点注册与分发。
 *
 * 待核查 API 清单（查什么、去哪查）：
 *   - [待核查-S2] `@forge/api` 的 `api.asUser().requestJira(route\`...\`, opts)` 响应对象结构
 *       查什么：真实 Forge Response 的 `status`、`headers.get(...)`、`json()` 行为
 *       去哪查：Atlassian Forge Docs > Product fetch API (`@forge/api`)
 *   - [待核查-K1] `@forge/kvs` 的 `kvs.get(key)` / `kvs.set(key, val)` 异常类型与字节限制
 *       查什么：未命中键返回 `undefined` 还是 `null`、超限报错码
 *       去哪查：Atlassian Forge Docs > Storage / KVS (`@forge/kvs`)
 *   - [待核查-P2] `@forge/resolver` 的 `Resolver.define(name, handler)` 回调参数结构
 *       查什么：确认回调参数是否为 `({ payload, context })` 及 `getDefinitions()` 返回值类型
 *       去哪查：Atlassian Forge Docs > Custom UI Resolver (`@forge/resolver`)
 * =============================================================================
 */

const { AppError } = require('../../src/_shared.js');

/**
 * 构造可记录调用轨迹的假 jiraRequest（模拟已经过 dispatch/src/jiraClient.js 封装的调用接口）。
 * @param {function} responder - `(path, options) => Promise<any> | any`
 */
function createMockJiraRequest(responder) {
  const calls = [];
  async function jiraRequest(path, options = {}) {
    calls.push({ path, options });
    if (typeof responder === 'function') {
      return responder(path, options);
    }
    throw new AppError('INTERNAL_ERROR', `No mock responder configured for ${path}`);
  }
  jiraRequest.calls = calls;
  return jiraRequest;
}

/**
 * 构造内存版假 `@forge/kvs`（深拷贝防引用污染，支持按需注入 get/set 故障）。
 */
function createMockKvs(initialEntries = {}, opts = {}) {
  const store = new Map();
  for (const [k, v] of Object.entries(initialEntries || {})) {
    store.set(k, JSON.parse(JSON.stringify(v)));
  }
  const calls = [];

  return {
    async get(key) {
      calls.push({ op: 'get', key });
      if (opts.failGet) {
        throw new Error(typeof opts.failGet === 'string' ? opts.failGet : 'Mock KVS get failure');
      }
      return store.has(key) ? JSON.parse(JSON.stringify(store.get(key))) : undefined;
    },
    async set(key, value) {
      calls.push({ op: 'set', key, value: JSON.parse(JSON.stringify(value)) });
      if (opts.failSet) {
        throw new Error(typeof opts.failSet === 'string' ? opts.failSet : 'Mock KVS set failure');
      }
      store.set(key, JSON.parse(JSON.stringify(value)));
    },
    _store: store,
    _calls: calls,
  };
}

/**
 * 模拟 `@forge/resolver` 的 Resolver 类（供 `buildForgeResolver({ ResolverClass })` 注入测试）。
 * TODO([待核查-P2]): 与真实 `@forge/resolver` 的 `define` / `getDefinitions` 签名保持核对。
 */
function createMockResolverClass() {
  return class MockForgeResolver {
    constructor() {
      this._defs = new Map();
    }
    define(name, fn) {
      this._defs.set(name, fn);
    }
    getDefinitions() {
      const defs = this._defs;
      const dispatcher = async (req, context) => {
        const fnKey = req && req.call && req.call.functionKey;
        const fn = defs.get(fnKey);
        if (!fn) {
          throw new Error(`MockForgeResolver: unknown functionKey "${fnKey}"`);
        }
        return fn({ payload: (req && req.call && req.call.payload) || {}, context: context || {} });
      };
      dispatcher._definedKeys = () => Array.from(defs.keys());
      return dispatcher;
    }
  };
}

function makeAdf(text) {
  return {
    version: 1,
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  };
}

function makeBlockedLink(blockerKey, statusCategoryKey = 'indeterminate') {
  return {
    type: { inward: 'is blocked by', outward: 'blocks' },
    inwardIssue: {
      key: blockerKey,
      fields: {
        status: {
          name: statusCategoryKey === 'done' ? 'Done' : 'In Progress',
          statusCategory: { key: statusCategoryKey },
        },
      },
    },
  };
}

function makeJiraIssue(overrides = {}) {
  const { key = 'DISP-42', ...fieldOverrides } = overrides;
  return {
    key,
    fields: {
      summary: 'Implement deterministic dispatch workflow',
      description: makeAdf('Detailed specification with clear scope and deliverables.'),
      issuetype: { name: 'Story' },
      priority: { name: 'Medium' },
      status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
      labels: [],
      components: [],
      assignee: { accountId: 'u-alice', displayName: 'Alice Chen' },
      subtasks: [
        { key: 'DISP-43', fields: { summary: 'Subtask 1', status: { statusCategory: { key: 'done' } } } },
        { key: 'DISP-44', fields: { summary: 'Subtask 2', status: { statusCategory: { key: 'done' } } } },
      ],
      issuelinks: [],
      comment: {
        comments: [
          { body: makeAdf('Merged PR #128 and verified all unit tests passed.') },
        ],
      },
      resolution: null,
      updated: '2026-12-12T10:00:00.000Z',
      ...fieldOverrides,
    },
  };
}

function makeValidPlan(overrides = {}) {
  return {
    planId: 'plan-DISP-42-1765533600000',
    issueSnapshot: {
      issueKey: 'DISP-42',
      projectKey: 'DISP',
      summary: 'Implement deterministic dispatch workflow',
      issueType: 'Story',
      priority: 'Medium',
      status: 'In Progress',
      currentAssignee: 'Alice Chen',
      updated: '2026-12-12T10:00:00.000Z',
      existingSubtasksCount: 2,
      openBlockersCount: 0,
    },
    taskCategory: 'FEATURE',
    complexity: { score: 45, tier: 'M', factors: [] },
    stages: [
      { id: 'S1_PLAN', order: 1, phase: 'PLAN', role: 'Planner', objective: 'Plan', deliverable: 'Spec', dependsOn: [], exitCriteria: ['Confirmed'] },
      { id: 'S2_REVIEW', order: 2, phase: 'REVIEW', role: 'Reviewer', objective: 'Review', deliverable: 'Verdict', dependsOn: ['S1_PLAN'], exitCriteria: ['Zero P0'] },
      { id: 'S3_EXECUTE', order: 3, phase: 'EXECUTE', role: 'Implementer', objective: 'Build', deliverable: 'PR', dependsOn: ['S2_REVIEW'], exitCriteria: ['Tests pass'] },
      { id: 'S4_VERIFY', order: 4, phase: 'VERIFY', role: 'Verifier', objective: 'Verify', deliverable: 'Sign-off', dependsOn: ['S3_EXECUTE'], exitCriteria: ['Gates pass'] },
    ],
    acceptanceCriteria: [
      { id: 'AC-1', text: 'Unit test coverage passes with 0 failures', source: 'ISSUE_DESCRIPTION' },
      { id: 'AC-2', text: 'Issue panel renders synced KVS state within 2s', source: 'ISSUE_DESCRIPTION' },
    ],
    assigneeRecommendation: {
      topCandidate: { accountId: 'u-alice', displayName: 'Alice Chen', weightedScore: 2.0, loadLevel: 'LOW' },
      alternativesCount: 1,
      basis: 'Lowest weighted workload',
    },
    assignmentApplied: false,
    persisted: true,
    nextStepHint: 'Run review-plan on DISP-42 before starting execution.',
    ...overrides,
  };
}

module.exports = {
  createMockJiraRequest,
  createMockKvs,
  createMockResolverClass,
  makeAdf,
  makeBlockedLink,
  makeJiraIssue,
  makeValidPlan,
};
