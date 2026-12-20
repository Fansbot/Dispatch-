'use strict';

/**
 * Dispatch — Jira REST 客户端（D3 真逻辑，夜班 2026-12-12；P0 清仓 09 修复）
 *
 * 依据蓝图 §2.0 C：始终 api.asUser().requestJira(route`...`)，严禁 asApp() 提权。
 * 本地/测试环境无 @forge/api 时不报错：默认 transport 懒加载，测试通过
 * makeForgeTransport(fakeApi) 在 Forge 边界注入假 api。
 *
 * [P0-1] Forge 的 route 标签会对「插值」做 encodeURIComponent。旧实现把整条 path
 * 作为单段插值：route`${path}`，导致 / -> %2F、? -> %3F，plan-task 必 404。
 * 修法：buildRoute(route, path) 按已知端点分段构造模板，静态段字面量、只插值
 * issueKey/projectKey/fields，未知路径 fail-closed 抛 INTERNAL_ERROR。
 *
 * [P0-2] body 的 JSON.stringify 只允许在 jiraClient 发生一次（Forge 边界）。
 * 调用方契约：传对象 body；string 仅作防御性透传，绝不二次编码。
 *
 * [待核查-S2] Rovo Chat / 外部 MCP / Issue Panel 三入口下 asUser 上下文行为待 D1 实测。
 */

class JiraError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = 'JiraError';
    this.code = code;
    this.status = status || null;
  }
}

function mapStatusToCode(status, path) {
  if (status === 400) return 'JIRA_API_ERROR';
  if (status === 401 || status === 403) return 'PERMISSION_DENIED';
  if (status === 404) return 'ISSUE_NOT_FOUND';
  if (status === 429) return 'JIRA_RATE_LIMITED';
  return 'JIRA_API_ERROR';
}

// 与 actions.js 同款白名单正则（大写规范化后校验）。
const ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]{1,19}-\d{1,10}$/;
const PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]{1,19}$/;

function invalidRoute(path, why) {
  return new JiraError('INTERNAL_ERROR', `buildRoute: ${why}: ${String(path)}`, null);
}

/**
 * buildRoute(route, path) -> Forge route 段（字符串）
 *
 * route: Forge 的 route 标签模板（注入假 api 时须实现同样语义：静态段原样拼接，
 *        每个插值 encodeURIComponent）。path: jiraRequest 收到的请求路径。
 *
 * 只允许下列 3 个已知只读端点；任何未知/畸形路径 fail-closed（不构造请求）。
 * 写路由（POST .../comment、PUT .../assignee）已于 2026-12-16 按指挥官裁决
 * 「先验后删」移除：全仓零调用方、write:jira-work 权限已裁剪，叙事只读，
 * 两条路径现与未知端点一样 fail-closed。
 * issueKey / projectKey 在进入模板前必须用 actions.js 同款正则校验。
 */
function buildRoute(route, path) {
  if (typeof route !== 'function') {
    throw invalidRoute(path, 'route tagged template unavailable');
  }
  const p = typeof path === 'string' ? path : '';

  // GET /rest/api/3/issue/{issueKey}?fields={fields}
  let m = p.match(/^\/rest\/api\/3\/issue\/([^/?]+)\?fields=(.*)$/);
  if (m) {
    const issueKey = m[1];
    const fields = m[2];
    if (!ISSUE_KEY_RE.test(issueKey)) throw invalidRoute(p, 'invalid issueKey');
    if (!/^[a-zA-Z0-9_,]+$/.test(fields)) throw invalidRoute(p, 'invalid fields');
    return route`/rest/api/3/issue/${issueKey}?fields=${fields}`;
  }

  // POST /rest/api/3/search/jql
  if (p === '/rest/api/3/search/jql') {
    return route`/rest/api/3/search/jql`;
  }

  // GET /rest/api/3/user/assignable/search?project={projectKey}&maxResults=50
  m = p.match(/^\/rest\/api\/3\/user\/assignable\/search\?project=([^&]+)&maxResults=50$/);
  if (m) {
    const projectKey = m[1];
    if (!PROJECT_KEY_RE.test(projectKey)) throw invalidRoute(p, 'invalid projectKey');
    return route`/rest/api/3/user/assignable/search?project=${projectKey}&maxResults=50`;
  }

  throw invalidRoute(p, 'unknown endpoint');
}

/** body 序列化：调用方契约传对象；string 已是序列化结果，原样透传不二次编码。 */
function serializeBody(body) {
  if (body === undefined) return undefined;
  if (typeof body === 'string') return body;
  return JSON.stringify(body);
}

/**
 * makeForgeTransport(api) -> (path, options) => Promise<Forge Response-like>
 * 唯一 JSON.stringify 边界在这里（Forge 请求前）；buildRoute 先做白名单与分段。
 */
function makeForgeTransport(api) {
  const a = api || {};
  // P0-1: 兼容 @forge/api ESM/CJS 互操作 { default: { asUser }, route }（route/asUser 可在顶层或 default）。
  const pick = (key) => {
    if (typeof a[key] === 'function') return a[key];
    const d = a.default;
    if (d && (typeof d === 'object' || typeof d === 'function') && typeof d[key] === 'function') return d[key];
    return undefined;
  };
  const routeFn = pick('route');
  const asUserFn = pick('asUser');
  return async (path, options = {}) => {
    const routePath = buildRoute(routeFn, path);
    const user = asUserFn ? asUserFn() : null;
    if (!user || typeof user.requestJira !== 'function') {
      throw new JiraError('INTERNAL_ERROR', 'makeForgeTransport: api.asUser().requestJira unavailable.', null);
    }
    const method = options.method || 'GET';
    const init = { method, headers: { Accept: 'application/json' } };
    if (method !== 'GET' && method !== 'HEAD') {
      init.headers['Content-Type'] = 'application/json';
      init.body = serializeBody(options.body);
    }
    return user.requestJira(routePath, init);
  };
}

/** 默认 Forge transport：懒加载 @forge/api，本地无此包时抛 INTERNAL_ERROR 而非崩溃。 */
function defaultTransport() {
  let api;
  try {
    // eslint-disable-next-line global-require
    api = require('@forge/api');
  } catch (_e) {
    throw new JiraError(
      'INTERNAL_ERROR',
      '@forge/api unavailable in this runtime (local test?) — inject makeForgeTransport(fakeApi) for tests.'
    );
  }
  return makeForgeTransport(api);
}

/** headers 可能是普通对象，也可能是 Headers（.get）；两种都支持。 */
function readHeader(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') {
    const v = headers.get(name);
    return v === null || v === undefined ? undefined : v;
  }
  const lower = name.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) return headers[k];
  }
  return undefined;
}

/**
 * makeJiraRequest({transport, sleep, now}) -> async jiraRequest(path, options)
 * - transport(path, options) 返回 Forge Response-like {status, headers?, json(), text()}
 *   或测试里直接返回已解析 JSON 对象（无 status 字段时视为 200 数据）。
 * - 429：剩余预算 >1500ms 时按 Retry-After（封顶 2s）重试 1 次。
 * - >=500：预算允许重试 1 次。
 * - 401/403 -> PERMISSION_DENIED；404 -> ISSUE_NOT_FOUND；其余非 2xx -> JIRA_API_ERROR。
 * options: {method, body(object), deadlineMs(绝对时间戳)}
 */
function makeJiraRequest(opts = {}) {
  const transport = opts.transport || null;
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = opts.now || (() => Date.now());
  let resolvedTransport = transport;

  async function attempt(path, options) {
    if (!resolvedTransport) resolvedTransport = defaultTransport();
    const res = await resolvedTransport(path, options);
    if (res && typeof res === 'object' && typeof res.status === 'number') {
      let data = null;
      if (res.status !== 204) {
        try {
          data = typeof res.json === 'function' ? await res.json() : null;
        } catch (_e) {
          data = null;
        }
      }
      return { status: res.status, headers: res.headers || {}, data };
    }
    // 注入式假 transport 直接返回数据
    return { status: 200, headers: {}, data: res };
  }

  return async function jiraRequest(path, options = {}) {
    const deadlineMs = options.deadlineMs || null;
    const budgetLeft = () => (deadlineMs ? deadlineMs - now() : Infinity);

    let lastErr = null;
    for (let i = 0; i < 2; i += 1) {
      let r;
      try {
        r = await attempt(path, options);
      } catch (e) {
        if (e instanceof JiraError) throw e;
        lastErr = new JiraError('JIRA_API_ERROR', `Jira request failed: ${e && e.message}`, null);
        if (i === 0 && budgetLeft() > 1500) {
          await sleep(300);
          continue;
        }
        throw lastErr;
      }
      if (r.status >= 200 && r.status < 300) return r.data;

      const code = mapStatusToCode(r.status, path);
      const detail =
        (r.data && (r.data.errorMessages || []).join('; ')) ||
        (r.data && r.data.message) ||
        `HTTP ${r.status}`;
      lastErr = new JiraError(code, `Jira ${options.method || 'GET'} ${path} -> ${r.status}: ${detail}`, r.status);

      const retryable = r.status === 429 || r.status >= 500;
      if (i === 0 && retryable && budgetLeft() > 1500) {
        let wait = 500;
        if (r.status === 429) {
          const ra = Number(readHeader(r.headers, 'retry-after') || 1);
          wait = Math.min(2000, Math.max(200, (Number.isFinite(ra) ? ra : 1) * 1000));
        }
        if (budgetLeft() > wait + 500) {
          await sleep(wait);
          continue;
        }
      }
      throw lastErr;
    }
    throw lastErr || new JiraError('JIRA_API_ERROR', 'Jira request failed', null);
  };
}

module.exports = {
  JiraError,
  buildRoute,
  makeForgeTransport,
  makeJiraRequest,
  mapStatusToCode,
};
