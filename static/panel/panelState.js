(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DispatchPanelState = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Dispatch D7 Panel — 纯逻辑层（浏览器 + Node 共用，零外部依赖）
  // 六态 / 4 节点进度 / 按钮矩阵 / 复杂度 / 风险计数 / MC 防漂绿 / envelope 解析。
  // 依据 d7-panel-plan-r2.md §1.3 / §1.4 / §1.5 / §2.2 / §3.1。

  var SCHEMA_VERSION = '1.0';

  var STAGES = Object.freeze({
    NO_RECORD: 'NO_RECORD',
    PLANNED: 'PLANNED',
    REVIEWED: 'REVIEWED',
    PENDING_SIGNOFF: 'PENDING_SIGNOFF',
    ACCEPTED: 'ACCEPTED',
    REWORK_REQUIRED: 'REWORK_REQUIRED',
  });

  var NODE_IDS = Object.freeze(['PLAN', 'REVIEW', 'SIGNOFF', 'ACCEPTED']);
  var NODE_LABELS = Object.freeze({
    PLAN: 'Plan',
    REVIEW: 'Review',
    SIGNOFF: 'Signoff Gate',
    ACCEPTED: 'Accepted',
  });

  var STAGE_META = Object.freeze({
    NO_RECORD: Object.freeze({ label: 'NOT STARTED', tone: 'neutral' }),
    PLANNED: Object.freeze({ label: 'PLANNED', tone: 'blue' }),
    REVIEWED: Object.freeze({ label: 'REVIEWED', tone: 'teal' }),
    PENDING_SIGNOFF: Object.freeze({ label: 'PENDING SIGNOFF', tone: 'amber' }),
    ACCEPTED: Object.freeze({ label: 'ACCEPTED', tone: 'green' }),
    REWORK_REQUIRED: Object.freeze({ label: 'REWORK REQUIRED', tone: 'red' }),
  });

  // 每态 4 节点 [state, hint, tone]；state: complete/current/pending/blocked。
  // 顺序：PLAN / REVIEW / SIGNOFF / ACCEPTED。
  var PROGRESS_MAP = Object.freeze({
    NO_RECORD: [
      ['pending', '', 'neutral'], ['pending', '', 'neutral'],
      ['pending', '', 'neutral'], ['pending', '', 'neutral'],
    ],
    PLANNED: [
      ['complete', '', 'green'], ['current', 'Review next', 'blue'],
      ['pending', '', 'neutral'], ['pending', '', 'neutral'],
    ],
    REVIEWED: [
      ['complete', '', 'green'], ['complete', '', 'green'],
      ['pending', 'Gate pending', 'neutral'], ['pending', '', 'neutral'],
    ],
    PENDING_SIGNOFF: [
      ['complete', '', 'green'], ['complete', '', 'green'],
      ['current', 'Human signoff', 'amber'], ['pending', '', 'neutral'],
    ],
    ACCEPTED: [
      ['complete', '', 'green'], ['complete', '', 'green'],
      ['complete', '', 'green'], ['complete', '', 'green'],
    ],
    REWORK_REQUIRED: [
      ['complete', '', 'green'], ['blocked', 'Rework', 'red'],
      ['pending', '', 'neutral'], ['pending', '', 'neutral'],
    ],
  });

  // R2 §3.1 按钮状态机：primary 随 stage 切换，其余一律 secondary。
  var BUTTON_MATRIX = Object.freeze({
    NO_RECORD: Object.freeze({
      plan: Object.freeze({ variant: 'primary', label: 'Plan Task' }),
      review: Object.freeze({ variant: 'secondary', label: 'Review' }),
      workload: Object.freeze({ variant: 'secondary', label: 'Workload' }),
      accept: Object.freeze({ variant: 'secondary', label: 'Accept' }),
    }),
    PLANNED: Object.freeze({
      plan: Object.freeze({ variant: 'secondary', label: 'Re-Plan' }),
      review: Object.freeze({ variant: 'primary', label: 'Review' }),
      workload: Object.freeze({ variant: 'secondary', label: 'Workload' }),
      accept: Object.freeze({ variant: 'secondary', label: 'Accept' }),
    }),
    REVIEWED: Object.freeze({
      plan: Object.freeze({ variant: 'secondary', label: 'Re-Plan' }),
      review: Object.freeze({ variant: 'secondary', label: 'Re-Review' }),
      workload: Object.freeze({ variant: 'secondary', label: 'Workload' }),
      accept: Object.freeze({ variant: 'primary', label: 'Accept' }),
    }),
    PENDING_SIGNOFF: Object.freeze({
      plan: Object.freeze({ variant: 'secondary', label: 'Re-Plan' }),
      review: Object.freeze({ variant: 'secondary', label: 'Re-Review' }),
      workload: Object.freeze({ variant: 'secondary', label: 'Workload' }),
      accept: Object.freeze({ variant: 'primary', label: 'Re-Check' }),
    }),
    REWORK_REQUIRED: Object.freeze({
      plan: Object.freeze({ variant: 'primary', label: 'Re-Plan' }),
      review: Object.freeze({ variant: 'secondary', label: 'Re-Review' }),
      workload: Object.freeze({ variant: 'secondary', label: 'Workload' }),
      accept: Object.freeze({ variant: 'secondary', label: 'Re-Check' }),
    }),
    ACCEPTED: Object.freeze({
      plan: Object.freeze({ variant: 'secondary', label: 'Re-Plan' }),
      review: Object.freeze({ variant: 'secondary', label: 'Re-Review' }),
      workload: Object.freeze({ variant: 'secondary', label: 'Workload' }),
      accept: Object.freeze({ variant: 'secondary', label: 'Re-Check' }),
    }),
  });

  var VALID_STAGES = Object.keys(STAGES).map(function (k) { return STAGES[k]; });
  var VALID_TIERS = ['S', 'M', 'L', 'XL'];
  var VALID_STATUSES = ['PASS', 'FAIL', 'NEEDS_HUMAN_VERIFY', 'SKIPPED', 'WARN'];
  var VALID_ERROR_CODES = [
    'INVALID_INPUT', 'ISSUE_NOT_FOUND', 'PERMISSION_DENIED', 'PLAN_NOT_FOUND',
    'KVS_REVISION_CONFLICT', 'JIRA_RATE_LIMITED', 'JIRA_API_ERROR',
    'KVS_UNAVAILABLE', 'INTERNAL_ERROR',
  ];

  function normalizeStage(record) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return STAGES.NO_RECORD;
    var s = typeof record.stage === 'string' ? record.stage.toUpperCase() : '';
    return VALID_STAGES.indexOf(s) !== -1 ? s : STAGES.NO_RECORD;
  }

  function getStageMeta(stage) {
    var s = normalizeStage({ stage: stage });
    return Object.assign({ stage: s }, STAGE_META[s]);
  }

  function getProgress(stage) {
    var s = normalizeStage({ stage: stage });
    var spec = PROGRESS_MAP[s] || PROGRESS_MAP[STAGES.NO_RECORD];
    var nodes = NODE_IDS.map(function (id, i) {
      return {
        id: id,
        label: NODE_LABELS[id],
        state: spec[i][0],
        hint: spec[i][1],
        tone: spec[i][2],
      };
    });
    return {
      stage: s,
      badge: STAGE_META[s].label,
      tone: STAGE_META[s].tone,
      nodes: nodes,
    };
  }

  function getButtonStates(stage) {
    var s = normalizeStage({ stage: stage });
    return JSON.parse(JSON.stringify(BUTTON_MATRIX[s] || BUTTON_MATRIX[STAGES.NO_RECORD]));
  }

  function primaryAction(stage) {
    var m = getButtonStates(stage);
    var keys = ['plan', 'review', 'workload', 'accept'];
    for (var i = 0; i < keys.length; i += 1) {
      if (m[keys[i]].variant === 'primary') return keys[i];
    }
    return null;
  }

  // 与 src/plan.js 后端真实分档对齐（R2 终审条件 4 / P1-4）：<=30 S / <=55 M / <=80 L / >80 XL。
  function fallbackTier(score) {
    if (score <= 30) return 'S';
    if (score <= 55) return 'M';
    if (score <= 80) return 'L';
    return 'XL';
  }

  // 后端 tier 优先；仅当后端未输出合法档位时才用缺省区间 S/M/L/XL。
  function formatComplexity(value) {
    var c = value && typeof value === 'object' && value.complexity ? value.complexity : value;
    if (!c || typeof c !== 'object' || Array.isArray(c)) return null;
    var num = Number(c.score);
    if (!Number.isFinite(num)) return null;
    var score = Math.max(1, Math.min(100, Math.round(num)));
    var rawTier = typeof c.tier === 'string' ? c.tier.trim().toUpperCase() : '';
    var fromBackend = VALID_TIERS.indexOf(rawTier) !== -1;
    var tier = fromBackend ? rawTier : fallbackTier(score);
    return {
      tier: tier,
      score: score,
      label: tier + ' (' + score + ')',
      source: fromBackend ? 'backend' : 'fallback',
    };
  }

  // 真实 kvsStore 以 append 写 reviews（FIFO5），故最新一条取末尾。
  function getLatestReview(record) {
    if (!record || typeof record !== 'object' || !Array.isArray(record.reviews)) return null;
    return record.reviews.length > 0 ? record.reviews[record.reviews.length - 1] : null;
  }

  function countRisks(review) {
    var out = { P0: 0, P1: 0, P2: 0 };
    if (!review || typeof review !== 'object') return out;
    var sc = review.summaryCounts;
    if (sc && typeof sc === 'object' && ['P0', 'P1', 'P2'].every(function (k) {
      return Number.isFinite(sc[k]);
    })) {
      return { P0: sc.P0, P1: sc.P1, P2: sc.P2 };
    }
    var findings = Array.isArray(review.findings) ? review.findings : [];
    findings.forEach(function (f) {
      var sev = f && typeof f.severity === 'string' ? f.severity.toUpperCase() : '';
      if (Object.prototype.hasOwnProperty.call(out, sev)) out[sev] += 1;
    });
    return out;
  }

  function isManualCriterion(check) {
    if (!check || typeof check !== 'object') return false;
    if (check.kind === 'MANUAL_CRITERION') return true;
    return typeof check.id === 'string' && /^MC-\d+$/i.test(check.id.trim());
  }

  // 铁律防御：MC-* 人工核验项永远不得渲染成 PASS。
  function safeCheckStatus(check) {
    if (isManualCriterion(check)) return 'NEEDS_HUMAN_VERIFY';
    var status = check && typeof check.status === 'string' ? check.status.toUpperCase() : '';
    return VALID_STATUSES.indexOf(status) !== -1 ? status : 'NEEDS_HUMAN_VERIFY';
  }

  function hasManualGreenwash(checks) {
    return (Array.isArray(checks) ? checks : []).some(function (c) {
      return isManualCriterion(c) && c && String(c.status).toUpperCase() === 'PASS';
    });
  }

  // 物理分区：自动门禁与人工核验分组返回，并为每项附加 uiStatus（经防漂绿函数）。
  function partitionChecks(checks) {
    var automated = [];
    var manual = [];
    (Array.isArray(checks) ? checks : []).forEach(function (check) {
      var item = Object.assign({}, check, { uiStatus: safeCheckStatus(check) });
      if (isManualCriterion(check)) manual.push(item);
      else automated.push(item);
    });
    return { automated: automated, manual: manual };
  }

  function makeError(code, message, hint, retryable) {
    return {
      code: VALID_ERROR_CODES.indexOf(code) !== -1 ? code : 'INTERNAL_ERROR',
      message: String(message || 'Unknown error'),
      retryable: Boolean(retryable),
      hint: String(hint || ''),
    };
  }

  function makeEnvelope(action, opts) {
    var o = opts || {};
    var meta = o.meta || {};
    return {
      schemaVersion: SCHEMA_VERSION,
      ok: Boolean(o.ok),
      action: String(action || 'unknown'),
      degraded: Boolean(o.degraded),
      warnings: Array.isArray(o.warnings) ? o.warnings.slice() : [],
      data: o.data === undefined ? null : o.data,
      kvsRecord: o.kvsRecord === undefined ? null : o.kvsRecord,
      error: o.error || null,
      meta: {
        issueKey: meta.issueKey === undefined ? (o.issueKey || null) : meta.issueKey,
        projectKey: meta.projectKey === undefined ? (o.projectKey || null) : meta.projectKey,
        kvsKey: meta.kvsKey === undefined ? (o.kvsKey || null) : meta.kvsKey,
        executedAt: meta.executedAt || new Date().toISOString(),
        durationMs: Number.isInteger(meta.durationMs) && meta.durationMs >= 0 ? meta.durationMs : 0,
      },
    };
  }

  // 统一 envelope 解析：异常/畸形响应兜底为 INTERNAL_ERROR，绝不白屏。
  function parseEnvelope(res) {
    if (!res || typeof res !== 'object' || Array.isArray(res)) {
      return makeEnvelope('unknown', {
        ok: false,
        error: makeError('INTERNAL_ERROR', 'Malformed or missing response from Dispatch resolver.', 'Retry or reload the panel.', true),
      });
    }
    var action = typeof res.action === 'string' ? res.action : 'unknown';
    var warnings = Array.isArray(res.warnings)
      ? res.warnings.filter(function (w) { return typeof w === 'string'; })
      : [];
    var error = null;
    if (res.error && typeof res.error === 'object' && !Array.isArray(res.error)) {
      error = makeError(res.error.code, res.error.message, res.error.hint, res.error.retryable);
    } else if (res.ok === false) {
      error = makeError('INTERNAL_ERROR', 'Request failed without a structured error code.', 'Retry or reload the panel.', true);
    }
    var record = res.kvsRecord || (res.data && res.data.kvsRecord) || (res.data && res.data.record) || null;
    return makeEnvelope(action, {
      ok: Boolean(res.ok),
      degraded: Boolean(res.degraded),
      warnings: warnings,
      data: res.data === undefined ? null : res.data,
      kvsRecord: record,
      error: error,
      meta: (res.meta && typeof res.meta === 'object') ? res.meta : {},
    });
  }

  // ---- Wow-2/3 Panel 纯 helper（浏览器 + Node 共用，不 require 浏览器缺失的模块）----
  var LOAD_LEVELS = ['LOW', 'MEDIUM', 'HIGH', 'OVERLOADED'];
  var EVIDENCE_ICON = Object.freeze({ PASS: '✓', FAIL: '✗', NEEDS_HUMAN_VERIFY: '⚠' });

  /** 四档灯色 class；MEDIUM/OVERLOADED 不落 SKIPPED。未知档位落 UNKNOWN（灰），不假装绿/红。 */
  function loadBadgeClass(level) {
    var L = typeof level === 'string' ? level.toUpperCase() : '';
    if (LOAD_LEVELS.indexOf(L) === -1) L = 'UNKNOWN';
    return 'badge load-' + L;
  }

  function toNum(v) {
    if (typeof v === 'number') return isFinite(v) ? v : null;
    if (typeof v === 'string' && v.trim() !== '') {
      var n = Number(v);
      return isFinite(n) ? n : null;
    }
    return null;
  }

  function barPercent(score, scaleMax) {
    var s = toNum(score);
    var mx = toNum(scaleMax);
    if (mx === null || mx <= 0) mx = 16;
    if (s === null || s <= 0) return 0;
    return Math.min(100, (s / mx) * 100);
  }

  function isRedScore(score, threshold) {
    var s = toNum(score);
    var t = toNum(threshold);
    if (t === null) t = 12;
    if (s === null) return false;
    return s > t;
  }

  function pickReassignTarget(candidates, opts) {
    var o = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
    var t = toNum(o.redThreshold);
    if (t === null) t = 12;
    var list = Array.isArray(candidates) ? candidates : [];
    var best = null;
    for (var i = 0; i < list.length; i += 1) {
      var c = list[i];
      if (!c || typeof c !== 'object' || Array.isArray(c)) continue;
      var s = toNum(c.weightedScore !== undefined ? c.weightedScore : c.score);
      if (s === null) continue;
      var aid = c.accountId == null ? '' : String(c.accountId);
      if (o.excludeAccountId != null && aid && aid === String(o.excludeAccountId)) continue;
      if (o.excludeDisplayName != null && c.displayName != null &&
          String(c.displayName) === String(o.excludeDisplayName)) continue;
      if (s > t) continue;
      if (!best || s < best._score ||
          (s === best._score && aid < String(best.accountId == null ? '' : best.accountId))) {
        best = {
          accountId: c.accountId == null ? null : c.accountId,
          displayName: c.displayName == null ? null : c.displayName,
          weightedScore: s,
          loadLevel: typeof c.loadLevel === 'string' ? c.loadLevel : null,
          _score: s,
        };
      }
    }
    if (!best) return null;
    delete best._score;
    return best;
  }

  /**
   * 改派 toast 三态文案（英文、简洁、不夸大）。
   *
   * 写是否真正落地，只认 data.assignmentApplied === true（actions.js planTask 在
   * Jira PUT 成功后才置 true；withheld / PUT 失败 / 无候选均置 false）。
   * 不单看 degraded：LOCAL MOCK 的 withheld 只给 warnings、degraded 恒为 false，
   * 单看 degraded 会把"没写成"误报成成功。
   *
   *   ok !== true                       -> 失败（短 toast；详情走 error banner）
   *   ok === true && assignmentApplied  -> 真写成
   *   ok === true && !assignmentApplied -> degraded：明确"not written"+原因摘要
   */
  function buildReassignToast(res, opts) {
    var o = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
    var live = o.live === true;
    var refreshed = o.workloadRefreshed === true;
    var warnings = (res && Array.isArray(res.warnings)) ? res.warnings : [];
    var data = (res && res.data && typeof res.data === 'object' && !Array.isArray(res.data))
      ? res.data : null;
    var applied = Boolean(data && data.assignmentApplied === true);
    var ok = Boolean(res && res.ok === true);
    var prefix = live ? '' : 'LOCAL MOCK: ';

    function reason() {
      var relevant = warnings.filter(function (w) {
        return /assign|withheld|red line|write|KVS|no eligible/i.test(w);
      });
      var raw = String((relevant[0] || warnings[0] || ''))
        .replace(/^LOCAL MOCK:\s*/i, '')
        .replace(/\s+/g, ' ')
        .trim();
      return raw.length > 96 ? raw.slice(0, 93) + '...' : raw;
    }

    if (!ok) return prefix + 'Reassignment failed; no change made';
    if (!applied) {
      var why = reason();
      return prefix + 'Reassignment not written' + (why ? ': ' + why : ' (reason unavailable)');
    }
    if (!live) {
      return 'LOCAL MOCK: simulated reassignment' +
        (refreshed ? '; workload refreshed' : '') + ' (no Jira write)';
    }
    return 'Reassignment written' + (refreshed ? '; workload refreshed' : '');
  }

  /** 证据行二次防御：不信上游 status/icon，MC-* 强制 ⚠ 并留 correctedFrom。 */
  function safeEvidenceRows(card) {
    var rows = card && typeof card === 'object' && Array.isArray(card.rows) ? card.rows : [];
    return rows.map(function (row) {
      var r = row && typeof row === 'object' && !Array.isArray(row) ? row : {};
      var status = safeCheckStatus({ id: r.ruleId, kind: r.kind, status: r.status });
      var out = Object.assign({}, r, {
        status: status,
        icon: EVIDENCE_ICON[status] || '⚠',
        evidence: Array.isArray(r.evidence) ? r.evidence : [],
        replay: r.replay && typeof r.replay === 'object' && !Array.isArray(r.replay) ? r.replay : null,
      });
      if (r.status === 'PASS' && status !== 'PASS' && !out.correctedFrom) out.correctedFrom = 'PASS';
      return out;
    });
  }

  /** 与 evidenceCard.renderEvidenceCardMarkdown 输出逐字一致（复用同一引擎 renderer）。 */
  function evidenceCardMarkdown(card) {
    var lib = (typeof module === 'object' && module.exports)
      ? require('./evidenceCard.js')
      : root.DispatchEvidenceCard;
    return lib && typeof lib.renderEvidenceCardMarkdown === 'function'
      ? lib.renderEvidenceCardMarkdown(card)
      : '(evidence card renderer unavailable)';
  }

  return {
    SCHEMA_VERSION: SCHEMA_VERSION,
    STAGES: STAGES,
    NODE_IDS: NODE_IDS,
    VALID_ERROR_CODES: VALID_ERROR_CODES,
    normalizeStage: normalizeStage,
    getStageMeta: getStageMeta,
    getProgress: getProgress,
    getButtonStates: getButtonStates,
    primaryAction: primaryAction,
    formatComplexity: formatComplexity,
    getLatestReview: getLatestReview,
    countRisks: countRisks,
    isManualCriterion: isManualCriterion,
    safeCheckStatus: safeCheckStatus,
    hasManualGreenwash: hasManualGreenwash,
    partitionChecks: partitionChecks,
    makeError: makeError,
    makeEnvelope: makeEnvelope,
    parseEnvelope: parseEnvelope,
    loadBadgeClass: loadBadgeClass,
    barPercent: barPercent,
    isRedScore: isRedScore,
    pickReassignTarget: pickReassignTarget,
    buildReassignToast: buildReassignToast,
    safeEvidenceRows: safeEvidenceRows,
    evidenceCardMarkdown: evidenceCardMarkdown,
  };
});
