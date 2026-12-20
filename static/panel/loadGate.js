(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DispatchLoadGate = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Dispatch Wow-3 红灯拦截 — 纯逻辑层（浏览器 + Node 共用，零 I/O / 零 egress / 零 LLM）。
  // 阈值单点真相：workload.js 的 loadLevelForScore 同样引用这里的 RED_THRESHOLD。
  // 四舍五入/封顶只发生在条形图百分比，score 数字本身绝不截断。

  var RED_THRESHOLD = 12;
  var SCALE_MAX = 16;

  function toNum(v) {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v === 'string' && v.trim() !== '') {
      var n = Number(v);
      return Number.isFinite(n) ? n : null;
    }
    return null;
  }

  function scoreOf(m) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
    return toNum(m.weightedScore !== undefined ? m.weightedScore : m.score);
  }

  function cmpStr(a, b) {
    var x = a == null ? '' : String(a);
    var y = b == null ? '' : String(b);
    return x < y ? -1 : x > y ? 1 : 0;
  }

  /** score > threshold 判红灯；阈值缺省 12。畸形入参返回 false，不抛错。 */
  function isRed(score, threshold) {
    var s = toNum(score);
    var t = toNum(threshold);
    if (t === null) t = RED_THRESHOLD;
    if (s === null) return false;
    return s > t;
  }

  /** 条宽 = min(100%, score/scaleMax)；scaleMax 缺省 16（红线刻度落 75%）。 */
  function barPercent(score, scaleMax) {
    var s = toNum(score);
    var mx = toNum(scaleMax);
    if (mx === null || mx <= 0) mx = SCALE_MAX;
    if (s === null || s <= 0) return 0;
    return Math.min(100, (s / mx) * 100);
  }

  /**
   * 从候选中选最低且不红者；排除当前 assignee（本人/显示名）；全员过载返回 null。
   * 同分按 accountId 字典序，确定性。畸形入参不抛错。
   * Wow-3 硬化：无有效 accountId（无法精确改派）与负分（畸形数据反而最优先）候选一律跳过；
   * 其余行为不变（score>12 红灯不接盘、排除当前 assignee、同分字典序、全员过载 null）。
   */
  function pickReassignTarget(candidates, opts) {
    var o = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
    var t = toNum(o.redThreshold);
    if (t === null) t = RED_THRESHOLD;
    var list = Array.isArray(candidates) ? candidates : [];
    var best = null;
    for (var i = 0; i < list.length; i += 1) {
      var c = list[i];
      if (!c || typeof c !== 'object' || Array.isArray(c)) continue;
      // 无有效 accountId：选了也无法精确改派；空白串不算有效。
      var aid = c.accountId == null ? '' : String(c.accountId);
      if (!aid.trim()) continue;
      var s = scoreOf(c);
      if (s === null || s < 0) continue; // 负分是畸形数据，不能反而最优先
      if (o.excludeAccountId !== undefined && o.excludeAccountId !== null &&
          aid && aid === String(o.excludeAccountId)) continue;
      if (o.excludeDisplayName !== undefined && o.excludeDisplayName !== null &&
          c.displayName != null && String(c.displayName) === String(o.excludeDisplayName)) continue;
      if (s > t) continue; // 红灯候选不接盘，避免从一个红灯推到另一个红灯
      if (!best || s < best._score || (s === best._score && cmpStr(aid, best.accountId) < 0)) {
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
   * 组装 data.loadGate（旧字段不变，纯附加）。members 全集用于 overloadedCount
   * 与 reassignTarget（避免 Top3 含被排除者/红灯者时漏掉第 4 名安全者）；
   * recommended 仅为展示 Top3 保留，不再作为改派候选来源；formula 取 workload 原文。
   */
  function buildLoadGate(members, recommended, opts) {
    var o = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
    var t = toNum(o.redThreshold);
    if (t === null) t = RED_THRESHOLD;
    var list = Array.isArray(members) ? members : [];
    var overloadedCount = 0;
    for (var i = 0; i < list.length; i += 1) {
      var s = scoreOf(list[i]);
      if (s !== null && s > t) overloadedCount += 1;
    }
    return {
      redThreshold: t,
      scaleMax: SCALE_MAX,
      formula: typeof o.formula === 'string' ? o.formula : null,
      overloadedCount: overloadedCount,
      reassignTarget: pickReassignTarget(list, {
        excludeAccountId: o.excludeAccountId,
        excludeDisplayName: o.excludeDisplayName,
        redThreshold: t,
      }),
    };
  }

  return {
    RED_THRESHOLD: RED_THRESHOLD,
    SCALE_MAX: SCALE_MAX,
    isRed: isRed,
    barPercent: barPercent,
    pickReassignTarget: pickReassignTarget,
    buildLoadGate: buildLoadGate,
  };
});
