'use strict';

/**
 * Dispatch D7 — panelResolver（真实 resolver 工厂，原型副本）
 *
 * 依据 d7-panel-plan-r2.md §2.1/§2.2/§2.3：5 端点统一 envelope、context 优先的
 * issueKey 提取、默认不写 Jira、expectedRevision 预检冲突、写后读回权威 kvsRecord。
 *
 * 本文件依赖纯注入（deps.actions / deps.kvsStore），可零 Forge 依赖在 Node 下单测。
 * handler 为 manifest 指向的懒加载入口：仅在被真实 invoke 时才 require actions/kvsStore。
 * [未核销] Forge lint / deploy / @forge/bridge 实机（见任务交付说明）。
 */

var stateLib = require('./panelState.js');

var ACTION = Object.freeze({
  GET: 'get-panel-state',
  PLAN: 'plan-task',
  REVIEW: 'review-plan',
  WORKLOAD: 'check-workload',
  ACCEPTANCE: 'acceptance-check',
});

var ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]{1,19}-\d{1,10}$/;

function projectKeyOf(issueKey) {
  var s = String(issueKey || '');
  return s.indexOf('-') > 0 ? s.split('-')[0].toUpperCase() : null;
}

function kvsKeyOf(issueKey) {
  return issueKey ? 'dispatch:issue:' + issueKey : null;
}

function normalizeReq(req, context) {
  if (req && typeof req === 'object' && ('payload' in req || 'context' in req)) {
    return { payload: req.payload || {}, context: req.context || context || {} };
  }
  return { payload: req || {}, context: context || {} };
}

function validIssueKey(value) {
  if (typeof value !== 'string') return null;
  var k = value.trim().toUpperCase();
  return ISSUE_KEY_RE.test(k) ? k : null;
}

/** 多路径提取 context 中的 issueKey；payload 与 context 不一致一律 INVALID_INPUT。 */
function extractIssueKey(payload, context) {
  var c = context || {};
  var ext = c.extension || {};
  var candidates = [
    ext.issue && ext.issue.key,
    ext.issueKey,
    c.issueKey,
    c.jira && c.jira.issueKey,
    c.issue && c.issue.key,
  ];

  var contextKey = null;
  for (var i = 0; i < candidates.length; i += 1) {
    contextKey = validIssueKey(candidates[i]);
    if (contextKey) break;
  }

  var rawPayload = payload && payload.issueKey;
  if (typeof rawPayload === 'string' && rawPayload.trim() && !validIssueKey(rawPayload)) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: 'Invalid payload.issueKey format: ' + rawPayload,
    };
  }
  var payloadKey = validIssueKey(rawPayload);

  if (contextKey && payloadKey && contextKey !== payloadKey) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: 'payload.issueKey (' + payloadKey + ') does not match the Jira issue in context (' + contextKey + ').',
    };
  }

  var value = contextKey || payloadKey;
  if (!value) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: 'Missing or invalid issueKey; no Jira issue context was found.',
    };
  }
  return { ok: true, value: value };
}

/** 只读载荷净化：剔除 method/action 控制字段与三写参；本构建无 Jira 写，写参绝不下传。 */
function sanitizeWritePayload(payload, issueKey) {
  var p = Object.assign({}, payload || {}, { issueKey: issueKey });
  delete p.method;
  delete p.action;
  delete p.assignToAccountId;
  delete p.assignTopCandidate;
  delete p.postJiraComment;
  return p;
}

var FORBIDDEN_WRITE_KEYS = Object.freeze([
  'assignToAccountId', 'assignTopCandidate', 'postJiraComment',
]);

/** 未核销写流守卫：带 Jira 写参的 payload 绝不进入 action / Jira transport。 */
function hasWriteIntent(payload) {
  if (!payload || typeof payload !== 'object') return false;
  return FORBIDDEN_WRITE_KEYS.some(function (k) {
    return Object.prototype.hasOwnProperty.call(payload, k);
  });
}

function errorEnvelope(action, code, message, retryable, issueKey, record, hint) {
  return stateLib.makeEnvelope(action, {
    ok: false,
    data: null,
    kvsRecord: record || null,
    error: stateLib.makeError(code, message, hint, retryable),
    issueKey: issueKey || null,
  });
}

function createPanelResolver(deps) {
  var d = deps || {};
  var actions = d.actions || {};
  var kvsStore = d.kvsStore || null;

  async function readRecord(issueKey) {
    if (!kvsStore || typeof kvsStore.getRecord !== 'function') {
      var e = new Error('kvsStore.getRecord is not available');
      e.code = 'KVS_UNAVAILABLE';
      throw e;
    }
    var rec = await kvsStore.getRecord(issueKey);
    return rec || null;
  }

  async function safeRead(issueKey) {
    try { return await readRecord(issueKey); } catch (_err) { return null; }
  }

  async function precheckWrite(action, issueKey, payload) {
    var record;
    try {
      record = await readRecord(issueKey);
    } catch (_err) {
      return {
        error: errorEnvelope(
          action, 'KVS_UNAVAILABLE',
          'Storage temporarily unavailable. Could not load saved workflow state.',
          true, issueKey, null, 'Retry shortly.'
        ),
      };
    }
    var currentRevision = record ? (record.revision || 0) : 0;
    var expected = payload.expectedRevision;
    if (expected !== undefined && expected !== null && Number(expected) !== currentRevision) {
      return {
        error: errorEnvelope(
          action, 'KVS_REVISION_CONFLICT',
          'State was updated in another client (now rev #' + currentRevision + ').',
          true, issueKey, record,
          'Latest state loaded—review before retrying.'
        ),
      };
    }
    return { record: record };
  }

  async function withReadback(action, res, issueKey, extraWarnings) {
    var warnings = (res && Array.isArray(res.warnings)) ? res.warnings.slice() : [];
    var degraded = Boolean(res && res.degraded);
    var record = null;
    try {
      record = await readRecord(issueKey);
    } catch (_err) {
      degraded = true;
      warnings.push('KVS_READBACK_FAILED');
    }
    if (Array.isArray(extraWarnings)) warnings = warnings.concat(extraWarnings);
    var ok = res ? res.ok !== false : false;
    return Object.assign({}, res || {}, {
      schemaVersion: stateLib.SCHEMA_VERSION,
      ok: ok,
      action: action,
      degraded: degraded,
      warnings: warnings,
      kvsRecord: record,
      data: res && 'data' in res ? res.data : null,
      error: res && res.error ? res.error : null,
      meta: Object.assign({}, (res && res.meta) || {}, {
        issueKey: issueKey,
        projectKey: projectKeyOf(issueKey),
        kvsKey: kvsKeyOf(issueKey),
      }),
    });
  }

  async function getPanelState(req, context) {
    var n = normalizeReq(req, context);
    var key = extractIssueKey(n.payload, n.context);
    if (!key.ok) {
      return errorEnvelope(ACTION.GET, 'INVALID_INPUT', key.message, false, null, null,
        'Provide a valid issueKey or open the panel from a Jira issue.');
    }
    var record;
    try {
      record = await readRecord(key.value);
    } catch (_err) {
      return errorEnvelope(
        ACTION.GET, 'KVS_UNAVAILABLE',
        'Storage temporarily unavailable. Could not load saved workflow state.',
        true, key.value, null, 'Retry shortly.'
      );
    }
    return stateLib.makeEnvelope(ACTION.GET, {
      ok: true,
      data: { record: record, stage: stateLib.normalizeStage(record) },
      kvsRecord: record,
      issueKey: key.value,
      projectKey: projectKeyOf(key.value),
      kvsKey: kvsKeyOf(key.value),
    });
  }

  /** 写端点：预检 expectedRevision -> 下传 action -> action 冲突不得吞成 INTERNAL_ERROR。 */
  function conflictEnvelope(action, issueKey, err) {
    return errorEnvelope(
      action, 'KVS_REVISION_CONFLICT',
      String((err && err.message) || 'State was updated in another client.'),
      true, issueKey, (err && err.kvsRecord) || null,
      'Latest state loaded—review before retrying.'
    );
  }

  function wrapWrite(action, method, actionName) {
    return async function writeEndpoint(req, context) {
      var n = normalizeReq(req, context);
      var key = extractIssueKey(n.payload, n.context);
      if (!key.ok) {
        return errorEnvelope(action, 'INVALID_INPUT', key.message, false, null, null,
          'Provide a valid issueKey or open the panel from a Jira issue.');
      }
      var issueKey = key.value;
      var pre = await precheckWrite(action, issueKey, n.payload);
      if (pre.error) return pre.error;

      // P0④ 等价守卫：Panel 尚未在真实 Jira 站点核销。带写意图的请求一律拦截，
      // 返回只读/Mock 语义（PERMISSION_DENIED），不调用 action、不产生任何 Jira 写。
      if (hasWriteIntent(n.payload)) {
        return errorEnvelope(
          action, 'PERMISSION_DENIED',
          'Write intent withheld: this build is read-only and the panel is not yet verified on a live Jira site.',
          false, issueKey, await safeRead(issueKey),
          'No Jira write was performed; rerun without write parameters.'
        );
      }

      var fn = actions[actionName];
      if (typeof fn !== 'function') {
        return errorEnvelope(action, 'INTERNAL_ERROR',
          'Action "' + actionName + '" is not wired in this runtime.',
          false, issueKey, await safeRead(issueKey), 'Check the resolver dependency injection.');
      }

      // expectedRevision 随 payload 下传，由 kvsStore.updateRecord 在写前再比对一次。
      var payload = sanitizeWritePayload(n.payload, issueKey);
      var res;
      try {
        res = await fn(payload, n.context);
      } catch (err) {
        if (err && err.code === 'KVS_REVISION_CONFLICT') {
          return Object.assign(conflictEnvelope(action, issueKey, err), {
            kvsRecord: err.kvsRecord || await safeRead(issueKey),
          });
        }
        return errorEnvelope(action, 'INTERNAL_ERROR',
          'Action failed: ' + String((err && err.message) || err),
          true, issueKey, await safeRead(issueKey), 'Retry or reload the panel.');
      }
      if (res && res.ok === false && res.error && res.error.code === 'KVS_REVISION_CONFLICT') {
        return Object.assign(conflictEnvelope(action, issueKey, res.error), {
          kvsRecord: res.kvsRecord || await safeRead(issueKey),
        });
      }
      return withReadback(action, res, issueKey, []);
    };
  }

  /** 只读端点：不做 expectedRevision 预检；旧 rev 点 Workload 绝不误报冲突。 */
  async function checkWorkloadEndpoint(req, context) {
    var n = normalizeReq(req, context);
    var key = extractIssueKey(n.payload, n.context);
    if (!key.ok) {
      return errorEnvelope(ACTION.WORKLOAD, 'INVALID_INPUT', key.message, false, null, null,
        'Provide a valid issueKey or open the panel from a Jira issue.');
    }
    var fn = actions.checkWorkload;
    if (typeof fn !== 'function') {
      return errorEnvelope(ACTION.WORKLOAD, 'INTERNAL_ERROR',
        'Action "checkWorkload" is not wired in this runtime.',
        false, key.value, await safeRead(key.value), 'Check the resolver dependency injection.');
    }
    try {
      var res = await fn(sanitizeWritePayload(n.payload, key.value), n.context);
      return withReadback(ACTION.WORKLOAD, res, key.value, []);
    } catch (err) {
      return errorEnvelope(ACTION.WORKLOAD, 'INTERNAL_ERROR',
        'Action failed: ' + String((err && err.message) || err),
        true, key.value, await safeRead(key.value), 'Retry or reload the panel.');
    }
  }

  var endpoints = {
    getPanelState: getPanelState,
    runPlanTask: wrapWrite(ACTION.PLAN, 'runPlanTask', 'planTask'),
    runReviewPlan: wrapWrite(ACTION.REVIEW, 'runReviewPlan', 'reviewPlan'),
    runCheckWorkload: checkWorkloadEndpoint,
    runAcceptanceCheck: wrapWrite(ACTION.ACCEPTANCE, 'runAcceptanceCheck', 'acceptanceCheck'),
  };

  var METHOD_ALIASES = Object.freeze({
    'plan-task': 'runPlanTask',
    'review-plan': 'runReviewPlan',
    'check-workload': 'runCheckWorkload',
    'acceptance-check': 'runAcceptanceCheck',
    'get-panel-state': 'getPanelState',
  });

  async function invoke(method, payload, context) {
    var name = METHOD_ALIASES[method] || method;
    var fn = endpoints[name];
    if (typeof fn !== 'function') {
      return errorEnvelope(String(method || 'unknown'), 'INVALID_INPUT',
        'Unknown panel method: ' + String(method), false, null, null,
        'Use one of the five documented panel endpoints.');
    }
    return fn(payload || {}, context || {});
  }

  return {
    getPanelState: endpoints.getPanelState,
    runPlanTask: endpoints.runPlanTask,
    runReviewPlan: endpoints.runReviewPlan,
    runCheckWorkload: endpoints.runCheckWorkload,
    runAcceptanceCheck: endpoints.runAcceptanceCheck,
    invoke: invoke,
    extractIssueKey: extractIssueKey,
    sanitizeWritePayload: sanitizeWritePayload,
  };
}

// ---- manifest 指向的真实 @forge/resolver handler -----------------------------
var cachedResolver = null;

function lazyResolver() {
  if (!cachedResolver) {
    var actions = require('./actions.js');
    var store = require('./kvsStore.js');
    cachedResolver = createPanelResolver({
      actions: {
        planTask: actions.planTask,
        reviewPlan: actions.reviewPlan,
        checkWorkload: actions.checkWorkload,
        acceptanceCheck: actions.acceptanceCheck,
      },
      kvsStore: store.makeKvsStore({}),
    });
  }
  return cachedResolver;
}

var cachedForgeHandler = null;

/**
 * 真用 @forge/resolver：define 五个端点（函数 key 即前端 invoke('getPanelState', payload)
 * 直达的 method），exports.handler 暴露 getDefinitions() 产物给 manifest。
 * 全部懒加载：本地 require 本模块不触发 Forge 运行时，不崩。
 */
function forgeHandler() {
  if (!cachedForgeHandler) {
    // eslint-disable-next-line global-require
    var ForgeResolver = require('@forge/resolver').default;
    var core = lazyResolver();
    var resolver = new ForgeResolver();
    resolver.define('getPanelState', function (req) { return core.getPanelState(req); });
    resolver.define('runPlanTask', function (req) { return core.runPlanTask(req); });
    resolver.define('runReviewPlan', function (req) { return core.runReviewPlan(req); });
    resolver.define('runCheckWorkload', function (req) { return core.runCheckWorkload(req); });
    resolver.define('runAcceptanceCheck', function (req) { return core.runAcceptanceCheck(req); });
    cachedForgeHandler = resolver.getDefinitions();
  }
  return cachedForgeHandler;
}

module.exports = {
  ACTION: ACTION,
  createPanelResolver: createPanelResolver,
  extractIssueKey: extractIssueKey,
  sanitizeWritePayload: sanitizeWritePayload,
  forgeHandler: forgeHandler,
};

// getter：handler 本身就是 resolver.getDefinitions() 产物（首次访问才构建）。
Object.defineProperty(module.exports, 'handler', {
  enumerable: true,
  get: forgeHandler,
});
